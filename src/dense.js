import path from 'node:path';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import sharp from 'sharp';
import { decodeFrames, releaseFrameBuffer } from './decode.js';
import { VpfError, ERROR_CODES } from './errors.js';
import { getGraySampler, changeScore, createScoreScratch, BLOCK_PX, SAMPLE_W, SAMPLE_H } from './score.js';
import { composeSheet } from './compose.js';
import { subRect } from './plan.js';

export const DENSE_DEFAULTS = Object.freeze({
  cellsPerSheet: 1,
  noveltyRatio: 0.35,
  absoluteFloor: 2,
  maxCandidates: 16,
});

/** 320x180 灰度图的两两差异：沿用局部峰值口径（块内平均绝对差取最大块）。 */
export function pairBlockPeak(a, b, blockPx = BLOCK_PX) {
  const cols = Math.ceil(SAMPLE_W / blockPx);
  const rows = Math.ceil(SAMPLE_H / blockPx);
  let peak = 0;
  for (let by = 0; by < rows; by++) {
    for (let bx = 0; bx < cols; bx++) {
      let sum = 0;
      let n = 0;
      for (let y = by * blockPx; y < Math.min(SAMPLE_H, (by + 1) * blockPx); y++) {
        for (let x = bx * blockPx; x < Math.min(SAMPLE_W, (bx + 1) * blockPx); x++) {
          const p = y * SAMPLE_W + x;
          sum += Math.abs(a[p] - b[p]);
          n++;
        }
      }
      const value = sum / n;
      if (value > peak) peak = value;
    }
  }
  return peak;
}

/** 均匀抽样候选，上限 maxCandidates，始终保留峰值帧。 */
function samplePool(candidates, peak, maxCandidates) {
  if (candidates.length <= maxCandidates) return candidates.slice();
  const pool = [];
  for (let i = 0; i < maxCandidates; i++) {
    pool.push(candidates[Math.floor((i * candidates.length) / maxCandidates)]);
  }
  if (!pool.includes(peak)) pool[pool.length - 1] = peak;
  return pool;
}

/**
 * 从一格候选中挑最多 4 帧：以峰值帧起手，逐帧加入「与已选帧都明显不同」的一帧。
 * 新鲜度门槛 = max(抗噪底线, 本格最大两两差 × 相对比例)，不设绝对变化阈值。
 */
export function selectSubFrames(candidates, { peak, pool, noveltyRatio, absoluteFloor, blockPx }) {
  if (candidates.length < 2 || !peak) return [];
  let spread = 0;
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const d = pairBlockPeak(pool[i].gray, pool[j].gray, blockPx);
      if (d > spread) spread = d;
    }
  }
  if (!(spread >= absoluteFloor)) return [];
  const tau = Math.max(absoluteFloor, noveltyRatio * spread);
  const chosen = [peak];
  while (chosen.length < 4) {
    let best = null;
    let bestMin = -1;
    for (const item of pool) {
      if (chosen.includes(item)) continue;
      let minD = Infinity;
      for (const picked of chosen) {
        const d = pairBlockPeak(item.gray, picked.gray, blockPx);
        if (d < minD) minD = d;
      }
      if (minD > bestMin) { bestMin = minD; best = item; }
    }
    if (!best || bestMin < tau) break;
    chosen.push(best);
  }
  return chosen.length >= 2 ? chosen.sort((a, b) => a.pts - b.pts) : [];
}

/** 一格的细分价值：候选帧与峰值帧的最大差异（候选稀少时为 0）。 */
function cellDispersion(candidates, peak, pool, blockPx) {
  if (candidates.length < 2 || !peak) return 0;
  let max = 0;
  for (const item of pool) {
    const d = pairBlockPeak(item.gray, peak.gray, blockPx);
    if (d > max) max = d;
  }
  return max;
}

async function resizeRaw(buffer, fromW, fromH, toW, toH, channels = 3) {
  return sharp(buffer, { raw: { width: fromW, height: fromH, channels } })
    .resize(toW, toH).raw().toBuffer();
}

/**
 * 密集打包后置阶段：按「一张图」为单位流式解码，选出每张图里最值得细分的若干格，
 * 将每格重合成为 2x2（最多 4 帧），并就地更新已写好的 manifest.json。
 *
 * 只用于显式开启 --dense-pack；不改动其他模式的默认路径。内存只与单张图的时长有关。
 */
export async function applyDensePack({
  input, manifestPath, manifest, options,
}) {
  const {
    cellWidth, cellHeight, layout, format, quality,
    annotate = true, gap = 4, stampPos = 'tl', stampDir = 'h-lr',
    outputAlpha = false, hasAlpha = false, preserveAlpha = false,
    dryRun = false, startSec = 0,
    cellsPerSheet = DENSE_DEFAULTS.cellsPerSheet,
    noveltyRatio = DENSE_DEFAULTS.noveltyRatio,
    absoluteFloor = DENSE_DEFAULTS.absoluteFloor,
    maxCandidates = DENSE_DEFAULTS.maxCandidates,
    blockPx = BLOCK_PX,
  } = options;
  const cols = manifest.output.cols;
  const layoutCells = manifest.output.layoutCells;
  const channelCount = preserveAlpha ? 4 : 3;
  const graySampler = getGraySampler(cellWidth, cellHeight, channelCount);
  const scratch = createScoreScratch(blockPx);
  const grayScratch = new Uint8Array(SAMPLE_W * SAMPLE_H);

  let extraFrames = 0;
  let packedCells = 0;

  for (const sheet of manifest.sheets) {
    const spanStart = sheet.span[0];
    const spanEnd = sheet.span[1];
    const buckets = sheet.cells.map(() => []);
    let ptsBase = null;
    let previousGray = null;

    // 一次解码覆盖整张图的时间跨度，按 cell 时间区间归桶。
    if (!(spanEnd > spanStart)) continue;
    if (options.signal?.aborted) throw new VpfError(ERROR_CODES.ABORTED, '已中止');
    for await (const frame of decodeFrames({
      input, cellWidth, cellHeight,
      start: Math.max(0, spanStart - 0.001),
      end: spanEnd + 0.001,
      hasAlpha, preserveAlpha,
      signal: options.signal,
    })) {
      if (frame.pts != null && ptsBase === null) ptsBase = frame.pts;
      const sourceFps = manifest.source.avgFrameRate || 20;
      const pts = spanStart + (frame.pts == null
        ? frame.index / sourceFps
        : frame.pts - ptsBase);
      let cellIndex = -1;
      for (let i = 0; i < sheet.cells.length; i++) {
        const cell = sheet.cells[i];
        if (pts >= cell.start - 1e-3 && pts < cell.end + 1e-3) { cellIndex = i; break; }
      }
      if (cellIndex < 0) continue;

      const gray = Buffer.from(graySampler(frame.buffer, grayScratch));
      const change = changeScore(gray, previousGray, blockPx, scratch);
      previousGray = gray;
      buckets[cellIndex].push({
        gray,
        buffer: dryRun ? null : frame.buffer,
        pts,
        score: change.score,
        globalMAD: change.globalMAD,
        channels: frame.channels,
      });
    }

    // 评估每格的细分价值，选出本图名额内的热点格。
    const ranks = sheet.cells.map((cell, index) => {
      const candidates = buckets[index];
      if (candidates.length < 2 || cell.empty) return { index, dispersion: 0, selected: [] };
      const peak = candidates.reduce((a, b) => (b.score > a.score ? b : a));
      const pool = samplePool(candidates, peak, maxCandidates);
      const dispersion = cellDispersion(candidates, peak, pool, blockPx);
      const selected = dispersion >= absoluteFloor
        ? selectSubFrames(candidates, { peak, pool, noveltyRatio, absoluteFloor, blockPx })
        : [];
      return { index, dispersion, selected };
    });
    const hot = ranks
      .filter((item) => item.selected.length >= 2)
      .sort((a, b) => b.dispersion - a.dispersion || a.index - b.index)
      .slice(0, cellsPerSheet);
    const hotByIndex = new Map(hot.map((item) => [item.index, item.selected]));

    const overlays = [];
    for (let index = 0; index < layoutCells; index++) {
      const cell = sheet.cells[index];
      const rect = cell ? cell.rect : null;
      const left = rect ? rect[0] : gap + (index % cols) * (cellWidth + gap);
      const top = rect ? rect[1] : gap + Math.floor(index / cols) * (cellHeight + gap);
      const selected = hotByIndex.get(index);

      if (selected) {
        const subCells = [];
        for (let s = 0; s < 4; s++) {
          const [dx, dy, sw, sh] = subRect(s, [0, 0, cellWidth, cellHeight], gap);
          const frame = selected[s];
          if (frame) {
            subCells.push({
              rect: [left + dx, top + dy, sw, sh],
              start: cell.start,
              end: cell.end,
              pts: Number(frame.pts.toFixed(6)),
              score: Number(frame.score.toFixed(3)),
              globalMAD: Number(frame.globalMAD.toFixed(3)),
              candidates: buckets[index].length,
              stampTime: frame.pts,
              buffer: dryRun ? null : await resizeRaw(frame.buffer, cellWidth, cellHeight, sw, sh, channelCount),
              channels: 3,
            });
          } else {
            subCells.push({
              rect: [left + dx, top + dy, sw, sh],
              unused: true, empty: false,
              start: null, end: null, pts: null, score: null,
              stampTime: null, buffer: null,
            });
          }
        }
        cell.kind = 'quad';
        cell.subCells = subCells.map(({ buffer, channels, stampTime, ...rest }) => rest);
        overlays.push({ ...cell, subCells });
        extraFrames += selected.length - 1;
        packedCells++;
      } else if (cell) {
        let frame = null;
        if (!cell.empty && buckets[index].length) {
          frame = buckets[index].reduce((best, item) => (
            !best || Math.abs(item.pts - cell.pts) < Math.abs(best.pts - cell.pts) ? item : best
          ), null);
        }
        overlays.push({
          ...cell,
          stampTime: cell.empty ? cell.start : (frame?.pts ?? cell.pts ?? cell.start),
          buffer: dryRun ? null : (frame?.buffer ?? null),
          channels: channelCount,
        });
      } else {
        overlays.push({ unused: true, empty: true, start: null });
      }
    }

    if (!dryRun) {
      const file = path.join(options.outDir, sheet.file);
      const size = await composeSheet({
        cells: overlays,
        cellWidth, cellHeight, layout, outFile: file,
        format, quality, annotate, gap, stampPos, stampDir, outputAlpha,
        wantBuffer: Boolean(options.onSheet),
      });
      if (options.onSheet && size?.buffer) {
        options.onSheet({
          index: sheet.index, file: sheet.file, span: sheet.span,
          width: sheet.width, height: sheet.height, buffer: size.buffer,
        });
      }
    }
    for (const bucket of buckets) {
      for (const item of bucket) {
        if (item.buffer) releaseFrameBuffer(item.buffer);
        item.buffer = null;
      }
    }
  }

  manifest.params.densePack = true;
  manifest.params.denseCellsPerSheet = cellsPerSheet;
  manifest.params.denseNoveltyRatio = noveltyRatio;
  manifest.output.maxSubFrames = 4;
  manifest.summary.packedCells = packedCells;
  manifest.summary.frames = manifest.summary.filledSlots + extraFrames;

  const tmpPath = `${manifestPath}.dense.tmp`;
  await writeFile(tmpPath, JSON.stringify(manifest, null, 2), 'utf8');
  await rename(tmpPath, manifestPath);
  await rm(tmpPath, { force: true }).catch(() => {});
  return manifest;
}
