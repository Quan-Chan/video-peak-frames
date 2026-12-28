import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ffmpegPath, ensureBinaries } from '../src/probe.js';
import { run } from '../src/pipeline.js';
import { selectSubFrames, pairBlockPeak, DENSE_DEFAULTS } from '../src/dense.js';
import { subRect } from '../src/plan.js';

const exec = promisify(execFile);
let tmp;
let src60;
let src10;

const BASE = {
  cellWidth: 160, cellHeight: 90, layout: '2x2', gap: 2,
  format: 'jpg', quality: 80, annotate: true,
  framesPerSheet: 4, noiseFloor: 0, quiet: true,
};

before(async () => {
  await ensureBinaries();
  tmp = await mkdtemp(path.join(os.tmpdir(), 'vpf-dense-'));
  src60 = path.join(tmp, 'fast.mp4');
  src10 = path.join(tmp, 'slow.mp4');
  for (const [file, rate] of [[src60, 60], [src10, 10]]) {
    await exec(ffmpegPath, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=${rate}:d=2`,
      '-c:v', 'mpeg4', '-q:v', '2', '-pix_fmt', 'yuv420p', file,
    ], { windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  }
});

after(async () => {
  await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

function fakeCandidates(values) {
  return values.map((v, i) => ({
    gray: new Uint8Array(320 * 180).fill(v),
    buffer: null,
    pts: i * 0.01,
    score: v,
    globalMAD: v,
    channels: 3,
  }));
}

test('格内选帧：候选稀少不细分，最多 4 帧且彼此明显不同', () => {
  const opts = {
    peak: null,
    noveltyRatio: DENSE_DEFAULTS.noveltyRatio,
    absoluteFloor: DENSE_DEFAULTS.absoluteFloor,
    blockPx: 16,
  };
  assert.deepEqual(selectSubFrames(fakeCandidates([10]), { ...opts, peak: null, pool: [] }), []);
  const candidates = fakeCandidates([10, 60, 15, 120, 20, 180, 30, 200, 40, 240]);
  const peak = candidates[9];
  const pool = candidates.slice();
  const chosen = selectSubFrames(candidates, { ...opts, peak, pool });
  assert.ok(chosen.length >= 2 && chosen.length <= 4);
  for (let i = 1; i < chosen.length; i++) {
    for (let j = 0; j < i; j++) {
      assert.ok(pairBlockPeak(chosen[i].gray, chosen[j].gray) >= DENSE_DEFAULTS.absoluteFloor);
    }
  }
});

test('密集打包：四格化一图，--dry-run 与全量存档逐项一致', async () => {
  const dryDir = path.join(tmp, 'dense-dry');
  const fullDir = path.join(tmp, 'dense-full');
  const opts = {
    ...BASE, input: src60, slotsPerSecond: 5,
    densePack: true, denseCellsPerSheet: 1, denseNoveltyRatio: 0.35,
  };
  const dry = await run({ ...opts, outDir: dryDir, dryRun: true });
  const full = await run({ ...opts, outDir: fullDir, dryRun: false });

  assert.equal(dry.imagesWritten, false);
  assert.equal(full.imagesWritten, true);
  assert.equal(dry.output.maxSubFrames, 4);
  assert.equal(dry.params.densePack, true);
  assert.ok(dry.summary.packedCells >= 1);
  const expectedFrames = dry.sheets.flatMap((s) => s.cells).reduce((sum, c) => (
    sum + (c.kind === 'quad' ? c.subCells.filter((sub) => !sub.unused).length : (c.empty ? 0 : 1))
  ), 0);
  assert.equal(dry.summary.frames, expectedFrames);

  const quadCell = dry.sheets.flatMap((s) => s.cells).find((c) => c.kind === 'quad');
  assert.ok(quadCell, '应出现四格化单元格');
  assert.equal(quadCell.subCells.length, 4);
  assert.ok(quadCell.subCells.every((s) => s.rect.length === 4 && s.rect[2] > 0 && s.rect[3] > 0));
  assert.deepEqual(
    dry.sheets.map((s) => ({ file: s.file, cells: s.cells })),
    full.sheets.map((s) => ({ file: s.file, cells: s.cells }))
  );
  assert.deepEqual(await readdir(dryDir), ['manifest.json']);
  const jpgs = (await readdir(fullDir)).filter((f) => f.endsWith('.jpg'));
  assert.equal(jpgs.length, full.sheets.length);
});

test('3x3 每格 2x2：一张图 36 帧', async () => {
  const outDir = path.join(tmp, 'dense-36');
  const manifest = await run({
    ...BASE, input: src60, outDir, end: 1.8,
    slotsPerSecond: 5, layout: '3x3', framesPerSheet: 9,
    densePack: true, denseCellsPerSheet: 9, denseNoveltyRatio: 0.25,
  });
  assert.equal(manifest.summary.sheets, 1);
  assert.equal(manifest.summary.packedCells, 9);
  assert.equal(manifest.summary.frames, 36);
  const cells = manifest.sheets[0].cells;
  assert.equal(cells.length, 9);
  assert.ok(cells.every((c) => c.kind === 'quad' && c.subCells.every((s) => !s.unused)));
  const rects = cells.flatMap((c) => c.subCells.map((s) => s.rect));
  assert.equal(new Set(rects.map((r) => r.join(','))).size, 36);
});

test('密集打包 + 自适应自动阈值 + 存档：组合运行结构自洽', async () => {
  const outDir = path.join(tmp, 'combo');
  const progress = [];
  const sheetBuffers = [];
  const manifest = await run({
    ...BASE, input: src60, outDir, end: 1.0,
    adaptive: true, adaptAuto: true, minFps: 2, maxFps: 20,
    densePack: true, denseCellsPerSheet: 1, dryRun: true,
    onProgress: (event) => progress.push(event),
    onSheet: (sheet) => sheetBuffers.push(sheet),
  });
  assert.equal(manifest.imagesWritten, false);
  assert.equal(manifest.params.adaptAuto, true);
  assert.equal(manifest.params.densePack, true);
  assert.equal(manifest.output.maxSubFrames, 4);
  assert.equal(sheetBuffers.length, 0, 'dry-run 不应触发图片 Buffer 回调');
  assert.equal(progress.length, manifest.summary.sheets);
  const expectedFrames = manifest.sheets.flatMap((s) => s.cells).reduce((sum, c) => (
    sum + (c.kind === 'quad' ? c.subCells.filter((sub) => !sub.unused).length : (c.empty ? 0 : 1))
  ), 0);
  assert.equal(manifest.summary.frames, expectedFrames);
});

test('密集打包开启时 onSheet 只触发一次且拿到的就是最终四格图片', async () => {
  const outDir = path.join(tmp, 'dense-cb');
  const events = [];
  const manifest = await run({
    ...BASE, input: src60, outDir, end: 0.8,
    slotsPerSecond: 5, densePack: true, denseCellsPerSheet: 1,
    onSheet: (sheet) => events.push(sheet),
  });
  assert.equal(events.length, manifest.sheets.length);
  const first = events[0];
  const onDisk = await readFile(path.join(outDir, manifest.sheets[0].file));
  assert.deepEqual(first.buffer, onDisk);
});

test('低帧率源每格不足两帧时不细分，保持原有单帧语义', async () => {
  const outDir = path.join(tmp, 'dense-slow');
  const manifest = await run({
    ...BASE, input: src10, outDir, slotsPerSecond: 20,
    densePack: true, dryRun: true,
  });
  assert.equal(manifest.summary.packedCells, 0);
  assert.equal(manifest.summary.frames, manifest.summary.filledSlots);
  assert.ok(manifest.sheets.every((s) => s.cells.every((c) => c.kind === 'single')));
});

test('子格坐标不重叠且不越出父格', () => {
  const parent = [4, 4, 160, 90];
  const rects = [0, 1, 2, 3].map((i) => subRect(i, parent, 2));
  for (const [x, y, w, h] of rects) {
    assert.ok(x >= parent[0] && y >= parent[1]);
    assert.ok(x + w <= parent[0] + parent[2] && y + h <= parent[1] + parent[3]);
  }
});
