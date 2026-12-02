// The bar's format badge can be read in every theme, day and night (docs/REGRESSION.md TH-22; user 12-02 with a
// screenshot of 霓虹 by day, DSP on: 「這根本看不到寫啥」). A theme restyles the plain badge (its text colour, its
// background); the special badges (DSP, Hi-Res, DSD, upsampling, the low quality alarm) bring a background or a text
// colour of their own, and the two can meet as dark on dark or pale on pale. For every theme, mode and kind of badge,
// playing and with the lite signal badge (no animation), the text's colour against the pixels behind it.
// The same for the DSP panel's 按住聽原音 button while it is held (TH-23; user 12-02: 「有些主題按著聽原音字會消失」).
//   node badge-test.js [wwwroot] [chromium|webkit]
const fs = require('fs'), path = require('path');
const root = process.argv[2] || path.join(__dirname, '..', '..', 'wwwroot'), engine = process.argv[3] || 'chromium';
const mock = fs.readFileSync(path.join(__dirname, 'mock.js'), 'utf8');
const pw = require('playwright');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json' };
const MIN = 3;   // WCAG contrast of the text against the middle pixel behind it (large bold text: 3; the badges measure 4.5 and up)
const MIN_HELD = 2.5;   // the held button is the theme's own primary button (未來 by day: white on its teal, 2.9); it was 1.0 to 1.4
const lum = ([r, g, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
(async () => {
  const b = await pw[engine].launch();
  const helper = await (await b.newContext()).newPage();   // decodes the screenshots (no image library here)
  const page = await (await b.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })).newPage();
  page.on('pageerror', e => console.log('pageerror', e.message));
  await page.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.hostname !== 'miku.test') return route.fulfill({ status: 404, body: '' });
    let p = decodeURIComponent(u.pathname); if (p === '/') p = '/index.html';
    const f = path.join(root, p);
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) return route.fulfill({ status: 404, body: '' });
    route.fulfill({ status: 200, contentType: MIME[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) });
  });
  await page.addInitScript(mock => { (0, eval)(mock); }, mock);
  await page.goto('http://miku.test/index.html?ui={}&platform=mac&play=1#/home', { waitUntil: 'load' });
  await page.waitForTimeout(1200);
  // (the badge is set by hand here: no state from the player draws over it)
  const themes = await page.evaluate(() => { App.renderSignal = () => { }; return Theme.list.map(t => t.id); });
  const kinds = ['q-lossless', 'q-lossless dsp', 'q-bitperfect hires', 'q-bitperfect dsd', 'q-lossless upsample', 'q-low'];
  const bad = []; let n = 0;
  const measure = async (tag, sel = '#b-sigtxt', min = MIN) => {
    // the text's box and colour; then the same place with the text not painted
    const info = await page.evaluate(sel => {
      const s = document.querySelector(sel), cs = getComputedStyle(s), rg = document.createRange(), fill = cs.webkitTextFillColor;
      rg.selectNodeContents(s);
      const r = rg.getBoundingClientRect();
      s.style.webkitTextFillColor = 'transparent'; s.style.textShadow = 'none';
      return { color: fill && fill !== 'currentcolor' ? fill : cs.color, r: { x: r.x, y: r.y, width: r.width, height: r.height } };
    }, sel);
    const b64 = (await page.screenshot({ clip: info.r })).toString('base64');
    await page.evaluate(sel => { const s = document.querySelector(sel); s.style.webkitTextFillColor = ''; s.style.textShadow = ''; }, sel);
    const px = await helper.evaluate(async b64 => {
      const im = new Image(); im.src = 'data:image/png;base64,' + b64; await im.decode();
      const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
      const x = c.getContext('2d'); x.drawImage(im, 0, 0);
      const d = x.getImageData(0, 0, c.width, c.height).data, r = [];
      for (let i = 0; i < d.length; i += 4) r.push([d[i], d[i + 1], d[i + 2]]);
      return r;
    }, b64);
    const m = info.color.match(/[\d.]+/g).map(Number), txt = m.slice(0, 3), a = m.length > 3 ? m[3] : 1;
    const cs = px.map(p => ratio(a < 1 ? txt.map((v, i) => v * a + p[i] * (1 - a)) : txt, p)).sort((x, y) => x - y);
    const med = cs[cs.length >> 1];
    n++;
    if (med < min) bad.push(`${tag}: text ${info.color}, contrast ${med.toFixed(2)}`);
  };
  for (const th of themes) for (const mode of ['day', 'night']) {
    await page.evaluate(([t, m]) => Theme.set(t, m), [th, mode]); await page.waitForTimeout(350);
    for (const lite of [false, true]) {
      await page.evaluate(l => document.documentElement.classList.toggle('lite-signal', l), lite);
      for (const k of kinds) {
        await page.evaluate(k => { const el = document.querySelector('#b-sig'); el.className = 'sig'; el.offsetWidth; el.className = 'sig ' + k; document.querySelector('#b-sigtxt').textContent = 'FLAC 24/96'; }, k);
        await page.mouse.move(300, 300);
        // (the low quality alarm: its dark red comes on after the 0.6 s shake, app.css low-alarm)
        await page.waitForTimeout(!lite && k === 'q-low' ? 800 : 200);
        await measure(`${th}/${mode} ${k}${lite ? ' (lite)' : ''}`);
      }
    }
    await page.evaluate(() => document.documentElement.classList.remove('lite-signal'));
  }
  const badges = n;
  // 按住聽原音 held (the mouse down on it), in 放大 and every theme and mode
  await page.evaluate(() => { localStorage.setItem('miku.dsp.full', '1'); Dsp.set(c => { c.enabled = true; c.eqOn = true; }, true); Drawer.toggle('dsp'); });
  await page.waitForTimeout(900);
  for (const th of themes) for (const mode of ['day', 'night']) {
    await page.evaluate(([t, m]) => Theme.set(t, m), [th, mode]); await page.waitForTimeout(450);
    const at = await page.evaluate(() => { const r = document.querySelector('#dsp .dsp-ab').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    await page.mouse.move(at.x, at.y); await page.mouse.down(); await page.waitForTimeout(400);
    await measure(`${th}/${mode} 按住聽原音 held`, '#dsp .dsp-ab', MIN_HELD);
    await page.mouse.up(); await page.mouse.move(5, 5); await page.waitForTimeout(150);
  }
  await b.close();
  for (const x of bad) console.log('FAIL the text cannot be read: ' + x);
  console.log(`${badges} badges and ${n - badges} held buttons measured in ${themes.length} themes, ${bad.length} too faint`);
  console.log(bad.length ? 'FAIL' : 'PASS');
  process.exit(bad.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
