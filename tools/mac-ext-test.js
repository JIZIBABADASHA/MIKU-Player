// The Mac ExtensionManager (mac/app/main/extensions.js) with 進階 DSP, on fixture folders: De-Asspy is not loaded while
// it is off; switched on, the copy inside the app wins over an old one in the user's extensions folder; switched off
// again, it leaves the page's list and the DSP chain. Run by tools/regress.sh (step 2d).
//   node tools/mac-ext-test.js
const fs = require('fs'), os = require('os'), path = require('path'), Module = require('module');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-ext-'));
const userData = path.join(tmp, 'data'), res = path.join(tmp, 'Resources');
// common.js asks Electron for the data folder: a stand-in that answers with the fixture's
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...a) { return req === 'electron' ? 'electron-stub' : resolve.call(this, req, ...a); };
require.cache['electron-stub'] = { id: 'electron-stub', filename: 'electron-stub', loaded: true,
  exports: { app: { getPath: () => userData, isPackaged: true, getName: () => 'MIKU', getVersion: () => '0.0.0' } } };
process.resourcesPath = res;
const mod = (dir, id, tag) => {
  fs.mkdirSync(dir, { recursive: true });
  const dsp = id === 'prodsp' ? ", dsp: { library: '/x' }" : '';
  fs.writeFileSync(path.join(dir, 'extension.js'), `module.exports = { id: '${id}', tag: '${tag}'${dsp}, start() {} };`);
};
let bad = 0;
const check = (ok, name, info) => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${info ? ': ' + info : ''}`); };
try {
  const { ExtensionManager } = require(path.join(__dirname, '..', 'mac', 'app', 'main', 'extensions.js'));
  const { AppPaths } = require(path.join(__dirname, '..', 'mac', 'app', 'main', 'common.js'));
  mod(path.join(AppPaths.Root, 'extensions', 'prodsp'), 'prodsp', 'old module');
  mod(path.join(res, 'ext', 'prodsp'), 'prodsp', 'built-in');
  mod(path.join(res, 'ext', 'other'), 'other', 'other');
  const E = new ExtensionManager();
  const roots = E.roots().filter(r => !r.only && !/Extensions$/.test(r.dir));   // not this checkout's own modules
  E.roots = () => roots;
  E.advanced = false; E.loadAll(() => ({}));
  const ids = () => E.loaded.map(l => l.ext.id + (l.ext.tag ? ' (' + l.ext.tag + ')' : '')).join(', ');
  check(!E.loaded.some(l => l.ext.id === 'prodsp') && E.loaded.some(l => l.ext.id === 'other'), '進階 DSP off: De-Asspy not loaded', ids());
  check(!E.dspStage() && !E.list().some(x => x.id === 'prodsp'), '… not in the chain or the page');
  E.advanced = true; E.loadAdvanced();
  const p = E.loaded.find(l => l.ext.id === 'prodsp');
  check(!!p && p.ext.tag === 'built-in', 'switched on: the copy inside the app, not the old module', ids());
  check(!!E.dspStage() && E.list().some(x => x.id === 'prodsp'), '… in the chain and the page');
  E.advanced = false;
  check(!E.dspStage() && !E.list().some(x => x.id === 'prodsp'), 'switched off again: out of the chain and the page');
} catch (e) { bad++; console.log('FAIL ' + (e && e.stack || e)); }
fs.rmSync(tmp, { recursive: true, force: true });
console.log(bad ? `FAIL ${bad}` : 'PASS');
process.exit(bad ? 1 : 0);
