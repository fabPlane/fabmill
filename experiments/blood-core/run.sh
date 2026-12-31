#!/bin/sh
# Offline only: compile and compare the same core algorithms against public fixtures.
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$HERE/../.." && pwd)
BLOOD=${BLOOD:-blood}
OUT=${OUT:-$(mktemp -d)}
mkdir -p "$OUT"
OUT=$(CDPATH= cd -- "$OUT" && pwd)
if [ "$(uname -s)" != Darwin ]; then
  echo 'This runner uses macOS time -l for peak RSS bytes. Adapt measurement for Linux.' >&2
  exit 2
fi
"$BLOOD" --version
bun --version
cd "$ROOT"
bun install --frozen-lockfile
bun run pcb:example
bun build --compile "$HERE/reference.ts" --outfile "$OUT/bun-core"
# Some Bun versions leave an invalid Mach-O signature after appending the bundle.
codesign --force --sign - "$OUT/bun-core"
cd "$HERE/native"
"$BLOOD" test src
"$BLOOD" build --release fabcore.main -o "$OUT/blood-core"
cd "$ROOT"
python3 "$HERE/benchmark.py" --bun "$OUT/bun-core" --blood "$OUT/blood-core" \
  --reps "${REPS:-500}" --trials "${TRIALS:-7}" --output "$OUT/results.json"
echo "Results: $OUT/results.json"
