#!/usr/bin/env node
import { parseArgs } from 'node:util';
import path from 'node:path';
import { run } from '../src/pipeline.js';
import { ensureBinaries } from '../src/probe.js';
import { parseLayout, capacityError } from '../src/compose.js';
import { ADAPTIVE_DEFAULTS } from '../src/adaptive.js';
import { BUDGET_DEFAULTS } from '../src/budget.js';
import { DENSE_DEFAULTS } from '../src/dense.js';
import { VpfError, ERROR_CODES } from '../src/errors.js';

const HELP = `视频抽帧工具 vpf

把视频按时间槽抽帧：每槽取「变化最大」的一帧，再拼成一张图片。
槽内没有源帧时空帧占位，槽位固定、后续帧绝不左移。
支持固定网格、自适应采样与固定预算采样三种方式。

用法：
  vpf <input.mp4> -o ./frames [选项]
  vpf -i input.mp4 --start 5 --end 10 --slots-per-second 10

一、基础参数（取多少、多密、什么格式）
  -i, --input <file>        输入视频或动图（GIF / APNG）
  -o, --out <dir>           输出目录，默认 ./frames
      --start <sec>         截取起点（秒），默认 0
      --end <sec>           截取终点（秒），默认到片尾
      --slots-per-second n  采样频率：每秒切几槽，默认 20（即 50ms 一槽），
                            可调 10（100ms）甚至 1（1 秒一槽）
      --format <s>          jpg（默认，jpeg 等价）/ png / webp。
                            png / webp 会保留动图的透明通道；jpg 不支持透明，
                            动图的透明区域按黑色合成
      --quality <1-100>     图片质量，默认 90；png 为无损格式，
                            此值映射为压缩级别（越大文件越大越快）

二、输出模式
      --layout <CxR>        排版结构，默认 2x2；可写 2x1 / 1x1 / 3x2 / 4x1 等
      --frames-per-sheet n  一帧（一张图）里包含几张图片，默认等于排版格子数。
                            格子数不足容纳时会直接报错
      --annotate            合成时间码（默认开启）
      --no-annotate         不合成时间码（空帧横杠仍保留）
      --stamp-pos <位置>    时间码合成位置，默认 tl，可用中文或缩写：
                            左上 tl / 右上 tr / 左下 bl / 右下 br / 屏幕中间 c
                            上侧 t / 下侧 b / 左边 l / 右边 r
      --stamp-dir <方向>    文字排列方向，默认 h-lr：
                            从左至右横向 h-lr / 从右至左横向 h-rl
                            从上至下竖向 v-tb / 从下至上竖向 v-bt
      --cell <WxH>          单格尺寸，默认 480x270
      --gap <px>            格子间距，默认 4

三、格内密集打包（可选，默认关闭）
      --dense-pack          在一格的面积预算内多塞几张互不相似的帧（一格最多 2x2=4 帧），
                            只细分变化密集的格；图片数、文件名与时间轴覆盖不变
      --dense-cells n       每张图最多细分几格，默认 1；例如 3x3 排版设为 9 时一张图最多 36 帧
      --dense-novelty n     子帧相对新鲜度门槛，默认 0.35；越小越容易塞满四格

四、其他
      --noise-floor <n>     变化量地板（0-255），默认 0，即始终取槽内变化最大的一帧；
                            调高后，整槽变化都低于该值时改取槽中附近一帧
      --block-size <px>     局部变化检测的分块边长（320x180 采样像素），默认 16。
                            越小越灵敏（也更易受噪点影响），越大越接近全局平均
      --dry-run             只分析并输出完整结果存档（manifest.json），不生成图片
      --quiet               不打印进度
  -h, --help                显示帮助

输入格式：
  输入由 ffmpeg 按内容探测，扩展名不参与判断；MP4 / MKV / MOV / WebM / AVI 等
  容器与 GIF / APNG 动图都可直接输入。动图同样按槽规则处理：没有源帧的槽输出
  空帧，槽位不压实；动图透明通道在 png/webp 输出中保留、jpg 输出按黑色合成；
  只有一帧的静态图片会被拒绝。
  动画 WebP 需要 ffmpeg 支持 ANIM/ANMF，当前构建不支持时会明确报错。

五、自适应采样（可选）
      --adaptive            按画面变化量分配帧率：变化多的片段多抽，变化少的少抽。
                            开启后以 --max-fps 为基准网格，按固定 1 秒窗口统计活动度
      --min-fps n           每秒抽帧下限，默认 2
      --max-fps n           每秒抽帧上限，默认等于 --slots-per-second；同时决定基准网格密度
      --adapt-low <n>       活动度低于该值时用下限帧率，默认 1
      --adapt-high <n>      活动度高于该值时用上限帧率，默认 40
      --adapt-auto          只填充未被显式指定的 --adapt-low / --adapt-high：
                            按本片窗口活动度的 P10 / P90 自动定阈；两个都显式指定时静默失效
                            自适应模式下每格是一段连续区段（起止时间可变），
                            最后一张图可能不满；文件名格式不变

六、预算采样（可选）
      --budget              固定平均帧率预算：总帧数 = 预算 × 区间时长，
                            在每窗口帧数上下限内按变化平滑分配，把预算留给变化大的片段；
                            分配前对活动度做时间平滑（上升快、下降慢），窗口内帧均匀铺开
      --budget-fps <n>      预算平均帧率，默认 15；需在 --min-fps 与 --max-fps 之间
      --min-fps <n>         预算模式下每窗口下限帧率，默认 1
      --max-fps <n>         预算模式下每窗口上限帧率，默认 30；同时决定基准网格密度
      --budget-decay <sec>  活动度衰减时间常数，默认 3.5；越大掉帧越慢，越小恢复越快
                            预算模式需要完整扫描一遍再全局分配，因此会解码两遍；
                            每格是一段连续区段，最后一张图可能不满
                            动图帧率通常较低，--budget-fps 超过源能提供的帧数时
                            会报错并给出可达上限，需要调低 --budget-fps
                            --budget 与 --adaptive 不能同时使用

输出文件名统一为：
  <视频名>__t<起s>-<止s>__q<质量>__<排版>__<序号>.<扩展名>
  例：CS2__t0.00s-0.20s__q90__2x2__00001.jpg
`;

const POS_ALIAS = {
  '左上': 'tl', '右上': 'tr', '左下': 'bl', '右下': 'br', '屏幕中间': 'c', '中间': 'c',
  '上侧': 't', '下侧': 'b', '左边': 'l', '右边': 'r',
  tl: 'tl', tr: 'tr', bl: 'bl', br: 'br', c: 'c', center: 'c',
  t: 't', top: 't', b: 'b', bottom: 'b', l: 'l', left: 'l', r: 'r', right: 'r',
};
const DIR_ALIAS = {
  '从左至右横向': 'h-lr', '从右至左横向': 'h-rl', '从上至下竖向': 'v-tb', '从下至上竖向': 'v-bt',
  '横向': 'h-lr', '反向横排': 'h-rl', '竖向': 'v-tb', '反向竖排': 'v-bt',
  'h-lr': 'h-lr', 'h-rl': 'h-rl', 'v-tb': 'v-tb', 'v-bt': 'v-bt',
  lr: 'h-lr', rl: 'h-rl', tb: 'v-tb', bt: 'v-bt',
};

function fail(message) {
  throw new VpfError(ERROR_CODES.OPTION, message);
}

function parseCell(text) {
  const match = /^(\d+)x(\d+)$/i.exec(String(text));
  if (!match) fail(`--cell 格式应为 WxH，收到：${text}`);
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width < 16 || height < 16) fail('--cell 单格尺寸不能小于 16');
  return [width, height];
}

function intOf(text, name, min, max) {
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) {
    fail(`${name} 应为 ${min}-${max} 的整数，收到：${text}`);
  }
  return value;
}

function floatOf(text, name) {
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) fail(`${name} 必须是非负数字，收到：${text}`);
  return value;
}

function mapEnum(raw, table, name) {
  const key = String(raw).trim();
  const value = table[key] ?? table[key.toLowerCase()];
  if (!value) fail(`${name} 的取值 ${raw} 不认识，可选：${Object.keys(table).join(' / ')}`);
  return value;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      input: { type: 'string', short: 'i' },
      out: { type: 'string', short: 'o', default: './frames' },
      start: { type: 'string', default: '0' },
      end: { type: 'string' },
      cell: { type: 'string', default: '480x270' },
      layout: { type: 'string', default: '2x2' },
      'frames-per-sheet': { type: 'string' },
      format: { type: 'string', default: 'jpg' },
      quality: { type: 'string', default: '90' },
      gap: { type: 'string', default: '4' },
      'slots-per-second': { type: 'string', default: '20' },
      adaptive: { type: 'boolean', default: false },
      budget: { type: 'boolean', default: false },
      'budget-fps': { type: 'string', default: String(BUDGET_DEFAULTS.budgetFps) },
      'min-fps': { type: 'string' },
      'max-fps': { type: 'string' },
      'budget-decay': { type: 'string', default: String(BUDGET_DEFAULTS.decaySeconds) },
      'dense-pack': { type: 'boolean', default: false },
      'dense-cells': { type: 'string' },
      'dense-novelty': { type: 'string' },
      'adapt-low': { type: 'string' },
      'adapt-high': { type: 'string' },
      'adapt-auto': { type: 'boolean', default: false },
      'stamp-pos': { type: 'string', default: 'tl' },
      'stamp-dir': { type: 'string', default: 'h-lr' },
      'noise-floor': { type: 'string', default: '0' },
      'block-size': { type: 'string', default: '16' },
      annotate: { type: 'boolean', default: true },
      'no-annotate': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      quiet: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    console.log(HELP);
    return;
  }
  await ensureBinaries();

  const input = values.input ?? positionals[0];
  if (!input) fail('缺少输入视频，用 vpf <input.mp4> 或 -i <input.mp4> 指定\n\n' + HELP);

  const [cellWidth, cellHeight] = parseCell(values.cell);
  const rawFormat = String(values.format).toLowerCase();
  if (!['jpg', 'jpeg', 'png', 'webp'].includes(rawFormat)) {
    fail(`--format 只能是 jpg / png / webp，收到：${rawFormat}`);
  }
  const format = rawFormat === 'jpeg' ? 'jpg' : rawFormat;

  const layout = String(values.layout).trim();
  const layoutInfo = parseLayout(layout);

  const framesPerSheet = values['frames-per-sheet'] == null
    ? layoutInfo.cells
    : intOf(values['frames-per-sheet'], '--frames-per-sheet', 1, 64);
  if (framesPerSheet > layoutInfo.cells) {
    fail(capacityError(layout, framesPerSheet, `--frames-per-sheet ${framesPerSheet} 张图片`));
  }

  const slotsPerSecond = intOf(values['slots-per-second'], '--slots-per-second', 1, 240);
  const adaptive = Boolean(values.adaptive);
  const budget = Boolean(values.budget);
  if (adaptive && budget) fail('--adaptive 与 --budget 不能同时使用');

  let minFps = ADAPTIVE_DEFAULTS.minFps;
  let maxFps = slotsPerSecond;
  let adaptLow = null;
  let adaptHigh = null;
  const adaptAuto = Boolean(values['adapt-auto']);
  let budgetFps = BUDGET_DEFAULTS.budgetFps;
  let decaySeconds = BUDGET_DEFAULTS.decaySeconds;
  if (adaptive) {
    minFps = intOf(values['min-fps'] ?? String(ADAPTIVE_DEFAULTS.minFps), '--min-fps', 1, 240);
    maxFps = values['max-fps'] == null
      ? slotsPerSecond
      : intOf(values['max-fps'], '--max-fps', 1, 240);
    if (minFps > maxFps) fail('--min-fps 不能大于 --max-fps');
    if (adaptAuto) {
      adaptLow = values['adapt-low'] == null ? null : floatOf(values['adapt-low'], '--adapt-low');
      adaptHigh = values['adapt-high'] == null ? null : floatOf(values['adapt-high'], '--adapt-high');
      if (adaptLow != null && adaptHigh != null && adaptHigh <= adaptLow) {
        fail('--adapt-low 必须小于 --adapt-high');
      }
    } else {
      adaptLow = floatOf(values['adapt-low'] ?? String(ADAPTIVE_DEFAULTS.adaptLow), '--adapt-low');
      adaptHigh = floatOf(values['adapt-high'] ?? String(ADAPTIVE_DEFAULTS.adaptHigh), '--adapt-high');
      if (adaptHigh <= adaptLow) fail('--adapt-low 必须小于 --adapt-high');
    }
  } else if (budget) {
    minFps = intOf(values['min-fps'] ?? String(BUDGET_DEFAULTS.minFps), '--min-fps', 1, 240);
    maxFps = intOf(values['max-fps'] ?? String(BUDGET_DEFAULTS.maxFps), '--max-fps', 1, 240);
    if (minFps > maxFps) fail('--min-fps 不能大于 --max-fps');
    budgetFps = intOf(values['budget-fps'], '--budget-fps', 1, 240);
    if (budgetFps < minFps) fail('--budget-fps 不能小于 --min-fps');
    if (budgetFps > maxFps) fail('--budget-fps 不能大于 --max-fps');
    decaySeconds = floatOf(values['budget-decay'], '--budget-decay');
    if (decaySeconds < 0.1 || decaySeconds > 60) fail('--budget-decay 应为 0.1-60 之间的秒数');
  }

  const options = {
    input: path.resolve(input),
    outDir: path.resolve(values.out),
    start: floatOf(values.start, '--start'),
    end: values.end == null ? null : floatOf(values.end, '--end'),
    cellWidth, cellHeight, layout, format,
    framesPerSheet,
    quality: intOf(values.quality, '--quality', 1, 100),
    gap: intOf(values.gap, '--gap', 0, 64),
    slotsPerSecond,
    adaptive, budget, budgetFps, minFps, maxFps, decaySeconds, adaptAuto, adaptLow, adaptHigh,
    stampPos: mapEnum(values['stamp-pos'], POS_ALIAS, '--stamp-pos'),
    stampDir: mapEnum(values['stamp-dir'], DIR_ALIAS, '--stamp-dir'),
    noiseFloor: floatOf(values['noise-floor'], '--noise-floor'),
    blockPx: intOf(values['block-size'], '--block-size', 2, 64),
    annotate: values.annotate && !values['no-annotate'],
    dryRun: Boolean(values['dry-run']),
    quiet: Boolean(values.quiet),
  };
  if (options.end != null && options.end <= options.start) {
    fail('--end 必须大于 --start');
  }
  options.densePack = Boolean(values['dense-pack']);
  if (options.densePack) {
    options.denseCellsPerSheet = intOf(
      values['dense-cells'] ?? String(DENSE_DEFAULTS.cellsPerSheet),
      '--dense-cells', 1, layoutInfo.cells
    );
    options.denseNoveltyRatio = Number(values['dense-novelty'] ?? String(DENSE_DEFAULTS.noveltyRatio));
    if (!Number.isFinite(options.denseNoveltyRatio) || options.denseNoveltyRatio <= 0 || options.denseNoveltyRatio > 1) {
      fail('--dense-novelty 应为 0-1 之间的数字，收到：' + values['dense-novelty']);
    }
  }

  const manifest = await run(options);
  if (!options.quiet) {
    const s = manifest.summary;
    if (options.budget) {
      console.log(
        `完成：${s.sheets} 张图 / ${s.slots} 个区段，平均 ${s.avgFps} fps（预算 ${options.budgetFps} fps），` +
        `有效帧 ${s.filledSlots}，空帧 ${s.emptySlots}，` +
        `输出目录 ${options.outDir}`
      );
    } else if (options.adaptive) {
      console.log(
        `完成：${s.sheets} 张图 / ${s.slots} 个区段，平均 ${s.avgFps} fps，` +
        `有效帧 ${s.filledSlots}，空帧 ${s.emptySlots}，` +
        `输出目录 ${options.outDir}`
      );
    } else {
      console.log(
        `完成：${s.sheets} 张图 / ${s.slots} 个槽，` +
        `有效帧 ${s.filledSlots}，空帧 ${s.emptySlots}，` +
        `输出目录 ${options.outDir}`
      );
    }
    if (options.dryRun) console.log('（--dry-run：仅生成 manifest.json，未写图片）');
  }
}

main().catch((error) => {
  console.error(`错误：${error.message}`);
  process.exitCode = 1;
});
