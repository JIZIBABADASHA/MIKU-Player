'use strict';
/* MIKU: the names of songs, artists, albums and folders can be selected with the mouse and copied: Ctrl+C (⌘C on the
   Mac), or a right-click on the selection → 複製. One more click on the selection searches the library for it (the same
   search as the box at the top). Where: the album / artist page's title and artists, page titles, every track list
   (曲目, search results, artist and playlist pages, favourites, folders: title, artist, album), album and artist cards
   in a grid, the folder tree's names and the now-playing page's title and artist — album line (not the player bar's: a
   click there opens the album / artist). Not where a drag has another meaning: rows that are dragged to reorder
   (playlists, the queue), the home page's sideways rails and the cards dragged between an artist page's two parts.
   How a press is read:
   - On a name or close to it (NEAR_X px beside its letters, half a line above / below, within the same row): a drag
     that goes mostly sideways selects from there at once; one that goes mostly up / down still scrolls the list
     (dragscroll.js) or pulls the now-playing page (npdrag.js), which leave a sideways drag alone. A plain click on a
     track's title or artist picks the name under it (cut at brackets, separators, feat. and the CJK / latin change),
     and still selects the row; a click on a link, card or folder still opens it.
   - Further away (a row's empty end, the number or playing bars, a cover, an icon): as before, and no selection starts.
   - On the selection: a click searches for it (after a double-click's time, so a double-click still plays the row and
     leaves nothing selected); a drag selects anew from there.
   All selecting is done here (the browser's own is held back), with a few document listeners: nothing is added per
   row and nothing is measured until a press, so long and virtual lists cost nothing more. */
const TextPick = (() => {
  // keep in step with the user-select rule in app.css
  const ZONE = '.hero h1, .hero .by, .page-head h1, .row .tt > div, .row .al, .row .c-album, .row .nm, .card .t1, .card .t2, #np-title, #np-artist';
  const OFF = '[draggable="true"], .rail, .artist-part';
  const zone = t => { const z = t instanceof Element ? t.closest(ZONE) : null; return z && !z.closest(OFF) ? z : null; };
  // what holds names (the area searched for one near a press), and what inside it keeps its own press
  const HOLD = '.row, .card, .hero, .page-head, #np';
  const FREE = 'input, textarea, select, button, [contenteditable], [draggable="true"], .slider, .ly-plain, .ly-pick, .ly-offset';
  // pictures and icons: a press on them is never a press on a name
  const ICON = 'svg, img, canvas, .n, .pi, .eq, .thumb, .c-pic, .fi, .chev, .cover, .np-cover';
  // where a plain click picks the name under it by itself: only text whose click did nothing else than select the row
  const AUTO = '.hero h1, .page-head h1, #np-title, .row:not(.fr-dir):not(.fold) .tt > div, .row.trk .nm';
  const NEAR_X = 18, SLOP = 4;

  // The name around offset `at` in a text: cut at brackets and separators (/ , 、 × & …), then at the change between
  // CJK and other letters ("月村手毬 Solo Ver." → 月村手毬 | Solo Ver.), without a leading "feat." / "CV." and spaces.
  const SEP = /[\[\]【】()（）「」『』〈〉《》<>{}\/／,，、;；|｜×&＆~～:："“”]/;
  const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー々〆・･]/u;
  function segment(s, at) {
    let a = at, b = at;
    while (a > 0 && !SEP.test(s[a - 1])) a--;
    while (b < s.length && !SEP.test(s[b])) b++;
    let k = at < b && !/\s/.test(s[at]) ? at : at - 1;   // the letter under the pointer
    while (k > a && /\s/.test(s[k])) k--;
    if (k < a || k >= b || /\s/.test(s[k])) return null;
    const cjk = CJK.test(s[k]);
    let i = k, j = k + 1;
    const same = c => /\s/.test(c) ? !cjk : CJK.test(c) === cjk;   // a space belongs to a run of latin words
    while (i > a && same(s[i - 1])) i--;
    while (j < b && same(s[j])) j++;
    while (i < j && /\s/.test(s[i])) i++;
    while (j > i && /\s/.test(s[j - 1])) j--;
    const lead = /^(feat\.?|ft\.?|cv\.?|vs\.?|with)\s+/i.exec(s.slice(i, j));
    if (lead && i + lead[0].length <= k) i += lead[0].length;
    return j > i ? [i, j] : null;
  }
  const caretAt = (x, y) => {
    const c = document.caretRangeFromPoint ? document.caretRangeFromPoint(x, y) : null;
    return c && c.startContainer.nodeType === 3 ? { n: c.startContainer, o: c.startOffset } : null;
  };

  // The name nearest to a press at (x, y): { z, at } (at: the caret on its text) when the press is on its letters or
  // close to them, else null. Only the names of the row / card / page part the press is in are looked at.
  function near(t, x, y) {
    if (!(t instanceof Element) || t.closest(ICON) || t.closest(FREE)) return null;
    let own = zone(t), box = t.closest(HOLD);
    // just outside a card or row (the grid's gap next to a card title): what is beside the press
    for (const dx of own || box ? [] : [NEAR_X, -NEAR_X]) {
      const b = document.elementFromPoint(x + dx, y);
      if (b && !b.closest(ICON) && (zone(b) || b.closest(HOLD))) { own = zone(b); box = b.closest(HOLD); break; }
    }
    if (!own && (!box || box.closest(OFF))) return null;
    const zs = own ? [own] : [...box.querySelectorAll(ZONE)].filter(z => !z.closest(OFF));
    const lim = box ? box.getBoundingClientRect() : null;
    if (lim && !(y >= lim.top && y <= lim.bottom)) return null;
    let best = null, bd = Infinity;
    const r = document.createRange();
    for (const z of zs) {
      const zb = z.getBoundingClientRect();
      const w = document.createTreeWalker(z, NodeFilter.SHOW_TEXT);
      for (let n; (n = w.nextNode());) {
        if (!n.data.trim()) continue;
        r.selectNodeContents(n);
        for (const q of r.getClientRects()) {
          const right = Math.min(q.right, zb.right), vy = q.height / 2;   // a title cut off with … counts up to its box
          if (right <= q.left) continue;
          if (x < q.left - NEAR_X || x > right + NEAR_X || y < q.top - vy || y > q.bottom + vy) continue;
          const dx = x < q.left ? q.left - x : x > right ? x - right : 0, dy = y < q.top ? q.top - y : y > q.bottom ? y - q.bottom : 0;
          const dist = dx * dx + dy * dy;
          if (dist < bd) { bd = dist; best = { z, x: Math.max(q.left + 1, Math.min(right - 1, x)), y: (q.top + q.bottom) / 2 }; }
        }
      }
    }
    if (!best) return null;
    const at = caretAt(best.x, best.y);
    return at && best.z.contains(at.n) ? { z: best.z, at } : null;
  }

  // the selected text when the selection is in one of the zones, else ''
  function picked() {
    const s = getSelection();
    if (!s || s.isCollapsed || !s.rangeCount) return '';
    const n = s.anchorNode, el = n && (n.nodeType === 1 ? n : n.parentElement);
    return el && zone(el) ? String(s).replace(/\s+/g, ' ').trim() : '';
  }
  const inside = (q, x, y, pad = 0) => x >= q.left - pad && x <= q.right + pad && y >= q.top - pad && y <= q.bottom + pad;
  function onSelection(x, y) {
    const s = getSelection();
    if (!s.rangeCount) return false;
    for (const q of s.getRangeAt(0).getClientRects()) if (inside(q, x, y, 3)) return true;
    return false;
  }
  function pick(at) {
    // on a bracket or separator (a click just past "…Ver.]"): the nearest name beside it
    let seg = null;
    for (let k = 0; k < 4 && !seg; k++) seg = segment(at.n.data, Math.max(0, at.o - k)) || segment(at.n.data, Math.min(at.n.data.length, at.o + k));
    if (!seg) return;
    getSelection().setBaseAndExtent(at.n, seg[0], at.n, seg[1]);
  }
  function search(q) {
    getSelection().removeAllRanges();
    if (document.getElementById('np')?.classList.contains('on') && typeof NowPlaying !== 'undefined') NowPlaying.hide();   // the results are under it
    if (typeof SearchHist !== 'undefined') SearchHist.run(q);
    else go('#/search/' + encodeURIComponent(q), true);
  }
  function copy(q) {
    // the selection is still there (the menu keeps it): copied as Ctrl+C would; the clipboard API when that fails
    if (picked() === q && document.execCommand('copy')) { toast(T('已複製')); return; }
    navigator.clipboard.writeText(q).then(() => toast(T('已複製')), () => {});
  }

  const root = document.documentElement;
  // the press being watched: { x, y, z, at, q, on } (q: a press on the selection, which searches for it; on: selecting)
  let down = null;
  let soon = 0;      // the search waiting out a double-click
  document.addEventListener('mousedown', e => {
    down = null;
    if (e.detail > 1) clearTimeout(soon);
    if (e.button !== 0) return;
    const t = e.target, x = e.clientX, y = e.clientY;
    // Ctrl / ⌘ / Shift + click on a song row selects songs (TrackSel, the queue's selection): no name is picked
    if ((e.shiftKey || e.ctrlKey || e.metaKey) && t instanceof Element && t.closest('.row[data-id], .qrow') && !t.closest(FREE)) {
      e.preventDefault();
      if (picked()) getSelection().removeAllRanges();
      return;
    }
    const q = picked();
    const onSel = !!q && !e.shiftKey && onSelection(x, y);
    // a press anywhere else lets go of it (a press on unselectable parts would not), except in a menu (its 複製)
    if (q && !onSel && !(t instanceof Element && t.closest('.pop'))) getSelection().removeAllRanges();
    const hit = onSel ? null : near(t, x, y);
    if (!onSel && !hit) {
      // beside the names (a row's number or playing bars, a cover, the gap between two lines): no selection starts
      if (t instanceof Element && t.closest(HOLD) && !t.closest(FREE)) e.preventDefault();
      return;
    }
    e.preventDefault();   // the selecting is ours (and the selected text is not dragged away)
    if (e.detail > 1 && (onSel || hit.z.closest('.row'))) return;   // a double-click: the row plays, nothing more
    const at = hit ? hit.at : caretAt(x, y);
    if (!at) return;
    down = { x, y, z: hit && hit.z, at, q: onSel ? q : null, on: false };
    addEventListener('mousemove', move, true);
    addEventListener('mouseup', release, true);
  }, true);

  function move(e) {
    const d = down;
    if (!d || !(e.buttons & 1)) return release();
    if (!d.on) {
      const dx = Math.abs(e.clientX - d.x), dy = Math.abs(e.clientY - d.y);
      if (dx < SLOP && dy < SLOP) return;
      if (dy >= dx) { release(); if (!d.q) down = null; return; }   // up / down: the list scrolls (or the page is pulled)
      d.on = true; d.q = null;
      root.classList.add('text-picking');   // dragscroll.js / npdrag.js leave this drag alone
    }
    const to = caretAt(e.clientX, e.clientY);
    if (to) getSelection().setBaseAndExtent(d.at.n, d.at.o, to.n, to.o);
  }
  function release() {
    removeEventListener('mousemove', move, true);
    removeEventListener('mouseup', release, true);
    setTimeout(() => root.classList.remove('text-picking'));
  }

  document.addEventListener('click', e => {
    const d = down; down = null;
    if (!d || e.button !== 0) return;
    const still = Math.abs(e.clientX - d.x) < 6 && Math.abs(e.clientY - d.y) < 6;
    if (d.q) {
      // the second click of a double-click (which plays the row) is not a search
      if (e.detail > 1) { clearTimeout(soon); return; }
      // waits out a double-click's time first: a picked name double-clicked to play the row is not searched
      e.stopPropagation(); e.preventDefault();
      if (still) { const q = d.q; clearTimeout(soon); soon = setTimeout(() => search(q), 330); }
      return;
    }
    if (d.on) { e.stopPropagation(); e.preventDefault(); return; }   // the end of a selecting drag: not a click on the link / row
    // a plain click on (or close to) a name picks it (the row is still selected by the same click)
    if (still && e.detail === 1 && d.z && d.z.matches(AUTO)) pick(d.at);
  }, true);
  // a double-click on a row plays it: no name is left picked
  document.addEventListener('dblclick', e => {
    clearTimeout(soon);
    if (e.target instanceof Element && e.target.closest('.row') && picked()) getSelection().removeAllRanges();
  }, true);

  // right-click on the selection: 複製 / 搜尋 (the page has no native menu; the row's own menu otherwise)
  document.addEventListener('contextmenu', e => {
    const q = picked();
    if (!q || !onSelection(e.clientX, e.clientY)) return;
    e.preventDefault(); e.stopPropagation();
    menu([
      { label: T('複製'), icon: 'copy', run: () => copy(q) },
      { label: T('搜尋'), icon: 'search', run: () => search(q) },
    ], { x: e.clientX, y: e.clientY });
  }, true);

  return {
    /** For dragscroll.js: a press on a name may still drag-scroll (up / down); a sideways one selects (text-picking). */
    blank(t) { return !!zone(t); },
  };
})();
