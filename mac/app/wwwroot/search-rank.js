'use strict';
/* How MIKU searches the library: matching, ranking and the marks on what was found. The one copy used by the desktop
 * page (views.js) and the phone remote (remote/app.js), so a search finds the same things in the same order on both.
 * Needs search-ja.js (SearchJa). Items carry .s: their names in lower case (NFKC), as core.js norm() makes it. */
// Search ranks what matches by how well it matches: the whole name first, then a name or word that starts with what was
// typed, then the same in the artist (and for tracks, in the album), and only last a match inside a word ("ray" in "prayer").
const SEARCH_FIELDS = {
  artist: a => [[a.name, 1]],
  album: a => [[a.title, 1], [a.artist, 0.65]],
  track: t => [[t.title ?? t.name, 1], [t.artist, 0.65], [t.album && t.album.title, 0.4]],
};
// (Traditional, Simplified and Japanese forms of a character are the same: 一體 finds 一体いつから)
const searchNorm = s => { s = (s || '').toLowerCase(); return /^[\x00-\x7f]*$/.test(s) ? s : SearchJa.vfold(s.normalize('NFKC')); };
// an item's search text with the character forms folded, made once (again only if its text changes)
const searchText = item => { if (item._vs === undefined || item._vsOf !== item.s) { item._vsOf = item.s; item._vs = SearchJa.vfold(item.s); } return item._vs; };
// romaji typed ("yoru ni kakeru", "itaiitsukara", "saranghae") also finds Japanese and Korean names: each name's romaji
// key is made once per name (SearchJa caches it). The whole query without spaces is tried, and each word of 3+ letters.
// Kana, and kanji / kana mixed with romaji ("よるにかける", "天使tachi"), are read into romaji the same way; kanji alone
// are not (a Chinese name searched for would find others that only sound the same in Japanese).
function searchRomaji(terms) {
  if (!terms.length || !terms.every(t => /^[a-z0-9'\-.]+$/.test(t) || SearchJa.hasJa(t))) return null;
  if (!terms.some(t => /[a-z]/.test(t) || SearchJa.hasKana(t))) return null;
  const whole = SearchJa.foldMixed(terms.join(''));
  return whole.length >= 2 ? { whole, parts: terms.map(t => SearchJa.foldMixed(t)), runs: SearchJa.mixedRuns(terms.join('')) } : null;
}
// how well a romaji key matches: the whole name, its start, inside it
const romajiScore = (keys, q) => {
  let best = 0;
  for (const key of keys) if (q && key) best = Math.max(best, key === q ? 95 : key.startsWith(q) ? 75 : key.includes(q) ? 50 : 0);
  return best;
};
const searchWordChar = /[\p{L}\p{N}]/u;
// in Chinese / Japanese / Korean there are no spaces between words: any match counts as the start of one
const searchCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
function searchScore(text, term) {
  if (!text) return 0;
  if (text === term) return 100;
  let i = text.indexOf(term);
  if (i < 0) return 0;
  const endsWord = k => k >= text.length || !searchWordChar.test(text[k]);
  // a whole word ("Blue Ray") beats the start of a longer word ("Raymond"), which beats a match inside one ("Prayer")
  if (i === 0 && endsWord(term.length)) return 90;
  const cjk = searchCjk.test(term[0]);
  let best = i === 0 ? 75 : 20;
  for (; i >= 0 && best < 80; i = text.indexOf(term, i + 1)) {
    if (i === 0 || cjk || !searchWordChar.test(text[i - 1])) best = Math.max(best, endsWord(i + term.length) ? 80 : i === 0 ? 75 : 60);
  }
  return best;
}
function searchMatches(items, terms, limit, fields = SEARCH_FIELDS.track, typed = terms) {
  if (!terms.length || !limit) return items.slice(0, limit);
  const phrase = terms.length > 1 ? terms.join(' ') : null;
  const ro = searchRomaji(terms);
  const ranked = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const s = searchText(item);
    if (!terms.every(term => s.includes(term))) {
      if (!ro || !SearchJa.hasJa(item.s)) continue;
      const romaji = searchRomajiMatch(item, fields, terms, s, ro);
      if (romaji) ranked.push({ item, ...romaji, cased: false, index });
      continue;
    }
    const texts = fields(item);
    const name = String(texts[0][0] || '');
    for (const f of texts) f[0] = searchNorm(f[0]);
    let score = 0;
    for (const term of phrase ? [...terms, phrase] : terms) {
      // several words typed in the same order as a name ("blue bird") also count as a phrase
      let best = 0;
      for (const [text, weight] of texts) { const v = searchScore(text, term) * weight; if (v > best) best = v; }
      score += best;
    }
    // a name that has every word typed always comes before a match found only in the artist or album
    const named = terms.every(term => texts[0][0].includes(term));
    // how the name matches: the whole word ("feel"), then the start of a longer word ("feeling"), then inside one
    const tier = named ? Math.min(...terms.map(term => { const v = searchScore(texts[0][0], term); return v >= 80 ? 3 : v >= 60 ? 2 : 1; })) : 0;
    // the same kind of match: the name has it exactly as typed ("feel") before in another case ("FEEL", "Feel")
    const cased = named && typed.every(word => name.includes(word));
    ranked.push({ item, named, tier, cased, score, len: texts[0][0].length, index });
  }
  // equally good matches: the shorter name (the closer match) first, then the library's order
  // (a romaji match counts like any other: 夜に駆ける for "yoru ni kakeru" is a whole-name match)
  ranked.sort((a, b) => b.named - a.named || b.tier - a.tier || b.cased - a.cased || b.score - a.score || a.len - b.len || a.index - b.index);
  return ranked.slice(0, limit).map(r => r.item);
}
// A romaji match: the whole query (spaces ignored) in one of the names, or every word in the names, each either as
// written or (3+ letters) in romaji. Ranked like a written match: in the name before the artist / album, whole before part.
function searchRomajiMatch(item, fields, terms, s, ro) {
  const texts = fields(item).map(([text, weight]) => [String(text || ''), weight]);
  const keys = texts.map(([text]) => SearchJa.hasJa(text) ? SearchJa.keys(text).map(k => k.key) : [SearchJa.foldQuery(text)]);
  let score = 0, tier = 0, named = false;
  // (a half-typed "小sa": the written part as it is, the romaji reading what follows it)
  const whole = keys.map((k, f) => {
    const v = romajiScore(k, ro.whole);
    if (v || !ro.runs) return v;
    const at = SearchJa.findMixed(texts[f][0], ro.runs);
    return !at ? 0 : at[0] === 0 && at[1] >= texts[f][0].length ? 95 : at[0] === 0 ? 75 : 50;
  });
  if (whole.some(Boolean)) {
    for (let f = 0; f < texts.length; f++) score = Math.max(score, whole[f] * texts[f][1]);
    score *= terms.length;
    named = whole[0] > 0;
    tier = named ? (whole[0] >= 75 ? 3 : 2) : 0;
  } else {
    for (let i = 0; i < terms.length; i++) {
      const term = terms[i], part = ro.parts[i];
      let best = 0, inName = false;
      for (let f = 0; f < texts.length; f++) {
        const v = Math.max(s.includes(term) ? searchScore(searchNorm(texts[f][0]), term) : 0, part.length >= 3 ? romajiScore(keys[f], part) : 0) * texts[f][1];
        if (v > best) best = v;
        if (f === 0 && v > 0) inName = true;
      }
      if (!best) return null;
      score += best;
      named = i === 0 ? inName : named && inName;
    }
    tier = named ? 1 : 0;
  }
  return { named, tier, score, len: texts[0][0].length };
}
// Marks what was searched for in the names shown (lightly: bold, with a thin accent underline), so it's clear why each
// result is there.
function searchHighlight(root, terms, sel = '.card .t1, .card .t2, .row .tt > div, .row .al a') {
  const ro = searchRomaji(terms);
  for (const el of root.querySelectorAll(sel)) {
    for (const node of [...el.childNodes]) {
      if (node.nodeType !== 3) continue;
      const text = node.data, low = SearchJa.vfold(text.normalize('NFKC').toLowerCase());
      if (low.length !== text.length) continue;
      const spans = [];
      for (const term of terms) for (let i = low.indexOf(term); i >= 0; i = low.indexOf(term, i + term.length)) spans.push([i, i + term.length]);
      // romaji: the part of a Japanese / Korean name it was found in
      if (!spans.length && ro && SearchJa.hasJa(text)) {
        const whole = SearchJa.find(text, ro.whole) || SearchJa.findMixed(text, ro.runs);
        if (whole) spans.push(whole);
        else ro.parts.forEach(part => { const r = part.length >= 3 && SearchJa.find(text, part); if (r) spans.push(r); });
      }
      if (!spans.length) continue;
      spans.sort((a, b) => a[0] - b[0]);
      const frag = document.createDocumentFragment();
      let at = 0;
      for (const [a, b] of spans) {
        if (b <= at) continue;
        const from = Math.max(a, at);
        if (from > at) frag.append(text.slice(at, from));
        const m = document.createElement('mark');
        m.className = 'hit';
        m.textContent = text.slice(from, b);
        frag.append(m);
        at = b;
      }
      frag.append(text.slice(at));
      node.replaceWith(frag);
    }
  }
}
