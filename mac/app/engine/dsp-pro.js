'use strict';
/* The heavier ("pro") DSP stages: convolution with an impulse response, the linear-phase EQ (the EQ's curve as a
   symmetric FIR, run by the same convolver) and a three-band compressor. A line-for-line port of
   windows/Audio/DspPro.cs (also mac/native/dsp_pro.h): keep them alike. Loaded twice: in the engine page, which builds
   the kernels (tens of ms, never on the audio thread), and in the worklet, which runs them. */
(() => {
  const tables = new Map();
  function fftTables(n) {
    let t = tables.get(n);
    if (t) return t;
    const cs = new Float64Array(n / 2), sn = new Float64Array(n / 2), rev = new Int32Array(n);
    for (let i = 0; i < n / 2; i++) { cs[i] = Math.cos(2 * Math.PI * i / n); sn[i] = Math.sin(2 * Math.PI * i / n); }
    let bits = 0; while ((1 << bits) < n) bits++;
    for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
    t = { n, cs, sn, rev };
    tables.set(n, t);
    return t;
  }
  /** In place; forward (e^-i) or inverse (e^+i, not scaled). */
  function fft(t, re, im, inverse) {
    const { n, cs, sn, rev } = t;
    for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let x = re[i]; re[i] = re[j]; re[j] = x; x = im[i]; im[i] = im[j]; im[j] = x; } }
    const sign = inverse ? 1 : -1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let start = 0; start < n; start += size)
        for (let k = 0; k < half; k++) {
          const wr = cs[k * step], wi = sign * sn[k * step], a = start + k, b = a + half;
          const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
    }
  }
  const MaxTaps = 1 << 18;
  const blockFor = rate => { let b = 256; while (b < rate / 100) b <<= 1; return b; };
  const linearPhaseTaps = rate => { let n = 4096; while (n < rate / 3) n <<= 1; return Math.min(n, 131072); };

  /** A stereo FIR as P partitions of B taps, each a 2B-point half spectrum ([p * (B + 1) + k]). */
  function kernelFromTaps(l, r, rate, extraLatency) {
    const len = Math.max(l.length, r.length);
    let B = blockFor(rate);
    while (B * 32 < len && B < 16384) B <<= 1;
    const N = 2 * B, P = Math.max(1, Math.ceil(len / B)), sz = P * (B + 1);
    const k = { B, P, latency: B + extraLatency, hLr: new Float64Array(sz), hLi: new Float64Array(sz), hRr: new Float64Array(sz), hRi: new Float64Array(sz) };
    const t = fftTables(N), re = new Float64Array(N), im = new Float64Array(N);
    for (let p = 0; p < P; p++) {
      re.fill(0); im.fill(0);
      for (let i = 0; i < B; i++) { const x = p * B + i; re[i] = x < l.length ? l[x] : 0; im[i] = x < r.length ? r[x] : 0; }
      fft(t, re, im, false);
      for (let i = 0; i <= B; i++) {
        const j = (N - i) & (N - 1), o = p * (B + 1) + i;
        k.hLr[o] = (re[i] + re[j]) * 0.5; k.hLi[o] = (im[i] - im[j]) * 0.5;
        k.hRr[o] = (im[i] + im[j]) * 0.5; k.hRi[o] = (re[j] - re[i]) * 0.5;
      }
    }
    return k;
  }
  function convolve(a, b, maxLen) {
    const len = Math.min(maxLen, a.length + b.length - 1);
    let n = 1; while (n < a.length + b.length) n <<= 1;
    const ar = new Float64Array(n), ai = new Float64Array(n), br = new Float64Array(n), bi = new Float64Array(n);
    ar.set(a); br.set(b);
    const t = fftTables(n);
    fft(t, ar, ai, false); fft(t, br, bi, false);
    for (let i = 0; i < n; i++) { const x = ar[i] * br[i] - ai[i] * bi[i], y = ar[i] * bi[i] + ai[i] * br[i]; ar[i] = x; ai[i] = y; }
    fft(t, ar, ai, true);
    const o = new Float64Array(len); for (let i = 0; i < len; i++) o[i] = ar[i] / n; return o;
  }
  /** The EQ curve as a linear-phase FIR of n taps (latency n / 2), Blackman window. */
  function linearPhase(magnitude, rate, n) {
    const re = new Float64Array(n), im = new Float64Array(n);
    for (let i = 0; i <= n / 2; i++) { const m = magnitude(Math.max(i * rate / n, 0.5)); re[i] = m; if (i > 0 && i < n / 2) re[n - i] = m; }
    fft(fftTables(n), re, im, true);
    const h = new Float64Array(n);
    for (let i = 0; i < n; i++) h[i] = re[(i + n / 2) % n] / n * (0.42 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (n - 1)));
    return h;
  }
  function peakDb(h) {
    let n = 1; while (n < h.length) n <<= 1; n = Math.max(n, 1024) * 2;
    const re = new Float64Array(n), im = new Float64Array(n); re.set(h);
    fft(fftTables(n), re, im, false);
    let mx = 0; for (let i = 0; i <= n / 2; i++) mx = Math.max(mx, re[i] * re[i] + im[i] * im[i]);
    return 10 * Math.log10(mx + 1e-30);
  }
  /** The analog prototype's magnitude (no bilinear cramping near Nyquist). */
  function analogMagnitude(b, f) {
    const w = f / Math.max(b.fc, 1), q = Math.min(Math.max(b.q <= 0 || !b.q ? 0.707 : b.q, 0.05), 40), A = Math.pow(10, (b.gain || 0) / 40), w2 = w * w;
    const mag = (nr, ni, dr, di) => Math.sqrt((nr * nr + ni * ni) / (dr * dr + di * di));
    switch ((b.type || 'PK').toUpperCase()) {
      case 'LSC': case 'LS': { const k = Math.sqrt(A) / q; return A * mag(A - w2, k * w, 1 - A * w2, k * w); }
      case 'HSC': case 'HS': { const k = Math.sqrt(A) / q; return A * mag(1 - A * w2, k * w, A - w2, k * w); }
      case 'LP': case 'LPQ': return mag(1, 0, 1 - w2, w / q);
      case 'HP': case 'HPQ': return mag(-w2, 0, 1 - w2, w / q);
      default: return mag(1 - w2, w * A / q, 1 - w2, w / (A * q));
    }
  }
  /** Channels (±1.0, at most 2) and the rate from a RIFF / RF64 WAVE file, or null. */
  function readWav(buf) {
    const b = new Uint8Array(buf.buffer || buf, buf.byteOffset || 0, buf.byteLength), v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (b.length < 12 || (b[0] !== 82 && b[0] !== 114) || b[8] !== 87) return null;
    let pos = 12, fmt = 0, chans = 0, rate = 0, bits = 0;
    while (pos + 8 <= b.length) {
      const id = String.fromCharCode(b[pos], b[pos + 1], b[pos + 2], b[pos + 3]), size = v.getUint32(pos + 4, true), body = pos + 8;
      if (id === 'fmt ' && body + 16 <= b.length) {
        fmt = v.getUint16(body, true); chans = v.getUint16(body + 2, true); rate = v.getUint32(body + 4, true); bits = v.getUint16(body + 14, true);
        if (fmt === 0xFFFE && size >= 40 && body + 26 <= b.length) fmt = v.getUint16(body + 24, true);
      } else if (id === 'data') {
        if (!chans || !bits || bits % 8) return null;
        const avail = Math.min(size === 0xFFFFFFFF ? b.length - body : size, b.length - body), bps = bits / 8;
        const frames = Math.min(Math.floor(avail / (bps * chans)), 4 * MaxTaps);
        const ch = []; for (let c = 0; c < Math.min(chans, 2); c++) ch.push(new Float64Array(frames));
        for (let f = 0; f < frames; f++)
          for (let c = 0; c < ch.length; c++) {
            const o = body + (f * chans + c) * bps; let x = 0;
            if (fmt === 3 && bits === 32) x = v.getFloat32(o, true);
            else if (fmt === 3 && bits === 64) x = v.getFloat64(o, true);
            else if (bits === 16) x = v.getInt16(o, true) / 32768;
            else if (bits === 24) x = (((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) << 8) >> 8) / 8388608;
            else if (bits === 32) x = v.getInt32(o, true) / 2147483648;
            else if (bits === 8) x = (b[o] - 128) / 128;
            ch[c][f] = Number.isFinite(x) ? x : 0;
          }
        return rate > 0 && frames > 0 ? { ch, rate } : null;
      }
      pos = body + size + (size & 1);
    }
    return null;
  }
  function resample(x, from, to) {
    if (from <= 0 || to <= 0 || from === to) return x;
    const ratio = to / from, cut = Math.min(1, ratio), half = 32, D = Math.ceil(half * ratio), n = Math.ceil(x.length * ratio) + 2 * D, y = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const t = (i - D) / ratio, c = Math.floor(t); let acc = 0, wsum = 0;   // starts half a kernel early: a response starting at its first sample keeps it whole
      for (let k = c - half + 1; k <= c + half; k++) {
        const d = t - k, s = d === 0 ? 1 : Math.sin(Math.PI * d * cut) / (Math.PI * d * cut), w = 0.5 + 0.5 * Math.cos(Math.PI * d / half);
        wsum += s * w * cut;   // the whole kernel's, also past the ends (zeros there)
        if (k >= 0 && k < x.length) acc += x[k] * s * w * cut;
      }
      y[i] = (Math.abs(wsum) > 1e-9 ? acc / wsum : acc) / ratio;   // exact at DC, and the response keeps its gain
    }
    return y;
  }

  /** Uniformly partitioned overlap-save convolution, both channels in one complex transform; outlives graph swaps. */
  class Convolver {
    constructor() { this.k = null; this.prev = null; this.on = false; this.mix = 0; this.step = 0; this.warm = 0; this.B = 0; this.cap = 0; this.head = 0; this.pos = 0; }
    get running() { return this.k !== null; }
    setKernel(k) {
      if (!k) { this.on = false; return; }
      this.on = true;
      if (k === this.k) return;
      if (!this.k || k.B !== this.B) { this.alloc(k.B, Math.max(k.P, k.B === this.B ? this.cap : 0), false); this.k = k; this.prev = null; this.mix = 0; this.warm = k.latency; this.step = 1 / k.B; return; }
      if (k.P > this.cap) this.alloc(this.B, k.P, true);
      if (!this.prev) this.prev = this.k;
      this.k = k;
    }
    alloc(B, cap, keep) {
      const sz = cap * (B + 1), xr = new Float64Array(sz), xi = new Float64Array(sz), yr = new Float64Array(sz), yi = new Float64Array(sz);
      if (keep) {
        for (let s = 0; s < this.cap; s++) {
          const from = (((this.head - s) % this.cap) + this.cap) % this.cap * (B + 1), to = ((cap - s) % cap) * (B + 1);
          xr.set(this.xr.subarray(from, from + B + 1), to); xi.set(this.xi.subarray(from, from + B + 1), to);
          yr.set(this.yr.subarray(from, from + B + 1), to); yi.set(this.yi.subarray(from, from + B + 1), to);
        }
        this.head = 0;
      } else {
        this.inL = new Float64Array(B); this.inR = new Float64Array(B); this.outL = new Float64Array(B); this.outR = new Float64Array(B);
        this.lastL = new Float64Array(B); this.lastR = new Float64Array(B);
        this.wr = new Float64Array(2 * B); this.wi = new Float64Array(2 * B); this.w2r = new Float64Array(2 * B); this.w2i = new Float64Array(2 * B);
        this.tr = new Float64Array(B + 1); this.ti = new Float64Array(B + 1);
        this.pos = 0; this.head = 0; this.fft = fftTables(2 * B);
      }
      this.xr = xr; this.xi = xi; this.yr = yr; this.yi = yi; this.B = B; this.cap = cap;
    }
    /** o = { l, r }, in place. */
    process(o) {
      if (!this.k) return;
      const p = this.pos;
      this.inL[p] = o.l; this.inR[p] = o.r;
      const wl = this.outL[p], wr = this.outR[p];
      if (++this.pos === this.B) { this.pos = 0; this.block(); }
      if (this.on) { if (this.warm > 0) this.warm--; else if (this.mix < 1) this.mix = Math.min(1, this.mix + this.step); }
      else if ((this.mix = Math.max(0, this.mix - this.step)) === 0) { this.k = null; this.prev = null; return; }
      const m = this.mix;
      if (m >= 1) { o.l = wl; o.r = wr; return; }
      o.l = o.l * (1 - m) + wl * m; o.r = o.r * (1 - m) + wr * m;
    }
    block() {
      const B = this.B, N = 2 * B, P1 = B + 1, wr = this.wr, wi = this.wi;
      for (let i = 0; i < B; i++) { wr[i] = this.lastL[i]; wi[i] = this.lastR[i]; wr[B + i] = this.inL[i]; wi[B + i] = this.inR[i]; }
      this.lastL.set(this.inL); this.lastR.set(this.inR);
      fft(this.fft, wr, wi, false);
      this.head = (this.head + 1) % this.cap;
      const h = this.head * P1, xr = this.xr, xi = this.xi, yr = this.yr, yi = this.yi;
      for (let i = 0; i <= B; i++) {
        const j = (N - i) & (N - 1);
        xr[h + i] = (wr[i] + wr[j]) * 0.5; xi[h + i] = (wi[i] - wi[j]) * 0.5;
        yr[h + i] = (wi[i] + wi[j]) * 0.5; yi[h + i] = (wr[j] - wr[i]) * 0.5;
      }
      this.accumulate(this.k, wr, wi);
      const inv = 1 / N;
      if (this.prev) {
        this.accumulate(this.prev, this.w2r, this.w2i);
        for (let i = 0; i < B; i++) {
          const m = (i + 1) / B;
          this.outL[i] = (wr[B + i] * m + this.w2r[B + i] * (1 - m)) * inv; this.outR[i] = (wi[B + i] * m + this.w2i[B + i] * (1 - m)) * inv;
        }
        this.prev = null; return;
      }
      for (let i = 0; i < B; i++) { this.outL[i] = wr[B + i] * inv; this.outR[i] = wi[B + i] * inv; }
    }
    accumulate(k, or, oi) {
      const B = this.B, N = 2 * B, P1 = B + 1, P = Math.min(k.P, this.cap), cap = this.cap;
      const aLr = or, aLi = oi, aRr = this.tr, aRi = this.ti, xr = this.xr, xi = this.xi, yr = this.yr, yi = this.yi;
      const HLr = k.hLr, HLi = k.hLi, HRr = k.hRr, HRi = k.hRi;
      or.fill(0); oi.fill(0); aRr.fill(0); aRi.fill(0);
      for (let p = 0; p < P; p++) {
        const s = (((this.head - p) % cap) + cap) % cap * P1, q = p * P1;
        for (let i = 0; i <= B; i++) {
          const a = xr[s + i], b = xi[s + i], c = yr[s + i], d = yi[s + i], e = HLr[q + i], f = HLi[q + i], g = HRr[q + i], hh = HRi[q + i];
          aLr[i] += a * e - b * f; aLi[i] += a * f + b * e;
          aRr[i] += c * g - d * hh; aRi[i] += c * hh + d * g;
        }
      }
      for (let j = 1; j < B; j++) { or[N - j] = aLr[j] + aRi[j]; oi[N - j] = aRr[j] - aLi[j]; }
      for (let i = 0; i <= B; i++) { const lr = aLr[i], li = aLi[i]; or[i] = lr - aRi[i]; oi[i] = li + aRr[i]; }
      fft(this.fft, or, oi, true);
    }
  }

  const KNEE = 6;
  function coef(type, f, rate) {   // Butterworth (Q 0.7071) LP / HP / all-pass: b0 b1 b2 a1 a2
    const w = 2 * Math.PI * Math.min(Math.max(f, 20), rate * 0.45) / rate, c = Math.cos(w), s = Math.sin(w), al = s / (2 * Math.SQRT1_2);
    const a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
    let b0, b1, b2;
    if (type === 'LP') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; }
    else if (type === 'HP') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; }
    else { b0 = 1 - al; b1 = -2 * c; b2 = 1 + al; }
    return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  }
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  function compParams(c, rate) {
    const lo = clamp(c.lo ?? 200, 40, 2000), hi = clamp(c.hi ?? 4000, Math.max(lo * 1.5, 500), 16000);
    const p = {
      loLp: coef('LP', lo, rate), loHp: coef('HP', lo, rate), hiLp: coef('LP', hi, rate), hiHp: coef('HP', hi, rate), hiAp: coef('AP', hi, rate),
      att: 1 - Math.exp(-1 / (clamp(c.attack ?? 10, 0.1, 200) * 1e-3 * rate)), rel: 1 - Math.exp(-1 / (clamp(c.release ?? 150, 5, 2000) * 1e-3 * rate)),
      smooth: 1 - Math.exp(-1 / (0.005 * rate)), fade: 1 / (0.02 * rate), thr: [], ratio: [], makeup: [],
    };
    for (let b = 0; b < 3; b++) {
      const cb = (c.bands && c.bands[b]) || {};
      p.thr[b] = clamp(cb.thr ?? -20, -60, 0); p.ratio[b] = clamp(cb.ratio ?? 2, 1, 20); p.makeup[b] = clamp(cb.gain ?? 0, -12, 12);
    }
    return p;
  }
  function gainDb(x, thr, ratio) {
    const over = x - thr;
    if (over <= -KNEE / 2) return 0;
    if (over >= KNEE / 2) return -over * (1 - 1 / ratio);
    const t = over + KNEE / 2; return -(1 - 1 / ratio) * t * t / (2 * KNEE);
  }
  /** LR4 three-band compressor, linked peak detectors, gains smoothed (~5 ms), 20 ms fade on a switch. */
  class Compressor {
    constructor() { this.z = new Float64Array(36); this.env = new Float64Array(3); this.g = new Float64Array([1, 1, 1]); this.mix = 0; this.p = null; this.on = false; }
    get running() { return this.p !== null; }
    set(p) {
      if (!p) { this.on = false; return; }
      if (!this.p) { this.z.fill(0); this.env.fill(0); this.g.fill(1); this.mix = 0; }
      this.p = p; this.on = true;
    }
    static run(c, z, at, x) { const y = c[0] * x + z[at]; z[at] = c[1] * x - c[3] * y + z[at + 1]; z[at + 1] = c[2] * x - c[4] * y; return y; }
    gain(b, level) {
      const p = this.p; let e = this.env[b];
      e += (level - e) * (level > e ? p.att : p.rel); this.env[b] = e;
      const target = Math.pow(10, (gainDb(20 * Math.log10(e + 1e-12), p.thr[b], p.ratio[b]) + p.makeup[b]) / 20);
      return (this.g[b] += (target - this.g[b]) * p.smooth);
    }
    process(o) {
      const p = this.p;
      if (!p) return;
      const z = this.z, R = Compressor.run, l = o.l, r = o.r;
      let lowL = R(p.loLp, z, 0, R(p.loLp, z, 2, l)), lowR = R(p.loLp, z, 4, R(p.loLp, z, 6, r));
      const restL = R(p.loHp, z, 8, R(p.loHp, z, 10, l)), restR = R(p.loHp, z, 12, R(p.loHp, z, 14, r));
      const midL = R(p.hiLp, z, 16, R(p.hiLp, z, 18, restL)), midR = R(p.hiLp, z, 20, R(p.hiLp, z, 22, restR));
      const highL = R(p.hiHp, z, 24, R(p.hiHp, z, 26, restL)), highR = R(p.hiHp, z, 28, R(p.hiHp, z, 30, restR));
      lowL = R(p.hiAp, z, 32, lowL); lowR = R(p.hiAp, z, 34, lowR);
      const g0 = this.gain(0, Math.max(Math.abs(lowL), Math.abs(lowR))), g1 = this.gain(1, Math.max(Math.abs(midL), Math.abs(midR))), g2 = this.gain(2, Math.max(Math.abs(highL), Math.abs(highR)));
      const cl = lowL * g0 + midL * g1 + highL * g2, cr = lowR * g0 + midR * g1 + highR * g2;
      if (this.on) this.mix = Math.min(1, this.mix + p.fade);
      else if ((this.mix = Math.max(0, this.mix - p.fade)) === 0) { this.p = null; return; }
      const m = this.mix;
      if (m >= 1) { o.l = cl; o.r = cr; return; }
      o.l = l * (1 - m) + cl * m; o.r = r * (1 - m) + cr * m;
    }
  }

  globalThis.MikuPro = { MaxTaps, blockFor, linearPhaseTaps, kernelFromTaps, convolve, linearPhase, peakDb, analogMagnitude, readWav, resample, Convolver, compParams, Compressor };
})();
