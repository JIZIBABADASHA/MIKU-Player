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

/** Parses AutoEq / Equalizer APO / REW filter text: "Preamp:", "Filter n: ON PK Fc … Hz Gain … dB Q …" and
 * Equalizer APO's "Channel: L | R | ALL" lines (the filters after one work on that channel). REW writes the same
 * lines with more spaces, and some locales write decimal commas. Returns { bands, preamp, skipped }. */
function parseParametric(text) {
  const bands = [];
  let preamp = null, ch = 'LR', skipped = 0;
  const num = s => parseFloat(String(s).replace(',', '.'));
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/(\d),(\d)/g, '$1.$2');
    let m = line.match(/^Preamp:\s*([-+\d.]+)\s*dB/i);
    if (m) { preamp = num(m[1]); continue; }
    m = line.match(/^Channel:\s*(.+)$/i);
    if (m) { const c = m[1].trim().toUpperCase(); ch = c === 'L' ? 'L' : c === 'R' ? 'R' : 'LR'; continue; }
    m = line.match(/^Filter\s*\d*:\s*(ON|OFF)\s+([A-Z]+)(?:\s+\d+\s*dB)?\s+Fc\s+([\d.]+)\s*Hz(?:\s+Gain\s+([-+\d.]+)\s*dB)?(?:\s+Q\s+([\d.]+))?/i);
    if (m) {
      let type = m[2].toUpperCase();
      if (['LS', 'LSC', 'LSQ'].includes(type)) type = 'LSC';
      else if (['HS', 'HSC', 'HSQ'].includes(type)) type = 'HSC';
      else if (type === 'LP' || type === 'LPQ') type = 'LP';
      else if (type === 'HP' || type === 'HPQ') type = 'HP';
      else if (type === 'PK' || type === 'PEQ' || type === 'MODAL') type = 'PK';
      else { skipped++; continue; }   // notch, all-pass, band-pass …: not in this EQ
      // REW's modal filter gives the room mode's decay instead of Q: a mode ringing T60 seconds has a bandwidth of 2.2 / T60
      const t60 = !m[5] && line.match(/T60\s+target\s+([\d.]+)\s*ms/i);
      const q = t60 ? Math.min(40, Math.max(0.1, num(m[3]) * num(t60[1]) / 1000 / 2.2)) : num(m[5] || '0.707');
      bands.push({ on: m[1].toUpperCase() === 'ON', type, fc: num(m[3]), gain: num(m[4] || '0'), q: Math.round(q * 100) / 100, ch });
    }
  }
  return { bands, preamp, skipped };
}
/** Equalizer APO text; bands for one channel get "Channel:" lines (mid / side ones have no such line and are left out). */
function toParametric(cfg) {
  const lines = [`Preamp: ${(cfg.preampDb || 0).toFixed(1)} dB`];
  let ch = 'LR', i = 0;
  for (const b of cfg.bands) {
    const c = b.ch || 'LR';
    if (c === 'M' || c === 'S') continue;
    if (c !== ch) { lines.push('Channel: ' + (c === 'LR' ? 'ALL' : c)); ch = c; }
    lines.push(`Filter ${++i}: ${b.on ? 'ON' : 'OFF'} ${b.type} Fc ${Math.round(b.fc)} Hz Gain ${b.gain.toFixed(1)} dB Q ${b.q.toFixed(2)}`);
  }
  return lines.join('\n');
}

/** The analog prototype's magnitude (the linear-phase EQ is drawn from it: no cramping near Nyquist). Mirrors Dsp.cs. */
function analogMag(b, f) {
  const w = f / Math.max(b.fc, 1), q = Math.min(Math.max(b.q || 0.707, 0.05), 40), A = Math.pow(10, b.gain / 40), w2 = w * w;
  const mag = (nr, ni, dr, di) => Math.sqrt((nr * nr + ni * ni) / (dr * dr + di * di));
  switch ((b.type || 'PK').toUpperCase()) {
    case 'LSC': case 'LS': { const k = Math.sqrt(A) / q; return A * mag(A - w2, k * w, 1 - A * w2, k * w); }
    case 'HSC': case 'HS': { const k = Math.sqrt(A) / q; return A * mag(1 - A * w2, k * w, A - w2, k * w); }
    case 'LP': return mag(1, 0, 1 - w2, w / q);
    case 'HP': return mag(-w2, 0, 1 - w2, w / q);
    default: return mag(1 - w2, w * A / q, 1 - w2, w / (A * q));
  }
}
const CHANNELS = [['LR', T('左右')], ['L', T('只左')], ['R', T('只右')], ['M', T('中央')], ['S', T('兩側')]];
const chOf = b => ['L', 'R', 'M', 'S'].includes(b.ch) ? b.ch : 'LR';
/** Loudness shelves (Dsp.cs LoudnessBands). */
const loudBands = cfg => { const s = Math.min(100, Math.max(0, cfg.loudness ?? 50)) / 100; return cfg.loudnessOn && s > 0 ? [{ type: 'LSC', fc: 100, gain: 8 * s, q: 0.7 }, { type: 'HSC', fc: 10000, gain: 4 * s, q: 0.7 }] : []; };
const COMP_PRESETS = [
  [T('輕柔'), { lo: 200, hi: 4000, attack: 10, release: 150, bands: [{ thr: -20, ratio: 1.5, gain: 0 }, { thr: -20, ratio: 1.5, gain: 0 }, { thr: -20, ratio: 1.5, gain: 0 }] }],
  [T('夜間'), { lo: 150, hi: 3500, attack: 5, release: 200, bands: [{ thr: -30, ratio: 3, gain: 3 }, { thr: -28, ratio: 3, gain: 4 }, { thr: -30, ratio: 2.5, gain: 2 }] }],
  [T('廣播'), { lo: 120, hi: 5000, attack: 3, release: 120, bands: [{ thr: -24, ratio: 4, gain: 3 }, { thr: -22, ratio: 3, gain: 3 }, { thr: -24, ratio: 3, gain: 2 }] }],
];
const compDefault = () => ({ on: false, lo: 200, hi: 4000, attack: 10, release: 150, bands: [0, 1, 2].map(() => ({ thr: -20, ratio: 2, gain: 0 })) });

const BAND_TYPES = [['PK', T('峰值')], ['LSC', T('低架')], ['HSC', T('高架')], ['LP', T('低通')], ['HP', T('高通')]];
const normType = t => { t = (t || 'PK').toUpperCase(); return t === 'LS' ? 'LSC' : t === 'HS' ? 'HSC' : t; };
const F_MIN = 10, F_MAX = 22000;
const fToPos = f => Math.round(Math.log(Math.min(F_MAX, Math.max(F_MIN, f)) / F_MIN) / Math.log(F_MAX / F_MIN) * 1000);
const posToF = p => Math.round(F_MIN * Math.pow(F_MAX / F_MIN, p / 1000));
const fmtHz = f => f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 1 : 2).replace(/\.?0+$/, '') + ' kHz' : Math.round(f) + ' Hz';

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

  /** The effects working now, by name. */
  active() {
    const c = this.cfg, r = [];
    if (c.eqOn && c.bands.some(b => b.on && !isIdentity(b))) r.push(c.presetName ? 'EQ · ' + c.presetName : 'EQ');
    if (c.eqOn && c.linPhase && c.bands.some(b => b.on && !isIdentity(b) && chOf(b) === 'LR')) r.push(T('線性相位'));
    if (c.loudnessOn && (c.loudness ?? 50) > 0) r.push(T('響度補償'));
    if (c.conv && c.conv.on && c.conv.path) r.push(T('卷積') + ' · ' + (c.conv.name || 'IR'));
    if (c.comp && c.comp.on) r.push(T('多段壓縮'));
    if (c.crossfeed && c.crossfeed.on) r.push('Crossfeed');
    if (c.mono) r.push(T('單聲道'));
    else if (Math.abs((c.width ?? 100) - 100) > 0.5) r.push(T`寬度 ${Math.round(c.width)}%`);
    if (c.swap) r.push(T('左右互換'));
    if ((c.delayL || 0) > 0.01 || (c.delayR || 0) > 0.01) r.push(T('聲道延遲'));
    if (Math.abs(c.balance || 0) >= 0.005) r.push(T('平衡'));
    if (c.invert) r.push(T('極性反轉'));
    if (c.eqOn && !c.autoPreamp && Math.abs(c.preampDb || 0) >= 0.05) r.push(T`前級 ${(c.preampDb).toFixed(1)} dB`);
    if (c.limiter) r.push(T('限制器'));
    return r;
  },

  render() {
    const cfg = this.cfg, body = $('#dsp-body');
    if (!cfg.crossfeed) cfg.crossfeed = { on: false, fc: 700, feed: 4.5 };
    if (!cfg.bands) cfg.bands = defaultBands();
    if (!cfg.conv) cfg.conv = { on: false, path: '', name: '', gainDb: 0, peak: 0 };
    if (!cfg.comp || !Array.isArray(cfg.comp.bands) || cfg.comp.bands.length !== 3) cfg.comp = { ...compDefault(), ...(cfg.comp || {}), bands: compDefault().bands };
    const top = body.scrollTop;
    const master = $('#dsp-master');
    master.classList.toggle('on', !!cfg.enabled);
    master.title = cfg.enabled ? T('關閉 DSP') : T('啟用 DSP');
    master.onclick = () => this.set(c => { c.enabled = !c.enabled; });
    body.textContent = '';

    /* ── what is happening now ── */
    const act = this.active(), dop = App.state.signal && App.state.signal.dop;
    const st = h('div', { class: 'dsp-status' + (cfg.enabled && !dop ? ' on' : '') });
    if (dop) st.append(h('b', null, T('DSP 不作用')), h('span', null, T('目前以 DoP 輸出原生 DSD，DSP 不會作用在這首曲目。')));
    else if (!cfg.enabled) st.append(h('b', null, T('DSP 已關閉')), h('span', null, T('聲音不經處理，原樣送出。')),
      h('button', { class: 'btn small primary', onclick: () => this.set(c => { c.enabled = true; }) }, T('開啟')));
    else if (!act.length) st.append(h('b', null, T('DSP 已開啟')), h('span', null, T('目前沒有任何效果在作用，聲音和原本一樣。')));
    else st.append(h('b', null, T('處理中')), h('span', null, act.join('、')));
    // hold to hear the sound without DSP (the engine fades between the two, so no click); released, or the pointer lost: back
    if (cfg.enabled && !dop) {
      const ab = h('button', { class: 'btn small dsp-ab', title: T('按住時暫時關掉所有效果，放開就回來') }, T('按住聽原音'));
      let held = false;
      const down = e => { e.preventDefault(); if (held) return; held = true; ab.classList.add('on'); st.classList.add('ab'); Host.call('dsp', { ...this.cfg, enabled: false }); };
      const up = () => { if (!held) return; held = false; ab.classList.remove('on'); st.classList.remove('ab'); Host.call('dsp', this.cfg); };
      ab.onpointerdown = e => { ab.setPointerCapture(e.pointerId); down(e); };
      ab.onpointerup = ab.onpointercancel = ab.onlostpointercapture = up;
      ab.onkeydown = e => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) down(e); };
      ab.onkeyup = e => { if (e.key === ' ' || e.key === 'Enter') up(); };
      ab.onblur = up;
      st.append(ab);
    }
    body.append(st);

    /* ── a switch per effect ── */
    const tile = (name, on, toggle, hint, pick) => h('button', { class: 'chip dsp-tile' + (on ? ' on' : ''), title: hint, 'aria-pressed': on ? 'true' : 'false', onclick: () => pick ? pick() : this.set(toggle, !on) },
      h('span', { class: 'switch' + (on ? ' on' : '') }), h('span', { class: 'dsp-tile-n' }, name));
    body.append(h('div', { class: 'dsp-tiles' },
      tile(T('等化器'), !!cfg.eqOn, c => { c.eqOn = !c.eqOn; }),
      tile(T('響度補償'), !!cfg.loudnessOn, c => { c.loudnessOn = !c.loudnessOn; }, T('小聲聽時補一點低音和高音')),
      tile(T('多段壓縮'), !!cfg.comp.on, c => { c.comp.on = !c.comp.on; }, T('低、中、高頻各自壓縮，讓大小聲差距變小')),
      tile(T('卷積'), !!(cfg.conv.on && cfg.conv.path), c => { c.conv.on = !c.conv.on; }, T('用脈衝響應檔（.wav）套用房間、耳機校正或喇叭模擬'), cfg.conv.path ? null : () => this.pickIr()),
      tile('Crossfeed', !!cfg.crossfeed.on, c => { c.crossfeed.on = !c.crossfeed.on; }, T('模擬喇叭聆聽，減輕耳機的極端左右分離')),
      tile(T('單聲道'), !!cfg.mono, c => { c.mono = !c.mono; }, T('把左右聲道混成單聲道，兩耳聽到相同的聲音')),
      tile(T('左右互換'), !!cfg.swap, c => { c.swap = !c.swap; }, T('左右聲道對調')),
      tile(T('限制器'), !!cfg.limiter, c => { c.limiter = !c.limiter; }, T('太大聲時柔和壓下，不會爆音'))));

    const card = (on, title, sw, ...kids) => h('section', { class: 'dsp-card' + (on ? '' : ' off') }, h('h3', null, title, h('span', { class: 'grow' }), sw), ...kids);
    const sw = (on, toggle, title) => h('span', { class: 'switch' + (on ? ' on' : ''), title, onclick: () => this.set(toggle, !on) });
    const live = !!cfg.enabled;

    /* ── EQ ── */
    const allPresets = [...BUILTIN_PRESETS.map(p => ({ name: p.name, builtin: true, preampDb: 0, bands: p.bands.map(([type, fc, gain, q]) => ({ on: true, type, fc, gain, q })) })), ...(App.settings.presets || [])];
    const chips = h('div', { class: 'chips dsp-presets' });
    allPresets.forEach(p => chips.append(h('button', { class: 'chip', 'data-name': p.name, onclick: () => this.set(c => {
      c.bands = p.bands.map(b => ({ ...b }));
      if (!c.bands.length) c.bands = defaultBands();
      c.presetName = p.name;
      if (p.preampDb) c.preampDb = p.preampDb;
      c.eqOn = true; this.sel = 0;
    }, true) }, (p.builtin ? '' : '★ ') + p.name)));
    chips.append(h('button', { class: 'chip dsp-custom', disabled: true }, T('自訂')));
    this.chips = chips;

    const graph = h('div', { class: 'eq-graph' }, h('canvas'));
    graph.ondblclick = e => {
      if (e.target !== graph && e.target.tagName !== 'CANVAS') return;
      const r = graph.getBoundingClientRect(), W = r.width, H = r.height;
      const fc = Math.round(20 * Math.pow(1000, (e.clientX - r.left) / W));
      const gain = Math.round(Math.max(-15, Math.min(15, (H / 2 - (e.clientY - r.top)) / (H / 2 - 14) * 15)) * 10) / 10;
      this.set(c => { c.bands.push({ on: true, type: 'PK', fc, gain, q: 1 }); c.presetName = ''; c.eqOn = true; this.sel = c.bands.length - 1; }, true);
    };
    this.graph = graph;
    this.clip = h('div', { class: 'dsp-clip' });

    const eqKids = [chips, graph, h('div', { class: 'dsp-hint' }, T('拖曳圓點調整頻率與增益，滾輪調 Q，在曲線空白處點兩下新增頻段。')), this.clip];
    const bandHead = h('div', { class: 'dsp-row dsp-bandbar' },
      h('span', { class: 'dsp-lbl' }, T('頻段')),
      seg([['one', T('逐一調整')], ['list', T('全部列出')]], this.list ? 'list' : 'one', v => { this.list = v === 'list'; this.render(); }),
      h('span', { class: 'grow' }),
      h('button', { class: 'btn small', html: icon('plus') + T('新增頻段'), onclick: () => this.set(c => { c.bands.push({ on: true, type: 'PK', fc: 1000, gain: 0, q: 1 }); c.presetName = ''; c.eqOn = true; this.sel = c.bands.length - 1; }, true) }));
    eqKids.push(bandHead);
    if (!cfg.bands.length) eqKids.push(h('div', { class: 'dsp-hint' }, T('沒有頻段。按「新增頻段」或選一個預設。')));
    else if (this.list) eqKids.push(this.bandTable());
    else eqKids.push(this.bandEditor());

    // preamp: automatic (lowers the volume ceiling as needed) or a fixed value
    const preamp = h('input', { class: 'range', type: 'range', min: -24, max: 6, step: 0.1, value: cfg.preampDb || 0, disabled: cfg.autoPreamp });
    const preampVal = h('span', { class: 'v num' }, cfg.autoPreamp ? autoPreampText(cfg) : `${(cfg.preampDb || 0).toFixed(1)} dB`);
    preamp.oninput = () => { cfg.preampDb = +preamp.value; preampVal.textContent = `${cfg.preampDb.toFixed(1)} dB`; this.push(); this.graphSoon(); };
    this.preampVal = preampVal;
    eqKids.push(h('div', { class: 'dsp-row dsp-preamp' }, h('span', { class: 'dsp-lbl', title: T('自動前級增益（防止削波）') }, T('前級增益')),
      seg([['auto', T('自動防削波')], ['man', T('手動')]], cfg.autoPreamp ? 'auto' : 'man', v => this.set(c => { c.autoPreamp = v === 'auto'; })),
      preamp, preampVal));
    {
      const rate = (App.state.signal && App.state.signal.outputRate) || 48000;
      let taps = 4096; while (taps < rate / 3) taps *= 2; taps = Math.min(taps, 131072);
      let blk = 256; while (blk < rate / 100) blk *= 2;
      const ms = Math.round((taps / 2 + blk) / rate * 1000);
      const lp = h('div', { class: 'dsp-row dsp-opt' }, h('div', { class: 'dsp-opt-t' }, h('span', { class: 'dsp-opt-n' }, T('線性相位')),
        h('small', { class: 'muted' }, T`不改變相位，只改變大小；聲音會晚約 ${ms} ms 才出來，拖曳進度時感覺得到。只套用在「左右」頻段。`)),
        sw(!!cfg.linPhase, c => { c.linPhase = !c.linPhase; }));
      eqKids.push(lp);
    }
    eqKids.push(h('div', { class: 'dsp-row dsp-actions' },
      h('button', { class: 'btn small', html: icon('check') + T('儲存預設'), onclick: () => this.savePreset() }),
      h('button', { class: 'btn small ghost', html: icon('import') + T('匯入 / 匯出文字'), title: T('Equalizer APO / REW / AutoEq 格式'), onclick: () => this.importText() }),
      h('span', { class: 'grow' }),
      h('button', { class: 'btn small ghost', onclick: () => this.set(c => { c.bands = defaultBands(); c.presetName = ''; c.preampDb = 0; this.sel = 0; }) }, T('重設'))));
    body.append(card(live && cfg.eqOn, T('參數等化器'), sw(!!cfg.eqOn, c => { c.eqOn = !c.eqOn; }, T('啟用 EQ')), ...eqKids));

    /** label | slider | value; a change redraws the panel when the slider is let go (the summary line follows). */
    const slide = (label, min, max, step, val, fmt, set, title) => {
      const r = h('input', { class: 'range', type: 'range', min, max, step, value: val });
      const v = h('span', { class: 'v num' }, fmt(val));
      r.oninput = () => { set(+r.value); v.textContent = fmt(+r.value); this.push(); };
      r.onchange = () => this.render();
      return h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl', title }, label), r, v);
    };

    /* ── loudness ── */
    const loudKids = [h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('小聲聽的時候，人耳對低音和高音比較不敏感。打開後補一點回來，聲音比較飽滿；音量越小可以調越強。'))];
    if (cfg.loudnessOn) loudKids.push(slide(T('強度'), 0, 100, 1, cfg.loudness ?? 50, v => `${Math.round(v)}%`, v => cfg.loudness = v, T('100% = 低音 +8 dB、高音 +4 dB')));
    body.append(card(live && cfg.loudnessOn, T('響度補償'), sw(!!cfg.loudnessOn, c => { c.loudnessOn = !c.loudnessOn; }), ...loudKids));

    /* ── three-band compressor ── */
    const cp = cfg.comp;
    const compKids = [h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('把聲音分成低、中、高三段，各自把太大聲的部分壓下來。夜裡小聲聽、或錄音大小聲差很多時好用。'))];
    if (cp.on) {
      const pc = h('div', { class: 'chips', style: { margin: '8px 0 4px' } });
      const same = p => ['lo', 'hi', 'attack', 'release'].every(k => p[k] === cp[k]) && p.bands.every((b, i) => b.thr === cp.bands[i].thr && b.ratio === cp.bands[i].ratio && b.gain === cp.bands[i].gain);
      COMP_PRESETS.forEach(([n, p]) => pc.append(h('button', { class: 'chip' + (same(p) ? ' on' : ''), onclick: () => this.set(c => { Object.assign(c.comp, JSON.parse(JSON.stringify(p))); }, true) }, n)));
      compKids.push(pc);
      compKids.push(slide(T('低／中分界'), 50, 1000, 10, cp.lo, v => `${Math.round(v)} Hz`, v => { cp.lo = v; if (cp.hi < v * 2) cp.hi = v * 2; }));
      compKids.push(slide(T('中／高分界'), 1000, 12000, 100, cp.hi, v => fmtHz(+v), v => { cp.hi = Math.max(v, cp.lo * 2); }));
      compKids.push(slide(T('啟動'), 0.1, 100, 0.1, cp.attack, v => `${(+v).toFixed(1)} ms`, v => cp.attack = v, T('聲音變大後多快開始壓')));
      compKids.push(slide(T('釋放'), 10, 1000, 5, cp.release, v => `${Math.round(v)} ms`, v => cp.release = v, T('聲音變小後多快放開')));
      this.compBand = Math.min(2, Math.max(0, this.compBand || 0));
      compKids.push(h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl' }, T('頻段')),
        seg([['0', T('低頻')], ['1', T('中頻')], ['2', T('高頻')]], String(this.compBand), v => { this.compBand = +v; this.render(); })));
      const cb = cp.bands[this.compBand];
      compKids.push(slide(T('門檻'), -60, 0, 0.5, cb.thr, v => `${(+v).toFixed(1)} dB`, v => cb.thr = v, T('超過這個音量才開始壓')));
      compKids.push(slide(T('壓縮比'), 1, 20, 0.1, cb.ratio, v => `${(+v).toFixed(1)} : 1`, v => cb.ratio = v, T('1 : 1 是不壓，越大壓得越重')));
      compKids.push(slide(T('補償增益'), -12, 12, 0.5, cb.gain, v => `${v > 0 ? '+' : ''}${(+v).toFixed(1)} dB`, v => cb.gain = v, T('壓完後整段補回的音量')));
      compKids.push(h('div', { class: 'dsp-row dsp-actions' }, h('span', { class: 'grow' }),
        h('button', { class: 'btn small ghost', onclick: () => this.set(c => { c.comp = { ...compDefault(), on: true }; }) }, T('重設'))));
    }
    body.append(card(live && cp.on, T('多段壓縮'), sw(!!cp.on, c => { c.comp.on = !c.comp.on; }), ...compKids));

    /* ── convolution ── */
    const cv = cfg.conv;
    const convKids = [h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('載入脈衝響應檔（IR，.wav），套用房間校正、耳機校正或喇叭／空間模擬。不同取樣率會自動轉換。'))];
    convKids.push(h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl' }, T('檔案')),
      h('span', { class: 'dsp-ir-name' + (cv.path ? '' : ' muted') }, cv.path ? cv.name || 'IR' : T('尚未選擇')),
      h('span', { class: 'grow' }),
      h('button', { class: 'btn small', onclick: () => this.pickIr() }, cv.path ? T('更換…') : T('選擇 IR 檔…'))));
    if (cv.path) {
      convKids.push(slide(T('增益'), -24, 12, 0.5, cv.gainDb || 0, v => `${v > 0 ? '+' : ''}${(+v).toFixed(1)} dB`, v => cv.gainDb = v));
      if (cv.peak > 0.05) convKids.push(h('div', { class: 'dsp-hint' }, T`這個 IR 最多會放大 ${(+cv.peak).toFixed(1)} dB，自動防削波會把它算進去。`));
    }
    body.append(card(live && cv.on && !!cv.path, T('卷積'), cv.path ? sw(!!cv.on, c => { c.conv.on = !c.conv.on; }) : h('span', { class: 'switch', title: T('先選擇 IR 檔'), onclick: () => this.pickIr() }), ...convKids));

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
    body.append(card(live, T('聲道'), null,
      h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl' }, T('左右平衡')), bal, balV),
      width,
      opt(T('單聲道'), T('左右混成一個聲道，適合只戴一耳或單顆喇叭'), !!cfg.mono, c => { c.mono = !c.mono; }),
      opt(T('左右互換'), T('左右聲道對調，耳機或喇叭線接反時用'), !!cfg.swap, c => { c.swap = !c.swap; }),
      opt(T('極性反轉'), T('把波形上下翻轉。一般不需要，只有錄音極性相反時才用。'), !!cfg.invert, c => { c.invert = !c.invert; }),
      h('div', { class: 'dsp-sub' }, T('聲道延遲'), h('small', { class: 'muted' }, T('離你比較近的那顆喇叭加一點延遲。1 ms 大約是 34 公分。'))),
      slide(T('左聲道'), 0, 20, 0.1, cfg.delayL || 0, ms, v => { cfg.delayL = v; if (v) cfg.enabled = true; }),
      slide(T('右聲道'), 0, 20, 0.1, cfg.delayR || 0, ms, v => { cfg.delayR = v; if (v) cfg.enabled = true; })));

    /* ── crossfeed ── */
    const cf = cfg.crossfeed;
    const cfKids = [h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('模擬喇叭聆聽，減輕耳機的極端左右分離'))];
    if (cf.on) {
      const pc = h('div', { class: 'chips', style: { margin: '8px 0 4px' } });
      CROSSFEED_PRESETS.forEach(([n, fc, feed]) => pc.append(h('button', { class: 'chip' + (cf.fc === fc && cf.feed === feed ? ' on' : ''), onclick: () => this.set(c => { c.crossfeed.fc = fc; c.crossfeed.feed = feed; }, true) }, n)));
      cfKids.push(pc);
      const kv = (label, min, max, step, val, fmt, set) => {
        const r = h('input', { class: 'range', type: 'range', min, max, step, value: val });
        const v = h('span', { class: 'v num' }, fmt(val));
        r.oninput = () => { set(+r.value); v.textContent = fmt(+r.value); this.push(); };
        r.onchange = () => this.render();
        return h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl' }, label), r, v);
      };
      cfKids.push(kv(T('截止頻率'), 300, 2000, 10, cf.fc, v => `${v} Hz`, v => cf.fc = v));
      cfKids.push(kv(T('交叉量'), 1, 15, 0.5, cf.feed, v => `${(+v).toFixed(1)} dB`, v => cf.feed = v));
    }
    body.append(card(live && cf.on, 'Crossfeed', sw(!!cf.on, c => { c.crossfeed.on = !c.crossfeed.on; }), ...cfKids));

    /* ── limiter ── */
    body.append(card(live && cfg.limiter, T('限制器'), sw(!!cfg.limiter, c => { c.limiter = !c.limiter; }),
      h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('聲音快要超過最大音量時，柔和地壓下來，不會出現劈啪的爆音。平常聽不出差別。'))));

    // the Bit-perfect switch lives with the output settings: say where, since it also turns DSP off
    body.append(h('div', { class: 'dsp-foot' }, T('要完全原音輸出（Bit-perfect），到「設定 › 音訊」按「套用 Bit-perfect 設定」。'),
      h('button', { class: 'btn small ghost', onclick: () => { Drawer.close(); location.hash = '#/settings/audio'; } }, T('前往'))));

    this.markPreset();
    body.scrollTop = top;
    requestAnimationFrame(() => this.drawGraph());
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
    const chSeg = seg(CHANNELS, chOf(b), v => { b.ch = v; this.edited(); this.render(); });
    chSeg.classList.add('dsp-types');
    return h('div', { class: 'dsp-band' + (b.on ? '' : ' off') },
      h('div', { class: 'dsp-row' }, pick, h('span', { class: 'grow' }),
        h('span', { class: 'switch' + (b.on ? ' on' : ''), title: b.on ? T('關閉這個頻段') : T('啟用這個頻段'), onclick: () => this.set(() => { b.on = !b.on; cfg.presetName = ''; }) }),
        h('button', { class: 'icon-btn', title: T('刪除'), html: icon('trash'), onclick: () => this.set(c => { c.bands.splice(i, 1); this.sel = Math.max(0, i - 1); c.presetName = ''; }) })),
      h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl' }, T('類型', 'filter')), typeSeg),
      h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl', title: T('中央 = 左右相同的部分（人聲、貝斯）；兩側 = 左右不同的部分（空間感）') }, T('聲道')), chSeg),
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
    tbl.append(h('tr', { class: 'band-head' }, h('td'), h('td', null, T('類型', 'filter')), h('td', null, T('聲道')), h('td', null, T('頻率 Hz')), h('td', null, T('增益 dB')), h('td', null, 'Q'), h('td'), h('td')));
    cfg.bands.forEach((b, i) => {
      const inp = (val, step, fn) => { const x = h('input', { class: 'inp num', type: 'number', step, value: val }); x.onchange = () => { fn(parseFloat(x.value)); this.edited(); }; return x; };
      const type = h('select', { class: 'sel' }, ...BAND_TYPES.map(([v, l]) => h('option', { value: v, selected: normType(b.type) === v }, l)));
      type.onchange = () => { b.type = type.value; this.edited(); };
      const ch = h('select', { class: 'sel' }, ...CHANNELS.map(([v, l]) => h('option', { value: v, selected: chOf(b) === v }, l)));
      ch.onchange = () => { b.ch = ch.value; this.edited(); this.drawGraph(); };
      const sw = h('span', { class: 'switch' + (b.on ? ' on' : ''), onclick: () => { b.on = !b.on; sw.classList.toggle('on', b.on); this.edited(); } });
      tbl.append(h('tr', { class: i === this.sel ? 'sel' : '', onclick: () => { this.sel = i; $$('tr', tbl).forEach((r, k) => r.classList.toggle('sel', k === i + 1)); this.drawGraph(); } },
        h('td', { class: 'n num' }, i + 1),
        h('td', { style: { width: '84px' } }, type),
        h('td', { style: { width: '72px' } }, ch),
        h('td', null, inp(Math.round(b.fc), 1, v => b.fc = Math.min(F_MAX, Math.max(F_MIN, v || 1000)))),
        h('td', null, inp(b.gain.toFixed(1), 0.1, v => b.gain = Math.min(24, Math.max(-24, v || 0)))),
        h('td', null, inp(b.q.toFixed(2), 0.01, v => b.q = Math.min(20, Math.max(0.1, v || 0.7)))),
        h('td', { style: { width: '50px' } }, sw),
        h('td', { style: { width: '40px' } }, h('button', { class: 'icon-btn', title: T('刪除'), html: icon('trash'), onclick: e => { e.stopPropagation(); this.set(c => { c.bands.splice(i, 1); this.sel = Math.max(0, this.sel - 1); c.presetName = ''; }); } }))));
    });
    return tbl;
  },

  /** Picks an impulse response (.wav): the host copies it into the data folder and says how loud it can get. */
  async pickIr() {
    let r;
    try { r = await Host.call('dsp.ir'); } catch { r = null; }
    if (!r) return;
    if (r.error) { toast(r.error, { error: true }); return; }
    this.set(c => { c.conv = { ...c.conv, on: true, path: r.path, name: r.name, peak: r.peak || 0 }; }, true);
    toast(T`已載入 ${r.name}（${r.channels === 1 ? T('單聲道') : T('立體聲')}，${Math.round(r.length / r.rate * 1000)} ms）`);
  },

  savePreset() {
    const name = prompt(T('預設名稱'), this.cfg.presetName || T('我的 EQ'));
    if (!name) return;
    const list = (App.settings.presets || []).filter(p => p.name !== name);
    list.push({ name, preampDb: this.cfg.autoPreamp ? 0 : this.cfg.preampDb, bands: this.cfg.bands.map(b => ({ ...b })) });
    App.settings.presets = list;
    this.cfg.presetName = name;
    Host.call('presets', list);
    this.push(); this.render();
    toast(T('已儲存預設「') + name + T('」'));
  },

  importText() {
    const ta = h('textarea', { class: 'inp', spellcheck: 'false' });
    ta.value = toParametric(this.cfg);
    const file = h('input', { type: 'file', accept: '.txt,.cfg,text/plain', hidden: true });
    file.onchange = async () => { const f = file.files[0]; if (f) ta.value = await f.text(); file.value = ''; };
    const box = h('div', { style: { padding: '14px', width: '520px', maxWidth: 'calc(100vw - 40px)' } },
      h('div', { style: { fontWeight: 600, marginBottom: '8px' } }, T('Equalizer APO / REW / AutoEq 格式')),
      ta, file,
      h('div', { style: { display: 'flex', gap: '8px', marginTop: '10px', justifyContent: 'flex-end', alignItems: 'center' } },
        h('button', { class: 'btn small ghost', html: icon('import') + T('開啟檔案…'), title: T('REW、Equalizer APO 或 AutoEq 的 .txt'), onclick: () => file.click() }),
        h('span', { class: 'grow' }),
        h('button', { class: 'btn small ghost', onclick: () => { navigator.clipboard.writeText(ta.value); toast(T('已複製')); } }, T('複製')),
        h('button', { class: 'btn small primary', onclick: () => {
          const p = parseParametric(ta.value);
          if (!p.bands.length) { toast(T('沒有讀到任何 Filter 行'), { error: true }); return; }
          Object.assign(this.cfg, { bands: p.bands, presetName: '', enabled: true, eqOn: true });
          if (p.preamp != null) { this.cfg.preampDb = p.preamp; this.cfg.autoPreamp = false; }
          this.sel = 0; Popover.close(); this.push(); this.render();
          toast(p.skipped ? T`已匯入 ${p.bands.length} 個頻段，略過 ${p.skipped} 個不支援的` : T`已匯入 ${p.bands.length} 個頻段`);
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
    if (!g || !g.isConnected) return;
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
    // the linear-phase EQ follows the analog curves (no cramping near Nyquist); the IIR ones, the digital
    const chains = eqChains(cfg), mag = cfg.linPhase ? analogMag : biquadMag;
    const curve = bands => { const pts = []; for (let x = 0; x <= W; x += 2) { const f = xf(x); let m = 1; for (const b of bands) m *= mag(b, f); pts.push([x, dy(Math.max(-dbR - 3, Math.min(dbR + 3, 20 * Math.log10(m))))]); } return pts; };
    const pts = curve(chains.LR);
    const grad = ctx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, `rgba(${acc},.32)`); grad.addColorStop(.5, `rgba(${acc},.06)`); grad.addColorStop(1, `rgba(${acc},.32)`);
    ctx.beginPath(); ctx.moveTo(0, dy(0));
    pts.forEach(([x, y]) => ctx.lineTo(x, y));
    ctx.lineTo(W, dy(0)); ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
    ctx.beginPath(); pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
    ctx.strokeStyle = cfg.enabled && cfg.eqOn ? cv_('--teal') : cv_('--text-3'); ctx.lineWidth = 2.2; ctx.stroke();
    // bands on one channel, or on mid / side: their own thinner curve (on top of the LR bands), named at the right
    const tint = { L: '96,165,250', R: '248,113,113', M: '250,204,21', S: '192,132,252' };
    let ly = 14;
    for (const k of ['L', 'R', 'M', 'S']) {
      if (!chains[k].length) continue;
      const p2 = curve([...chains.LR, ...chains[k]]);
      ctx.beginPath(); p2.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
      ctx.strokeStyle = `rgba(${tint[k]},${cfg.enabled ? .9 : .4})`; ctx.lineWidth = 1.6; ctx.setLineDash([5, 3]); ctx.stroke(); ctx.setLineDash([]);
      const name = CHANNELS.find(c => c[0] === k)[1];
      ctx.fillStyle = `rgba(${tint[k]},.95)`; ctx.textAlign = 'right'; ctx.fillText(name, W - 6, ly); ctx.textAlign = 'left'; ly += 13;
    }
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
      hd.className = 'eq-handle' + (i === this.sel ? ' sel' : '') + (b.on ? '' : ' off') + (chOf(b) === 'LR' ? '' : ' ch-' + chOf(b));
      hd.style.left = x + 'px'; hd.style.top = yy + 'px';
      hd.title = (chOf(b) === 'LR' ? '' : CHANNELS.find(c => c[0] === chOf(b))[1] + ' · ') + T`${b.type} ${Math.round(b.fc)} Hz ${b.gain.toFixed(1)} dB Q ${b.q.toFixed(2)}（滾輪調整 Q）`;
    });
    // too much boost for the preamp: said under the curve, not drawn over it
    const maxDb = eqMaxDb(cfg);
    const clip = maxDb > 0.05 && !cfg.autoPreamp && (cfg.preampDb || 0) > -maxDb + 0.05;
    if (this.clip) {
      setText(this.clip, clip ? T`最大增益 +${maxDb.toFixed(1)} dB，建議前級 −${maxDb.toFixed(1)} dB 以免削波` : '');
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
/** The EQ's bands by channel: LR (with loudness) and the L / R / mid / side ones (each runs on top of LR). */
function eqChains(cfg) {
  const on = cfg.eqOn ? cfg.bands.filter(b => b.on && !isIdentity(b)) : [];
  const by = ch => on.filter(b => chOf(b) === ch);
  return { LR: by('LR'), L: by('L'), R: by('R'), M: by('M'), S: by('S') };
}
/** Highest boost in dB the auto preamp guards against (Dsp.cs): the worst channel path, plus the IR's peak and the
 *  compressor's largest makeup gain. */
function eqMaxDb(cfg) {
  const c = eqChains(cfg), lr = [...c.LR, ...loudBands(cfg)];
  let max = 0;
  for (const x of [c.L, c.R, c.M, c.S]) {
    const bands = [...lr, ...x];
    if (!bands.length) continue;
    for (let i = 0; i <= 240; i++) {
      const f = 20 * Math.pow(1000, i / 240);
      let m = 1;
      for (const b of bands) m *= biquadMag(b, f);
      max = Math.max(max, 20 * Math.log10(m));
    }
  }
  if (cfg.conv && cfg.conv.on && cfg.conv.path) max += Math.max(0, (cfg.conv.peak || 0) + Math.min(12, Math.max(-24, cfg.conv.gainDb || 0)));
  if (cfg.comp && cfg.comp.on) max += Math.max(0, ...cfg.comp.bands.map(b => Math.min(12, b.gain || 0)));
  return max;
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
