#!/usr/bin/env bash
# Regression check before pushing / installing. See docs/REGRESSION.md.
#   tools/regress.sh [old-ref]      old-ref defaults to origin/main
#   QUICK=1  guards + Mac sync only (seconds, no browser)
#   FULL=1   every scenario and the default sizes (slow; only when shared layout changed)
#   OUT=dir  where results go (default /tmp/miku-regress)
#   ENGINE=webkit|chromium  the browser for the sweep and the panel tests (default webkit, chromium when WebKit is missing)
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
OLD="${1:-origin/main}"; OUT="${OUT:-/tmp/miku-regress}"; SWEEP="$ROOT/windows/tools/ui-sweep"
fail=0; mkdir -p "$OUT"

echo "== 1. guards (tools/guards.txt)"
python3 - "$ROOT" <<'PY' || fail=1
import re, sys, os
root = sys.argv[1]; bad = 0
for ln in open(os.path.join(root, 'tools/guards.txt'), encoding='utf-8'):
    if not ln.strip() or ln.lstrip().startswith('#'): continue
    gid, f, rx = [p.strip() for p in ln.split('|', 2)]
    p = os.path.join(root, f)
    ok = os.path.exists(p) and re.search(rx, open(p, encoding='utf-8', errors='replace').read())
    if not ok: bad += 1; print(f'  FAIL {gid}: /{rx}/ not in {f}')
print('  all guards present' if not bad else f'  {bad} guard(s) missing')
sys.exit(1 if bad else 0)
PY

# An extension checked out at another commit than the one main records: a build from here
# would not match what the next clean build ships (FLOW-6).
drift="$(git submodule status 2>/dev/null | grep '^+' || true)"
if [ -n "$drift" ]; then echo "  FAIL submodule differs from the commit recorded in the index (git add it, or check out the recorded one):"; echo "$drift" | sed 's/^/    /'; fail=1; fi

echo "== 2. Mac UI copy in sync (sync_wwwroot.py)"
python3 mac/build/sync_wwwroot.py >"$OUT/sync.log" 2>&1 || { echo "  FAIL sync_wwwroot.py: see $OUT/sync.log"; fail=1; }
if ! git diff --quiet -- mac/app/wwwroot || [ -n "$(git ls-files --others --exclude-standard mac/app/wwwroot)" ]; then
  echo "  mac/app/wwwroot changed after sync: commit it with the Windows change (FLOW-2)"; git status --short mac/app/wwwroot | head; fail=1
else echo "  in sync"; fi

echo "== 2-integrity. queue, batch rename and CD cache (synthetic files only)"
for check in player rename cd; do
  if node "$ROOT/tools/integrity/$check.cjs" "$ROOT" >"$OUT/integrity-$check.log" 2>&1; then echo "  $check: pass"
  else echo "  FAIL $check: see $OUT/integrity-$check.log"; tail -12 "$OUT/integrity-$check.log"; fail=1; fi
done
DOTNET_="${MIKU_TEST_DOTNET:-$(command -v dotnet || true)}"
if [ -n "$DOTNET_" ]; then
  if MIKU_TEST_DOTNET="$DOTNET_" node "$ROOT/tools/integrity/csharp.cjs" "$ROOT" >"$OUT/integrity-csharp.log" 2>&1; then echo "  C#: pass"
  else echo "  FAIL C#: see $OUT/integrity-csharp.log"; tail -12 "$OUT/integrity-csharp.log"; fail=1; fi
else echo "  C#: not run (set MIKU_TEST_DOTNET to a .NET 8+ SDK)"; fi

echo "== 2a. cache-busting ?v= bumped for every changed file (index.html against $OLD, TH-14)"
# Windows serves the page through WebView2's virtual host (HTTP cache): a changed file whose ?v= stays the same
# can keep loading the old copy. themes/*.css all go by window.MIKU_THEME_V.
python3 - "$ROOT" "$OLD" <<'PY' || fail=1
import re, subprocess, sys, os
root, old = sys.argv[1], sys.argv[2]
def git(*a):
    r = subprocess.run(['git', '-C', root, *a], capture_output=True)
    return r.returncode, r.stdout
if git('rev-parse', '--verify', '-q', old + '^{commit}')[0]:
    print(f'  (cannot read {old}: skipped)'); sys.exit(0)
def changed(path):   # working tree (committed or not) differs from old; new files are not "changed"
    if git('cat-file', '-e', f'{old}:{path}')[0]: return False
    return git('diff', '--quiet', old, '--', path)[0] != 0
bad = 0
for page in ('windows/wwwroot/index.html', 'windows/wwwroot/remote/index.html',
             'mac/app/wwwroot/index.html', 'mac/app/wwwroot/remote/index.html'):
    if not os.path.exists(os.path.join(root, page)): continue
    rc, before = git('show', f'{old}:{page}')
    if rc: continue
    now = open(os.path.join(root, page), encoding='utf-8').read(); before = before.decode('utf-8', 'replace')
    ref = re.compile(r'(?:src|href)="([^"?:]+)\?v=([^"]*)"')
    vold = dict(ref.findall(before)); base = os.path.dirname(page)
    for f, v in ref.findall(now):
        if f in vold and vold[f] == v and changed(os.path.join(base, f)):
            bad += 1; print(f'  FAIL {page}: {f} changed since {old} but its ?v={v} did not')
    tv = re.compile(r'MIKU_THEME_V="([^"]*)"')
    tn, to = tv.search(now), tv.search(before)
    if tn and to and tn.group(1) == to.group(1):
        themes = sorted(f for f in os.listdir(os.path.join(root, base, 'themes')) if f.endswith('.css')
                        and f != 'common.css' and changed(os.path.join(base, 'themes', f)))
        if themes: bad += 1; print(f'  FAIL {page}: themes/{", ".join(themes)} changed since {old} but MIKU_THEME_V did not')
print('  every changed file has a new ?v=' if not bad else f'  {bad} stale ?v= (bump them so the HTTP cache cannot serve the old copy)')
sys.exit(1 if bad else 0)
PY

if [ "${QUICK:-0}" = 1 ]; then echo; [ $fail = 0 ] && echo "PASS (quick)" || echo "FAIL"; exit $fail; fi

[ -d "$SWEEP/node_modules/playwright" ] || { echo "playwright missing: cd $SWEEP && npm i playwright && npx playwright install webkit"; exit 2; }
# the browser for the sweep and the panel tests: WebKit as before; Chromium where Playwright's WebKit is not installed.
# ENGINE=webkit|chromium chooses one (old and new runs use the same engine, so the comparison stays fair)
if [ -z "${ENGINE:-}" ]; then
  ENGINE=webkit
  if ! node -e "require('fs').accessSync(require(process.argv[1]).webkit.executablePath())" "$SWEEP/node_modules/playwright" 2>/dev/null; then
    ENGINE=chromium; echo "(WebKit is not installed: the browser checks run in Chromium; ENGINE=webkit to insist)"
  fi
fi
if [ "${FULL:-0}" = 1 ]; then ARGS=(--scen all); else
  ARGS=(--scen home,album,np,paused,nppaused,npmw,homemw,tracks,folders --sizes 1366x860,1100x700); fi

run_sweep() {
  local source="$1" dest="$2"
  shift 2
  if ! node "$SWEEP/sweep.js" --root "$source" --out "$dest" --engine "$ENGINE" "${ARGS[@]}" "$@" >>"$OUT/sweep.log" 2>&1; then
    echo "  FAIL UI sweep ($dest): see $OUT/sweep.log"
    return 1
  fi
}

echo "== 2b. De-Asspy panel behaviour (De-Asspy/tools/ui-test.js)"
if [ -f De-Asspy/tools/ui-test.js ]; then
  if node De-Asspy/tools/ui-test.js "$ROOT/windows/wwwroot" "$ENGINE" >"$OUT/deasspy.log" 2>&1; then echo "  pass"
  else echo "  FAIL: see $OUT/deasspy.log"; tail -8 "$OUT/deasspy.log"; fail=1; fi
else echo "  (no De-Asspy checkout)"; fi

echo "== 2c. EQ card (windows/tools/ui-sweep/eq-test.js)"
if node "$SWEEP/eq-test.js" "$ROOT/windows/wwwroot" "$ENGINE" >"$OUT/eq.log" 2>&1; then echo "  pass"
else echo "  FAIL: see $OUT/eq.log"; tail -8 "$OUT/eq.log"; fail=1; fi

echo "== 2c2. the bar's format badge can be read in every theme (windows/tools/ui-sweep/badge-test.js)"
if node "$SWEEP/badge-test.js" "$ROOT/windows/wwwroot" chromium >"$OUT/badge.log" 2>&1; then echo "  pass"
else echo "  FAIL: see $OUT/badge.log"; tail -12 "$OUT/badge.log"; fail=1; fi

echo "== 2d. 進階 DSP on the Mac: De-Asspy loaded only when on, the built-in copy first (tools/mac-ext-test.js)"
if node "$ROOT/tools/mac-ext-test.js" >"$OUT/macext.log" 2>&1; then echo "  pass"
else echo "  FAIL: see $OUT/macext.log"; tail -8 "$OUT/macext.log"; fail=1; fi

echo "== 2e. virtual speakers keep the head's cues (De-Asspy/tools/space-check.cpp)"
CXX_=$(command -v c++ || command -v g++ || command -v clang++ || true)
if [ -z "$CXX_" ]; then echo "  (no C++ compiler: skipped)"
elif "$CXX_" -O2 -std=c++17 -I De-Asspy/native De-Asspy/tools/space-check.cpp -o "$OUT/space-check" >"$OUT/space.log" 2>&1 &&
     "$OUT/space-check" De-Asspy/data/hrtf >>"$OUT/space.log" 2>&1; then echo "  pass"
else echo "  FAIL: see $OUT/space.log"; tail -8 "$OUT/space.log"; fail=1; fi

echo "== 3. layout checker on the new version"
: >"$OUT/sweep.log"
if run_sweep "$ROOT/windows/wwwroot" "$OUT/sweep"; then
  head -20 "$OUT/sweep/summary.txt" || fail=1
else
  fail=1
fi

echo "== 4. before / after against $OLD"
rm -rf "$OUT/old" "$OUT/A" "$OUT/A2" "$OUT/B" "$OUT/diff"; mkdir -p "$OUT/old"
if git archive "$OLD" windows/wwwroot | tar -x -C "$OUT/old"; then
  if run_sweep "$OUT/old/windows/wwwroot" "$OUT/A" --shots png &&
     run_sweep "$OUT/old/windows/wwwroot" "$OUT/A2" --shots png &&
     run_sweep "$ROOT/windows/wwwroot" "$OUT/B" --shots png; then
    if python3 "$SWEEP/diff.py" "$OUT/A" "$OUT/A2" "$OUT/B" "$OUT/diff" && head -30 "$OUT/diff/summary.txt"; then
      echo "  look at $OUT/diff/sheet-*.png: every change listed must be one this commit meant to make"
    else
      echo "  FAIL screenshot comparison"
      fail=1
    fi
  else
    fail=1
  fi
else echo "  could not read $OLD (git fetch it first)"; fail=1; fi

echo; [ $fail = 0 ] && echo "Checks completed; review layout findings and screenshot changes above" || echo "FAIL"; exit $fail
