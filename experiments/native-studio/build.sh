#!/bin/sh
# Local development only. Never installs a global compiler or starts a machine.
set -eu
cd "$(dirname "$0")"
: "${FABMILL_BLOOD_RELEASE_DIR:?Set FABMILL_BLOOD_RELEASE_DIR to the extracted official v0.0.29 release directory}"
: "${FABMILL_BLOOD_SDK_DIR:?Set FABMILL_BLOOD_SDK_DIR to the official Blood v0.0.29 source checkout}"
toolchain=$(cd "$FABMILL_BLOOD_RELEASE_DIR" && pwd)
sdk=$(cd "$FABMILL_BLOOD_SDK_DIR" && pwd)
pin=e81cbcb1b714fe58b5f7105029795fb684385674
"$toolchain/blood" --version | grep -q '^blood 0\.0\.29 '
[ "$(git -C "$sdk" rev-parse HEAD)" = "$pin" ] || { echo "Blood SDK must be at $pin (v0.0.29)" >&2; exit 1; }
[ -z "$(git -C "$sdk" status --porcelain --untracked-files=no)" ] || { echo "Blood SDK has local changes" >&2; exit 1; }
export BLOOD_STD_STORE="$toolchain/std-store"
mkdir -p .local
if [ ! -d work/pkg ]; then
  cp -R "$sdk/pkg" work/pkg
  printf '%s\n' "$pin" > .local/sdk-commit
fi
[ -f .local/sdk-commit ] && [ "$(cat .local/sdk-commit)" = "$pin" ] || {
  echo "Existing work/pkg has no matching provenance; move it aside and retry." >&2; exit 1;
}
cd work
case "${1:-build}" in
  check) exec "$toolchain/blood" check studio ;;
  test) exec "$toolchain/blood" test studio ;;
  build)
    "$toolchain/blood" build studio.main -o ../fabmill-studio
    ;;
  *) echo "Usage: $0 [check|test|build]" >&2; exit 2;;
esac
