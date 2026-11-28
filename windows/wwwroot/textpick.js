'use strict';
/* MIKU: on an album page the album title, the artists and the track titles (and track artists) can be selected with
   the mouse and copied: Ctrl+C (⌘C on the Mac), or a right-click on the selection → 複製. One more click on the
   selection searches the library for it (the same search as the box at the top).
   Only a press on the text itself selects: a press next to it (a row's empty end, the space beside the title) still
   drag-scrolls (dragscroll.js asks TextPick.blank) and a click on a row still selects it as before. A double-click on a
   row plays it as before and does not leave a word selected. A drag that selects does not count as a click, so it opens
   no artist page and selects no row. All of it is a few document listeners; nothing is added per row. */
const TextPick = (() => {
  const ZONE = '.hero.album h1, .hero.album .by, .hero.album ~ .tracks .row .tt > div';
  const ROW = '.hero.album ~ .tracks .row .tt > div';
  const zone = t => t instanceof Element ? t.closest(ZONE) : null;
  const inside = (q, x, y, pad = 0) => x >= q.left - pad && x <= q.right + pad && y >= q.top && y <= q.bottom;

  // whether (x, y) is on the visible text of zone element z (a title cut off with … counts only up to its box)
  function overText(z, x, y) {
    const box = z.getBoundingClientRect();
    if (!inside(box, x, y)) return false;
    const w = document.createTreeWalker(z, NodeFilter.SHOW_TEXT), r = document.createRange();
    for (let n; (n = w.nextNode());) {
      if (!n.data.trim()) continue;
      r.selectNodeContents(n);
      for (const q of r.getClientRects()) if (inside(q, x, y, 2)) return true;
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
    if (typeof SearchHist !== 'undefined') SearchHist.run(q);
    else go('#/search/' + encodeURIComponent(q), true);
  }
  function copy(q) {
    // the selection is still there (the menu keeps it): copied as Ctrl+C would; the clipboard API when that fails
    if (picked() === q && document.execCommand('copy')) { toast(T('已複製')); return; }
    navigator.clipboard.writeText(q).then(() => toast(T('已複製')), () => {});
  }

  let down = null;   // the press being watched: { x, y, q } (q: a press on the selection, which searches for it)
  document.addEventListener('mousedown', e => {
    down = null;
    if (e.button !== 0) return;
    const q = picked();
    if (q && !e.shiftKey && onSelection(e.clientX, e.clientY)) {
      e.preventDefault();   // keeps the selection (and does not start dragging the selected text)
      down = { x: e.clientX, y: e.clientY, q };
      return;
    }
    // a press anywhere else lets go of it (a press on unselectable parts would not), except in a menu (its 複製)
    if (q && !(e.target instanceof Element && e.target.closest('.pop'))) getSelection().removeAllRanges();
    const z = zone(e.target);
    if (!z) return;
    // next to the text, or a double-click on a row (which plays it): no selection, as before
    if (!overText(z, e.clientX, e.clientY) || (e.detail > 1 && z.matches(ROW))) { e.preventDefault(); return; }
    down = { x: e.clientX, y: e.clientY };
  }, true);

  document.addEventListener('click', e => {
    const d = down; down = null;
    if (!d || e.button !== 0) return;
    const still = Math.abs(e.clientX - d.x) < 6 && Math.abs(e.clientY - d.y) < 6;
    if (d.q) { e.stopPropagation(); e.preventDefault(); if (still) search(d.q); return; }
    if (picked()) { e.stopPropagation(); e.preventDefault(); }   // the end of a selecting drag: not a click on the link / row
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
  };
})();
