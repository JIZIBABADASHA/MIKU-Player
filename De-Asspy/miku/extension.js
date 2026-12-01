'use strict';
// De-Asspy on macOS: the same settings and page calls as the Windows module (src/ProDsp), and a `dsp` provider
// the playback cores use: the native core loads `library` (libprodsp.dylib, the shared engine, native/prodsp.h) and
// hands it settings(); Web Audio runs the same engine as WebAssembly when it is there.
const fs = require('fs');
const path = require('path');

const defaults = () => ({
  on: true,
  bands: [],                 // { on, type: PK|LSC|HSC|LP|HP, ch: L|R|M|S, fc, gain, q }
  bandsOn: true,             // the bands' own switch (off: kept, not run)
  bandsB: [], abSlot: 'A',   // the other set (A / B), kept, not run
  linearPhase: false,        // MIKU's EQ as a linear-phase FIR (the stage takes it over)
  ir: { on: false, path: '', gain: 0 },
  comp: { on: false, lo: 200, hi: 3000, attack: 10, release: 150,
          bands: [{ threshold: -24, ratio: 2, makeup: 0 }, { threshold: -24, ratio: 2, makeup: 0 }, { threshold: -24, ratio: 2, makeup: 0 }] },
  autoPreamp: true,
  // virtual speakers for headphones: the head (a built-in set or 'user:<name>'), each speaker's angle, the room
  space: { on: false, head: 'sadie-d1', angle: 30, room: 0.2, amount: 0.3, size: 1, timbre: 'original' },
});

// the built-in heads (hrtf/<id>.dahrtf beside the module); imported ones live in the data folder (hrtf/<name>.dahrtf)
const HEADS = [
  { id: 'sadie-d1', name: 'Neumann KU100（SADIE II）' },
  { id: 'sadie-d2', name: 'KEMAR（SADIE II）' },
  { id: 'mit-kemar', name: 'KEMAR（MIT）' },
];
const headOk = h => typeof h === 'string' && (HEADS.some(x => x.id === h) || /^user:[\w\u4e00-\u9fff .()-]{1,64}$/.test(h));

// keeps only known fields, in range (the page and the native core both trust what this returns)
function clean(s) {
  const d = defaults(), o = s && typeof s === 'object' ? s : {};
  const num = (v, lo, hi, def) => (typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def);
  const pick = (v, list, def) => (list.includes(v) ? v : def);
  const cleanBands = list => (Array.isArray(list) ? list : []).slice(0, 32).map(b => ({
      on: b && b.on !== false, type: pick(b && b.type, ['PK', 'LSC', 'HSC', 'LP', 'HP', 'NOTCH', 'BP', 'TILT'], 'PK'), ch: pick(b && b.ch, ['L', 'R', 'LR', 'M', 'S'], 'L'),
      fc: num(b && b.fc, 10, 24000, 1000), gain: num(b && b.gain, -30, 30, 0), q: num(b && b.q, 0.05, 40, 0.707),
      slope: Math.round(num(b && b.slope, 6, 96, 12) / 6) * 6,
    }));
  return {
    on: o.on !== false,
    bands: cleanBands(o.bands),
    bandsB: cleanBands(o.bandsB),
    abSlot: o.abSlot === 'B' ? 'B' : 'A',
    bandsOn: o.bandsOn !== false,
    linearPhase: !!o.linearPhase,
    ir: { on: !!(o.ir && o.ir.on), path: o.ir && typeof o.ir.path === 'string' ? o.ir.path : '', gain: num(o.ir && o.ir.gain, -24, 12, 0) },
    comp: {
      on: !!(o.comp && o.comp.on), lo: num(o.comp && o.comp.lo, 40, 2000, d.comp.lo), hi: num(o.comp && o.comp.hi, 500, 16000, d.comp.hi),
      attack: num(o.comp && o.comp.attack, 0.1, 200, d.comp.attack), release: num(o.comp && o.comp.release, 5, 2000, d.comp.release),
      bands: [0, 1, 2].map(i => {
        const b = (o.comp && Array.isArray(o.comp.bands) && o.comp.bands[i]) || {};
        return { threshold: num(b.threshold, -60, 0, -24), ratio: num(b.ratio, 1, 20, 2), makeup: num(b.makeup, -12, 12, 0) };
      }),
    },
    autoPreamp: o.autoPreamp !== false,
    space: (() => {
      const sp = o.space && typeof o.space === 'object' ? o.space : {};
      return {
        on: !!sp.on, head: headOk(sp.head) ? sp.head : d.space.head, angle: num(sp.angle, 10, 60, 30), room: num(sp.room, 0, 1, 0.2),
        amount: num(sp.amount, 0, 1, 0.3), size: num(sp.size, 0.8, 1.2, 1), timbre: sp.timbre === 'speakers' ? 'speakers' : 'original',
      };
    })(),
  };
}

let host = null, settings = defaults();
// a head's file: built-in beside the module, imported in the data folder
function headPath(id) {
  if (typeof id !== 'string') return '';
  if (id.startsWith('user:')) return host ? path.join(host.dataDir, 'hrtf', id.slice(5) + '.dahrtf') : '';
  return HEADS.some(x => x.id === id) ? path.join(__dirname, 'hrtf', id + '.dahrtf') : '';
}
function heads() {
  const list = HEADS.map(h => ({ ...h, builtIn: true }));
  try {
    for (const f of fs.readdirSync(path.join(host.dataDir, 'hrtf'))) if (f.endsWith('.dahrtf')) list.push({ id: 'user:' + f.slice(0, -7), name: f.slice(0, -7), builtIn: false });
  } catch { }
  return list;
}
// what the cores get: the settings with the head's file resolved
const resolved = () => ({ ...settings, bands: settings.bandsOn ? settings.bands : [], space: { ...settings.space, path: settings.on && settings.space.on ? headPath(settings.space.head) : '' } });
const listeners = new Set();
const changed = () => { for (const fn of listeners) { try { fn(settings); } catch (e) { host && host.log('listener: ' + e.message); } } };

async function pick(filters) {
  const { dialog } = require('electron');
  const r = await dialog.showOpenDialog({ properties: ['openFile'], filters });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
}

module.exports = {
  id: 'prodsp',
  start(h) {
    host = h;
    settings = clean(h.getSetting('settings'));
  },
  stop() { listeners.clear(); },
  async handleRpc(method, args) {
    switch (method) {
      // ready: the playback in use can run the stage now; blocked: why not ('web': MIKU's Web Audio output and no
      // prodsp.wasm; 'native': no library), so the page never shows it as working when it is not
      case 'get': {
        const blocked = host && typeof host.dspStageBlocked === 'function' ? host.dspStageBlocked() : (fs.existsSync(module.exports.dsp.library) ? null : 'native');
        return { settings, ready: !blocked, blocked };
      }
      case 'set':
        settings = clean(args && args.settings);
        host.setSetting('settings', settings);
        changed();
        return { settings };
      case 'pickIr': return { path: await pick([{ name: '脈衝響應', extensions: ['wav'] }]) };
      case 'preview':   // a candidate (「幫我挑」): applied, never saved; the page sends 'set' to keep or put back
        settings = clean(args && args.settings);
        changed();
        return { settings };
      case 'heads': return { heads: heads() };
      case 'importHead': {   // an HRTF set the page converted from SOFA (web/prodsp-hrtf.js): { name, data: base64 .dahrtf }
        const name = String(args && args.name || '').replace(/[^\w\u4e00-\u9fff .()-]/g, '').trim().slice(0, 64);
        const bytes = Buffer.from(String(args && args.data || ''), 'base64');
        if (!name) throw new Error('no name');
        if (bytes.length < 32 || bytes.length > 32 << 20 || bytes.toString('latin1', 0, 7) !== 'DAHRTF1') throw new Error('not an HRTF set');
        fs.mkdirSync(path.join(host.dataDir, 'hrtf'), { recursive: true });
        fs.writeFileSync(path.join(host.dataDir, 'hrtf', name + '.dahrtf'), bytes);
        return { id: 'user:' + name, heads: heads() };
      }
      case 'deleteHead': {
        const id = String(args && args.id || '');
        if (!id.startsWith('user:') || !headOk(id)) throw new Error('not an imported head');
        try { fs.unlinkSync(headPath(id)); } catch { }
        if (settings.space.head === id) { settings = clean({ ...settings, space: { ...settings.space, head: defaults().space.head } }); host.setSetting('settings', settings); changed(); }
        return { heads: heads(), settings };
      }
      case 'pickSofa': {   // the page converts it (web/prodsp-hrtf.js)
        const p = await pick([{ name: 'SOFA HRTF', extensions: ['sofa'] }]);
        if (!p) return { path: null };
        if (fs.statSync(p).size > 256 << 20) throw new Error('file larger than 256 MB');
        return { path: p, name: path.basename(p, path.extname(p)), data: fs.readFileSync(p).toString('base64') };
      }
      case 'pickText': {   // a REW / Equalizer APO filter file: the page parses it
        const p = await pick([{ name: '濾波器設定', extensions: ['txt'] }]);
        if (!p) return { path: null };
        if (fs.statSync(p).size > 1 << 20) throw new Error('file larger than 1 MB');
        return { path: p, text: fs.readFileSync(p, 'utf8') };
      }
    }
    throw new Error('unknown method ' + method);
  },
  dsp: {
    name: 'De-Asspy',
    get library() { return path.join(__dirname, 'libprodsp.dylib'); },
    get wasm() { const p = path.join(__dirname, 'prodsp.wasm'); return fs.existsSync(p) ? p : null; },
    // Web Audio: prodsp-wasm.js runs in the worklet, prodsp-worker.js builds its kernels (see prodsp-wasm.js)
    get wasmScript() { return path.join(__dirname, 'prodsp-wasm.js'); },
    get builderScript() { return path.join(__dirname, 'prodsp-worker.js'); },
    settings() { return resolved(); },
    takesHostEq() { return settings.on && settings.linearPhase; },
    // what the stage does now, for MIKU's signal path (null when nothing)
    summary() {
      const s = settings;
      if (!s.on) return null;
      const parts = [], n = !s.bandsOn ? 0 : s.bands.filter(b => b.on && (b.gain || ['LP', 'HP', 'NOTCH', 'BP'].includes(b.type))).length;
      if (n) parts.push(`EQ · ${n} 段`);
      if (s.linearPhase) parts.push('線性相位 EQ');
      if (s.ir.on && s.ir.path) parts.push('IR · ' + path.basename(s.ir.path));
      if (s.comp.on) parts.push('多頻段壓縮');
      if (s.space.on) { const h = heads().find(x => x.id === s.space.head); parts.push('虛擬喇叭 · ' + (h ? h.name : s.space.head)); }
      return parts.length ? parts.join(' · ') : null;
    },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  },
};
