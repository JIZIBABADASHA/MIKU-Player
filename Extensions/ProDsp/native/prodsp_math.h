// MIKU 專業 DSP: the math (FFT, kernels, the linear-phase design, WAV reading, IR resampling, the
// compressor's coefficients). Used on the control thread only; prodsp.cpp runs the result.
#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>
#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

namespace pro {

// WebAssembly (Web Audio) runs on one thread: no locks there
#if defined(__wasi__) || defined(__EMSCRIPTEN__)
#define PRODSP_NO_FILES 1
struct Mutex { void lock() {} void unlock() {} };
#else
using Mutex = std::mutex;
#endif
struct Guard { Mutex &m; explicit Guard(Mutex &x) : m(x) { m.lock(); } ~Guard() { m.unlock(); } Guard(const Guard &) = delete; };

// In-place radix-2 complex FFT on separate re / im arrays. The tables are made off the audio thread.
struct FftTables {
    int n = 0; std::vector<double> cs, sn; std::vector<int> rev;
    explicit FftTables(int size) : n(size), cs(size / 2), sn(size / 2), rev(size) {
        for (int i = 0; i < n / 2; ++i) { cs[i] = std::cos(2 * M_PI * i / n); sn[i] = std::sin(2 * M_PI * i / n); }
        int bits = 0; while ((1 << bits) < n) ++bits;
        for (int i = 0; i < n; ++i) { int r = 0; for (int b = 0; b < bits; ++b) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
    }
    // forward (inverse = false: e^-i) or inverse (e^+i, not scaled)
    void transform(double *re, double *im, bool inverse) const {
        for (int i = 0; i < n; ++i) { const int j = rev[i]; if (j > i) { std::swap(re[i], re[j]); std::swap(im[i], im[j]); } }
        const double sign = inverse ? 1 : -1;
        for (int size = 2; size <= n; size <<= 1) {
            const int half = size >> 1, step = n / size;
            for (int start = 0; start < n; start += size)
                for (int k = 0; k < half; ++k) {
                    const double wr = cs[k * step], wi = sign * sn[k * step];
                    const int a = start + k, b = a + half;
                    const double tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
                }
        }
    }
    // butterflies [b0, b1) of one pass (size 2, 4, .. n; n / 2 butterflies) of transform(), on input already
    // in bit-reversed order: lets the convolver spread a transform over many frames
    void pass(double *re, double *im, int size, bool inverse, int b0, int b1) const {
        const double sign = inverse ? 1 : -1; const int half = size >> 1, step = n / size;
        for (int b = b0; b < b1; ++b) {
            const int k = b & (half - 1), a = (b - k) * 2 + k, c = a + half;
            const double wr = cs[k * step], wi = sign * sn[k * step];
            const double tr = re[c] * wr - im[c] * wi, ti = re[c] * wi + im[c] * wr;
            re[c] = re[a] - tr; im[c] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
    }
    static std::shared_ptr<const FftTables> get(int n) {
        static Mutex m; static std::map<int, std::shared_ptr<const FftTables>> cache;
        Guard lock(m);
        auto &t = cache[n]; if (!t) t = std::make_shared<FftTables>(n); return t;
    }
};

constexpr int MaxTaps = 1 << 18;
// taps of the linear-phase EQ for a rate: ~0.34 s (16384 at 48 kHz), a power of two
inline int linearPhaseTaps(double rate) { int n = 4096; while (n < rate / 3) n <<= 1; return std::min(n, 131072); }

// taps that hold all but 1e-6 of a response's energy
inline int energyNeed(const std::vector<double> &h) {
    double total = 0; for (double v : h) total += v * v;
    double tail = 0;
    for (size_t t = h.size(); t-- > 0;) { tail += h[t] * h[t]; if (tail > 1e-6 * total) return int(t + 1); }
    return 0;
}

// The convolver's partitions (non-uniform, the same at every rate): stage s holds taps [T_s, T_s+1) in blocks
// of B_s. A later stage starts at 2 B_s, so its work for a block can be spread over the B_s frames that follow
// (nothing has to finish inside one audio callback). The convolver's own delay is B_0.
constexpr int kStages = 3;
constexpr int kStageB[kStages] = {256, 2048, 16384};
constexpr int kStageT[kStages + 1] = {0, 4096, 32768, MaxTaps};
constexpr int kStageMaxP[kStages] = {16, 14, 14};
constexpr int B0 = kStageB[0];

// A stereo FIR (L -> L, R -> R) ready for the convolver: per stage P partitions, each a 2B-point half spectrum.
struct Kernel {
    int len = 0, latency = 0;
    int need = 0;          // taps that hold all but 1e-6 of the energy (a fresh start is settled after B0 + need)
    int fir_half = 0;      // the linear-phase EQ's delay inside the kernel
    struct Stage { int P = 0; std::vector<double> hLr, hLi, hRr, hRi; } st[kStages];   // [p * (B + 1) + k]
    int top() const { int t = 0; for (int s = 0; s < kStages; ++s) if (st[s].P) t = s; return t; }
    static std::shared_ptr<Kernel> fromTaps(const std::vector<double> &l, const std::vector<double> &r, int extraLatency, int firHalf) {
        auto k = std::make_shared<Kernel>();
        k->len = int(std::min<size_t>(std::max(l.size(), r.size()), MaxTaps)); k->latency = B0 + extraLatency; k->fir_half = firHalf;
        double total = 0;
        for (int t = 0; t < k->len; ++t) total += (t < int(l.size()) ? l[t] * l[t] : 0) + (t < int(r.size()) ? r[t] * r[t] : 0);
        double tail = 0; k->need = 0;
        for (int t = k->len - 1; t >= 0; --t) {
            tail += (t < int(l.size()) ? l[t] * l[t] : 0) + (t < int(r.size()) ? r[t] * r[t] : 0);
            if (tail > 1e-6 * total) { k->need = t + 1; break; }
        }
        for (int s = 0; s < kStages; ++s) {
            const int B = kStageB[s], T = kStageT[s], end = std::min(k->len, kStageT[s + 1]);
            if (end <= T) break;
            const int N = 2 * B, P = (end - T + B - 1) / B;
            auto &st = k->st[s]; st.P = P;
            const size_t sz = size_t(P) * (B + 1);
            st.hLr.assign(sz, 0); st.hLi.assign(sz, 0); st.hRr.assign(sz, 0); st.hRi.assign(sz, 0);
            auto fft = FftTables::get(N);
            std::vector<double> re(N), im(N);
            for (int p = 0; p < P; ++p) {
                std::fill(re.begin(), re.end(), 0.0); std::fill(im.begin(), im.end(), 0.0);
                for (int i = 0; i < B; ++i) { const size_t t = size_t(T) + size_t(p) * B + i; re[i] = t < l.size() ? l[t] : 0; im[i] = t < r.size() ? r[t] : 0; }
                fft->transform(re.data(), im.data(), false);
                for (int i = 0; i <= B; ++i) {
                    const int j = (N - i) & (N - 1); const size_t o = size_t(p) * (B + 1) + i;
                    st.hLr[o] = (re[i] + re[j]) * 0.5; st.hLi[o] = (im[i] - im[j]) * 0.5;
                    st.hRr[o] = (im[i] + im[j]) * 0.5; st.hRi[o] = (re[j] - re[i]) * 0.5;
                }
            }
        }
        return k;
    }
};

// linear convolution of a and b (FFT)
inline std::vector<double> convolve(const std::vector<double> &a, const std::vector<double> &b, size_t maxLen) {
    const size_t len = std::min(maxLen, a.size() + b.size() - 1); int n = 1;
    while (size_t(n) < a.size() + b.size()) n <<= 1;
    std::vector<double> ar(n), ai(n), br(n), bi(n);
    std::copy(a.begin(), a.end(), ar.begin()); std::copy(b.begin(), b.end(), br.begin());
    auto fft = FftTables::get(n);
    fft->transform(ar.data(), ai.data(), false); fft->transform(br.data(), bi.data(), false);
    for (int i = 0; i < n; ++i) { const double r = ar[i] * br[i] - ai[i] * bi[i], m = ar[i] * bi[i] + ai[i] * br[i]; ar[i] = r; ai[i] = m; }
    fft->transform(ar.data(), ai.data(), true);
    std::vector<double> o(len); for (size_t i = 0; i < len; ++i) o[i] = ar[i] / n; return o;
}

// the EQ curve (product of the filters' magnitudes) as a linear-phase FIR of n taps (latency n / 2)
inline std::vector<double> linearPhase(const std::function<double(double)> &magnitude, double rate, int n) {
    std::vector<double> re(n), im(n);
    for (int i = 0; i <= n / 2; ++i) {
        const double f = double(i) * rate / n, m = magnitude(std::max(f, 0.5));
        re[i] = m; if (i > 0 && i < n / 2) re[n - i] = m;
    }
    FftTables::get(n)->transform(re.data(), im.data(), true);
    std::vector<double> h(n);
    for (int i = 0; i < n; ++i) {
        const double v = re[(i + n / 2) % n] / n;
        const double w = 0.42 - 0.5 * std::cos(2 * M_PI * i / (n - 1)) + 0.08 * std::cos(4 * M_PI * i / (n - 1));   // Blackman
        h[i] = v * w;
    }
    return h;
}

// largest gain of an FIR's frequency response, in dB
inline double peakDb(const std::vector<double> &h) {
    int n = 1; while (size_t(n) < h.size()) n <<= 1; n = std::max(n, 1024) * 2;
    std::vector<double> re(n), im(n); std::copy(h.begin(), h.end(), re.begin());
    FftTables::get(n)->transform(re.data(), im.data(), false);
    double mx = 0; for (int i = 0; i <= n / 2; ++i) mx = std::max(mx, re[i] * re[i] + im[i] * im[i]);
    return 10 * std::log10(mx + 1e-30);
}

// The analog prototype's magnitude (no bilinear cramping near Nyquist): what the linear-phase EQ is drawn from.
inline double analogMagnitude(const std::string &type, double fc, double gain, double q, double f) {
    const double w = f / std::max(fc, 1.0), A = std::pow(10, gain / 40), w2 = w * w;
    q = std::clamp(q <= 0 ? 0.707 : q, 0.05, 40.0);
    auto mag = [](double nr, double ni, double dr, double di) { return std::sqrt((nr * nr + ni * ni) / (dr * dr + di * di)); };
    if (type == "LSC" || type == "LS") { const double k = std::sqrt(A) / q; return A * mag(A - w2, k * w, 1 - A * w2, k * w); }
    if (type == "HSC" || type == "HS") { const double k = std::sqrt(A) / q; return A * mag(1 - A * w2, k * w, A - w2, k * w); }
    if (type == "LP" || type == "LPQ") return mag(1, 0, 1 - w2, w / q);
    if (type == "HP" || type == "HPQ") return mag(-w2, 0, 1 - w2, w / q);
    return mag(1 - w2, w * A / q, 1 - w2, w / (A * q));
}

// ── impulse responses (.wav: PCM 8 / 16 / 24 / 32-bit, float 32 / 64; RIFF or RF64) ──
inline bool readWav(const std::vector<uint8_t> &b, std::vector<std::vector<double>> &ch, int &rate) {
    ch.clear(); rate = 0;
    if (b.size() < 12 || (b[0] != 'R' && b[0] != 'r') || b[8] != 'W') return false;
    auto u16 = [&](size_t o) { return unsigned(b[o] | (b[o + 1] << 8)); };
    auto u32 = [&](size_t o) { return uint32_t(b[o]) | (uint32_t(b[o + 1]) << 8) | (uint32_t(b[o + 2]) << 16) | (uint32_t(b[o + 3]) << 24); };
    size_t pos = 12; unsigned fmt = 0, chans = 0, bits = 0;
    while (pos + 8 <= b.size()) {
        const std::string id(reinterpret_cast<const char *>(&b[pos]), 4); const uint64_t size = u32(pos + 4); const size_t body = pos + 8;
        if (id == "fmt " && body + 16 <= b.size()) {
            fmt = u16(body); chans = u16(body + 2); rate = int(u32(body + 4)); bits = u16(body + 14);
            if (fmt == 0xFFFE && size >= 40 && body + 26 <= b.size()) fmt = u16(body + 24);   // WAVE_FORMAT_EXTENSIBLE: the sub-format
        } else if (id == "data") {
            if (!chans || !bits || bits % 8) return false;
            const uint64_t avail = std::min<uint64_t>(size == 0xFFFFFFFFu ? b.size() - body : size, b.size() - body);
            const size_t bps = bits / 8; size_t frames = size_t(avail / (bps * chans));
            frames = std::min<size_t>(frames, 4 * size_t(MaxTaps));
            ch.assign(std::min(chans, 2u), std::vector<double>(frames));
            for (size_t f = 0; f < frames; ++f)
                for (size_t c = 0; c < ch.size(); ++c) {
                    const size_t o = body + (f * chans + c) * bps; double v = 0;
                    if (fmt == 3 && bits == 32) { float x; std::memcpy(&x, &b[o], 4); v = x; }
                    else if (fmt == 3 && bits == 64) { double x; std::memcpy(&x, &b[o], 8); v = x; }
                    else if (bits == 16) v = int16_t(u16(o)) / 32768.0;
                    else if (bits == 24) v = (int32_t(uint32_t(b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) << 8) >> 8) / 8388608.0;
                    else if (bits == 32) v = int32_t(u32(o)) / 2147483648.0;
                    else if (bits == 8) v = (b[o] - 128) / 128.0;
                    ch[c][f] = std::isfinite(v) ? v : 0;
                }
            return rate > 0 && frames > 0;
        }
        pos = body + size_t(size) + size_t(size & 1);
    }
    return false;
}

// windowed-sinc resampling of an impulse response (offline, once per file and rate): its gain is kept
// `offset`: frames the content moved later (the half kernel computed ahead of the first sample)
inline std::vector<double> resample(const std::vector<double> &x, double from, double to, int *offset = nullptr) {
    if (offset) *offset = 0;
    if (from <= 0 || to <= 0 || from == to) return x;
    const double ratio = to / from, cut = std::min(1.0, ratio); const int half = 32;
    // starts `half` input samples early, so a response that starts at its first sample keeps the whole kernel
    const long D = long(std::ceil(half * ratio));
    if (offset) *offset = int(D);
    const size_t n = size_t(std::ceil(x.size() * ratio)) + 2 * size_t(D); std::vector<double> y(n);
    for (size_t i = 0; i < n; ++i) {
        const double t = (double(i) - D) / ratio; const long c = long(std::floor(t)); double acc = 0, wsum = 0;
        for (long k = c - half + 1; k <= c + half; ++k) {
            const double d = t - k, s = d == 0 ? 1 : std::sin(M_PI * d * cut) / (M_PI * d * cut), w = 0.5 + 0.5 * std::cos(M_PI * d / half);
            wsum += s * w * cut;   // the whole kernel's, also past the ends (zeros there)
            if (k >= 0 && k < long(x.size())) acc += x[size_t(k)] * s * w * cut;
        }
        // each output a normalized weighted sum (exact at DC), then scaled by from / to so the
        // response keeps its gain: an impulse response has more (or fewer) taps per second
        y[i] = (std::abs(wsum) > 1e-9 ? acc / wsum : acc) / ratio;
    }
    return y;
}

// Settings of the three-band compressor for one rate.
struct CompParams {
    double loLp[5], loHp[5], hiLp[5], hiHp[5], hiAp[5];   // b0 b1 b2 a1 a2 (Butterworth, Q 0.7071)
    double att = 0, rel = 0, smooth = 0, fade = 0, thr[3] = {-20, -20, -20}, ratio[3] = {2, 2, 2}, makeup[3] = {0, 0, 0};
    static constexpr double Knee = 6;
    static void coef(double *o, int type, double f, double rate) {   // 0 LP, 1 HP, 2 all-pass
        const double w = 2 * M_PI * std::clamp(f, 20.0, rate * 0.45) / rate, c = std::cos(w), s = std::sin(w), al = s / (2 * 0.7071067811865476);
        double b0, b1, b2; const double a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
        if (type == 0) { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; }
        else if (type == 1) { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; }
        else { b0 = 1 - al; b1 = -2 * c; b2 = 1 + al; }
        o[0] = b0 / a0; o[1] = b1 / a0; o[2] = b2 / a0; o[3] = a1 / a0; o[4] = a2 / a0;
    }
    // lo / hi crossovers in Hz, attack / release in ms, per band threshold dB, ratio, makeup dB
    static std::shared_ptr<CompParams> build(double lo, double hi, double attack, double release, const double (*bands)[3], double rate) {
        auto p = std::make_shared<CompParams>();
        lo = std::clamp(lo, 40.0, 2000.0); hi = std::clamp(hi, std::max(lo * 1.5, 500.0), 16000.0);
        coef(p->loLp, 0, lo, rate); coef(p->loHp, 1, lo, rate); coef(p->hiLp, 0, hi, rate); coef(p->hiHp, 1, hi, rate); coef(p->hiAp, 2, hi, rate);
        p->att = 1 - std::exp(-1.0 / (std::clamp(attack, 0.1, 200.0) * 1e-3 * rate));
        p->rel = 1 - std::exp(-1.0 / (std::clamp(release, 5.0, 2000.0) * 1e-3 * rate));
        p->smooth = 1 - std::exp(-1.0 / (0.005 * rate)); p->fade = 1.0 / (0.02 * rate);
        for (int b = 0; b < 3; ++b) { p->thr[b] = std::clamp(bands[b][0], -60.0, 0.0); p->ratio[b] = std::clamp(bands[b][1], 1.0, 20.0); p->makeup[b] = std::clamp(bands[b][2], -12.0, 12.0); }
        return p;
    }
    // gain change in dB for a level in dB (soft knee)
    static double gainDb(double x, double t, double r) {
        const double over = x - t;
        if (over <= -Knee / 2) return 0;
        if (over >= Knee / 2) return -over * (1 - 1 / r);
        const double u = over + Knee / 2; return -(1 - 1 / r) * u * u / (2 * Knee);
    }
};

}   // namespace pro
