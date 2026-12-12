'use strict';
/* Shared Windows / Mac appearance preferences. Audio settings are independent. */
const PageEffects = {
  kinds: ['signal', 'card', 'album', 'page', 'ambient', 'vinyl', 'blur', 'scroll',
    'gold-coins', 'gold-shine', 'gold-rays', 'gold-bars', 'neon-rain', 'poster-film', 'poster-rays', 'terminal-crt', 'terminal-scan',
    'sakura-sway', 'glass-orbs'],
  /* Options that belong to one theme: shown in the settings only while that theme is on (effects.css), remembered like
     the rest, and on by default the first time 輕量化 is turned on. Each one names what it stops in that theme. */
  themeKinds: {
    vinyl: 'vinyl', 'gold-coins': 'gold', 'gold-shine': 'gold', 'gold-rays': 'gold', 'gold-bars': 'gold', 'neon-rain': 'neon',
    'poster-film': 'poster', 'poster-rays': 'poster', 'terminal-crt': 'terminal', 'terminal-scan': 'terminal',
    'sakura-sway': 'sakura', 'glass-orbs': 'glass',
  },
  /* Each theme's own list of the shared options too (measured with the UI sweep's mock host, 2026-11-28): a shared option that
     stops nothing in a theme is left out of its list (動態背景: now playing's background lies still in every theme since
     its turning layer was taken out, so it is listed only where it stops something else), and one that stops
     something else there says what. A switch left out keeps its value, so nothing changes when it is
     hidden. Theme ids as in themes.js. */
  themeShared: {
    flat: { hide: ['ambient'] }, flat2: { hide: ['ambient'] }, luka: { hide: ['ambient'] }, sakura: { hide: ['ambient'] },
    gold: { hide: ['ambient'] }, neon: { hide: ['ambient'] }, vinyl: { hide: ['ambient'] }, wood: { hide: ['ambient'] }, miku: { hide: ['ambient'] },
    washi: { hide: ['ambient'], hints: { blur: '移除播放列的毛玻璃（和紙主題捲動時最耗資源的部分）與播放頁的模糊封面背景，改用較簡單的背景。' } },
    glass: { hide: ['ambient'], hints: { blur: '移除側欄、播放列、面板與選單的毛玻璃（玻璃主題最耗資源的部分）和背景的模糊封面，改用不透明的底色。' } },
    pop: { hints: { ambient: '播放頁歌詞間奏的圓點不再跳動。' } },
    poster: { hints: { ambient: '按鈕滑過時不再晃動，也拿掉播放鍵後方的動畫。' } },
    terminal: { hints: { ambient: '歌詞整行直接出現，不再一個字一個字打出來。' } },
  },
  prefs: {}, active: new Map(), cacheKey: 'miku.pageEffects',
  get enabled() { return this.prefs.lightweight === '1'; },
  /** Mac app: scrolling is left to macOS (trackpad momentum, its own wheel behaviour), so nothing is ever eased on top. */
  get nativeScroll() { return !!window.mikuHost; },
  reduced(kind) { return (kind === 'scroll' && this.nativeScroll) || (this.enabled && this.prefs['lite_' + kind] !== '0'); },
  /** Drawn without a GPU (turned off, or a software renderer): asked once, with a WebGL context let go at once. */
  softGpu() {
    if (this._softGpu == null) {
      this._softGpu = false;
      try {
        const gl = document.createElement('canvas').getContext('webgl');
        if (!gl) this._softGpu = true;
        else {
          const ext = gl.getExtension('WEBGL_debug_renderer_info'), name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
          this._softGpu = /swiftshader|llvmpipe|software|basic render/i.test(name);
          const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
        }
      } catch { }
    }
    return this._softGpu;
  },

  boot() {
    try { this.prefs = JSON.parse(localStorage.getItem(this.cacheKey) || '{}') || {}; } catch { this.prefs = {}; }
    this.apply();
  },
  sync() {
    const ui = App.settings.ui || {};
    this.prefs = { lightweight: ui.lightweight === '1' ? '1' : '0' };
    for (const kind of this.kinds) this.prefs['lite_' + kind] = ui['lite_' + kind] === '0' ? '0' : '1';
    this.apply();
    if (!this.hinted) { this.hinted = true; this.suggest(ui); }
  },
  /** A slow computer: once, 20 seconds after the start, the frame rate is measured; when the page can't keep up
   *  (under about 30 frames a second, many frames over 50 ms) or the machine has two cores or fewer, a note offers
   *  輕量化. Only while the switch has never been touched, and only once ever (lite_hint). Nothing changes by itself. */
  suggest(ui) {
    if (ui.lightweight != null || ui.lite_hint === '1' || this.enabled) return;
    const offer = () => {
      if (this.enabled || (App.settings.ui || {}).lightweight != null) return;
      if (IdleFx.hidden) { setTimeout(offer, 30000); return; }   // not seen: shown once the window is back
      setUiPref('lite_hint', '1');
      const btn = h('button', { type: 'button', class: 'btn primary', style: 'display:block;margin-top:8px' }, T('開啟輕量化'));
      btn.onclick = () => { this.set('lightweight', true); toast(T('已開啟輕量化頁面，可在「設定 > 外觀」調整細項。')); };
      toast(h('span', {}, T('這台電腦顯示畫面比較吃力，開啟「輕量化頁面」可以讓 MIKU 更順暢。'), btn), { ms: 15000 });
    };
    if ((navigator.hardwareConcurrency || 8) <= 2) { setTimeout(offer, 6000); return; }
    setTimeout(() => {
      // a hidden window (Mac: the host's report, IdleFx) draws few or no frames: nothing to measure (asked again next start)
      if (IdleFx.hidden) return;
      const gaps = []; let last = 0;
      const step = t => {
        if (last) gaps.push(t - last);
        last = t;
        if (IdleFx.hidden) return;
        if (gaps.length < 90) requestAnimationFrame(step);
        else {
          const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length, slow = gaps.filter(g => g > 50).length / gaps.length;
          if (avg > 34 && slow > 0.2) offer();
        }
      };
      requestAnimationFrame(step);
    }, 20000);   // past the start (library, first pages, covers), so a busy start-up isn't taken for a slow machine
  },
  set(key, on) {
    const value = on ? '1' : '0';
    this.prefs[key] = value;
    setUiPref(key, value);
    this.apply();
  },
  apply() {
    const root = document.documentElement;
    root.classList.toggle('lightweight', this.enabled);
    for (const kind of this.kinds) {
      root.classList.toggle('lite-' + kind, this.reduced(kind));
      if (this.reduced(kind)) for (const stop of [...(this.active.get(kind) || [])]) stop();
    }
    try { localStorage.setItem(this.cacheKey, JSON.stringify(this.prefs)); } catch { }
    window.dispatchEvent(new Event('miku-effects-change'));
  },
  // A flight already in progress must finish cleanly when its switch is turned off.
  track(kind, stop) {
    if (this.reduced(kind)) { stop(); return () => {}; }
    const set = this.active.get(kind) || new Set(); this.active.set(kind, set);
    set.add(stop);
    return () => set.delete(stop);
  },

  /** The settings section on screen (section()): redrawn when the theme changes, its master switch kept in step. */
  live: null,
  watchLive() {
    if (this.liveWatched) return;
    this.liveWatched = true;
    const current = () => { const l = this.live; if (l && !l.box.isConnected) this.live = null; return this.live; };
    new MutationObserver(() => {
      const l = current(), theme = document.documentElement.dataset.theme;
      if (!l || l.theme === theme) return;
      l.theme = theme; l.render();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    addEventListener('miku-effects-change', () => { const l = current(); if (l) l.follow(); });
  },
  section(section, field) {
    const box = section(T('輕量化頁面'), T('減少動畫，讓畫面更順。不影響音質。'));
    box.classList.add('lite-settings');
    const toggle = (key, title, changed) => {
      const on = key === 'lightweight' ? this.enabled : this.prefs[key] !== '0';
      const button = h('button', { type: 'button', class: 'switch' + (on ? ' on' : ''), role: 'switch',
        'aria-label': title, 'aria-checked': String(on), 'data-effect': key });
      // Space/Enter activate this control instead of the player's global shortcuts.
      button.addEventListener('keydown', e => { if (e.key === ' ' || e.key === 'Enter') e.stopPropagation(); });
      button.onclick = () => {
        const value = button.getAttribute('aria-checked') !== 'true';
        button.classList.toggle('on', value); button.setAttribute('aria-checked', String(value));
        this.set(key, value); changed && changed();
      };
      return button;
    };
    const details = h('div', { class: 'lite-options', hidden: !this.enabled, id: 'lite-options' });
    const masterTitle = T('啟用輕量化頁面');
    const master = toggle('lightweight', masterTitle, () => {
      details.hidden = !this.enabled; master.setAttribute('aria-expanded', String(this.enabled));
    });
    master.setAttribute('aria-controls', 'lite-options'); master.setAttribute('aria-expanded', String(this.enabled));
    const masterRow = field(masterTitle, T('開啟下面的項目就能關掉該效果。'), master);
    masterRow.classList.add('lite-master');   // the master switch: a highlighted panel (effects.css)
    box.append(masterRow);
    const rows = [
      ['signal', '關閉音訊鏈路特效', '音質標示不再有動畫。'],
      ['card', '關閉資訊卡翻轉', '雙擊資訊卡不再翻面。'],
      ['album', '關閉專輯飛行效果', '封面和黑膠直接切換，不再飛來飛去。'],
      ['page', '關閉頁面與操作動畫', '換頁、按鈕和清單都不再有動畫。'],
      ['ambient', '關閉動態背景', '播放頁背景不再移動。'],
      ['vinyl', '關閉黑膠持續旋轉', '黑膠不再一直轉。'],
      ['gold-coins', '關閉金幣雨與點擊閃光', '不再下金幣，也不冒閃光。'],
      ['gold-shine', '關閉閃爍與流光', '星光和流光都停下來。'],
      ['gold-rays', '拿掉背景光芒', '拿掉背景的放射光芒。'],
      ['gold-bars', '簡化歌曲列的金條', '歌曲列改用簡單的樣式，捲動更順。'],
      ['neon-rain', '關閉霓虹雨與光軌', '雨、流光和光軌都停下來。'],
      ['poster-film', '關閉底片顆粒與晃動', '拿掉底片顆粒，背景不再晃動。'],
      ['poster-rays', '關閉放射光與指示動畫', '放射光和小手不再動。'],
      ['terminal-crt', '關閉映像管閃爍與掃描線', '螢幕不再閃爍，歌詞直接顯示。'],
      ['terminal-scan', '拿掉整頁的掃描線紋', '拿掉整頁的掃描線。'],
      ['sakura-sway', '關閉櫻花枝搖曳', '櫻花枝不再搖動。'],
      ['glass-orbs', '關閉流動光球', '背景光球不再漂移。'],
      ['blur', '關閉背景模糊與玻璃效果', '改用簡單的背景，不再模糊。'],
      ['scroll', '關閉平滑捲動', '捲動時直接跳到位置。'],
    ];
    const themeNames = { vinyl: '黑膠', gold: '暴發戶黃金', neon: '霓虹賽博', poster: '復古海報', terminal: '終端機', sakura: '櫻花', glass: '玻璃質感' };
    // The list is the current theme's own (themeShared, themeKinds): drawn again when the theme changes while it is open.
    const render = () => {
      const theme = document.documentElement.dataset.theme || '';
      const shared = this.themeShared[theme] || {}, hide = shared.hide || [], hints = shared.hints || {};
      details.textContent = '';
      for (const [kind, label, hint] of rows) {
        if (kind === 'scroll' && this.nativeScroll) continue;   // Mac: always the system's own scrolling
        if (this.themeKinds[kind] || hide.includes(kind)) continue;
        const title = T(label);
        details.append(field(title, T(hints[kind] || hint), toggle('lite_' + kind, title)));
      }
      // then the current theme's own options, under its name
      const own = rows.filter(r => this.themeKinds[r[0]] === theme);
      if (!own.length) return;
      details.append(h('div', { class: 'lite-theme-row lite-theme-head', 'data-lite-theme': theme }, T`「${T(themeNames[theme])}」主題專屬`));
      for (const [kind, label, hint] of own) {
        const title = T(label), row = field(title, T(hint), toggle('lite_' + kind, title));
        row.classList.add('lite-theme-row'); row.dataset.liteTheme = theme;
        details.append(row);
      }
    };
    render();
    // 輕量化 turned on from elsewhere while this page is open (the slow-computer note): the master switch follows
    const follow = () => {
      if ((master.getAttribute('aria-checked') === 'true') === this.enabled) return;
      master.classList.toggle('on', this.enabled); master.setAttribute('aria-checked', String(this.enabled));
      details.hidden = !this.enabled; master.setAttribute('aria-expanded', String(this.enabled));
    };
    // Only the section on screen is followed, by one observer and one listener for the whole app (made once): each
    // visit to the settings replaces the one before, so a closed page is let go. (One pair per visit, removed only when
    // it next fired, kept every visit's whole settings page alive: about 150 nodes a visit.)
    this.live = { box, theme: document.documentElement.dataset.theme, render, follow };
    this.watchLive();
    box.append(details);
  },
};
PageEffects.boot();

/* Repeating decorations (signal badge, now-playing background, theme light, EQ bars, spinning covers) cost main-thread
   time every frame (they animate box-shadow, filters, backgrounds, offset paths). They freeze while nothing plays, while
   the page can't be seen (minimized: the host hides the WebView / reports the window hidden), and inside the closed
   now-playing panel. One-shot reveals, dialogs and loading feedback are never touched. Shared by Windows and Mac. */
const IdleFx = {
  decorations: '.sig, .sigpop, .np-bg, #theme-bg, .ly-dots, .np-mini .art, .np-cover, .eq',
  /* The player bar's signal badge loops for as long as music plays, and almost all of it is painted (glows, foils, a
     turning conic gradient): drawn at the display's rate it kept ~10 % of a core busy (more on a 120–160 Hz screen).
     Its loops are slow (seconds per cycle), so they are stepped at 24 fps instead. The open card (.sigpop) stays smooth.
     Glass's three blurred light orbs (#theme-bg) drift a few pixels a second (46–64 s a cycle, under 0.2 px a step at
     24 fps), but drawn at the display's rate each frame blurred and blended three window-sized layers again: on a 120 Hz
     Mac that kept the GPU process at about 55 % of a core while music played. They share the badge's clock, so the
     two together make 24 frames a second. */
  stepped: '#bar .sig, #theme-bg', fps: 24,
  /* Loops that are stepped wherever they run, by the name of their keyframes (a pseudo-element's loop reports the
     element it hangs on: 金色's rays are body::before and #np::after). The rays turn a window-sized conic gradient
     by animating its start angle, which the compositor cannot do: every frame was a style pass, a repaint and a new
     raster of the whole window (120 a second on a 60 Hz screen with now playing open, where both layers turned, and
     the display's rate times two on a faster one). They turn once in 80 s (4.5° a second), so a step is under a fifth
     of a degree.
     終端機's block cursor (tm-cur-blink) blinks by its visibility, which the page animates, not the compositor: the
     style was worked out again on every frame for as long as lyrics were on show, for a block that changes twice a
     second. (Blinking its opacity instead moved the cursor to a layer of its own, and the line above was drawn a
     fraction of a pixel differently.) */
  steppedLoops: new Set(['gd2-rays', 'tm-cur-blink']),
  /* Stepped loops that only switch between a few looks, by the name of their keyframes, with the part of a cycle each
     look lasts (終端機's cursor: shown / hidden, step-end at half a cycle). They are set only when the look changes:
     setting the same look again was a style pass for nothing, 24 a second. */
  discrete: new Map([['tm-cur-blink', .5]]),
  /* Loops on <body> that the open now-playing page covers like the library (drawn under the page, not over it).
     Not while the bar is called back up (bar-peek): the page is cut short there, and what is behind the bar shows. */
  backdropLoops: new Set(['gd2-rays']),
  /* Loops that move for a moment in each cycle and hold still for the rest, by the name of their keyframes, with the
     part of a cycle [from, to] in which they have something to show. 金色's two sweeps of light move a gradient by
     its background position, which the page animates, not the compositor: the style was worked out and the element
     painted again on every frame (the display's rate, with now playing open or a page title on show), also for the
     nine tenths of each cycle in which the band of light is not inside the box at all. 歌詞行的掃光 gd2-sweep: 4.5 s
     a cycle, the band is inside the line from .677 to .775 of it (0.44 s); 頁面標題的掃光 gd-glint: 7 s, inside
     the title from .764 to .836 (0.5 s). Such a loop is paused outside its window (a little wider than the crossing)
     and plays inside it, on its own clock: every frame it shows is the frame it would have shown. */
  gatedLoops: new Map([['gd2-sweep', [.66, .79]], ['gd-glint', [.75, .85]]]),
  frozen: new Set(), steps: new Map(), gates: new Map(), stepTimer: 0, windowVisible: true, queued: false,
  get hidden() { return document.hidden || !this.windowVisible; },
  /** The now-playing page is open all the way: the library behind it is covered. */
  get covers() { const np = document.getElementById('np'); return !!np && np.classList.contains('on') && document.documentElement.classList.contains('np-settled'); },
  /** Batched: several triggers in one task cost one pass. */
  sync() {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => { this.queued = false; this.run(); });
  },
  run() {
    if (!document.getAnimations) return;
    const hidden = this.hidden, paused = !!document.body && document.body.classList.contains('paused');
    // The now-playing page, once it has opened all the way, covers the library behind it, and the player bar too
    // unless the bar was called back up (bar-peek): what loops there is not seen, and is not drawn (the bar's badge
    // alone cost 24 frames a second of the whole page, behind a page that hid it).
    const covered = this.covers, barGone = covered && !document.documentElement.classList.contains('bar-peek');
    const animations = new Set(document.getAnimations());
    for (const a of this.frozen) if (!animations.has(a)) this.frozen.delete(a);
    for (const a of this.steps.keys()) if (!animations.has(a)) this.steps.delete(a);
    for (const a of [...this.gates.keys()]) if (!animations.has(a)) this.ungate(a);
    for (const a of animations) {
      if (!a.effect || a.effect.getTiming().iterations !== Infinity) continue;
      const el = a.effect.target;
      if (!(el instanceof Element)) continue;
      const np = el.closest('#np');
      const idle = hidden || (paused && el.closest(this.decorations)) || (np && !np.classList.contains('on'))
        || (barGone && el.closest('#bar')) || (covered && el.closest('#main, #sidebar')) || (barGone && el === document.body && this.backdropLoops.has(a.animationName));
      if (idle) {
        const gated = this.ungate(a);
        if (this.steps.delete(a)) this.frozen.add(a);   // already paused: it just stops being stepped
        else if (a.playState === 'running') { a.pause(); this.frozen.add(a); }
        else if (gated) this.frozen.add(a);             // paused by its gate: gated again once it may run
      } else if (this.steppedLoops.has(a.animationName) || el.closest(this.stepped)) {
        if (!this.steps.has(a) && (this.frozen.delete(a) || a.playState === 'running')) {
          a.pause();
          this.steps.set(a, performance.now() - (a.currentTime || 0));   // its clock: continues where it was
        }
      } else if (this.gatedLoops.has(a.animationName)) {
        if (!this.gates.has(a) && (this.frozen.delete(a) || a.playState === 'running')) this.gate(a);
      } else if (this.frozen.delete(a)) a.play();
    }
    this.clock();
  },
  /** A gated loop (gatedLoops) plays inside its window and is paused outside it. Its clock is the moment it would
   *  have started had it never been paused (base): each time the window opens it is put where it would be by now. */
  gate(a) {
    const t = a.currentTime;
    if (t === null) return;
    const g = { base: performance.now() - t, timer: 0, playing: a.playState === 'running' };
    this.gates.set(a, g);
    this.gateStep(a, g);
  },
  gateStep(a, g) {
    g.timer = 0;
    if (this.gates.get(a) !== g) return;
    // Its line is no longer the one being sung, or its page is gone: CSS cancelled the loop, and setting a time or
    // playing it would bring its look back. A cancelled animation has no current time.
    if (a.currentTime === null) { this.gates.delete(a); return; }
    const win = this.gatedLoops.get(a.animationName), timing = a.effect.getTiming();
    const length = +timing.duration, delay = +timing.delay || 0;
    if (!win || !(length > 0)) { this.gates.delete(a); if (!g.playing) a.play(); return; }
    const now = performance.now() - g.base, at = (now - delay) / length;
    const cycle = Math.max(0, Math.floor(at)), part = at - cycle;   // before its delay is over: part < 0
    let next;
    if (part >= win[0] && part < win[1]) {
      if (!g.playing) { a.currentTime = now; a.play(); g.playing = true; }
      next = cycle + win[1];
    } else {
      if (g.playing) { a.pause(); g.playing = false; }
      next = part < win[0] ? cycle + win[0] : cycle + 1 + win[0];
    }
    g.timer = setTimeout(() => this.gateStep(a, g), Math.max(4, next * length + delay - now));
  },
  /** Stops gating a loop (it is to be frozen, or is gone); true when it was gated. It is left as it is, paused or not. */
  ungate(a) {
    const g = this.gates.get(a);
    if (!g) return false;
    clearTimeout(g.timer); this.gates.delete(a);
    return true;
  },
  /** The stepped animations' clock runs only while there is something to step. */
  clock() {
    if (this.steps.size && !this.stepTimer) {
      this.stepTimer = setInterval(() => {
        const now = performance.now();
        // The badge changed class and CSS cancelled the loop: setting a time would bring its look back. A cancelled
        // animation has no current time. (Asked for its playState instead, a CSS animation first brings the whole
        // page's style up to date: with a time set just before, that was a style pass per animation, every step,
        // 100–170 a second for a badge of four to seven loops.) Every time is read before any is set: in Electron's
        // Chromium (the Mac build) reading one after another's was set brought the style up to date as well, about
        // 125 style passes a second for four loops; read first, a step is one pass.
        for (const a of this.steps.keys()) if (a.currentTime === null) this.steps.delete(a);
        for (const [a, t0] of this.steps) {
          const part = this.discrete.get(a.animationName);
          if (part) {
            const tm = a._tm || (a._tm = a.effect.getTiming()), t = now - t0 - (+tm.delay || 0);
            const k = t0 + ':' + (t < 0 ? -1 : Math.floor(t / (+tm.duration * part)));
            if (a._k === k) continue;
            a._k = k;
          }
          try { a.currentTime = now - t0; } catch (e) { this.steps.delete(a); }
        }
        // a draw that asked to go with a step (the progress bar: App.frame), from half a step before it is due
        if (this.due && now >= this.due.at - 500 / this.fps) { const f = this.due.fn; this.due = null; f(); }
        if (!this.steps.size) this.clock();
      }, 1000 / this.fps);
    } else if (!this.steps.size && this.stepTimer) {
      clearInterval(this.stepTimer); this.stepTimer = 0;
      if (this.due) { const d = this.due; this.due = null; setTimeout(d.fn, Math.max(0, d.at - performance.now())); }
    }
  },
  /** Runs fn with the step nearest `ms` from now, so its changes land in the same frame as the step's; false when no
   *  step clock runs (the caller keeps its own timer). One draw waits at a time: a later request replaces it. */
  due: null,
  onStep(fn, ms) {
    if (!this.stepTimer) return false;
    this.due = { fn, at: performance.now() + ms };
    return true;
  },
  /** The host's view of the window (Mac: mac-bridge.js); document.hidden covers the rest. */
  setWindowVisible(visible) { this.windowVisible = visible !== false; this.sync(); },
  init() {
    document.addEventListener('visibilitychange', () => this.sync());
    // A loop that starts is looked at only where one can be frozen or stepped: a decoration, the now-playing page, or
    // anything at all while the window is hidden. (Every card of a page that fades in starts an animation too: each of
    // them listed all the page's animations again.)
    const watched = this.decorations + ', #np';
    document.addEventListener('animationstart', e => { if (this.hidden || this.covers || this.steppedLoops.has(e.animationName) || this.gatedLoops.has(e.animationName) || (e.target.closest && e.target.closest(watched))) this.sync(); });
    const watch = () => {
      // only when what is looked at changes: paused / playing, the now-playing page open / closed (their classes are
      // written far more often than that, and a class written again unchanged still wakes an observer)
      const np = document.getElementById('np'), root = document.documentElement;
      const key = () => document.body.classList.contains('paused') + '|' + !!(np && np.classList.contains('on')) + '|' + root.classList.contains('np-settled') + '|' + root.classList.contains('bar-peek');
      let last = key();
      const observer = new MutationObserver(() => { const k = key(); if (k === last) return; last = k; this.sync(); });
      observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
      observer.observe(root, { attributes: true, attributeFilter: ['class'] });
      if (np) observer.observe(np, { attributes: true, attributeFilter: ['class'] });
      this.sync();
    };
    if (document.body) watch(); else document.addEventListener('DOMContentLoaded', watch, { once: true });
  },
};
IdleFx.init();
