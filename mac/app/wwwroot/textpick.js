'use strict';
/* MIKU: the names of songs, artists, albums and folders can be selected with the mouse and copied: Ctrl+C (⌘C on the
   Mac), or a right-click on the selection → 複製. One more click on the selection searches the library for it (the same
   search as the box at the top). Where: the album / artist page's title and artists, page titles, every track list
   (曲目, search results, artist and playlist pages, favourites, folders: title, artist, album), album and artist cards
   in a grid, the folder tree's names and the now-playing page's title and artist — album line (not the player bar's: a click there opens the album / artist). Not where a drag has
   another meaning: rows that are dragged to reorder (playlists, the queue), the home page's sideways rails and the
   cards dragged between an artist page's two parts.
   Only a press on the text itself selects: a press next to it (a row's empty end, the space beside a title) still
   drag-scrolls (dragscroll.js asks TextPick.blank), the now-playing page's drag starts there too (npdrag.js asks
   TextPick.hit), and a click still selects a row / opens a card or folder as before. A double-click on a row plays it
   as before and does not leave a word selected. A drag that selects does not count as a click, so it opens nothing.
   All of it is a few document listeners; nothing is added per row, so long and virtual lists cost nothing more. */
const TextPick = (() => {
  // keep in step with the user-select rule in app.css
  const ZONE = '.hero h1, .hero .by, .page-head h1, .row .tt > div, .row .al, .row .c-album, .row .nm, .card .t1, .card .t2, #np-title, #np-artist';
  const OFF = '[draggable="true"], .rail, .artist-part';
  const zone = t => { const z = t instanceof Element ? t.closest(ZONE) : null; return z && !z.closest(OFF) ? z : null; };
  // what holds names (a press there but off the text selects nothing), and what inside it keeps its own press
  const HOLD = '.row, .card, .hero, .page-head, #np';
  const FREE = 'input, textarea, select, button, [contenteditable], [draggable="true"], .slider, .ly-plain, .ly-pick, .ly-offset';
  // where a plain click picks the name under it by itself: only text whose click did nothing else than select the row
  // (a click on a link, a card, a folder or the bar's title still opens it, as before)
  const AUTO = '.hero h1, .page-head h1, #np-title, .row:not(.fr-dir):not(.fold) .tt > div, .row.trk .nm';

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
  // selects the name under (x, y) in zone z (true when it did)
  function pickAt(z, x, y) {
    const c = document.caretRangeFromPoint ? document.caretRangeFromPoint(x, y) : null;
    const n = c && c.startContainer;
    if (!n || n.nodeType !== 3 || !z.contains(n)) return false;
    const seg = segment(n.data, c.startOffset);
    if (!seg) return false;
    const r = document.createRange();
    r.setStart(n, seg[0]); r.setEnd(n, seg[1]);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    return true;
  }
  const inside = (q, x, y, pad = 0) => x >= q.left - pad && x <= q.right + pad && y >= q.top && y <= q.bottom;

  // whether (x, y) is on the visible text of zone element z (a title cut off with … counts only up to its box)
  function overText(z, x, y) {
    const box = z.getBoundingClientRect();
    if (!inside(box, x, y)) return false;
    const w = document.createTreeWalker(z, NodeFilter.SHOW_TEXT), r = document.createRange();
    for (let n; (n = w.nextNode());) {
      if (!n.data.trim()) continue;
      r.selectNodeContents(n);
      for (const q of r.getClientRects()) if (inside(q, x, y, 1)) return true;
    }
    return false;
  }
  // the selected text when the selection is in one of the zones, else ''
  function picked() {
    const s = getSelection();
    if (!s || s.isCollapsed || !s.rangeCount) return '';
    const n = s.anchorNode, el = n && (n.nodeType === 1 ? n : n.parentElement);
    return el && zone(el) ? String(s).replace(/\s+/g, ' ').trim() : '';
  }
  function onSelection(x, y) {
    const s = getSelection();
    if (!s.rangeCount) return false;
    for (const q of s.getRangeAt(0).getClientRects()) if (inside(q, x, y, 1)) return true;
    return false;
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

  let down = null;   // the press being watched: { x, y, q } (q: a press on the selection, which searches for it)
  let soon = 0;      // the search waiting out a double-click
  document.addEventListener('mousedown', e => {
    down = null;
    if (e.detail > 1) clearTimeout(soon);
    if (e.button !== 0) return;
    const q = picked();
    if (q && !e.shiftKey && onSelection(e.clientX, e.clientY)) {
      e.preventDefault();   // keeps the selection (and does not start dragging the selected text)
      down = { x: e.clientX, y: e.clientY, q };
      // a drag that starts on it selects anew from there (the kept selection would otherwise stop it)
      const from = document.caretRangeFromPoint && document.caretRangeFromPoint(e.clientX, e.clientY);
      if (from) {
        const mv = ev => {
          if (!(ev.buttons & 1)) return off();
          if (Math.abs(ev.clientX - e.clientX) < 5 && Math.abs(ev.clientY - e.clientY) < 5) return;
          const to = document.caretRangeFromPoint(ev.clientX, ev.clientY);
          if (to) getSelection().setBaseAndExtent(from.startContainer, from.startOffset, to.startContainer, to.startOffset);
          if (down && down.q) down.q = null;   // no longer a click on the selection
        };
        const off = () => { removeEventListener('mousemove', mv, true); removeEventListener('mouseup', off, true); };
        addEventListener('mousemove', mv, true);
        addEventListener('mouseup', off, true);
      }
      return;
    }
    // a press anywhere else lets go of it (a press on unselectable parts would not), except in a menu (its 複製)
    if (q && !(e.target instanceof Element && e.target.closest('.pop'))) getSelection().removeAllRanges();
    const z = zone(e.target);
    if (!z) {
      // beside the names (a row's number or playing bars, a cover, the gap between two lines): a drag from there does
      // not start a selection that would run into them; drags, inputs and the plain lyrics keep their own way
      if (e.target instanceof Element && e.target.closest(HOLD) && !e.target.closest(FREE)) e.preventDefault();
      return;
    }
    // next to the text, or a double-click on a row (which plays it): no selection, as before
    if (!overText(z, e.clientX, e.clientY) || (e.detail > 1 && z.closest('.row'))) { e.preventDefault(); return; }
    down = { x: e.clientX, y: e.clientY, z };
  }, true);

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
    if (picked()) { e.stopPropagation(); e.preventDefault(); return; }   // the end of a selecting drag: not a click on the link / row
    // a plain click on a name picks it (the row is still selected by the same click)
    if (still && e.detail === 1 && d.z.matches(AUTO) && overText(d.z, e.clientX, e.clientY)) pickAt(d.z, e.clientX, e.clientY);
  }, true);
  // a double-click on a row plays it: no name is left picked
  document.addEventListener('dblclick', e => {
    clearTimeout(soon);
    const z = zone(e.target);
    if (z && z.closest('.row') && picked()) getSelection().removeAllRanges();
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
    /** For dragscroll.js: a press on a selectable zone but not on its text (that one may drag-scroll). */
    blank(t, x, y) { const z = zone(t); return !!z && !overText(z, x, y); },
    /** For npdrag.js: a press on selectable text (it selects instead of dragging the page). */
    hit(t, x, y) { const z = zone(t); return !!z && overText(z, x, y); },
  };
})();
