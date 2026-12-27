'use strict';
// Queue, shuffle and repeat on top of the audio engine (port of Player.cs)
const { EventEmitter } = require('events');

const shuffled = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

class Player extends EventEmitter {
  constructor(engine, lib, s) {
    super();
    this.engine = engine; this.lib = lib; this.s = s;
    this.queue = (s.queue || []).slice();
    this.index = Math.min(Math.max(s.queueIndex ?? -1, -1), this.queue.length - 1);
    this.unshuffled = null;
    this.failures = 0;
    this.loadVersion = 0;
    this.queueVersion = 0; this.savedQueueVersion = -1;
    // a module that chooses what plays when the queue runs out (its continuation: { id, ask(played, source, chosen) }),
    // and where the queue goes on with what it chose (「佇列播完後」 handed to it: its Smart Playlist), -1: nowhere
    this.continuation = null;
    this.continuedFrom = s.queueContinuedFrom >= 0 && s.queueContinuedFrom < this.queue.length ? s.queueContinuedFrom : -1;   // kept with the queue
    this.asking = false;
    this.playing = null;            // the track playing now, reported ('played') once it is left
    this.playingSource = null;
    // Only an engine request can make a preload stale. Host queries must not overwrite its snapshot.
    this.preload = null;
    engine.peekNext = () => {
      const next = this.peekNext();
      if (!next) this.preload = null;
      else if (!this.preload || this.preload.id !== next.id) this.preload = { ...next };
      return next;
    };
    engine.on('trackStarted', t => this.onGapless(t));
    engine.on('ended', () => this.onEnded());
  }
  get current() { return this.index >= 0 && this.index < this.queue.length ? this.lib.getTrack(this.queue[this.index]) : null; }
  persist(queueChanged = false) {
    if (queueChanged) this.queueVersion++;
    if (this.savedQueueVersion !== this.queueVersion) {
      this.s.queue = this.queue.slice(); this.savedQueueVersion = this.queueVersion;
    }
    this.s.queueIndex = this.index; this.s.queueContinuedFrom = this.continuedFrom;
  }
  changedQueue() { this.emit('queue'); }
  changedNow() { this.emit('now'); }

  /**
   * The queue position after i in dir (+1 / −1) whose song can be played: songs in a library folder that is offline
   * (an unplugged drive) are passed over (LIB-18). −1 when there is none; with wrap the queue goes round (and may come
   * back to i).
   */
  step(i, dir, wrap) {
    const n = this.queue.length;
    for (let k = 0; k < n; k++) {
      i += dir;
      if (i < 0 || i >= n) { if (!wrap) return -1; i = ((i % n) + n) % n; }
      if (!this.lib.offlineRootOf(this.lib.getTrack(this.queue[i]))) return i;
    }
    return -1;
  }
  offlineMessage(t, root) { return `「${t.title}」所在的資料夾（${root}）目前不在，外接裝置可能沒有接上`; }

  peekNext() {
    if (!this.queue.length) return null;
    if (this.s.repeat === 'one') return this.current;
    const n = this.step(this.index, 1, this.s.repeat === 'all');   // songs on an unplugged drive are passed over (LIB-18)
    if (n < 0) return null;
    const t = this.lib.getTrack(this.queue[n]);
    // a CD track not yet copied off the disc can't be preloaded for gapless
    if (t && t.remote && this.remote && !this.remote.isReady(t)) return null;   // a song of the PC not copied here yet (being fetched now)
    return t && t.codec === 'CD' && this.cd && !this.cd.isReady(t) ? null : t;
  }
  onGapless(t) {
    this.preload = null;
    this.left(this.playing ? this.playing.duration || 0 : 0, false, false);
    this.started(t);
    if (!(this.s.repeat === 'one' && this.current && this.current.id === t.id)) {
      const n = this.index + 1 < this.queue.length ? this.index + 1 : 0;
      if (n < this.queue.length && this.queue[n] === t.id) this.index = n;
      else { const i = this.queue.indexOf(t.id); if (i >= 0) this.index = i; }
    }
    this.failures = 0;
    this.persist(); this.changedNow(); this.changedQueue();
    this.ensureAutoNext();
  }
  onEnded() {
    this.left(this.playing ? this.playing.duration || this.engine.position : this.engine.position, false, false);
    this.ensureAutoNext();
    let next = null;
    if (this.queue.length) {
      if (this.s.repeat === 'one') next = this.current;
      else { const n = this.step(this.index, 1, this.s.repeat === 'all'); if (n >= 0) { this.index = n; next = this.current; } }
    }
    this.persist();
    if (next) this.load(next, 0, true);
    else { this.s.resumePosition = 0; this.engine.stop(); this.engine.pausedAt = 0; }
    this.changedQueue(); this.changedNow();
  }

  /** back: the listener went back to this track (previous): the one playing is left, not skipped. */
  async load(t, pos, play, back = false) {
    if (!t) return;
    const root = this.lib.offlineRootOf(t);
    if (root) { this.engine.emit('failed', this.offlineMessage(t, root)); this.changedNow(); return; }
    const version = ++this.loadVersion, engine = this.engine;
    const active = () => this.loadVersion === version && this.engine === engine && this.current?.id === t.id;
    // another track replaces the one playing: the listener moved on (the same one again: a reload, not a leave)
    if (this.playing && this.playing.id !== t.id) this.left(this.engine.position, !back, false, back);
    this.changedNow();
    if (t.codec === 'CD' && this.cd) {
      // a track of the disc in the drive: copied into the cache first, playback starts once 20 s are there
      try { await this.cd.prepare(t); }
      catch (e) { if (!active()) return; engine.stop(); engine.emit('failed', `無法播放「${t.title}」：${e.message}`); this.changedNow(); return; }
      if (!active()) return;
    }
    if (t.remote && this.remote) {
      // a song of the Windows PC's library (遠端音樂庫): copied here first, the next two while it plays
      const next = [1, 2].map(k => this.index + k < this.queue.length ? this.lib.getTrack(this.queue[this.index + k]) : null);
      try { await this.remote.prepare(t, next); }
      catch (e) {
        if (!active()) return;
        this.engine.stop(); this.engine.emit('failed', `無法播放「${t.title}」：${e.message}`); this.changedNow(); return;
      }
      if (!active()) return;
    }
    if (!active()) return;
    await engine.load(t, pos, play);
    if (!active()) return;
    // loaded paused (previous / next while paused): a module going on with the queue is still asked if this is its last
    // track, or nothing comes after it when play goes on; no random songs until it plays
    if (this.engine.isLoaded) { this.failures = 0; if (this.engine.wantedPlay) { this.started(t); this.ensureAutoNext(); } else this.ensureAutoNext(false); }
    // only when this very load failed: a load replaced by a newer one (output switch, reopening) must not skip ahead
    else if (play && this.engine.loadFailed && !this.engine.lastFailureWasDevice && this.engine.track === t && ++this.failures < 3) {
      // unreadable file: move on rather than stalling the queue
      let next = null;
      if (this.index + 1 < this.queue.length) { this.index++; next = this.current; }
      if (next) { this.persist(); this.changedQueue(); await this.load(next, 0, true); }
      else if (this.continuation) {
        // the queue's last track (e.g. a Smart Playlist pick the DAC can't play): the module is asked for the next one
        // and it plays, instead of the queue stopping there for good
        this.advanceWhenAdded = true;
        this.ensureAutoNext(false);
      }
    }
    // not opened for another reason (the DAC refused this track's format …): playback stays on it, but a module going on
    // with the queue is still asked, so the next track is there to skip to instead of the queue ending here
    else if (!this.engine.isLoaded && this.continuation) this.ensureAutoNext(false);
    this.changedNow();
  }

  // ───────────── commands ─────────────
  playList(ids, start, shuffle, at = 0, source = null) {
    const list = (ids || []).filter(id => this.lib.getTrack(id));
    if (!list.length) return;
    this.s.queueSource = source || null;   // who made the list (a module's page): shown by the player bar; none clears it
    this.continuedFrom = -1;
    this.emptyAsks = 0; this.advanceWhenAdded = false;
    const explicit = start >= 0;
    start = Math.min(Math.max(start, 0), list.length - 1);
    // a song on an unplugged drive is not played (LIB-18): the queue stays as it was
    const chosen = explicit && this.lib.getTrack(list[start]), root = chosen && this.lib.offlineRootOf(chosen);
    if (root) { this.engine.emit('failed', this.offlineMessage(chosen, root)); return; }
    if (list.every(id => this.lib.offlineRootOf(this.lib.getTrack(id)))) {
      this.engine.emit('failed', `這些歌所在的資料夾目前不在（${this.lib.offlineRoots().join('、')}），外接裝置可能沒有接上`);
      return;
    }
    this.s.shuffle = shuffle;
    if (shuffle) {
      this.unshuffled = list.slice();
      const order = shuffled(list);
      if (explicit) { order.splice(order.indexOf(list[start]), 1); order.unshift(list[start]); }
      this.queue = order; this.index = 0;
    } else { this.unshuffled = null; this.queue = list; this.index = start; }
    // not chosen (the list from its top, or shuffled): the first song that can be played
    if (this.lib.offlineRootOf(this.current)) this.index = this.step(this.index, 1, true);
    this.engine.invalidateNext();
    this.persist(true); this.changedQueue();
    return this.load(this.current, at > 0 ? at : 0, true);
  }
  jumpTo(i) {
    if (i < 0 || i >= this.queue.length) return;
    const t = this.lib.getTrack(this.queue[i]), root = this.lib.offlineRootOf(t);
    if (root) { this.engine.emit('failed', this.offlineMessage(t, root)); return; }
    this.index = i;
    this.engine.invalidateNext(); this.persist(); this.changedQueue();
    return this.load(this.current, 0, true);
  }
  next() {
    if (!this.queue.length) return;
    const n = this.step(this.index, 1, this.s.repeat !== 'off');
    if (n < 0) return;
    this.index = n;
    this.engine.invalidateNext(); this.persist(); this.changedQueue();
    // a track still opening counts as playing (wantedPlay): a quick second Next must not leave the next one paused
    return this.load(this.current, 0, this.engine.wantedPlay || !this.engine.track);
  }
  previous() {
    if (this.engine.position > 3 && this.engine.track) return this.engine.seek(0);
    if (!this.queue.length) return;
    const n = this.step(this.index, -1, this.s.repeat === 'all');
    if (n < 0) return this.engine.seek(0);
    this.index = n;
    this.engine.invalidateNext(); this.persist(); this.changedQueue();
    return this.load(this.current, 0, this.engine.wantedPlay || !this.engine.track, true);
  }
  async toggle() {
    const e = this.engine;
    if (e.isLoaded) {
      if (e.isPlaying) e.pause();
      else { await e.resume(); if (this.engine === e) this.startedOnPlay(); }
      return;
    }
    const t = this.current;
    if (!t) return;
    const same = !!e.track && e.track.id === t.id;
    // the track is still opening: Space flips what that load does (play ↔ pause) at the place it opens, instead of
    // starting over at a position saved earlier
    if (same && e.isLoading) return this.load(t, e.wantedPos, !e.wantedPlay);
    // its place where the engine has it (a failed load, a restarted helper); the saved one only when nothing is open
    return this.load(t, same ? e.position : this.s.resumePosition || 0, true);
  }
  seek(pos) {
    const e = this.engine;
    if (e.isLoaded) return e.seek(pos);
    this.s.resumePosition = pos;
    const t = this.current;
    if (!t) return;
    // a load in flight goes on as it was going to (playing or paused), from the new place
    return this.load(t, pos, !!(e.isLoading && e.track && e.track.id === t.id && e.wantedPlay));
  }
  // A library can exceed V8's argument limit for push(...ids) and splice(...ids).
  insertTracks(valid, playNext = false) {
    if (playNext && this.index >= 0) {
      const at = this.index + 1;
      this.queue = this.queue.slice(0, at).concat(valid, this.queue.slice(at));
      if (this.continuedFrom > this.index) this.continuedFrom += valid.length;   // played next, before the Smart Playlist's part
    } else for (const id of valid) this.queue.push(id);
    if (this.index < 0 && this.queue.length) this.index = 0;
    if (this.unshuffled) for (const id of valid) this.unshuffled.push(id);
  }
  add(ids, playNext) {
    this.insertTracks((ids || []).filter(id => this.lib.getTrack(id)), playNext);
    this.engine.invalidateNext(); this.persist(true); this.changedQueue();
  }
  /** One index, or several (the queue's selected rows): taken out at once, told and saved once. */
  remove(is) {
    const at = [...new Set(Array.isArray(is) ? is : [is])].filter(i => Number.isInteger(i) && i >= 0 && i < this.queue.length).sort((a, b) => b - a);
    if (!at.length) return;
    let wasCurrent = false;
    for (const i of at) {   // from the end, so the indices still to go stay where they were
      if (i === this.index) wasCurrent = true;
      const id = this.queue[i];
      if (this.unshuffled) {
        let occurrence = 0;
        for (let j = 0; j <= i; j++) if (this.queue[j] === id) occurrence++;
        const k = this.unshuffled.findIndex(x => x === id && --occurrence === 0);
        if (k >= 0) this.unshuffled.splice(k, 1);
      }
      this.queue.splice(i, 1);
      if (i < this.index) this.index--;
      if (this.index >= this.queue.length) this.index = this.queue.length - 1;
      if (i < this.continuedFrom) this.continuedFrom--;
      if (this.continuedFrom >= this.queue.length) this.continuedFrom = -1;
    }
    this.engine.invalidateNext(); this.persist(true); this.changedQueue();
    if (wasCurrent) { const t = this.current; if (t) this.load(t, 0, this.engine.wantedPlay); else { this.left(this.engine.position, true, false); this.engine.stop(); } }
    // the queue may now end with the track playing: a module going on with it is asked at once (a track it had
    // picked taken out, e.g. after a 👎: the next pick knows it), not only when the track is over; paused too
    else if (this.engine.isLoaded) this.ensureAutoNext(false);
  }
  move(from, to) {
    if (from < 0 || from >= this.queue.length || to < 0 || to >= this.queue.length || from === to) return;
    const [id] = this.queue.splice(from, 1);
    this.queue.splice(to, 0, id);
    if (this.index === from) this.index = to;
    else if (from < this.index && to >= this.index) this.index--;
    else if (from > this.index && to <= this.index) this.index++;
    if (this.continuedFrom >= 0) {
      if (from < this.continuedFrom && to >= this.continuedFrom) this.continuedFrom--;
      else if (from >= this.continuedFrom && to < this.continuedFrom) this.continuedFrom++;
    }
    this.engine.invalidateNext(); this.persist(true); this.changedQueue();
  }
  clearUpcoming() {
    this.queue = this.index >= 0 && this.index < this.queue.length ? this.queue.slice(0, this.index + 1) : [];
    this.unshuffled = null;
    if (this.continuedFrom > this.index) this.continuedFrom = -1;
    this.engine.invalidateNext(); this.persist(true); this.changedQueue();
  }
  setShuffle(on) {
    if (on === !!this.s.shuffle) return;
    this.s.shuffle = on;
    const cur = this.index >= 0 && this.index < this.queue.length ? this.queue[this.index] : null;
    const occurrence = cur == null ? 0 : this.queue.slice(0, this.index + 1).filter(id => id === cur).length;
    if (on) {
      this.unshuffled = this.queue.slice();
      this.queue = this.queue.slice(0, this.index + 1).concat(shuffled(this.queue.slice(this.index + 1)));
    } else if (this.unshuffled) {
      this.queue = this.unshuffled; this.unshuffled = null;
      let seen = 0;
      this.index = cur == null ? -1 : this.queue.findIndex(id => id === cur && ++seen === occurrence);
    }
    this.engine.invalidateNext(); this.persist(true); this.changedQueue();
  }
  setRepeat(mode) {
    this.s.repeat = mode === 'all' || mode === 'one' ? mode : 'off';
    this.engine.invalidateNext(); this.changedQueue();
    if (this.engine.isPlaying) this.ensureAutoNext();
  }
  /**
   * Auto continue: when the last song in the queue is playing, add more so playback never stops: what a module chooses
   * (「佇列播完後」 = similar, or the queue is the module's own list, e.g. its radio), or a random album or a few random
   * songs from the library (albums / songs played recently are avoided while there are others left).
   * random false: only a module going on with the queue is asked (its end changed while a track plays or is paused); no random songs yet.
   */
  ensureAutoNext(random = true) {
    if (this.s.repeat !== 'off') return;
    const mode = this.s.autoContinue, src = this.s.queueSource, c = this.continuation;
    const chosen = mode === 'similar' && !!c;
    if (chosen || (c && src && src.ext && src.ext === c.id)) { this.askContinuation(chosen, src); return; }
    if (random) this.addRandom(mode === 'similar' ? 'tracks' : mode);   // similar without its module: random songs
  }
  /** Asks the module what comes after the last track and adds it; random songs when it has none and 「佇列播完後」 chose it. */
  askContinuation(chosen, src) {
    if (!this.queue.length || this.index < this.queue.length - 1 || this.asking?.version === this.queueVersion) return;
    const played = this.queue.slice(Math.max(0, this.index + 1 - 50), this.index + 1), count = this.queue.length;
    const continuation = this.continuation, request = { version: this.queueVersion };
    this.asking = request;
    const ask = continuation.ask;
    let timeout;
    Promise.race([Promise.resolve().then(() => ask(played, src, chosen)), new Promise(r => { timeout = setTimeout(() => r(null), 10000); })])
      .catch(e => { require('./common').Log.error('[ext] continue', e); return null; })
      .then(add => {
        clearTimeout(timeout);
        if (this.asking !== request) return; // a replacement radio already has its own request
        this.asking = null;
        if (request.version !== this.queueVersion || this.queue.length !== count || this.index !== count - 1 || this.continuation !== continuation || this.s.repeat !== 'off' || (chosen && this.s.autoContinue !== 'similar')) {
          // the queue changed meanwhile (a pick taken out after a vote): asked again if it still ends at the track playing
          if (this.queue.length && this.index === this.queue.length - 1 && (this.engine.isLoaded || this.advanceWhenAdded)) this.ensureAutoNext(false);
          return;
        }
        const valid = (add || []).filter(id => this.lib.getTrack(id));
        if (valid.length) {
          if (chosen && this.continuedFrom < 0) this.continuedFrom = this.queue.length;   // the module's own list (a radio) is all its own already
          this.insertTracks(valid);
          this.emptyAsks = 0;
          this.engine.invalidateNext(); this.persist(true); this.changedQueue();
          // the track before could not be opened: go on with what was just added
          if (this.advanceWhenAdded && !this.engine.isLoaded && this.index + 1 < this.queue.length) this.jumpTo(this.index + 1);
          this.advanceWhenAdded = false;
        } else if (chosen) this.addRandom('tracks');
        else this.retryContinuation();
      });
  }
  /**
   * The module had nothing to add for its own list (a radio): asked again a little later, a few times, while the queue
   * still ends at the track playing. Before, one empty answer (e.g. while it was busy) left the queue stuck.
   */
  retryContinuation() {
    const n = this.emptyAsks = (this.emptyAsks || 0) + 1;
    require('./common').Log.info(`[ext] continue: nothing added (${n})`);
    if (n > 3) { this.advanceWhenAdded = false; return; }
    const count = this.queue.length, version = this.queueVersion;
    setTimeout(() => {
      if (this.queueVersion === version && this.queue.length === count && this.index === count - 1 && (this.engine.isLoaded || this.advanceWhenAdded)) this.ensureAutoNext(false);
    }, 5000 * n);
  }
  addRandom(mode) {
    if (mode !== 'albums' && mode !== 'tracks') return;
    if (!this.queue.length || this.index < this.queue.length - 1) return;
    const cur = this.current;
    const recent = new Set([...(this.s.recent || []).slice(0, 150), ...this.queue.slice(-300)]);
    // files the library could not read (no duration: damaged, empty, not audio) never play and so never become
    // recent: left in, the "fresh" picks would end up made of them
    const albums = this.lib.albumList().map(a => ({ id: a.id, tracks: a.tracks.filter(t => t.duration > 0) })).filter(a => a.tracks.length);
    if (!albums.length) return;
    const pickOne = arr => arr[Math.floor(Math.random() * arr.length)];
    let add;
    if (mode === 'albums') {
      let others = albums.filter(a => !cur || a.id !== cur.albumId);
      if (!others.length) others = albums;
      const fresh = others.filter(a => !a.tracks.some(t => recent.has(t.id)));
      add = pickOne(fresh.length ? fresh : others).tracks.map(t => t.id);
    } else {
      const all = albums.flatMap(a => a.tracks).filter(t => !cur || t.id !== cur.id);
      if (!all.length) return;
      const fresh = all.filter(t => !recent.has(t.id));
      add = shuffled(fresh.length ? fresh : all).slice(0, 5).map(t => t.id);
    }
    this.insertTracks(add);
    this.engine.invalidateNext(); this.persist(true); this.changedQueue();
  }
  started(t) { this.playing = t; this.playingSource = this.s.queueSource || null; }
  /** A song opened paused starts its play record when it is actually resumed (as on Windows). */
  startedOnPlay() {
    const t = this.engine.track;
    if (!t || t.id === 'yt-live' || this.playing || this.current?.id !== t.id || !this.engine.isLoaded || !this.engine.wantedPlay) return;
    this.started(t); this.ensureAutoNext();
  }
  /**
   * The track playing is left: reported once ('played': track, seconds, skipped, stopped, the queue's source then, and
   * back: the listener went back to the previous track, not skipped).
   */
  left(seconds, skipped, stopped, back = false) {
    const t = this.playing, src = this.playingSource;
    this.playing = null;
    if (!t || t.id === 'yt-live') return;
    try { this.emit('played', t, Math.max(0, seconds || 0), skipped, stopped, src, back); } catch (e) { require('./common').Log.error('[player] played', e); }
  }
  /** Playback was stopped (the stop button, a live stream taking over, MIKU quitting): the track playing is reported as stopped. */
  stopped() { this.loadVersion++; this.queueVersion++; this.left(this.engine.position, false, true); }
  validate() {
    // A refresh of unrelated metadata must not discard a decoder or a radio response.
    if (this.queue.every(id => this.lib.getTrack(id)) &&
        (!this.unshuffled || this.unshuffled.every(id => this.lib.getTrack(id)))) {
      const old = this.preload;
      if (old) {
        const next = this.peekNext();
        if (!next || ['id', 'path', 'mtime', 'size', 'title', 'artist', 'album', 'albumId', 'codec', 'duration',
          'start', 'length', 'sampleRate', 'channels', 'bits', 'rgTrack', 'rgAlbum', 'rgTrackPeak', 'rgAlbumPeak']
          .some(key => old[key] !== next[key])) {
          this.preload = null;
          this.engine.invalidateNext();
        }
      }
      return;
    }
    this.preload = null;
    const cur = this.index >= 0 && this.index < this.queue.length ? this.queue[this.index] : null;
    const beforeCurrent = this.queue.slice(0, Math.max(0, this.index)).filter(id => this.lib.getTrack(id)).length;
    if (cur && !this.lib.getTrack(cur)) this.loadVersion++;
    // the Smart Playlist's part starts where it did, less the entries dropped before it (a tag edit or a rescan changes
    // the library and so comes here: the boundary must not go with it)
    if (this.continuedFrom >= 0) {
      const before = this.queue.slice(0, this.continuedFrom).filter(id => this.lib.getTrack(id)).length;
      const any = this.queue.slice(this.continuedFrom).some(id => this.lib.getTrack(id));
      this.continuedFrom = any ? before : -1;
    }
    this.queue = this.queue.filter(id => this.lib.getTrack(id));
    if (this.unshuffled) this.unshuffled = this.unshuffled.filter(id => this.lib.getTrack(id));
    this.index = this.queue.length ? Math.min(beforeCurrent, this.queue.length - 1) : -1;
    this.engine.invalidateNext();
    this.persist(true); this.changedQueue();
  }
  /** Track ids follow their files' paths: renamed files get new ids in the queue. */
  renameIds(map) {
    const m = id => map.get(id) || id;
    this.queue = this.queue.map(m);
    if (this.unshuffled) this.unshuffled = this.unshuffled.map(m);
    this.persist(true);
  }
  /** Loads the current track again at `pos` (after its file was rewritten, e.g. new tags). */
  reload(pos, play) { this.engine.invalidateNext(); return this.load(this.current, pos, play); }
  saveState() { this.persist(); if (this.engine.track && this.engine.track.id !== 'yt-live') this.s.resumePosition = this.engine.position; }
}

module.exports = { Player };
