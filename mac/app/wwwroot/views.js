'use strict';
/* ═════════════════════════════ virtualisation ═════════════════════════════ */
function vgrid(container, items, { minW = 178, gap = 22, extra = 78, render, kind = 'album', label }) {   // extra: the name (up to two lines) and the line under it
  const content = $('#content');
  const wrap = h('div', { class: 'vgrid', 'data-kind': kind });
  container.append(wrap);
  let cols = 1, cw = minW, rowH = minW + extra + gap, nodes = new Map(), raf = 0, layoutRaf = 0;
  let laid = false, glide = false;
  function layout() {
    const W = wrap.clientWidth;
    if (!W) return;
    // remember which item sits at the top so resizing the window keeps the same albums in view
    const top0 = wrap.getBoundingClientRect().top - content.getBoundingClientRect().top;
    const anchorIdx = laid && -top0 > 0 ? Math.floor(-top0 / rowH) * cols : -1;
    const anchorFrac = laid && -top0 > 0 ? ((-top0) % rowH) / rowH : 0;
    const fixed = gridCols(kind);
    const newCols = fixed > 0 ? fixed : Math.max(2, Math.floor((W + gap) / (minW + gap)));
    const newCw = (W - gap * (newCols - 1)) / newCols;
    if (laid && newCols === cols && Math.abs(newCw - cw) < 0.5) return;
    // 每排 − / + (or Ctrl + wheel): the cards on screen glide and scale to their new places (FLIP: transform only,
    // only the few dozen cards that exist); a window resize still follows at once
    const anim = glide && laid && newCols !== cols && !Motion.quiet && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    glide = false;
    const was = anim ? new Map([...nodes].map(([i, n]) => [i, { x: (i % cols) * (cw + gap), y: Math.floor(i / cols) * rowH, s: cw }])) : null;
    const scroll0 = content.scrollTop;
    cols = newCols; cw = newCw; rowH = cw + extra + gap;
    wrap.style.height = Math.ceil(items.length / cols) * rowH + 'px';
    // reposition existing cards instead of rebuilding them (no flicker)
    for (const [i, n] of nodes) {
      n.style.width = cw + 'px';
      n.style.transform = `translate(${(i % cols) * (cw + gap)}px, ${Math.floor(i / cols) * rowH}px)`;
    }
    if (anchorIdx >= 0) {
      const wrapTop = wrap.getBoundingClientRect().top - content.getBoundingClientRect().top + content.scrollTop;
      content.scrollTop = wrapTop + (Math.floor(anchorIdx / cols) + anchorFrac) * rowH;
    }
    laid = true;
    if (raf) cancelAnimationFrame(raf);
    fadeNew = anim;
    update();
    fadeNew = false;
    if (anim) {
      const dy = content.scrollTop - scroll0;   // the list scrolled to keep its top album: start from where the eye saw it
      const moving = [];
      for (const [i, n] of nodes) {
        const o = was.get(i);
        if (!o) continue;
        const to = n.style.transform;
        n.style.transition = 'none';
        n.style.transformOrigin = '0 0';
        n.style.transform = `translate(${o.x}px, ${o.y + dy}px) scale(${o.s / cw})`;
        moving.push([n, to]);
      }
      if (moving.length) {
        void wrap.offsetWidth;
        for (const [n, to] of moving) { n.style.transition = 'transform .42s cubic-bezier(.32, .72, 0, 1)'; n.style.transform = to; }
        clearTimeout(glideT);
        glideT = setTimeout(() => { for (const [n] of moving) { n.style.transition = ''; n.style.transformOrigin = ''; } }, 480);
      }
    }
  }
  let fadeNew = false, glideT = 0;
  let firstPaint = true;
  function update() {
    raf = 0;
    const top = wrap.getBoundingClientRect().top - content.getBoundingClientRect().top;
    const viewH = content.clientHeight;
    const first = Math.max(0, Math.floor(-top / rowH) - 2), last = Math.ceil((-top + viewH) / rowH) + 2;
    const from = first * cols, to = Math.min(items.length, last * cols);
    if (label) ScrollBubble.show(items[Math.min(items.length - 1, Math.max(0, Math.floor(-top / rowH) * cols))], label);
    for (const [i, n] of nodes) if (i < from || i >= to) { ArtSharp.release(n); n.remove(); nodes.delete(i); }
    for (let i = from; i < to; i++) {
      if (nodes.has(i)) continue;
      const n = render(items[i], cw);
      n.style.width = cw + 'px';
      const pos = `translate(${(i % cols) * (cw + gap)}px, ${Math.floor(i / cols) * rowH}px)`;
      n.style.transform = pos;
      if (fadeNew) { n.style.setProperty('--i', 0); n.classList.add('pop-in'); n.addEventListener('animationend', () => n.classList.remove('pop-in'), { once: true }); }
      else if (firstPaint && !Motion.quiet) { n.style.setProperty('--pos', pos); n.style.setProperty('--i', i - from); n.classList.add('pop-in'); n.addEventListener('animationend', () => n.classList.remove('pop-in'), { once: true }); }
      wrap.append(n);
      nodes.set(i, n);
    }
    if (nodes.size) firstPaint = false;
  }
  const onScroll = () => { if (!raf) raf = requestAnimationFrame(update); };
  content.addEventListener('scroll', onScroll, { passive: true });
  const ro = new ResizeObserver(() => {
    if (!layoutRaf) layoutRaf = requestAnimationFrame(() => { layoutRaf = 0; layout(); });
  });
  ro.observe(wrap);
  const relayout = () => { glide = true; layout(); };
  window.addEventListener('gridcols', relayout);
  layout();
  return () => { content.removeEventListener('scroll', onScroll); window.removeEventListener('gridcols', relayout); ro.disconnect(); cancelAnimationFrame(raf); cancelAnimationFrame(layoutRaf); };
}

/* ── bubble next to the scrollbar while it is being dragged ── */
const ScrollBubble = {
  el: null, dragging: false,
  init() {
    const content = $('#content');
    this.el = h('div', { class: 'scroll-bubble' });
    document.body.append(this.el);
    content.addEventListener('pointerdown', e => {
      const r = content.getBoundingClientRect();
      if (e.clientX > r.right - 18) this.dragging = true;
    });
    window.addEventListener('pointerup', () => { this.dragging = false; this.el.classList.remove('on'); });
  },
  show(item, label) {
    if (!this.dragging || !item) return;
    const content = $('#content'), r = content.getBoundingClientRect();
    const frac = content.scrollTop / Math.max(1, content.scrollHeight - content.clientHeight);
    this.el.textContent = label(item);
    this.el.style.top = (r.top + 70 + frac * (r.height - 120)) + 'px';
    this.el.style.left = (r.right - 30 - this.el.offsetWidth) + 'px';
    this.el.classList.add('on');
  },
};

/* ── albums per row: 0 = automatic ── */
function gridCols(kind = 'album') { return +(uiPref(kind === 'artist' ? 'artistCols' : 'gridCols', '0')) || 0; }
function setGridCols(n, kind = 'album') {
  n = Math.max(0, Math.min(14, n));
  setUiPref(kind === 'artist' ? 'artistCols' : 'gridCols', String(n));
  window.dispatchEvent(new Event('gridcols'));
}
function colsControl(kind = 'album') {
  const label = h('span', { class: 'num cols-n', style: { minWidth: '62px', textAlign: 'center', fontSize: '13px', color: 'var(--text-2)', lineHeight: '30px' } });
  const cur = () => { const n = gridCols(kind); if (n) return n; const vg = $('.vgrid'); return vg ? Math.max(2, Math.floor((vg.clientWidth + 22) / (178 + 22))) : 6; };
  const draw = () => {
    const txt = gridCols(kind) ? T`每排 ${gridCols(kind)}` : T('自動');
    if (label.textContent === txt) return;
    const was = label.textContent;
    label.textContent = txt;
    // the number rolls in from the side it moved to (one span, transform / opacity only)
    if (!was || Motion.quiet) return;
    label.classList.remove('cols-up', 'cols-down');
    void label.offsetWidth;
    label.classList.add((parseInt(txt.replace(/\D/g, '')) || 0) >= (parseInt(was.replace(/\D/g, '')) || 0) ? 'cols-up' : 'cols-down');
  };
  const box = h('div', { class: 'seg', title: T('每排顯示數量（⌘ + 滾輪也可以調整）') },
    h('button', { onclick: () => { setGridCols(Math.max(2, cur() - 1), kind); draw(); } }, '−'),
    label,
    h('button', { onclick: () => { setGridCols(cur() + 1, kind); draw(); } }, '+'),
    h('button', { onclick: () => { setGridCols(0, kind); draw(); } }, T('自動')));
  draw();
  // the page is rebuilt on every visit: stop listening once this control has left it
  const onCols = () => { if (box.isConnected) draw(); else window.removeEventListener('gridcols', onCols); };
  window.addEventListener('gridcols', onCols);
  box._colsCleanup = () => window.removeEventListener('gridcols', onCols);
  return box;
}
// Ctrl + mouse wheel over a grid changes the number per row
document.addEventListener('wheel', e => {
  if (!e.ctrlKey && !e.metaKey) return;
  const grid = e.target.closest && e.target.closest('.vgrid');
  if (!grid) return;
  e.preventDefault();
  const kind = grid.dataset.kind || 'album';
  const curN = gridCols(kind) || Math.max(2, Math.floor((grid.clientWidth + 22) / (178 + 22)));
  setGridCols(Math.max(2, curN + (e.deltaY > 0 ? 1 : -1)), kind);
}, { passive: false });

function vlist(container, items, rowH, render) {
  const content = $('#content');
  const wrap = h('div', { class: 'vlist', style: { height: items.length * rowH + 'px' } });
  container.append(wrap);
  const nodes = new Map();
  let raf = 0, renderedFirst = -1, renderedLast = -1;
  function update() {
    raf = 0;
    const top = wrap.getBoundingClientRect().top - content.getBoundingClientRect().top;
    const first = Math.max(0, Math.floor(-top / rowH) - 8), last = Math.min(items.length, Math.ceil((-top + content.clientHeight) / rowH) + 8);
    // Pixel scrolling usually leaves the mounted rows unchanged. Track changes are marked by App.trackChanged().
    if (first === renderedFirst && last === renderedLast) return;
    renderedFirst = first; renderedLast = last;
    for (const [i, n] of nodes) if (i < first || i >= last) { ArtSharp.release(n); n.remove(); nodes.delete(i); }
    for (let i = first; i < last; i++) {
      if (nodes.has(i)) continue;
      const n = render(items[i], i);
      n.style.transform = `translateY(${i * rowH}px)`;
      wrap.append(n); nodes.set(i, n);
    }
    Views.markPlaying(wrap);
  }
  const onScroll = () => { if (!raf) raf = requestAnimationFrame(update); };
  content.addEventListener('scroll', onScroll, { passive: true });
  const ro = new ResizeObserver(() => { if (!raf) raf = requestAnimationFrame(update); });
  ro.observe(content);
  update();
  return () => { content.removeEventListener('scroll', onScroll); ro.disconnect(); cancelAnimationFrame(raf); };
}

/* ═════════════════════════════ building blocks ═════════════════════════════ */
function albumCard(al, size) {
  const art = artBox('art', ...albumArt(al), size || 200, al.title);
  art.dataset.album = al.id;
  const play = h('button', { class: 'play', title: T('播放'), html: icon('play', true), onclick: e => { e.stopPropagation(); App.playTracks(al.tracks, 0, false); } });
  art.append(play);
  const c = h('div', { class: 'card', onclick: () => {
    const open = () => { Flip.capture(al.id, art); go('#/album/' + al.id); };
    if (typeof Vinyl !== 'undefined' && Vinyl.pullOut(c, open)) return;   // VINYL: pull the record out of the sleeve first
    open();
  } },
    art, h('div', { class: 't1', title: al.title }, al.title), h('div', { class: 't2', title: al.artist + (al.year ? ' · ' + al.year : '') }, al.artist + (al.year ? ' · ' + al.year : '')));
  c.oncontextmenu = e => { e.preventDefault(); albumMenu(al, { x: e.clientX, y: e.clientY }); };
  if (Offline.album(al)) c.classList.add('offline');   // all of it on an unplugged drive (LIB-18)
  // keep play button alive across art refreshes
  const obs = new MutationObserver(() => { if (!art.contains(play)) art.append(play); });
  obs.observe(art, { childList: true });
  return c;
}

/**
 * Dragging an album card between an artist page's 專輯 and 參與作品 (.artist-part[data-mine]). Done with pointer events,
 * not HTML drag and drop: during a native drag the window gets no wheel, so the page couldn't be scrolled. While
 * dragging, the wheel scrolls as usual, and near the top / bottom of the page it scrolls by itself, faster closer
 * to the edge. A copy of the cover follows the pointer; Esc cancels.
 */
const AlbumDrag = {
  bind(card, al, mine, drop) {
    card.draggable = false;
    card.addEventListener('dragstart', e => e.preventDefault());   // the cover image's own drag
    card.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.pointerType === 'touch' || e.target.closest('button')) return;
      this.arm(e, card, al, mine, drop);
    });
  },
  arm(e0, card, al, mine, drop) {
    const x0 = e0.clientX, y0 = e0.clientY, content = $('#content');
    let on = false, ghost = null, x = x0, y = y0, zone = null, raf = 0, last = 0;
    const zoneAt = () => {
      const z = document.elementFromPoint(x, y)?.closest('.artist-part');
      if (z === zone) return;
      zone?.classList.remove('drop-on');
      zone = z && (z.dataset.mine === '1') !== mine ? z : null;   // only the other part takes it
      zone?.classList.add('drop-on');
    };
    // scrolling near the edges: up to ~1100 px/s at the very edge, time-based so it's even on any refresh rate
    const tick = t => {
      raf = 0;
      if (!on) return;
      const r = content.getBoundingClientRect(), edge = Math.min(110, r.height / 4);
      const into = y < r.top + edge ? -(r.top + edge - y) : y > r.bottom - edge ? y - (r.bottom - edge) : 0;
      if (into) {
        const dt = last ? Math.min(50, t - last) : 16;
        const v = Math.sign(into) * 1100 * Math.min(1, Math.abs(into) / edge) ** 2;
        content.scrollTop += v * dt / 1000;
        zoneAt();
        last = t;
        raf = requestAnimationFrame(tick);
      } else last = 0;
    };
    const place = () => { if (ghost) ghost.style.transform = `translate(${x - 60}px, ${y - 60}px)`; };
    const start = () => {
      on = true;
      const art = card.querySelector('.art');
      ghost = h('div', { class: 'album-ghost' + (Motion.quiet ? ' quiet' : '') });
      const img = art?.querySelector('img');
      if (img) ghost.append(h('img', { src: img.currentSrc || img.src, alt: '' }));
      document.body.append(ghost);
      document.body.classList.add('album-dragging');
      card.classList.add('drag-src');
      getSelection()?.removeAllRanges();
      place();
    };
    const move = e => {
      x = e.clientX; y = e.clientY;
      if (!on) { if (Math.hypot(x - x0, y - y0) < 6) return; start(); }
      e.preventDefault();
      place();
      zoneAt();
      if (!raf) raf = requestAnimationFrame(tick);
    };
    const onScroll = () => on && zoneAt();   // the wheel moved the page under the pointer
    const end = (ok) => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', cancel);
      removeEventListener('keydown', key, true);
      content.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(raf);
      if (!on) return;
      on = false;
      ghost.remove();
      zone?.classList.remove('drop-on');
      document.body.classList.remove('album-dragging');
      card.classList.remove('drag-src');
      // the click that ends a drag doesn't open the album
      const stop = ev => { ev.stopPropagation(); ev.preventDefault(); };
      addEventListener('click', stop, true);
      setTimeout(() => removeEventListener('click', stop, true), 0);
      if (ok && zone) drop(zone.dataset.mine === '1');
    };
    const up = () => end(true), cancel = () => end(false);
    const key = e => { if (e.key === 'Escape' && on) { e.preventDefault(); e.stopPropagation(); end(false); } };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', cancel);
    addEventListener('keydown', key, true);
    content.addEventListener('scroll', onScroll, { passive: true });
  },
};

// The other names on this artist's page (分開 takes one off), and names that may be the same artist (合併 joins them):
// Lib.linkArtists / ArtistLinks.
function artistAka(name) {
  const ar = Lib.artistMap.get(name);
  const joined = [...new Set((ar?.joined || []).filter(n => norm(n) !== norm(name)))];
  const maybe = Lib.nameVariants(name).slice(0, 6);
  if (!joined.length && !maybe.length) return null;
  const chip = (n, label, run) => h('span', { class: 'aka-name' }, n, h('button', { class: 'aka-btn', onclick: run }, label));
  return h('div', { class: 'aka' },
    joined.length ? h('span', { class: 'aka-group' }, h('span', { class: 'aka-label' }, T('也包含')), ...joined.map(n => chip(n, T('分開'), () => ArtistLinks.set(n, '')))) : null,
    maybe.length ? h('span', { class: 'aka-group' }, h('span', { class: 'aka-label' }, T('可能是同一位')), ...maybe.map(n => chip(n, T('合併'), () => ArtistLinks.set(n, name)))) : null);
}
function artistCard(ar, size) {
  const c = h('div', { class: 'card artist', onclick: () => go('#/artist/' + encodeURIComponent(ar.name)) },
    artBox('art', 'r', ar.name, size || 200, ar.name),
    h('div', { class: 't1' }, ar.name), h('div', { class: 't2' }, T`${ar.albums.length} 張專輯`));
  return c;
}

function trackRow(t, i, list, opts = {}) {
  const n = h('div', { class: 'n num' },
    h('span', null, opts.number ?? t.no ?? i + 1),
    h('div', { class: 'pi', html: icon('play', true) }),
    h('div', { class: 'eq', html: '<i></i><i></i><i></i>' }));
  if (opts.art) n.replaceChildren(artBox('thumb', ...trackArt(t), 40, t.album?.title), h('div', { class: 'eq', html: '<i></i><i></i><i></i>' }));
  const alCell = h('div', { class: 'al' });
  if (opts.album !== false && t.album) alCell.append(h('a', { onclick: e => { e.stopPropagation(); go('#/album/' + t.albumId); } }, t.album.title));
  else if (opts.album === false) alCell.textContent = t.composer || '';
  const fav = h('button', { class: 'icon-btn more' + (App.favs.has(t.id) ? ' fav-on' : ''), html: icon(App.favs.has(t.id) ? 'heartf' : 'heart'), title: T('最愛') });
  fav.onclick = e => { e.stopPropagation(); const on = App.toggleFav(t.id); fav.classList.toggle('fav-on', on); fav.innerHTML = icon(on ? 'heartf' : 'heart'); };
  if (App.favs.has(t.id)) fav.style.opacity = 1;
  const r = h('div', { class: 'row', 'data-id': t.id },
    n,
    h('div', { class: 'tt' }, h('div', { title: t.title }, t.title), h('div', { class: 'a' }, t.artist || '')),
    alCell,
    h('div', { class: 'fmt' }, fmtQuality(t.codec, t.rate, t.bits)),
    h('div', { class: 'd num' }, fmtTime(t.dur)),
    fav);
  Offline.mark(r, t);   // on an unplugged drive: greyed out (LIB-18)
  const at = () => list[i] === t ? i : list.indexOf(t);
  r.ondblclick = () => App.playTracks(list, at());
  n.onclick = e => { e.stopPropagation(); App.playTracks(list, at()); };
  TrackSel.bind(r, t, list, at);
  r.oncontextmenu = e => { e.preventDefault(); if (!TrackSel.menu(e, r)) trackMenu(t, { x: e.clientX, y: e.clientY }, list); };
  return r;
}

/* Selecting several songs in a list (12-16, Discord request): a click selects one row (as before), Ctrl+click (⌘ on the
   Mac) adds / takes away one, Shift+click selects from the last clicked row to this one (Ctrl+Shift adds the range),
   Ctrl+A (⌘A) every song of the list on the page; Esc lets go. A right-click on one of several selected rows opens the
   menu for all of them (tracksMenu: play, queue, playlist, favourites…; a playlist's page adds 移除). The selection is
   the list's track ids, so a virtual list draws its new rows selected. Costs nothing per row but its click handler. */
const TrackSel = {
  list: null, ids: new Set(), anchor: -1,
  mod(e) { return Keys.IS_MAC ? e.metaKey : e.ctrlKey; },
  /** A song row of `list`; at(): its index in the list now. */
  bind(r, t, list, at) {
    r._ts = { t, list, at };
    if (list === this.list && this.ids.has(t.id)) r.classList.add('sel');
    r.onclick = e => this.click(e, r);
  },
  set(list, ids, anchor) { this.list = list; this.ids = ids; this.anchor = anchor; this.paint(); },
  click(e, r) {
    const { t, list, at } = r._ts, i = at(), same = list === this.list;
    if (e.shiftKey && same && this.anchor >= 0) {
      const ids = this.mod(e) ? new Set(this.ids) : new Set();
      for (let k = Math.min(this.anchor, i), b = Math.max(this.anchor, i); k <= b; k++) if (list[k]) ids.add(list[k].id);
      this.set(list, ids, this.anchor);
    } else if (this.mod(e) && same) {
      this.ids.has(t.id) ? this.ids.delete(t.id) : this.ids.add(t.id);
      this.set(list, this.ids, i);
    } else this.set(list, new Set([t.id]), i);
  },
  /** Right-click on a row: one of several selected → the menu for all of them (true); otherwise that row alone.
   *  extra(tracks): the page's own items for them (a playlist's 移除). */
  menu(e, r, extra) {
    const { t, list, at } = r._ts;
    if (list === this.list && this.ids.size > 1 && this.ids.has(t.id)) {
      const ts = this.tracks();
      tracksMenu(ts, { x: e.clientX, y: e.clientY }, extra ? extra(ts) : null);
      return true;
    }
    if (this.ids.size > 1) this.set(list, new Set([t.id]), at());
    return false;
  },
  tracks() { return this.list ? this.list.filter(t => this.ids.has(t.id)) : []; },
  paint() {
    const on = r => r._ts && r._ts.list === this.list && this.ids.has(r._ts.t.id);
    for (const r of document.querySelectorAll('.row.sel')) if (!on(r)) r.classList.remove('sel');
    if (this.list && this.ids.size) for (const r of document.querySelectorAll('.row[data-id]')) if (on(r)) r.classList.add('sel');
  },
  /** Ctrl+A: every song of the list last clicked when it is on the page, else of the first list on the page. */
  all() {
    let list = null, first = null;
    for (const r of document.querySelectorAll('#content .row[data-id]')) {
      if (!r._ts) continue;
      first = first || r._ts.list;
      if (r._ts.list === this.list) { list = this.list; break; }
    }
    list = list || first;
    if (!list || !list.length) return false;
    this.set(list, new Set(list.map(t => t.id)), list === this.list && this.anchor >= 0 ? this.anchor : 0);
    return true;
  },
  /** Esc: lets go of the selection; true when several songs were selected (the key did that and nothing else). */
  clear() {
    const n = this.ids.size;
    if (!n) return false;
    this.set(null, new Set(), -1);
    return n > 1;
  },
};

function thead(albumLabel = T('專輯')) {
  return h('div', { class: 'thead' }, h('div', { style: { textAlign: 'center' } }, '#'), h('div', null, T('標題')), h('div', null, albumLabel), h('div', { class: 'fmt' }, T('格式')), h('div', { style: { textAlign: 'right' } }, T('時間')), h('div'));
}

function heroBg(kind, id) {
  const bg = h('div', { class: 'hero-bg' });
  const img = new Image();
  img.onload = () => { bg.style.backgroundImage = `url("${img.src}")`; };
  img.src = artUrl(kind, id, 128);
  return bg;
}

function pageHead(title, sub, tools) {
  return h('div', { class: 'page-head' }, h('h1', null, title), sub != null ? h('div', { class: 'sub num' }, sub) : null, tools ? h('div', { class: 'tools' }, tools) : null);
}

function seg(options, value, onchange) {
  const box = h('div', { class: 'seg' });
  for (const [v, label] of options) {
    const b = h('button', { class: v === value ? 'on' : '', 'data-label': typeof label === 'string' ? label : null }, label);   // data-label: app.css keeps the bold width reserved
    b.onclick = () => { $$('button', box).forEach(x => x.classList.remove('on')); b.classList.add('on'); onchange(v); };
    box.append(b);
  }
  return box;
}

const uiPref = (k, d) => (App.settings.ui && App.settings.ui[k]) || d;

/**
 * The sort direction beside a sort selector: says which way the list runs for the sort chosen
 * (新→舊 / 舊→新 for dates, A→Z / Z→A for names); a click turns it round. rev() is read when drawing.
 */
function sortDir(key, sortNow, ondraw) {
  const words = { added: [T('新→舊'), T('舊→新')], year: [T('新→舊'), T('舊→新')] };
  const b = h('button', { class: 'btn small sortdir', title: T('反向排列') });
  const all = [T('新→舊'), T('舊→新'), 'A→Z', 'Z→A'];   // every label stacked in one cell, so the button never changes width
  const paint = () => { const w = words[sortNow()] || ['A→Z', 'Z→A']; const cur = w[uiPref(key, '') === 'rev' ? 1 : 0]; b.innerHTML = icon('down') + `<span class="sd-w"><span>${cur}</span>${all.filter(x => x !== cur).map(x => `<i aria-hidden="true">${x}</i>`).join('')}</span>`; b.classList.toggle('rev', uiPref(key, '') === 'rev'); };
  b.onclick = () => { setUiPref(key, uiPref(key, '') === 'rev' ? 'fwd' : 'rev'); paint(); ondraw(); };
  paint();
  return { el: b, paint, rev: () => uiPref(key, '') === 'rev' };
}
function setUiPref(k, v) { (App.settings.ui = App.settings.ui || {})[k] = v; Host.call('ui', { key: k, value: v }); }

/* rails (home page) use the same albums-per-row setting */
function sizeRail(r) {
  const apply = () => {
    if (!r.isConnected) return;
    const n = gridCols('album');
    if (!n) { r.style.gridAutoColumns = ''; return; }
    const W = r.clientWidth - 72;
    if (W > 0) r.style.gridAutoColumns = Math.floor((W - 22 * (n - 1)) / n) + 'px';
  };
  const raf = requestAnimationFrame(apply);
  window.addEventListener('gridcols', apply);
  const ro = new ResizeObserver(apply);
  ro.observe(r);
  r._sizeRailCleanup = () => { cancelAnimationFrame(raf); window.removeEventListener('gridcols', apply); ro.disconnect(); };
}

/* Horizontal rails: ‹ › buttons in the header (the scrollbar is hidden and a mouse wheel scrolls the page),
   plus a soft fade on the edge that still has more cards. Attached to every .rail after a view renders.

   A click turns the rail by one page of whole cards, to a fixed stop: the same click always travels the same
   distance at the same pace, and the card that was half out of view lands flush with the edge. The stop is worked
   out from where the rail is heading, not from where the glide happens to be, so two quick clicks turn two pages
   (measured from mid-glide, the second click added less than a page and each landed somewhere else). The covers of
   the next page are fetched before it comes into view, so the first glide over a page is as smooth as the later ones
   (they used to load, decode and fade in while it was moving). */
function attachRailNav(root) {
  const cleanups = [];
  root.querySelectorAll('.seg').forEach(b => { if (b._colsCleanup) cleanups.push(b._colsCleanup); });
  for (const r of root.querySelectorAll('.rail')) {
    if (r._sizeRailCleanup) cleanups.push(r._sizeRailCleanup);
    if (r.dataset.nav) continue;
    r.dataset.nav = '1';
    let head = r.previousElementSibling;
    if (!head || !head.classList.contains('rail-head')) continue;
    const prev = h('button', { class: 'round-btn rail-btn', title: T('向左'), html: icon('left') });
    const next = h('button', { class: 'round-btn rail-btn', title: T('向右'), html: icon('right') });
    let target = null, settleT = 0, warmT = 0;   // target: where the glide in progress is heading (null at rest)
    /** The distance from one card to the next, and how many whole cards fit in the rail. */
    const grid = () => {
      const a = r.children[0], b = r.children[1];
      if (!a) return null;
      const ra = a.getBoundingClientRect();
      const pitch = b ? b.getBoundingClientRect().left - ra.left : ra.width;
      if (!(pitch > 0)) return null;
      const pad = ra.left - r.getBoundingClientRect().left + r.scrollLeft;   // the rail's own left padding
      return { pitch, fit: Math.max(1, Math.floor((r.clientWidth - pad + (pitch - ra.width) + 1) / pitch)) };
    };
    const step = dir => {
      const g = grid(), max = r.scrollWidth - r.clientWidth;
      if (!g || max <= 0) return;
      const from = target != null ? target : r.scrollLeft, page = g.fit * g.pitch;
      // the next page stop in that direction (stops: every `fit` cards from the start, and the end)
      let to = dir > 0 ? (Math.floor(from / page + .02) + 1) * page : (Math.ceil(from / page - .02) - 1) * page;
      if (Math.abs(to - from) < page * .5) to += dir * page;                  // a stop that is almost here: the one after it
      to = Math.max(0, Math.min(max, to));
      if (max - to < g.pitch * .5) to = max;                                  // (no stop a sliver before the end)
      if (Math.abs(to - from) < 1) return;
      target = to;
      warm(to);
      r.scrollTo({ left: to, behavior: PageEffects.reduced('scroll') ? 'instant' : 'smooth' });
    };
    prev.onclick = () => step(-1);
    next.onclick = () => step(1);
    const nav = h('div', { class: 'rail-nav' }, prev, next);
    head.append(nav);
    /** Covers within a page of `left` (default: of where the rail is) load now instead of when they scroll into view. */
    const warm = (left = r.scrollLeft) => {
      const w = r.clientWidth, x0 = r.getBoundingClientRect().left - r.scrollLeft;
      for (const img of r.querySelectorAll('img[loading="lazy"]')) {
        const b = img.parentNode.getBoundingClientRect(), x = b.left - x0;   // the cover's place along the rail
        if (x + b.width > left - w && x < left + 2 * w) img.loading = 'eager';
      }
    };
    const warmSoon = () => { clearTimeout(warmT); warmT = setTimeout(() => { if (r.isConnected) warm(); }, 120); };
    let shown = null, more = '';
    const sync = () => {
      const max = r.scrollWidth - r.clientWidth, left = r.scrollLeft;
      const atStart = left <= 2, atEnd = left >= max - 2, any = max > 4;
      // written only when they change: this runs for every scroll event
      if (shown !== any) { shown = any; nav.style.visibility = any ? '' : 'hidden'; }
      if (prev.disabled !== atStart) prev.disabled = atStart;
      if (next.disabled !== atEnd) next.disabled = atEnd;
      const m = (!atStart && any ? 'l' : '') + (!atEnd && any ? 'r' : '');
      if (m !== more) { more = m; r.classList.toggle('more-l', m.includes('l')); r.classList.toggle('more-r', m.includes('r')); }
    };
    // the glide is over (or the rail was moved by hand): the next click starts from where it is
    const settled = () => { clearTimeout(settleT); settleT = 0; target = null; warmSoon(); };
    const onScroll = () => { sync(); clearTimeout(settleT); settleT = setTimeout(settled, 160); };
    r.addEventListener('scroll', onScroll, { passive: true });
    r.addEventListener('scrollend', settled, { passive: true });
    // about to be used: the pointer is on the rail or its heading
    const intent = () => warm();
    r.addEventListener('pointerenter', intent, { passive: true });
    head.addEventListener('pointerenter', intent, { passive: true });
    // drag the rail with the mouse to scroll it (the ‹ › buttons were the only way with a mouse). A press that moves
    // more than a few pixels sideways is a drag: the rail follows the pointer and the click that ends it opens nothing.
    // A flick keeps gliding and slows down by itself (Fling, dragscroll.js) and stops wherever it
    // comes to rest, with no snapping to a card.
    let drag = null, stopGlide = () => {};
    const onDown = e => {
      if (e.button !== 0 || e.pointerType !== 'mouse' || e.target.closest('button')) return;
      if (r.scrollWidth - r.clientWidth <= 4) return;
      stopGlide();   // a press catches a gliding rail
      drag = { x: e.clientX, y: e.clientY, left: r.scrollLeft, on: false, samples: [] };
      Fling.track(drag.samples, e.clientX);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    };
    const onMove = e => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      if (!drag.on) {
        const dy = e.clientY - drag.y;
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        if (Math.abs(dy) > Math.abs(dx) || document.documentElement.classList.contains('drag-scrolling')) { onUp(); return; }   // up or down: the page's drag (dragscroll.js)
        drag.on = true; target = null;
        r.classList.add('dragging');
        r.style.scrollSnapType = 'none'; r.style.scrollBehavior = 'auto';
        warm();
      }
      Fling.track(drag.samples, e.clientX);
      r.scrollLeft = drag.left - dx;
      e.preventDefault();
    };
    const endDrag = () => { r.classList.remove('dragging'); r.style.scrollSnapType = ''; r.style.scrollBehavior = ''; };
    const onUp = e => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      const d = drag; drag = null;
      if (!d || !d.on) return;
      // the click that follows this release belongs to the drag, not to the card under the pointer
      const eat = ev => { ev.stopPropagation(); ev.preventDefault(); };
      r.addEventListener('click', eat, { capture: true, once: true });
      setTimeout(() => r.removeEventListener('click', eat, true), 0);
      if (e && e.type === 'pointerup') Fling.track(d.samples, e.clientX);
      stopGlide = Fling.glide(r, 'x', -Fling.speed(d.samples), () => { endDrag(); stopGlide = () => {}; }, .997);
    };
    const noNativeDrag = e => e.preventDefault();   // the cover image's own drag would take the pointer away
    r.addEventListener('pointerdown', onDown);
    r.addEventListener('dragstart', noNativeDrag);
    const ro = new ResizeObserver(() => { target = null; sync(); });
    ro.observe(r);
    const raf = requestAnimationFrame(sync);
    cleanups.push(() => {
      r.removeEventListener('scroll', onScroll); r.removeEventListener('scrollend', settled);
      r.removeEventListener('pointerenter', intent); head.removeEventListener('pointerenter', intent);
      ro.disconnect(); cancelAnimationFrame(raf); clearTimeout(settleT); clearTimeout(warmT);
      r.removeEventListener('pointerdown', onDown); r.removeEventListener('dragstart', noNativeDrag); stopGlide(); onUp();
    });
  }
  return () => cleanups.forEach(cleanup => cleanup());
}

/* YouTube Music lives in a native panel over the content area; hide it whenever something overlays it. */
const YT = {
  frame: null, shown: false,
  sync() {
    const f = YT.frame;
    const visible = !!(f && f.isConnected && !NowPlaying.open && !Drawer.open && !Popover.el && !document.querySelector('.modal-scrim') && !(window.ArtPicker && ArtPicker.el) && !(window.CoverView && CoverView.el));
    if (visible) {
      const r = f.getBoundingClientRect();
      const bounds = [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height), window.devicePixelRatio || 1];
      const key = bounds.join(',');
      if (!YT.shown || YT.bounds !== key) Host.call('yt.show', { x: bounds[0], y: bounds[1], w: bounds[2], h: bounds[3], dpr: bounds[4] });
      YT.bounds = key; YT.shown = true;
    } else if (YT.shown) { Host.call('yt.hide'); YT.shown = false; YT.bounds = null; }
  },
};
window.addEventListener('resize', () => YT.sync());

/* ═════════════════════════════ views ═════════════════════════════ */
let shuffleSeed = null;
function randomOrder(list) {
  for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  return list;
}
// Romaji keys are made in idle time once the search box is first used, so the first romaji search doesn't wait for them.
let searchWarmed = null;
function searchWarm() {
  if (!Lib.tracks || searchWarmed === Lib.tracks) return;
  searchWarmed = Lib.tracks;
  const names = [];
  for (const t of Lib.tracks) names.push(t.title ?? t.name, t.artist, t.album && t.album.title);
  let i = 0;
  const idle = window.requestIdleCallback || (f => setTimeout(() => f({ timeRemaining: () => 8 }), 50));
  const step = deadline => {
    while (i < names.length && deadline.timeRemaining() > 2) { const n = names[i++]; if (n && SearchJa.hasJa(n)) SearchJa.key(n); }
    if (i < names.length) idle(step);
  };
  idle(step);
}
document.addEventListener('focusin', e => { if (e.target && e.target.id === 'q') searchWarm(); });
// The artists list only has album artists; search also finds artists who only appear on tracks (a compilation's
// "FEEL SO BAD"), with the albums those tracks are on.
let searchArtistCache = null;
function searchArtists() {
  if (searchArtistCache && searchArtistCache.tracks === Lib.tracks && searchArtistCache.artists === Lib.artists) return searchArtistCache.list;
  const extra = new Map();
  for (const t of Lib.tracks) {
    for (const name of (t.artists && t.artists.length ? t.artists : [t.artist])) {
      if (!realArtist(name) || Lib.artistMap.has(name)) continue;
      let ar = extra.get(name);
      if (!ar) extra.set(name, ar = { name, albums: [], s: norm(name) });
      if (t.album && !ar.albums.includes(t.album)) ar.albums.push(t.album);
    }
  }
  const list = Lib.artists.concat([...extra.values()]);
  searchArtistCache = { tracks: Lib.tracks, artists: Lib.artists, list };
  return list;
}
const Views = {
  /** 首頁's 我的最愛 row: the albums of the favourite songs (an album once). */
  favAlbums(favs) { return [...new Set([...favs].map(id => Lib.trackById.get(id)?.album).filter(Boolean))].slice(0, 24); },
  /** The favourites changed elsewhere (the phone remote, ids renamed): the hearts of the rows shown follow at once, and
   *  我的最愛 / the home page's 我的最愛 row are drawn again when what they list changed. */
  favsChanged(was) {
    for (const b of $$('#view .row[data-id] > .icon-btn.more')) {
      const on = App.favs.has(b.parentElement.dataset.id);
      if (b.classList.contains('fav-on') === on) continue;
      b.classList.toggle('fav-on', on); b.innerHTML = icon(on ? 'heartf' : 'heart'); b.style.opacity = on ? 1 : '';
    }
    const name = Router.cur.name;
    if (name === 'favorites') Router.render(true, 'none');
    else if (name === 'home' && Views.favAlbums(was).map(a => a.id).join() !== Views.favAlbums(App.favs).map(a => a.id).join()) Router.render(true, 'none');
  },

  markPlaying(root = document) {
    const id = App.state.trackId;
    $$('.row.playing', root).forEach(r => { if (r.dataset.id !== id) r.classList.remove('playing'); });
    if (id) $$(`.row[data-id="${id}"]`, root).forEach(r => r.classList.add('playing'));
  },

  home(view) {
    if (!App.settings.folders || App.settings.folders.length === 0) return Views.onboarding(view);
    if (!Lib.albums.length) {
      view.append(h('div', { class: 'empty' }, h('div', { class: 'box' }, h('h2', null, T('正在建立曲庫')), h('p', null, T('第一次掃描大型曲庫需要幾分鐘，完成後會自動顯示。')))));
      return;
    }
    if (!shuffleSeed || shuffleSeed.length !== Lib.albums.length || !Lib.albums.includes(shuffleSeed[0])) shuffleSeed = randomOrder(Lib.albums.slice());
    const rail = (title, albums, link) => {
      if (!albums.length) return;
      const [label, act] = typeof link === 'string' ? [T('顯示全部'), () => go(link)] : (link || []);
      view.append(h('div', { class: 'rail-head' }, h('h2', null, title), act ? h('a', { onclick: act }, label) : null));
      const r = h('div', { class: 'rail' });
      sizeRail(r);
      albums.forEach((a, k) => { const c = albumCard(a, 176); if (k < 10) { c.classList.add('stagger'); c.style.setProperty('--i', k); } r.append(c); });
      view.append(r);
    };
    view.append(h('div', { style: { height: '8px' } }));
    const recentTracks = (App.settings.recent || []).map(id => Lib.trackById.get(id)).filter(Boolean);
    // an album played in several versions (FLAC and DSD…) shows once, as its best version, like the album lists
    rail(T('最近聆聽'), [...new Set(recentTracks.map(t => t.album && (t.album.versions ? t.album.versions[0] : t.album)).filter(Boolean))].slice(0, 24), '#/recent');
    rail(T('最近加入'), Lib.albums.slice().sort((a, b) => b.added - a.added).slice(0, 24), '#/albums');
    rail(T('我的最愛'), Views.favAlbums(App.favs), '#/favorites');
    rail(T('高解析度'), shuffleSeed.filter(a => a.qc).slice(0, 24), [T('顯示全部'), () => { setUiPref('albumFilter', 'hires'); go('#/albums'); }]);
    rail(T('隨機探索'), shuffleSeed.filter(a => !a.qc).slice(0, 24), [T('換一批'), () => { shuffleSeed = null; Router.render(true, 'none'); }]);
    const artists = Lib.artists.filter(a => a.albums.length > 1);
    if (artists.length) {
      view.append(h('div', { class: 'rail-head' }, h('h2', null, T('演出者', 'nav')), h('a', { onclick: () => go('#/artists') }, T('顯示全部'))));
      const r = h('div', { class: 'rail', style: { gridAutoColumns: '150px' } });
      randomOrder(artists.slice()).slice(0, 20).forEach(a => r.append(artistCard(a, 150)));
      view.append(r);
    }
  },

  onboarding(view) {
    const box = h('div', { class: 'box' });
    box.innerHTML = `<div style="display:flex;justify-content:center;gap:16px;align-items:center">${Brand.svg(70)}</div>`;
    box.append(h('h2', null, T('加入音樂資料夾')), h('p', null, T('選擇存放音樂的資料夾，MIKU 會讀取標籤並建立曲庫。除非你用「編輯標籤」修改，音樂檔案不會被更動。')));
    box.append(h('button', { class: 'btn primary', html: icon('folder') + T('選擇資料夾'), onclick: async () => { const f = await Host.call('folder.add'); if (f) { App.settings.folders = f; Router.render(); } } }));
    const chips = h('div', { class: 'chips' });
    box.append(chips);
    Host.call('suggestFolders').then(list => (list || []).forEach(p => chips.append(h('button', {
      class: 'chip', html: icon('folder') + esc(p),
      onclick: async () => { const f = await Host.call('folder.addPath', { path: p }); App.settings.folders = f; Router.render(); },
    }))));
    view.append(h('div', { class: 'empty' }, box));
  },

  albums(view) {
    let sort = uiPref('albumSort', 'added'), filter = uiPref('albumFilter', 'all');
    const coll = Lib.collator;
    const sorters = {
      added: (a, b) => b.added - a.added,
      artist: (a, b) => coll.compare(a.artist, b.artist) || (a.year - b.year) || coll.compare(a.title, b.title),
      title: (a, b) => coll.compare(a.title, b.title),
      year: (a, b) => (b.year || 0) - (a.year || 0) || coll.compare(a.artist, b.artist),
      // like 音樂庫 → 資料夾 (tree): folder by folder from the outermost down, a folder's own album before its subfolders'
      folder: (a, b) => {
        const x = albumDir(a), y = albumDir(b);
        for (let i = 0; i < Math.min(x.segs.length, y.segs.length); i++) { const c = coll.compare(x.segs[i], y.segs[i]); if (c) return c; }
        return (x.segs.length - y.segs.length) || coll.compare(a.title, b.title);
      },
    };
    // an album's folder: the folder all its tracks are under (a multi-disc album in Disc1 / Disc2 → their parent)
    const dirCache = new Map();
    const albumDir = al => {
      let d = dirCache.get(al);
      if (d) return d;
      const paths = [...new Set(al.tracks.map(t => t.dir).filter(Boolean))].map(p => p.split(/[\\/]+/).filter(Boolean));
      let segs = paths[0] || [];
      for (const p of paths.slice(1)) { let i = 0; while (i < segs.length && i < p.length && coll.compare(segs[i], p[i]) === 0) i++; segs = segs.slice(0, i); }
      // the scroll bubble: the first folder under the library folder it is in (D:\MUSIC\Aimer\… → Aimer)
      const full = segs.join('/').toLowerCase();
      const root = (App.settings.folders || []).map(r => r.split(/[\\/]+/).filter(Boolean)).filter(r => r.length <= segs.length && full.startsWith(r.join('/').toLowerCase()))
        .sort((p, q) => q.length - p.length)[0];
      const top = segs[root ? root.length : 0] || segs[segs.length - 1] || '—';
      dirCache.set(al, d = { segs, top });
      return d;
    };
    let cleanup;
    const host = h('div');
    const draw = () => {
      cleanup && cleanup();
      host.textContent = '';
      let list = Lib.albums.filter(a => filter === 'all' || (filter === 'hires' ? a.qc === 'hi' : filter === 'dsd' ? a.qc === 'dsd' : true));
      list.sort(sorters[sort]);
      if (dir.rev()) list.reverse();
      head.querySelector('.sub').textContent = T`${list.length} 張`;
      const firstChar = s => { const c = [...(s || '').trim()][0] || '#'; return /[a-z]/i.test(c) ? c.toUpperCase() : c; };
      const labels = {
        added: a => { const d = new Date((a.added - 62135596800) * 1000); return isNaN(d) ? '' : `${d.getFullYear()} / ${d.getMonth() + 1}`; },
        artist: a => firstChar(a.artist), title: a => firstChar(a.title), year: a => a.year || '—', folder: a => albumDir(a).top,
      };
      cleanup = vgrid(host, list, { render: albumCard, label: labels[sort] });
    };
    const dir = sortDir('albumSortDir', () => sort, () => draw());
    const head = pageHead(T('專輯', 'nav'), '', [
      seg([['all', T('全部')], ['hires', 'Hi-Res'], ['dsd', 'DSD']], filter, v => { filter = v; setUiPref('albumFilter', v); draw(); }),
      seg([['added', T('最近加入')], ['artist', T('演出者')], ['title', T('名稱')], ['year', T('年份')], ['folder', T('資料夾')]], sort, v => { sort = v; setUiPref('albumSort', v); dir.paint(); draw(); }),
      dir.el,
      colsControl('album'),
    ]);
    view.append(head, host);
    draw();
    return () => cleanup && cleanup();
  },

  album(view, id) {
    let al = Lib.albumById.get(id);
    if (!al) {
      // the album was changed and got a new id (tags saved, files renamed…): show it under its new address
      const now = Lib.resolve(id);
      if (now) { history.replaceState(history.state, '', '#/album/' + now); al = Lib.albumById.get(now); }
    }
    if (!al) { view.append(h('div', { class: 'empty' }, T('找不到這張專輯'))); return; }
    const [kind, artId] = albumArt(al);
    const discs = new Set(al.tracks.map(t => t.disc)).size;
    const cover = artBox('cover', kind, artId, 300, al.title);
    if (!al.cd) cover.onclick = () => CoverView.open(al);
    const meta = h('div', { class: 'meta' },
        h('div', { class: 'kind' }, al.cd ? T`音樂 CD · ${Cd.info.disc.drive}` : al.loose ? T('資料夾') : T('專輯')),
        h('h1', { title: al.title }, al.title),
        h('div', { class: 'by' }, ...artistLinks(al.artists.length ? al.artists : [al.artist])),
        h('div', { class: 'facts num' },
          al.year ? h('span', null, al.year) : null,
          h('span', null, T`${al.tracks.length} 首 · ${fmtLong(al.dur)}`),
          al.genre ? h('span', null, '· ' + al.genre) : null,
          al.versions
            ? h('button', { class: 'badge ver ' + al.qc, title: T`這張專輯有 ${al.versions.length} 個版本，點一下切換`, onclick: e => versionMenu(al, e.currentTarget) },
              qualityLabel(al), h('span', { class: 'ver-n' }, T`${al.versions.length} 個版本`), h('span', { class: 'caret', html: icon('down') }))
            : h('span', { class: 'badge ' + al.qc }, qualityLabel(al))),
        h('div', { class: 'actions' },
          h('button', { class: 'btn primary', html: icon('play', true) + T('播放'), onclick: () => App.playTracks(al.tracks, 0, false) }),
          h('button', { class: 'btn', html: icon('shuffle') + T('隨機'), onclick: () => App.playTracks(al.tracks, -1, true) }),
          al.cd ? h('button', { class: 'btn', html: icon('disc') + T('抓取 CD'), onclick: () => Cd.ripDialog() }) : null,
          al.cd ? h('button', { class: 'btn cd-info-launch', html: icon('search') + T('查找 CD 資訊'), onclick: () => Cd.infoDialog() }) : null,
          al.cd ? h('button', { class: 'icon-btn', title: T('退出光碟'), html: icon('eject'), onclick: () => Cd.eject() }) : null,
          !al.cd ? h('button', { class: 'icon-btn', title: T('更多'), html: icon('more'), onclick: e => albumMenu(al, e.currentTarget, true) }) : null),
        al.cd && Cd.lookupText() ? h('div', { class: 'art-note' }, Cd.lookupText()) : null);
    const hero = h('div', { class: 'hero album' }, heroBg(kind, artId), cover, meta);
    view.append(hero);
    if (typeof Vinyl !== 'undefined') Vinyl.mount(hero, cover, al);
    Flip.play(al.id, cover);
    if (!al.cd) {
      artNote(al, meta);
      Convert.cueFor(al);  // look for a CUE sheet now, so the 「⋯」 menu opens without waiting
    }
    const list = h('div', { class: 'tracks' }, thead(T('作曲')));
    let lastDisc = null;
    al.tracks.forEach((t, i) => {
      if (discs > 1 && t.disc !== lastDisc) { lastDisc = t.disc; list.append(h('div', { class: 'disc' }, `DISC ${t.disc}`)); }
      const row = trackRow(t, i, al.tracks, { album: false });
      if (i < 24 && !Motion.quiet) { row.classList.add('stagger'); row.style.setProperty('--i', i + 3); }
      list.append(row);
    });
    view.append(list);
    // more by this artist (each of them when there are several)
    for (const name of al.artists.filter(realArtist).slice(0, 3)) {
      const more = (Lib.artistMap.get(name)?.albums || []).filter(a => a !== al && !(al.versions || []).includes(a));
      if (!more.length) continue;
      view.append(h('div', { class: 'rail-head' }, h('h2', null, T`更多 ${name} 的作品`)));
      const r = h('div', { class: 'rail' });
      more.slice(0, 20).forEach(a => r.append(albumCard(a, 176)));
      view.append(r);
    }
  },

  artists(view) {
    view.append(pageHead(T('演出者', 'nav'), T`${Lib.artists.length} 位`, [colsControl('artist')]));
    const host = h('div');
    view.append(host);
    return vgrid(host, Lib.artists, { minW: 160, extra: 70, render: artistCard, kind: 'artist', label: a => ([...a.name.trim()][0] || '#').toUpperCase() });
  },

  artist(view, name) {
    name = Lib.artistMap.get(name)?.name || name;   // "月村手毬" opens 月村手毬(CV.小鹿なお)
    const { own, appears, byHand } = Lib.artistAlbums(name);
    const all = own.concat(appears);
    const first = own[0] || appears[0];
    const tracks = own.flatMap(a => a.tracks);
    const hero = h('div', { class: 'hero artist' },
      first ? heroBg('a', first.id) : null,
      Object.assign(artBox('cover', 'r', name, 260, name), { onclick: () => ArtPicker.openArtist(name) }),
      h('div', { class: 'meta' },
        h('div', { class: 'kind' }, T('演出者')),
        h('h1', null, name),
        h('div', { class: 'facts' }, T`${own.length} 張專輯 · ${tracks.length} 首`),
        artistAka(name),
        h('div', { class: 'actions' },
          h('button', { class: 'btn primary', html: icon('play', true) + T('播放'), onclick: () => App.playTracks(tracks.length ? tracks : all.flatMap(a => a.tracks), 0, false) }),
          h('button', { class: 'btn', html: icon('shuffle') + T('隨機'), onclick: () => App.playTracks(tracks.length ? tracks : all.flatMap(a => a.tracks), -1, true) }),
          // an album of hers MIKU didn't find (credited otherwise): put it under 專輯 by hand
          h('button', { class: 'btn', html: icon('plus') + T('加入專輯…'), onclick: e => {
            const here = new Set(own);
            pickList(Lib.albums.filter(a => !here.has(a)).map(a => ({ label: a.title, sub: a.artist + (a.year ? ' · ' + a.year : ''), value: a })), e.currentTarget, al => ArtistOwn.set(name, al, true), T('搜尋專輯'));
          } }))));
    view.append(hero);
    // an album can be moved between 專輯 and 參與作品: dragged onto the other part, or from its menu (ArtistOwn)
    const page = name;
    const card = mine => al => {
      const c = albumCard(al);
      AlbumDrag.bind(c, al, mine, toMine => ArtistOwn.set(page, al, toMine));
      c.oncontextmenu = e => {
        e.preventDefault();
        albumMenu(al, { x: e.clientX, y: e.clientY }, false, [
          byHand.has(al) ? { label: T('從這位演出者移除'), icon: 'x', run: () => ArtistOwn.set(page, al, null) }
          : mine ? { label: T('移到參與作品'), icon: 'list', run: () => ArtistOwn.set(page, al, false) }
          : { label: T('移到專輯'), icon: 'album', run: () => ArtistOwn.set(page, al, true) }]);
      };
      return c;
    };
    const section = (title, albums, mine) => {
      // the part stays (with a hint) while empty, so an album can be dragged into it
      if (!albums.length && !all.length) return;
      const zone = h('div', { class: 'artist-part' + (albums.length ? '' : ' empty'), 'data-mine': mine ? '1' : '0' });
      zone.append(h('div', { class: 'rail-head' }, h('h2', null, title)));
      const host = h('div');
      zone.append(albums.length ? host : h('div', { class: 'artist-drop-hint' }, T('把專輯拖到這裡')));
      view.append(zone);
      return albums.length ? vgrid(host, albums, { render: card(mine) }) : null;
    };
    const c1 = section(T('專輯', 'nav'), own, true), c2 = section(T('參與作品'), appears, false);
    return () => { c1 && c1(); c2 && c2(); };
  },

  tracks(view) {
    let sort = uiPref('trackSort', 'artist');
    const coll = Lib.collator;
    let cleanup;
    const host = h('div', { class: 'tracks' });
    const draw = () => {
      cleanup && cleanup();
      host.textContent = '';
      host.append(thead());
      const list = Lib.tracks.slice();
      if (sort === 'title') list.sort((a, b) => coll.compare(a.title, b.title));
      else if (sort === 'added') list.sort((a, b) => (b.added || 0) - (a.added || 0) || coll.compare(a.album?.title || '', b.album?.title || '') || a.disc - b.disc || a.no - b.no);
      else list.sort((a, b) => coll.compare(a.album?.artist || '', b.album?.artist || '') || coll.compare(a.album?.title || '', b.album?.title || '') || a.disc - b.disc || a.no - b.no);
      if (dir.rev()) list.reverse();
      cleanup = vlist(host, list, 68, (t, i) => trackRow(t, i, list, { art: true }));
    };
    const dir = sortDir('trackSortDir', () => sort, () => draw());
    view.append(pageHead(T('曲目', 'nav'), T`${Lib.tracks.length} 首`, [
      seg([['artist', T('演出者')], ['title', T('標題')], ['added', T('最近加入')]], sort, v => { sort = v; setUiPref('trackSort', v); dir.paint(); draw(); }),
      dir.el,
      h('button', { class: 'btn small', html: icon('shuffle') + T('全部隨機'), onclick: () => App.playTracks(Lib.tracks, -1, true) }),
    ]), host);
    draw();
    return () => cleanup && cleanup();
  },

  favorites(view) {
    const list = [...App.favs].map(id => Lib.trackById.get(id)).filter(Boolean);
    view.append(pageHead(T('我的最愛'), T`${list.length} 首`, list.length ? [
      h('button', { class: 'btn primary small', html: icon('play', true) + T('播放'), onclick: () => App.playTracks(list, 0, false) }),
      h('button', { class: 'btn small', html: icon('shuffle') + T('隨機'), onclick: () => App.playTracks(list, -1, true) }),
    ] : null));
    if (!list.length) { view.append(h('div', { class: 'empty', style: { minHeight: '50vh' } }, h('div', { class: 'box' }, h('p', null, T('在曲目旁按愛心，就會收藏到這裡。'))))); return; }
    const host = h('div', { class: 'tracks' }, thead());
    list.forEach((t, i) => host.append(trackRow(t, i, list, { art: true })));
    view.append(host);
  },

  /** The audio CD in the drive (cd.js): its album page, with 抓取 CD. */
  cd(view) {
    if (!Cd.album) {
      view.append(h('div', { class: 'empty', style: { minHeight: '50vh' } },
        h('div', { class: 'box' }, h('h2', null, T('未偵測到光碟')), h('p', null, T('放入音樂 CD 後會顯示在這裡。')))));
      return;
    }
    return Views.album(view, Cd.album.id);
  },

  recent(view) {
    const list = (App.settings.recent || []).map(id => Lib.trackById.get(id)).filter(Boolean);
    // 以曲目: every track played, newest first; 以專輯: the albums they come from, in the order last played
    const albums = [...new Set(list.map(t => t.album && (t.album.versions ? t.album.versions[0] : t.album)).filter(Boolean))];
    let by = uiPref('recentBy', 'track'), cleanup;
    const host = h('div');
    const sub = () => by === 'album' ? T`${albums.length} 張專輯` : T`${list.length} 首`;
    const draw = () => {
      cleanup && cleanup(); cleanup = null;
      host.textContent = '';
      head.querySelector('.sub').textContent = sub();
      if (by === 'album') { cleanup = vgrid(host, albums, { render: albumCard }); return; }
      const t = h('div', { class: 'tracks' }, thead());
      list.forEach((x, i) => t.append(trackRow(x, i, list, { art: true })));
      host.append(t);
    };
    const head = pageHead(T('最近聆聽'), sub(), list.length ? [
      seg([['track', T('以曲目')], ['album', T('以專輯')]], by, v => { by = v; setUiPref('recentBy', v); draw(); }),
      h('button', { class: 'btn primary small', html: icon('play', true) + T('播放'), onclick: () => App.playTracks(list, 0, false) }),
      h('button', { class: 'btn small', html: icon('trash') + T('清除紀錄'), onclick: () => { App.settings.recent = []; App.lastRecent = null; Host.call('recent.clear'); Router.render(true); } }),
    ] : null);
    view.append(head);
    if (!list.length) { view.append(h('div', { class: 'empty', style: { minHeight: '50vh' } }, h('div', { class: 'box' }, h('p', null, T('播放過的曲目會出現在這裡。'))))); return; }
    view.append(host);
    draw();
    return () => cleanup && cleanup();
  },

  search(view, q) {
    $('#q').value = q;
    // clicking a result (album, artist, track) means this search was useful: keep it in the history.
    // #view is reused by every page, so the listener must be removed when this page goes away.
    const keep = e => { if (e.target.closest('.card, .row, a, button')) SearchHist.add(q); };
    view.addEventListener('click', keep, true);
    const cleanup = () => view.removeEventListener('click', keep, true);
    const terms = SearchJa.vfold(norm(q)).split(/\s+/).filter(Boolean);
    const typed = q.normalize('NFKC').split(/\s+/).filter(Boolean);
    const artists = searchMatches(searchArtists(), terms, 10, SEARCH_FIELDS.artist, typed);
    const albums = searchMatches(Lib.albums, terms, 18, SEARCH_FIELDS.album, typed);
    const tracks = searchMatches(Lib.tracks, terms, 80, SEARCH_FIELDS.track, typed);
    view.append(pageHead(T`「${q}」`, `${artists.length + albums.length + tracks.length ? '' : T('沒有符合的結果')}`));
    if (artists.length) {
      view.append(h('div', { class: 'rail-head' }, h('h2', null, T('演出者', 'nav'))));
      const r = h('div', { class: 'rail', style: { gridAutoColumns: '150px' } });
      artists.forEach(a => r.append(artistCard(a, 150)));
      view.append(r);
    }
    if (albums.length) {
      view.append(h('div', { class: 'rail-head' }, h('h2', null, T('專輯', 'nav'))));
      const r = h('div', { class: 'rail' });
      albums.forEach(a => r.append(albumCard(a, 176)));
      view.append(r);
    }
    if (tracks.length) {
      view.append(h('div', { class: 'rail-head' }, h('h2', null, T('曲目', 'nav'))));
      const host = h('div', { class: 'tracks' });
      tracks.forEach((t, i) => host.append(trackRow(t, i, tracks, { art: true })));
      view.append(host);
    }
    searchHighlight(view, terms);
    return cleanup;
  },

  // (the page's host listeners end when it is left: Host.collect)
  settings(view, tab) { let cleanup; const off = Host.collect(() => { cleanup = Settings.render(view, tab); }); return () => { off(); cleanup && cleanup(); }; },

  ytmusic(view) {
    const nav = to => Host.call('yt.nav', { to });
    const bar = h('div', { class: 'yt-bar' },
      h('button', { class: 'round-btn', title: T('上一頁'), html: icon('left'), onclick: () => nav('back') }),
      h('button', { class: 'round-btn', title: T('下一頁'), html: icon('right'), onclick: () => nav('forward') }),
      h('button', { class: 'round-btn', title: T('重新整理'), html: icon('refresh'), onclick: () => nav('reload') }),
      h('span', { class: 'yt-title' }, 'YouTube Music'),
      h('button', { class: 'chip', html: icon('home') + T('首頁'), onclick: () => nav('home') }),
      h('button', { class: 'chip', html: icon('heart') + T('喜歡的音樂'), onclick: () => nav('liked') }),
      h('button', { class: 'chip', html: icon('album') + T('音樂庫'), onclick: () => nav('library') }));
    // YouTube Music's own output (Windows): the library's output mode, or WASAPI shared / ASIO while YouTube plays
    const out = h('div', { class: 'yt-out', title: T('YouTube Music 播放時使用的輸出方式；播回音樂庫的歌時自動切回原本的輸出模式') });
    bar.append(out);
    YT.drawOut = () => {
      const d = typeof Outputs !== 'undefined' && Outputs.data;
      // (the Mac host has no such choice: its output modes are Core Audio's)
      if (!out.isConnected || !d || /^coreaudio/.test(App.settings.outputMode || '')) { out.replaceChildren(); return; }
      // each choice with what it gains and what it costs (shown on hover)
      const opts = [
        ['', T('跟隨設定'), T('使用設定頁的輸出模式。獨佔模式下音質最完整（bit-perfect，可用 DSP 與升頻），但聲音較晚送到 DAC，畫面與聲音可能不同步。')],
        ['shared', T('WASAPI 共享'), T('降低延遲，畫面與聲音較同步，其他程式的聲音也能同時播放。缺點：經過 Windows 混音器，不是 bit-perfect，取樣率會轉成系統設定的格式。')],
      ];
      if (d.asio.length) opts.push(['asio', 'ASIO', T('延遲最低（由 ASIO 驅動程式的緩衝大小決定），聲音直送 DAC，保持 bit-perfect。缺點：ASIO 會獨占 DAC，其他程式無法同時出聲；切換時 DAC 會重新開啟，可能短暫停頓。')]);
      const cur = opts.some(o => o[0] === App.settings.ytOutputMode) ? App.settings.ytOutputMode : '';
      const box = seg(opts.map(o => [o[0], o[1]]), cur, v => Settings.set({ ytOutputMode: v || null }));
      [...box.children].forEach((b, i) => { b.title = opts[i][2] + (i ? T('　播回音樂庫的歌時會自動切回原本的輸出模式。') : ''); });
      out.replaceChildren(h('span', { class: 'yt-out-label' }, T('YouTube 輸出')), box);
    };
    const frame = h('div', { class: 'yt-frame' }, h('div', { class: 'muted' }, T('載入 YouTube Music…')));
    view.append(bar, frame);
    // (drawn once the bar is on the page)
    if (typeof Outputs !== 'undefined' && Outputs.data) YT.drawOut();
    else if (typeof Outputs !== 'undefined') Outputs.refresh().then(() => YT.drawOut && YT.drawOut());
    view.classList.add('yt-view');
    // the library search bar has nothing to do with YouTube Music: hide the top bar and let the page move up into its place
    $('#main').classList.add('yt-mode');
    YT.frame = frame;
    const ro = new ResizeObserver(() => YT.sync());
    ro.observe(frame);
    YT.sync();
    return () => { ro.disconnect(); YT.frame = null; YT.drawOut = null; view.classList.remove('yt-view'); $('#main').classList.remove('yt-mode'); YT.sync(); };
  },
};
