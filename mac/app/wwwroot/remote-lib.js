'use strict';
/* 遠端音樂庫 (Windows and Mac). The library of MIKU on another computer (e.g. a Windows PC at home) (Library/RemoteLibrary.cs, mac main/remote-library.js): pairing and options in
 * 設定 → 曲庫, a 這台電腦 / 遠端 switch under 音樂庫 in the sidebar, 離線下載 in an album's menu, and the progress
 * of a song being copied over before it plays. */
const RemoteLib = {
  info: null,

  async init() {
    Host.on('remoteLib', i => this.update(i));
    try { this.update(await Host.call('remoteLib.info')); } catch (e) { console.error('[remoteLib]', e); }
    // an album of the other computer: keep it on this one / remove it again
    (MikuExt.menus.album = MikuExt.menus.album || []).push(al => {
      const i = this.info;
      if (!i || !i.paired || !this.isRemote(al)) return [];
      const ids = new Set(i.offlineIds), have = al.tracks.filter(t => ids.has(t.id)).length;
      const items = [];
      if (have < al.tracks.length) items.push({ remoteOk: true, label: have ? T`下載其餘 ${al.tracks.length - have} 首到這台電腦` : T('下載到這台電腦（離線聽）'), icon: 'down', run: () => this.download(al) });
      if (have) items.push({ remoteOk: true, label: T('移除離線下載'), icon: 'trash', run: () => this.remove(al) });
      return items;
    });
  },

  isRemote(al) { return !!(this.info && this.info.active && al && !al.cd); },

  async download(al) {
    try {
      const r = await Host.call('remoteLib.download', { id: al.id });
      toast(r && r.queued ? T`開始下載「${al.title}」（${r.queued} 首）` : T`「${al.title}」已經在這台電腦上了`);
    } catch (e) { toast(T.msg(e.message), { error: true }); }
  },
  async remove(al) {
    await Host.call('remoteLib.removeOffline', { id: al.id });
    toast(T`已移除「${al.title}」的離線下載`);
  },

  update(i) {
    const was = this.info;
    this.info = i;
    if (!i) return;
    this.drawSwitch();
    this.drawLoading();
    if (was && was.downloading && !i.downloading) toast(i.error && /下載失敗/.test(i.error) ? T.msg(i.error) : T('離線下載完成'), { error: !!(i.error && /下載失敗/.test(i.error)) });
    if (this.box && this.box.isConnected) this.drawSettings();
  },

  /* ── sidebar: 這台電腦 / 遠端 ── */
  drawSwitch() {
    const i = this.info;
    let el = $('#rl-src');
    if (!i.paired) { if (el) el.remove(); return; }
    if (!el) {
      const label = [...document.querySelectorAll('#nav .nav-label')].find(x => !x.id);   // 音樂庫
      if (!label) return;
      el = h('div', { id: 'rl-src', class: 'rl-src seg' },   // .seg: the same look as every other segmented control, in every theme

        h('button', { 'data-v': 'mac', onclick: () => this.setActive(false) }, T('本地')),
        h('button', { 'data-v': 'pc', onclick: e => this.info.active && this.info.remotes.length > 1 ? this.pickRemote(e.currentTarget) : this.setActive(true) }, T('遠端')));
      label.after(el);
    }
    // several computers: 遠端 shows them all, or the one picked (a click on 遠端 while it is shown)
    const only = i.active && i.only ? i.remotes.find(r => r.key === i.only) : null;
    let tag = $('#rl-only');
    if (!only) { if (tag) tag.remove(); }
    else {
      if (!tag) { tag = h('div', { id: 'rl-only', class: 'rl-only' }); el.after(tag); }
      tag.textContent = '';
      tag.append(h('span', null, T`只顯示：${only.name}`), h('button', { title: T('顯示全部'), html: icon('x'), onclick: () => this.setOnly('') }));
    }
    el.querySelector('[data-v="mac"]').classList.toggle('on', !i.active);
    const pc = el.querySelector('[data-v="pc"]');
    pc.classList.toggle('on', i.active);
    pc.classList.toggle('off', !i.online);
    pc.title = !i.online ? T('遠端電腦目前連不上：只能播放已下載的歌')
      : i.remotes.length > 1 ? T`${i.remotes.length} 台電腦的音樂庫（顯示時再按一下可以只看其中一台）` : T('遠端電腦上的音樂庫');
  },
  pickRemote(anchor) {
    const i = this.info;
    menu([
      { label: T('全部遠端'), icon: i.only ? 'album' : 'check', run: () => this.setOnly('') },
      '-',
      ...i.remotes.map(r => ({ label: r.online ? r.name : T`${r.name}（離線）`, icon: i.only === r.key ? 'check' : 'link', run: () => this.setOnly(r.key) })),
    ], anchor);
  },
  async setOnly(key) { this.update(await Host.call('remoteLib.only', { key })); },
  async setActive(on) {
    if (!!this.info.active === on) return;
    // show the choice at once (the switch's highlight slides now); loading the other library can take a moment, and
    // update() draws the switch again from the answer
    const sw = $('#rl-src');
    if (sw) for (const b of sw.querySelectorAll('button')) b.classList.toggle('on', (b.dataset.v === 'pc') === on);
    this.update(await Host.call('remoteLib.active', { on }));
    toast(on ? (this.info.online ? T('正在顯示遠端電腦上的音樂庫') : T('遠端電腦目前連不上，只能播放已下載到這台電腦的歌')) : T('正在顯示本地的音樂庫'));
  },

  /* ── a song being copied over before it plays ── */
  drawLoading() {
    const l = this.info.loading;
    let el = $('#rl-loading');
    if (!l || !l.total && !l.got) { if (el) { el.classList.add('out'); setTimeout(() => el.remove(), 260); el.id = ''; } return; }
    if (!el) { el = h('div', { id: 'rl-loading', class: 'toast rl-loading' }); $('#toasts').append(el); }
    const mb = n => (n / 1048576).toFixed(n > 104857600 ? 0 : 1);
    el.textContent = l.total ? T`正在從遠端取得「${l.title}」… ${Math.floor(l.got * 100 / l.total)}%（${mb(l.got)} / ${mb(l.total)} MB）`
      : T`正在從遠端取得「${l.title}」… ${mb(l.got)} MB`;
  },

  /* ── 設定 → 曲庫 ── */
  section(section, field, sw, select) {
    const sect = section(T('遠端音樂庫'), T('播放另一台電腦上 MIKU 的音樂。'));
    this.box = h('div');
    this.parts = { section, field, sw, select };
    sect.append(this.box);
    this.drawSettings();
    Host.call('remoteLib.info').then(i => this.update(i)).catch(() => { });
  },

  drawSettings() {
    const { field, sw, select } = this.parts, i = this.info, box = this.box;
    if (!i) return;
    const focus = document.activeElement && box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';
    if (focus) return;   // don't redraw under the cursor (a progress update while a code is typed)
    box.textContent = '';
    const gb = n => n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : Math.round(n / 1048576) + ' MB';
    const err = msg => box.append(h('div', { class: 'warn' }, T.msg(msg)));

    // the computers paired, each with its state and 取消配對
    for (const r of i.remotes) box.append(h('div', { class: 'folder' }, h('span', { html: icon('link') }),
      h('span', { class: 'p', title: r.url }, r.name, h('small', { class: 'muted', style: { marginLeft: '8px' } },
        r.online ? T`已連線 · ${r.albums} 張專輯 · ${r.tracks} 首` : T('目前連不上（電腦要開著、MIKU 在執行、Tailscale 已連線），已下載的歌照樣能播'))),
      h('button', { class: 'icon-btn', title: T('取消配對'), html: icon('trash'), onclick: async () => { this.update(await Host.call('remoteLib.unpair', { key: r.key })); } })));

    // pairing another one (always there when none is paired; behind 新增 otherwise)
    const form = h('div');
    const url = h('input', { class: 'sel', placeholder: '100.x.x.x:8765', value: i.pairing ? i.pairing.url.replace(/^http:\/\//, '') : '', style: { width: '220px' } });
    const code = h('input', { class: 'sel', placeholder: '0000', inputmode: 'numeric', maxlength: 4, style: { width: '90px', letterSpacing: '.2em' } });
    const status = h('small', { class: 'muted' }, i.pairing ? T`請輸入「${i.pairing.name || i.pairing.url}」上跳出的 4 位數配對碼。` : '');
    const ask = h('button', { class: 'btn small', onclick: async () => {
      ask.disabled = true; status.textContent = T('連線中…');
      try { await Host.call('remoteLib.pair', { url: url.value }); status.textContent = T('另一台電腦的 MIKU 會跳出 4 位數配對碼，請在右邊輸入。'); codeRow.style.display = ''; code.focus(); }
      catch (e) { status.textContent = T.msg(e.message); }
      ask.disabled = false;
    } }, T('取得配對碼'));
    const ok = h('button', { class: 'btn small', onclick: async () => {
      ok.disabled = true;
      try { const r = await Host.call('remoteLib.confirm', { code: code.value }); this.adding = false; this.update(r); toast(T('配對完成')); }
      catch (e) { status.textContent = T.msg(e.message); ok.disabled = false; }
    } }, T('配對'));
    code.onkeydown = e => { if (e.key === 'Enter') ok.click(); };
    url.onkeydown = e => { if (e.key === 'Enter') ask.click(); };
    form.append(field(T('另一台 MIKU 的網址'), T('在那台電腦的「設定 → 其他 → 手機遙控」可以找到。'),
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' } }, url, ask)));
    const codeRow = field(T('配對碼'), null, h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, code, ok));
    codeRow.style.display = i.pairing ? '' : 'none';
    form.append(codeRow, h('div', { class: 'hint', style: { padding: '0 22px 14px' } }, status));
    if (!i.paired || this.adding || i.pairing) box.append(form);
    else box.append(field(T('連接其他電腦'), T('可以連好幾台電腦。'),
      h('div', { style: { display: 'flex', gap: '8px' } },
        h('button', { class: 'btn small ghost', html: icon('plus') + T('新增'), onclick: () => { this.adding = true; this.drawSettings(); } }),
        h('button', { class: 'btn small ghost', html: icon('refresh') + T('重新整理'), onclick: async () => { this.update(await Host.call('remoteLib.refresh')); } }))));
    if (i.error) err(i.error);
    if (!i.paired) return;

    box.append(field(T('顯示遠端的音樂庫'), T('曲庫改成顯示另一台電腦的歌。'),
      sw(i.active, v => this.setActive(v))));
    box.append(field(T('播放音質'), T('原始檔音質最好，省流量適合手機網路。'),
      select([['orig', T('原始檔')], ['320', T('省流量 · 320 kbps')], ['192', T('更省 · 192 kbps')]], i.quality, async v => this.update(await Host.call('remoteLib.set', { quality: v })))));
    // edits of that computer's albums made here: kept there too (on), or only on this computer (off)
    const syncSw = (key, then) => sw(uiPref(key, '1') !== '0', v => { setUiPref(key, v ? '1' : '0'); then && then(); });
    box.append(field(T('封面與裁切同步回那台電腦'), T('在這台更換封面、選正方形／全圖時，也存到歌曲所在的電腦。關閉時只在這台顯示。'),
      syncSw('rlSyncArt', refreshRemoteArt)));
    box.append(field(T('我的最愛同步回那台電腦'), T('在這台加入或移除最愛時，歌曲所在的電腦也跟著改。'), syncSw('rlSyncFav')));
    const noCache = +i.cacheGB === 0;
    box.append(field(T('暫存空間'), noCache ? T('聽完不留在這台電腦。')
        : T`聽過的歌先存著，再聽更快。目前使用 ${gb(i.cacheBytes)}。`,
      h('div', { style: { display: 'flex', gap: '8px' } },
        select([[0, T('不暫存（完全串流）')], [2, '2 GB'], [5, '5 GB'], [10, '10 GB'], [20, '20 GB'], [50, '50 GB']], i.cacheGB, async v => this.update(await Host.call('remoteLib.set', { cacheGB: +v }))),
        noCache && !i.cacheBytes ? null : h('button', { class: 'btn small ghost', onclick: async () => { this.update(await Host.call('remoteLib.clearCache')); toast(T('已清除暫存')); } }, T('清除')))));
    if (i.offlineDir) box.append(field(T('離線下載位置'), i.moving ? T('正在把已下載的專輯搬到新的資料夾…')
        : T`下載的專輯放在「${i.offlineDir}」。`,
      h('div', { style: { display: 'flex', gap: '8px' } },
        h('button', { class: 'btn small ghost', onclick: () => Host.call('remoteLib.openOffline') }, T('打開')),
        i.offlineCustom ? h('button', { class: 'btn small ghost', onclick: async () => { this.update(await Host.call('remoteLib.offlineDir', { reset: true })); } }, T('預設')) : null,
        h('button', { class: 'btn small', disabled: i.moving || null, onclick: async () => { this.update(await Host.call('remoteLib.offlineDir')); } }, T('更改…')))));
    // 離線下載: a header that folds the album list (closed unless opened before, remembered in ui pref offlineOpen).
    // 保留 takes an album off the list (ui pref offlineKept, ids one per line); it stays downloaded, and the kept ones
    // can be shown again at the list's end to undo it.
    const dl = i.downloading;
    const kept = new Set(String(uiPref('offlineKept', '')).split('\n').filter(Boolean));
    const isKept = a => kept.has(String(a.id));
    const rest = i.offline.filter(a => !isKept(a)), keptAl = i.offline.filter(isKept);
    let open = uiPref('offlineOpen', '') === '1';
    const head = field(T('離線下載'), dl ? T`正在下載「${dl.title}」（${dl.done + 1} / ${dl.total}）`
        : i.offline.length ? T`${i.offline.length} 張專輯 · ${gb(i.offlineBytes)}，沒有網路也能聽。` : T('在專輯上按右鍵選「下載到這台電腦」，沒網路也能聽。'),
      i.offline.length ? h('button', { class: 'icon-btn rl-chev', 'aria-expanded': String(open), title: open ? T('收合') : T('展開'), html: icon('down') }) : null);
    box.append(head);
    if (!i.offline.length) return;
    const keep = (a, on) => {
      if (on) kept.add(String(a.id)); else kept.delete(String(a.id));
      setUiPref('offlineKept', [...kept].join('\n'));
      if (on) toast(T`已保留「${a.title}」，不再列在這裡`);
      this.drawSettings();
    };
    const row = a => h('div', { class: 'folder' }, h('span', { html: icon('album') }),
      h('span', { class: 'p', title: a.title }, `${a.title} · ${a.artist}`, h('small', { class: 'muted', style: { marginLeft: '8px' } }, a.have < a.count ? T`${a.have} / ${a.count} 首 · ${gb(a.bytes)}` : gb(a.bytes))),
      isKept(a) ? h('button', { class: 'btn small ghost', onclick: () => keep(a, false) }, T('取消保留'))
        : h('button', { class: 'btn small ghost', title: T('留在這台電腦，不再列在這個清單'), onclick: () => keep(a, true) }, T('保留')),
      isKept(a) ? null : h('button', { class: 'icon-btn', title: T('移除離線下載'), html: icon('trash'), onclick: async () => { this.update(await Host.call('remoteLib.removeOffline', { id: a.id })); } }));
    const inner = h('div', null, ...rest.map(row));
    if (keptAl.length) {
      inner.append(h('div', { class: 'folder rl-kept' }, h('span', { class: 'p muted' }, T`另有 ${keptAl.length} 張已保留，不列在這裡`),
        h('button', { class: 'btn small ghost', onclick: () => { this.showKept = !this.showKept; this.drawSettings(); } }, this.showKept ? T('隱藏') : T('顯示'))));
      if (this.showKept) inner.append(...keptAl.map(row));
    }
    const fold = h('div', { class: 'rl-dl-fold' + (open ? ' open' : '') }, inner);
    box.append(fold);
    head.classList.add('rl-dl-head');
    if (open) head.classList.add('open');
    head.onclick = () => {
      open = !open;
      head.classList.toggle('open', open);
      fold.classList.toggle('open', open);
      const b = head.querySelector('.rl-chev');
      b.setAttribute('aria-expanded', String(open));
      b.title = open ? T('收合') : T('展開');
      setUiPref('offlineOpen', open ? '1' : '');
    };
  },
};

document.head.append(h('style', null, `
.rl-src { display: flex; margin: 0 10px 6px; }
.rl-src button { flex: 1; height: 26px; font-size: 12px; padding: 0 6px; }
.rl-only { display: flex; align-items: center; gap: 4px; margin: -2px 12px 6px; font-size: 11.5px; color: var(--text-3); }
.rl-only span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rl-only button { width: 18px; height: 18px; display: grid; place-items: center; color: var(--text-3); border-radius: 50%; }
.rl-only button:hover { color: var(--text-hi); background: var(--surface-2); }
.rl-only .i { width: 12px; height: 12px; }
.rl-src button { position: relative; }
/* the remote computer can't be reached: a small status light at the button's right edge, so the label stays centred */
.rl-src button.off::after { content: ''; position: absolute; top: 50%; right: 8px; width: 5px; height: 5px; margin-top: -2.5px; border-radius: 50%; background: #f0a63a; box-shadow: 0 0 0 2px rgba(240,166,58,.22); pointer-events: none; }
@media (max-width: 1180px) { .rl-src, .rl-only { display: none; } }
/* 設定 → 曲庫 → 離線下載: the header folds the album list */
.rl-dl-head { cursor: pointer; user-select: none; }
.rl-dl-head:hover .lbl b { color: var(--text-hi, var(--text)); }
.rl-chev .i { transition: transform .32s var(--ease, ease); }
.rl-dl-head.open .rl-chev .i { transform: rotate(180deg); }
.rl-dl-fold { display: grid; grid-template-rows: 0fr; transition: grid-template-rows .32s var(--ease, ease); }
.rl-dl-fold.open { grid-template-rows: 1fr; }
.rl-dl-fold > div { min-height: 0; overflow: hidden; visibility: hidden; transition: visibility 0s .32s; }
.rl-dl-fold.open > div { visibility: visible; transition-delay: 0s; }
.rl-kept .p { font-size: 12.5px; color: var(--text-3); }
@media (prefers-reduced-motion: reduce) { .rl-chev .i, .rl-dl-fold, .rl-dl-fold > div { transition: none; } }
`));

document.addEventListener('DOMContentLoaded', () => {
  // after MIKU's own start (core.js App.init: Host is ready once the page asked for 'ready')
  const go = () => (typeof App !== 'undefined' && App.settings ? RemoteLib.init() : setTimeout(go, 200));
  go();
}, { once: true });

/** 封面與裁切同步 switched: the remote albums' covers may now come from elsewhere (there / made here), so ask again. */
function refreshRemoteArt() {
  ArtVer.rl = (ArtVer.rl || 0) + 1;
  document.querySelectorAll('[data-art^="a:"]').forEach(box => {
    const id = box.dataset.art.slice(2);
    if (isRemoteId(id)) fillArt(box, 'a', id, +box.dataset.size, box.dataset.label, { swap: true });
  });
  const t = App.track();
  if (t && isRemoteId(t.albumId)) App.refreshNowArt('a', t.albumId);
}
