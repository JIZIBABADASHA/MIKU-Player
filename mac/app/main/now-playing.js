'use strict';
// MIKU in macOS's Now Playing (Control Center, the menu bar's 正在播放, the lock screen). macOS sends the keyboard's
// ⏯ ⏭ ⏮ keys, a Bluetooth headset's buttons and those panels' own buttons to the app that is "now playing", with no
// permission to ask for. MIKU's audio plays in its helpers, not in a page, so Chromium never puts MIKU there: a small
// helper app (mac/native/nowplaying.mm, "MIKU" with MIKU's icon) does, and passes the commands back.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { Log } = require('./common');

const CANDIDATES = [
  process.resourcesPath && path.join(process.resourcesPath, '..', 'Frameworks', 'MIKU Now Playing.app', 'Contents', 'MacOS', 'MIKU'),
  path.join(__dirname, '..', '..', 'build', 'native', `miku-nowplaying-${process.arch}`)];

class NowPlaying {
  constructor(onCommand) {
    this.onCommand = onCommand;
    this.exe = CANDIDATES.find(p => p && fs.existsSync(p)) || null;
    this.proc = null; this.last = {}; this.artFor = undefined; this.restarts = 0;
  }
  start() {
    if (!this.exe || this.proc) return;
    let proc;
    try { proc = this.proc = spawn(this.exe, [], { stdio: ['pipe', 'pipe', 'ignore'] }); } catch (e) { Log.error('Now Playing', e); return; }
    let buf = '';
    proc.stdout.on('data', d => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        try { this.onCommand(JSON.parse(line)); } catch (e) { Log.error('Now Playing command', e); }
      }
    });
    proc.stdin.on('error', () => { });
    proc.on('error', e => Log.error('Now Playing', e));
    proc.on('exit', code => {
      if (this.proc !== proc) return;
      this.proc = null; this.last = {}; this.artFor = undefined;
      if (this.stopped || ++this.restarts > 3) return;
      Log.info('Now Playing helper exited (' + code + '), restarting');
      setTimeout(() => this.start(), 2000);
    });
  }
  stop() { this.stopped = true; if (this.proc) { try { this.proc.stdin.end(); } catch { } this.proc = null; } }
  send(m) { if (this.proc) try { this.proc.stdin.write(JSON.stringify(m) + '\n'); } catch { } }

  /**
   * What plays: { key, title, artist, album, duration, pos, playing } or null. Called on every state change and tick;
   * only a change of track or play state, or a jump in position (a seek), reaches the helper (macOS extrapolates the
   * position from the rate in between).
   */
  update(s) {
    if (!this.proc) return;
    const L = this.last;
    if (!s) { if (L.key !== null) { this.send({ clear: true }); this.last = { key: null }; this.artFor = undefined; } return; }
    const now = Date.now();
    const expected = L.playing ? L.pos + (now - L.at) / 1000 : L.pos;
    const changed = s.key !== L.key || s.title !== L.title || s.artist !== L.artist || s.album !== L.album;
    if (!changed && s.playing === L.playing && Math.abs(s.duration - L.duration) < 0.5 && Math.abs(s.pos - expected) < 1.5) return;
    const m = { pos: s.pos, playing: s.playing, duration: s.duration || 0 };
    if (changed) Object.assign(m, { title: s.title || '', artist: s.artist || '', album: s.album || '' });
    this.send(m);
    this.last = { ...s, at: now };
  }
  /** The cover of what plays (JPEG/PNG bytes, or null), once per track. */
  setArt(key, bytes) {
    if (!this.proc || this.artFor === key) return;
    this.artFor = key;
    this.send({ art: bytes && bytes.length ? Buffer.from(bytes).toString('base64') : '' });
  }
}

module.exports = { NowPlaying };
