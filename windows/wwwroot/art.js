'use strict';
/* ═════════════════════════════ artwork picker ═════════════════════════════ */
const ArtPicker = {
  _searchResults: Host.on('artSearch', p => ArtPicker.onSearch && ArtPicker.onSearch(p)),
  searchSeq: 0,
  cancelSearch(notify = true) {
    const search = this.searchKey;
    this.searchKey = null; this.onSearch = null;
    clearTimeout(this.searchTimer); clearTimeout(this.slowTimer);
    if (notify && search) Host.call('art.searchCancel', { search }).catch(() => { });
  },
  /** Album cover (album page). */
  open(al) {
    this.show({
      heading: T`更換封面 · ${al.title}`,
      query: `${searchArtist((al.artists || [al.artist]).join(';'))} ${al.title}`.trim(),
      searching: T('搜尋中…（Apple Music、Deezer、MusicBrainz）'),
      info: () => Host.call('art.info', { id: al.id }),
      candidates: (q, search) => Host.call('art.candidates', { id: al.id, q, search }),
      setUrl: url => Host.call('art.setUrl', { id: al.id, url }),
      setData: data => Host.call('art.setData', { id: al.id, data }),
      clear: () => Host.call('art.clear', { id: al.id }),
      restoreLabel: T('還原原始封面'), restored: T('已還原原始封面'), applied: T('已更換封面'),
      after: () => App.refreshNowArt('a', al.id),
    });
  },
  /** Artist picture (artist page): Deezer artist photos and album covers, a URL or a picture of your own. */
  openArtist(name) {
    this.show({
      heading: T`更換演出者圖片 · ${name}`,
      query: name,
      searching: T('搜尋中…（Deezer 演出者照片、Apple Music／Deezer 專輯封面）'),
      info: () => Host.call('artistArt.info', { name }),
      candidates: (q, search) => Host.call('artistArt.candidates', { name, q, search }),
      setUrl: url => Host.call('artistArt.setUrl', { name, url }),
      setData: data => Host.call('artistArt.setData', { name, data }),
      clear: () => Host.call('artistArt.clear', { name }),
      restoreLabel: T('還原自動圖片'), restored: T('已還原自動取得的圖片'), applied: T('已更換演出者圖片'),
      after: () => { },
    });
  },
  show(o) {
    this.close();
    const scrim = h('div', { class: 'modal-scrim' });
    const modal = h('div', { class: 'modal' });
    scrim.append(modal);
    scrim.onclick = e => { if (e.target === scrim) this.close(); };
    // Esc closes it from its search / URL box too (the app's own Esc leaves a box being typed in alone, and the search
    // box has the focus from the start), like the tag editor and the cover view; not while an IME is composing
    scrim.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || e.isComposing || e.target.tagName !== 'INPUT') return;
      e.stopPropagation(); e.preventDefault();
      if (!CoverView.close()) this.close();
    });
    const query = h('input', { class: 'inp', value: o.query, spellcheck: 'false' });
    const url = h('input', { class: 'inp', placeholder: T('貼上圖片網址（https://…jpg）'), spellcheck: 'false' });
    const file = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' } });
    const grid = h('div', { class: 'cand-grid' });
    const status = h('div', { class: 'muted', style: { padding: '30px 0', textAlign: 'center' } });
    const body = h('div', { class: 'modal-body' }, status, grid);
    const restore = h('button', { class: 'btn small ghost', style: { display: 'none' }, onclick: async () => { await o.clear(); toast(o.restored); this.close(); } }, o.restoreLabel);
    modal.append(
      h('div', { class: 'modal-head' }, h('h2', null, o.heading), restore, h('button', { class: 'icon-btn', html: icon('x'), onclick: () => this.close() })),
      h('div', { class: 'modal-tools' }, query, h('button', { class: 'btn small primary', html: icon('search') + T('重新搜尋'), onclick: () => search(query.value) })),
      h('div', { class: 'modal-tools' }, url,
        h('button', { class: 'btn small', html: icon('link') + T('使用網址'), onclick: () => useUrl(url.value) }),
        h('button', { class: 'btn small', html: icon('image') + T('選擇圖片檔'), onclick: () => file.click() }), file),
      h('div', { class: 'modal-hint' }, T('點一張圖就會套用。也可以直接按 Ctrl+V 貼上複製的圖片。')),
      body);
    document.body.append(scrim);
    this.el = scrim;
    OverlayHistory.push(this._close = fromPop => this.close(fromPop));
    YT.sync();
    o.info().then(i => { if (i && i.source === 'override') restore.style.display = ''; }).catch(() => { });

    const done = () => { toast(o.applied); o.after(); if (this.el === scrim) this.close(); };
    const useUrl = async u => {
      u = (u || '').trim();
      if (!/^https?:\/\//i.test(u)) { toast(T('請貼上 http(s) 開頭的圖片網址'), { error: true }); return; }
      this.cancelSearch();
      status.textContent = T('下載圖片中…');
      try { await o.setUrl(u); done(); }
      catch (e) { status.textContent = ''; toast(T('無法使用這個網址：') + e.message, { error: true }); }
    };
    const useBlob = blob => {
      const fr = new FileReader();
      fr.onload = async () => {
        if (this.el !== scrim) return;
        this.cancelSearch();
        status.textContent = T('套用圖片中…');
        try { await o.setData(fr.result); done(); }
        catch (e) { status.textContent = ''; toast(T('無法使用這張圖片：') + e.message, { error: true }); }
      };
      fr.readAsDataURL(blob);
    };
    file.onchange = () => { if (file.files[0]) useBlob(file.files[0]); };
    url.onkeydown = e => { if (e.key === 'Enter') useUrl(url.value); };
    query.onkeydown = e => { if (e.key === 'Enter') search(query.value); };
    this.onPaste = e => {
      const items = [...(e.clipboardData?.items || [])];
      const img = items.find(i => i.type.startsWith('image/'));
      if (img) { e.preventDefault(); useBlob(img.getAsFile()); return; }
      const text = e.clipboardData?.getData('text') || '';
      if (/^https?:\/\/\S+$/i.test(text.trim()) && document.activeElement !== url && document.activeElement !== query) { e.preventDefault(); url.value = text.trim(); useUrl(text); }
    };
    document.addEventListener('paste', this.onPaste);

    const apply = async (c, card) => {
      this.cancelSearch();
      card && card.classList.add('busy');
      try { await o.setUrl(c.url); done(); }
      catch (e) { card && card.classList.remove('busy'); toast(T('下載失敗：') + e.message, { error: true }); }
    };
    const seen = new Set();
    const addCards = list => {
      const added = [];
      for (const c of list || []) {
        if (!c.url || seen.has(c.url) || seen.size >= 60) continue;
        seen.add(c.url);
        const img = new Image();
        img.onload = () => img.classList.add('ok');
        img.src = c.thumb;
        const size = h('span', { class: 'dim' }, c.size || '');
        const zoom = h('button', { class: 'cand-zoom', title: T('放大檢視'), html: icon('search') });
        const card = h('div', { class: 'cand', title: `${c.title || ''} — ${c.artist || ''}` },
          h('div', { class: 'im' }, img, zoom),
          h('div', { class: 't' }, c.title || ''),
          h('div', { class: 's' }, `${c.artist || ''}`),
          h('div', { class: 's' }, `${c.source} · `, size));
        c.sizeEl = size;
        zoom.onclick = e => { e.stopPropagation(); CoverView.preview(c, () => apply(c, card)); };
        card.onclick = () => apply(c, card);
        grid.append(card);
        added.push(c);
      }
      // the real pixel size, read from each picture's header ("1400×1400" instead of the requested 1600px)
      if (added.length) Host.call('art.dims', { urls: added.map(c => c.url) }).then(d => {
        for (const c of added) if (d && d[c.url]) { c.size = d[c.url]; c.sizeEl.textContent = d[c.url]; c.sizeEl.classList.add('real'); }
      }).catch(() => { });
    };
    const initialQuery = query.value;
    let lastQuery = null;
    const search = async q => {
      q = q.trim();
      if (this.el === scrim && this.searchKey && lastQuery === q) return;
      this.cancelSearch();
      lastQuery = q;
      const key = this.searchKey = 'art-' + Date.now() + '-' + ++this.searchSeq;
      const current = () => this.el === scrim && scrim.isConnected && this.searchKey === key;
      grid.textContent = ''; seen.clear();
      status.textContent = o.searching;
      const paint = (pending, timedOut = false) => {
        status.textContent = seen.size
          ? T`找到 ${seen.size} 張封面` + (pending ? T('，正在補充其他結果…') : timedOut ? T('；部分來源回應較慢，可以重新搜尋。') : '')
          : pending ? o.searching : timedOut ? T('搜尋逾時，請重新搜尋，或貼上圖片網址／選擇圖片檔。')
          : T('找不到結果，換個關鍵字試試，或貼上圖片網址／選擇圖片檔。');
      };
      this.onSearch = p => {
        if (!current() || p.search !== key) return;
        addCards(p.items || []);
        paint(true);
      };
      this.slowTimer = setTimeout(() => {
        if (current()) status.textContent = seen.size ? T`找到 ${seen.size} 張封面，其他來源回應較慢…` : T('搜尋來源回應較慢，仍在嘗試…');
      }, 6000);
      this.searchTimer = setTimeout(() => {
        if (!current()) return;
        paint(false, true);
        this.cancelSearch();
      }, 22000);
      try {
        const r = await o.candidates(q === initialQuery ? null : q, key);
        if (!current()) return;
        addCards(Array.isArray(r) ? r : r && r.items || []);
        paint(false, !!(r && r.timedOut));
      } catch (e) {
        if (current()) status.textContent = seen.size ? T`已保留 ${seen.size} 張封面；其他結果搜尋失敗，可以重新搜尋。` : T('搜尋失敗：') + e.message;
      } finally {
        if (current()) this.cancelSearch(false);
      }
    };
    search(query.value);
    setTimeout(() => query.focus(), 50);
  },
  close(fromPop) {
    if (!this.el) return false;
    this.cancelSearch();
    const back = this.back; this.back = null;
    document.removeEventListener('paste', this.onPaste);
    this.el.remove(); this.el = null;
    if (fromPop !== true) OverlayHistory.closed(this._close);
    YT.sync();
    if (fromPop === true && back) back();   // the mouse back button: back to the cover view it was opened from
    return true;
  },
};

/* ═════════════════════════════ cover view ═════════════════════════════
   The album page's cover, large (click on it): the picture, where it comes from and its size, and from there
   更換封面 / 編輯標籤. Also a candidate in the cover picker, before choosing it. */
const CoverView = {
  el: null,
  show(build) {
    this.close();
    const img = new Image();
    img.className = 'cv-img';
    img.onload = () => img.classList.add('ok');
    const info = h('div', { class: 'cv-info' });
    const btns = h('div', { class: 'cv-btns' });
    const box = h('div', { class: 'cv-box' }, h('div', { class: 'cv-frame' }, img), info, btns);
    const scrim = h('div', { class: 'cv-scrim' }, box);
    scrim.onclick = e => { if (e.target === scrim || e.target.classList.contains('cv-frame')) this.close(); };
    document.body.append(scrim);
    this.el = scrim;
    OverlayHistory.push(this._close = fromPop => this.close(fromPop));
    YT.sync();
    build(img, info, btns);
  },
  /** The album page cover. */
  open(al) {
    const [kind, id] = albumArt(al);
    this.show((img, info, btns) => {
      // the shown size first (cached), then the large one
      // the picture whole (raw): a square cut picked below must not cut what this view shows
      img.src = artUrl(kind, id, 300, true);
      const big = new Image();
      big.onload = () => { if (img.isConnected) img.src = big.src; };
      big.src = artUrl(kind, id, Math.min(1600, Math.round(Math.min(innerWidth, innerHeight) * 0.8)), true);
      const src = h('span'), dims = h('span', { class: 'num' });
      info.append(h('b', null, al.title), h('div', { class: 'cv-sub' }, src, dims));
      const embed = h('button', { class: 'btn small', style: { display: 'none' }, html: icon('check') + T('<span>寫入音樂檔案</span>') });
      embed.onclick = () => this.embed(al, embed, src);
      Host.call('art.info', { id: al.id, dims: true }).then(i => {
        if (!i) return;
        if (TagJobs.of(al.id)) return;   // (the button follows the job)
        src.textContent = { override: T('自訂封面（只在 MIKU）'), embedded: T('音樂檔內嵌封面'), folder: T('資料夾裡的圖片'), online: T('自動從網路找到'), none: T('沒有封面') }[i.source] || '';
        if (i.dims) dims.textContent = ' · ' + i.dims;
        const wh = /^(\d+)×(\d+)$/.exec(i.dims || '');
        // a picture that isn't square: 正方形 (a cut the user can move) or 全圖
        // (an album of the other computer's library too: the choice is kept there, art.frame goes to it)
        if (wh && +wh[1] !== +wh[2] && kind === 'a') this.framing(al, img, +wh[1], +wh[2], i.frame || null);
        // a picture that isn't in the music files yet: offer to embed it
        if (['override', 'online', 'folder'].includes(i.source) && !isRemoteId(al.id)) { embed.style.display = ''; embed.title = T('把這張封面嵌入專輯的每個音樂檔，其他播放器也看得到'); }
      }).catch(() => { });
      btns.append(...[embed,
        // opened from here, the back button comes back here
        h('button', { class: 'btn small primary', html: icon('image') + T('更換封面'), onclick: () => { this.close(); ArtPicker.open(al); ArtPicker.back = () => this.open(al); } }),
        isRemoteId(al.id) ? null : h('button', { class: 'btn small', html: icon('list') + T('編輯標籤'), onclick: () => { this.close(); TagEditor.back = { id: al.id, fn: () => this.open(al) }; TagEditor.open(al); } }),
        h('button', { class: 'btn small ghost', onclick: () => this.close() }, T('關閉'))].filter(Boolean));
      this.follow(al, embed, src);   // still writing from before
    });
  },
  /**
   * 正方形 / 全圖 for a cover that isn't square (ArtworkService.Resize makes the covers from it). 正方形: a square over the
   * picture, dragged along its long side, is the cut every cover of the album shows (saved on release); 全圖: the whole
   * picture on a blurred copy of itself. Without a choice the covers are the middle square, as before.
   */
  framing(al, img, pw, ph, frame) {
    const frameEl = img.parentElement;
    let full = frame === 'full', pos = /^c:/.test(frame || '') ? Math.min(1, Math.max(0, +frame.slice(2) || .5)) : .5;
    const area = h('div', { class: 'cv-crop-area' }), cut = h('div', { class: 'cv-crop', title: T('拖曳選擇要顯示的範圍') });
    area.append(cut);
    frameEl.append(area);
    const wide = pw > ph;
    const place = () => {
      if (!area.isConnected) return removeEventListener('resize', place);
      // where the picture is inside the img box (object-fit: contain)
      const bw = img.clientWidth, bh = img.clientHeight, k = Math.min(bw / pw, bh / ph);
      const cw = pw * k, ch = ph * k, side = Math.min(cw, ch);
      Object.assign(area.style, { left: img.offsetLeft + (bw - cw) / 2 + 'px', top: img.offsetTop + (bh - ch) / 2 + 'px', width: cw + 'px', height: ch + 'px' });
      Object.assign(cut.style, { width: side + 'px', height: side + 'px', left: wide ? pos * (cw - side) + 'px' : '0', top: wide ? '0' : pos * (ch - side) + 'px' });
      area.hidden = full || !img.classList.contains('ok');
      return cw - side || ch - side;
    };
    addEventListener('resize', place);
    img.addEventListener('load', place);   // (after show's onload marked it ok)
    const save = () => Host.call('art.frame', { id: al.id, frame: full ? 'full' : Math.abs(pos - .5) < .005 ? null : 'c:' + pos.toFixed(3) }).catch(() => { });
    cut.onpointerdown = e => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      cut.setPointerCapture(e.pointerId);
      cut.classList.add('drag');
      const room = place(), start = wide ? e.clientX : e.clientY, from = pos;
      cut.onpointermove = m => { if (room > 0) { pos = Math.min(1, Math.max(0, from + ((wide ? m.clientX : m.clientY) - start) / room)); place(); } };
      cut.onpointerup = cut.onpointercancel = () => { cut.onpointermove = cut.onpointerup = cut.onpointercancel = null; cut.classList.remove('drag'); if (pos !== from) save(); };
    };
    cut.onclick = e => e.stopPropagation();
    const seg = h('div', { class: 'cv-fit' });
    const opt = (label, isFull) => {
      const b = h('button', { class: full === isFull ? 'on' : null }, label);
      b.onclick = () => {
        if (full === isFull) return;
        full = isFull;
        seg.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
        place(); save();
      };
      return b;
    };
    seg.append(opt(T('正方形'), false), opt(T('全圖'), true));
    img.closest('.cv-box').querySelector('.cv-info').append(seg);
    requestAnimationFrame(place);
  },
  /**
   * Writes the picture the album shows now into its files (a TagJobs job, jobs.js); asks once first. The writing goes on when
   * this view is closed, with its progress in the sidebar; opened again meanwhile, the button shows it again.
   */
  embed(al, btn, src) {
    const label = btn.querySelector('span');
    if (!btn.dataset.armed) {
      btn.dataset.armed = '1';
      btn.classList.add('primary');
      label.textContent = T`確定寫入 ${al.tracks.length} 個檔案？`;
      return;
    }
    TagJobs.start(al, { tracks: [], cover: { mode: 'current' } }, 'cover').catch(() => { });
    this.follow(al, btn, src);
  },
  /** The 寫入音樂檔案 button of an album with a job running: its progress, then its result. */
  follow(al, btn, src) {
    const job = TagJobs.of(al.id);
    if (!job) return;
    const label = btn.querySelector('span');
    btn.style.display = ''; btn.disabled = true; btn.classList.add('primary');
    const draw = () => {
      if (!btn.isConnected) return false;
      if (job.state === 'running') { label.textContent = job.total ? T`寫入中… ${job.done} / ${job.total}` : T('寫入中…'); return true; }
      if (job.state === 'done' && job.written) { btn.remove(); if (src && src.isConnected) src.textContent = T('音樂檔內嵌封面'); return false; }
      // failed (or nothing written): the button again, to try once more
      btn.disabled = false; delete btn.dataset.armed; btn.classList.remove('primary'); label.textContent = T('寫入音樂檔案');
      return false;
    };
    if (draw()) job.watchers.add(draw);
  },

  /** A candidate of the cover picker: large, with its real size, and 使用這張. */
  preview(c, use) {
    this.show((img, info, btns) => {
      img.src = c.thumb;
      const big = new Image();
      const dims = h('span', { class: 'num' }, c.size || '');
      big.onload = () => { if (img.isConnected) { img.src = big.src; dims.textContent = `${big.naturalWidth}×${big.naturalHeight}`; } };
      big.src = c.url;
      info.append(h('b', null, c.title || ''), h('div', { class: 'cv-sub' }, [c.artist, c.source].filter(Boolean).join(' · ') + ' · ', dims));
      btns.append(
        h('button', { class: 'btn small primary', html: icon('check') + T('使用這張'), onclick: () => { this.close(); use(); } }),
        h('button', { class: 'btn small ghost', onclick: () => this.close() }, T('返回')));
    });
  },
  close(fromPop) {
    if (!this.el) return false;
    this.el.remove(); this.el = null;
    if (fromPop !== true) OverlayHistory.closed(this._close);
    YT.sync();
    return true;
  },
};

/** Banner on the album page asking to confirm an automatically found cover. */
async function artNote(al, meta) {
  let info;
  try { info = await Host.call('art.info', { id: al.id }); } catch { return; }
  if (!info || !meta.isConnected) return;
  let note = null;
  if (info.source === 'online' && !info.confirmed) {
    note = h('div', { class: 'art-note' }, T('封面是自動從網路找到的，正確嗎？'),
      h('button', { class: 'btn small primary', html: icon('check') + T('正確'), onclick: () => { Host.call('art.confirm', { id: al.id }); note.remove(); } }),
      h('button', { class: 'btn small', onclick: async () => { await Host.call('art.reject', { id: al.id }); note.remove(); ArtPicker.open(al); } }, T('不對，換一張')));
  } else if (info.source === 'none') {
    note = h('div', { class: 'art-note' }, T('這張專輯還沒有封面'),
      h('button', { class: 'btn small primary', html: icon('search') + T('搜尋封面'), onclick: () => ArtPicker.open(al) }));
  }
  if (note) meta.append(note);
}

/* ═════════════════════════════ output switcher ═════════════════════════════ */
const shortDevice = n => { const m = /^[^(（]+[(（](.+)[)）]\s*$/.exec(n || ''); return (m ? m[1] : n || '').trim(); };
const Outputs = {
  data: null,
  async refresh() {
    try { this.data = await Host.call('devices'); } catch { }
    this.label();
  },
  label() {
    const s = App.settings, d = this.data;
    let name = T('輸出');
    if (s.outputMode === 'asio') name = s.asioDriver || (d && d.asio[0]) || 'ASIO';
    else if (d) {
      const dev = d.devices.find(x => x.id === s.deviceId) || d.devices.find(x => x.isDefault);
      if (dev) name = shortDevice(dev.name);
    }
    $('#b-outname').textContent = name;
    $('#b-out').title = T('輸出：') + name + T('（') + ({ exclusive: T('WASAPI 獨佔'), shared: T('WASAPI 共享'), asio: 'ASIO' }[s.outputMode] || '') + T('）');
  },
  /** A device was connected / removed or the system output changed: refresh the picker and the settings page. */
  changed() {
    clearTimeout(this.changedTimer);
    this.changedTimer = setTimeout(() => {
      this.refresh();
      if (typeof Settings !== 'undefined' && Settings.redrawDevices) Settings.redrawDevices();
    }, 400);
  },
  /** The WASAPI mode used last (read, or remembered when given): where the WASAPI part of the picker goes back to from ASIO. */
  lastWasapi(set) {
    const key = 'miku.lastWasapi';
    if (set === 'exclusive' || set === 'shared') { try { localStorage.setItem(key, set); } catch { } return set; }
    let v = null; try { v = localStorage.getItem(key); } catch { }
    return v === 'shared' ? 'shared' : 'exclusive';
  },
  async toggle(anchor) {
    if (Popover.el && Popover.el.classList.contains('outpop')) return Popover.close();
    const box = h('div');
    // WASAPI: a tab (獨佔 / 共享) switches the mode at once, keeping the device, like the setting on the settings page.
    // ASIO is a section of its own below: nothing switches to it until one of its drivers is picked. While ASIO is in
    // use the WASAPI part stays, dimmed, with the WASAPI mode it would go back to (the last one used).
    let mode = App.settings.outputMode === 'asio' ? this.lastWasapi() : App.settings.outputMode;
    const modeName = { exclusive: T('WASAPI 獨佔'), shared: T('WASAPI 共享'), asio: 'ASIO' };
    const pick = async (patch, name, m = mode) => {
      Popover.close();
      await Settings.set({ outputMode: m, ...patch });
      this.label();
      toast(T('已切換到 ') + name + T('（') + modeName[m] + T('）'));
      this.refresh();
    };
    const switchMode = async v => {
      mode = v;
      if (v === App.settings.outputMode) { draw(); return; }
      await Settings.set({ outputMode: v });
      this.label();
      toast(T('已切換到 ') + modeName[v]);
      await this.refresh();
      if (Popover.el && Popover.el.contains(box)) draw();
    };
    const draw = () => {
      box.textContent = '';
      const s = App.settings, d = this.data || { devices: [], asio: [] };
      const asioOn = s.outputMode === 'asio';
      if (!asioOn) this.lastWasapi(s.outputMode);
      const current = mode === s.outputMode;   // the tab of the mode in use: its device is marked
      box.append(h('h3', { html: icon('speaker') + T('輸出裝置') }));

      const wasapi = h('div', { class: 'out-sect wasapi' + (asioOn ? ' idle' : '') });
      wasapi.append(seg([['exclusive', T('獨佔')], ['shared', T('共享')]], mode, v => { switchMode(v); }));
      wasapi.append(h('div', { class: 'out-label' }, h('span', { class: 'out-tag' }, 'WASAPI'),
        asioOn ? h('small', null, T('點選模式或裝置即切換回 WASAPI')) : null));
      const cur = s.deviceId || (d.devices.find(x => x.isDefault) || {}).id;
      // 獨佔 lists only devices that take exclusive streams (the one in use stays, marked, if it doesn't)
      const list = mode === 'exclusive' ? d.devices.filter(x => x.exclusive !== false || (current && x.id === cur)) : d.devices;
      if (mode === 'exclusive' && !list.length) wasapi.append(h('div', { class: 'muted', style: { padding: '8px' } }, T('沒有支援獨佔模式的裝置')));
      list.forEach(x => {
        const on = current && x.id === cur;
        const noExcl = mode === 'exclusive' && x.exclusive === false;
        const sub = noExcl ? T('不支援獨佔，以共享模式播放')
          : on && d.caps ? (mode === 'shared' ? T`系統格式 ${khz(d.caps.mixRate)} kHz` : T.msg(d.caps.summary)) : (x.isDefault ? T('Windows 預設') : '');
        wasapi.append(h('button', { class: 'outrow' + (on ? ' on' : ''), onclick: () => pick({ deviceId: x.id }, shortDevice(x.name)) },
          h('span', { html: icon('speaker') }), h('span', { class: 'nm' }, h('b', null, shortDevice(x.name)), h('small', null, sub))));
      });
      box.append(wasapi);

      const asio = h('div', { class: 'out-sect asio' + (asioOn ? ' active' : '') });
      asio.append(h('div', { class: 'out-label' }, h('span', { class: 'out-tag' }, 'ASIO'),
        asioOn ? null : h('small', null, T('選擇驅動程式後才會切換'))));
      if (!d.asio.length) asio.append(h('div', { class: 'muted out-none' }, T('沒有找到 ASIO 驅動程式')));
      d.asio.forEach(n => {
        const on = asioOn && (s.asioDriver || d.asio[0]) === n;
        asio.append(h('button', { class: 'outrow' + (on ? ' on' : ''), onclick: () => pick({ asioDriver: n }, n, 'asio') },
          h('span', { html: icon('speaker') }), h('span', { class: 'nm' }, h('b', null, n), h('small', null, on ? T('使用中') : T('ASIO 驅動程式')))));
      });
      box.append(asio);
    };
    draw();
    Popover.show(box, anchor, { cls: 'outpop', above: true, align: 'right' });
    await this.refresh();
    if (Popover.el && Popover.el.contains(box)) draw();
  },
};
Host.on('devicesChanged', () => Outputs.changed());
