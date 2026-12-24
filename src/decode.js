import { spawn } from 'node:child_process';
import { ffmpegPath } from './probe.js';
import { VpfError, ERROR_CODES } from './errors.js';

const PTS_RE = /n:\s*(\d+)\s+pts:\s*\S+\s+pts_time:([-\d.eE+]+)/;
/** 时间戳输出停滞上限：超过该时长没有新的 showinfo 行就快速失败，而不是逐帧空等。 */
export const PTS_STALL_TIMEOUT_MS = 5000;

/**
 * 帧缓冲池：解码出的整帧缓冲按长度复用，最多保留 8 个。
 * 调用方不再使用某帧像素后调用 releaseFrameBuffer(buffer) 归还。
 */
const MAX_POOLED_BUFFERS = 8;
const bufferPool = new Map();
const pooledBuffers = new WeakSet();

function acquireFrameBuffer(size) {
  const pool = bufferPool.get(size);
  if (pool && pool.length) {
    const buffer = pool.pop();
    pooledBuffers.delete(buffer);
    return buffer;
  }
  return Buffer.allocUnsafe(size);
}

export function releaseFrameBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return;
  if (pooledBuffers.has(buffer)) return;
  let pool = bufferPool.get(buffer.length);
  if (!pool) {
    pool = [];
    bufferPool.set(buffer.length, pool);
  }
  if (pool.length < MAX_POOLED_BUFFERS) {
    pool.push(buffer);
    pooledBuffers.add(buffer);
  }
}

/**
 * 单遍流式解码。滤镜链末尾挂 showinfo，把每帧的 pts_time 打到 stderr，
 * 从而免掉一次 ffprobe 全片扫描，且时间戳与帧严格一一对应。
 * start/end 用 ffmpeg 输入侧 -ss / -t 截取，只解码目标片段。
 *
 * 含 alpha 的输入（GIF/APNG 动图常见）以 rgba 解码，并在滤镜链里用透明色
 * 补齐到单格尺寸：
 * - preserveAlpha=true（输出 PNG/WebP）：保留 rgba，透明像素原样交给合成；
 * - preserveAlpha=false（输出 JPG）：在 JS 里按 channel × alpha / 255 合成到
 *   黑色背景，再交给打分与拼图。
 * 不用 filter_complex 叠黑底，是因为 overlay 的主输入决定输出时间戳，
 * 会破坏 showinfo 与源帧的对应关系；JS 处理保持原滤镜链与时间戳不变。
 *
 * 可选 signal（AbortSignal）：中止时结束 ffmpeg 子进程并抛出 E_ABORTED。
 * 时间戳停滞超过 PTS_STALL_TIMEOUT_MS 时抛出 E_FFMPEG，避免逐帧干等。
 */
export async function* decodeFrames({
  input, cellWidth, cellHeight, start = 0, end = null, hasAlpha = false, preserveAlpha = false,
  signal = null,
}) {
  if (signal?.aborted) throw new VpfError(ERROR_CODES.ABORTED, '已中止');
  const preserve = hasAlpha && preserveAlpha;
  // 不透明输入沿用旧滤镜链，保证原有视频输出逐字节不变；
  // 含 alpha 的输入先把像素格式统一成 rgba，再用透明色补边，
  // 这样缩放产生的黑边不会变成不透明黑块。
  const filter = hasAlpha
    ? [
      `scale=${cellWidth}:${cellHeight}:force_original_aspect_ratio=decrease`,
      'format=rgba',
      `pad=${cellWidth}:${cellHeight}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
      'setsar=1',
      'showinfo',
    ].join(',')
    : [
      `scale=${cellWidth}:${cellHeight}:force_original_aspect_ratio=decrease`,
      `pad=${cellWidth}:${cellHeight}:(ow-iw)/2:(oh-ih)/2`,
      'setsar=1',
      'showinfo',
    ].join(',');

  // showinfo 走 av_log 的 INFO 级别，用 -v error 会把它吞掉。
  const args = ['-v', 'info', '-nostdin'];
  // 输入侧 -ss 快，且对解码输出是精确的（会丢弃起始之前的帧）。
  if (start > 0) args.push('-ss', String(start));
  args.push('-i', input, '-map', '0:v:0', '-an', '-sn', '-dn');
  if (end != null) args.push('-t', String(Math.max(0.001, end - start)));
  args.push('-vf', filter, '-pix_fmt', hasAlpha ? 'rgba' : 'rgb24', '-vsync', '0', '-f', 'rawvideo', 'pipe:1');

  const proc = spawn(ffmpegPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  // 只缓存「已解析、尚未被消费」的几帧时间戳；消费后即删，超长视频不会堆积。
  const ptsByIndex = new Map();
  const ptsWaiters = new Map();
  let lineBuf = '';
  let stderrText = '';
  let exited = false;
  let showinfoSeen = false;
  let lastShowinfoAt = 0;

  const resolveWaiter = (index, pts) => {
    const waiter = ptsWaiters.get(index);
    if (!waiter) return;
    ptsWaiters.delete(index);
    waiter(pts);
  };

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    stderrText = (stderrText + chunk).slice(-16384);
    lineBuf += chunk;
    let nl;
    while ((nl = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, nl);
      lineBuf = lineBuf.slice(nl + 1);
      const match = PTS_RE.exec(line);
      if (match) {
        showinfoSeen = true;
        lastShowinfoAt = Date.now();
        const index = Number(match[1]);
        const pts = Number(match[2]);
        if (ptsWaiters.has(index)) resolveWaiter(index, pts);
        else ptsByIndex.set(index, pts);
      }
    }
  });

  const closed = new Promise((resolve) => {
    proc.once('error', (error) => resolve({ error }));
    proc.once('close', (code) => resolve({ code }));
  }).then((result) => {
    exited = true;
    // 进程结束时还没等到 showinfo 行的帧按缺失处理，避免等待永久挂起。
    for (const index of [...ptsWaiters.keys()]) resolveWaiter(index, null);
    ptsByIndex.clear();
    return result;
  });

  const onAbort = () => {
    if (!exited) proc.kill();
    for (const index of [...ptsWaiters.keys()]) resolveWaiter(index, null);
  };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  /** 取走已缓存的时间戳（消费即删）；没有则返回 undefined。 */
  const takePts = (index) => {
    const pts = ptsByIndex.get(index);
    if (pts === undefined) return undefined;
    ptsByIndex.delete(index);
    return pts;
  };

  /**
   * 取第 index 帧的时间戳。像素数据与 showinfo 日志走 stdout/stderr 两条管道，
   * 日志可能晚于像素到达；此时等解析器确认，而不是用帧率推算顶替真实时间戳
   * （推算会抹平 VFR 间隔，让帧落进错误的槽）。
   * 若 showinfo 输出停滞超过上限，按时间门控快速失败（不是按帧数，避免高负载误杀）。
   * 日志丢失或进程结束则返回 null。
   */
  const waitPts = (index) => new Promise((resolve, reject) => {
    const cached = takePts(index);
    if (cached !== undefined) {
      resolve(cached);
      return;
    }
    if (signal?.aborted) {
      reject(new VpfError(ERROR_CODES.ABORTED, '已中止'));
      return;
    }
    const started = Date.now();
    let timer = null;
    const finish = (fn, value) => {
      clearTimeout(timer);
      ptsWaiters.delete(index);
      fn(value);
    };
    ptsWaiters.set(index, (pts) => {
      clearTimeout(timer);
      resolve(pts);
    });
    const check = () => {
      if (signal?.aborted) {
        finish(reject, new VpfError(ERROR_CODES.ABORTED, '已中止'));
        return;
      }
      const reference = showinfoSeen ? lastShowinfoAt : started;
      if (Date.now() - reference >= PTS_STALL_TIMEOUT_MS) {
        finish(reject, new VpfError(
          ERROR_CODES.FFMPEG,
          `ffmpeg 时间戳输出停滞超过 ${PTS_STALL_TIMEOUT_MS / 1000} 秒（showinfo 无输出），已中止`
        ));
        return;
      }
      timer = setTimeout(check, 100);
    };
    timer = setTimeout(check, 100);
  });

  const pixelCount = cellWidth * cellHeight;
  const frameSize = pixelCount * (hasAlpha ? 4 : 3);
  // 按帧尺寸累加：管道分块边界与帧边界无关，逐块拼到整帧后再交出。
  // 交出的缓冲区归调用方所有，调用方用完后可通过 releaseFrameBuffer 归还复用。
  let frame = acquireFrameBuffer(frameSize);
  let filled = 0;
  let index = 0;
  let streamError = null;

  try {
    for await (const chunk of proc.stdout) {
      if (signal?.aborted) throw new VpfError(ERROR_CODES.ABORTED, '已中止');
      let offset = 0;
      while (offset < chunk.length) {
        const take = Math.min(chunk.length - offset, frameSize - filled);
        chunk.copy(frame, filled, offset, offset + take);
        filled += take;
        offset += take;
        if (filled < frameSize) continue;

        const current = index++;
        const cached = takePts(current);
        const pts = cached !== undefined ? cached : await waitPts(current);
        if (signal?.aborted) throw new VpfError(ERROR_CODES.ABORTED, '已中止');
        if (hasAlpha && !preserve) {
          const rgb = flattenAlpha(frame, pixelCount);
          releaseFrameBuffer(frame);
          frame = acquireFrameBuffer(frameSize);
          filled = 0;
          yield { index: current, buffer: rgb, channels: 3, pts };
        } else {
          const out = frame;
          frame = acquireFrameBuffer(frameSize);
          filled = 0;
          yield { index: current, buffer: out, channels: preserve ? 4 : 3, pts };
        }
      }
    }
  } catch (error) {
    streamError = error;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }

  if ((streamError || signal?.aborted) && !exited) proc.kill();
  const result = await closed;
  if (!exited) proc.kill();
  if (streamError) throw streamError;
  if (signal?.aborted) throw new VpfError(ERROR_CODES.ABORTED, '已中止');
  if (result.error) throw new VpfError(ERROR_CODES.FFMPEG, result.error.message, { cause: result.error });
  if (result.code !== 0) {
    throw new VpfError(
      ERROR_CODES.FFMPEG,
      `ffmpeg 解码失败（退出码 ${result.code}）：${stderrText.trim() || '无错误输出'}`
    );
  }
}

/**
 * RGBA -> RGB24，透明像素按黑色合成：out = channel × alpha / 255。
 * 不透明像素直接复制，避免额外取整改变原图颜色。
 */
function flattenAlpha(rgba, pixels) {
  const rgb = Buffer.allocUnsafe(pixels * 3);
  for (let source = 0, target = 0; target < rgb.length; source += 4, target += 3) {
    const alpha = rgba[source + 3];
    if (alpha === 255) {
      rgb[target] = rgba[source];
      rgb[target + 1] = rgba[source + 1];
      rgb[target + 2] = rgba[source + 2];
    } else {
      rgb[target] = ((rgba[source] * alpha + 127) / 255) | 0;
      rgb[target + 1] = ((rgba[source + 1] * alpha + 127) / 255) | 0;
      rgb[target + 2] = ((rgba[source + 2] * alpha + 127) / 255) | 0;
    }
  }
  return rgb;
}
