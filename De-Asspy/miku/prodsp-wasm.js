'use strict';
// The shared engine (native/prodsp.cpp) compiled to WebAssembly, for Web Audio: the C ABI of prodsp.h wrapped for an
// AudioWorklet (planar float channels in and out). Works in a worklet, a worker and Node.
// bytes: prodsp.wasm as an ArrayBuffer / Uint8Array (or a compiled WebAssembly.Module).
//
// The kernel (linear-phase EQ, impulse response) takes up to ~1 s to build in WebAssembly, too long for an audio
// callback. So in Web Audio it is built in a worker and handed to the worklet:
//   worker:   const b = new ProDspBuilder(bytes); const { blob, error } = b.build(rate, settings, hostEq, ir, hrtf);
//             post blob (an ArrayBuffer, transferable) with an id when kernelKey(rate, settings, hostEq, irId, hrtfId) changes
//   worklet:  new ProDspWasm(bytes, rate, maxFrames, { builder: true }); dsp.configure(settings, hostEq) as for any
//             change; dsp.setKernel(id, blob, error) when a kernel arrives (blob null: none). process() copies the kernel
//             in over the next callbacks, a bounded piece each, and applies it once complete (the old one plays
//             meanwhile; the change then crossfades as usual). While settings want a kernel, process() also makes the
//             convolver's buffers in pieces (once), so the worker's build time covers that.
// configure(settings, hostEq, ir) with the IR's samples still builds in place (tests, a worker-less page).
const T = { PK: 0, LSC: 1, HSC: 2, LP: 3, HP: 4, NOTCH: 5, BP: 6, TILT: 7 }, C = { L: 0, R: 1, M: 2, S: 3, LR: 4 };
const CFG = 240;              // sizeof(prodsp_config) on wasm32 (checked in prodsp_wasm.cpp); offsets below are its fields'
const PIECE = 1 << 16;        // bytes of a kernel copied per audio callback (new memory's first touch: ~30 us)

function instantiate(bytes) {
  const ok = () => 0, nosys = () => 52;   // WASI: only what abort() / printf could reach (never on the audio path);
  // clock_time_get: newer wasi-libc (wasi-sdk 34) imports it for a wait prodsp never makes
  const mod = bytes instanceof WebAssembly.Module ? bytes : new WebAssembly.Module(bytes);
  const inst = new WebAssembly.Instance(mod, { wasi_snapshot_preview1: { fd_close: ok, fd_seek: nosys, fd_write: nosys, clock_time_get: nosys } });
  const x = inst.exports;
  if (x._initialize) x._initialize();
  if (x.prodsp_abi() !== 1) throw new Error('prodsp ABI ' + x.prodsp_abi());
  return x;
}

// what the module's settings turn on
function parts(settings, hostEq, ir) {
  const s = settings || {}, on = s.on !== false;
  return {
    s, on,
    bands: on ? (s.bands || []).filter(b => b.on !== false && (b.gain || ['LP', 'HP', 'NOTCH', 'BP'].includes(b.type))).slice(0, 128) : [],
    linear: on && s.linearPhase ? (hostEq || []).slice(0, 64) : [],
    irOn: !!(on && s.ir && s.ir.on),
    useIr: !!(on && s.ir && s.ir.on && ir && ir.frames > 0 && ir.samples),
    spaceOn: !!(on && s.space && s.space.on),
  };
}

// what the kernel depends on ('' when none is needed): build a new one only when this changes. irId: the IR file's
// identity (its path and modification time, or a hash); hrtfId: the head's (virtual speakers)
function kernelKey(rate, settings, hostEq, irId, hrtfId) {
  const q = parts(settings, hostEq, null), sp = q.s.space || {};
  const lin = q.linear.map(b => [b.type, +b.fc || 1000, +b.gain || 0, +b.q || 0.707]);
  const ir = q.irOn && irId ? String(irId) : '';
  const space = q.spaceOn && hrtfId ? [String(hrtfId), +sp.angle, +sp.room, +sp.amount, +sp.size, sp.timbre === 'speakers' ? 1 : 0] : null;
  return lin.length || ir || space ? JSON.stringify([rate, lin, ir, space]) : '';
}

// an impulse response file (.wav: PCM 8 / 16 / 24 / 32-bit, float 32 / 64; RIFF or RF64), read as the native engine
// reads it (prodsp_math.h readWav), so Web Audio hears the same IR: { samples: Float32Array interleaved (at most two
// channels), frames, channels, rate } or null when it is not a readable WAV file. The engine resamples it itself.
function decodeWav(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 12 || (b[0] !== 82 && b[0] !== 114) || b[8] !== 87) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), u16 = o => dv.getUint16(o, true), u32 = o => dv.getUint32(o, true);
  let pos = 12, fmt = 0, chans = 0, bits = 0, rate = 0;
  while (pos + 8 <= b.length) {
    const id = String.fromCharCode(b[pos], b[pos + 1], b[pos + 2], b[pos + 3]), size = u32(pos + 4), body = pos + 8;
    if (id === 'fmt ' && body + 16 <= b.length) {
      fmt = u16(body); chans = u16(body + 2); rate = u32(body + 4); bits = u16(body + 14);
      if (fmt === 0xFFFE && size >= 40 && body + 26 <= b.length) fmt = u16(body + 24);   // WAVE_FORMAT_EXTENSIBLE: the sub-format
    } else if (id === 'data') {
      if (!chans || !bits || bits % 8) return null;
      const avail = Math.min(size === 0xFFFFFFFF ? b.length - body : size, b.length - body);
      const bps = bits / 8, nc = Math.min(chans, 2);
      const frames = Math.min(Math.floor(avail / (bps * chans)), 4 * (1 << 18));
      const out = new Float32Array(frames * nc);
      for (let f = 0; f < frames; f++)
        for (let c = 0; c < nc; c++) {
          const o = body + (f * chans + c) * bps; let v = 0;
          if (fmt === 3 && bits === 32) v = dv.getFloat32(o, true);
          else if (fmt === 3 && bits === 64) v = dv.getFloat64(o, true);
          else if (bits === 16) v = dv.getInt16(o, true) / 32768;
          else if (bits === 24) v = (((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) << 8) >> 8) / 8388608;
          else if (bits === 32) v = dv.getInt32(o, true) / 2147483648;
          else if (bits === 8) v = (b[o] - 128) / 128;
          out[f * nc + c] = Number.isFinite(v) ? v : 0;
        }
      return rate > 0 && frames > 0 ? { samples: out, frames, channels: nc, rate } : null;
    }
    pos = body + size + (size & 1);
  }
  return null;
}

// a prodsp_config at the start of a block of `need` bytes in wasm memory, grown as needed
class ConfigBlock {
  constructor(x) { this.x = x; this.ptr = 0; this.bytes = 0; }
  // kernel: { id, blob, bytes } (a builder's kernel) or null; staged: kernels only come from a builder (never the linear
  // bands or the IR here, which would build one in place). Returns { base, errAt }.
  // hrtf: the head's .dahrtf bytes (Uint8Array) for the virtual speakers, or null
  write(settings, hostEq, ir, kernel, staged, hrtf) {
    const x = this.x, q = parts(settings, hostEq, ir), s = q.s, own = !kernel && !staged;
    const useIr = q.useIr && own, linear = own ? q.linear : [];
    const useSpace = own && q.spaceOn && hrtf && hrtf.byteLength > 0;
    const nb = q.bands.length, nl = linear.length, irLen = useIr ? Math.min(ir.samples.length, ir.frames * ir.channels) : 0;
    const hl = useSpace ? hrtf.byteLength : 0;
    const need = CFG + 32 * (nb + nl) + 4 * irLen + 256 + 16 + hl + 8;
    if (need > this.bytes) {
      if (this.ptr) x.prodsp_free(this.ptr);
      this.ptr = x.prodsp_alloc(need); this.bytes = need;
    }
    const base = (this.ptr + 7) & ~7, bandsAt = base + CFG, linAt = bandsAt + 32 * nb, irAt = linAt + 32 * nl, errAt = irAt + 4 * irLen, hAt = errAt + 256;
    const dv = new DataView(x.memory.buffer);
    new Uint8Array(x.memory.buffer, base, CFG).fill(0);
    const band = (at, b, ch) => {
      // a steeper LP / HP: LPN / HPN (8 / 9) with the slope in dB / octave for Q
      const steep = (b.type === 'LP' || b.type === 'HP') && b.slope && b.slope !== 12;
      dv.setInt32(at, steep ? (b.type === 'LP' ? 8 : 9) : T[b.type] ?? 0, true); dv.setInt32(at + 4, ch, true);
      dv.setFloat64(at + 8, +b.fc || 1000, true); dv.setFloat64(at + 16, +b.gain || 0, true); dv.setFloat64(at + 24, steep ? b.slope : +b.q || 0.707, true);
    };
    q.bands.forEach((b, i) => band(bandsAt + 32 * i, b, C[b.ch] ?? 0));
    linear.forEach((b, i) => band(linAt + 32 * i, b, 0));
    if (useIr) new Float32Array(x.memory.buffer, irAt, irLen).set(ir.samples.subarray(0, irLen));
    const comp = s.comp || {}, cb = i => (comp.bands && comp.bands[i]) || {};
    dv.setInt32(base + 0, CFG, true);
    dv.setInt32(base + 4, nb, true); dv.setInt32(base + 8, bandsAt, true);
    dv.setInt32(base + 12, nl, true); dv.setInt32(base + 16, linAt, true);
    dv.setInt32(base + 20, 0, true);   // ir_path: none (samples, or a builder's kernel)
    dv.setFloat64(base + 24, q.irOn ? +s.ir.gain || 0 : 0, true);
    dv.setInt32(base + 32, q.on && comp.on ? 1 : 0, true);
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
    if (kernel) {
      dv.setInt32(base + 168, kernel.blob || 0, true); dv.setInt32(base + 172, kernel.bytes || 0, true);
      dv.setFloat64(base + 176, kernel.id, true);
    }
    if (useSpace) {   // the virtual speakers (only when this instance builds the kernel)
      const sp = s.space;
      new Uint8Array(x.memory.buffer, hAt, hl).set(hrtf);
      dv.setInt32(base + 184, 1, true); dv.setInt32(base + 188, sp.timbre === 'speakers' ? 1 : 0, true);
      dv.setInt32(base + 196, hAt, true); dv.setInt32(base + 200, hl, true);
      dv.setFloat64(base + 208, +sp.angle || 30, true); dv.setFloat64(base + 216, sp.room ?? 0.2, true);
      dv.setFloat64(base + 224, sp.amount ?? 0.3, true); dv.setFloat64(base + 232, +sp.size || 1, true);
    }
    return { base, errAt };
  }
  error(r, errAt) {
    if (r === 0) return '';
    const e = new Uint8Array(this.x.memory.buffer, errAt, 256); let n = 0; while (n < 256 && e[n]) n++;
    let t = ''; for (let i = 0; i < n; i++) t += String.fromCharCode(e[i]);   // (ASCII; no TextDecoder in a worklet)
    return t || 'configure failed';
  }
}

class ProDspWasm {
  // opts.builder: kernels come from a ProDspBuilder (setKernel); configure() never builds one here
  constructor(bytes, rate, maxFrames, opts) {
    this.x = instantiate(bytes);
    this.maxFrames = Math.max(1, maxFrames | 0);
    this.p = this.x.prodsp_create(rate, this.maxFrames);
    if (!this.p) throw new Error('prodsp_create failed');
    this.bufPtr = this.x.prodsp_alloc(16 * this.maxFrames + 8);
    this.cfg = new ConfigBlock(this.x);
    this.staged = !!(opts && opts.builder);   // kernels come from a builder (setKernel)
    this.prepared = false;  // the convolver's buffers are made
    this.wants = false;     // the newest settings want a kernel
    this.kid = 0;           // the applied builder kernel's id (0: none)
    this.kerr = '';         // why the builder made none
    this.pend = null;       // { id, src, ptr, off, error }: a kernel being copied in
    this.want = 0;          // the kernel the newest settings asked the builder for (expect); 0: any
    this.last = [{}, []];   // the newest settings, host EQ
    this._view();
  }
  _view() {   // memory grows (a kernel, the convolver's buffers): the views follow it
    this.mem = this.x.memory.buffer;
    this.buf = new Float64Array(this.mem, (this.bufPtr + 7) & ~7, 2 * this.maxFrames);
  }
  // settings: the module's (extension.js clean()); hostEq: MIKU's EQ bands [{ type, fc, gain, q }] for the linear-phase
  // FIR; ir: { samples: Float32Array interleaved, frames, channels, rate } or null (ignored once setKernel is used).
  // Returns '' or why it failed.
  configure(settings, hostEq, ir, hrtf) {
    this.last = [settings, hostEq];
    const q = parts(settings, hostEq, null); this.wants = q.linear.length > 0 || q.irOn || q.spaceOn;
    if (this.staged) return this._apply(null);
    const { base, errAt } = this.cfg.write(settings, hostEq, ir, null, false, hrtf);
    const r = this.x.prodsp_configure(this.p, base, errAt, 256);
    this._view();
    return this.cfg.error(r, errAt);
  }
  // a kernel from ProDspBuilder.build (blob: its ArrayBuffer, or null for none; error: the builder's). Taken in by the
  // next process() calls; a newer one replaces one still being taken in.
  setKernel(id, blob, error) {
    this.staged = true;
    if (this.want && +id !== this.want) return;   // built for settings that have changed since: never taken
    if (this.pend && this.pend.ptr) this.x.prodsp_free(this.pend.ptr);
    this.pend = null;
    if (!blob || !blob.byteLength) { this.kid = 0; this.kerr = error || ''; this._apply(null); return; }
    this.pend = { id: +id || 1, src: new Uint8Array(blob), ptr: 0, off: 0, error: error || '' };
  }
  get kernelPending() { return !!this.pend; }
  // the builder was asked for kernel `id` (the newest settings need it): a kernel for older settings, arriving or
  // still being copied in, is dropped, and the kernel in use stays until this one is complete
  expect(id) {
    this.want = +id || 0;
    if (this.pend && this.want && this.pend.id !== this.want) {
      if (this.pend.ptr) this.x.prodsp_free(this.pend.ptr);
      this.pend = null;
    }
  }
  // why the builder made no kernel, while the settings want one ('' otherwise)
  get kernelError() { return this.wants ? this.kerr : ''; }
  _apply(kernel) {   // configure with the newest settings and the applied (or a new) builder kernel
    // (settings that turned the kernel off keep it, unused: the same kernel back on needs nothing new)
    const k = kernel || (this.kid ? { id: this.wants ? this.kid : -this.kid, blob: 0, bytes: 0 } : null);
    const { base, errAt } = this.cfg.write(this.last[0], this.last[1], null, k, true);
    const r = this.x.prodsp_configure(this.p, base, errAt, 256);
    this._view();
    return this.cfg.error(r, errAt) || this.kernelError;
  }
  _stage() {   // a bounded piece of taking a kernel in, and one of making the convolver's buffers (once)
    const k = this.pend, x = this.x;
    if (!this.prepared && (k || this.wants)) { this.prepared = !x.prodsp_prepare(this.p); this._view(); }
    if (!k) return;
    if (!k.ptr) { k.ptr = x.prodsp_alloc(k.src.byteLength); this._view(); return; }
    if (k.off < k.src.byteLength) {
      const e = Math.min(k.src.byteLength, k.off + PIECE);
      new Uint8Array(this.mem, k.ptr + k.off, e - k.off).set(k.src.subarray(k.off, e));
      k.off = e; return;
    }
    if (!this.prepared) return;
    this.pend = null; this.kid = k.id; this.kerr = k.error;
    this._apply({ id: this.wants ? k.id : -k.id, blob: k.ptr, bytes: k.src.byteLength });   // (configure owns the block now)
  }
  // planar channels, in place; frames at most maxFrames
  process(left, right, frames) {
    if (this.pend || (this.staged && this.wants && !this.prepared)) this._stage();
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
  destroy() {
    if (this.pend && this.pend.ptr) this.x.prodsp_free(this.pend.ptr);
    this.pend = null;
    if (this.p) { this.x.prodsp_destroy(this.p); this.p = 0; }
  }
}

// Builds kernels in its own instance (a worker): build() returns { blob: ArrayBuffer or null, error: '' or why }.
class ProDspBuilder {
  constructor(bytes) { this.x = instantiate(bytes); this.cfg = new ConfigBlock(this.x); this.out = this.x.prodsp_alloc(8); }
  build(rate, settings, hostEq, ir, hrtf) {
    const x = this.x, { base, errAt } = this.cfg.write(settings, hostEq, ir, null, false, hrtf);
    new Uint8Array(x.memory.buffer, errAt, 1)[0] = 0;
    const ptr = x.prodsp_kernel_build(rate, base, this.out, errAt, 256);
    const bytes = new Int32Array(x.memory.buffer, this.out, 1)[0];
    const error = this.cfg.error(new Uint8Array(x.memory.buffer, errAt, 1)[0] ? -1 : 0, errAt);
    if (!ptr) return { blob: null, error };
    const blob = x.memory.buffer.slice(ptr, ptr + bytes);
    x.prodsp_kernel_free(ptr);
    return { blob, error };
  }
}

const api = { ProDspWasm, ProDspBuilder, kernelKey, decodeWav };
if (typeof module !== 'undefined') module.exports = api;
else Object.assign(globalThis, api);
