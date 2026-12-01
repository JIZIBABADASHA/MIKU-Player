// De-Asspy: the virtual speakers ("soundstage"). Two loudspeakers in front of the listener, heard through a measured
// head (an HRTF set) in a small, well-damped room, as four impulse responses (each input to each ear) for the
// convolver's true-stereo kernel. Made on the control thread (or in the Web Audio worker), never on an audio thread.
//
// What keeps it natural (and not "big and hollow"):
//   - the direct sound comes from real measured head responses (interaural time and level differences, the pinna's
//     cues), not from phase tricks; each early reflection arrives from its own direction through the same head;
//   - the direct sound stays the loudest part: the room is a few early reflections (image sources of a shoebox,
//     duller with each bounce) and a short tail whose highs die faster, binaural coherence like a real diffuse field
//     (high in the bass, low above ~700 Hz); below ~120 Hz the room adds nothing (no boom);
//   - timbre: by default the centre (what both speakers share: vocals, bass, kick) is equalized flat, so a mono
//     signal keeps the original tone and loudness and only the space changes; "speakers" mode instead keeps the
//     tone of real loudspeakers heard in the room (diffuse-field equalized head).
#pragma once
#include "prodsp_math.h"

namespace pro {

// An HRTF set: n directions (azimuth in degrees counterclockwise from the front, +90 = left; elevation up), a
// head-related impulse response per ear at `rate`. Read from a .dahrtf file (tools/make-hrtf.py).
struct HrtfSet {
    double rate = 0;
    int taps = 0;
    std::vector<double> az, el, ir;   // ir: [(d * 2 + ear) * taps + t]
    int n() const { return int(az.size()); }
    const double *h(int d, int ear) const { return &ir[(size_t(d) * 2 + size_t(ear)) * size_t(taps)]; }
};

inline bool parseHrtf(const uint8_t *b, size_t len, HrtfSet &o, std::string &err) {
    err.clear();
    if (len < 32 || std::memcmp(b, "DAHRTF1\0", 8) != 0) { err = "not an HRTF set (.dahrtf)"; return false; }
    double rate; int32_t count, taps, zero; float scale;
    std::memcpy(&rate, b + 8, 8); std::memcpy(&count, b + 16, 4); std::memcpy(&taps, b + 20, 4); std::memcpy(&scale, b + 24, 4); std::memcpy(&zero, b + 28, 4);
    if (!(rate >= 8000 && rate <= 384000) || count < 1 || count > 20000 || taps < 8 || taps > 4096 || !(scale > 0 && std::isfinite(scale))) {
        err = "HRTF set header out of range"; return false;
    }
    const size_t need = 32 + size_t(count) * 8 + size_t(count) * 2 * size_t(taps) * 2;
    if (len != need) { err = "HRTF set size does not match"; return false; }
    o.rate = rate; o.taps = taps; o.az.resize(size_t(count)); o.el.resize(size_t(count)); o.ir.resize(size_t(count) * 2 * size_t(taps));
    const uint8_t *p = b + 32;
    for (int32_t i = 0; i < count; ++i) {
        float a, e; std::memcpy(&a, p, 4); std::memcpy(&e, p + 4, 4); p += 8;
        if (!std::isfinite(a) || !std::isfinite(e)) { err = "HRTF set direction out of range"; return false; }
        o.az[size_t(i)] = a; o.el[size_t(i)] = std::clamp(double(e), -90.0, 90.0);
    }
    const double k = double(scale) / 32767.0;
    for (size_t i = 0; i < o.ir.size(); ++i) { int16_t v; std::memcpy(&v, p + 2 * i, 2); o.ir[i] = v * k; }
    return true;
}

struct SpaceParams {
    double angle = 30;    // each speaker's angle from the front, degrees (10 .. 60)
    double room = 0.2;    // room size 0 (small, ~4 x 5 m) .. 1 (large, ~10 x 12 m)
    double amount = 0.3;  // how much room: 0 = the speakers alone (anechoic) .. 1 = a lively room
    double head = 1.0;    // head size (scales the interaural time difference) 0.8 .. 1.2
    int timbre = 0;       // 0: the centre keeps the original tone; 1: real loudspeakers' tone (diffuse-field)
};

namespace space {

constexpr double kSound = 343.0;

inline void unitv(double az, double el, double *u) {
    const double a = az * M_PI / 180, e = el * M_PI / 180;
    u[0] = std::cos(e) * std::cos(a); u[1] = std::cos(e) * std::sin(a); u[2] = std::sin(e);
}

// minimum-phase version of a magnitude response given on n / 2 + 1 bins of an n-point FFT (real cepstrum), `len` taps
inline std::vector<double> minPhase(const std::vector<double> &mag, int n, int len) {
    std::vector<double> re(size_t(n), 0.0), im(size_t(n), 0.0);
    double top = 0; for (double m : mag) top = std::max(top, m);
    const double floor = std::max(top * 1e-5, 1e-12);
    for (int i = 0; i <= n / 2; ++i) { const double l = std::log(std::max(mag[size_t(i)], floor)); re[size_t(i)] = l; if (i > 0 && i < n / 2) re[size_t(n - i)] = l; }
    auto fft = FftTables::get(n);
    fft->transform(re.data(), im.data(), true);
    for (int i = 0; i < n; ++i) { re[size_t(i)] /= n; im[size_t(i)] = 0; }
    for (int i = 1; i < n / 2; ++i) { re[size_t(i)] *= 2; re[size_t(n - i)] = 0; }   // fold the cepstrum: causal
    fft->transform(re.data(), im.data(), false);
    for (int i = 0; i < n; ++i) {   // exp of the complex log spectrum
        const double m = std::exp(re[size_t(i)]); const double ph = im[size_t(i)];
        re[size_t(i)] = m * std::cos(ph); im[size_t(i)] = m * std::sin(ph);
    }
    fft->transform(re.data(), im.data(), true);
    std::vector<double> h(static_cast<size_t>(len));
    const int fade = std::max(1, len / 8);
    for (int i = 0; i < len && i < n; ++i) {
        double v = re[size_t(i)] / n;
        if (i >= len - fade) v *= 0.5 + 0.5 * std::cos(M_PI * (i - (len - fade) + 1) / fade);
        h[size_t(i)] = v;
    }
    return h;
}

inline int fftSize(size_t len) { int n = 1; while (size_t(n) < len) n <<= 1; return n; }

// |H| on n / 2 + 1 bins
inline std::vector<double> magnitude(const std::vector<double> &h, int n) {
    std::vector<double> re(size_t(n), 0.0), im(size_t(n), 0.0);
    std::copy(h.begin(), h.begin() + std::ptrdiff_t(std::min(h.size(), size_t(n))), re.begin());
    FftTables::get(n)->transform(re.data(), im.data(), false);
    std::vector<double> m(static_cast<size_t>(n / 2 + 1));
    for (int i = 0; i <= n / 2; ++i) m[size_t(i)] = std::hypot(re[size_t(i)], im[size_t(i)]);
    return m;
}

// power spectrum smoothed over a fraction of an octave (`frac`: 3 = third-octave), on n / 2 + 1 bins
inline std::vector<double> smoothPower(const std::vector<double> &pw, double frac) {
    const int B = int(pw.size());
    std::vector<double> c(static_cast<size_t>(B) + 1, 0.0), o(static_cast<size_t>(B));
    for (int i = 0; i < B; ++i) c[size_t(i) + 1] = c[size_t(i)] + pw[size_t(i)];
    const double k = std::pow(2.0, 0.5 / frac);
    for (int i = 0; i < B; ++i) {
        int a = std::max(0, int(std::floor(i / k))), b = std::min(B - 1, int(std::ceil(i * k)));
        if (b < a) b = a;
        o[size_t(i)] = (c[size_t(b) + 1] - c[size_t(a)]) / (b - a + 1);
    }
    return o;
}

// adds g * src delayed by t (fractional, windowed sinc) into out
inline void addDelayed(std::vector<double> &out, const double *src, int len, double t, double g) {
    if (g == 0 || t < 0) return;
    constexpr int H = 8;   // taps on each side
    const int n0 = int(std::floor(t)); const double f = t - n0;
    double k[2 * H];
    double ks = 0;
    for (int j = 0; j < 2 * H; ++j) {
        const double x = (j - H + 1) - f;   // tap position relative to the true delay
        const double s = std::abs(x) < 1e-12 ? 1.0 : std::sin(M_PI * x) / (M_PI * x);
        const double w = 0.5 + 0.5 * std::cos(M_PI * x / H);
        k[j] = s * w; ks += k[j];
    }
    for (int j = 0; j < 2 * H; ++j) k[j] /= ks;   // unity at DC
    for (int j = 0; j < 2 * H; ++j) {
        const long at0 = long(n0) + (j - H + 1);
        const double kj = k[j] * g;
        for (int i = 0; i < len; ++i) {
            const long at = at0 + i;
            if (at >= 0 && size_t(at) < out.size()) out[size_t(at)] += src[i] * kj;
        }
    }
}

// the lag of b behind a (frames, interpolated) where their cross-correlation below 1.5 kHz peaks, within +-1.1 ms:
// how far apart the ears hear a source (the interaural time difference), measured the same way on the measured set
// and on the responses made from it
inline double bandLag(const double *a, const double *b, int taps, double rate) {
    const int ns = std::max(1024, fftSize(size_t(4 * taps)));
    std::vector<double> ar(size_t(ns), 0.0), ai(size_t(ns), 0.0), br(size_t(ns), 0.0), bi(size_t(ns), 0.0);
    std::copy(a, a + std::min(taps, ns), ar.begin()); std::copy(b, b + std::min(taps, ns), br.begin());
    auto fs = FftTables::get(ns);
    fs->transform(ar.data(), ai.data(), false); fs->transform(br.data(), bi.data(), false);
    const int up = 8, N = ns * up;
    std::vector<double> cr(size_t(N), 0.0), ci(size_t(N), 0.0);
    const int top = std::min(ns / 2, int(1500.0 * ns / rate));
    for (int i = 0; i <= top; ++i) {   // conj(A) B, upsampled by zero padding
        const double re = ar[size_t(i)] * br[size_t(i)] + ai[size_t(i)] * bi[size_t(i)], im = ar[size_t(i)] * bi[size_t(i)] - ai[size_t(i)] * br[size_t(i)];
        const double w = 0.5 + 0.5 * std::cos(M_PI * i / (top + 1));
        cr[size_t(i)] = re * w; ci[size_t(i)] = im * w;
        if (i > 0) { cr[size_t(N - i)] = re * w; ci[size_t(N - i)] = -im * w; }
    }
    FftTables::get(N)->transform(cr.data(), ci.data(), true);
    const int lim = int(std::ceil(0.0011 * rate * up));
    int best = 0; double bv = -1e300;
    for (int k = -lim; k <= lim; ++k) { const double v = cr[size_t((k + N) % N)]; if (v > bv) { bv = v; best = k; } }
    double frac = 0;
    { const double l = cr[size_t((best - 1 + N) % N)], r = cr[size_t((best + 1 + N) % N)], den = l - 2 * bv + r; if (den < 0) frac = 0.5 * (l - r) / den; }
    return (best + frac) / up;
}

// a set ready for one stream rate: per direction and ear a minimum-phase response and its onset (frames)
struct Prepared {
    double rate = 0;
    int len = 0;
    std::vector<double> u;        // unit vectors, 3 per direction
    std::vector<double> mp;       // [(d * 2 + ear) * len]
    std::vector<double> onset;    // [d * 2 + ear], relative to the earliest
    std::vector<double> df;       // diffuse-field power (both ears, solid-angle weighted), on nfft / 2 + 1 bins
    int nfft = 0;
    int n() const { return int(onset.size() / 2); }
    const double *h(int d, int e) const { return &mp[(size_t(d) * 2 + size_t(e)) * size_t(len)]; }
};

inline std::shared_ptr<Prepared> prepare(const HrtfSet &s, double rate) {
    auto p = std::make_shared<Prepared>();
    p->rate = rate;
    const int nd = s.n();
    p->len = std::max(32, int(std::lround(256 * rate / 48000.0)));
    p->nfft = fftSize(size_t(4 * p->len));
    p->u.resize(size_t(nd) * 3); p->mp.resize(size_t(nd) * 2 * size_t(p->len)); p->onset.resize(size_t(nd) * 2);
    p->df.assign(size_t(p->nfft / 2 + 1), 0.0);
    // solid-angle weights for an irregular grid: cos(elevation) over the directions in its 5-degree band
    std::map<int, int> band; for (int d = 0; d < nd; ++d) ++band[int(std::lround(s.el[size_t(d)] / 5))];
    double wsum = 0;
    for (int d = 0; d < nd; ++d) {
        unitv(s.az[size_t(d)], s.el[size_t(d)], &p->u[size_t(d) * 3]);
        const double w = std::max(0.02, std::cos(s.el[size_t(d)] * M_PI / 180)) / band[int(std::lround(s.el[size_t(d)] / 5))];
        // at the set's own rate: the magnitudes, and the interaural time difference (the peak of the ears'
        // cross-correlation below 1.5 kHz, interpolated: onsets by threshold are unreliable on measured sets, with
        // pre-ringing and noise). The delays then belong to the head's centre, -ITD / 2 and +ITD / 2 (a far source's
        // distance is the same for every direction).
        const int ns = std::max(1024, fftSize(size_t(4 * s.taps)));
        std::vector<double> sr_[2], si_[2];
        auto fs = FftTables::get(ns);
        for (int e = 0; e < 2; ++e) {
            sr_[e].assign(size_t(ns), 0.0); si_[e].assign(size_t(ns), 0.0);
            std::copy(s.h(d, e), s.h(d, e) + std::min(s.taps, ns), sr_[e].begin());
            fs->transform(sr_[e].data(), si_[e].data(), false);
        }
        const double itd = bandLag(s.h(d, 0), s.h(d, 1), s.taps, s.rate) * rate / s.rate;   // frames at the stream's rate; positive: the right ear later
        // the magnitudes at the stream's rate (interpolated; above the set's Nyquist frequency rolled off), then minimum phase
        for (int e = 0; e < 2; ++e) {
            std::vector<double> ms(size_t(ns / 2 + 1));
            for (int i = 0; i <= ns / 2; ++i) ms[size_t(i)] = std::hypot(sr_[e][size_t(i)], si_[e][size_t(i)]);
            std::vector<double> mag(size_t(p->nfft / 2 + 1));
            for (int i = 0; i <= p->nfft / 2; ++i) {
                const double f = double(i) * rate / p->nfft, x = f / s.rate * ns;
                if (x >= ns / 2) { mag[size_t(i)] = ms[size_t(ns / 2)] * std::max(1e-3, std::pow(s.rate / 2 / std::max(f, 1.0), 6)); continue; }
                const int j = int(x); const double t = x - j;
                mag[size_t(i)] = ms[size_t(j)] * (1 - t) + ms[size_t(j + 1)] * t;
            }
            for (size_t i = 0; i < mag.size(); ++i) p->df[i] += w * mag[i] * mag[i];
            auto mp = minPhase(mag, p->nfft, p->len);
            std::copy(mp.begin(), mp.end(), p->mp.begin() + std::ptrdiff_t((size_t(d) * 2 + size_t(e)) * size_t(p->len)));
        }
        // a minimum-phase response is itself a little late where the head shadows it (the far ear: duller, more delay
        // in the low mids), so the pair already has part of the time difference: only the rest is added (else the
        // ears end up ~0.1 ms further apart than the measured head, a third too wide at +-30 degrees)
        const double own = bandLag(p->h(d, 0), p->h(d, 1), p->len, rate);
        p->onset[size_t(d) * 2] = -(itd - own) / 2; p->onset[size_t(d) * 2 + 1] = (itd - own) / 2;
        wsum += 2 * w;
    }
    for (double &v : p->df) v /= std::max(wsum, 1e-12);
    double first = 1e30; for (double o : p->onset) first = std::min(first, o);
    for (double &o : p->onset) o -= first;
    return p;
}

// the response toward one direction: the nearest measured ones (up to three, by angle), mixed
struct Toward { std::vector<double> h[2]; double onset[2] = {0, 0}; };
inline Toward toward(const Prepared &p, double az, double el) {
    double q[3]; unitv(az, el, q);
    int best[3] = {-1, -1, -1}; double bd[3] = {-2, -2, -2};
    for (int d = 0; d < p.n(); ++d) {
        const double *u = &p.u[size_t(d) * 3];
        const double c = u[0] * q[0] + u[1] * q[1] + u[2] * q[2];
        for (int k = 0; k < 3; ++k)
            if (c > bd[k]) { for (int m = 2; m > k; --m) { bd[m] = bd[m - 1]; best[m] = best[m - 1]; } bd[k] = c; best[k] = d; break; }
    }
    Toward t;
    double w[3] = {0, 0, 0}, ws = 0;
    for (int k = 0; k < 3; ++k) {
        if (best[k] < 0) continue;
        const double ang = std::acos(std::clamp(bd[k], -1.0, 1.0));
        if (k == 0 && ang < 0.5 * M_PI / 180) { w[0] = 1; ws = 1; break; }
        w[k] = 1 / (ang + 1e-4); ws += w[k];
    }
    for (int e = 0; e < 2; ++e) {
        t.h[e].assign(size_t(p.len), 0.0);
        for (int k = 0; k < 3; ++k) {
            if (!w[k]) continue;
            const double g = w[k] / ws; const double *h = p.h(best[k], e);
            for (int i = 0; i < p.len; ++i) t.h[e][size_t(i)] += g * h[i];
            t.onset[e] += g * p.onset[size_t(best[k]) * 2 + size_t(e)];
        }
    }
    return t;
}

// one second-order section (b0 b1 b2 a1 a2) run over a vector
inline void runBiquad(std::vector<double> &x, const double *c) {
    double z0 = 0, z1 = 0;
    for (double &v : x) { const double y = c[0] * v + z0; z0 = c[1] * v - c[3] * y + z1; z1 = c[2] * v - c[4] * y; v = y; }
}
inline void highpass(double fc, double rate, double *c) {   // Butterworth
    const double w = 2 * M_PI * fc / rate, cs = std::cos(w), al = std::sin(w) / (2 * 0.7071067811865476), a0 = 1 + al;
    c[0] = (1 + cs) / 2 / a0; c[1] = -(1 + cs) / a0; c[2] = (1 + cs) / 2 / a0; c[3] = -2 * cs / a0; c[4] = (1 - al) / a0;
}

// a tiny deterministic generator (the same kernel on every core)
struct Rng {
    uint64_t s;
    explicit Rng(uint64_t seed) : s(seed * 2654435761ull + 0x9E3779B97F4A7C15ull) {}
    double uniform() { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return double(s >> 11) / 9007199254740992.0; }
    double gauss() { double u = std::max(uniform(), 1e-12), v = uniform(); return std::sqrt(-2 * std::log(u)) * std::cos(2 * M_PI * v); }
};

}  // namespace space

// The four responses: ll (L in -> left ear), rl (R in -> left ear), lr (L in -> right ear), rr. `t0`: frames before
// the direct sound (room for the interpolation and the interaural delay), so the caller can line it up.
struct SpaceIrs { std::vector<double> ll, rl, lr, rr; int t0 = 0; };

inline SpaceIrs synthesize(const space::Prepared &P, const SpaceParams &sp) {
    using namespace space;
    const double rate = P.rate;
    const double angle = std::clamp(sp.angle, 10.0, 60.0), room = std::clamp(sp.room, 0.0, 1.0), amount = std::clamp(sp.amount, 0.0, 1.0);
    const double head = std::clamp(sp.head, 0.8, 1.2);
    SpaceIrs o;
    o.t0 = int(std::lround(32 * rate / 48000.0));
    // the room (metres): x across (listener faces +y, +x to the right), y front-back, z up
    const double W = 4.0 + 6.0 * room, L = 5.0 + 7.0 * room, Hh = 2.6 + 1.4 * room, dist = 1.6 + 1.4 * room;
    const double lx = W / 2, ly = 0.4 * L, lz = 1.2;
    const double rt = 0.20 + 0.25 * room;   // mid-band reverberation time, s
    const double tailLen = rt * 1.15;      // where the slowest band is ~60 dB down
    double maxEarly = 0;
    const int order = amount > 0 ? 3 : 0;
    // an upper bound for the length: the latest early reflection or the tail's end
    const size_t total = size_t(std::ceil((0.06 + 3 * std::max({W, L, Hh}) / kSound + tailLen) * rate)) + size_t(P.len) + size_t(4 * o.t0);
    std::vector<double> dir[2][2], early[2][2];   // [input][ear]
    for (auto &a : dir) for (auto &v : a) v.assign(total, 0.0);
    for (auto &a : early) for (auto &v : a) v.assign(total, 0.0);
    // the walls: amplitude kept per bounce (sides / front-back, floor, ceiling) and how much duller each bounce is
    const double rhoWall = 0.82, rhoFloor = 0.65, rhoCeil = 0.80;
    double bounceLp[5];   // a one-pole low-pass per bounce (~6 kHz), as a biquad with b2 = a2 = 0
    { const double a = std::exp(-2 * M_PI * 6000.0 / rate); bounceLp[0] = 1 - a; bounceLp[1] = 0; bounceLp[2] = 0; bounceLp[3] = -a; bounceLp[4] = 0; }
    for (int in = 0; in < 2; ++in) {
        const double side = in == 0 ? -1 : 1;   // L speaker to the listener's left (-x)
        const double sx = lx + side * dist * std::sin(angle * M_PI / 180), sy = ly + dist * std::cos(angle * M_PI / 180), sz = 1.2;
        // image sources (Allen & Berkley): along each axis (1 - 2q) s + 2 m D, |2m - q| bounces
        for (int qx = 0; qx < 2; ++qx) for (int mx = -2; mx <= 2; ++mx)
        for (int qy = 0; qy < 2; ++qy) for (int my = -2; my <= 2; ++my)
        for (int qz = 0; qz < 2; ++qz) for (int mz = -2; mz <= 2; ++mz) {
            const int nx = std::abs(2 * mx - qx), ny = std::abs(2 * my - qy), nz = std::abs(2 * mz - qz);
            const int n = nx + ny + nz;
            if (n > order) continue;
            const double ix = (1 - 2 * qx) * sx + 2 * mx * W, iy = (1 - 2 * qy) * sy + 2 * my * L, iz = (1 - 2 * qz) * sz + 2 * mz * Hh;
            const double dx = ix - lx, dy = iy - ly, dz = iz - lz;
            const double r = std::sqrt(dx * dx + dy * dy + dz * dz);
            // floor and ceiling bounces alternate along z: the image below the listener first hit the floor
            int floorB = 0, ceilB = 0;
            for (int b = 0; b < nz; ++b) { const bool fl = ((iz < lz) == (b % 2 == 0)); (fl ? floorB : ceilB)++; }
            const double g = std::pow(rhoWall, nx + ny) * std::pow(rhoFloor, floorB) * std::pow(rhoCeil, ceilB) * dist / r;
            const double az = std::atan2(-dx, dy) * 180 / M_PI, el = std::atan2(dz, std::hypot(dx, dy)) * 180 / M_PI;
            const Toward t = toward(P, az, el);
            const double mean = (t.onset[0] + t.onset[1]) / 2;
            const double delay = (r - dist) / kSound * rate;
            if (n > 0) maxEarly = std::max(maxEarly, delay);
            for (int e = 0; e < 2; ++e) {
                std::vector<double> h = t.h[e];
                for (int b = 0; b < n; ++b) runBiquad(h, bounceLp);
                const double at = o.t0 + delay + mean + head * (t.onset[e] - mean);
                addDelayed(n == 0 ? dir[in][e] : early[in][e], h.data(), int(h.size()), at, g);
            }
        }
    }
    // the late tail: per input two noises, mixed per frequency for the diffuse field's interaural coherence, each
    // frequency decaying with its own reverberation time, shaped like the head's diffuse-field response
    const int seg = fftSize(size_t(std::lround(0.02 * rate))), hop = seg / 2;
    const double tStart = o.t0 + std::max(maxEarly * 0.55, 0.008 * rate);   // the tail fills in under the reflections
    const size_t tailEnd = std::min(total, size_t(tStart + tailLen * rate));
    std::vector<double> tail[2][2];
    for (auto &a : tail) for (auto &v : a) v.assign(total, 0.0);
    if (amount > 0) {
        auto fft = FftTables::get(seg);
        const int bins = seg / 2 + 1;
        std::vector<double> dfs(static_cast<size_t>(bins)), coh(static_cast<size_t>(bins)), rtf(static_cast<size_t>(bins));
        for (int i = 0; i < bins; ++i) {
            const double f = std::max(1.0, double(i) * rate / seg);
            const size_t j = std::min(P.df.size() - 1, size_t(std::lround(f / rate * P.nfft)));
            dfs[size_t(i)] = std::sqrt(P.df[j]);
            const double x = 2 * M_PI * f * 0.24 / kSound;
            coh[size_t(i)] = std::max(0.0, std::sin(x) / x);
            const double lf = std::log2(f / 1000.0);   // RT(f): a little longer in the low mids, much shorter in the highs
            rtf[size_t(i)] = rt * std::clamp(lf <= 0 ? 1.0 - 0.05 * lf : 1.0 - 0.14 * lf, 0.35, 1.2);
        }
        std::vector<double> win(static_cast<size_t>(seg));
        for (int i = 0; i < seg; ++i) win[size_t(i)] = std::sin(M_PI * (i + 0.5) / seg);   // sine window twice: overlap-add sums to 1
        for (int in = 0; in < 2; ++in) {
            Rng rng(uint64_t(17 + 31 * in));
            std::vector<double> ar(static_cast<size_t>(seg)), ai(static_cast<size_t>(seg)), br(static_cast<size_t>(seg)), bi(static_cast<size_t>(seg));
            for (size_t start = size_t(tStart) - size_t(hop); start < tailEnd; start += size_t(hop)) {
                const double tsec = (double(start) + hop - tStart) / rate;
                for (int i = 0; i < seg; ++i) { ar[size_t(i)] = rng.gauss() * win[size_t(i)]; ai[size_t(i)] = 0; br[size_t(i)] = rng.gauss() * win[size_t(i)]; bi[size_t(i)] = 0; }
                fft->transform(ar.data(), ai.data(), false); fft->transform(br.data(), bi.data(), false);
                std::vector<double> lr_(static_cast<size_t>(seg)), li(static_cast<size_t>(seg)), rr_(static_cast<size_t>(seg)), ri(static_cast<size_t>(seg));
                for (int i = 0; i < seg; ++i) {
                    const int k = i <= seg / 2 ? i : seg - i;
                    const double c = coh[size_t(k)], a = std::sqrt((1 + c) / 2), b = std::sqrt((1 - c) / 2);
                    const double g = dfs[size_t(k)] * std::exp(-6.9078 * std::max(0.0, tsec) / rtf[size_t(k)]);
                    lr_[size_t(i)] = g * (a * ar[size_t(i)] + b * br[size_t(i)]); li[size_t(i)] = g * (a * ai[size_t(i)] + b * bi[size_t(i)]);
                    rr_[size_t(i)] = g * (a * ar[size_t(i)] - b * br[size_t(i)]); ri[size_t(i)] = g * (a * ai[size_t(i)] - b * bi[size_t(i)]);
                }
                fft->transform(lr_.data(), li.data(), true); fft->transform(rr_.data(), ri.data(), true);
                for (int i = 0; i < seg; ++i) {
                    const size_t at = start + size_t(i);
                    if (at >= total) break;
                    tail[in][0][at] += lr_[size_t(i)] / seg * win[size_t(i)];
                    tail[in][1][at] += rr_[size_t(i)] / seg * win[size_t(i)];
                }
            }
            // builds up over ~15 ms from its start; ends with a short fade
            const size_t ramp = size_t(0.015 * rate), fadeOut = size_t(0.01 * rate);
            for (int e = 0; e < 2; ++e) {
                auto &v = tail[in][e];
                for (size_t i = 0; i < total; ++i) {
                    const double t = double(i) - tStart;
                    double g = t < 0 ? 0 : t < double(ramp) ? 0.5 - 0.5 * std::cos(M_PI * t / double(ramp)) : 1;
                    if (i + fadeOut >= tailEnd) g *= i >= tailEnd ? 0 : 0.5 - 0.5 * std::cos(M_PI * double(tailEnd - i) / double(fadeOut));
                    v[i] *= g;
                }
            }
        }
    }
    // levels: the room's energy (reflections + tail) against the direct sound's, set by `amount`, measured where the
    // room colours the tone: the centre (what both speakers share) at the ears, 250 Hz - 4 kHz. (Over the whole band
    // the head's treble made the room look 12 dB quieter than it is in the mids: at "a touch of room" the reflections
    // were already as loud there as -8 dB under the direct sound, combing a centred tone by up to -15 dB.) The room's
    // amplitude grows in proportion to `amount` from nothing, -10 dB under the direct sound at the most: a sustained
    // centred tone stays within a few dB of the original (REGRESSION AU-30)
    auto centreMids = [&](std::vector<double> (&v)[2][2]) {
        const int nn = fftSize(total); double acc = 0;
        std::vector<double> c(total);
        for (int e = 0; e < 2; ++e) {
            for (size_t i = 0; i < total; ++i) c[i] = v[0][e][i] + v[1][e][i];
            const auto m = magnitude(c, nn);
            for (int i = int(250.0 * nn / rate); i <= int(4000.0 * nn / rate); ++i) acc += m[size_t(i)] * m[size_t(i)];
        }
        return acc;
    };
    double gEarly = 0, gTail = 0;
    if (amount > 0) {
        const double pDir = centreMids(dir), pEarly = centreMids(early), pTail = centreMids(tail);
        const double target = pDir * std::pow(10, -10.0 / 10) * amount * amount;
        const double tailShare = 0.45 + 0.35 * room;   // a larger room: more of it is the tail
        if (pEarly > 0) gEarly = std::sqrt(target * (1 - tailShare) / pEarly);
        if (pTail > 0) gTail = std::sqrt(target * tailShare / pTail);
    }
    // the room part: nothing below ~120 Hz (no boom), then added to the direct sound
    double hp[5]; highpass(120.0, rate, hp);
    std::vector<double> roomv[2][2];
    for (int in = 0; in < 2; ++in)
        for (int e = 0; e < 2; ++e) {
            auto &r = roomv[in][e];
            r.resize(total);
            for (size_t i = 0; i < total; ++i) r[i] = early[in][e][i] * gEarly + tail[in][e][i] * gTail;
            runBiquad(r, hp); runBiquad(r, hp);
        }
    // and nowhere much louder against the direct sound than that: where the two speakers' direct sounds partly cancel
    // at the ears (around 1.5 - 2 kHz, the phantom centre's dip) a room of the same level combed the tone by 10 - 20 dB.
    // In each sixth of an octave the centre's room is held to 3 dB over its overall share (a minimum-phase
    // correction, only ever down, on all four, so the ears' differences are kept)
    if (amount > 0) {
        const int nn = fftSize(total);
        std::vector<double> pd(size_t(nn / 2 + 1), 0.0), pr(size_t(nn / 2 + 1), 0.0), c(total);
        for (int e = 0; e < 2; ++e) {
            for (size_t i = 0; i < total; ++i) c[i] = dir[0][e][i] + dir[1][e][i];
            const auto md = magnitude(c, nn);
            for (size_t i = 0; i < total; ++i) c[i] = roomv[0][e][i] + roomv[1][e][i];
            const auto mr = magnitude(c, nn);
            for (size_t i = 0; i < pd.size(); ++i) { pd[i] += md[i] * md[i]; pr[i] += mr[i] * mr[i]; }
        }
        pd = smoothPower(pd, 6); pr = smoothPower(pr, 6);
        const double cap = 2 * std::pow(10, -10.0 / 10) * amount * amount;
        std::vector<double> lim(pd.size());
        bool any = false;
        for (size_t i = 0; i < lim.size(); ++i) {
            lim[i] = pr[i] > cap * pd[i] ? std::sqrt(cap * pd[i] / pr[i]) : 1.0;
            lim[i] = std::max(lim[i], 0.03);   // at most -30 dB
            any = any || lim[i] < 0.999;
        }
        if (any) {
            const int limLen = std::max(64, int(std::lround(512 * rate / 48000.0)));
            const auto f = minPhase(lim, nn, limLen);
            for (auto &a : roomv) for (auto &r : a) r = convolve(r, f, total);
        }
    }
    size_t used = 0;
    std::vector<double> *outs[2][2] = {{&o.ll, &o.lr}, {&o.rl, &o.rr}};
    for (int in = 0; in < 2; ++in)
        for (int e = 0; e < 2; ++e) {
            auto &v = *outs[in][e];
            v.resize(total);
            for (size_t i = 0; i < total; ++i) { v[i] = dir[in][e][i] + roomv[in][e][i]; if (v[i] != 0) used = std::max(used, i + 1); }
        }
    // the bass: below ~150 Hz without the speakers' delays (a Linkwitz-Riley crossover, so the two parts sum flat):
    // speakers at +-30 degrees would cancel the bass that differs between the channels at the ears. Each channel
    // reaches its own ear and, as much quieter as just above the crossover, the other one, in phase: the centre stays
    // flat and a bass panned to one side keeps the level it has above the crossover (all of it in one ear made a
    // panned bass ~4 dB louder than its low mids)
    {
        double c[5]; highpass(150.0, rate, c);
        double l[5];
        { const double w = 2 * M_PI * 150.0 / rate, cs = std::cos(w), al = std::sin(w) / (2 * 0.7071067811865476), a0 = 1 + al;
          l[0] = (1 - cs) / 2 / a0; l[1] = (1 - cs) / a0; l[2] = (1 - cs) / 2 / a0; l[3] = -2 * cs / a0; l[4] = (1 - al) / a0; }
        const Toward front = toward(P, 0, 0);
        const double tc = o.t0 + (front.onset[0] + front.onset[1]) / 2;
        // the bass at the level the speakers' centre has just above the crossover, so the two parts meet evenly
        double G = 1;
        {
            const int nn = fftSize(total * 2);
            std::vector<double> cl(used), cr(used);
            for (size_t i = 0; i < used; ++i) { cl[i] = o.ll[i] + o.rl[i]; cr[i] = o.lr[i] + o.rr[i]; }
            auto ml = magnitude(cl, nn), mr = magnitude(cr, nn);
            double acc = 0; int cnt = 0;
            for (int i = int(250.0 * nn / rate); i <= int(800.0 * nn / rate); ++i) { acc += (ml[size_t(i)] * ml[size_t(i)] + mr[size_t(i)] * mr[size_t(i)]) / 2; ++cnt; }
            if (cnt && acc > 0) G = std::sqrt(acc / cnt);
        }
        double r = 0;   // the far ear's level against the near ear's, 180 - 350 Hz
        {
            const int nn = fftSize(total * 2);
            std::vector<double> a(o.ll.begin(), o.ll.begin() + std::ptrdiff_t(used)), b(o.lr.begin(), o.lr.begin() + std::ptrdiff_t(used));
            std::vector<double> a2(o.rr.begin(), o.rr.begin() + std::ptrdiff_t(used)), b2(o.rl.begin(), o.rl.begin() + std::ptrdiff_t(used));
            auto ma = magnitude(a, nn), mb = magnitude(b, nn), ma2 = magnitude(a2, nn), mb2 = magnitude(b2, nn);
            double pn = 0, pf = 0;
            for (int i = int(180.0 * nn / rate); i <= int(350.0 * nn / rate); ++i) {
                pn += ma[size_t(i)] * ma[size_t(i)] + ma2[size_t(i)] * ma2[size_t(i)]; pf += mb[size_t(i)] * mb[size_t(i)] + mb2[size_t(i)] * mb2[size_t(i)];
            }
            // (at most half: the far ear 6 dB down, so a bass that differs between the channels keeps most of its width)
            if (pn > 0) r = std::clamp(std::sqrt(pf / pn), 0.0, 0.5);
        }
        const double gNear = G / (1 + r), gFar = G * r / (1 + r);
        std::vector<double> lp(used + size_t(rate * 0.05), 0.0);
        const double one = 1.0;
        addDelayed(lp, &one, 1, tc, G);
        runBiquad(lp, l); runBiquad(lp, l);
        for (int in = 0; in < 2; ++in)
            for (int e = 0; e < 2; ++e) {
                auto &v = *outs[in][e];
                v.resize(lp.size(), 0.0);
                runBiquad(v, c); runBiquad(v, c);
                const double g = in == e ? gNear / G : gFar / G;
                for (size_t i = 0; i < v.size(); ++i) v[i] += lp[i] * g;
            }
        used = lp.size();
    }
    // timbre: a minimum-phase correction applied to all four
    // (the analysis as long as the room could be, whatever `amount`: the same resolution with a room of nothing and
    // with a touch of one, so the tone does not step as the room comes in)
    const int nf = fftSize(std::max({used, total, size_t(P.nfft)}) * 2);
    const int corrLen = std::max(64, int(std::lround(1024 * rate / 48000.0)));
    std::vector<double> want(static_cast<size_t>(nf / 2 + 1));
    if (sp.timbre == 1) {   // real loudspeakers: the head's diffuse-field response taken out (headphones aim at it)
        for (int i = 0; i <= nf / 2; ++i) {
            const size_t j = std::min(P.df.size() - 1, size_t(std::lround(double(i) / nf * P.nfft)));
            want[size_t(i)] = P.df[j];
        }
        want = smoothPower(want, 3);
    } else {   // the centre flat: the power at the ears of what both speakers share
        std::vector<double> cl(used), cr(used);
        for (size_t i = 0; i < used; ++i) { cl[i] = o.ll[i] + o.rl[i]; cr[i] = o.lr[i] + o.rr[i]; }
        auto ml = magnitude(cl, nf), mr = magnitude(cr, nf);
        for (int i = 0; i <= nf / 2; ++i) want[size_t(i)] = (ml[size_t(i)] * ml[size_t(i)] + mr[size_t(i)] * mr[size_t(i)]) / 2;
        want = smoothPower(want, 3);
    }
    // the correction: 1 / sqrt(power), held below 40 Hz and above 16 kHz, at most +-12 dB around the 200 Hz - 4 kHz mean
    std::vector<double> corr(static_cast<size_t>(nf / 2 + 1));
    double ref = 0; int nref = 0;
    for (int i = 0; i <= nf / 2; ++i) {
        const double f = double(i) * rate / nf;
        if (f >= 200 && f <= 4000) { ref += 10 * std::log10(want[size_t(i)] + 1e-30); ++nref; }
    }
    ref = nref ? ref / nref : 0;
    const int lo = int(std::ceil(40.0 * nf / rate)), hi = std::min(nf / 2, int(std::floor(16000.0 * nf / rate)));
    for (int i = 0; i <= nf / 2; ++i) {
        const int j = std::clamp(i, lo, hi);
        const double db = std::clamp(10 * std::log10(want[size_t(j)] + 1e-30) - ref, -12.0, 12.0) + ref;
        corr[size_t(i)] = std::pow(10, -db / 20);
    }
    // "speakers" mode keeps the centre's loudness: the correction scaled so a mono signal plays at the same level
    auto fix = minPhase(corr, nf, corrLen);
    for (auto *pv : {&o.ll, &o.rl, &o.lr, &o.rr}) { pv->resize(used); *pv = convolve(*pv, fix, used + size_t(corrLen)); }
    // (no separate EQ of what differs between the channels: any EQ that is not the same on all four responses changes
    // the level difference between the ears; a side EQ made it twice the head's at 1 - 4 kHz, the speakers no longer
    // where the time difference puts them: in the head and unnatural)
    if (sp.timbre == 1) {
        std::vector<double> cl(o.ll.size()), cr(o.ll.size());
        for (size_t i = 0; i < o.ll.size(); ++i) { cl[i] = o.ll[i] + o.rl[i]; cr[i] = o.lr[i] + o.rr[i]; }
        auto ml = magnitude(cl, nf), mr = magnitude(cr, nf);
        double acc = 0; int cnt = 0;
        for (int i = 0; i <= nf / 2; ++i) {
            const double f = double(i) * rate / nf;
            if (f >= 200 && f <= 4000) { acc += (ml[size_t(i)] * ml[size_t(i)] + mr[size_t(i)] * mr[size_t(i)]) / 2; ++cnt; }
        }
        const double g = cnt && acc > 0 ? 1 / std::sqrt(acc / cnt) : 1;
        for (auto *pv : {&o.ll, &o.rl, &o.lr, &o.rr}) for (double &v : *pv) v *= g;
    }
    // trim the silence at the end
    size_t end = 0;
    for (auto *pv : {&o.ll, &o.rl, &o.lr, &o.rr}) for (size_t i = pv->size(); i-- > 0;) if (std::abs((*pv)[i]) > 1e-9) { end = std::max(end, i + 1); break; }
    for (auto *pv : {&o.ll, &o.rl, &o.lr, &o.rr}) pv->resize(std::max<size_t>(end, 1));
    return o;
}

}  // namespace pro
