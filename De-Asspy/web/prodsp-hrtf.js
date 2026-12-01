'use strict';
/* De-Asspy: an imported SOFA file -> the compact .dahrtf the virtual speakers read (as tools/make-hrtf.py does).
 * Supported: AES69 SOFA, convention SimpleFreeFieldHRIR (Data.IR M x 2 x N, SourcePosition in spherical degrees,
 * Data.SamplingRate); anything else is refused with the reason. Reads HDF5 with jsfive (vendor/hdf5.js), loaded only
 * when a file is imported. */
(() => {
  const base = (document.currentScript && document.currentScript.src || '').replace(/[^/]*$/, '');
  let lib = null;
  const loadLib = () => lib || (lib = new Promise((ok, fail) => {
    if (globalThis.hdf5) return ok(globalThis.hdf5);
    const el = document.createElement('script');
    el.src = base + 'vendor/hdf5.js';
    el.onload = () => (globalThis.hdf5 ? ok(globalThis.hdf5) : fail(new Error('hdf5.js did not load')));
    el.onerror = () => { lib = null; fail(new Error('hdf5.js did not load')); };
    document.head.appendChild(el);
  }));

  function grid() {
    const out = [];
    for (let az = 0; az < 360; az += 5) out.push([az, 0]);
    for (const el of [-30, -15, 15, 30, 45]) for (let az = 0; az < 360; az += 10) out.push([az, el]);
    for (const el of [-45, 60]) for (let az = 0; az < 360; az += 20) out.push([az, el]);
    out.push([0, 90]);
    return out;
  }
  const unit = (az, el) => { const a = az * Math.PI / 180, e = el * Math.PI / 180; return [Math.cos(e) * Math.cos(a), Math.cos(e) * Math.sin(a), Math.sin(e)]; };
  const text = v => (v == null ? '' : Array.isArray(v) ? text(v[0]) : typeof v === 'string' ? v : new TextDecoder().decode(v)).trim();

  // bytes: the SOFA file (ArrayBuffer). Returns { bytes: Uint8Array (.dahrtf), directions, taps, rate }
  async function fromSofa(bytes) {
    const h5 = await loadLib();
    let f;
    try { f = new h5.File(bytes, 'import.sofa'); } catch (e) { throw new Error('不是 SOFA 檔（HDF5 讀不出來）'); }
    const get = n => { try { return f.get(n); } catch { return null; } };
    const conv = text(f.attrs && f.attrs.SOFAConventions);
    if (conv && conv !== 'SimpleFreeFieldHRIR') throw new Error(`只支援 SimpleFreeFieldHRIR，這個檔是 ${conv}`);
    const ir = get('Data.IR'), pos = get('SourcePosition'), sr = get('Data.SamplingRate');
    if (!ir || !pos || !sr) throw new Error('缺少 Data.IR、SourcePosition 或 Data.SamplingRate（不是 SimpleFreeFieldHRIR）');
    const [M, R, N] = ir.shape;
    if (ir.shape.length !== 3 || R !== 2 || !(M > 0) || !(N >= 8)) throw new Error('Data.IR 必須是 M × 2 × N（兩耳）');
    const type = text(pos.attrs && pos.attrs.Type) || 'spherical';
    if (type !== 'spherical') throw new Error('SourcePosition 必須是球座標（spherical）');
    const units = text(pos.attrs && pos.attrs.Units);
    if (units && !/degree/.test(units)) throw new Error('SourcePosition 的角度必須是度（degree）');
    const rate = +[].concat(sr.value)[0];
    if (!(rate >= 8000 && rate <= 384000)) throw new Error('取樣率不合理：' + rate);
    const P = pos.value, D = ir.value;
    if (P.length < 3 * M || D.length < M * 2 * N) throw new Error('資料大小不符');
    // Data.Delay: samples in front of each response (1 x 2 or M x 2), kept
    const dl = get('Data.Delay'), delay = dl ? Array.from(dl.value) : [0, 0];
    const del = (m, r) => Math.max(0, Math.round(delay.length >= 2 * M ? delay[2 * m + r] : delay[r] || 0));
    const U = []; for (let m = 0; m < M; m++) U.push(unit(P[3 * m], P[3 * m + 1]));
    const pick = [];
    for (const [az, el] of grid()) {
      const q = unit(az, el); let best = 0, bv = -2;
      for (let m = 0; m < M; m++) { const c = U[m][0] * q[0] + U[m][1] * q[1] + U[m][2] * q[2]; if (c > bv) { bv = c; best = m; } }
      if (!pick.includes(best)) pick.push(best);
    }
    // the common delay (the earliest -20 dB onset, minus a little) comes off every response, never the delays between them
    const sample = (m, r, t) => { const d = del(m, r); return t >= d && t - d < N ? D[(m * 2 + r) * N + t - d] : 0; };
    const len = N + Math.max(...pick.map(m => Math.max(del(m, 0), del(m, 1))));
    let first = Infinity;
    for (const m of pick) for (let r = 0; r < 2; r++) {
      let top = 0; for (let t = 0; t < len; t++) top = Math.max(top, Math.abs(sample(m, r, t)));
      for (let t = 0; t < len; t++) if (Math.abs(sample(m, r, t)) >= 0.1 * top) { first = Math.min(first, t); break; }
    }
    const start = Math.max(0, (isFinite(first) ? first : 0) - Math.round(8 * rate / 48000));
    const taps = Math.max(32, Math.min(len - start, Math.round(208 * rate / 48000)));
    const fade = Math.round(16 * rate / 48000);
    const seg = new Float64Array(pick.length * 2 * taps);
    let scale = 0;
    pick.forEach((m, i) => { for (let r = 0; r < 2; r++) for (let t = 0; t < taps; t++) {
      let v = sample(m, r, start + t);
      if (t >= taps - fade) v *= 0.5 + 0.5 * Math.cos(Math.PI * (t - (taps - fade) + 1) / fade);
      if (!Number.isFinite(v)) v = 0;
      seg[(i * 2 + r) * taps + t] = v; scale = Math.max(scale, Math.abs(v));
    } });
    if (!(scale > 0)) throw new Error('響應全是 0');
    const n = pick.length, out = new ArrayBuffer(32 + n * 8 + n * 2 * taps * 2), dv = new DataView(out);
    'DAHRTF1\0'.split('').forEach((c, i) => dv.setUint8(i, c.charCodeAt(0)));
    dv.setFloat64(8, rate, true); dv.setInt32(16, n, true); dv.setInt32(20, taps, true); dv.setFloat32(24, scale, true); dv.setInt32(28, 0, true);
    pick.forEach((m, i) => { dv.setFloat32(32 + 8 * i, ((P[3 * m] % 360) + 360) % 360, true); dv.setFloat32(36 + 8 * i, P[3 * m + 1], true); });
    const at = 32 + n * 8;
    for (let k = 0; k < seg.length; k++) dv.setInt16(at + 2 * k, Math.round(seg[k] / scale * 32767), true);
    return { bytes: new Uint8Array(out), directions: n, taps, rate };
  }

  globalThis.DeAsspyHrtf = { fromSofa };
})();
