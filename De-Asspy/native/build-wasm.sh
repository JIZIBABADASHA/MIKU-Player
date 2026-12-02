#!/bin/sh
# The WebAssembly build for Web Audio: miku/prodsp.wasm (needs clang with the wasm32-wasi target and its sysroot).
# Linux: clang, lld, libc++-dev-wasm32 and wasi-libc. macOS: Homebrew's llvm, lld, wasi-libc and wasi-runtimes, or the
# official wasi-sdk unpacked in ~/.local/opt/wasi-sdk (both found here by themselves; Apple's clang has no WebAssembly
# linker). WASM_CXX (or CXX) and WASI_SYSROOT override what is found.
set -e
cd "$(dirname "$0")/.."
# WASM_CXX: the WebAssembly compiler alone (e.g. wasi-sdk's clang++), so CXX can stay the native one
[ -n "${WASM_CXX:-}" ] && CXX="$WASM_CXX"
SYS=""
if [ -z "${CXX:-}" ] && command -v brew >/dev/null 2>&1; then
  B=$(brew --prefix)
  [ -x "$B/opt/llvm/bin/clang++" ] && CXX="$B/opt/llvm/bin/clang++" && PATH="$B/opt/lld/bin:$B/opt/llvm/bin:$PATH"
  [ -z "${WASI_SYSROOT:-}" ] && [ -d "$B/share/wasi-sysroot" ] && WASI_SYSROOT="$B/share/wasi-sysroot"
fi
# wasi-sdk (no Homebrew needed)
W="${WASI_SDK:-$HOME/.local/opt/wasi-sdk}"
if [ -z "${CXX:-}" ] && [ -x "$W/bin/clang++" ]; then
  CXX="$W/bin/clang++"
  [ -z "${WASI_SYSROOT:-}" ] && WASI_SYSROOT="$W/share/wasi-sysroot"
fi
[ -n "${WASI_SYSROOT:-}" ] && SYS="--sysroot=$WASI_SYSROOT"
# the target's name: wasm32-wasip1 where the sysroot has it (newer toolchains; wasm32-wasi is its old, deprecated name)
T=wasm32-wasi
[ -n "${WASI_SYSROOT:-}" ] && [ -d "$WASI_SYSROOT/lib/wasm32-wasip1" ] && T=wasm32-wasip1
E=""
for f in abi create destroy configure bypass input_gain process reset latency max_gain_db active kernel_build kernel_free prepare alloc free; do
  E="$E -Wl,--export=prodsp_$f"
done
${CXX:-clang++} --target=$T $SYS -O2 -std=c++17 -fno-exceptions -mexec-model=reactor -mbulk-memory \
  -Wl,--gc-sections -Wl,--strip-all $E native/prodsp.cpp native/prodsp_wasm.cpp -o "${1:-miku/prodsp.wasm}"
