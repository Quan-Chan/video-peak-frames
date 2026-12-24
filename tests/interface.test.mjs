import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { ffmpegPath, ensureBinaries } from '../src/probe.js';
import { run } from '../src/pipeline.js';

const exec = promisify(execFile);
let tmp;
let src;

const BASE = {
  cellWidth: 160, cellHeight: 90, layout: '2x2', gap: 2,
  format: 'jpg', quality: 80, annotate: true,
  framesPerSheet: 4, slotsPerSecond: 20, noiseFloor: 0, quiet: true,
};

before(async () => {
  await ensureBinaries();
  tmp = await mkdtemp(path.join(os.tmpdir(), 'vpf-iface-'));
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

test('结构化错误：参数、输入与预算不可行都有明确 code', async () => {
  await assert.rejects(
    () => run({ ...BASE, input: src, outDir: path.join(tmp, 'e1'), layout: 'bad' }),
    (error) => error.code === 'E_OPTION'
  );
  await assert.rejects(
    () => run({ ...BASE, input: path.join(tmp, 'nope.mp4'), outDir: path.join(tmp, 'e2') }),
    (error) => error.code === 'E_INPUT'
  );
  await assert.rejects(
    () => run({
      ...BASE, input: src, outDir: path.join(tmp, 'e3'),
      budget: true, budgetFps: 240, minFps: 1, maxFps: 240,
    }),
    (error) => error.code === 'E_BUDGET_INFEASIBLE'
  );
});

test('进度与图片 Buffer 回调：事件完整、图片可用、产物与默认路径逐字节一致', async () => {
  const plainDir = path.join(tmp, 'plain');
  const cbDir = path.join(tmp, 'cb');
  const plain = await run({ ...BASE, input: src, outDir: plainDir });
  const progress = [];
  const sheets = [];
  const cb = await run({
    ...BASE, input: src, outDir: cbDir,
    onProgress: (event) => progress.push(event),
    onSheet: (sheet) => sheets.push(sheet),
  });

  assert.equal(progress.length, cb.sheets.length);
  assert.deepEqual(progress.map((p) => p.sheet), cb.sheets.map((_, i) => i + 1));
  assert.ok(progress.every((p) => p.sheets === cb.sheets.length && p.filled === 4));
  assert.equal(sheets.length, cb.sheets.length);
  for (const sheet of sheets) {
    assert.ok(Buffer.isBuffer(sheet.buffer));
    assert.equal(sheet.buffer[0], 0xFF);
    assert.equal(sheet.buffer[1], 0xD8);
    const meta = await sharp(sheet.buffer).metadata();
    assert.equal(meta.width, cb.output.canvas[0]);
    assert.equal(meta.height, cb.output.canvas[1]);
  }

  const files = (await readdir(plainDir)).filter((f) => f.endsWith('.jpg')).sort();
  for (const file of files) {
    assert.deepEqual(
      await readFile(path.join(plainDir, file)),
      await readFile(path.join(cbDir, file)),
      `带回调的产物应与默认产物逐字节一致：${file}`
    );
  }
});

test('AbortSignal：中止后以 E_ABORTED 结束并清理临时文件', async () => {
  const controller = new AbortController();
  const outDir = path.join(tmp, 'abort');
  await assert.rejects(
    () => run({
      ...BASE, input: src, outDir, signal: controller.signal,
      onProgress: () => controller.abort(),
    }),
    (error) => error.code === 'E_ABORTED'
  );
  const files = await readdir(outDir);
  assert.ok(!files.some((f) => f.startsWith('.manifest')), `存在临时文件：${files.join(', ')}`);
});

test('缓冲池复用不改变输出：连续两次运行产物逐字节一致', async () => {
  const a = path.join(tmp, 'pool-a');
  const b = path.join(tmp, 'pool-b');
  await run({ ...BASE, input: src, outDir: a });
  await run({ ...BASE, input: src, outDir: b });
  const files = (await readdir(a)).filter((f) => f.endsWith('.jpg')).sort();
  assert.ok(files.length > 0);
  for (const file of files) {
    assert.deepEqual(await readFile(path.join(a, file)), await readFile(path.join(b, file)));
  }
});
