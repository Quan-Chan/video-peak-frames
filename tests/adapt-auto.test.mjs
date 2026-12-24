import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ffmpegPath, ensureBinaries } from '../src/probe.js';
import { run } from '../src/pipeline.js';
import { autoAdaptThresholds, ADAPTIVE_DEFAULTS } from '../src/adaptive.js';

const exec = promisify(execFile);
let tmp;
let varied;
let flat;

const BASE = {
  cellWidth: 160, cellHeight: 90, layout: '2x2', gap: 2,
  format: 'jpg', quality: 80, annotate: true,
  adaptive: true, minFps: 2, maxFps: 20,
  noiseFloor: 0, dryRun: true, quiet: true,
};

before(async () => {
  await ensureBinaries();
  tmp = await mkdtemp(path.join(os.tmpdir(), 'vpf-auto-'));
  varied = path.join(tmp, 'varied.mp4');
  await exec(ffmpegPath, [
    '-y', '-v', 'error',
    '-filter_complex',
    'color=c=0x303030:s=320x180:r=60:d=2[base];' +
      'testsrc2=s=320x180:r=60:d=2[move];' +
      '[base][move]concat=n=2:v=1[out]',
    '-map', '[out]', '-c:v', 'mpeg4', '-q:v', '2', '-pix_fmt', 'yuv420p', varied,
  ], { windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  flat = path.join(tmp, 'flat.mp4');
  await exec(ffmpegPath, [
    '-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x303030:s=320x180:r=60:d=2',
    '-c:v', 'mpeg4', '-q:v', '2', '-pix_fmt', 'yuv420p', flat,
  ], { windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
});

after(async () => {
  await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

test('自动阈值：P10/P90 有足够跨度才启用，否则退回默认', () => {
  const varied = autoAdaptThresholds([0.1, 0.2, 0.3, 30, 40, 50]);
  assert.ok(varied.low >= 0.1 && varied.low <= 0.3);
  assert.ok(varied.high >= 40 && varied.high <= 50);
  assert.equal(autoAdaptThresholds([5, 5.1, 5.2, 5.3]), null);
  assert.equal(autoAdaptThresholds([7]), null);
  assert.equal(autoAdaptThresholds([]), null);
});

test('不传 --adapt-auto 时行为与默认完全一致', async () => {
  const outDir = path.join(tmp, 'plain');
  const manifest = await run({ ...BASE, input: varied, outDir });
  assert.equal(manifest.params.adaptLow, ADAPTIVE_DEFAULTS.adaptLow);
  assert.equal(manifest.params.adaptHigh, ADAPTIVE_DEFAULTS.adaptHigh);
  assert.equal('adaptAuto' in manifest.params, false);
});

test('--adapt-auto 只填未显式指定的阈值；全显式时静默失效', async () => {
  const auto = await run({
    ...BASE, input: varied, outDir: path.join(tmp, 'auto'),
    adaptAuto: true,
  });
  assert.equal(auto.params.adaptAuto, true);
  assert.deepEqual(auto.params.adaptAutoFilled, ['low', 'high']);
  assert.ok(auto.params.adaptLow < auto.params.adaptHigh);
  assert.notEqual(auto.params.adaptLow, ADAPTIVE_DEFAULTS.adaptLow);

  const partial = await run({
    ...BASE, input: varied, outDir: path.join(tmp, 'partial'),
    adaptAuto: true, adaptLow: 3,
  });
  assert.equal(partial.params.adaptLow, 3);
  assert.deepEqual(partial.params.adaptAutoFilled, ['high']);

  const manualDir = path.join(tmp, 'manual');
  const manual = await run({
    ...BASE, input: varied, outDir: manualDir,
    adaptLow: ADAPTIVE_DEFAULTS.adaptLow, adaptHigh: ADAPTIVE_DEFAULTS.adaptHigh,
  });
  const explicitDir = path.join(tmp, 'explicit');
  const explicit = await run({
    ...BASE, input: varied, outDir: explicitDir,
    adaptAuto: true,
    adaptLow: ADAPTIVE_DEFAULTS.adaptLow, adaptHigh: ADAPTIVE_DEFAULTS.adaptHigh,
  });
  assert.deepEqual(explicit.params.adaptAutoFilled, []);
  assert.equal(explicit.params.adaptLow, ADAPTIVE_DEFAULTS.adaptLow);
  assert.equal(explicit.params.adaptHigh, ADAPTIVE_DEFAULTS.adaptHigh);
  assert.deepEqual(explicit.summary, manual.summary);
  assert.deepEqual(explicit.sheets, manual.sheets);
});

test('全片无活动差异时自动阈值退回默认，不放大噪点', async () => {
  const manifest = await run({
    ...BASE, input: flat, outDir: path.join(tmp, 'flat'),
    adaptAuto: true,
  });
  assert.equal(manifest.params.adaptAuto, true);
  assert.equal(manifest.params.adaptLow, ADAPTIVE_DEFAULTS.adaptLow);
  assert.equal(manifest.params.adaptHigh, ADAPTIVE_DEFAULTS.adaptHigh);
  assert.deepEqual(manifest.params.adaptAutoFilled, []);
});

test('CLI --adapt-auto 生效并写入存档', async () => {
  const outDir = path.join(tmp, 'cli');
  await exec(process.execPath, [
    'bin/cli.mjs', varied, '-o', outDir,
    '--adaptive', '--adapt-auto', '--dry-run', '--quiet',
    '--cell', '160x90', '--min-fps', '2', '--max-fps', '20',
  ], { windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.params.adaptAuto, true);
  assert.deepEqual(manifest.params.adaptAutoFilled, ['low', 'high']);
  assert.equal(manifest.imagesWritten, false);
});
