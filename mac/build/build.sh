#!/bin/bash
# 在 Mac（或 Linux）上重新打包 MIKU：下載 Electron、FFmpeg 與 fpcalc，產生 dist/MIKU-<版本>-mac.pkg
set -euo pipefail
cd "$(dirname "$0")"
ELECTRON=v44.5.1
DL=./downloads
mkdir -p "$DL"
for a in arm64 x64; do
  f="$DL/electron-$ELECTRON-darwin-$a.zip"
  [ -f "$f" ] || curl -fL -o "$f" "https://github.com/electron/electron/releases/download/$ELECTRON/electron-$ELECTRON-darwin-$a.zip"
  for t in ffmpeg ffprobe; do
    g="$DL/$t-darwin-$a.gz"
    [ -f "$g" ] || curl -fL -o "$g" "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/$t-darwin-$a.gz"
  done
done
# Chromaprint fpcalc (macOS universal) for the tag editor's 聲紋辨識
FP="$DL/chromaprint-fpcalc-1.5.1-macos-universal.tar.gz"
[ -f "$FP" ] || curl -fL -o "$FP" "https://github.com/acoustid/chromaprint/releases/download/v1.5.1/chromaprint-fpcalc-1.5.1-macos-universal.tar.gz"
echo "d4d8faff4b5f7c558d9be053da47804f9501eaa6c2f87906a9f040f38d61c860  $FP" | shasum -a 256 -c - >/dev/null 2>&1 || echo "d4d8faff4b5f7c558d9be053da47804f9501eaa6c2f87906a9f040f38d61c860  $FP" | sha256sum -c -
tar xzf "$FP" -C "$DL"
EXTRA=(--fpcalc "$DL/chromaprint-fpcalc-1.5.1-macos-universal/fpcalc")
if [ "$(uname)" = "Darwin" ]; then
  bash ../native/build.sh
elif [ ! -f native/miku-audio-arm64 ] || [ ! -f native/miku-audio-x64 ] || [ ! -f native/miku-nowplaying-arm64 ] || [ ! -f native/miku-nowplaying-x64 ]; then
  echo "原生 Core Audio 元件需要在 Mac 編譯；請先提供 build/native/miku-{audio,nowplaying}-{arm64,x64}。" >&2
  exit 1
fi
if [ "$(uname)" != "Darwin" ]; then
  # Linux 需要 rcodesign（ad-hoc 簽章）與 bomutils 的 mkbom
  command -v rcodesign >/dev/null && EXTRA+=(--rcodesign "$(command -v rcodesign)")
  command -v mkbom >/dev/null && EXTRA+=(--mkbom "$(command -v mkbom)")
fi
# Extension modules (MIKU.Extensibility/README.md), found as on Windows: every module checked out under
# ../../Extensions/<Name>/ (git submodule update --init) that packs itself for the Mac with miku/pack-mac.sh, which
# writes ext/<arm64|x64>/<module>/ (extension.js, web/, bin/). Windows builds the same checkout from
# src/<Project>/<Project>.Extension.csproj. A module that fails to pack is left out; without any, MIKU is built as before.
# MIKU_NO_EXT=1 makes MIKU alone, as the Release installer: the modules ship as their own zips.
rm -rf ext
# De-Asspy (../../De-Asspy, the advanced DSP) is part of MIKU: packed into every installer, MIKU_NO_EXT=1 too; MIKU loads
# it only while 設定 → 進階 DSP is on (main/extensions.js)
if [ "$(uname)" = "Darwin" ]; then
  echo "Packing De-Asspy…"
  t=$(mktemp -d)
  if bash ../../De-Asspy/miku/pack-mac.sh "$t"; then mkdir -p ext && cp -R "$t"/. ext/
  elif [ "${MIKU_ALLOW_NO_PRODSP:-}" = 1 ]; then echo "⚠️  De-Asspy did not pack (see the messages above); this installer is made without the advanced DSP (MIKU_ALLOW_NO_PRODSP=1)." >&2
  else
    # an installer without it would drop 設定 → 進階 DSP for everyone who installs it: stop instead
    echo "❌  De-Asspy did not pack (see the messages above). Fix that, or build without the advanced DSP on purpose with MIKU_ALLOW_NO_PRODSP=1." >&2
    rm -rf "$t"; exit 1
  fi
  rm -rf "$t"
else
  echo "De-Asspy is built on a Mac (De-Asspy/miku/pack-mac.sh); this installer is made without the advanced DSP." >&2
fi
for m in ../../Extensions/*/; do
  [ "${MIKU_NO_EXT:-}" = 1 ] && { echo "MIKU_NO_EXT=1: this installer is made without extension modules."; break; }
  p="${m}miku/pack-mac.sh"
  [ -f "$p" ] || continue
  if [ "$(uname)" != "Darwin" ]; then
    echo "$(basename "$m"): the module is built on a Mac (miku/pack-mac.sh); this installer is made without it." >&2
    continue
  fi
  echo "Packing the $(basename "$m") module…"
  t=$(mktemp -d)   # merged into ext/ only when the whole module packed
  if bash "$p" "$t"; then mkdir -p ext && cp -R "$t"/. ext/
  else echo "⚠️  $(basename "$m") did not pack (see the messages above); this installer is made without it." >&2; fi
  rm -rf "$t"
done
for a in arm64 x64; do [ -d "ext/$a" ] || continue; EXTRA+=(--ext-dir ext); break; done
python3 make_pkg.py --electron-dir "$DL" --ffmpeg-dir "$DL" --out ../dist "${EXTRA[@]}"
echo "完成：$(ls ../dist/*.pkg)"
