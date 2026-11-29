'use strict';
/* MIKU: press and drag on the now-playing page (mouse, a trackpad's press-and-drag, pen or finger).
   - On the synced lyrics, up or down scrolls them the way the wheel does (NowPlaying.manualOffset): they follow the
     pointer 1:1 (no easing, no scaling), give like a rubber band past the first / last line and spring back from there
     when let go, glide on after a flick (Fling's light, phone-like friction; a press or the wheel catches them), and
     glide back to the line being sung 2.6 s after they come to rest. A drag that starts on the lyrics (anywhere in their column, from the window's top to its bottom)
     only ever scrolls the lyrics: at the first line it stops, however often it is tried; it never pulls the page away.
   - Anywhere else on the page, down pulls the page down with the pointer: let go past closePx() (or with a hard flick)
     and it closes, else it springs back. With the player bar raised (bar-peek) a pull down sinks the bar first, and a
     pull up raises it (BarPeek, select.js: the same as the wheel on Windows and the swipe on the Mac), the bar following the
     pointer and settling up or down once it is let go.
   A press that does not move is still a click (a line still seeks to its time); after a drag the click is swallowed.
   Sideways drags are left to the cover's own swipe (MoodWave 👍 / 👎): the thresholds below match its own.
   Idle, nothing runs; during a drag positions are written once per frame, as transforms only. */
(() => {
  const np = document.getElementById('np');
  if (!np) return;
  const root = document.documentElement;
  const SKIP = 'button, a, input, textarea, select, [contenteditable], .slider, .ly-pick, .ly-offset, .ly-plain, #np-ext > *, .menu, .ctx';
  const THRESH_Y = 12, THRESH_X = 8;   // the same as the cover's sideways swipe (Extensions/MoodWave coverSwipe)
  const closePx = () => Math.max(150, innerHeight * 0.27);
  const FLICK_V = 0.9, FLICK_PX = 60;   // px/ms and the least pull a flick down needs to close the page
  let d = null, raf = 0, glideRaf = 0;
  /** Past the first / last line: the rubber band's give for a pull of x px (a phone's: about half at first, never past
   *  0.55 of the box). */
  const rubber = (x, H) => Math.sign(x) * H * 0.55 * Math.abs(x) / (H + 0.55 * Math.abs(x));

  /** The lyrics' whole column, from the window's top edge (the blank above the first line, the lyrics-source badge) to
   *  its bottom, so a press anywhere above, below or between the lines is still on the lyrics. */
  function onLyrics(x) {
    const col = document.querySelector('#np .np-right');
    if (!col) return false;
    const r = col.getBoundingClientRect();
    return r.width > 0 && x >= r.left && x <= r.right;
  }

  np.addEventListener('pointerdown', e => {
    stopGlide();   // a press catches gliding lyrics, as a finger does on a phone
    if (d || !np.classList.contains('on') || e.button !== 0 || !e.isPrimary || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
    const t = e.target;
    if (!(t instanceof Element) || t.closest(SKIP)) return;
    const NP = typeof NowPlaying !== 'undefined' ? NowPlaying : null;
    const lyr = !!(NP && NP.ly && NP.ly.synced && NP.tops && NP.tops.length && onLyrics(e.clientX));
    d = { id: e.pointerId, x: e.clientX, y: e.clientY, dy: 0, on: false, lyr, samples: [], pull: 0, bar: 0 };
    Fling.track(d.samples, e.clientY);
    addEventListener('pointermove', move, { capture: true, passive: false });
    addEventListener('pointerup', up, true);
    addEventListener('pointercancel', up, true);
  });
  np.addEventListener('dragstart', e => { if (d) e.preventDefault(); });

  function move(e) {
    if (!d || e.pointerId !== d.id) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.on) {
      if (document.querySelector('.mc-dragging')) { end(); return; }
      if (root.classList.contains('text-picking')) { end(); return; }   // a sideways drag on a name selects it (textpick.js)
      if (Math.abs(dx) >= THRESH_X && Math.abs(dx) >= Math.abs(dy)) { end(); return; }   // sideways: not ours
      if (!(Math.abs(dy) > THRESH_Y && Math.abs(dy) > Math.abs(dx))) return;
      start(e);
    }
    Fling.track(d.samples, e.clientY);
    d.dy = dy;
    e.preventDefault();
    if (!raf) raf = requestAnimationFrame(frame);
  }

  function start(e) {
    d.on = true;
    d.y = e.clientY - Math.sign(e.clientY - d.y) * THRESH_Y;   // no jump of the threshold's width when it takes hold
    const NP = NowPlaying, bar = document.getElementById('bar');
    d.bar0 = !!(window.BarPeek && BarPeek.on);
    d.travel = ((bar && bar.offsetHeight) || 88) + 24;
    if (d.lyr) {
      clearTimeout(NP._back);
      d.base = performance.now() < NP.manualUntil ? NP.clampScroll(NP.manualOffset) : 0;
      NP._dragging = true;
    }
    // a drag on the lyrics is held by their column, so it stays :hover meanwhile (終端機 shows the lines not yet sung
    // only while the pointer is over the lyrics; held by #np, they blinked out mid-drag)
    try { ((d.lyr && np.querySelector('.np-right')) || np).setPointerCapture(e.pointerId); } catch { }
    root.classList.add('drag-scrolling');
  }

  /** The bar's own transform while dragged: shown = 0 (raised) … travel (sunk, as #np.on leaves it). */
  function barAt(off) {
    const bar = document.getElementById('bar');
    if (!bar) return;
    bar.style.transition = 'none';
    bar.style.transform = `translateY(${off.toFixed(1)}px)`;
    bar.style.opacity = (1 - off / d.travel).toFixed(3);
  }

  function frame() {
    raf = 0;
    if (!d || !d.on) return;
    let pull = 0, bar = 0;
    if (d.lyr) {
      const NP = NowPlaying, want = d.base - d.dy, c = NP.clampScroll(want);
      NP.manualOffset = c; NP.manualUntil = Infinity;
      NP.overscroll = rubber(want - c, NP.boxH || innerHeight);
      NP.layoutLines(true);   // the lines follow the pointer 1:1 (ly-direct while _dragging), no easing behind it
      // held against the first line it stops there: a drag on the lyrics never pulls the page (pull stays 0)
    } else if (d.dy > 0) {
      if (d.bar0) bar = Math.min(d.dy, d.travel); else pull = d.dy;
    } else if (!d.bar0) bar = Math.min(-d.dy, d.travel);
    if (pull !== d.pull) {
      d.pull = pull;
      np.style.transition = 'none';
      np.style.willChange = 'transform';
      np.style.transform = pull ? `translateY(${pull.toFixed(1)}px)` : '';
    }
    if (bar !== d.bar) { d.bar = bar; barAt(d.bar0 ? bar : d.travel - bar); }
  }

  /** The lyrics have come to rest: back to the line being sung 2.6 s later (as after the wheel). */
  function rest(NP, laid) {
    NP._dragging = false;
    NP.manualUntil = performance.now() + 2600;
    if (!laid) NP.layoutLines(true);
    clearTimeout(NP._back);
    NP._back = setTimeout(() => NP.unscroll(), 2650);
  }

  /** After a flick: manualOffset glides on at v px/ms and slows down like Fling.glide (dragscroll.js), but lighter: a
   *  phone's friction with a gentler brake at the slow end (a flick at 0.9 px/ms goes about 250 px in 0.7 s, against
   *  Fling's 140 px), stopping at the first / last line. Frames run only while it glides. */
  const GLIDE_DRAG = 1, GLIDE_BRAKE = .0004;
  let stopGlide = () => { };
  function glide(NP, v) {
    v = Math.max(-8, Math.min(8, v));
    if (Math.abs(v) < .15) { rest(NP); return; }
    const k = -Math.log(.998), SLOW = Fling.SLOW, SLOW_DRAG = GLIDE_DRAG, BRAKE = GLIDE_BRAKE, dir = Math.sign(v), lines = NP.lines;
    let speed = Math.abs(v), pos = NP.manualOffset, last = performance.now();
    const stop = () => { cancelAnimationFrame(glideRaf); glideRaf = 0; stopGlide = NP._stopGlide = () => { }; rest(NP); };   // laid out once more at rest: a theme's lines hidden above the top (ly-above) go again
    stopGlide = NP._stopGlide = () => stop();
    NP._dragging = true; NP.manualUntil = Infinity;
    const run = t => {
      glideRaf = 0;
      if (!np.classList.contains('on') || NP.lines !== lines) { stop(); return; }   // closed, or another song
      let dt = Math.min(40, Math.max(0, t - last)); last = t;
      while (dt > 0 && speed > 0) {
        const h = Math.min(2, dt); dt -= h;
        const w = Math.max(0, 1 - speed / SLOW);
        const next = Math.max(0, speed - (k * (1 + SLOW_DRAG * w * w) * speed + BRAKE * w) * h);
        pos += dir * (speed + next) / 2 * h;
        speed = next;
      }
      const c = NP.clampScroll(pos);
      NP.manualOffset = c;
      NP.layoutLines(true);
      if (c !== pos || speed < .02) { stop(); return; }   // reached an end, or slowed to a stop
      glideRaf = requestAnimationFrame(run);
    };
    glideRaf = requestAnimationFrame(run);
  }

  function end() {
    removeEventListener('pointermove', move, true);
    removeEventListener('pointerup', up, true);
    removeEventListener('pointercancel', up, true);
    cancelAnimationFrame(raf); raf = 0;
    const was = d; d = null;
    return was;
  }

  function up(e) {
    if (!d || e.pointerId !== d.id) return;
    if (d.on) frame();   // the last position, not one frame behind
    const was = end();
    if (!was || !was.on) return;
    root.classList.remove('drag-scrolling');
    const ok = e.type === 'pointerup';
    if (ok) Fling.track(was.samples, e.clientY);
    const v = ok ? Fling.speed(was.samples) : 0;   // px/ms, + = down
    const NP = NowPlaying;
    if (was.lyr) {
      if (NP.overscroll) {
        // past an end: spring back with the lines' own eased transition (app.css .ly-line), nothing per frame here
        NP.overscroll = 0; NP._dragging = false;
        NP.manualUntil = performance.now() + 2600;
        NP.layoutLines(true);
        $('#lyrics').classList.remove('ly-direct');
        rest(NP, true);
      } else glide(NP, -v);
    }
    // the page: closed when pulled far enough or flicked down, else back up
    if (was.pull) {
      const close = ok && (was.pull > closePx() || (v > FLICK_V && was.pull > FLICK_PX));
      np.style.willChange = '';
      if (close) {
        np.style.transition = ''; np.style.transform = '';   // #np:not(.on) slides on down from where it is
        NP.hide();
      } else {
        np.style.transition = 'transform .38s cubic-bezier(.2,.8,.2,1)';
        np.style.transform = '';
        setTimeout(() => { if (!d || !d.pull) np.style.transition = ''; }, 420);
      }
    }
    // the bar: settles raised or sunk; from where it is, with the page's own transition (select.js setPeek / app.css)
    if (was.bar) {
      const go = ok && (was.bar > was.travel * 0.4 || Math.abs(v) > 0.4 && Math.sign(v) === (was.bar0 ? 1 : -1));
      const bar = document.getElementById('bar');
      if (bar) { bar.style.transition = ''; bar.style.transform = ''; bar.style.opacity = ''; }
      if (go) {
        if (was.bar0) BarPeek.hide();
        else document.getElementById('bar-peek')?.click();
      }
    }
    // the click that follows this release belongs to the drag (added after the bar-peek click above)
    const eat = ev => { ev.stopPropagation(); ev.preventDefault(); };
    addEventListener('click', eat, { capture: true, once: true });
    setTimeout(() => removeEventListener('click', eat, true), 0);
  }
})();
