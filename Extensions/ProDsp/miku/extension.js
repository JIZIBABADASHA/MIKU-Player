'use strict';
// MIKU 專業 DSP on macOS: the same settings and page calls as the Windows module (src/ProDsp), and a `dsp` provider
// the playback cores use: the native core loads `library` (libprodsp.dylib, the shared engine, native/prodsp.h) and
// hands it settings(); Web Audio runs the same engine as WebAssembly when it is there.
const fs = require('fs');
const path = require('path');

const defaults = () => ({
  on: true,
  bands: [],                 // { on, type: PK|LSC|HSC|LP|HP, ch: L|R|M|S, fc, gain, q }
  linearPhase: false,        // MIKU's EQ as a linear-phase FIR (the stage takes it over)
  ir: { on: false, path: '', gain: 0 },
  comp: { on: false, lo: 200, hi: 3000, attack: 10, release: 150,
          bands: [{ threshold: -24, ratio: 2, makeup: 0 }, { threshold: -24, ratio: 2, makeup: 0 }, { threshold: -24, ratio: 2, makeup: 0 }] },
  autoPreamp: true,
});

// keeps only known fields, in range (the page and the native core both trust what this returns)
function clean(s) {
  const d = defaults(), o = s && typeof s === 'object' ? s : {};
  const num = (v, lo, hi, def) => (typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def);
  const pick = (v, list, def) => (list.includes(v) ? v : def);
  return {
    on: o.on !== false,
    bands: (Array.isArray(o.bands) ? o.bands : []).slice(0, 32).map(b => ({
      on: b && b.on !== false, type: pick(b && b.type, ['PK', 'LSC', 'HSC', 'LP', 'HP'], 'PK'), ch: pick(b && b.ch, ['L', 'R', 'M', 'S'], 'L'),
      fc: num(b && b.fc, 10, 24000, 1000), gain: num(b && b.gain, -30, 30, 0), q: num(b && b.q, 0.05, 40, 0.707),
    })),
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
  };
}

let host = null, settings = defaults();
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
      case 'get': return { settings, ready: fs.existsSync(module.exports.dsp.library) };
      case 'set':
        settings = clean(args && args.settings);
        host.setSetting('settings', settings);
        changed();
        return { settings };
      case 'pickIr': return { path: await pick([{ name: '脈衝響應', extensions: ['wav'] }]) };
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
    name: 'MIKU 專業 DSP',
    get library() { return path.join(__dirname, 'libprodsp.dylib'); },
    get wasm() { const p = path.join(__dirname, 'prodsp.wasm'); return fs.existsSync(p) ? p : null; },
    settings() { return settings; },
    takesHostEq() { return settings.on && settings.linearPhase; },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  },
};
