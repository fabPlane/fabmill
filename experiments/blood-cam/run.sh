#!/bin/sh
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$HERE/../.." && pwd)
BLOOD=${BLOOD:-blood};OUT=${OUT:-$(mktemp -d)}
mkdir -p "$OUT";OUT=$(CDPATH= cd -- "$OUT" && pwd)
[ "$(uname -s)" = Darwin ] || { echo 'This benchmark uses macOS time -l and libproc; adapt for other hosts.' >&2; exit 2; }
"$BLOOD" --version; bun --version
cd "$ROOT"; bun install --frozen-lockfile
bunx --bun tsc --noEmit -p "$HERE/tsconfig.json"

bun build --compile "$HERE/kernel-reference.ts" --outfile "$OUT/bun-dfm"
codesign --force --sign - "$OUT/bun-dfm"
cd "$HERE/native"; "$BLOOD" test src; "$BLOOD" build --release fabcam.main -o "$OUT/blood-dfm"
cd "$ROOT"; bun "$HERE/edge-tests.ts" "$OUT/blood-dfm"
set -- --native "$OUT/blood-dfm" --reference "$OUT/bun-dfm" --trials "${TRIALS:-7}" --kernel-reps "${KERNEL_REPS:-30}" --job-reps "${JOB_REPS:-1}" --output "$OUT/results.json"
if [ -n "${CORPUS:-}" ]; then set -- "$@" --corpus "$CORPUS"; fi
python3 "$HERE/bench.py" "$@"
echo "Results: $OUT/results.json"
