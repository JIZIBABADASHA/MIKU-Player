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
  const cx = { fs, path, require, renameDir: null, moveFiles, moveFilesAsync: async files => moveFiles(files), S: s, hash: f => path.basename(f, '.flac'),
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

for (const phase of ['linked', 'parked', 'half-swapped', 'copied', 'partial-copy', 'double-copy', 'changed-copy']) test('restart after abrupt process exit: ' + phase, async t => {
  const { file, dir } = sandbox(t);
  const mod = path.join(checkout, 'mac/app/main/file-moves.js');
  const a = file('A.flac'), b = file('B.flac'), journal = file('journal');
  fs.writeFileSync(a, 'one'); fs.writeFileSync(b, 'two');
  const child = require('node:child_process').spawnSync(process.execPath, ['-e', `
    const [mod, phase, a, b, journal] = process.argv.slice(1);
    const fs = require('node:fs'), { moveFiles } = require(mod);
    const unlink = fs.unlinkSync; let calls = 0;
    if (phase === 'copied' || phase.endsWith('-copy')) fs.linkSync = () => { throw Object.assign(new Error(), { code: 'ENOTSUP' }); };
    if (phase === 'partial-copy' || phase === 'changed-copy') {
      const write = fs.writeSync;
      fs.writeSync = (fd, data, ...args) => {
        if (!Buffer.isBuffer(data) || data.length !== 256 * 1024) return write(fd, data, ...args);
        write(fd, data, 0, 1);
        process.exit(75);
      };
    }
    fs.unlinkSync = path => {
      if (phase === 'linked' || phase === 'double-copy') process.exit(75);
      unlink(path);
      if (++calls === (phase === 'parked' ? 1 : 3)) process.exit(75);
    };
    moveFiles([{ from: a, to: b }, { from: b, to: a }], journal);
  `, mod, phase, a, b, journal]);
  assert.equal(child.status, 75, child.stderr.toString());
  const { moveFilesAsync } = require(mod);
  if (phase === 'changed-copy') {
    const other = file(fs.readdirSync(dir).find(n => n.includes('.miku-rename-')));
    fs.writeFileSync(other, 'external');
    assert.equal((await moveFilesAsync(null, journal)).length, 1);
    assert.equal(fs.readFileSync(other, 'utf8'), 'external');
    assert.equal(fs.readFileSync(a, 'utf8'), 'one');
    return;
  }
  if (phase === 'half-swapped') {
    fs.writeFileSync(a, 'unrelated', { flag: 'wx' });
    assert.equal((await moveFilesAsync(null, journal)).length, 1);
    assert.equal(fs.readFileSync(a, 'utf8'), 'unrelated'); fs.unlinkSync(a);
  }
  assert.deepEqual(await moveFilesAsync(null, journal), []);
  assert.deepEqual(await moveFilesAsync(null, journal), []);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['A.flac', 'B.flac', 'journal']);
  assert.equal(fs.readFileSync(a, 'utf8'), 'one');
  assert.equal(fs.readFileSync(b, 'utf8'), 'two');
  assert.deepEqual(fs.readdirSync(journal), []);
});

for (const scenario of ['export', 'cancel while scanning', 'collision', 'replace', 'busy', 'changed', 'missing']) test('convert: ' + scenario, async t => {
  const { dir, file, cx } = sandbox(t);
  const track = { id: 'a', path: file('a.flac'), albumId: 'al' };
  fs.writeFileSync(track.path, 'original');
  let began = 0, trashed = 0, editing, reserved;
  const lib = { progress: { scanning: false }, getTrack: () => track, beginEdit() { began++; }, async rereadAlbum() {} };
  const { moveFilesAsync, stillPublished, undoPublish } = require(path.join(checkout, 'mac/app/main/file-moves.js'));
  const blocked = ['busy', 'changed', 'missing'].includes(scenario);
  Object.assign(cx, { lib, moveFilesAsync, stillPublished, undoPublish, tagsBusy: new Set(), AbortController, setTimeout, ff: { Ffmpeg: { path: 'stub' } },
    L: a => a.ids, engine: {}, player: { peekNext: () => null }, S: { folders: [] }, moveTrackIds() {},
    shell: { async trashItem(src) {
      trashed++;
      if (scenario === 'changed') fs.writeFileSync(file('a.wav'), 'modified by someone else');
      if (scenario === 'missing') fs.unlinkSync(src);
      if (blocked) throw new Error('recycling failed');
    } },
    Converter: { options: () => ({}), ext: () => '.wav', safeName: x => x, async convert(src, target) {
      editing = lib.editing();
      reserved = vm.runInContext('convertInputs.has(' + JSON.stringify(src.path.toLowerCase()) + ')', cx);
      fs.writeFileSync(target, 'converted');
      if (scenario === 'cancel while scanning') {
        lib.progress.scanning = true;
        setTimeout(() => vm.runInContext('convertJob.abort()', cx), 5);
      }
      if (scenario === 'collision') fs.writeFileSync(file('a.wav'), 'external');
    } } });
  vm.runInContext(source.slice(source.indexOf('let convertJob = null;'), source.indexOf('function moveTrackIds(')), cx);
  const result = await cx.convertJobRun({ ids: ['a'], mode: scenario === 'export' ? 'export' : 'replace', dir });
  assert.equal(editing, false); assert.equal(reserved, scenario !== 'export');
  assert.equal(lib.editing(), false); assert.equal(vm.runInContext('convertInputs.size', cx), 0);
  assert.equal(began, Number(blocked || ['replace', 'collision'].includes(scenario)));
  assert.equal(trashed, Number(blocked || scenario === 'replace'));
  assert.equal(result.cancelled, scenario === 'cancel while scanning');
  assert.equal(result.done, Number(['export', 'replace'].includes(scenario)));
  assert.equal(result.failed.length, Number(blocked || scenario === 'collision'));
  if (scenario !== 'missing') assert.equal(fs.readFileSync(track.path, 'utf8'), 'original');
  assert.ok(!fs.readdirSync(dir).some(f => f.endsWith('.miku-new')));
  if (result.cancelled || scenario === 'busy') assert.ok(!fs.existsSync(file('a.wav')));
  else if (scenario === 'changed') {
    assert.equal(fs.readFileSync(file('a.wav'), 'utf8'), 'modified by someone else');
    assert.match(result.failed[0].error, /a.wav/);
  }
  else assert.equal(fs.readFileSync(file('a.wav'), 'utf8'), scenario === 'collision' ? 'external' : 'converted');
});

test('conversion rollback on a volume without hard links checks the copied file identity', t => {
  const { file } = sandbox(t);
  const { moveFiles, stillPublished, undoPublish } = require(path.join(checkout, 'mac/app/main/file-moves.js'));
  const source = file('song.flac'), from = file('tmp.miku-new'), to = file('song.wav');
  fs.writeFileSync(source, 'song'); fs.writeFileSync(from, 'converted');
  const link = fs.linkSync;
  fs.linkSync = () => { throw Object.assign(new Error(), { code: 'ENOTSUP' }); };
  t.after(() => { fs.linkSync = link; });
  const [receipt] = moveFiles([{ from, to, receipt: true }]);
  assert.ok(stillPublished(to, receipt));
  assert.ok(undoPublish(source, to, receipt));
  assert.equal(fs.existsSync(to), false);
  assert.equal(fs.readFileSync(source, 'utf8'), 'song');
});

for (const scenario of ['missing source', 'busy source', 'modified output', 'complete']) test('CUE replacement: ' + scenario, async t => {
  const { file, dir, cx } = sandbox(t);
  const track = { id: 'disc', path: file('disc.flac'), duration: 120, albumId: 'al' };
  const sheet = file('disc.cue');
  fs.writeFileSync(track.path, 'original');
  fs.writeFileSync(sheet, 'FILE disc.flac WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\nTRACK 02 AUDIO\nINDEX 01 01:00:00\n' +
    (scenario === 'missing source' ? 'FILE missing.flac WAVE\nTRACK 03 AUDIO\nINDEX 01 00:00:00' : ''));
  const code = fs.readFileSync(path.join(checkout, 'mac/app/main/converter.js'), 'utf8');
  const cue = vm.runInNewContext(code.slice(code.indexOf('const arg = '), code.indexOf('module.exports =')) +
    '\ncueForAlbum({ tracks: [track] })', { track, fs, path, decodeUnknown: b => b.toString(), Log: cx.Log });
  assert.equal(cue.tracks.length, 2);
  const { moveFilesAsync, stillPublished, undoPublish } = require(path.join(checkout, 'mac/app/main/file-moves.js'));
  const recycled = [];
  Object.assign(cx, { lib: { progress: {}, beginEdit() {}, async rereadAlbum() {}, getTrack() {} },
    stillPublished, undoPublish, tagsBusy: new Set(), AbortController, setTimeout, ff: { Ffmpeg: { path: 'stub' } },
    engine: {}, player: { peekNext: () => null },
    async moveFilesAsync(files) {
      const result = await moveFilesAsync(files);
      if (scenario === 'modified output') fs.writeFileSync(files[0].to, 'edited by another program');
      return result;
    },
    shell: { async trashItem(src) {
      recycled.push(src);
      if (scenario === 'busy source' && src === track.path) throw new Error('in use');
    } },
    Converter: { options: () => ({}), ext: () => '.wav', safeName: x => x,
      async convert(src, target) { fs.writeFileSync(target, 'converted'); } } });
  vm.runInContext(source.slice(source.indexOf('let convertJob = null;'), source.indexOf('function moveTrackIds(')), cx);
  const run = cx.convertJobRun({ mode: 'replace' }, cue);
  if (scenario === 'missing source') {
    await assert.rejects(run, /CUE/);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['disc.cue', 'disc.flac']);
    return;
  }
  const result = await run;
  assert.equal(result.done, scenario === 'modified output' ? 1 : 2);
  assert.equal(result.failed.length > 0, scenario !== 'complete');
  assert.deepEqual(recycled, scenario === 'complete' ? [track.path, sheet] : scenario === 'busy source' ? [track.path] : []);
});
