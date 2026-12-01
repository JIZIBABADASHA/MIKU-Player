'use strict';
/* ═════════════════════════════ DSP panel ═════════════════════════════ */
const BUILTIN_PRESETS = [
  { name: T('平直'), bands: [] },
  { name: T('低頻增強'), bands: [['LSC', 105, 4.5, 0.7], ['PK', 60, 1.5, 1.0]] },
  { name: T('溫暖'), bands: [['LSC', 150, 2.5, 0.7], ['HSC', 8000, -2.5, 0.7]] },
  { name: T('人聲清晰'), bands: [['PK', 250, -1.5, 1.0], ['PK', 2500, 2.0, 1.2], ['PK', 5000, 1.0, 1.5]] },
  { name: T('高頻柔和'), bands: [['PK', 6000, -2.0, 2.0], ['HSC', 10000, -2.5, 0.7]] },
  { name: T('V 型'), bands: [['LSC', 100, 4, 0.7], ['PK', 1000, -2, 0.8], ['HSC', 9000, 3.5, 0.7]] },
];
const CROSSFEED_PRESETS = [[T('預設'), 700, 4.5], ['Chu Moy', 700, 6.0], ['Jan Meier', 650, 9.5]];

/* RBJ biquad magnitude, mirrored from the engine for drawing */
function biquadMag(b, f, fs = 48000) {
  const fc = Math.min(Math.max(b.fc, 5), fs * 0.49), q = Math.max(b.q || 0.707, 0.05);
  const A = Math.pow(10, b.gain / 40), w = 2 * Math.PI * fc / fs, c = Math.cos(w), s = Math.sin(w), al = s / (2 * q), sq = 2 * Math.sqrt(A) * al;
  let b0, b1, b2, a0, a1, a2;
  switch ((b.type || 'PK').toUpperCase()) {
    case 'LSC': case 'LS':
      b0 = A * ((A + 1) - (A - 1) * c + sq); b1 = 2 * A * ((A - 1) - (A + 1) * c); b2 = A * ((A + 1) - (A - 1) * c - sq);
      a0 = (A + 1) + (A - 1) * c + sq; a1 = -2 * ((A - 1) + (A + 1) * c); a2 = (A + 1) + (A - 1) * c - sq; break;
    case 'HSC': case 'HS':
      b0 = A * ((A + 1) + (A - 1) * c + sq); b1 = -2 * A * ((A - 1) + (A + 1) * c); b2 = A * ((A + 1) + (A - 1) * c - sq);
      a0 = (A + 1) - (A - 1) * c + sq; a1 = 2 * ((A - 1) - (A + 1) * c); a2 = (A + 1) - (A - 1) * c - sq; break;
    case 'LP': b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
    case 'HP': b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
    default: b0 = 1 + al * A; b1 = -2 * c; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * c; a2 = 1 - al / A;
  }
  const W = 2 * Math.PI * f / fs, c1 = Math.cos(W), s1 = Math.sin(W), c2 = Math.cos(2 * W), s2 = Math.sin(2 * W);
  const nr = b0 + b1 * c1 + b2 * c2, ni = -(b1 * s1 + b2 * s2), dr = a0 + a1 * c1 + a2 * c2, di = -(a1 * s1 + a2 * s2);
  return Math.sqrt((nr * nr + ni * ni) / (dr * dr + di * di));
}
const isIdentity = b => !['LP', 'HP'].includes((b.type || '').toUpperCase()) && Math.abs(b.gain) < 1e-6;

/** Parses AutoEq / Equalizer APO "ParametricEQ.txt" text */
function parseParametric(text) {
  const bands = [];
  let preamp = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    let m = line.match(/^Preamp:\s*([-+\d.]+)\s*dB/i);
    if (m) { preamp = parseFloat(m[1]); continue; }
    m = line.match(/^Filter\s*\d*:\s*(ON|OFF)\s+([A-Z]+)(?:\s+\d+dB)?\s+Fc\s+([\d.]+)\s*Hz(?:\s+Gain\s+([-+\d.]+)\s*dB)?(?:\s+Q\s+([\d.]+))?/i);
    if (m) {
      let type = m[2].toUpperCase();
      if (type === 'LS' || type === 'LSC' || type === 'LSQ') type = 'LSC';
      else if (type === 'HS' || type === 'HSC' || type === 'HSQ') type = 'HSC';
      else if (type === 'LP' || type === 'LPQ') type = 'LP';
      else if (type === 'HP' || type === 'HPQ') type = 'HP';
      else type = 'PK';
      bands.push({ on: m[1].toUpperCase() === 'ON', type, fc: parseFloat(m[3]), gain: parseFloat(m[4] || '0'), q: parseFloat(m[5] || '0.707') });
    }
  }
  return { bands, preamp };
}
function toParametric(cfg) {
  const lines = [`Preamp: ${(cfg.preampDb || 0).toFixed(1)} dB`];
  cfg.bands.forEach((b, i) => lines.push(`Filter ${i + 1}: ${b.on ? 'ON' : 'OFF'} ${b.type} Fc ${Math.round(b.fc)} Hz Gain ${b.gain.toFixed(1)} dB Q ${b.q.toFixed(2)}`));
  return lines.join('\n');
}

const BAND_TYPES = [['PK', T('峰值')], ['LSC', T('低架')], ['HSC', T('高架')], ['LP', T('低通')], ['HP', T('高通')]];
const normType = t => { t = (t || 'PK').toUpperCase(); return t === 'LS' ? 'LSC' : t === 'HS' ? 'HSC' : t; };
/* 基礎: a graphic EQ, 15 sliders 2/3 octave apart (ISO), ±12 dB. Its bands are ordinary peaking bands, so the
 * engines, presets and 進階 see the same thing. */
const GEQ = [25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000], GEQ_Q = 2.15, GEQ_MAX = 12;
const geqBands = gains => GEQ.map((fc, i) => ({ on: true, type: 'PK', fc, gain: gains[i] || 0, q: GEQ_Q }));
const isGraphic = bands => bands.length === GEQ.length && bands.every((b, i) => normType(b.type) === 'PK' && Math.abs(b.fc / GEQ[i] - 1) < 0.01 && Math.abs(b.q - GEQ_Q) < 0.01);
const curveDb = (bands, f) => { let m = 1; for (const b of bands) if (b.on !== false) m *= biquadMag(b, f); return 20 * Math.log10(m); };
/** The 15 slider positions that come closest to a curve (the bands overlap, so a few rounds of correction). */
function geqFit(bands) {
  const target = GEQ.map(f => Math.max(-GEQ_MAX, Math.min(GEQ_MAX, curveDb(bands, f))));
  let g = target.slice();
  for (let k = 0; k < 6; k++) {
    const now = geqBands(g);
    g = g.map((x, i) => Math.max(-GEQ_MAX, Math.min(GEQ_MAX, x + 0.8 * (target[i] - curveDb(now, GEQ[i])))));
  }
  return g.map(x => Math.round(x * 2) / 2 || 0);
}
const F_MIN = 10, F_MAX = 22000;
const fToPos = f => Math.round(Math.log(Math.min(F_MAX, Math.max(F_MIN, f)) / F_MIN) / Math.log(F_MAX / F_MIN) * 1000);
const posToF = p => Math.round(F_MIN * Math.pow(F_MAX / F_MIN, p / 1000));
const fmtHz = f => f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 1 : 2).replace(/\.?0+$/, '') + ' kHz' : Math.round(f) + ' Hz';

/** The number in a typed or shown value ("−3.5 dB", "1.2k", "2k Hz": 2000), or null. */
const parseNum = s => {
  const m = String(s).replace(/[−–]/g, '-').replace(/[０-９．]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).match(/([+-]?\d*\.?\d+)\s*(k)?/i);
  return m ? +m[1] * (m[2] ? 1000 : 1) : null;
};
/**
 * A value label that takes a typed number: a click (or `open()`) puts a box over it; Enter or clicking away takes the
 * number, Esc keeps the old value. take(n) gets the number; the label shows its old text until take draws the new one.
 */
function typeIn(label, take, { tab = true } = {}) {
  label.classList.add('typein');
  label.title = T('點一下輸入數值');
  if (tab) label.tabIndex = 0;
  const open = e => {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    if (label.querySelector('input')) return;
    const n = parseNum(label.textContent);
    const x = h('input', { class: 'typein-box num', type: 'text', inputmode: 'decimal', spellcheck: false, value: n == null ? '' : String(+n.toFixed(2)) });
    let gone = false;
    const end = ok => {
      if (gone) return; gone = true;
      const v = parseNum(x.value);
      x.remove(); label.classList.remove('typing');
      if (ok && v != null && isFinite(v)) take(v);
    };
    x.onkeydown = ev => {
      ev.stopPropagation();   // not the player's keys (space, Esc closing the panel)
      if (ev.key === 'Enter') { ev.preventDefault(); end(true); } else if (ev.key === 'Escape') { ev.preventDefault(); end(false); label.focus({ preventScroll: true }); }
    };
    x.onblur = () => end(true);
    x.onpointerdown = ev => ev.stopPropagation();
    label.classList.add('typing'); label.append(x);
    x.focus({ preventScroll: true }); x.select();
  };
  label.onclick = open;
  if (tab) label.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') open(e); };
  return open;
}
/** A slider's value for a typed number: the number itself when the slider shows its own value, else the position whose
 * shown value comes closest (a slider showing words only: the number as a position). On the slider's steps, in range. */
function typedPos(n, min, max, step, fmt) {
  const dec = (String(step).split('.')[1] || '').length, onStep = v => +(Math.round((Math.max(min, Math.min(max, v)) - min) / step) * step + min).toFixed(dec);
  // (a point shown as a word, e.g. 原始 at 100%, says nothing either way)
  const pts = [min, max, (min + max) / 2, min + (max - min) / 4].map(x => [x, parseNum(fmt(x))]).filter(([, p]) => p != null);
  const same = pts.length >= 2 && pts.every(([x, p]) => Math.abs(p - x) <= step + 1e-9);
  if (same) return onStep(n);
  let best = null, bd = Infinity;
  const k = Math.max(1, Math.ceil((max - min) / step / 4000));
  for (let v = min; v <= max + 1e-9; v += step * k) { const p = parseNum(fmt(v)); if (p != null && Math.abs(p - n) < bd) { bd = Math.abs(p - n); best = v; } }
  return onStep(best == null ? n : best);
}

/* The panel, top to bottom: what DSP is doing now (one line, and the master switch beside the title), a switch for each
 * effect, then a card per effect: EQ (presets, the curve, one band at a time or every band as a list, preamp), the
 * channel tools (balance, mono, polarity) and Crossfeed (its settings only while it is on). Turning any effect on turns
 * DSP on, so a switch never looks on while nothing happens. Built again only when something is switched; sliders and
 * dragging touch just their own numbers and the curve. */
const Dsp = {
  sel: 0,
  list: false,
  get cfg() { return App.settings.dsp; },
  send: null,

  push() {
    if (!this.send) this.send = throttle(() => Host.call('dsp', this.cfg), 60);
    this.send();
    $('#dsp-master').classList.toggle('on', !!this.cfg.enabled);
  },
  /** A change that redraws the panel. `on`: the change turns an effect on, so DSP itself is turned on too. */
  set(fn, on) { fn(this.cfg); if (on) this.cfg.enabled = true; this.push(); this.render(); },
  edited() { this.cfg.presetName = ''; this.push(); this.graphSoon(); this.markPreset(); },

  /** The panel's version for modules: 2 = cards take { key, summary, idle }, active() may give { key, text }, ui.head;
   *  3 = a module may draw the EQ card's 進階 view (dspPanel eq(ui)) instead of its own EQ cards. */
  v: 3,
  /** The cards unfolded (by key), kept between visits. */
  open: new Set((() => { try { return JSON.parse(localStorage.getItem('miku.dsp.open') || '[]'); } catch { return []; } })()),
  setOpen(key, on) {
    if (on !== this.open.has(key)) this.moved = { key, on };   // the next drawing plays it unfolding / folding
    if (on) this.open.add(key); else this.open.delete(key);
    try { localStorage.setItem('miku.dsp.open', JSON.stringify([...this.open])); } catch { }
  },
  toggleOpen(key) { this.setOpen(key, !this.open.has(key)); this.render(); },
  /** The EQ card's view: 'basic' (15 sliders) or 'adv' (every band), kept between visits. */
  /** 放大: the panel over the whole window (remembered); the button beside the master switch, Esc or the button: back. */
  get full() { try { return localStorage.getItem('miku.dsp.full') === '1'; } catch { return false; } },
  setFull(on) {
    try { localStorage.setItem('miku.dsp.full', on ? '1' : '0'); } catch { }
    this.render();
    return true;
  },
  fullBtn() {
    const on = this.full, b = $('#dsp-full');
    $('#dsp').classList.toggle('full', on);
    if (!b) return;
    b.title = on ? T('縮小（Esc）') : T('放大');
    b.firstElementChild.firstElementChild.setAttribute('href', on ? '#i-shrink' : '#i-expand');
    b.onclick = () => this.setFull(!this.full);
  },
  eqView() { try { return localStorage.getItem('miku.dsp.eqView') === 'adv' ? 'adv' : 'basic'; } catch { return 'basic'; } },
  setEqView(v) { try { localStorage.setItem('miku.dsp.eqView', v); } catch { } this.eqUndo = null; },
  /** Modules that keep EQ bands of their own (dspPanel eqState / eqApply): one EQ, so presets and 全部歸零 carry them. */
  eqExts() { return Object.entries(MikuExt.dsp).filter(([, m]) => typeof m.eqState === 'function' && typeof m.eqApply === 'function'); },
  extState(id, m) { try { return m.eqState(this.cfg); } catch (e) { console.error('[ext] dsp eqState', id, e); return null; } },
  extApply(id, m, st) { try { m.eqApply(st == null ? null : JSON.parse(JSON.stringify(st)), this.cfg); } catch (e) { console.error('[ext] dsp eqApply', id, e); } },
  /** Everything 全部歸零 / the sliders replace, for 復原: MIKU's bands, preamp and the modules' parts. */
  eqSnap(text) {
    const c = this.cfg, ext = {};
    for (const [id, m] of this.eqExts()) ext[id] = this.extState(id, m);
    return { text, bands: JSON.parse(JSON.stringify(c.bands)), presetName: c.presetName || '', preampDb: c.preampDb, ext };
  },
  undoRow() {
    const u = this.eqUndo;
    if (!u) return null;
    return h('div', { class: 'dsp-row geq-note' }, h('span', { class: 'dsp-hint grow', style: { margin: 0 } }, u.text),
      h('button', { class: 'btn small ghost', onclick: () => this.set(c => {
        c.bands = u.bands; c.presetName = u.presetName; c.preampDb = u.preampDb; this.eqUndo = null;
        for (const [id, m] of this.eqExts()) if (id in u.ext) this.extApply(id, m, u.ext[id]);
      }) }, T('復原')));
  },
  /** This computer drew the entrance too slowly once (no GPU, a weak CPU): the panel keeps still from then on. */
  lowMotion() {
    try { if (localStorage.getItem('miku.dsp.still') === '1') return true; } catch { }
    // drawn without a GPU (turned off, or a software renderer): every frame of motion re-blurs the drawer's glass on the
    // CPU, so it stays still from the start. Asked once (a WebGL context, let go at once).
    if (this.softGpu == null) {
      this.softGpu = false;
      try {
        const gl = document.createElement('canvas').getContext('webgl');
        if (!gl) this.softGpu = true;
        else {
          const ext = gl.getExtension('WEBGL_debug_renderer_info'), name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
          this.softGpu = /swiftshader|llvmpipe|software|basic render/i.test(name);
          const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
        }
      } catch { }
    }
    return this.softGpu;
  },
  watchFrames() {
    if (this.watching) return;
    this.watching = true;
    let last = 0, n = 0, slow = 0;
    const end = performance.now() + 1200;
    const tick = t => {
      if (last) { n++; if (t - last > 34) slow++; }   // two frames or more missed at 60 Hz
      last = t;
      if (t < end && !document.hidden) requestAnimationFrame(tick);
      else { this.watching = false; if (n > 5 && slow >= 4) try { localStorage.setItem('miku.dsp.still', '1'); } catch { } }
    };
    requestAnimationFrame(tick);
  },
  /** A step of the processing order: its card unfolded and brought into view. */
  jump(key) {
    this.setOpen(key, true); this.render();
    const el = [...$('#dsp-body').querySelectorAll('.dsp-card')].find(x => x.dataset.key === key);
    if (el) { el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 900); }
  },

  /** The channel tools that change the sound now, by name. */
  chItems() {
    const c = this.cfg, r = [];
    if (c.mono) r.push(T('單聲道'));
    else if (Math.abs((c.width ?? 100) - 100) > 0.5) r.push(T`寬度 ${Math.round(c.width)}%`);
    if (c.swap) r.push(T('左右互換'));
    if (Math.abs(c.balance || 0) >= 0.005) r.push(T('平衡'));
    if (c.invert) r.push(T('極性反轉'));
    if ((c.delayL || 0) > 0.01 || (c.delayR || 0) > 0.01) r.push(T('聲道延遲'));
    return r;
  },
  /** What changes the sound now, in the order the engine runs it (Dsp.cs DspGraph.Process, then a module's stage, the
   * volume with the clipping protection, the limiter): [{ text, key }], key = the card a step opens. */
  /** The playback core's name when it does not play this effect (a card's key; 'stage': a module's DSP stage), else ''.
   * A core lists what it plays (AudioCoreInfo.Dsp); one that does not say plays EQ, preamp and Crossfeed only. */
  lacks(key) {
    const id = App.settings.audioCore || 'miku';
    if (id === 'miku') return '';
    const c = (App.cores || []).find(x => x.id === id);
    const has = c && Array.isArray(c.dsp) ? c.dsp : ['eq', 'preamp', 'cf'];
    return has.includes(key) ? '' : (c && c.name) || id;
  },
  chain() {
    const c = this.cfg, r = [], daphne = (App.settings.audioCore || 'miku') === 'daphne';
    const bands = c.eqOn ? c.bands.filter(b => b.on && !isIdentity(b)) : [];
    const boost = eqMaxDb(c), pre = c.preampDb || 0;
    // Daphne never lets its EQ clip: a manual preamp above its automatic one is lowered to it (stages.cpp make_peq_params)
    const forced = daphne && c.eqOn && !c.autoPreamp && boost >= 0.05 && pre > -boost;
    if (c.eqOn && !c.autoPreamp && !forced && Math.abs(pre) >= 0.05) r.push({ key: 'preamp', text: T`前級 ${pre.toFixed(1)} dB` });
    if (bands.length) r.push({ key: 'eq', text: (c.presetName ? 'EQ · ' + c.presetName : T`EQ ${bands.length} 段`) + (boost >= 0.05 ? T`（最大 +${boost.toFixed(1)} dB）` : '') });
    if (c.loudnessOn && (c.loudness ?? 50) > 0) r.push({ key: 'loud', text: T('響度補償') });
    if (c.crossfeed && c.crossfeed.on) r.push({ key: 'cf', text: 'Crossfeed' });
    for (const t of this.chItems()) r.push({ key: 'ch', text: t });
    // a module's stage (MikuExt dspPanel): names, or (Dsp.v 2) { text, key }
    if (!this.lacks('stage')) for (const [id, m] of Object.entries(MikuExt.dsp)) if (m.active) try { for (const x of m.active() || []) r.push(typeof x === 'string' ? { text: x } : x); } catch (e) { console.error('[ext] dsp', id, e); }
    // the clipping protection works on the volume: only when the volume leaves too little room (autoPreampText)
    const st = App.state, vol = st.volumeMode === 'digital' && !st.muted ? (st.volumeDb ?? 0) : 0;
    const cut = forced ? boost : c.autoPreamp && (c.eqOn || c.loudnessOn) && boost >= 0.05 ? boost + 0.1 + vol : 0;
    if (cut >= 0.05) r.push({ key: 'preamp', text: T`防削波 −${cut.toFixed(1)} dB` });
    if (vol <= -0.05) r.push({ text: T`音量 ${vol.toFixed(1)} dB` });
    if (c.limiter) r.push({ key: 'lim', text: T('限制器') });
    // what the playback core does not play is not in the order (its card says so)
    return r.filter(x => !x.key || !this.lacks(x.key));
  },

  /** enter: the drawer was just opened (the cards come up from below, the processing order lights up step by step). */
  render(enter) {
    const cfg = this.cfg, body = $('#dsp-body');
    clearTimeout(this.enterT);
    // motion: none with 輕量化's 「關閉頁面與操作動畫」 or the system's reduced motion, and none on a computer that could not
    // keep up with the entrance (measured on it, remembered): there the panel just appears
    const still = this.lowMotion() || document.documentElement.classList.contains('lite-page') || matchMedia('(prefers-reduced-motion: reduce)').matches;
    body.classList.toggle('dsp-still', still);
    body.classList.toggle('dsp-enter', !!enter && !still);
    if (enter && !still) { this.enterT = setTimeout(() => body.classList.remove('dsp-enter'), 1600); this.watchFrames(); }
    let ci = 0;   // the cards' order, for the entrance's stagger (only the first ones come up: the rest are below the fold)
    const vi = (el, i) => { el.style.setProperty('--i', i); if (i < 9) el.classList.add('dsp-in'); return el; };
    if (!cfg.crossfeed) cfg.crossfeed = { on: false, fc: 700, feed: 4.5 };
    if (!cfg.bands) cfg.bands = defaultBands();
    const top = body.scrollTop;
    const master = $('#dsp-master');
    master.classList.toggle('on', !!cfg.enabled);
    master.title = cfg.enabled ? T('關閉 DSP') : T('啟用 DSP');
    master.onclick = () => this.set(c => { c.enabled = !c.enabled; });
    this.fullBtn();
    body.textContent = '';

    /* ── what is changing the sound now, in the order it is processed (a step opens its card) ── */
    const dop = App.state.signal && App.state.signal.dop, live = !!cfg.enabled && !dop;
    let ml = $('#dsp-master-l');
    if (!ml) { ml = h('span', { id: 'dsp-master-l', class: 'dsp-master-l' }); master.before(ml); }
    setText(ml, T('總開關'));
    body.append(h('div', { class: 'dsp-lead' }, T('總開關關閉時，下面所有效果都不作用（各自的開關狀態會保留）。')));
    const chain = live ? this.chain() : [];
    const st = h('div', { class: 'dsp-status' + (live ? ' on' : '') });
    if (dop) st.append(h('b', null, T('DSP 不作用')), h('span', null, T('目前以 DoP 輸出原生 DSD，DSP 不會作用在這首曲目。')));
    else if (!cfg.enabled) st.append(h('b', null, T('DSP 已關閉')), h('span', null, T('聲音不經處理，原樣送出。')),
      h('button', { class: 'btn small primary', onclick: () => this.set(c => { c.enabled = true; }) }, T('開啟')));
    else if (!chain.length) st.append(h('b', null, T('DSP 已開啟')), h('span', null, T('目前沒有任何效果在作用，聲音和原本一樣。')));
    else st.append(h('span', { class: 'dsp-flow-t' }, T('現在真的在改變聲音的（依處理順序，點一下跳到該項）')));
    // hold to hear the sound without DSP at the processed sound's loudness (compare: never saved; the engine fades between
    // the two, so no click); released, or the pointer lost: back
    if (live) {
      const ab = h('button', { class: 'btn small dsp-ab', title: T('按住時暫時關掉所有效果，放開就回來') }, T('按住聽原音'));
      let held = false;
      const down = e => { e.preventDefault(); if (held) return; held = true; ab.classList.add('on'); st.classList.add('ab'); Host.call('dsp', { ...this.cfg, compare: true }); };
      const up = () => { if (!held) return; held = false; ab.classList.remove('on'); st.classList.remove('ab'); Host.call('dsp', this.cfg); };
      ab.onpointerdown = e => { ab.setPointerCapture(e.pointerId); down(e); };
      ab.onpointerup = ab.onpointercancel = ab.onlostpointercapture = up;
      ab.onkeydown = e => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) down(e); };
      ab.onkeyup = e => { if (e.key === ' ' || e.key === 'Enter') up(); };
      ab.onblur = up;
      st.append(ab);
    }
    if (chain.length) {
      const flow = h('div', { class: 'dsp-flow' });
      chain.forEach((x, i) => {
        if (i) flow.append(vi(h('span', { class: 'dsp-arrow', 'aria-hidden': 'true' }, '→'), i));
        flow.append(vi(x.key ? h('button', { class: 'dsp-step', onclick: () => this.jump(x.key) }, x.text) : h('span', { class: 'dsp-step' }, x.text), i));
      });
      st.append(flow);
    }
    body.append(st);

    /**
     * A card: its name, what it is doing (作用中 / 沒有作用 and why / 關閉), its switch. Folded it shows one line of what
     * it does; a click on its head unfolds the controls (remembered). The last of `kids` may be { key, summary, idle }
     * (Dsp.v ≥ 2): idle = why an effect that is on changes nothing.
     */
    let inMod = false;   // a module's group being drawn (its cards play in its stage)
    const card = (on, title, sw, ...kids) => {
      let o = {};
      kids = kids.filter(k => { if (k && typeof k === 'object' && !(k instanceof Node)) { o = k; return false; } return k != null && k !== false; });
      const swOn = sw ? sw.classList.contains('on') : null;
      const key = o.key || (typeof title === 'string' ? title : title.textContent.trim());
      // a module's card (drawn in its group): the core has to play the module's stage
      const lack = this.lacks(inMod ? 'stage' : key);
      const state = swOn === false ? 'off' : !live ? 'paused' : lack ? 'unsup' : o.idle ? 'idle' : on ? 'on' : 'none';
      const isOpen = this.open.has(key);
      const badge = h('span', { class: 'dsp-badge' }, { off: T('關閉', 'off'), paused: T('總開關已關'), idle: T('沒有作用'), on: T('作用中'), none: T('沒有改變'), unsup: T('不支援') }[state]);
      const head = h('h3', null, title, badge, h('span', { class: 'grow' }), h('span', { class: 'dsp-chev', 'aria-hidden': 'true' }), sw);
      head.onclick = e => { if (!e.target.closest('.switch, button, a, select, input, label')) this.toggleOpen(key); };
      // turned on: unfolded, to set it
      // a card unfolded or folded just now, or switched on just now, plays it (once)
      const mv = this.moved && this.moved.key === key ? (this.moved.on ? ' unfold' : ' fold') : '';
      const el = h('section', { class: `dsp-card s-${state}` + (swOn === false || state === 'paused' || state === 'unsup' ? ' off' : '') + (isOpen ? ' open' : '') + mv + (this.lit === key ? ' lit' : ''),
        'data-key': key }, head);
      vi(el, ci++);
      // switched on: unfolded, to set it, and lit up once; switched off: folded away (capture: before the switch's own
      // handler draws the panel again)
      if (sw && swOn === false) el.addEventListener('click', e => { if (e.target === sw) { this.setOpen(key, true); this.lit = key; } }, true);
      if (sw && swOn === true) el.addEventListener('click', e => { if (e.target === sw) this.setOpen(key, false); }, true);
      if (state === 'idle') el.append(h('div', { class: 'dsp-why' }, o.idle));
      if (state === 'unsup') el.append(h('div', { class: 'dsp-why' }, T`目前的播放方案「${lack}」不支援這項，開著也不會作用。要用它請到「設定 › 音訊」換成 FFmpeg 播放方案。`));
      if (isOpen) el.append(...kids);
      else if (state !== 'off') el.append(h('button', { class: 'dsp-sum', onclick: () => this.toggleOpen(key) }, o.summary ? o.summary + ' ' : '', h('span', { class: 'dsp-more' }, T('（展開編輯 ▾）'))));
      return el;
    };
    const sw = (on, toggle, title) => h('span', { class: 'switch' + (on ? ' on' : ''), title, onclick: () => this.set(toggle, !on) });
    // a module's sliders and switches call its own set (it sends its own settings); let go / switched, the panel is drawn again
    // the value can be typed (a click on it); opt.typed: the slider position for a typed number, when it shows another
    // unit (a frequency on a log slider)
    const modSlide = (label, min, max, step, val, fmt, set, title, opt) => {
      const r = h('input', { class: 'range', type: 'range', min, max, step, value: val });
      const v = h('span', { class: 'v num' }, fmt(val));
      r.oninput = () => { set(+r.value); v.textContent = fmt(+r.value); };
      r.onchange = () => this.render();
      typeIn(v, n => { set(opt && opt.typed ? Math.max(min, Math.min(max, opt.typed(n))) : typedPos(n, min, max, step, fmt)); this.render(); });
      return h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl', title }, label), r, v);
    };
    const modSw = (on, toggle, title) => h('span', { class: 'switch' + (on ? ' on' : ''), title, onclick: () => { toggle(!on); this.render(); } });
    const group = (label, ...kids) => vi(h('div', { class: 'dsp-group' }, vi(h('div', { class: 'dsp-group-h' }, h('span', { class: 'dsp-group-n' }, label)), ci++), ...kids), ci - 1);
    const mikuCards = [];

    /* ── EQ: one card, two views of the same bands. 基礎: 15 sliders. 進階: every band, in a module's editor when one
     * offers it (De-Asspy: channels, more filter types, solo, A/B, linear phase), else MIKU's own curve. ── */
    // 進階 comes with 設定 → 音訊 → 進階 DSP (De-Asspy); off, the card is the 15 sliders
    const advOk = !!App.settings.advancedDsp, view = advOk ? this.eqView() : 'basic';
    const eqMod = Object.entries(MikuExt.dsp).find(([, m]) => typeof m.eq === 'function');
    const allPresets = [...BUILTIN_PRESETS.map(p => ({ name: p.name, builtin: true, preampDb: 0, bands: p.bands.map(([type, fc, gain, q]) => ({ on: true, type, fc, gain, q })) })), ...(App.settings.presets || [])];
    const chips = h('div', { class: 'chips dsp-presets' });
    allPresets.forEach(p => chips.append(h('button', { class: 'chip', 'data-name': p.name, onclick: () => this.set(c => {
      // 基礎 keeps its sliders: the preset's curve as slider positions
      c.bands = view === 'basic' ? geqBands(geqFit(p.bands)) : p.bands.map(b => ({ ...b }));
      if (!c.bands.length) c.bands = defaultBands();
      c.presetName = p.name;
      if (p.preampDb) c.preampDb = p.preampDb;
      c.eqOn = true; this.sel = 0; this.eqUndo = null;
      // a module's bands saved with the preset (a preset without them: none; its other choices stay as they are)
      for (const [id, m] of this.eqExts()) this.extApply(id, m, p.ext && p.ext[id]);
    }, true) }, (p.builtin ? '' : '★ ') + p.name)));
    chips.append(h('button', { class: 'chip dsp-custom', disabled: true }, T('自訂')));
    this.chips = chips;
    this.clip = h('div', { class: 'dsp-clip' });
    this.graph = null;

    const viewSeg = seg([['basic', T('基礎')], ['adv', T('進階')]], view, v => {
      if (v === 'adv' && !advOk) { toast(T('先到「設定 → 音訊」打開「進階 DSP」，就能用進階 EQ')); return this.render(); }
      this.setEqView(v); this.render();
    });
    if (!advOk) { const b = viewSeg.lastChild; b.classList.add('locked'); b.setAttribute('aria-disabled', 'true'); b.title = T('先到「設定 → 音訊」打開「進階 DSP」，就能用進階 EQ'); }
    const eqKids = [h('div', { class: 'dsp-row dsp-eqview' }, viewSeg,
      h('span', { class: 'muted dsp-eqview-t' }, view === 'basic' ? T('15 段推桿，上下推就好') : eqMod ? T('每一段都能細調：類型、聲道、斜率、單獨聽、A/B') : T('每一段的類型、頻率、增益、Q'))), chips];
    const actions = (...extra) => h('div', { class: 'dsp-row dsp-actions' },
      h('button', { class: 'btn small', html: icon('check') + T('儲存預設'), onclick: () => this.savePreset() }), ...extra,
      h('span', { class: 'grow' }),
      h('button', { class: 'btn small ghost', onclick: () => {
        // the whole EQ: MIKU's bands and the modules' bands (進階), with a way back
        this.eqUndo = this.eqSnap(view === 'basic' ? T('已全部歸零。') : T('已重設。'));
        this.set(c => {
          c.bands = view === 'basic' ? geqBands([]) : defaultBands(); c.presetName = ''; c.preampDb = 0; this.sel = 0;
          for (const [id, m] of this.eqExts()) this.extApply(id, m, null);
        });
      } }, view === 'basic' ? T('全部歸零') : T('重設')));
    const io = () => h('button', { class: 'btn small ghost', html: icon('import') + T('匯入 / 匯出文字'), title: T('Equalizer APO / AutoEq 格式'), onclick: () => this.importText() });
    let modEq = null;
    if (view === 'adv' && eqMod) try { modEq = eqMod[1].eq({ v: this.v, T, cfg, push: () => this.push(), edited: () => this.edited(), render: () => this.render(), sw: modSw, slide: modSlide, live }); } catch (e) { console.error('[ext] dsp eq', eqMod[0], e); }
    if (view === 'basic') eqKids.push(this.graphicEq(), this.clip, actions());
    else if (modEq) eqKids.push(modEq, this.clip, actions(io()), ...[this.undoRow()].filter(Boolean));
    else {
      const graph = h('div', { class: 'eq-graph' }, h('canvas'));
      graph.ondblclick = e => {
        if (e.target !== graph && e.target.tagName !== 'CANVAS') return;
        const r = graph.getBoundingClientRect(), W = r.width, H = r.height;
        const fc = Math.round(20 * Math.pow(1000, (e.clientX - r.left) / W));
        const gain = Math.round(Math.max(-15, Math.min(15, (H / 2 - (e.clientY - r.top)) / (H / 2 - 14) * 15)) * 10) / 10;
        this.set(c => { c.bands.push({ on: true, type: 'PK', fc, gain, q: 1 }); c.presetName = ''; c.eqOn = true; this.sel = c.bands.length - 1; }, true);
      };
      this.graph = graph;
      eqKids.push(graph, h('div', { class: 'dsp-hint' }, T('拖曳圓點調整頻率與增益，滾輪調 Q，在曲線空白處點兩下新增頻段。')), this.clip);
      eqKids.push(h('div', { class: 'dsp-row dsp-bandbar' },
        h('span', { class: 'dsp-lbl' }, T('頻段')),
        seg([['one', T('逐一調整')], ['list', T('全部列出')]], this.list ? 'list' : 'one', v => { this.list = v === 'list'; this.render(); }),
        h('span', { class: 'grow' }),
        h('button', { class: 'btn small', html: icon('plus') + T('新增頻段'), onclick: () => this.set(c => { c.bands.push({ on: true, type: 'PK', fc: 1000, gain: 0, q: 1 }); c.presetName = ''; c.eqOn = true; this.sel = c.bands.length - 1; }, true) })));
      if (!cfg.bands.length) eqKids.push(h('div', { class: 'dsp-hint' }, T('沒有頻段。按「新增頻段」或選一個預設。')));
      else if (this.list) eqKids.push(this.bandTable());
      else eqKids.push(this.bandEditor());
      eqKids.push(actions(io()), ...[this.undoRow()].filter(Boolean));
    }
    const eqBands = cfg.bands.filter(b => b.on && !isIdentity(b));
    const bandTxt = b => ['LP', 'HP'].includes(normType(b.type)) ? `${normType(b.type)} ${fmtHz(b.fc)}` : `${fmtHz(b.fc)} ${b.gain > 0 ? '+' : ''}${+(+b.gain).toFixed(1)} dB`;
    const eqSum = (cfg.presetName ? cfg.presetName + ' · ' : '') + (isGraphic(cfg.bands) ? T('15 段推桿') : eqBands.slice(0, 4).map(bandTxt).join(' · ') + (eqBands.length > 4 ? ' …' : ''));
    mikuCards.push(card(live && cfg.eqOn && eqBands.length > 0, T('參數等化器'), sw(!!cfg.eqOn, c => { c.eqOn = !c.eqOn; }, T('啟用 EQ')), ...eqKids,
      { key: 'eq', summary: eqSum, idle: cfg.eqOn && !eqBands.length ? T('所有頻段都是 0 dB，聲音和原本一樣。') : '' }));

    /* ── preamp: automatic (lowers the volume ceiling as needed) or a fixed value ── */
    const boost = eqMaxDb(cfg), daphne = (App.settings.audioCore || 'miku') === 'daphne', pre = cfg.preampDb || 0;
    const preamp = h('input', { class: 'range', type: 'range', min: -24, max: 6, step: 0.1, value: pre, disabled: cfg.autoPreamp });
    const preampVal = h('span', { class: 'v num' }, cfg.autoPreamp ? autoPreampText(cfg) : `${pre.toFixed(1)} dB`);
    preamp.oninput = () => { cfg.preampDb = +preamp.value; preampVal.textContent = `${cfg.preampDb.toFixed(1)} dB`; this.push(); this.graphSoon(); };
    preamp.onchange = () => this.render();
    this.preampVal = preampVal;
    let preIdle = '';
    if (cfg.autoPreamp ? !cfg.eqOn && !cfg.loudnessOn : !cfg.eqOn) preIdle = T('等化器關著，前級增益不作用。');
    else if (cfg.autoPreamp) { if (boost < 0.05) preIdle = T('EQ 沒有提升任何頻率，不需要降音量。'); }
    else if (daphne && boost >= 0.05 && pre > -boost) preIdle = T`Daphne 核心一定防削波，實際仍會降 −${boost.toFixed(1)} dB；手動只能設得更低。`;
    else if (Math.abs(pre) < 0.05) preIdle = boost >= 0.05 ? T`最大增益 +${boost.toFixed(1)} dB，可能削波；建議設 −${boost.toFixed(1)} dB 或改用自動。` : T('0 dB，不改變音量。');
    mikuCards.push(card(!preIdle, cfg.autoPreamp ? T('前級增益：自動防削波') : T`前級增益：手動 ${pre.toFixed(1)} dB`, null,
      h('div', { class: 'dsp-row dsp-preamp' },
        seg([['auto', T('自動防削波')], ['man', T('手動')]], cfg.autoPreamp ? 'auto' : 'man', v => this.set(c => { c.autoPreamp = v === 'auto'; })),
        preamp, preampVal),
      h('div', { class: 'dsp-hint' }, T('EQ 提升的頻率可能讓聲音超過最大音量（削波）。自動：只在音量不夠空間時才壓低；手動：固定降低。')),
      { key: 'preamp', summary: cfg.autoPreamp ? autoPreampText(cfg) : `${pre.toFixed(1)} dB`, idle: preIdle }));

    /** label | slider | value; a change redraws the panel when the slider is let go (the summary line follows). */
    const slide = (label, min, max, step, val, fmt, set, title) => {
      const r = h('input', { class: 'range', type: 'range', min, max, step, value: val });
      const v = h('span', { class: 'v num' }, fmt(val));
      r.oninput = () => { set(+r.value); v.textContent = fmt(+r.value); this.push(); };
      r.onchange = () => this.render();
      typeIn(v, n => { set(typedPos(n, min, max, step, fmt)); this.push(); this.render(); });
      return h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl', title }, label), r, v);
    };

    /* ── loudness ── */
    const loud = cfg.loudness ?? 50;
    const loudKids = [h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('小聲聽的時候，人耳對低音和高音比較不敏感。打開後補一點回來，聲音比較飽滿；音量越小可以調越強。'))];
    if (cfg.loudnessOn) loudKids.push(slide(T('強度'), 0, 100, 1, loud, v => `${Math.round(v)}%`, v => cfg.loudness = v, T('100% = 低音 +8 dB、高音 +4 dB')));
    mikuCards.push(card(live && cfg.loudnessOn && loud > 0, T('響度補償'), sw(!!cfg.loudnessOn, c => { c.loudnessOn = !c.loudnessOn; }), ...loudKids,
      { key: 'loud', summary: T`強度 ${Math.round(loud)}%`, idle: cfg.loudnessOn && loud <= 0 ? T('強度 0%，聲音不變。') : '' }));

    /* ── crossfeed ── */
    const cf = cfg.crossfeed;
    const cfKids = [h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('模擬喇叭聆聽，減輕耳機的極端左右分離'))];
    if (cf.on) {
      const pc = h('div', { class: 'chips', style: { margin: '8px 0 4px' } });
      CROSSFEED_PRESETS.forEach(([n, fc, feed]) => pc.append(h('button', { class: 'chip' + (cf.fc === fc && cf.feed === feed ? ' on' : ''), onclick: () => this.set(c => { c.crossfeed.fc = fc; c.crossfeed.feed = feed; }, true) }, n)));
      cfKids.push(pc);
      cfKids.push(slide(T('截止頻率'), 300, 2000, 10, cf.fc, v => `${v} Hz`, v => cf.fc = v));
      cfKids.push(slide(T('交叉量'), 1, 15, 0.5, cf.feed, v => `${(+v).toFixed(1)} dB`, v => cf.feed = v));
    }
    const cfPreset = CROSSFEED_PRESETS.find(([, fc, feed]) => cf.fc === fc && cf.feed === feed);
    mikuCards.push(card(live && cf.on, 'Crossfeed', sw(!!cf.on, c => { c.crossfeed.on = !c.crossfeed.on; }), ...cfKids,
      { key: 'cf', summary: (cfPreset ? cfPreset[0] + ' · ' : '') + `${cf.fc} Hz · ${(+cf.feed).toFixed(1)} dB` }));

    /* ── channels: balance, width, mono, swap, polarity, delay ── */
    const balTxt = v => Math.abs(v) < 0.005 ? T('置中') : (v < 0 ? T`左 ${Math.round(-v * 100)}` : T`右 ${Math.round(v * 100)}`);
    const bal = h('input', { class: 'range', type: 'range', min: -1, max: 1, step: 0.01, value: cfg.balance || 0 });
    // the value is also the way back to the middle: a click on it (or a double-click on the slider)
    const balV = h('button', { class: 'v num dsp-center', title: T('點一下回到中間'), onclick: () => this.set(c => { c.balance = 0; }) }, balTxt(cfg.balance || 0));
    bal.oninput = () => { const v = Math.abs(+bal.value) < 0.02 ? 0 : +bal.value; cfg.balance = v; balV.textContent = balTxt(v); if (v) cfg.enabled = true; this.push(); };
    bal.onchange = () => this.render();
    bal.ondblclick = () => this.set(c => { c.balance = 0; });
    const opt = (name, desc, on, toggle) => h('div', { class: 'dsp-row dsp-opt' }, h('div', { class: 'dsp-opt-t' }, h('span', { class: 'dsp-opt-n' }, name), h('small', { class: 'muted' }, desc)), sw(on, toggle));
    // mono downmix: (L+R)/2 on both sides, so the sum never clips. A DSP effect like the others: the master switch and
    // Bit-perfect (which turns DSP off) turn it off too.
    const width = slide(T('立體聲寬度'), 0, 200, 5, cfg.width ?? 100, v => +v === 100 ? T('原始') : `${Math.round(v)}%`, v => { cfg.width = v; if (v !== 100) cfg.enabled = true; }, T('0% 是單聲道，100% 是原本的寬度，超過 100% 更寬'));
    if (cfg.mono) { width.classList.add('dsp-dim'); width.title = T('單聲道開著時不作用'); }
    const ms = v => `${(+v).toFixed(1)} ms`;
    const chNow = this.chItems();
    mikuCards.push(card(live && chNow.length > 0, chNow.length ? T`聲道：${chNow.join('、')}` : T('聲道'), null,
      h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl' }, T('左右平衡')), bal, balV),
      width,
      opt(T('單聲道'), T('左右混成一個聲道，適合只戴一耳或單顆喇叭'), !!cfg.mono, c => { c.mono = !c.mono; }),
      opt(T('左右互換'), T('左右聲道對調，耳機或喇叭線接反時用'), !!cfg.swap, c => { c.swap = !c.swap; }),
      opt(T('極性反轉'), T('把波形上下翻轉。一般不需要，只有錄音極性相反時才用。'), !!cfg.invert, c => { c.invert = !c.invert; }),
      h('div', { class: 'dsp-sub' }, T('聲道延遲'), h('small', { class: 'muted' }, T('離你比較近的那顆喇叭加一點延遲。1 ms 大約是 34 公分。'))),
      slide(T('左聲道'), 0, 20, 0.1, cfg.delayL || 0, ms, v => { cfg.delayL = v; if (v) cfg.enabled = true; }),
      slide(T('右聲道'), 0, 20, 0.1, cfg.delayR || 0, ms, v => { cfg.delayR = v; if (v) cfg.enabled = true; }),
      { key: 'ch', summary: T('平衡、寬度、單聲道、互換、極性、延遲') }));

    /* ── limiter ── */
    mikuCards.push(card(live && cfg.limiter, T('限制器'), sw(!!cfg.limiter, c => { c.limiter = !c.limiter; }),
      h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('聲音快要超過最大音量時，柔和地壓下來，不會出現劈啪的爆音。平常聽不出差別。')),
      { key: 'lim', summary: T('只在快要削波時才作用') }));
    body.append(group(T('MIKU 基本 DSP'), ...mikuCards));

    /* ── a module's stage, a group of its own (MikuExt dspPanel). It runs after the channel tools, before the volume and
     * the limiter; the processing order line above says so. ── */
    const mods = Object.entries(MikuExt.dsp);
    if (mods.length) {
      const mslide = modSlide, msw = modSw;
      // the group's head: its name, a note (its delay), its own master switch
      const ghead = (label, note, swEl) => vi(h('div', { class: 'dsp-group-h' }, h('span', { class: 'dsp-group-n' }, label), note ? h('small', { class: 'muted' }, note) : null, h('span', { class: 'grow' }), swEl || null), ci++);
      for (const [id, m] of mods) {
        const box = vi(h('div', { class: 'dsp-ext dsp-group', 'data-ext': id }), ci);
        inMod = true;
        try { m.draw(box, { v: this.v, card, sw: msw, slide: mslide, head: ghead, live, redraw: () => this.render() }); } catch (e) { console.error('[ext] dsp', id, e); }
        inMod = false;
        body.append(box);
      }
    }

    // no module with a stage: where the heavier tools come from
    if (!mods.length) body.append(h('div', { class: 'dsp-foot' }, T('線性相位 EQ、IR 摺積、分聲道 EQ 和多頻段壓縮在「De-Asspy」擴充套件裡。'),
      h('button', { class: 'btn small ghost', onclick: () => { Drawer.close(); go('#/settings/other'); } }, T('前往'))));
    // the Bit-perfect switch lives with the output settings: say where, since it also turns DSP off
    body.append(h('div', { class: 'dsp-foot' }, T('要完全原音輸出（Bit-perfect），到「設定 › 音訊」按「套用 Bit-perfect 設定」。'),
      h('button', { class: 'btn small ghost', onclick: () => { Drawer.close(); go('#/settings/audio'); } }, T('前往'))));

    this.moved = null; this.lit = null;
    this.markPreset();
    body.scrollTop = top;
    requestAnimationFrame(() => this.drawGraph());
  },

  /**
   * 基礎: 15 sliders (drag, click, wheel, arrow keys; a double-click puts one back at 0) over the curve they make. Bands
   * that are not 15 such sliders (set in 進階, or an older preset) are shown as the closest slider positions; the first
   * slider moved turns them into the 15 bands, with a way back (復原).
   */
  graphicEq() {
    const cfg = this.cfg, graphic = isGraphic(cfg.bands);
    const custom = !graphic && cfg.bands.some(b => b.on && !isIdentity(b));
    const gains = graphic ? cfg.bands.map(b => +b.gain || 0) : geqFit(cfg.bands);
    const pct = v => (GEQ_MAX - v) / (2 * GEQ_MAX) * 100;
    const fmt = v => (v > 0 ? '+' : '') + (+v).toFixed(1).replace(/\.0$/, '');
    const lbl = f => f >= 1000 ? f / 1000 + 'k' : String(f);
    const box = h('div', { class: 'geq' + (cfg.eqOn ? '' : ' off') });
    // the curve the sliders make, behind them (the slider centres are 2/3 octave apart: x by log frequency)
    const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path'), zero = document.createElementNS(NS, 'path');
    svg.setAttribute('viewBox', '0 0 150 100'); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('class', 'geq-curve'); svg.setAttribute('aria-hidden', 'true');
    zero.setAttribute('d', 'M0 50H150'); zero.setAttribute('class', 'geq-zero-l');
    svg.append(zero, path);
    const drawCurve = () => {
      const bands = isGraphic(cfg.bands) ? cfg.bands : geqBands(gains), L = Math.log(GEQ[14] / GEQ[0]);
      let d = '';
      for (let k = 0; k <= 60; k++) {
        const x = k / 60 * 150, f = GEQ[0] * Math.exp(((x / 10) - 0.5) / 14 * L);
        d += (k ? 'L' : 'M') + x.toFixed(1) + ' ' + pct(Math.max(-GEQ_MAX, Math.min(GEQ_MAX, curveDb(bands, f)))).toFixed(1);
      }
      path.setAttribute('d', d);
    };
    let converted = false;
    // whether the EQ changes the sound, as the card's badge was drawn (作用中 / 沒有作用): redrawn when that changes
    const liveNow = () => !!cfg.eqOn && cfg.bands.some(b => b.on && !isIdentity(b)), drawnLive = liveNow();
    const own = () => {   // the sliders become the bands (once)
      if (isGraphic(cfg.bands)) return;
      this.eqUndo = this.eqSnap(T('已換成 15 段推桿。'));
      cfg.bands = geqBands(gains); converted = true;
    };
    const done = () => {
      if (!cfg.eqOn) { cfg.eqOn = true; cfg.enabled = true; this.push(); converted = true; }
      if (!converted && liveNow() === drawnLive) return this.markPreset();
      // drawn again (the badge, the status line): the slider in use keeps the keyboard
      const fi = [...cols.querySelectorAll('.geq-track')].indexOf(document.activeElement);
      this.render();
      if (fi >= 0) { const t = document.querySelectorAll('.dsp-card[data-key="eq"] .geq-track')[fi]; if (t) t.focus({ preventScroll: true }); }
    };
    const cols = h('div', { class: 'geq-cols' });
    GEQ.forEach((f, i) => {
      const val = h('span', { class: 'geq-v num' }), fill = h('b', { class: 'geq-fill' }), thumb = h('i', { class: 'geq-thumb' });
      const track = h('div', { class: 'geq-track', tabindex: 0, role: 'slider', 'aria-label': fmtHz(f), 'aria-valuemin': -GEQ_MAX, 'aria-valuemax': GEQ_MAX }, h('span', { class: 'geq-mid' }), fill, thumb);
      // moved by transforms only (no layout while dragging): the thumb from the middle, the bar scaled from the middle;
      // the track's height is the stylesheet's (--geq-h: taller in the full-size panel)
      const place = v => {
        thumb.style.setProperty('--v', (v / GEQ_MAX).toFixed(4));
        fill.style.transform = `scaleY(${(Math.abs(v) / GEQ_MAX).toFixed(4)})`;
        fill.classList.toggle('cut', v < 0);
        setText(val, Math.abs(v) < 0.05 ? '0' : fmt(v)); track.setAttribute('aria-valuenow', v);
      };
      // on the slider's steps: 0.5 dB, 0.1 dB fine (Shift / Alt) or typed
      const setV = (v, q = 0.5) => {
        v = +(Math.round(Math.max(-GEQ_MAX, Math.min(GEQ_MAX, v)) / q) * q).toFixed(1) || 0;
        if (v === gains[i] && isGraphic(cfg.bands)) return;
        own(); gains[i] = v; cfg.bands[i].gain = v; place(v); drawCurve();
        cfg.presetName = ''; this.push(); this.graphSoon();   // (the preset chips follow when let go)
      };
      const col = h('div', { class: 'geq-col' }, val, track, h('span', { class: 'geq-f num' }, lbl(f)));
      // the whole column takes the pointer. A drag moves the slider from where it is (no jump when it is grabbed), held
      // near 0 for a moment; Shift / Alt: a quarter of the speed, 0.1 dB. A click on the track without moving: there.
      col.onpointerdown = e => {
        if (e.button !== 0 || e.target.closest('.geq-v')) return;
        e.preventDefault(); track.focus({ preventScroll: true }); col.setPointerCapture(e.pointerId); track.classList.add('drag');
        const r = track.getBoundingClientRect(), per = 2 * GEQ_MAX / r.height, y0 = e.clientY;
        const onKnob = Math.abs(y0 - (r.top + (GEQ_MAX - gains[i]) / (2 * GEQ_MAX) * r.height)) <= 10;
        let moved = false, fine = e.shiftKey || e.altKey, base = gains[i], by = y0, cur = base;
        col.onpointermove = ev => {
          if (!moved && Math.abs(ev.clientY - y0) < 3) return;
          moved = true;
          const f2 = ev.shiftKey || ev.altKey;
          if (f2 !== fine) { fine = f2; base = cur; by = ev.clientY; }   // Shift pressed or let go mid-drag: on from here
          cur = Math.max(-GEQ_MAX, Math.min(GEQ_MAX, base + (by - ev.clientY) * per * (fine ? 0.25 : 1)));
          setV(!fine && Math.abs(cur) < 0.6 ? 0 : cur, fine ? 0.1 : 0.5);
        };
        col.onpointerup = col.onpointercancel = ev => {
          col.onpointermove = col.onpointerup = col.onpointercancel = null; track.classList.remove('drag');
          if (!moved && ev.type === 'pointerup' && !onKnob && e.target.closest('.geq-track')) setV(GEQ_MAX - (y0 - r.top) / r.height * 2 * GEQ_MAX);
          done();
        };
      };
      col.ondblclick = e => { if (!e.target.closest('.geq-v')) { setV(0); done(); } };
      // wheel: a mouse notch (or a wheel event after a pause) is one step; a trackpad's stream of small moves adds up
      // (50 px a step), so a swipe is not a jump to the end
      let acc = 0, lastW = 0;
      col.onwheel = e => {
        if (e.target.closest('.typein-box')) return;
        e.preventDefault();
        const d = (e.deltaY || (e.shiftKey ? e.deltaX : 0)) * (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1), now = performance.now(), gap = now - lastW;
        lastW = now;
        if (!d) return;
        let n;
        if (Math.abs(d) >= 50 || gap > 150) { acc = 0; n = d < 0 ? 1 : -1; } else { acc += d; n = -Math.trunc(acc / 50); acc += n * 50; }
        if (!n) return;
        const fine = e.shiftKey || e.altKey;
        setV(gains[i] + n * (fine ? 0.1 : 0.5), fine ? 0.1 : 0.5);
        clearTimeout(this.geqT); this.geqT = setTimeout(done, 400);
      };
      // the value: typed (a click on it, or Enter on the slider)
      const typeVal = typeIn(val, n => { setV(n, 0.1); done(); }, { tab: false });
      track.onkeydown = e => {
        if (e.key === 'Enter') return typeVal(e);
        const d = { ArrowUp: 0.5, ArrowRight: 0.5, ArrowDown: -0.5, ArrowLeft: -0.5, PageUp: 3, PageDown: -3 }[e.key];
        if (d == null && e.key !== 'Home' && e.key !== '0') return;
        const fine = e.shiftKey && Math.abs(d) === 0.5;
        e.preventDefault(); setV(d == null ? 0 : gains[i] + (fine ? d / 5 : d), fine ? 0.1 : 0.5); done();
      };
      place(gains[i]);
      cols.append(col);
    });
    drawCurve();
    box.append(h('div', { class: 'geq-plot' }, svg, h('div', { class: 'geq-scale num', 'aria-hidden': 'true' }, h('span', null, '+12'), h('span', null, '0'), h('span', null, '−12')), cols));
    const kids = [box];
    if (this.eqUndo) kids.push(this.undoRow());
    else if (custom) kids.push(h('div', { class: 'dsp-hint' }, T('目前是進階的自訂設定，推桿顯示的是最接近的樣子；推動任一個就會換成 15 段推桿（可以復原）。')));
    // bands only 進階 shows (one channel, M / S, notch…) play on with the sliders: say so
    let more = 0;
    for (const [id, m] of this.eqExts()) { const st = this.extState(id, m); more += (st && st.bands || []).filter(b => b.on !== false).length; }
    if (more) kids.push(h('div', { class: 'dsp-hint geq-more' }, T`另外還有 ${more} 段進階頻段（分聲道、陷波等）也在作用，要到「進階」調整；「全部歸零」會一起清掉。`));
    const wrap = h('div', { class: 'geq-wrap' }, ...kids);
    return wrap;
  },

  /** Lights the chosen preset's chip, or 自訂 when the bands were changed by hand. */
  markPreset() {
    if (!this.chips || !this.chips.isConnected) return;
    const n = this.cfg.presetName || '';
    let hit = false;
    for (const c of this.chips.children) { const on = !!n && c.dataset.name === n; hit = hit || on; c.classList.toggle('on', on); }
    this.chips.lastChild.classList.toggle('on', !hit);
  },

  /** The chosen band, with large controls: type, frequency, gain, Q, on, delete. */
  bandEditor() {
    const cfg = this.cfg;
    this.sel = Math.min(Math.max(0, this.sel), cfg.bands.length - 1);
    const b = cfg.bands[this.sel], i = this.sel;
    const pick = h('div', { class: 'dsp-bandpick' });
    cfg.bands.forEach((x, k) => pick.append(h('button', { class: 'dsp-bandno' + (k === i ? ' sel' : '') + (x.on ? '' : ' off'), title: `${BAND_TYPES.find(t => t[0] === normType(x.type))?.[1] || x.type} ${fmtHz(x.fc)}`, onclick: () => { this.sel = k; this.render(); } }, k + 1)));
    const pass = ['LP', 'HP'].includes(normType(b.type));
    const num = (val, step, set, unit) => {
      const x = h('input', { class: 'inp num', type: 'number', step, value: val });
      x.onchange = () => { set(parseFloat(x.value)); this.edited(); this.syncEditor(); };
      return h('label', { class: 'dsp-num' }, x, h('span', null, unit));
    };
    const slider = (min, max, step, val, oninput) => { const r = h('input', { class: 'range', type: 'range', min, max, step, value: val }); r.oninput = () => { oninput(+r.value); this.edited(); this.syncEditor(r); }; return r; };
    const fS = slider(0, 1000, 1, fToPos(b.fc), v => b.fc = posToF(v));
    const gS = slider(-15, 15, 0.1, b.gain, v => b.gain = v);
    const qS = slider(0, 1000, 1, Math.round(Math.log(b.q / 0.1) / Math.log(200) * 1000), v => b.q = Math.round(0.1 * Math.pow(200, v / 1000) * 100) / 100);
    const fN = num(Math.round(b.fc), 1, v => b.fc = Math.min(F_MAX, Math.max(F_MIN, v || 1000)), 'Hz');
    const gN = num(b.gain.toFixed(1), 0.1, v => b.gain = Math.min(24, Math.max(-24, v || 0)), 'dB');
    const qN = num(b.q.toFixed(2), 0.01, v => b.q = Math.min(20, Math.max(0.1, v || 0.7)), 'Q');
    this.ed = { b, fS, gS, qS, fN: fN.firstChild, gN: gN.firstChild, qN: qN.firstChild };
    const typeSeg = seg(BAND_TYPES, normType(b.type), v => { b.type = v; this.edited(); this.render(); });
    typeSeg.classList.add('dsp-types');
    return h('div', { class: 'dsp-band' + (b.on ? '' : ' off') },
      h('div', { class: 'dsp-row' }, pick, h('span', { class: 'grow' }),
        h('span', { class: 'switch' + (b.on ? ' on' : ''), title: b.on ? T('關閉這個頻段') : T('啟用這個頻段'), onclick: () => this.set(() => { b.on = !b.on; cfg.presetName = ''; }) }),
        h('button', { class: 'icon-btn', title: T('刪除'), html: icon('trash'), onclick: () => this.set(c => { c.bands.splice(i, 1); this.sel = Math.max(0, i - 1); c.presetName = ''; }) })),
      h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl' }, T('類型', 'filter')), typeSeg),
      h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl' }, T('頻率')), fS, fN),
      pass ? null : h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl' }, T('增益')), gS, gN),
      h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl', title: T('數值越大，影響的頻率範圍越窄') }, T('寬度 Q')), qS, qN));
  },
  /** Brings the editor's numbers and sliders to the band (after a drag on the curve, or the other control moved). */
  syncEditor(from) {
    const e = this.ed;
    if (!e || !e.fS.isConnected || e.b !== this.cfg.bands[this.sel]) return;
    const b = e.b;
    if (from !== e.fS) e.fS.value = fToPos(b.fc);
    if (from !== e.gS) e.gS.value = b.gain;
    if (from !== e.qS) e.qS.value = Math.round(Math.log(b.q / 0.1) / Math.log(200) * 1000);
    e.fN.value = Math.round(b.fc); e.gN.value = b.gain.toFixed(1); e.qN.value = b.q.toFixed(2);
  },

  /** Every band in rows, for setting many at once (e.g. copying an AutoEq list). */
  bandTable() {
    const cfg = this.cfg, tbl = h('table', { class: 'band-table' });
    tbl.append(h('tr', { class: 'band-head' }, h('td'), h('td', null, T('類型', 'filter')), h('td', null, T('頻率 Hz')), h('td', null, T('增益 dB')), h('td', null, 'Q'), h('td'), h('td')));
    cfg.bands.forEach((b, i) => {
      const inp = (val, step, fn) => { const x = h('input', { class: 'inp num', type: 'number', step, value: val }); x.onchange = () => { fn(parseFloat(x.value)); this.edited(); }; return x; };
      const type = h('select', { class: 'sel' }, ...BAND_TYPES.map(([v, l]) => h('option', { value: v, selected: normType(b.type) === v }, l)));
      type.onchange = () => { b.type = type.value; this.edited(); };
      const sw = h('span', { class: 'switch' + (b.on ? ' on' : ''), onclick: () => { b.on = !b.on; sw.classList.toggle('on', b.on); this.edited(); } });
      tbl.append(h('tr', { class: i === this.sel ? 'sel' : '', onclick: () => { this.sel = i; $$('tr', tbl).forEach((r, k) => r.classList.toggle('sel', k === i + 1)); this.drawGraph(); } },
        h('td', { class: 'n num' }, i + 1),
        h('td', { style: { width: '84px' } }, type),
        h('td', null, inp(Math.round(b.fc), 1, v => b.fc = Math.min(F_MAX, Math.max(F_MIN, v || 1000)))),
        h('td', null, inp(b.gain.toFixed(1), 0.1, v => b.gain = Math.min(24, Math.max(-24, v || 0)))),
        h('td', null, inp(b.q.toFixed(2), 0.01, v => b.q = Math.min(20, Math.max(0.1, v || 0.7)))),
        h('td', { style: { width: '50px' } }, sw),
        h('td', { style: { width: '40px' } }, h('button', { class: 'icon-btn', title: T('刪除'), html: icon('trash'), onclick: e => { e.stopPropagation(); this.set(c => { c.bands.splice(i, 1); this.sel = Math.max(0, this.sel - 1); c.presetName = ''; }); } }))));
    });
    return tbl;
  },

  savePreset() {
    const name = prompt(T('預設名稱'), this.cfg.presetName || T('我的 EQ'));
    if (!name) return;
    const list = (App.settings.presets || []).filter(p => p.name !== name);
    const p = { name, preampDb: this.cfg.autoPreamp ? 0 : this.cfg.preampDb, bands: this.cfg.bands.map(b => ({ ...b })) };
    // the modules' parts of the EQ (De-Asspy: its bands, linear phase), so the preset sounds the same when chosen
    for (const [id, m] of this.eqExts()) { const st = this.extState(id, m); if (st != null) (p.ext = p.ext || {})[id] = st; }
    list.push(p);
    App.settings.presets = list;
    this.cfg.presetName = name;
    Host.call('presets', list);
    this.push(); this.render();
    toast(T('已儲存預設「') + name + T('」'));
  },

  importText() {
    const ta = h('textarea', { class: 'inp', spellcheck: 'false' });
    // a module's bands go in too where the format can say them (Channel: L / R, NO, BP); what it cannot is listed
    const mods = Object.entries(MikuExt.dsp).filter(([, m]) => typeof m.eqText === 'function');
    let text = toParametric(this.cfg); const left = [];
    for (const [id, m] of mods) try { const r = m.eqText(this.cfg); if (r && r.text) text += '\n' + r.text; if (r && r.left) left.push(...r.left); } catch (e) { console.error('[ext] dsp eqText', id, e); }
    ta.value = text;
    const imp = mods.find(([, m]) => typeof m.eqImport === 'function');
    const box = h('div', { style: { padding: '14px', width: '520px', maxWidth: 'calc(100vw - 40px)' } },
      h('div', { style: { fontWeight: 600, marginBottom: '8px' } }, T('Equalizer APO / AutoEq 格式')),
      ta,
      left.length ? h('div', { class: 'dsp-hint dsp-io-left' }, T('這段文字沒有包含：') + left.join(T('、')) + T('。這種格式寫不出來，請用「儲存預設」保存完整的 EQ。')) : null,
      h('div', { style: { display: 'flex', gap: '8px', marginTop: '10px', justifyContent: 'flex-end' } },
        h('button', { class: 'btn small ghost', onclick: () => { navigator.clipboard.writeText(ta.value); toast(T('已複製')); } }, T('複製')),
        h('button', { class: 'btn small primary', onclick: () => {
          const p = parseParametric(ta.value);
          let taken = 0;
          // with a module that keeps bands of its own, it reads the text (each band where it can play: channels, notch…)
          if (imp) try { taken = imp[1].eqImport(ta.value, this.cfg) || 0; } catch (e) { console.error('[ext] dsp eqImport', imp[0], e); }
          if (!taken && !p.bands.length) { toast(T('沒有讀到任何 Filter 行'), { error: true }); return; }
          if (taken) Object.assign(this.cfg, { presetName: '', enabled: true, eqOn: true });
          else Object.assign(this.cfg, { bands: p.bands, presetName: '', enabled: true, eqOn: true });
          if (p.preamp != null) { this.cfg.preampDb = p.preamp; this.cfg.autoPreamp = false; }
          this.sel = 0; Popover.close(); this.push(); this.render();
        } }, T('套用'))));
    Popover.show(box, $('#dsp .drawer-head'), { align: 'right' });
    ta.focus();
  },

  /* ── graph ── */
  /** Redraws the graph once in the next frame: a mouse reports moves far more often than the screen shows them. */
  graphSoon() {
    if (this.graphRaf) return;
    this.graphRaf = requestAnimationFrame(() => { this.graphRaf = 0; this.drawGraph(); });
  },
  drawGraph() {
    const g = this.graph;
    if (!g || !g.isConnected) return this.markClip(eqMaxDb(this.cfg));
    const cv = g.querySelector('canvas'), dpr = devicePixelRatio || 1;
    const W = g.clientWidth, H = g.clientHeight;
    if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const fMin = 20, fMax = 20000, dbR = 15;
    const fx = f => Math.log(f / fMin) / Math.log(fMax / fMin) * W;
    const xf = x => fMin * Math.pow(fMax / fMin, x / W);
    const dy = d => H / 2 - d / dbR * (H / 2 - 14);
    const css = getComputedStyle(document.documentElement), cv_ = n => css.getPropertyValue(n).trim();
    const ink = cv_('--ink') || '255,255,255', acc = cv_('--teal-rgb') || '57,197,187';
    ctx.font = '10.5px Segoe UI';
    ctx.lineWidth = 1;
    for (const f of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
      const x = Math.round(fx(f)) + .5;
      ctx.strokeStyle = `rgba(${ink},.06)`; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
      ctx.fillStyle = `rgba(${ink},.38)`; ctx.fillText(f >= 1000 ? f / 1000 + 'k' : f, x + 3, H - 5);
    }
    for (const d of [-12, -6, 0, 6, 12]) {
      const y = Math.round(dy(d)) + .5;
      ctx.strokeStyle = d === 0 ? `rgba(${ink},.16)` : `rgba(${ink},.06)`;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
      ctx.fillStyle = `rgba(${ink},.38)`; ctx.fillText((d > 0 ? '+' : '') + d, 4, y - 3);
    }
    const cfg = this.cfg;
    const bands = cfg.eqOn ? cfg.bands.filter(b => b.on && !isIdentity(b)) : [];
    let maxDb = -99;
    const pts = [];
    for (let x = 0; x <= W; x += 2) {
      const f = xf(x);
      let m = 1;
      for (const b of bands) m *= biquadMag(b, f);
      const d = 20 * Math.log10(m);
      maxDb = Math.max(maxDb, d);
      pts.push([x, dy(d)]);
    }
    const grad = ctx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, `rgba(${acc},.32)`); grad.addColorStop(.5, `rgba(${acc},.06)`); grad.addColorStop(1, `rgba(${acc},.32)`);
    ctx.beginPath(); ctx.moveTo(0, dy(0));
    pts.forEach(([x, y]) => ctx.lineTo(x, y));
    ctx.lineTo(W, dy(0)); ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
    ctx.beginPath(); pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
    ctx.strokeStyle = cfg.enabled && cfg.eqOn ? cv_('--teal') : cv_('--text-3'); ctx.lineWidth = 2.2; ctx.stroke();
    // handles: reuse nodes so an in-progress drag keeps its pointer capture
    let handles = [...g.querySelectorAll('.eq-handle')];
    if (handles.length !== cfg.bands.length) {
      handles.forEach(n => n.remove());
      handles = cfg.bands.map((b, i) => {
        const hd = h('div', { class: 'eq-handle' }, i + 1);
        hd.onpointerdown = e => {
          e.preventDefault();
          if (this.sel !== i) { this.sel = i; this.markBand(); }
          hd.setPointerCapture(e.pointerId);
          const r = g.getBoundingClientRect();
          const mv = ev => {
            const b = this.cfg.bands[i];
            const x2 = Math.max(0, Math.min(r.width, ev.clientX - r.left)), y2 = Math.max(0, Math.min(r.height, ev.clientY - r.top));
            b.fc = Math.round(xf(x2));
            if (!['LP', 'HP'].includes(normType(b.type))) b.gain = Math.max(-dbR, Math.min(dbR, Math.round(((r.height / 2 - y2) / (r.height / 2 - 14) * dbR) * 10) / 10));
            this.edited(); this.syncEditor();
          };
          const up = () => { hd.removeEventListener('pointermove', mv); hd.removeEventListener('pointerup', up); hd.removeEventListener('pointercancel', up); this.render(); };
          hd.addEventListener('pointermove', mv);
          hd.addEventListener('pointerup', up);
          hd.addEventListener('pointercancel', up);
        };
        hd.onwheel = e => { e.preventDefault(); const b = this.cfg.bands[i]; b.q = Math.max(0.1, Math.min(20, Math.round(b.q * (e.deltaY < 0 ? 1.1 : 1 / 1.1) * 100) / 100)); this.edited(); if (this.sel === i) this.syncEditor(); };
        g.append(hd);
        return hd;
      });
    }
    cfg.bands.forEach((b, i) => {
      const hd = handles[i];
      const x = fx(Math.min(fMax, Math.max(fMin, b.fc)));
      const yy = ['LP', 'HP'].includes(normType(b.type)) ? dy(0) : dy(Math.max(-dbR, Math.min(dbR, b.gain)));
      hd.className = 'eq-handle' + (i === this.sel ? ' sel' : '') + (b.on ? '' : ' off');
      hd.style.left = x + 'px'; hd.style.top = yy + 'px';
      hd.title = T`${b.type} ${Math.round(b.fc)} Hz ${b.gain.toFixed(1)} dB Q ${b.q.toFixed(2)}（滾輪調整 Q）`;
    });
    this.markClip(maxDb);
  },
  /** Too much boost for the preamp: said under the curve, not drawn over it. */
  markClip(maxDb) {
    const cfg = this.cfg;
    const clip = maxDb > 0.05 && !cfg.autoPreamp && (cfg.preampDb || 0) > -maxDb + 0.05;
    if (this.clip && this.clip.isConnected) {
      // Daphne never lets its EQ clip: a manual preamp only goes lower than its automatic one (stages.cpp make_peq_params)
      const daphne = (App.settings.audioCore || 'miku') === 'daphne';
      setText(this.clip, !clip ? '' : daphne ? T`最大增益 +${maxDb.toFixed(1)} dB：Daphne 核心一定防削波，會自動再降到 −${maxDb.toFixed(1)} dB（手動只能設得更低）`
        : T`最大增益 +${maxDb.toFixed(1)} dB，建議前級 −${maxDb.toFixed(1)} dB 以免削波`);
      this.clip.hidden = !clip;
    }
    if (this.preampVal && this.preampVal.isConnected && cfg.autoPreamp) setText(this.preampVal, autoPreampText(cfg));
  },
  /** Moves the selection mark on the handles and the band buttons without building the panel again. */
  markBand() {
    if (!this.graph) return;
    [...this.graph.querySelectorAll('.eq-handle')].forEach((n, k) => n.classList.toggle('sel', k === this.sel));
  },
};
/** Highest boost of the EQ curve in dB. */
function eqMaxDb(cfg) {
  const bands = cfg.eqOn ? cfg.bands.filter(b => b.on && !isIdentity(b)) : [];
  if (!bands.length) return 0;
  let max = -99;
  for (let i = 0; i <= 240; i++) {
    const f = 20 * Math.pow(1000, i / 240);
    let m = 1;
    for (const b of bands) m *= biquadMag(b, f);
    max = Math.max(max, 20 * Math.log10(m));
  }
  return Math.max(0, max);
}
/** Explains what automatic clipping protection does at the current volume. */
function autoPreampText(cfg) {
  const boost = eqMaxDb(cfg);
  const st = App.state;
  const vol = st.volumeMode === 'digital' && !st.muted ? (st.volumeDb ?? 0) : 0;
  const cut = Math.max(0, boost + 0.1 + vol);
  return boost < 0.05 ? T('自動') : cut < 0.05 ? T('自動 · 音量有足夠空間') : T`自動 · 音量上限 −${(boost + 0.1).toFixed(1)} dB`;
}
function defaultBands() {
  return [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000].map((fc, i) => ({ on: true, type: i === 0 ? 'LSC' : i === 9 ? 'HSC' : 'PK', fc, gain: 0, q: 1 }));
}
// the full-size panel follows the window: its curves drawn again for the new size once the resize rests (the drawer at its
// usual width does not change with the window)
{
  let t = 0;
  window.addEventListener('resize', () => { clearTimeout(t); t = setTimeout(() => { if (Drawer.open === 'dsp' && Dsp.full) Dsp.render(); }, 200); });
}
