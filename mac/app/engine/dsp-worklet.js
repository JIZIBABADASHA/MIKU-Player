'use strict';
/* MIKU DSP stage (AudioWorklet): parametric EQ, loudness, crossfeed, mono / width, swap, balance, invert, delay,
   smooth digital volume, limiter, metering.
   A straight port of the Windows build's Dsp.cs, processed in 64-bit floating point.
   An installed module's stage (De-Asspy's engine as WebAssembly, prodsp-wasm.js, loaded into this scope by engine.js)
   runs after the channel delay and before the volume, as on Windows and in the native core. */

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
// eqToStage: the module's stage runs the parametric EQ (a linear-phase FIR), so its bands are left out here
function buildGraph(cfg, rate, eqToStage, stageGainDb) {
  const g = { filters: [], cf: null, pre: 1, limit: 1, boost: 0, autoPreamp: false, gl: 1, gr: 1, inv: false, mono: false, width: 1, swap: false, limiter: false, dl: null, dr: null, il: 0, ir: 0, active: false,
    compare: !!(cfg && cfg.enabled && cfg.compare), measure: false };
  // compare: "hold to hear the original" (no effect, matched in loudness); measure: the DSP is on and the loudness of what
  // goes in and what comes out is followed, for that match
  if (!cfg || !cfg.enabled || cfg.compare) return g;
  g.measure = true;
  const bands = cfg.eqOn && !eqToStage ? (cfg.bands || []).filter(b => b.on && !isIdentity(b)) : [];
  // loudness: a low and a high shelf, up to +8 dB at 100 Hz and +4 dB at 10 kHz (same as Dsp.cs LoudnessBands)
  const ls = Math.min(100, Math.max(0, cfg.loudness ?? 50)) / 100;
  if (cfg.loudnessOn && ls > 0) bands.push({ type: 'LSC', fc: 100, gain: 8 * ls, q: 0.7 }, { type: 'HSC', fc: 10000, gain: 4 * ls, q: 0.7 });
  g.filters = bands.map(b => biquad(b, rate));
  let pre = cfg.eqOn ? (cfg.preampDb || 0) : 0;
  g.autoPreamp = !!cfg.autoPreamp;
  if ((cfg.eqOn || cfg.loudnessOn) && cfg.autoPreamp) {
    pre = 0;
    g.boost = Math.max(0, maxBoostDb(g.filters, rate));
  }
  // a width above 100% gains up to the width itself (a signal opposite in the two channels): counted in the clipping
  // protection too; 100% and below add nothing
  const wide = Math.min(200, Math.max(0, cfg.width ?? 100)) / 100;
  if (cfg.autoPreamp && !cfg.mono && wide > 1) g.boost += 20 * Math.log10(wide);
  if (cfg.autoPreamp) g.limit = g.boost > 0 ? Math.pow(10, -(g.boost + 0.1) / 20) : 1;
  stageLimit(g, stageGainDb);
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
  g.active = g.filters.length > 0 || !!g.cf || Math.abs(pre) > 1e-9 || bal !== 0 || g.inv || g.mono || Math.abs(g.width - 1) > 1e-9 || g.swap || nl > 0 || nr > 0;
  return g;
}
// K-weighted (ITU-R BS.1770) energy of a stereo signal, followed with a ~3 s time constant
function kMeter(rate) {
  return { s: biquad({ type: 'HS', fc: 1681.974450955533, gain: 3.999843853973347, q: 0.7071752369554196 }, rate),
    h: biquad({ type: 'HP', fc: 38.13547087602444, gain: 0, q: 0.5003270373238773 }, rate), a: 1 - Math.exp(-1 / (3 * rate)), e: 0 };
}
function kAdd(k, l, r) {
  for (const b of [k.s, k.h]) {
    const yl = b.b0 * l + b.z1l; b.z1l = b.b1 * l - b.a1 * yl + b.z2l; b.z2l = b.b2 * l - b.a2 * yl;
    const yr = b.b0 * r + b.z1r; b.z1r = b.b1 * r - b.a1 * yr + b.z2r; b.z2r = b.b2 * r - b.a2 * yr;
    l = yl; r = yr;
  }
  k.e += k.a * (l * l + r * r - k.e);
}
const MATCH_MAX = 15.848931924611133;   // ±24 dB
// clipping protection counts the stage's largest gain too (0 when it guards itself), as the native core does
function stageLimit(g, db) {
  if (!g.autoPreamp) return;
  const total = g.boost + (db > 0 ? db : 0);
  g.limit = total > 0 ? Math.pow(10, -(total + 0.1) / 20) : 1;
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
const LIMIT_AT = 0.8912509381337456; // −1 dBFS
class MikuDsp extends AudioWorkletProcessor {
  constructor() {
    super();
    this.graph = buildGraph(null, sampleRate); this.old = null; this.fade = 0;
    this.cfg = null;
    // the module's stage: made from its WebAssembly module, configured with each cfg ({ settings, hostEq, takesEq })
    this.st = null; this.stCfg = null; this.stErr = ''; this.stMax = 0; this.stReset = false; this.stRep = '';
    this.sl = new Float64Array(512); this.sr = new Float64Array(512);
    // the last track's tail (engine.js onEnded): the frames rendered since its end are counted here, against the stage's
    // own delay at that moment, and 'drained' goes back once it is out (a suspended context renders nothing, so a pause holds it)
    this.drainId = 0; this.drainFrames = 0; this.zero = new Float32Array(512);
    // a new setting waits for the running crossfade, then its delay lines fill with real audio before it fades in
    this.pending = null; this.next = null; this.warmup = 0;
    // loudness match for "hold to hear the original": K-weighted energy of what goes in (at the volume) and of what comes
    // out (after the volume, before the limiter) while the DSP plays; held, the original gets their ratio, ramped
    this.kin = kMeter(sampleRate); this.kout = kMeter(sampleRate); this.match = 1; this.matchTo = 1;
    this.gain = 1; this.target = 1;
    this.ramp = 1 - Math.exp(-1 / (0.025 * sampleRate)); this.rampFast = 1 - Math.exp(-1 / (0.005 * sampleRate));
    this.hold = 1; this.holdN = 0;   // the cap of the setting being faded out, for holdN more frames
    this.lim = 1; this.limRel = 1 - Math.exp(-1 / (0.06 * sampleRate));   // limiter: down at once, back up with ~60 ms
    this.pl = 0; this.pr = 0; this.clips = 0; this.meterFrames = 0;
    this.o = { l: 0, r: 0 }; this.o2 = { l: 0, r: 0 };
    this.port.onmessage = e => {
      const m = e.data;
      if (m.wasm) this.makeStage(m.wasm);
      if (m.kernelExpect && this.st) this.st.expect(m.kernelExpect);   // before configure: a stale kernel is dropped first
      if (m.cfg !== undefined) {
        this.cfg = m.cfg; this.stCfg = m.stage || null;
        if (!this.stCfg && this.st) { this.st.destroy(); this.st = null; this.stMax = 0; }
        this.configureStage();
        this.pending = this.makeGraph();
      }
      if (m.kernel && this.st) this.st.setKernel(m.kernel.id, m.kernel.blob, m.kernel.error);
      if (m.stageReset) this.stReset = true;
      if (m.drain !== undefined) { this.drainId = m.drain; this.drainFrames = 0; if (this.drainId) this.drainStep(0); }
      if (m.gain !== undefined) { this.target = Math.max(0, m.gain); if (m.instant) this.gain = this.target; }
    };
  }
  makeGraph() { return buildGraph(this.cfg, sampleRate, !!(this.st && this.stCfg && this.stCfg.takesEq), this.st ? this.stMax : 0); }
  makeStage(wasm) {
    if (this.st) { this.st.destroy(); this.st = null; }
    try { this.st = new globalThis.ProDspWasm(wasm, sampleRate, 512, { builder: true }); this.stErr = ''; }
    catch (e) { this.stErr = String(e && e.message || e); }
    if (this.st && this.stCfg) { this.configureStage(); this.pending = this.makeGraph(); }
  }
  configureStage() {
    const st = this.st;
    if (!st || !this.stCfg) return;
    const err = st.configure(this.stCfg.settings, this.stCfg.hostEq || []);
    this.stErr = err && err !== st.kernelError ? err : '';   // (the builder's error is read as it changes)
    st.bypass(!(this.cfg && this.cfg.enabled) || !!this.cfg.compare);   // DSP off or held for the original: the stage's input at the same delay
    this.stMax = st.maxGainDb;
  }
  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    const L = out[0], R = out[1] || out[0];
    const none = !inp || inp.length === 0;
    if (none && !this.st) { L.fill(0); if (R !== L) R.fill(0); if (this.drainId) this.drainStep(L.length); return true; }
    // Finish the live mix before switching to the most recent setting.
    if (!this.old && this.pending) {
      this.next = this.pending; this.pending = null;
      this.warmup = Math.max(this.next.dl?.length || 0, this.next.dr?.length || 0);
    }
    // Old and new mix during the fade, so the volume must suit both: a setting that needs more headroom waits for the
    // volume to come down to it first, and one that needs less keeps the old cap until the old sound is out (stage delay too)
    if (this.next && this.warmup === 0 && this.gain <= this.next.limit * 1.002) {
      this.hold = Math.min(this.holdN > 0 ? this.hold : 1, this.graph.limit);
      this.holdN = FADE + (this.st ? this.st.latency : 0);
      this.old = this.graph; this.graph = this.next; this.next = null; this.fade = FADE;
    }
    const iL = none ? this.zero : inp[0], iR = none ? this.zero : inp[1] || inp[0];   // (an ended source: silence into the stage)
    const g = this.graph;
    let target = this.target;
    const volume = target, measure = g.measure && (g.active || !!this.st);
    if (measure) { const k = this.kin; for (let i = 0; i < L.length; i++) kAdd(k, iL[i] * volume, iR[i] * volume); }
    else if (g.compare && this.kin.e > 1e-10) this.matchTo = Math.min(MATCH_MAX, Math.max(1 / MATCH_MAX, Math.sqrt(this.kout.e / this.kin.e)));
    const matchTo = g.compare ? this.matchTo : 1;
    let cap = g.limit;
    if (this.holdN > 0) cap = Math.min(cap, this.hold);
    if (this.next) cap = Math.min(cap, this.next.limit);
    if (cap < target) target = cap;
    const ramp = this.next && this.gain > target ? this.rampFast : this.ramp;   // (~5 ms down before a waiting setting)
    const active = g.active || this.old, lim = g.limiter;
    let pl = this.pl, pr = this.pr;
    const o = this.o, o2 = this.o2;
    // Fill a new delay line with real audio before fading it in.
    if (this.next) {
      for (let i = 0; i < L.length; i++) {
        o2.l = iL[i]; o2.r = iR[i]; run(this.next, o2);
      }
      this.warmup = Math.max(0, this.warmup - L.length);
    }
    // the module's stage: the graph first into a 64-bit buffer, the stage on it in place, then the volume and limiter
    const st = L.length <= 512 ? this.st : null;
    let srcL = iL, srcR = iR, act = active;
    if (st) {
      if (this.stReset) { this.stReset = false; st.reset(); }
      const sl = this.sl, sr = this.sr;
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
        }
        sl[i] = o.l; sr[i] = o.r;
      }
      st.process(sl, sr, L.length);
      srcL = sl; srcR = sr; act = false;
    }
    for (let i = 0; i < L.length; i++) {
      o.l = srcL[i]; o.r = srcR[i];
      if (act) {
        o2.l = o.l; o2.r = o.r;
        run(g, o);
        if (this.old) {
          run(this.old, o2);
          const m = this.fade / FADE;
          o.l = o.l * (1 - m) + o2.l * m; o.r = o.r * (1 - m) + o2.r * m;
          if (--this.fade <= 0) this.old = null;
        }
      }
      if (this.gain !== target) {
        this.gain += (target - this.gain) * ramp;
        if (Math.abs(this.gain - target) < 1e-7) this.gain = target;
      }
      let l = o.l * this.gain, r = o.r * this.gain;
      if (measure) kAdd(this.kout, l, r);
      if (this.match !== matchTo || matchTo !== 1) {
        this.match += (matchTo - this.match) * this.ramp;
        if (Math.abs(this.match - matchTo) < 1e-7) this.match = matchTo;
        l *= this.match; r *= this.match;
      }
      if (this.lim < 1) {
        this.lim += (1 - this.lim) * this.limRel;
        if (this.lim > 0.999999) this.lim = 1;
      }
      if (lim) {
        const pk = Math.max(Math.abs(l), Math.abs(r));
        if (pk * this.lim > LIMIT_AT) this.lim = LIMIT_AT / pk;
      }
      l *= this.lim; r *= this.lim;
      const al = Math.abs(l), ar = Math.abs(r);
      if (al > pl) pl = al;
      if (ar > pr) pr = ar;
      if (al >= 1) { this.clips++; l = l > 0 ? 0.99999994 : -1; }
      if (ar >= 1) { this.clips++; r = r > 0 ? 0.99999994 : -1; }
      L[i] = l; if (R !== L) R[i] = r;
    }
    this.pl = pl; this.pr = pr;
    if (this.holdN > 0) this.holdN = Math.max(0, this.holdN - L.length);
    if (this.drainId) this.drainStep(L.length);
    this.meterFrames += L.length;
    if (this.meterFrames >= sampleRate / 10) { // 10 reports/s, including high-rate DACs
      const lat = this.st ? this.st.latency : 0;
      this.port.postMessage({ l: this.pl, r: this.pr, clips: this.clips, lat });
      if (this.st || this.stErr) this.reportStage(lat);
      this.pl = 0; this.pr = 0; this.meterFrames = 0;
    }
    return true;
  }
}
// the tail is out once the stage's whole delay (read now, so a delay that just grew counts) plus 40 ms has been rendered
MikuDsp.prototype.drainStep = function (frames) {
  this.drainFrames += frames;
  if (this.drainFrames < (this.st ? this.st.latency : 0) + Math.round(0.04 * sampleRate)) return;
  this.port.postMessage({ drained: this.drainId });
  this.drainId = 0;
};
// the stage's state for its module's page (only when it changes): its delay, largest gain and why it failed
MikuDsp.prototype.reportStage = function (lat) {
  const st = this.st, mg = st ? st.maxGainDb : 0, error = this.stErr || (this.stCfg && this.stCfg.irError) || (st && st.kernelError) || '';
  if (st && mg !== this.stMax) {   // a kernel came in: its gain counts (in the settings still waiting too)
    this.stMax = mg;
    for (const g of [this.graph, this.next, this.pending]) if (g) stageLimit(g, mg);
  }
  const rep = lat + '|' + mg + '|' + error;
  if (rep === this.stRep) return;
  this.stRep = rep;
  this.port.postMessage({ stage: { latency: lat, maxGainDb: mg, error } });
};
registerProcessor('miku-dsp', MikuDsp);
