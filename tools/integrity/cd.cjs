'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { test } = require('node:test');
const checkout = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const base = path.join(checkout, 'mac/app/main');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-review-cd-'));
for (const id of ['common', 'converter', 'ffmpeg']) {
  const filename = require.resolve(path.join(base, id));
  require.cache[filename] = { id: filename, filename, loaded: true,
    exports: { AppPaths: { Root: work }, Log: { error() {}, info() {} }, RateGate: class {} } };
}
const { CdService } = require(path.join(base, 'cd.js'));
test('interrupted preallocated cache is reread, then reusable after completion', async t => {
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const track = { id: 'A', trackNo: 1, path: path.join(work, '01.wav'), codec: 'CD', title: 'synthetic CD' };
  const disc = { cacheDir: work, tracks: [track], toc: { audio: [{ no: 1, lba: 0 }], endOf: () => 600 } };
  const cd = Object.assign(Object.create(CdService.prototype), { disc, extracts: new Map() });
  let reads = 0;
  cd.readSectors = async (d, lba, n, buf) => { if (++reads === 2) throw new Error('simulated read error'); buf.fill(88); };
  await assert.rejects(cd.prepare(track), /simulated read error/);
  if (cd.chain) await cd.chain;
  assert.equal(cd.isReady(track), false, 'allocated length is not proof of completion');
  const restarted = Object.assign(Object.create(CdService.prototype), { disc, extracts: new Map() });
  assert.equal(restarted.isReady(track), false, 'failure remains incomplete across service restart');
  let retryReads = 0;
  restarted.readSectors = async (d, lba, n, buf) => { retryReads++; buf.fill(88); };
  await restarted.prepare(track); if (restarted.chain) await restarted.chain;
  assert.ok(retryReads > 0, 'retry actually reads the disc');
  const bytes = fs.readFileSync(track.path);
  assert.equal(bytes.length, 44 + 600 * 2352);
  assert.ok(bytes.subarray(44).every(value => value === 88), 'every audio byte was filled');
  assert.equal(restarted.isReady(track), true);
  const final = Object.assign(Object.create(CdService.prototype), { disc, extracts: new Map() });
  final.readSectors = async () => { assert.fail('completed cache should survive restart'); };
  await final.prepare(track); if (final.chain) await final.chain;
  assert.equal(final.isReady(track), true);
  fs.truncateSync(track.path, 100);
  assert.equal(final.isReady(track), false, 'a done record cannot bless a truncated file');
});
test('20 seconds can play while the remaining sectors are still being read', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-cd-progress-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const track = { id: 'B', trackNo: 1, path: path.join(dir, '01.wav'), codec: 'CD', title: 'synthetic progressive CD' };
  const disc = { cacheDir: dir, tracks: [track], toc: { audio: [{ no: 1, lba: 0 }], endOf: () => 75 * 28 } };
  const cd = Object.assign(Object.create(CdService.prototype), { disc, extracts: new Map() });
  let finish; const last = new Promise(r => { finish = r; }); let reads = 0;
  cd.readSectors = async (d, lba, n, buf) => { if (++reads === 7) await last; buf.fill(67); };
  try {
    await cd.prepare(track);
    assert.equal(reads, 7); assert.equal(cd.isReady(track), false);
    assert.ok(cd.extracts.get(track.path).frames >= 44100 * 20);
  } finally { finish(); if (cd.chain) await cd.chain; }
  assert.equal(cd.isReady(track), true);
});
test('short filesystem writes are completed before a cache is marked ready', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-cd-short-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const track = { id: 'C', trackNo: 1, path: path.join(dir, '01.wav'), codec: 'CD', title: 'short writes' };
  const disc = { cacheDir: dir, tracks: [track], toc: { audio: [{ no: 1, lba: 0 }], endOf: () => 75 } };
  const cd = Object.assign(Object.create(CdService.prototype), { disc, extracts: new Map() });
  cd.readSectors = async (d, lba, n, buf) => buf.fill(83);
  const open = fs.promises.open;
  fs.promises.open = async (...args) => {
    const fh = await open(...args);
    if (args[0] !== track.path) return fh;
    return new Proxy(fh, { get(target, key) {
      if (key === 'write') return (buf, offset, length, position) => target.write(buf, offset, Math.min(length, 777), position);
      const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
    } });
  };
  try {
    await cd.prepare(track); if (cd.chain) await cd.chain;
    assert.equal(cd.isReady(track), true);
    assert.ok(fs.readFileSync(track.path).subarray(44).every(v => v === 83));
  } finally { fs.promises.open = open; }
});
