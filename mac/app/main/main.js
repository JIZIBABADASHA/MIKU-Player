'use strict';
// MIKU for macOS — host process. Same UI and RPC protocol as the Windows build (MainForm.cs).
const { app, BrowserWindow, WebContentsView, protocol, net, ipcMain, dialog, shell, Menu, nativeTheme, session, screen, powerSaveBlocker, utilityProcess, MessageChannelMain } = require('electron');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pathToFileURL } = require('url');

app.setName('MIKU');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-features', 'ElasticOverscroll');

protocol.registerSchemesAsPrivileged([
  { scheme: 'miku', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  { scheme: 'miku-media', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, bypassCSP: true } },
]);

if (!app.requestSingleInstanceLock()) { app.quit(); return; }

const { AppPaths, Log, Json, hash, cleanTranslation, clamp } = require('./common');
const { MusicLibrary, isDsd, isLossy } = require('./library');
const { ArtworkService } = require('./artwork');
const { LyricsService } = require('./lyrics');
const { AudioEngine } = require('./audio');
const { OutputTarget } = require('./output-target');
const { Player } = require('./player');
const { moveFiles, moveFilesAsync, stillPublished, undoPublish } = require('./file-moves');
const renameDir = path.join(AppPaths.Root, 'rename-journal');
const { RemoteServer } = require('./remote');
const { RemoteLibrary } = require('./remote-library');
const ff = require('./ffmpeg');
const TagWriter = require('./tagwriter');
const Metadata = require('./metadata');
const LyricAlign = require('./lyricalign');
const Converter = require('./converter');
const { FingerprintService } = require('./fingerprint');
const { resize } = require('./artwork');
const { getBytes } = require('./common');
const { nativeImage } = require('electron');
const { restoreWindow } = require('./window-placement');

const Bg = '#0e0f13';
const WWW = path.join(__dirname, '..', 'wwwroot');
const ENGINE = path.join(__dirname, '..', 'engine');

AppPaths.ensure();
process.on('uncaughtException', e => Log.error('Fatal', e));
process.on('unhandledRejection', e => Log.error('Task', e));

// ───────────── settings ─────────────
const defaults = () => ({
  folders: [], watchFolders: true, audioCore: 'miku', ytThroughCore: false, dsdMode: 'pcm', maxDsd: 0, ext: {}, outputMode: 'coreaudio', deviceId: null, asioDriver: null, bufferMs: 100, upsampling: 'off', fixedRate: 192000, dop: false,
  dsdPcmRate: 176400, autoSampleRate: true, gapless: true, replayGain: 'off', replayGainPreamp: 0, replayGainNoInfoPreamp: 0, volumeMode: 'digital', volumeDb: -20, muted: false,
  dsp: { enabled: false, eqOn: true, preampDb: 0, autoPreamp: true, bands: [], presetName: '', crossfeed: { on: false, fc: 700, feed: 6 }, balance: 0, invert: false, mono: false, width: 100, swap: false, loudnessOn: false, loudness: 50, limiter: false, delayL: 0, delayR: 0 },
  presets: [], onlineArt: true, onlineLyrics: true, artistImages: true, lyricsTranslation: true,
  repeat: 'off', autoContinue: 'off', shuffle: false, queue: [], queueIndex: -1, resumePosition: 0, favorites: [], playlists: [], recent: [], searchHistory: [], artConfirmed: [], artFrame: {},
  lyricOffsets: {}, ui: {}, acoustIdKey: null, advancedDsp: null, advancedDspChosen: false, remoteEnabled: true, remotePort: 8765, window: null, maximized: false, autoUpdate: true,
});
const S = Object.assign(defaults(), Json.load(AppPaths.Settings, {}));
S.dsp = Object.assign(defaults().dsp, S.dsp || {});
if (!S.dsp.bands || !S.dsp.bands.length) S.dsp.bands = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000].map((f, i) => ({ on: true, type: i === 0 ? 'LSC' : i === 9 ? 'HSC' : 'PK', fc: f, gain: 0, q: 1 }));
if (S.volumeMode === 'hardware') S.volumeMode = 'digital';
if (!['coreaudio', 'coreaudio-exclusive'].includes(S.outputMode)) S.outputMode = 'coreaudio';
// 進階 DSP (De-Asspy) is off unless chosen; until it is switched by hand it follows De-Asspy's own switch, so someone who
// had it on before the choice existed keeps it
if (!S.advancedDspChosen) { const ps = S.ext && S.ext.prodsp && S.ext.prodsp.settings; S.advancedDsp = !!(ps && (ps.on === true || ps.On === true)); }
if (!S.ext || typeof S.ext !== 'object' || Array.isArray(S.ext)) S.ext = {};
const favs = () => new Set(S.favorites);
const setFav = (id, on) => { const f = favs(); if (on) f.add(id); else f.delete(id); S.favorites = [...f]; };

// a DSP setting only being tried (compare, a soloed band) is never saved (dsp-trial.js)
const dspTrial = new (require('./dsp-trial').DspTrial)();
function saveSettings() { try { Json.saveAtomic(AppPaths.Settings, dspTrial.forSave(S)); } catch (e) { Log.error('Save settings', e); } }
let saveTimer = null;
const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveSettings, 1500); };

// the library is loaded and the modules and the playback core started (app.whenReady): until then the page's, the
// menus' and the phone's requests wait, and media keys do nothing
let started = false, markStarted;
const startup = new Promise(r => { markStarted = r; });

// ───────────── services ─────────────
const lib = new MusicLibrary(S);
const art = new ArtworkService(lib, S);
const lyrics = new LyricsService(S);
// the cores see exclusive mode as shared while the device is the built-in speakers (output-target.js)
const outputTarget = new OutputTarget(S);
const engine = new AudioEngine(outputTarget.coreSettings());
outputTarget.openName = () => (engine.isLoaded || engine.holdsDevice ? engine.backend?.deviceName?.() : '');
// extension modules (extensions.js): a module may provide a playback core (設定 → 播放方案)
const { ExtensionManager } = require('./extensions');
const exts = new ExtensionManager();
// MIKU's updates and the modules from the GitHub Releases (設定 → 其他 → 更新與擴充套件)
const Updater = require('./updater');
const updater = new Updater.Updater(app.getVersion(), () => S.autoUpdate !== false, () => post('update', updater.info()),
  process.resourcesPath ? path.join(process.resourcesPath, 'ext') : null);
engine.coreFor = id => exts.core(id);
const player = new Player(engine, lib, S);
lib.playbackActive = () => engine.isPlaying;
const fp = new FingerprintService(S);
// audio CD in the drive (cd.js): its album and tracks are found like the library's own
const { CdService } = require('./cd');
const cd = new CdService(S, resize);
player.cd = cd;
// 遠端音樂庫 (remote-library.js): the library of MIKU on the Windows PC, listed here and played by this Mac's engine
const remoteLib = new RemoteLibrary(S);
// a remote album's picture as it is there, when its cover is cut on this Mac (artwork.js albumSource)
art.remoteSource = id => remoteLib.art('/art/a/' + encodeURIComponent(id), 2000, true);
player.remote = remoteLib;
// a module's playback core (Daphne) reads files only: songs of the other computer are copied here before they play
remoteLib.canStream = () => engine.coreId === 'miku' && engine.wantedCore === 'miku';
// it plays a song while it is still being copied only when the core says it can read a growing file; else whole first
remoteLib.canGrow = () => engine.coreId === engine.wantedCore && engine.readsGrowingFiles;
engine.beforeCoreLoad = async t => { if (t.remote && t.streaming && !remoteLib.streamable()) await remoteLib.prepare(t); };
{
  const getTrack = lib.getTrack.bind(lib), getAlbum = lib.getAlbum.bind(lib);
  lib.getTrack = id => getTrack(id) || (id && id.startsWith('cd-') ? cd.getTrack(id) : remoteLib.getTrack(id));
  lib.getAlbum = id => getAlbum(id) || (id && id.startsWith('cd-') ? cd.getAlbum(id) : remoteLib.getAlbum(id));
}
remoteLib.on('save', () => saveSoon());
remoteLib.on('library', () => { if (started) player.validate(); post('library', { revision: 'remote-' + Date.now() }); });
{
  let timer = null;
  const send = () => { timer = null; post('remoteLib', remoteDto()); };
  // while a song is being copied over, its progress (the page shows it in the player bar); the clock runs only then
  let copying = null;
  const watchJobs = () => {
    if (remoteLib.jobs.size && !copying) copying = setInterval(() => { if (remoteLib.jobs.size) post('remoteLib', remoteDto()); else { clearInterval(copying); copying = null; } }, 700);
  };
  remoteLib.on('changed', () => { watchJobs(); if (!timer) timer = setTimeout(send, 150); });
  remoteLib.on('progress', () => { watchJobs(); if (!timer) timer = setTimeout(send, 150); });
  remoteLib.on('art', id => {
    post('art', { kind: 'album', id });
    for (const t of (remoteLib.getAlbum(id) || {}).tracks || []) post('art', { kind: 'track', id: t.id });
  });
}
function remoteDto() {
  const i = remoteLib.info();
  const t = player.current;
  i.loading = t && t.remote && !engine.isLoaded ? Object.assign({ id: t.id, title: t.title }, remoteLib.progress(t.id) || {}) : null;
  return i;
}
/** A song or album of the Windows PC: its files are there, so tags, covers and files are changed in MIKU on Windows. */
const remoteOnly = id => {
  if ((id && remoteLib.getTrack(id) && !lib.byId.has(id)) || (id && remoteLib.getAlbum(id) && !lib.albums.has(id)))
    throw new Error('這首歌在另一台電腦上，請在那台電腦的 MIKU 裡修改。');
};
let lyricsJob = null, fpJob = null;
// files being written now: several albums can be written at once, one file never twice at the same time
const tagsBusy = new Set();
const WriteSlots = 4;   // files written at once, over all running saves
let writeSlotsUsed = 0;
const writeSlotQueue = [];
const takeWriteSlot = () => writeSlotsUsed < WriteSlots ? (writeSlotsUsed++, Promise.resolve()) : new Promise(r => writeSlotQueue.push(r));
const giveWriteSlot = () => { const next = writeSlotQueue.shift(); if (next) next(); else writeSlotsUsed--; };
let artSearch = null, artSearchId = null;
async function searchArt(a, artist) {
  if (artSearch) artSearch.abort();
  const ac = artSearch = new AbortController();
  const search = artSearchId = a.search;
  const found = new Map();
  const report = items => {
    if (ac.signal.aborted) return;
    for (const item of items) if (item.url && found.size < 60 && !found.has(item.url)) found.set(item.url, item);
    if (artSearchId === search) post('artSearch', { search, items });
  };
  const timer = setTimeout(() => ac.abort(), 18000);
  try {
    const items = artist ? await art.artistCandidates(a.name, a.q, report, ac.signal)
      : await art.candidates(a.id, a.q, a.part || null, report, ac.signal);
    return { items, timedOut: ac.signal.aborted };
  } catch (e) {
    if (!ac.signal.aborted) throw e;
    return { items: [...found.values()], timedOut: true };
  } finally {
    clearTimeout(timer);
    if (artSearch === ac) { artSearch = null; artSearchId = null; }
  }
}

// a file the tag editor rewrote is checked before it replaces the original: same audio stream, same length, and the
// same audio data at the start (a tag in the wrong place can leave codec and length as they were but the audio unreadable)
TagWriter.setVerifier(async (orig, tmp) => {
  const [a, b, ha, hb] = await Promise.all([ff.probe(orig), ff.probe(tmp), ff.audioDigest(orig), ff.audioDigest(tmp)]);
  const sa = (a.streams || []).find(x => x.codec_type === 'audio'), sb = (b.streams || []).find(x => x.codec_type === 'audio');
  const da = parseFloat((a.format || {}).duration) || 0, db = parseFloat((b.format || {}).duration) || 0;
  if (!sb || (sa && sa.codec_name !== sb.codec_name) || Math.abs(da - db) > 0.5 || (ha && ha !== hb)) throw new Error('寫入後的檔案檢查失敗，原檔沒有被更動');
});

let win = null, ready = false, uiVisible = true, scanStarted = false, autoArtStarted = false, artJob = null, remote = null, remoteTickAt = 0, quitting = false;

// ───────────── YouTube Music panel ─────────────
let yt = null, ytMeta = {}, ytActive = false, ytPlaying = false;
const ChromeUA = () => app.userAgentFallback.replace(/\s*(Electron|MIKU|miku)\/\S+/g, '');
function ensureYt() {
  if (yt) return yt;
  yt = new WebContentsView({ webPreferences: { partition: 'persist:ytmusic', preload: path.join(__dirname, 'ytm-preload.js'), contextIsolation: true, sandbox: true, backgroundThrottling: true } });
  yt.setBackgroundColor('#030303');
  yt.setVisible(false);
  win.contentView.addChildView(yt);
  const wc = yt.webContents;
  wc.setUserAgent(ChromeUA());
  wc.setWindowOpenHandler(({ url }) => {
    const h = new URL(url).hostname;
    if (/(youtube|google|gstatic)\.com$/.test(h)) wc.loadURL(url); else openExternal(url);
    return { action: 'deny' };
  });
  // the audio tap's worklet is loaded from a blob, which the page's own content policy refuses: while a playback core
  // takes the page's audio, the page is loaded without that policy (what the Windows build does with setBypassCSP)
  wc.session.webRequest.onHeadersReceived({ urls: ['https://music.youtube.com/*'] }, (d, done) => {
    if (d.resourceType !== 'mainFrame' || !ytThroughCore()) return done({});
    const headers = {};
    for (const [k, v] of Object.entries(d.responseHeaders || {})) if (k.toLowerCase() !== 'content-security-policy') headers[k] = v;
    done({ responseHeaders: headers });
  });
  wc.loadURL('https://music.youtube.com/');
  return yt;
}
// YouTube Music is played by its page, through the system output, whatever playback core is chosen: with a module's
// core (Daphne) the engine lets go of the device as it does with MIKU's own (FFmpeg), and takes it again for the next
// library track.
// A playback core that takes the live track can play YouTube Music itself instead: the page's audio is tapped
// (ytm-preload.js) and handed to the engine, which plays it as the track below (device, exclusive mode, DSP, volume).
// That is off unless the settings file says "ytThroughCore": true: with the real page it did not start reliably (a
// device that is gone, a long filter design), and the page was left paused.
const ytThroughCore = () => S.ytThroughCore === true && engine.supportsLive;
const liveTrack = { id: 'yt-live', title: 'YouTube Music', artist: '', album: '', codec: 'YouTube', sampleRate: 48000, bits: 0, channels: 2, duration: 0, path: '' };
const engineLive = () => !!engine.track && engine.track.id === 'yt-live';
let ytTap = false, ytLoading = false;
function updateYtTap() {
  if (!yt) return;
  const on = ytThroughCore();
  if (on !== ytTap) Log.info('YouTube Music audio: ' + (on ? 'through the playback core' : 'the page plays it'));
  ytTap = on;
  // tapped, the page renders to no device, paced by a timer: Chromium would slow that timer down once the panel is
  // hidden or the window is covered (a page that is not heard counts as idle), and the music would break up
  yt.webContents.setBackgroundThrottling(!on);
  if (on) connectLiveRelay();
  yt.webContents.send('ytm-tap', on);
  applyYtVolume();
  if (on && ytActive && ytPlaying) startLive();
}
/** YouTube started playing with the tap on: the engine plays the live track. */
async function startLive() {
  if (engineLive() && engine.isLoaded) { if (!engine.isPlaying) engine.resume(); postSoon('state'); return; }
  if (ytLoading) return;
  ytLoading = true;
  try {
    if (engine.track && !engineLive()) { player.stopped(); player.saveState(); }
    await engine.load(liveTrack, 0, true);
    if (!engine.isLoaded && engine.lastFailureWasDevice && engineLive()) {
      // the DAC may still be closing the album's stream: once more before giving up
      await new Promise(r => setTimeout(r, 800));
      if (engineLive()) await engine.load(liveTrack, 0, true);
    }
    // never leave YouTube playing silently: when the engine could not take it, the page pauses too
    if (!engine.isLoaded && engineLive()) pauseYt();
  } finally { ytLoading = false; }
  postSoon('state');
}
// The page's audio does not pass through this process: the panel's renderer gets a port to a process of its own
// (live-relay.js), which hands the blocks to the core's helper on a Unix socket (host.liveSocket for a module).
const liveSocket = path.join(os.tmpdir(), `miku-live-${process.pid}.sock`);
let liveRelay = null;
function connectLiveRelay() {
  if (!yt) return;
  if (!liveRelay) {
    const relay = liveRelay = utilityProcess.fork(path.join(__dirname, 'live-relay.js'), [liveSocket], { serviceName: 'MIKU live audio' });
    relay.on('exit', code => { if (liveRelay === relay) liveRelay = null; if (!quitting) { Log.info('live relay stopped: ' + code); setTimeout(() => { if (ytTap) connectLiveRelay(); }, 500); } });
  }
  const { port1, port2 } = new MessageChannelMain();
  liveRelay.postMessage({ k: 'port' }, [port1]);
  yt.webContents.postMessage('ytm-port', null, [port2]);
}
ipcMain.on('ytm', (e, m) => {
  if (!yt || e.sender !== yt.webContents) return;
  if (m.k === 'hello') { ytTap = false; updateYtTap(); }
  else if (m.k === 'tap') { Log.info(`YouTube capture ${m.rate} Hz, ${m.sink}, ${m.kind}` + (m.why ? ` (no worklet: ${m.why})` : '')); engine.setLiveRate(m.rate); }
  else if (m.k === 'tap-error') { Log.info('YouTube audio tap: ' + m.message); post('error', { message: '無法把 YouTube 的聲音導入 MIKU：' + m.message }); }
  else if (m.k === 'play' && ytTap && ytThroughCore()) { ytActive = true; ytPlaying = true; applyYtVolume(); startLive(); }
  else if (m.k === 'play') {
    ytActive = true; ytPlaying = true;
    if (S.outputMode === 'coreaudio-exclusive' && engine.holdsDevice) { player.saveState(); engine.stop({ release: true }); engine.releaseDevice(); }
    else if (engine.isPlaying) { player.saveState(); engine.pause(); }
    applyYtVolume();
    postSoon('state');
  } else if (m.k === 'pause') { ytPlaying = false; if (engineLive() && engine.isPlaying) engine.pause(); postSoon('state'); }
  else if (m.k === 'meta') {
    const changed = m.title !== ytMeta.title || m.by !== ytMeta.by;
    ytMeta = m; ytPlaying = m.p;
    if (changed && ytActive) postSoon('state');
  }
});
const liveActive = () => ytActive && !!yt;
const ytScript = js => yt ? yt.webContents.executeJavaScript(js, true).catch(() => { }) : Promise.resolve();
const ytClick = sel => ytScript(`(document.querySelector('ytmusic-player-bar ${sel}') || { click(){} }).click()`);
function pauseYt() { if (yt && ytPlaying) ytScript("document.querySelectorAll('video,audio').forEach(v => v.pause())"); }
function applyYtVolume() {
  if (!yt) return;
  // tapped: the engine applies the volume; the page hands over its audio at full level
  const v = ytTap ? 1 : S.muted ? 0 : S.volumeMode === 'digital' ? Math.pow(10, clamp(S.volumeDb, -80, 0) / 20) : 1;
  ytScript(`document.querySelectorAll('video,audio').forEach(v => v.volume = ${v.toFixed(4)})`);
}

// ───────────── engine / player events ─────────────
engine.on('changed', () => { postSoon('state'); if (!engine.isPlaying && engine.holdsDevice) considerLettingGo(4000); if (engine.isPlaying && ytActive && !engineLive()) { ytActive = false; pauseYt(); } });
engine.on('loading', t => { if (ytActive && !(t && t.id === 'yt-live')) { ytActive = false; pauseYt(); } });
engine.on('failed', msg => post('error', { message: msg }));
// ───────────── media keys (play / pause, next, previous) ─────────────
// Held from start to quit, whatever is playing or loaded. They used to be registered only while a track was loaded in
// MIKU's own core and dropped whenever it stopped (paused long enough, device let go, another core): the keys then
// went to Apple Music instead. macOS hands global media keys only to a trusted accessibility client: ask once.
const { globalShortcut, systemPreferences } = require('electron');
const MEDIA_KEYS = [['MediaPlayPause', 'toggle'], ['MediaNextTrack', 'nexttrack'], ['MediaPreviousTrack', 'previoustrack'], ['MediaStop', 'stop']];
const isMediaKey = k => typeof k === 'string' && /^Media(PlayPause|NextTrack|PreviousTrack|Stop)$/.test(k);
const mediaKeyShield = {
  register: (k, fn) => isMediaKey(k) ? true : globalShortcut.register(k, fn),
  unregister: k => { if (!isMediaKey(k)) globalShortcut.unregister(k); },
  isRegistered: k => globalShortcut.isRegistered(k),
  unregisterAll: () => { for (const k of mikuShortcuts) globalShortcut.unregister(k); mikuShortcuts.clear(); },
};
const mikuShortcuts = new Set();
function bindMediaKeys() {
  try {
    if (!systemPreferences.isTrustedAccessibilityClient(false) && !S.mediaKeysAsked) {
      S.mediaKeysAsked = true; saveSoon();
      systemPreferences.isTrustedAccessibilityClient(true);   // shows macOS's 輔助使用 prompt once
    }
  } catch (e) { Log.error('Accessibility check', e); }
  const missing = [];
  for (const [key, action] of MEDIA_KEYS) {
    if (globalShortcut.isRegistered(key)) continue;
    if (!globalShortcut.register(key, () => onMediaKey({ action }))) missing.push(key);
  }
  if (missing.length) Log.info('Media keys not available yet: ' + missing.join(', '));
}
engine.on('media', m => onMediaKey(m));
// A key pressed before start-up is done runs once it is (the last one wins; AU-6: the keys work right after launch).
let keyWaiting = null;
function onMediaKey(m) {
  if (!started) {
    const first = !keyWaiting; keyWaiting = m;
    if (first) startup.then(() => { const k = keyWaiting; keyWaiting = null; if (k) onMediaKey(k); });
    return;
  }
  if (liveActive()) {
    if (m.action === 'nexttrack') ytClick('.next-button'); else if (m.action === 'previoustrack') ytClick('.previous-button');
    else if (m.action === 'seekto') return;
    else if ((m.action === 'play' && ytPlaying) || (m.action === 'pause' && !ytPlaying)) return;
    else ytClick('.play-pause-button');
    return;
  }
  // play / pause (Now Playing, a headset's buttons, the panel) say which they want: only a change of state toggles, and
  // a track still opening counts as what that load will do (wantedPlay): play then never pauses it. ⏯ is toggle.
  if (m.action === 'play' || m.action === 'pause') { if ((m.action === 'play') !== engine.wantedPlay) player.toggle(); }
  else if (m.action === 'toggle') player.toggle();
  else if (m.action === 'nexttrack') player.next();
  else if (m.action === 'previoustrack') player.previous();
  else if (m.action === 'stop') engine.pause();
  else if (m.action === 'seekto') player.seek(m.pos);
}
// MIKU in macOS's Now Playing (now-playing.js): the ⏯ ⏭ ⏮ keys, a Bluetooth headset's buttons and Control Center reach
// MIKU from any app without the accessibility permission the keys above need
const { NowPlaying } = require('./now-playing');
const nowPlaying = new NowPlaying(m => onMediaKey({ ...m, from: 'np' }));
/** Playing as shown (play bar, Now Playing, the phone): a track still opening that will play counts (Windows: PlayIntended). */
const shownPlaying = () => engine.isPlaying || (engine.isLoading && engine.wantedPlay);
function nowPlayingState() {
  if (liveActive()) {
    const parts = (ytMeta.by || '').split('•').map(s => s.trim()).filter(Boolean);
    return { key: 'yt-live:' + (ytMeta.title || ''), title: ytMeta.title || 'YouTube Music', artist: parts[0] || '', album: parts[1] || '',
      duration: ytMeta.d || 0, pos: ytMeta.t || 0, playing: !!ytPlaying };
  }
  const t = engine.track || player.current;
  if (!t) return null;
  const pos = engine.isLoaded ? engine.position : (engine.track == null ? (S.resumePosition || 0) : engine.position);
  return { key: t.id, title: t.title || path.basename(t.path || ''), artist: t.artist || '', album: t.album || '', duration: t.duration || 0, pos: pos || 0, playing: shownPlaying() };
}
let npArtAsked = null;
function updateNowPlaying() {
  const s = nowPlayingState();
  nowPlaying.update(s);
  if (!s) return;
  if (s.key.startsWith('yt-live')) { nowPlaying.setArt(s.key, null); return; }
  if (nowPlaying.artFor === s.key || npArtAsked === s.key || !nowPlaying.proc) return;
  const key = npArtAsked = s.key;   // asked once per track, even when there is no cover
  mediaAsync('/art/t/' + encodeURIComponent(key), new URLSearchParams('s=600')).then(r => {
    const cur = nowPlayingState();
    if (cur && cur.key === key) nowPlaying.setArt(key, r && r.data);
  }).catch(() => { }).finally(() => { if (npArtAsked === key) npArtAsked = null; });
}
engine.on('devicechange', () => { post('devicesChanged', {}); checkOutputTargetSoon(); });
// The device the cores play to may have become (or stopped being) the built-in speakers: exclusive mode is then
// applied or dropped (output-target.js), with the track continuing where it was.
async function checkOutputTarget() {
  if (!(await outputTarget.refresh())) return false;
  await engine.reconfigure(); postSoon('state'); post('devicesChanged', {});
  return true;
}
let outputCheckTimer = null;
function checkOutputTargetSoon() {
  if (S.outputMode !== 'coreaudio-exclusive' && !outputTarget.builtIn) return;
  clearTimeout(outputCheckTimer); outputCheckTimer = setTimeout(() => checkOutputTarget().catch(e => Log.error('Output target', e)), 600);
}
// Exclusive mode and the listener tries to change the held device's volume through macOS: ask to switch to shared mode
// (volume-attempt.js). Yes: shared mode, the track goes on where it was, and the device becomes the system output.
const sharePrompt = require('./share-prompt');
const { VolumeAttempt, makeSystemOutput } = require('./volume-attempt');
async function heldDevice() {
  if (S.outputMode !== 'coreaudio-exclusive' || outputTarget.sharedInstead || !engine.holdsDevice) return null;
  const now = volumeAttempt.device, name = engine.deviceName();
  if (now && now.name === name) return now;
  const list = await outputTarget.list();
  const d = list && ((S.deviceId && list.find(x => x.id === S.deviceId && x.name === name)) || list.find(x => x.name === name));
  return d ? { id: d.id, name: d.name } : null;
}
const volumeAttempt = new VolumeAttempt(heldDevice, d => {
  const en = uiLang();
  const t = {
    'zh-Hant': ['要切換到共享模式嗎？', `MIKU 正在獨佔「${d.name}」，macOS 不能調整它的音量。切換後就能用系統音量調整。`, '先不要', '切換到共享'],
    'zh-Hans': ['要切换到共享模式吗？', `MIKU 正在独占“${d.name}”，macOS 不能调整它的音量。切换后就能用系统音量调整。`, '先不要', '切换到共享'],
    en: ['Switch to shared mode?', `MIKU has exclusive use of “${d.name}”, so macOS can’t change its volume. In shared mode the system volume works.`, 'Not now', 'Switch to shared'],
    ja: ['共有モードに切り替えますか？', `MIKU が「${d.name}」を排他使用しているため、macOS で音量を変更できません。共有モードならシステムの音量を使えます。`, '今はしない', '共有に切り替え'],
  }[en];
  sharePrompt.ask({ title: t[0], text: t[1], no: t[2], yes: t[3] }, async yes => {
    if (yes === false) volumeAttempt.decline();
    if (!yes || quitting || S.outputMode !== 'coreaudio-exclusive') return;
    Log.info(`Exclusive output: switching to shared mode, as asked (${d.name})`);
    try {
      await applySettings({ outputMode: 'coreaudio' });
      if (!engine.isLoaded) engine.releaseDevice();
      post('settings', { outputMode: S.outputMode }); postSoon('state');
      await makeSystemOutput(d.id);
      post('devicesChanged', {});
    } catch (e) { Log.error('Switch to shared mode', e); }
  });
});
engine.on('changed', () => volumeAttempt.update());
engine.on('devicechange', () => volumeAttempt.update());
player.on('now', () => postSoon('state'));
player.on('queue', () => postSoon('queue'));
lib.on('progress', p => {
  post('scan', p);
  if (!p.scanning && !autoArtStarted && S.onlineArt && lib.count > 0) {
    autoArtStarted = true;
    const ac = artJob = new AbortController();
    art.fetchAllMissing(null, ac.signal, false).catch(() => { });
  }
});
lib.on('changed', () => { player.validate(); post('library', { revision: lib.revision }); });
// a library folder went away (an unplugged drive) or came back: its songs are shown greyed out and passed over (LIB-18);
// the next song opened ahead of time is chosen again
lib.on('offline', roots => { try { engine.invalidateNext(); } catch (e) { Log.error('Offline: next', e); } post('offline', { roots }); });
// (the checks start once the library is loaded: startOfflineChecks)
art.on('updated', (kind, id) => post('art', { kind, id }));
cd.on('changed', () => { const i = cd.info(); post('cd', i); if (i.disc) post('art', { kind: 'a', id: i.disc.id }); });
cd.on('rip', p => post('cdRip', p));

// keep the Mac awake enough to keep playing (display may sleep)
let psb = null;
engine.on('changed', () => {   // (was a 2 s clock, also while nothing played)
  const want = engine.isPlaying;
  if (want && psb == null) psb = powerSaveBlocker.start('prevent-app-suspension');
  else if (!want && psb != null) { powerSaveBlocker.stop(psb); psb = null; }
});

// ───────────── exclusive mode: when MIKU lets go of the DAC ─────────────
// MIKU keeps the DAC it holds in exclusive mode for as long as it plays, and for as long as the listener is in MIKU:
// between tracks, paused, stopped, at the end of the queue (so the next track starts on the same device, the system
// output does not jump about in between, and MIKU's own sounds can be heard on it). It lets go — hog mode released,
// the device's rate and format and the system output put back — once the listener has left MIKU for another program
// with nothing playing, so the rest of the system can use and select the device again. Back in MIKU, Play takes it
// again and continues at the same place.
let letGoTimer = null;
const mikuInFront = () => BrowserWindow.getAllWindows().some(w => !w.isDestroyed() && w.isFocused());
function considerLettingGo(delay = 1500) {
  clearTimeout(letGoTimer);
  letGoTimer = setTimeout(() => {
    if (quitting || mikuInFront() || engine.isPlaying || engine.isLoading || !engine.holdsDevice) return;
    Log.info('Exclusive output: MIKU is not in front and nothing plays, letting go of the device');
    if (engine.isLoaded) { player.saveState(); engine.stop({ release: true }); } else engine.releaseDevice();
    postSoon('state');
  }, delay);
}
app.on('browser-window-blur', () => considerLettingGo());
// ───────────── a long pause on a module's playback core ─────────────
// MIKU's own Core Audio output stops the device's IO after 30 s paused (native/audio.mm, softPaused) and keeps holding it.
// A module's core (Daphne) plays silence for as long as it is paused: its IO thread woke 300–400 times a second, more
// energy while paused (Activity Monitor ~20) than while playing (~12). After 30 s paused the track is stopped where it
// is, the device kept (exclusive mode stays held), and Play continues at the same place, as after letting go above.
let longPauseTimer = null;
function watchLongPause() {
  const paused = () => !quitting && engine.coreId !== 'miku' && engine.isLoaded && !engine.isPlaying && !engine.isLoading && !engineLive();
  if (!paused()) { clearTimeout(longPauseTimer); longPauseTimer = null; return; }
  if (longPauseTimer) return;
  longPauseTimer = setTimeout(() => {
    longPauseTimer = null;
    if (!paused()) return;
    Log.info('Paused for 30 s on a module core: stopping at the place, device kept');
    player.saveState(); engine.stop();
    postSoon('state');
  }, 30000);
}
engine.on('changed', watchLongPause);

app.on('browser-window-focus', () => clearTimeout(letGoTimer));
if (process.platform === 'darwin') app.on('did-resign-active', () => considerLettingGo());

// ───────────── extension modules ─────────────
/** The module that adds a stage to the DSP chain (dsp-stage.js), or none (進階 DSP off): MIKU's cores run it; a change to
 *  its settings reaches them, and what they report about it reaches its page. Again whenever 進階 DSP is switched. */
const stageWired = new Set();
function wireDspStage() {
  const DspStage = require('./dsp-stage'), ds = exts.dspStage();
  DspStage.provider = ds;
  DspStage.onStatus = ds ? st => post(`ext.${ds.id}.status`, [st]) : null;
  if (ds && !stageWired.has(ds.id) && typeof ds.onChange === 'function') {
    stageWired.add(ds.id);
    ds.onChange(() => { if (exts.dspStage()) engine.applyDsp(); });
  }
}
/** What one module gets from MIKU (the Mac side of IExtensionHost). */
function loadExtensions() {
  exts.advanced = !!S.advancedDsp;   // De-Asspy: loaded only while 進階 DSP is on (extensions.js)
  exts.loadAll((id, dir) => {
    const dataDir = path.join(AppPaths.Root, 'ext', id);
    try { fs.mkdirSync(dataDir, { recursive: true }); } catch { }
    return {
      dataDir, extensionDir: dir,
      get ffmpegPath() { return ff.Ffmpeg.available ? ff.Ffmpeg.path : null; },
      // a DSP stage module: whether the playback in use can run its stage now (null: it can), else why not. MIKU's own
      // core on Web Audio needs its WebAssembly build; the native core and the other cores need its library
      dspStageBlocked: () => {
        const D = require('./dsp-stage'), web = engine.coreId === 'miku' && engine.backend && !engine.nativeAvailable;
        return web ? (D.web() ? null : 'web') : (D.native() ? null : 'native');
      },
      get tracks() { return lib.allTracks; },
      get isPlaying() { return engine.isPlaying; },
      // the track playing and the ones after it (a module analyses what is about to play first)
      upcoming: n => player.index < 0 ? [] : player.queue.slice(player.index, player.index + Math.max(0, n)),
      onLibraryChanged: fn => lib.on('changed', () => { try { fn(); } catch (e) { Log.error(`[${id}] library`, e); } }),
      onPlaybackChanged: fn => player.on('now', () => { try { fn(); } catch (e) { Log.error(`[${id}] playback`, e); } }),
      play: (ids, shuffle, start = -1) => player.playList(ids, start, !!shuffle),
      // what played (each track once it is left), what played lately, adding to the queue, the queue's source
      onTrackPlayed: fn => player.on('played', (t, seconds, skipped, stopped, source, back) => {
        try { fn({ id: t.id, seconds, duration: t.duration || 0, skipped, stopped, source, back: !!back }); } catch (e) { Log.error(`[${id}] played`, e); }
      }),
      get recentlyPlayed() { return (S.recent || []).slice(); },
      enqueue: (ids, next = false) => player.add(ids, !!next),
      get queueSource() { return S.queueSource || null; },
      post: (ev, data) => post(`ext.${id}.${ev}`, data),
      getSetting: key => (S.ext[id] || {})[key] ?? null,
      setSetting: (key, value) => { const o = S.ext[id] || (S.ext[id] = {}); if (value == null) delete o[key]; else o[key] = value; saveSoon(); },
      log: message => Log.info(`[${id}] ${message}`),
      // for a playback core: MIKU's own rules and services
      isDsd, isLossy, isLive: t => !!t && t.id === 'yt-live',
      // a core that plays the live track reads the page's audio here (float32 stereo frames; live-relay.js)
      liveSocket,
      replayGainDb: t => require('./web-audio').WebAudioEngine.prototype.rgDb.call({ s: S }, t),
      // an installed module's DSP stage as a native core runs it ({ id, name, lib, settings, takesEq, summary }; null when
      // none): a core of its own (Daphne) loads the same library, after its channel tools and before its limiter
      get dspStage() {
        const D = require('./dsp-stage'), n = D.native();
        return n && Object.assign(n, { name: D.provider.name || '', summary: D.summary() });
      },
      // the media keys are MIKU's for the whole run (mediaKeys below): a core's own register / unregister of them is
      // ignored, so a core that stops after a pause no longer takes them away
      globalShortcut: mediaKeyShield,
      openPath: p => shell.openPath(p),
    };
  });
  if (S.audioCore && S.audioCore !== 'miku' && !exts.core(S.audioCore)) Log.info(`Playback core "${S.audioCore}" is not available: using MIKU's own`);
  // a module that chooses what plays when the queue runs out (「佇列播完後」, its own lists)
  player.continuation = exts.continuation();
  // a module that adds a stage to the DSP chain (dsp-stage.js): MIKU's cores run it; a change to its settings reaches
  // them, and what they report about it reaches its page
  wireDspStage();
  // a module that measures loudness: ReplayGain levels tracks without tags by it (web-audio.js rgDb)
  const lp = exts.loudness();
  if (lp) {
    const { WebAudioEngine } = require('./web-audio');
    WebAudioEngine.loudness = {
      source: lp.id,
      track: t => { try { return t && t.path ? lp.lookup(t.path) : null; } catch (e) { Log.error('[ext] loudness', e); return null; } },
      album: t => {
        // the album's loudness from its tracks' (BS.1770 sums energy over time), once every track is measured; a loose
        // folder of singles is no album
        const al = t && lib.getAlbum(t.albumId);
        if (!al || al.loose) return WebAudioEngine.loudness.track(t);
        let energy = 0, time = 0, peak = 0;
        for (const x of al.tracks) {
          const m = WebAudioEngine.loudness.track(x);
          if (!m) return null;
          if (!isFinite(m.lufs)) continue;
          const w = x.duration > 0 ? x.duration : 1;
          energy += w * Math.pow(10, m.lufs / 10); time += w; peak = Math.max(peak, m.peak);
        }
        return time > 0 ? { lufs: 10 * Math.log10(energy / time), peak } : null;
      },
    };
  }
}

// ───────────── messaging ─────────────
const RemoteEvents = new Set(['state', 'queue', 'error', 'library', 'favs', 'playlists']);
let lastTick = null, lastTickAt = 0;   // the last periodic state sent to the page
function post(ev, d, tick = false) {
  if (remote && RemoteEvents.has(ev) && remote.hasClients && (!tick || Date.now() - remoteTickAt >= 600)) {
    if (tick) remoteTickAt = Date.now();
    try { remote.broadcast(JSON.stringify({ ev, d })); } catch (e) { Log.error('Remote broadcast', e); }
  }
  if (!ready || !win || win.isDestroyed()) return;
  if (tick && (!uiVisible || !win.isVisible() || win.isMinimized())) return;
  if (tick) {
    // paused / stopped: the periodic state is the same every time; don't make the page parse and redraw it 5×/s
    // (a change is posted at once by postSoon, and the same state still goes out once a second)
    const s = JSON.stringify(d), now = Date.now();
    if (s === lastTick && now - lastTickAt < 1000) return;
    lastTick = s; lastTickAt = now;
  }
  win.webContents.send('host', { ev, d });
}
const pending = new Set();
function postSoon(what) {
  if (pending.has(what)) return;
  pending.add(what);
  setTimeout(() => { pending.delete(what); if (what === 'state') { post('state', state()); updateNowPlaying(); } else if (what === 'queue') post('queue', queueDto()); }, 30);
}
let nativeVisible = null;
function syncWindowVisibility() {
  const visible = !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  if (visible === nativeVisible) return;
  nativeVisible = visible;
  uiVisible = visible;
  post('windowVisibility', { visible });
  if (visible && ready) post('state', state());
}
function stateTick() {
  // Some macOS window configurations omit hide/show events; reuse this tick to reconcile native visibility.
  syncWindowVisibility();
  updateNowPlaying();
  const visible = ready && uiVisible && win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  const connected = remote && remote.hasClients;
  if (visible || connected) post('state', state(), true);
  const active = engine.isPlaying || (liveActive() && ytPlaying);
  setTimeout(stateTick, active && visible ? 200 : active && connected ? 600 : 1000);
}
setTimeout(stateTick, 200);

ipcMain.on('host', async (e, raw) => {
  if (!win || e.sender !== win.webContents) return;
  let msg; try { msg = JSON.parse(raw); } catch { return; }
  let r = null, err = null;
  try { r = await handleRpc(msg.m, msg.a || {}); } catch (ex) { err = ex.message; Log.error('RPC ' + msg.m, ex); }
  if (msg.id && win && !win.isDestroyed()) win.webContents.send('host', { id: msg.id, r: r === undefined ? null : r, e: err });
});

function state() {
  const m = engine.meter();
  if (liveActive()) {
    const parts = (ytMeta.by || '').split('•').map(s => s.trim()).filter(Boolean);
    const viaEngine = engineLive() && engine.isLoaded && !!engine.signal;   // the playback core plays the page's audio
    return {
      trackId: 'yt-live', playing: ytPlaying, loaded: true, pos: Math.max(0, (ytMeta.t || 0) - (viaEngine ? engine.liveLatency || 0 : 0)), dur: ytMeta.d || 0, index: player.index,
      volumeDb: S.volumeDb, muted: S.muted, volumeMode: S.volumeMode, repeat: S.repeat, shuffle: S.shuffle,
      signal: viaEngine ? engine.signal : { codec: 'YouTube', sourceRate: 48000, sourceBits: 0, dsd: false, lossy: true, resampled: false, outputRate: engine.st.rate || 48000, outputFormat: '32-bit 浮點', outputBits: 32, mode: 'Core Audio', device: engine.deviceName(), dspActive: false, volumeMode: S.volumeMode, quality: 'low', note: 'YouTube Music 由內建瀏覽器直接播放，不經過 MIKU 的 DSP。' },
      live: { title: ytMeta.title || '', artist: parts[0] || '', album: parts[1] || '', img: ytMeta.img || '' },
      meter: viaEngine ? m : { l: 0, r: 0, clips: 0, underruns: 0 },
    };
  }
  const t = engine.track || player.current;
  return {
    trackId: t ? t.id : null, playing: shownPlaying(), loaded: engine.isLoaded,
    pos: engine.isLoaded ? engine.position : (engine.track == null ? (S.resumePosition || 0) : engine.position),
    dur: t ? t.duration : 0, index: player.index, volumeDb: S.volumeDb, muted: S.muted, volumeMode: S.volumeMode,
    repeat: S.repeat, shuffle: S.shuffle, signal: engine.signal, meter: m,
  };
}
const queueDto = () => ({ ids: player.queue.slice(), index: player.index, shuffle: S.shuffle, repeat: S.repeat, source: S.queueSource || null,
  // where the queue goes on with a module's Smart Playlist (「佇列播完後」 handed to it): from that index on
  continued: player.continuedFrom >= 0 && player.continuation ? { from: player.continuedFrom, ext: player.continuation.id } : null });
const coresDto = () => [{ id: 'miku', name: 'FFmpeg', dsdPcmRate: true }, ...exts.cores().map(c => ({ ...(c.info || {}), id: c.id, name: c.name }))];
const init = () => ({ settings: S, version: app.getVersion(), ffmpeg: ff.Ffmpeg.available, cores: coresDto(), asio: [], scan: lib.progress, offline: lib.offlineRoots(), state: state(), queue: queueDto(),
  platform: 'mac', sysLang: sysLang(), extensions: exts.list(),
  loudness: exts.loudness() ? exts.loudness().name : null,   // ReplayGain's "source" option names it (settings.js)
  continuation: exts.continuation() ? exts.continuation().name : null });   // 「佇列播完後」 handed to a module (settings.js)

function lyricsDto(t, r) {
  return { id: t.id, source: r.source, synced: r.synced, instrumental: !!r.instrumental, lines: r.lines.map(l => ({ ...l, trans: cleanTranslation(l.trans) })), offset: S.lyricOffsets[t.id] || 0 };
}
const dataBytes = d => { d = String(d || ''); const c = d.indexOf(','); if (c >= 0 && d.startsWith('data:')) d = d.slice(c + 1); return Buffer.from(d, 'base64'); };

// ───────────── tag editor ─────────────
function tagsDto(albumId) {
  const al = lib.getAlbum(albumId);
  if (!al) throw new Error('找不到這張專輯');
  return {
    id: al.id, folder: al.folder, loose: al.loose, artSource: art.sourceOf(al.id),
    tracks: al.tracks.map(t => ({
      id: t.id, file: path.basename(t.path), path: t.path, title: t.title, artist: t.artist, albumArtist: t.albumArtist, album: t.album,
      genre: t.genre, composer: t.composer, year: t.year, track: t.trackNo, disc: t.discNo, dur: Math.round(t.duration * 100) / 100,
      codec: t.codec, hasPic: !!t.hasPic, writable: TagWriter.canWrite(t.path),
    })),
  };
}

/** The cover to embed: JPEG / PNG up to 1600 px and 2.5 MB as they are, anything else as a JPEG of at most 1600 px. */
function prepareCover(bytes) {
  if (!bytes || bytes.length < 500) throw new Error('圖片太小或無效');
  const jpeg = bytes[0] === 0xFF && bytes[1] === 0xD8, png = bytes[0] === 0x89 && bytes[1] === 0x50;
  const img = nativeImage.createFromBuffer(bytes);
  if (img.isEmpty()) throw new Error('無法讀取這張圖片（請用 JPEG 或 PNG）');
  const { width: w, height: h } = img.getSize();
  if (w < 50 || h < 50) throw new Error('圖片太小');
  if ((jpeg || png) && Math.max(w, h) <= 1600 && bytes.length <= 2500000) return { data: bytes, mime: jpeg ? 'image/jpeg' : 'image/png' };
  const out = resize(bytes, Math.min(1600, Math.max(w, h)));
  if (!out || out[0] !== 0xFF || out[1] !== 0xD8) throw new Error('無法轉換這張圖片');
  return { data: out, mime: 'image/jpeg' };
}

const BadName = /[\/:*?"<>|\x00-\x1F]/;
async function saveTags(a) {
  if (lib.progress.scanning) throw new Error('媒體庫正在掃描，請等掃描完成後再儲存');
  const albumId = a.id, job = a.job || null;
  const album = lib.getAlbum(albumId);
  if (!album) throw new Error('找不到這張專輯');
  const edits = new Map();
  for (const e of Array.isArray(a.tracks) ? a.tracks : []) {
    if (!e || !e.id || !e.set || typeof e.set !== 'object') continue;
    const d = {};
    for (const [k, v] of Object.entries(e.set)) if (TagWriter.Fields.includes(k)) d[k] = typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
    if (Object.keys(d).length) edits.set(e.id, d);
  }
  let cover = null, removeCover = false, coverIds = null;
  const cv = a.cover;
  if (cv && typeof cv === 'object') {
    if (Array.isArray(cv.ids) && cv.ids.length) coverIds = new Set(cv.ids);
    if (cv.mode === 'remove') removeCover = true;
    else if (cv.mode === 'current') {
      const bytes = await art.currentPicture(albumId);
      if (!bytes) throw new Error('這張專輯沒有封面可以寫入');
      cover = prepareCover(bytes);
    } else if (cv.mode === 'set') {
      let bytes;
      if (cv.data) bytes = dataBytes(cv.data);
      else if (cv.url && /^https?:\/\//i.test(cv.url)) { try { bytes = await getBytes(cv.url); } catch (e) { throw new Error('封面下載失敗：' + e.message); } }
      else throw new Error('封面圖片無效');
      cover = prepareCover(bytes);
    }
  }
  const coverChanged = !!cover || removeCover;
  const renames = new Map();
  for (const e of Array.isArray(a.rename) ? a.rename : []) {
    const t = e && e.id ? lib.getTrack(e.id) : null;
    let name = e && typeof e.name === 'string' ? e.name.trim() : '';
    if (!t || t.albumId !== albumId || !name) continue;
    if (BadName.test(name) || name === '.' || name === '..' || name.startsWith('.')) throw new Error('檔名含有不能用的字元：' + name);
    const ext = path.extname(t.path);
    if (!name.toLowerCase().endsWith(ext.toLowerCase())) name += ext;
    if (name !== path.basename(t.path)) renames.set(t.id, name);
  }
  const coverFor = t => coverChanged && (!coverIds || coverIds.has(t.id));
  const targets = album.tracks.filter(t => edits.has(t.id) || coverFor(t) || renames.has(t.id));
  const wholeAlbumCover = coverChanged && album.tracks.every(coverFor);
  if (!targets.length) return { albumId, tracks: album.tracks.length, written: 0, failed: [] };

  const paths = new Set(targets.map(t => t.path.toLowerCase()));
  // Cover downloads may have yielded to a scan since the first check above.
  if (lib.progress.scanning) throw new Error('媒體庫正在掃描，請等掃描完成後再儲存');
  if ([...paths].some(p => tagsBusy.has(p) || convertInputs.has(p))) throw new Error('這張專輯正在寫入，請等它完成');
  for (const p of paths) tagsBusy.add(p);
  try {
    lib.beginEdit();
    const cur = engine.track;
    const touchesCurrent = !!(cur && paths.has(cur.path.toLowerCase()) && player.current && player.current.id === cur.id);
    let wasPlaying = false, pos = 0;
    if (touchesCurrent) { wasPlaying = engine.isPlaying; pos = engine.position; engine.stop(); await new Promise(r => setTimeout(r, 250)); }
    else if (paths.has(player.peekNext()?.path?.toLowerCase())) engine.invalidateNext();
    try {
      const failed = [];
      let done = 0, written = 0, next = 0;
      post('tagsProgress', { job, albumId, done: 0, total: targets.length, file: '' });
      // several files at once; the write slots cap it over all running saves
      await Promise.all(Array.from({ length: Math.min(WriteSlots, targets.length) }, async () => {
        while (next < targets.length) {
          const t = targets[next++];
          await takeWriteSlot();
          try {
            const withCover = coverFor(t);
            if (withCover || edits.has(t.id)) { await TagWriter.write(t.path, edits.get(t.id) || {}, withCover ? cover : null, withCover && removeCover, t); written++; }
          } catch (e) {
            const msg = e.code === 'EACCES' || e.code === 'EPERM' ? '沒有寫入權限' : e.code === 'EBUSY' ? '檔案正在被其他程式使用' : e.message;
            failed.push({ file: path.basename(t.path), error: msg });
            Log.error('Write tags ' + t.path, e);
          } finally { giveWriteSlot(); }
          post('tagsProgress', { job, albumId, done: ++done, total: targets.length, file: path.basename(t.path) });
        }
      }));
      Log.info(`Tags written: ${album.title} — ${written}/${targets.length} files` + (coverChanged ? (removeCover ? ', cover removed' : ', cover embedded') : ''));
      const moved = renames.size ? await renameFiles(album.tracks.filter(t => renames.has(t.id)).map(t => [t, renames.get(t.id)]), failed) : {};
      if (Object.keys(moved).length) moveTrackIds(moved);
      if (wholeAlbumCover && failed.length < targets.length) { art.dropStoredArt(albumId); S.artConfirmed = S.artConfirmed.filter(x => x !== albumId); saveSoon(); }
      const r = await lib.rereadAlbum(albumId, moved);
      if (!wholeAlbumCover) art.moveStoredArt(albumId, r.albumId);
      return { albumId: r.albumId, tracks: r.tracks, written, renamed: Object.keys(moved).length, failed };
    } finally {
      if (touchesCurrent) { try { await player.reload(pos, wasPlaying); } catch (e) { Log.error('Resume after tags', e); } }
    }
  } finally { for (const p of paths) tagsBusy.delete(p); }
}

/** Renames files in their folders, through temporary names (so names can be swapped); lyrics files go along. */
async function renameFiles(list, failed) {
  const moved = {};
  const plan = list.map(([t, name]) => ({ from: t.path, to: path.join(path.dirname(t.path), name) }));
  const files = plan.slice(), sides = new Set();
  try {
    const base = s => s.slice(0, s.length - path.extname(s).length);
    for (const p of plan) {
      for (const ext of ['.lrc', '.LRC', '.txt']) {
        const side = base(p.from) + ext, sideTo = base(p.to) + ext;
        if (!fs.existsSync(side)) continue;
        const stat = fs.lstatSync(side), id = stat.dev + ':' + stat.ino;
        if (sides.has(id)) continue; // .lrc and .LRC name the same file on a case-insensitive volume
        sides.add(id); files.push({ from: side, to: sideTo });
      }
    }
    await moveFilesAsync(files, renameDir);
    for (const p of plan) if (p.from !== p.to) moved[p.from] = p.to;
  } catch (e) {
    for (const p of plan) failed.push({ file: path.basename(p.from), error: '沒有改名：' + e.message });
    Log.error('Rename batch', e);
  }
  Log.info(`Renamed ${Object.keys(moved).length}/${list.length} files`);
  return moved;
}

/** Track ids come from paths: favourites, recent plays, lyric offsets, the lyrics cache and the queue follow renamed files. */
// ───────────── 轉換格式 / CUE 分軌 (converter.js; the same as Windows' MainForm.ConvertJob) ─────────────
let convertJob = null;
let publishingConversion = false;
const convertInputs = new Set();
lib.editing = () => tagsBusy.size > 0 || publishingConversion;
const isUnder = (p, folder) => { const f = path.resolve(folder) + path.sep; return path.resolve(p).toLowerCase().startsWith(f.toLowerCase()) || path.resolve(p).toLowerCase() === path.resolve(folder).toLowerCase(); };

async function convertJobRun(a, cue) {
  if (convertJob) throw new Error('正在轉換其他檔案，請稍候');
  if (!ff.Ffmpeg.path) throw new Error('找不到 FFmpeg，無法轉換格式');
  const o = Converter.options(a.opts);
  const ext = Converter.ext(o.format);
  const replace = a.mode === 'replace';
  if (replace && cue && cue.declaredTracks !== cue.tracks.length)
    throw new Error('CUE 有缺少或無效的曲目，請另存到資料夾，保留原檔');
  const dir = typeof a.dir === 'string' ? a.dir : '';
  if (!replace && (!dir || !fs.existsSync(dir))) throw new Error('請先選擇要放檔案的資料夾');
  if (replace && lib.progress.scanning) throw new Error('媒體庫正在掃描，請等掃描完成後再轉換');

  const jobs = [];
  if (!cue) {
    for (const id of L(a, 'ids')) { const t = lib.getTrack(id); if (t && t.codec !== 'YouTube') jobs.push({ id: t.id, src: t, start: 0, length: 0, meta: null, name: path.basename(t.path).replace(/\.[^.]*$/, '') }); }
  } else {
    const or = (x, y) => (x && String(x).trim()) ? x : y;
    for (const ct of cue.tracks) {
      const src = ct.source;
      const meta = {
        title: or(ct.title, 'Track ' + ct.no), artist: or(ct.performer, or(cue.performer, src.artist)), album: or(cue.title, src.album),
        album_artist: or(cue.performer, src.albumArtist), composer: or(ct.songwriter, cue.songwriter), genre: or(cue.genre, src.genre),
        date: or(cue.date, src.year > 0 ? String(src.year) : ''), track: `${ct.no}/${cue.tracks.length}`, disc: src.discNo > 0 ? String(src.discNo) : '',
      };
      jobs.push({ id: 'c' + ct.no, src, start: ct.start, length: ct.length, meta, name: `${String(ct.no).padStart(2, '0')} ${meta.title}` });
    }
  }
  if (!jobs.length) return { done: 0, failed: [], cancelled: false };

  const failed = [], reserved = new Set(), items = [], outFolders = new Set();
  const exists = p => fs.existsSync(p);
  for (const j of jobs) {
    const stem = Converter.safeName(j.name);
    if (replace) {
      const folder = path.dirname(j.src.path);
      const final = cue ? path.join(folder, stem + ext) : j.src.path.replace(/\.[^./]*$/, '') + ext;
      const same = !cue && final.toLowerCase() === j.src.path.toLowerCase();
      if (!same && (exists(final) || reserved.has(final.toLowerCase()))) {
        failed.push({ file: path.basename(final), error: '已經有同名的檔案' });
        post('convertProgress', { id: j.id, state: 'skip', error: '已經有同名的檔案' });
        continue;
      }
      reserved.add(final.toLowerCase());
      items.push({ ...j, target: path.join(folder, 'MIKU-' + require('crypto').randomUUID() + '.miku-new'), final });
    } else {
      let folder = dir;
      if (o.albumFolder) {
        const al = lib.getAlbum(j.src.albumId);
        const name = cue && cue.title ? cue.title : !al ? j.src.album : al.loose ? path.basename(al.folder) : al.title;
        folder = path.join(dir, Converter.safeName(name && name.trim() ? name : '未知專輯'));
        outFolders.add(folder);
        if (!cue && al && new Set(al.tracks.map(t => t.disc || t.discNo)).size > 1) folder = path.join(folder, 'Disc ' + (j.src.disc || j.src.discNo));
      }
      let target = path.join(folder, stem + ext);
      for (let n = 2; exists(target) || reserved.has(target.toLowerCase()); n++) target = path.join(folder, `${stem} (${n})${ext}`);
      reserved.add(target.toLowerCase());
      items.push({ ...j, target, final: target });
    }
  }

  if (replace) {
    if (items.some(it => tagsBusy.has(it.src.path.toLowerCase()))) throw new Error('這張專輯正在寫入，請等它完成');
    for (const it of items) convertInputs.add(it.src.path.toLowerCase());
  }
  const ac = convertJob = new AbortController();
  try {
    const converted = [];
    let done = 0;
    const workers = Math.max(1, Math.min(4, Math.floor(require('os').cpus().length / 2)));
    const queue = items.slice();
    await Promise.all(Array.from({ length: workers }, async () => {
      for (let it; (it = queue.shift());) {
        if (ac.signal.aborted) { post('convertProgress', { id: it.id, state: 'skip', error: '已停止' }); continue; }
        post('convertProgress', { id: it.id, state: 'run', pct: 0 });
        try {
          let pic = null;
          if (o.cover) { pic = await ff.picture(it.src.path); if (!pic) pic = await art.currentPicture(it.src.albumId).catch(() => null); }
          fs.mkdirSync(path.dirname(it.target), { recursive: true });
          let last = 0;
          await Converter.convert(it.src, it.target, o, S.dsdPcmRate || 176400, pic, x => {
            const pct = Math.floor(x * 100);
            if (pct !== last) { last = pct; post('convertProgress', { id: it.id, state: 'run', pct: x }); }
          }, ac.signal, { start: it.start, length: it.length, meta: it.meta });
          converted.push(it);
          if (!replace) { done++; post('convertProgress', { id: it.id, state: 'done' }); }
        } catch (e) {
          if (e.cancelled || ac.signal.aborted) { post('convertProgress', { id: it.id, state: 'skip', error: '已停止' }); continue; }
          Log.error('Convert ' + it.src.path, e);
          failed.push({ file: path.basename(it.final), error: e.message });
          post('convertProgress', { id: it.id, state: 'fail', error: e.message });
        }
      }
    }));
    Log.info(`Converted ${converted.length}/${items.length} → ${o.format}${cue ? ' (CUE)' : ''}${replace ? ' (replace)' : ' → ' + dir}`);

    let albumId = null;
    if (replace && converted.length) {
      while (lib.progress.scanning && !ac.signal.aborted) await new Promise(r => setTimeout(r, 80));
      if (ac.signal.aborted) {
        for (const it of converted) post('convertProgress', { id: it.id, state: 'skip', error: '已停止' });
        return { done: 0, failed, cancelled: true, dir: null, albumId: null };
      }
      publishingConversion = true;
      lib.beginEdit();
      const publish = converted.filter(it => it.src.path.toLowerCase() !== it.final.toLowerCase());
      try {
        const receipts = await moveFilesAsync(publish.map(it => ({ from: it.target, to: it.final, receipt: true })));
        if (receipts) publish.forEach((it, i) => { it.published = receipts[i]; });
      }
      catch (e) {
        for (const it of converted) post('convertProgress', { id: it.id, state: 'fail', error: e.message });
        failed.push({ file: path.basename(publish[0].final), error: e.message });
        return { done: 0, failed, cancelled: false, dir: null, albumId: null };
      }
      // the originals go to the Trash; a track that is playing is stopped first
      const leaving = new Set(converted.map(i => i.src.path.toLowerCase()));
      const cur = engine.track;
      const touches = !!(cur && cur.codec !== 'YouTube' && leaving.has(cur.path.toLowerCase()));
      let wasPlaying = false, pos = 0;
      if (touches) { wasPlaying = engine.isPlaying; pos = engine.position; engine.stop(); await new Promise(r => setTimeout(r, 250)); }
      else if (leaving.has(player.peekNext()?.path?.toLowerCase())) engine.invalidateNext();
      const moved = {};
      const albums = [...new Set(converted.map(i => i.src.albumId))];
      if (cue) {
        for (let i = converted.length - 1; i >= 0; --i) {
          const it = converted[i];
          try {
            if (stillPublished(it.final, it.published)) continue;
            throw new Error('轉換檔案已變動，保留原檔');
          } catch (e) {
            converted.splice(i, 1);
            failed.push({ file: path.basename(it.final), error: e.message });
            post('convertProgress', { id: it.id, state: 'fail', error: e.message });
          }
        }
        if (converted.length === jobs.length) {
          // Stop at the first failed source. Its track marks must stay beside it.
          let recycling;
          try {
            for (const file of new Set([...converted.map(i => i.src.path), cue.path])) {
              recycling = file;
              await shell.trashItem(file);
            }
          } catch (e) { failed.push({ file: path.basename(recycling), error: e.message }); }
        } else failed.push({ file: path.basename(cue.path), error: '有曲目沒有切出來，原本的檔案保留' });
        for (const it of converted) { done++; post('convertProgress', { id: it.id, state: 'done' }); }
      } else {
        for (const it of converted) {
          try {
            if (it.published && !stillPublished(it.final, it.published)) throw new Error('轉換檔案已變動，保留原檔');
            await shell.trashItem(it.src.path);
            if (it.src.path.toLowerCase() === it.final.toLowerCase()) await moveFilesAsync([{ from: it.target, to: it.final }]);
            else moved[it.src.path] = it.final;
            done++;
            post('convertProgress', { id: it.id, state: 'done' });
          } catch (e) {
            let error = e.message;
            if (it.published) {
              try {
                if (!undoPublish(it.src.path, it.final, it.published)) error += '（請確認轉換檔案 ' + it.final + '）';
              } catch (rollback) {
                error += '（無法撤回 ' + it.final + '）';
                Log.error('Convert rollback', rollback);
              }
            }
            failed.push({ file: path.basename(it.src.path), error });
            post('convertProgress', { id: it.id, state: 'fail', error });
            Log.error('Convert replace ' + it.src.path, e);
          }
        }
      }
      if (Object.keys(moved).length) moveTrackIds(moved);
      for (const id of albums) { try { await lib.rereadAlbum(id, moved); } catch (e) { Log.error('Reread after convert', e); } }
      for (const it of converted) { const t = lib.getTrack(hash(it.final.toLowerCase())); if (t) { albumId = t.albumId; break; } }
      if (touches && !cue) { try { await player.reload(pos, wasPlaying); } catch (e) { Log.error('Resume after convert', e); } }
    } else if (!replace && converted.length && S.folders.some(f => isUnder(dir, f))) lib.startScan();
    return { done, failed, cancelled: ac.signal.aborted, dir: replace ? null : outFolders.size === 1 ? [...outFolders][0] : dir, albumId };
  } finally {
    if (replace) for (const it of items) if (fs.existsSync(it.src.path)) {
      try { fs.unlinkSync(it.target); } catch (e) { if (e.code !== 'ENOENT') Log.error('Conversion staging', e); }
    }
    convertInputs.clear(); publishingConversion = false; convertJob = null;
  }
}

function moveTrackIds(moved) {
  const map = new Map(Object.entries(moved).map(([a, b]) => [hash(a.toLowerCase()), hash(b.toLowerCase())]));
  const remap = id => map.get(id) || id;
  S.favorites = S.favorites.map(remap);
  for (const pl of S.playlists || []) pl.tracks = pl.tracks.map(remap);
  S.recent = S.recent.map(remap);
  const offsets = Object.entries(S.lyricOffsets);
  S.lyricOffsets = Object.fromEntries(offsets.filter(([id]) => !map.has(id)));
  for (const [id, off] of offsets) if (map.has(id)) S.lyricOffsets[remap(id)] = off;
  try {
    const files = [...map].filter(([a, b]) => a !== b).map(([a, b]) => ({ from: LyricsService.cacheFile(a), to: LyricsService.cacheFile(b) })).filter(p => fs.existsSync(p.from));
    const leaving = new Set(files.map(p => p.from));
    for (const p of files.slice()) if (fs.existsSync(p.to) && !leaving.has(p.to))
      files.push({ from: p.to, to: p.to + '.miku-previous-' + require('crypto').randomUUID() });
    moveFiles(files);
  } catch (e) {
    Log.error('Rename lyrics cache', e);
  }
  player.renameIds(map);
  saveSoon();
  post('favs', S.favorites);
  post('playlists', S.playlists || []);
}

function openExternal(u) { if (u && /^https?:\/\//.test(u)) shell.openExternal(u).catch(() => { }); }

/** own: this Mac's own library and covers whatever the page shows (what the phone remote and other MIKUs are sent). */
async function mediaAsync(p, query, own = false) {
  if (!started) await startup;
  const size = clamp(parseInt(query && query.get('s'), 10) || 600, 16, 2000);
  let data = null, type = 'image/jpeg', cache = 'max-age=86400';
  const raw = !!query && query.get('raw') === '1';   // the cover view: the picture whole, without the framing picked for it
  if (p === '/library.json') { data = remoteLib.active && !own ? remoteLib.json() : lib.exportJson(); type = 'application/json; charset=utf-8'; cache = 'no-store'; }
  else if (p.startsWith('/art/a/cd-')) data = cd.coverImage(size);
  // covers of the Windows PC's library come from there (kept on disk)
  // (a cover picked or cut on this Mac only: 設定 → 遠端音樂庫 → 封面與裁切 off)
  else if (!own && p.startsWith('/art/a/') && !syncArt() && art.hasLocalRemoteArt(decodeURIComponent(p.slice(7))) && remoteLib.getAlbum(decodeURIComponent(p.slice(7))))
    data = await art.albumAsync(decodeURIComponent(p.slice(7)), size, raw);
  else if (!own && (p.startsWith('/art/a/') && remoteLib.getAlbum(decodeURIComponent(p.slice(7))) && !lib.albums.has(decodeURIComponent(p.slice(7))))
    || (!own && p.startsWith('/art/t/') && remoteLib.getTrack(decodeURIComponent(p.slice(7))) && !lib.byId.has(decodeURIComponent(p.slice(7))))) data = await remoteLib.art(p, size, raw);
  else if (!own && p.startsWith('/art/r/') && remoteLib.active) data = await remoteLib.art(p, size) || await art.artistAsync(decodeURIComponent(p.slice(7)), size);
  else if (p.startsWith('/art/a/')) data = await art.albumAsync(decodeURIComponent(p.slice(7)), size, raw);
  else if (p.startsWith('/art/t/')) data = await art.trackAsync(decodeURIComponent(p.slice(7)), size, raw);
  else if (p.startsWith('/art/r/')) data = await art.artistAsync(decodeURIComponent(p.slice(7)), size);
  return { data, type, cache };
}

async function devicesDto() {
  const list = await engine.listDevices();
  const cur = list.find(d => d.id === S.deviceId) || list.find(d => d.isDefault);
  if (engine.nativeAvailable) {
    const native = await engine.probeDevice(S.deviceId);
    const mode = outputTarget.sharedInstead ? '共享（內建揚聲器沒有自己的音量，不使用獨佔，可用系統音量調整）' : S.outputMode === 'coreaudio-exclusive' ? '獨佔' : '共享';
    const busy = native && native.ownerName ? ` · 正被 ${native.ownerName} 獨佔` : '';
    const caps = native ? { ...native, mixRate: native.rate, mixChannels: native.channels, hardwareVolume: false,
      summary: `Core Audio ${mode} · 目前 ${native.rate / 1000} kHz · ${native.physicalFormat}${busy}`, formats: {} } : null;
    return { devices: list, caps, asio: [], nativeAvailable: true };
  }
  const rate = engine.st.rate || 48000;
  const caps = cur ? { id: cur.id, name: cur.name, mixRate: rate, mixChannels: 2, hardwareVolume: false, summary: `Core Audio · 目前 ${rate / 1000} kHz`, rates: [], formats: {} } : null;
  return { devices: list, caps, asio: [], nativeAvailable: engine.nativeAvailable };
}

const Protected = new Set(['remoteLib', 'queue', 'queueContinuedFrom', 'folders', 'favorites', 'playlists', 'recent', 'searchHistory', 'acoustIdKey', 'ext']);
async function applySettings(patch) {
  let device = false, output = false, dsp = false, volume = false, rg = false, rem = false, dsdRate = false;
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in S) || Protected.has(k)) continue;
    if (JSON.stringify(S[k]) === JSON.stringify(v)) continue;
    if (k === 'outputMode' && !['coreaudio', 'coreaudio-exclusive'].includes(v)) continue;
    S[k] = v;
    if (k === 'audioCore' && v !== 'miku' && !exts.core(v)) { S[k] = 'miku'; }
    if (k === 'outputMode' || k === 'autoSampleRate' || k === 'audioCore' || k === 'dsdMode' || k === 'maxDsd') output = true;
    if (k === 'dsp') { S.dsp = Object.assign(defaults().dsp, v || {}); dspTrial.clear(); dsp = true; }
    if (k === 'deviceId') device = true;
    if (k === 'volumeMode' || k === 'muted' || k === 'volumeDb') volume = true;
    if (k === 'replayGain' || k === 'replayGainPreamp' || k === 'replayGainNoInfoPreamp') rg = true;
    if (k === 'remoteEnabled' || k === 'remotePort') rem = true;
    if (k === 'autoContinue' && engine.isPlaying) player.ensureAutoNext();
    if (k === 'gapless' && !v) engine.invalidateNext();
    if (k === 'watchFolders') lib.watch();   // 自動偵測新歌曲: start / stop watching the library folders now (as Windows)
    if (k === 'dsdPcmRate' && engine.track) { engine.invalidateNext(); dsdRate = isDsd(engine.track); }
    // 進階 DSP: De-Asspy is loaded (once) or left out of the chain, and the stream is made again with or without it
    if (k === 'advancedDsp') { S.advancedDspChosen = true; exts.advanced = !!v; if (v) exts.loadAdvanced(); wireDspStage(); engine.invalidateNext(); output = true; }
  }
  if (S.volumeMode === 'hardware') S.volumeMode = 'digital';
  saveSoon();
  if (rem) await startRemote();
  if (output || device) await outputTarget.refresh().catch(e => Log.error('Output target', e));
  if (output) { await engine.reconfigure(); updateYtTap(); }
  else if (device) { await engine.setDevice(S.deviceId); postSoon('state'); }
  if (volume) { engine.applyVolume(); applyYtVolume(); }
  if (rg && !output) engine.applyReplayGain();
  if (dsp && !output) engine.applyDsp();
  // a DSD track playing on MIKU's own core is decoded at the PCM rate chosen here: start it again at the same place
  if (dsdRate && !output && engine.coreId === 'miku' && engine.track && isDsd(engine.track)) await engine.load(engine.track, engine.position, engine.isPlaying);
  return S;
}

const L = (a, n) => Array.isArray(a[n]) ? a[n].filter(x => typeof x === 'string') : [];
const N = (a, n, d = 0) => typeof a[n] === 'number' ? a[n] : d;

/** 設定 → 遠端音樂庫: edits of the other computer's albums go back to it (ui prefs, on unless turned off). */
const syncArt = () => !S.ui || S.ui.rlSyncArt !== '0';
const syncFav = () => !S.ui || S.ui.rlSyncFav !== '0';
/** art.info of a remote album while its cover is kept here: that computer's answer, with what was picked here. */
async function localRemoteArtInfo(id, a) {
  const ov = art.sourceOf(id) === 'override';
  let host = null;
  try { host = await remoteLib.albumRpc('art.info', id, a); } catch (e) { if (!ov) throw e; }
  return {
    source: ov ? 'override' : (host && host.source) || 'none', confirmed: ov || !!(host && host.confirmed),
    dims: ov && a.dims === true ? await art.sourceDims(id) : host && host.dims || null, frame: art.frame(id),
  };
}

async function handleRpc(m, a) {
  if (!started) await startup;
  if (m.startsWith('ext.')) return m === 'ext.list' ? exts.list() : exts.rpc(m, a);
  // a remote album's cover: shown and changed on the computer it is on
  if (['art.info', 'art.setUrl', 'art.setData', 'art.clear', 'art.confirm', 'art.reject', 'art.frame'].includes(m) && a && a.id && remoteLib.getAlbum(a.id) && !lib.albums.has(a.id)) {
    // 設定 → 遠端音樂庫 → 封面與裁切 off: a cover picked or cut here stays on this computer (handled below)
    if (!syncArt() && ['art.setUrl', 'art.setData', 'art.clear', 'art.frame'].includes(m)) { }
    else if (!syncArt() && m === 'art.info') return localRemoteArtInfo(a.id, a);
    else return remoteLib.albumRpc(m, a.id, a);
  }
  // 設定 → 遠端音樂庫 → 我的最愛: also on the computer the song is on
  if (m === 'fav' && a && a.id && syncFav() && remoteLib.getTrack(a.id) && !lib.byId.has(a.id))
    remoteLib.albumRpc('fav', a.id, a).catch(e => Log.info('remote fav: ' + e.message));
  switch (m) {
    // A short sound from the page (the logo's secret) while the DAC is held in exclusive mode: nothing else in the
    // system can sound on it then, so the engine mixes it into its own output. 48 kHz mono 16-bit, base64.
    case 'overlay.can': return engine.overlayReady();
    case 'overlay.play':
      if (typeof a.pcm !== 'string' || a.pcm.length > 8e6 || !(a.rate > 0)) return false;
      return engine.playOverlay({ rate: a.rate, pcm: a.pcm });
    case 'ready':
      ready = true;
      nativeVisible = null; syncWindowVisibility();
      if (!scanStarted && S.folders.length) { scanStarted = true; lib.startScan(); }
      return init();
    case 'library.files': {
      // 匯入 / 匯出播放清單 (playlistio.js): this computer's tracks with their files (ids: only those)
      const want = Array.isArray(a.ids) ? new Set(a.ids) : null;
      return lib.allTracks.filter(t => !want || want.has(t.id))
        .map(t => [t.id, t.path || '', t.title || '', t.artist || '', Math.round((t.duration || 0) * 10) / 10, t.album || '']);
    }
    case 'playlists.open': {
      // 匯入播放清單: picked here, so the page knows where each file is (relative entries are found from there)
      const r = await dialog.showOpenDialog(win, { title: tr('匯入播放清單'), properties: ['openFile', 'multiSelections'],
        filters: [{ name: tr('播放清單'), extensions: ['m3u', 'm3u8', 'pls', 'xspf', 'jspf', 'json', 'wpl', 'zpl', 'asx', 'wax', 'wvx', 'b4s', 'xml', 'nml', 'txt', 'csv', 'tsv', 'cue', 'fpl', 'fplite', 'audpl', 'dpl', 'mpcpl'] },
          { name: tr('所有檔案'), extensions: ['*'] }] });
      if (r.canceled || !r.filePaths.length) return null;
      return Promise.all(r.filePaths.map(async f => {
        try {
          const st = await fs.promises.stat(f);
          if (st.size > 50e6) return { path: f, name: path.basename(f), size: st.size };
          return { path: f, name: path.basename(f), size: st.size, data: (await fs.promises.readFile(f)).toString('base64') };
        } catch (e) { return { path: f, name: path.basename(f), error: e.message }; }
      }));
    }
    case 'playlists.check': {
      // 匯入播放清單: for each path, 0 no such file, 1 a file in one of the library's folders, 2 a file outside them
      const paths = (Array.isArray(a.paths) ? a.paths : []).filter(p => typeof p === 'string').slice(0, 20000);
      const under = (p, f) => { f = f.replace(/\/+$/, '').toLowerCase(); p = p.toLowerCase(); return p.length > f.length && p.startsWith(f) && p[f.length] === '/'; };
      return Promise.all(paths.map(async p => {
        try {
          const st = await fs.promises.stat(p);
          if (!st.isFile()) return 0;
          const full = path.resolve(p).normalize('NFC');
          return S.folders.some(f => under(full, path.resolve(f).normalize('NFC'))) ? 1 : 2;
        } catch { return 0; }
      }));
    }
    case 'folder.addPaths': {
      // 匯入播放清單: the folders of a playlist's songs that are outside the library; one scan for all of them
      const under = (p, f) => { f = f.replace(/\/+$/, '').toLowerCase(); p = p.toLowerCase(); return p === f || (p.startsWith(f) && p[f.length] === '/'); };
      for (const p of Array.isArray(a.paths) ? a.paths : []) {
        if (typeof p !== 'string') continue;
        let full;
        try { full = path.resolve(p); if (!fs.statSync(full).isDirectory()) continue; } catch { continue; }
        if (S.folders.some(f => under(full.normalize('NFC'), path.resolve(f).normalize('NFC')))) continue;
        S.folders.push(full);
      }
      saveSettings(); lib.startScan();
      return S.folders;
    }
    case 'playlists.saveFile': {
      // 匯出播放清單: .m3u8 is UTF-8 as it is; .m3u gets a BOM, so players that read .m3u in the system's code page still
      // see UTF-8
      const name = String(a.name || 'playlist').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim() || 'playlist';
      const r = await dialog.showSaveDialog(win, { title: tr('匯出播放清單'), defaultPath: path.join(app.getPath('music'), name + '.m3u8'),
        filters: [{ name: 'M3U8 (UTF-8)', extensions: ['m3u8'] }, { name: 'M3U', extensions: ['m3u'] }] });
      if (r.canceled || !r.filePath) return null;
      const bom = r.filePath.toLowerCase().endsWith('.m3u') ? '\ufeff' : '';
      await fs.promises.writeFile(r.filePath, bom + String(a.text || ''), 'utf8');
      return r.filePath;
    }
    case 'playlists.put': {
      // the page keeps the playlists (播放清單) and sends all of them after each change
      if (!Array.isArray(a.list)) return null;
      S.playlists = a.list.filter(p => p && typeof p.id === 'string' && p.id.trim()).map(p => ({
        id: p.id, name: String(p.name || '').trim() || '播放清單',
        tracks: (Array.isArray(p.tracks) ? p.tracks : []).filter(x => typeof x === 'string' && x),
        created: +p.created || 0, updated: +p.updated || 0,
      }));
      saveSoon(); post('playlists', S.playlists);
      return null;
    }
    case 'ui.visibility':
      uiVisible = a.visible === true && !!win && win.isVisible() && !win.isMinimized();
      if (uiVisible) post('state', state());
      return null;
    case 'state': return state();
    case 'queue': return queueDto();
    case 'play': await player.playList(L(a, 'ids'), N(a, 'start', -1), typeof a.shuffle === 'boolean' ? a.shuffle : S.shuffle, N(a, 'at', 0),
      a.source && typeof a.source === 'object' ? a.source : null); return null;
    case 'toggle':
      if (liveActive()) { await ytClick('.play-pause-button'); return null; }
      await player.toggle(); return null;
    case 'next':
      if (liveActive()) { await ytClick('.next-button'); return null; }
      await player.next(); return null;
    case 'prev':
      if (liveActive()) { await ytClick('.previous-button'); return null; }
      await player.previous(); return null;
    case 'seek':
      if (liveActive()) { await ytScript(`(() => { const v = document.querySelector('video'); if (v) v.currentTime = ${Number(N(a, 'pos'))}; })()`); return null; }
      await player.seek(N(a, 'pos')); return null;
    case 'lyricsLive': {
      if (!ytMeta.title) return null;
      const parts = (ytMeta.by || '').split('•').map(s => s.trim()).filter(Boolean);
      const artist = parts.length ? parts[0].replace(' 和 ', ' ').replace(' & ', ' ') : '';
      const t = { id: 'yt-' + hash(ytMeta.title + '|' + artist), title: ytMeta.title, artist, album: parts[1] || '', duration: ytMeta.d || 0, codec: 'YouTube' };
      const r = await lyrics.get(t);
      return { id: t.id, source: r.source, synced: r.synced, instrumental: r.instrumental, lines: r.lines.map(l => ({ ...l, trans: cleanTranslation(l.trans) })), offset: S.lyricOffsets[t.id] || 0 };
    }
    case 'stop': player.stopped(); S.resumePosition = engine.position; engine.stop(); return null;
    case 'volume':
      S.volumeDb = clamp(N(a, 'db', S.volumeDb), -80, 0);
      if ('muted' in a) S.muted = a.muted === true;
      engine.applyVolume(); applyYtVolume(); saveSoon(); postSoon('state');
      return null;
    case 'shuffle': player.setShuffle(a.on === true); saveSoon(); return null;
    case 'repeat': player.setRepeat(a.mode); saveSoon(); return null;
    case 'queue.add': player.add(L(a, 'ids'), a.next === true); return null;
    case 'queue.remove': player.remove(Array.isArray(a.is) ? a.is : N(a, 'i')); return null;   // is: several selected rows
    case 'queue.move': player.move(N(a, 'from'), N(a, 'to')); return null;
    case 'queue.jump': await player.jumpTo(N(a, 'i')); return null;
    case 'queue.clear': player.clearUpcoming(); return null;
    case 'settings': return applySettings(a);
    case 'dsp': {   // compare: "hold to hear the original" (every effect off for the moment, matched in loudness);
      // preview: a setting heard for the moment (a band soloed in the EQ). Neither is saved (dsp-trial.js).
      const trial = dspTrial.apply(S, a, defaults().dsp);
      engine.applyDsp(); if (!trial) saveSoon(); return null;
    }
    case 'presets': S.presets = Array.isArray(a) ? a : []; saveSoon(); return null;
    case 'dspSlots': S.dspSlots = a && typeof a === 'object' && !Array.isArray(a) ? a : null; saveSoon(); return null;
    case 'devices': return devicesDto();
    case 'probe': return (await devicesDto()).caps;
    case 'folder.add': {
      const r = await dialog.showOpenDialog(win, { title: tr('選擇音樂資料夾'), properties: ['openDirectory'], buttonLabel: tr('加入') });
      if (r.canceled || !r.filePaths.length) return null;
      const p = r.filePaths[0];
      if (!S.folders.some(f => f.toLowerCase() === p.toLowerCase())) S.folders.push(p);
      saveSettings(); lib.startScan();
      return S.folders;
    }
    case 'folder.addPath': {
      const p = a.path;
      if (p && fs.existsSync(p) && !S.folders.some(f => f.toLowerCase() === p.toLowerCase())) S.folders.push(p);
      saveSettings(); lib.startScan();
      return S.folders;
    }
    case 'folder.remove':
      S.folders = S.folders.filter(f => f.toLowerCase() !== String(a.path || '').toLowerCase());
      saveSettings(); lib.startScan();
      return S.folders;
    case 'rescan': lib.startScan(a.full === true); return null;
    case 'suggestFolders': {
      const home = app.getPath('home');
      const c = [app.getPath('music'), path.join(home, 'Music', 'Music', 'Media.localized', 'Music'), path.join(home, 'Music', 'iTunes', 'iTunes Media', 'Music')];
      try { for (const v of fs.readdirSync('/Volumes')) { for (const n of ['Music', 'MUSIC', '音樂']) c.push(path.join('/Volumes', v, n)); } } catch { }
      return [...new Set(c)].filter(p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } });
    }
    case 'lyrics': {
      const t = lib.getTrack(a.id);
      if (!t) return null;
      const r = await lyrics.get(t, a.refresh === true);
      return lyricsDto(t, r);
    }
    case 'lyrics.candidates': { const t = lib.getTrack(a.id); return t ? lyrics.candidates(t) : null; }
    case 'lyrics.apply': {
      const t = lib.getTrack(a.id);
      if (!t) return null;
      const r = await lyrics.apply(t, String(a.key || ''));
      return r ? lyricsDto(t, r) : null;
    }
    case 'lyrics.import': {
      const t = lib.getTrack(a.id);
      if (!t) return null;
      const r = lyrics.importText(t, String(a.text || ''));
      return r ? lyricsDto(t, r) : null;
    }
    case 'lyrics.clear': { const t = lib.getTrack(a.id); if (t) lyrics.clear(t); return null; }
    case 'lyrics.autoAlign': {
      const t = lib.getTrack(a.id);
      if (!t) return null;
      const ly = await lyrics.get(t);
      if (!ly.synced || ly.lines.length < 4) return { ok: false, reason: '這首歌沒有同步歌詞' };
      const r = await LyricAlign.estimate(t, ly.lines.filter(l => l.text.length).map(l => l.t)).catch(e => { Log.error('Align', e); return null; });
      if (!r) return { ok: false, reason: '無法分析這首歌的音訊' };
      if (!r.ok) return { ok: false, reason: '分析結果不夠可靠，請手動調整', offset: r.offset, confidence: r.confidence };
      S.lyricOffsets[t.id] = r.offset; saveSoon();
      return { ok: true, offset: r.offset, confidence: r.confidence };
    }
    case 'lyrics.fetchAll': {
      if (lyricsJob) lyricsJob.abort();
      const ac = lyricsJob = new AbortController();
      lyrics.fetchAll(lib.allTracks, p => post('lyricsJob', p), ac.signal).catch(e => Log.info('Lyrics job: ' + e.message)).finally(() => post('lyricsJob', { done: -1 }));
      return null;
    }
    case 'lyrics.cancel': if (lyricsJob) lyricsJob.abort(); return null;
    case 'album.reread': remoteOnly(a.id); return lib.rereadAlbum(a.id);
    case 'tags.load': remoteOnly(a.id); return tagsDto(a.id);
    case 'tags.search': return Metadata.search(a.album, a.artist, lib.getAlbum(a.id), L(a, 'sources'));
    case 'tags.release': return Metadata.get(a.source, a.id, a.country);
    case 'tags.save': remoteOnly(a.id); return saveTags(a);
    case 'convert.info': return Converter.info('垃圾桶');
    case 'convert.pickFolder': {
      const r = await dialog.showOpenDialog(win, { title: tr('選擇轉換後的檔案要放的資料夾'), properties: ['openDirectory', 'createDirectory'], buttonLabel: tr('選擇'), defaultPath: a.dir && fs.existsSync(a.dir) ? a.dir : undefined });
      return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
    }
    case 'convert.start': for (const id of L(a, 'ids')) remoteOnly(id); return convertJobRun(a, null);
    case 'convert.cancel': if (convertJob) convertJob.abort(); return null;
    case 'convert.open': if (a.path && fs.existsSync(a.path)) await shell.openPath(a.path); return null;
    case 'cd.info': return cd.info();
    case 'cd.lookup': await cd.refreshInfo(a.disc); return cd.info();
    case 'cd.eject': await cd.eject(); return null;
    case 'cd.release': await cd.chooseRelease(a.id, a.disc); return cd.info();
    case 'cd.cancel': cd.cancelRip(); return null;
    case 'cd.rip': {
      const r = await cd.rip(a);
      saveSoon();
      if (r.done > 0 && S.folders.some(f => isUnder(r.dir, f))) lib.startScan();
      return r;
    }
    case 'cue.info': {
      const cue = Converter.cueForAlbum(lib.getAlbum(a.id));
      return cue ? { cue: cue.path, cueName: path.basename(cue.path), tracks: cue.tracks.map(t => ({ no: t.no, title: t.title, performer: t.performer, dur: Math.round(t.length * 100) / 100 })) } : null;
    }
    case 'cue.split': {
      const al = lib.getAlbum(a.id);
      if (!al) throw new Error('找不到這張專輯');
      const cue = Converter.cueForAlbum(al);
      if (!cue) throw new Error('找不到這張專輯的 CUE 標記');
      return convertJobRun(a, cue);
    }
    case 'acoustid.info': return { hasKey: fp.hasKey, hasTool: !!fp.fpcalcPath };
    case 'acoustid.key': S.acoustIdKey = String(a.key || '').trim(); saveSettings(); return { hasKey: fp.hasKey };
    case 'tags.identify': {
      const al = lib.getAlbum(a.id);
      if (!al) throw new Error('找不到這張專輯');
      const ids = new Set(L(a, 'ids'));
      const list = al.tracks.filter(t => !ids.size || ids.has(t.id));
      if (fpJob) fpJob.abort();
      const ac = fpJob = new AbortController();
      try { return await fp.identify(list, p => post('fpProgress', p), ac.signal); }
      catch (e) { if (ac.signal.aborted) return null; throw e; }
    }
    case 'tags.identifyCancel': if (fpJob) fpJob.abort(); return null;
    case 'artistArt.info': return { source: art.artistSourceOf(a.name) };
    case 'artistArt.candidates': return a.search != null ? searchArt(a, true) : art.artistCandidates(a.name, a.q);
    case 'artistArt.setUrl': return art.setArtistOverrideFromUrl(a.name, a.url);
    case 'artistArt.setData': return art.setArtistOverride(a.name, dataBytes(a.data));
    case 'artistArt.clear': art.clearArtistOverride(a.name); return null;
    case 'art.dims': return art.dimensions(L(a, 'urls'));
    case 'fullscreen': {
      const on = typeof a.on === 'boolean' ? a.on : !win.isFullScreen();
      win.setFullScreen(on);
      return on;
    }
    case 'lyricsOffset': S.lyricOffsets[a.id] = N(a, 'offset'); saveSoon(); return null;
    case 'fav': setFav(a.id, a.on === true); saveSoon(); post('favs', S.favorites); return null;
    case 'recent.add': {
      if (!a.id) return null;
      S.recent = [a.id, ...S.recent.filter(x => x !== a.id)].slice(0, 200); saveSoon(); return null;
    }
    case 'recent.clear': S.recent = []; saveSoon(); return null;
    case 'search.add': {
      const q = String(a.q || '').trim();
      if (!q) return null;
      S.searchHistory = [q, ...S.searchHistory.filter(x => x.toLowerCase() !== q.toLowerCase())].slice(0, 20); saveSoon(); return null;
    }
    case 'search.remove': S.searchHistory = S.searchHistory.filter(x => x.toLowerCase() !== String(a.q || '').toLowerCase()); saveSoon(); return null;
    case 'search.clear': S.searchHistory = []; saveSoon(); return null;
    case 'art.info': return { source: art.sourceOf(a.id), confirmed: S.artConfirmed.includes(a.id), dims: a.dims === true ? await art.sourceDims(a.id) : null, frame: art.frame(a.id) };
    case 'art.frame': art.setFrame(a.id, a.frame || null); saveSoon(); return null;
    case 'art.candidates': return a.search != null ? searchArt(a, false) : art.candidates(a.id, a.q, a.part || null);
    case 'art.searchCancel': if (artSearchId === a.search && artSearch) artSearch.abort(); return null;
    case 'art.setUrl':
      art.setFrame(a.id, null, false);   // a new picture starts uncut
      await art.setOverrideFromUrl(a.id, a.url);
      if (!S.artConfirmed.includes(a.id)) S.artConfirmed.push(a.id); saveSoon(); return true;
    case 'art.setData': {
      art.setFrame(a.id, null, false);
      art.setOverride(a.id, dataBytes(a.data));
      if (!S.artConfirmed.includes(a.id)) S.artConfirmed.push(a.id); saveSoon(); return true;
    }
    case 'art.clear': art.setFrame(a.id, null, false); art.clearOverride(a.id); S.artConfirmed = S.artConfirmed.filter(x => x !== a.id); saveSoon(); return null;
    case 'art.confirm': if (!S.artConfirmed.includes(a.id)) S.artConfirmed.push(a.id); saveSoon(); return null;
    case 'art.reject': art.rejectOnline(a.id); S.artConfirmed = S.artConfirmed.filter(x => x !== a.id); saveSoon(); return null;
    case 'art.fetchMissing': {
      if (artJob) artJob.abort();
      const ac = artJob = new AbortController();
      art.fetchAllMissing(p => post('artJob', p), ac.signal).catch(() => { }).finally(() => post('artJob', { done: -1 }));
      return null;
    }
    case 'art.cancel': if (artJob) artJob.abort(); return null;
    case 'track': {
      const t = lib.getTrack(a.id);
      if (!t) return null;
      const { albumId, hasPic, mtime, ...rest } = t;
      return rest;
    }
    case 'reveal': {
      const t = lib.getTrack(a.id);
      if (t && t.remote) { if (t.path && fs.existsSync(t.path)) shell.showItemInFolder(t.path); else throw new Error('這首歌的檔案在另一台電腦上。'); return null; }
      // 音樂庫 → 資料夾: open a folder of the library itself (only one holding that track)
      const dir = typeof a.dir === 'string' ? a.dir.replace(/\/+$/, '') : '';
      if (t && dir && t.path.toLowerCase().startsWith(dir.toLowerCase() + path.sep) && fs.existsSync(dir)) { shell.openPath(dir); return null; }
      if (t) shell.showItemInFolder(t.path);
      return null;
    }
    case 'yt.show': {
      const v = ensureYt();
      v.setBounds({ x: Math.round(N(a, 'x')), y: Math.round(N(a, 'y')), width: Math.round(N(a, 'w')), height: Math.round(N(a, 'h')) });
      v.setVisible(true);
      return null;
    }
    case 'yt.hide': if (yt) yt.setVisible(false); return null;
    case 'yt.nav':
      if (yt) {
        const wc = yt.webContents, h = wc.navigationHistory;
        switch (a.to) {
          case 'back': if (h.canGoBack()) h.goBack(); break;
          case 'forward': if (h.canGoForward()) h.goForward(); break;
          case 'reload': wc.reload(); break;
          case 'liked': wc.loadURL('https://music.youtube.com/playlist?list=LM'); break;
          case 'library': wc.loadURL('https://music.youtube.com/library'); break;
          default: wc.loadURL('https://music.youtube.com/');
        }
      }
      return null;
    case 'devtools': win.webContents.openDevTools({ mode: 'detach' }); return null;
    case 'remote.info': return remoteInfo();
    case 'remoteLib.info': return remoteDto();
    case 'remoteLib.pair': return remoteLib.pairStart(a.url);
    case 'remoteLib.confirm': return remoteLib.pairConfirm(a.code);
    case 'remoteLib.unpair': remoteLib.unpair(a.key); return remoteDto();
    case 'remoteLib.cancelPair': remoteLib.cancelPairing(); return remoteDto();
    case 'remoteLib.only': remoteLib.setOnly(a.key); return remoteDto();
    case 'remoteLib.active': remoteLib.setActive(a.on === true); return remoteDto();
    case 'remoteLib.refresh': await remoteLib.refresh(); return remoteDto();
    case 'remoteLib.set':
      if (['orig', '320', '192', '128'].includes(a.quality)) S.remoteLib.quality = a.quality;
      if (typeof a.cacheGB === 'number') { S.remoteLib.cacheGB = a.cacheGB <= 0 ? 0 : clamp(a.cacheGB, 1, 500); remoteLib.trim(); }
      saveSoon(); return remoteDto();
    case 'remoteLib.clearCache': remoteLib.clearCache(); return remoteDto();
    case 'remoteLib.offlineDir': {
      // 離線下載 → 位置: a folder chosen here, or MIKU's own again (reset)
      if (a.reset) { await remoteLib.setOfflineDir(''); return remoteDto(); }
      const cur = remoteLib.offlineRoot;
      const r = await dialog.showOpenDialog(win, { title: tr('選擇離線下載要放的資料夾'), properties: ['openDirectory', 'createDirectory'], buttonLabel: tr('選擇'), defaultPath: fs.existsSync(cur) ? cur : undefined });
      if (!r.canceled && r.filePaths.length) await remoteLib.setOfflineDir(r.filePaths[0]);
      return remoteDto();
    }
    case 'remoteLib.openOffline': { const d = remoteLib.offlineRoot; try { fs.mkdirSync(d, { recursive: true }); } catch { } await shell.openPath(d); return null; }
    case 'remoteLib.download': return remoteLib.downloadAlbum(a.id);
    case 'remoteLib.removeOffline': remoteLib.removeAlbum(a.id); return remoteDto();
    case 'remote.revoke': if (remote) remote.revoke(a.id); return remoteInfo();
    case 'quit': setTimeout(() => app.quit(), 10); return null;
    // MIKU's updates and extension modules (updater.js)
    case 'update.info': return updater.info();
    case 'update.check': return updater.check();
    case 'update.install': return updater.install(file => shell.openPath(file), () => setTimeout(() => app.quit(), 300));
    case 'update.addModule': return updater.addModule(a.id);
    case 'update.removeModule': return updater.removeModule(a.id);
    case 'update.undo': return updater.undo(a.id);
    case 'update.restart': app.relaunch(); setTimeout(() => app.quit(), 10); return null;
    case 'openUrl': openExternal(a.url); return null;
    case 'openAudioMidi': {
      for (const p of ['/System/Applications/Utilities/Audio MIDI Setup.app', '/Applications/Utilities/Audio MIDI Setup.app'])
        if (fs.existsSync(p)) { await shell.openPath(p); break; }
      return null;
    }
    case 'ui': S.ui[a.key] = a.value; saveSoon(); if (a.key === 'lang') buildMenu(); return null;
  }
  throw new Error('Unknown method ' + m);
}

// ───────────── phone remote ─────────────
const RemoteAllowed = new Set(['state', 'queue', 'play', 'toggle', 'next', 'prev', 'seek', 'volume', 'shuffle', 'repeat',
  'queue.add', 'queue.remove', 'queue.move', 'queue.jump', 'queue.clear', 'track', 'lyrics', 'lyricsLive',
  // the phone's 最愛, 播放清單 and 最近聆聽 are the desktop's own
  'fav', 'playlists.put', 'recent.add', 'search.add', 'search.remove', 'search.clear',
  // another MIKU showing this Mac's library (遠端音樂庫): an album's cover is changed here
  'art.info', 'art.setUrl', 'art.setData', 'art.clear', 'art.confirm', 'art.reject', 'art.frame']);
function remoteInfo() {
  return {
    enabled: S.remoteEnabled, port: S.remotePort, running: !!(remote && remote.running), error: remote ? remote.lastError : null,
    urls: remote && remote.running ? remote.urls() : [], devices: remote ? remote.deviceList() : [], code: remote ? remote.pendingCode : null,
  };
}
async function remoteRpc(m, a) {
  switch (m) {
    case 'hello':
      return { app: 'MIKU', version: app.getVersion(), state: state(), queue: queueDto(), favorites: S.favorites, playlists: S.playlists || [], recent: S.recent || [], searchHistory: S.searchHistory || [], revision: lib.revision, yt: !!yt, device: engine.deviceName() };
    case 'yt.toggle': case 'yt.next': case 'yt.prev':
      if (!yt) throw new Error('YouTube Music 還沒開啟，請先在 Mac 上的 MIKU 打開一次 YouTube Music。');
      await ytClick(m === 'yt.toggle' ? '.play-pause-button' : m === 'yt.next' ? '.next-button' : '.previous-button');
      return null;
  }
  if (!RemoteAllowed.has(m)) throw new Error('遙控不支援這個操作：' + m);
  return handleRpc(m, a);
}
async function startRemote() {
  if (!remote) remote = new RemoteServer(remoteRpc, (p, q) => mediaAsync(p, q, true),
    (name, code) => post('remotePair', { name, code }),
    name => { post('remotePaired', { name }); post('remoteChanged', remoteInfo()); });
  remote.trackResolver = id => lib.byId.get(id) || null;   // 「在手機上聽」 and other MIKUs: this Mac's own files
  remote.stop();
  if (S.remoteEnabled) await remote.start(clamp(S.remotePort || 8765, 1024, 65535));
  post('remoteChanged', remoteInfo());
}

// ───────────── protocols ─────────────
const AudioTypes = { '.flac': 'audio/flac', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg' };
const cors = { 'Access-Control-Allow-Origin': '*' };

async function serveFile(file, req, type) {
  const st = await fs.promises.stat(file);
  const size = st.size;
  const range = req.headers.get('range');
  const headers = { ...cors, 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  let start = 0, end = size - 1, status = 200;
  const m = range && /bytes=(\d*)-(\d*)/.exec(range);
  if (m) {
    if (m[1] === '' && m[2] !== '') { start = Math.max(0, size - parseInt(m[2], 10)); }
    else { start = parseInt(m[1] || '0', 10); if (m[2]) end = Math.min(size - 1, parseInt(m[2], 10)); }
    if (start >= size || end < start || !(start >= 0)) return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = String(end - start + 1);
  const stream = Readable.toWeb(fs.createReadStream(file, { start, end, highWaterMark: 256 * 1024 }));
  return new Response(stream, { status, headers });
}

function registerProtocols() {
  protocol.handle('miku', async req => {
    const u = new URL(req.url);
    const base = u.hostname === 'engine' ? ENGINE : WWW;
    // an extension module's page files (extensions.js)
    if (u.hostname === 'app' && u.pathname.startsWith('/ext/')) {
      const ext = exts.webFile(decodeURIComponent(u.pathname));
      return ext ? net.fetch(pathToFileURL(ext).toString()) : new Response('not found', { status: 404 });
    }
    const file = path.normalize(path.join(base, decodeURIComponent(u.pathname)));
    if (!file.startsWith(base)) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
  protocol.handle('miku-media', async req => {
    const u = new URL(req.url);
    const p = u.pathname;
    try {
      if (p.startsWith('/play/')) {
        const t = lib.getTrack(decodeURIComponent(p.slice(6)));
        if (!t) return new Response('not found', { status: 404, headers: cors });
        if (u.searchParams.get('tx')) {
          const file = await ff.transcode(t, S.dsdPcmRate || 176400);
          return serveFile(file, req, 'audio/flac');
        }
        // a song of the other computer's library not in the cache yet (遠端音樂庫): passed on from there, ranges and all
        if (/^https?:\/\//.test(t.path)) {
          const range = req.headers.get('range');
          const r = await fetch(t.path, { headers: range ? { Range: range } : {} });
          const headers = { ...cors, 'Content-Type': AudioTypes['.' + String(t.base && t.base.codec || '').toLowerCase()] || r.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'no-store' };
          for (const k of ['content-length', 'content-range', 'accept-ranges']) if (r.headers.get(k)) headers[k] = r.headers.get(k);
          return new Response(r.body, { status: r.status, headers });
        }
        return serveFile(t.path, req, AudioTypes[path.extname(t.path).toLowerCase()] || 'application/octet-stream');
      }
      const { data, type, cache } = await mediaAsync(p, u.searchParams);
      if (!data) return new Response(null, { status: 404, headers: { ...cors, 'Cache-Control': 'no-store' } });
      return new Response(data, { status: 200, headers: { ...cors, 'Content-Type': type, 'Cache-Control': cache } });
    } catch (e) {
      Log.error('Resource ' + req.url, e);
      return new Response(String(e.message || e), { status: 500, headers: cors });
    }
  });
}

// ───────────── window ─────────────
function restoreBounds() {
  return restoreWindow(S.window, screen.getAllDisplays(), screen.getPrimaryDisplay());
}

function createWindow() {
  win = new BrowserWindow({
    ...restoreBounds(), title: 'MIKU', backgroundColor: Bg, show: false,
    webPreferences: { preload: path.join(__dirname, 'main-preload.js'), contextIsolation: true, sandbox: true, spellcheck: false, backgroundThrottling: true },
  });
  if (S.maximized) win.maximize();
  win.on('enter-full-screen', () => post('fullscreen', { on: true }));
  win.on('leave-full-screen', () => post('fullscreen', { on: false }));
  // Electron's native swipe is the older three-finger page gesture; two-finger swipes live in mac-navigation.js.
  win.on('swipe', (_e, direction) => {
    if (direction === 'left' || direction === 'right') post('navigate', { offset: direction === 'left' ? -1 : 1 });
  });
  win.once('ready-to-show', () => win.show());
  for (const event of ['show', 'restore', 'hide', 'minimize']) win.on(event, syncWindowVisibility);
  // A crashed page reloads (the audio core keeps playing); a renderer that keeps crashing is left alone, as on Windows.
  let lastRecovery = 0;
  win.webContents.on('render-process-gone', (_e, d) => {
    Log.info(`Page renderer gone: ${d.reason} (exit ${d.exitCode})`);
    ready = false;
    if (quitting || d.reason === 'clean-exit' || Date.now() - lastRecovery < 60000) return;
    lastRecovery = Date.now();
    setTimeout(() => { if (win && !win.isDestroyed()) { win.webContents.reload(); Log.info('Page reloaded; audio core retained'); } }, 500);
  });
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('miku://app/')) { e.preventDefault(); openExternal(url); } });
  win.webContents.on('before-input-event', (e, input) => {
    // keep page zoom fixed like the Windows build
    if (input.meta && ['=', '-', '0', '+'].includes(input.key)) e.preventDefault();
  });
  win.on('close', e => {
    saveWindow();
    if (!quitting) { e.preventDefault(); if (win.isFullScreen()) { win.once('leave-full-screen', () => win.hide()); win.setFullScreen(false); } else win.hide(); }
  });
  win.loadURL('miku://app/index.html');
}
function saveWindow() {
  if (!win || win.isDestroyed()) return;
  S.maximized = win.isMaximized();
  const b = win.getNormalBounds();
  S.window = [b.x, b.y, b.width, b.height];
}

// ───────────────────────────── interface language (menus and dialogs drawn by macOS) ─────────────────────────────
// the page has its own translations (wwwroot/i18n.js); the language is S.ui.lang (設定 → 其他 → 語言), else the system's
const LANGS = ['zh-Hant', 'zh-Hans', 'en', 'ja'];
const sysLang = () => (app.getPreferredSystemLanguages && app.getPreferredSystemLanguages()[0]) || app.getLocale() || '';
function uiLang() {
  const l = S && S.ui && S.ui.lang;
  if (LANGS.includes(l)) return l;
  const c = sysLang().toLowerCase();
  return c.startsWith('ja') ? 'ja' : c.startsWith('zh') ? (/hans|-cn|-sg/.test(c) && !/hant/.test(c) ? 'zh-Hans' : 'zh-Hant') : 'en';
}
const NATIVE_TEXT = {
  "匯入播放清單": [
    "导入播放列表",
    "Import playlists",
    "プレイリストを読み込む"
  ],
  "播放清單": [
    "播放列表",
    "Playlists",
    "プレイリスト"
  ],
  "所有檔案": [
    "所有文件",
    "All files",
    "すべてのファイル"
  ],
  "匯出播放清單": [
    "导出播放列表",
    "Export playlist",
    "プレイリストを書き出す"
  ],
  "關於 MIKU": [
    "关于 MIKU",
    "About MIKU",
    "MIKU について"
  ],
  "設定…": [
    "设置…",
    "Settings…",
    "設定…"
  ],
  "服務": [
    "服务",
    "Services",
    "サービス"
  ],
  "隱藏 MIKU": [
    "隐藏 MIKU",
    "Hide MIKU",
    "MIKU を非表示"
  ],
  "隱藏其他": [
    "隐藏其他",
    "Hide Others",
    "ほかを非表示"
  ],
  "顯示全部": [
    "显示全部",
    "Show All",
    "すべてを表示"
  ],
  "結束 MIKU": [
    "退出 MIKU",
    "Quit MIKU",
    "MIKU を終了"
  ],
  "編輯": [
    "编辑",
    "Edit",
    "編集"
  ],
  "還原": [
    "撤销",
    "Undo",
    "取り消す"
  ],
  "重做": [
    "重做",
    "Redo",
    "やり直す"
  ],
  "剪下": [
    "剪切",
    "Cut",
    "カット"
  ],
  "拷貝": [
    "拷贝",
    "Copy",
    "コピー"
  ],
  "貼上": [
    "粘贴",
    "Paste",
    "ペースト"
  ],
  "全選": [
    "全选",
    "Select All",
    "すべてを選択"
  ],
  "控制": [
    "控制",
    "Controls",
    "コントロール"
  ],
  "播放／暫停": [
    "播放／暂停",
    "Play / Pause",
    "再生／一時停止"
  ],
  "下一首": [
    "下一首",
    "Next",
    "次の曲"
  ],
  "上一首": [
    "上一首",
    "Previous",
    "前の曲"
  ],
  "提高音量": [
    "提高音量",
    "Volume Up",
    "音量を上げる"
  ],
  "降低音量": [
    "降低音量",
    "Volume Down",
    "音量を下げる"
  ],
  "顯示": [
    "显示",
    "View",
    "表示"
  ],
  "全螢幕": [
    "全屏",
    "Full Screen",
    "フルスクリーン"
  ],
  "開發者工具": [
    "开发者工具",
    "Developer Tools",
    "開発者ツール"
  ],
  "視窗": [
    "窗口",
    "Window",
    "ウインドウ"
  ],
  "縮到最小": [
    "最小化",
    "Minimize",
    "しまう"
  ],
  "縮放": [
    "缩放",
    "Zoom",
    "拡大／縮小"
  ],
  "選擇音樂資料夾": [
    "选择音乐文件夹",
    "Choose a music folder",
    "音楽フォルダーを選択"
  ],
  "加入": [
    "添加",
    "Add",
    "追加"
  ],
  "選擇離線下載要放的資料夾": [
    "选择离线下载要放的文件夹",
    "Choose a folder for offline downloads",
    "オフライン保存先フォルダーを選択"
  ],
  "選擇轉換後的檔案要放的資料夾": [
    "选择转换后的文件要放的文件夹",
    "Choose a folder for the converted files",
    "変換後のファイルの保存先フォルダーを選択"
  ],
  "選擇": [
    "选择",
    "Choose",
    "選択"
  ]
};
const tr = s => { const i = { 'zh-Hans': 0, en: 1, ja: 2 }[uiLang()]; return i == null || !NATIVE_TEXT[s] ? s : NATIVE_TEXT[s][i]; };

function buildMenu() {
  const ctl = (label, accelerator, fn) => ({ label: tr(label), accelerator, click: fn });
  const tmpl = [
    { label: 'MIKU', submenu: [
      { role: 'about', label: tr('關於 MIKU') }, { type: 'separator' },
      ctl('設定…', 'Cmd+,', () => { showWin(); win.webContents.executeJavaScript("location.hash = '#/settings'").catch(() => { }); }),
      { type: 'separator' }, { role: 'services', label: tr('服務') }, { type: 'separator' },
      { role: 'hide', label: tr('隱藏 MIKU') }, { role: 'hideOthers', label: tr('隱藏其他') }, { role: 'unhide', label: tr('顯示全部') },
      { type: 'separator' }, { role: 'quit', label: tr('結束 MIKU') },
    ] },
    { label: tr('編輯'), submenu: [
      { role: 'undo', label: tr('還原') }, { role: 'redo', label: tr('重做') }, { type: 'separator' },
      { role: 'cut', label: tr('剪下') }, { role: 'copy', label: tr('拷貝') }, { role: 'paste', label: tr('貼上') }, { role: 'selectAll', label: tr('全選') },
    ] },
    { label: tr('控制'), submenu: [
      ctl('播放／暫停', undefined, () => handleRpc('toggle', {})),
      ctl('下一首', undefined, () => handleRpc('next', {})),
      ctl('上一首', undefined, () => handleRpc('prev', {})),
      { type: 'separator' },
      ctl('提高音量', undefined, () => handleRpc('volume', { db: S.volumeDb + 1 })),
      ctl('降低音量', undefined, () => handleRpc('volume', { db: S.volumeDb - 1 })),
    ] },
    { label: tr('顯示'), submenu: [
      { role: 'togglefullscreen', label: tr('全螢幕') },
      ctl('開發者工具', 'Alt+Cmd+I', () => win.webContents.openDevTools({ mode: 'detach' })),
    ] },
    { role: 'windowMenu', label: tr('視窗'), submenu: [{ role: 'minimize', label: tr('縮到最小') }, { role: 'zoom', label: tr('縮放') }, { type: 'separator' }, ctl('MIKU', 'Cmd+1', () => showWin())] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tmpl));
}
function showWin() { if (!win || win.isDestroyed()) return; if (win.isMinimized()) win.restore(); win.show(); win.focus(); }

app.on('second-instance', showWin);
app.on('activate', showWin);
app.on('before-quit', e => {
  if (quitting) return;
  e.preventDefault();
  quitting = true;
  lib.scanToken++; // stop background tag probes before flushing the last library snapshot
  if (artSearch) artSearch.abort();
  try { player.stopped(); player.saveState(); saveWindow(); saveSettings(); } catch (e) { Log.error('Quit', e); }
  try { remote && remote.stop(); } catch { }
  try { remoteLib.dispose(); } catch { }
  updater.stop();
  try { volumeAttempt.stop(); sharePrompt.close(); } catch { }
  try { liveRelay && liveRelay.kill(); } catch { }
  nowPlaying.stop();
  Promise.allSettled([lib.saveQueue, engine.dispose()]).finally(() => { exts.stopAll(); app.quit(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

/** Looks every 3 s whether each library folder is there (LIB-18). Only once library.json is read: a folder that comes back
 * is read again, and read against a library not loaded yet that would keep only that folder's songs and save them as
 * the whole library. */
function startOfflineChecks() {
  lib.checkOffline();
  setInterval(() => lib.checkOffline(), 3000);
}
app.whenReady().then(async () => {
  Log.info('Start ' + app.getVersion() + ' (' + process.arch + ')');
  nativeTheme.themeSource = 'dark';
  app.setAboutPanelOptions({ applicationName: 'MIKU', applicationVersion: app.getVersion(), copyright: 'MIKU Music Player for macOS' });
  // device labels for the output list and setSinkId
  session.defaultSession.setPermissionCheckHandler(() => true);
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(['media', 'speaker-selection', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen'].includes(perm)));
  registerProtocols();
  bindMediaKeys();
  nowPlaying.start();
  // granted in 系統設定 > 輔助使用 while MIKU runs: pick the keys up when the window comes back to the front
  app.on('browser-window-focus', bindMediaKeys);
  buildMenu();
  // library.json (tens of MB in a large library) is read while the window opens; the modules read the library as they
  // start, so they and the playback core (a module's) come after it; the page's requests wait for that (startup)
  const loading = (async () => {
    try {
      if ((await fs.promises.readdir(renameDir)).some(name => /^rename-[a-f0-9-]+\.jsonl$/.test(name))) {
        for (const error of await moveFilesAsync(null, renameDir)) Log.error('Recover rename', new Error(error));
      }
    } catch (e) { if (e.code !== 'ENOENT') Log.error('Recover rename', e); }
    await lib.load();
  })().catch(e => Log.error('Load library', e));
  // what 設定 → 其他 → 更新與擴充套件 staged for this start (updater.js)
  try { Updater.applyPending(app.getVersion()); } catch (e) { Log.error('[ext] pending', e); }
  createWindow();
  await loading;
  // quit while library.json was read: before-quit already stopped the modules and the core, don't start them now
  if (quitting) { started = true; markStarted(); return; }
  startOfflineChecks();
  try { loadExtensions(); } catch (e) { Log.error('[ext] load', e); }
  // the page's requests, the menu and the phone wait for this: they must not wait forever when the core can't start
  try { engine.start(); } catch (e) { Log.error('Engine start', e); }
  finally { started = true; markStarted(); }
  checkOutputTarget().catch(e => Log.error('Output target', e));
  startRemote().catch(e => Log.error('Remote', e));
  if (remoteLib.paired) remoteLib.refresh().then(() => { if (remoteLib.cfg.active) remoteLib.startEvents(); }).catch(() => { });
  updater.start();
});
