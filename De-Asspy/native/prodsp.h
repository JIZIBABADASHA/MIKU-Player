/* De-Asspy: one engine for every MIKU core (Windows, Mac native, Daphne), as a C ABI.
 *
 * Where it runs (the same in every core): after MIKU's EQ, crossfeed, channel matrix (width / mono /
 * swap / balance / polarity) and channel delay, before the volume and the limiter. It holds:
 *   - EQ bands on one channel (L, R) or on mid / side
 *   - the linear-phase EQ (the host hands it MIKU's both-channel bands and loudness instead of running them)
 *   - convolution with an impulse response (.wav)
 *   - a three-band compressor
 *   - virtual speakers for headphones (a measured head, a small room), as a true-stereo kernel
 *
 * Threads:
 *   prodsp_create / destroy / configure / bypass: one control thread. configure() reads files and designs
 *     everything there, buffers included, and hands it over without blocking the audio thread.
 *   Web Audio runs both on the worklet's thread: there configure() takes a kernel built in a worker
 *     (prodsp_kernel_build, prodsp_config.kernel_blob) and is short; prodsp_prepare spreads the buffers' making.
 *   prodsp_process / reset: the audio thread. Never allocates, locks or frees. A reset clears ~4 MB at 192 kHz (0.1-0.2 ms).
 *   prodsp_latency / max_gain_db / active: any thread.
 *
 * Delay: the output is the input `prodsp_latency()` frames later, the same for the dry and the wet signal, so a
 * switch never mixes two delays:
 *   - from the start of every stream the delay is 512 frames (the convolver's 256-frame block and room for the
 *     offset of an IR resampled up to 8x), whatever is on: an impulse response switches on and off in place;
 *   - every kernel is padded to the delay of its kind (with or without the linear-phase EQ), so a change between
 *     two of a kind (another IR, an EQ band in linear phase) crossfades in place, keeping the history;
 *   - the linear-phase EQ needs half its FIR more: the delay grows once, through an explicit muted transition
 *     (5 ms out, silence exactly as long as the growth, 5 ms in: the content resumes where it stopped, and the
 *     reported delay rises during the silence so a clock that subtracts it stands still). While muted the
 *     convolver is fed the FIR's history from the stage's own buffer, so it is settled when sound returns;
 *   - a change taken back during the fade-out fades back in; the delay never shrinks without prodsp_reset() (a
 *     seek, a new stream), after which `latency` frames of silence follow.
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

enum { PRODSP_PK = 0, PRODSP_LSC = 1, PRODSP_HSC = 2, PRODSP_LP = 3, PRODSP_HP = 4,
       /* added in ABI 1 (per-channel bands only): a notch, a band-pass (its gain the level at the centre), a tilt around
        * freq (gain: high minus low), and Butterworth low / high pass of any slope (q: the slope in dB / octave, 6 .. 96) */
       PRODSP_NOTCH = 5, PRODSP_BP = 6, PRODSP_TILT = 7, PRODSP_LPN = 8, PRODSP_HPN = 9 };
enum { PRODSP_L = 0, PRODSP_R = 1, PRODSP_M = 2, PRODSP_S = 3, PRODSP_LR = 4 /* both left and right */ };

typedef struct prodsp_band {
    int type;          /* PRODSP_PK .. PRODSP_HPN (MIKU's RBJ designs; the shelves take Q) */
    int ch;            /* PRODSP_L .. PRODSP_LR; ignored for the linear-phase bands */
    double freq, gain_db, q;
} prodsp_band;

typedef struct prodsp_config {
    int size;                       /* sizeof(prodsp_config) */
    int n_bands;                    /* bands on one channel or mid / side (at most 64 sections per channel; a steep pass
                                     * filter takes one per 12 dB / octave) */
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
    /* added in the same ABI: a kernel made by prodsp_kernel_build (in a Web Audio worker), used when kernel_id > 0
     * instead of linear / ir_*: kernel_id names it (the same id again keeps it; minus the id keeps it unused, for
     * settings that turned it off); kernel_blob hands it over once (configure owns it from then on and frees it, used
     * or not; null when the id is the kept one) */
    const double *kernel_blob;
    int kernel_bytes;
    double kernel_id;
    /* added in the same ABI: the virtual speakers (headphones heard as two loudspeakers in front, in a small room;
     * prodsp_space.h). The head: an HRTF set as a .dahrtf file (hrtf_path, UTF-8) or its bytes (hrtf_data /
     * hrtf_bytes, used when hrtf_bytes > 0: Web Audio). Part of the kernel (a true-stereo one: each input to both ears) */
    int space;                      /* on */
    int space_timbre;               /* 0: the centre keeps the original tone; 1: real loudspeakers' tone */
    const char *hrtf_path;
    const unsigned char *hrtf_data;
    int hrtf_bytes;
    double space_angle;             /* each speaker's angle from the front, degrees: 10 .. 60 */
    double space_room;              /* room size 0 .. 1 */
    double space_amount;            /* how much room: 0 (the speakers alone) .. 1 */
    double space_head;              /* head size 0.8 .. 1.2 (the interaural time difference) */
} prodsp_config;

typedef struct prodsp prodsp;

PRODSP_API int prodsp_abi(void);
/* rate: the stream's rate; max_frames: the largest process() call */
PRODSP_API prodsp *prodsp_create(double rate, int max_frames);
PRODSP_API void prodsp_destroy(prodsp *p);
/* 0 on success; otherwise -1 and a reason in err (the IR could not be read: the rest still applies) */
PRODSP_API int prodsp_configure(prodsp *p, const prodsp_config *c, char *err, int err_len);
/* Web Audio: the expensive part of configure() (the linear-phase design, the IR's resampling and transforms,
 * ~1 s in WebAssembly) in another instance, in a worker: returns the kernel for the bands in c->linear and the IR in
 * c->ir_* at the stream's rate as one block of *bytes (null: no kernel needed, or the IR did not load: err), for
 * prodsp_config.kernel_blob. Any thread; no prodsp needed. Free a block not handed over with prodsp_kernel_free. */
PRODSP_API double *prodsp_kernel_build(double rate, const prodsp_config *c, int *bytes, char *err, int err_len);
PRODSP_API void prodsp_kernel_free(double *blob);
/* Web Audio: makes one piece (at most ~2 MB) of the convolver's buffers, which the first kernel needs; 1 while there is
 * more. On the control thread, before the first configure() with a kernel, so that configure() stays short there
 * (otherwise configure() makes them at once). */
PRODSP_API int prodsp_prepare(prodsp *p);
/* on: hold-to-compare: the aligned dry signal only (the delay stays, so nothing jumps) */
PRODSP_API void prodsp_bypass(prodsp *p, int on);
/* the gain a host applied before this stage (a core whose volume comes first, as Daphne): the compressor's detector
 * divides it out, so it never follows the volume. MIKU's own cores apply the volume after the stage: they leave it at 1 */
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
