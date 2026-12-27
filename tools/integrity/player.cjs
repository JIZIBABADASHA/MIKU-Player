'use strict';
// Independent behavioral checks. Pass the delivered checkout as argv[2].
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const root = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const { Player } = require(path.join(root, 'mac/app/main/player.js'));
const turn = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function make() {
  const tracks = new Map('ABCDXY'.split('').map(id => [id, { id, title: id, duration: 120, codec: 'FLAC' }]));
  const engine = Object.assign(new EventEmitter(), {
    position: 0, loads: [], invalidateNext() {},
    async load(t, pos, play) { this.loads.push(t.id); this.track = t; this.isPlaying = this._wantPlay = !!play; this.isLoaded = true; },
    pause() { this.isPlaying = this._wantPlay = false; },
    resume() { this.isPlaying = this._wantPlay = true; },
    stop() { this.isLoaded = this.isPlaying = this._wantPlay = false; this.track = null; }
  });
  Object.defineProperty(engine, 'wantedPlay', { get() { return !!this._wantPlay; } });
  const settings = { autoContinue: 'off', repeat: 'off', queue: [], queueIndex: -1 };
  // offline: songs whose library folder is not there (an unplugged drive), by id (LIB-18)
  const offline = new Set();
  const lib = { getTrack: id => tracks.get(id), offlineRootOf: t => t && offline.has(t.id) ? '/Volumes/X' : null, offlineRoots: () => offline.size ? ['/Volumes/X'] : [] };
  const player = new Player(engine, lib, settings);
  return { player, engine, tracks, settings, offline };
}
test('rescan retains the current occurrence of a repeated track', async () => {
  const { player: p, engine: e, tracks } = make();
  await p.playList(['B', 'A', 'D', 'A', 'C'], 3, false);
  tracks.delete('B'); p.validate();
  assert.equal(p.index, 2); assert.equal(p.peekNext().id, 'C');
  await p.next(); assert.equal(e.track.id, 'C');
});
test('unshuffle does not restore removed library entries', async () => {
  const { player: p, engine: e, tracks } = make();
  await p.playList(['A', 'B', 'C', 'D'], 0, false);
  p.setShuffle(true); tracks.delete('B'); p.validate(); p.setShuffle(false);
  assert.deepEqual(p.queue, ['A', 'C', 'D']);
  await p.next(); assert.equal(e.track.id, 'C');
});
for (const outcome of ['success', 'failure']) {
  for (const next of ['new track', 'stop']) {
    test(`old CD ${outcome} has no effect after ${next}`, async () => {
      const { player: p, engine: e, tracks } = make();
      const d = deferred(); tracks.get('A').codec = 'CD';
      p.cd = { prepare: () => d.promise }; const errors = [];
      e.on('failed', message => errors.push(message));
      const waiting = p.playList(['A'], 0, false);
      if (next === 'new track') await p.playList(['B'], 0, false);
      else { p.stopped(); e.stop(); }
      if (outcome === 'success') d.resolve(); else d.reject(new Error('old disc removed'));
      await waiting;
      assert.equal(e.track?.id ?? null, next === 'new track' ? 'B' : null);
      assert.equal(!!e.isPlaying, next === 'new track'); assert.deepEqual(errors, []);
      assert.deepEqual(e.loads, next === 'new track' ? ['B'] : []);
    });
  }
}
test('two requests for the same CD track still have separate identities', async () => {
  const { player: p, engine: e, tracks } = make();
  const old = deferred(), recent = deferred(); let calls = 0;
  tracks.get('A').codec = 'CD'; p.cd = { prepare: () => (++calls === 1 ? old : recent).promise };
  const errors = []; e.on('failed', message => errors.push(message));
  const first = p.playList(['A'], 0, false), second = p.playList(['A'], 0, false);
  recent.resolve(); await second; old.reject(new Error('superseded request')); await first;
  assert.equal(e.track.id, 'A'); assert.equal(e.isPlaying, true);
  assert.deepEqual(e.loads, ['A']); assert.deepEqual(errors, []);
});
test('old radio result cannot enter a same-length replacement queue; new radio still works', async () => {
  const { player: p } = make();
  const old = deferred(), newer = deferred(); let calls = 0;
  p.continuation = { id: 'radio', ask: () => (++calls === 1 ? old : newer).promise };
  await p.playList(['A'], 0, false, 0, { ext: 'radio' }); await turn();
  await p.playList(['B'], 0, false); old.resolve(['X']);
  for (let i = 0; i < 5; i++) await turn();
  assert.deepEqual(p.queue, ['B']);
  await p.playList(['C'], 0, false, 0, { ext: 'radio' });
  for (let i = 0; i < 5; i++) await turn();
  newer.resolve(['Y']); for (let i = 0; i < 5; i++) await turn();
  assert.deepEqual(p.queue, ['C', 'Y']);
});
// Continuation implementations may leave timeout timers alive; report real assertions first,
// then exit only after node:test finishes. This file does not force a successful exit status.
test('new radio can be asked while the old radio still waits', async () => {
  const { player: p } = make(); const old = deferred(), newer = deferred(); let calls = 0;
  p.continuation = { id: 'radio', ask: () => (++calls === 1 ? old : newer).promise };
  await p.playList(['A'], 0, false, 0, { ext: 'radio' }); await turn();
  await p.playList(['C'], 0, false, 0, { ext: 'radio' }); await turn();
  assert.equal(calls, 2);
  old.resolve(['X']); for (let i = 0; i < 3; i++) await turn();
  assert.deepEqual(p.queue, ['C']);
  newer.resolve(['Y']); for (let i = 0; i < 3; i++) await turn();
  assert.deepEqual(p.queue, ['C', 'Y']);
});
test('index updates share an immutable queue snapshot; structural edits persist a new one', async () => {
  const { player: p, settings: s } = make();
  await p.playList(Array(100000).fill('A'), 0, false);
  const original = s.queue;
  for (let i = 0; i < 100; i++) await p.next();
  assert.equal(s.queue, original); assert.equal(s.queueIndex, 100);
  p.add(['B'], false); assert.notEqual(s.queue, original);
  assert.equal(original.length, 100000); assert.deepEqual(s.queue, p.queue);
  p.move(100000, 101); assert.deepEqual(s.queue, p.queue);
  p.remove(101); assert.deepEqual(s.queue, p.queue);
  p.clearUpcoming(); assert.deepEqual(s.queue, p.queue);
  p.setShuffle(true); p.setShuffle(false); assert.deepEqual(s.queue, p.queue);
});
test('resuming a paused-loaded song starts its play record and continuation once', async () => {
  const { player: p, engine: e } = make(); const played = [];
  p.on('played', t => played.push(t.id));
  await p.playList(['A', 'B'], 0, false); e.pause(); await p.next();
  assert.equal(p.playing, null); assert.equal(e.track.id, 'B'); assert.equal(e.isPlaying, false);
  const asks = []; p.ensureAutoNext = random => asks.push(random);
  await p.toggle(); assert.equal(p.playing?.id, 'B'); assert.equal(asks.length, 1);
  await p.toggle(); await p.toggle(); assert.equal(asks.length, 1);
  await p.playList(['C'], 0, false); assert.deepEqual(played, ['A', 'B']);
});
for (const wanted of [false, true]) test(`load reports its final play intent (${wanted})`, async () => {
  const { player: p, engine: e, tracks } = make(); const finish = deferred();
  e.load = async (t, pos, play) => {
    e.track = t; e._wantPlay = play; e.isLoading = true;
    await finish.promise; e.isLoading = false; e.isLoaded = true; e.isPlaying = e._wantPlay;
  };
  p.queue = ['A']; p.index = 0;
  const loading = p.load(tracks.get('A'), 0, !wanted);
  if (wanted) e.resume(); else e.pause();
  finish.resolve(); await loading;
  assert.equal(p.playing?.id ?? null, wanted ? 'A' : null);
});
for (const next of [false, true]) test('large library insertion, play next=' + next, async () => {
  const { player: p, settings: s } = make();
  await p.playList(['A', 'B'], 0, false);
  p.setShuffle(true);
  p.continuedFrom = 1;
  p.add(Array(250000).fill('X'), next);
  assert.equal(p.queue.length, 250002);
  assert.equal(p.queue[0], 'A');
  assert.equal(p.queue[next ? 250001 : 1], 'B');
  assert.equal(p.continuedFrom, next ? 250001 : 1);
  assert.deepEqual(s.queue, p.queue);
  p.setShuffle(false);
  assert.equal(p.queue.length, 250002);
  assert.equal(p.queue.filter(id => id === 'X').length, 250000);
});
test('removing the second duplicate keeps the first in its original position after unshuffle', async () => {
  const { player: p } = make();
  await p.playList(['A', 'B', 'A', 'C'], 3, false);
  p.setShuffle(true);
  p.remove(2);
  p.setShuffle(false);
  assert.deepEqual(p.queue, ['A', 'B', 'C']);
  assert.equal(p.index, 2);
});
test('unchanged queue keeps its preload and accepts in-flight radio after a metadata refresh', async () => {
  const { player: p, engine: e, tracks, settings } = make();
  const answer = deferred();
  p.continuation = { id: 'test', ask: () => answer.promise };
  await p.playList(['A'], 0, false, 0, { ext: 'test' });
  const saved = settings.queue;
  let invalidated = 0;
  e.invalidateNext = () => invalidated++;
  tracks.delete('D'); p.validate();
  assert.equal(invalidated, 0); assert.equal(settings.queue, saved);
  answer.resolve(['B', 'C']); await turn();
  assert.deepEqual(p.queue, ['A', 'B', 'C']);
  tracks.delete('B'); p.validate();
  assert.equal(invalidated, 2); assert.equal(p.peekNext().id, 'C');
});

test('refresh only invalidates changed next-track metadata', async () => {
  const { player: p, engine: e, tracks, settings } = make();
  await p.playList(['A', 'B', 'C'], 0, false);
  let n = 0;
  e.invalidateNext = () => n++;
  const saved = settings.queue, next = e.peekNext();
  tracks.get('C').title = 'new title'; p.validate();
  assert.equal(n, 0);
  next.rgTrack = -3; p.validate(); p.validate();
  assert.equal(n, 1); assert.equal(saved, settings.queue);
  e.peekNext();
  tracks.set('B', { ...next, mtime: 17, title: 'new file' }); p.validate();
  assert.equal(n, 2); assert.equal(e.peekNext().mtime, 17);
});
test('removing several selected queue rows at once matches removing them one by one', async () => {
  const one = make(), many = make();
  for (const m of [one, many]) await m.player.playList(['A', 'B', 'C', 'D', 'X', 'Y'], 2, false);
  for (const i of [5, 3, 1]) one.player.remove(i);
  let told = 0; many.player.changedQueue = () => told++;
  many.player.remove([1, 3, 5, 3, 99]);
  assert.deepEqual(many.player.queue, one.player.queue); assert.deepEqual(many.player.queue, ['A', 'C', 'X']);
  assert.equal(many.player.index, one.player.index); assert.equal(many.player.index, 1);
  assert.equal(told, 1); assert.deepEqual(many.settings.queue, many.player.queue);
});
test('songs on an unplugged drive are passed over and not played (LIB-18)', async () => {
  const { player: p, engine: e, offline } = make();
  const errors = []; e.on('failed', m => errors.push(m));
  for (const id of 'BC') offline.add(id);
  await p.playList(['A', 'B', 'C', 'D'], 1, false);
  assert.equal(e.loads.length, 0); assert.equal(errors.length, 1); assert.deepEqual(p.queue, []);
  await p.playList(['A', 'B', 'C', 'D'], 0, false);
  assert.equal(p.peekNext().id, 'D');
  await p.next(); assert.equal(e.track.id, 'D');
  await p.previous(); assert.equal(e.track.id, 'A');
  await p.jumpTo(2); assert.equal(p.index, 0); assert.equal(errors.length, 2);
  const loads = e.loads.length;
  await p.playList(['B', 'C'], -1, false); assert.equal(e.loads.length, loads); assert.equal(errors.length, 3);
  offline.clear();
  await p.playList(['A', 'B', 'C', 'D'], 1, false); assert.equal(e.track.id, 'B');
});
test('removing the playing row with others moves on to the next remaining song', async () => {
  const { player: p, engine: e } = make();
  await p.playList(['A', 'B', 'C', 'D'], 1, false);
  p.remove([1, 2]);
  assert.deepEqual(p.queue, ['A', 'D']); assert.equal(p.index, 1);
  await turn(); assert.equal(e.track.id, 'D');
});
