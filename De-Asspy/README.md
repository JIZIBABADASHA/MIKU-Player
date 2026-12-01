# De-Asspy

An extension for MIKU: EQ bands on L, R, mid or side, MIKU's EQ as a linear-phase FIR, impulse-response convolution,
a three-band compressor and virtual speakers for headphones. It is part of MIKU: it lives in the MIKU repository at `De-Asspy/` and is built and shipped with MIKU, and loaded only while 設定 → 音訊 → 進階 DSP is on.

## Layout

```
native/        the shared engine (C++17) behind a versioned C ABI (prodsp.h): every playback core runs the same code
  CMakeLists.txt   prodsp.dll / libprodsp.dylib
  prodsp_space.h   the virtual speakers (an HRTF set, a small room) as a true-stereo kernel
  prodsp_wasm.cpp  the WebAssembly build (Web Audio); build-wasm.sh makes it
data/hrtf/     the built-in heads (.dahrtf; sources and licences in its README)
tools/         make-hrtf.py: a SOFA file -> .dahrtf
src/ProDsp/    the Windows extension assembly (IMikuExtension + IDspStageProvider, P/Invoke into prodsp.dll)
miku/          the macOS module (extension.js), the WebAssembly wrapper (prodsp-wasm.js) and its kernel worker
               (prodsp-worker.js)
web/           the extension's page (manifest.json; added with MIKU's DSP panel hooks); prodsp-hrtf.js converts an
               imported SOFA file (vendor/hdf5.js: jsfive, loaded only then)
```

## Where it runs, and its delay

After MIKU's EQ, crossfeed, channel matrix and channel delay, before the volume and the limiter, in every core.
From the start of every stream the output is 512 frames late, so an impulse response switches on and off in place.
When the linear-phase EQ needs a longer delay it grows through one explicit muted transition, exactly as long as the
growth, and playback resumes where it stopped. The delay only shrinks at a seek or a new stream. See `native/prodsp.h`.

## Building

- Windows: `dotnet msbuild -t:MikuDeploy` (MIKU runs it), with MSVC and CMake (on PATH, or Visual Studio's own, found with vswhere)
- macOS: `miku/pack-mac.sh <out>` (MIKU's mac/build/build.sh runs it) writes `<out>/<arm64|x64>/prodsp/`: the module,
  its page, `libprodsp.dylib` and `prodsp.wasm`
- WebAssembly: `native/build-wasm.sh` (clang with the wasm32-wasi target; on a Mac, Homebrew's
  `llvm lld wasi-libc wasi-runtimes`) makes `miku/prodsp.wasm`. Without it the module still packs, and MIKU's Web Audio
  output plays without the stage

## Web Audio

An AudioWorklet runs `miku/prodsp-wasm.js` (`ProDspWasm`). Building a kernel (the linear-phase EQ, a long impulse
response) takes about a second in WebAssembly, so it never happens in the worklet: `miku/prodsp-worker.js` builds it
in a worker (`ProDspBuilder`), and the worklet takes the result in over the following audio callbacks, 64 KB at a
time, then switches to it the same way as the native cores. Measured at 192 kHz / 128 frames with a 262,144-tap IR,
the linear-phase EQ and 10 bands: no audio callback above 0.39 ms (the budget is 0.667 ms).

MIKU's engine page hands the worker an impulse response as the file's bytes; the worker reads it with `decodeWav`, the
same reader as the native engine (prodsp_math.h), so the engine resamples it itself and every core hears the same IR.

## Virtual speakers

Headphones heard as two loudspeakers in front (each at 10-60 degrees) in a small, well-damped room, through a measured
head: the direct sound and each early reflection (image sources of a shoebox, duller with each bounce) come from their
own directions through the head's responses (minimum phase, the interaural delay from the ears' cross-correlation,
scaled by the head size); a short tail with frequency-dependent decay and a diffuse field's interaural coherence follows.
The direct sound stays the loudest part. Below ~150 Hz each channel goes to its own ear as it was (a Linkwitz-Riley
crossover). Timbre: by default the centre (what both channels share) is equalized flat, and the sides gently too, so
the tone and loudness of a mono signal do not change; "real speakers" keeps the tone of loudspeakers in the room
(the head's diffuse-field response taken out). The four responses go to the convolver as one true-stereo kernel, after
the per-channel part (the linear-phase EQ, an IR), at the same 512-frame delay, so turning it on or off crossfades.

Heads: the built-in sets (`data/hrtf`), or a SOFA file the page imports (SimpleFreeFieldHRIR only: Data.IR M x 2 x N,
spherical SourcePosition in degrees). 「幫我挑」 compares the heads two at a time on what is playing (candidates are
previewed, never saved, A and B shuffled) and applies the one picked.
