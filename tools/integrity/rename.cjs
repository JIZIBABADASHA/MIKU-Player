'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const { test } = require('node:test');
const checkout = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const source = fs.readFileSync(path.join(checkout, 'mac/app/main/main.js'), 'utf8');
function extract(name) {
  let start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, `locate ${name}; adapt probe if implementation moved`);
  if (source.slice(start - 6, start) === 'async ') start -= 6;
  return source.slice(start, source.indexOf('\n}', start) + 2);
}
function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-review-rename-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = name => path.join(dir, name);
  const s = { favorites: ['a'], playlists: [{ tracks: ['a', 'b', 'a'] }], recent: ['a', 'b'], lyricOffsets: { a: 1, b: 2 } };
  const { moveFiles } = require(path.join(checkout, 'mac/app/main/file-moves.js'));
  const cx = { fs, path, require, moveFiles, moveFilesAsync: async files => moveFiles(files), S: s, hash: f => path.basename(f, '.flac'),
    player: { renameIds(map) { cx.queue = ['a', 'b', 'a'].map(id => map.get(id) || id); } },
    Log: { info() {}, error() {} }, saveSoon() {}, post() {},
    LyricsService: { cacheFile: id => file(id + '.json') } };
  vm.runInNewContext(extract('renameFiles') + '\n' + extract('moveTrackIds'), cx);
  return { dir, file, s, cx, json: v => JSON.parse(JSON.stringify(v)) };
}
test('blocked rename dependency cannot overwrite an original file', async t => {
  const { dir, file, cx } = sandbox(t);
  for (const name of ['A', 'B', 'C']) fs.writeFileSync(file(name + '.flac'), name);
  const failed = [];
  const moved = await cx.renameFiles([[{ path: file('A.flac') }, 'B.flac'], [{ path: file('B.flac') }, 'C.flac']], failed);
  const payloads = fs.readdirSync(dir).map(name => fs.readFileSync(file(name), 'utf8'));
  for (const payload of ['A', 'B', 'C']) assert.ok(payloads.includes(payload), `original ${payload} survives`);
  for (const [from, to] of Object.entries(moved)) assert.equal(fs.readFileSync(to, 'utf8'), path.basename(from, '.flac'));
  assert.ok(failed.length > 0);
});
test('swapping files also swaps lyrics, caches and state without chained remapping', async t => {
  const { file, s, cx, json } = sandbox(t);
  for (const name of ['A', 'B']) {
    for (const ext of ['.flac', '.lrc', '.txt']) fs.writeFileSync(file(name + ext), name + ext);
    fs.writeFileSync(file(name.toLowerCase() + '.json'), name + ' cache');
  }
  const failed = [];
  const moved = await cx.renameFiles([[{ path: file('A.flac') }, 'B.flac'], [{ path: file('B.flac') }, 'A.flac']], failed);
  cx.moveTrackIds(moved);
  assert.deepEqual(json(failed), []);
  for (const [to, original] of [['A', 'B'], ['B', 'A']]) {
    for (const ext of ['.flac', '.lrc', '.txt']) assert.equal(fs.readFileSync(file(to + ext), 'utf8'), original + ext);
    assert.equal(fs.readFileSync(file(to.toLowerCase() + '.json'), 'utf8'), original + ' cache');
  }
  assert.deepEqual(json(s.favorites), ['b']);
  assert.deepEqual(json(s.playlists[0].tracks), ['b', 'a', 'b']);
  assert.deepEqual(json(s.recent), ['b', 'a']);
  assert.deepEqual(json(s.lyricOffsets), { a: 2, b: 1 });
  assert.deepEqual(json(cx.queue), ['b', 'a', 'b']);
});
test('three-file cycles preserve every payload and lyric', async t => {
  const { file, cx, json } = sandbox(t);
  for (const name of ['A', 'B', 'C']) for (const ext of ['.flac', '.lrc']) fs.writeFileSync(file(name + ext), name);
  const failed = [];
  await cx.renameFiles([['A', 'B'], ['B', 'C'], ['C', 'A']].map(([a, b]) => [{ path: file(a + '.flac') }, b + '.flac']), failed);
  assert.deepEqual(json(failed), []);
  for (const [to, original] of [['B', 'A'], ['C', 'B'], ['A', 'C']])
    for (const ext of ['.flac', '.lrc']) assert.equal(fs.readFileSync(file(to + ext), 'utf8'), original);
});
for (const phase of ['park', 'commit', 'rollback', 'race']) test(`failed ${phase} never overwrites or loses payloads`, async t => {
  const { dir, file, cx } = sandbox(t);
  for (const n of ['A', 'B']) fs.writeFileSync(file(n + '.flac'), n);
  const native = fs.linkSync; let once = false;
  fs.linkSync = (from, to) => {
    if (phase === 'park' && from === file('B.flac')) throw new Error('injected parking failure');
    if (['commit', 'rollback'].includes(phase) && from.includes('.miku-rename-') && to === file('A.flac') && (phase === 'rollback' || !once)) {
      once = true; throw new Error('injected destination failure');
    }
    if (phase === 'race' && from.includes('.miku-rename-') && to === file('B.flac') && !once) {
      once = true; fs.writeFileSync(to, 'new external file', { flag: 'wx' });
    }
    return native(from, to);
  };
  t.after(() => { fs.linkSync = native; });
  const errors = [], moved = await cx.renameFiles([[{ path: file('A.flac') }, 'B.flac'], [{ path: file('B.flac') }, 'A.flac']], errors);
  const payloads = fs.readdirSync(dir).map(n => fs.readFileSync(file(n), 'utf8'));
  assert.ok(payloads.includes('A') && payloads.includes('B'));
  assert.deepEqual(Object.keys(moved), []); assert.ok(errors.length > 0);
  assert.ok(fs.readdirSync(dir).every(n => n.endsWith('.flac')), 'parked audio remains discoverable');
  if (phase === 'race') assert.equal(fs.readFileSync(file('B.flac'), 'utf8'), 'new external file');
  if (['rollback', 'race'].includes(phase)) assert.ok(errors.some(e => e.error.includes('.miku-rename-')), 'retained recovery path is reported');
  if (['park', 'commit'].includes(phase)) {
    assert.equal(fs.readFileSync(file('A.flac'), 'utf8'), 'A'); assert.equal(fs.readFileSync(file('B.flac'), 'utf8'), 'B');
  }
});
for (const after of [false, true]) test(`unlink error (after removal=${after}) retains every original payload`, async t => {
  const { dir, file, cx } = sandbox(t);
  for (const n of ['A', 'B']) fs.writeFileSync(file(n + '.flac'), n);
  const unlink = fs.unlinkSync; let injected = false;
  fs.unlinkSync = from => {
    if (from === file('A.flac') && !injected) {
      injected = true; if (after) unlink(from); throw new Error('uncertain unlink result');
    }
    return unlink(from);
  };
  t.after(() => { fs.unlinkSync = unlink; });
  const errors = [];
  await cx.renameFiles([[{ path: file('A.flac') }, 'B.flac'], [{ path: file('B.flac') }, 'A.flac']], errors);
  const payloads = fs.readdirSync(dir).map(n => fs.readFileSync(file(n), 'utf8'));
  assert.ok(payloads.includes('A') && payloads.includes('B')); assert.ok(errors.length > 0);
  fs.unlinkSync = unlink; // the fixture cleanup is not part of failure injection
});
test('rereading a swapped album preserves each original import time', async () => {
  const source = fs.readFileSync(path.join(checkout, 'mac/app/main/library.js'), 'utf8');
  const start = source.indexOf('  async rereadAlbumNow(');
  assert.ok(start >= 0);
  const method = source.slice(start, source.indexOf('\n  }', start) + 4).replace('async rereadAlbumNow', 'async function');
  const a = '/synthetic/album/A.flac', b = '/synthetic/album/B.flac';
  const tracks = [{ path: a, added: 11 }, { path: b, added: 22 }]; let saved;
  const lib = { progress: {}, byId: new Map(tracks.map(t => [t.path, t])), folderArt: {},
    getAlbum: () => ({ tracks }), scanFolder: async (d, files) => { files.push({ path: a }, { path: b }); },
    build(list) { this.byId = new Map(list.map(t => [t.path.toLowerCase(), t])); },
    save: async list => { saved = list; }, emit() {}, getTrack(id) { return this.byId.get(id); } };
  const run = vm.runInNewContext('(' + method + ')', { path, lc: s => s.toLowerCase(), msToTicks: n => n, hash: s => s,
    readTrack: async f => ({ path: f.path, albumId: 'album' }) });
  await run.call(lib, 'album', { [a]: b, [b]: a });
  assert.equal(saved.find(t => t.path === a).added, 22);
  assert.equal(saved.find(t => t.path === b).added, 11);
});
test('volumes without hard links still support safe batch swaps', async t => {
  const { file, cx, json } = sandbox(t);
  fs.writeFileSync(file('A.flac'), 'A'); fs.writeFileSync(file('B.flac'), 'B');
  const link = fs.linkSync;
  fs.linkSync = () => { throw Object.assign(new Error('unsupported link'), { code: 'ENOTSUP' }); };
  t.after(() => { fs.linkSync = link; });
  const errors = [];
  const moved = await cx.renameFiles([[{ path: file('A.flac') }, 'B.flac'], [{ path: file('B.flac') }, 'A.flac']], errors);
  assert.deepEqual(json(errors), []); assert.equal(Object.keys(moved).length, 2);
  assert.equal(fs.readFileSync(file('A.flac'), 'utf8'), 'B'); assert.equal(fs.readFileSync(file('B.flac'), 'utf8'), 'A');
});
for (const fault of ['short write', 'disk full', 'source changed during flush', 'target replaced during flush']) {
  test('exclusive copy: ' + fault, t => {
    const { file, cx } = sandbox(t);
    const from = file('track.flac'), to = file('renamed.flac');
    const payload = Buffer.alloc(300001, 0x56);
    fs.writeFileSync(from, payload);
    const original = { linkSync: fs.linkSync, writeSync: fs.writeSync, fsyncSync: fs.fsyncSync };
    let triggered = false, copies = 0;
    fs.linkSync = () => { throw Object.assign(new Error('unsupported link'), { code: 'ENOTSUP' }); };
    fs.writeSync = (fd, buf, start, length) => {
      if (fault === 'disk full') { triggered = true; throw Object.assign(new Error('full'), { code: 'ENOSPC' }); }
      if (fault === 'short write') { triggered = true; length = Math.min(4096, length); }
      return original.writeSync(fd, buf, start, length);
    };
    fs.fsyncSync = fd => {
      original.fsyncSync(fd); copies++;
      if (fault === 'source changed during flush') { triggered = true; fs.appendFileSync(from, 'x'); }
      if (fault === 'target replaced during flush') {
        triggered = true;
        const temp = to;
        fs.unlinkSync(temp); fs.writeFileSync(temp, 'external');
      }
    };
    try {
      const run = () => cx.moveFiles([{ from, to }]);
      if (fault === 'short write') {
        run(); assert.deepEqual(fs.readFileSync(to), payload); assert.equal(copies, 1);
      } else {
        assert.throws(run, { code: fault === 'disk full' ? 'ENOSPC' : 'EBUSY' });
        assert.deepEqual(fs.readFileSync(from), fault.startsWith('source') ? Buffer.concat([payload, Buffer.from('x')]) : payload);
        if (fault.startsWith('target')) assert.equal(fs.readFileSync(to, 'utf8'), 'external');
        else assert.ok(fs.existsSync(to), 'a partial copy is reported, never used to replace the source');
      }
      assert.ok(triggered);
    } finally { Object.assign(fs, original); }
  });
}
test('the real worker completes swaps and rejects occupied destinations', async t => {
  const { file } = sandbox(t);
  const { moveFilesAsync } = require(path.join(checkout, 'mac/app/main/file-moves.js'));
  fs.writeFileSync(file('A.flac'), 'A'); fs.writeFileSync(file('B.flac'), 'B');
  await moveFilesAsync([{ from: file('A.flac'), to: file('B.flac') }, { from: file('B.flac'), to: file('A.flac') }]);
  assert.equal(fs.readFileSync(file('A.flac'), 'utf8'), 'B');
  await assert.rejects(moveFilesAsync([{ from: file('A.flac'), to: file('B.flac') }]));
  assert.equal(fs.readFileSync(file('A.flac'), 'utf8'), 'B'); assert.equal(fs.readFileSync(file('B.flac'), 'utf8'), 'A');
});
test('watcher changes wait through an edit and survive a cancelled refresh', async () => {
  const source = fs.readFileSync(path.join(checkout, 'mac/app/main/library.js'), 'utf8');
  const get = name => { const a = source.indexOf('  async ' + name + '('); assert.ok(a >= 0); return source.slice(a, source.indexOf('\n  }', a) + 4).replace('async ' + name, 'async function'); };
  let scheduled = 0, reads = 0;
  const context = { setTimeout: () => { scheduled++; return 1; }, fs, under: () => true, Log: { error() {} } };
  const settle = vm.runInNewContext('(' + get('settle') + ')', context);
  const pending = { shallow: new Set(['/synthetic/album']), deep: new Set(), all: false };
  const lib = { changes: pending, progress: {}, scanToken: 0, s: { folders: [] }, editing: () => true,
    dirty() { return this.changes || (this.changes = { shallow: new Set(), deep: new Set(), all: false }); },
    touched() { scheduled++; }, refresh: async () => { reads++; lib.scanToken++; } };
  await settle.call(lib); assert.equal(reads, 0); assert.equal(lib.changes, pending); assert.ok(scheduled > 0);
  lib.editing = () => false; await settle.call(lib);
  assert.equal(reads, 1); assert.ok(lib.changes.shallow.has('/synthetic/album'));
});
test('unrelated destination lyrics stop the batch without changing audio or either lyric', async t => {
  const { file, cx } = sandbox(t);
  const names = ['A.flac', 'B.flac', 'A.lrc', 'C.lrc'];
  for (const name of names) fs.writeFileSync(file(name), name);
  const errors = [];
  const moved = await cx.renameFiles([[{ path: file('A.flac') }, 'C.flac'], [{ path: file('B.flac') }, 'D.flac']], errors);
  assert.equal(Object.keys(moved).length, 0);
  assert.ok(errors.some(e => e.error.includes('C.lrc')));
  for (const name of names) assert.equal(fs.readFileSync(file(name), 'utf8'), name);
});
