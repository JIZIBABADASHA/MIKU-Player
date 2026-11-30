'use strict';
/* MIKU DSP stage (AudioWorklet): parametric EQ (per band on both channels, L, R, mid or side), loudness, crossfeed,
   mono / width, swap, balance, invert, delay, convolution / linear-phase EQ and the three-band compressor (dsp-pro.js,
   loaded into this scope first), smooth digital volume, limiter, metering.
   A straight port of the Windows build's Dsp.cs, processed in 64-bit floating point. */

function biquad(band, rate) {
  const f = Math.min(Math.max(band.fc, 5), rate * 0.49);
  const q = Math.min(Math.max(band.q <= 0 ? 0.707 : band.q, 0.05), 40);
  const A = Math.pow(10, band.gain / 40);
  const w = 2 * Math.PI * f / rate, c = Math.cos(w), s = Math.sin(w);
  const alpha = s / (2 * q), sq = 2 * Math.sqrt(A) * alpha;
  let b0, b1, b2, a0, a1, a2;
  switch ((band.type || 'PK').toUpperCase()) {
    case 'LSC': case 'LS':
      b0 = A * ((A + 1) - (A - 1) * c + sq); b1 = 2 * A * ((A - 1) - (A + 1) * c); b2 = A * ((A + 1) - (A - 1) * c - sq);
      a0 = (A + 1) + (A - 1) * c + sq; a1 = -2 * ((A - 1) + (A + 1) * c); a2 = (A + 1) + (A - 1) * c - sq; break;
    case 'HSC': case 'HS':
      b0 = A * ((A + 1) + (A - 1) * c + sq); b1 = -2 * A * ((A - 1) + (A + 1) * c); b2 = A * ((A + 1) + (A - 1) * c - sq);
      a0 = (A + 1) - (A - 1) * c + sq; a1 = 2 * ((A - 1) - (A + 1) * c); a2 = (A + 1) - (A - 1) * c - sq; break;
    case 'LP': case 'LPQ':
      b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; a0 = 1 + alpha; a1 = -2 * c; a2 = 1 - alpha; break;
    case 'HP': case 'HPQ':
      b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; a0 = 1 + alpha; a1 = -2 * c; a2 = 1 - alpha; break;
    default:
      b0 = 1 + alpha * A; b1 = -2 * c; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * c; a2 = 1 - alpha / A;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0, z1l: 0, z2l: 0, z1r: 0, z2r: 0 };
}
const isIdentity = b => !['LP', 'LPQ', 'HP', 'HPQ'].includes((b.type || 'PK').toUpperCase()) && Math.abs(b.gain) < 1e-6;
function magnitude(bq, f, rate) {
  const w = 2 * Math.PI * f / rate;
  const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = bq.b0 + bq.b1 * c1 + bq.b2 * c2, ni = -(bq.b1 * s1 + bq.b2 * s2);
  const dr = 1 + bq.a1 * c1 + bq.a2 * c2, di = -(bq.a1 * s1 + bq.a2 * s2);
  return Math.sqrt((nr * nr + ni * ni) / (dr * dr + di * di));
}
function maxBoostDb(filters, rate) {
  if (!filters.length) return 0;
  let max = -Infinity;
  for (let i = 0; i <= 240; i++) {
    const f = 20 * Math.pow(1000, i / 240);
    if (f >= rate * 0.49) break;
    let m = 1;
    for (const b of filters) m *= magnitude(b, f, rate);
    max = Math.max(max, 20 * Math.log10(m));
  }
  return max;
}
function crossfeed(fcut, feedDb, rate) {
  const gbLo = feedDb * -5 / 6 - 3, gbHi = feedDb / 6 - 3;
  const gLo = Math.pow(10, gbLo / 20), gHi = 1 - Math.pow(10, gbHi / 20);
  const fcHi = fcut * Math.pow(2, (gbLo - 20 * Math.log10(gHi)) / 12);
  let x = Math.exp(-2 * Math.PI * fcut / rate);
  const cf = { b1Lo: x, a0Lo: gLo * (1 - x) };
  x = Math.exp(-2 * Math.PI * fcHi / rate);
  Object.assign(cf, { b1Hi: x, a0Hi: 1 - gHi * (1 - x), a1Hi: -x, gain: 1 / (1 - gHi + gLo), loL: 0, loR: 0, hiL: 0, hiR: 0, inL: 0, inR: 0 });
  return cf;
}
const chOf = b => ['L', 'R', 'M', 'S'].includes(b.ch) ? b.ch : 'LR';
/** `kernel`: the linear-phase EQ / impulse response, built by the engine page (null: none). With a linear-phase
 *  kernel the LR bands (and loudness) are in it, not in the IIR filters. */
function buildGraph(cfg, rate, kernel) {
  const g = { filters: [], fl: [], fr: [], fm: [], fs: [], kernel: null, comp: null, cf: null, pre: 1, limit: 1, gl: 1, gr: 1, inv: false, mono: false, width: 1, swap: false, limiter: false, dl: null, dr: null, il: 0, ir: 0, active: false };
  if (!cfg || !cfg.enabled) return g;
  const all = cfg.eqOn ? (cfg.bands || []).filter(b => b.on && !isIdentity(b)) : [];
  const bands = all.filter(b => chOf(b) === 'LR');
  g.fl = all.filter(b => chOf(b) === 'L').map(b => biquad(b, rate)); g.fr = all.filter(b => chOf(b) === 'R').map(b => biquad(b, rate));
  g.fm = all.filter(b => chOf(b) === 'M').map(b => biquad(b, rate)); g.fs = all.filter(b => chOf(b) === 'S').map(b => biquad(b, rate));
  // loudness: a low and a high shelf, up to +8 dB at 100 Hz and +4 dB at 10 kHz (same as Dsp.cs LoudnessBands)
  const ls = Math.min(100, Math.max(0, cfg.loudness ?? 50)) / 100;
  if (cfg.loudnessOn && ls > 0) bands.push({ type: 'LSC', fc: 100, gain: 8 * ls, q: 0.7 }, { type: 'HSC', fc: 10000, gain: 4 * ls, q: 0.7 });
  const lrIir = bands.map(b => biquad(b, rate));
  g.kernel = kernel || null;
  g.filters = g.kernel && g.kernel.lin ? [] : lrIir;
  if (cfg.comp && cfg.comp.on) g.comp = MikuPro.compParams(cfg.comp, rate);
  let pre = cfg.eqOn ? (cfg.preampDb || 0) : 0;
  if ((cfg.eqOn || cfg.loudnessOn || g.kernel || g.comp) && cfg.autoPreamp) {
    // the worst path counts: the LR bands with the L, R, mid or side ones, plus the IR's peak and the compressor's makeup
    pre = 0;
    let boost = Math.max(0, ...[g.fl, g.fr, g.fm, g.fs].map(x => maxBoostDb([...lrIir, ...x], rate)));
    boost += Math.max(0, (g.kernel && g.kernel.boost) || 0);
    if (g.comp) boost += Math.max(0, ...g.comp.makeup);
    g.limit = boost > 0 ? Math.pow(10, -(boost + 0.1) / 20) : 1;
  }
  g.pre = Math.pow(10, pre / 20);
  if (cfg.crossfeed && cfg.crossfeed.on) g.cf = crossfeed(cfg.crossfeed.fc, cfg.crossfeed.feed, rate);
  const bal = Math.min(1, Math.max(-1, cfg.balance || 0));
  g.gl = bal > 0 ? 1 - bal : 1; g.gr = bal < 0 ? 1 + bal : 1;
  g.inv = !!cfg.invert;
  g.mono = !!cfg.mono;
  g.width = Math.min(200, Math.max(0, cfg.width ?? 100)) / 100;
  g.swap = !!cfg.swap; g.limiter = !!cfg.limiter;
  const nl = Math.round(Math.min(20, Math.max(0, cfg.delayL || 0)) * rate / 1000), nr = Math.round(Math.min(20, Math.max(0, cfg.delayR || 0)) * rate / 1000);
  if (nl) g.dl = new Float64Array(nl);
  if (nr) g.dr = new Float64Array(nr);
  // the limiter alone changes nothing below full scale, so it does not make the stage active (bit-perfect stays)
  g.active = g.filters.length > 0 || g.fl.length + g.fr.length + g.fm.length + g.fs.length > 0 || !!g.kernel || !!g.comp || !!g.cf || Math.abs(pre) > 1e-9 || bal !== 0 || g.inv || g.mono || Math.abs(g.width - 1) > 1e-9 || g.swap || nl > 0 || nr > 0;
  return g;
}
function run(g, o) {
  let l = o.l * g.pre, r = o.r * g.pre;
  const f = g.filters;
  for (let i = 0; i < f.length; i++) {
    const b = f[i];
    const yl = b.b0 * l + b.z1l; b.z1l = b.b1 * l - b.a1 * yl + b.z2l; b.z2l = b.b2 * l - b.a2 * yl;
    const yr = b.b0 * r + b.z1r; b.z1r = b.b1 * r - b.a1 * yr + b.z2r; b.z2r = b.b2 * r - b.a2 * yr;
    l = yl; r = yr;
  }
  for (const b of g.fl) { const y = b.b0 * l + b.z1l; b.z1l = b.b1 * l - b.a1 * y + b.z2l; b.z2l = b.b2 * l - b.a2 * y; l = y; }
  for (const b of g.fr) { const y = b.b0 * r + b.z1l; b.z1l = b.b1 * r - b.a1 * y + b.z2l; b.z2l = b.b2 * r - b.a2 * y; r = y; }
  if (g.fm.length || g.fs.length) {
    let m = (l + r) * 0.5, sd = (l - r) * 0.5;
    for (const b of g.fm) { const y = b.b0 * m + b.z1l; b.z1l = b.b1 * m - b.a1 * y + b.z2l; b.z2l = b.b2 * m - b.a2 * y; m = y; }
    for (const b of g.fs) { const y = b.b0 * sd + b.z1l; b.z1l = b.b1 * sd - b.a1 * y + b.z2l; b.z2l = b.b2 * sd - b.a2 * y; sd = y; }
    l = m + sd; r = m - sd;
  }
  const c = g.cf;
  if (c) {
    c.loL = c.a0Lo * l + c.b1Lo * c.loL; c.loR = c.a0Lo * r + c.b1Lo * c.loR;
    c.hiL = c.a0Hi * l + c.a1Hi * c.inL + c.b1Hi * c.hiL; c.hiR = c.a0Hi * r + c.a1Hi * c.inR + c.b1Hi * c.hiR;
    c.inL = l; c.inR = r;
    l = (c.hiL + c.loR) * c.gain; r = (c.hiR + c.loL) * c.gain;
  }
  if (g.mono) { l = r = (l + r) * 0.5; }
  else if (g.width !== 1) { const m = (l + r) * 0.5, sd = (l - r) * 0.5 * g.width; l = m + sd; r = m - sd; }
  if (g.swap) { const t = l; l = r; r = t; }
  l *= g.gl; r *= g.gr;
  if (g.inv) { l = -l; r = -r; }
  if (g.dl) { const d = g.dl[g.il]; g.dl[g.il] = l; l = d; if (++g.il === g.dl.length) g.il = 0; }
  if (g.dr) { const d = g.dr[g.ir]; g.dr[g.ir] = r; r = d; if (++g.ir === g.dr.length) g.ir = 0; }
  o.l = l; o.r = r;
}

const FADE = 2048;
class MikuDsp extends AudioWorkletProcessor {
  constructor() {
    super();
    this.graph = buildGraph(null, sampleRate); this.old = null; this.fade = 0;
    // convolution and the compressor run after the graph and outlive its swaps (they fade by themselves)
    this.conv = new MikuPro.Convolver(); this.comp = new MikuPro.Compressor(); this.kernel = null;
    this.gain = 1; this.target = 1;
    this.ramp = 1 - Math.exp(-1 / (0.025 * sampleRate));
    this.lim = 1; this.limRel = 1 - Math.exp(-1 / (0.06 * sampleRate));   // limiter: down at once, back up with ~60 ms
    this.pl = 0; this.pr = 0; this.clips = 0; this.meterFrames = 0;
    this.o = { l: 0, r: 0 }; this.o2 = { l: 0, r: 0 };
    this.port.onmessage = e => {
      const m = e.data;
      if (m.cfg !== undefined) {
        // the kernel's arrays come only when it changed; otherwise the one in use stays (same key)
        if (!m.kernel) this.kernel = null;
        else if (m.kernel.hLr) this.kernel = m.kernel;
        else if (!this.kernel || this.kernel.key !== m.kernel.key) this.kernel = null;
        this.old = this.graph; this.graph = buildGraph(m.cfg, sampleRate, this.kernel); this.fade = FADE;
        this.conv.setKernel(this.graph.kernel); this.comp.set(this.graph.comp);
      }
      if (m.gain !== undefined) { this.target = Math.max(0, m.gain); if (m.instant) this.gain = this.target; }
    };
  }
  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    const L = out[0], R = out[1] || out[0];
    if (!inp || inp.length === 0) { L.fill(0); if (R !== L) R.fill(0); return true; }
    const iL = inp[0], iR = inp[1] || inp[0];
    const g = this.graph;
    let target = this.target;
    if (g.limit < target) target = g.limit;
    const conv = this.conv, comp = this.comp;
    const active = g.active || this.old || conv.running || comp.running, lim = g.limiter;
    let pl = this.pl, pr = this.pr;
    const o = this.o, o2 = this.o2;
    for (let i = 0; i < L.length; i++) {
      o.l = iL[i]; o.r = iR[i];
      if (active) {
        o2.l = o.l; o2.r = o.r;
        run(g, o);
        if (this.old) {
          run(this.old, o2);
          const m = this.fade / FADE;
          o.l = o.l * (1 - m) + o2.l * m; o.r = o.r * (1 - m) + o2.r * m;
          if (--this.fade <= 0) this.old = null;
        }
        if (conv.running) conv.process(o);
        if (comp.running) comp.process(o);
      }
      if (this.gain !== target) {
        this.gain += (target - this.gain) * this.ramp;
        if (Math.abs(this.gain - target) < 1e-7) this.gain = target;
      }
      let l = o.l * this.gain, r = o.r * this.gain;
      if (lim) {
        if (this.lim < 1) { this.lim += (1 - this.lim) * this.limRel; if (this.lim > 0.999999) this.lim = 1; }   // never past the ceiling below
        const pk = Math.max(Math.abs(l), Math.abs(r));
        if (pk * this.lim > 0.891) this.lim = 0.891 / pk;
        l *= this.lim; r *= this.lim;
      }
      const al = Math.abs(l), ar = Math.abs(r);
      if (al > pl) pl = al;
      if (ar > pr) pr = ar;
      if (al >= 1) { this.clips++; l = l > 0 ? 0.99999994 : -1; }
      if (ar >= 1) { this.clips++; r = r > 0 ? 0.99999994 : -1; }
      L[i] = l; if (R !== L) R[i] = r;
    }
    this.pl = pl; this.pr = pr;
    this.meterFrames += L.length;
    if (this.meterFrames >= sampleRate / 10) { // 10 reports/s, including high-rate DACs
      this.port.postMessage({ l: this.pl, r: this.pr, clips: this.clips });
      this.pl = 0; this.pr = 0; this.meterFrames = 0;
    }
    return true;
  }
}
registerProcessor('miku-dsp', MikuDsp);
