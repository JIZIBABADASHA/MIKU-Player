'use strict';
/* ═════════════════════════════ settings ═════════════════════════════ */
const Settings = {
  async set(patch) {
    Object.assign(App.settings, patch);
    const s = await Host.call('settings', patch);
    if (s) App.settings = Object.assign(App.settings, s);
    if (typeof Outputs !== 'undefined') Outputs.label();   // (a const: not on window)
  },

  /** The tabs' band shows only while they are stuck under the top bar (watched on the page's scroll, set up once). */
  watchBar() {
    const content = $('#content');
    const check = () => {
      const bar = document.querySelector('.set-bar');
      if (!bar) return;
      const stuck = content.scrollTop > 0 && bar.getBoundingClientRect().top - content.getBoundingClientRect().top <= 64.5;
      bar.classList.toggle('on', stuck);
    };
    if (!this.barWatched) { this.barWatched = true; content.addEventListener('scroll', check, { passive: true }); }
    requestAnimationFrame(check);
  },

  /** Settings page in tabs: 音訊 / 曲庫 / 外觀 / 快捷鍵 / 其他 (#/settings/<tab>; the last one is remembered). */
  render(view, tab) {
    const tabs = [['audio', T('音訊')], ['library', T('曲庫')], ['look', T('外觀')], ['keys', T('快捷鍵')], ['other', T('其他')]];
    if (!tabs.some(t => t[0] === tab)) tab = tabs.some(t => t[0] === uiPref('settingsTab')) ? uiPref('settingsTab') : 'audio';
    if (uiPref('settingsTab') !== tab) setUiPref('settingsTab', tab);
    view.append(pageHead(T('設定')));
    const bar = h('div', { class: 'set-tabs' }, ...tabs.map(([id, label]) => h('button', {
      class: id === tab ? 'on' : '',
      onclick: () => { if (id === tab) { scrollTop($('#content')); return; } TabPill.leave(bar); history.pushState({ i: ++Router.idx }, '', '#/settings/' + id); Router.render(false, 'none'); },
    }, label)));
    // the tabs stick under the top bar; once stuck, a band as wide as the page (the top bar's own ground) sits behind them,
    // so what scrolls under them is hidden instead of showing beside them
    const band = h('div', { class: 'set-bar' }, h('i', { class: 'set-band', 'aria-hidden': 'true' }), bar);
    view.append(band);
    Settings.watchBar();
    const root = h('div', { class: 'settings' });
    view.append(root);
    TabPill.mount(bar, root);   // the highlight slides to the new tab and the page eases in from its side
    const s = App.settings;

    const field = (title, sub, ctl) => h('div', { class: 'field' }, h('div', { class: 'lbl' }, h('b', null, title), sub ? h('small', null, sub) : null), h('div', { class: 'ctl' }, ctl));
    const sw = (on, fn) => { const el = h('span', { class: 'switch' + (on ? ' on' : '') }); el.onclick = () => { const v = !el.classList.contains('on'); el.classList.toggle('on', v); fn(v); }; return el; };
    const select = (opts, val, fn) => { const el = h('select', { class: 'sel' }, ...opts.map(([v, l]) => h('option', { value: v, selected: String(v) === String(val) }, l))); el.onchange = () => fn(el.value); return el; };
    const section = (title, hint) => { const el = h('div', { class: 'sect' }, title ? h('h2', null, title) : null, hint ? h('div', { class: 'hint' }, hint) : null); root.append(el); return el; };
    // the playback core chosen, and its capabilities (MIKU's own or a module's: main/extensions.js)
    const cores = App.cores || [{ id: 'miku', name: 'FFmpeg' }], core = cores.find(c => c.id === (s.audioCore || 'miku')) || cores[0];
    // settings blocks of extension modules at a place in the page (MikuExt.addSettings); a module may hide one of
    // MIKU's own fields that its settings replace
    const hidden = new Set();
    const ext = (place, host) => {
      for (const fn of (typeof MikuExt !== 'undefined' && MikuExt.settings[place]) || []) {
        try { fn(host, { section, field, sw, select, core, hide: id => hidden.add(id) }); } catch (e) { console.error('[ext] settings', e); }
      }
    };

    if (tab === 'audio') {
      /* ── audio output (macOS) ── */
      const exclusive = s.outputMode === 'coreaudio-exclusive';
      const out = section(T('音訊輸出'), T('選「獨佔」可以原音輸出。'));
      out.append(field(T('輸出模式'), exclusive
          ? T('MIKU 單獨使用 DAC，自動切換取樣率。')
          : T('可以和其他 App 的聲音一起播放。'),
        select([['coreaudio', T('Core Audio 共享')], ['coreaudio-exclusive', T('Core Audio 獨佔')]], s.outputMode, async v => {
          await this.set({ outputMode: v }); await Outputs.refresh(); Router.render(false, 'none');
        })));
      // a core that always plays at the track's (or its upsampler's) rate has no such switch
      if (core.autoSampleRate !== false) out.append(field(T('自動匹配取樣率'), exclusive
          ? T('每首歌自動切換到原本的取樣率。')
          : T('每首歌自動切換取樣率，其他 App 也會跟著改變。'),
        sw(s.autoSampleRate !== false, v => this.set({ autoSampleRate: v }))));
      out.append(field('Bit-perfect', T('一鍵關掉所有音效，原音輸出。播放前請先調低 DAC 音量。'),
        h('button', { class: 'btn small bp-apply', html: T('套用 Bit-perfect 設定'), onclick: async () => {
          await Host.call('stop');
          await this.set({ outputMode: 'coreaudio-exclusive',
            autoSampleRate: true, volumeMode: 'fixed', muted: false, replayGain: 'off', dsp: { ...App.settings.dsp, enabled: false } });
          // a playback core from a module has processing of its own (Daphne: its upsampler): it turns that off itself
          if (core.id !== 'miku') { try { await Host.call(`ext.${core.id}.bitPerfect`); } catch (e) { console.error('[ext] bitPerfect', e); } }
          await Outputs.refresh(); Router.render(false, 'none'); toast(T('已套用 Bit-perfect 設定；請用 DAC 調整音量'));
        } })));
      if (!App.ffmpeg) out.append(h('div', { class: 'warn' }, T('找不到 FFmpeg：DSD、APE、AIFF、WavPack 等格式將無法播放、曲庫也無法讀取標籤。請重新安裝 MIKU，或用 Homebrew 安裝：brew install ffmpeg')));
      const devHost = h('div');
      out.append(devHost);
      const fillDevices = async () => {
        devHost.textContent = '';
        devHost.append(field(T('輸出裝置'), T('讀取中…'), h('div', { class: 'sk', style: { width: '260px', height: '36px' } })));
        const d = await Host.call('devices');
        devHost.textContent = '';
        if (!d) return;
        const opts = d.devices.map(x => [x.id, x.name + (x.isDefault ? T('（系統預設）') : '')]);
        const cur = App.settings.deviceId || (d.devices.find(x => x.isDefault) || {}).id;
        const capsTxt = h('small', null, d.caps ? d.caps.summary : '');
        devHost.append(h('div', { class: 'field' }, h('div', { class: 'lbl' }, h('b', null, T('輸出裝置')), capsTxt),
          h('div', { class: 'ctl' },
            select(opts, cur, async v => { await this.set({ deviceId: v }); redrawDevices(); }),
            h('button', { class: 'icon-btn', title: T('重新整理裝置清單'), html: icon('refresh'), onclick: async () => { await Host.call('probe', { id: cur }); redrawDevices(); toast(T('已重新偵測裝置')); } }))));
        if (!d.nativeAvailable) devHost.append(h('div', { class: 'warn' }, T('缺少原生音訊元件，請安裝新版 MIKU 才能使用獨佔與自動匹配。')));
        if (!exclusive && s.autoSampleRate === false) devHost.append(field(T('取樣率設定'), T('打開「音訊 MIDI 設定」可以調整 DAC 的輸出格式。'), h('button', { class: 'btn small ghost', onclick: () => Host.call('openAudioMidi') }, T('打開音訊 MIDI 設定'))));
        this.caps = d.caps;
      };
      // a DAC connected or removed while this page is open (outputs.js listens for the host's devicesChanged)
      // the device list is read again (also each time the page is drawn again after a setting is saved): it keeps the
      // height it had (or had last time) while it loads, so the settings below it don't jump up and back
      const redrawDevices = async () => {
        devHost.style.minHeight = (devHost.offsetHeight || Settings._devH || 0) + 'px';
        try { await fillDevices(); } finally { devHost.style.minHeight = ''; if (devHost.isConnected && devHost.offsetHeight) Settings._devH = devHost.offsetHeight; }
      };
      this.redrawDevices = () => { if (devHost.isConnected) redrawDevices(); else this.redrawDevices = null; };
      redrawDevices();
      // 播放方案: MIKU's own core (FFmpeg) or a module's; shown when there is a choice
      if (cores.length > 1) {
        const coreSel = select(cores.map(c => [c.id, c.name]), core.id, async v => { await this.set({ audioCore: v }); await Outputs.refresh(); Router.render(false, 'none'); });
        for (const opt of coreSel.options) if (MikuExt.labels['core:' + opt.value]) opt.dataset.label = 'core:' + opt.value;   // a module's own label
        out.append(field(T('播放方案'), T('切換時會從目前位置繼續播放。'), coreSel));
        // the chosen core's own settings (a module's), right under it
        ext('core', out);
      }
      /* DSD */
      const dsdSect = section('DSD');
      // DSD 播放方式 / DAC 最高 DSD: for a core that can send DSD as DSD (DoP; the Mac has no native DSD)
      if (core.dsdModes) {
        const pcm = T('轉成 PCM 播放，可以調音量和音效');
        const opts = exclusive ? [['dop', 'DoP', T('用 DoP 送出 DSD，DAC 需要支援（限獨佔模式）')], ['pcm', 'PCM', pcm]]
          : [['pcm', 'PCM', T('共享模式會轉成 PCM 播放；要用 DoP 請改用獨佔')]];
        const value = exclusive && s.dsdMode === 'dop' ? 'dop' : 'pcm';
        dsdSect.append(field(T('DSD 播放方式'), (opts.find(o => o[0] === value) || opts[0])[2],
          select(opts.map(o => [o[0], o[1]]), value, async v => { await this.set({ dsdMode: v }); Router.render(false, 'none'); })));
        if (core.maxDsd) dsdSect.append(field(T('DAC 最高 DSD 取樣倍率'), T('超過的會轉成 PCM 播放。請照 DAC 的規格設定。'),
          select([[0, T('不限制')], [64, 'DSD64'], [128, 'DSD128'], [256, 'DSD256'], [512, 'DSD512']], [64, 128, 256, 512].includes(s.maxDsd) ? s.maxDsd : 0, v => this.set({ maxDsd: +v }))));
      }
      if (core.dsdPcmRate !== false) dsdSect.append(field(T('DSD 轉 PCM 取樣率'), T('DSD 轉成 PCM 時用的取樣率。'), select([[88200, '88.2 kHz'], [176400, '176.4 kHz'], [352800, '352.8 kHz']], s.dsdPcmRate, v => this.set({ dsdPcmRate: +v }))));
      ext('dsd', dsdSect);   // the chosen core's own DSD settings (a module's)
      if (!dsdSect.querySelector('.field')) dsdSect.style.display = 'none';
      /* 音量 */
      const vol = section(T('音量'));
      vol.append(field(T('音量控制方式'), T('要用 MIKU 還是 DAC 來調音量。'),
        select([['digital', T('數位音量')], ['fixed', T('固定 0 dB')]], s.volumeMode === 'hardware' ? 'digital' : s.volumeMode, v => this.set({ volumeMode: v }))));
      // with a module that measures loudness: "track" / "album" use its measurements first, and "source" levels only its channels
      const lm = App.loudness;
      const rgOpts = [['off', T('關閉', 'off')], ['track', T('依曲目')], ['album', T('依專輯')]];
      if (lm) rgOpts.push(['source', T`在播放 ${lm} 時開啟`]);
      const rgSel = select(rgOpts, s.replayGain === 'source' && !lm ? 'off' : s.replayGain, v => { this.set({ replayGain: v }); noInfoSel.disabled = v === 'off'; });
      vol.append(field('ReplayGain', T('讓每首歌一樣大聲。'), [rgSel]));
      // foobar2000's "without RG info" preamp: tracks with no ReplayGain tag (and no measurement) are lowered by this, so
      // they are not louder than the levelled ones. 0 dB (the default) leaves them as they are; it only lowers
      const noInfo = Math.max(-15, Math.min(0, Math.round(Number(s.replayGainNoInfoPreamp) || 0)));
      const noInfoOpts = [];
      for (let d = 0; d >= -15; d--) noInfoOpts.push([d, d === 0 ? T('0 dB（不調整）') : `${d} dB`]);
      const noInfoSel = select(noInfoOpts, noInfo, v => this.set({ replayGainNoInfoPreamp: Number(v) }));
      noInfoSel.disabled = rgSel.value === 'off';
      vol.append(field(T('沒有 ReplayGain 資訊的歌曲'), T('沒有 ReplayGain 標籤的歌曲要降低多少，才不會比其他歌大聲。'), noInfoSel));
      /* 播放 */
      const play = section(T('播放'));
      play.append(field(T('無縫播放'), T('曲子之間不留空白。'), sw(s.gapless, v => this.set({ gapless: v }))));
      // a module that chooses what comes next (IQueueContinuation) is turned on in its own settings ("similar"): the
      // choice here is greyed out meanwhile, showing the one that comes back when the module's is turned off
      const byModule = s.autoContinue === 'similar' && !!App.continuation;
      const contSel = select([['off', T('停止播放')], ['albums', T('隨機播放其他專輯')], ['tracks', T('隨機播放其他歌曲')]],
        byModule ? uiPref('autoContinuePrev', 'off') : s.autoContinue === 'similar' ? 'tracks' : s.autoContinue || 'off', v => this.set({ autoContinue: v }));
      contSel.disabled = byModule;
      let mark = null;
      if (byModule && MikuExt.labels.continue) try { mark = MikuExt.labels.continue(); } catch (e) { console.error('[ext] continueMark', e); }
      play.append(field(T('佇列播完後'), byModule ? h('span', { class: 'ext-cont' }, mark, T`${App.continuation} 已開啟`) : T('播完後要停下，還是隨機接著播。'),
        contSel));
      /* 進階 DSP: De-Asspy, part of MIKU. Off (the default): not loaded at all, nothing of it runs. Switching loads it or
       * leaves it out of the chain, and the page is loaded again so its cards come or go. (Windows: windows/wwwroot/settings.js) */
      const dspSect = section('DSP');
      dspSect.append(field(T('進階 DSP'), T('分聲道 EQ、線性相位、IR 摺積、虛擬喇叭、多頻段壓縮，還有 EQ 的「進階」模式。關閉時完全不載入，不佔任何資源。'),
        sw(!!s.advancedDsp, async v => { await this.set({ advancedDsp: v }); location.reload(); })));
    }

    if (tab === 'library') {
      /* ── library ── */
      const lib = section(T('曲庫'), T`${Lib.albums.length} 張專輯 · ${Lib.tracks.length} 首曲目`);
      const folderBox = h('div');
      const drawFolders = () => {
        folderBox.textContent = '';
        (App.settings.folders || []).forEach(p => folderBox.append(h('div', { class: 'folder' }, h('span', { html: icon('folder') }), h('span', { class: 'p', title: p }, p),
          h('button', { class: 'icon-btn', title: T('移除'), html: icon('trash'), onclick: async () => { App.settings.folders = await Host.call('folder.remove', { path: p }); drawFolders(); } }))));
      };
      drawFolders();
      lib.append(folderBox, h('div', { class: 'field' }, h('div', { class: 'lbl' }),
        h('div', { class: 'ctl' },
          h('button', { class: 'btn small', html: icon('plus') + T('加入資料夾'), onclick: async () => { const f = await Host.call('folder.add'); if (f) { App.settings.folders = f; drawFolders(); } } }),
          h('button', { class: 'btn small', html: icon('refresh') + T('重新掃描'), onclick: () => { Host.call('rescan'); toast(T('開始掃描曲庫')); } }),
          h('button', { class: 'btn small ghost', onclick: () => { Host.call('rescan', { full: true }); toast(T('開始完整掃描（重新讀取所有標籤）')); } }, T('完整重掃')))));
      lib.append(field(T('自動偵測新歌曲'), T('資料夾裡的歌有變動時自動更新。'), sw(s.watchFolders !== false, v => this.set({ watchFolders: v }))));

      /* ── the Windows PC's library (remote-lib.js) ── */
      if (typeof RemoteLib !== 'undefined') RemoteLib.section(section, field, sw, select);

      /* ── online ── */
      const on = section(T('線上服務'), T('只傳送曲名等資訊，不會上傳音樂。'));
      on.append(field(T('自動補上專輯封面'), T('幫沒有封面的專輯找封面。'), sw(s.onlineArt, v => this.set({ onlineArt: v }))));
      on.append(field(T('演出者照片'), T('顯示演出者的照片。'), sw(s.artistImages, v => this.set({ artistImages: v }))));
      on.append(field(T('線上歌詞'), T('沒有歌詞時從網路上找。'), sw(s.onlineLyrics, v => this.set({ onlineLyrics: v }))));
      on.append(field(T('歌詞翻譯'), T('日文或英文歌曲顯示中文翻譯（如果有）。'), sw(s.lyricsTranslation, v => this.set({ lyricsTranslation: v }))));
      const jobTxt = h('small', null, T('一次搜尋所有缺少封面的專輯。'));
      // (still running from before: the sidebar card, jobs.js)
      let running = !!(typeof Jobs !== 'undefined' && Jobs.batch.artJob);
      const jobBtn = h('button', { class: 'btn small', html: running ? T('停止') : icon('image') + T('開始搜尋') });
      if (running) jobTxt.textContent = Jobs.batch.artJob.text;
      jobBtn.onclick = () => {
        if (running) { Host.call('art.cancel'); return; }
        running = true; jobBtn.innerHTML = T('停止'); Host.call('art.fetchMissing');
      };
      Host.on('artJob', p => {
        if (!jobTxt.isConnected) return;
        if (p.done < 0) { running = false; jobBtn.innerHTML = icon('image') + T('開始搜尋'); jobTxt.textContent = T('搜尋完成。'); return; }
        jobTxt.textContent = T`已檢查 ${p.done} / ${p.total} 張，找到 ${p.found} 張封面`;
      });
      on.append(field(T('補齊所有缺少的封面'), jobTxt, jobBtn));
      const lyTxt = h('small', null, T('一次幫所有歌曲找歌詞。'));
      let lyRunning = !!(typeof Jobs !== 'undefined' && Jobs.batch.lyricsJob);
      const lyBtn = h('button', { class: 'btn small', html: lyRunning ? T('停止') : icon('search') + T('開始搜尋') });
      if (lyRunning) lyTxt.textContent = Jobs.batch.lyricsJob.text;
      lyBtn.onclick = () => {
        if (lyRunning) { Host.call('lyrics.cancel'); return; }
        if (!App.settings.onlineLyrics) { toast(T('請先開啟「線上歌詞」')); return; }
        lyRunning = true; lyBtn.innerHTML = T('停止'); lyTxt.textContent = T('準備中…'); Host.call('lyrics.fetchAll');
      };
      Host.on('lyricsJob', p => {
        if (!lyTxt.isConnected) return;
        if (p.done < 0) { lyRunning = false; lyBtn.innerHTML = icon('search') + T('開始搜尋'); lyTxt.textContent += T('（已結束）'); return; }
        lyTxt.textContent = T`已檢查 ${p.done} / ${p.total} 首，${p.found} 首有歌詞`;
      });
      on.append(field(T('搜尋所有歌詞'), lyTxt, lyBtn));
    }

    if (tab === 'look') {
      /* ── appearance: theme first, then text size, then the lightweight-page switches (effects.js) ── */
      if (typeof Theme !== 'undefined') Theme.section(root);
      if (typeof FontScale !== 'undefined') FontScale.section(section, field);
      PageEffects.section(section, field);
    }

    if (tab === 'keys') Keys.renderSettings(section, field);

    if (tab === 'other') {
      /* ── interface language ── */
      const lg = section(T('語言'));
      lg.append(field(T('介面語言'), T('切換後會重新載入畫面。'), select(I18N.LANGS, I18N.lang, v => I18N.set(v))));

      /* ── MIKU's updates and extension modules (updates.js) ── */
      Updates.section(section, field, sw);

      /* ── phone remote ── */
      const rm = section(T('手機遙控'), T('手機連同一個 Wi-Fi，就能用瀏覽器選歌、控制播放。'));
      const rmBox = h('div');
      rm.append(field(T('啟用手機遙控'), T('關閉後手機就無法連線。'), sw(s.remoteEnabled !== false, async v => { await this.set({ remoteEnabled: v }); setTimeout(drawRemote, 300); })));
      rm.append(field(T('連接埠'), T('通常不用改。'), (() => {
        const inp = h('input', { class: 'sel', type: 'number', min: 1024, max: 65535, value: s.remotePort || 8765, style: { width: '110px' } });
        inp.onchange = async () => { const v = Math.max(1024, Math.min(65535, +inp.value || 8765)); inp.value = v; await this.set({ remotePort: v }); setTimeout(drawRemote, 300); };
        return inp;
      })()));
      rm.append(rmBox);
      const drawRemote = async () => {
        const r = await Host.call('remote.info');
        rmBox.textContent = '';
        if (!r) return;
        if (r.enabled && !r.running) rmBox.append(h('div', { class: 'warn' }, T('遙控伺服器沒有啟動：') + (T.msg(r.error) || T('未知錯誤'))));
        if (r.running) {
          // QR code for the selected address (several when the PC has more than one network)
          const qrBox = h('div', { style: { background: '#fff', borderRadius: '12px', padding: '6px', lineHeight: '0', flex: 'none' } });
          const urlList = h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '6px' } });
          const pick = u => {
            try { qrBox.innerHTML = QR.svg(u, 168); } catch (e) { qrBox.textContent = ''; }
            urlList.querySelectorAll('button').forEach(b => b.style.opacity = b.dataset.u === u ? '1' : '.5');
          };
          // Tailscale gives each device a 100.64.0.0/10 address: the one to use away from home
          const isTs = u => /^http:\/\/100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(u);
          r.urls.forEach(u => urlList.append(h('button', { 'data-u': u, style: { fontSize: '16px', fontWeight: '700', letterSpacing: '.02em', userSelect: 'text', cursor: 'pointer' }, onclick: () => pick(u) }, u, isTs(u) ? h('small', { class: 'muted', style: { fontWeight: '400', marginLeft: '6px' } }, T('Tailscale・外出用')) : null)));
          if (r.urls.length > 1) urlList.append(h('small', { class: 'muted' }, T('有多個網址時，點一下切換 QR code')));
          rmBox.append(h('div', { class: 'field' }, h('div', { class: 'lbl' }, h('b', null, T('用手機掃描 QR code')),
            h('small', null, T('用手機相機掃描就能開啟。macOS 詢問時請按允許。'))),
            r.urls.length
              ? h('div', { class: 'ctl', style: { alignItems: 'center', gap: '18px' } }, urlList, qrBox)
              : h('div', { class: 'ctl' }, h('span', { class: 'muted' }, T('找不到區域網路位址，請確認已連上 Wi-Fi 或有線網路。')))));
          if (r.urls.length) pick(r.urls[0]);
          const ts = r.urls.filter(isTs);
          rmBox.append(field(T('在外面也能聽'), ts.length
            ? T`已連上 Tailscale。手機登入同一個帳號後，在外面打開 ${ts[0]} 就能聽。`
            : T('電腦和手機都裝 Tailscale（免費），在外面也能聽。'),
            h('button', { class: 'btn small ghost', onclick: () => Host.call('openUrl', { url: 'https://tailscale.com/download' }) }, T('下載 Tailscale'))));
          if (r.code) rmBox.append(field(T('目前的配對碼'), T('手機上輸入這組數字完成配對（3 分鐘內有效）。'), h('b', { style: { fontSize: '22px', letterSpacing: '.2em' } }, r.code)));
        }
        if (r.devices.length) {
          r.devices.forEach(d => rmBox.append(h('div', { class: 'folder' }, h('span', { html: icon('headphones') }),
            h('span', { class: 'p' }, T`${d.name} · 最後連線 ${new Date(d.lastSeen).toLocaleString()}${d.lastIp ? ' · ' + d.lastIp : ''}`),
            h('button', { class: 'icon-btn', title: T('取消配對'), html: icon('trash'), onclick: async () => { await Host.call('remote.revoke', { id: d.id }); drawRemote(); } }))));
        } else if (r.running) rmBox.append(h('div', { class: 'hint', style: { padding: '0 22px 14px' } }, T('還沒有配對的裝置。')));
      };
      drawRemote();
      Host.on('remoteChanged', () => { if (rmBox.isConnected) drawRemote(); });
      Host.on('remotePair', () => { if (rmBox.isConnected) drawRemote(); });

      /* ── about ── */
      const ab = section(T('關於'));
      ab.append(field('MIKU', T`macOS 版 ${App.version || '1.0'} · FFmpeg ${App.ffmpeg ? T('已就緒') : T('未找到')}`, h('button', { class: 'btn small ghost', onclick: () => Host.call('devtools') }, T('開發者工具'))));
      ext('about', ab);   // modules' rows (a playback core's version …)
      ab.append(field(T('快捷鍵'), Keys.summary(T('空白鍵 播放/暫停 · ←/→ 快轉 5 秒 · ⌘↑/↓ 音量 · L 歌詞 · Q 佇列 · D DSP · M 靜音 · ⌘F 搜尋 · ⌘[ / ⌘] 上一頁 / 下一頁 · ⌃⌘F 全螢幕'),
        ['playPause', 'seekFwd', 'seekBack', 'volUp', 'volDown', 'nowPlaying', 'queue', 'dsp', 'mute', 'search', 'back', 'forward', 'fullscreen']), null));
    }

    ext(tab, root);   // blocks added by extension modules at the end of the tab (MikuExt.addSettings)
  },
};
