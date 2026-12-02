/* MIKU custom dropdown: replaces the native (unstylable) popup of every select.sel
   with a themed menu. The native <select> stays in the DOM (hidden) as the source of
   truth, so existing .value / onchange code keeps working unchanged. */
(() => {
  const CHECK = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const CHEV = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
  let openMenu = null;

  // an option's text, with its picture first when it has one (<option data-icon="img/…">),
  // both inside a pill when the option names one (<option data-pill="class">); an option a module
  // draws (<option data-label="key">, MikuExt.labels[key]) shows the module's node instead of the
  // text (the native option keeps its text)
  const custom = o => {
    const f = o.dataset.label && typeof MikuExt !== 'undefined' && MikuExt.labels[o.dataset.label];
    if (!f) return null;
    try { const n = f(); return n instanceof Node ? n : null; } catch (e) { console.error('[ext] label', e); return null; }
  };
  const fill = (el, o) => {
    el.textContent = '';
    if (!o) return;
    const own = custom(o);
    if (own) { el.append(own); return; }
    let at = el;
    if (o.dataset.pill) { at = document.createElement('span'); at.className = o.dataset.pill; el.append(at); }
    if (o.dataset.icon) {
      const img = document.createElement('img');
      img.className = 'msel-ico'; img.src = o.dataset.icon; img.alt = ''; img.draggable = false;
      at.append(img);
    }
    at.append(o.textContent);
  };

  const sync = sel => {
    const w = sel._msel; if (!w) return;
    const o = sel.options[sel.selectedIndex];
    fill(w.label, o);
    w.btn.disabled = sel.disabled;
  };

  const close = () => {
    if (!openMenu) return;
    const { menu, sel } = openMenu;
    sel._msel.root.classList.remove('open');
    sel._msel.btn.setAttribute('aria-expanded', 'false');
    menu.classList.remove('show');
    setTimeout(() => menu.remove(), 160);
    openMenu = null;
  };

  const choose = (sel, i) => {
    if (sel.selectedIndex !== i) {
      sel.selectedIndex = i;
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    sync(sel); close(); sel._msel.btn.focus();
  };

  const open = sel => {
    if (openMenu && openMenu.sel === sel) return close();
    close();
    const w = sel._msel;
    const menu = document.createElement('div');
    menu.className = 'msel-menu'; menu.setAttribute('role', 'listbox');
    let active = sel.selectedIndex;
    const items = [...sel.options].map((o, i) => {
      const it = document.createElement('div');
      it.className = 'msel-opt' + (i === sel.selectedIndex ? ' on' : '') + (o.disabled ? ' dis' : '');
      it.setAttribute('role', 'option');
      it.setAttribute('aria-selected', i === sel.selectedIndex);
      it.innerHTML = '<span class="msel-txt"></span><span class="msel-ck">' + CHECK + '</span>';
      fill(it.firstChild, o);
      it.onmouseenter = () => setActive(i, false); // hover never scrolls the list (it used to jump under the cursor)
      it.onmousedown = e => e.preventDefault();
      it.onclick = () => { if (!o.disabled) choose(sel, i); };
      menu.append(it); return it;
    });
    // scroll only the menu itself, and only for the keyboard / when opening
    const reveal = it => {
      if (!it) return;
      const t = it.offsetTop - 6, b = it.offsetTop + it.offsetHeight + 6;
      if (t < menu.scrollTop) menu.scrollTop = t;
      else if (b > menu.scrollTop + menu.clientHeight) menu.scrollTop = b - menu.clientHeight;
    };
    const setActive = (i, scroll = true) => { items.forEach((x, k) => x.classList.toggle('act', k === i)); active = i; if (scroll) reveal(items[i]); };
    document.body.append(menu);
    // position
    const r = w.btn.getBoundingClientRect();
    menu.style.minWidth = r.width + 'px';
    const below = innerHeight - r.bottom - 12;
    // a short list (about 10 options) opens whole, without a scrollbar, when there is room
    const mh = Math.min(menu.scrollHeight, Math.max(320, Math.min(460, Math.max(below, r.top - 12))));
    menu.style.maxHeight = mh + 'px';
    const up = below < mh && r.top > below;
    menu.style.left = Math.min(r.left, innerWidth - menu.offsetWidth - 8) + 'px';
    menu.style.top = (up ? r.top - mh - 6 : r.bottom + 6) + 'px';
    menu.classList.toggle('up', up);
    requestAnimationFrame(() => menu.classList.add('show'));
    w.root.classList.add('open'); w.btn.setAttribute('aria-expanded', 'true');
    reveal(items[active]);
    openMenu = { menu, sel, items, get active() { return active; }, setActive };
  };

  const enhance = sel => {
    if (sel._msel || sel.multiple) return;
    const root = document.createElement('span');
    root.className = 'msel';
    if (sel.style.maxWidth) root.style.maxWidth = sel.style.maxWidth;
    if (sel.style.width) root.style.width = sel.style.width;
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'msel-btn';
    btn.setAttribute('aria-haspopup', 'listbox'); btn.setAttribute('aria-expanded', 'false');
    const label = document.createElement('span'); label.className = 'msel-label';
    const chev = document.createElement('span'); chev.className = 'msel-chev'; chev.innerHTML = CHEV;
    btn.append(label, chev);
    sel.parentNode.insertBefore(root, sel);
    root.append(sel, btn);
    sel.classList.add('msel-native'); sel.tabIndex = -1;
    sel._msel = { root, btn, label };
    btn.onclick = e => { e.stopPropagation(); open(sel); };
    btn.onkeydown = e => {
      const m = openMenu && openMenu.sel === sel ? openMenu : null;
      const n = sel.options.length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const d = e.key === 'ArrowDown' ? 1 : -1;
        if (m) m.setActive(Math.max(0, Math.min(n - 1, m.active + d)));
        else open(sel);
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (m) choose(sel, m.active); else open(sel);
      } else if (e.key === 'Escape' && m) { e.preventDefault(); close(); }
      else if (e.key === 'Tab') close();
    };
    sel.addEventListener('change', () => sync(sel));
    new MutationObserver(() => sync(sel)).observe(sel, { childList: true, subtree: true, attributes: true, characterData: true });
    sync(sel);
  };

  // keep label in sync when code sets .value / .selectedIndex programmatically
  const P = HTMLSelectElement.prototype;
  ['value', 'selectedIndex'].forEach(k => {
    const d = Object.getOwnPropertyDescriptor(P, k);
    Object.defineProperty(P, k, { configurable: true, enumerable: d.enumerable, get: d.get, set(v) { d.set.call(this, v); if (this._msel) sync(this); } });
  });

  const scan = n => {
    if (!(n instanceof Element)) return;
    if (n.matches('select.sel')) enhance(n);
    n.querySelectorAll && n.querySelectorAll('select.sel').forEach(enhance);
  };
  const start = () => {
    scan(document.body);
    new MutationObserver(ms => ms.forEach(m => m.addedNodes.forEach(scan))).observe(document.body, { childList: true, subtree: true });
  };
  document.addEventListener('mousedown', e => { if (openMenu && !openMenu.menu.contains(e.target) && !openMenu.sel._msel.root.contains(e.target)) close(); }, true);
  addEventListener('resize', close);
  document.addEventListener('scroll', e => { if (openMenu && !openMenu.menu.contains(e.target)) close(); }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && openMenu) close(); });
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();

/* Now Playing：滑鼠移到底部浮出小箭頭，點下去讓播放列浮回來（再點一次收回） */
(() => {
  const init = () => {
    const np = document.getElementById('np'); if (!np) return;
    const root = document.documentElement;
    const btn = document.createElement('button');
    btn.id = 'bar-peek'; btn.type = 'button'; btn.title = T('顯示播放列');
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 15 6-6 6 6"/></svg>';
    document.body.append(btn);
    let placeT = 0;
    // pinned: the DSP panel is shown (Drawer, core.js): the bar stays up whatever asks to put it away (the wheel, the
    // Mac's swipe, a pull, a click on its blank part; 12-02: 「讓這個dsp介面顯示的時候下面那排永遠顯示」). held: it was sunk
    // when the panel came, and goes back down when the panel closes.
    let pinned = false, held = false;
    const setPeek = on => {
      if (!on && pinned) return;
      root.classList.toggle('bar-peek', on);
      btn.title = on ? T('隱藏播放列') : T('顯示播放列');
      // bar sinking again: measure the controls once the page has slid back down
      clearTimeout(placeT);
      if (!on) placeT = setTimeout(place, 650);
      update();   // the pointer may be right there (a click on the bar): the handle follows at once
    };
    btn.onclick = () => setPeek(!root.classList.contains('bar-peek'));
    // core.js bindBar: a click on an empty part of the player bar while it floats over Now Playing sinks it again
    const raise = () => { if (pinned && np.classList.contains('on') && !root.classList.contains('bar-peek')) { held = true; setPeek(true); } };
    window.BarPeek = { get on() { return root.classList.contains('bar-peek'); }, hide: () => setPeek(false),
      pin(on) { pinned = !!on; if (pinned) raise(); else if (held) { held = false; if (np.classList.contains('on')) setPeek(false); } } };
    // Windows: the mouse wheel over Now Playing (not over the lyrics) raises the player bar on a turn up and sinks it
    // again on a turn down. Unlike the Mac swipe, turning further down never closes the page. One action per spin: a
    // touchpad's stream, or a fast run of notches, acts once until the wheel rests (or turns the other way).
    // macOS has its own swipe handling in mac-navigation.js.
    if (!window.mikuHost) {
      const wh = { last: -Infinity, dir: 0, sum: 0, done: false };
      const scrollsY = target => {
        for (let el = target; el instanceof Element && el !== np; el = el.parentElement) {
          if (el.scrollHeight > el.clientHeight + 2 && /^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) return true;
        }
        return false;
      };
      addEventListener('wheel', e => {
        if (!np.classList.contains('on') || e.defaultPrevented || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
        if (!e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
        const t = e.target;
        if (!(t instanceof Element) || t.closest('.np-right, .ly-pick, #b-vol, input, textarea, select, .menu, .ctx') || scrollsY(t)) return;
        if (!np.contains(t) && t !== btn && !t.closest('#bar')) return;
        e.preventDefault();
        const dir = Math.sign(e.deltaY);
        if (e.timeStamp - wh.last > 250 || dir !== wh.dir) { wh.sum = 0; wh.done = false; }
        wh.last = e.timeStamp; wh.dir = dir;
        if (wh.done) return;
        // a mouse notch acts at once; a touchpad needs a little travel first
        wh.sum += e.deltaMode ? Math.abs(e.deltaY) * 40 : Math.abs(e.deltaY);
        if (wh.sum < 30) return;
        wh.done = true;
        const on = root.classList.contains('bar-peek');
        if (dir < 0 && !on) setPeek(true);
        else if (dir > 0 && on) setPeek(false);
      }, { passive: false });
    }
    // The handle sits centred 14–40 px above the bottom. When a short window pushes the controls down to it (bar
    // hidden), it moves beside the control row instead of covering the play button.
    const place = () => {
      btn.style.left = '';
      if (root.classList.contains('bar-peek')) return;   // shown above the bar: nothing below it
      const ctrl = np.querySelector('.np-ctrl'); if (!ctrl) return;
      const r = ctrl.getBoundingClientRect(), top = innerHeight - 40;
      if (!r.width || r.bottom + 6 <= top) return;
      btn.style.left = Math.min(innerWidth - 36, r.right + 44) + 'px';
    };
    addEventListener('resize', () => { if (btn.classList.contains('show')) place(); });
    // Only once the page has finished opening (np-settled: the bar has sunk). While it is still sliding up, the
    // controls are measured mid-flight (far below the window), so the handle was moved aside over the still-visible
    // bar and kept that wrong spot; the pointer is usually already down there, having just clicked the bar.
    let lastY = -1;
    const update = () => {
      // show early (well above the screen edge) so reaching for it doesn't pop up the auto-hide taskbar
      const barH = (document.getElementById('bar') || {}).offsetHeight || 88;
      const zone = root.classList.contains('bar-peek') ? barH + 150 : 170;
      const show = np.classList.contains('on') && root.classList.contains('np-settled') && lastY >= 0 && innerHeight - lastY < zone;
      if (show && !btn.classList.contains('show')) place();
      btn.classList.toggle('show', show);
    };
    document.addEventListener('mousemove', e => {
      if (!np.classList.contains('on')) return;
      lastY = e.clientY; update();
    });
    document.addEventListener('mouseleave', () => { lastY = -1; btn.classList.remove('show'); });
    let settleT = 0; init.wasOn = np.classList.contains('on');
    new MutationObserver(() => {
      const isOn = np.classList.contains('on');
      if (isOn === init.wasOn) return; init.wasOn = isOn;
      clearTimeout(settleT);
      if (isOn) { settleT = setTimeout(() => { root.classList.add('np-settled'); update(); }, 1400); raise(); }
      else {
        root.classList.remove('np-settled');
        // closing: keep the bar on top while it rises first, then the page slides down behind it
        root.classList.add('np-closing');
        clearTimeout(init.closeT); init.closeT = setTimeout(() => root.classList.remove('np-closing'), 750);
      }
      if (!np.classList.contains('on')) { held = false; root.classList.remove('bar-peek'); btn.classList.remove('show'); btn.title = T('顯示播放列'); }
    }).observe(np, { attributes: true, attributeFilter: ['class'] });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

/* Now Playing：切換歌詞時，左側封面用 FLIP 平滑滑到新位置（避免先閃到右邊再往左跑） */
(() => {
  const init = () => {
    const np = document.getElementById('np'); if (!np) return;
    const left = np.querySelector('.np-left'); if (!left) return;
    let last = null, had = np.classList.contains('nolyrics'), anim = null;
    const wrapEl = np.querySelector('.np-wrap') || np;
    // measure relative to .np-wrap so its own translateY (bar lift / settle) never leaks into the FLIP
    const rel = () => { const a = left.getBoundingClientRect(), w = wrapEl.getBoundingClientRect(); const c = left.querySelector('.np-cover'); return { left: a.left - w.left, top: a.top - w.top, width: c ? c.getBoundingClientRect().width : a.width }; };
    const snap = () => { if (np.classList.contains('on') && !anim) last = rel(); };
    new MutationObserver(() => {
      const has = np.classList.contains('nolyrics');
      if (has === had) { requestAnimationFrame(snap); return; }
      had = has;
      const from = last;
      if (anim) { anim.cancel(); anim = null; }
      const to = rel();
      if (from && np.classList.contains('on') && to.width) {
        const dx = from.left - to.left, dy = from.top - to.top, s = from.width / to.width;
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
          anim = left.animate([
            { transform: `translate(${dx}px, ${dy}px) scale(${s})`, transformOrigin: '0 0' },
            { transform: 'none', transformOrigin: '0 0' }
          ], { duration: 650, easing: 'cubic-bezier(.32,.72,0,1)' });
          anim.onfinish = () => { anim = null; snap(); };
        }
      }
      last = to;
    }).observe(np, { attributes: true, attributeFilter: ['class'] });
    addEventListener('resize', () => requestAnimationFrame(snap));
    // the position is only kept fresh while the page is open: no timer waking the page once a second otherwise
    let fresh = 0;
    const keepFresh = () => {
      const on = np.classList.contains('on');
      if (on && !fresh) fresh = setInterval(snap, 1000);
      else if (!on && fresh) { clearInterval(fresh); fresh = 0; }
    };
    new MutationObserver(keepFresh).observe(np, { attributes: true, attributeFilter: ['class'] });
    keepFresh();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

/* A drag that starts inside a dialog and ends outside it (selecting text, then the mouse slips off the box) is not a
   click on the backdrop: the browser fires the click on the backdrop, the nearest element holding both ends, and
   every "click outside closes" handler would close the dialog. Such clicks are swallowed here, before any handler. */
(() => {
  let downAt = null, dx = 0, dy = 0;
  document.addEventListener('pointerdown', e => { downAt = e.target; dx = e.clientX; dy = e.clientY; }, true);
  document.addEventListener('click', e => {
    const from = downAt; downAt = null;
    // a real drag only (moved more than a few px): a click whose press landed on a button's icon and release on its edge still counts
    const dragged = Math.hypot(e.clientX - dx, e.clientY - dy) > 6;
    if (dragged && from && from !== e.target && from instanceof Node && e.target instanceof Element && e.target.contains(from) && e.detail > 0) {
      e.stopImmediatePropagation(); e.preventDefault();
    }
  }, true);
})();
