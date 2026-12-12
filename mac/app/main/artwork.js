'use strict';
// Album / track / artist pictures: local, embedded, online (Apple Music, Deezer, MusicBrainz). Port of Artwork.cs
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { nativeImage } = require('electron');
const { AppPaths, Log, hash, norm, similarity, getJson, getBytes, http, firstArtist, RateGate, UA } = require('./common');
const ff = require('./ffmpeg');

const MissExt = '.miss3';
const Sizes = [64, 128, 256, 384, 512, 768, 1024, 1600, 2400];

const searchCache = new Map();
async function searchJson(url, gate, user = false, signal) {
  if (signal && signal.aborted) throw new Error('cancelled');
  const cached = searchCache.get(url);
  if (cached && cached.expires > Date.now()) return cached.json;
  // Background discovery can wait for its quota; only interactive searches cap that wait.
  if (gate && !user) await gate.wait(false, signal);
  const ac = new AbortController();
  const abort = () => ac.abort();
  if (signal) signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, user ? 8000 : 15000);
  try {
    if (gate && user) await gate.wait(true, ac.signal);
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ac.signal });
    if (!res.ok) return null;
    const json = await res.json();
    const rows = json && (json.results || json.data || json['release-groups']);
    if (Array.isArray(rows)) {
      searchCache.delete(url);
      searchCache.set(url, { expires: Date.now() + (rows.length ? 300000 : 30000), json });
      while (searchCache.size > 256) searchCache.delete(searchCache.keys().next().value);
    }
    return json;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', abort);
  }
}

async function collect(tasks, onResults) {
  return (await Promise.all(tasks.map(async task => {
    const batch = await task;
    if (batch.length && onResults) onResults(batch);
    return batch;
  }))).flat();
}

class Semaphore {
  constructor(n) { this.n = n; this.q = []; }
  async acquire() { if (this.n > 0) { this.n--; return; } await new Promise(r => this.q.push(r)); }
  release() { const r = this.q.shift(); if (r) r(); else this.n++; }
}

function resize(src, size) {
  try {
    const img = nativeImage.createFromBuffer(src);
    if (img.isEmpty()) return src.length > 100 ? src : null; // e.g. WebP: the browser can show the original
    const { width: w, height: h } = img.getSize();
    if (!w || !h) return null;
    const scale = Math.min(1, size / Math.max(w, h));
    const out = scale < 1 ? img.resize({ width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)), quality: 'best' }) : img;
    return out.toJPEG(size >= 1024 ? 94 : 90);
  } catch (e) {
    Log.info('Resize failed (' + e.message + '), serving original image');
    return src.length > 100 ? src : null;
  }
}
/** An album's framing (settings artFrame): "full" or "c:0.37" (a square cut, offset along the long side 0..1). */
function parseFrame(f) {
  if (f === 'full') return { full: true, pos: .5 };
  const m = typeof f === 'string' && /^c:([0-9.]+)$/.exec(f);
  const pos = m ? +m[1] : NaN;
  return pos >= 0 && pos <= 1 ? { full: false, pos } : null;
}
const frameTag = f => { const p = parseFrame(f); return !p ? '' : p.full ? '_ff' : '_c' + Math.round(p.pos * 1000); };
/**
 * How a thumbnail is made from a w×h picture (ArtworkService.Resize on Windows). No framing: at most `size` on the
 * short side (the UI cuts covers square; fitting the long side made a 1280×720 cover 512×288 and blurry), the long side
 * held to 3× the size. Framing: square, the cut the user placed, or the whole picture on a blurred copy of itself.
 */
function thumbPlan(w, h, size, frame) {
  const f = w !== h ? parseFrame(frame) : null;
  if (!f) {
    const k = Math.min(1, size / Math.min(w, h), 3 * size / Math.max(w, h));
    return { kind: 'plain', nw: Math.max(1, Math.round(w * k)), nh: Math.max(1, Math.round(h * k)) };
  }
  const side = Math.min(w, h);
  if (!f.full) {
    const n = Math.min(size, side);
    return { kind: 'crop', side, n, x: Math.round((w - side) * f.pos), y: Math.round((h - side) * f.pos) };
  }
  const n = Math.min(size, Math.max(w, h)), k = n / Math.max(w, h);
  return { kind: 'full', side, n, nw: Math.max(1, Math.round(w * k)), nh: Math.max(1, Math.round(h * k)), cx: (w - side) >> 1, cy: (h - side) >> 1 };
}
/** nativeImage version of a thumbPlan (when FFmpeg is missing or can't read the picture); "full" stays uncut. */
function thumbNative(src, size, frame) {
  try {
    const img = nativeImage.createFromBuffer(src);
    if (img.isEmpty()) return src.length > 100 ? src : null;
    const { width: w, height: h } = img.getSize();
    if (!w || !h) return null;
    let p = thumbPlan(w, h, size, frame), out;
    if (p.kind === 'crop') out = img.crop({ x: p.x, y: p.y, width: p.side, height: p.side }).resize({ width: p.n, height: p.n, quality: 'best' });
    else {
      if (p.kind === 'full') p = thumbPlan(w, h, size, null);
      out = p.nw < w ? img.resize({ width: p.nw, height: p.nh, quality: 'best' }) : img;
    }
    return out.toJPEG(size >= 1024 ? 94 : 90);
  } catch (e) {
    Log.info('Resize failed (' + e.message + '), serving original image');
    return src.length > 100 ? src : null;
  }
}
// Keep expensive image decoding off Electron's main thread. One FFmpeg process handles one thumbnail;
// the ArtworkService gate bounds both the decoded image buffers and the child process count.
async function resizeAsync(src, size, frame) {
  const wh = parseDimensions(src);
  if (!ff.Ffmpeg.path || !wh || !wh[0] || !wh[1]) return thumbNative(src, size, frame);
  const p = thumbPlan(wh[0], wh[1], size, frame);
  const graph = p.kind === 'plain' ? ['-vf', `scale=${p.nw}:${p.nh}`]
    : p.kind === 'crop' ? ['-vf', `crop=${p.side}:${p.side}:${p.x}:${p.y},scale=${p.n}:${p.n}`]
    // backdrop: the middle square made tiny and stretched back up (a cheap, smooth blur), a little darker
    : ['-filter_complex', `[0:v]split[a][b];[a]crop=${p.side}:${p.side}:${p.cx}:${p.cy},scale=12:12,scale=${p.n}:${p.n}:flags=bicubic,`
      + `colorchannelmixer=rr=.78:gg=.78:bb=.78[bg];[b]scale=${p.nw}:${p.nh}[fg];[bg][fg]overlay=${(p.n - p.nw) >> 1}:${(p.n - p.nh) >> 1},format=yuvj420p`];
  const args = ['-hide_banner', '-loglevel', 'error', '-threads', '1', '-filter_threads', '1', '-filter_complex_threads', '1',
    '-i', 'pipe:0', '-frames:v', '1', ...graph,
    '-c:v', 'mjpeg', '-threads', '1', '-q:v', size >= 1024 ? '2' : '3', '-f', 'image2pipe', 'pipe:1'];
  try {
    const bytes = await new Promise((resolve, reject) => {
      const proc = spawn(ff.Ffmpeg.path, args, { stdio: ['pipe', 'pipe', 'ignore'] });
      try { os.setPriority(proc.pid, 10); } catch { }
      const chunks = [];
      let total = 0;
      const timer = setTimeout(() => proc.kill(), 20000);
      proc.stdout.on('data', chunk => {
        total += chunk.length;
        if (total > 24 * 1024 * 1024) proc.kill();
        else chunks.push(chunk);
      });
      proc.stdin.on('error', () => { }); // unsupported input may close the pipe early
      proc.on('error', reject);
      proc.on('close', code => {
        clearTimeout(timer);
        if (code === 0 && total <= 24 * 1024 * 1024 && total > 100) resolve(Buffer.concat(chunks, total));
        else reject(new Error('thumbnail conversion failed'));
      });
      proc.stdin.end(src);
    });
    return bytes;
  } catch {
    return thumbNative(src, size, frame); // preserve formats the bundled FFmpeg cannot decode
  }
}
async function readIfPresent(file) {
  try { return await fs.promises.readFile(file); } catch { return null; }
}
function validImage(buf) {
  try { const img = nativeImage.createFromBuffer(buf); return !img.isEmpty() || /^RIFF....WEBP/s.test(buf.slice(0, 12).toString('latin1')); } catch { return false; }
}

const isRemote = id => typeof id === 'string' && id.includes('~');
const exists = f => { try { fs.accessSync(f); return true; } catch { return false; } };
const recentlyMissed = f => { try { return Date.now() - fs.statSync(f).mtimeMs < 5 * 864e5; } catch { return false; } };
const cleanArtist = s => firstArtist(s).replace(/^[【\[(]+|[】\])]+$/g, '').trim();
const Bracketed = /\s*[(（\[【][^)）\]】]*[)）\]】]/g;
const Joiners = /\s*(?:,|、|&|＆|×|\/|／|\bfeat\.?(?=\s)|\bft\.|\bwith\b)\s*/i;
/** The artist to put in a search: the first name only, without "(CV. …)" (ArtworkService.SearchArtist). */
function searchArtist(s) {
  let first = firstArtist(s);
  const bare = first.replace(Bracketed, '').trim();
  if (bare) first = bare;
  const part = first.split(Joiners).map(p => p.trim()).find(p => p) || first;
  return part.replace(/^[【\[(]+|[】\])]+$/g, '').trim();
}
/**
 * Version of the album picture rules (core.js ART_RULES). 2: the embedded picture wins over a folder picture.
 * 3: thumbnail names carry a stamp of their source files, so a cover changed behind the app's back is made again.
 * 4: a non-square picture is made with its short side at the asked size (sharp where it is cut square), and the
 *    framing picked in the cover view (thumbPlan).
 */
const Rules = 4;
const artistId = name => hash('artist|' + norm(name));

/** Pixel size from the first bytes of a JPEG / PNG / WebP, or null. */
function parseDimensions(b, n = b.length) {
  if (n >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (n >= 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const k = b.toString('latin1', 12, 16);
    if (k === 'VP8 ') return [(b[26] | (b[27] << 8)) & 0x3FFF, (b[28] | (b[29] << 8)) & 0x3FFF];
    if (k === 'VP8L') { const v = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24); return [(v & 0x3FFF) + 1, ((v >> 14) & 0x3FFF) + 1]; }
    if (k === 'VP8X') return [1 + (b[24] | (b[25] << 8) | (b[26] << 16)), 1 + (b[27] | (b[28] << 8) | (b[29] << 16))];
    return null;
  }
  if (n >= 4 && b[0] === 0xFF && b[1] === 0xD8) {
    let i = 2;
    while (i + 9 < n) {
      if (b[i] !== 0xFF) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xFF) { i++; continue; }
      if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
      const len = (b[i + 2] << 8) | b[i + 3];
      if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) return [(b[i + 7] << 8) | b[i + 8], (b[i + 5] << 8) | b[i + 6]];
      if (len < 2) return null;
      i += 2 + len;
    }
  }
  return null;
}

class ArtworkService extends EventEmitter {
  constructor(lib, settings) {
    super();
    this.lib = lib; this.s = settings;
    this.resizeGate = new Semaphore(1);
    this.onlineGate = new Semaphore(2);
    this.inflight = new Map();
    this.stamps = new Map(); this.stampGen = 0;   // stampOf
    this.onlineInflight = new Map();
    this.dims = new Map();
    lib.on('tracksRead', tracks => this.reread(tracks));
    ArtworkService.dropOldThumbs();
  }

  /** Thumbnails made under older picture rules are deleted once (Art/Thumbs/.rules). */
  static dropOldThumbs() {
    const mark = path.join(AppPaths.Thumbs, '.rules');
    try {
      if (exists(mark) && fs.readFileSync(mark, 'utf8').trim() === String(Rules)) return;
      for (const f of fs.readdirSync(AppPaths.Thumbs)) if (f.endsWith('.jpg')) try { fs.unlinkSync(path.join(AppPaths.Thumbs, f)); } catch { }
      fs.writeFileSync(mark, String(Rules));
    } catch (e) { Log.error('Thumbs', e); }
  }

  /** Tags read again: drop thumbnails made from the old pictures and tell the UI. */
  reread(tracks) {
    for (const id of new Set(tracks.map(t => t.albumId).filter(Boolean))) { this.forgetThumbs('a_' + id); this.emit('updated', 'album', id); }
    for (const t of tracks.filter(t => { const a = this.lib.getAlbum(t.albumId); return !a || a.loose; }).slice(0, 500)) { this.forgetThumbs('t_' + t.id); this.emit('updated', 'track', t.id); }
  }
  overridePath(id) { return path.join(AppPaths.Override, 'a_' + id + '.jpg'); }
  online(name) { return path.join(AppPaths.OnlineArt, name + '.jpg'); }

  /** raw: the picture whole, without the framing picked for it (the cover view). */
  albumAsync(albumId, size, raw = false) {
    const frame = raw ? null : this.frame(albumId);
    return this.cached('a_' + albumId + frameTag(frame), size, () => this.albumSource(albumId), () => this.albumFiles(albumId), frame);
  }
  /** A remote album whose cover is made here: a picture or a cut picked on this computer only. */
  hasLocalRemoteArt(albumId) { return isRemote(albumId) && (exists(this.overridePath(albumId)) || !!this.frame(albumId)); }
  /** The framing picked for an album's cover (settings artFrame), or null. */
  frame(albumId) {
    const f = this.s.artFrame && this.s.artFrame[albumId];
    return parseFrame(f) ? f : null;
  }
  /** Sets (or with null clears) an album's framing; the covers are made again. */
  setFrame(albumId, frame, notify = true) {
    if (!albumId) return;
    if (frame != null && !parseFrame(frame)) frame = null;
    const map = this.s.artFrame || (this.s.artFrame = {});
    if ((map[albumId] || null) === (frame || null)) return;
    if (frame == null) delete map[albumId]; else map[albumId] = frame;
    this.forgetThumbs('a_' + albumId);
    if (notify) this.emit('updated', 'album', albumId);
  }
  trackAsync(trackId, size, raw = false) {
    const t = this.lib.getTrack(trackId);
    if (!t) return Promise.resolve(null);
    const a = this.lib.getAlbum(t.albumId);
    if (a && (!a.loose || exists(this.overridePath(a.id)))) return this.albumAsync(a.id, size, raw);
    return this.cached('t_' + trackId, size, () => this.trackSource(t), () => this.trackFiles(t));
  }

  /**
   * Every file albumSource / trackSource may take the picture from. A thumbnail is only reused while none of them
   * changed: a cover.jpg added to the folder, a file replaced by another version with the same name, or a picture
   * fetched online earlier would otherwise keep showing the old cover at the sizes made before (the album grid),
   * while a size made later (the album page) shows the new one.
   */
  albumFiles(albumId) {
    const a = this.lib.getAlbum(albumId);
    if (!a) return [this.overridePath(albumId)];   // (a remote album's cover made here)
    const files = [this.overridePath(albumId), ...a.tracks.filter(t => t.hasPic).slice(0, 3).map(t => t.path), a.artPath, this.online('a_' + albumId)];
    if (a.loose && a.tracks.length) files.push(this.online('t_' + a.tracks[0].id));
    return files;
  }
  trackFiles(t) {
    const a = this.lib.getAlbum(t.albumId);
    return [this.overridePath(t.albumId), t.hasPic ? t.path : null, a && a.artPath, this.online('t_' + t.id)];
  }
  /** Short stamp of the files' paths, sizes and times; it changes as soon as any of them does. */
  async stamp(files) {
    const parts = await Promise.all(files.map(async f => {
      if (!f) return '-';
      try { const st = await fs.promises.stat(f); return `${f}|${st.size}|${Math.round(st.mtimeMs)}`; } catch { return f + '|'; }
    }));
    return hash(parts.join('\n')).slice(0, 10);
  }

  async albumSource(albumId) {
    const a = this.lib.getAlbum(albumId);
    const ov = this.overridePath(albumId);
    if (!a) {
      // an album of the other computer's library whose cover is made here (設定 → 遠端音樂庫: 封面與裁切 kept here):
      // the picture picked here, else the one there (raw)
      if (!isRemote(albumId)) return null;
      { const image = await readIfPresent(ov); if (image) return image; }
      return this.remoteSource ? this.remoteSource(albumId) : null;
    }
    { const image = await readIfPresent(ov); if (image) return image; }
    // the picture in the files first: it is what the tag editor updates, while an old cover.jpg often stays behind
    for (const t of a.tracks.filter(t => t.hasPic).slice(0, 3)) { const b = await ff.picture(t.path); if (b && b.length > 100) return b; }
    if (a.artPath) { const image = await readIfPresent(a.artPath); if (image) return image; }
    const on = this.online('a_' + albumId);
    { const image = await readIfPresent(on); if (image) return image; }
    if (this.s.onlineArt) (a.loose && a.tracks.length ? this.fetchTrackOnline(a.tracks[0]) : this.fetchAlbumOnline(a)).catch(() => { });
    if (a.loose && a.tracks.length) { const image = await readIfPresent(this.online('t_' + a.tracks[0].id)); if (image) return image; }
    return null;
  }
  async trackSource(t) {
    const ov = this.overridePath(t.albumId);
    { const image = await readIfPresent(ov); if (image) return image; }
    if (t.hasPic) { const b = await ff.picture(t.path); if (b) return b; }
    const a = this.lib.getAlbum(t.albumId);
    if (a && a.artPath) { const image = await readIfPresent(a.artPath); if (image) return image; }
    const on = this.online('t_' + t.id);
    { const image = await readIfPresent(on); if (image) return image; }
    if (this.s.onlineArt) this.fetchTrackOnline(t).catch(() => { });
    return null;
  }

  async cached(key, size, source, files, frame = null) {
    size = Math.min(2400, Math.max(32, size <= 0 ? 600 : size));
    size = Sizes.find(s => s >= size);
    const tag = files ? await this.stampOf(key, files()) : '';
    const thumb = path.join(AppPaths.Thumbs, tag ? `${key}_${tag}_${size}.jpg` : `${key}_${size}.jpg`);
    try { return await fs.promises.readFile(thumb); } catch { }
    if (!this.inflight.has(thumb)) {
      const p = (async () => {
        await this.resizeGate.acquire();
        try {
          const src = await source();
          if (!src) return null;
          const bytes = await resizeAsync(src, size, frame);
          if (bytes) try { await fs.promises.writeFile(thumb, bytes); } catch { }
          return bytes;
        } finally { this.resizeGate.release(); }
      })();
      this.inflight.set(thumb, p);
      p.finally(() => this.inflight.delete(thumb)).catch(() => { });
    }
    return this.inflight.get(thumb);
  }

  /** The stamp of a picture's source files, kept 30 s: a page of covers asks for each one at several sizes, and every
   *  request looked at the same five or six files again. A picture changed by MIKU itself (forgetThumbs) or a source list
   *  that changed (a rescan) is looked at again at once; one changed behind MIKU's back, within 30 s. */
  async stampOf(key, files) {
    const joined = files.map(f => f || '-').join('\n'), now = Date.now(), c = this.stamps.get(key);
    if (c && c.files === joined && now - c.at < 30000) return c.stamp;
    const gen = this.stampGen, stamp = await this.stamp(files);
    if (gen === this.stampGen) {
      if (this.stamps.size > 4096) this.stamps.clear();
      this.stamps.set(key, { files: joined, stamp, at: now });
    }
    return stamp;
  }
  forgetThumbs(key) {
    this.stampGen++;
    // every stamp goes: a loose folder's tracks (t_<track>) show the album's own picture, so its key isn't the only one
    this.stamps.clear();
    try { for (const f of fs.readdirSync(AppPaths.Thumbs)) if (f.startsWith(key + '_')) fs.unlinkSync(path.join(AppPaths.Thumbs, f)); } catch { }
  }

  // ───────────── online lookup ─────────────
  async findAlbumUrl(a) {
    const artist = cleanArtist(a.artist);
    const folder = path.basename(a.folder || '');
    const titles = [];
    if (!a.loose && a.title && a.title.trim()) titles.push(a.title);
    if (folder.trim() && norm(folder) !== norm(a.title)) titles.push(folder);
    for (const title of titles) {
      let c = await this.albumCandidates(artist, title, 12);
      let url = bestAlbum(c, artist, title, false);
      if (url) return url;
      if (artist) { c = await this.albumCandidates('', title, 12); url = bestAlbum(c, artist, title, true); if (url) return url; }
    }
    for (const t of a.tracks.slice(0, 8)) { const url = await this.findSongUrl(t); if (url) return url; }
    return null;
  }
  async findSongUrl(t) {
    const c = await this.songCandidates(cleanArtist(t.artist), t.title, 15);
    let best = 0, url = null;
    for (const x of c) {
      const ts = similarity(t.title, x.title);
      if (ts < 0.8) continue;
      const ars = !t.artist ? 0.5 : Math.max(similarity(t.artist, x.artist), similarity(t.artist, x.artist, false));
      const durOk = t.duration > 0 && x.duration > 0 && Math.abs(t.duration - x.duration) <= 3;
      if (ars < 0.5 && !durOk) continue;
      const score = ts * 0.5 + ars * 0.3 + (durOk ? 0.2 : 0);
      if (score > best) { best = score; url = x.url; }
    }
    return url;
  }

  onlineJob(target, fn) {
    if (recentlyMissed(target + MissExt)) return Promise.resolve(false);
    if (this.onlineInflight.has(target)) return this.onlineInflight.get(target);
    const p = (async () => {
      await this.onlineGate.acquire();
      try {
        const ok = await fn();
        if (!ok) try { fs.writeFileSync(target + MissExt, new Date().toISOString()); } catch { }
        return ok;
      } catch (e) { Log.info('Online art failed: ' + e.message); return false; }
      finally { this.onlineGate.release(); this.onlineInflight.delete(target); }
    })();
    this.onlineInflight.set(target, p);
    return p;
  }

  fetchAlbumOnline(a) {
    const target = this.online('a_' + a.id);
    return this.onlineJob(target, async () => {
      const url = await this.findAlbumUrl(a);
      const ok = !!url && await download(url, target);
      if (ok) { this.forgetThumbs('a_' + a.id); this.emit('updated', 'album', a.id); }
      return ok;
    });
  }
  fetchTrackOnline(t) {
    const target = this.online('t_' + t.id);
    return this.onlineJob(target, async () => {
      let url = await this.findSongUrl(t);
      if (!url) {
        const a = this.lib.getAlbum(t.albumId);
        const folder = a ? path.basename(a.folder || '') : null;
        if (folder && folder.trim()) url = bestAlbum(await this.albumCandidates(cleanArtist(t.artist), folder, 12), cleanArtist(t.artist), folder, false);
      }
      const ok = !!url && await download(url, target);
      if (ok) {
        this.forgetThumbs('t_' + t.id); this.emit('updated', 'track', t.id);
        const a = this.lib.getAlbum(t.albumId);
        if (a) { this.forgetThumbs('a_' + a.id); this.emit('updated', 'album', a.id); }
      }
      return ok;
    });
  }

  async fetchAllMissing(progress, signal, retryMisses = true) {
    const missing = this.lib.albumList().filter(a => !a.artPath && !a.tracks.some(t => t.hasPic) && !exists(this.overridePath(a.id))
      && !exists(this.online('a_' + a.id)) && !(a.loose && a.tracks.length && exists(this.online('t_' + a.tracks[0].id))));
    let done = 0, found = 0;
    for (const a of missing) {
      if (signal && signal.aborted) return;
      if (retryMisses) {
        try { fs.unlinkSync(this.online('a_' + a.id) + MissExt); } catch { }
        if (a.tracks.length) try { fs.unlinkSync(this.online('t_' + a.tracks[0].id) + MissExt); } catch { }
      }
      const ok = a.loose ? await this.fetchTrackOnline(a.tracks[0]) : await this.fetchAlbumOnline(a);
      if (ok) found++;
      progress && progress({ done: ++done, total: missing.length, found });
    }
  }

  // ───────────── manual choice ─────────────
  sourceOf(id) {
    const a = this.lib.getAlbum(id);
    if (exists(this.overridePath(id))) return 'override';
    if (!a) return 'none';
    if (a.tracks.some(t => t.hasPic)) return 'embedded';
    if (a.artPath) return 'folder';
    if (exists(this.online('a_' + id))) return 'online';
    if (a.loose && a.tracks.length && exists(this.online('t_' + a.tracks[0].id))) return 'online';
    return 'none';
  }
  /** Candidates for the picker; part: 'albums' | 'songs' | null (both). Every service is asked at the same time. */
  async candidates(albumId, query, part = null, onResults, signal) {
    const a = this.lib.getAlbum(albumId);
    const albums = part !== 'songs', songs = part !== 'albums';
    const all = [];
    const check = () => { if (signal && signal.aborted) throw new Error('cancelled'); };
    if (query && query.trim()) {
      if (albums) all.push(...await this.albumCandidates('', query, 25, true, onResults, signal));
      check();
      if (songs && (!albums || dedupe(all).length < 12)) all.push(...await this.songCandidates('', query, 15, true, onResults, signal));
    } else if (a) {
      const artist = searchArtist(a.artist);
      const title = a.loose ? path.basename(a.folder || '') : a.title;
      if (albums) {
        all.push(...await this.albumCandidates(artist, title, 20, true, onResults, signal));
        check();
        if (artist && dedupe(all).length < 3) all.push(...await this.albumCandidates('', title, 20, true, onResults, signal));
      }
      check();
      if (songs && (!albums || dedupe(all).length < 12))
        all.push(...(await Promise.all(a.tracks.slice(0, 3).map(t => this.songCandidates(searchArtist(t.artist), t.title, 8, true, onResults, signal)))).flat());
    }
    return dedupe(all).slice(0, 60);
  }

  /** Real pixel sizes of candidate pictures ("1400×1400"), read from the first bytes of each. */
  async dimensions(urls) {
    const list = [...new Set((urls || []).filter(u => typeof u === 'string' && /^https?:\/\//.test(u)))].slice(0, 80);
    const out = {};
    let i = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (i < list.length) {
        const u = list[i++];
        if (this.dims.has(u)) { out[u] = this.dims.get(u); continue; }
        const d = await readDimensions(u);
        if (d) this.dims.set(u, d);
        out[u] = d || '';
      }
    }));
    return out;
  }
  /** The bytes of the picture an album shows now, or null. */
  currentPicture(albumId) { return this.albumSource(albumId); }
  async sourceDims(albumId) {
    try { const b = await this.albumSource(albumId); const wh = b && parseDimensions(b); return wh ? `${wh[0]}×${wh[1]}` : null; } catch { return null; }
  }
  /** A new cover was written into the files: drop MIKU's own pictures for the album, which would hide it. */
  dropStoredArt(albumId) {
    const a = this.lib.getAlbum(albumId);
    try { fs.unlinkSync(this.overridePath(albumId)); } catch { }
    try { fs.unlinkSync(this.online('a_' + albumId)); } catch { }
    if (a && a.tracks.length) try { fs.unlinkSync(this.online('t_' + a.tracks[0].id)); } catch { }
    this.forgetThumbs('a_' + albumId);
    this.emit('updated', 'album', albumId);
  }
  /** The album's id changed (its title was edited): the picture chosen for it goes along. */
  moveStoredArt(oldId, newId) {
    if (!oldId || !newId || oldId === newId) return;
    for (const [from, to] of [[this.overridePath(oldId), this.overridePath(newId)], [this.online('a_' + oldId), this.online('a_' + newId)]])
      try { if (exists(from) && !exists(to)) fs.renameSync(from, to); } catch { }
    this.forgetThumbs('a_' + newId);
    this.emit('updated', 'album', newId);
  }
  async setOverrideFromUrl(id, url) { return this.setOverride(id, await getBytes(url)); }
  setOverride(albumId, bytes) {
    const data = userPicture(bytes);
    fs.mkdirSync(AppPaths.Override, { recursive: true });
    fs.writeFileSync(this.overridePath(albumId), data);
    this.forgetThumbs('a_' + albumId);
    const a = this.lib.getAlbum(albumId);
    if (a) for (const t of a.tracks) this.forgetThumbs('t_' + t.id);
    this.emit('updated', 'album', albumId);
    if (a) for (const t of a.tracks.slice(0, 200)) this.emit('updated', 'track', t.id);
    return true;
  }
  clearOverride(id) { try { fs.unlinkSync(this.overridePath(id)); } catch { } this.forgetThumbs('a_' + id); this.emit('updated', 'album', id); }
  rejectOnline(id) {
    const a = this.lib.getAlbum(id);
    try { fs.unlinkSync(this.online('a_' + id)); } catch { }
    if (a && a.tracks.length) try { fs.unlinkSync(this.online('t_' + a.tracks[0].id)); } catch { }
    this.forgetThumbs('a_' + id);
    this.emit('updated', 'album', id);
  }

  // ───────────── providers ─────────────
  async albumCandidates(artist, title, limit, user = false, onResults, signal) {
    const all = await collect([deezerAlbums(artist, title, limit, user, signal), this.itunes(artist, title, 'album', 'tw', limit, user, signal),
      this.itunes(artist, title, 'album', 'jp', limit, user, signal)], onResults);
    if (all.length < 3 && !(signal && signal.aborted)) {
      const extra = await this.musicBrainz(artist, title, user, signal);
      if (extra.length && onResults) onResults(extra);
      all.push(...extra);
    }
    return all;
  }
  async songCandidates(artist, title, limit, user = false, onResults, signal) {
    // a search the user waits for asks only Apple's jp store (same covers as tw; Apple allows few requests)
    const tasks = [deezerSongs(artist, title, limit, user, signal), this.itunes(artist, title, 'song', 'jp', limit, user, signal)];
    if (!user) tasks.push(this.itunes(artist, title, 'song', 'tw', limit, user, signal));
    return collect(tasks, onResults);
  }
  async itunes(artist, title, entity, country, limit, user = false, signal) {
    const list = [];
    try {
      const term = encodeURIComponent(((artist || '') + ' ' + (title || '')).trim());
      const j = await searchJson(`https://itunes.apple.com/search?term=${term}&entity=${entity}&limit=${limit}&country=${country}`, RateGate.Apple, user, signal);
      for (const e of (j && j.results) || []) {
        const art = e.artworkUrl100;
        if (!art) continue;
        list.push({ url: art.replace('100x100bb', '1600x1600bb'), thumb: art.replace('100x100bb', '300x300bb'), title: entity === 'song' ? e.trackName : e.collectionName,
          artist: e.artistName, source: 'Apple Music' + (country === 'jp' ? ' JP' : ''), size: '1600px', duration: e.trackTimeMillis ? e.trackTimeMillis / 1000 : 0 });
      }
    } catch { }
    return list;
  }
  async musicBrainz(artist, title, user = false, signal) {
    const list = [];
    try {
      const q = `releasegroup:"${title.replace(/"/g, '')}"` + (artist ? ` AND artist:"${artist.replace(/"/g, '')}"` : '');
      const j = await searchJson('https://musicbrainz.org/ws/2/release-group/?fmt=json&limit=8&query=' + encodeURIComponent(q), RateGate.MusicBrainz, user, signal);
      for (const e of (j && j['release-groups']) || []) {
        const name = e['artist-credit'] && e['artist-credit'][0] ? e['artist-credit'][0].name : null;
        list.push({ url: `https://coverartarchive.org/release-group/${e.id}/front-1200`, thumb: `https://coverartarchive.org/release-group/${e.id}/front-250`, title: e.title, artist: name, source: 'MusicBrainz', size: '1200px' });
      }
    } catch { }
    return list;
  }

  // ───────────── artist pictures ─────────────
  artistOverridePath(id) { return path.join(AppPaths.Override, 'r_' + id + '.jpg'); }
  artistAsync(name, size) {
    const id = artistId(name);
    return this.cached('r_' + id, size, async () => {
      const ov = this.artistOverridePath(id);
      { const image = await readIfPresent(ov); if (image) return image; }
      const file = this.online('r_' + id);
      { const image = await readIfPresent(file); if (image) return image; }
      if (this.s.artistImages && this.s.onlineArt) this.fetchArtist(name, id, file).catch(() => { });
      return null;
    });
  }
  artistSourceOf(name) {
    const id = artistId(name);
    if (exists(this.artistOverridePath(id))) return 'override';
    if (exists(this.online('r_' + id))) return 'online';
    return 'none';
  }
  /** Deezer artist photos, then album covers found by the name. */
  async artistCandidates(name, query, onResults, signal) {
    const q = query && query.trim() ? query.trim() : cleanArtist(name);
    if (!q) return [];
    const photos = async () => {
      const list = [];
      try {
        const j = await searchJson('https://api.deezer.com/search/artist?limit=25&q=' + encodeURIComponent(q), null, true, signal);
        for (const e of (j && j.data) || []) {
          const pic = e.picture_xl;
          if (!pic || pic.includes('/artist//')) continue;
          list.push({ url: pic, thumb: e.picture_medium || pic, title: e.name, artist: e.nb_fan > 0 ? `${e.nb_fan.toLocaleString('en-US')} 位粉絲` : '', source: 'Deezer', size: '1000×1000' });
        }
      } catch { }
      if (list.length && onResults) onResults(list);
      return list;
    };
    const list = (await Promise.all([photos(), this.albumCandidates('', q, 20, true, onResults, signal)])).flat();
    return dedupe(list).slice(0, 60);
  }
  async setArtistOverrideFromUrl(name, url) { return this.setArtistOverride(name, await getBytes(url)); }
  setArtistOverride(name, bytes) {
    const data = userPicture(bytes);
    const id = artistId(name);
    fs.mkdirSync(AppPaths.Override, { recursive: true });
    fs.writeFileSync(this.artistOverridePath(id), data);
    this.forgetThumbs('r_' + id);
    this.emit('updated', 'artist', name);
    return true;
  }
  clearArtistOverride(name) {
    const id = artistId(name);
    try { fs.unlinkSync(this.artistOverridePath(id)); } catch { }
    try { fs.unlinkSync(this.online('r_' + id) + MissExt); } catch { }
    this.forgetThumbs('r_' + id);
    this.emit('updated', 'artist', name);
  }
  fetchArtist(name, id, target) {
    if (!name || !name.trim() || name === 'Various Artists' || name === '未知演出者') return Promise.resolve(false);
    return this.onlineJob(target, async () => {
      let url = null, best = 0;
      const j = await getJson('https://api.deezer.com/search/artist?limit=8&q=' + encodeURIComponent(name));
      for (const e of (j && j.data) || []) {
        const pic = e.picture_xl;
        if (!pic || pic.includes('/artist//')) continue;
        const s = Math.max(similarity(name, e.name), similarity(name, e.name, false));
        if (s >= 0.85 && s > best) { best = s; url = pic; }
      }
      const ok = !!url && await download(url, target);
      if (ok) { this.forgetThumbs('r_' + id); this.emit('updated', 'artist', name); }
      return ok;
    });
  }
}

function dedupe(list) {
  const seen = new Set(), out = [];
  for (const c of list) { if (!c || !c.url || seen.has(c.url)) continue; seen.add(c.url); const { duration, ...rest } = c; out.push(rest); }
  return out;
}
/** A picture the user picked: anything Chromium reads → high quality JPEG (at most 3000 px); WebP etc. as-is. */
function userPicture(bytes) {
  if (!bytes || bytes.length < 500) throw new Error('圖片太小或無效');
  let data = bytes;
  const img = nativeImage.createFromBuffer(bytes);
  if (!img.isEmpty()) {
    const { width, height } = img.getSize();
    if (width < 50) throw new Error('圖片太小');
    data = resize(bytes, Math.min(3000, Math.max(width, height))) || bytes;
  }
  return data;
}
async function readDimensions(url) {
  try {
    const res = await http(url, { timeout: 10000, headers: { Range: 'bytes=0-262143', Accept: 'image/*' } });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    let buf = Buffer.alloc(0);
    try {
      while (buf.length < 262144) {
        const { done, value } = await reader.read();
        if (done) break;
        buf = Buffer.concat([buf, Buffer.from(value)]);
        const wh = parseDimensions(buf);
        if (wh) return `${wh[0]}×${wh[1]}`;
      }
    } finally { try { reader.cancel(); } catch { } }
    const wh = parseDimensions(buf);
    return wh ? `${wh[0]}×${wh[1]}` : null;
  } catch { return null; }
}

function bestAlbum(c, artist, title, strict) {
  let best = 0, url = null;
  for (const x of c) {
    const ts = similarity(title, x.title);
    const ars = !artist ? 0.6 : Math.max(similarity(artist, x.artist), similarity(artist, x.artist, false));
    const ok = strict ? ts >= 0.95 : ts >= 0.72 && (ars >= 0.5 || ts >= 0.95);
    if (!ok) continue;
    const score = ts * 0.62 + ars * 0.38;
    if (score > best) { best = score; url = x.url; }
  }
  return best >= 0.6 ? url : null;
}
async function deezerAlbums(artist, title, limit, user = false, signal) {
  const q = !artist ? title : `artist:"${artist}" album:"${title}"`;
  const j = await searchJson(`https://api.deezer.com/search/album?limit=${limit}&q=` + encodeURIComponent(q), null, user, signal).catch(() => null);
  const list = [];
  for (const e of (j && j.data) || []) {
    const xl = e.cover_xl;
    if (!xl || xl.includes('/cover//')) continue;
    list.push({ url: xl, thumb: e.cover_medium || xl, title: e.title, artist: e.artist && e.artist.name, source: 'Deezer', size: '1000px' });
  }
  return list;
}
async function deezerSongs(artist, title, limit, user = false, signal) {
  const q = !artist ? title : `artist:"${artist}" track:"${title}"`;
  const j = await searchJson(`https://api.deezer.com/search?limit=${limit}&q=` + encodeURIComponent(q), null, user, signal).catch(() => null);
  const list = [];
  for (const e of (j && j.data) || []) {
    const al = e.album; if (!al) continue;
    const xl = al.cover_xl;
    if (!xl || xl.includes('/cover//')) continue;
    list.push({ url: xl, thumb: al.cover_medium || xl, title: e.title, artist: e.artist && e.artist.name, source: 'Deezer · ' + al.title, size: '1000px', duration: e.duration || 0 });
  }
  return list;
}
async function download(url, target) {
  try {
    const bytes = await getBytes(url);
    if (bytes.length < 2000 || !validImage(bytes)) return false;
    await fs.promises.writeFile(target, bytes);
    return true;
  } catch { return false; }
}

module.exports = { ArtworkService, searchArtist, parseDimensions, resize, thumbPlan };
