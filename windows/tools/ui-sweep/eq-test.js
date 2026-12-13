// The DSP panel's EQ card in a real browser with the mock host (mock.js): the 基礎 view's 15 sliders and the 進階 view
// without an extension (MIKU's own curve). Run by tools/regress.sh (step 2c).
//   node eq-test.js [wwwroot] [webkit|chromium]
const fs = require('fs'), path = require('path');
const root = process.argv[2] || path.join(__dirname, '..', '..', 'wwwroot'), engine = process.argv[3] || 'webkit';
const mock = fs.readFileSync(path.join(__dirname, 'mock.js'), 'utf8');
const pw = require('playwright');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json' };

(async () => {
  // (where Playwright's own Chromium is not installed, the system's Chrome: the same fallback as sweep.js)
  const launch = e => pw[e].launch(e === 'chromium' && fs.existsSync('/usr/bin/google-chrome') ? { executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--font-render-hinting=none'] } : {});
  let b; try { b = await launch(engine); } catch { b = await launch(engine === 'webkit' ? 'chromium' : 'webkit'); }
  const page = await (await b.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  await page.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.hostname !== 'miku.test') return route.fulfill({ status: 404, body: '' });
    let p = decodeURIComponent(u.pathname); if (p === '/') p = '/index.html';
    const f = path.join(root, p);
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) return route.fulfill({ status: 404, body: '' });
    route.fulfill({ status: 200, contentType: MIME[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) });
  });
  await page.addInitScript(mock => { localStorage.setItem('miku.dsp.eqView', 'basic'); (0, eval)(mock); }, mock);
  await page.goto('http://miku.test/index.html?ui={}&platform=windows&play=1#/home', { waitUntil: 'load' });
  await page.waitForTimeout(1200);
  await page.evaluate(() => { localStorage.setItem('miku.dsp.full', '0'); Drawer.toggle('dsp'); });
  await page.waitForTimeout(500);
  // Layout is checked once nothing in the panel is still moving (the entrance and 放大's morph run for over a second;
  // WebKit was measured mid-transform at 500 ms, 12-02); what the animations themselves do is checked apart (motion).
  const settle = async () => {
    await page.evaluate(() => Promise.race([new Promise(r => setTimeout(r, 4000)),
      (async () => { for (let i = 0; i < 3; i++) { await Promise.all(document.getAnimations().filter(a => a.effect && a.effect.getComputedTiming().endTime !== Infinity).map(a => a.finished.catch(() => { }))); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); } })()]));
  };
  await settle();
  // A new window size, and the panel as drawn for it: 放大 draws itself again 200 ms after the resize rests, so a fixed
  // wait raced it (WebKit, Codex 12-02); the node that was there is gone once the new one is in.
  const resize = async (width, height) => {
    const was = page.viewportSize();
    if (was.width === width && was.height === height) return;
    await page.evaluate(() => { window.__old = Drawer.open === 'dsp' && Dsp.full ? document.querySelector('#dsp-body .dsp-status') : null; });
    await page.setViewportSize({ width, height });
    await page.waitForFunction(() => !window.__old || !window.__old.isConnected, null, { timeout: 5000 });
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  };
  // Host calls made from here on (real clicks on the bar)
  await page.evaluate(() => { window.__hc = []; const c = Host.call; Host.call = function (m, a) { window.__hc.push(m); return c.apply(this, arguments); }; });
  let bad = 0;
  const check = (ok, name, info = '') => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${info ? ': ' + info : ''}`); };
  // the side panel only switches (user 12-01: 「小視窗的時候基本上直直地顯示卡片就好」「小視窗只能決定開關」): the small
  // cards one under another, each with its icon and its switch, no settings card shown. Five cards (12-02: 「合併一些鏈路」, 「6 張：只併最明顯的」; a module adds 進階效果):
  // EQ (with its preamp), 響度, Crossfeed, 聲道, 輸出 (the volume and the limiter); 輸出 lists its
  // effects that have a switch, a switch each
  const side = () => page.evaluate(() => {
    const d = document.querySelector('#dsp'), ns = [...d.querySelectorAll('.dsp-status .dsp-chain .dsp-node')], r = ns.map(n => n.getBoundingClientRect());
    return { full: d.classList.contains('full'), n: ns.length, col: r.every((x, i) => !i || (x.top >= r[i - 1].bottom - 1 && Math.abs(x.left - r[0].left) < 1)),
      icons: ns.filter(n => n.querySelector('.dsp-node-ic')).length, sws: ns.filter(n => n.querySelector('.dsp-node-sw')).map(n => n.dataset.stage).join(),
      names: ns.map(n => n.querySelector('b').textContent).join(), parts: ns.map(n => [...n.querySelectorAll('.dsp-node-part')].map(p => p.textContent).join('+')).filter(Boolean).join(), title: d.querySelector('.drawer-head h2').textContent,
      shown: [...d.querySelectorAll('.dsp-card, .dsp-group')].filter(c => c.offsetParent).length, inside: r.every(x => x.right <= d.getBoundingClientRect().right + 0.5) };
  });
  const s0 = await side();
  check(!s0.full && s0.n === 5 && s0.col && s0.icons === 5 && s0.names === 'EQ,響度,Crossfeed,聲道,輸出' && s0.sws === 'eq,loud,cf,out' && s0.parts === '限制器' && s0.title === 'DSP' && s0.shown === 0 && s0.inside,
    'side panel: five small cards in a column (EQ, 響度, Crossfeed, 聲道, 輸出) with icons and switches, no settings', JSON.stringify(s0));
  const cfSw = '.dsp-chain .dsp-node[data-stage="cf"] .dsp-node-sw';
  await page.click(cfSw); await page.waitForTimeout(300);
  const s1 = await page.evaluate(() => ({ cf: Dsp.cfg.crossfeed.on, full: document.querySelector('#dsp').classList.contains('full'),
    on: document.querySelector('.dsp-chain .dsp-node[data-stage="cf"]').classList.contains('on'), sw: document.querySelector('.dsp-chain .dsp-node[data-stage="cf"] .dsp-node-sw').classList.contains('on') }));
  check(s1.cf && !s1.full && s1.on && s1.sw, 'side panel: Crossfeed\'s switch turns it on, the card lights, the panel stays small', JSON.stringify(s1));
  await page.click(cfSw); await page.waitForTimeout(300);
  const s1b = await page.evaluate(() => ({ cf: Dsp.cfg.crossfeed.on, cls: document.querySelector('.dsp-chain .dsp-node[data-stage="cf"]').className }));
  check(!s1b.cf && /\bdark\b/.test(s1b.cls), 'side panel: …and off again, Crossfeed is dim', JSON.stringify(s1b));
  // a double-click on a small card with one switch switches it, and does not open 放大 (user 12-01: 「卡片點兩下可以開關」)
  await page.dblclick('.dsp-chain .dsp-node[data-stage="loud"] .dsp-node-h'); await page.waitForTimeout(500);
  const d1 = await page.evaluate(() => ({ on: Dsp.cfg.loudnessOn, full: document.querySelector('#dsp').classList.contains('full') }));
  await page.dblclick('.dsp-chain .dsp-node[data-stage="loud"] .dsp-node-h'); await page.waitForTimeout(500);
  const d2 = await page.evaluate(() => ({ on: Dsp.cfg.loudnessOn, full: document.querySelector('#dsp').classList.contains('full') }));
  check(d1.on && !d1.full && !d2.on && !d2.full, 'a double-click on a small card switches it (on, off), the panel stays small', JSON.stringify([d1, d2]));
  // 整組存檔 (user 12-01: 「dsp應該要有好幾個存檔吧」; 12-02: 「這應該是一個下拉選單」「整組存檔應該要在整個dsp介面最上面」):
  // a dropdown in the panel's head; its menu saves every setting under a name, lists the saves (a click: back to
  // one), renames and deletes the one picked
  const ask = async name => { await page.waitForSelector('.pl-name .pick-q'); await page.fill('.pl-name .pick-q', name); await page.keyboard.press('Enter'); await page.waitForTimeout(300); };
  const dd = async (sel, pick) => {   // open a save dropdown, click the item whose text contains `pick` (or the item with that key)
    await page.click(sel + ' .dsp-slot-pick'); await page.waitForTimeout(250);
    await page.evaluate(pick => { const bs = [...document.querySelectorAll('.menu button')]; (bs.find(b => b.dataset.key === pick) || bs.find(b => b.textContent.trim() === pick) || bs.find(b => b.textContent.includes(pick))).click(); }, pick);
    await page.waitForTimeout(250);
  };
  const top = await page.evaluate(() => { const s = document.querySelector('#dsp-allslots'); return { inHead: !!s && !!s.closest('#dsp .drawer-head'), notInBody: !document.querySelector('#dsp-body .dsp-slots[data-slots="all"]') }; });
  check(top.inHead && top.notInBody, '整組存檔 is a dropdown at the very top, in the panel head', JSON.stringify(top));
  await dd('#dsp-allslots', 'new'); await ask('夜晚');
  await page.evaluate(() => { Dsp.cfg.crossfeed.on = true; Dsp.cfg.width = 150; Dsp.cfg.loudnessOn = true; Dsp.render(); });
  const mod = await page.evaluate(() => document.querySelector('#dsp-allslots .dsp-slot-n').textContent);
  await dd('#dsp-allslots', 'new'); await ask('白天');
  const a0 = await page.evaluate(() => ({ btn: document.querySelector('#dsp-allslots .dsp-slot-pick').textContent + (document.querySelector('#dsp-allslots .dsp-slot-pick').classList.contains('on') ? '*' : ''), saved: (App.settings.dspSlots.all || []).map(x => x.name).join() }));
  await dd('#dsp-allslots', '夜晚');
  const a1 = await page.evaluate(() => ({ cf: Dsp.cfg.crossfeed.on, w: Dsp.cfg.width, loud: Dsp.cfg.loudnessOn, btn: document.querySelector('#dsp-allslots .dsp-slot-n').textContent }));
  check(mod === '夜晚（已修改）' && a0.btn === '整組存檔白天*' && a0.saved === '夜晚,白天' && !a1.cf && a1.w === 100 && !a1.loud && a1.btn === '夜晚', '整組存檔: two saves, picking the first brings every setting back (and the button names it; a change: 已修改)', JSON.stringify([mod, a0, a1]));
  // rename, delete the one picked (a click on the toast: back)
  await dd('#dsp-allslots', 'rename'); await ask('夜晚2');
  await dd('#dsp-allslots', 'delete');
  const a2 = await page.evaluate(() => (App.settings.dspSlots.all || []).map(x => x.name).join());
  await page.evaluate(() => [...document.querySelectorAll('.toast')].pop().click()); await page.waitForTimeout(250);
  const a3 = await page.evaluate(() => (App.settings.dspSlots.all || []).map(x => x.name).join());
  check(a2 === '白天' && a3 === '夜晚2,白天', '整組存檔: rename, delete, the toast undoes the delete', `${a2} → ${a3}`);
  // a name already taken never replaces that save (Codex 12-02: renaming 白天 to 夜晚 dropped the old 夜晚 without a word):
  // a rename or a new save onto a taken name keeps both (… (2)); only 用目前的設定覆蓋 replaces one
  const keepSlots = await page.evaluate(() => JSON.stringify(App.settings.dspSlots));
  await dd('#dsp-allslots', '白天');
  await dd('#dsp-allslots', 'rename'); await ask('夜晚2');
  const nm1 = await page.evaluate(() => (App.settings.dspSlots.all || []).map(x => x.name + ':' + x.v.cfg.width).join());
  await dd('#dsp-allslots', 'new'); await ask('夜晚2');
  const nm2 = await page.evaluate(() => ({ names: (App.settings.dspSlots.all || []).map(x => x.name + ':' + x.v.cfg.width).join(), toast: [...document.querySelectorAll('.toast')].pop()?.textContent || '' }));
  check(nm1 === '夜晚2:100,夜晚2 (2):150' && nm2.names === '夜晚2:100,夜晚2 (2):150,夜晚2 (3):150' && /夜晚2 \(3\)/.test(nm2.toast), '整組存檔: a rename or a new save onto a taken name keeps both saves', JSON.stringify([nm1, nm2]));
  await page.evaluate(k => { const d = JSON.parse(k); Dsp.slotSave('all', d.all); Dsp.allApply(d.all[0].v); Dsp.push(); Dsp.render(); }, keepSlots);
  // the keyboard on a dropdown: Enter opens it with the focus on an item, ↓ ↑ move, Esc closes and the button has the focus again
  await page.keyboard.press('Tab');   // (keyboard modality, so :focus-visible holds)
  await page.evaluate(() => document.querySelector('#dsp-allslots .dsp-slot-pick').focus());
  await page.keyboard.press('Enter'); await page.waitForTimeout(250);
  const k0 = await page.evaluate(() => { const a = document.activeElement; return { in: !!a.closest('.menu'), t: a.textContent.trim(), n: document.querySelectorAll('.menu button').length }; });
  await page.keyboard.press('ArrowDown'); await page.waitForTimeout(60);
  const k1 = await page.evaluate(() => document.activeElement.textContent.trim());
  await page.keyboard.press('End'); await page.waitForTimeout(60);
  const k2 = await page.evaluate(() => document.activeElement.dataset.key || '');
  await page.keyboard.press('ArrowDown'); await page.waitForTimeout(60);   // wraps to the first
  const k3 = await page.evaluate(() => document.activeElement.textContent.trim());
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);
  const k4 = await page.evaluate(() => ({ menu: !!document.querySelector('.pop .menu') && !!Popover.el, back: document.activeElement === document.querySelector('#dsp-allslots .dsp-slot-pick'), open: Drawer.open }));
  // …a pick with Enter: the save is taken and the (redrawn) button has the focus
  await page.keyboard.press('Enter'); await page.waitForTimeout(250);
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter'); await page.waitForTimeout(300);
  const k5 = await page.evaluate(() => ({ back: document.activeElement === document.querySelector('#dsp-allslots .dsp-slot-pick'), btn: document.querySelector('#dsp-allslots .dsp-slot-n')?.textContent, w: Dsp.cfg.width }));
  check(k0.in && k0.t === '夜晚2' && k1 === '白天' && k2 === 'delete' && k3 === '夜晚2' && !k4.menu && k4.back && k4.open === 'dsp' && k5.back && k5.btn === '白天' && k5.w === 150,
    'dropdown by keyboard: Enter opens with the focus inside, ↓ / End / wrap move, Esc closes and gives the focus back, Enter picks', JSON.stringify([k0, k1, k2, k3, k4, k5]));
  await page.evaluate(k => { const d = JSON.parse(k); Dsp.allApply(d.all[0].v); Dsp.push(); Dsp.render(); document.activeElement.blur(); }, keepSlots);
  // the playback bar stays usable with the panel open (12-02: 「調dsp的時候下面的播放應該也要能夠運作」)
  const barHit = async () => page.evaluate(() => ['#b-play', '#b-seek', '#b-dsp'].map(sel => { const el = document.querySelector(sel); if (!el) return sel + ':none'; const b = el.getBoundingClientRect(), hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return hit && (hit === el || el.contains(hit)) ? 'ok' : sel + ':' + (hit && (hit.id || hit.className)); }).join());
  const bh = await barHit();
  check(bh === 'ok,ok,ok', 'side panel open: the playback bar is not under the scrim', bh);
  // …with real clicks: play / pause, next and a drag on the seek bar reach the player, and the panel stays as it is
  const barUse = async () => {
    const mid = async sel => page.evaluate(sel => { const r = document.querySelector(sel).getBoundingClientRect(); return [r.left, r.top + r.height / 2, r.width]; }, sel);
    await page.evaluate(() => { window.__hc.length = 0; });
    for (const sel of ['#b-play', '#b-next']) { const [x, y, w] = await mid(sel); await page.mouse.click(x + w / 2, y); await page.waitForTimeout(80); }
    const [sx, sy, sw] = await mid('#b-seek');
    await page.mouse.move(sx + sw * 0.3, sy); await page.mouse.down(); await page.mouse.move(sx + sw * 0.45, sy, { steps: 4 }); await page.mouse.move(sx + sw * 0.6, sy, { steps: 4 }); await page.mouse.up();
    await page.waitForTimeout(120);
    return page.evaluate(() => ({ calls: window.__hc.filter(m => /^(toggle|next|seek)$/.test(m)).join(), open: Drawer.open, full: document.querySelector('#dsp').classList.contains('full'), sel: (document.querySelector('#dsp .dsp-node.sel') || {}).dataset?.stage || '' }));
  };
  const use1 = await barUse();
  check(use1.calls === 'toggle,next,seek' && use1.open === 'dsp' && !use1.full, 'side panel open: real clicks on play, next and a seek drag work, the panel stays open', JSON.stringify(use1));
  // a click on a small card: 放大 on that stage (user 12-01: 「用戶按下去後自動轉成大視窗」)
  await page.click('.dsp-chain .dsp-node[data-stage="eq"] .dsp-node-h'); await page.waitForTimeout(600);
  const s2 = await page.evaluate(() => ({ cf: Dsp.cfg.crossfeed.on, full: document.querySelector('#dsp').classList.contains('full'), stage: localStorage.getItem('miku.dsp.stage'),
    shown: [...document.querySelectorAll('#dsp .dsp-card')].filter(c => c.offsetParent).map(c => c.dataset.key).join() }));
  check(!s2.cf && s2.full && s2.stage === 'eq' && s2.shown === 'eq,preamp', 'side panel: a click on the EQ card opens 放大 on the EQ (its card, and its preamp under it)', JSON.stringify(s2));
  const st = () => page.evaluate(() => ({ graphic: isGraphic(Dsp.cfg.bands), n: Dsp.cfg.bands.length, gains: Dsp.cfg.bands.map(b => b.gain), undo: !!document.querySelector('.geq-note'), fc: Dsp.cfg.bands.map(b => b.fc).join('/') }));
  const tracks = await page.$$('.geq-plot .geq-track');
  check(tracks.length === 15 && (await page.$$('.geq-all .geq-track')).length === 1, '基礎 shows 15 sliders and 整體 beside them', String(tracks.length));
  let s = await st();
  check(!s.graphic && s.n === 4, 'the bands stay as they were until a slider moves', s.fc);
  // drag the 1 kHz slider to the top
  const r = await tracks[8].boundingBox();
  await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2); await page.mouse.down();
  await page.mouse.move(r.x + r.width / 2, r.y + 2, { steps: 4 }); await page.mouse.up();
  await page.waitForTimeout(300);
  s = await st();
  check(s.graphic && s.gains[8] >= 11, 'a slider moved: 15 bands, 1 kHz up', `graphic ${s.graphic}, 1k ${s.gains[8]}`);
  check(s.undo, 'a way back (復原) is offered');
  await page.evaluate(() => [...document.querySelectorAll('.geq-note button')].find(x => x.textContent === '復原').click());
  await page.waitForTimeout(300);
  s = await st();
  check(!s.graphic && s.n === 4, '復原 brings the bands back', s.fc);
  // a preset in 基礎 becomes slider positions
  // (the built-in presets: chips in the card beside 基礎 / 進階, where they were, 12-02 「平直溫暖這些選項一樣放在原本的地方」;
  // the dropdown beside the title: the user's own saves only, 「各種存檔欄位請都移到主題旁邊」; no caption beside the tabs,
  // 「很多旁邊根本不用寫這些小字」)
  const ph = await page.evaluate(() => {
    const card = document.querySelector('.dsp-card[data-key="eq"]'), b = card.querySelector('.dsp-preset-pick'), row = card.querySelector('.dsp-eqview');
    return { dd: !!b && !!b.closest('h3'), noSave: !card.querySelector('.dsp-actions .btn:not(.ghost)'), chips: [...row.querySelectorAll('.dsp-builtins .chip:not(.dsp-custom)')].map(c => c.textContent).join(),
      caption: !!row.querySelector('.dsp-eqview-t'), lead: !!document.querySelector('#dsp .dsp-lead') };
  });
  check(ph.dd && ph.noSave && ph.chips === '平直,低頻增強,溫暖,人聲清晰,高頻柔和,V 型' && !ph.caption && !ph.lead, 'EQ: the built-in presets are chips beside the tabs, the saves a dropdown in the title row, no captions', JSON.stringify(ph));
  // the dropdown: 新增存檔 always makes a new save (a name taken, a built-in's too, gets a number), the built-ins are not in it
  const eqNew = async name => { await page.click('.dsp-card[data-key="eq"] .dsp-preset-pick'); await page.waitForTimeout(250); await page.evaluate(() => document.querySelector('.menu button[data-key="new"]').click()); await ask(name); };
  await page.evaluate(() => Dsp.set(c => { c.bands = [{ on: true, type: 'PK', fc: 1000, gain: 3, q: 1 }]; c.presetName = ''; }, true));
  await eqNew('我的'); 
  await page.evaluate(() => Dsp.set(c => { c.bands = [{ on: true, type: 'PK', fc: 1000, gain: -3, q: 1 }]; c.presetName = ''; }, true));
  await eqNew('我的'); await eqNew('溫暖');
  await page.click('.dsp-card[data-key="eq"] .dsp-preset-pick'); await page.waitForTimeout(250);
  const pm = await page.evaluate(() => ({ saved: (App.settings.presets || []).map(p => p.name + ':' + p.bands[0].gain).join(), menu: [...document.querySelectorAll('.menu button')].map(b => b.dataset.key || b.textContent.trim()).join(),
    btn: document.querySelector('.dsp-preset-pick .dsp-slot-n').textContent }));
  await page.keyboard.press('Escape'); await page.waitForTimeout(250);
  check(pm.saved === '我的:3,我的 (2):-3,溫暖 (2):-3' && pm.menu === 'p:我的,p:我的 (2),p:溫暖 (2),new,rename,delete' && pm.btn === '溫暖 (2)',
    'EQ saves: 新增存檔 never replaces one (我的, 我的 (2), 溫暖 (2)); the menu lists only the user\'s own', JSON.stringify(pm));
  // …a rename onto a taken name keeps both; 覆蓋 is the way to replace (offered once the EQ differs)
  await page.click('.dsp-card[data-key="eq"] .dsp-preset-pick'); await page.waitForTimeout(250);
  await page.evaluate(() => document.querySelector('.menu button[data-key="rename"]').click()); await ask('我的');
  await page.evaluate(() => Dsp.set(c => { c.bands = [{ on: true, type: 'PK', fc: 1000, gain: 5, q: 1 }]; c.presetName = ''; }, true));
  await page.click('.dsp-card[data-key="eq"] .dsp-preset-pick'); await page.waitForTimeout(250);
  const pm2 = await page.evaluate(() => { const o = document.querySelector('.menu button[data-key="over"]'); const t = o ? o.textContent.trim() : ''; if (o) o.click(); return t; });
  await page.waitForTimeout(250);
  const pm3 = await page.evaluate(() => (App.settings.presets || []).map(p => p.name + ':' + p.bands[0].gain).join());
  check(/我的 \(3\)/.test(pm2) && pm3 === '我的:3,我的 (2):-3,我的 (3):5', 'EQ saves: a rename onto a taken name keeps both; 覆蓋 replaces the one picked', pm2 + ' → ' + pm3);
  await page.evaluate(() => { App.settings.presets = []; Host.call('presets', []); Dsp.eqPicked = ''; Dsp.render(); });
  // Saved data from before 12-02: a save of the user's own called 溫暖 (1234 Hz +7 dB), chosen. It stays in the dropdown
  // under its name beside the built-in 溫暖 chip; each of the two puts its own curve on, and each time only the one
  // chosen is marked (Codex 12-02: the save was kept in the settings but could no longer be picked)
  const legacy = [{ name: '溫暖', preampDb: 0, bands: [{ on: true, type: 'PK', fc: 1234, gain: 7, q: 1.2 }] }];
  const lg = () => page.evaluate(() => {
    const g = k => Math.round(curveDb(Dsp.cfg.bands, k) * 10) / 10, pick = document.querySelector('.dsp-card[data-key="eq"] .dsp-preset-pick');
    return { at1234: g(1234), at150: g(150), name: Dsp.cfg.presetName, dd: pick.querySelector('.dsp-slot-n').textContent, ddOn: pick.classList.contains('on'),
      chip: [...document.querySelectorAll('.dsp-builtins .chip.on')].map(c => c.textContent).join(), saved: (App.settings.presets || []).map(p => p.name + ':' + p.bands[0].fc).join() };
  });
  const lgMenu = async () => { await page.click('.dsp-card[data-key="eq"] .dsp-preset-pick'); await page.waitForTimeout(250);
    const m = await page.evaluate(() => [...document.querySelectorAll('.menu button')].map(b => (b.dataset.key || '') + (b.classList.contains('selected') || b.getAttribute('aria-checked') === 'true' ? '*' : '')).join()); return m; };
  const lgPick = async () => { await page.evaluate(() => document.querySelector('.menu button[data-key="p:溫暖"]').click()); await page.waitForTimeout(300); };
  for (const view of ['adv', 'basic']) {
    await page.evaluate(([legacy, view]) => { localStorage.removeItem('miku.dsp.eqOwn'); Dsp.eqOwn = undefined; Dsp.eqPicked = '';
      if (window.__adv === undefined) window.__adv = !!App.settings.advancedDsp; App.settings.advancedDsp = true; Dsp.setEqView(view);
      App.settings.presets = JSON.parse(JSON.stringify(legacy));
      Dsp.set(c => { c.bands = view === 'basic' ? geqBands(geqFit(legacy[0].bands)) : JSON.parse(JSON.stringify(legacy[0].bands)); c.presetName = '溫暖'; c.eqOn = true; }, true); Dsp.render(); }, [legacy, view]);
    await page.waitForTimeout(300);
    const l0 = await lg(), m0 = await lgMenu(); await page.keyboard.press('Escape'); await page.waitForTimeout(250);
    await page.click('.dsp-card[data-key="eq"] .dsp-builtins .chip[data-name="溫暖"]'); await page.waitForTimeout(300);
    await page.evaluate(() => { Dsp.cfg.autoPreamp = false; Dsp.cfg.preampDb = -5; });
    const l1 = await lg(), m1 = await lgMenu();
    await lgPick();
    const l2 = await lg();
    check(await page.evaluate(() => Dsp.cfg.autoPreamp === false && Dsp.cfg.preampDb === -5), 'legacy zero keeps manual gain in ' + view);
    await page.evaluate(() => { Dsp.cfg.autoPreamp = true; Dsp.cfg.preampDb = -3; Dsp.render(); });
    await lgMenu(); await lgPick();
    check(await page.evaluate(() => Dsp.cfg.autoPreamp === true && Dsp.cfg.preampDb === -3), 'legacy zero keeps automatic mode in ' + view);
    for (const [preset, auto, label] of [
      [{ preampDb: -4.8 }, false, 'legacy negative gain'],
      [{ preampDb: 3.2, autoPreamp: null }, false, 'legacy positive gain with null mode'],
      [{ preampDb: -4.8, autoPreamp: true }, true, 'explicit automatic mode'],
      [{ preampDb: 0, autoPreamp: false }, false, 'explicit manual zero'],
    ]) {
      await page.evaluate(([base, preset, auto]) => {
        App.settings.presets[0] = { ...base, ...preset };
        Dsp.cfg.autoPreamp = !auto; Dsp.cfg.preampDb = -5; Dsp.render();
      }, [legacy[0], preset, auto]);
      await lgMenu(); await lgPick();
      check(await page.evaluate(([auto, gain]) => Dsp.cfg.autoPreamp === auto && Dsp.cfg.preampDb === gain,
        [auto, preset.preampDb]), label + ' restores in ' + view);
    }
    // …as after a restart (what was picked last is remembered), and the built-in again
    await page.evaluate(() => { Dsp.eqOwn = undefined; Dsp.render(); }); await page.waitForTimeout(200);
    const l3 = await lg();
    await page.click('.dsp-card[data-key="eq"] .dsp-builtins .chip[data-name="溫暖"]'); await page.waitForTimeout(300);
    await page.evaluate(() => { Dsp.eqOwn = undefined; Dsp.render(); }); await page.waitForTimeout(200);
    const l4 = await lg();
    const mine = l => l.at1234 > 3 && l.at150 < 0.5 && l.name === '溫暖' && l.dd === '溫暖' && l.ddOn && l.chip === '';
    const built = l => l.at1234 < 0.5 && l.at150 > 0.5 && l.name === '溫暖' && l.dd === '' && !l.ddOn && l.chip === '溫暖';
    check(mine(l0) && /^p:溫暖\*,/.test(m0) && built(l1) && /^p:溫暖,/.test(m1) && mine(l2) && mine(l3) && built(l4) && l4.saved === '溫暖:1234',
      `an old save called 溫暖 (${view}): shown and chosen after the upgrade; the chip and the save each put their own curve on, only the one chosen is marked`, JSON.stringify([l0, m0, l1, m1, l2, l3, l4]));
  }
  // …renamed or deleted while the built-in 溫暖 is the one chosen: the built-in stays chosen; the save is the one that changes
  await page.click('.dsp-card[data-key="eq"] .dsp-preset-pick'); await page.waitForTimeout(250);
  await lgPick();
  await page.click('.dsp-card[data-key="eq"] .dsp-builtins .chip[data-name="溫暖"]'); await page.waitForTimeout(300);
  await page.evaluate(() => { Dsp.eqPicked = '溫暖'; }); await page.click('.dsp-card[data-key="eq"] .dsp-preset-pick'); await page.waitForTimeout(250);
  const lr0 = await page.evaluate(() => { const r = document.querySelector('.menu button[data-key="rename"]'); if (r) r.click(); return !!r; });
  if (lr0) await ask('我的溫暖'); else { await page.keyboard.press('Escape'); await page.waitForTimeout(250); }
  const lr = await lg();
  check(lr0 && lr.saved === '我的溫暖:1234' && lr.name === '溫暖' && lr.chip === '溫暖' && lr.at1234 < 1, 'the old 溫暖 renamed while the built-in is chosen: the built-in stays chosen', JSON.stringify(lr));
  await page.evaluate(() => { App.settings.advancedDsp = window.__adv; Dsp.setEqView('basic'); localStorage.removeItem('miku.dsp.eqOwn'); Dsp.eqOwn = undefined; App.settings.presets = []; Host.call('presets', []); Dsp.eqPicked = ''; Dsp.render(); });
  await page.waitForTimeout(200);
  await page.click('.dsp-card[data-key="eq"] .dsp-builtins .chip[data-name="低頻增強"]');
  await page.waitForTimeout(300);
  s = await st();
  check(s.graphic && s.gains[1] > 2 && Math.abs(s.gains[10]) < 1, 'a preset in 基礎: slider positions of its curve', s.gains.join(' '));
  const level = await page.evaluate(() => {
    const pick = n => document.querySelectorAll('.dsp-strength button')[n].click();
    const gains = () => Dsp.cfg.bands.map(b => b.gain);
    const full = gains();
    pick(0); const light = gains();
    pick(1); const half = gains();
    pick(2); const back = gains();
    Dsp.cfg.autoPreamp = false; Dsp.cfg.preampDb = -5;
    document.querySelector('.dsp-builtins [data-name="平直"]').click();
    const flat = Dsp.cfg.preampDb;
    document.querySelector('.dsp-builtins [data-name="低頻增強"]').click();
    const kept = flat === -5 && !Dsp.cfg.autoPreamp && Dsp.cfg.preampDb === -5;
    Dsp.set(c => { c.autoPreamp = true; c.preampDb = 0; });
    return { kept, exact: full.every((v,i) => back[i] === v && Math.abs(light[i] - v/4) <= .051 && Math.abs(half[i] - v/2) <= .051) };
  });
  check(level.kept && level.exact, 'built-ins keep manual preamp; strength always uses the original curve', JSON.stringify(level));
  await page.waitForTimeout(300);
  // keys and a double-click
  await page.locator('.geq-track').nth(12).focus();
  await page.keyboard.press('ArrowUp'); await page.waitForTimeout(200);
  s = await st();
  check(s.gains[12] === 0.5, 'arrow up: +0.5 dB', String(s.gains[12]));
  const t12 = (await page.$$('.geq-track'))[12], r12 = await t12.boundingBox();
  await page.mouse.dblclick(r12.x + r12.width / 2, r12.y + r12.height / 2); await page.waitForTimeout(300);
  s = await st();
  check(s.gains[12] === 0, 'double-click: back to 0', String(s.gains[12]));
  // easier sliders: grabbed a little off the knob, a drag moves it from where it was (no jump); the whole column takes
  // the pointer (here: the frequency under the track); held at 0 for the first pixels; Shift: 0.1 dB at a quarter speed
  const col = async k => { const t = (await page.$$('.geq-track'))[k]; await (await page.$$('.geq-f'))[k].scrollIntoViewIfNeeded(); return { r: await t.boundingBox(), f: await (await page.$$('.geq-f'))[k].boundingBox() }; };
  const drag = async (x, y, dy, mods = []) => {
    await page.mouse.move(x, y); for (const m of mods) await page.keyboard.down(m);
    await page.mouse.down(); await page.mouse.move(x, y - dy, { steps: 5 }); await page.mouse.up();
    for (const m of mods) await page.keyboard.up(m);
    await page.waitForTimeout(250);
  };
  await page.evaluate(() => document.querySelectorAll('.geq-track')[5].focus());
  await page.keyboard.press('PageUp'); await page.keyboard.press('PageUp'); await page.waitForTimeout(250);   // 250 Hz at +6
  let c5 = await col(5);
  const knobY = c5.r.y + c5.r.height / 2 - 6 / 12 * c5.r.height / 2;
  await drag(c5.r.x + c5.r.width / 2, knobY + 8, 17);
  s = await st();
  const want = 6 + 17 * 24 / c5.r.height;
  check(Math.abs(s.gains[5] - want) <= 0.5, 'grabbed off-centre and dragged: moves from where it was, no jump', `${s.gains[5]} (want ≈ ${want.toFixed(1)})`);
  const c6 = await col(6);
  await drag(c6.f.x + c6.f.width / 2, c6.f.y + c6.f.height / 2, 6 * c6.r.height / 24);
  s = await st();
  check(s.gains[6] >= 5.5 && s.gains[6] <= 6.5, 'the whole column takes the pointer (dragged from its frequency label)', String(s.gains[6]));
  const c7 = await col(7);
  await drag(c7.r.x + c7.r.width / 2, c7.r.y + c7.r.height / 2, 3.4);
  s = await st();
  check(s.gains[7] === 0, 'held at 0 for the first pixels', String(s.gains[7]));
  await drag(c7.r.x + c7.r.width / 2, c7.r.y + c7.r.height / 2, 20, ['Shift']);
  s = await st();
  const fineWant = 20 * 24 / c7.r.height / 4;
  check(Math.abs(s.gains[7] - fineWant) <= 0.15 && Math.round(s.gains[7] * 2) !== s.gains[7] * 2, 'Shift: 0.1 dB steps at a quarter of the speed', `${s.gains[7]} (want ≈ ${fineWant.toFixed(2)})`);
  // the wheel over a fader scrolls the panel, the value stays (user 12-01: 「這裡不應該可以用滾輪拖動條」)
  // (in a window short enough for the panel to scroll: at 900 px the EQ now fits whole)
  await resize(1280, 640);
  c5 = await col(9);
  await page.mouse.move(c5.r.x + c5.r.width / 2, c5.r.y + c5.r.height / 2);
  const g9 = (await st()).gains[9];
  const sc9 = await page.evaluate(() => document.querySelector('#dsp-body').scrollTop);
  await page.mouse.wheel(0, sc9 > 0 ? -100 : 100); await page.waitForTimeout(500);
  const g9a = (await st()).gains[9], sc9a = await page.evaluate(() => document.querySelector('#dsp-body').scrollTop);
  check(g9a === g9 && sc9a !== sc9, 'wheel over a fader: the panel scrolls, the value stays', `${g9} → ${g9a}, scroll ${sc9} → ${sc9a}`);
  await page.evaluate(() => { document.querySelector('#dsp-body').scrollTop = 0; });
  await resize(1280, 900);
  await page.evaluate(() => { document.querySelector('#dsp-body').scrollTop = 0; }); await page.waitForTimeout(200);
  // a typed value: Enter takes it (0.1 dB, held to ±12), Esc keeps the old one
  const typeAt = async (k, text, key) => {
    await (await page.$$('.geq-v'))[k].click();
    await page.waitForSelector('.geq-v .typein-box');
    await page.fill('.geq-v .typein-box', text); await page.keyboard.press(key);
    await page.waitForTimeout(300);
  };
  await typeAt(10, '-3.7', 'Enter');
  s = await st();
  check(s.gains[10] === -3.7, 'typed −3.7 + Enter: −3.7 dB', String(s.gains[10]));
  await typeAt(10, '5', 'Escape');
  s = await st();
  check(s.gains[10] === -3.7 && !(await page.$('.typein-box')), 'typed + Esc: unchanged', String(s.gains[10]));
  await typeAt(11, '30', 'Enter');
  s = await st();
  check(s.gains[11] === 12, 'typed 30: held to +12', String(s.gains[11]));
  // the other sliders' values take typed numbers too (on their steps; a slider showing a word at some point: still)
  await page.evaluate(() => { Dsp.cfg.crossfeed.on = true; Dsp.cfg.width = 150; Dsp.setOpen('cf', true); Dsp.setOpen('ch', true); Dsp.render(); Dsp.setFullSel('cf'); });
  await page.waitForTimeout(300);
  const typeRow = async (sel, text) => {
    await page.click(sel);
    await page.waitForSelector('.dsp-row .typein-box');
    await page.fill('.dsp-row .typein-box', text); await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
  };
  await typeRow('.dsp-card[data-key="cf"] .dsp-row .v.typein', '1234');
  const cfFc = await page.evaluate(() => Dsp.cfg.crossfeed.fc);
  check(cfFc === 1230, 'Crossfeed frequency typed 1234: 1230 Hz (its 10 Hz steps)', String(cfFc));
  // each effect its own saves (user 12-01: 「各種參數也要有分別存檔位」): Crossfeed
  await page.evaluate(() => Dsp.setFullSel('cf')); await page.waitForTimeout(300);
  await dd('.dsp-card[data-key="cf"] .dsp-slots', 'new'); await ask('cf1');
  await page.evaluate(() => { Dsp.cfg.crossfeed.fc = 900; Dsp.render(); });
  await dd('.dsp-card[data-key="cf"] .dsp-slots', 'cf1');
  const bh2 = await barHit();
  check(bh2 === 'ok,ok,ok', '放大 open: the playback bar is not under the scrim', bh2);
  const use2 = await barUse();
  check(use2.calls === 'toggle,next,seek' && use2.open === 'dsp' && use2.full && use2.sel === 'cf', '放大 open: real clicks on play, next and a seek drag work, 放大 stays on its stage', JSON.stringify(use2));
  const cs = await page.evaluate(() => ({ fc: Dsp.cfg.crossfeed.fc, w: Dsp.cfg.width, kinds: Object.keys(App.settings.dspSlots.parts || {}).join(), rows: [...document.querySelectorAll('#dsp .dsp-card .dsp-slots')].map(r => r.dataset.slots).join() }));
  check(cs.fc === 1230 && cs.kinds === 'cf' && /cf/.test(cs.rows), 'Crossfeed\'s own save: back to 1230 Hz, nothing else touched', JSON.stringify(cs));
  await page.evaluate(() => Dsp.setFullSel('ch')); await page.waitForTimeout(300);
  const wRow = await page.evaluateHandle(() => [...document.querySelectorAll('.dsp-card[data-key="ch"] .dsp-row')].find(r => r.querySelector('.dsp-lbl').textContent === '立體聲寬度').querySelector('.v'));
  await wRow.click(); await page.waitForSelector('.dsp-row .typein-box');
  await page.fill('.dsp-row .typein-box', '100'); await page.keyboard.press('Enter'); await page.waitForTimeout(300);
  const wid = await page.evaluate(() => Dsp.cfg.width);
  check(wid === 100, 'width typed 100 (shown as 原始): 100%', String(wid));
  // every other slider: a drag moves from where it was and holds on 0, the middle, the default and the usual values
  // (within 6 px); Alt: no holding; Shift: ten times finer; a double-click: the default; − / ＋ a step; the wheel a step
  const rowSel = (card, label) => page.evaluate(([card, label]) => {
    const rows = [...document.querySelectorAll(`.dsp-card[data-key="${card}"] .dsp-row.dsp-slide`)];
    rows.forEach(r => r.removeAttribute('data-t'));
    const r = rows.find(r => r.querySelector('.dsp-lbl').textContent === label);
    if (r) r.dataset.t = '1';
    return r ? `.dsp-card[data-key="${card}"] .dsp-row[data-t="1"]` : null;
  }, [card, label]);
  const knob = (sel, v) => page.evaluate(([sel, v]) => {
    const r = document.querySelector(sel + ' .range'), b = r.getBoundingClientRect(), min = +r.min, max = +r.max;
    return { x: b.left + 8 + (v - min) / (max - min) * (b.width - 16), y: b.top + b.height / 2, per: (max - min) / (b.width - 16) };
  }, [sel, v]);
  const pull = async (sel, from, px, mods = []) => {
    const k = await knob(sel, from);
    await page.mouse.move(k.x, k.y);
    for (const m of mods) await page.keyboard.down(m);
    await page.mouse.down(); await page.mouse.move(k.x + px, k.y, { steps: 6 }); await page.mouse.up();
    for (const m of mods) await page.keyboard.up(m);
    await page.waitForTimeout(300);
    return k.per;
  };
  let ws = await rowSel('ch', '立體聲寬度');
  let per = (await knob(ws, 100)).per;
  await pull(ws, 100, 50 / per + 3);
  const w150 = await page.evaluate(() => Dsp.cfg.width);
  check(w150 === 150, 'width dragged a few px past 150%: held on 150', String(w150));
  ws = await rowSel('ch', '立體聲寬度');
  await pull(ws, 150, Math.max(4, 4 / per), ['Alt']);
  const wAlt = await page.evaluate(() => Dsp.cfg.width);
  check(wAlt > 150, 'Alt: not held', String(wAlt));
  ws = await rowSel('ch', '立體聲寬度');
  const wk = await knob(ws, wAlt);
  await page.mouse.dblclick(wk.x, wk.y); await page.waitForTimeout(300);
  const wDef = await page.evaluate(() => Dsp.cfg.width);
  check(wDef === 100, 'double-click: the default (100%)', String(wDef));
  // the preamp, manual: its value beside the slider with − / ＋ (no longer under the switch); typed; Shift-drag fine
  await page.evaluate(() => { Dsp.cfg.eqOn = true; Dsp.cfg.autoPreamp = false; Dsp.cfg.preampDb = 0; Dsp.setOpen('preamp', true); Dsp.render(); Dsp.setFullSel('out'); });   // (輸出: the preamp's card is on top there; under the EQ it is below the EQ's card)
  await page.waitForTimeout(300);
  let ps = await rowSel('preamp', '降低');
  const pl = ps && await page.evaluate(sel => { const r = document.querySelector(sel); return { n: r.querySelectorAll('.dsp-nudge').length, v: !!r.querySelector('.dsp-val .v'), seg: !!r.querySelector('.seg') }; }, ps);
  check(pl && pl.n === 2 && pl.v && !pl.seg, 'preamp (manual): slider, value and − / ＋ on one row, the mode on its own', JSON.stringify(pl));
  per = (await knob(ps, 0)).per;
  await pull(ps, 0, -(6 / per) - 3);
  const p6 = await page.evaluate(() => Dsp.cfg.preampDb);
  check(p6 === -6, 'preamp dragged a few px past −6 dB: held on −6', String(p6));
  ps = await rowSel('preamp', '降低');
  await pull(ps, -6, 50, ['Shift']);
  const pf = await page.evaluate(() => Dsp.cfg.preampDb);
  const fw = -6 + 50 * per * 0.1;
  check(Math.abs(pf - fw) <= 0.25 && pf !== -6, 'Shift-drag: ten times finer (0.1 dB)', `${pf} (want ≈ ${fw.toFixed(1)})`);
  ps = await rowSel('preamp', '降低');
  await page.click(ps + ' .dsp-nudge:last-child'); await page.waitForTimeout(800);
  const pUp = await page.evaluate(() => Dsp.cfg.preampDb);
  check(Math.abs(pUp - (pf + 0.1)) < 1e-6, '＋: one step (0.1 dB)', `${pf} → ${pUp}`);
  ps = await rowSel('preamp', '降低');
  await page.click(ps + ' .dsp-val .v'); await page.waitForSelector('.dsp-row .typein-box');
  await page.fill('.dsp-row .typein-box', '-4.5'); await page.keyboard.press('Enter'); await page.waitForTimeout(300);
  const pT = await page.evaluate(() => Dsp.cfg.preampDb);
  check(pT === -4.5, 'preamp typed −4.5: −4.5 dB', String(pT));
  ps = await rowSel('preamp', '降低');
  const pk = await knob(ps, -4.5);
  await page.mouse.move(pk.x, pk.y); await page.mouse.wheel(0, -100); await page.waitForTimeout(700);
  const pW = await page.evaluate(() => Dsp.cfg.preampDb);
  check(pW === -4.5, 'wheel over a slider: the value stays (the panel scrolls)', String(pW));
  await page.evaluate(() => { Dsp.cfg.autoPreamp = true; Dsp.cfg.preampDb = 0; Dsp.setOpen('preamp', false); Dsp.render(); Dsp.setFullSel('eq'); });
  await page.waitForTimeout(300);
  // 整體 (beside the 15 sliders): the whole curve up or down, its shape kept (as far as the ends allow: none at +12 here)
  await typeAt(11, '11', 'Enter');
  const before = (await st()).gains;
  await page.evaluate(() => document.querySelector('.geq-all .geq-track').focus());
  await page.keyboard.press('ArrowUp'); await page.waitForTimeout(300);
  const after = (await st()).gains;
  check(after.every((g, i) => Math.abs(g - Math.min(12, before[i] + 0.5)) < 1e-6), '整體 up: every slider +0.5 dB, the shape kept', before.join(' ') + ' → ' + after.join(' '));
  await page.keyboard.press('ArrowDown'); await page.waitForTimeout(300);
  await page.evaluate(() => { Dsp.cfg.crossfeed.on = false; Dsp.setOpen('cf', false); Dsp.setOpen('ch', false); Dsp.render(); });
  // 放大: the panel over the window, the sliders taller; Esc: back to the side (still open); remembered
  await page.keyboard.press('Escape'); await page.waitForTimeout(400);
  await page.click('#dsp-full'); await page.waitForTimeout(400);
  const big = await page.evaluate(() => ({ full: document.querySelector('#dsp').classList.contains('full'), w: document.querySelector('#dsp').getBoundingClientRect().width, h: document.querySelector('.geq-track').getBoundingClientRect().height, mem: localStorage.getItem('miku.dsp.full') }));
  check(big.full && big.w > 1200 && big.h >= 290 && big.mem === '1', '放大: the whole window, sliders 300 px', JSON.stringify(big));
  // 放大 tidy: opaque (nothing blurred behind it); under the order only the picked stage's settings (the EQ at first),
  // the big small cards with an icon each
  const lay = await page.evaluate(() => {
    const d = document.querySelector('#dsp'), cs = getComputedStyle(d);
    const shown = [...d.querySelectorAll('.dsp-card')].filter(c => c.offsetParent).map(c => c.dataset.key);
    const alpha = (cs.backgroundColor.match(/rgba\([^)]*,\s*([\d.]+)\)/) || [0, 1])[1];
    return { blur: cs.backdropFilter || 'none', alpha: +alpha, shown, big: !!d.querySelector('.dsp-chain.big'), icons: d.querySelectorAll('.dsp-chain.big .dsp-node-ic').length,
      sel: [...d.querySelectorAll('.dsp-node.sel')].map(n => n.dataset.stage) };
  });
  check(lay.blur === 'none' && lay.alpha === 1 && lay.shown.join() === 'eq,preamp' && lay.big && lay.icons === 5 && lay.sel.join() === 'eq',
    '放大: opaque, big small cards with icons, the EQ (picked at first) and its preamp under them', JSON.stringify(lay));
  const c2 = await col(2), g2 = (await st()).gains[2];
  await drag(c2.r.x + c2.r.width / 2, c2.r.y + c2.r.height / 2 - g2 / 12 * c2.r.height / 2, 50);
  s = await st();
  check(Math.abs(s.gains[2] - (g2 + 50 * 24 / c2.r.height)) <= 0.5, '放大: a drag follows the taller track', String(s.gains[2]));
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);
  const small = await page.evaluate(() => ({ full: document.querySelector('#dsp').classList.contains('full'), open: Drawer.open, w: document.querySelector('#dsp').getBoundingClientRect().width, mem: localStorage.getItem('miku.dsp.full') }));
  await settle();
  const s3 = await side();
  check(!small.full && small.open === 'dsp' && small.w < 700 && small.mem === '0' && s3.col && s3.shown === 0, 'Esc: back to the side panel (the column), still open', JSON.stringify({ ...small, ...s3 }));
  // 放大: a click on a small card shows that stage's settings alone (remembered); its small switch is its card's switch,
  // and the small card lights up (on) or dims (off) at once, clearly
  await page.click('#dsp-full'); await page.waitForTimeout(400);
  const node = k => `.dsp-chain.big .dsp-node[data-stage="${k}"]`;
  const look = k => page.evaluate(k => {
    const n = document.querySelector(`.dsp-chain.big .dsp-node[data-stage="${k}"]`), cs = getComputedStyle(n), sw = n.querySelector('.dsp-node-sw');
    const b = n.querySelector('b'), bs = getComputedStyle(b);
    return { cls: n.className, op: +cs.opacity, name: +bs.opacity * +getComputedStyle(b.parentElement).opacity * +cs.opacity, whole: b.scrollWidth <= b.clientWidth + 1, pale: sw ? +getComputedStyle(sw).opacity : null, glow: cs.boxShadow !== 'none', sw: sw ? sw.classList.contains('on') : null, loud: !!Dsp.cfg.loudnessOn,
      shown: [...document.querySelectorAll('#dsp .dsp-card')].filter(c => c.offsetParent).map(c => c.dataset.key), mem: localStorage.getItem('miku.dsp.stage') };
  }, k);
  // (Crossfeed and 聲道 each their own small card, 12-02: the user picked 「6 張：只併最明顯的」; 聲道 has no switch)
  await page.click(node('cf')); await page.mouse.move(2, 2); await page.waitForTimeout(500);
  const nS = await look('cf');
  check(nS.shown.join() === 'cf' && /\bsel\b/.test(nS.cls) && nS.mem === 'cf' && nS.sw === false && nS.name === 1 && nS.whole,
    '放大: a click on Crossfeed shows its card alone, its switch on the small card', JSON.stringify(nS));
  await page.click(node('ch')); await page.mouse.move(2, 2); await page.waitForTimeout(400);
  const nC = await look('ch');
  check(nC.shown.join() === 'ch' && /\bsel\b/.test(nC.cls) && nC.mem === 'ch' && nC.sw === null && nC.whole, '放大: a click on 聲道 shows its card alone', JSON.stringify(nC));
  // (a stage remembered by the four-card order, 空間: Crossfeed now)
  const oldSel = await page.evaluate(() => { localStorage.setItem('miku.dsp.stage', 'space'); return Dsp.fullSel(); });
  check(oldSel === 'cf', '放大: a stage remembered as 空間 opens Crossfeed', oldSel);
  await page.click(node('out')); await page.mouse.move(2, 2); await page.waitForTimeout(400);
  const nO = await look('out');
  check(nO.shown.join() === 'preamp,lim' && nO.mem === 'out', '放大: 輸出 shows the clipping guard and the limiter', JSON.stringify(nO));
  await page.click(node('loud')); await page.mouse.move(2, 2); await page.waitForTimeout(400);
  const n0 = await look('loud');
  check(n0.shown.join() === 'loud' && /\bsel\b/.test(n0.cls) && n0.mem === 'loud' && /\bdark\b/.test(n0.cls) && n0.name === 1 && n0.whole && n0.pale < 0.6 && n0.sw === false,
    '放大: a click on 響度 shows its card alone; off, its small card is pale but its name stays readable (12-02)', JSON.stringify(n0));
  await page.click(node('loud') + ' .dsp-node-sw'); await page.waitForTimeout(150);
  const n1 = await look('loud');
  await page.waitForTimeout(500);
  const n1b = await look('loud');
  check(n1.loud === true && n1.sw === true && /\bon\b/.test(n1.cls) && /lit-up/.test(n1.cls) && n1b.op === 1 && n1b.glow && n1.shown.join() === 'loud',
    '放大: the small switch turns 響度 on and the small card lights up', JSON.stringify(n1));
  await page.click(node('loud') + ' .dsp-node-sw'); await page.waitForTimeout(150);
  const n2 = await look('loud');
  check(n2.loud === false && n2.sw === false && /dim-down/.test(n2.cls) && /\bdark\b/.test(n2.cls),
    '放大: and off again, the small card dims', JSON.stringify(n2));
  const sws = await page.evaluate(() => [...document.querySelectorAll('.dsp-chain.big .dsp-node')].filter(n => n.querySelector('.dsp-node-sw')).map(n => n.dataset.stage).join());
  check(sws === 'eq,loud,cf', '放大: a small switch on the small cards with one switch (EQ, 響度, Crossfeed); 聲道 and 輸出 open their cards', sws);
  await page.click(node('eq')); await page.waitForTimeout(400);
  // the processing order: every stage a small card in order, numbered as the cards, linked; lit when it changes the sound
  const strip = await page.evaluate(() => ({
    nodes: [...document.querySelectorAll('.dsp-chain .dsp-node')].map(n => n.querySelector('i').textContent + n.querySelector('b').textContent + (n.classList.contains('on') ? '*' : '')),
    links: document.querySelectorAll('.dsp-chain .dsp-link').length,
    cardNo: document.querySelectorAll('.dsp-card .dsp-no').length, out: document.querySelector('.dsp-chain .dsp-node[data-stage="out"] small').textContent,
  }));
  check(strip.nodes.join(' ') === '1EQ* 2響度 3Crossfeed 4聲道 5輸出*' && strip.links === 4 && strip.cardNo === 0, 'the order as five linked, numbered small cards; EQ and 輸出 (the volume at −20 dB) lit', JSON.stringify(strip));
  // 全部歸零 → 沒有作用; a slider pulled down → 作用中 at once (the badge follows the sliders), and the panel does not
  // scroll with the drag (dragscroll.js leaves the sliders alone)
  const badge = () => page.evaluate(() => document.querySelector('.dsp-card[data-key="eq"] .dsp-badge').textContent);
  await page.evaluate(() => [...document.querySelectorAll('.dsp-card[data-key="eq"] .dsp-actions button')].find(x => x.textContent === '全部歸零').click());
  await page.waitForTimeout(300);
  const b0 = await badge();
  await resize(1280, 640);
  const sc = await page.evaluate(() => {
    let el = document.querySelectorAll('.geq-track')[3];
    while (el && !(el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
    if (!el) return null;
    el.scrollTop = Math.min(30, el.scrollHeight - el.clientHeight); window.__sc = el; return el.scrollTop;
  });
  await page.waitForTimeout(300);   // (the resize draws the panel again: the fader is measured after that)
  const r3 = await page.evaluate(() => { const r = document.querySelectorAll('.geq-track')[3].getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; });
  await page.mouse.move(r3.x + r3.width / 2, r3.y + r3.height / 2); await page.mouse.down();
  await page.mouse.move(r3.x + r3.width / 2, r3.y + r3.height - 4, { steps: 6 }); await page.mouse.up();
  await page.waitForTimeout(400);
  const b1 = await badge(), sc1 = await page.evaluate(() => window.__sc ? window.__sc.scrollTop : null), g3 = (await st()).gains[3];
  check(b0 === '沒有作用' && b1 === '作用中' && g3 < -6, 'the badge follows the sliders: 全部歸零 → 沒有作用, one pulled down → 作用中', b0 + ' → ' + b1 + ' (100 Hz ' + g3 + ')');
  check(sc != null && sc > 0 && sc === sc1, 'dragging a slider does not scroll the panel', sc + ' → ' + sc1);
  await page.evaluate(() => { document.querySelector('#dsp-body').scrollTop = 0; });
  await resize(1280, 900);
  // 進階 comes with 設定 → 進階 DSP: off, the button is locked and the card stays on the sliders
  await page.evaluate(() => [...document.querySelectorAll('.dsp-eqview .seg button')].find(x => x.textContent === '進階').click());
  await page.waitForTimeout(300);
  const locked = await page.evaluate(() => ({ tracks: document.querySelectorAll('.geq-plot .geq-track').length, locked: !!document.querySelector('.dsp-eqview .seg button.locked'), view: localStorage.getItem('miku.dsp.eqView') }));
  check(locked.tracks === 15 && locked.locked && locked.view === 'basic', '進階 DSP off: 進階 is locked, the sliders stay', JSON.stringify(locked));
  // 進階 DSP on, without De-Asspy loaded: MIKU's own curve and band editor
  await page.evaluate(() => { App.settings.advancedDsp = true; Dsp.render(); });
  await page.waitForTimeout(200);
  await page.evaluate(() => [...document.querySelectorAll('.dsp-eqview .seg button')].find(x => x.textContent === '進階').click());
  await page.waitForTimeout(300);
  const adv = await page.evaluate(() => ({ graph: !!document.querySelector('.dsp-card[data-key="eq"] .eq-graph'), handles: document.querySelectorAll('.eq-handle').length, view: localStorage.getItem('miku.dsp.eqView') }));
  check(adv.graph && adv.handles === 15 && adv.view === 'adv', '進階 DSP on, De-Asspy not loaded: MIKU\'s own curve, the same 15 bands', JSON.stringify(adv));
  // a playback core that does not play an effect: its card says 不支援 and the processing order leaves it out; a core
  // that lists it (AudioCoreInfo.Dsp) plays it as usual
  const core = list => page.evaluate(list => {
    App.cores = [{ id: 'miku', name: 'FFmpeg' }, { id: 'daphne', name: 'Daphne', ...(list ? { dsp: list } : {}) }];
    App.settings.audioCore = 'daphne'; Dsp.cfg.enabled = true; Dsp.cfg.loudnessOn = true; Dsp.cfg.limiter = true; Dsp.cfg.crossfeed.on = true; Dsp.render();
    const st = k => { const c = document.querySelector(`.dsp-card[data-key="${k}"]`); return c && c.className.match(/s-(\w+)/)[1]; };
    return { loud: st('loud'), lim: st('lim'), cf: st('cf'), chain: Dsp.chain().map(x => x.key).join(',') };
  }, list);
  const old = await core(null), neu = await core(['eq', 'preamp', 'loud', 'cf', 'ch', 'lim', 'stage']);
  check(old.loud === 'unsup' && old.lim === 'unsup' && old.cf === 'on' && !/loud|lim/.test(old.chain) && /cf/.test(old.chain), 'a core without loudness / limiter: 不支援, not in the order', JSON.stringify(old));
  check(neu.loud === 'on' && neu.lim === 'on' && /loud/.test(neu.chain) && /lim/.test(neu.chain), 'a core that lists them: 作用中 as usual', JSON.stringify(neu));
  await page.evaluate(() => { App.settings.audioCore = 'miku'; Dsp.cfg.loudnessOn = false; Dsp.cfg.limiter = false; Dsp.cfg.crossfeed.on = false; Dsp.render(); });
  // 放大 and back, with motion (as on a GPU): growing, the panel's clip opens and the cards fly; back (Esc or the button,
  // user 12-01: 「有過去的動畫就應該有回來的動畫啊」), the big panel's face closes onto the side box under the cards flying back
  const motion = await page.evaluate(async () => {
    const was = [Dsp.softGpu, Dsp.watching]; Dsp.softGpu = false; Dsp.watching = true; localStorage.removeItem('miku.dsp.still');
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const out = {};
    for (const how of ['esc', 'button']) {
      Dsp.setFull(true); const grow = (Dsp.morphs || []).length; await wait(600);
      if (how === 'esc') document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); else document.querySelector('#dsp-full').click();
      const nodes = (Dsp.morphs || []).filter(a => a.effect && a.effect.target && a.effect.target.classList.contains('dsp-node')).length;
      const mid = { grow, nodes, ghost: document.querySelectorAll('.dsp-ghost').length, out: document.querySelector('#dsp').classList.contains('morph-out') };
      await wait(700);
      out[how] = { ...mid, after: document.querySelectorAll('.dsp-ghost').length, outAfter: document.querySelector('#dsp').classList.contains('morph-out'), full: Dsp.full };
    }
    [Dsp.softGpu, Dsp.watching] = was;
    return out;
  });
  check(['esc', 'button'].every(k => { const m = motion[k]; return m.grow > 0 && m.nodes >= 4 && m.ghost === 1 && m.out && m.after === 0 && !m.outAfter && !m.full; }),
    '放大 and back both move: back by Esc and by the button, the panel closes onto the side and the cards fly back (then all cleared)', JSON.stringify(motion));
  // the volume knob grabbed and let go without moving (Codex 12-02): the volume and its mute stay as they were
  const grab = async (db, muted) => {
    await page.evaluate(([db, muted]) => { App.setVolume(db, muted); App.renderVolume(); }, [db, muted]);
    const k = await page.evaluate(() => { const r = document.querySelector('#b-volslider .knob').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
    await page.mouse.move(k[0], k[1]); await page.mouse.down(); await page.mouse.up();
    await page.waitForTimeout(80);
    return page.evaluate(() => [App.state.volumeDb, !!App.state.muted]);
  };
  const v1 = await grab(-78, false), v2 = await grab(-18, true);
  check(v1[0] === -78 && !v1[1] && v2[0] === -18 && v2[1], 'grabbing the volume knob without moving keeps the volume and the mute', JSON.stringify([v1, v2]));
  await page.evaluate(() => { App.setVolume(-20, false); App.renderVolume(); });
  // …and one pixel to the right from −78 dB goes on from −78 (it jumped to −56.5 dB: the knob sits at the left end below −60)
  await page.evaluate(() => { App.setVolume(-78, false); App.renderVolume(); });
  const kv = await page.evaluate(() => { const r = document.querySelector('#b-volslider .knob').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  await page.mouse.move(kv[0], kv[1]); await page.mouse.down(); await page.mouse.move(kv[0] + 1, kv[1]); await page.mouse.up(); await page.waitForTimeout(80);
  const v3 = await page.evaluate(() => App.state.volumeDb);
  check(v3 > -78 && v3 <= -70, 'the volume knob moved 1 px from −78 dB: a small step up from −78', String(v3));
  await page.evaluate(() => { App.setVolume(-20, false); App.renderVolume(); });
  // The playback bar stays whole while the DSP panel is shown, over Now Playing too (user 12-02: 「下面這裡壓到了」
  // 「讓這個dsp介面顯示的時候下面那排永遠顯示」: there the bar is sunk, and what puts a raised bar away, the wheel, the Mac's
  // swipe, a click on its blank part, did so under the panel). Sunk when the panel came: raised with it, and put away
  // again when it closes.
  await page.evaluate(() => { Drawer.close(); NowPlaying.show(); }); await page.waitForTimeout(2300);
  const barNow = () => page.evaluate(() => { const b = document.querySelector('#bar'), r = b.getBoundingClientRect(), cs = getComputedStyle(b), sc = document.querySelector('#scrim').getBoundingClientRect();
    return { whole: r.top >= 0 && r.bottom <= innerHeight + 0.5 && r.height > 40 && +cs.opacity === 1 && cs.pointerEvents !== 'none', clear: sc.bottom <= r.top + 0.5, handle: +getComputedStyle(document.getElementById('bar-peek')).opacity }; });
  const bp0 = await barNow();
  await page.evaluate(() => Drawer.toggle('dsp')); await page.waitForTimeout(1600);
  const bp1 = await barNow();
  const blank = await page.evaluate(() => { const r = document.querySelector('#bar').getBoundingClientRect(); return [r.left + r.width * 0.36, r.top + r.height / 2]; });
  await page.mouse.move(blank[0], blank[1]); await page.mouse.wheel(0, 240); await page.waitForTimeout(900);
  const bp2 = await barNow();
  await page.mouse.click(blank[0], blank[1]); await page.waitForTimeout(900);
  await page.evaluate(() => BarPeek.hide()); await page.waitForTimeout(900);
  const bp3 = await barNow(), useNp = await barUse();
  await page.evaluate(() => Drawer.close()); await page.waitForTimeout(1600);
  const bp4 = await barNow();
  await page.evaluate(() => { if (NowPlaying.open) NowPlaying.hide(); }); await page.waitForTimeout(1200);
  const bp5 = await barNow();
  check(!bp0.whole && bp1.whole && bp1.clear && bp2.whole && bp3.whole && bp3.handle === 0 && useNp.calls === 'toggle,next,seek' && useNp.open === 'dsp' && !bp4.whole && bp5.whole,
    'the DSP panel over Now Playing: the bar comes up whole and stays (the wheel, a click on its blank part, BarPeek.hide do not sink it), play / next / seek work; closed, it goes back down', JSON.stringify([bp0, bp1, bp2, bp3, useNp, bp4, bp5]));
  // every theme: with the DSP panel open nothing lies on the bar, its top edge included. 玻璃's bar floats 12 px above
  // the window's bottom and the scrim, which stops above the bar, ended 12 px inside it: a band across the bar's top
  // (user 12-02 with a screenshot: 「玻璃底下還是會蓋到播放介面」「到底要我講幾次」). Over the library and over Now Playing,
  // the side panel and 放大.
  const lid = await page.evaluate(async () => {
    const was = [Theme.cur, Theme.mode], wait = ms => new Promise(r => setTimeout(r, ms)), bad = [];
    const look = tag => {
      const bar = document.querySelector('#bar'), b = bar.getBoundingClientRect(), sc = document.querySelector('#scrim').getBoundingClientRect(), d = document.querySelector('#dsp').getBoundingClientRect();
      const hit = [0.04, 0.3, 0.62, 0.96].map(f => document.elementFromPoint(b.left + b.width * f, b.top + 3)).every(e => e && bar.contains(e));
      if (sc.bottom > b.top + 0.5 || d.bottom > b.top + 0.5 || !hit || b.bottom > innerHeight + 0.5) bad.push(`${tag}: scrim ${(sc.bottom - b.top).toFixed(1)} panel ${(d.bottom - b.top).toFixed(1)} hit ${hit}`);
    };
    for (const t of Theme.list.map(x => x.id)) {
      await Theme.set(t, 'night'); await wait(350);
      for (const np of [false, true]) {
        if (Drawer.open) { Drawer.close(); await wait(300); }
        if (np) { NowPlaying.show(); await wait(900); }
        Drawer.toggle('dsp'); await wait(np ? 1500 : 700);
        for (const full of [false, true]) { Dsp.setFull(full); await wait(450); look(`${t} ${np ? 'now playing' : 'library'} ${full ? '放大' : 'side'}`); }
        Dsp.setFull(false); Drawer.close(); await wait(300);
        if (np) { NowPlaying.hide(); await wait(900); }
      }
    }
    await Theme.set(was[0], was[1]); await wait(400);
    Drawer.toggle('dsp'); await wait(600);
    return bad;
  });
  check(lid.length === 0, 'every theme: with the DSP panel open the scrim and the panel stop at the bar\'s top edge (玻璃 too, whose bar floats)', JSON.stringify(lid));
  // 按住聽原音, held: the theme's own primary button, so its text can be read on its fill (user 12-02: 「有些主題按著聽原音字會消失」:
  // the held colour was set, the fill stayed the theme's hover fill, white on white or dark on dark)
  const hold = await page.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    Dsp.set(c => { c.enabled = true; c.eqOn = true; }, true); await wait(300);
    const ab = document.querySelector('#dsp .dsp-ab'); if (!ab) return { none: true };
    const w0 = ab.getBoundingClientRect().width;
    ab.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })); await wait(120);
    const held = ab.className, w1 = ab.getBoundingClientRect().width;
    ab.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true })); await wait(120);
    return { held, after: ab.className, grow: Math.abs(w1 - w0) };
  });
  check(!hold.none && /\bon\b/.test(hold.held) && /\bprimary\b/.test(hold.held) && !/\b(on|primary)\b/.test(hold.after) && hold.grow < 1.5,
    '按住聽原音: held, it is the theme\'s primary button (readable on its fill) and keeps its size; released, plain again', JSON.stringify(hold));
  // 復古海報's switch: a capsule with a round knob (user 12-02: 「感覺復古海報的這個開關還是蠻醜的」「還是換掉吧」: it was a square
  // box with a round knob)
  const poster = await page.evaluate(async () => {
    const was = [Theme.cur, Theme.mode], wait = ms => new Promise(r => setTimeout(r, ms));
    await Theme.set('poster', 'night'); await wait(500);
    const sw = document.querySelector('#dsp-master'), r = { theme: document.documentElement.dataset.theme, track: parseFloat(getComputedStyle(sw).borderTopLeftRadius), h: sw.offsetHeight, knob: getComputedStyle(sw, '::after').borderTopLeftRadius };
    await Theme.set(was[0], was[1]); await wait(400);
    return r;
  });
  check(poster.theme === 'poster' && poster.track >= poster.h / 2 && poster.knob === '50%', '復古海報: the switch is a capsule with a round knob', JSON.stringify(poster));
  // A short window, 放大 (Codex 12-02, 980x640: the EQ's sliders began under the fold): the stages are one row of small
  // switches with every name whole, and the EQ's faders, handles, frequency labels and 全部歸零 are all in view
  // without scrolling; nothing is cut hard at the panel's lower edge (the fade); the bar still works
  await resize(980, 640);
  await page.evaluate(() => { Dsp.setEqView('basic'); if (Drawer.open !== 'dsp') Drawer.toggle('dsp'); if (!Dsp.full) Dsp.setFull(true, 'eq'); else Dsp.setFullSel('eq');
    // (with a note under the faders: bands made in 進階)
    Dsp.set(c => { c.bands = [{ on: true, type: 'LSC', fc: 150, gain: 2.5, q: 0.7 }, { on: true, type: 'PK', fc: 3000, gain: -2, q: 1.4 }]; c.presetName = ''; c.balance = 0.65; }, true);
    Dsp.render(); document.querySelector('#dsp-body').scrollTop = 0; });
  await page.waitForTimeout(300); await settle();
  const short = await page.evaluate(() => {
    const body = document.querySelector('#dsp-body').getBoundingClientRect(), inView = el => { const r = el.getBoundingClientRect(); return r.height > 0 && r.top >= body.top - 0.5 && r.bottom <= body.bottom + 0.5; };
    const nodes = [...document.querySelectorAll('#dsp .dsp-chain.big .dsp-node')], nr = nodes.map(n => n.getBoundingClientRect());
    const zero = [...document.querySelectorAll('.dsp-card[data-key="eq"] .dsp-actions button')].find(x => x.textContent === '全部歸零');
    return { row: nr.every(r => Math.abs(r.top - nr[0].top) < 1) && nr[0].height <= 48, vals: nodes.every(n => { const v = n.querySelector('small'); return !v.textContent || (v.offsetHeight > 0 && getComputedStyle(v).visibility === 'visible' && v.getBoundingClientRect().bottom <= n.getBoundingClientRect().bottom); }), names: nodes.every(n => { const b = n.querySelector('b'); return b.scrollWidth <= b.clientWidth + 1; }),
      strip: Math.round(document.querySelector('#dsp .dsp-status').getBoundingClientRect().height), tracks: [...document.querySelectorAll('.geq-track')].every(inView), h: Math.round(document.querySelector('.geq-track').getBoundingClientRect().height),
      thumbs: [...document.querySelectorAll('.geq-thumb')].every(inView), labels: [...document.querySelectorAll('.geq-f')].every(inView), zero: !!zero && inView(zero),
      chips: [...document.querySelectorAll('.dsp-builtins .chip:not(.dsp-custom)')].every(inView), note: !!document.querySelector('.dsp-card[data-key="eq"] .dsp-actions .geq-notes .dsp-hint') && inView(document.querySelector('.geq-notes')), fade: getComputedStyle(document.querySelector('#dsp'), '::after').backgroundImage.includes('gradient') };
  });
  const use3 = await barUse();
  check(short.row && short.names && short.vals && short.strip <= 64 && short.note && short.tracks && short.h >= 150 && short.thumbs && short.labels && short.zero && short.chips && short.fade && use3.calls === 'toggle,next,seek' && use3.open === 'dsp' && use3.full,
    '980x640, 放大 on the EQ: one row of stages, every fader, handle, label and 全部歸零 in view without scrolling; the bar works', JSON.stringify({ ...short, ...use3 }));
  await resize(1280, 900);
  await page.evaluate(() => {
    const t = Mock.library().tracks[0];
    App.queue = { ids: [t[0]], index: 0 };
    Drawer.toggle('queue');
    window.queueBeforeRefresh = document.querySelector('#queue-body .qrow');
    window.coverBeforeRefresh = window.queueBeforeRefresh.firstElementChild;
    t[1] = 'Updated queued title';
    Host.emit({ ev: 'library', d: {} });
  });
  const refreshed = await page.waitForFunction(() => document.querySelector('#queue-body .qrow .t')?.textContent === 'Updated queued title', null, { timeout: 3000 }).catch(() => null);
  check(!!refreshed, 'visible queue updates when only the library metadata changes');
  const stableRows = await page.evaluate(() => {
    for (let i = 0; i < 10; i++) Queue.refreshMetadata();
    const row = document.querySelector('#queue-body .qrow');
    const same = row === window.queueBeforeRefresh && row.firstElementChild === window.coverBeforeRefresh;
    const t = Lib.trackById.get(row.dataset.id);
    t.album.hasArt = !t.album.hasArt; Queue.refreshMetadata();
    return same && row.firstElementChild !== window.coverBeforeRefresh;
  });
  check(stableRows, 'queue holds the same row and cover during scans and replaces changed artwork');
  const recovered = await page.evaluate(async () => {
    const call = Host.call, queue = App.queue, missing = 'missing-then-available';
    let count = 0, header = 'old';
    try {
      Host.call = function (m, a) {
        if (m !== 'track' || a.id !== missing) return call.apply(this, arguments);
        return Promise.resolve(++count === 1 ? null : { title: 'Found', artist: 'Artist' });
      };
      MikuExt.queueHeads.probe = el => { el.textContent = header; };
      App.queue = { ids: [missing, missing], index: 0 };
      Queue.render();
      await new Promise(resolve => setTimeout(resolve, 0));
      const rows = [...document.querySelectorAll('#queue-body .qrow')];
      header = 'new';
      Queue.refreshMetadata(); Queue.refreshMetadata();
      await new Promise(resolve => setTimeout(resolve, 0));
      Queue.refreshMetadata();
      return count === 2 && rows.length === 2 && rows.every(row => row.isConnected && row.querySelector('.t').textContent === 'Found') &&
        document.querySelector('#queue-body .qext[data-ext="probe"]')?.textContent === 'new';
    } finally {
      Host.call = call; delete MikuExt.queueHeads.probe; App.queue = queue; Queue.render();
    }
  });
  check(recovered, 'missing tracks retry once per ID, existing rows survive header updates');
  if (errs.length) { bad++; console.log('FAIL page errors:\n  ' + [...new Set(errs)].join('\n  ')); }
  await b.close();
  console.log(bad ? `FAIL ${bad}` : 'PASS');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
