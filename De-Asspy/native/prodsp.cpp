// De-Asspy engine behind the C ABI in prodsp.h. See there for where it runs, threads and delay.
#include "prodsp.h"

#include <atomic>
#include <iterator>
#include <cstdio>
#include <sys/stat.h>
#if defined(__SSE__) || defined(_M_X64) || defined(_M_IX86)
#include <xmmintrin.h>
#define PRODSP_SSE 1
#endif
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif

#include "prodsp_math.h"
#include "prodsp_space.h"

namespace {

using namespace pro;

// ── lock-free hand-over (control → audio); the audio thread never frees: the replaced object goes back ──
template <class T> class Mailbox {
public:
    ~Mailbox() { delete pending_.load(); delete retired_.load(); delete current_; }
    void post(std::unique_ptr<T> p) {
        delete pending_.exchange(p.release(), std::memory_order_acq_rel);
        delete retired_.exchange(nullptr, std::memory_order_acq_rel);
    }
    const T *take() {   // audio thread
        if (retired_.load(std::memory_order_acquire) || !pending_.load(std::memory_order_acquire)) return nullptr;
        if (current_) retired_.store(current_, std::memory_order_release);
        current_ = pending_.exchange(nullptr, std::memory_order_acq_rel);
        return current_;
    }
    const T *current() const { return current_; }
private:
    std::atomic<T *> pending_{nullptr}, retired_{nullptr};
    T *current_ = nullptr;
};

// a vector that does not zero its doubles when it grows: ConvState zeroes them a piece at a time
template <class T> struct NoInit : std::allocator<T> {
    template <class U> struct rebind { using other = NoInit<U>; };
    NoInit() = default;
    template <class U> NoInit(const NoInit<U> &) {}
    template <class U> void construct(U *) noexcept {}
    template <class U, class... A> void construct(U *p, A &&...a) { ::new (static_cast<void *>(p)) U(std::forward<A>(a)...); }
};
using Buf = std::vector<double, NoInit<double>>;

// The convolver's buffers (made on the control thread; the audio thread swaps them in). Every stage, so that any
// kernel fits and a change between kernels of one delay is always a crossfade in place (~10 MB); a stage no kernel
// uses only keeps its input spectra (the history for the next kernel). Made once per stage instance.
struct ConvState {
    int mask = 0;                                  // ring size - 1 (input and output rings); 0 until complete
    Buf inL, inR, outL, outR;
    struct St {
        int B = 0, cap = 0, head = 0, valid = 0;   // valid: blocks written since the start
        Buf xr, xi, yr, yi;                        // input spectra, cap blocks of B + 1 bins
        Buf wr, wi, vr, vi;                        // 2B work arrays (vr / vi: the old kernel during a swap)
        Buf acc[8];                                // B + 1 bins: X HL, Y HR for the kernel, then for the old one
        std::shared_ptr<const FftTables> fft;
    } st[kStages];
    // made in pieces of at most 64 KB of zeros (or one FFT table) per call, so that Web Audio can spread it over its
    // audio callbacks (the first touch of new memory is what costs); true once complete
    bool build_step() {
        constexpr int top = kStages - 1, piece = 8192;
        int ring = 1024; while (ring < 4 * kStageB[top]) ring <<= 1;
        Buf *v = nullptr; size_t len = 0; int s = -1;
        int i = item_;
        if (i < 4) { Buf *r[4] = {&inL, &inR, &outL, &outR}; v = r[i]; len = size_t(ring); }
        else {
            s = (i - 4) / 17; const int part = (i - 4) % 17;
            if (s > top) { mask = ring - 1; return true; }
            auto &t = st[s]; const int B = kStageB[s]; t.B = B; t.cap = kStageMaxP[s];
            Buf *x[16] = {&t.xr, &t.xi, &t.yr, &t.yi, &t.wr, &t.wi, &t.vr, &t.vi};
            for (int a = 0; a < 8; ++a) x[8 + a] = &t.acc[a];
            if (part == 16) { t.fft = FftTables::get(2 * B); ++item_; return false; }
            v = x[part]; len = part < 4 ? size_t(t.cap) * (B + 1) : part < 8 ? 2 * size_t(B) : size_t(B) + 1;
        }
        if (v->size() != len) { v->resize(len); done_ = 0; }
        const size_t e = std::min(len, done_ + piece);
        std::fill(v->begin() + std::ptrdiff_t(done_), v->begin() + std::ptrdiff_t(e), 0.0);
        done_ = e;
        if (done_ == len) { ++item_; done_ = 0; }
        return false;
    }
    bool fits(const Kernel &k) const {
        for (int s = 0; s < kStages; ++s) if (k.st[s].P > st[s].cap) return false;
        return mask + 1 >= 4 * kStageB[k.top()];
    }
private:
    int item_ = 0; size_t done_ = 0;
};

// Non-uniformly partitioned overlap-save convolution, both channels in one complex transform; the wet signal only.
// Output at frame i is the convolution at i - B0. A stage's work for a block (load, FFT passes, one multiply-add
// per partition, inverse passes, write-out) is cut into units of at most G elements; stage 0 runs its units at
// its block boundary, a later stage spreads them evenly over the B frames after it. A kernel swap keeps the input
// history and crossfades over R frames from the first output that no started job has committed (n0).
class Convolver {
public:
    const Kernel *k = nullptr;    // the kernel (the old one during a swap)
    const Kernel *kn = nullptr;   // the new one during a swap
    int64_t n = 0;                // frames since the start
    bool ready() const { return k && n >= B0; }
    bool fits(const Kernel *nk) const { return s_.mask > 0 && s_.fits(*nk); }
    bool can_swap(const Kernel *nk) const { return k && !kn && nk != k && nk->latency == k->latency && fits(nk); }
    void start(const Kernel *nk, ConvState &spare) {
        if (!fits(nk)) std::swap(s_, spare);
        // only the output ring needs zeros: input before the start reads as zero, and a stage's history counts
        // only the blocks written since
        std::fill(s_.outL.begin(), s_.outL.end(), 0.0); std::fill(s_.outR.begin(), s_.outR.end(), 0.0);
        for (auto &t : s_.st) { t.valid = 0; t.head = 0; }
        for (auto &j : jobs_) j = Job{};
        k = nk; kn = nullptr; n = 0;
    }
    // swap to nk with the crossfade starting at frame `due` at the earliest
    void swap(const Kernel *nk, int64_t due, int R) {
        int64_t n0 = std::max(due, n);
        for (int s = 0; s < kStages; ++s) {
            if (!s_.st[s].B || (k->st[s].P == 0 && nk->st[s].P == 0)) continue;   // a stage neither kernel uses
            const int B = kStageB[s];
            const int64_t next = (n / B + 1) * B;   // the next job's boundary
            n0 = std::max(n0, s == 0 ? next : next - B + kStageT[s] + B0);
        }
        kn = nk; n0_ = n0; R_ = std::max(1, R);
    }
    void stop() { k = kn = nullptr; }
    void process(double &l, double &r) {   // in: the input; out: the wet output
        const int64_t i = n;
        const int m = s_.mask;
        s_.inL[size_t(i & m)] = l; s_.inR[size_t(i & m)] = r;
        for (int s = kStages - 1; s >= 0; --s) {
            auto &t = s_.st[s];
            if (!t.B) continue;
            Job &j = jobs_[s];
            if (j.on && s > 0) {
                const int due = int(std::min<int64_t>(j.U, ((i + 1 - j.t) * j.U + t.B - 1) / t.B));
                while (j.u < due) unit(s, j);
            }
            if (((i + 1) & (t.B - 1)) == 0) {
                while (j.on) unit(s, j);   // (never: the schedule ends at the boundary)
                begin(s, j, i + 1);
                if (s == 0) while (j.on) unit(s, j);
            }
        }
        l = s_.outL[size_t(i & m)]; r = s_.outR[size_t(i & m)];
        s_.outL[size_t(i & m)] = 0; s_.outR[size_t(i & m)] = 0;
        n = i + 1;
        if (kn && n >= n0_ + R_) { k = kn; kn = nullptr; }
    }
private:
    static constexpr int G = 2048, GS = 512;   // elements per unit; GS: the scattered (bit-reversed) ones
    static int chunks(int x, int g = G) { return (x + g - 1) / g; }
    enum Op { LOAD, FWD, SPLIT, MAC, COMBINE, INV, WRITE, DONE };
    struct Job {
        bool on = false; int64_t t = 0, a = 0; int u = 0, U = 0, L = 0, Pk = 0, Pp = 0;
        int op = LOAD, arg = 0, sub = 0;
        bool fwd_only = false;
        const Kernel *k = nullptr, *kp = nullptr;
    };
    void begin(int s, Job &j, int64_t t) {
        const int B = kStageB[s], N = 2 * B;
        j = Job{}; j.on = true; j.t = t; j.a = s == 0 ? t : t - B + kStageT[s] + B0;
        if (kn && j.a >= n0_ + R_) j.k = kn;
        else if (kn && j.a + B > n0_) { j.k = kn; j.kp = k; }
        else j.k = k;
        int L = 0; while ((1 << L) < N) ++L;
        j.L = L; j.Pk = j.k->st[s].P; j.Pp = j.kp ? j.kp->st[s].P : 0;
        // a stage the kernels do not use still transforms its input (the history a later kernel needs), nothing more
        j.fwd_only = j.Pk + j.Pp == 0;
        j.U = j.fwd_only ? chunks(N, GS) + L * chunks(B) + chunks(B + 1)
                         : chunks(N, GS) + 2 * L * chunks(B) + (1 + j.Pk + j.Pp) * chunks(B + 1) + chunks(B + 1, GS) + chunks(B);
    }
    int count(int s, const Job &j) const {   // units of the job's current op
        const int B = kStageB[s];
        switch (j.op) {
            case LOAD: return chunks(2 * B, GS);
            case COMBINE: return chunks(B + 1, GS);
            case FWD: case INV: case WRITE: return chunks(B);
            default: return chunks(B + 1);
        }
    }
    void unit(int s, Job &j) {
        auto &t = s_.st[s];
        const int B = t.B, N = 2 * B, P1 = B + 1, m = s_.mask;
        const auto &rev = t.fft->rev;
        const int x0 = j.sub * (j.op == LOAD || j.op == COMBINE ? GS : G);
        switch (j.op) {
            case LOAD: {   // the last 2B input frames, in bit-reversed order (before the start: zeros)
                const int64_t base = j.t - N;
                for (int x = x0, e = std::min(N, x0 + GS); x < e; ++x) {
                    const int64_t at = base + x; const size_t q = size_t(at & m), o = size_t(rev[x]);
                    t.wr[o] = at < 0 ? 0.0 : s_.inL[q]; t.wi[o] = at < 0 ? 0.0 : s_.inR[q];
                }
                break;
            }
            case FWD: t.fft->pass(t.wr.data(), t.wi.data(), 2 << j.arg, false, x0, std::min(B, x0 + G)); break;
            case SPLIT: {   // the two channels' half spectra, into the history
                if (j.sub == 0) { t.head = (t.head + 1) % t.cap; t.valid = std::min(t.valid + 1, t.cap); }
                const size_t h = size_t(t.head) * P1;
                const int e = std::min(P1, x0 + G);
                for (int x = x0; x < e; ++x) {
                    const int y = (N - x) & (N - 1);
                    t.xr[h + x] = (t.wr[x] + t.wr[y]) * 0.5; t.xi[h + x] = (t.wi[x] - t.wi[y]) * 0.5;
                    t.yr[h + x] = (t.wi[x] + t.wi[y]) * 0.5; t.yi[h + x] = (t.wr[y] - t.wr[x]) * 0.5;
                }
                for (auto &a : t.acc) std::fill(a.begin() + x0, a.begin() + e, 0.0);
                break;
            }
            case MAC: {   // one partition: acc += X(block - p) H_p
                const bool old = j.arg >= j.Pk;
                const int p = old ? j.arg - j.Pk : j.arg;
                if (p >= t.valid) break;
                const Kernel::Stage &ks = (old ? j.kp : j.k)->st[s];
                double *aLr = t.acc[old ? 4 : 0].data(), *aLi = t.acc[old ? 5 : 1].data(), *aRr = t.acc[old ? 6 : 2].data(), *aRi = t.acc[old ? 7 : 3].data();
                const size_t sl = size_t(((t.head - p) % t.cap + t.cap) % t.cap) * P1, q = size_t(p) * P1;
                const double *Xr = &t.xr[sl], *Xi = &t.xi[sl], *Yr = &t.yr[sl], *Yi = &t.yi[sl];
                const double *HLr = &ks.hLr[q], *HLi = &ks.hLi[q], *HRr = &ks.hRr[q], *HRi = &ks.hRi[q];
                for (int x = x0, e = std::min(P1, x0 + G); x < e; ++x) {
                    aLr[x] += Xr[x] * HLr[x] - Xi[x] * HLi[x]; aLi[x] += Xr[x] * HLi[x] + Xi[x] * HLr[x];
                    aRr[x] += Yr[x] * HRr[x] - Yi[x] * HRi[x]; aRi[x] += Yr[x] * HRi[x] + Yi[x] * HRr[x];
                }
                if (ks.xLr) {   // true stereo: R -> L and L -> R too
                    const double *GLr = &ks.xLr[q], *GLi = &ks.xLi[q], *GRr = &ks.xRr[q], *GRi = &ks.xRi[q];
                    for (int x = x0, e = std::min(P1, x0 + G); x < e; ++x) {
                        aLr[x] += Yr[x] * GLr[x] - Yi[x] * GLi[x]; aLi[x] += Yr[x] * GLi[x] + Yi[x] * GLr[x];
                        aRr[x] += Xr[x] * GRr[x] - Xi[x] * GRi[x]; aRi[x] += Xr[x] * GRi[x] + Xi[x] * GRr[x];
                    }
                }
                break;
            }
            case COMBINE: {   // both channels into one spectrum (L + iR), in bit-reversed order
                const int e = std::min(P1, x0 + GS);
                combine(t, 0, t.wr, t.wi, rev, x0, e);
                if (j.kp) combine(t, 4, t.vr, t.vi, rev, x0, e);
                break;
            }
            case INV: {
                const int e = std::min(B, x0 + G);
                t.fft->pass(t.wr.data(), t.wi.data(), 2 << j.arg, true, x0, e);
                if (j.kp) t.fft->pass(t.vr.data(), t.vi.data(), 2 << j.arg, true, x0, e);
                break;
            }
            case WRITE: {   // the last B samples are this block's output, at frames a .. a + B
                const double inv = 1.0 / N;
                for (int x = x0, e = std::min(B, x0 + G); x < e; ++x) {
                    const int64_t at = j.a + x;
                    double yl = t.wr[size_t(B + x)], yr = t.wi[size_t(B + x)];
                    if (j.kp) {
                        const double w = std::clamp(double(at - n0_) / R_, 0.0, 1.0);
                        yl = yl * w + t.vr[size_t(B + x)] * (1 - w); yr = yr * w + t.vi[size_t(B + x)] * (1 - w);
                    }
                    s_.outL[size_t(at & m)] += yl * inv; s_.outR[size_t(at & m)] += yr * inv;
                }
                break;
            }
            default: break;
        }
        ++j.u;
        if (++j.sub < count(s, j)) return;
        j.sub = 0;
        switch (j.op) {
            case LOAD: j.op = FWD; j.arg = 0; break;
            case FWD: if (++j.arg == j.L) { j.op = SPLIT; j.arg = 0; } break;
            case SPLIT:
                if (j.fwd_only) { j.op = DONE; j.on = false; break; }
                j.op = j.Pk + j.Pp ? MAC : COMBINE; j.arg = 0; break;
            case MAC: if (++j.arg == j.Pk + j.Pp) { j.op = COMBINE; j.arg = 0; } break;
            case COMBINE: j.op = INV; j.arg = 0; break;
            case INV: if (++j.arg == j.L) { j.op = WRITE; j.arg = 0; } break;
            default: j.op = DONE; j.on = false; break;
        }
    }
    static void combine(ConvState::St &t, int a0, Buf &orr, Buf &oi, const std::vector<int> &rev, int x0, int x1) {
        const int B = t.B, N = 2 * B;
        const double *aLr = t.acc[a0].data(), *aLi = t.acc[a0 + 1].data(), *aRr = t.acc[a0 + 2].data(), *aRi = t.acc[a0 + 3].data();
        for (int x = x0; x < x1; ++x) {
            const size_t q = size_t(rev[x]); orr[q] = aLr[x] - aRi[x]; oi[q] = aLi[x] + aRr[x];
            if (x > 0 && x < B) { const size_t q2 = size_t(rev[N - x]); orr[q2] = aLr[x] + aRi[x]; oi[q2] = aRr[x] - aLi[x]; }
        }
    }
    ConvState s_;
    Job jobs_[kStages];
    int64_t n0_ = 0;
    int R_ = 1;
};

double biq(const double *c, double *z, double x) {
    const double y = c[0] * x + z[0]; z[0] = c[1] * x - c[3] * y + z[1]; z[1] = c[2] * x - c[4] * y; return y;
}

// Three-band compressor (LR4 crossovers summing flat); keeps its own copy of the settings.
class Compressor {
public:
    bool running = false;
    double input_gain = 1.0;
    void set(const CompParams *p) {
        if (!p) { on_ = false; return; }
        if (!running) { std::fill(std::begin(z_), std::end(z_), 0.0); std::fill(std::begin(env_), std::end(env_), 0.0); g_[0] = g_[1] = g_[2] = 1; mix_ = 0; }
        p_ = *p; running = true; on_ = true;
    }
    void reset() { running = on_ = false; mix_ = 0; }
    void process(double &l, double &r) {
        double *z = z_;
        double lowL = biq(p_.loLp, z + 0, biq(p_.loLp, z + 2, l)), lowR = biq(p_.loLp, z + 4, biq(p_.loLp, z + 6, r));
        const double restL = biq(p_.loHp, z + 8, biq(p_.loHp, z + 10, l)), restR = biq(p_.loHp, z + 12, biq(p_.loHp, z + 14, r));
        const double midL = biq(p_.hiLp, z + 16, biq(p_.hiLp, z + 18, restL)), midR = biq(p_.hiLp, z + 20, biq(p_.hiLp, z + 22, restR));
        const double highL = biq(p_.hiHp, z + 24, biq(p_.hiHp, z + 26, restL)), highR = biq(p_.hiHp, z + 28, biq(p_.hiHp, z + 30, restR));
        lowL = biq(p_.hiAp, z + 32, lowL); lowR = biq(p_.hiAp, z + 34, lowR);
        const double k = 1.0 / std::max(input_gain, 1e-6);   // the detector sees the level before the host's volume
        const double g0 = gain(0, std::max(std::abs(lowL), std::abs(lowR)) * k), g1 = gain(1, std::max(std::abs(midL), std::abs(midR)) * k);
        const double g2 = gain(2, std::max(std::abs(highL), std::abs(highR)) * k);
        const double cl = lowL * g0 + midL * g1 + highL * g2, cr = lowR * g0 + midR * g1 + highR * g2;
        if (on_) mix_ = std::min(1.0, mix_ + p_.fade);
        else if ((mix_ = std::max(0.0, mix_ - p_.fade)) == 0) { running = false; return; }
        if (mix_ >= 1) { l = cl; r = cr; return; }
        l = l * (1 - mix_) + cl * mix_; r = r * (1 - mix_) + cr * mix_;
    }
private:
    double gain(int b, double level) {
        double e = env_[b];
        e += (level - e) * (level > e ? p_.att : p_.rel); env_[b] = e;
        const double target = std::pow(10, (CompParams::gainDb(20 * std::log10(e + 1e-12), p_.thr[b], p_.ratio[b]) + p_.makeup[b]) / 20);
        return g_[b] += (target - g_[b]) * p_.smooth;
    }
    CompParams p_{};
    double z_[36] = {}, env_[3] = {}, g_[3] = {1, 1, 1}, mix_ = 0;
    bool on_ = false;
};

constexpr int kMaxBands = 64;   // sections per channel
struct Sec { double c[5]; };

// What configure() posts.
struct Built {
    uint64_t seq = 0;
    int n[4] = {0, 0, 0, 0};
    Sec sec[4][kMaxBands]{};
    double pre = 1.0, wet_gain = 1.0;
    std::shared_ptr<const Kernel> kernel;
    std::shared_ptr<ConvState> spare;   // buffers for the kernel; only the audio thread touches them once posted
    bool comp = false;
    CompParams comp_params{};
    bool identity = true;
};

const char *kTypes[] = {"PK", "LSC", "HSC", "LP", "HP"};
const char *type_name(int t) { return t >= 0 && t <= 4 ? kTypes[t] : "PK"; }
double clean(double v, double lo, double hi, double d) { return std::isnan(v) ? d : std::clamp(v, lo, hi); }
constexpr int kLp1 = 100, kHp1 = 101;   // internal: first-order sections

// a band as its sections (a steep pass filter: Butterworth, one biquad per 12 dB / octave and a first-order one for an odd
// multiple of 6; a tilt: two gentle shelves around its frequency)
template <class F> void sections(const prodsp_band &x, F &&add) {
    if (x.type == PRODSP_LPN || x.type == PRODSP_HPN) {
        const int n = std::clamp(int(std::lround(clean(x.q, 6.0, 96.0, 12.0) / 6)), 1, 16);
        prodsp_band s = x; s.type = x.type == PRODSP_LPN ? PRODSP_LP : PRODSP_HP;
        for (int k = 1; k <= n / 2; ++k) { s.q = 1 / (2 * std::sin((2 * k - 1) * M_PI / (2 * n))); add(s); }
        if (n % 2) { s.type = x.type == PRODSP_LPN ? kLp1 : kHp1; add(s); }
    } else if (x.type == PRODSP_TILT) {
        const double g = clean(x.gain_db, -30.0, 30.0, 0.0) / 2;
        prodsp_band s = x; s.q = 0.5;
        s.type = PRODSP_LSC; s.gain_db = -g; add(s);
        s.type = PRODSP_HSC; s.gain_db = g; add(s);
    } else add(x);
}

// MIKU's RBJ biquads (windows/Audio/Dsp.cs Biquad.Create): b0 b1 b2 a1 a2
void design(const prodsp_band &b, double rate, double *o) {
    const double f = clean(b.freq, 5.0, rate * 0.49, 1000.0), q = std::clamp(b.q <= 0 ? 0.707 : b.q, 0.05, 40.0);
    const double A = std::pow(10, clean(b.gain_db, -30.0, 30.0, 0.0) / 40), w = 2 * M_PI * f / rate, c = std::cos(w), s = std::sin(w);
    const double al = s / (2 * q), sq = 2 * std::sqrt(A) * al;
    double b0, b1, b2, a0, a1, a2;
    switch (b.type) {
        case PRODSP_LSC:
            b0 = A * ((A + 1) - (A - 1) * c + sq); b1 = 2 * A * ((A - 1) - (A + 1) * c); b2 = A * ((A + 1) - (A - 1) * c - sq);
            a0 = (A + 1) + (A - 1) * c + sq; a1 = -2 * ((A - 1) + (A + 1) * c); a2 = (A + 1) + (A - 1) * c - sq; break;
        case PRODSP_HSC:
            b0 = A * ((A + 1) + (A - 1) * c + sq); b1 = -2 * A * ((A - 1) + (A + 1) * c); b2 = A * ((A + 1) + (A - 1) * c - sq);
            a0 = (A + 1) - (A - 1) * c + sq; a1 = 2 * ((A - 1) - (A + 1) * c); a2 = (A + 1) - (A - 1) * c - sq; break;
        case PRODSP_LP: b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
        case PRODSP_NOTCH: b0 = 1; b1 = -2 * c; b2 = 1; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
        case PRODSP_BP: b0 = al * A * A; b1 = 0; b2 = -al * A * A; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
        case kLp1: case kHp1: {   // first order (the odd part of a steep pass filter)
            const double k = std::tan(w / 2);
            if (b.type == kLp1) { b0 = k; b1 = k; } else { b0 = 1; b1 = -1; }
            b2 = 0; a0 = 1 + k; a1 = k - 1; a2 = 0; break;
        }
        case PRODSP_HP: b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; break;
        default: b0 = 1 + al * A; b1 = -2 * c; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * c; a2 = 1 - al / A;
    }
    o[0] = b0 / a0; o[1] = b1 / a0; o[2] = b2 / a0; o[3] = a1 / a0; o[4] = a2 / a0;
}

// complex response of a section at the frequency whose e^-iw, e^-2iw are (c1, -s1), (c2, -s2)
void response(const double *c, double c1, double s1, double c2, double s2, double &re, double &im) {
    const double nr = c[0] + c[1] * c1 + c[2] * c2, ni = -(c[1] * s1 + c[2] * s2), dr = 1 + c[3] * c1 + c[4] * c2, di = -(c[3] * s1 + c[4] * s2);
    const double d = dr * dr + di * di;
    re = (nr * dr + ni * di) / d; im = (ni * dr - nr * di) / d;
}

// an IR's channels at its own rate -> at most MaxTaps taps per channel at the stream's rate, and the resampler's offset
void prepare_ir(std::vector<std::vector<double>> &ch, double src, double rate, std::vector<double> &l, std::vector<double> &r, int &offset) {
    // limit the length at the source rate first, so the resampler never makes more than the kernel can hold
    const size_t maxSrc = size_t(std::ceil(MaxTaps * src / rate));
    for (auto &c : ch) if (c.size() > maxSrc) c.resize(maxSrc);
    l = ch[0]; r = ch.size() > 1 ? ch[1] : ch[0]; offset = 0;
    if (std::abs(src - rate) > 0.5) { l = resample(l, src, rate, &offset); r = ch.size() > 1 ? resample(r, src, rate) : l; }
    if (l.size() > size_t(MaxTaps)) l.resize(MaxTaps);
    if (r.size() > size_t(MaxTaps)) r.resize(MaxTaps);
}

#ifndef PRODSP_NO_FILES
// files by UTF-8 path (on Windows through the UTF-16 API: a Chinese file name opens whatever the code page)
#ifdef _WIN32
std::wstring widen(const char *u) {
    const int n = MultiByteToWideChar(CP_UTF8, 0, u, -1, nullptr, 0);
    std::wstring w(size_t(n > 0 ? n : 1), L'\0');
    if (n > 0) MultiByteToWideChar(CP_UTF8, 0, u, -1, &w[0], n);
    return w;
}
bool file_info(const char *path, long long &size, long long &mtime) {
    struct _stat64 st{};
    if (_wstat64(widen(path).c_str(), &st) != 0) return false;
    size = st.st_size; mtime = st.st_mtime; return true;
}
FILE *file_open(const char *path) { return _wfopen(widen(path).c_str(), L"rb"); }
#else
bool file_info(const char *path, long long &size, long long &mtime) {
    struct stat st{};
    if (stat(path, &st) != 0) return false;
    size = st.st_size; mtime = st.st_mtime; return true;
}
FILE *file_open(const char *path) { return std::fopen(path, "rb"); }
#endif

bool load_ir(const std::string &path, double rate, std::vector<double> &l, std::vector<double> &r, int &offset, std::string &err) {
    static Mutex m;
    static std::map<std::string, std::tuple<std::vector<double>, std::vector<double>, int>> cache;
    long long size = 0, mtime = 0;
    if (!file_info(path.c_str(), size, mtime)) { err = "IR file not found"; return false; }
    if (size > 64ll * 1024 * 1024) { err = "IR file larger than 64 MB"; return false; }   // limit before reading
    const std::string key = path + "|" + std::to_string(mtime) + "|" + std::to_string(size) + "|" + std::to_string(rate);
    { Guard lock(m); auto it = cache.find(key); if (it != cache.end()) { std::tie(l, r, offset) = it->second; return true; } }
    FILE *f = file_open(path.c_str());
    if (!f) { err = "IR file cannot be opened"; return false; }
    std::vector<uint8_t> bytes(static_cast<size_t>(size));
    const size_t got = bytes.empty() ? 0 : std::fread(bytes.data(), 1, bytes.size(), f);
    std::fclose(f);
    bytes.resize(got);
    std::vector<std::vector<double>> ch; int src = 0;
    if (!readWav(bytes, ch, src) || ch.empty()) { err = "not a readable WAV file"; return false; }
    prepare_ir(ch, src, rate, l, r, offset);
    Guard lock(m);
    if (cache.size() > 8) cache.clear();
    cache[key] = {l, r, offset};
    return true;
}
#endif

// an IR handed over as samples (Web Audio decodes the file itself)
std::string ir_mem_key(const prodsp_config &c) {
    // every sample counts (FNV-1a over all the bytes): a new file always gets a new kernel
    uint64_t h = 1469598103934665603ull;
    const size_t n = size_t(c.ir_frames) * size_t(c.ir_channels) * sizeof(float);
    const unsigned char *b = reinterpret_cast<const unsigned char *>(c.ir_samples);
    for (size_t i = 0; i < n; ++i) h = (h ^ b[i]) * 1099511628211ull;
    return "|irmem|" + std::to_string(c.ir_frames) + "," + std::to_string(c.ir_channels) + "," + std::to_string(c.ir_rate) + "," + std::to_string(h);
}

// the virtual speakers: on, with a head to hear them through
bool hrtf_mem(const prodsp_config &c) { return c.hrtf_data && c.hrtf_bytes > 0; }
bool space_on(const prodsp_config &c) {
#ifdef PRODSP_NO_FILES
    return c.space && hrtf_mem(c);
#else
    return c.space && (hrtf_mem(c) || (c.hrtf_path && *c.hrtf_path));
#endif
}
// the head's identity (its bytes, or the file with its time and size) and the settings, for the kernel's key
std::string space_key(const prodsp_config &c) {
    std::string k = "|sp|";
    if (hrtf_mem(c)) {
        uint64_t h = 1469598103934665603ull;
        for (int i = 0; i < c.hrtf_bytes; ++i) h = (h ^ c.hrtf_data[i]) * 1099511628211ull;
        k += "m" + std::to_string(c.hrtf_bytes) + "," + std::to_string(h);
    }
#ifndef PRODSP_NO_FILES
    else {
        long long size = 0, mtime = 0;
        const bool ok = file_info(c.hrtf_path, size, mtime);
        k += std::string("f") + c.hrtf_path + "|" + (ok ? std::to_string(mtime) + "," + std::to_string(size) : "-");
    }
#endif
    char b[160];
    std::snprintf(b, sizeof b, "|%.6g,%.6g,%.6g,%.6g,%d", c.space_angle, c.space_room, c.space_amount, c.space_head, c.space_timbre);
    return k + b;
}
SpaceParams space_params(const prodsp_config &c) {
    SpaceParams sp;
    sp.angle = clean(c.space_angle, 10.0, 60.0, 30.0); sp.room = clean(c.space_room, 0.0, 1.0, 0.3);
    sp.amount = clean(c.space_amount, 0.0, 1.0, 0.4); sp.head = clean(c.space_head, 0.8, 1.2, 1.0);
    sp.timbre = c.space_timbre == 1 ? 1 : 0;
    return sp;
}
// the head ready for a rate (the slow part: a few hundred ms for a set at another rate), kept for the next change
std::shared_ptr<const space::Prepared> load_space(const prodsp_config &c, double rate, std::string &err) {
    static Mutex m;
    static std::map<std::string, std::shared_ptr<const space::Prepared>> cache;
    std::string id = space_key(c); id = id.substr(0, id.find('|', 4)) + "|" + std::to_string(rate);
    { Guard lock(m); auto it = cache.find(id); if (it != cache.end()) return it->second; }
    std::vector<uint8_t> bytes;
    if (hrtf_mem(c)) bytes.assign(c.hrtf_data, c.hrtf_data + c.hrtf_bytes);
#ifndef PRODSP_NO_FILES
    else {
        long long size = 0, mtime = 0;
        if (!file_info(c.hrtf_path, size, mtime)) { err = "HRTF file not found"; return nullptr; }
        if (size > 32ll * 1024 * 1024) { err = "HRTF file larger than 32 MB"; return nullptr; }
        FILE *f = file_open(c.hrtf_path);
        if (!f) { err = "HRTF file cannot be opened"; return nullptr; }
        bytes.resize(size_t(size));
        bytes.resize(bytes.empty() ? 0 : std::fread(bytes.data(), 1, bytes.size(), f));
        std::fclose(f);
    }
#endif
    HrtfSet set;
    if (!parseHrtf(bytes.data(), bytes.size(), set, err)) return nullptr;
    auto prep = space::prepare(set, rate);
    Guard lock(m);
    if (cache.size() > 4) cache.clear();
    cache[id] = prep;
    return prep;
}

// the largest gain of one output for the signals music has (one channel alone, both alike, both opposite), smoothed
// over a sixth of an octave: the sum of the two inputs' magnitudes would assume opposite phases at every frequency at
// once and take several dB off for nothing (the host's limiter still guards the samples)
double row_peak_db(const std::vector<double> &a, const std::vector<double> &b) {
    const int n = std::max(2048, space::fftSize(std::max(a.size(), b.size()) * 2));
    std::vector<double> ar(size_t(n), 0.0), ai(size_t(n), 0.0), br(size_t(n), 0.0), bi(size_t(n), 0.0);
    std::copy(a.begin(), a.end(), ar.begin()); std::copy(b.begin(), b.end(), br.begin());
    auto fft = FftTables::get(n);
    fft->transform(ar.data(), ai.data(), false); fft->transform(br.data(), bi.data(), false);
    std::vector<double> pw(size_t(n / 2 + 1));
    for (int i = 0; i <= n / 2; ++i) {
        const double A = ar[size_t(i)] * ar[size_t(i)] + ai[size_t(i)] * ai[size_t(i)], B = br[size_t(i)] * br[size_t(i)] + bi[size_t(i)] * bi[size_t(i)];
        const double cr = ar[size_t(i)] * br[size_t(i)] + ai[size_t(i)] * bi[size_t(i)];
        pw[size_t(i)] = std::max({A, B, A + B + 2 * cr, A + B - 2 * cr});
    }
    pw = space::smoothPower(pw, 6);
    double mx = 0; for (double v : pw) mx = std::max(mx, v);
    return 10 * std::log10(mx + 1e-30);
}

}  // namespace




namespace {
// The stage's delay: from the start of every stream it is kFloor (the convolver's block and room for an IR's
// resampling offset), so an impulse response switches on and off in place. A linear-phase EQ needs more: the
// delay grows once, through an explicit muted transition (out, silence while the new delay fills, in), never by
// mixing two delays. It only shrinks at a reset (seek, new stream), where there is silence anyway.
constexpr int kOffsetRoom = 256;   // an IR resampled up to 8x (8 kHz -> 48 kHz, 24 kHz -> 192 kHz)
constexpr int kFloor = B0 + kOffsetRoom;
int target_delay(const Kernel *k) { return k ? std::max(k->latency, kFloor + k->fir_half) : kFloor; }

// what a kernel is made of, as a key: a kernel is rebuilt only when it changes
std::string kernel_key(double rate, const prodsp_config &cfg) {
    if (cfg.kernel_id != 0) { char b[64]; std::snprintf(b, sizeof b, "%.17g|k|%.17g", rate, std::fabs(cfg.kernel_id)); return b; }   // a builder's
    const bool mem = cfg.ir_samples && cfg.ir_frames > 0 && cfg.ir_channels > 0 && cfg.ir_rate > 0;
#ifdef PRODSP_NO_FILES
    const bool conv = mem;
#else
    const bool conv = mem || (cfg.ir_path && *cfg.ir_path);
#endif
    const bool sp = space_on(cfg);
    if (cfg.n_linear <= 0 && !conv && !sp) return std::string();
    std::string key = std::to_string(rate);
    if (sp) key += space_key(cfg);
    char buf[160];
    for (int i = 0; i < cfg.n_linear && cfg.linear; ++i) {
        const prodsp_band &x = cfg.linear[i];
        std::snprintf(buf, sizeof buf, "|%d,%.17g,%.17g,%.17g", x.type, x.freq, x.gain_db, x.q);
        key += buf;
    }
    if (mem) key += ir_mem_key(cfg);
#ifndef PRODSP_NO_FILES
    else if (conv) {
        long long size = 0, mtime = 0;
        const bool ok = file_info(cfg.ir_path, size, mtime);
        key += std::string("|ir|") + cfg.ir_path + "|" + (ok ? std::to_string(mtime) + "," + std::to_string(size) : "-");
    }
#endif
    return key;
}

// the kernel: the linear-phase bands and / or the impulse response (null: none, or the IR did not load: error).
// Tens of ms natively, ~1 s in WebAssembly for a long IR with the linear-phase EQ: never on an audio thread.
std::shared_ptr<Kernel> build_kernel(double rate, const prodsp_config &cfg, std::string &error) {
    const bool mem = cfg.ir_samples && cfg.ir_frames > 0 && cfg.ir_channels > 0 && cfg.ir_rate > 0;
    std::vector<double> fir, irl, irr;
    if (cfg.n_linear > 0 && cfg.linear) {
        std::vector<prodsp_band> bands(cfg.linear, cfg.linear + cfg.n_linear);
        fir = linearPhase([&](double f) { double m = 1; for (const auto &x : bands) m *= analogMagnitude(type_name(x.type), x.freq, x.gain_db, x.q, f); return m; },
                          rate, linearPhaseTaps(rate));
    }
    int offset = 0;
    if (mem) {
        const int nc = std::min(cfg.ir_channels, 2);
        const size_t frames = std::min<size_t>(size_t(cfg.ir_frames), 4 * size_t(MaxTaps));
        auto ch = std::vector<std::vector<double>>(size_t(nc), std::vector<double>(frames));
        for (size_t f = 0; f < frames; ++f)
            for (int c2 = 0; c2 < nc; ++c2) { const double v = cfg.ir_samples[f * size_t(cfg.ir_channels) + size_t(c2)]; ch[size_t(c2)][f] = std::isfinite(v) ? v : 0; }
        prepare_ir(ch, cfg.ir_rate, rate, irl, irr, offset);
    }
#ifndef PRODSP_NO_FILES
    else if (cfg.ir_path && *cfg.ir_path) load_ir(cfg.ir_path, rate, irl, irr, offset, error);
#endif
    // the virtual speakers: each input to both ears
    SpaceIrs sp;
    bool space = false;
    if (space_on(cfg)) {
        std::string e;
        if (auto prep = load_space(cfg, rate, e)) { sp = synthesize(*prep, space_params(cfg)); space = true; }
        else if (error.empty()) error = e;
    }
    if (fir.empty() && irl.empty() && !space) return nullptr;
    auto kl = irl.empty() ? fir : fir.empty() ? irl : convolve(fir, irl, MaxTaps);
    auto kr = irr.empty() ? fir : fir.empty() ? irr : convolve(fir, irr, MaxTaps);
    std::vector<double> xl, xr;   // R -> L, L -> R
    if (space) {   // after the per-channel part (the EQ, the IR): the speakers and the room
        auto with = [&](const std::vector<double> &h, const std::vector<double> &chain) { return chain.empty() ? h : convolve(chain, h, MaxTaps); };
        xl = with(sp.rl, kr); xr = with(sp.lr, kl);
        kl = with(sp.ll, kl); kr = with(sp.rr, kr);
    }
    // the delay inside the kernel: half the FIR, and the resampler's offset (an identity IR at another rate).
    // Padded with zeros up to the room the fixed delay keeps for that offset, so every kernel of a kind
    // (with or without the linear-phase EQ) has one delay: a change between them crossfades in place.
    const int half = fir.empty() ? 0 : int(fir.size() / 2);
    const int off = (irl.empty() ? 0 : offset) + (space ? sp.t0 : 0), pad = std::max(0, kOffsetRoom - off);
    for (auto *v : {&kl, &kr, &xl, &xr}) {
        if (v->empty() && v != &kl && v != &kr) continue;
        if (pad) v->insert(v->begin(), size_t(pad), 0.0);
        if (v->size() > size_t(MaxTaps + pad)) v->resize(size_t(MaxTaps + pad));
    }
    auto k = Kernel::fromTaps(kl, kr, half + off + pad, half, xl, xr);
    k->need = fir.empty() ? 0 : energyNeed(fir) + pad;   // what a muted start primes: the FIR (an IR's tail builds up)
    k->rate = rate;
    k->peak_db = space ? std::max(row_peak_db(kl, xl), row_peak_db(kr, xr)) : std::max(peakDb(kl), peakDb(kr));
    k->has_ir = !irl.empty();
    k->write_head();
    return k;
}
}  // namespace

struct prodsp {
    double rate;
    int max_frames;
    Mailbox<Built> box;
    std::atomic<bool> bypass{false}, busy{false};
    std::atomic<int> latency{kFloor};
    std::atomic<double> max_gain{0.0}, input_gain{1.0};
    // control side
    std::string kernel_key;
    std::shared_ptr<const Kernel> kernel;
    std::shared_ptr<ConvState> spare;   // made once (the audio thread owns it once posted)
    bool spare_ready = false;
    std::string kernel_error;        // why the IR did not load, for the same key next time
    struct Kept { std::shared_ptr<const Kernel> k; uint64_t seq; };
    std::vector<Kept> kept;
    uint64_t seq = 0;
    std::atomic<const Kernel *> using_k{nullptr}, using_n{nullptr}, using_w{nullptr};
    std::atomic<uint64_t> taken_seq{0};
    // audio thread: bands
    int n[4] = {0, 0, 0, 0}, old_n[4] = {0, 0, 0, 0};
    Sec cur[4][kMaxBands]{}, step[4][kMaxBands]{}, target[4][kMaxBands]{}, old[4][kMaxBands]{};
    double z[4][kMaxBands][2]{}, oz[4][kMaxBands][2]{};
    int glide = 0, xfade = 0, ramp = 960, fade10 = 480, fade5 = 240;
    bool bands_pending = false;   // a band change waits for the running crossfade
    double pre = 1.0, pre_target = 1.0, pre_step = 0.0;
    int pre_left = 0;
    bool identity = true;
    // audio thread: the delay. Two rings, written on every frame: after the bands (dry, and the convolver's
    // input) and the stage's input (hold-to-compare); read d frames back.
    std::vector<double> ry, rx;
    int cap = 0, w = 0;
    int64_t clock = 0, due = 0;   // frames processed; when the newest kernel's change reaches the output
    int d = kFloor, d_old = kFloor, conv_e = 0;
    int conv_lag = 0;             // inputs the convolver still has to catch up on (history fed while muted)
    int mute = 0;                 // 0 none, 1 fading out, 2 silent while the new delay fills, 3 fading in
    double mute_g = 1.0;
    int64_t hold = 0;
    double wet = 0, wet_gain = 1, wet_gain_target = 1, wet_gain_step = 0, byp = 0;
    int wet_gain_left = 0;
    Convolver conv;
    const Kernel *want_k = nullptr;
    ConvState *want_spare = nullptr;
    Compressor comp;
};

namespace {

void sweep(prodsp *p) {
    const Kernel *a = p->using_k.load(std::memory_order_acquire), *b = p->using_n.load(std::memory_order_acquire), *c = p->using_w.load(std::memory_order_acquire);
    const uint64_t taken = p->taken_seq.load(std::memory_order_acquire);
    p->kept.erase(std::remove_if(p->kept.begin(), p->kept.end(), [&](const prodsp::Kept &k) {
        return k.seq < taken && k.k.get() != a && k.k.get() != b && k.k.get() != c && k.k != p->kernel; }), p->kept.end());
}

// the bands of b: glide to new values, crossfade to a new set; a change during a crossfade waits for its end (then
// the newest settings apply), so a running crossfade is never replaced
void adopt_bands(prodsp *p, const Built &b, bool jump) {
    const bool same = std::equal(std::begin(p->n), std::end(p->n), std::begin(b.n));
    const int total = p->n[0] + p->n[1] + p->n[2] + p->n[3], btotal = b.n[0] + b.n[1] + b.n[2] + b.n[3];
    p->bands_pending = false;
    if (jump || (total == 0 && btotal == 0 && p->xfade == 0)) {
        std::copy(std::begin(b.n), std::end(b.n), p->n);
        for (int g = 0; g < 4; ++g) std::copy(b.sec[g], b.sec[g] + kMaxBands, p->cur[g]);
        p->glide = p->xfade = 0;
    } else if (p->xfade > 0) {
        p->bands_pending = true;
    } else if (same) {   // from where the filters are now (also mid-glide) to the new values
        for (int g = 0; g < 4; ++g)
            for (int k = 0; k < p->n[g]; ++k) {
                p->target[g][k] = b.sec[g][k];
                for (int c = 0; c < 5; ++c) p->step[g][k].c[c] = (b.sec[g][k].c[c] - p->cur[g][k].c[c]) / p->ramp;
            }
        p->glide = p->ramp;
    } else {   // the filters as they run now (also mid-glide) fade out, the new set fades in
        p->glide = 0;
        std::copy(std::begin(p->n), std::end(p->n), p->old_n);
        std::memcpy(p->old, p->cur, sizeof p->old); std::memcpy(p->oz, p->z, sizeof p->oz);
        std::copy(std::begin(b.n), std::end(b.n), p->n);
        for (int g = 0; g < 4; ++g) std::copy(b.sec[g], b.sec[g] + kMaxBands, p->cur[g]);
        std::memset(p->z, 0, sizeof p->z);
        p->xfade = p->ramp;
    }
}

void adopt(prodsp *p, const Built &b, bool jump) {
    adopt_bands(p, b, jump);
    p->pre_target = b.pre;
    if (jump) { p->pre = p->pre_target; p->pre_left = 0; }
    else if (p->pre != p->pre_target) { p->pre_left = p->ramp; p->pre_step = (p->pre_target - p->pre) / p->ramp; }
    p->wet_gain_target = b.wet_gain;
    if (jump) { p->wet_gain = b.wet_gain; p->wet_gain_left = 0; }
    else if (p->wet_gain != b.wet_gain) { p->wet_gain_left = p->ramp; p->wet_gain_step = (b.wet_gain - p->wet_gain) / p->ramp; }
    if (b.kernel.get() != p->want_k) p->due = p->clock + p->d;   // changes before this stage reach the output then
    p->want_k = b.kernel.get();
    p->want_spare = b.spare.get();
    p->identity = b.identity;
    p->comp.set(b.comp ? &b.comp_params : nullptr);
    p->taken_seq.store(b.seq, std::memory_order_release);
}

// prime: feed the convolver the history its FIR needs (from the ring, faster than real time) so that its output is
// settled when the muted transition ends
bool start_conv(prodsp *p, const Kernel *k, bool prime = false) {
    if (!p->conv.fits(k) && !(p->want_spare && p->want_spare->fits(*k))) return false;
    p->conv.start(k, *p->want_spare);
    p->conv_e = p->d - k->latency;
    p->conv_lag = prime ? std::max(0, std::min(B0 + k->need, p->cap - 2 - p->max_frames - p->conv_e)) : 0;
    return true;
}

// a fresh stream (or a seek): the delay the newest kernel needs, at once, the wet signal fully in
void settle_now(prodsp *p) {
    p->d = p->d_old = target_delay(p->want_k);
    p->conv.stop(); p->wet = 0; p->mute = 0; p->mute_g = 1; p->due = p->clock;
    if (p->want_k && start_conv(p, p->want_k)) p->wet = 1;
}

// once per frame: the delay, the convolver and the wet mix towards the newest kernel
inline void control(prodsp *p) {
    const Kernel *K = p->want_k;
    Convolver &c = p->conv;
    if (p->mute) {
        if (p->mute == 1) {
            // the change that needed a longer delay was taken back (or replaced by one that fits): fade back in
            // from where the fade-out is; the delay never shrinks here
            if (!(K && target_delay(K) > p->d)) { p->mute = 3; return; }
            if ((p->mute_g -= 1.0 / p->fade5) <= 0) {
                p->mute_g = 0; p->mute = 2; p->hold = 0;
                p->d_old = p->d; p->d = std::max(p->d, target_delay(K));
                c.stop(); p->wet = 0;
                if (K && start_conv(p, K, true)) p->wet = 1;
            }
        } else if (p->mute == 2) {
            ++p->hold;
            // exactly as long as the delay grew: the content goes on where it stopped. A convolver still catching up
            // (an IR resampled more than 8x) comes in once it has: until then the dry signal, at the same delay
            if (p->hold >= p->d - p->d_old) { p->mute = 3; if (p->conv_lag > 0) p->wet = 0; }
        } else if ((p->mute_g += 1.0 / p->fade5) >= 1) { p->mute_g = 1; p->mute = 0; }
        return;
    }
    const double step = 1.0 / p->fade10;
    if (K && target_delay(K) > p->d) {   // the delay must grow: fade out so that the change reaches silence
        if (p->clock >= p->due - p->fade5) p->mute = 1;
        return;
    }
    if (c.k && K && (c.k == K || c.kn == K)) {
        if (c.ready() && p->conv_lag == 0 && p->clock >= p->due && p->wet < 1) p->wet = std::min(1.0, p->wet + step);
        return;
    }
    if (c.k) {
        if (K && c.can_swap(K)) { c.swap(K, c.n + std::max<int64_t>(0, p->due - p->clock), p->fade10); return; }
        if (p->wet > 0 && p->clock >= p->due) p->wet = std::max(0.0, p->wet - step);
        if (p->wet <= 0) { p->wet = 0; c.stop(); }
        return;
    }
    if (K) start_conv(p, K, true);   // fed its FIR's history at once: settled by the time the change is due
}

// subnormal numbers (a decaying tail heading to silence) cost x86 / ARM cores up to 100x: flushed to zero while
// the stage runs, the caller's mode restored after
struct NoDenormals {
#if defined(PRODSP_SSE)
    unsigned int saved = _mm_getcsr();
    NoDenormals() { _mm_setcsr(saved | 0x8040); }   // FTZ | DAZ
    ~NoDenormals() { _mm_setcsr(saved); }
#elif defined(__aarch64__)
    uint64_t saved = 0;
    NoDenormals() { asm volatile("mrs %0, fpcr" : "=r"(saved)); asm volatile("msr fpcr, %0" : : "r"(saved | (uint64_t(1) << 24))); }
    ~NoDenormals() { asm volatile("msr fpcr, %0" : : "r"(saved)); }
#endif
};

inline void ring_read(const prodsp *p, const std::vector<double> &r, int delay, double &l, double &rr) {
    const int i = ((p->w - 1 - delay) % p->cap + p->cap) % p->cap;
    l = r[2 * size_t(i)]; rr = r[2 * size_t(i) + 1];
}

void publish(prodsp *p) {
    p->using_k.store(p->conv.k, std::memory_order_release);
    p->using_n.store(p->conv.kn, std::memory_order_release);
    p->using_w.store(p->want_k, std::memory_order_release);
    p->latency.store(p->mute == 2 ? int(std::min<int64_t>(p->d, p->d_old + p->hold)) : p->d, std::memory_order_relaxed);
    p->busy.store(!p->identity || p->conv.k || p->comp.running || p->mute || p->xfade || p->glide || p->pre != 1.0 || p->pre_left ||
                  p->n[0] + p->n[1] + p->n[2] + p->n[3] > 0 || p->byp > 0 || p->wet > 0, std::memory_order_relaxed);
}

}  // namespace

extern "C" {

int prodsp_abi(void) { return PRODSP_ABI; }

prodsp *prodsp_create(double rate, int max_frames) {
    if (!(rate > 0)) return nullptr;
    auto *p = new prodsp();
    p->rate = rate; p->max_frames = std::max(1, max_frames);
    p->ramp = std::max(1, int(std::lround(0.02 * rate)));
    p->fade10 = std::max(1, int(std::lround(0.01 * rate)));
    p->fade5 = std::max(1, int(std::lround(0.005 * rate)));
    // the longest delay: the floor, half the linear-phase FIR, a larger resampling offset
    p->cap = kFloor + linearPhaseTaps(rate) + 1024 + p->max_frames + 16;   // (a whole FIR of history for priming)
    p->ry.assign(2 * size_t(p->cap), 0.0); p->rx.assign(2 * size_t(p->cap), 0.0);
    return p;
}

void prodsp_destroy(prodsp *p) { delete p; }

int prodsp_configure(prodsp *p, const prodsp_config *c, char *err, int err_len) {
    if (!p || !c || c->size < int(sizeof(int) * 2)) return -1;
    prodsp_config cfg{};
    std::memcpy(&cfg, c, std::min<size_t>(sizeof cfg, size_t(c->size)));
    std::string error;
    const double rate = p->rate;
    auto b = std::make_unique<Built>();
    b->seq = ++p->seq;
    for (int i = 0; i < cfg.n_bands && cfg.bands; ++i) {
        const prodsp_band &x = cfg.bands[i];
        if (x.type < PRODSP_PK || x.type > PRODSP_HPN) continue;
        const int ch = std::clamp(x.ch, 0, 4);
        sections(x, [&](const prodsp_band &s) {
            for (int g = ch == PRODSP_LR ? 0 : ch; g <= (ch == PRODSP_LR ? 1 : ch); ++g)
                if (b->n[g] < kMaxBands) design(s, rate, b->sec[g][b->n[g]++].c);
        });
    }
    // the kernel: the last one is kept while only other settings change; the IR's gain is a gain on the wet signal,
    // not in it. A builder's kernel (Web Audio) comes as a block, taken over here.
    std::unique_ptr<double[], Kernel::Free> blob(const_cast<double *>(cfg.kernel_blob));   // ours from here on, used or not
    const double ir_gain = clean(cfg.ir_gain_db, -24.0, 12.0, 0.0);
    const std::string key = kernel_key(rate, cfg);
    bool have_ir;
    if (key != p->kernel_key) {
        p->kernel_key = key; p->kernel.reset(); p->kernel_error.clear();
        if (!key.empty()) {
            std::shared_ptr<Kernel> k;
            if (cfg.kernel_id != 0) {
                k = Kernel::adopt(blob.release(), size_t(std::max(0, cfg.kernel_bytes)), rate);
                if (!k) error = "kernel not handed over";
            } else k = build_kernel(rate, cfg, error);
            if (k && target_delay(k.get()) + 2 >= p->cap) { k.reset(); error = "impulse response delay too long"; }
            if (k) {
                // the convolver's buffers, once per stage (Web Audio has made them in steps already: prodsp_prepare)
                if (!p->spare) p->spare = std::make_shared<ConvState>();
                if (!p->spare_ready) { while (!p->spare->build_step()) {} p->spare_ready = true; }
                p->kernel = k;
            }
        }
        p->kernel_error = error;
    } else error = p->kernel_error;
    // a builder's kernel kept but not used (its id negative: the settings turned it off; the same id turns it back on)
    const std::shared_ptr<const Kernel> use = cfg.kernel_id < 0 ? nullptr : p->kernel;
    if (!use && cfg.kernel_id < 0) error.clear();
    have_ir = use && use->has_ir;
    b->kernel = use;
    b->spare = p->spare;
    b->wet_gain = have_ir ? std::pow(10, ir_gain / 20) : 1.0;
    if (cfg.comp) {
        const double bands[3][3] = {{cfg.comp_thr_db[0], cfg.comp_ratio[0], cfg.comp_makeup_db[0]},
                                    {cfg.comp_thr_db[1], cfg.comp_ratio[1], cfg.comp_makeup_db[1]},
                                    {cfg.comp_thr_db[2], cfg.comp_ratio[2], cfg.comp_makeup_db[2]}};
        b->comp = true;
        b->comp_params = *CompParams::build(cfg.comp_lo, cfg.comp_hi, cfg.comp_attack_ms, cfg.comp_release_ms, bands, rate);
    }
    // the largest gain (an estimate for the gain in front; the host's limiter still guards the samples): the
    // bands as the full 2x2 transfer (L, R, then mid / side), each output row's |H| summed, times the kernel's
    // peak and the IR's gain, plus the largest makeup gain
    double boost = 0;
    for (int i = 0; i <= 480; ++i) {
        const double f = 10 * std::pow(2200, i / 480.0);
        if (f >= rate * 0.49) break;
        double H[4][2];
        const double w = 2 * M_PI * f / rate, c1 = std::cos(w), s1 = std::sin(w), c2 = 2 * c1 * c1 - 1, s2 = 2 * s1 * c1;
        for (int g = 0; g < 4; ++g) {
            double re = 1, im = 0;
            for (int k = 0; k < b->n[g]; ++k) { double sr, si; response(b->sec[g][k].c, c1, s1, c2, s2, sr, si); const double t = re * sr - im * si; im = re * si + im * sr; re = t; }
            H[g][0] = re; H[g][1] = im;
        }
        // L' = HL a (HM + HS)/2 + HR b (HM - HS)/2, R' = HL a (HM - HS)/2 + HR b (HM + HS)/2
        const double pr = (H[2][0] + H[3][0]) / 2, pi = (H[2][1] + H[3][1]) / 2, mr = (H[2][0] - H[3][0]) / 2, mi = (H[2][1] - H[3][1]) / 2;
        const double hl = std::hypot(H[0][0], H[0][1]), hr = std::hypot(H[1][0], H[1][1]), ap = std::hypot(pr, pi), am = std::hypot(mr, mi);
        const double row = std::max(hl * ap + hr * am, hl * am + hr * ap);
        boost = std::max(boost, 20 * std::log10(row));
    }
    if (use) boost += std::max(0.0, use->peak_db + (have_ir ? ir_gain : 0.0));
    if (b->comp) boost += std::max({0.0, b->comp_params.makeup[0], b->comp_params.makeup[1], b->comp_params.makeup[2]});
    if (cfg.auto_preamp && boost > 0) b->pre = std::pow(10, -(boost + 0.1) / 20);
    p->max_gain.store(cfg.auto_preamp ? 0.0 : boost, std::memory_order_relaxed);
    b->identity = !b->kernel && !b->comp && b->n[0] + b->n[1] + b->n[2] + b->n[3] == 0 && b->pre == 1.0;
    if (p->kernel) p->kept.push_back({p->kernel, b->seq});
    sweep(p);
    p->box.post(std::move(b));
    if (!error.empty()) { if (err && err_len > 0) std::snprintf(err, size_t(err_len), "%s", error.c_str()); return -1; }
    return 0;
}

double *prodsp_kernel_build(double rate, const prodsp_config *c, int *bytes, char *err, int err_len) {
    if (bytes) *bytes = 0;
    if (!(rate > 0) || !c || c->size < int(sizeof(int) * 2)) return nullptr;
    prodsp_config cfg{};
    std::memcpy(&cfg, c, std::min<size_t>(sizeof cfg, size_t(c->size)));
    cfg.kernel_id = 0; cfg.kernel_blob = nullptr;
    std::string error;
    auto k = build_kernel(rate, cfg, error);
    if (!error.empty() && err && err_len > 0) std::snprintf(err, size_t(err_len), "%s", error.c_str());
    if (!k) return nullptr;
    if (bytes) *bytes = int(k->mem_n * sizeof(double));
    return k->mem.release();
}

void prodsp_kernel_free(double *blob) { std::free(blob); }

int prodsp_prepare(prodsp *p) {
    if (!p || p->spare_ready) return 0;
    if (!p->spare) p->spare = std::make_shared<ConvState>();
    if (p->spare->build_step()) { p->spare_ready = true; return 0; }
    return 1;
}

void prodsp_bypass(prodsp *p, int on) { if (p) p->bypass.store(on != 0, std::memory_order_relaxed); }
void prodsp_input_gain(prodsp *p, double g) { if (p) p->input_gain.store(std::isfinite(g) && g > 0 ? g : 1.0, std::memory_order_relaxed); }

void prodsp_reset(prodsp *p) {
    if (!p) return;
    std::memset(p->z, 0, sizeof p->z); std::memset(p->oz, 0, sizeof p->oz);
    std::fill(p->ry.begin(), p->ry.end(), 0.0); std::fill(p->rx.begin(), p->rx.end(), 0.0);
    p->glide = p->xfade = 0;
    p->comp.reset();
    if (const Built *b = p->box.take()) adopt(p, *b, true);
    else if (const Built *c = p->box.current()) adopt(p, *c, true);
    settle_now(p);
    publish(p);
}

void prodsp_process(prodsp *p, double *buf, int frames) {
    if (!p || !buf || frames <= 0) return;
    NoDenormals ftz;
    if (const Built *b = p->box.take()) {
        const bool fresh = p->clock == 0;
        adopt(p, *b, fresh);
        if (fresh) settle_now(p);
    }
    p->comp.input_gain = p->input_gain.load(std::memory_order_relaxed);
    const bool byp = p->bypass.load(std::memory_order_relaxed);
    if (p->clock == 0) p->byp = byp ? 1 : 0;   // a fresh stream starts at its bypass state: nothing to fade from
    const double step10 = 1.0 / p->fade10;
    for (int i = 0; i < frames; ++i) {
        control(p);
        if (p->bands_pending && p->xfade == 0) if (const Built *c = p->box.current()) adopt_bands(p, *c, false);
        const double x0l = buf[2 * i], x0r = buf[2 * i + 1];
        double l = x0l, r = x0r;
        if (p->pre_left > 0) { if (--p->pre_left == 0) p->pre = p->pre_target; else p->pre += p->pre_step; }
        l *= p->pre; r *= p->pre;
        if (p->n[0] + p->n[1] + p->n[2] + p->n[3] > 0 || p->xfade > 0) {
            if (p->glide > 0) {
                const bool last = --p->glide == 0;
                for (int g = 0; g < 4; ++g)
                    for (int k = 0; k < p->n[g]; ++k)
                        if (last) p->cur[g][k] = p->target[g][k];
                        else for (int c = 0; c < 5; ++c) p->cur[g][k].c[c] += p->step[g][k].c[c];
            }
            auto apply = [](Sec (*sec)[kMaxBands], double (*zz)[kMaxBands][2], const int *n, double &a, double &bb) {
                for (int k = 0; k < n[0]; ++k) a = biq(sec[0][k].c, zz[0][k], a);
                for (int k = 0; k < n[1]; ++k) bb = biq(sec[1][k].c, zz[1][k], bb);
                if (n[2] + n[3] > 0) {
                    double m = (a + bb) * 0.5, s = (a - bb) * 0.5;
                    for (int k = 0; k < n[2]; ++k) m = biq(sec[2][k].c, zz[2][k], m);
                    for (int k = 0; k < n[3]; ++k) s = biq(sec[3][k].c, zz[3][k], s);
                    a = m + s; bb = m - s;
                }
            };
            if (p->xfade > 0) {
                double ol = l, orr = r;
                apply(p->old, p->oz, p->old_n, ol, orr);
                apply(p->cur, p->z, p->n, l, r);
                const double m = double(p->xfade--) / p->ramp;
                l = l * (1 - m) + ol * m; r = r * (1 - m) + orr * m;
            } else apply(p->cur, p->z, p->n, l, r);
        }
        p->ry[2 * size_t(p->w)] = l; p->ry[2 * size_t(p->w) + 1] = r;
        p->rx[2 * size_t(p->w)] = x0l; p->rx[2 * size_t(p->w) + 1] = x0r;
        if (++p->w == p->cap) p->w = 0;
        double ol, orr;
        ring_read(p, p->ry, p->d, ol, orr);
        if (p->conv.k) {   // the convolver's input is the same signal, delayed so its output lines up with the dry one
            double wl, wr;
            if (p->conv_lag > 0) {   // catching up: one or two older inputs first (two while the silence would end before)
                const int extra = p->mute == 2 && p->conv_lag > std::max<int64_t>(1, p->d - p->d_old - p->hold) ? 2 : 1;
                for (int x = 0; x < extra && p->conv_lag > 0; ++x) { ring_read(p, p->ry, p->conv_e + p->conv_lag, wl, wr); p->conv.process(wl, wr); --p->conv_lag; }
            }
            ring_read(p, p->ry, p->conv_e + p->conv_lag, wl, wr);
            p->conv.process(wl, wr);
            if (p->wet_gain_left > 0) { if (--p->wet_gain_left == 0) p->wet_gain = p->wet_gain_target; else p->wet_gain += p->wet_gain_step; }
            if (p->wet > 0) { const double g = p->wet * p->wet_gain; ol = ol * (1 - p->wet) + wl * g; orr = orr * (1 - p->wet) + wr * g; }
        }
        if (p->comp.running) p->comp.process(ol, orr);
        p->byp = byp ? std::min(1.0, p->byp + step10) : std::max(0.0, p->byp - step10);
        if (p->byp > 0) {   // hold-to-compare: the stage's input at the same delay
            double xl, xr;
            ring_read(p, p->rx, p->d, xl, xr);
            ol = ol * (1 - p->byp) + xl * p->byp; orr = orr * (1 - p->byp) + xr * p->byp;
        }
        if (p->mute) { ol *= p->mute_g; orr *= p->mute_g; }
        buf[2 * i] = ol; buf[2 * i + 1] = orr;
        ++p->clock;
    }
    publish(p);
}

int prodsp_latency(const prodsp *p) { return p ? p->latency.load(std::memory_order_relaxed) : 0; }
double prodsp_max_gain_db(const prodsp *p) { return p ? p->max_gain.load(std::memory_order_relaxed) : 0.0; }
int prodsp_active(const prodsp *p) { return p ? p->busy.load(std::memory_order_relaxed) : 0; }

}  // extern "C"
