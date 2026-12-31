#!/bin/sh
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
ROOT=$(CDPATH= cd -- "$HERE/../.." && pwd -P)
BLOOD=${BLOOD:-blood};OUT=${OUT:-$(mktemp -d)}
mkdir -p "$OUT";OUT=$(CDPATH= cd -- "$OUT" && pwd -P)
[ "$(uname -s)" = Darwin ] || { echo 'Benchmark uses macOS time -l and libproc.' >&2; exit 2; }
"$BLOOD" --version; bun --version
cd "$ROOT";bun install --frozen-lockfile;bunx --bun tsc --noEmit -p "$HERE/tsconfig.json"
cd "$HERE/native";"$BLOOD" test;"$BLOOD" build --release fabsim.main -o "$OUT/blood-sim"
cd "$ROOT";bun "$HERE/edge-tests.ts" "$OUT/blood-sim"
set -- --native "$OUT/blood-sim" --trials "${TRIALS:-7}" --output "$OUT/results.json"
if [ -n "${CORPUS:-}" ]; then set -- "$@" --corpus "$CORPUS"; fi
python3 "$HERE/benchmark.py" "$@"
echo "Results: $OUT/results.json"
