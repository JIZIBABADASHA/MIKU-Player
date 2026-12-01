// The DSP panel's EQ card in a real browser with the mock host (mock.js): the 基礎 view's 15 sliders and the 進階 view
// without an extension (MIKU's own curve). Run by tools/regress.sh (step 2c).
//   node eq-test.js [wwwroot] [webkit|chromium]
const fs = require('fs'), path = require('path');
const root = process.argv[2] || path.join(__dirname, '..', '..', 'wwwroot'), engine = process.argv[3] || 'webkit';
const mock = fs.readFileSync(path.join(__dirname, 'mock.js'), 'utf8');
const pw = require('playwright');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json' };

(async () => {
  let b; try { b = await pw[engine].launch(); } catch { b = await pw[engine === 'webkit' ? 'chromium' : 'webkit'].launch(); }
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
  await page.evaluate(() => { Drawer.toggle('dsp'); Dsp.setOpen('eq', true); Dsp.render(); });
  await page.waitForTimeout(500);
  let bad = 0;
  const check = (ok, name, info = '') => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${info ? ': ' + info : ''}`); };
  const st = () => page.evaluate(() => ({ graphic: isGraphic(Dsp.cfg.bands), n: Dsp.cfg.bands.length, gains: Dsp.cfg.bands.map(b => b.gain), undo: !!document.querySelector('.geq-note'), fc: Dsp.cfg.bands.map(b => b.fc).join('/') }));
  const tracks = await page.$$('.geq-track');
  check(tracks.length === 15, '基礎 shows 15 sliders', String(tracks.length));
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
  await page.evaluate(() => [...document.querySelectorAll('.dsp-presets .chip')].find(x => x.dataset.name === '低頻增強').click());
  await page.waitForTimeout(300);
  s = await st();
  check(s.graphic && s.gains[1] > 2 && Math.abs(s.gains[10]) < 1, 'a preset in 基礎: slider positions of its curve', s.gains.join(' '));
  // keys and a double-click
  await page.focus('.geq-track:nth-child(1)').catch(() => {});
  await page.evaluate(() => document.querySelectorAll('.geq-track')[12].focus());
  await page.keyboard.press('ArrowUp'); await page.waitForTimeout(200);
  s = await st();
  check(s.gains[12] === 0.5, 'arrow up: +0.5 dB', String(s.gains[12]));
  const t12 = (await page.$$('.geq-track'))[12], r12 = await t12.boundingBox();
  await page.mouse.dblclick(r12.x + r12.width / 2, r12.y + r12.height / 2); await page.waitForTimeout(300);
  s = await st();
  check(s.gains[12] === 0, 'double-click: back to 0', String(s.gains[12]));
  // 全部歸零 → 沒有作用; a slider pulled down → 作用中 at once (the badge follows the sliders), and the panel does not
  // scroll with the drag (dragscroll.js leaves the sliders alone)
  const badge = () => page.evaluate(() => document.querySelector('.dsp-card[data-key="eq"] .dsp-badge').textContent);
  await page.evaluate(() => [...document.querySelectorAll('.dsp-card[data-key="eq"] .dsp-actions button')].find(x => x.textContent === '全部歸零').click());
  await page.waitForTimeout(300);
  const b0 = await badge();
  const sc = await page.evaluate(() => {
    let el = document.querySelectorAll('.geq-track')[3];
    while (el && !(el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
    if (!el) return null;
    el.scrollTop = Math.min(120, el.scrollHeight - el.clientHeight); window.__sc = el; return el.scrollTop;
  });
  const t3 = (await page.$$('.geq-track'))[3], r3 = await t3.boundingBox();
  await page.mouse.move(r3.x + r3.width / 2, r3.y + r3.height / 2); await page.mouse.down();
  await page.mouse.move(r3.x + r3.width / 2, r3.y + r3.height - 4, { steps: 6 }); await page.mouse.up();
  await page.waitForTimeout(400);
  const b1 = await badge(), sc1 = await page.evaluate(() => window.__sc ? window.__sc.scrollTop : null), g3 = (await st()).gains[3];
  check(b0 === '沒有作用' && b1 === '作用中' && g3 < -6, 'the badge follows the sliders: 全部歸零 → 沒有作用, one pulled down → 作用中', b0 + ' → ' + b1 + ' (100 Hz ' + g3 + ')');
  check(sc != null && sc > 0 && sc === sc1, 'dragging a slider does not scroll the panel', sc + ' → ' + sc1);
  // 進階 comes with 設定 → 進階 DSP: off, the button is locked and the card stays on the sliders
  await page.evaluate(() => [...document.querySelectorAll('.dsp-eqview .seg button')].find(x => x.textContent === '進階').click());
  await page.waitForTimeout(300);
  const locked = await page.evaluate(() => ({ tracks: document.querySelectorAll('.geq-track').length, locked: !!document.querySelector('.dsp-eqview .seg button.locked'), view: localStorage.getItem('miku.dsp.eqView') }));
  check(locked.tracks === 15 && locked.locked && locked.view === 'basic', '進階 DSP off: 進階 is locked, the sliders stay', JSON.stringify(locked));
  // 進階 DSP on, without De-Asspy loaded: MIKU's own curve and band editor
  await page.evaluate(() => { App.settings.advancedDsp = true; Dsp.render(); });
  await page.waitForTimeout(200);
  await page.evaluate(() => [...document.querySelectorAll('.dsp-eqview .seg button')].find(x => x.textContent === '進階').click());
  await page.waitForTimeout(300);
  const adv = await page.evaluate(() => ({ graph: !!document.querySelector('.dsp-card[data-key="eq"] .eq-graph'), handles: document.querySelectorAll('.eq-handle').length, view: localStorage.getItem('miku.dsp.eqView') }));
  check(adv.graph && adv.handles === 15 && adv.view === 'adv', '進階 DSP on, De-Asspy not loaded: MIKU\'s own curve, the same 15 bands', JSON.stringify(adv));
  if (errs.length) { bad++; console.log('FAIL page errors:\n  ' + [...new Set(errs)].join('\n  ')); }
  await b.close();
  console.log(bad ? `FAIL ${bad}` : 'PASS');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
