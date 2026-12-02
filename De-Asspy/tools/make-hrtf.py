#!/usr/bin/env python3
"""SOFA (SimpleFreeFieldHRIR) -> .dahrtf, the compact HRTF set the virtual speakers read (native/prodsp_space.h).

    python3 tools/make-hrtf.py in.sofa out.dahrtf [--taps N]

Keeps a fixed grid of directions (the nearest measured one to each; the measured position is stored), removes the
delay common to every response (never the delays between ears or directions), keeps N taps and quantizes to 16 bits.
The page converts an imported SOFA file the same way (web/prodsp-hrtf.js).

Format (little-endian): "DAHRTF1\\0", float64 rate, int32 count, int32 taps, float32 scale, int32 0,
count x (float32 azimuth, float32 elevation) in degrees (azimuth counterclockwise from the front, +90 = left),
count x 2 (left, right) x taps int16 (x scale / 32767)."""
import struct, sys
import numpy as np
import h5py

def grid():
    out = [(az, 0) for az in range(0, 360, 5)]
    for el in (-30, -15, 15, 30, 45): out += [(az, el) for az in range(0, 360, 10)]
    for el in (-45, 60): out += [(az, el) for az in range(0, 360, 20)]
    return out + [(0, 90)]

def unit(az, el):
    a, e = np.radians(az), np.radians(el)
    return np.stack([np.cos(e) * np.cos(a), np.cos(e) * np.sin(a), np.sin(e)], axis=-1)

def main():
    args = sys.argv[1:]
    taps = 0
    if '--taps' in args: i = args.index('--taps'); taps = int(args[i + 1]); del args[i:i + 2]
    src, dst = args
    f = h5py.File(src, 'r')
    ir = np.asarray(f['Data.IR'][:], dtype=np.float64)          # M x 2 x N
    pos = np.asarray(f['SourcePosition'][:], dtype=np.float64)  # M x 3 (azimuth, elevation, distance)
    rate = float(f['Data.SamplingRate'][0])
    if f['SourcePosition'].attrs.get('Type', b'spherical') not in (b'spherical', 'spherical'): raise SystemExit('cartesian positions: not supported')
    u = unit(pos[:, 0], pos[:, 1])
    pick = []
    for az, el in grid():
        i = int(np.argmax(u @ unit(az, el)))
        if i not in pick: pick.append(i)
    ir = ir[pick]; pos = pos[pick]
    a = np.abs(ir); on = np.argmax(a >= 0.1 * a.max(axis=2, keepdims=True), axis=2)
    start = max(0, int(on.min()) - int(round(8 * rate / 48000)))
    if not taps: taps = int(round(208 * rate / 48000))
    seg = np.zeros((len(pick), 2, taps))
    n = min(taps, ir.shape[2] - start); seg[:, :, :n] = ir[:, :, start:start + n]
    fade = int(round(16 * rate / 48000)); seg[:, :, taps - fade:] *= 0.5 + 0.5 * np.cos(np.pi * (np.arange(fade) + 1) / fade)
    scale = float(np.abs(seg).max())
    q = np.round(seg / scale * 32767).astype('<i2')
    with open(dst, 'wb') as o:
        o.write(b'DAHRTF1\0' + struct.pack('<diifi', rate, len(pick), taps, scale, 0))
        o.write(np.stack([pos[:, 0] % 360, pos[:, 1]], axis=1).astype('<f4').tobytes())
        o.write(q.tobytes())
    print(f'{dst}: {len(pick)} directions, {taps} taps at {rate:g} Hz')

if __name__ == '__main__':
    main()
