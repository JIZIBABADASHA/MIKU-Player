'use strict';
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

// exFAT and some network volumes cannot create hard links. An exclusive,
// flushed copy still never replaces a destination; a changed source is kept.
function copyExclusive(from, to, p) {
  const stat = fs.lstatSync(from, { bigint: true });
  if (stat.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(from), to); return; }
  let input = null, output = null, created = false;
  const busy = () => Object.assign(new Error('檔案正在被其他程式使用，沒有改名'), { code: 'EBUSY' });
  try {
    input = fs.openSync(from, 'r');
    const before = fs.fstatSync(input, { bigint: true });
    if (!before.isFile() || stat.ino !== before.ino || stat.dev !== before.dev) throw busy();
    output = fs.openSync(to, 'wx', Number(before.mode)); created = true;
    const buffer = Buffer.allocUnsafe(256 * 1024); let done = 0n;
    while (done < before.size) {
      const n = fs.readSync(input, buffer, 0, Number(before.size - done > BigInt(buffer.length) ? BigInt(buffer.length) : before.size - done), null);
      if (!n) throw busy();
      for (let written = 0; written < n;) {
        const k = fs.writeSync(output, buffer, written, n - written);
        if (!k) throw busy();
        written += k;
      }
      done += BigInt(n);
    }
    fs.futimesSync(output, Number(before.atimeNs) / 1e9, Number(before.mtimeNs) / 1e9);
    fs.fsyncSync(output);
    const target = fs.fstatSync(output, { bigint: true });
    fs.closeSync(output); output = null;
    const filled = fs.lstatSync(to, { bigint: true });
    if (target.size !== before.size || filled.size !== before.size || filled.ino !== target.ino || filled.dev !== target.dev) throw busy();
    const after = fs.fstatSync(input, { bigint: true }), named = fs.lstatSync(from, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || named.ino !== before.ino || named.dev !== before.dev) throw busy();
  } catch (e) {
    if (created) p.extra.push(to); // uncertain/partial copies never replace their surviving source
    throw e;
  } finally {
    if (output != null) try { fs.closeSync(output); } catch { }
    if (input != null) try { fs.closeSync(input); } catch { }
  }
}

// Only batches with dependencies need parking. Keep the extension so a song
// left behind by a power loss can still be discovered on the next scan.
// link/unlink supplies the no-replace guarantee missing from POSIX rename().
function moveFiles(files) {
  const key = p => path.resolve(p).normalize('NFC').toLowerCase();
  const plan = files.filter(p => p.from !== p.to).map(p => ({ ...p, tmp: path.join(path.dirname(p.from), 'MIKU.miku-rename-' + randomUUID() + path.extname(p.from)), at: p.from, extra: [] }));
  const sources = new Set(), destinations = new Set();
  const exists = p => { try { fs.lstatSync(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
  for (const p of plan) {
    if (sources.has(key(p.from)) || destinations.has(key(p.to))) throw new Error('和另一首的新檔名相同');
    sources.add(key(p.from)); destinations.add(key(p.to));
  }
  for (const p of plan) {
    fs.lstatSync(p.from);
    if (exists(p.to) && !sources.has(key(p.to))) throw new Error('已經有同名的檔案：' + path.basename(p.to));
  }
  const park = plan.some(p => sources.has(key(p.to)));
  const move = (p, to) => {
    const from = p.at;
    try { fs.linkSync(from, to); } // fails atomically if a file appeared since validation
    catch (e) {
      if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'EMLINK'].includes(e.code)) throw e;
      copyExclusive(from, to, p);
    }
    try { fs.unlinkSync(from); }
    catch (e) {
      // An I/O error can leave the result uncertain (for example, a lost network
      // acknowledgement). Never remove the only remaining link to the payload.
      if (exists(from)) p.extra.push(to); else p.at = to;
      throw e;
    }
    p.at = to;
  };
  try {
    if (park) for (const p of plan) move(p, p.tmp);
    for (const p of plan) move(p, p.to);
  } catch (e) {
    // Undo committed destinations first; otherwise restoring a swap could collide.
    for (const p of plan) if (p.at === p.to) {
      try { move(p, park ? p.tmp : p.from); } catch { /* never replace a recovery file */ }
    }
    for (const p of plan) if (p.at === p.tmp) {
      try { move(p, p.from); } catch { /* leave the original payload at its recorded path */ }
    }
    const retained = [...new Set(plan.flatMap(p => (p.at !== p.from ? [p.at] : []).concat(p.extra.filter(exists))))];
    if (retained.length) e.message += '\n' + retained.join('\n');
    throw e;
  }
}

// Bulk copies on external volumes must not block Electron's host/UI thread.
function moveFilesAsync(files) {
  if (!files.some(p => p.from !== p.to)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let answered = false;
    const worker = new Worker(__filename, { workerData: { mikuMoves: files } });
    worker.once('message', r => { answered = true; r.error ? reject(Object.assign(new Error(r.error.message), r.error)) : resolve(); });
    worker.once('error', reject);
    worker.once('exit', code => { if (!answered) reject(new Error('檔案處理程式已中止')); });
  });
}
if (!isMainThread && workerData?.mikuMoves) {
  try { moveFiles(workerData.mikuMoves); parentPort.postMessage({ ok: true }); }
  catch (e) { parentPort.postMessage({ error: { message: e.message, code: e.code, stack: e.stack } }); }
}

module.exports = { moveFiles, moveFilesAsync };
