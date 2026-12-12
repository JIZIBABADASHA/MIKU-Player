'use strict';
/* MIKU phone remote — talks to the MIKU desktop app over the LAN (RemoteServer.cs), or plays MIKU's music on the phone (Out / Local). */

/* ═════════════════════════════ helpers ═════════════════════════════ */
const $ = s => document.querySelector(s);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}
const ico = (n, f) => `<svg class="i${f ? ' f' : ''}"><use href="#i-${n}"/></svg>`;
const fmtTime = s => {
  if (!isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const hh = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = s % 60;
  return (hh ? hh + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
};
const fmtLong = s => { const m = Math.round(s / 60); return m >= 60 ? `${Math.floor(m / 60)} 小時 ${m % 60} 分鐘` : `${m} 分鐘`; };
// katakana folds to hiragana, so ミク finds みく (as the desktop's search does)
const norm = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').replace(/[\u30a1-\u30f6]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
/** A search's words: each one must be found ("ryo supercell", "初音 39"). */
const terms = q => String(q || '').split(/\s+/).map(norm).filter(Boolean);
const hit = (s, ts) => ts.every(k => s.includes(k));
/** Names in lower case (NFKC) as the desktop's core.js norm() makes them: what the shared search (search-rank.js) reads. */
const dnorm = s => String(s || '').normalize('NFKC').toLowerCase();
/** Recent searches: the desktop's own list (設定 keeps it), so both show the same ones. */
const SearchHist = {
  get() { return App.searchHistory; },
  add(q) {
    q = String(q || '').trim(); if (!q) return;
    App.searchHistory = [q, ...App.searchHistory.filter(x => x.toLowerCase() !== q.toLowerCase())].slice(0, 20);
    Api.rpc('search.add', { q }).catch(() => { });
  },
  remove(q) { App.searchHistory = App.searchHistory.filter(x => x !== q); Api.rpc('search.remove', { q }).catch(() => { }); },
  clear() { App.searchHistory = []; Api.rpc('search.clear').catch(() => { }); },
};
/** The desktop's search code (search-dict.js, search-ja.js, search-rank.js), loaded from MIKU the first time the search
 *  page opens: the same matching (romaji, kanji readings, 繁 / 简 / 日 forms), ranking and marks as on the computer. */
const SearchLib = {
  p: null, ok: false,
  load() {
    return this.p ||= new Promise(res => {
      // (the reading dictionary is kept by the phone for a month: its ?v= follows the desktop's index.html)
      const files = ['/search-dict.js?v=1', '/search-ja.js?v=3', '/search-rank.js?v=1'];
      const next = i => {
        if (i === files.length) { this.ok = typeof searchMatches === 'function' && !!window.SearchJa; if (this.ok) this.warm(); return res(this.ok); }
        const sc = document.createElement('script');
        sc.src = files[i]; sc.onload = () => next(i + 1); sc.onerror = () => res(false);
        document.head.append(sc);
      };
      next(0);
    });
  },
  /** Romaji keys made in idle time, so the first romaji search doesn't wait (views.js searchWarm). */
  warm() {
    const names = [];
    for (const t of Lib.tracks) names.push(t.title, t.artist, t.album && t.album.title);
    let i = 0;
    const idle = window.requestIdleCallback || (f => setTimeout(() => f({ timeRemaining: () => 8 }), 50));
    const step = d => { while (i < names.length && d.timeRemaining() > 2) { const n = names[i++]; if (n && SearchJa.hasJa(n)) SearchJa.key(n); } if (i < names.length) idle(step); };
    idle(step);
  },
  /** Album artists, and the artists only found on songs (views.js searchArtists). */
  artists() {
    if (this._a?.t === Lib.tracks) return this._a.list;
    const extra = new Map();
    for (const t of Lib.tracks) for (const name of splitNames(t.artist)) {
      if (!name || name === 'Various Artists' || name === '未知演出者' || Lib.artistMap.has(name)) continue;
      let ar = extra.get(name);
      if (!ar) extra.set(name, ar = { name, albums: [], s: dnorm(name) });
      if (t.album && !ar.albums.includes(t.album)) ar.albums.push(t.album);
    }
    const list = Lib.artists.concat([...extra.values()]);
    this._a = { t: Lib.tracks, list };
    return list;
  },
};
/** "A ; B", "A、B" (not inside brackets) → each name, as core.js splitNames. */
function splitNames(s) {
  const out = [];
  for (const x of String(s || '').split(';')) {
    let depth = 0, from = 0;
    for (let i = 0; i < x.length; i++) {
      const c = x[i];
      if ('(（[【「『'.includes(c)) depth++;
      else if (')）]】」』'.includes(c)) depth = Math.max(0, depth - 1);
      else if (!depth && (c === '、' || c === '，')) { out.push(x.slice(from, i).trim()); from = i + 1; }
    }
    out.push(x.slice(from).trim());
  }
  return [...new Set(out.filter(Boolean))];
}
const creditNames = s => {
  const out = new Set();
  for (const part of String(s || '').split(';')) {
    if (norm(part)) out.add(norm(part));
    for (const p of part.split(/\s*(?:[(（\[【)）\]】]|;|,|、|&|＆|×|\/|／|\s[xX]\s|\bfeat\.?(?=\s)|\bft\.|\bwith\b)\s*/i)) { const v = norm(p); if (v) out.add(v); }
  }
  return out;
};
// "月村手毬(CV.小鹿なお)" → "月村手毬" (core.js cvBase): only a voice-actor bracket, so "Michael (C)" stays itself
const cvBase = s => { const m = /^(.+?)\s*[(（\[【]\s*cv(?![a-z])[^)）\]】]*[)）\]】]\s*$/i.exec(s || ''); return m ? m[1].trim() : ''; };
const khz = r => (r / 1000).toFixed(1).replace(/\.0$/, '');
const debounce = (f, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => f(...a), ms); }; };
const collator = new Intl.Collator(['ja', 'zh-Hant', 'en'], { sensitivity: 'base', numeric: true });
function store(k, v) { try { if (v === undefined) return localStorage.getItem('miku.' + k); localStorage.setItem('miku.' + k, v); } catch { return null; } }

function toast(msg, err) {
  const el = h('div', { class: 'toast' + (err ? ' err' : '') }, msg);
  $('#toasts').append(el);
  setTimeout(() => el.remove(), err ? 5000 : 2600);
}

/** Calls fn on a long press (and suppresses the click that follows). */
function onLong(el, fn) {
  let t, x, y, fired = false;
  el.addEventListener('touchstart', e => { fired = false; x = e.touches[0].clientX; y = e.touches[0].clientY; t = setTimeout(() => { fired = true; if (navigator.vibrate) navigator.vibrate(10); fn(); }, 480); }, { passive: true });
  el.addEventListener('touchmove', e => { if (Math.abs(e.touches[0].clientX - x) + Math.abs(e.touches[0].clientY - y) > 10) clearTimeout(t); }, { passive: true });
  el.addEventListener('touchend', () => clearTimeout(t));
  el.addEventListener('click', e => { if (fired) { e.stopImmediatePropagation(); e.preventDefault(); fired = false; } }, true);
  el.addEventListener('contextmenu', e => { e.preventDefault(); if (!fired) fn(); });
}

/* ═════════════════════════════ connection ═════════════════════════════ */
const Api = {
  token: store('token') || '',
  async req(path, opts = {}) {
    let r;
    try {
      r = await fetch(path, { ...opts, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Miku-Token': this.token, ...(opts.headers || {}) } });
    } catch (e) { App.setOnline(false); const err = new Error('無法連線到 MIKU'); err.offline = true; throw err; }
    if (r.status === 401) { this.token = ''; store('token', ''); Pair.show(); const err = new Error('unpaired'); err.unpaired = true; throw err; }
    return r;
  },
  async rpc(m, a = {}) {
    const r = await this.req('/api/rpc', { method: 'POST', body: JSON.stringify({ m, a }) });
    const j = await r.json();
    if (j.e) throw new Error(j.e);
    return j.r;
  },
  art(kind, id, size) {
    const s = Math.round(size * Math.min(window.devicePixelRatio || 2, 3));
    return `/media/art/${kind}/${encodeURIComponent(id)}?s=${s}&r=4&t=${this.token}`;   // r: ArtworkService.Rules
  },
};
/** RPC that reports failures as a toast instead of throwing. Transport / queue calls go to the phone's own player
 *  while it is the output (synchronously, so the first play still counts as the user's tap). */
async function call(m, a = {}) {
  try { return Out.phone && Local.handles.has(m) ? Local.rpc(m, a) : await Api.rpc(m, a); }
  catch (e) { if (!e.unpaired) toast(e.message, true); return undefined; }
}

const Events = {
  es: null,
  start() {
    this.stop();
    const es = this.es = new EventSource('/api/events?t=' + encodeURIComponent(Api.token));
    es.onopen = () => App.setOnline(true);
    es.onmessage = e => { try { const m = JSON.parse(e.data); App.onEvent(m.ev, m.d); } catch (err) { console.error(err); } };
    es.onerror = () => {
      App.setOnline(false);
      if (es.readyState === 2) { this.es = null; setTimeout(() => App.reconnect(), 2000); }
    };
  },
  stop() { if (this.es) { this.es.close(); this.es = null; } },
};

/* ═════════════════════════════ library (cached in IndexedDB per revision) ═════════════════════════════ */
const DB = {
  db: null,
  open() {
    if (this.db) return this.db;
    return this.db = new Promise((res, rej) => {
      try {
        const r = indexedDB.open('miku-remote', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      } catch (e) { rej(e); }
    });
  },
  async get(k) {
    try { const db = await this.open(); return await new Promise(res => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(null); }); }
    catch { return null; }
  },
  async put(k, v) {
    try { const db = await this.open(); db.transaction('kv', 'readwrite').objectStore('kv').put(v, k); } catch { }
  },
};

const Lib = {
  albums: [], tracks: [], artists: [], albumById: new Map(), trackById: new Map(), artistMap: new Map(), rev: null, sorted: {},
  async load(rev) {
    let text = null;
    const cached = await DB.get('lib');
    if (cached && cached.rev === rev && rev != null) text = cached.text;
    else {
      const r = await Api.req('/media/library.json');
      text = await r.text();
      DB.put('lib', { rev, text });
    }
    this.parse(JSON.parse(text));
    this.rev = rev;
  },
  parse(data) {
    const albums = [], albumById = new Map(), trackById = new Map(), tracks = [];
    for (const a of data.albums) {
      const al = { id: a[0], title: a[1], artist: a[2], year: a[3], genre: a[4], added: a[5], hasArt: !!a[6], loose: !!a[7], tracks: [], dur: 0 };
      albums.push(al); albumById.set(al.id, al);
    }
    for (const r of data.tracks) {
      const t = { id: r[0], title: r[1], artist: r[2], albumId: r[3], disc: r[4], no: r[5], dur: r[6], codec: r[7], rate: r[8], bits: r[9], year: r[10] };
      const al = albumById.get(t.albumId);
      t.added = r[12] ?? al?.added ?? 0;
      t.album = al;
      if (al) { al.tracks.push(t); al.dur += t.dur; }
      tracks.push(t); trackById.set(t.id, t);
    }
    const artistMap = new Map();
    for (const al of albums) {
      al.s = dnorm(al.title + ' ' + al.artist); al.f = norm(al.title + ' ' + al.artist);
      if (al.artist && al.artist !== 'Various Artists' && al.artist !== '未知演出者') {
        let ar = artistMap.get(al.artist);
        if (!ar) artistMap.set(al.artist, ar = { name: al.artist, albums: [], s: dnorm(al.artist), f: norm(al.artist) });
        ar.albums.push(al);
      }
    }
    // a character with and without the voice actor is one artist (core.js Lib.load), when it has one voice actor
    const cvForms = new Map();
    for (const name of artistMap.keys()) { const b = cvBase(name); if (b) { const k = norm(b); (cvForms.get(k) || cvForms.set(k, []).get(k)).push(name); } }
    for (const [k, full] of cvForms) {
      if (full.length !== 1) continue;
      const ar = artistMap.get(full[0]);
      ar.keys = [norm(full[0]), k];
      for (const [name, other] of artistMap) {
        if (other === ar || norm(name) !== k) continue;
        for (const al of other.albums) if (!ar.albums.includes(al)) ar.albums.push(al);
        artistMap.set(name, ar);
      }
    }
    for (const t of tracks) { t.s = dnorm(t.title + ' ' + t.artist + ' ' + (t.album ? t.album.title : '')); t.f = norm(t.title + ' ' + t.artist + ' ' + (t.album ? t.album.title : '')); }
    // 高解析度 as the desktop counts it (core.js qualityClass): DSD, or more than 16 bit / 48 kHz
    for (const al of albums) { const f = al.tracks[0]; al.hi = !!f && (f.codec === 'DSF' || f.codec === 'DFF' || f.bits > 16 || f.rate > 48000); }
    Object.assign(this, { albums, tracks, albumById, trackById, artistMap, sorted: {}, artists: [...new Set(artistMap.values())].sort((a, b) => collator.compare(a.name, b.name)) });
  },
  albumsBy(sort) {
    const key = 'a:' + sort;
    if (this.sorted[key]) return this.sorted[key];
    const a = this.albums.slice();
    if (sort === 'title') a.sort((x, y) => collator.compare(x.title, y.title));
    else if (sort === 'artist') a.sort((x, y) => collator.compare(x.artist, y.artist) || (x.year || 0) - (y.year || 0));
    else if (sort === 'year') a.sort((x, y) => (y.year || 0) - (x.year || 0) || collator.compare(x.title, y.title));
    else a.sort((x, y) => y.added - x.added);
    return this.sorted[key] = a;
  },
  tracksBy(sort) {
    const key = 't:' + sort;
    if (this.sorted[key]) return this.sorted[key];
    const t = this.tracks.slice();
    const inAlbum = (x, y) => (x.disc - y.disc) || (x.no - y.no);
    if (sort === 'artist') t.sort((x, y) => collator.compare(x.artist, y.artist) || collator.compare(x.album?.title || '', y.album?.title || '') || inAlbum(x, y));
    else if (sort === 'album') t.sort((x, y) => collator.compare(x.album?.title || '', y.album?.title || '') || inAlbum(x, y));
    else if (sort === 'added') t.sort((x, y) => ((y.added || 0) - (x.added || 0)) || collator.compare(x.album?.title || '', y.album?.title || '') || inAlbum(x, y));
    else t.sort((x, y) => collator.compare(x.title, y.title));
    return this.sorted[key] = t;
  },
  artistAlbums(name) {
    const ar = this.artistMap.get(name);
    const own = (ar?.albums || []).slice().sort((a, b) => (b.year || 0) - (a.year || 0));
    const keys = (ar?.keys || [norm(name)]).filter(Boolean);
    // each credited name must be the artist ("ryo feat. 初音ミク", "A & ryo"), not just contain it ("xxxxryoxxxx")
    const appears = keys.length ? this.albums.filter(a => !own.includes(a) && a.tracks.some(t => { const cr = t.cr || (t.cr = creditNames(t.artist)); return keys.some(k => cr.has(k)); })) : [];
    return { own, appears };
  },
};

/* ═════════════════════════════ shared UI pieces ═════════════════════════════ */
function art(kind, id, size, label, cls = '') {
  const box = h('div', { class: 'art ' + cls, 'data-l': String(label || '').trim().slice(0, 1).toUpperCase() });
  if (id) {
    const img = new Image();
    img.decoding = 'async';
    img.loading = 'lazy';
    img.alt = '';
    img.onload = () => img.classList.add('ok');
    img.onerror = () => img.remove();
    img.src = Api.art(kind, id, size);
    box.append(img);
  }
  return box;
}
const albumArt = (al, size, cls) => al?.loose ? art('t', al.tracks[0]?.id, size, al.title, cls) : art('a', al?.id, size, al?.title, cls);
const trackArt = (t, size, cls) => t.album?.loose ? art('t', t.id, size, t.title, cls) : art('a', t.albumId, size, t.album?.title || t.title, cls);
const ytImg = (url, s) => url ? url.replace(/=w\d+-h\d+/, `=w${s}-h${s}`).replace(/\/(?:hq|mq|sd)?default\.jpg/, '/hqdefault.jpg') : '';

function albumCard(al) {
  const a = albumArt(al, 170);
  a.dataset.album = al.id;
  const el = h('button', { class: 'card', onclick: () => openAlbum(al.id, a) },
    a, h('b', null, al.title), h('small', null, al.artist + (al.year ? ' · ' + al.year : '')));
  onLong(el, () => Menu.album(al));
  return el;
}

const eqIcon = () => h('span', { class: 'eq' }, h('i'), h('i'), h('i'));
function trackRow(t, opts = {}) {
  const left = opts.no != null
    ? h('span', { class: 'no' }, h('span', { class: 'n' }, opts.no || '·'), eqIcon())
    : trackArt(t, 44, 'sm');
  const row = h('div', { class: 'row', 'data-id': t.id, role: 'button', onclick: opts.onTap },
    left,
    h('div', { class: 't' }, h('b', null, t.title), h('small', null, opts.sub ?? [t.artist, t.album?.title].filter(Boolean).join(' · '))),
    h('span', { class: 'd' }, fmtTime(t.dur)),
    h('button', { class: 'ib', 'aria-label': '更多', html: ico('more'), onclick: e => { e.stopPropagation(); Menu.track(t, opts.menu); } }));
  onLong(row, () => Menu.track(t, opts.menu));
  return row;
}

/** Appends items in batches as the user scrolls, so long lists (30 000+ tracks) stay fast. */
function lazyList(container, items, render, batch = 60) {
  let i = 0;
  const sentinel = h('div', { class: 'more' });
  container.append(sentinel);
  const page = container.closest('.page');
  const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) more(); }, { root: page, rootMargin: '1200px 0px' });
  function more() {
    const frag = document.createDocumentFragment();
    const end = Math.min(items.length, i + batch);
    for (; i < end; i++) frag.append(render(items[i], i));
    container.insertBefore(frag, sentinel);
    if (i >= items.length) { io.disconnect(); sentinel.remove(); }
  }
  more();
  if (i < items.length) io.observe(sentinel);
  const stop = () => io.disconnect();
  if (page) (page._cleanup ||= []).push(stop);
  return { stop, ensure(n) { while (i < Math.min(n, items.length)) more(); } };
}

function play(ids, start = 0, shuffle) {
  if (!ids.length) return;
  call('play', { ids, start, shuffle: shuffle ?? !!App.queue.shuffle });
}

/* ═════════════════════════════ action sheet ═════════════════════════════ */
const Menu = {
  open(head, items) {
    const box = $('#sheet .sheetbox');
    box.textContent = '';
    if (head) box.append(head);
    for (const it of items) {
      if (!it) continue;
      box.append(h('button', { class: it.danger ? 'danger' : '', html: (it.icon ? ico(it.icon) : '') + `<span>${it.label}</span>`, onclick: () => { this.close(); it.run(); } }));
    }
    box.append(h('button', { class: 'cancel', onclick: () => this.close() }, '取消'));
    $('#sheet').hidden = false;
  },
  close() { $('#sheet').hidden = true; },
  /** A name box in the sheet (for a playlist); resolves to the name, or null when cancelled. */
  ask(title, value = '') {
    return new Promise(res => {
      const box = $('#sheet .sheetbox');
      box.textContent = '';
      const inp = h('input', { class: 'filter askin', type: 'text', value, maxlength: '80', placeholder: '播放清單名稱', enterkeyhint: 'done', autocomplete: 'off', spellcheck: 'false' });
      const ok = () => { const v = inp.value.trim(); if (!v) { inp.focus(); return; } done(v); };
      const done = v => { $('#sheet .sheetbg').onclick = () => this.close(); this.close(); res(v); };
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') ok(); });
      box.append(h('div', { class: 'ask' }, h('b', null, title), inp,
        h('div', { class: 'acts' }, h('button', { class: 'btn', onclick: () => done(null) }, '取消'), h('button', { class: 'btn pri', onclick: ok }, '確定'))));
      $('#sheet .sheetbg').onclick = () => done(null);
      $('#sheet').hidden = false;
      setTimeout(() => { inp.focus(); inp.select(); }, 60);
    });
  },
  head(artEl, title, sub) { return h('div', { class: 'sh' }, artEl, h('div', { class: 't' }, h('b', null, title), h('small', null, sub || ''))); },
  track(t, extra = []) {
    const fav = App.favs.has(t.id);
    this.open(this.head(trackArt(t, 44, 'sm'), t.title, [t.artist, t.album?.title].filter(Boolean).join(' · ')), [
      ...extra,
      { label: '下一首播放', icon: 'next-up', run: async () => { await call('queue.add', { ids: [t.id], next: true }); toast('已排在下一首'); } },
      { label: '加入播放佇列', icon: 'queue', run: async () => { await call('queue.add', { ids: [t.id], next: false }); toast('已加入佇列'); } },
      t.album && { label: '前往專輯', icon: 'album', run: () => { NP.close(); Nav.push({ v: 'album', id: t.albumId }); } },
      t.artist && { label: '前往演出者', icon: 'artist', run: () => { NP.close(); Nav.push({ v: 'artist', name: Lib.artistMap.has(t.album?.artist) ? t.album.artist : t.artist }); } },
      { label: '加入播放清單…', icon: 'list', run: () => PL.pick([t.id]) },
      { label: fav ? '從我的最愛移除' : '加入我的最愛', icon: 'heart', run: () => App.setFav(t.id, !fav) },
    ]);
  },
  album(al) {
    const ids = al.tracks.map(t => t.id);
    this.open(this.head(albumArt(al, 44, 'sm'), al.title, al.artist), [
      { label: '播放', icon: 'play', run: () => play(ids, 0, false) },
      { label: '隨機播放', icon: 'shuffle', run: () => play(ids, -1, true) },
      { label: '下一首播放', icon: 'next-up', run: async () => { await call('queue.add', { ids, next: true }); toast('已排在下一首'); } },
      { label: '加入播放佇列', icon: 'queue', run: async () => { await call('queue.add', { ids, next: false }); toast(`已加入 ${ids.length} 首`); } },
      { label: '加入播放清單…', icon: 'list', run: () => PL.pick(ids) },
      al.artist && Lib.artistMap.has(al.artist) && { label: '前往演出者', icon: 'artist', run: () => Nav.push({ v: 'artist', name: al.artist }) },
    ]);
  },
};
$('#sheet .sheetbg').onclick = () => Menu.close();

/* ═════════════════════════════ 播放清單 (the desktop's own playlists) ═════════════════════════════ */
/** The same list the desktop keeps (playlists.js): every change sends all of them back (playlists.put) and MIKU tells
 *  every page and phone ('playlists'). Songs of another computer's library (id with "~") are left out, as there. */
const PL = {
  get(id) { return App.playlists.find(p => p.id === id) || null; },
  tracksOf(pl) { return (pl?.tracks || []).map(id => Lib.trackById.get(id)).filter(Boolean); },
  async save() {
    await call('playlists.put', { list: App.playlists });
    Nav.rebuildAll(['playlists', 'playlist', 'home']);
  },
  async create(name, ids = []) {
    const now = Date.now();
    const pl = { id: 'pl' + now.toString(36) + Math.random().toString(36).slice(2, 6), name, tracks: [...new Set(ids)], created: now, updated: now };
    App.playlists.push(pl);
    await this.save();
    return pl;
  },
  async add(pl, ids) {
    const have = new Set(pl.tracks);
    const fresh = [...new Set(ids)].filter(id => !have.has(id));
    if (!fresh.length) { toast(`已經在「${pl.name}」裡了`); return; }
    pl.tracks.push(...fresh); pl.updated = Date.now();
    await this.save();
    const skipped = ids.length - fresh.length;
    toast(skipped > 0 ? `已加入 ${fresh.length} 首到「${pl.name}」（${skipped} 首已經在裡面）` : `已加入 ${fresh.length} 首到「${pl.name}」`);
  },
  /** 加入播放清單…: one of the playlists, or a new one with these songs. */
  pick(ids) {
    ids = ids.filter(id => !String(id).includes('~'));
    if (!ids.length) { toast('遠端音樂庫的歌曲不能加入播放清單'); return; }
    Menu.open(Menu.head(h('div', { class: 'art sm', html: ico('list') }), '加入播放清單', `${ids.length} 首`), [
      { label: '新增播放清單…', icon: 'plus', run: async () => { const name = await Menu.ask('新增播放清單'); if (name) { const pl = await this.create(name, ids); toast(`已建立「${pl.name}」（${pl.tracks.length} 首）`); } } },
      ...App.playlists.map(pl => ({ label: esc(pl.name) + ` <small class="muted">${this.tracksOf(pl).length} 首</small>`, icon: 'list', run: () => this.add(pl, ids) })),
    ]);
  },
  menu(pl) {
    const tracks = this.tracksOf(pl), ids = tracks.map(t => t.id);
    Menu.open(Menu.head(this.mosaic(pl, 44, 'sm'), pl.name, `${tracks.length} 首`), [
      tracks.length && { label: '播放', icon: 'play', run: () => play(ids, 0, false) },
      tracks.length && { label: '隨機播放', icon: 'shuffle', run: () => play(ids, -1, true) },
      tracks.length && { label: '加入播放佇列', icon: 'queue', run: async () => { await call('queue.add', { ids, next: false }); toast(`已加入 ${ids.length} 首`); } },
      { label: '重新命名…', icon: 'list', run: async () => { const name = await Menu.ask('重新命名', pl.name); if (name && name !== pl.name) { pl.name = name; pl.updated = Date.now(); await this.save(); } } },
      { label: '刪除播放清單', icon: 'trash', danger: true, run: () => Menu.open(Menu.head(this.mosaic(pl, 44, 'sm'), `刪除「${pl.name}」？`, '歌曲本身不會被刪除'), [
        { label: '刪除', icon: 'trash', danger: true, run: async () => {
          App.playlists = App.playlists.filter(p => p !== pl);
          if (Nav.top.v === 'playlist' && Nav.top.id === pl.id) Nav.back();
          await this.save();
        } },
      ]) },
    ]);
  },
  /** Up to four covers of its first albums (as on the desktop). */
  mosaic(pl, size, cls = '') {
    const seen = new Set(), arts = [];
    for (const t of this.tracksOf(pl)) {
      const key = t.album?.loose ? 't' + t.id : 'a' + t.albumId;
      if (seen.has(key)) continue;
      seen.add(key); arts.push(t);
      if (arts.length === 4) break;
    }
    const box = h('div', { class: 'art plart ' + cls });
    if (!arts.length) { box.innerHTML = ico('list'); return box; }
    const four = arts.length === 4;
    for (const t of four ? arts : arts.slice(0, 1)) box.append(trackArt(t, four ? size / 2 : size));
    box.classList.toggle('four', four);
    return box;
  },
};
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function playlistRow(pl) {
  const tracks = PL.tracksOf(pl);
  const row = h('div', { class: 'row', role: 'button', onclick: () => Nav.push({ v: 'playlist', id: pl.id }) },
    PL.mosaic(pl, 44, 'sm'),
    h('div', { class: 't' }, h('b', null, pl.name), h('small', null, `${tracks.length} 首` + (tracks.length ? ' · ' + fmtLong(tracks.reduce((n, t) => n + (t.dur || 0), 0)) : ''))),
    h('button', { class: 'ib', 'aria-label': '更多', html: ico('more'), onclick: e => { e.stopPropagation(); PL.menu(pl); } }));
  onLong(row, () => PL.menu(pl));
  return row;
}

/* ═════════════════════════════ navigation ═════════════════════════════ */
const TabTitles = { home: 'MIKU', albums: '專輯', artists: '演出者', tracks: '曲目', queue: '播放佇列' };
const EASE = 'cubic-bezier(.2, .8, .2, 1)';
/**
 * Every page is its own layer (a scrolling .page element) that stays alive while it is in a tab's stack,
 * so tabs keep their scroll position and the previous page can be shown under an interactive swipe-back.
 */
const Nav = {
  tab: 'home',
  stacks: { home: [{ v: 'home' }], albums: [{ v: 'albums' }], artists: [{ v: 'artists' }], tracks: [{ v: 'tracks' }], queue: [{ v: 'queue' }] },
  busy: false,
  get stack() { return this.stacks[this.tab]; },
  get top() { const s = this.stack; return s[s.length - 1]; },
  get prev() { const s = this.stack; return s[s.length - 2]; },

  build(e) {
    const el = e.el = h('div', { class: 'page' });
    $('#view').append(el);
    (Views[e.v] || Views.home)(el, e);
  },
  rebuild(e) {
    if (!e?.el) return;
    const y = e.el.scrollTop;
    (e.el._cleanup || []).forEach(f => f()); e.el._cleanup = [];
    e.el.textContent = '';
    (Views[e.v] || Views.home)(e.el, e);
    e.el.scrollTop = y;
    if (e === this.top) this.header();
    App.markPlaying();
  },
  rebuildAll(names) {
    for (const s of Object.values(this.stacks)) for (const e of s) if (e.el && names.includes(e.v)) this.rebuild(e);
  },
  destroy(e) {
    if (!e?.el) return;
    (e.el._cleanup || []).forEach(f => f());
    e.el.remove();
    e.el = null;
  },
  header() {
    const t = this.top;
    $('#title').textContent = t.title || TabTitles[t.v] || '';
    $('#back').classList.toggle('hide', this.stack.length < 2);
    document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === this.tab));
  },
  /** Only the current tab's top page is visible. */
  show() {
    for (const [tab, s] of Object.entries(this.stacks))
      s.forEach((e, i) => { if (e.el) { e.el.hidden = !(tab === this.tab && i === s.length - 1); e.el.style.transform = ''; } });
    this.header();
    App.markPlaying();
  },
  start() {
    for (const [tab, st] of Object.entries(this.stacks)) { st.forEach(e => this.destroy(e)); this.stacks[tab] = [{ v: tab }]; }
    this.busy = false;
    this.build(this.top);
    this.show();
  },
  go(tab) {
    if (this.busy) return;
    if (tab === this.tab) {
      const s = this.stack;
      if (s.length > 1) { s.splice(1).forEach(e => this.destroy(e)); this.show(); }
      else this.top.el?.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    this.tab = tab;
    if (!this.top.el) this.build(this.top);
    else if (tab === 'home' && App.recentDirty && this.top.v === 'home') this.rebuild(this.top);
    this.show();
  },
  /** how: 'slide' (iOS push) or 'fade' (used when an album cover flies into the new page). */
  async push(view, how = 'slide') {
    if (this.busy) return;
    const prev = this.top;
    const e = { ...view };
    this.stack.push(e);
    this.build(e);
    this.header();
    e.el.hidden = false;
    this.busy = true;
    try {
      if (how === 'fade') {
        await e.el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: 'ease-out' }).finished;
      } else {
        await Promise.all([
          e.el.animate([{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }], { duration: 380, easing: EASE }).finished,
          prev.el.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-28%)' }], { duration: 380, easing: EASE }).finished,
        ]);
      }
    } catch { }
    prev.el.hidden = true;
    this.busy = false;
    App.markPlaying();
  },
  /** from: how far (px) a swipe already dragged the page. */
  async back(opts = {}) {
    if (this.busy || this.stack.length < 2) return;
    const cur = this.top, prev = this.prev;
    const W = window.innerWidth, from = opts.from || 0;
    this.busy = true;
    prev.el.hidden = false;
    prev.el.style.transform = '';
    cur.el.style.transform = '';
    // the album cover flies back onto its card (not after a swipe: there the page itself is being dragged away)
    const fly = cur.v === 'album' && !opts.swipe ? Flip.captureBack(cur.el, cur.id) : null;
    this.stack.pop();
    this.header();
    if (fly) Flip.playBack(fly, prev.el);
    const dur = Math.max(160, 340 * (1 - from / W));
    try {
      await Promise.all([
        cur.el.animate([{ transform: `translateX(${from}px)` }, { transform: 'translateX(100%)' }], { duration: dur, easing: EASE }).finished,
        prev.el.animate([{ transform: `translateX(${-0.28 * (W - from)}px)` }, { transform: 'translateX(0)' }], { duration: dur, easing: EASE }).finished,
      ]);
    } catch { }
    this.destroy(cur);
    this.busy = false;
    App.markPlaying();
  },
};
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => Nav.go(b.dataset.tab));
$('#back').onclick = () => Nav.back();
// focus while still inside the tap: iOS only opens the keyboard for a focus the finger caused (not one in a timer)
$('#searchBtn').onclick = () => {
  if (Nav.top.v !== 'search') Nav.push({ v: 'search', q: '' });
  if (Nav.top.v === 'search') Nav.top.el?.querySelector('.filter')?.focus({ preventScroll: true });
};
// starting to scroll the results puts the keyboard away, so they can be seen
document.addEventListener('touchmove', e => {
  const a = document.activeElement;
  if (a?.classList?.contains('filter') && a.closest('.page')?.contains(e.target) && !a.parentNode.contains(e.target)) a.blur();
}, { passive: true });

/* interactive swipe-from-the-left-edge to go back (like iOS) */
{
  const view = $('#view');
  let sw = null;
  view.addEventListener('touchstart', e => {
    if (Nav.busy || Nav.stack.length < 2 || e.touches.length > 1) return;
    const t = e.touches[0];
    if (t.clientX > 28) return;
    sw = { x0: t.clientX, y0: t.clientY, dx: 0, lock: null, started: false, last: [{ x: t.clientX, t: performance.now() }] };
  }, { passive: true });
  view.addEventListener('touchmove', e => {
    if (!sw) return;
    const t = e.touches[0], dx = t.clientX - sw.x0, dy = t.clientY - sw.y0;
    if (!sw.lock) {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      sw.lock = Math.abs(dx) > Math.abs(dy) ? 'h' : 'v';
      if (sw.lock === 'v') { sw = null; return; }
    }
    e.preventDefault();
    const cur = Nav.top, prev = Nav.prev, W = window.innerWidth;
    if (!sw.started) { sw.started = true; prev.el.hidden = false; cur.el.classList.add('dragging'); prev.el.classList.add('dragging'); }
    sw.dx = Math.max(0, dx);
    cur.el.style.transform = `translateX(${sw.dx}px)`;
    prev.el.style.transform = `translateX(${-0.28 * (W - sw.dx)}px)`;
    sw.last.push({ x: t.clientX, t: performance.now() });
    if (sw.last.length > 5) sw.last.shift();
  }, { passive: false });
  const end = async () => {
    if (!sw) return;
    const s = sw; sw = null;
    if (!s.started) return;
    const cur = Nav.top, prev = Nav.prev, W = window.innerWidth;
    cur.el.classList.remove('dragging'); prev.el.classList.remove('dragging');
    const a = s.last[0], b = s.last[s.last.length - 1];
    const v = (b.x - a.x) / Math.max(1, b.t - a.t); // px per ms
    if (s.dx > W * 0.35 || (v > 0.45 && s.dx > 24)) { Nav.back({ from: s.dx, swipe: true }); return; }
    // not far enough: snap back
    Nav.busy = true;
    cur.el.style.transform = ''; prev.el.style.transform = '';
    try {
      await Promise.all([
        cur.el.animate([{ transform: `translateX(${s.dx}px)` }, { transform: 'translateX(0)' }], { duration: 220, easing: EASE }).finished,
        prev.el.animate([{ transform: `translateX(${-0.28 * (W - s.dx)}px)` }, { transform: 'translateX(-28%)' }], { duration: 220, easing: EASE }).finished,
      ]);
    } catch { }
    prev.el.hidden = true;
    Nav.busy = false;
  };
  view.addEventListener('touchend', end);
  view.addEventListener('touchcancel', end);
}

/* ═════════════════════════════ album cover flight (shared-element transition) ═════════════════════════════ */
function openAlbum(id, artEl) {
  Flip.capture(id, artEl);
  Nav.push({ v: 'album', id }, Flip.from ? 'fade' : 'slide');
}
const Flip = {
  from: null,
  ghost(src, r) {
    const g = h('div', { class: 'flip-ghost' }, h('img', { src }));
    Object.assign(g.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    document.body.append(g);
    return g;
  },
  capture(id, artEl) {
    const img = artEl && artEl.querySelector('img.ok');
    this.from = img ? { id, rect: artEl.getBoundingClientRect(), src: img.src } : null;
  },
  /** Card cover → album page header. */
  play(id, coverEl) {
    const f = this.from;
    this.from = null;
    if (!f || f.id !== id || !coverEl) return;
    const g = this.ghost(f.src, f.rect);
    coverEl.classList.add('flip-hide');
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const t = coverEl.getBoundingClientRect();
      const sx = t.width / f.rect.width, sy = t.height / f.rect.height;
      g.style.transform = `translate(${t.left - f.rect.left}px, ${t.top - f.rect.top}px) scale(${sx}, ${sy})`;
      g.style.borderRadius = (12 / sx) + 'px';
      let done = false;
      const reveal = () => {
        if (done) return; done = true;
        coverEl.classList.remove('flip-hide');
        g.style.transition = 'opacity .25s'; g.style.opacity = 0;
        setTimeout(() => g.remove(), 280);
      };
      // keep the flying picture until the large cover has loaded, then cross-fade
      const whenCover = () => {
        const img = coverEl.querySelector('img');
        if (!img || img.classList.contains('ok')) return reveal();
        img.addEventListener('load', () => setTimeout(reveal, 30), { once: true });
        img.addEventListener('error', reveal, { once: true });
        setTimeout(reveal, 1500);
      };
      g.addEventListener('transitionend', whenCover, { once: true });
      setTimeout(whenCover, 600);
    }));
  },
  captureBack(pageEl, id) {
    const cover = pageEl.querySelector('.hero .art');
    const img = cover && cover.querySelector('img.ok');
    if (!img) return null;
    const r = cover.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) return null; // scrolled away: just slide
    return { id, rect: r, src: img.src, cover };
  },
  /** Album page header → the card in the page we return to. */
  playBack(b, pageEl) {
    const target = [...pageEl.querySelectorAll(`[data-album="${CSS.escape(b.id)}"]`)].find(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
    });
    if (!target) return;
    const t = target.getBoundingClientRect(); // the returning page is already at its final position here
    const g = this.ghost(b.src, b.rect);
    g.style.borderRadius = '12px';
    b.cover.style.visibility = 'hidden';
    target.style.visibility = 'hidden';
    requestAnimationFrame(() => {
      const sx = t.width / b.rect.width, sy = t.height / b.rect.height;
      g.style.transform = `translate(${t.left - b.rect.left}px, ${t.top - b.rect.top}px) scale(${sx}, ${sy})`;
      g.style.borderRadius = (10 / sx) + 'px';
      let done = false;
      const fin = () => {
        if (done) return; done = true;
        target.style.visibility = '';
        g.style.transition = 'opacity .15s'; g.style.opacity = 0;
        setTimeout(() => g.remove(), 170);
      };
      g.addEventListener('transitionend', fin, { once: true });
      setTimeout(fin, 600);
    });
  },
};

/* ═════════════════════════════ views ═════════════════════════════ */
function filterBar(v, placeholder, sorts, onChange) {
  const inp = h('input', { class: 'filter', type: 'search', placeholder, value: v.q || '', enterkeyhint: 'search', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false' });
  const clr = h('button', { class: 'clr', type: 'button', 'aria-label': '清除', html: ico('x') });
  clr.hidden = !inp.value;
  const run = debounce(() => { v.q = inp.value; onChange(); }, 180);
  const changed = () => { clr.hidden = !inp.value; run(); };
  // 注音 / 拼音 / かな: nothing is searched for while a word is still being composed, only once it is picked
  let composing = false;
  inp.addEventListener('compositionstart', () => { composing = true; });
  inp.addEventListener('compositionend', () => { composing = false; changed(); });
  inp.addEventListener('input', e => { if (!composing && !e.isComposing) changed(); });
  inp.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing && !composing) inp.blur(); });
  clr.onclick = () => { inp.value = ''; clr.hidden = true; v.q = ''; onChange(); inp.focus(); };
  const bar = h('div', { class: 'bar' }, h('div', { class: 'fbox' }, inp, clr));
  /** Sets the text from code (a recent search), as if it was typed. */
  bar.set = text => { inp.value = text; clr.hidden = !text; v.q = text; onChange(); };
  if (sorts) {
    const sel = h('select', { class: 'sort' }, ...sorts.map(([k, l]) => h('option', { value: k, selected: k === v.sort }, l)));
    sel.onchange = () => { v.sort = sel.value; store('sort.' + v.v, sel.value); onChange(); };
    bar.append(sel);
  }
  return bar;
}

/** The albums of the songs last played, newest first (an album once). */
const recentAlbums = () => [...new Set(App.recent.map(id => Lib.trackById.get(id)?.album).filter(Boolean))];
function artistCard(ar) {
  return h('button', { class: 'card artist', onclick: () => Nav.push({ v: 'artist', name: ar.name }) },
    art('r', ar.name, 112, ar.name, 'round'), h('b', null, ar.name), h('small', null, `${ar.albums.length} 張專輯`));
}

const Views = {
  home(el) {
    el.append(h('div', { class: 'homeOut' }), h('div', { class: 'homeNow' }), h('div', { class: 'homeYt' }));
    App.updateHome();
    App.recentDirty = false;
    if (!Lib.albums.length) { el.append(h('div', { class: 'empty' }, 'MIKU 的曲庫是空的，請先在電腦上加入音樂資料夾。')); return; }
    // the desktop's sidebar entries that have no tab here
    el.append(h('div', { class: 'chips' },
      h('button', { class: 'chip', html: ico('heart') + '我的最愛', onclick: () => Nav.push({ v: 'favs' }) }),
      h('button', { class: 'chip', html: ico('list') + '播放清單', onclick: () => Nav.push({ v: 'playlists' }) }),
      h('button', { class: 'chip', html: ico('repeat') + '最近聆聽', onclick: () => Nav.push({ v: 'recent' }) })));
    // the same rails as the desktop's home (views.js Views.home)
    const rail = (title, items, link, card = albumCard) => {
      if (!items.length) return;
      el.append(h('div', { class: 'sec' }, h('h2', null, title), link ? h('button', { onclick: link[1] }, link[0]) : null));
      el.append(h('div', { class: 'hscroll' }, items.map(card)));
    };
    if (!App.shuffleSeed || App.shuffleSeed.length !== Lib.albums.length) App.shuffleSeed = shuffleArr(Lib.albums.slice());
    const seed = App.shuffleSeed;
    rail('最近聆聽', recentAlbums().slice(0, 24), ['全部', () => Nav.push({ v: 'recent' })]);
    rail('最近加入', Lib.albumsBy('added').slice(0, 24), ['全部', () => { Nav.stacks.albums.forEach(e => Nav.destroy(e)); Nav.stacks.albums = [{ v: 'albums', sort: 'added' }]; Nav.go('albums'); }]);
    rail('我的最愛', App.favAlbums(App.favs), ['全部', () => Nav.push({ v: 'favs' })]);
    rail('高解析度', seed.filter(a => a.hi).slice(0, 24));
    rail('隨機探索', seed.filter(a => !a.hi).slice(0, 24), ['換一批', () => { App.shuffleSeed = null; Nav.rebuild(Nav.top); }]);
    if (!App.artistPick) App.artistPick = shuffleArr(Lib.artists.filter(a => a.albums.length > 1)).slice(0, 20);
    rail('演出者', App.artistPick, ['全部', () => Nav.go('artists')], artistCard);
  },

  recent(el, v) {
    v.title = '最近聆聽';
    const list = App.recent.map(id => Lib.trackById.get(id)).filter(Boolean);
    if (!list.length) { el.append(h('div', { class: 'empty' }, '播放過的曲目會出現在這裡。')); return; }
    // 以曲目: every song played, newest first; 以專輯: the albums they come from (as on the desktop)
    v.by ??= store('recentBy') || 'track';
    const ids = list.map(t => t.id);
    const segEl = h('div', { class: 'seg' }, ...[['track', '以曲目'], ['album', '以專輯']].map(([k, l]) =>
      h('button', { class: v.by === k ? 'on' : '', onclick: () => { v.by = k; store('recentBy', k); Nav.rebuild(v); } }, l)));
    el.append(h('div', { class: 'segWrap' }, segEl), h('div', { class: 'acts' },
      h('button', { class: 'btn pri', html: ico('play', true) + '播放', onclick: () => play(ids, 0, false) }),
      h('button', { class: 'btn', html: ico('shuffle') + '隨機', onclick: () => play(ids, -1, true) })));
    if (v.by === 'album') { const grid = h('div', { class: 'grid' }); el.append(grid); lazyList(grid, recentAlbums(), albumCard, 36); return; }
    const box = h('div');
    el.append(box);
    lazyList(box, list, (t, i) => trackRow(t, { onTap: () => play(ids, i) }));
  },

  playlists(el, v) {
    v.title = '播放清單';
    el.append(h('div', { class: 'acts' }, h('button', { class: 'btn', html: ico('plus') + '新增播放清單', onclick: async () => {
      const name = await Menu.ask('新增播放清單');
      if (name) { const pl = await PL.create(name); Nav.push({ v: 'playlist', id: pl.id }); }
    } })));
    if (!App.playlists.length) { el.append(h('div', { class: 'empty' }, '還沒有播放清單。可以在曲目或專輯的「⋯」選「加入播放清單…」。')); return; }
    App.playlists.forEach(pl => el.append(playlistRow(pl)));
  },

  playlist(el, v) {
    const pl = PL.get(v.id);
    if (!pl) { v.title = '播放清單'; el.append(h('div', { class: 'empty' }, '找不到這個播放清單')); return; }
    v.title = pl.name;
    const tracks = PL.tracksOf(pl), ids = tracks.map(t => t.id);
    el.append(h('div', { class: 'hero' }, PL.mosaic(pl, 300), h('h2', null, pl.name),
      h('div', { class: 'meta' }, [`${tracks.length} 首`, tracks.length ? fmtLong(tracks.reduce((n, t) => n + (t.dur || 0), 0)) : null].filter(Boolean).join(' · '))));
    el.append(h('div', { class: 'acts' },
      h('button', { class: 'btn pri', html: ico('play', true) + '播放', disabled: !ids.length, onclick: () => play(ids, 0, false) }),
      h('button', { class: 'btn', html: ico('shuffle') + '隨機', disabled: !ids.length, onclick: () => play(ids, -1, true) }),
      h('button', { class: 'ib', html: ico('more'), onclick: () => PL.menu(pl) })));
    if (!tracks.length) { el.append(h('div', { class: 'empty' }, '這個播放清單還是空的')); return; }
    const box = h('div');
    el.append(box);
    lazyList(box, tracks, (t, i) => trackRow(t, { onTap: () => play(ids, i), menu: [
      { label: '從播放清單移除', icon: 'trash', danger: true, run: async () => { const k = pl.tracks.indexOf(t.id); if (k < 0) return; pl.tracks.splice(k, 1); pl.updated = Date.now(); await PL.save(); } },
    ] }));
  },

  albums(el, v) {
    v.sort ??= store('sort.albums') || 'added';
    const grid = h('div', { class: 'grid' });
    let lz;
    const draw = () => {
      grid.textContent = '';
      lz?.stop();
      const q = terms(v.q);
      const list = q.length ? Lib.albumsBy(v.sort).filter(a => hit(a.f, q)) : Lib.albumsBy(v.sort);
      if (!list.length) grid.append(h('div', { class: 'empty', style: { gridColumn: '1/-1' } }, q.length ? '找不到符合的專輯' : '沒有專輯'));
      lz = lazyList(grid, list, albumCard, 36);
    };
    el.append(filterBar(v, `搜尋 ${Lib.albums.length} 張專輯`, [['added', '最近加入'], ['title', '名稱'], ['artist', '演出者'], ['year', '年份']], draw), grid);
    draw();
  },

  artists(el, v) {
    const list = h('div');
    let lz;
    const draw = () => {
      list.textContent = '';
      lz?.stop();
      const q = terms(v.q);
      const items = q.length ? Lib.artists.filter(a => hit(a.f, q)) : Lib.artists;
      if (!items.length) list.append(h('div', { class: 'empty' }, '找不到符合的演出者'));
      lz = lazyList(list, items, ar => h('div', { class: 'row', role: 'button', onclick: () => Nav.push({ v: 'artist', name: ar.name }) },
        art('r', ar.name, 44, ar.name, 'sm round'), h('div', { class: 't' }, h('b', null, ar.name), h('small', null, `${ar.albums.length} 張專輯`))), 60);
    };
    el.append(filterBar(v, `搜尋 ${Lib.artists.length} 位演出者`, null, draw), list);
    draw();
  },

  tracks(el, v) {
    v.sort ??= store('sort.tracks') || 'title';
    const list = h('div');
    let lz;
    const draw = () => {
      list.textContent = '';
      lz?.stop();
      const q = terms(v.q);
      const items = q.length ? Lib.tracksBy(v.sort).filter(t => hit(t.f, q)) : Lib.tracksBy(v.sort);
      if (!items.length) list.append(h('div', { class: 'empty' }, '找不到符合的曲目'));
      // tapping a song plays it and the following songs of this list (up to 500)
      lz = lazyList(list, items, (t, i) => trackRow(t, { onTap: () => play(items.slice(i, i + 500).map(x => x.id), 0) }), 60);
      App.markPlaying();
    };
    el.append(filterBar(v, `搜尋 ${Lib.tracks.length} 首曲目`, [['title', '曲名'], ['artist', '演出者'], ['album', '專輯'], ['added', '最近加入']], draw), list);
    draw();
  },

  album(el, v) {
    const al = Lib.albumById.get(v.id);
    if (!al) { el.append(h('div', { class: 'empty' }, '找不到這張專輯')); return; }
    v.title = al.title;
    const ids = al.tracks.map(t => t.id);
    const f = al.tracks[0];
    const q = f ? [f.codec, f.rate ? khz(f.rate) + ' kHz' : '', f.bits ? f.bits + '-bit' : ''].filter(Boolean).join(' ') : '';
    const cover = albumArt(al, 300);
    el.append(h('div', { class: 'hero' }, cover,
      h('h2', null, al.title),
      h('button', { class: 'by', onclick: () => Lib.artistMap.has(al.artist) && Nav.push({ v: 'artist', name: al.artist }) }, al.artist),
      h('div', { class: 'meta' }, [al.year || null, `${al.tracks.length} 首`, fmtLong(al.dur), q].filter(Boolean).join(' · '))));
    el.append(h('div', { class: 'acts' },
      h('button', { class: 'btn pri', html: ico('play', true) + '播放', onclick: () => play(ids, 0, false) }),
      h('button', { class: 'btn', html: ico('shuffle') + '隨機', onclick: () => play(ids, -1, true) }),
      h('button', { class: 'ib', html: ico('more'), onclick: () => Menu.album(al) })));
    const multi = new Set(al.tracks.map(t => t.disc)).size > 1;
    let disc = null;
    const list = h('div');
    al.tracks.forEach((t, i) => {
      if (multi && t.disc !== disc) { disc = t.disc; list.append(h('div', { class: 'disc' }, `Disc ${disc || 1}`)); }
      list.append(trackRow(t, { no: t.no || i + 1, sub: t.artist !== al.artist ? t.artist : '', onTap: () => play(ids, i) }));
    });
    el.append(list);
    Flip.play(al.id, cover);
  },

  artist(el, v) {
    v.title = v.name;
    const { own, appears } = Lib.artistAlbums(v.name);
    const all = own.flatMap(a => a.tracks.map(t => t.id));
    el.append(h('div', { class: 'hero' }, art('r', v.name, 200, v.name, 'round'), h('h2', null, v.name),
      h('div', { class: 'meta' }, `${own.length} 張專輯 · ${all.length} 首`)));
    if (all.length) el.append(h('div', { class: 'acts' },
      h('button', { class: 'btn pri', html: ico('play', true) + '播放', onclick: () => play(all, 0, false) }),
      h('button', { class: 'btn', html: ico('shuffle') + '隨機', onclick: () => play(all, -1, true) })));
    if (own.length) { el.append(h('div', { class: 'sec' }, h('h2', null, '專輯'))); el.append(h('div', { class: 'grid' }, own.map(albumCard))); }
    if (appears.length) { el.append(h('div', { class: 'sec' }, h('h2', null, '參與演出'))); el.append(h('div', { class: 'hscroll' }, appears.slice(0, 30).map(albumCard))); }
  },

  favs(el, v) {
    v.title = '我的最愛';
    const favs = Lib.tracks.filter(t => App.favs.has(t.id));
    if (!favs.length) { el.append(h('div', { class: 'empty' }, '還沒有加入任何最愛的歌曲')); return; }
    const ids = favs.map(t => t.id);
    el.append(h('div', { class: 'acts' },
      h('button', { class: 'btn pri', html: ico('play', true) + '播放', onclick: () => play(ids, 0, false) }),
      h('button', { class: 'btn', html: ico('shuffle') + '隨機', onclick: () => play(ids, -1, true) })));
    const list = h('div');
    el.append(list);
    lazyList(list, favs, (t, i) => trackRow(t, { onTap: () => play(ids, i) }));
  },

  search(el, v) {
    v.title = '搜尋';
    const out = h('div');
    let bar, lastQ = null;
    // tapping a result means this search was useful: keep it in the recent searches (as the desktop does)
    out.addEventListener('click', e => { if (v.q && e.target.closest('.row:not(.hist), .card')) SearchHist.add(v.q); }, true);
    const draw = () => {
      out.textContent = '';
      const q = String(v.q || '').trim();
      if (q !== lastQ && lastQ !== null) el.scrollTop = 0;
      lastQ = q;
      if (!q) {
        const hist = SearchHist.get();
        if (!hist.length) { out.append(h('div', { class: 'empty' }, '輸入曲名、專輯或演出者，也可以打羅馬拼音（yoru ni kakeru）')); return; }
        out.append(h('div', { class: 'sec' }, h('h2', null, '最近搜尋'), h('button', { onclick: () => { SearchHist.clear(); draw(); } }, '清除')));
        hist.forEach(s => out.append(h('div', { class: 'row hist', role: 'button', onclick: () => bar.set(s) },
          h('span', { class: 'hico', html: ico('search') }), h('div', { class: 't' }, h('b', null, s)),
          h('button', { class: 'ib', 'aria-label': '移除', html: ico('x'), onclick: e => { e.stopPropagation(); SearchHist.remove(s); draw(); } }))));
        return;
      }
      if (!SearchLib.ok) {
        out.append(h('div', { class: 'empty' }, '準備搜尋中…'));
        SearchLib.load().then(ok => { if (ok && v.q && el.isConnected) draw(); else if (!ok) { out.textContent = ''; out.append(h('div', { class: 'empty' }, '無法載入搜尋，請更新電腦上的 MIKU')); } });
        return;
      }
      // the desktop's search, word for word (views.js Views.search)
      const terms = SearchJa.vfold(dnorm(q)).split(/\s+/).filter(Boolean);
      const typed = q.normalize('NFKC').split(/\s+/).filter(Boolean);
      const ars = searchMatches(SearchLib.artists(), terms, 10, SEARCH_FIELDS.artist, typed);
      const als = searchMatches(Lib.albums, terms, 18, SEARCH_FIELDS.album, typed);
      const trs = searchMatches(Lib.tracks, terms, 80, SEARCH_FIELDS.track, typed);
      if (!ars.length && !als.length && !trs.length) { out.append(h('div', { class: 'empty' }, '沒有符合的結果')); return; }
      if (ars.length) { out.append(h('div', { class: 'sec' }, h('h2', null, '演出者'))); out.append(h('div', { class: 'hscroll' }, ars.map(artistCard))); }
      if (als.length) { out.append(h('div', { class: 'sec' }, h('h2', null, '專輯'))); out.append(h('div', { class: 'hscroll' }, als.map(albumCard))); }
      if (trs.length) {
        out.append(h('div', { class: 'sec' }, h('h2', null, '曲目'), h('small', { class: 'cnt' }, `${trs.length} 首`)));
        const ids = trs.map(t => t.id);
        trs.forEach((t, i) => out.append(trackRow(t, { onTap: () => play(ids, i) })));
      }
      searchHighlight(out, terms, '.card b, .card small, .row .t b, .row .t small');
      App.markPlaying();
    };
    bar = filterBar(v, '搜尋曲名、專輯、演出者', null, draw);
    bar.classList.add('stick');
    el.append(bar, out);
    SearchLib.load();
    draw();
    const inp = bar.querySelector('input');
    if (!v.q) setTimeout(() => { if (document.activeElement !== inp) inp.focus({ preventScroll: true }); }, 60);
  },

  queue(el) {
    const q = App.queue;
    const ids = q.ids || [];
    const live = App.state.trackId === 'yt-live';
    if (live) { el.append(h('div', { class: 'homeYt' })); App.updateHome(); }
    if (!ids.length) { el.append(h('div', { class: 'empty' }, '播放佇列是空的')); return; }
    const start = Math.max(0, q.index - 2);
    el.append(h('div', { class: 'qhead' }, h('span', null, `共 ${ids.length} 首${q.index >= 0 ? ` · 正在播放第 ${q.index + 1} 首` : ''}`),
      h('button', { onclick: async () => { await call('queue.clear'); toast('已清除待播歌曲'); } }, '清除待播')));
    if (start > 0) el.append(h('div', { class: 'disc' }, `已播放 ${start} 首`));
    const list = h('div', { class: 'qlist' });
    el.append(list);
    const items = ids.slice(start).map((id, k) => ({ id, qi: start + k }));
    lazyList(list, items, ({ id, qi }) => {
      const t = Lib.trackById.get(id) || { id, title: '（找不到曲目）', artist: '', dur: 0 };
      const row = trackRow(t, {
        onTap: () => call('queue.jump', { i: qi }),
        menu: [
          qi !== q.index && { label: '移到下一首播放', icon: 'next-up', run: () => call('queue.move', { from: qi, to: qi > q.index ? q.index + 1 : q.index }) },
          qi !== q.index && { label: '從佇列移除', icon: 'trash', danger: true, run: () => call('queue.remove', { i: qi }) },
        ],
      });
      row.classList.add('qrow');
      row.dataset.qi = qi;
      row.classList.toggle('past', qi < q.index);
      const grip = h('span', { class: 'grip', html: ico('grip') });
      grip.addEventListener('click', e => e.stopPropagation());
      row.prepend(grip);
      row.style.paddingLeft = '0';
      dragSort(grip, row, list);
      return row;
    }, 80);
    App.markPlaying();
  },
};

/** Drag a queue row by its handle; the move is sent to MIKU when released. */
function dragSort(grip, row, list) {
  grip.addEventListener('pointerdown', e => {
    e.preventDefault();
    e.stopPropagation();
    grip.setPointerCapture(e.pointerId);
    const rows = [...list.querySelectorAll('.row')];
    const sc = list.closest('.page');
    const k = rows.indexOf(row), hgt = row.offsetHeight, y0 = e.clientY, s0 = sc.scrollTop;
    let target = k;
    row.classList.add('drag');
    const move = ev => {
      const edge = 90;
      if (ev.clientY > window.innerHeight - 150) sc.scrollTop += 10;
      else if (ev.clientY < edge + 40) sc.scrollTop -= 10;
      const dy = ev.clientY - y0 + (sc.scrollTop - s0);
      row.style.transform = `translateY(${dy}px)`;
      target = Math.max(0, Math.min(rows.length - 1, k + Math.round(dy / hgt)));
      rows.forEach((r, j) => {
        if (j === k) return;
        const sft = (k < j && j <= target) ? -hgt : (target <= j && j < k) ? hgt : 0;
        r.style.transform = sft ? `translateY(${sft}px)` : '';
      });
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      rows.forEach(r => r.style.transform = '');
      row.classList.remove('drag');
      if (target !== k) {
        const from = +row.dataset.qi, to = +rows[target].dataset.qi;
        // show the new order right away; MIKU's queue event confirms it
        if (target > k) rows[target].after(row); else rows[target].before(row);
        call('queue.move', { from, to });
      }
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  });
}

/* ═════════════════════════════ now playing ═════════════════════════════ */
const NP = {
  isOpen: false, handScroll: 0, showTrans: store('npTrans') !== '0', lyricsOn: false, lyrics: null, lyricsFor: null, dragging: false, volDragging: false, artKey: null,
  open() { this.isOpen = true; $('#np').classList.add('open'); $('#np').setAttribute('aria-hidden', 'false'); this.update(true); clearTimeout(App.slow); App.slow = 0; App.kick(); },
  close() { this.isOpen = false; $('#np').classList.remove('open'); $('#np').setAttribute('aria-hidden', 'true'); },
  cur() {
    const s = App.state;
    if (s.trackId === 'yt-live') {
      const l = s.live || {};
      return { live: true, id: 'yt-live', title: l.title || 'YouTube Music', artist: l.artist || '', album: l.album || '', img: l.img };
    }
    const t = Lib.trackById.get(s.trackId);
    return t ? { t, id: t.id, title: t.title, artist: t.artist, album: t.album?.title || '' } : null;
  },
  update(force) {
    const s = App.state, c = this.cur();
    if (!this.isOpen && !force) return;
    if (!c) { $('#npTitle').textContent = '沒有播放中的歌曲'; $('#npSub').textContent = ''; return; }
    const key = c.live ? 'yt:' + c.img : c.id;
    if (key !== this.artKey) {
      this.artKey = key;
      const cover = $('#npCover');
      const fresh = c.live ? (() => {
        const b = h('div', { class: 'art', 'data-l': (c.title || '').slice(0, 1) });
        if (c.img) { const img = new Image(); img.onload = () => img.classList.add('ok'); img.onerror = () => img.remove(); img.src = ytImg(c.img, 900); b.append(img); }
        return b;
      })() : trackArt(c.t, 600);
      fresh.id = 'npCover';
      fresh.classList.add('npcover');
      cover.replaceWith(fresh);
      const bg = c.live ? ytImg(c.img, 200) : Api.art(c.t.album?.loose ? 't' : 'a', c.t.album?.loose ? c.t.id : c.t.albumId, 100);
      $('#npBg').style.backgroundImage = bg ? `url("${bg}")` : 'none';
      if (this.lyricsOn) this.loadLyrics();
    }
    $('#npCover').classList.toggle('paused', !s.playing);
    $('#npTitle').textContent = c.title;
    $('#npSub').textContent = [c.artist, c.album].filter(Boolean).join(' — ');
    $('#npSrc').textContent = (Out.phone ? '在手機上播放 · ' : '') + (c.live ? 'YOUTUBE MUSIC' : (c.album ? '來自「' + c.album + '」' : '正在播放'));
    $('#npFav').hidden = !!c.live;
    $('#npFav').classList.toggle('on', !c.live && App.favs.has(c.id));
    $('#npToggle').innerHTML = ico(s.playing ? 'pause' : 'play', true);
    $('#npShuffle').classList.toggle('on', !!s.shuffle);
    $('#npRepeat').classList.toggle('on', s.repeat && s.repeat !== 'off');
    $('#npRepeat').classList.toggle('one', s.repeat === 'one');
    $('#npShuffle').style.visibility = $('#npRepeat').style.visibility = c.live ? 'hidden' : '';
    const fixed = s.volumeMode === 'fixed';
    $('#npVol').style.visibility = fixed ? 'hidden' : '';
    if (!this.volDragging) this.setVol(s.volumeDb, s.muted);
    const g = s.signal;
    let sig = '';
    if (g) {
      const src = g.dsd ? g.dsdLabel : [g.codec, g.sourceRate ? khz(g.sourceRate) + 'k' : '', g.sourceBits ? g.sourceBits + 'bit' : ''].filter(Boolean).join(' ');
      sig = src + (g.mode ? ' · ' + g.mode : '') + (g.resampled && g.outputRate ? ' → ' + khz(g.outputRate) + 'k' : '');
    }
    $('#npSig').textContent = sig;
    $('#npSig').classList.toggle('hi', !!g && !g.resampled && (g.sourceBits > 16 || g.sourceRate > 48000 || g.dsd));
    $('#npSig').title = g?.note || '';
  },
  setVol(db, muted) {
    const v = $('#vol');
    v.value = Math.max(-60, db ?? -20);
    v.style.setProperty('--p', ((+v.value + 60) / 60 * 100) + '%');
    $('#volTxt').textContent = muted ? '靜音' : (+v.value <= -60 ? '-∞' : (+v.value).toFixed(1) + ' dB');
    $('#npMute').innerHTML = ico(muted ? 'mute' : 'vol');
  },
  tick(pos, dur) {
    if (!this.isOpen) return;
    const sk = $('#seek');
    if (!this.dragging) {
      sk.max = Math.max(1, Math.round(dur * 10));
      sk.value = Math.round(pos * 10);
      sk.style.setProperty('--p', (dur > 0 ? Math.min(100, pos / dur * 100) : 0) + '%');
      $('#tPos').textContent = fmtTime(pos);
    }
    $('#tDur').textContent = fmtTime(dur);
    if (this.lyricsOn && this.lyrics?.synced) this.hiliteLyrics(pos);
  },
  async toggleLyrics() {
    this.lyricsOn = !this.lyricsOn;
    $('#npLyricsBtn').classList.toggle('on', this.lyricsOn);
    $('#npLyrics').hidden = !this.lyricsOn;
    this.syncTrans();
    $('#npCover').style.visibility = this.lyricsOn ? 'hidden' : '';
    if (this.lyricsOn) this.loadLyrics();
  },
  async loadLyrics() {
    const c = this.cur();
    const box = $('#npLyrics');
    $('#npCover').style.visibility = this.lyricsOn ? 'hidden' : '';
    if (!c) { box.innerHTML = '<p class="msg">沒有播放中的歌曲</p>'; return; }
    const key = c.live ? 'yt:' + c.title : c.id;
    if (this.lyricsFor === key && this.lyrics) return;
    this.lyricsFor = key; this.lyrics = null; this.lastLine = -1;
    box.innerHTML = '<p class="msg">讀取歌詞中…</p>';
    const r = await call(c.live ? 'lyricsLive' : 'lyrics', c.live ? {} : { id: c.id });
    if (this.lyricsFor !== key) return;
    this.lyrics = r || { lines: [] };
    box.textContent = '';
    if (r?.instrumental) { box.innerHTML = '<p class="msg">純音樂，請欣賞</p>'; return; }
    if (!r || !r.lines?.length) { box.innerHTML = '<p class="msg">找不到這首歌的歌詞</p>'; return; }
    r.lines.forEach((l, i) => {
      const p = h('p', { 'data-i': i }, l.text || '♪', l.trans ? h('small', null, l.trans) : null);
      if (r.synced) p.onclick = () => call('seek', { pos: Math.max(0, l.t - (r.offset || 0)) });
      box.append(p);
    });
    if (!r.synced) box.querySelectorAll('p').forEach(p => p.classList.add('on'));
    this.syncTrans();
  },
  /** 翻譯 on / off, as the desktop's button (shown only when the lyrics have a translation). */
  syncTrans() {
    const has = this.lyricsOn && !!this.lyrics?.lines?.some(l => l.trans);
    const b = $('#npTransBtn');
    b.hidden = !has;
    b.classList.toggle('on', this.showTrans);
    b.setAttribute('aria-pressed', String(this.showTrans));
    $('#npLyrics').classList.toggle('notr', !this.showTrans);
  },
  /** Double tap on the cover: in or out of the favourites, with the desktop's heart (pops, or breaks in two). */
  heartPop(on) {
    const cover = $('#npCover');
    cover.querySelector('.np-heart')?.remove();
    const heart = ico('heartf');
    const el = h('div', { class: 'np-heart' + (on ? '' : ' off'), html: on ? heart : `<i class="l">${heart}</i><i class="r">${heart}</i>` });
    cover.append(el);
    setTimeout(() => el.remove(), 1600);
    if (!on || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    cover.animate([{ scale: 1 }, { scale: .96, offset: .3 }, { scale: 1.03, offset: .7 }, { scale: 1 }], { duration: 350, easing: 'ease-out' });
    // one soft ring from the cover's edge (transform and opacity only: light on a weak phone)
    const ring = h('div', { class: 'np-ring' });
    const r = cover.getBoundingClientRect();
    Object.assign(ring.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    $('#np').append(ring);
    ring.animate([{ transform: 'scale(1)', opacity: .7 }, { transform: 'scale(2.6)', opacity: 0 }], { duration: 1100, easing: 'cubic-bezier(.2, .7, .3, 1)' }).finished.then(() => ring.remove(), () => ring.remove());
  },
  hiliteLyrics(pos) {
    const r = this.lyrics;
    const t = pos + (r.offset || 0) + 0.15;
    let i = -1;
    for (let k = 0; k < r.lines.length; k++) { if (r.lines[k].t <= t) i = k; else break; }
    if (i === this.lastLine) return;
    this.lastLine = i;
    const box = $('#npLyrics');
    box.querySelectorAll('p.on').forEach(p => p.classList.remove('on'));
    const p = box.querySelector(`p[data-i="${i}"]`);
    // a few seconds after the listener scrolled the lyrics by hand, they follow the song again (as on the desktop)
    if (p) { p.classList.add('on'); if (performance.now() > this.handScroll) box.scrollTo({ top: p.offsetTop - box.clientHeight * 0.4, behavior: 'smooth' }); }
  },
};

$('#npClose').onclick = () => NP.close();
$('#npToggle').onclick = () => { App.state.playing = !App.state.playing; App.posBase = App.pos(); App.posAt = performance.now(); NP.update(); App.updateMini(); App.kick(); call('toggle'); };
$('#npNext').onclick = () => call('next');
$('#npPrev').onclick = () => call('prev');
$('#npShuffle').onclick = () => call('shuffle', { on: !App.state.shuffle });
$('#npRepeat').onclick = () => call('repeat', { mode: { off: 'all', all: 'one', one: 'off' }[App.state.repeat || 'off'] });
$('#npFav').onclick = () => { const c = NP.cur(); if (c && !c.live) App.setFav(c.id, !App.favs.has(c.id)); };
$('#npMore').onclick = () => { const c = NP.cur(); if (c?.t) Menu.track(c.t, Out.phone ? [{ label: '手機播放音質：' + Out.qualityLabel(), icon: 'speaker', run: () => Out.pickQuality() }] : []); };
$('#npLyricsBtn').onclick = () => NP.toggleLyrics();
$('#npTransBtn').onclick = () => { NP.showTrans = !NP.showTrans; store('npTrans', NP.showTrans ? '1' : '0'); NP.syncTrans(); };
// a double tap on the cover (two taps within 320 ms, close together) toggles the favourite
{
  let last = 0, lx = 0, ly = 0;
  $('#np .npbody').addEventListener('click', e => {
    if (!e.target.closest('#npCover') || NP.lyricsOn) return;
    const now = performance.now();
    if (now - last < 320 && Math.abs(e.clientX - lx) < 40 && Math.abs(e.clientY - ly) < 40) {
      last = 0;
      const c = NP.cur();
      if (!c || c.live) return;
      const on = !App.favs.has(c.id);
      App.setFav(c.id, on);
      NP.heartPop(on);
      return;
    }
    last = now; lx = e.clientX; ly = e.clientY;
  });
}
$('#npLyrics').addEventListener('touchmove', () => { NP.handScroll = performance.now() + 4000; }, { passive: true });
$('#npQueueBtn').onclick = () => { NP.close(); Nav.go('queue'); };
{
  const sk = $('#seek');
  sk.addEventListener('input', () => {
    NP.dragging = true;
    sk.style.setProperty('--p', (sk.value / sk.max * 100) + '%');
    $('#tPos').textContent = fmtTime(sk.value / 10);
  });
  sk.addEventListener('change', () => {
    const pos = sk.value / 10;
    App.posBase = pos; App.posAt = performance.now();
    call('seek', { pos });
    App.kick();
    setTimeout(() => NP.dragging = false, 400);
  });
  const vol = $('#vol');
  const sendVol = debounce(() => call('volume', { db: +vol.value, muted: false }), 90);
  vol.addEventListener('input', () => { NP.volDragging = true; NP.setVol(+vol.value, false); sendVol(); });
  vol.addEventListener('change', () => { call('volume', { db: +vol.value, muted: false }); setTimeout(() => NP.volDragging = false, 600); });
  $('#npMute').onclick = () => call('volume', { db: App.state.volumeDb, muted: !App.state.muted });
  // swipe the player down to close it
  const np = $('#np');
  let y0 = null, dy = 0;
  np.addEventListener('touchstart', e => {
    if (e.target.closest('input, .nplyrics:not([hidden])')) { y0 = null; return; }
    y0 = e.touches[0].clientY; dy = 0;
  }, { passive: true });
  np.addEventListener('touchmove', e => {
    if (y0 == null) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    if (dy > 8) { np.style.transition = 'none'; np.style.transform = `translateY(${dy}px)`; }
  }, { passive: true });
  np.addEventListener('touchend', () => {
    if (y0 == null) return;
    np.style.transition = ''; np.style.transform = '';
    if (dy > 110) NP.close();
    y0 = null;
  });
}

/* ═════════════════════════════ 在手機上聽 (the phone plays, streamed from MIKU) ═════════════════════════════ */
/**
 * Where the music plays: 'pc' (the phone is a remote, sound from the computer's DAC) or 'phone' (MIKU streams the
 * track and this phone plays it, also away from home over Tailscale). In phone mode the transport and queue RPCs
 * are answered here by Local, which keeps its own queue; everything else (library, artwork, lyrics) still asks MIKU.
 */
const Out = {
  mode: store('out') === 'phone' ? 'phone' : 'pc',
  get phone() { return this.mode === 'phone'; },
  async set(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    store('out', mode);
    if (mode === 'phone') {
      // hand over what the computer is playing: same queue and place, and the computer pauses
      const s = App.state, q = App.queue;
      if (s.playing && s.trackId && s.trackId !== 'yt-live' && q.ids?.length) {
        Local.take(q.ids, q.index, App.pos(), !!s.shuffle, s.repeat || 'off');
        Api.rpc('toggle').catch(() => { });   // pause the computer (not Local: the output is the phone now)
        toast('已從電腦接手，改在這支手機上播放');
      } else toast('改在這支手機上播放');
      Local.publishQueue();
    } else {
      Local.pause();
      toast('改回電腦播放');
      App.reconnect();
    }
    App.updateHome();
    NP.update(true);
  },
  /** Quality: 'auto' (original at home, 256k away from home), 'orig', or an MP3 bitrate. */
  get quality() { return store('quality') || 'auto'; },
  set quality(v) { store('quality', v); },
  get atHome() { return /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.|127\.|localhost$)/.test(location.hostname); },
  effectiveQuality() { const q = this.quality; return q === 'auto' ? (this.atHome ? 'orig' : '256') : q; },
  qualityLabel(q = this.quality) {
    return { auto: this.atHome ? '自動（原音質）' : '自動（256k）', orig: '原音質', 320: '高音質 320k', 256: '標準 256k', 128: '省流量 128k' }[q] || q;
  },
  pickQuality() {
    Menu.open(Menu.head(h('div', { class: 'art sm', html: ico('speaker') }), '手機播放音質', '在外面用行動網路時建議 256k 或 128k'),
      ['auto', 'orig', '320', '256', '128'].map(q => ({ label: (q === this.quality ? '✓ ' : '') + this.qualityLabel(q), run: () => { this.quality = q; Local.qualityChanged(); App.updateHome(); } })));
  },
};

const Local = {
  audio: null, ids: [], index: -1, unshuffled: null, shuffle: false, repeat: 'off',
  offset: 0, seekable: null, pendingSeek: null, loadedId: null, wantPlay: false, error: null,

  init() {
    const a = this.audio = document.createElement('audio');
    a.preload = 'auto';
    a.setAttribute('playsinline', '');
    document.body.append(a);
    try {
      const saved = JSON.parse(store('local.queue') || 'null');
      if (saved && Array.isArray(saved.ids)) Object.assign(this, { ids: saved.ids, index: saved.index ?? -1, shuffle: !!saved.shuffle, repeat: saved.repeat || 'off', unshuffled: saved.unshuffled || null, offset: saved.pos || 0 });
    } catch { }
    a.addEventListener('loadedmetadata', () => {
      if (this.pendingSeek != null && this.seekable) { a.currentTime = this.pendingSeek; this.pendingSeek = null; }
      this.publish();
    });
    a.addEventListener('playing', () => { this.error = null; this.publish(); });
    a.addEventListener('pause', () => this.publish());
    a.addEventListener('seeked', () => this.publish());
    let last = 0;
    a.addEventListener('timeupdate', () => { const n = performance.now(); if (n - last > 2000) { last = n; this.publish(); this.save(); } });
    a.addEventListener('ended', () => this.onEnded());
    a.addEventListener('error', () => this.onError());
    const ms = navigator.mediaSession;
    if (ms) {
      const set = (k, f) => { try { ms.setActionHandler(k, f); } catch { } };
      set('play', () => this.rpc('toggle', { on: true }));
      set('pause', () => this.pause());
      set('nexttrack', () => this.rpc('next'));
      set('previoustrack', () => this.rpc('prev'));
      set('seekto', d => this.seek(d.seekTime));
      set('seekforward', d => this.seek(this.pos() + (d.seekOffset || 10)));
      set('seekbackward', d => this.seek(this.pos() - (d.seekOffset || 10)));
    }
  },

  /** What this browser can play as it is; the rest MIKU converts with FFmpeg. */
  caps: (() => {
    const a = document.createElement('audio'), ok = t => { try { return !!a.canPlayType(t); } catch { return false; } };
    const safari = /Safari/.test(navigator.userAgent) && !/Chrome|Chromium|CriOS|Android/.test(navigator.userAgent);
    const c = [];
    if (ok('audio/mpeg')) c.push('mp3');
    if (ok('audio/mp4; codecs="mp4a.40.2"') || ok('audio/mp4')) c.push('aac');
    if (ok('audio/mp4; codecs="alac"') || safari) c.push('alac');
    if (ok('audio/flac') || ok('audio/x-flac')) c.push('flac');
    if (ok('audio/wav; codecs="1"') || ok('audio/wav')) c.push('wav');
    // Ogg in Safari is unreliable: let MIKU convert it there
    if (!safari && ok('audio/ogg; codecs="vorbis"')) c.push('ogg');
    if (!safari && ok('audio/ogg; codecs="opus"')) c.push('opus');
    return c.join(',');
  })(),

  /** Whether MIKU sends this track as it is (seekable by Range) or converts it — same rule as RemoteStream.cs. */
  direct(t) {
    if (!t) return false;
    const cap = { MP3: 'mp3', AAC: 'aac', ALAC: 'alac', FLAC: 'flac', WAV: t.bits > 0 && t.bits <= 24 ? 'wav' : null, OGG: 'ogg', OPUS: 'opus' }[t.codec];
    if (!cap || !this.caps.split(',').includes(cap)) return false;
    return Out.effectiveQuality() === 'orig' || ['MP3', 'AAC', 'OGG', 'OPUS'].includes(t.codec);
  },

  get id() { return this.index >= 0 ? this.ids[this.index] : null; },
  track() { return Lib.trackById.get(this.id); },
  pos() { return this.loadedId === this.id && this.audio ? this.offset + (this.audio.currentTime || 0) : this.offset; },
  dur() { const t = this.track(), a = this.audio; return t?.dur || (this.seekable && a && isFinite(a.duration) ? a.duration : 0); },
  playing() { return !!this.audio && !this.audio.paused && this.loadedId === this.id; },

  url(id, ss) {
    const q = Out.effectiveQuality();
    return `/stream/${encodeURIComponent(id)}?t=${encodeURIComponent(Api.token)}&q=${q === 'orig' ? 'orig' : q}&c=${this.caps}` + (ss > 0 ? `&ss=${ss.toFixed(2)}` : '');
  },

  state() {
    const t = this.track();
    const q = Out.effectiveQuality();
    const conv = this.seekable === false;   // a converted stream has no length
    return {
      trackId: this.id, playing: this.playing() || (this.wantPlay && this.loadedId === this.id && !this.error), pos: this.pos(), dur: this.dur(),
      shuffle: this.shuffle, repeat: this.repeat, volumeMode: 'fixed', volumeDb: 0, muted: false,
      signal: t ? { codec: t.codec, sourceRate: conv ? 0 : t.rate, sourceBits: conv ? 0 : t.bits, resampled: conv, mode: conv ? `手機播放 · MP3 ${q === 'orig' ? 320 : q}k` : '手機播放 · 原檔' } : null,
    };
  },
  queueDto() { return { ids: this.ids.slice(), index: this.index, shuffle: this.shuffle }; },

  /** Pushes this player's state into the page (only while the phone is the output). */
  publish() {
    if (!Out.phone) return;
    App.setState(this.state());
    this.mediaSession();
  },
  publishQueue() {
    this.save();
    if (!Out.phone) return;
    App.queue = this.queueDto();
    Nav.rebuildAll(['queue']);
    this.publish();
  },
  save() {
    try { store('local.queue', JSON.stringify({ ids: this.ids.slice(0, 5000), index: this.index, shuffle: this.shuffle, repeat: this.repeat, unshuffled: this.unshuffled?.slice(0, 5000) || null, pos: Math.round(this.pos()) })); } catch { }
  },

  /** Starts the current track at pos (must run inside the tap's handler for the first play). */
  load(pos = 0, play = true) {
    const id = this.id, a = this.audio;
    if (!id) { a.removeAttribute('src'); a.load(); this.loadedId = null; this.publish(); return; }
    this.seekable = this.direct(this.track());
    this.loadedId = id; this.error = null; this.wantPlay = play;
    // a converted stream starts where asked (and has no length); a file is seeked once it has loaded
    this.offset = !this.seekable && pos > 0.5 ? pos : 0;
    this.pendingSeek = this.seekable && pos > 0.5 ? pos : null;
    a.src = this.url(id, this.offset);
    if (play) a.play().catch(e => this.playFailed(e));
    this.publish();
  },
  playFailed(e) {
    if (e?.name === 'NotAllowedError') { this.wantPlay = false; this.publish(); toast('請再按一次播放', true); }
    else if (e?.name !== 'AbortError') console.warn(e);
  },
  pause() { this.wantPlay = false; this.audio?.pause(); this.save(); this.publish(); },
  take(ids, index, pos, shuffle, repeat) {
    Object.assign(this, { ids: ids.slice(), index, shuffle, repeat, unshuffled: null });
    this.load(pos, true);
    this.publishQueue();
  },
  seek(pos) {
    const id = this.id, a = this.audio;
    if (!id) return;
    pos = Math.max(0, Math.min(pos, (this.dur() || 1e9) - 0.5));
    if (this.loadedId !== id) { this.load(pos, this.wantPlay); return; }
    if (this.seekable) {
      if (a.readyState >= 1) a.currentTime = pos; else this.pendingSeek = pos;
    }
    else {
      // a converted stream: ask MIKU to start encoding from there
      this.offset = pos;
      a.src = this.url(id, pos);
      if (this.wantPlay) a.play().catch(e => this.playFailed(e));
    }
    this.save();
    this.publish();
  },
  qualityChanged() {
    if (!this.id || this.loadedId !== this.id) return;
    const p = this.pos(), play = this.wantPlay;
    this.load(p, play);
  },
  onEnded() {
    if (this.repeat === 'one') { this.load(0, true); return; }
    if (this.index + 1 < this.ids.length) this.index++;
    else if (this.repeat === 'all' && this.ids.length) this.index = 0;
    else { this.wantPlay = false; this.offset = 0; this.loadedId = null; this.save(); this.publish(); return; }
    this.load(0, true);
    this.publishQueue();
  },
  async onError() {
    const a = this.audio;
    if (!a.getAttribute('src') || this.loadedId !== this.id) return;
    this.error = true;
    let msg = '這首歌無法在手機上播放';
    try {
      const r = await fetch(a.src.replace(/&ss=[^&]*/, ''), { method: 'HEAD', credentials: 'same-origin' });
      if (r.status === 401) { Pair.show(); return; }
      if (r.status === 415) msg = '這首歌的格式需要電腦上的 FFmpeg 轉換，但找不到 FFmpeg';
      else if (r.status === 404) msg = '在電腦上找不到這首歌的檔案';
    } catch { msg = '無法連線到 MIKU'; }
    this.wantPlay = false;
    toast(msg, true);
    this.publish();
  },

  mediaSession() {
    const ms = navigator.mediaSession, t = this.track();
    if (!ms) return;
    if (t && ms._id !== t.id) {
      ms._id = t.id;
      try {
        const src = s => new URL(Api.art(t.album?.loose ? 't' : 'a', t.album?.loose ? t.id : t.albumId, s), location.href).href;
        ms.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album?.title || '', artwork: [{ src: src(256), sizes: '512x512' }, { src: src(512), sizes: '1024x1024' }] });
      } catch { }
    }
    try { ms.playbackState = this.playing() ? 'playing' : 'paused'; } catch { }
    const d = this.dur();
    if (d > 0 && ms.setPositionState) try { ms.setPositionState({ duration: d, position: Math.min(d, this.pos()), playbackRate: 1 }); } catch { }
  },

  /** The desktop's transport / queue RPCs, answered for this phone's own player. */
  handles: new Set(['state', 'queue', 'play', 'toggle', 'next', 'prev', 'seek', 'volume', 'shuffle', 'repeat', 'queue.add', 'queue.remove', 'queue.move', 'queue.jump', 'queue.clear', 'yt.toggle', 'yt.next', 'yt.prev']),
  rpc(m, a = {}) {
    switch (m) {
      case 'state': return this.state();
      case 'queue': return this.queueDto();
      case 'play': {
        let ids = (a.ids || []).slice(), start = a.start ?? 0;
        if (!ids.length) return null;
        this.shuffle = !!a.shuffle;
        this.unshuffled = this.shuffle ? ids.slice() : null;
        if (this.shuffle) {
          const first = start >= 0 && start < ids.length ? ids.splice(start, 1)[0] : null;
          shuffleArr(ids);
          if (first != null) ids.unshift(first);
          start = 0;
        } else if (start < 0) start = 0;
        this.ids = ids; this.index = Math.min(start, ids.length - 1);
        this.load(0, true);
        this.publishQueue();
        return null;
      }
      case 'toggle':
        if (!this.id) return null;
        if (this.playing() || (this.wantPlay && a.on !== true)) this.pause();
        else if (this.loadedId !== this.id || !this.audio.getAttribute('src') || this.error) this.load(this.offset, true);
        else { this.wantPlay = true; this.audio.play().catch(e => this.playFailed(e)); this.publish(); }
        return null;
      case 'next':
        if (!this.ids.length) return null;
        if (this.index + 1 < this.ids.length) this.index++;
        else if (this.repeat !== 'off') this.index = 0;
        else return null;
        this.load(0, this.wantPlay || this.playing());
        this.publishQueue();
        return null;
      case 'prev':
        if (this.pos() > 3 || this.index <= 0) { this.seek(0); return null; }
        this.index--;
        this.load(0, this.wantPlay || this.playing());
        this.publishQueue();
        return null;
      case 'seek': this.seek(+a.pos || 0); return null;
      case 'volume': return null;   // the phone's own volume buttons
      case 'shuffle': {
        const on = !!a.on;
        if (on === this.shuffle) return null;
        this.shuffle = on;
        const cur = this.id;
        if (on) { this.unshuffled = this.ids.slice(); const rest = this.ids.slice(this.index + 1); shuffleArr(rest); this.ids = [...this.ids.slice(0, this.index + 1), ...rest]; }
        else if (this.unshuffled) { this.ids = this.unshuffled; this.unshuffled = null; this.index = Math.max(0, this.ids.indexOf(cur)); }
        this.publishQueue();
        return null;
      }
      case 'repeat': this.repeat = ['off', 'all', 'one'].includes(a.mode) ? a.mode : 'off'; this.save(); this.publish(); return null;
      case 'queue.add': {
        const ids = a.ids || [];
        if (!ids.length) return null;
        const empty = !this.ids.length;
        if (a.next && this.index >= 0) this.ids.splice(this.index + 1, 0, ...ids);
        else this.ids.push(...ids);
        this.unshuffled?.push(...ids);
        if (empty) { this.index = 0; this.load(0, true); }
        this.publishQueue();
        return null;
      }
      case 'queue.remove': {
        const i = a.i;
        if (!(i >= 0 && i < this.ids.length)) return null;
        const wasCur = i === this.index, play = this.wantPlay || this.playing();
        const [id] = this.ids.splice(i, 1);
        if (this.unshuffled) { const k = this.unshuffled.indexOf(id); if (k >= 0) this.unshuffled.splice(k, 1); }
        if (i < this.index) this.index--;
        if (this.index >= this.ids.length) this.index = this.ids.length - 1;
        if (wasCur) this.load(0, play && this.index >= 0);
        this.publishQueue();
        return null;
      }
      case 'queue.move': {
        const { from, to } = a, n = this.ids.length;
        if (!(from >= 0 && from < n && to >= 0 && to < n) || from === to) return null;
        const [id] = this.ids.splice(from, 1);
        this.ids.splice(to, 0, id);
        if (this.index === from) this.index = to;
        else if (from < this.index && to >= this.index) this.index--;
        else if (from > this.index && to <= this.index) this.index++;
        this.publishQueue();
        return null;
      }
      case 'queue.jump':
        if (!(a.i >= 0 && a.i < this.ids.length)) return null;
        this.index = a.i;
        this.load(0, true);
        this.publishQueue();
        return null;
      case 'queue.clear':
        this.ids = this.index >= 0 ? this.ids.slice(0, this.index + 1) : [];
        this.unshuffled = null;
        this.publishQueue();
        return null;
      case 'yt.toggle': case 'yt.next': case 'yt.prev':
        throw new Error('YouTube Music 只能在電腦上播放，請先切回「電腦播放」。');
    }
    return null;
  },
};
function shuffleArr(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
Local.init();

/* ═════════════════════════════ app ═════════════════════════════ */
const App = {
  state: {}, queue: { ids: [], index: -1 }, favs: new Set(), hello: null, posBase: 0, posAt: 0, online: true, booted: false,
  playlists: [], recent: [], searchHistory: [], recentDirty: false, lastPlayed: null, raf: 0, slow: 0,

  pos() {
    const s = this.state;
    let p = this.posBase + (s.playing ? (performance.now() - this.posAt) / 1000 : 0);
    if (s.dur > 0) p = Math.min(p, s.dur);
    return Math.max(0, p);
  },

  async boot() {
    if (!Api.token) { Pair.show(); return; }
    let hello;
    try { hello = await Api.rpc('hello'); }
    catch (e) { if (!e.unpaired) { this.setOnline(false); setTimeout(() => this.boot(), 3000); } return; }
    this.hello = hello;
    this.favs = new Set(hello.favorites || []);
    this.playlists = Array.isArray(hello.playlists) ? hello.playlists : [];
    this.recent = Array.isArray(hello.recent) ? hello.recent.slice() : [];
    this.searchHistory = Array.isArray(hello.searchHistory) ? hello.searchHistory.slice() : [];
    this.queue = hello.queue;
    this.setState(hello.state);
    $('#app').hidden = false;
    $('#view').innerHTML = '<div class="page"><div class="empty">讀取曲庫中…</div></div>';
    try { await Lib.load(hello.revision); } catch (e) { if (!e.unpaired) toast('讀取曲庫失敗：' + e.message, true); }
    if (Out.phone) { this.queue = Local.queueDto(); this.state = {}; this.setState(Local.state()); }
    else this.updateMini();   // the song playing now is known once the library is
    this.booted = true;
    this.setOnline(true);
    Events.start();
    $('#view').textContent = '';
    Nav.start();
    this.kick();
  },

  async reconnect() {
    if (!this.booted || !Api.token) return;
    try {
      const hello = await Api.rpc('hello');
      this.hello = hello;
      this.favs = new Set(hello.favorites || []);
      const pls = Array.isArray(hello.playlists) ? hello.playlists : [];
      const plChanged = JSON.stringify(pls) !== JSON.stringify(this.playlists);
      const rc = Array.isArray(hello.recent) ? hello.recent : this.recent;
      const rcChanged = rc[0] !== this.recent[0];
      this.playlists = pls; this.recent = rc.slice();
      if (Array.isArray(hello.searchHistory)) this.searchHistory = hello.searchHistory.slice();
      if (Out.phone) { this.queue = Local.queueDto(); this.setState(Local.state()); }
      else { this.queue = hello.queue; this.setState(hello.state); }
      this.setOnline(true);
      if (hello.revision !== Lib.rev) { await Lib.load(hello.revision); Nav.rebuildAll(['home', 'albums', 'artists', 'tracks', 'queue']); }
      else Nav.rebuildAll(['queue', ...(plChanged ? ['playlists', 'playlist'] : []), ...(plChanged || rcChanged ? ['home', 'recent'] : [])]);
      if (!Events.es) Events.start();
    } catch (e) { if (!e.unpaired) setTimeout(() => this.reconnect(), 3000); }
  },

  /** 日 / 夜, chosen on this phone (the header's sun / moon); night is the page's own dark look. */
  setMode(mode) {
    mode = mode === 'day' ? 'day' : 'night';
    const root = document.documentElement;
    if (mode === 'day') root.dataset.mode = 'day'; else delete root.dataset.mode;
    store('mode', mode);
    $('#modeBtn').innerHTML = ico(mode === 'day' ? 'sun' : 'moon');
    $('#modeBtn').setAttribute('aria-label', mode === 'day' ? '日（點一下換成夜）' : '夜（點一下換成日）');
    const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
    if (bg) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg);
  },

  setOnline(on) {
    this.online = on;
    $('#offline').hidden = on || !this.booted;
  },

  onEvent(ev, d) {
    if ((ev === 'state' || ev === 'queue') && Out.phone) return;   // the computer's player; this phone plays its own
    if (ev === 'state') this.setState(d);
    else if (ev === 'queue') {
      this.queue = d;
      Nav.rebuildAll(['queue']);
    }
    else if (ev === 'error') toast(d.message, true);
    else if (ev === 'favs') {
      const was = this.favs;
      this.favs = new Set(d || []);
      NP.update();
      // the computer's answer to this phone's own heart lists what is already drawn
      if (this.favs.size !== was.size || [...this.favs].some(id => !was.has(id))) this.favsChanged(was);
    }
    else if (ev === 'playlists') {
      const l = Array.isArray(d) ? d : [];
      if (JSON.stringify(l) === JSON.stringify(this.playlists)) return;   // this phone's own change, already drawn
      this.playlists = l;
      Nav.rebuildAll(['playlists', 'playlist', 'home']);
    }
    else if (ev === 'library') this.libraryChanged();
  },

  libraryChanged: debounce(async function () {
    try {
      const hello = await Api.rpc('hello');
      if (hello.revision === Lib.rev) return;
      await Lib.load(hello.revision);
      Nav.rebuildAll(['albums', 'artists', 'tracks', 'home']);
    } catch { }
  }, 4000),

  setState(s) {
    if (!s) return;
    const prev = this.state;
    this.state = s;
    // re-anchor the interpolated position only when it drifted (avoids jitter between updates)
    const drift = Math.abs(this.pos() - (s.pos || 0));
    if (prev.trackId !== s.trackId || prev.playing !== s.playing || drift > 0.6 || !this.posAt) { this.posBase = s.pos || 0; this.posAt = performance.now(); }
    if (prev.trackId !== s.trackId || prev.playing !== s.playing) this.markPlaying();
    if (s.playing && s.trackId && s.trackId !== this.lastPlayed && s.trackId !== 'yt-live' && Lib.trackById.has(s.trackId)) { this.lastPlayed = s.trackId; this.played(s.trackId); }
    this.updateMini();
    this.kick();
    NP.update();
    if (prev.trackId !== s.trackId || prev.playing !== s.playing || (s.live && prev.live?.title !== s.live.title)) this.updateHome();
  },

  /** 最近聆聽, kept here as MIKU keeps it; the phone's own player tells MIKU (the computer counts its own). */
  played(id) {
    this.recent = [id, ...this.recent.filter(x => x !== id)].slice(0, 200);
    this.recentDirty = true;
    if (Out.phone && !String(id).includes('~')) Api.rpc('recent.add', { id }).catch(() => { });
  },

  /** The progress bars move only while something plays: every frame with Now Playing open, 4× a second for the mini
   *  player's thin line, and not at all while paused (light on weak phones and on the battery). */
  kick() {
    if (this.raf || this.slow) return;
    this.raf = requestAnimationFrame(() => this.frame());
  },
  frame() {
    this.raf = 0; this.slow = 0;
    const s = this.state;
    const p = this.pos();
    const f = s.dur > 0 ? Math.min(1, p / s.dur) : 0;
    $('#mini .mprog i').style.transform = `scaleX(${f})`;
    NP.tick(p, s.dur || 0);
    if (!s.playing || document.hidden) return;
    if (NP.isOpen) this.raf = requestAnimationFrame(() => this.frame());
    else this.slow = setTimeout(() => this.frame(), 250);
  },

  updateMini() {
    const c = NP.cur();
    const mini = $('#mini');
    mini.hidden = !c;
    if (!c) return;
    const key = c.live ? 'yt:' + c.img : c.id;
    if (mini.dataset.key !== key) {
      mini.dataset.key = key;
      let a;
      if (c.live) { a = h('div', { class: 'art sm' }); if (c.img) { const img = new Image(); img.onload = () => img.classList.add('ok'); img.src = ytImg(c.img, 120); a.append(img); } }
      else a = trackArt(c.t, 44, 'sm');
      a.id = 'miniArt';
      $('#miniArt').replaceWith(a);
    }
    $('#miniTitle').textContent = c.title;
    $('#miniSub').textContent = c.live ? 'YouTube Music' + (c.artist ? ' · ' + c.artist : '') : c.artist;
    $('#miniToggle').innerHTML = ico(this.state.playing ? 'pause' : 'play', true);
  },

  updateHome() {
    document.querySelectorAll('.homeOut').forEach(box => {
      box.textContent = '';
      box.append(h('div', { class: 'seg', role: 'tablist' },
        h('button', { class: Out.phone ? '' : 'on', role: 'tab', html: ico('speaker') + '<span>電腦播放</span>', onclick: () => Out.set('pc') }),
        h('button', { class: Out.phone ? 'on' : '', role: 'tab', html: ico('phone') + '<span>在手機上聽</span>', onclick: () => Out.set('phone') })));
      box.append(h('div', { class: 'outnote' }, Out.phone
        ? [h('span', null, '聲音從這支手機播出，在外面也能聽'), h('button', { onclick: () => Out.pickQuality() }, '音質：' + Out.qualityLabel())]
        : h('span', null, '手機當遙控器，聲音從電腦播出')));
    });
    document.querySelectorAll('.homeNow').forEach(now => {
      now.textContent = '';
      const c = NP.cur();
      if (c && !c.live) {
        now.append(h('div', { class: 'npcard', role: 'button', onclick: () => NP.open() },
          trackArt(c.t, 64),
          h('div', { class: 't' }, h('div', { class: 'lab' }, this.state.playing ? '正在播放' : '已暫停'), h('b', null, c.title), h('small', null, c.artist)),
          h('button', { class: 'ib', html: ico(this.state.playing ? 'pause' : 'play', true), onclick: e => { e.stopPropagation(); call('toggle'); } })));
      }
    });
    document.querySelectorAll('.homeYt').forEach(yt => {
      yt.textContent = '';
      if (!Out.phone && (this.hello?.yt || this.state.trackId === 'yt-live')) {
        const live = this.state.trackId === 'yt-live';
        const l = this.state.live || {};
        yt.append(h('div', { class: 'ytcard', role: 'button', onclick: () => live && NP.open() },
          h('div', { class: 'yi', html: ico('play', true) }),
          h('div', { class: 't' }, h('b', null, live ? (l.title || 'YouTube Music') : 'YouTube Music'),
            h('small', null, live ? [l.artist, this.state.playing ? '播放中' : '已暫停'].filter(Boolean).join(' · ') : '繼續播放電腦上的 YouTube Music')),
          h('button', { class: 'ib', html: ico('prev', true), onclick: e => { e.stopPropagation(); call('yt.prev'); } }),
          h('button', { class: 'ib', html: ico(live && this.state.playing ? 'pause' : 'play', true), onclick: e => { e.stopPropagation(); call('yt.toggle'); } }),
          h('button', { class: 'ib', html: ico('next', true), onclick: e => { e.stopPropagation(); call('yt.next'); } })));
      }
    });
  },

  markPlaying() {
    const s = this.state;
    document.querySelectorAll('.qlist .row').forEach(r => {
      const cur = +r.dataset.qi === this.queue.index && s.trackId !== 'yt-live';
      r.classList.toggle('cur', cur);
      r.classList.toggle('playing', cur && !!s.playing);
    });
    document.querySelectorAll('#view .row[data-id]:not(.qrow)').forEach(r => {
      const cur = r.dataset.id === s.trackId;
      r.classList.toggle('cur', cur);
      r.classList.toggle('playing', cur && !!s.playing);
    });
  },

  /** 首頁's 我的最愛 row: the albums of the favourite songs (an album once). */
  favAlbums(favs) { return [...new Set([...favs].map(id => Lib.trackById.get(id)?.album).filter(Boolean))].slice(0, 24); },
  /** The favourites changed: 我的最愛 is drawn again, and 首頁 when its 我的最愛 row lists other albums now. */
  favsChanged(was) {
    const home = this.favAlbums(was).map(a => a.id).join() !== this.favAlbums(this.favs).map(a => a.id).join();
    Nav.rebuildAll(home ? ['favs', 'home'] : ['favs']);
  },

  async setFav(id, on) {
    const was = new Set(this.favs);
    on ? this.favs.add(id) : this.favs.delete(id);
    NP.update();
    this.favsChanged(was);
    await call('fav', { id, on });
    toast(on ? '已加入我的最愛' : '已從我的最愛移除');
  },
};

$('#modeBtn').onclick = () => App.setMode(document.documentElement.dataset.mode === 'day' ? 'night' : 'day');
App.setMode(store('mode'));
$('#mini').onclick = e => { if (!e.target.closest('button')) NP.open(); };
$('#miniToggle').onclick = () => { App.state.playing = !App.state.playing; App.posBase = App.pos(); App.posAt = performance.now(); App.updateMini(); App.kick(); call('toggle'); };
$('#miniNext').onclick = () => call('next');
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { App.reconnect(); App.kick(); } });
window.addEventListener('pageshow', e => { if (e.persisted) App.reconnect(); });

/* ═════════════════════════════ pairing ═════════════════════════════ */
const Pair = {
  show() {
    Events.stop();
    App.booted = false;
    $('#app').hidden = true;
    NP.close();
    $('#pair').hidden = false;
    $('#pairStep2').hidden = true;
    $('#pairReq').hidden = false;
    $('#pairErr').textContent = '';
    const ua = navigator.userAgent;
    $('#pairName').value = store('name') || (/iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android 手機' : '瀏覽器');
  },
  async request() {
    $('#pairErr').textContent = '';
    const name = $('#pairName').value.trim() || '手機';
    store('name', name);
    try {
      const r = await fetch('/api/pair/request', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      if (r.status === 403) { const j = await r.json().catch(() => ({})); $('#pairErr').textContent = j.e || '這個網路不能配對'; return; }
      if (!r.ok) throw new Error();
      $('#pairHint').textContent = '請輸入電腦上 MIKU 顯示的 4 位數配對碼（也可以在 MIKU 的「設定 → 手機遙控」看到）。';
      $('#pairReq').hidden = true;
      $('#pairStep2').hidden = false;
      $('#pairCode').value = '';
      $('#pairCode').focus();
    } catch { $('#pairErr').textContent = '無法連線到 MIKU，請確認電腦上的 MIKU 正在執行，且手機和電腦在同一個 Wi-Fi。'; }
  },
  async confirm() {
    const code = $('#pairCode').value.replace(/\D/g, '');
    if (code.length !== 4) return;
    $('#pairErr').textContent = '';
    try {
      const r = await fetch('/api/pair/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name: store('name') || '手機' }) });
      const j = await r.json();
      if (!r.ok || !j.token) {
        $('#pairErr').textContent = j.e || '配對失敗';
        $('#pairCode').value = '';
        $('#pairCode').focus();
        return;
      }
      Api.token = j.token;
      store('token', j.token);
      $('#pair').hidden = true;
      App.boot();
    } catch { $('#pairErr').textContent = '無法連線到 MIKU'; }
  },
};
$('#pairReq').onclick = () => Pair.request();
$('#pairOk').onclick = () => Pair.confirm();
$('#pairAgain').onclick = () => Pair.request();
$('#pairCode').addEventListener('input', () => { if ($('#pairCode').value.replace(/\D/g, '').length === 4) Pair.confirm(); });

App.boot();
