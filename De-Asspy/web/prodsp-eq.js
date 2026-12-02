'use strict';
/* De-Asspy's EQ editor (the per-channel bands): a graph with a node per band (drag: frequency and gain, wheel: Q or
 * slope, double-click: a new band), each band's own curve in its colour and the total per channel, a strip of the bands,
 * the chosen band's controls, hold-to-solo and two sets (A / B). The responses are the stage's own designs
 * (native/prodsp.cpp design / sections), so the curve is what plays. Drawn on one canvas, only when something changes. */
(() => {
  const COLORS = ['#38c8bd', '#f6a74b', '#a084f5', '#f2709c', '#5aa9f0', '#6fd38a', '#f56c6c', '#e8d34f', '#5fd8ee', '#c48af2', '#f49cc4', '#8fc4f2'];
  const color = i => COLORS[i % COLORS.length];
  const GAIN = ['PK', 'LSC', 'HSC', 'BP', 'TILT'];
  const SLOPES = [6, 12, 18, 24, 36, 48, 72, 96];
  const F0 = 20, F1 = 20000, DB = 18;
  // 單獨聽 held: lives across redraws of the panel (the stage's answer to the preview redraws it), ended only by letting go
  // (watched on the window, so a button redrawn away still ends it), the window losing focus, or the page hiding
  let hold = null;
  const endHold = () => { if (hold) hold.release(); };
  const steep = b => (b.type === 'LP' || b.type === 'HP') && (b.slope || 12) !== 12;
  const hasGain = b => GAIN.includes(b.type);
  const hasQ = b => !steep(b) && b.type !== 'TILT';
  const shapes = b => b.on !== false && (b.gain || ['LP', 'HP', 'NOTCH', 'BP'].includes(b.type));

  /* the stage's biquads: b0 b1 b2 a1 a2 */
  function coeffs(t, f, g, q, fs) {
    f = Math.min(Math.max(f, 5), fs * 0.49); q = Math.min(Math.max(q > 0 ? q : 0.707, 0.05), 40);
    const A = Math.pow(10, Math.max(-30, Math.min(30, g)) / 40), w = 2 * Math.PI * f / fs, c = Math.cos(w), s = Math.sin(w), al = s / (2 * q), sq = 2 * Math.sqrt(A) * al;
    let b0, b1, b2, a0, a1, a2;
    switch (t) {
      case 'LSC': b0 = A * ((A + 1) - (A - 1) * c + sq); b1 = 2 * A * ((A - 1) - (A + 1) * c); b2 = A * ((A + 1) - (A - 1) * c - sq);
        a0 = (A + 1) + (A - 1) * c + sq; a1 = -2 * ((A - 1) + (A + 1) * c); a2 = (A + 1) + (A - 1) * c - sq; break;
      case 'HSC': b0 = A * ((A + 1) + (A - 1) * c + sq); b1 = -2 * A * ((A - 1) + (A + 1) * c); b2 = A * ((A + 1) + (A - 1) * c - sq);
        a0 = (A + 1) - (A - 1) * c + sq; a1 = 2 * ((A - 1) - (A + 1) * c); a2 = (A + 1) - (A - 1) * c - sq; break;
      case 'LP': b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
      case 'HP': b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
      case 'NOTCH': b0 = 1; b1 = -2 * c; b2 = 1; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
      case 'BP': b0 = al * A * A; b1 = 0; b2 = -al * A * A; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
      case 'LP1': case 'HP1': { const k = Math.tan(w / 2); if (t === 'LP1') { b0 = k; b1 = k; } else { b0 = 1; b1 = -1; } b2 = 0; a0 = 1 + k; a1 = k - 1; a2 = 0; break; }
      default: b0 = 1 + al * A; b1 = -2 * c; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * c; a2 = 1 - al / A;
    }
    return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  }
  /* a band as its sections (steep pass filters: Butterworth; a tilt: two shelves) */
  function sections(b) {
    if (steep(b)) {
      const n = Math.max(1, Math.min(16, Math.round((b.slope || 12) / 6))), r = [];
      for (let k = 1; k <= n >> 1; k++) r.push([b.type, b.fc, 0, 1 / (2 * Math.sin((2 * k - 1) * Math.PI / (2 * n)))]);
      if (n % 2) r.push([b.type + '1', b.fc, 0, 0.707]);
      return r;
    }
    if (b.type === 'TILT') return [['LSC', b.fc, -b.gain / 2, 0.5], ['HSC', b.fc, b.gain / 2, 0.5]];
    return [[b.type, b.fc, b.gain, b.q]];
  }
  /* dB of each band at the graph's frequencies */
  function curve(b, fs, freqs) {
    const cs = sections(b).map(([t, f, g, q]) => coeffs(t, f, g, q, fs));
    return freqs.map(f => {
      const w = 2 * Math.PI * f / fs, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
      let db = 0;
      for (const [b0, b1, b2, a1, a2] of cs) {
        const nr = b0 + b1 * c1 + b2 * c2, ni = -(b1 * s1 + b2 * s2), dr = 1 + a1 * c1 + a2 * c2, di = -(a1 * s1 + a2 * s2);
        db += 10 * Math.log10(Math.max(1e-30, (nr * nr + ni * ni) / (dr * dr + di * di)));
      }
      return db;
    });
  }

  const state = { sel: 0 };
  /**
   * ctx: { s (the settings), T, slide (the host's slider row), sw (its switch), set(fn, redraw), live(): send without a
   * redraw, preview(settings), restore(), rate(), importText() }
   */
  function editor(ctx) {
    const { s, T } = ctx, H = typeof h === 'function' ? h : null;
    if (!s.bands) s.bands = [];
    state.sel = Math.max(0, Math.min(state.sel, s.bands.length - 1));
    const fs = () => Math.max(44100, ctx.rate());
    const hz = f => f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 1 : 2).replace(/\.?0+$/, '') + 'k' : Math.round(f) + '';
    const box = H('div', { class: 'pq' });

    /* ── the sets (A / B) and the import ── */
    const slot = s.abSlot === 'B' ? 'B' : 'A';
    const swapSet = () => ctx.set(x => { const a = x.bands; x.bands = x.bandsB || []; x.bandsB = a; x.abSlot = slot === 'A' ? 'B' : 'A'; state.sel = 0; }, true);
    box.append(H('div', { class: 'pq-bar' },
      H('div', { class: 'seg pq-ab', title: T('兩組設定，一鍵切換比較') }, ...['A', 'B'].map(k => H('button', { class: k === slot ? 'on' : '', onclick: () => { if (k !== slot) swapSet(); } }, k))),
      H('button', { class: 'btn small ghost', title: T('把目前這組複製到另一組'), onclick: () => ctx.set(x => { x.bandsB = JSON.parse(JSON.stringify(x.bands)); }, true) }, slot === 'A' ? T('複製到 B') : T('複製到 A')),
      H('span', { class: 'grow' }),
      ctx.noImport ? null : H('button', { class: 'btn small ghost', onclick: () => ctx.importText() }, T('匯入 REW / Equalizer APO'))));

    /* ── the graph ── */
    const cv = H('canvas'), graph = H('div', { class: 'pq-graph' }, cv);
    // (no line of help under the graph, user 12-02: 「很多旁邊根本不用寫這些小字」: it is the graph's tip)
    graph.title = T('拖曳圓點調整頻率和增益，滾輪調 Q（高低通調斜率），空白處點兩下新增頻段。');
    box.append(graph);
    let W = 0, Ht = 0, raf = 0;
    const xOf = f => Math.log(f / F0) / Math.log(F1 / F0) * W, fOf = x => F0 * Math.pow(F1 / F0, x / W);
    const yOf = d => Ht / 2 - d / DB * (Ht / 2 - 12), dOf = y => (Ht / 2 - y) / (Ht / 2 - 12) * DB;
    const nodeAt = b => [xOf(Math.min(F1, Math.max(F0, b.fc))), hasGain(b) && b.type !== 'BP' ? yOf(Math.max(-DB, Math.min(DB, b.type === 'TILT' ? b.gain / 2 : b.gain))) : yOf(0)];
    const draw = () => {
      raf = 0;
      if (!cv.isConnected) return;
      const dpr = devicePixelRatio || 1;
      W = graph.clientWidth; Ht = graph.clientHeight;
      if (!W || !Ht) return;
      if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(Ht * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(Ht * dpr); }
      const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, Ht);
      const css = getComputedStyle(document.documentElement), ink = css.getPropertyValue('--ink').trim() || '255,255,255';
      g.font = '10.5px system-ui, sans-serif'; g.lineWidth = 1;
      for (const f of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
        const x = Math.round(xOf(f)) + .5; g.strokeStyle = `rgba(${ink},.06)`; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, Ht); g.stroke();
        g.fillStyle = `rgba(${ink},.38)`; g.fillText(hz(f), x + 3, Ht - 5);
      }
      for (const d of [-12, -6, 0, 6, 12]) {
        const y = Math.round(yOf(d)) + .5; g.strokeStyle = `rgba(${ink},${d ? .06 : .18})`; g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
        g.fillStyle = `rgba(${ink},.38)`; g.fillText((d > 0 ? '+' : '') + d, 4, y - 3);
      }
      const N = Math.max(60, Math.min(260, Math.round(W / 2.5))), freqs = Array.from({ length: N }, (_, i) => F0 * Math.pow(F1 / F0, i / (N - 1)));
      const xs = freqs.map(xOf), y0 = yOf(0);
      const per = s.bands.map(b => curve(b, fs(), freqs));
      // each band: its own curve, filled toward 0 dB (the chosen one stronger)
      s.bands.forEach((b, i) => {
        const c = per[i], on = b.on !== false, k = i === state.sel;
        g.beginPath(); g.moveTo(xs[0], y0); c.forEach((d, j) => g.lineTo(xs[j], yOf(Math.max(-DB - 6, Math.min(DB + 6, d))))); g.lineTo(xs[N - 1], y0); g.closePath();
        g.globalAlpha = on ? (k ? .22 : .10) : .04; g.fillStyle = color(i); g.fill();
        g.globalAlpha = on ? (k ? 1 : .75) : .35; g.strokeStyle = color(i); g.lineWidth = k ? 1.8 : 1.2; g.setLineDash(on ? [] : [4, 4]);
        g.beginPath(); c.forEach((d, j) => j ? g.lineTo(xs[j], yOf(Math.max(-DB - 6, Math.min(DB + 6, d)))) : g.moveTo(xs[j], yOf(d))); g.stroke();
        g.setLineDash([]); g.globalAlpha = 1;
      });
      // the totals: per channel that has bands (L and R together while they are the same)
      const groups = { L: [], R: [], M: [], S: [] };
      s.bands.forEach((b, i) => { if (b.on === false) return; if (b.ch === 'LR') { groups.L.push(i); groups.R.push(i); } else if (groups[b.ch]) groups[b.ch].push(i); });
      const sameLR = groups.L.join() === groups.R.join();
      const lines = [];
      if (groups.L.length) lines.push([sameLR ? 'L+R' : 'L', groups.L]);
      if (groups.R.length && !sameLR) lines.push(['R', groups.R]);
      if (groups.M.length) lines.push(['M', groups.M]);
      if (groups.S.length) lines.push(['S', groups.S]);
      const text = css.getPropertyValue('--text').trim() || '#fff', tags = [];
      lines.forEach(([name, ids], li) => {
        const tot = freqs.map((_, j) => ids.reduce((a, i) => a + per[i][j], 0));
        g.strokeStyle = text; g.lineWidth = 2.2; g.globalAlpha = .92; g.setLineDash(li ? [7, 4] : []);
        g.beginPath(); tot.forEach((d, j) => { const y = yOf(Math.max(-DB - 6, Math.min(DB + 6, d))); j ? g.lineTo(xs[j], y) : g.moveTo(xs[j], y); }); g.stroke();
        g.setLineDash([]); g.globalAlpha = 1;
        tags.push({ name, y: yOf(Math.max(-DB + 1, Math.min(DB - 1, tot[N - 1]))) - 8 });
      });
      // line names at the right edge, pushed apart so they never sit on each other
      tags.sort((a, b) => a.y - b.y);
      tags.forEach((t, i) => { if (i && t.y < tags[i - 1].y + 15) t.y = tags[i - 1].y + 15; });
      const over = tags.length ? tags[tags.length - 1].y - (Ht - 22) : 0;
      if (over > 0) tags.forEach(t => { t.y -= over; });
      g.font = '600 11px system-ui, sans-serif';
      tags.forEach(t => {
        const w = g.measureText(t.name).width, x = W - 34 - w;
        g.fillStyle = 'rgba(11,16,21,.72)'; g.fillRect(x - 4, t.y - 10, w + 8, 14);
        g.fillStyle = text; g.fillText(t.name, x, t.y + 1);
      });
      // the nodes
      s.bands.forEach((b, i) => {
        const [x, y] = nodeAt(b), k = i === state.sel;
        g.beginPath(); g.arc(x, y, k ? 10 : 8.5, 0, Math.PI * 2);
        g.fillStyle = b.on === false ? 'transparent' : color(i); g.fill();
        g.lineWidth = k ? 2.5 : 1.5; g.strokeStyle = b.on === false ? color(i) : k ? text : 'rgba(0,0,0,.35)'; g.stroke();
        g.fillStyle = b.on === false ? color(i) : '#0b1015'; g.font = '700 10px system-ui, sans-serif';
        const n = String(i + 1); g.fillText(n, x - g.measureText(n).width / 2, y + 3.5);
      });
    };
    const drawSoon = () => { if (!raf) raf = requestAnimationFrame(draw); };
    requestAnimationFrame(draw);

    // drag a node (frequency, gain), the wheel (Q or slope), a double-click on empty space (a new band)
    const hit = (ex, ey) => { let best = -1, bd = 14 * 14; s.bands.forEach((b, i) => { const [x, y] = nodeAt(b), d = (x - ex) ** 2 + (y - ey) ** 2; if (d < bd) { bd = d; best = i; } }); return best; };
    const pos = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    cv.onpointerdown = e => {
      const [x, y] = pos(e), i = hit(x, y);
      if (i < 0) return;
      e.preventDefault(); state.sel = i; cv.setPointerCapture(e.pointerId);
      const b = s.bands[i];
      // from where the node is (no jump when it is grabbed); Shift: a tenth of the speed, 0.1 dB; otherwise 0.5 dB steps,
      // held on the standard frequencies and 0 dB within 6 px; Alt: free
      const [nx, ny] = nodeAt(b);
      let fine = e.shiftKey, ax = x, ay = y, bx = nx, by = ny;
      const ISO_X = [20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];
      const mv = ev => {
        const [x2, y2] = pos(ev);
        if (ev.shiftKey !== fine) { const [cx, cy] = nodeAt(b); fine = ev.shiftKey; ax = x2; ay = y2; bx = cx; by = cy; }
        const k = fine ? 0.1 : 1, px = Math.max(0, Math.min(W, bx + (x2 - ax) * k)), py = Math.max(0, Math.min(Ht, by + (y2 - ay) * k));
        let f = fOf(px);
        if (!ev.altKey) { const iso = ISO_X.find(v => Math.abs(nodeAt({ ...b, fc: v })[0] - px) <= 6 * k); if (iso) f = iso; }
        b.fc = Math.round(f);
        if (hasGain(b) && b.type !== 'BP') {
          let d = Math.max(-24, Math.min(24, dOf(py)));
          if (!ev.altKey && Math.abs(py - nodeAt({ ...b, gain: 0 })[1]) <= 6 * k) d = 0;
          d = Math.round(d * (fine ? 10 : 2)) / (fine ? 10 : 2);
          b.gain = b.type === 'TILT' ? d * 2 : d;
        }
        ctx.live(); drawSoon();
      };
      const up = () => { cv.removeEventListener('pointermove', mv); cv.removeEventListener('pointerup', up); cv.removeEventListener('pointercancel', up); ctx.set(() => { }, true); };
      cv.addEventListener('pointermove', mv); cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
      drawSoon();
    };
    cv.onwheel = e => {
      const [x, y] = pos(e); let i = hit(x, y);
      if (i < 0) return;
      e.preventDefault(); state.sel = i;
      const b = s.bands[i], up = e.deltaY < 0;
      if (steep(b) || b.type === 'LP' || b.type === 'HP') {
        if (b.type === 'LP' || b.type === 'HP') { const k = SLOPES.indexOf(b.slope || 12); b.slope = SLOPES[Math.max(0, Math.min(SLOPES.length - 1, (k < 0 ? 1 : k) + (up ? 1 : -1)))]; }
      } else if (hasQ(b)) b.q = Math.max(0.1, Math.min(20, Math.round(b.q * (up ? 1.1 : 1 / 1.1) * 100) / 100));
      ctx.live(); drawSoon();
      clearTimeout(cv._w); cv._w = setTimeout(() => ctx.set(() => { }, true), 400);
    };
    cv.ondblclick = e => {
      const [x, y] = pos(e);
      if (hit(x, y) >= 0 || s.bands.length >= 32) return;
      const fc = Math.round(fOf(x)), gain = Math.round(Math.max(-24, Math.min(24, dOf(y))) * 10) / 10;
      ctx.set(xx => { xx.bands.push({ on: true, type: 'PK', ch: 'LR', fc, gain, q: 1, slope: 12 }); xx.bandsOn = true; xx.on = true; state.sel = xx.bands.length - 1; }, true);
    };

    /* ── the bands, one chip each ── */
    const TYPES = [['PK', T('峰值')], ['LSC', T('低架')], ['HSC', T('高架')], ['LP', T('低通')], ['HP', T('高通')], ['NOTCH', T('陷波')], ['BP', T('帶通')], ['TILT', T('傾斜')]];
    const tname = t => (TYPES.find(x => x[0] === t) || TYPES[0])[1];
    const strip = H('div', { class: 'pq-strip' });
    s.bands.forEach((b, i) => strip.append(H('button', { class: 'pq-chip' + (i === state.sel ? ' sel' : '') + (b.on === false ? ' off' : ''), style: `--c:${color(i)}`, title: `${tname(b.type)} ${hz(b.fc)}Hz`,
      onclick: () => { state.sel = i; ctx.set(() => { }, true); } }, H('i'), String(i + 1), H('small', null, hz(b.fc)))));
    if (s.bands.length < 32) strip.append(H('button', { class: 'pq-chip pq-add', title: T('新增頻段'), onclick: () => ctx.set(x => {
      // a new band where the curve has room: between the others, at 0 dB
      const used = x.bands.map(b => Math.log10(b.fc)).sort((a, c) => a - c), pts = [Math.log10(30), ...used, Math.log10(16000)];
      let at = 1000, gap = 0; for (let k = 1; k < pts.length; k++) if (pts[k] - pts[k - 1] > gap) { gap = pts[k] - pts[k - 1]; at = Math.round(Math.pow(10, (pts[k] + pts[k - 1]) / 2)); }
      x.bands.push({ on: true, type: 'PK', ch: 'LR', fc: at, gain: 0, q: 1, slope: 12 }); x.bandsOn = true; x.on = true; state.sel = x.bands.length - 1;
    }, true) }, '+'));
    box.append(strip);

    /* ── the chosen band ── */
    const b = s.bands[state.sel];
    if (!b) { box.append(H('div', { class: 'dsp-hint' }, T('還沒有頻段。按「+」或在圖上點兩下新增。'))); return box; }
    const i = state.sel, upd = fn => ctx.set(x => fn(x.bands[i]), true);
    const ed = H('div', { class: 'pq-ed', style: `--c:${color(i)}` });
    // hold to hear only what this band works on (the stage plays a band-pass / pass filter there; let go: back)
    const solo = H('button', { class: 'btn small pq-solo', title: T('按住只聽這一段影響的頻率範圍，放開就回來') }, T('按住單獨聽'));
    const soloBands = () => {
      const q = Math.max(0.5, b.q || 1), t = b.type;
      const one = t === 'LSC' || t === 'LP' ? { type: 'LP', fc: b.fc, q: 0.707, slope: 24 } : t === 'HSC' || t === 'HP' ? { type: 'HP', fc: b.fc, q: 0.707, slope: 24 } : { type: 'BP', fc: b.fc, q, gain: 0 };
      return [{ on: true, ch: 'LR', gain: 0, slope: 12, ...one }];
    };
    // the hold is watched on the window: the button can be redrawn away while held, and then gets no pointerup/keyup
    const keyUp = e => { if (e.key === ' ' || e.key === 'Enter') endHold(); }, hidden = () => { if (document.hidden) endHold(); };
    const watch = on => {
      const f = on ? 'addEventListener' : 'removeEventListener';
      window[f]('pointerup', endHold, true); window[f]('pointercancel', endHold, true); window[f]('keyup', keyUp, true); window[f]('blur', endHold);
      document[f]('visibilitychange', hidden);
    };
    const down = e => {
      e.preventDefault(); if (hold) return;
      hold = { release: () => { hold = null; watch(false); document.querySelectorAll('.pq-solo.on').forEach(x => x.classList.remove('on')); ctx.restore(); } };
      watch(true); solo.classList.add('on'); ctx.preview({ ...s, on: true, bandsOn: true, bands: soloBands() });
    };
    if (hold) solo.classList.add('on');   // redrawn while held: still held
    // a button being redrawn away (blur / lost capture fire while it is still in the page) does not end it: look after
    const mine = () => setTimeout(() => { if (solo.isConnected) endHold(); });
    solo.onpointerdown = e => { solo.setPointerCapture(e.pointerId); down(e); };
    solo.onpointerup = solo.onpointercancel = solo.onlostpointercapture = mine;
    solo.onkeydown = e => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) down(e); };
    solo.onkeyup = e => { if (e.key === ' ' || e.key === 'Enter') endHold(); };
    solo.onblur = mine;
    ed.append(H('div', { class: 'dsp-row pq-head' }, ctx.sw(b.on !== false, v => upd(x => { x.on = v; })), H('b', { class: 'pq-n' }, T`頻段 ${i + 1}`), solo,
      H('span', { class: 'grow' }), H('button', { class: 'btn small ghost', onclick: () => ctx.set(x => { x.bands.splice(i, 1); state.sel = Math.max(0, i - 1); }, true) }, T('刪除'))));
    const typeSel = H('select', { class: 'sel', onchange: () => upd(x => { x.type = typeSel.value; }) });
    TYPES.forEach(([k, n]) => typeSel.append(H('option', { value: k, selected: k === b.type }, n)));
    const chSeg = H('div', { class: 'seg pq-ch', title: T('L+R：兩聲道；M：中央（人聲、低音）；S：兩側（空間感）') },
      ...[['LR', 'L+R'], ['L', 'L'], ['R', 'R'], ['M', 'M'], ['S', 'S']].map(([k, n]) => H('button', { class: (b.ch || 'L') === k ? 'on' : '', onclick: () => upd(x => { x.ch = k; }) }, n)));
    ed.append(H('div', { class: 'dsp-row pq-row' }, H('span', { class: 'dsp-lbl' }, T('類型')), typeSel, chSeg));
    if (b.type === 'LP' || b.type === 'HP')
      ed.append(H('div', { class: 'dsp-row pq-row' }, H('span', { class: 'dsp-lbl' }, T('斜率')),
        H('div', { class: 'chips pq-slopes' }, ...SLOPES.map(v => H('button', { class: 'chip' + ((b.slope || 12) === v ? ' on' : ''), onclick: () => upd(x => { x.slope = v; }) }, String(v)))),
        H('small', { class: 'muted' }, 'dB/oct')));
    const toPos = f => Math.round(Math.log(Math.min(22000, Math.max(10, f)) / 10) / Math.log(2200) * 1000), toF = p => Math.round(10 * Math.pow(2200, p / 1000));
    const live = () => { ctx.live(); drawSoon(); };
    const fPos = f => Math.log(Math.min(22000, Math.max(10, f)) / 10) / Math.log(2200) * 1000;
    const ISO = [20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];
    ed.append(ctx.slide(T('頻率'), 0, 1000, 1, toPos(b.fc), v => `${hz(toF(v))}Hz`, v => { b.fc = toF(v); live(); }, undefined,
      // a typed frequency, exactly (MIKU's slide takes the slider position for it); held on the standard (ISO) frequencies
      { typed: fPos, snaps: ISO.map(fPos) }));
    if (hasGain(b)) ed.append(ctx.slide(b.type === 'TILT' ? T('傾斜') : T('增益'), -24, 24, 0.1, b.gain, v => `${v > 0 ? '+' : ''}${(+v).toFixed(1)} dB`, v => { b.gain = v; live(); }, undefined,
      { def: 0, snaps: [-12, -6, -3, 3, 6, 12] }));
    if (hasQ(b)) ed.append(ctx.slide('Q', 0.1, 20, 0.01, b.q, v => (+v).toFixed(2), v => { b.q = v; live(); }, T('數值越大，影響的頻率範圍越窄'),
      { def: 0.71, snaps: [0.5, 0.71, 1, 1.41, 2, 4, 8] }));
    box.append(ed);
    return box;
  }

  window.DeAsspyEq = { holding: () => !!hold, editor, curve, sections, COLORS };
})();
