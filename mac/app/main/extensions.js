'use strict';
// Optional extension modules on macOS: the Mac side of what windows/Host/Extensions.cs does (MIKU.Extensibility/README.md).
// A module is a folder with extension.js (CommonJS, run in this process) and, for its page parts, web/manifest.json:
//
//   ~/Library/Application Support/MIKU/extensions/<id>/   added after installing (MIKU 下載器 puts the modules it
//                                                        downloads here: the app bundle is signed and replaced on update)
//   <MIKU.app>/Contents/Resources/ext/<id>/      in the installed app
//   <repo>/Extensions/<name>/miku/               in a checkout (mac/app run with Electron)
//
//   module.exports = {
//     id,                               short lower-case id: the RPC and event prefix, and the settings key
//     start(host), stop(),
//     handleRpc(method, args),          the page called ext.<id>.<method>
//     core                              optional playback core: { id, name, info, createEngine(settings) }
//     loudness                          optional: { name, lookup(path) } for ReplayGain
//     continuation                      optional: { name, continue({ played, source, chosen }) → Promise<ids> }, what
//                                       plays when the queue runs out (「佇列播完後」 handed to it, or its own lists)
//   }
//
// The page reaches a module through ext.<id>.* calls and events, and loads web/ from miku://app/ext/<id>/web/….
// A module that fails to load, start or answer is logged and left out; MIKU itself carries on.
const fs = require('fs');
const path = require('path');
const { AppPaths, Log } = require('./common');

/** De-Asspy, the advanced DSP: part of MIKU (De-Asspy/ in the repository, ext/prodsp in the app), loaded only while
 *  設定 → 進階 DSP is on, so with it off nothing of it is loaded or runs. */
const isAdvanced = dir => /(^|[\\/])(prodsp|De-Asspy)([\\/]|$)/.test(dir);

class ExtensionManager {
  constructor() { this.loaded = []; this.advanced = false; this.advancedDir = null; this.hostFor = null; }

  roots() {
    const roots = [];
    if (process.env.MIKU_EXT_DIR) roots.push({ dir: process.env.MIKU_EXT_DIR, sub: '' });
    // before the bundle's own: a module added here replaces one an older installer put inside the app
    roots.push({ dir: path.join(AppPaths.Root, 'extensions'), sub: '' });
    if (process.resourcesPath) roots.push({ dir: path.join(process.resourcesPath, 'ext'), sub: '' });
    roots.push({ dir: path.join(__dirname, '..', '..', '..', 'Extensions'), sub: 'miku' });
    // a checkout: De-Asspy's own folder
    roots.push({ dir: path.join(__dirname, '..', '..', '..'), sub: 'miku', only: 'De-Asspy' });
    return roots;
  }

  /** Loads and starts every module found; hostFor(id, dir) builds the host object for one. */
  loadAll(hostFor) {
    this.hostFor = hostFor;
    const userRoot = path.join(AppPaths.Root, 'extensions'), adv = [];
    for (const { dir: root, sub, only } of this.roots()) {
      let names = [];
      try { names = only ? [only] : fs.readdirSync(root).sort(); } catch { continue; }
      for (const name of names) {
        const dir = path.join(root, name, sub);
        if (!fs.existsSync(path.join(dir, 'extension.js'))) continue;
        if (isAdvanced(dir)) { adv.push({ dir, user: root === userRoot }); continue; }
        this.loadDir(dir);
      }
    }
    // De-Asspy comes with MIKU: the copy inside the app wins over one an older MIKU installed as a module in the user's
    // folder (its settings and imported heads are kept apart, under ext/prodsp, either way)
    const best = adv.find(c => !c.user) || adv[0];
    this.advancedDir = best ? best.dir : null;
    if (this.advanced && best) this.loadDir(best.dir);
  }
  /** 進階 DSP switched on: De-Asspy now, if it was left out at the start. */
  loadAdvanced() {
    if (this.advancedDir && !this.loaded.some(l => isAdvanced(l.dir))) this.loadDir(this.advancedDir);
  }
  /** The modules in use: De-Asspy only while 進階 DSP is on (switched off, it stays loaded but is not used). */
  get active() { return this.advanced ? this.loaded : this.loaded.filter(l => !isAdvanced(l.dir)); }
  loadDir(dir) {
    const file = path.join(dir, 'extension.js');
    try {
      const ext = require(file);
      if (!ext || typeof ext.id !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(ext.id) || this.loaded.some(l => l.ext.id === ext.id)) {
        Log.info(`[ext] skipped ${file}: missing or duplicate id`); return;
      }
      const l = { ext, dir, scripts: [], styles: [] };
      this.readManifest(l);
      if (ext.start) ext.start(this.hostFor(ext.id, dir));
      this.loaded.push(l);
      Log.info(`[ext] started ${ext.id} (${dir})`);
    } catch (e) { Log.error('[ext] ' + file, e); }
  }
  /** web/manifest.json: { "scripts": [...], "styles": [...] }, paths relative to web/. */
  readManifest(l) {
    const web = path.join(l.dir, 'web'), file = path.join(web, 'manifest.json');
    if (!fs.existsSync(file)) return;
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    // a version stamp keeps the page from using an old copy after the module is updated
    const url = rel => {
      let stamp = 0; try { stamp = Math.round(fs.statSync(path.join(web, rel)).mtimeMs); } catch { }
      return `miku://app/ext/${l.ext.id}/web/${String(rel).replace(/\\/g, '/')}?v=${stamp.toString(16)}`;
    };
    const urls = key => Array.isArray(m[key]) ? m[key].filter(x => typeof x === 'string' && x).map(url) : [];
    l.scripts = urls('scripts'); l.styles = urls('styles');
  }

  /** For the page: which modules are there and what it should load for them. */
  list() { return this.active.map(l => ({ id: l.ext.id, scripts: l.scripts, styles: l.styles })); }
  /** The playback cores the modules provide. */
  cores() {
    const out = [];
    for (const l of this.loaded) {
      try { const c = l.ext.core; if (c && c.id && c.id !== 'miku') out.push(c); } catch (e) { Log.error('[ext] core ' + l.ext.id, e); }
    }
    return out;
  }
  core(id) { return this.cores().find(c => c.id === id) || null; }
  /**
   * The first module that measures loudness ({ name, lookup(path) → { lufs, peak } | null }), with its id (the queue
   * source a module's page sets), for ReplayGain; null when none.
   */
  loudness() {
    for (const l of this.loaded) {
      try { const p = l.ext.loudness; if (p && typeof p.lookup === 'function') return { id: l.ext.id, name: p.name || l.ext.id, lookup: p.lookup.bind(p) }; }
      catch (e) { Log.error('[ext] loudness ' + l.ext.id, e); }
    }
    return null;
  }
  /**
   * The first module that adds a stage to the DSP chain (its `dsp`: { name, library, wasm, wasmScript, builderScript,
   * settings(), takesHostEq(), summary(), onChange(fn) }), with its id; null when none.
   */
  dspStage() {
    for (const l of this.active) {
      try { const d = l.ext.dsp; if (d && (d.library || d.wasm)) return Object.assign(Object.create(d), { id: l.ext.id }); }
      catch (e) { Log.error('[ext] dsp ' + l.ext.id, e); }
    }
    return null;
  }
  /** The first module that chooses what plays when the queue runs out: { id, name, ask(played, source, chosen) }, or null. */
  continuation() {
    for (const l of this.loaded) {
      try {
        const c = l.ext.continuation;
        if (c && typeof c.continue === 'function') return { id: l.ext.id, name: c.name || l.ext.id, ask: (played, source, chosen) => c.continue({ played, source, chosen }) };
      } catch (e) { Log.error('[ext] continuation ' + l.ext.id, e); }
    }
    return null;
  }
  /** miku://app/ext/<id>/web/<file> → the file, only inside the module's web folder. */
  webFile(pathname) {
    const m = /^\/ext\/([a-z][a-z0-9_-]*)\/web\/(.+)$/.exec(pathname);
    const l = m && this.loaded.find(x => x.ext.id === m[1]);
    if (!l) return null;
    const web = path.join(l.dir, 'web') + path.sep, file = path.normalize(path.join(web, m[2]));
    return file.startsWith(web) ? file : null;
  }
  /** ext.<id>.<method> from the page. */
  async rpc(m, a) {
    const rest = m.slice(4), dot = rest.indexOf('.');
    const id = dot < 0 ? rest : rest.slice(0, dot), method = dot < 0 ? '' : rest.slice(dot + 1);
    const l = this.loaded.find(x => x.ext.id === id);
    if (!l) throw new Error(`no extension "${id}"`);
    return l.ext.handleRpc ? (await l.ext.handleRpc(method, a)) ?? null : null;
  }
  stopAll() {
    for (const l of this.loaded) { try { l.ext.stop && l.ext.stop(); } catch (e) { Log.error('[ext] stop ' + l.ext.id, e); } }
  }
}

module.exports = { ExtensionManager };
