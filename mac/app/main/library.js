'use strict';
// Music library: folder walking, tag reading (ffprobe), album grouping, compact export (port of Library.cs)
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { AppPaths, Log, hash, norm, msToTicks } = require('./common');
const ff = require('./ffmpeg');
const tagreader = require('./tagreader');

const Extensions = new Set(['.flac', '.wav', '.mp3', '.m4a', '.aac', '.alac', '.aif', '.aiff', '.aifc', '.ogg', '.oga', '.opus',
  '.wma', '.ape', '.wv', '.dsf', '.dff', '.tak', '.tta', '.mka', '.mp2', '.caf']);
const ArtNames = ['cover', 'folder', 'front', 'albumart', 'album', 'artwork', 'jacket', 'albumartsmall'];
const DiscFolder = /^(cd|disc|disk|dvd)\s*[-_.]?\s*\d+\b.*$/i;
// "さざめきの街角 [Disc 2]", "Album (CD1)", "Album 【DISC 2】", "Album - Disc 2", "Album CD 2", "Album Disc 1 of 2"
const DiscSuffix = /^(.*?\S)\s*(?:[\[(（【〔［<]\s*(?:disc|disk|cd|dvd)\s*[-_.#]?\s*([0-9]{1,2})(?:\s*(?:of|\/)\s*[0-9]{1,2})?\s*[\])）】〕］>]|[-–—:~～／\/,]?\s+(?:disc|disk|cd)\s*[-_.#]?\s*([0-9]{1,2})(?:\s*(?:of|\/)\s*[0-9]{1,2})?)\s*$/i;
const LeadingNumber = /^\s*(\d{1,3})\s*[-_. ]\s*(.+)$/;
const ImageExt = new Set(['.jpg', '.jpeg', '.png', '.webp']);
// Reuse ICU's collation setup across every filename comparison in a library rebuild.
const fileNames = new Intl.Collator(undefined, { sensitivity: 'base' });

const isDsd = t => t.codec === 'DSF' || t.codec === 'DFF';
const isLossy = t => ['MP3', 'AAC', 'OGG', 'OPUS', 'WMA', 'YouTube'].includes(t.codec);
const lc = s => (s || '').toLowerCase();
// a path as a key that doesn't depend on how it is spelled: case, and Unicode normalization (macOS' file events can
// name a folder in NFD while the folder listing has it in NFC; the file system takes either)
const pkey = s => (s || '').normalize('NFC').toLowerCase();
/** `p` is `dir` or inside it, however either is spelled. */
const under = (p, dir) => { p = pkey(p); dir = pkey(dir); return p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep); };

function codecFromExt(ext) {
  return ({
    '.flac': 'FLAC', '.wav': 'WAV', '.mp3': 'MP3', '.m4a': 'AAC', '.aac': 'AAC', '.alac': 'ALAC', '.aif': 'AIFF', '.aiff': 'AIFF', '.aifc': 'AIFF',
    '.ogg': 'OGG', '.oga': 'OGG', '.opus': 'OPUS', '.wma': 'WMA', '.ape': 'APE', '.wv': 'WavPack', '.dsf': 'DSF', '.dff': 'DFF', '.tak': 'TAK', '.tta': 'TTA',
  })[ext] || ext.replace('.', '').toUpperCase();
}

/** An album title without its "[Disc 2]" (each disc of a set tagged as an album of its own), and that disc's number; 0 when it names no disc. (Library.cs SplitDisc) */
function splitDisc(album) {
  const s = (album || '').trim();
  let r = SplitCache.get(s);
  if (r) return r;
  const m = DiscSuffix.exec(s);
  const n = m ? parseInt(m[2] || m[3], 10) : 0;
  r = n > 0 ? { title: m[1].replace(/[\s\-–—:~～／\/,]+$/, ''), disc: n } : { title: s, disc: 0 };
  r.key = norm(r.title);
  if (SplitCache.size >= 20000) SplitCache.clear();
  SplitCache.set(s, r);
  return r;
}
// every track of an album asks for the same title several times in one library build (and a build runs on the main
// process at every start, scan and tag edit): the answer for a title is worked out once. key: norm(title).
const SplitCache = new Map();

/** The disc a track is on within its album: the disc number tag, or the title's "[Disc 2]" when the tags don't tell the discs apart. */
const discOf = t => t.disc || t.discNo;

function albumFolder(p) {
  let dir = path.dirname(p);
  if (DiscFolder.test(path.basename(dir))) dir = path.dirname(dir);
  return dir;
}

// a disc of instrumentals / karaoke that comes with an album ("初回限定盤 オフボーカル", "Off Vocal")
const OffVocal = /instrumental|\binst\b|off[\s_-]*vocal|オフ[・\s]*ボーカル|オフヴォーカル|カラオケ|karaoke|伴奏|backing\s*track/i;
const DiscFolderNo = /^(?:cd|disc|disk|dvd)\s*[-_.]?\s*([0-9]{1,2})\b/i;

/** Folders near each other: at most two levels below a common folder, which isn't the root. */
function near(x, y) {
  const p = x.split(path.sep).filter(Boolean), q = y.split(path.sep).filter(Boolean);
  let c = 0;
  while (c < p.length && c < q.length && lc(p[c]) === lc(q[c])) c++;
  return c >= 2 && p.length - c <= 2 && q.length - c <= 2;
}

function commonFolder(dirs) {
  let common = null;
  for (const d of dirs) {
    const parts = d.split(path.sep);
    if (!common) { common = parts; continue; }
    let c = 0;
    while (c < common.length && c < parts.length && lc(common[c]) === lc(parts[c])) c++;
    common = common.slice(0, c);
  }
  return common ? common.join(path.sep) : '';
}

const discKey = (folder, album) => lc(folder) + '|' + splitDisc(album).key;

/**
 * Discs of one album in folders of their own whose names don't say "Disc 2" ("潜潜話" and "初回限定盤 オフボーカル"):
 * the same album title in folders near each other, and either each with its own disc numbers (none shared), or one of
 * them a disc of instrumentals of at most as many songs as the other. The album artist may be written otherwise.
 * A disc whose number another one already has is numbered after them, the instrumentals last. Returns
 * folder|title → the folder to group them under. (Library.cs DiscSiblings)
 */
function discSiblings(tracks) {
  const merge = new Map(), units = new Map();
  for (const t of tracks) {
    if (!t || !t.path || !t.album || !t.album.trim()) continue;
    const folder = albumFolder(t.path), key = discKey(folder, t.album);
    let u = units.get(key);
    if (!u) units.set(key, u = { key, folder, title: splitDisc(t.album).key, tracks: [] });
    u.tracks.push(t);
  }
  const buckets = new Map();
  for (const u of units.values()) (buckets.get(u.title) || buckets.set(u.title, []).get(u.title)).push(u);
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    const discs = list.map(u => new Set(u.tracks.map(discOf)));
    const inst = list.map(u => OffVocal.test(path.basename(u.folder)) || u.tracks.every(t => OffVocal.test(t.title || '')));
    const vocal = list.map(u => !u.tracks.some(t => OffVocal.test(t.title || '')));
    const parent = list.map((_, i) => i);
    const find = i => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        if (!near(list[i].folder, list[j].folder)) continue;
        const ownDiscs = ![...discs[i]].some(d => discs[j].has(d));
        const offVocal = (inst[i] && vocal[j] && list[i].tracks.length <= list[j].tracks.length) || (inst[j] && vocal[i] && list[j].tracks.length <= list[i].tracks.length);
        if (ownDiscs || offVocal) parent[find(i)] = find(j);
      }
    const sets = new Map();
    list.forEach((_, i) => { const r = find(i); (sets.get(r) || sets.set(r, []).get(r)).push(i); });
    for (const set of sets.values()) {
      if (set.length < 2) continue;
      // the vocal discs first, by their disc numbers, then the folder name
      const order = set.slice().sort((a, b) => ((inst[a] ? 1 : 0) - (inst[b] ? 1 : 0)) || (Math.min(...discs[a]) - Math.min(...discs[b])) || fileNames.compare(list[a].folder, list[b].folder));
      const used = new Set();
      for (const i of order) {
        if ([...discs[i]].some(d => used.has(d))) {
          const shift = Math.max(...used) + 1 - Math.min(...discs[i]);
          for (const t of list[i].tracks) t.disc = discOf(t) + shift;
          discs[i] = new Set(list[i].tracks.map(discOf));
        }
        for (const d of discs[i]) used.add(d);
      }
      const common = commonFolder(set.map(i => list[i].folder));
      if (!common || common === path.sep) continue;
      for (const i of set) merge.set(list[i].key, common);
    }
  }
  return merge;
}

/**
 * The same album in several folders / formats (Library.cs GroupVersions): same title, same album artist or folders
 * near each other, and the same music (track lengths). Marked with a common versionGroup.
 */
function groupVersions(all) {
  const buckets = new Map();
  for (const a of all) { a.versionGroup = null; if (a.loose) continue; const k = norm(a.title); (buckets.get(k) || buckets.set(k, []).get(k)).push(a); }
  const compilation = s => s === 'Various Artists' || s === '未知演出者' || !s || !s.trim();
  const sameTitle = (a, b) => { const p = norm(a, true), q = norm(b, true); return p.length > 0 && q.length > 0 && (p === q || (Math.min(p.length, q.length) >= 2 && (p.includes(q) || q.includes(p)))); };
  const sameMusic = (x, y) => {
    const [small, large] = x.tracks.length <= y.tracks.length ? [x, y] : [y, x];
    const pool = large.tracks.filter(t => t.duration > 0);
    let hits = 0;
    for (const t of small.tracks.filter(t => t.duration > 0)) {
      const d = t.duration;
      let k = pool.findIndex(p => Math.abs(p.duration - d) <= 0.5);
      if (k < 0) k = pool.findIndex(p => Math.abs(p.duration - d) <= 2.0 && sameTitle(p.title, t.title));
      if (k >= 0) { hits++; pool.splice(k, 1); }
    }
    return hits > 0 && hits * 2 >= small.tracks.length;
  };
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    const parent = new Map(list.map(a => [a, a]));
    const find = a => { while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a))); a = parent.get(a); } return a; };
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const x = list[i], y = list[j];
        const sameArtist = !compilation(x.artist) && norm(x.artist) === norm(y.artist);
        if ((sameArtist || near(x.folder, y.folder)) && sameMusic(x, y)) parent.set(find(x), find(y));
      }
    const groups = new Map();
    for (const a of list) { const r = find(a); (groups.get(r) || groups.set(r, []).get(r)).push(a); }
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      const id = hash('versions|' + g.map(a => a.id).sort().join('|'));
      for (const a of g) a.versionGroup = id;
    }
  }
}

class MusicLibrary extends EventEmitter {
  constructor(settings) {
    super();
    this.s = settings;
    this.byId = new Map();
    this.albums = new Map();
    this.folderArt = {};
    this.revision = 0;
    this.progress = { scanning: false, found: 0, done: 0, failed: 0 };
    this.scanToken = 0;
    this.playbackActive = () => false;
    this.savePending = null;
    this.saveRunning = false;
    this.saveQueue = Promise.resolve();
  }
  getTrack(id) { return id ? this.byId.get(id) || null : null; }
  getAlbum(id) { return id ? this.albums.get(id) || null : null; }
  get allTracks() { return [...this.byId.values()]; }
  get count() { return this.byId.size; }
  albumList() { return [...this.albums.values()]; }

  /** library.json, read off the main thread (the window opens meanwhile: main.js startup), then grouped. */
  async load() {
    let cache = null;
    try { cache = JSON.parse(await fs.promises.readFile(AppPaths.Library, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') Log.error('Load ' + AppPaths.Library, e); }
    cache = cache || { tracks: [], folderArt: {} };
    const tracks = cache.tracks || [], migrationTime = msToTicks(Date.now());
    // Old caches only have modification times: freeze that historical order once.
    let migrated = false;
    for (const t of tracks) if (t && !(t.added > 0)) {
      t.added = t.mtime > 0 ? Math.min(t.mtime, migrationTime) : migrationTime;
      migrated = true;
    }
    this.build(tracks, cache.folderArt || {});
    if (migrated) this.save(tracks);
  }
  save(tracks) {
    // A scan can publish another snapshot while the previous write is still running.
    // Retain only the newest waiting snapshot so RAM and disk work stay bounded.
    this.savePending = { version: 1, tracks: tracks.slice(), folderArt: { ...this.folderArt } };
    if (!this.saveRunning) {
      this.saveRunning = true;
      this.saveQueue = new Promise(resolve => setImmediate(resolve)).then(() => this.flushSaves());
    }
    return this.saveQueue;
  }
  async flushSaves() {
    try {
      while (this.savePending) {
        const snapshot = this.savePending;
        this.savePending = null;
        try {
          const tmp = AppPaths.Library + '.tmp';
          await fs.promises.writeFile(tmp, JSON.stringify(snapshot));
          await fs.promises.rename(tmp, AppPaths.Library);
        } catch (e) { Log.error('Save library', e); }
      }
    } finally { this.saveRunning = false; }
  }

  build(tracks, folderArt) {
    const albums = new Map(), albumsByKey = new Map(), byId = new Map();
    // each disc of a set tagged as its own album ("さざめきの街角 [Disc 1]", "[Disc 2]"): one album, its discs told apart
    // by the title when the disc number tags don't (both 1, or none). Not saved with the library (not enumerable).
    for (const t of tracks) {
      if (!t) continue;
      let d = splitDisc(t.album).disc;
      // or by the folder: "CD2", "Disc 2"
      if (!d && t.path) { const m = DiscFolderNo.exec(path.basename(path.dirname(t.path))); if (m) d = parseInt(m[1], 10) || 0; }
      Object.defineProperty(t, 'disc', { value: d > 0 && (t.discNo || 0) <= 1 ? d : 0, writable: true, configurable: true, enumerable: false });
    }
    const siblings = discSiblings(tracks);
    for (const t of tracks) {
      if (!t || !t.path) continue;
      t.id = t.id || hash(t.path.toLowerCase());
      byId.set(t.id, t);
      let folder = albumFolder(t.path);
      const sk = t.album && t.album.trim() ? discKey(folder, t.album) : null;
      if (sk && siblings.has(sk)) folder = siblings.get(sk);
      const loose = !t.album || !t.album.trim();
      const split = loose ? null : splitDisc(t.album);
      const title = loose ? path.basename(folder) : split.title;
      const key = folder.toLowerCase() + '|' + (loose ? norm(title) : split.key);
      let a = albumsByKey.get(key);
      if (!a) {
        const id = hash(key);
        a = { id, title: title && title.trim() ? title : '未知專輯', folder, loose, tracks: [], artPath: null };
        albumsByKey.set(key, a); albums.set(id, a);
      }
      t.albumId = a.id;
      a.tracks.push(t);
    }
    const perFolder = new Map();
    for (const a of albums.values()) perFolder.set(lc(a.folder), (perFolder.get(lc(a.folder)) || 0) + 1);
    const fa = new Map(Object.entries(folderArt).map(([k, v]) => [lc(k), v]));
    for (const a of albums.values()) {
      a.tracks.sort((x, y) => (discOf(x) - discOf(y)) || (x.trackNo - y.trackNo) || fileNames.compare(path.basename(x.path), path.basename(y.path)));
      const albumArtists = new Map(), trackArtists = new Map(), artists = new Map();
      let year, added = -Infinity, genre = '';
      for (const t of a.tracks) {
        if (t.albumArtist && t.albumArtist.trim()) albumArtists.set(t.albumArtist, (albumArtists.get(t.albumArtist) || 0) + 1);
        if (t.artist) {
          trackArtists.set(t.artist, (trackArtists.get(t.artist) || 0) + 1);
          if (t.artist.trim()) artists.set(t.artist.toLowerCase(), t.artist);
        }
        if (t.year > 0) year = Math.min(year ?? Infinity, t.year);
        added = Math.max(added, t.added || 0);
        if (!genre && t.genre && t.genre.trim()) genre = t.genre;
      }
      // Map insertion order preserves the original first-occurrence tie breaker.
      const mostFrequent = counts => {
        let value, best = 0;
        for (const [s, n] of counts) if (n > best) { value = s; best = n; }
        return value;
      };
      let artist = mostFrequent(albumArtists);
      if (!artist) {
        artist = artists.size === 1 ? artists.values().next().value : artists.size === 0 ? '未知演出者' : (a.loose ? mostFrequent(trackArtists) : 'Various Artists');
      }
      a.artist = artist;
      a.year = year ?? 0;
      a.genre = genre;
      a.added = added;
      const n = perFolder.get(lc(a.folder)) || 0;
      if (n === 1 && fa.has(lc(a.folder))) a.artPath = fa.get(lc(a.folder));
      else { const d = lc(path.dirname(a.tracks[0].path)); if (n === 1 && fa.has(d)) a.artPath = fa.get(d); }
    }
    groupVersions(albums.values());
    this.byId = byId; this.albums = albums; this.folderArt = folderArt; this.revision++;
  }

  // ───────────── scanning ─────────────
  startScan(full = false) {
    this.watch();   // the library folders may have changed (added / removed in Settings)
    const token = ++this.scanToken;
    this.scan(full, token).catch(e => Log.error('Scan', e));
  }
  report(p) { this.progress = { ...p }; this.emit('progress', this.progress); }

  /**
   * Music added, replaced, renamed or deleted in the library folders shows up by itself, without 重新掃描 (the Mac
   * side of MusicLibrary.Watch): fs.watch per library folder (recursive on macOS) notes which folders changed, and 3 s
   * after the last change (every 20 s during a long copy) just those folders are read again (refresh(), as
   * RefreshFolders on Windows). A change it can't place (no file name, a library folder itself) is an ordinary scan,
   * which reads only new and changed files.
   */
  /** The library folders that are not there now (an unplugged drive, a share that can't be reached), as set (LIB-18). */
  offlineRoots() { return this.offline || []; }
  /** The library folder a track is in when that folder is offline; null when it can be played. */
  offlineRootOf(t) {
    const off = this.offline;
    if (!off || !off.length || !t || !t.path || t.remote || t.codec === 'CD' || t.codec === 'YouTube') return null;
    return off.find(r => under(t.path, r)) || null;
  }
  /**
   * Look whether each library folder is there (every few seconds; off the main thread, a share that can't be reached
   * may take a while to answer). A folder that comes back is watched again and read for what changed meanwhile.
   * 'offline' (the list) when one went away or came back.
   */
  async checkOffline() {
    if (this.checkingOffline) return;
    this.checkingOffline = true;
    try {
      const roots = [...new Set((this.s.folders || []).filter(Boolean))];
      const gone = await Promise.all(roots.map(r => fs.promises.access(r).then(() => false, () => true)));
      const now = roots.filter((r, i) => gone[i]).sort();
      const before = this.offline || [];
      if (now.map(lc).join('|') === before.map(lc).join('|')) return;
      this.offline = now;
      const back = before.filter(r => !now.some(x => lc(x) === lc(r)));
      Log.info(`Library folders offline: [${now.join(', ')}]` + (back.length ? `, back: [${back.join(', ')}]` : ''));
      this.watch();
      if (back.length && this.s.watchFolders !== false) { const d = this.dirty(); for (const r of back) d.deep.add(path.resolve(r)); this.touched(); }
      this.emit('offline', now);
    } catch (e) { Log.error('Offline check', e); }
    finally { this.checkingOffline = false; }
  }
  watch() {
    // Settings → 曲庫 → 自動偵測新歌曲 off: no watchers
    const roots = this.s.watchFolders === false ? [] : [...new Set((this.s.folders || []).filter(r => r && fs.existsSync(r)))];
    const key = roots.map(lc).sort().join('|');
    if (key === this.watchKey) return;
    this.watchKey = key;
    for (const w of this.watchers || []) { try { w.close(); } catch { } }
    this.watchers = [];
    for (const root of roots) {
      try {
        const w = fs.watch(root, { recursive: true }, (ev, name) => this.noteChange(root, ev, name));
        w.on('error', e => Log.error('Watch ' + root, e));
        this.watchers.push(w);
      } catch (e) { Log.error('Watch ' + root, e); }
    }
  }
  /** One fs.watch event under `root`: the folder to read again (`name`: the path relative to root). */
  noteChange(root, ev, name) {
    const n = String(name || ''), base = path.basename(n), ext = path.extname(base).toLowerCase();
    const parts = n.split(/[\\/]+/).filter(x => x && x !== '.');
    // no name, or the library folder itself: where is unknown, so everything is scanned
    if (!parts.length) { this.dirty().all = true; this.touched(); return; }
    // hidden files and folders (and anything inside one) are never in the library
    if (parts.some(x => x.startsWith('.'))) return;
    const media = Extensions.has(ext) || ImageExt.has(ext) || ext === '.cue';
    // anything else may be a folder: made, renamed or deleted ("rename"), or one whose contents FSEvents lost track
    // of ("change" on the folder): all below it is read again. Folder names can look like file names ("Vol.2",
    // "feat.Miku"), so that is left to refresh(), which drops the ones that are other files.
    const full = path.join(root, ...parts), d = this.dirty();
    if (media) d.shallow.add(path.dirname(full)); else d.deep.add(full);
    this.touched();
  }
  /** The folders changed since the last refresh: shallow (their own files), deep (made, renamed or deleted: all below). */
  dirty() { return this.changes || (this.changes = { shallow: new Set(), deep: new Set(), all: false }); }
  touched() {
    if (this.s.watchFolders === false) return;   // switched off since the watchers were made
    const now = Date.now();
    if (!this.dirtySince) this.dirtySince = now;
    clearTimeout(this.settleT);
    this.settleT = setTimeout(() => this.settle(), now - this.dirtySince > 20000 ? 0 : 3000);
  }
  async settle() {
    // after the scan or the refresh that is running
    if (this.progress.scanning || this.refreshing || this.editing?.()) { this.settleT = setTimeout(() => this.settle(), this.refreshing || this.editing?.() ? 1000 : 5000); return; }
    this.dirtySince = 0;
    const c = this.changes; this.changes = null;
    if (!c) return;
    if (c.all) { this.startScan(false); return; }
    const token = this.scanToken;
    this.refreshing = true;
    try {
      // a library folder with changes that is not there any more (a drive taken out): the scan keeps its songs
      // (offline). Looked at off the main thread: a network share that went away can take long to answer.
      const dirs = [...c.shallow, ...c.deep];
      const roots = (this.s.folders || []).filter(r => r && dirs.some(d => under(d, r)));
      const gone = (await Promise.all(roots.map(r => fs.promises.access(r).then(() => false, () => true)))).some(Boolean);
      if (gone) { this.startScan(false); return; }
      await this.refresh([...c.shallow], [...c.deep]);
    } catch (e) { Log.error('Refresh folders', e); }
    finally {
      this.refreshing = false;
      // An edit or a full scan cancelled this refresh. Do not lose changes from
      // another folder that the edit's eventual reread will not cover.
      if (token !== this.scanToken) {
        const d = this.dirty(); d.all ||= c.all;
        for (const p of c.shallow) d.shallow.add(p);
        for (const p of c.deep) d.deep.add(p);
        this.touched();
      }
    }
  }
  beginEdit() { if (this.refreshing) this.scanToken++; }

  /**
   * A changed folder as the folder listing spells it (and so as a scan would: the same paths, the same track ids),
   * found from the library folder down, whatever the file event's case and Unicode form. Parts that are not there
   * (deleted) are kept as given. `ls`: listings already read in this refresh. { path, exists, dir }.
   */
  async onDisk(p, root, ls) {
    const parts = p.split(path.sep).filter(Boolean).slice(root.split(path.sep).filter(Boolean).length);
    let cur = root;
    for (let i = 0; i < parts.length; i++) {
      if (!ls.has(cur)) ls.set(cur, fs.promises.readdir(cur).catch(() => null));
      const names = await ls.get(cur), k = pkey(parts[i]);
      const name = names && (names.includes(parts[i]) ? parts[i] : names.find(n => pkey(n) === k));
      if (!name) return { path: path.join(cur, ...parts.slice(i)), exists: false, dir: false };
      cur = path.join(cur, name);
    }
    let st = null;
    try { st = await fs.promises.stat(cur); } catch { }
    return { path: cur, exists: !!st, dir: !!st && st.isDirectory() };
  }

  /**
   * The watcher's part of a scan: only the folders that changed on disk are read again (Windows: RefreshFolders).
   * shallow: folders whose own files changed; deep: folders made, renamed or deleted, with everything below them.
   * Unchanged files keep their entries (and import time), new ones are read, files that are gone leave the library;
   * the result is what a scan would make. False when nothing changed.
   */
  async refresh(shallow, deep) {
    const token = this.scanToken, cancelled = () => token !== this.scanToken;
    const roots = (this.s.folders || []).filter(Boolean).map(r => path.resolve(r));
    // each changed folder as the folder listing spells it; a "folder" that is a file (not music) is no change
    const ls = new Map();
    const place = async list => {
      const out = new Map();
      for (const d0 of list) {
        const d = path.resolve(d0), root = roots.find(r => under(d, r));
        if (!root) continue;
        // (a file written over and over, a log or a database, costs one look)
        const st = await fs.promises.stat(d).catch(() => null);
        if (st && !st.isDirectory()) continue;
        const o = await this.onDisk(d, root, ls);
        if (o.exists && !o.dir) continue;
        out.set(pkey(o.path), o);
      }
      return [...out.values()];
    };
    let deepL = await place(deep);
    deepL = deepL.filter(d => !deepL.some(o => o !== d && under(d.path, o.path)));
    const shallowL = (await place(shallow)).filter(d => !deepL.some(o => under(d.path, o.path)));
    if (!deepL.length && !shallowL.length) return false;
    if (cancelled()) return false;

    const files = [], art = {};
    // (not walk(): that reports scan progress, and this runs without a progress bar, as on Windows)
    const walk = async dir => { if (cancelled()) return; for (const sub of (await this.scanFolder(dir, files, art)) || []) await walk(sub); };
    for (const d of deepL) if (d.exists) await walk(d.path);
    for (const d of shallowL) if (d.exists) await this.scanFolder(d.path, files, art);
    if (cancelled()) return false;   // a scan started meanwhile: it reads all of this anyway

    const shallowSet = new Set(shallowL.map(d => pkey(d.path)));
    const covered = file => { const dir = path.dirname(file); return shallowSet.has(pkey(dir)) || deepL.some(d => under(dir, d.path)); };
    const existing = new Map([...this.byId.values()].map(t => [pkey(t.path), t]));
    const addedAt = msToTicks(Date.now()), seen = new Set(), fresh = [], reread = [];
    const todo = files.filter(f => !seen.has(pkey(f.path)) && seen.add(pkey(f.path)));
    let unchanged = 0, idx = 0;
    const worker = async lane => {
      while (idx < todo.length && !cancelled()) {
        // as the scan: tag probes don't compete with playback
        if (lane >= 1 && this.playbackActive()) { await new Promise(r => setTimeout(r, 250)); continue; }
        const f = todo[idx++], old = existing.get(pkey(f.path));
        // (kept as it is only when the scan would keep it: the same path but for case; one stored in another
        // Unicode form is read again under the listing's spelling, as the scan does)
        if (old && lc(old.path) === lc(f.path) && old.size === f.size && old.mtime === f.mtime && !needsReread(old)) { fresh.push(old); unchanged++; continue; }
        const t = await readTrack(f);
        if (!t) continue;
        t.added = old?.added || addedAt;
        fresh.push(t);
        if (old) reread.push(t);
      }
    };
    await Promise.all([worker(0), worker(1)]);
    if (cancelled()) return false;

    // the library as it is now (a tag edit may have been saved meanwhile), less the folders read here, plus what they hold
    const keep = [...this.byId.values()].filter(t => !covered(t.path));
    const before = this.byId.size - keep.length;
    const folderArt = Object.fromEntries(Object.entries(this.folderArt).filter(([d]) => !shallowSet.has(pkey(d)) && !deepL.some(o => under(d, o.path))));
    Object.assign(folderArt, art);
    const sameArt = JSON.stringify(Object.entries(folderArt).sort()) === JSON.stringify(Object.entries(this.folderArt).sort());
    if (fresh.length === unchanged && before === unchanged && sameArt) return false;
    const list = keep.concat(fresh);
    this.build(list, folderArt); await this.save(list); this.emit('changed');
    // files read again that were already known: thumbnails made from their old pictures are stale
    if (reread.length) this.emit('tracksRead', reread);
    return true;
  }

  async scan(full, token) {
    // A worker can be parking/copying a rename on an external volume. Read the
    // final paths after the editor has mapped IDs and reread its album.
    while (this.editing?.()) {
      if (token !== this.scanToken) return;
      await new Promise(r => setTimeout(r, 100));
    }
    if (token !== this.scanToken) return;
    const p = { scanning: true, found: 0, done: 0, failed: 0 };
    this.report(p);
    const cancelled = () => token !== this.scanToken;
    try {
      const existing = new Map([...this.byId.values()].map(t => [lc(t.path), t]));
      const addedAt = msToTicks(Date.now());
      const files = [], folderArt = {}, offlinePrefixes = [];
      for (const root of [...(this.s.folders || [])]) {
        if (!root) continue;
        if (!fs.existsSync(root)) {
          const dir = lc(path.resolve(root));
          offlinePrefixes.push(dir.endsWith(path.sep) ? dir : dir + path.sep);
          continue;
        }
        await this.walk(root, files, folderArt, p, cancelled);
        if (cancelled()) return;
      }
      p.found = files.length; this.report(p);
      const result = [], todo = [];
      for (const f of files) {
        const old = existing.get(lc(f.path));
        if (!full && old && old.size === f.size && old.mtime === f.mtime && !needsReread(old)) result.push(old); else todo.push(f);
      }
      if (offlinePrefixes.length) {
        for (const t of existing.values()) {
          const file = lc(path.resolve(t.path));
          if (offlinePrefixes.some(dir => file.startsWith(dir))) result.push(t);
        }
      }
      p.done = result.length; this.report(p);
      let lastReport = Date.now(), lastPublish = Date.now(), idx = 0;
      const worker = async lane => {
        while (idx < todo.length && !cancelled()) {
          // Keep tag probes from competing with playback for CPU and disk bandwidth.
          if (lane >= 2 && this.playbackActive()) { await new Promise(r => setTimeout(r, 250)); continue; }
          const f = todo[idx++];
          const t = await readTrack(f);
          if (cancelled()) return;
          if (t) {
            t.added = existing.get(lc(f.path))?.added || addedAt;
            result.push(t);
          } else p.failed++;
          if (Date.now() - lastPublish > 15000) {
            lastPublish = Date.now();
            const snapshot = result.slice();
            this.build(snapshot, folderArt); this.save(snapshot); this.emit('changed');
          }
          if (Date.now() - lastReport > 250) { lastReport = Date.now(); p.done = result.length; p.current = path.basename(f.path); this.report(p); }
        }
      };
      const n = Math.max(2, Math.min(4, Math.floor(require('os').cpus().length / 2)));
      await Promise.all(Array.from({ length: n }, (_, lane) => worker(lane)));
      if (cancelled()) return;
      const changed = todo.length > 0 || result.length !== existing.size;
      if (changed || full || JSON.stringify(folderArt) !== JSON.stringify(this.folderArt)) {
        this.build(result, folderArt); await this.save(result); this.emit('changed');
        // files read again that were already known: thumbnails made from their old pictures are stale
        const again = new Set(todo.filter(f => existing.has(lc(f.path))).map(f => lc(f.path)));
        if (again.size) this.emit('tracksRead', result.filter(t => again.has(lc(t.path))));
      }
      p.done = result.length;
    } catch (e) { Log.error('Scan', e); }
    finally {
      if (!cancelled()) { p.scanning = false; delete p.current; this.report(p); }
    }
  }

  async walk(dir, files, folderArt, p, cancelled) {
    if (cancelled()) return;
    const subs = await this.scanFolder(dir, files, folderArt);
    if (!subs) return;
    if (files.length - p.found > 500) { p.found = files.length; this.report(p); }
    for (const s of subs) await this.walk(s, files, folderArt, p, cancelled);
  }

  /** The audio files of one folder (not its subfolders) and its album picture; returns the subfolders, null when unreadable. */
  async scanFolder(dir, files, folderArt) {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return null; }
    let bestArt = null, bestRank = Infinity, bestSize = 0;
    const images = [], subs = [];
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { subs.push(full); continue; }
      if (!e.isFile()) continue;
      const ext = path.extname(e.name).toLowerCase();
      if (Extensions.has(ext)) {
        try { const st = await fs.promises.stat(full); files.push({ path: full, size: st.size, mtime: msToTicks(st.mtimeMs), ext }); } catch { }
        continue;
      }
      if (ImageExt.has(ext)) {
        let size = 0; try { size = (await fs.promises.stat(full)).size; } catch { }
        images.push({ full, size });
        const stem = path.basename(e.name, path.extname(e.name)).toLowerCase();
        let rank = ArtNames.findIndex(n => stem === n || stem.startsWith(n + ' ') || stem.startsWith(n + '_') || stem.startsWith(n + '-') || stem.startsWith(n + '.'));
        if (rank < 0 && stem.includes('cover')) rank = 20;
        if (rank >= 0 && (rank < bestRank || (rank === bestRank && size > bestSize))) { bestRank = rank; bestArt = full; bestSize = size; }
      }
    }
    if (!bestArt && images.length === 1 && images[0].size > 15000) bestArt = images[0].full;
    if (bestArt) folderArt[dir] = bestArt;
    return subs;
  }

  /**
   * Read the tags of one album again (album menu, after the tag editor): every audio file in the folders holding its
   * tracks, and the folder pictures. `moved`: old path → new path of renamed files. Returns { albumId, tracks }.
   */
  rereadAlbum(albumId, moved = null) {
    // one at a time: each builds the library from a snapshot of it, so two at once (several albums' covers written
    // together) would put back the tracks the other one had just read again
    const run = (this._rereadChain || Promise.resolve()).catch(() => { }).then(() => this.rereadAlbumNow(albumId, moved));
    this._rereadChain = run;
    return run;
  }

  async rereadAlbumNow(albumId, moved) {
    if (this.progress.scanning) throw new Error('媒體庫正在掃描，請等掃描完成後再試');
    const album = this.getAlbum(albumId);
    if (!album) throw new Error('找不到這張專輯');
    const paths = album.tracks.map(t => t.path);
    const existing = new Map([...this.byId.values()].map(t => [lc(t.path), t]));
    const original = new Map(existing);
    for (const [oldPath, newPath] of Object.entries(moved || {})) {
      const old = original.get(lc(oldPath));
      if (old) existing.set(lc(newPath), old);
    }
    const addedAt = msToTicks(Date.now());
    const dirs = new Set(paths.map(p => lc(path.dirname(p))));
    const dirList = [...new Map(paths.map(p => [lc(path.dirname(p)), path.dirname(p)])).values()];
    const files = [], art = {};
    for (const d of dirList) await this.scanFolder(d, files, art);
    const seen = new Set(), fresh = [];
    const uniq = files.filter(f => !seen.has(lc(f.path)) && seen.add(lc(f.path)));
    let i = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (i < uniq.length) {
        const f = uniq[i++], t = await readTrack(f);
        if (t) {
          t.added = existing.get(lc(f.path))?.added || addedAt;
          fresh.push(t);
        }
      }
    }));
    const list = [...this.byId.values()].filter(t => !dirs.has(lc(path.dirname(t.path)))).concat(fresh);
    const folderArt = Object.fromEntries(Object.entries(this.folderArt).filter(([d]) => !dirs.has(lc(d))));
    Object.assign(folderArt, art);
    this.build(list, folderArt);
    await this.save(list);
    this.emit('changed');
    this.emit('tracksRead', fresh);
    const movedLc = new Map(Object.entries(moved || {}).map(([k, v]) => [lc(k), v]));
    const counts = new Map();
    for (const p of paths) {
      const np = movedLc.get(lc(p)) || p;
      const t = this.getTrack(hash(np.toLowerCase()));
      if (t) counts.set(t.albumId, (counts.get(t.albumId) || 0) + 1);
    }
    const newId = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    return { albumId: newId, tracks: newId ? (this.getAlbum(newId)?.tracks.length || 0) : 0 };
  }

  /** Compact JSON: arrays instead of objects keep 30k+ tracks small and fast to parse. */
  exportJson() {
    // the library only changes in build() (which raises the revision): the same revision is the same JSON
    if (this.exported && this.exported.revision === this.revision) return this.exported.data;
    const albums = [], tracks = [];
    // the folders the files are in, each written once ("folders"); a track names its folder by index (音樂庫 → 資料夾)
    const folders = [], folderIx = new Map();
    for (const a of this.albums.values()) {
      // [id, title, artist, year, genre, added, hasLocalArt, loose, versionGroup, folderName]
      albums.push([a.id, a.title, a.artist, a.year, a.genre, a.added / 1e7, (a.artPath || a.tracks.some(t => t.hasPic)) ? 1 : 0, a.loose ? 1 : 0, a.versionGroup || '', path.basename(a.folder || '')]);
      // Track import time is independent of the newest song in its album.
      for (const t of a.tracks) {
        const dir = t.path ? path.dirname(t.path) : '';
        let fi = folderIx.get(dir);
        if (fi === undefined) { fi = folders.length; folders.push(dir); folderIx.set(dir, fi); }
        // [id, title, artist, albumId, disc, no, duration, codec, rate, bits, year, composer, added, folder]
        tracks.push([t.id, t.title, t.artist, a.id, discOf(t), t.trackNo, Math.round(t.duration * 100) / 100, t.codec, t.sampleRate, t.bits, t.year, t.composer || '', t.added / 1e7, fi]);
      }
    }
    const data = Buffer.from(JSON.stringify({ revision: this.revision, albums, tracks, folders }));
    this.exported = { revision: this.revision, data };
    return data;
  }
}

function dsfHeader(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(80);
    fs.readSync(fd, b, 0, 80, 0);
    fs.closeSync(fd);
    if (b.toString('ascii', 0, 4) !== 'DSD ' || b.toString('ascii', 28, 32) !== 'fmt ') return null;
    const channels = b.readUInt32LE(52), rate = b.readUInt32LE(56);
    const samples = Number(b.readBigUInt64LE(64));
    return { channels, rate, duration: rate ? samples / rate : 0 };
  } catch { return null; }
}

/**
 * DFF: ffprobe does not read the "ID3 " chunk (where foobar2000 / JRiver / TagLib, and MIKU's tag editor, put the
 * tags), so its text frames are read here. Returns { title, artist, … } with only the fields the tag has.
 */
function dffTags(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const st = fs.fstatSync(fd);
      const head = Buffer.alloc(16);
      if (fs.readSync(fd, head, 0, 16, 0) !== 16 || head.toString('latin1', 0, 4) !== 'FRM8') return null;
      const end = Math.min(st.size, 12 + Number(head.readBigInt64BE(4)));
      const c = Buffer.alloc(12);
      for (let pos = 16; pos + 12 <= end;) {
        fs.readSync(fd, c, 0, 12, pos);
        const size = Number(c.readBigInt64BE(4));
        if (c.toString('latin1', 0, 4) === 'ID3 ' && size > 10) {
          const buf = Buffer.alloc(Math.min(size, 64 * 1024 * 1024, st.size - pos - 12));
          fs.readSync(fd, buf, 0, buf.length, pos + 12);
          const tag = require('./tagwriter')._test.parseId3(buf);
          const text = d => {
            const enc = d[0], b = d.slice(1);
            let s = enc === 0 ? b.toString('latin1') : enc === 3 ? b.toString('utf8')
              : enc === 1 ? (b[0] === 0xFE && b[1] === 0xFF ? Buffer.from(b.slice(2)).swap16().toString('utf16le') : b.slice(b[0] === 0xFF && b[1] === 0xFE ? 2 : 0).toString('utf16le'))
              : Buffer.from(b.slice(0, b.length & ~1)).swap16().toString('utf16le');
            return s.replace(/\uFEFF/g, '').split('\0').map(x => x.trim()).filter(Boolean).join('; ');
          };
          const out = {}, map = { TIT2: 'title', TPE1: 'artist', TPE2: 'albumArtist', TALB: 'album', TCON: 'genre', TCOM: 'composer', TYER: 'year', TDRC: 'year', TRCK: 'track', TPOS: 'disc' };
          for (const fr of (tag && tag.frames) || []) {
            if (fr.id === 'APIC') { out.hasPic = true; continue; }
            const k = map[fr.id];
            if (k && !out[k] && fr.data && fr.data.length > 1) out[k] = text(fr.data);
          }
          return out;
        }
        if (size < 0) break;
        pos += 12 + size + (size & 1);
      }
      return null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

/**
 * Version of the tag reading rules; raise it when a change should reach tracks already in the library. 2: ReplayGain
 * peaks. 3: most formats read directly (tagreader.js), which also reads ID3v2.3's year (TYER). 4: RIFF INFO in the
 * legacy code pages, characters lost as '?' restored. 5: the codec of other codecs in MP4 (FLAC in .m4a was AAC).
 */
const TAG_VERSION = 5;
/**
 * Tracks read with older rules, read again on the next scan, once: version 2 reads the peaks of tracks that have a
 * gain, version 3 DSF tracks (ffprobe often timed out on them on a network share, leaving them without tags) and
 * tracks without a year, version 4 WAV tracks and tracks with a '?' in their text, version 5 MP4 tracks taken for AAC.
 */
const needsReread = t => !((t.readVer || 0) >= TAG_VERSION) &&
  ((t.rgTrack != null && t.rgTrackPeak == null) || (t.rgAlbum != null && t.rgAlbumPeak == null) || t.codec === 'DSF' || !t.year ||
    t.codec === 'WAV' || (t.codec === 'AAC' && /\.(m4a|mp4)$/i.test(t.path || '')) || [t.title, t.artist, t.albumArtist, t.album, t.genre, t.composer].some(s => s && s.includes('?')));

/** MIKU's names for the codecs ffprobe finds in MP4 / CAF files; others keep the extension's guess. */
const Mp4Codecs = { aac: 'AAC', alac: 'ALAC', flac: 'FLAC', mp3: 'MP3', opus: 'OPUS' };

/** Tags (lower-case names, as ffprobe reports them) into the track's fields. */
function applyTags(t, tags) {
  const g = (...ks) => { for (const k of ks) if (tags[k] != null && String(tags[k]).trim()) return String(tags[k]).replace(/\0/g, ' ').trim(); return ''; };
  t.title = g('title');
  t.artist = g('artist', 'performer');
  t.albumArtist = g('album_artist', 'albumartist', 'album artist', 'tpe2');
  t.album = g('album');
  t.genre = g('genre');
  t.composer = g('composer');
  const y = /\d{4}/.exec(g('date', 'year', 'originaldate', 'tdrc'));
  t.year = y ? +y[0] : 0;
  t.trackNo = parseInt(g('track', 'tracknumber'), 10) || 0;
  t.discNo = parseInt(g('disc', 'discnumber'), 10) || 0;
  const rg = s => { const m = /[-+]?\d+(\.\d+)?/.exec(s || ''); return m ? parseFloat(m[0]) : null; };
  const rgt = rg(g('replaygain_track_gain')), rga = rg(g('replaygain_album_gain'));
  if (rgt) t.rgTrack = rgt;
  if (rga) t.rgAlbum = rga;
  const rgtp = rg(g('replaygain_track_peak')), rgap = rg(g('replaygain_album_peak'));
  if (rgtp > 0) t.rgTrackPeak = rgtp;
  if (rgap > 0) t.rgAlbumPeak = rgap;
}

async function readTrack(f) {
  const t = {
    path: f.path, id: hash(f.path.toLowerCase()), size: f.size, mtime: f.mtime, codec: codecFromExt(f.ext),
    title: '', artist: '', albumArtist: '', album: '', genre: '', composer: '', year: 0, trackNo: 0, discNo: 0,
    duration: 0, sampleRate: 0, bits: 0, channels: 2, bitrate: 0, hasPic: false, readVer: TAG_VERSION,
  };
  let ok = false;
  // most formats are read directly (tagreader.js: a fraction of ffprobe's time on a network share); the others, and
  // files it cannot read, by ffprobe
  const r = await tagreader.read(f.path);
  if (r) {
    applyTags(t, r.tags);
    t.duration = r.duration || 0;
    t.sampleRate = r.sampleRate || 0;
    t.channels = r.channels || 2;
    t.bits = r.bits || 0;
    t.bitrate = r.bitrate || 0;
    t.hasPic = r.hasPic;
    if (r.codec) t.codec = r.codec;
    ok = true;
  } else try {
    const j = await ff.probe(f.path);
    const streams = j.streams || [];
    const a = streams.find(s => s.codec_type === 'audio');
    const fmt = j.format || {};
    const tags = {};
    for (const src of [...streams.map(s => s.tags || {}), fmt.tags || {}]) for (const k in src) tags[k.toLowerCase()] = src[k];
    applyTags(t, tags);
    t.duration = parseFloat(fmt.duration) || 0;
    t.hasPic = streams.some(s => s.codec_type === 'video' && s.disposition && s.disposition.attached_pic);
    if (a) {
      t.sampleRate = parseInt(a.sample_rate, 10) || 0;
      t.channels = a.channels || 2;
      t.bits = parseInt(a.bits_per_raw_sample, 10) || parseInt(a.bits_per_sample, 10) || 0;
      t.bitrate = Math.round((parseInt(a.bit_rate || fmt.bit_rate, 10) || 0) / 1000);
      const cn = a.codec_name || '';
      // MP4 holds more than AAC and ALAC (FLAC, Opus, MP3): the extension says nothing about the codec
      if (f.ext === '.m4a' || f.ext === '.mp4' || f.ext === '.caf') t.codec = Mp4Codecs[cn] || t.codec;
      if (['mp3', 'aac', 'vorbis', 'opus', 'wmav2', 'wmav1'].includes(cn)) t.bits = 0;
      if (cn.startsWith('pcm_f')) t.bits = t.bits || 32;
    }
    ok = true;
  } catch (e) { Log.info(`ffprobe failed ${f.path}: ${e.message}`); }
  if (!r && t.codec === 'DSF') {
    const d = dsfHeader(f.path);
    if (d) { t.sampleRate = d.rate; t.channels = d.channels; t.duration = d.duration || t.duration; ok = true; }
  }
  if (!r && t.codec === 'DFF') {
    const d = dffTags(f.path);
    if (d) {
      for (const k of ['title', 'artist', 'albumArtist', 'album', 'genre', 'composer']) if (d[k]) t[k] = d[k];
      const y = /\d{4}/.exec(d.year || ''); if (y) t.year = +y[0];
      if (parseInt(d.track, 10)) t.trackNo = parseInt(d.track, 10);
      if (parseInt(d.disc, 10)) t.discNo = parseInt(d.disc, 10);
      if (d.hasPic) t.hasPic = true;
    }
  }
  if (isDsd(t)) { t.bits = 1; if (t.sampleRate && t.sampleRate < 1e6) t.sampleRate *= 8; }
  if (!ok) return null;
  const stem = path.basename(f.path, path.extname(f.path));
  if (!t.title) {
    const m = LeadingNumber.exec(stem);
    if (m) { t.title = m[2].trim(); if (!t.trackNo) t.trackNo = +m[1]; } else t.title = stem;
  }
  if (!t.trackNo) { const m = LeadingNumber.exec(stem); if (m) t.trackNo = +m[1]; }
  if (!t.artist) t.artist = t.albumArtist || '';
  if (!t.discNo) t.discNo = 1;
  return t;
}

module.exports = { MusicLibrary, isDsd, isLossy, Extensions, readTrack };
