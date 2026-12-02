'use strict';
// The installed module that adds a stage to MIKU's DSP chain (a module's `dsp`: extensions.js dspStage()), shared by
// the cores. The stage runs after the EQ, crossfeed, channel matrix and channel delay, before the volume and the
// limiter. main.js sets `provider` once the modules are loaded.
const fs = require('fs');

const Stage = {
  provider: null,
  /** For the native core (audio.mm): the library, the module's settings, whether it runs MIKU's EQ; null when none. */
  native() {
    const p = this.provider;
    if (!p || !p.library || !fs.existsSync(p.library)) return null;
    try { return { id: p.id, lib: p.library, settings: p.settings(), takesEq: !!p.takesHostEq() }; } catch { return null; }
  },
  /** For Web Audio (the engine page): the WebAssembly build and its scripts, the settings; null when none. */
  web() {
    const p = this.provider;
    if (!p || !p.wasm || !p.wasmScript || !p.builderScript) return null;
    try { return { id: p.id, wasm: p.wasm, script: p.wasmScript, builder: p.builderScript, settings: p.settings(), takesEq: !!p.takesHostEq() }; } catch { return null; }
  },
  /** MIKU's EQ bands as the stage takes them (its linear-phase FIR), when it runs them: [{ type, fc, gain, q }]. */
  hostEq(cfg, takesEq) {
    if (!takesEq || !cfg || !cfg.enabled || !cfg.eqOn) return [];
    const type = t => { t = String(t || 'PK').toUpperCase(); return t.startsWith('LS') ? 'LSC' : t.startsWith('HS') ? 'HSC' : t.startsWith('LP') ? 'LP' : t.startsWith('HP') ? 'HP' : 'PK'; };
    return (cfg.bands || []).filter(b => b && b.on).map(b => ({ type: type(b.type), fc: +b.fc || 1000, gain: +b.gain || 0, q: +b.q || 0.707 }))
      .filter(b => b.type === 'LP' || b.type === 'HP' || Math.abs(b.gain) >= 1e-6);
  },
  /** A core's report of its stage ({ latency, maxGainDb, error }); main.js hands it to the module's page. */
  onStatus: null,
  report(st) { try { this.onStatus && this.onStatus(st); } catch { } },
  /** What it does now, for the signal path (null when nothing). */
  summary() { try { return this.provider && this.provider.summary ? this.provider.summary() : null; } catch { return null; } },
};
module.exports = Stage;
