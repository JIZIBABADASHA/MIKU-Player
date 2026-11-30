/* MIKU 專業 DSP: one engine for every MIKU core (Windows, Mac native, Daphne), as a C ABI.
 *
 * Where it runs (the same in every core): after MIKU's EQ, crossfeed, channel matrix (width / mono /
 * swap / balance / polarity) and channel delay, before the volume and the limiter. It holds:
 *   - EQ bands on one channel (L, R) or on mid / side
 *   - the linear-phase EQ (the host hands it MIKU's both-channel bands and loudness instead of running them)
 *   - convolution with an impulse response (.wav)
 *   - a three-band compressor
 *
 * Threads:
 *   prodsp_create / destroy / configure / bypass: one control thread. configure() reads files and designs
 *     everything there, buffers included, and hands it over without blocking the audio thread.
 *   prodsp_process / reset: the audio thread. Never allocates, locks or frees. A reset clears ~2 MB (0.1 ms).
 *   prodsp_latency / max_gain_db / active: any thread.
 *
 * Delay: the output is the input `prodsp_latency()` frames later, the same for the dry and the wet signal, so a
 * switch never mixes two delays:
 *   - from the start of every stream the delay is 400 frames (the convolver's 256-frame block and room for an IR's
 *     resampling offset), whatever is on: an impulse response switches on and off in place, aligned;
 *   - the linear-phase EQ needs half its FIR more: the delay grows once, through an explicit muted transition
 *     (5 ms out, silence while the new delay fills, 5 ms in; the content resumes where it stopped, the reported
 *     delay rises during the silence so a clock that subtracts it stands still);
 *   - the delay only shrinks at prodsp_reset() (a seek, a new stream): `latency` frames of silence follow.
 * A kernel change takes effect when the changes made before this stage at the same moment reach the output.
 * The convolver is partitioned non-uniformly (256 / 2048 / 16384) and spreads the large blocks' work over the
 * frames that follow, so the cost per process() call stays even with 262,144-tap responses and 128-frame calls.
 * The largest-gain estimate (prodsp_max_gain_db, auto_preamp) is a frequency sweep: the host's final limiter still
 * guards the samples.
 *
 * Versioning: prodsp_abi() returns PRODSP_ABI; a host refuses another major. prodsp_config starts with its
 * size, so fields can be added at the end. */
#ifndef MIKU_PRODSP_H
#define MIKU_PRODSP_H

#ifdef __cplusplus
extern "C" {
#endif

#if defined(_WIN32)
#define PRODSP_API __declspec(dllexport)
#else
#define PRODSP_API __attribute__((visibility("default")))
#endif

#define PRODSP_ABI 1

enum { PRODSP_PK = 0, PRODSP_LSC = 1, PRODSP_HSC = 2, PRODSP_LP = 3, PRODSP_HP = 4 };
enum { PRODSP_L = 0, PRODSP_R = 1, PRODSP_M = 2, PRODSP_S = 3 };

typedef struct prodsp_band {
    int type;          /* PRODSP_PK .. PRODSP_HP (MIKU's RBJ designs; the shelves take Q) */
    int ch;            /* PRODSP_L .. PRODSP_S; ignored for the linear-phase bands */
    double freq, gain_db, q;
} prodsp_band;

typedef struct prodsp_config {
    int size;                       /* sizeof(prodsp_config) */
    int n_bands;                    /* bands on one channel or mid / side (at most 32 per channel) */
    const prodsp_band *bands;
    int n_linear;                   /* both-channel bands as the linear-phase FIR (0: none) */
    const prodsp_band *linear;
    const char *ir_path;            /* UTF-8; null or "": none */
    double ir_gain_db;              /* -24 .. 12 */
    int comp;                       /* three-band compressor on */
    double comp_lo, comp_hi, comp_attack_ms, comp_release_ms;
    double comp_thr_db[3], comp_ratio[3], comp_makeup_db[3];
    int auto_preamp;                /* take the stage's largest boost off before it */
    /* added in the same ABI (a host with an older prodsp_config sets a smaller size): the IR as samples instead of a
     * file (Web Audio decodes it itself); used when ir_frames > 0 */
    const float *ir_samples;        /* interleaved */
    int ir_frames, ir_channels;
    double ir_rate;
} prodsp_config;

typedef struct prodsp prodsp;

PRODSP_API int prodsp_abi(void);
/* rate: the stream's rate; max_frames: the largest process() call */
PRODSP_API prodsp *prodsp_create(double rate, int max_frames);
PRODSP_API void prodsp_destroy(prodsp *p);
/* 0 on success; otherwise -1 and a reason in err (the IR could not be read: the rest still applies) */
PRODSP_API int prodsp_configure(prodsp *p, const prodsp_config *c, char *err, int err_len);
/* on: hold-to-compare: the aligned dry signal only (the delay stays, so nothing jumps) */
PRODSP_API void prodsp_bypass(prodsp *p, int on);
/* the level the host applied before this stage (its volume): the compressor's detector divides it out */
PRODSP_API void prodsp_input_gain(prodsp *p, double gain);
/* stereo interleaved, in place */
PRODSP_API void prodsp_process(prodsp *p, double *buf, int frames);
PRODSP_API void prodsp_reset(prodsp *p);
/* the output's current delay in frames (see Delay) */
PRODSP_API int prodsp_latency(const prodsp *p);
/* the largest gain the stage can apply, in dB (for the host's clipping protection; 0 with auto_preamp) */
PRODSP_API double prodsp_max_gain_db(const prodsp *p);
/* nonzero while the stage changes samples beyond its delay (or is still fading); the host keeps calling
 * prodsp_process() regardless, so the delay holds */
PRODSP_API int prodsp_active(const prodsp *p);

#ifdef __cplusplus
}
#endif
#endif
