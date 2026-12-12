// De-Asspy panel behaviour test, in a real browser with MIKU's mock host (no player needed).
//   node tools/ui-test.js <MIKU wwwroot> [engine: chromium|webkit]
// Run by MIKU's tools/regress.sh. The EQ lives in MIKU's EQ card (進階 view, Dsp.v 3): MIKU's bands and this
// module's per-channel bands as one list. Checks that a band moves to the stage when it needs it (a channel), that the
// card's switch is the bands' switch, and that 單獨聽 (hold to solo a band) always ends with the confirmed
// settings sent again (let go normally, after the panel was redrawn while held, by keyboard, after the drawer closed,
// when the window lost focus), and that a redraw while held (the host redraws after every preview) does not end it.
const fs = require('fs'), path = require('path');
const [root, engine = 'chromium'] = process.argv.slice(2);
if (!root) { console.error('usage: node tools/ui-test.js <MIKU wwwroot> [chromium|webkit]'); process.exit(2); }
const web = path.join(__dirname, '..', 'web');
const mock = fs.readFileSync(path.join(root, '..', 'tools', 'ui-sweep', 'mock.js'), 'utf8');
const pw = (() => { try { return require(require.resolve('playwright', { paths: [path.join(root, '..', 'tools', 'ui-sweep')] })); } catch { return require('playwright'); } })();
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json' };

(async () => {
  // the engine asked for, else whichever one is installed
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
    let base = root; if (p.startsWith('/ext/')) { base = web; p = p.slice(4); }
    const f = path.join(base, p);
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) return route.fulfill({ status: 404, body: '' });
    route.fulfill({ status: 200, contentType: MIME[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) });
  });
  await page.addInitScript(mock => {
    localStorage.setItem('miku.dsp.eqView', 'adv');
    (0, eval)(mock);
    const call = Mock.call.bind(Mock), types = s => s.bands.map(x => x.type).join('/');
    let ps = { on: true, abSlot: 'A', bandsB: [], bandsOn: true, linearPhase: false, autoPreamp: true, ir: { on: false, path: '', gain: 0 },
      bands: [{ on: true, type: 'PK', ch: 'LR', fc: 120, gain: 3, q: 1, slope: 12 }, { on: true, type: 'HSC', ch: 'S', fc: 8000, gain: 2, q: 0.7, slope: 12 }],
      comp: { on: false, lo: 200, hi: 3000, attack: 10, release: 150, bands: [0, 1, 2].map(() => ({ threshold: -24, ratio: 2, makeup: 0 })) },
      space: { on: false, head: 'sadie-d1', angle: 30, room: 0.3, amount: 0.4, size: 1, timbre: 'original' } };
    window.__calls = []; window.__saved = types(ps); window.__dspCalls = [];
    Mock.call = (m, a, deliver) => {
      if (deliver) window.__deliver = deliver;
      if (m === 'ready') return call(m, a).then(r => {
        r.extensions = [{ id: 'prodsp', scripts: ['/ext/prodsp-hrtf.js', '/ext/prodsp-eq.js', '/ext/prodsp.js'], styles: ['/ext/prodsp.css'] }];
        Object.assign(r.settings.dsp, { enabled: true, eqOn: true, autoPreamp: true, bands: [{ on: true, type: 'PK', fc: 1000, gain: 2, q: 1 }] });
        r.settings.advancedDsp = true;   // (設定 → 進階 DSP: the host loads De-Asspy only then)
        return r;
      });
      if (m === 'dsp') { window.__dsp = a.eqOn ? 'on' : 'off'; window.__dspCalls.push(JSON.parse(JSON.stringify(a))); }
      if (m === 'ext.prodsp.get') return Promise.resolve({ settings: JSON.parse(JSON.stringify(ps)), ready: !window.__blocked, blocked: window.__blocked || null, status: [] });
      if (m === 'ext.prodsp.heads') return Promise.resolve({ heads: [] });
      if (m === 'ext.prodsp.preview') { window.__calls.push('preview:' + types(a.settings)); setTimeout(() => Dsp.render(), 20); return Promise.resolve({}); }   // like the host: the stage's change redraws the panel
      if (m === 'ext.prodsp.set') { window.__calls.push('set:' + types(a.settings)); window.__bandsOn = a.settings.bandsOn; ps = a.settings; window.__ps = JSON.parse(JSON.stringify(a.settings)); return Promise.resolve({ status: [] }); }
      return call(m, a);
    };
  }, mock);
  await page.goto('http://miku.test/index.html?ui={}&platform=windows&play=1#/home', { waitUntil: 'load' });
  await page.waitForTimeout(1200);
  // (the settings show in 放大 only: the side panel just switches; 12-01)
  const openPanel = async () => { await page.evaluate(() => { localStorage.setItem('miku.dsp.full', '1'); localStorage.setItem('miku.dsp.stage', 'eq'); if (Drawer.open !== 'dsp') Drawer.toggle('dsp'); Dsp.setOpen('eq', true); Dsp.render(); }); await page.waitForTimeout(600); };
  await openPanel();
  const saved = await page.evaluate(() => window.__saved);
  let bad = 0;
  const verdict = async name => {
    await page.waitForTimeout(250);
    const c = await page.evaluate(() => window.__calls.splice(0));
    const eq = await page.evaluate(() => window.__dsp);   // MIKU's own EQ is back on too
    const ok = c[0] && c[0].startsWith('preview:') && c[c.length - 1] === 'set:' + saved && eq === 'on';
    if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${c.join(' , ') || '(nothing sent)'}; MIKU EQ ${eq}`);
  };
  // still held: only the preview was sent, and the (maybe redrawn) button shows it — unless the hold was meant to end
  const held = async name => {
    if (/drawer closed|loses focus/.test(name)) return;
    const r = await page.evaluate(() => ({ c: window.__calls.slice(), on: !!document.querySelector('.pq-solo.on'), eq: window.__dsp }));
    const ok = r.c.length === 1 && r.c[0].startsWith('preview:') && r.on && r.eq === 'off';
    if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} (while held): ${r.c.join(' , ')}${r.on ? '' : ' (button not shown held)'}`);
  };
  const hold = async (name, mid) => {
    const el = await page.$('.pq-solo'); await el.scrollIntoViewIfNeeded(); const r = await el.boundingBox();
    await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2); await page.mouse.down(); await page.waitForTimeout(120);
    await mid(); await page.waitForTimeout(120);
    await held(name); await page.mouse.up(); await verdict(name);
  };
  // one list: MIKU's band first, then the stage's
  const list = await page.evaluate(() => [...document.querySelectorAll('.pq-chip:not(.pq-add)')].length);
  const one = list === 3; if (!one) bad++;
  console.log(`${one ? 'ok  ' : 'FAIL'} one list of MIKU's and the stage's bands: ${list} chips`);
  await hold('hold, let go', async () => {});
  await hold('hold, panel redrawn, let go', () => page.evaluate(() => Dsp.render()));
  await hold('hold, panel redrawn 3 times, let go', () => page.evaluate(() => { Dsp.render(); Dsp.render(); Dsp.render(); }));
  await page.focus('.pq-solo'); await page.keyboard.down(' '); await page.waitForTimeout(120);
  await page.evaluate(() => Dsp.render()); await page.waitForTimeout(120); await held('space held, panel redrawn'); await page.keyboard.up(' ');
  await verdict('space held, panel redrawn, space up');
  await hold('hold, drawer closed, let go', () => page.evaluate(() => Drawer.toggle('dsp')));
  await openPanel();
  await hold('hold, window loses focus, let go', () => page.evaluate(() => window.dispatchEvent(new Event('blur'))));
  // a band set to one channel moves from MIKU's EQ to the stage (and back to both: back to MIKU's)
  const moved = async (ch, want) => {
    await page.evaluate(() => { window.__calls = []; document.querySelectorAll('.pq-chip')[0].click(); });
    await page.waitForTimeout(150);
    await page.evaluate(ch => [...document.querySelectorAll('.pq-ed .seg button')].find(b => b.textContent === ch).click(), ch);
    await page.waitForTimeout(250);
    const r = await page.evaluate(() => ({ host: App.settings.dsp.bands.map(b => b.type + b.fc).join('/'), c: window.__calls.slice(-1)[0] || '' }));
    const ok = r.host === want.host && r.c === 'set:' + want.stage;
    if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} band set to ${ch}: MIKU ${r.host || '(none)'}, stage ${r.c}`);
  };
  // (the stage's own both-channel peak at 120 Hz moves to MIKU's EQ at the first change: MIKU's cores play it)
  await moved('L', { host: 'PK120', stage: 'PK/HSC' });
  await moved('L+R', { host: 'PK1000/PK120', stage: 'HSC' });
  // the host never stores a soloed band's moment (MIKU's EQ off): replay every 'dsp' call the page made through the Mac
  // host's own handling (mac/app/main/dsp-trial.js; Windows MainForm.cs does the same), saving after each one, as a
  // save timer that fires while the button is held would
  const trialJs = path.join(root, '..', '..', 'mac', 'app', 'main', 'dsp-trial.js');
  if (fs.existsSync(trialJs)) {
    const { DspTrial } = require(trialJs), calls = await page.evaluate(() => window.__dspCalls.splice(0));
    const t = new DspTrial(), S = { dsp: { enabled: true, eqOn: true } };
    let stored = 0, offStored = 0, previews = 0;
    for (const a of calls) {
      if (a.preview) previews++;
      t.apply(S, a, { enabled: false, eqOn: false });
      const f = JSON.parse(JSON.stringify(t.forSave(S)));
      stored++; if (!f.dsp.eqOn || 'preview' in f.dsp) offStored++;
    }
    const ok = previews > 0 && offStored === 0 && S.dsp.eqOn === true && !t.kept;
    if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} the host saves only the real EQ while a band is soloed: ${calls.length} calls, ${previews} previews, ${offStored} of ${stored} saves stored EQ off`);
  }
  // presets, 全部歸零 and the text carry the stage's bands and linear phase (the same EQ)
  const stage = () => page.evaluate(() => window.__calls.filter(x => x.startsWith('set:')).slice(-1)[0] || '');
  const sendWait = () => page.waitForTimeout(250);
  await page.evaluate(() => { window.__calls = []; MikuExt.dsp.prodsp.eqApply({ bands: [{ on: true, type: 'NOTCH', ch: 'M', fc: 1000, gain: 0, q: 5 }, { on: true, type: 'PK', ch: 'L', fc: 3000, gain: -2, q: 2 }], linearPhase: true }, Dsp.cfg); Dsp.render(); });
  await sendWait();
  // (the name in MIKU's small box: Electron has no prompt())
  // (the presets are a dropdown beside the EQ card's title, 12-02; 「把目前的 EQ 存成新的預設…」 inside it)
  const presetItem = async key => { await page.click('.dsp-card[data-key="eq"] .dsp-preset-pick'); await page.waitForTimeout(200); await page.evaluate(k => document.querySelector(`.menu button[data-key="${k}"]`).click(), key); };
  await presetItem('new');
  await page.waitForSelector('.pl-name .pick-q'); await page.fill('.pl-name .pick-q', 'T1'); await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  const pre = await page.evaluate(() => (App.settings.presets || []).find(p => p.name === 'T1'));
  const preOk = !!pre && pre.ext && pre.ext.prodsp && pre.ext.prodsp.linearPhase === true && pre.ext.prodsp.bands.map(b => b.type + b.ch).join('/') === 'NOTCHM/PKL';
  if (!preOk) bad++;
  console.log(`${preOk ? 'ok  ' : 'FAIL'} 儲存預設 keeps the stage's bands and linear phase: ${JSON.stringify(pre && pre.ext)}`);
  const chip = name => presetItem('p:' + name);
  const builtin = await page.evaluate(() => BUILTIN_PRESETS[0].name);
  // (a built-in: its chip in the card, user 12-02 「平直溫暖這些選項一樣放在原本的地方」; the user's own: the dropdown)
  await page.evaluate(() => { window.__calls = []; }); await page.click(`.dsp-card[data-key="eq"] .dsp-builtins .chip[data-name="${builtin}"]`); await sendWait();
  const b1 = await stage(), lp1 = await page.evaluate(() => MikuExt.dsp.prodsp.eqState().linearPhase);
  await page.evaluate(() => { window.__calls = []; }); await chip('T1'); await sendWait();
  const b2 = await stage(), r2 = await page.evaluate(() => ({ lp: MikuExt.dsp.prodsp.eqState().linearPhase, host: Dsp.cfg.bands.map(b => b.type + b.fc).join('/') }));
  const loadOk = b1 === 'set:' && lp1 === true && b2 === 'set:NOTCH/PK' && r2.lp === true && r2.host === 'PK1000/PK120';
  if (!loadOk) bad++;
  console.log(`${loadOk ? 'ok  ' : 'FAIL'} a built-in preset clears the stage's bands (${b1}, linear phase kept: ${lp1}); ★T1 brings them back (${b2}, ${r2.host}, linear phase ${r2.lp})`);
  // the text: MIKU's bands, then the stage's where the format can say them; what it cannot is listed
  await page.evaluate(() => [...document.querySelectorAll('.dsp-card[data-key="eq"] .dsp-actions button')].find(b => b.textContent.includes('匯入')).click());
  await page.waitForTimeout(200);
  const io = await page.evaluate(() => ({ text: document.querySelector('.popover textarea, textarea.inp').value, left: (document.querySelector('.dsp-io-left') || {}).textContent || '' }));
  const ioOk = /Channel: L\nFilter \d+: ON PK Fc 3000 Hz Gain -2\.0 dB/.test(io.text) && /Channel: all/.test(io.text) && !/NO Fc/.test(io.text) && /M \/ S/.test(io.left) && /線性相位/.test(io.left);
  if (!ioOk) bad++;
  console.log(`${ioOk ? 'ok  ' : 'FAIL'} 匯出: the stage's L band as Channel: L, the M notch and linear phase listed as left out (${io.left.trim()})`);
  await page.evaluate(() => { window.__calls = []; const ta = document.querySelector('textarea.inp'); ta.value = 'Preamp: -3.0 dB\nFilter 1: ON PK Fc 500 Hz Gain 2.0 dB Q 1.00\nChannel: R\nFilter 2: ON NO Fc 1000 Hz Q 5.00\nChannel: all';
    [...ta.parentElement.querySelectorAll('button')].find(b => b.textContent === '套用').click(); });
  await sendWait();
  const im = await page.evaluate(() => ({ host: Dsp.cfg.bands.map(b => b.type + b.fc).join('/'), st: MikuExt.dsp.prodsp.eqState().bands.map(b => b.type + b.ch + b.fc).join('/') }));
  const imOk = im.host === 'PK500' && im.st === 'NOTCHR1000';
  if (!imOk) bad++;
  console.log(`${imOk ? 'ok  ' : 'FAIL'} 匯入: each band where it can play (MIKU ${im.host}, stage ${im.st})`);
  // 基礎 → 全部歸零: the stage's bands go too, and 復原 brings everything back
  await page.evaluate(() => { MikuExt.dsp.prodsp.eqApply({ bands: [{ on: true, type: 'NOTCH', ch: 'M', fc: 1000, gain: 0, q: 5 }] }, Dsp.cfg); Dsp.cfg.bands = [{ on: true, type: 'PK', fc: 500, gain: 4, q: 1 }]; Dsp.setEqView('basic'); Dsp.render(); });
  await sendWait();
  const more = await page.evaluate(() => !!document.querySelector('.geq-more'));
  await page.evaluate(() => { window.__calls = []; [...document.querySelectorAll('.dsp-card[data-key="eq"] .dsp-actions button')].find(b => b.textContent === '全部歸零').click(); });
  await sendWait();
  const z = await page.evaluate(() => ({ flat: Dsp.cfg.bands.length === 15 && Dsp.cfg.bands.every(b => !b.gain), undo: !!document.querySelector('.geq-note') }));
  const zs = await stage();
  await page.evaluate(() => { window.__calls = []; [...document.querySelectorAll('.geq-note button')].find(b => b.textContent === '復原').click(); });
  await sendWait();
  const u = await page.evaluate(() => ({ host: Dsp.cfg.bands.map(b => b.type + b.fc + ':' + b.gain).join('/'), lp: MikuExt.dsp.prodsp.eqState().linearPhase }));
  const us = await stage();
  const zOk = more && z.flat && z.undo && zs === 'set:' && us === 'set:NOTCH' && u.host === 'PK500:4' && u.lp === true;
  if (!zOk) bad++;
  console.log(`${zOk ? 'ok  ' : 'FAIL'} 基礎 全部歸零 clears the stage's bands too (${zs || '(not sent)'}${more ? ', hint shown' : ', no hint'}), 復原 brings them back (${us}, ${u.host}, linear phase ${u.lp})`);
  await page.evaluate(() => { Dsp.setEqView('adv'); Dsp.render(); });
  await page.waitForTimeout(300);
  // a typed frequency (a click on the value): that exact frequency, though the slider moves in log steps
  const fRow = await page.evaluateHandle(() => [...document.querySelectorAll('.pq-ed .dsp-row')].find(r => r.querySelector('.dsp-lbl') && r.querySelector('.dsp-lbl').textContent === '頻率'));
  let tf = null;
  if (fRow.asElement()) {
    await (await fRow.asElement().$('.v')).click();
    await page.waitForSelector('.pq-ed .typein-box');
    await page.fill('.pq-ed .typein-box', '1234'); await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    tf = await page.evaluate(() => [...Dsp.cfg.bands, ...((MikuExt.dsp.prodsp.eqState() || {}).bands || [])].some(b => b.fc === 1234));
  }
  if (!tf) bad++;
  console.log(`${tf ? 'ok  ' : 'FAIL'} 進階: a typed frequency (1234) is taken exactly`);
  // the card's switch is the bands' switch
  await page.evaluate(() => { window.__calls = []; document.querySelector('.dsp-card[data-key="eq"] h3 .switch').click(); });
  await page.waitForTimeout(300);
  const off = await page.evaluate(() => ({ eqOn: App.settings.dsp.eqOn, sent: window.__calls.filter(x => x.startsWith('set:')).length }));
  const offOk = off.eqOn === false && off.sent > 0;
  if (!offOk) bad++;
  console.log(`${offOk ? 'ok  ' : 'FAIL'} EQ switched off: the stage's bands follow (${off.sent} sent)`);
  // the playback changes under the panel (the Mac's own core on Web Audio without the WebAssembly build): the host says
  // blocked=web, and the processing order and the cards follow at once, without a reload; back, and they come back
  const swap = (blocked, mode) => page.evaluate(([blocked, mode]) => {
    window.__blocked = blocked;
    window.__deliver({ ev: 'state', d: { ...App.state, signal: { ...(App.state.signal || {}), mode } } });
  }, [blocked, mode]);
  const deasspy = () => page.evaluate(() => ({ order: Dsp.chain().filter(x => x.mod === 'prodsp').length, why: /Web Audio/.test(document.querySelector('#dsp-body').textContent) }));
  await swap(null, 'WASAPI');   // the first state: what the page starts from
  await page.evaluate(() => { document.querySelector('.dsp-card[data-key="eq"] h3 .switch').click(); });   // EQ on again
  await page.waitForTimeout(300);
  const w0 = await deasspy();
  await swap('web', 'Web Audio'); await page.waitForTimeout(400);
  const w1 = await deasspy();
  await swap(null, 'Core Audio'); await page.waitForTimeout(400);
  const w2 = await deasspy();
  const wOk = w0.order > 0 && !w0.why && w1.order === 0 && w1.why && w2.order > 0 && !w2.why;
  if (!wOk) bad++;
  console.log(`${wOk ? 'ok  ' : 'FAIL'} another backend (blocked=web): the order and the cards follow without a reload (${JSON.stringify([w0, w1, w2])})`);
  // with another playback core that runs the stage (Daphne), De-Asspy's steps stay in the processing order and their small
  // card (進階效果) is lit (user 12-02: 「為什麼deasspy明明開了」「還是要寫沒有改變」: the core's list has 'stage', not the module's own keys)
  const viaCore = await page.evaluate(async () => {
    const was = [App.settings.audioCore, App.cores];
    const m = MikuExt.dsp.prodsp, st = m.saveState(); m.loadState({ ...st, on: true, space: { ...st.space, on: true } });
    const look = () => { Dsp.render(); const n = document.querySelector('.dsp-chain .dsp-node[data-stage="fx"]'); return { steps: Dsp.chain().filter(x => x.mod === 'prodsp').map(x => x.text).join(), lit: !!n && n.classList.contains('on'), what: n ? n.querySelector('small').textContent : '' }; };
    const own = look();
    App.cores = [{ id: 'daphne', name: 'Daphne', dsp: ['eq', 'preamp', 'loud', 'cf', 'ch', 'lim', 'stage'] }]; App.settings.audioCore = 'daphne';
    const other = look();
    App.cores = [{ id: 'old', name: 'Old', dsp: ['eq', 'preamp', 'cf'] }]; App.settings.audioCore = 'old';
    const none = look();
    [App.settings.audioCore, App.cores] = was; m.loadState(st); Dsp.render();
    return { own, other, none };
  });
  { const v = viaCore, ok = /虛擬喇叭/.test(v.own.steps) && v.own.lit && /虛擬喇叭/.test(v.other.steps) && v.other.lit && /虛擬喇叭/.test(v.other.what) && !v.none.steps && !/虛擬喇叭/.test(v.none.what);
    if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} De-Asspy's steps in the order with MIKU's core and with one that runs the stage (not with one that does not): ${JSON.stringify(v)}`); }
  // MIKU's merged order (Dsp.v 4; user 12-02: 「把鏈路中的de-asspy這個名字拿掉」「合併一些鏈路」「de asspy放在最左上角」): no
  // small card and no group called De-Asspy; its name is the panel's title; its tools are one small card, 進階效果 (the
  // user picked 「6 張：只併最明顯的」), each with its switch, and its auto clipping guard with them; the side panel lists
  // those switches. Crossfeed and 聲道 stay MIKU's own cards; 輸出 is the volume's clipping guard and the limiter
  const merged = await page.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const shown = () => [...document.querySelectorAll('#dsp .dsp-card')].filter(c => c.offsetParent).map(c => c.dataset.key).sort().join();
    const names = () => [...document.querySelectorAll('#dsp .dsp-chain .dsp-node b')].map(b => b.textContent).join();
    const out = { title: document.querySelector('#dsp .drawer-head h2').textContent, names: names(), head: !!document.querySelector('#dsp .dsp-ext > .dsp-group-h'),
      inOrder: Dsp.chain().some(x => /De-Asspy/.test(x.text)) };
    Dsp.setFullSel('fx'); await wait(200); out.fx = shown(); out.auto = !!document.querySelector('#dsp .prodsp-auto')?.offsetParent;
    Dsp.setFullSel('cf'); await wait(200); out.cf = shown();
    Dsp.setFullSel('out'); await wait(200); out.out = shown(); out.autoOut = !!document.querySelector('#dsp .prodsp-auto')?.offsetParent;
    Dsp.setFull(false); await wait(700);
    out.parts = [...document.querySelectorAll('#dsp .dsp-chain .dsp-node')].map(n => n.dataset.stage + ':' + [...n.querySelectorAll('.dsp-node-part')].map(p => p.textContent).join('+')).join(' ');
    Dsp.setFull(true, 'eq'); await wait(700);
    return out;
  });
  { const m = merged, ok = m.title === 'De-Asspy' && m.names === 'EQ,響度,Crossfeed,聲道,進階效果,輸出' && !m.head && !m.inOrder && m.fx === 'prodsp.comp,prodsp.ir,prodsp.space' && m.cf === 'cf' && m.out === 'lim,preamp' && m.auto && !m.autoOut
      && m.parts === 'eq: loud: cf: ch: fx:IR 摺積+虛擬喇叭+多頻段壓縮 out:限制器';
    if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} the merged order: De-Asspy is the panel's title, no card of that name; its tools on 進階效果, their switches in the side panel: ${JSON.stringify(m)}`); }
  // …no master switch of its own there: the stage is on while any tool is. Settings left with the old master off and
  // tools on keep sounding as they did (the tools are switched off); a tool switched on turns the stage on, off: off
  const master = await page.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const m = MikuExt.dsp.prodsp, st = m.saveState();
    m.loadState({ ...st, on: false, linearPhase: false, bands: [], space: { ...st.space, on: true }, comp: { ...st.comp, on: true } });
    Dsp.setFullSel('fx'); await wait(300);
    const sw = () => document.querySelector('#dsp .dsp-card[data-key="prodsp.space"] > h3 .switch');
    const now = () => ({ on: window.__ps.on, space: window.__ps.space.on, comp: window.__ps.comp.on, sw: sw().classList.contains('on'), steps: Dsp.chain().filter(x => x.mod === 'prodsp').map(x => x.text).join() });
    const legacy = now();
    sw().click(); await wait(300); const on = now();
    sw().click(); await wait(300); const off = now();
    m.loadState(st); Dsp.setFullSel('eq'); await wait(300);
    return { legacy, on, off };
  });
  { const m = master, ok = !m.legacy.on && !m.legacy.space && !m.legacy.comp && !m.legacy.sw && !m.legacy.steps && m.on.on && m.on.space && m.on.sw && /虛擬喇叭/.test(m.on.steps) && !m.off.on && !m.off.space && !m.off.steps;
    if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} no master switch in the merged order: old master-off settings stay silent; a tool's switch turns the stage on and off: ${JSON.stringify(m)}`); }
  if (errs.length) { bad++; console.log('FAIL page errors:\n  ' + [...new Set(errs)].join('\n  ')); }
  await b.close();
  console.log(bad ? `FAIL ${bad}` : 'PASS');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
