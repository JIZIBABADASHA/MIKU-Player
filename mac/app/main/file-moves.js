'use strict';
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

// exFAT and some network volumes cannot create hard links. An exclusive,
// flushed copy still never replaces a destination; a changed source is kept.
function copyExclusive(from, to, p, journal) {
  const stat = fs.lstatSync(from, { bigint: true });
  if (stat.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(from), to); return; }
  let input = null, output = null, created = false;
  const busy = () => Object.assign(new Error('檔案正在被其他程式使用，沒有改名'), { code: 'EBUSY' });
  try {
    input = fs.openSync(from, 'r');
    const before = fs.fstatSync(input, { bigint: true });
    if (!before.isFile() || stat.ino !== before.ino || stat.dev !== before.dev) throw busy();
    output = fs.openSync(to, 'wx', Number(before.mode)); created = true;
    if (journal) {
      const createdFile = fs.fstatSync(output, { bigint: true });
      logMove(journal, { from: p.from, pending: to, key: [createdFile.ino, createdFile.birthtimeNs].join('/') });
    }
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
    if (p.receipt) p.published = stampOf(target);
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || named.ino !== before.ino || named.dev !== before.dev) throw busy();
  } catch (e) {
    if (created) p.extra.push(to); // uncertain/partial copies never replace their surviving source
    throw e;
  } finally {
    if (output != null) try { fs.closeSync(output); } catch { }
    if (input != null) try { fs.closeSync(input); } catch { }
  }
}

// The first record describes the entire batch. Extra records identify files
// made by copying on volumes without hard links, before the source is removed.
function stampOf(s) { return [s.ino, s.birthtimeNs, s.size, s.mtimeNs].join('/'); }
function stamp(file) {
  try {
    return stampOf(fs.lstatSync(file, { bigint: true }));
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function logMove(journal, record, create = false) {
  const fd = fs.openSync(journal, create ? 'wx' : 'a', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(record) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
function transfer(p, to, journal) {
  const from = p.at;
  // Capture the identity before publication. A later occupant of this name must never be removed.
  if (p.receipt) p.published = stamp(from);
  try { fs.linkSync(from, to); }
  catch (e) {
    if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'EMLINK'].includes(e.code)) throw e;
    copyExclusive(from, to, p, journal);
    if (journal) {
      try { logMove(journal, { from: p.from, id: stamp(to) }); }
      catch (err) { p.extra.push(to); throw err; }
    }
  }
  try { fs.unlinkSync(from); }
  catch (e) {
    if (stamp(from)) p.extra.push(to); else p.at = to;
    throw e;
  }
  p.at = to;
}
// Only discard a journal-owned duplicate when a complete, unchanged source
// still exists and every byte of the duplicate matches its prefix.
function matchesPrefix(source, duplicate) {
  const a = fs.lstatSync(source), b = fs.lstatSync(duplicate);
  if (!a.isFile() || !b.isFile() || b.size > a.size) return false;
  const left = Buffer.allocUnsafe(256 * 1024), right = Buffer.allocUnsafe(left.length);
  const src = fs.openSync(source, 'r');
  let dup;
  try {
    dup = fs.openSync(duplicate, 'r');
    for (let pos = 0; pos < b.size;) {
      const n = Math.min(left.length, b.size - pos);
      if (fs.readSync(src, left, 0, n, pos) !== n || fs.readSync(dup, right, 0, n, pos) !== n ||
          !left.subarray(0, n).equals(right.subarray(0, n))) return false;
      pos += n;
    }
    return true;
  } finally {
    fs.closeSync(src);
    if (dup != null) fs.closeSync(dup);
  }
}
function recoverBatch(journal) {
  const raw = fs.readFileSync(journal, 'utf8');
  // A torn final append precedes the corresponding unlink. Do not guess.
  if (!raw.endsWith('\n')) throw new Error('Incomplete rename log: ' + journal);
  const [plan, ...copies] = raw.trimEnd().split('\n').map(line => JSON.parse(line));
  const claimed = new Set(), records = new Map();
  for (const c of copies) {
    if (!records.has(c.from)) records.set(c.from, []);
    records.get(c.from).push(c);
  }
  for (const p of plan) {
    if (!p.id || !path.isAbsolute(p.from) || path.dirname(p.from) !== path.dirname(p.to) ||
        path.dirname(p.tmp) !== path.dirname(p.from) || !path.basename(p.tmp).startsWith('MIKU.miku-rename-')) throw new Error(journal);
    const history = records.get(p.from) || [];
    const ids = new Set([p.id, ...history.map(c => c.id).filter(Boolean)]);
    // A file may have reached any of these names before the interruption.
    const matches = [p.from, p.tmp, p.to].filter(f => ids.has(stamp(f)));
    if (!matches.length || matches.some(f => claimed.has(f))) throw new Error('Missing or ambiguous file: ' + p.from);
    p.at = matches[0]; p.expected = stamp(p.at);
    if (!ids.has(p.expected)) throw new Error('Changed: ' + p.at);
    for (const f of [p.from, p.tmp, p.to]) {
      if (matches.includes(f)) continue;
      const id = stamp(f);
      if (id && history.some(c => c.pending === f && c.key === id.split('/').slice(0, 2).join('/'))) {
        if (claimed.has(f)) throw new Error('Ambiguous: ' + f);
        matches.push(f);
      }
    }
    p.extra = matches.slice(1).map(f => ({ file: f, expected: stamp(f) }));
    for (const f of matches) claimed.add(f);
  }
  for (const p of plan) {
    if (stamp(p.from) && !claimed.has(p.from)) throw new Error('Occupied: ' + p.from);
    if (p.at === p.to && stamp(p.tmp) && !p.extra.some(x => x.file === p.tmp)) throw new Error('Occupied: ' + p.tmp);
  }
  for (const p of plan) {
    for (const { file: f, expected } of p.extra) {
      if (path.resolve(f).normalize('NFC').toLowerCase() === path.resolve(p.at).normalize('NFC').toLowerCase()) continue;
      // A crash between link and unlink can leave two names for the same file.
      // Preserve independent copies if their ownership is uncertain.
      const a = fs.lstatSync(p.at, { bigint: true }), b = fs.lstatSync(f, { bigint: true });
      const linked = a.ino === b.ino && a.dev === b.dev && a.nlink > 1n;
      if ((!linked && !matchesPrefix(p.at, f)) || stamp(p.at) !== p.expected || stamp(f) !== expected)
        throw new Error('Two different copies: ' + f);
      fs.unlinkSync(f);
    }
  }
  for (const p of plan) if (p.at === p.to) transfer(p, p.tmp, journal);
  for (const p of plan) if (p.at === p.tmp) transfer(p, p.from, journal);
  fs.unlinkSync(journal);
}
function recoverMoves(dir) {
  const errors = [];
  if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) {
    if (!/^rename-[a-f0-9-]+\.jsonl$/.test(name)) continue;
    try { recoverBatch(path.join(dir, name)); }
    catch (e) { errors.push(name + ': ' + e.message); }
  }
  return errors;
}
// Only batches with dependencies need parking. Keep the extension so a song
// left behind by a power loss can still be discovered on the next scan.
// link/unlink supplies the no-replace guarantee missing from POSIX rename().
function moveFiles(files, dir) {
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
  const journal = dir && plan.length ? path.join(dir, 'rename-' + randomUUID() + '.jsonl') : null;
  if (journal) {
    fs.mkdirSync(dir, { recursive: true });
    logMove(journal, plan.map(({ from, to, tmp }) => ({ from, to, tmp, id: stamp(from) })), true);
  }
  const move = (p, to) => transfer(p, to, journal);
  try {
    if (park) for (const p of plan) move(p, p.tmp);
    for (const p of plan) move(p, p.to);
    if (journal) fs.unlinkSync(journal);
    if (plan.some(p => p.receipt)) return plan.map(p => p.published);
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
    if (journal && !retained.length) try { fs.unlinkSync(journal); } catch { }
    throw e;
  }
}

// Bulk copies on external volumes must not block Electron's host/UI thread.
function moveFilesAsync(files, dir) {
  if (files && !files.some(p => p.from !== p.to)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let answered = false;
    const worker = new Worker(__filename, { workerData: { mikuMoves: files, dir } });
    worker.once('message', r => { answered = true; r.error ? reject(Object.assign(new Error(r.error.message), r.error)) : resolve(r.result); });
    worker.once('error', reject);
    worker.once('exit', code => { if (!answered) reject(new Error('檔案處理程式已中止')); });
  });
}
if (!isMainThread && workerData && 'mikuMoves' in workerData) {
  try {
    const result = workerData.mikuMoves ? moveFiles(workerData.mikuMoves, workerData.dir) : recoverMoves(workerData.dir);
    parentPort.postMessage({ result });
  }
  catch (e) { parentPort.postMessage({ error: { message: e.message, code: e.code, stack: e.stack } }); }
}

function stillPublished(final, expected) { return !!expected && stamp(final) === expected; }
function undoPublish(source, final, expected) {
  if (!stamp(source) || !stillPublished(final, expected)) return false;
  fs.unlinkSync(final);
  return true;
}

module.exports = { moveFiles, moveFilesAsync, recoverMoves, stillPublished, undoPublish };
