'use strict';
// The shared engine (native/prodsp.cpp) compiled to WebAssembly, for Web Audio: the C ABI of prodsp.h wrapped for an
// AudioWorklet (planar float channels in and out). Works in a worklet, a worker and Node.
// bytes: prodsp.wasm as an ArrayBuffer / Uint8Array (or a compiled WebAssembly.Module).
const T = { PK: 0, LSC: 1, HSC: 2, LP: 3, HP: 4 }, C = { L: 0, R: 1, M: 2, S: 3 };
const CFG = 168;   // sizeof(prodsp_config) on wasm32; offsets below are its fields'

class ProDspWasm {
  constructor(bytes, rate, maxFrames) {
    const ok = () => 0, nosys = () => 52;   // WASI: only what abort() / printf could reach (never on the audio path)
    const mod = bytes instanceof WebAssembly.Module ? bytes : new WebAssembly.Module(bytes);
    this.inst = new WebAssembly.Instance(mod, { wasi_snapshot_preview1: { fd_close: ok, fd_seek: nosys, fd_write: nosys } });
    this.x = this.inst.exports;
    if (this.x._initialize) this.x._initialize();
    if (this.x.prodsp_abi() !== 1) throw new Error('prodsp ABI ' + this.x.prodsp_abi());
    this.maxFrames = Math.max(1, maxFrames | 0);
    this.p = this.x.prodsp_create(rate, this.maxFrames);
    if (!this.p) throw new Error('prodsp_create failed');
    this.bufPtr = this.x.prodsp_alloc(16 * this.maxFrames + 8);
    this.cfgPtr = 0; this.cfgBytes = 0;
    this._view();
  }
  _view() {   // memory grows during configure(): the views follow it
    this.mem = this.x.memory.buffer;
    this.buf = new Float64Array(this.mem, (this.bufPtr + 7) & ~7, 2 * this.maxFrames);
  }
  // settings: the module's (extension.js clean()); hostEq: MIKU's EQ bands [{ type, fc, gain, q }] for the linear-phase
  // FIR; ir: { samples: Float32Array interleaved, frames, channels, rate } or null. Returns '' or why it failed.
  configure(settings, hostEq, ir) {
    const s = settings || {}, on = s.on !== false;
    const bands = on ? (s.bands || []).filter(b => b.on !== false && (b.gain || b.type === 'LP' || b.type === 'HP')).slice(0, 128) : [];
    const linear = on && s.linearPhase ? (hostEq || []).slice(0, 64) : [];
    const useIr = !!(on && s.ir && s.ir.on && ir && ir.frames > 0 && ir.samples);
    const nb = bands.length, nl = linear.length, irLen = useIr ? Math.min(ir.samples.length, ir.frames * ir.channels) : 0;
    const need = CFG + 32 * (nb + nl) + 4 * irLen + 256 + 16;
    if (need > this.cfgBytes) {
      if (this.cfgPtr) this.x.prodsp_free(this.cfgPtr);
      this.cfgPtr = this.x.prodsp_alloc(need); this.cfgBytes = need;
      this._view();
    }
    const base = (this.cfgPtr + 7) & ~7, bandsAt = base + CFG, linAt = bandsAt + 32 * nb, irAt = linAt + 32 * nl, errAt = irAt + 4 * irLen;
    const dv = new DataView(this.x.memory.buffer);
    new Uint8Array(this.x.memory.buffer, base, CFG).fill(0);
    const band = (at, b, ch) => {
      dv.setInt32(at, T[b.type] ?? 0, true); dv.setInt32(at + 4, ch, true);
      dv.setFloat64(at + 8, +b.fc || 1000, true); dv.setFloat64(at + 16, +b.gain || 0, true); dv.setFloat64(at + 24, +b.q || 0.707, true);
    };
    bands.forEach((b, i) => band(bandsAt + 32 * i, b, C[b.ch] ?? 0));
    linear.forEach((b, i) => band(linAt + 32 * i, b, 0));
    if (useIr) new Float32Array(this.x.memory.buffer, irAt, irLen).set(ir.samples.subarray(0, irLen));
    const comp = s.comp || {}, cb = i => (comp.bands && comp.bands[i]) || {};
    dv.setInt32(base + 0, CFG, true);
    dv.setInt32(base + 4, nb, true); dv.setInt32(base + 8, bandsAt, true);
    dv.setInt32(base + 12, nl, true); dv.setInt32(base + 16, linAt, true);
    dv.setInt32(base + 20, 0, true);   // ir_path: none (the samples below)
    dv.setFloat64(base + 24, useIr ? +s.ir.gain || 0 : 0, true);
    dv.setInt32(base + 32, on && comp.on ? 1 : 0, true);
    dv.setFloat64(base + 40, comp.lo ?? 200, true); dv.setFloat64(base + 48, comp.hi ?? 3000, true);
    dv.setFloat64(base + 56, comp.attack ?? 10, true); dv.setFloat64(base + 64, comp.release ?? 150, true);
    for (let i = 0; i < 3; i++) {
      dv.setFloat64(base + 72 + 8 * i, cb(i).threshold ?? -24, true);
      dv.setFloat64(base + 96 + 8 * i, cb(i).ratio ?? 2, true);
      dv.setFloat64(base + 120 + 8 * i, cb(i).makeup ?? 0, true);
    }
    dv.setInt32(base + 144, s.autoPreamp === false ? 0 : 1, true);
    if (useIr) {
      dv.setInt32(base + 148, irAt, true); dv.setInt32(base + 152, Math.floor(irLen / ir.channels), true);
      dv.setInt32(base + 156, ir.channels, true); dv.setFloat64(base + 160, ir.rate, true);
    }
    const r = this.x.prodsp_configure(this.p, base, errAt, 256);
    this._view();
    if (r === 0) return '';
    const e = new Uint8Array(this.x.memory.buffer, errAt, 256); let n = 0; while (n < 256 && e[n]) n++;
    return new TextDecoder().decode(e.subarray(0, n)) || 'configure failed';
  }
  // planar channels, in place; frames at most maxFrames
  process(left, right, frames) {
    if (this.mem !== this.x.memory.buffer) this._view();
    const b = this.buf, n = Math.min(frames, this.maxFrames);
    for (let i = 0; i < n; i++) { b[2 * i] = left[i]; b[2 * i + 1] = right[i]; }
    this.x.prodsp_process(this.p, b.byteOffset, n);
    for (let i = 0; i < n; i++) { left[i] = b[2 * i]; right[i] = b[2 * i + 1]; }
  }
  reset() { this.x.prodsp_reset(this.p); }
  bypass(on) { this.x.prodsp_bypass(this.p, on ? 1 : 0); }
  inputGain(g) { this.x.prodsp_input_gain(this.p, g); }
  get latency() { return this.x.prodsp_latency(this.p); }
  get maxGainDb() { return this.x.prodsp_max_gain_db(this.p); }
  get active() { return this.x.prodsp_active(this.p) !== 0; }
  destroy() { if (this.p) { this.x.prodsp_destroy(this.p); this.p = 0; } }
}
if (typeof module !== 'undefined') module.exports = { ProDspWasm };
else globalThis.ProDspWasm = ProDspWasm;
