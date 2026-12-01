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
  // easier sliders: grabbed a little off the knob, a drag moves it from where it was (no jump); the whole column takes
  // the pointer (here: the frequency under the track); held at 0 for the first pixels; Shift: 0.1 dB at a quarter speed
  const col = async k => { const t = (await page.$$('.geq-track'))[k]; return { r: await t.boundingBox(), f: await (await page.$$('.geq-f'))[k].boundingBox() }; };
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
  await drag(c6.f.x + c6.f.width / 2, c6.f.y + c6.f.height / 2, 35);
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
  // the wheel: a notch is 0.5 dB; a trackpad's stream of small moves adds up instead of jumping
  c5 = await col(9);
  await page.mouse.move(c5.r.x + c5.r.width / 2, c5.r.y + c5.r.height / 2);
  const g9 = (await st()).gains[9];
  await page.mouse.wheel(0, -100); await page.waitForTimeout(250);
  const g9a = (await st()).gains[9];
  for (let k = 0; k < 12; k++) await page.mouse.wheel(0, -4);
  await page.waitForTimeout(500);
  const g9b = (await st()).gains[9];
  check(g9a - g9 === 0.5 && g9b - g9a <= 1, 'wheel: a notch is +0.5 dB; 12 small trackpad moves are at most +1 dB', `${g9} → ${g9a} → ${g9b}`);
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
  await page.evaluate(() => { Dsp.cfg.crossfeed.on = true; Dsp.cfg.width = 150; Dsp.setOpen('cf', true); Dsp.setOpen('ch', true); Dsp.render(); });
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
  const wRow = await page.evaluateHandle(() => [...document.querySelectorAll('.dsp-card[data-key="ch"] .dsp-row')].find(r => r.querySelector('.dsp-lbl').textContent === '立體聲寬度').querySelector('.v'));
  await wRow.click(); await page.waitForSelector('.dsp-row .typein-box');
  await page.fill('.dsp-row .typein-box', '100'); await page.keyboard.press('Enter'); await page.waitForTimeout(300);
  const wid = await page.evaluate(() => Dsp.cfg.width);
  check(wid === 100, 'width typed 100 (shown as 原始): 100%', String(wid));
  await page.evaluate(() => { Dsp.cfg.crossfeed.on = false; Dsp.setOpen('cf', false); Dsp.setOpen('ch', false); Dsp.render(); });
  // 放大: the panel over the window, the sliders taller; Esc: back to the side (still open); remembered
  await page.click('#dsp-full'); await page.waitForTimeout(400);
  const big = await page.evaluate(() => ({ full: document.querySelector('#dsp').classList.contains('full'), w: document.querySelector('#dsp').getBoundingClientRect().width, h: document.querySelector('.geq-track').getBoundingClientRect().height, mem: localStorage.getItem('miku.dsp.full') }));
  check(big.full && big.w > 1200 && big.h >= 290 && big.mem === '1', '放大: the whole window, sliders 300 px', JSON.stringify(big));
  const c2 = await col(2), g2 = (await st()).gains[2];
  await drag(c2.r.x + c2.r.width / 2, c2.r.y + c2.r.height / 2 - g2 / 12 * c2.r.height / 2, 50);
  s = await st();
  check(Math.abs(s.gains[2] - (g2 + 50 * 24 / c2.r.height)) <= 0.5, '放大: a drag follows the taller track', String(s.gains[2]));
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);
  const small = await page.evaluate(() => ({ full: document.querySelector('#dsp').classList.contains('full'), open: Drawer.open, w: document.querySelector('#dsp').getBoundingClientRect().width, h: document.querySelector('.geq-track').getBoundingClientRect().height, mem: localStorage.getItem('miku.dsp.full') }));
  check(!small.full && small.open === 'dsp' && small.w < 700 && small.h === 140 && small.mem === '0', 'Esc: back to the side panel, still open', JSON.stringify(small));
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
  if (errs.length) { bad++; console.log('FAIL page errors:\n  ' + [...new Set(errs)].join('\n  ')); }
  await b.close();
  console.log(bad ? `FAIL ${bad}` : 'PASS');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
