#!/bin/bash
# Packs the module for MIKU on macOS (mac/build/build.sh and the Extensions workflow run it):
#   <out>/<arm64|x64>/prodsp/   extension.js, prodsp-wasm.js, prodsp-worker.js, web/, hrtf/, libprodsp.dylib for that
#                               architecture, and prodsp.wasm (the same for both) for the Web Audio output
# usage: pack-mac.sh <out> [arch ...]   (arm64 x86_64 when none is given)
# Needs CMake and Xcode's command line tools. prodsp.wasm also needs clang for wasm32-wasi (native/build-wasm.sh): without
# it the module is packed without it, and MIKU's Web Audio output plays without the stage (the native output has it).
set -euo pipefail
out=${1:?usage: pack-mac.sh <out> [arch ...]}; shift
archs=("$@"); [ ${#archs[@]} -gt 0 ] || archs=(arm64 x86_64)
here=$(cd "$(dirname "$0")/.." && pwd)
# CMake: on PATH, else the usual places (CMake.app, Homebrew, the one Daphne's build downloads into the repo's .tools)
if ! command -v cmake >/dev/null 2>&1; then
  for c in /Applications/CMake.app/Contents/bin /opt/homebrew/bin /usr/local/bin "$here"/../Extensions/Daphne/.tools/cmake-*/CMake.app/Contents/bin "$here"/../.tools/cmake-*/CMake.app/Contents/bin; do
    if [ -x "$c/cmake" ]; then PATH="$c:$PATH"; break; fi
  done
fi
command -v cmake >/dev/null 2>&1 || { echo "prodsp: CMake not found (brew install cmake, or CMake.app in /Applications)" >&2; exit 1; }
b=$(mktemp -d); trap 'rm -rf "$b"' EXIT
wasm=""
if bash "$here/native/build-wasm.sh" "$b/prodsp.wasm" >"$b/wasm.log" 2>&1; then wasm="$b/prodsp.wasm"
else echo "prodsp: prodsp.wasm not built (needs clang for wasm32-wasi, e.g. brew install llvm lld wasi-libc wasi-runtimes); packed without it:" >&2; sed 's/^/  /' "$b/wasm.log" >&2; fi
for a in "${archs[@]}"; do
  d=$a; [ "$a" = x86_64 ] && d=x64
  # (CXX / CC may name the WebAssembly compiler for build-wasm.sh: the native library is made with Xcode's)
  env -u CXX -u CC cmake -S "$here/native" -B "$b/$a" -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES="$a" -DCMAKE_OSX_DEPLOYMENT_TARGET=11.0 >"$b/cmake-$a.log" 2>&1 ||
    { cat "$b/cmake-$a.log" >&2; exit 1; }
  env -u CXX -u CC cmake --build "$b/$a" --config Release >>"$b/cmake-$a.log" 2>&1 || { cat "$b/cmake-$a.log" >&2; exit 1; }
  lib=$(find "$b/$a" -name libprodsp.dylib -type f | head -1)
  [ -n "$lib" ] || { echo "prodsp: libprodsp.dylib not built for $a" >&2; exit 1; }
  t="$out/$d/prodsp"; rm -rf "$t"; mkdir -p "$t"
  cp "$here/miku/extension.js" "$here/miku/prodsp-wasm.js" "$here/miku/prodsp-worker.js" "$lib" "$t/"
  [ -n "$wasm" ] && cp "$wasm" "$t/"
  cp -R "$here/web" "$t/web"
  mkdir -p "$t/hrtf" && cp "$here"/data/hrtf/* "$t/hrtf/"   # the built-in heads (virtual speakers) and their licences
  codesign --force -s - "$t/libprodsp.dylib" 2>/dev/null || true   # ad hoc, as every arm64 library must be
  echo "prodsp: packed $t"
done
