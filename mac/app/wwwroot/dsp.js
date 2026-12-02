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
// bs2b's three settings, named for how they sound: Jan Meier 650 Hz / 9.5 dB, Chu Moy 700 / 6 (MIKU's default since
// 12-02), bs2b's own default 700 / 4.5
const CROSSFEED_PRESETS = [[T('輕微'), 650, 9.5], [T('自然'), 700, 6.0], [T('喇叭感'), 700, 4.5]];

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
/** The standard frequencies (ISO 266 octaves and thirds a slider holds on), and the common widths (Q). */
const ISO_F = [20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];
const Q_SNAPS = [0.5, 0.707, 1, 1.41, 2, 4, 8];
/**
 * Every DSP slider, the same feel: a drag moves it from where its knob is (a click beside the knob: there first), Shift a
 * tenth of the speed, held at its snap points within 6 px (0 or the middle, its default, opt.snaps: a short flash says
 * so; Alt: no snapping), the wheel one step (Shift: ten), a double-click back to the default. The input's own input /
 * change events carry every move, so its handlers stay as they are. A snap point is in the slider's own units.
 */
function fineRange(r, { def, snaps = [] } = {}) {
  const min = +r.min, max = +r.max, step = +r.step || 1, dec = (String(r.step || 1).split('.')[1] || '').length;
  const pts = [...new Set([...snaps, ...(min < 0 && max > 0 ? [0] : []), ...(def != null ? [def] : [])])].filter(v => v >= min && v <= max);
  const onStep = v => +(Math.round((Math.min(max, Math.max(min, v)) - min) / step) * step + min).toFixed(dec);
  let held = null, flashT = 0;
  const flash = () => {
    const row = r.closest('.dsp-row') || r;
    row.classList.add('snapped'); clearTimeout(flashT); flashT = setTimeout(() => row.classList.remove('snapped'), 260);
  };
  // r.exact: the value itself while its input event runs (a snap point between two steps, e.g. 1 kHz on a log slider)
  const put = v => {
    if (r.disabled) return;
    r.value = v; r.exact = v;
    try { r.dispatchEvent(new Event('input', { bubbles: true })); } finally { r.exact = null; }
  };
  const change = () => r.dispatchEvent(new Event('change', { bubbles: true }));
  r.addEventListener('pointerdown', e => {
    if (e.button !== 0 || r.disabled) return;
    e.preventDefault(); r.focus({ preventScroll: true });
    try { r.setPointerCapture(e.pointerId); } catch { }
    const rect = r.getBoundingClientRect(), TH = 16, span = Math.max(1, rect.width - TH), per = (max - min) / span;
    const xOf = v => rect.left + TH / 2 + (v - min) / (max - min) * span;
    let cur = +r.value, fine = e.shiftKey, bx = e.clientX, base = cur, moved = false;
    const place = ev => {
      let v = Math.min(max, Math.max(min, cur)), hit = null;
      if (!ev.altKey) { const rad = 6 * per * (fine ? 0.1 : 1); for (const p of pts) if (Math.abs(p - v) <= rad && (hit == null || Math.abs(p - v) < Math.abs(hit - v))) hit = p; }
      if (hit != null) { if (held !== hit) flash(); v = hit; }
      held = hit;
      v = hit != null ? hit : onStep(v);
      if (+r.value !== v || hit != null) put(v);
    };
    if (Math.abs(e.clientX - xOf(cur)) > 10) { cur = base = min + (e.clientX - rect.left - TH / 2) * per; place(e); moved = true; }
    r.classList.add('drag');
    const mv = ev => {
      if (ev.shiftKey !== fine) { fine = ev.shiftKey; base = cur; bx = ev.clientX; }
      cur = Math.min(max, Math.max(min, base + (ev.clientX - bx) * per * (fine ? 0.1 : 1)));
      moved = true; place(ev);
    };
    const up = () => { r.removeEventListener('pointermove', mv); r.removeEventListener('pointerup', up); r.removeEventListener('pointercancel', up); r.classList.remove('drag'); held = null; if (moved) change(); };
    r.addEventListener('pointermove', mv); r.addEventListener('pointerup', up); r.addEventListener('pointercancel', up);
  });
  // the mouse's compatibility events are not used (pointerdown took them): the native drag stays out
  r.addEventListener('mousedown', e => e.preventDefault());
  // (no wheel: over a slider the wheel scrolls the panel, 12-01)
  r.addEventListener('keydown', e => {
    if (!e.shiftKey || !/^Arrow/.test(e.key)) return;
    e.preventDefault();
    put(onStep(+r.value + (/Up|Right/.test(e.key) ? 1 : -1) * step * 10)); change();
  });
  if (def != null) r.addEventListener('dblclick', () => { put(def); change(); flash(); });
  /** − / ＋ beside the value: a step (Shift: ten), held: again and again; drawn again once let go. */
  r.steppers = () => {
    let rep = 0, end = 0;
    const btn = (sign, label) => {
      const b = h('button', { class: 'dsp-nudge', type: 'button', tabindex: -1, title: T('按住連續調整，Shift 一次十格'), 'aria-label': label }, sign > 0 ? '+' : '−');
      const one = ev => put(onStep(+r.value + sign * step * (ev.shiftKey ? 10 : 1)));
      b.onpointerdown = ev => {
        if (ev.button !== 0 || r.disabled) return;
        ev.preventDefault(); clearTimeout(end); one(ev);
        let n = 0;
        rep = setTimeout(function go() { one(ev); rep = setTimeout(go, ++n > 10 ? 40 : 90); }, 380);
      };
      b.onpointerup = b.onpointerleave = b.onpointercancel = () => { if (!rep) return; clearTimeout(rep); rep = 0; end = setTimeout(change, 500); };
      return b;
    };
    return [btn(-1, T('減少')), btn(1, T('增加'))];
  };
  return r;
}
/** A settings slider with the DSP sliders' feel (fineRange: no jump on grab, Shift fine, the wheel a step,
 * a double-click back to the default). */
function fineSlider(r, def) { return typeof fineRange === 'function' ? fineRange(r, { def }) : r; }
/** Its value label takes a typed number (typeIn), on the slider's steps and in its range. */
function typeSlider(label, r, scale = 1) {
  if (typeof typeIn !== 'function') return;
  typeIn(label, n => {
    const min = +r.min, max = +r.max, step = +r.step || 1;
    const v = Math.round((Math.min(max, Math.max(min, n / scale)) - min) / step) * step + min;
    r.value = +v.toFixed(6);
    r.dispatchEvent(new Event('input', { bubbles: true }));
    r.dispatchEvent(new Event('change', { bubbles: true }));
  });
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
/** MIKU's DSP settings as a new install has them (Models.cs DspConfig, main.js): a save keeps every one, so going back
 * to it also sets back what was still at its default then. */
/* which small card a stage or a settings card belongs to (Dsp.stages) */
const STAGE_OF = { preamp: 'eq', eq: 'eq', loud: 'loud', cf: 'cf', ch: 'ch', fx: 'fx', vol: 'out', lim: 'out', out: 'out' };
const DSP_DEFAULTS = { enabled: false, eqOn: true, preampDb: 0, autoPreamp: true, bands: [], presetName: '', crossfeed: { on: false, fc: 700, feed: 6 },
  balance: 0, invert: false, mono: false, width: 100, swap: false, loudnessOn: false, loudness: 50, limiter: false, delayL: 0, delayR: 0 };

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
  v: 4,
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
  /** 放大 on or off (key: the stage to show). The panel grows from where it was and the small cards move from the
   * column into the row (or back): transforms, opacity and the panel's clip only, ~0.4 s, none with less motion. */
  setFull(on, key) {
    const dsp = $('#dsp'), open = Drawer.open === 'dsp' && dsp && dsp.classList.contains('on');
    const still = !open || this.lowMotion() || document.documentElement.classList.contains('lite-page') || matchMedia('(prefers-reduced-motion: reduce)').matches;
    const was = still ? null : { panel: dsp.getBoundingClientRect(), nodes: new Map([...dsp.querySelectorAll('.dsp-chain .dsp-node')].map(n => [n.dataset.stage, n.getBoundingClientRect()])) };
    if (was) { const cs = getComputedStyle(dsp); was.bg = cs.backgroundColor; was.border = cs.border; was.shadow = cs.boxShadow; }
    if (key) { try { localStorage.setItem('miku.dsp.stage', key); } catch { } }
    try { localStorage.setItem('miku.dsp.full', on ? '1' : '0'); } catch { }
    this.render();
    if (key || (was && !on)) { const b = $('#dsp-body'); if (b) b.scrollTop = 0; }
    if (was) this.morph(was, on);
    return true;
  },
  morph(was, on) {
    const dsp = $('#dsp'), now = dsp.getBoundingClientRect(), ease = 'cubic-bezier(.2, .8, .2, 1)', T0 = 420;
    for (const a of this.morphs || []) a.cancel();
    if (this.ghost) { this.ghost.remove(); this.ghost = null; }
    dsp.classList.remove('morph-out');
    const run = (el, frames, o) => { try { const a = el.animate(frames, { duration: T0, easing: ease, fill: 'backwards', ...o }); this.morphs.push(a); return a; } catch { } };
    this.morphs = [];
    const box = (a, b) => `inset(${Math.max(0, a.top - b.top)}px ${Math.max(0, b.right - a.right)}px ${Math.max(0, b.bottom - a.bottom)}px ${Math.max(0, a.left - b.left)}px round 18px)`;
    // the panel: growing, its clip opens from the old box. Shrinking (12-01: 「有過去的動畫就應該有回來的動畫」): the big
    // panel's face (a plain box of its colour, under the small panel) closes onto the small box, and the small cards fly
    // back over it (the small panel lets them out of its edges meanwhile)
    if (on) run(dsp, [{ clipPath: box(was.panel, now) }, { clipPath: 'inset(0 round 18px)' }]);
    else {
      const g = this.ghost = h('div', { class: 'dsp-ghost', 'aria-hidden': 'true' });
      Object.assign(g.style, { left: was.panel.left + 'px', top: was.panel.top + 'px', width: was.panel.width + 'px', height: was.panel.height + 'px', background: was.bg, border: was.border, boxShadow: was.shadow });
      dsp.before(g);
      dsp.classList.add('morph-out');
      const a = run(g, [{ clipPath: 'inset(0 round 18px)', opacity: 1, offset: 0 }, { opacity: 1, offset: 0.75 }, { clipPath: box(now, was.panel), opacity: 0, offset: 1 }], { fill: 'both' });
      const done = () => { g.remove(); if (this.ghost === g) { this.ghost = null; dsp.classList.remove('morph-out'); } };
      if (a) { a.onfinish = done; a.oncancel = done; } else done();
    }
    // the small cards: each from where it was (column <-> row)
    let i = 0;
    for (const n of dsp.querySelectorAll('.dsp-chain .dsp-node')) {
      const o = was.nodes.get(n.dataset.stage), r = n.getBoundingClientRect();
      if (!o || !r.width || !r.height) continue;
      // (centre to centre, one scale for both sides: a card in the column is long and low, in the row square; stretched
      // to the other's shape its text would smear)
      const dx = o.left + o.width / 2 - (r.left + r.width / 2), dy = o.top + o.height / 2 - (r.top + r.height / 2);
      const k = Math.max(0.6, Math.min(1.4, Math.sqrt(o.width * o.height / (r.width * r.height))));
      run(n, [{ transform: `translate(${dx}px, ${dy}px) scale(${k})`, opacity: 0.5 }, { transform: 'none', opacity: 1 }], { delay: i++ * 18 });
    }
    // the links and what is under the order: in after the cards
    for (const el of dsp.querySelectorAll('.dsp-chain .dsp-link')) run(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 200, delay: 260 });
    for (const el of dsp.querySelectorAll('#dsp-body > :not(.dsp-status):not(.dsp-lead)')) run(el, [{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'none' }], { duration: 360, delay: on ? 180 : 60 });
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

  /** The small cards on top, in the engine's order (Dsp.cs DspGraph.Process, a module's stage, the volume, the limiter).
   * The plainest pairs are one card (12-02: 「合併一些鏈路」, the user picked 「6 張：只併最明顯的」): the preamp with the
   * EQ, the volume (and its clipping guard) with the limiter as 輸出. A module's tools are 進階效果, not a card under
   * its own name (「把鏈路中的de-asspy這個名字拿掉」). A click shows that card's effects, each with its switch. */
  stages() {
    const r = [{ key: 'eq', name: 'EQ' }, { key: 'loud', name: T('響度') }, { key: 'cf', name: 'Crossfeed' }, { key: 'ch', name: T('聲道') }];
    if (Object.keys(MikuExt.dsp).length) r.push({ key: 'fx', name: T('進階效果'), icon: 'mod' });
    r.push({ key: 'out', name: T('輸出'), icon: 'vol' });
    this.stepNo = {};
    r.forEach((x, i) => { x.no = i + 1; this.stepNo[x.key] = x.no; });
    return r;
  },
  /** The small card of a step or of a settings card (a module's own: 進階效果; its EQ steps: the EQ's). */
  stageOf(key, at) { return STAGE_OF[key] || STAGE_OF[at] || (key === 'space' ? 'cf' : 'fx'); },
  /** The processing order as small cards linked one to the next: every stage, its number, what it does now (lit) or
   * why not; a click opens its card. */
  chainStrip(chain, live) {
    const c = this.cfg, big = this.full, sel = big ? this.fullSel() : null;
    const strip = h('div', { class: 'dsp-chain' + (big ? ' big' : ''), role: 'list' });
    this.stages().forEach((x, i) => {
      const mine = chain.filter(y => this.stageOf(y.vol ? 'vol' : y.key, y.at) === x.key);
      // (one effect with a switch: the small card carries it. 輸出: the volume is always played; its cards say the rest)
      const one = x.key === 'eq' || x.key === 'loud' || x.key === 'cf', lack = x.key === 'out' ? '' : this.lacks(x.key === 'fx' ? 'stage' : x.key);
      const on = live && mine.length > 0;
      const strip1 = t => t.replace(new RegExp('^(' + x.name + '|De-Asspy)[：:·\\s]*'), '');
      const now = x.key === 'loud' ? `${Math.round(c.loudness ?? 50)}%` : mine.map(y => strip1(y.text)).filter(Boolean).join('、') || T('作用中');
      // switched off (進階效果 / 輸出: nothing of theirs is on; a module's own switches: syncNodes), the master off, or the core does not play it
      const offNow = { eq: !c.eqOn, loud: !c.loudnessOn, cf: !(c.crossfeed && c.crossfeed.on), fx: !mine.length, out: !mine.length && !c.limiter }[x.key];
      const dark = !live || !!lack || !!offNow;
      const what = on ? now : !live ? T('關閉', 'off') : lack ? T('不支援') : offNow ? T('關閉', 'off') : T('沒有改變');
      // a click: 放大 shows that stage's settings alone; the side panel goes to its card (a module: its group; the volume:
      // the clipping guard's card when it works)
      // (the side panel only switches: a click there opens 放大 on that stage, its settings; 12-01)
      const go = big ? () => this.setFullSel(x.key) : () => this.setFull(true, x.key);
      const cls = 'dsp-node' + (on ? ' on' : dark ? ' dark' : ' idle') + (lack ? ' unsup' : '') + (sel === x.key ? ' sel' : '')
        + (this.flipped && this.flipped.key === x.key ? (this.flipped.on ? ' lit-up' : ' dim-down') : '');
      const node = h(go ? 'button' : 'div', { class: cls, role: 'listitem', title: x.name + '：' + what, 'data-stage': x.key },
        stageIcon(x.icon || x.key),
        h('span', { class: 'dsp-node-h' }, h('i', null, x.no), h('b', null, x.name)), h('small', null, what));
      // a double-click switches it (12-01: 「卡片點兩下可以開關」): on a card with a switch the single click waits a moment
      // to see that it is not the first of two (a key press: at once)
      const hasSw = one;
      if (go) node.onclick = e => {
        clearTimeout(this.clickT);
        if (!hasSw || !e.detail) return go();
        if (e.detail === 1) this.clickT = setTimeout(go, 260);
      };
      if (hasSw) node.ondblclick = e => {
        clearTimeout(this.clickT);
        if (e.target.closest('.dsp-node-sw')) return;
        const s = node.querySelector('.dsp-node-sw'); if (s && s.onclick) s.click();
      };
      // a small switch on the card, the same as its card's own (wired once the cards are drawn: syncNodes)
      if (hasSw) {
        const nsw = h('span', { class: 'switch dsp-node-sw', role: 'switch', title: T('開關') });
        nsw.dataset.of = `.dsp-card[data-key="${x.key}"] > h3 .switch`;
        nsw.dataset.key = x.key;
        node.append(nsw);
      }
      const at = el => { el.style.setProperty('--i', i); return el; };   // its place in the entrance
      if (i) strip.append(at(h('span', { class: 'dsp-link' + (on ? ' on' : ''), 'aria-hidden': 'true' }, big ? h('i') : null)));
      strip.append(at(node));
    });
    this.flipped = null;
    return strip;
  },
  /** 放大: the stage whose settings show under the order (remembered; the EQ at first). */
  fullSel() {
    let k = null;
    try { k = localStorage.getItem('miku.dsp.stage'); } catch { }
    if (k && !(this.stepNo || {})[k]) k = this.stageOf(k);   // (a stage remembered from before the cards were merged)
    return k && (this.stepNo || {})[k] ? k : 'eq';
  },
  setFullSel(key) {
    try { localStorage.setItem('miku.dsp.stage', (this.stepNo || {})[key] ? key : this.stageOf(key)); } catch { }
    this.render();
    const b = $('#dsp-body');
    if (b) b.scrollTop = 0;
  },
  /** 放大: each card's small switch shows its card's (or a module's) switch and flips it; the card lights up or dims once. */
  syncNodes(body) {
    for (const nsw of body.querySelectorAll('.dsp-node-sw[data-of]')) {
      const t = body.querySelector(nsw.dataset.of);
      if (!t) { nsw.remove(); continue; }
      const on = t.classList.contains('on');
      nsw.classList.toggle('on', on);
      nsw.setAttribute('aria-checked', String(on));
      nsw.onclick = e => { e.stopPropagation(); this.flipped = { key: nsw.dataset.key, on: !on }; t.click(); };
    }
    // 進階效果 and 輸出 hold effects with a switch each (a module's tools; 限制器). The side panel, which
    // only switches (12-01: 「小視窗只能決定開關」), lists them on the card, a switch each; 放大 shows their cards.
    for (const node of body.querySelectorAll('.dsp-chain .dsp-node')) {
      const key = node.dataset.stage, parts = [];
      for (const card of body.querySelectorAll(`.dsp-card[data-at~="${key}"]`)) {
        const t = card.querySelector(':scope > h3 .switch');
        if (t) parts.push({ name: card.dataset.name, t, on: t.classList.contains('on') });
      }
      if (node.querySelector('.dsp-node-sw[data-of]')) continue;
      if (!this.full && parts.length) {
        node.querySelector('.dsp-node-parts')?.remove();
        node.append(h('span', { class: 'dsp-node-parts' }, ...parts.map(p => {
          const nsw = h('span', { class: 'switch dsp-node-sw' + (p.on ? ' on' : ''), role: 'switch', 'aria-checked': String(p.on), title: p.name, 'data-part': p.name });
          nsw.onclick = e => { e.stopPropagation(); this.flipped = { key, on: !p.on }; p.t.click(); };
          return h('span', { class: 'dsp-node-part' }, h('span', null, p.name), nsw);
        })));
      }
      // nothing of it on (a module's switches too, which the order does not know of): dim, like the others that are off
      if (parts.length && !parts.some(p => p.on) && !node.classList.contains('on') && !node.classList.contains('dark')) {
        node.classList.replace('idle', 'dark');
        const sm = node.querySelector('small'); if (sm) sm.textContent = T('關閉', 'off');
      }
    }
  },
  /** A module's group, shown (its stage has no card of MIKU's). */
  jumpGroup(id) {
    const el = $('#dsp-body').querySelector(`.dsp-ext[data-ext="${id}"] .dsp-group-h`);
    if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  },
  /** 放大: under the order only the picked stage's settings (MIKU's card, or a module's whole group); the small switches
   * wired to the cards' own. */
  stageView(body, sel) {
    // the cards of the picked small card (a module's among them, and its loose rows that say where they go)
    for (const el of body.querySelectorAll('.dsp-card, .dsp-ext [data-at]')) el.classList.toggle('stage-sel', (el.dataset.at || '').split(' ').includes(sel));
    for (const g of body.querySelectorAll('.dsp-group')) g.classList.toggle('has-sel', !!g.querySelector('.stage-sel'));
    this.columns(body);
    this.syncNodes(body);
  },
  /** 放大: the picked small card's cards (MIKU's, then a module's) in fixed columns, dealt in order (1 2 3 / 4 5 6), so a
   * card that opens or closes moves only the ones under it, never from one column to another. The EQ's card stays
   * across, above them; a module's loose rows stay under, in its group. */
  columns(body) {
    // from the window (the panel is the window less 10 px a side, its content up to 1480 px): no layout read mid-build
    const n = Math.max(1, Math.min(3, Math.floor((Math.min(window.innerWidth - 60, 1480) - 40) / 360)));
    const cards = [...body.querySelectorAll('.dsp-group > .dsp-card.stage-sel')].filter(c => c.dataset.key !== 'eq');
    if (cards.length < 2) return;
    const cols = Array.from({ length: Math.min(n, cards.length) }, () => h('div', { class: 'dsp-col' }));
    const box = h('div', { class: 'dsp-cols dsp-stage-cols' }, ...cols);
    const first = cards[0].parentElement, eq = first.querySelector(':scope > .dsp-card.stage-sel[data-key="eq"]');
    if (eq) first.after(box); else first.before(box);
    cards.forEach((c, i) => cols[i % cols.length].append(c));
    for (const g of body.querySelectorAll('.dsp-group')) g.classList.toggle('has-sel', !!g.querySelector('.stage-sel'));
  },

  /** The channel tools that change the sound now, by name. */
  chItems() {
    const c = this.cfg, r = [];
    if (c.mono) r.push(T('單聲道'));
    else if (Math.abs((c.width ?? 100) - 100) > 0.5) r.push(T`寬度 ${Math.round(c.width)}%`);
    if (c.swap) r.push(T('左右互換'));
    // the values, not just what is set (12-02: 「我拉右65」「就不要在上面顯示平衡」)
    const bal = c.balance || 0;
    if (Math.abs(bal) >= 0.005) r.push(bal < 0 ? T`左 ${Math.round(-bal * 100)}` : T`右 ${Math.round(bal * 100)}`);
    if (c.invert) r.push(T('極性反轉'));
    const dl = c.delayL || 0, dr = c.delayR || 0;
    if (dl > 0.01 || dr > 0.01) r.push(T('延遲') + ' ' + [dl > 0.01 ? T`左 ${dl.toFixed(1)} ms` : '', dr > 0.01 ? T`右 ${dr.toFixed(1)} ms` : ''].filter(Boolean).join(' / '));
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
    // Daphne never lets its EQ clip, the volume's headroom counted: a manual preamp above that is lowered to it
    const dCut = daphne ? daphneCut(c) : 0, forced = daphne && c.eqOn && !c.autoPreamp && dCut >= 0.05 && pre > -dCut;
    if (c.eqOn && !c.autoPreamp && !forced && Math.abs(pre) >= 0.05) r.push({ key: 'preamp', text: T`前級 ${pre.toFixed(1)} dB` });
    if (bands.length) r.push({ key: 'eq', text: (c.presetName ? 'EQ · ' + c.presetName : T`EQ ${bands.length} 段`) + (boost >= 0.05 ? T`（最大 +${boost.toFixed(1)} dB）` : '') });
    if (c.loudnessOn && (c.loudness ?? 50) > 0) r.push({ key: 'loud', text: T('響度補償') });
    if (c.crossfeed && c.crossfeed.on) {
      const f = c.crossfeed, p = CROSSFEED_PRESETS.find(([, fc, feed]) => f.fc === fc && f.feed === feed);
      r.push({ key: 'cf', text: T('Crossfeed：') + (p ? T(p[0]) : `${f.fc} Hz −${(+f.feed).toFixed(1)} dB`) });
    }
    for (const t of this.chItems()) r.push({ key: 'ch', text: t });
    // a module's stage (MikuExt dspPanel): names, or (Dsp.v 2) { text, key }
    if (!this.lacks('stage')) for (const [id, m] of Object.entries(MikuExt.dsp)) if (m.active) try { for (const x of m.active() || []) r.push({ ...(typeof x === 'string' ? { text: x } : x), mod: id }); } catch (e) { console.error('[ext] dsp', id, e); }
    // the clipping protection works on the volume: only when the volume leaves too little room (autoPreampText)
    const st = App.state, vol = st.volumeMode === 'digital' && !st.muted ? (st.volumeDb ?? 0) : 0;
    const cut = forced ? dCut : c.autoPreamp && (c.eqOn || c.loudnessOn) && boost >= 0.05 ? boost + 0.1 + vol : 0;
    if (cut >= 0.05) r.push({ key: 'preamp', text: T`防削波 −${cut.toFixed(1)} dB`, vol: true });
    if (vol <= -0.05) r.push({ text: T`音量 ${vol.toFixed(1)} dB`, vol: true });
    if (c.limiter) r.push({ key: 'lim', text: T('限制器') });
    // what the playback core does not play is not in the order (its card says so). A module's steps were asked above
    // ('stage'): their keys are the module's own (prodsp.space), which no core lists; with Daphne they were all dropped
    // here and De-Asspy's small card said 沒有改變 while it played (12-02: 「為什麼deasspy明明開了」「還是要寫沒有改變」)
    return r.filter(x => x.mod || !x.key || !this.lacks(x.key));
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
    if (!cfg.crossfeed) cfg.crossfeed = { ...DSP_DEFAULTS.crossfeed };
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
    // (no lines of help under the head, 12-02: 「很多旁邊根本不用寫這些小字」: they are the tips of 總開關 and of the panel's title)
    ml.title = T('總開關關閉時，下面所有效果都不作用（各自的開關狀態會保留）。');
    const h2 = $('#dsp .drawer-head h2');
    // (a module's name is the panel's, at its top left, not a card's in the order: 12-02 「de asspy放在最左上角」)
    if (h2) h2.textContent = MikuExt.dsp.prodsp ? 'De-Asspy' : 'DSP';
    if (h2) h2.title = T('拉條：拖曳不會跳位，靠近 0、中間或常用值會吸住；按住 Shift 微調，Alt 不吸附；雙擊回預設；點右邊的數值可直接輸入，− / ＋ 一次一格。');
    const chain = live ? this.chain() : [];
    if (this.full) this.stages();
    const selStage = this.full ? this.fullSel() : null;
    const st = h('div', { class: 'dsp-status' + (live ? ' on' : '') });
    if (dop) st.append(h('b', null, T('DSP 不作用')), h('span', null, T('目前以 DoP 輸出原生 DSD，DSP 不會作用在這首曲目。')));
    else if (!cfg.enabled) st.append(h('b', null, T('DSP 已關閉')), h('span', null, T('聲音不經處理，原樣送出。')),
      h('button', { class: 'btn small primary', onclick: () => this.set(c => { c.enabled = true; }) }, T('開啟')));
    else if (!chain.length) st.append(h('b', null, T('DSP 已開啟')), h('span', null, T('目前沒有任何效果在作用，聲音和原本一樣。')));
    else if (!this.full) st.append(h('span', { class: 'dsp-flow-t' }, T('處理順序：亮著的正在改變聲音。小開關直接開關，點一張放大看它的設定')));
    // hold to hear the sound without DSP at the processed sound's loudness (compare: never saved; the engine fades between
    // the two, so no click); released, or the pointer lost: back
    if (live) {
      const ab = h('button', { class: 'btn small dsp-ab', title: T('按住時暫時關掉所有效果，放開就回來') }, T('按住聽原音'));
      let held = false;
      const down = e => { e.preventDefault(); if (held) return; held = true; ab.classList.add('on', 'primary'); st.classList.add('ab'); Host.call('dsp', { ...this.cfg, compare: true }); };
      const up = () => { if (!held) return; held = false; ab.classList.remove('on', 'primary'); st.classList.remove('ab'); Host.call('dsp', this.cfg); };
      ab.onpointerdown = e => { ab.setPointerCapture(e.pointerId); down(e); };
      ab.onpointerup = ab.onpointercancel = ab.onlostpointercapture = up;
      ab.onkeydown = e => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) down(e); };
      ab.onkeyup = e => { if (e.key === ' ' || e.key === 'Enter') up(); };
      ab.onblur = up;
      st.append(ab);
    }
    if (dop) this.stages(); else st.append(this.chainStrip(chain, live));
    body.append(st);
    // 整組存檔: every effect's settings at once, a dropdown at the very top of the panel, in its head (12-02:
    // 「整組存檔應該要在整個dsp介面最上面」「這應該是一個下拉選單」); the side panel too: switching to one is a switch
    $('#dsp-allslots')?.remove();
    if (!dop) $('#dsp .drawer-head h2').after(this.slotBar('all', () => this.allState(), v => this.allApply(v), T('整組存檔'), 'dsp-allslots'));

    /**
     * A card: its name, what it is doing (作用中 / 沒有作用 and why / 關閉), its switch. Folded it shows one line of what
     * it does; a click on its head unfolds the controls (remembered). The last of `kids` may be { key, summary, idle }
     * (Dsp.v ≥ 2): idle = why an effect that is on changes nothing; desc = what it does, said on the folded card in 放大
   * (else its first hint).
     */
    let inMod = false;   // a module's group being drawn (its cards play in its stage)
    const card = (on, title, sw, ...kids) => {
      let o = {};
      kids = kids.filter(k => { if (k && typeof k === 'object' && !(k instanceof Node)) { o = k; return false; } return k != null && k !== false; });
      // its own saves: a dropdown beside its title (12-02: 「個別存檔應該要在個別欄位的上面」「各種存檔欄位請都移到主題旁邊」)
      const slotRow = kids.find(k => k instanceof Element && k.classList.contains('dsp-slots-row'));
      if (slotRow) { kids = kids.filter(k => k !== slotRow); slotRow.className = 'dsp-slots dsp-slots-head'; slotRow.querySelector('.dsp-slots-l')?.remove(); }
      const swOn = sw ? sw.classList.contains('on') : null;
      const key = o.key || (typeof title === 'string' ? title : title.textContent.trim());
      // a module's card (drawn in its group): the core has to play the module's stage
      const lack = this.lacks(inMod ? 'stage' : key);
      const state = swOn === false ? 'off' : !live ? 'paused' : lack ? 'unsup' : o.idle ? 'idle' : on ? 'on' : 'none';
      // 放大: the stage picked in the order shows open (and only it: stageView)
      // (the preamp: with the EQ it guards, and with the output, where the clipping guard lowers the volume)
      const at = key === 'preamp' ? 'eq out' : this.stageOf(key, o.at);
      const isOpen = this.open.has(key) || (this.full && at.split(' ').includes(selStage));
      const badge = h('span', { class: 'dsp-badge' }, { off: T('關閉', 'off'), paused: T('總開關已關'), idle: T('沒有作用'), on: T('作用中'), none: T('沒有改變'), unsup: T('不支援') }[state]);
      const no = null;   // (several cards to a small card now: the numbers are the small cards')
      const head = h('h3', null, no ? h('span', { class: 'dsp-no', 'aria-hidden': 'true' }, no) : null, title, badge, slotRow || null, h('span', { class: 'grow' }), h('span', { class: 'dsp-chev', 'aria-hidden': 'true' }), sw);
      head.onclick = e => { if (!e.target.closest('.switch, button, a, select, input, label') && !this.full) this.toggleOpen(key); };
      // turned on: unfolded, to set it
      // a card unfolded or folded just now, or switched on just now, plays it (once)
      const mv = this.moved && this.moved.key === key ? (this.moved.on ? ' unfold' : ' fold') : '';
      const el = h('section', { class: `dsp-card s-${state}` + (swOn === false || state === 'paused' || state === 'unsup' ? ' off' : '') + (isOpen ? ' open' : '') + mv + (this.lit === key ? ' lit' : ''),
        'data-key': key, 'data-at': at, 'data-name': o.name || (typeof title === 'string' ? title : title.textContent).split(/[：:]/)[0].trim() }, head);
      vi(el, ci++);
      // switched on: unfolded, to set it, and lit up once; switched off: folded away (capture: before the switch's own
      // handler draws the panel again)
      if (sw && swOn === false) el.addEventListener('click', e => { if (e.target === sw) { this.setOpen(key, true); this.lit = key; } }, true);
      if (sw && swOn === true) el.addEventListener('click', e => { if (e.target === sw) this.setOpen(key, false); }, true);
      if (state === 'idle') el.append(h('div', { class: 'dsp-why' }, o.idle));
      if (state === 'unsup') el.append(h('div', { class: 'dsp-why' }, T`目前的播放方案「${lack}」不支援這項，開著也不會作用。要用它請到「設定 › 音訊」換成 FFmpeg 播放方案。`));
      if (isOpen) el.append(...kids);
      // 放大: a folded card says what it does (its first hint), so the columns read without opening each
      else if (this.full) {
        const d = o.desc || (kids.find(k => k instanceof Element && k.classList.contains('dsp-hint')) || {}).textContent;
        if (d) el.append(h('div', { class: 'dsp-hint dsp-desc' }, d));
      }
      if (!isOpen && state !== 'off') el.append(h('button', { class: 'dsp-sum', onclick: () => this.toggleOpen(key) }, o.summary ? o.summary + ' ' : '', h('span', { class: 'dsp-more' }, T('（展開編輯 ▾）'))));
      return el;
    };
    const sw = (on, toggle, title) => h('span', { class: 'switch' + (on ? ' on' : ''), title, onclick: () => this.set(toggle, !on) });
    // a module's sliders and switches call its own set (it sends its own settings); let go / switched, the panel is drawn again
    // the value can be typed (a click on it); opt.typed: the slider position for a typed number, when it shows another
    // unit (a frequency on a log slider)
    // opt: typed (the slider position for a typed number, when it shows another unit: a frequency on a log slider),
    // def (a double-click), snaps (positions it holds on; 0 and def are always among them)
    const modSlide = (label, min, max, step, val, fmt, set, title, opt) => {
      const r = fineRange(h('input', { class: 'range', type: 'range', min, max, step, value: val }), opt || {});
      const v = h('span', { class: 'v num' }, fmt(val));
      r.oninput = () => { const x = r.exact != null ? r.exact : +r.value; set(x); v.textContent = fmt(x); };
      r.onchange = () => this.render();
      typeIn(v, n => { set(opt && opt.typed ? Math.max(min, Math.min(max, opt.typed(n))) : typedPos(n, min, max, step, fmt)); this.render(); });
      const [dn, up] = r.steppers();
      return h('div', { class: 'dsp-row dsp-slide' }, h('span', { class: 'dsp-lbl', title }, label), r, h('span', { class: 'dsp-val' }, dn, v, up));
    };
    const modSw = (on, toggle, title) => h('span', { class: 'switch' + (on ? ' on' : ''), title, onclick: () => { toggle(!on); this.render(); } });
    // a group: its name, a line on what it is, its cards
    const group = (label, desc, ...kids) => vi(h('div', { class: 'dsp-group' }, vi(h('div', { class: 'dsp-group-h' }, h('span', { class: 'dsp-group-n' }, label)), ci++),
      desc ? h('div', { class: 'dsp-group-d' }, desc) : null, ...kids), ci - 1);
    const mikuCards = [];

    /* ── EQ: one card, two views of the same bands. 基礎: 15 sliders. 進階: every band, in a module's editor when one
     * offers it (De-Asspy: channels, more filter types, solo, A/B, linear phase), else MIKU's own curve. ── */
    // 進階 comes with 設定 → 音訊 → 進階 DSP (De-Asspy); off, the card is the 15 sliders
    const advOk = !!App.settings.advancedDsp, view = advOk ? this.eqView() : 'basic';
    const eqMod = Object.entries(MikuExt.dsp).find(([, m]) => typeof m.eq === 'function');
    const allPresets = [...BUILTIN_PRESETS.map(p => ({ name: p.name, builtin: true, preampDb: 0, bands: p.bands.map(([type, fc, gain, q]) => ({ on: true, type, fc, gain, q })) })), ...(App.settings.presets || [])];
    // The built-in presets are chips in the card, where they always were (12-02: 「平直溫暖這些選項一樣放在原本的地方」):
    // they cannot be replaced. The dropdown beside the title holds the user's own saves only: pick one, 新增存檔 (always
    // a new one, 「這裡應該是新增新的設定」「不是蓋掉原本的」), and for the one picked 覆蓋 / rename / delete.
    const usePreset = p => this.set(c => {
      // 基礎 keeps its sliders: the preset's curve as slider positions
      c.bands = view === 'basic' ? geqBands(geqFit(p.bands)) : p.bands.map(b => ({ ...b }));
      if (!c.bands.length) c.bands = defaultBands();
      c.presetName = p.name; this.eqPicked = p.name; this.setOwn(p.builtin ? '' : p.name);
      if (p.preampDb) c.preampDb = p.preampDb;
      c.eqOn = true; this.sel = 0; this.eqUndo = null;
      // a module's bands saved with the preset (a preset without them: none; its other choices stay as they are)
      for (const [id, m] of this.eqExts()) this.extApply(id, m, p.ext && p.ext[id]);
    }, true);
    const pbtn = h('button', { class: 'dsp-slot-pick dsp-preset-pick', 'aria-haspopup': 'menu', title: T('你存的 EQ：換過去、新增、覆蓋、改名、刪除') },
      h('span', { class: 'dsp-slot-k' }, T('存檔')), h('span', { class: 'dsp-slot-n' }), h('span', { class: 'dsp-slot-dd', html: icon('down') }));
    pbtn.onclick = () => {
      // (every save the user made, one named like a built-in too: MIKU before 12-02 let a save be called 溫暖, and it
      // stays under that name; which of the two is chosen: isOwn)
      const mine = App.settings.presets || [], cur = this.isOwn(this.cfg.presetName || '') ? this.cfg.presetName : '';
      const items = mine.map(p => ({ label: p.name, icon: 'check', selected: p.name === cur, key: 'p:' + p.name, run: () => usePreset(p) }));
      if (items.length) items.push('-');
      items.push({ label: T('新增存檔…'), icon: 'plus', key: 'new', run: () => setTimeout(() => this.savePreset(pbtn), 180) });
      const picked = mine.some(p => p.name === cur) ? cur : mine.some(p => p.name === this.eqPicked) ? this.eqPicked : '';
      if (picked) items.push(...this.presetItems(picked, pbtn, picked !== cur));
      menu(items, pbtn, { refocus: () => document.querySelector('#dsp .dsp-preset-pick') });
    };
    const chips = h('div', { class: 'dsp-slots dsp-slots-row dsp-presets', 'data-slots': 'eq' }, pbtn);
    this.chips = chips;
    const builtins = h('div', { class: 'chips dsp-builtins' });
    for (const p of allPresets.filter(p => p.builtin)) builtins.append(h('button', { class: 'chip', 'data-name': p.name, onclick: () => usePreset(p) }, p.name));
    builtins.append(h('button', { class: 'chip dsp-custom', disabled: true }, T('自訂')));
    this.builtins = builtins;
    this.clip = h('div', { class: 'dsp-clip' });
    this.graph = null;

    const viewSeg = seg([['basic', T('基礎')], ['adv', T('進階')]], view, v => {
      if (v === 'adv' && !advOk) { toast(T('先到「設定 → 音訊」打開「進階 DSP」，就能用進階 EQ')); return this.render(); }
      this.setEqView(v); this.render();
    });
    if (!advOk) { const b = viewSeg.lastChild; b.classList.add('locked'); b.setAttribute('aria-disabled', 'true'); b.title = T('先到「設定 → 音訊」打開「進階 DSP」，就能用進階 EQ'); }
    // (no caption beside the tabs, 12-02: 「很多旁邊根本不用寫這些小字」: what each view is, is on its tab's tip)
    viewSeg.firstChild.title = T('15 段推桿，上下推就好');
    if (advOk) viewSeg.lastChild.title = eqMod ? T('每一段都能細調：類型、聲道、斜率、單獨聽、A/B') : T('每一段的類型、頻率、增益、Q');
    const eqKids = [h('div', { class: 'dsp-row dsp-eqview' }, viewSeg, builtins)];
    eqKids.unshift(chips);
    const actions = (...extra) => h('div', { class: 'dsp-row dsp-actions' }, ...extra,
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
    // (基礎: the notes under the faders share the row of 全部歸零, so the button stays in view in a short window)
    if (view === 'basic') { const g = this.graphicEq(); eqKids.push(g, this.clip, actions(...(this.geqNotes.length ? [h('div', { class: 'geq-notes' }, ...this.geqNotes)] : []))); }
    else if (modEq) eqKids.push(modEq, this.shiftRow(), this.clip, actions(io()), ...[this.undoRow()].filter(Boolean));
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
      graph.title = T('拖曳圓點調整頻率與增益，滾輪調 Q，在曲線空白處點兩下新增頻段。');
      eqKids.push(graph, this.shiftRow(), this.clip);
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
    // a module's own EQ bands (De-Asspy: per channel, notch…) play on: the card does not say "nothing" without them
    let extEq = 0;
    for (const [id, m] of this.eqExts()) { const st = this.extState(id, m); extEq += (st && st.bands || []).filter(b => b.on !== false).length; }
    const bandTxt = b => ['LP', 'HP'].includes(normType(b.type)) ? `${normType(b.type)} ${fmtHz(b.fc)}` : `${fmtHz(b.fc)} ${b.gain > 0 ? '+' : ''}${+(+b.gain).toFixed(1)} dB`;
    const eqSum = (cfg.presetName ? cfg.presetName + ' · ' : '') + (isGraphic(cfg.bands) ? T('15 段推桿') : eqBands.slice(0, 4).map(bandTxt).join(' · ') + (eqBands.length > 4 ? ' …' : ''));
    mikuCards.push(card(live && cfg.eqOn && eqBands.length > 0, T('參數等化器'), sw(!!cfg.eqOn, c => { c.eqOn = !c.eqOn; }, T('啟用 EQ')), ...eqKids,
      { key: 'eq', summary: eqSum, idle: cfg.eqOn && !eqBands.length ? (extEq ? T`這裡的頻段都是 0 dB；另外 ${extEq} 段進階頻段在 De-Asspy 裡作用。` : T('所有頻段都是 0 dB，聲音和原本一樣。')) : '' }));

    /* ── preamp: automatic (lowers the volume ceiling as needed) or a fixed value ── */
    const boost = eqMaxDb(cfg), daphne = (App.settings.audioCore || 'miku') === 'daphne', pre = cfg.preampDb || 0;
    const preamp = fineRange(h('input', { class: 'range', type: 'range', min: -24, max: 6, step: 0.1, value: pre, disabled: cfg.autoPreamp }), { def: 0, snaps: [-3, -6, -9, -12] });
    const preampVal = h('span', { class: 'v num' }, cfg.autoPreamp ? autoPreampText(cfg) : `${pre.toFixed(1)} dB`);
    preamp.oninput = () => { cfg.preampDb = preamp.exact != null ? preamp.exact : +preamp.value; preampVal.textContent = `${cfg.preampDb.toFixed(1)} dB`; this.push(); this.graphSoon(); };
    preamp.onchange = () => this.render();
    if (!cfg.autoPreamp) typeIn(preampVal, n => this.set(c => { c.preampDb = Math.max(-24, Math.min(6, Math.round(n * 10) / 10)); }));
    this.preampVal = preampVal;
    let preIdle = '';
    if (cfg.autoPreamp ? !cfg.eqOn && !cfg.loudnessOn : !cfg.eqOn) preIdle = T('等化器關著，前級增益不作用。');
    else if (cfg.autoPreamp) { if (boost < 0.05) preIdle = T('EQ 沒有提升任何頻率，不需要降音量。'); }
    else if (daphne && daphneCut(cfg) >= 0.05 && pre > -daphneCut(cfg)) preIdle = T`Daphne 核心一定防削波，實際仍會降 −${daphneCut(cfg).toFixed(1)} dB（已扣掉音量留的空間）；手動只能設得更低。`;
    else if (Math.abs(pre) < 0.05) preIdle = boost >= 0.05 && !daphne ? T`最大增益 +${boost.toFixed(1)} dB，可能削波；建議設 −${boost.toFixed(1)} dB 或改用自動。` : T('0 dB，不改變音量。');
    const pick = (o, keys) => Object.fromEntries(keys.map(k => [k, o[k] ?? DSP_DEFAULTS[k]]));
    const part = (key, keys) => this.slotBar(key, () => pick(cfg, keys), v => { for (const k of keys) if (k in v) cfg[k] = v[k]; });
    mikuCards.push(card(!preIdle, cfg.autoPreamp ? T('前級增益：自動防削波') : T`前級增益：手動 ${pre.toFixed(1)} dB`, null,
      // the mode, then (manual) the slider with its value beside it, or (automatic) what it does now
      h('div', { class: 'dsp-row dsp-preamp' },
        seg([['auto', T('自動防削波')], ['man', T('手動')]], cfg.autoPreamp ? 'auto' : 'man', v => this.set(c => { c.autoPreamp = v === 'auto'; }))),
      cfg.autoPreamp ? h('div', { class: 'dsp-row dsp-preamp-now' }, h('span', { class: 'dsp-lbl' }, T('目前')), preampVal)
        : h('div', { class: 'dsp-row dsp-slide' }, h('span', { class: 'dsp-lbl' }, T('降低')), preamp, h('span', { class: 'dsp-val' }, ...(([a, b]) => [a, preampVal, b])(preamp.steppers()))),
      h('div', { class: 'dsp-hint' }, T('EQ 提升的頻率可能讓聲音超過最大音量（削波）。自動：只在音量不夠空間時才壓低；手動：固定降低。')),
      part('preamp', ['autoPreamp', 'preampDb']),
      { key: 'preamp', summary: cfg.autoPreamp ? autoPreampText(cfg) : `${pre.toFixed(1)} dB`, idle: preIdle }));

    /** label | slider | value; a change redraws the panel when the slider is let go (the summary line follows). */
    const slide = (label, min, max, step, val, fmt, set, title, opt) => {
      const r = fineRange(h('input', { class: 'range', type: 'range', min, max, step, value: val }), opt || {});
      const v = h('span', { class: 'v num' }, fmt(val));
      r.oninput = () => { const x = r.exact != null ? r.exact : +r.value; set(x); v.textContent = fmt(x); this.push(); };
      r.onchange = () => this.render();
      typeIn(v, n => { set(typedPos(n, min, max, step, fmt)); this.push(); this.render(); });
      const [dn, up] = r.steppers();
      return h('div', { class: 'dsp-row dsp-slide' }, h('span', { class: 'dsp-lbl', title }, label), r, h('span', { class: 'dsp-val' }, dn, v, up));
    };

    /* ── loudness ── */
    const loud = cfg.loudness ?? 50;
    const loudKids = [h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('小聲聽的時候，人耳對低音和高音比較不敏感。打開後補一點回來，聲音比較飽滿；音量越小可以調越強。'))];
    if (cfg.loudnessOn) loudKids.push(slide(T('強度'), 0, 100, 1, loud, v => `${Math.round(v)}%`, v => cfg.loudness = v, T('100% = 低音 +8 dB、高音 +4 dB'), { def: 50, snaps: [25, 75, 100] }));
    loudKids.push(part('loud', ['loudnessOn', 'loudness']));
    mikuCards.push(card(live && cfg.loudnessOn && loud > 0, T('響度補償'), sw(!!cfg.loudnessOn, c => { c.loudnessOn = !c.loudnessOn; }), ...loudKids,
      { key: 'loud', summary: T`強度 ${Math.round(loud)}%`, idle: cfg.loudnessOn && loud <= 0 ? T('強度 0%，聲音不變。') : '' }));

    /* ── crossfeed ── */
    const cf = cfg.crossfeed;
    const cfKids = [h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('模擬喇叭聆聽，減輕耳機的極端左右分離'))];
    if (cf.on) {
      const pc = h('div', { class: 'chips', style: { margin: '8px 0 4px' } });
      CROSSFEED_PRESETS.forEach(([n, fc, feed]) => pc.append(h('button', { class: 'chip' + (cf.fc === fc && cf.feed === feed ? ' on' : ''), onclick: () => this.set(c => { c.crossfeed.fc = fc; c.crossfeed.feed = feed; }, true) }, n)));
      cfKids.push(pc);
      cfKids.push(slide(T('截止頻率'), 300, 2000, 10, cf.fc, v => `${v} Hz`, v => cf.fc = v, '', { def: 700, snaps: [500, 1000, 1500] }));
      // how much the other ear hears (dB below this one, in the lows): more to the right is more, like speakers
      // (the stored `feed` is that attenuation, so a larger number was less crossfeed: the slider shows it as -dB)
      cfKids.push(slide(T('對側音量'), -15, -1, 0.5, -cf.feed, v => `−${Math.abs(+v).toFixed(1)} dB`, v => cf.feed = -v,
        T('另一耳聽到的低頻比這一耳小多少：越往右越多、越像喇叭'), { def: -6, snaps: [-9.5, -6, -4.5] }));
    }
    cfKids.push(this.slotBar('cf', () => ({ ...DSP_DEFAULTS.crossfeed, ...cf }), v => { cfg.crossfeed = { ...cfg.crossfeed, ...v }; if (v.on) cfg.enabled = true; }));
    const cfPreset = CROSSFEED_PRESETS.find(([, fc, feed]) => cf.fc === fc && cf.feed === feed);
    mikuCards.push(card(live && cf.on, 'Crossfeed', sw(!!cf.on, c => { c.crossfeed.on = !c.crossfeed.on; }), ...cfKids,
      { key: 'cf', name: 'Crossfeed', summary: (cfPreset ? cfPreset[0] + ' · ' : '') + `${cf.fc} Hz · −${(+cf.feed).toFixed(1)} dB` }));

    /* ── channels: balance, width, mono, swap, polarity, delay ── */
    const balTxt = v => Math.abs(v) < 0.005 ? T('置中') : (v < 0 ? T`左 ${Math.round(-v * 100)}` : T`右 ${Math.round(v * 100)}`);
    const bal = fineRange(h('input', { class: 'range', type: 'range', min: -1, max: 1, step: 0.01, value: cfg.balance || 0 }), { def: 0, snaps: [-0.5, 0.5] });
    // the value is also the way back to the middle: a click on it (or a double-click on the slider)
    const balV = h('button', { class: 'v num dsp-center', title: T('點一下回到中間'), onclick: () => this.set(c => { c.balance = 0; }) }, balTxt(cfg.balance || 0));
    bal.oninput = () => { const v = Math.abs(+bal.value) < 0.02 ? 0 : +bal.value; cfg.balance = v; balV.textContent = balTxt(v); if (v) cfg.enabled = true; this.push(); };
    bal.onchange = () => this.render();
    bal.ondblclick = () => this.set(c => { c.balance = 0; });
    const opt = (name, desc, on, toggle) => h('div', { class: 'dsp-row dsp-opt' }, h('div', { class: 'dsp-opt-t' }, h('span', { class: 'dsp-opt-n' }, name), h('small', { class: 'muted' }, desc)), sw(on, toggle));
    // mono downmix: (L+R)/2 on both sides, so the sum never clips. A DSP effect like the others: the master switch and
    // Bit-perfect (which turns DSP off) turn it off too.
    const width = slide(T('立體聲寬度'), 0, 200, 5, cfg.width ?? 100, v => +v === 100 ? T('原始') : `${Math.round(v)}%`, v => { cfg.width = v; if (v !== 100) cfg.enabled = true; }, T('0% 是單聲道，100% 是原本的寬度，超過 100% 更寬'), { def: 100, snaps: [0, 50, 150, 200] });
    if (cfg.mono) { width.classList.add('dsp-dim'); width.title = T('單聲道開著時不作用'); }
    const ms = v => `${(+v).toFixed(1)} ms`;
    const chNow = this.chItems();
    mikuCards.push(card(live && chNow.length > 0, chNow.length ? T`聲道：${chNow.join('、')}` : T('聲道'), null,
      h('div', { class: 'dsp-row dsp-slide' }, h('span', { class: 'dsp-lbl' }, T('左右平衡')), bal, h('span', { class: 'dsp-val' }, ...(([a, b]) => [a, balV, b])(bal.steppers()))),
      width,
      opt(T('單聲道'), T('左右混成一個聲道，適合只戴一耳或單顆喇叭'), !!cfg.mono, c => { c.mono = !c.mono; }),
      opt(T('左右互換'), T('左右聲道對調，耳機或喇叭線接反時用'), !!cfg.swap, c => { c.swap = !c.swap; }),
      opt(T('極性反轉'), T('把波形上下翻轉。一般不需要，只有錄音極性相反時才用。'), !!cfg.invert, c => { c.invert = !c.invert; }),
      h('div', { class: 'dsp-sub' }, T('聲道延遲'), h('small', { class: 'muted' }, T('離你比較近的那顆喇叭加一點延遲。1 ms 大約是 34 公分。'))),
      slide(T('左聲道'), 0, 20, 0.1, cfg.delayL || 0, ms, v => { cfg.delayL = v; if (v) cfg.enabled = true; }, '', { def: 0, snaps: [1, 2, 5, 10] }),
      slide(T('右聲道'), 0, 20, 0.1, cfg.delayR || 0, ms, v => { cfg.delayR = v; if (v) cfg.enabled = true; }, '', { def: 0, snaps: [1, 2, 5, 10] }),
      part('ch', ['balance', 'width', 'mono', 'swap', 'invert', 'delayL', 'delayR']),
      { key: 'ch', summary: T('平衡、寬度、單聲道、互換、極性、延遲'), desc: T('調整左右聲道的平衡、寬度和延遲，或混成單聲道、左右互換、反轉極性。') }));

    /* ── limiter ── */
    mikuCards.push(card(live && cfg.limiter, T('限制器'), sw(!!cfg.limiter, c => { c.limiter = !c.limiter; }),
      h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('聲音快要超過最大音量時，柔和地壓下來，不會出現劈啪的爆音。平常聽不出差別。')),
      { key: 'lim', name: T('限制器'), summary: T('只在快要削波時才作用') }));
    const miku = group(T('MIKU 基本 DSP'), T('MIKU 內建的效果，從上到下就是處理順序。'), ...mikuCards);
    miku.classList.add('dsp-miku');
    body.append(miku);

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
        // slots(kind, get, apply, label?): a card's own 存檔 row (kept under mod:<id>:<kind>)
        const slots = (kind, get, apply, label) => this.slotBar(`mod:${id}:${kind}`, get, apply, label);
        try { m.draw(box, { v: this.v, card, sw: msw, slide: mslide, head: ghead, live, slots, redraw: () => this.render(),
          // (Dsp.v 4) a line about the module as a whole (its delay): the tip of the panel's title, which carries its name
          note: t => { if (h2 && t) h2.title = t + '\n' + h2.title; } }); } catch (e) { console.error('[ext] dsp', id, e); }
        inMod = false;
        // under its head: where it runs
        const hd = box.querySelector(':scope > .dsp-group-h');
        if (hd) hd.after(h('div', { class: 'dsp-group-d' }, T('擴充的進階效果，在 MIKU 基本 DSP 之後、音量之前處理。')));
        body.append(box);
      }
    }

    // no module with a stage: where the heavier tools come from
    if (!mods.length) body.append(h('div', { class: 'dsp-foot' }, T('線性相位 EQ、IR 摺積、分聲道 EQ 和多頻段壓縮在「De-Asspy」擴充套件裡。'),
      h('button', { class: 'btn small ghost', onclick: () => { Drawer.close(); go('#/settings/other'); } }, T('前往'))));
    // the Bit-perfect switch lives with the output settings: say where, since it also turns DSP off
    body.append(h('div', { class: 'dsp-foot' }, T('要完全原音輸出（Bit-perfect），到「設定 › 音訊」按「套用 Bit-perfect 設定」。'),
      h('button', { class: 'btn small ghost', onclick: () => { Drawer.close(); go('#/settings/audio'); } }, T('前往'))));

    if (this.full) this.stageView(body, selStage);
    else this.syncNodes(body);   // the side panel: the cards stay drawn (hidden) for their switches
    this.moved = null; this.lit = null;
    this.markPreset();
    body.scrollTop = top;
    if (!body._edges) { body._edges = true; body.addEventListener('scroll', () => this.edges(), { passive: true }); new ResizeObserver(() => this.edges()).observe(body); }
    this.edges();
    requestAnimationFrame(() => this.drawGraph());
  },
  /** 放大: what scrolls fades at the panel's edges (app.css #dsp.full::before / ::after): whether there is more above and below. */
  edges() {
    const b = $('#dsp-body'), d = $('#dsp'); if (!b || !d) return;
    const up = b.scrollTop > 2, end = b.scrollTop + b.clientHeight >= b.scrollHeight - 2;
    if (d.classList.contains('scrolled') !== up) d.classList.toggle('scrolled', up);
    if (d.classList.contains('at-end') !== end) d.classList.toggle('at-end', end);
    if (this.headH !== b.offsetTop) { this.headH = b.offsetTop; d.style.setProperty('--dsp-head-h', b.offsetTop + 'px'); }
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
    const drawNow = () => {
      const bands = isGraphic(cfg.bands) ? cfg.bands : geqBands(gains), L = Math.log(GEQ[14] / GEQ[0]);
      // the response sampled on the log axis (96 points, about 7 a band; 11 px apart at 放大's width), drawn through them as
      // a smooth curve (Catmull-Rom as cubic Béziers), so no straight pieces and kinks show
      const N = 96, x = [], y = [];
      for (let k = 0; k <= N; k++) {
        x.push(k / N * 150);
        y.push(pct(Math.max(-GEQ_MAX, Math.min(GEQ_MAX, curveDb(bands, GEQ[0] * Math.exp(((x[k] / 10) - 0.5) / 14 * L))))));
      }
      const r = v => v.toFixed(2);
      let d = `M${r(x[0])} ${r(y[0])}`;
      for (let k = 0; k < N; k++) {
        const a = Math.max(0, k - 1), c = Math.min(N, k + 2);
        d += `C${r(x[k] + (x[k + 1] - x[a]) / 6)} ${r(y[k] + (y[k + 1] - y[a]) / 6)} ${r(x[k + 1] - (x[c] - x[k]) / 6)} ${r(y[k + 1] - (y[c] - y[k]) / 6)} ${r(x[k + 1])} ${r(y[k + 1])}`;
      }
      path.setAttribute('d', d);
    };
    // while a slider moves: drawn once a frame, however many moves come in it (a fast mouse sends several)
    let curveRaf = 0;
    const drawCurve = () => { if (!curveRaf) curveRaf = requestAnimationFrame(() => { curveRaf = 0; drawNow(); }); };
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
    const cols = h('div', { class: 'geq-cols' }), setters = [], placeAll = [];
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
      // quiet: one of many moved together (整體): the curve and the engine once, after them all
      const setV = (v, q = 0.5, quiet) => {
        v = +(Math.round(Math.max(-GEQ_MAX, Math.min(GEQ_MAX, v)) / q) * q).toFixed(1) || 0;
        if (v === gains[i] && isGraphic(cfg.bands)) return;
        own(); gains[i] = v; cfg.bands[i].gain = v; place(v);
        cfg.presetName = '';
        if (!quiet) { drawCurve(); this.push(); this.graphSoon(); }   // (the preset chips follow when let go)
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
      // (no wheel: over the faders the wheel scrolls the panel, 12-01)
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
      setters[i] = (v, q) => setV(v, q, true);
      cols.append(col);
    });
    drawNow();
    box.append(h('div', { class: 'geq-row' },
      h('div', { class: 'geq-plot' }, svg, h('div', { class: 'geq-scale num', 'aria-hidden': 'true' }, h('span', null, '+12'), h('span', null, '0'), h('span', null, '−12')), cols),
      this.geqAll(gains, setters, () => { drawCurve(); this.push(); this.graphSoon(); }, done)));
    const kids = [box], notes = this.geqNotes = [];
    if (this.eqUndo) kids.push(this.undoRow());
    else if (custom) notes.push(h('div', { class: 'dsp-hint' }, T('目前是進階的自訂設定，推桿顯示的是最接近的樣子；推動任一個就會換成 15 段推桿（可以復原）。')));
    // bands only 進階 shows (one channel, M / S, notch…) play on with the sliders: say so
    let more = 0;
    for (const [id, m] of this.eqExts()) { const st = this.extState(id, m); more += (st && st.bands || []).filter(b => b.on !== false).length; }
    if (more) notes.push(h('div', { class: 'dsp-hint geq-more' }, T`另外還有 ${more} 段進階頻段（分聲道、陷波等）也在作用，要到「進階」調整；「全部歸零」會一起清掉。`));
    const wrap = h('div', { class: 'geq-wrap' }, ...kids);
    return wrap;
  },

  /**
   * 整體: the whole curve up or down at once, its shape kept. A slider beside the 15 showing their average; a drag, the
   * wheel, the arrow keys or a typed number move every slider by the same amount (as far as the highest and the lowest
   * can go). 0.5 dB steps, Shift 0.1 dB.
   */
  geqAll(gains, setters, moved, done) {
    const mean = () => gains.reduce((a, b) => a + b, 0) / gains.length;
    const val = h('span', { class: 'geq-v num' }), fill = h('b', { class: 'geq-fill' }), thumb = h('i', { class: 'geq-thumb' });
    const track = h('div', { class: 'geq-track', tabindex: 0, role: 'slider', 'aria-label': T('整條曲線'), 'aria-valuemin': -GEQ_MAX, 'aria-valuemax': GEQ_MAX }, h('span', { class: 'geq-mid' }), fill, thumb);
    const place = () => {
      const v = mean();
      thumb.style.setProperty('--v', (v / GEQ_MAX).toFixed(4));
      fill.style.transform = `scaleY(${(Math.abs(v) / GEQ_MAX).toFixed(4)})`;
      fill.classList.toggle('cut', v < 0);
      setText(val, Math.abs(v) < 0.05 ? '0' : (v > 0 ? '+' : '') + v.toFixed(1).replace(/\.0$/, ''));
      track.setAttribute('aria-valuenow', v.toFixed(1));
    };
    // every slider by d from where they were (from: their gains when the move began), as far as the ends allow
    const shift = (from, d, q) => {
      d = Math.max(-GEQ_MAX - Math.min(...from), Math.min(GEQ_MAX - Math.max(...from), d));
      d = Math.round(d / q) * q;
      from.forEach((g, i) => setters[i](g + d, 0.1));
      moved(); place();
    };
    const col = h('div', { class: 'geq-col geq-all', title: T('整條曲線一起上下移動，形狀不變（Shift 微調）') }, val, track, h('span', { class: 'geq-f' }, T('整體')));
    col.onpointerdown = e => {
      if (e.button !== 0 || e.target.closest('.geq-v')) return;
      e.preventDefault(); track.focus({ preventScroll: true }); col.setPointerCapture(e.pointerId); track.classList.add('drag');
      const r = track.getBoundingClientRect(), per = 2 * GEQ_MAX / r.height;
      let from = gains.slice(), y0 = e.clientY, fine = e.shiftKey, acc = 0;
      col.onpointermove = ev => {
        if (ev.shiftKey !== fine) { fine = ev.shiftKey; from = gains.slice(); y0 = ev.clientY; acc = 0; }
        acc = (y0 - ev.clientY) * per * (fine ? 0.1 : 1);
        shift(from, acc, fine ? 0.1 : 0.5);
      };
      col.onpointerup = col.onpointercancel = () => { col.onpointermove = col.onpointerup = col.onpointercancel = null; track.classList.remove('drag'); done(); };
    };
    const typeVal = typeIn(val, n => { shift(gains.slice(), n - mean(), 0.1); done(); }, { tab: false });
    track.onkeydown = e => {
      if (e.key === 'Enter') return typeVal(e);
      const d = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
      if (d == null) return;
      e.preventDefault(); shift(gains.slice(), d * (e.shiftKey ? 0.1 : 0.5), e.shiftKey ? 0.1 : 0.5); done();
    };
    place();
    return col;
  },

  /** 進階: every band with a level (peaking, shelves) up or down by d dB, MIKU's and the modules' (the curve's shape kept). */
  shiftAll(d) {
    const lvl = t => ['PK', 'LSC', 'HSC'].includes(normType(t));
    const cl = (g, m) => Math.round(Math.max(-m, Math.min(m, g + d)) * 10) / 10;
    for (const b of this.cfg.bands) if (lvl(b.type)) b.gain = cl(+b.gain || 0, 24);
    for (const [id, m] of this.eqExts()) {
      const st = this.extState(id, m);
      if (!st || !st.bands) continue;
      this.extApply(id, m, { ...st, bands: st.bands.map(b => lvl(b.type) ? { ...b, gain: cl(+b.gain || 0, 24) } : b) });
    }
    this.cfg.presetName = '';
    this.cfg.eqOn = true; this.cfg.enabled = true;
    this.push(); this.render();
  },
  /** The 整體 row under 進階's curve: − / ＋ (0.5 dB, Shift 0.1) and a typed amount. */
  shiftRow() {
    const btn = (sign, txt) => h('button', { class: 'btn small ghost', title: T('Shift：0.1 dB'), onclick: e => this.shiftAll(sign * (e.shiftKey ? 0.1 : 0.5)) }, txt);
    const amt = h('span', { class: 'v num' }, '0 dB');
    typeIn(amt, n => { if (n) this.shiftAll(n); });
    return h('div', { class: 'dsp-row dsp-shift' }, h('span', { class: 'dsp-lbl', title: T('整條曲線一起上下移動，形狀不變') }, T('整體')),
      btn(-1, '− 0.5 dB'), btn(1, '+ 0.5 dB'), h('span', { class: 'muted dsp-shift-t' }, T('移動')), amt, h('span', { class: 'grow' }));
  },

  /** The chosen preset: a built-in's chip lit, or the user's own save named on the dropdown (… 已修改 when its bands were
   * changed by hand); neither: the 自訂 chip. */
  markPreset() {
    if (!this.chips || !this.chips.isConnected) return;
    const n = this.cfg.presetName || '', mine = App.settings.presets || [];
    const p = this.chips.querySelector('.dsp-slot-pick'), t = p.querySelector('.dsp-slot-n');
    const own = this.isOwn(n);
    if (own) this.eqPicked = n; else if (n) this.eqPicked = '';
    const was = !n && this.eqPicked && mine.some(x => x.name === this.eqPicked) ? this.eqPicked : '';
    t.textContent = own ? n : was ? T`${was}（已修改）` : '';
    p.classList.toggle('on', own);
    let hit = false;
    if (this.builtins) {
      for (const c of this.builtins.children) { const on = !!n && !own && c.dataset.name === n; hit = hit || on; c.classList.toggle('on', on); }
      this.builtins.lastChild.classList.toggle('on', !hit && !own);
    }
  },
  /** Whether the chosen preset `name` is the user's own save. A save made before 12-02 can carry a built-in's name
   * (溫暖) and stays under it, and the settings keep the name alone. What plays tells the two apart when it is one's
   * curve and not the other's (as chosen in 進階, or as 基礎's sliders); when that cannot tell: the one last picked here
   * (setOwn), and with no pick yet (an upgrade) the user's own. */
  isOwn(name) {
    const mine = name && (App.settings.presets || []).find(x => x.name === name);
    if (!mine) return false;
    const b = BUILTIN_PRESETS.find(x => x.name === name);
    if (!b) return true;
    const live = l => (l || []).filter(x => x.on !== false && !isIdentity(x)), cur = live(this.cfg.bands);
    const same = (x, y) => x.length === y.length && x.every((v, k) => normType(v.type) === normType(y[k].type) && Math.abs(v.fc - y[k].fc) < 0.5 && Math.abs(v.gain - y[k].gain) < 0.05 && Math.abs((v.q || 0.707) - (y[k].q || 0.707)) < 0.005);
    const is = bands => same(cur, live(bands)) || same(cur, live(geqBands(geqFit(bands || []))));
    const u = is(mine.bands), i = is(b.bands.map(([type, fc, gain, q]) => ({ on: true, type, fc, gain, q })));
    if (u !== i) return u;
    let own = this.eqOwn;
    if (own === undefined) { try { own = localStorage.getItem('miku.dsp.eqOwn'); } catch { own = null; } }
    return own == null || own === name;
  },
  setOwn(name) { this.eqOwn = name; try { localStorage.setItem('miku.dsp.eqOwn', name); } catch { } },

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
    const slider = (min, max, step, val, oninput, opt) => { const r = fineRange(h('input', { class: 'range', type: 'range', min, max, step, value: val }), opt); r.oninput = () => { oninput(r.exact != null ? r.exact : +r.value); this.edited(); this.syncEditor(r); }; return r; };
    const qPos = q => Math.log(q / 0.1) / Math.log(200) * 1000;
    // held on the standard frequencies, 0 dB and the common widths
    const fS = slider(0, 1000, 1, fToPos(b.fc), v => b.fc = posToF(v), { snaps: ISO_F.map(fToPos) });
    const gS = slider(-15, 15, 0.1, b.gain, v => b.gain = v, { def: 0, snaps: [-12, -6, -3, 3, 6, 12] });
    const qS = slider(0, 1000, 1, Math.round(qPos(b.q)), v => b.q = Math.round(0.1 * Math.pow(200, v / 1000) * 100) / 100, { def: qPos(1), snaps: Q_SNAPS.map(qPos) });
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

  /* ── 存檔位 (12-01: 「dsp應該要有好幾個存檔吧」「各種參數也要有分別存檔位」): the whole chain (MIKU's settings and
   * every module's, dspPanel saveState / loadState) and each effect on its own, saved under names. Kept with the
   * settings: dspSlots = { all: [{ name, v }], parts: { [kind]: [{ name, v }] } }. ── */
  slotList(kind) { const d = App.settings.dspSlots || {}; return (kind === 'all' ? d.all : (d.parts || {})[kind]) || []; },
  slotSave(kind, list) {
    const d = App.settings.dspSlots = { ...(App.settings.dspSlots || {}) };
    if (kind === 'all') d.all = list; else d.parts = { ...(d.parts || {}), [kind]: list };
    Host.call('dspSlots', d);
  },
  /** A dropdown of saved slots (12-02: 「這應該是一個下拉選單」「讓人困惑」): the button says which save the settings are
   * now (or the one last picked, 已修改, or 未存檔); its menu lists the saves (a click: back to it), saves the settings
   * as they are now under a new name, and overwrites, renames or deletes the one picked. In a card it is that card's
   * own row (「這一項的存檔」), set off by a line; the whole chain's sits in the panel's head (`id`).
   * get() → the settings as JSON; apply(v) sets them (the panel is pushed and drawn after). */
  /** A name no other save has (12-02: saving or renaming onto an existing name used to replace that save without a
   * word): 「夜」 taken → 「夜 (2)」. Only 用目前的…覆蓋 replaces a save. */
  freeName(want, taken) {
    if (!taken.includes(want)) return want;
    const base = want.replace(/ \(\d+\)$/, '');
    for (let n = 2; ; n++) if (!taken.includes(`${base} (${n})`)) return `${base} (${n})`;
  },
  slotBar(kind, get, apply, label, id) {
    const clone = v => JSON.parse(JSON.stringify(v)), list = this.slotList(kind);
    let now = ''; try { now = JSON.stringify(get()); } catch { }
    const picked = this.slotPicked || (this.slotPicked = {});
    const same = list.find(x => JSON.stringify(x.v) === now);
    if (same) picked[kind] = same.name;
    const last = same ? same.name : list.some(x => x.name === picked[kind]) ? picked[kind] : '';
    const text = same ? same.name : last ? T`${last}（已修改）` : '';
    const all = kind === 'all';
    const btn = h('button', { class: 'dsp-slot-pick' + (same ? ' on' : ''), 'aria-haspopup': 'menu',
      title: all ? T('把所有 DSP 效果（MIKU 和擴充）的設定存成一組，或換成存過的一組') : T('只存、只換這一項的設定') },
      h('span', { class: 'dsp-slot-k' }, all ? label : T('存檔')), text ? h('span', { class: 'dsp-slot-n' }, text) : null, h('span', { class: 'dsp-slot-dd', html: icon('down') }));
    const save = want => {
      const l = this.slotList(kind), name = this.freeName(want, l.map(y => y.name));
      this.slotSave(kind, [...l, { name, v: clone(get()) }]);
      picked[kind] = name; this.render(); toast(name === want ? T`已存成「${name}」` : T`已經有「${want}」，存成「${name}」`);
    };
    btn.onclick = () => {
      const items = list.map(x => ({ label: x.name, icon: 'check', selected: x === same, run: () => {
        try { apply(clone(x.v)); } catch (err) { console.error('[dsp] slot', kind, err); }
        picked[kind] = x.name; this.push(); this.render(); toast(T`已套用「${x.name}」`);
      } }));
      if (items.length) items.push('-');
      items.push({ label: T('新增存檔…'), icon: 'plus', key: 'new', run: () => setTimeout(() => this.askName(btn, T('存檔名稱'), T`存檔 ${this.slotList(kind).length + 1}`, save), 180) });
      if (last) items.push(...this.slotItems(kind, last, btn, get, !same));
      menu(items, btn, { refocus: () => document.querySelector(`#dsp [data-slots="${kind}"] .dsp-slot-pick`) });
    };
    const bar = h('div', { class: 'dsp-slots' + (all ? ' dsp-slots-all' : ' dsp-slots-row'), 'data-slots': kind, id: id || null },
      all ? null : h('span', { class: 'dsp-slots-l' }, label || T('這一項的存檔')), btn);
    return bar;
  },
  /** The picked save's actions in the dropdown: overwrite (when the settings differ), rename, delete (undo in the toast). */
  slotItems(kind, name, anchor, get, changed) {
    const list = () => this.slotList(kind);
    return [
      changed && { label: T`用目前的設定覆蓋「${name}」`, icon: 'check', key: 'over', run: () => { this.slotSave(kind, list().map(y => y.name === name ? { name, v: JSON.parse(JSON.stringify(get())) } : y)); this.render(); toast(T`已更新「${name}」`); } },
      { label: T`重新命名「${name}」…`, icon: 'note', key: 'rename', run: () => setTimeout(() => this.askName(anchor, T('重新命名存檔'), name, to => {
        if (to === name) return;
        const l = list(), x = l.find(y => y.name === name);
        if (!x) return;
        const free = this.freeName(to, l.filter(y => y !== x).map(y => y.name));
        this.slotSave(kind, l.map(y => y === x ? { name: free, v: x.v } : y));
        if (this.slotPicked && this.slotPicked[kind] === name) this.slotPicked[kind] = free;
        this.render();
        if (free !== to) toast(T`已經有「${to}」，改名成「${free}」`);
      }), 180) },
      { label: T`刪除「${name}」`, icon: 'trash', key: 'delete', run: () => {
        const l = list(), i = l.findIndex(y => y.name === name);
        if (i < 0) return;
        this.slotSave(kind, l.filter((y, k) => k !== i)); this.render();
        toast(T`已刪除「${name}」（點這裡復原）`, { undo: () => { const n = [...this.slotList(kind)]; n.splice(Math.min(i, n.length), 0, { ...l[i], name: this.freeName(name, n.map(y => y.name)) }); this.slotSave(kind, n); this.render(); } });
      } },
    ];
  },
  /** A name for a save (Electron has no prompt()): the small box playlists use. */
  askName(anchor, title, initial, done) {
    Playlists.askName(anchor, title, initial, done);
    const inp = document.querySelector('.pl-name .pick-q'); if (inp) inp.placeholder = T('存檔名稱');
  },
  /** The whole chain as one save: MIKU's settings and each module's own (a module without saveState: not kept). */
  allState() {
    const cfg = JSON.parse(JSON.stringify({ ...DSP_DEFAULTS, ...this.cfg })); delete cfg.compare;
    const ext = {};
    for (const [id, m] of Object.entries(MikuExt.dsp)) if (typeof m.saveState === 'function') { try { const st = m.saveState(); if (st != null) ext[id] = JSON.parse(JSON.stringify(st)); } catch (e) { console.error('[ext] dsp saveState', id, e); } }
    return { cfg, ext };
  },
  allApply(v) {
    if (!v || !v.cfg) return;
    const cfg = this.cfg;
    for (const [k, x] of Object.entries(v.cfg)) if (k !== 'compare') cfg[k] = x;
    for (const [id, m] of Object.entries(MikuExt.dsp)) if (typeof m.loadState === 'function' && v.ext && v.ext[id] != null) { try { m.loadState(JSON.parse(JSON.stringify(v.ext[id]))); } catch (e) { console.error('[ext] dsp loadState', id, e); } }
    this.eqUndo = null; this.sel = 0;
  },

  savePreset(anchor) {
    // a new preset never replaces one: a name taken (a built-in's too) gets a number; 用目前的 EQ 覆蓋 is the way to replace
    this.askName(anchor || $('#dsp-body'), T('預設名稱'), this.cfg.presetName || T('我的 EQ'), want => {
      const name = this.freeName(want, this.presetNames());
      this.putPreset(name, name === want ? '' : T`已經有「${want}」，存成「${name}」`);
    });
  },
  presetNames(but) { return [...BUILTIN_PRESETS.map(p => p.name), ...(App.settings.presets || []).filter(p => p !== but).map(p => p.name)]; },
  putPreset(name, said) {
    const list = [...(App.settings.presets || [])], at = list.findIndex(p => p.name === name);
    const p = { name, preampDb: this.cfg.autoPreamp ? 0 : this.cfg.preampDb, bands: this.cfg.bands.map(b => ({ ...b })) };
    // the modules' parts of the EQ (De-Asspy: its bands, linear phase), so the preset sounds the same when chosen
    for (const [id, m] of this.eqExts()) { const st = this.extState(id, m); if (st != null) (p.ext = p.ext || {})[id] = st; }
    if (at >= 0) list[at] = p; else list.push(p);   // (one saved again keeps its place)
    App.settings.presets = list;
    this.cfg.presetName = name; this.setOwn(name);
    Host.call('presets', list);
    this.push(); this.render();
    toast(said || T('已儲存預設「') + name + T('」'));
  },

  presetMenu(name, anchor) { menu(this.presetItems(name, anchor, true), anchor); },
  /** A saved EQ preset's actions in the presets' dropdown: overwrite (when the EQ differs), rename, delete (undo in the toast). */
  presetItems(name, anchor, changed) {
    const save = list => { App.settings.presets = list; Host.call('presets', list); this.render(); };
    return ['-',
      changed && { label: T`用目前的 EQ 覆蓋「${name}」`, icon: 'check', key: 'over', run: () => this.putPreset(name) },
      { label: T`重新命名「${name}」…`, icon: 'note', key: 'rename', run: () => setTimeout(() => this.askName(anchor, T('重新命名預設'), name, to => {
        if (to === name) return;
        const l = App.settings.presets || [], x = l.find(y => y.name === name);
        if (!x) return;
        const free = this.freeName(to, this.presetNames(x));
        if (this.isOwn(name) && this.cfg.presetName === name) { this.cfg.presetName = free; this.setOwn(free); }
        if (this.eqPicked === name) this.eqPicked = free;
        save(l.map(y => y === x ? { ...x, name: free } : y)); this.push();
        if (free !== to) toast(T`已經有「${to}」，改名成「${free}」`);
      }), 180) },
      { label: T`刪除「${name}」`, icon: 'trash', key: 'delete', run: () => {
        const l = App.settings.presets || [], i = l.findIndex(y => y.name === name);
        if (i < 0) return;
        if (this.cfg.presetName === name && this.isOwn(name)) { this.cfg.presetName = ''; this.eqPicked = ''; }
        save(l.filter((y, k) => k !== i));
        toast(T`已刪除「${name}」（點這裡復原）`, { undo: () => { const n = [...(App.settings.presets || [])]; n.splice(Math.min(i, n.length), 0, { ...l[i], name: this.freeName(name, this.presetNames()) }); save(n); } });
      } },
    ];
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
          // from where the handle is (no jump); Shift: a tenth of the speed, 0.1 dB, else 0.5 dB steps; held on the
          // standard frequencies and 0 dB within 6 px; Alt: free
          const yOf = db => r.height / 2 - db / dbR * (r.height / 2 - 14);
          const b0 = this.cfg.bands[i];
          let fine = e.shiftKey, ax = e.clientX, ay = e.clientY, bx = fx(b0.fc), by = yOf(['LP', 'HP'].includes(normType(b0.type)) ? 0 : b0.gain);
          const mv = ev => {
            const b = this.cfg.bands[i];
            if (ev.shiftKey !== fine) { fine = ev.shiftKey; ax = ev.clientX; ay = ev.clientY; bx = fx(b.fc); by = yOf(b.gain); }
            const k = fine ? 0.1 : 1;
            const x2 = Math.max(0, Math.min(r.width, bx + (ev.clientX - ax) * k)), y2 = Math.max(0, Math.min(r.height, by + (ev.clientY - ay) * k));
            let f = xf(x2);
            if (!ev.altKey) { const iso = ISO_F.find(v => Math.abs(fx(v) - x2) <= 6 * k); if (iso) f = iso; }
            b.fc = Math.round(f);
            if (!['LP', 'HP'].includes(normType(b.type))) {
              let d = Math.max(-dbR, Math.min(dbR, (r.height / 2 - y2) / (r.height / 2 - 14) * dbR));
              if (!ev.altKey && Math.abs(y2 - yOf(0)) <= 6 * k) d = 0;
              b.gain = Math.round(d * (fine ? 10 : 2)) / (fine ? 10 : 2);
            }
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
    // Daphne never lets its EQ clip, the volume's headroom counted: a manual preamp only goes lower than that
    const daphne = (App.settings.audioCore || 'miku') === 'daphne', dCut = Math.max(0, maxDb - volRoom());
    const clip = maxDb > 0.05 && !cfg.autoPreamp && (cfg.preampDb || 0) > -(daphne ? dCut : maxDb) + 0.05;
    if (this.clip && this.clip.isConnected) {
      setText(this.clip, !clip ? '' : daphne ? T`最大增益 +${maxDb.toFixed(1)} dB：Daphne 核心一定防削波，會自動再降到 −${dCut.toFixed(1)} dB（手動只能設得更低）`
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
/** A stage's icon in the processing order (放大), drawn with the stroke icons' look. */
const STAGE_ICONS = {
  preamp: '<circle cx="12" cy="13" r="7"/><path d="M12 13l3.5-3.5M12 3v2M4.5 6.5l1.4 1.4M19.5 6.5l-1.4 1.4"/>',
  eq: '<path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>',
  loud: '<path d="M3 12h2l2.5-6 3 12 3-15 3 13 2-4h2.5"/>',
  cf: '<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3" y="14" width="4.5" height="6.5" rx="1.6"/><rect x="16.5" y="14" width="4.5" height="6.5" rx="1.6"/>',
  ch: '<path d="M8 6L4 10l4 4M4 10h10M16 10l4 4-4 4M20 14H10"/>',
  mod: '<path d="M11 3l1.9 5.1L18 10l-5.1 1.9L11 17l-1.9-5.1L4 10l5.1-1.9z"/><path d="M18.5 15l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>',
  vol: '<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>',
  lim: '<path d="M3 5.5h18"/><path d="M3 18c2.5 0 2.5-9 5-9s2.5 9 5 9 2.5-9 5-9 2 3 3 3" stroke-dasharray="0"/>',
};
function stageIcon(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'dsp-node-ic'); s.setAttribute('aria-hidden', 'true');
  s.innerHTML = STAGE_ICONS[name] || STAGE_ICONS.mod;
  return s;
}
/** The digital volume's headroom in dB (0 at full volume, or with a hardware volume). */
function volRoom() {
  const st = App.state;
  return st.volumeMode === 'digital' && !st.muted ? Math.max(0, -(st.volumeDb ?? 0)) : 0;
}
/** Daphne never lets its EQ clip: what it lowers the EQ by at least, the volume's headroom counted (its gain stage runs
 * before the EQ: stages.cpp make_peq_params, room_db). A manual preamp only goes lower than this. */
function daphneCut(cfg) { return Math.max(0, eqMaxDb(cfg) - volRoom()); }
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
