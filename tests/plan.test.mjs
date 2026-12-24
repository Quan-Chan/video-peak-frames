import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ffmpegPath, ensureBinaries } from '../src/probe.js';
import { run } from '../src/pipeline.js';
import { outputDescriptor, cellRect, subRect, PLAN_SCHEMA_VERSION } from '../src/plan.js';

const exec = promisify(execFile);
let tmp;
let src;

const BASE = {
  cellWidth: 160, cellHeight: 90, layout: '2x2', gap: 2,
  format: 'jpg', quality: 80, annotate: true,
  framesPerSheet: 4, noiseFloor: 0, quiet: true,
};

before(async () => {
  await ensureBinaries();
  tmp = await mkdtemp(path.join(os.tmpdir(), 'vpf-plan-'));
  src = path.join(tmp, 'moving.mp4');
  await exec(ffmpegPath, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:d=1',
    '-c:v', 'mpeg4', '-q:v', '2', '-pix_fmt', 'yuv420p', src,
  ], { windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
});

after(async () => {
  await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

test('几何描述与坐标计算', () => {
  const out = outputDescriptor({ layout: '2x2', cellWidth: 480, cellHeight: 270, gap: 4, perSheet: 4 });
  assert.deepEqual(out.canvas, [972, 552]);
  assert.deepEqual(cellRect(0, out), [4, 4, 480, 270]);
  assert.deepEqual(cellRect(3, out), [488, 278, 480, 270]);
  assert.deepEqual(subRect(0, cellRect(1, out), 4), [488, 4, 238, 133]);
  assert.deepEqual(subRect(3, cellRect(1, out), 4), [730, 141, 238, 133]);
});

for (const mode of [
  { name: '固定网格', opts: { slotsPerSecond: 20 } },
  { name: '自适应', opts: { slotsPerSecond: 20, adaptive: true, minFps: 2, maxFps: 20 } },
  { name: '预算', opts: { budget: true, budgetFps: 10, minFps: 1, maxFps: 30 } },
]) {
  test(`${mode.name}：--dry-run 存档与全量产物逐格同构`, async () => {
    const dryDir = path.join(tmp, `${mode.name}-dry`);
    const fullDir = path.join(tmp, `${mode.name}-full`);
    const dry = await run({ ...BASE, ...mode.opts, input: src, outDir: dryDir, dryRun: true });
    const full = await run({ ...BASE, ...mode.opts, input: src, outDir: fullDir, dryRun: false });

    assert.equal(dry.schemaVersion, PLAN_SCHEMA_VERSION);
    assert.equal(full.schemaVersion, PLAN_SCHEMA_VERSION);
    assert.equal(dry.imagesWritten, false);
    assert.equal(full.imagesWritten, true);
    assert.deepEqual(dry.output, full.output);
    assert.deepEqual(dry.output.canvas, [2 * 160 + 3 * 2, 2 * 90 + 3 * 2]);

    assert.equal(dry.sheets.length, full.sheets.length);
    assert.equal(dry.summary.sheets, full.summary.sheets);
    assert.equal(dry.summary.frames, dry.summary.filledSlots);
    assert.equal(dry.summary.packedCells, 0);
    if (mode.opts.adaptive || mode.opts.budget) {
      assert.equal(typeof dry.summary.clampedMinWindows, 'number');
      assert.equal(typeof dry.summary.clampedMaxWindows, 'number');
    }
    assert.equal(dry.params.gap, 2);
    assert.equal(typeof dry.params.boundaryEpsilonSeconds, 'number');

    const strip = (sheets) => sheets.map((s) => ({
      ...s,
      cells: s.cells.map((c) => ({
        slot: c.slot, rect: c.rect, kind: c.kind, start: c.start,
        end: c.end, duration: c.duration, empty: c.empty,
        pts: c.pts, score: c.score, candidates: c.candidates, pickedBy: c.pickedBy,
      })),
    }));
    assert.deepEqual(strip(dry.sheets), strip(full.sheets));
    for (const sheet of dry.sheets) {
      assert.match(sheet.file, /\.jpg$/);
      assert.equal(sheet.width, dry.output.canvas[0]);
      assert.equal(sheet.height, dry.output.canvas[1]);
      for (const cell of sheet.cells) {
        assert.equal(cell.kind, 'single');
        assert.equal(cell.rect.length, 4);
        assert.ok(cell.rect[0] >= 0 && cell.rect[1] >= 0);
      }
    }

    const dryFiles = await readdir(dryDir);
    assert.deepEqual(dryFiles, ['manifest.json']);
    const jpgs = (await readdir(fullDir)).filter((f) => f.endsWith('.jpg'));
    assert.equal(jpgs.length, full.sheets.length);
  });
}
