// The virtual speakers keep the measured head's cues (REGRESSION AU-26): for each built-in head, at +-30 degrees
// without a room, the interaural time and level differences at the ears are the head's own, a mono signal keeps
// its tone, and a bass panned to one side keeps its level.
// The room (REGRESSION AU-30): it grows from nothing with "amount" (no jump as soon as it is above 0), and on the
// shipped settings a sustained centred tone stays within a few dB of the speakers alone (no deep comb), at the same
// loudness.
//   g++ -O2 -std=c++17 -I De-Asspy/native De-Asspy/tools/space-check.cpp -o /tmp/space-check && /tmp/space-check De-Asspy/data/hrtf
#include "prodsp_space.h"
#include <cstdio>
#include <fstream>
#include <iterator>
using namespace pro;

static int fails = 0;
static void check(bool ok, const char *what, double got, double want) {
    std::printf("%s %-58s %+.2f (want %+.2f)\n", ok ? "ok  " : "FAIL", what, got, want);
    if (!ok) ++fails;
}
// the level (dB) of h around f, a third of an octave
static double level(const std::vector<double> &h, double f, double rate) {
    const int n = space::fftSize(std::max<size_t>(h.size(), 4096) * 2);
    auto m = space::magnitude(h, n);
    double acc = 0; int cnt = 0;
    for (int i = int(f / 1.12 * n / rate); i <= int(f * 1.12 * n / rate); ++i) { acc += m[size_t(i)] * m[size_t(i)]; ++cnt; }
    return 10 * std::log10(acc / std::max(cnt, 1) + 1e-30);
}

// the steady level (dB) of a sine of f through h
static double tone(const std::vector<double> &h, double f, double rate) {
    double re = 0, im = 0;
    for (size_t i = 0; i < h.size(); ++i) { const double w = 2 * M_PI * f * double(i) / rate; re += h[i] * std::cos(w); im += h[i] * std::sin(w); }
    return 20 * std::log10(std::hypot(re, im) + 1e-30);
}
// a centred sound at both ears against the speakers alone, 200 Hz - 6 kHz in 1/24 octaves: the worst difference,
// and the loudness of pink noise (dB)
static void room_vs_dry(const SpaceIrs &o, const SpaceIrs &o0, double rate, double &worst, double &loud) {
    worst = 0; double pw = 0, p0 = 0;
    for (int e = 0; e < 2; ++e) {
        std::vector<double> c(o.ll.size()), c0(o0.ll.size());
        for (size_t i = 0; i < c.size(); ++i) c[i] = e ? o.lr[i] + o.rr[i] : o.ll[i] + o.rl[i];
        for (size_t i = 0; i < c0.size(); ++i) c0[i] = e ? o0.lr[i] + o0.rr[i] : o0.ll[i] + o0.rl[i];
        for (double f = 200; f < 6000; f *= std::pow(2.0, 1 / 24.0)) {
            const double a = tone(c, f, rate), z = tone(c0, f, rate);
            worst = std::max(worst, std::abs(a - z)); pw += std::pow(10, a / 10); p0 += std::pow(10, z / 10);   // equal log bins: pink
        }
    }
    loud = 10 * std::log10(pw / p0);
}

int main(int argc, char **argv) {
    const std::string dir = argc > 1 ? argv[1] : "De-Asspy/data/hrtf";
    for (const char *id : {"sadie-d1", "sadie-d2", "mit-kemar"}) {
        std::ifstream in(dir + "/" + id + ".dahrtf", std::ios::binary);
        std::vector<uint8_t> b((std::istreambuf_iterator<char>(in)), {});
        HrtfSet s; std::string err;
        if (!parseHrtf(b.data(), b.size(), s, err)) { std::printf("FAIL %s: %s\n", id, err.c_str()); ++fails; continue; }
        const double rate = 48000;
        // the measured head at +-30 degrees
        int d30 = 0; double best = 1e9;
        for (int d = 0; d < s.n(); ++d) { const double e = std::abs(s.az[size_t(d)] - 30) + 10 * std::abs(s.el[size_t(d)]); if (e < best) { best = e; d30 = d; } }
        const double itd0 = space::bandLag(s.h(d30, 0), s.h(d30, 1), s.taps, s.rate) / s.rate * 1000;   // ms, the right ear later
        std::vector<double> hl(s.h(d30, 0), s.h(d30, 0) + s.taps), hr(s.h(d30, 1), s.h(d30, 1) + s.taps);
        const double ild0 = level(hl, 1000, s.rate) - level(hr, 1000, s.rate);
        // the speakers alone, the centre's tone kept
        auto P = space::prepare(s, rate);
        SpaceParams sp; sp.amount = 0; sp.timbre = 0;
        auto o = synthesize(*P, sp);
        std::printf("== %s\n", id);
        const double itd = space::bandLag(o.ll.data(), o.lr.data(), int(o.ll.size()), rate) / rate * 1000;
        check(std::abs(itd - itd0) <= 0.05, "L speaker: time difference between the ears (ms)", itd, itd0);
        const double ild = level(o.ll, 1000, rate) - level(o.lr, 1000, rate);
        check(std::abs(ild - ild0) <= 1.5, "L speaker: level difference at 1 kHz (dB)", ild, ild0);
        std::vector<double> mono(o.ll.size());
        for (size_t i = 0; i < mono.size(); ++i) mono[i] = o.ll[i] + o.rl[i];
        const double ref = level(mono, 1000, rate);
        double worst = 0;
        for (double f : {63.0, 125.0, 250.0, 500.0, 2000.0, 4000.0, 6000.0}) worst = std::max(worst, std::abs(level(mono, f, rate) - ref));
        check(worst <= 1.5, "mono: the tone 63 Hz - 6 kHz, worst band against 1 kHz (dB)", worst, 0);
        const double bassStep = level(o.ll, 63, rate) - level(o.ll, 250, rate);
        check(std::abs(bassStep) <= 2.5, "L speaker, its own ear: 63 Hz against 250 Hz (dB)", bassStep, 0);
        // the room: from nothing, then the shipped settings (De-Asspy/web/prodsp.js SPACE_PRESETS), at the usual rates
        struct Preset { const char *name; double angle, room, amount, most; };
        for (const double r : {44100.0, 48000.0, 96000.0}) {
        const auto Pr = r == rate ? P : space::prepare(s, r);
        for (const Preset &pr : {Preset{"a touch (amount .001)", 30, 0.2, 0.001, 0.05}, Preset{"Natural", 30, 0.2, 0.3, 4.0},
                                 Preset{"Near-field", 30, 0, 0.12, 3.0}, Preset{"Living room", 30, 0.5, 0.45, 7.0},
                                 Preset{"Spacious", 40, 0.8, 0.55, 7.5}}) {
            SpaceParams a; a.angle = pr.angle; a.room = pr.room; a.amount = 0;
            const auto dry = synthesize(*Pr, a);
            a.amount = pr.amount;
            const auto wet = synthesize(*Pr, a);
            double worst = 0, loud = 0;
            room_vs_dry(wet, dry, r, worst, loud);
            char what[96];
            std::snprintf(what, sizeof what, "%s %g kHz: centred tone vs the speakers alone, worst (dB)", pr.name, r / 1000);
            check(worst <= pr.most, what, worst, pr.most);
            std::snprintf(what, sizeof what, "%s %g kHz: pink-noise loudness vs the speakers alone (dB)", pr.name, r / 1000);
            check(std::abs(loud) <= 0.5, what, loud, 0);
        }
        }
    }
    std::printf(fails ? "FAIL (%d)\n" : "PASS\n", fails);
    return fails ? 1 : 0;
}
