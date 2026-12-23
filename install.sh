#!/bin/sh
# Install the fab_mill web app (UI + CAM/simulation API + embedded bridge) from a GitHub Release.
#
#   curl -fsSL https://github.com/fabPlane/fabmill/releases/latest/download/install.sh | sh
#
# Options (environment variables):
#   FAB_MILL_VERSION      release tag to install, e.g. v0.1.0 (default: latest)
#   FAB_MILL_HOME         install root (default: ~/.fab-mill)
#   FAB_MILL_BIN_DIR      where the `fab-mill` launcher goes (default: ~/.local/bin)
#   FAB_MILL_TARGET       force an archive: darwin-arm64, linux-x64, linux-arm64 or portable
#   FAB_MILL_REPO         GitHub repo to download from (default: fabPlane/fabmill)
#   FAB_MILL_BASE_URL     download from this folder URL instead of GitHub (mirrors, testing)
#
# Native archives need nothing else. On other platforms the portable archive is used, which needs
# Bun (https://bun.sh) on PATH. Every download is checked against the release's SHA256SUMS.
set -eu

REPO="${FAB_MILL_REPO:-fabPlane/fabmill}"
VERSION="${FAB_MILL_VERSION:-latest}"
HOME_DIR="${FAB_MILL_HOME:-$HOME/.fab-mill}"
BIN_DIR="${FAB_MILL_BIN_DIR:-$HOME/.local/bin}"
NAME="fab-mill"

say() { printf '%s\n' "fab-mill install: $*"; }
die() { printf '%s\n' "fab-mill install: error: $*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

have tar || die "tar is required"
if have curl; then
  fetch() { curl -fsSL --retry 3 -o "$2" "$1"; }
elif have wget; then
  fetch() { wget -q -O "$2" "$1"; }
else
  die "curl or wget is required"
fi
if have sha256sum; then
  sha256() { sha256sum "$1" | cut -d' ' -f1; }
elif have shasum; then
  sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  die "sha256sum or shasum is required"
fi

detect_target() {
  os=$(uname -s); arch=$(uname -m)
  case "$os" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) echo portable; return ;;
  esac
  case "$arch" in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) echo portable; return ;;
  esac
  # Rosetta: an x64 shell on Apple silicon should still get the arm64 build.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
    arch=arm64
  fi
  echo "$os-$arch"
}

if [ -n "${FAB_MILL_BASE_URL:-}" ]; then
  BASE="${FAB_MILL_BASE_URL%/}"
elif [ "$VERSION" = latest ]; then
  BASE="https://github.com/$REPO/releases/latest/download"
else
  case "$VERSION" in v*) ;; *) VERSION="v$VERSION" ;; esac
  BASE="https://github.com/$REPO/releases/download/$VERSION"
fi

TMP=$(mktemp -d 2>/dev/null || mktemp -d -t fab-mill)
trap 'rm -rf "$TMP"' EXIT INT TERM

say "fetching SHA256SUMS from $BASE"
fetch "$BASE/SHA256SUMS" "$TMP/SHA256SUMS" || die "could not download $BASE/SHA256SUMS (does the release exist?)"

TARGET="${FAB_MILL_TARGET:-$(detect_target)}"
if ! grep -q " $NAME-$TARGET.tar.gz\$" "$TMP/SHA256SUMS"; then
  [ "$TARGET" = portable ] && die "release has no portable archive"
  say "no native build for $TARGET in this release; falling back to the portable build"
  TARGET=portable
fi
if [ "$TARGET" = portable ] && ! have bun; then
  die "the portable build needs Bun on PATH: install it from https://bun.sh, then re-run"
fi

ARCHIVE="$NAME-$TARGET.tar.gz"
EXPECTED=$(grep " $ARCHIVE\$" "$TMP/SHA256SUMS" | cut -d' ' -f1)
say "downloading $ARCHIVE"
fetch "$BASE/$ARCHIVE" "$TMP/$ARCHIVE" || die "could not download $BASE/$ARCHIVE"
ACTUAL=$(sha256 "$TMP/$ARCHIVE")
[ "$ACTUAL" = "$EXPECTED" ] || die "checksum mismatch for $ARCHIVE: got $ACTUAL, expected $EXPECTED"

mkdir -p "$TMP/pkg"
tar -xzf "$TMP/$ARCHIVE" -C "$TMP/pkg"
INSTALLED=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$TMP/pkg/addon.json" | head -n 1)
case "$INSTALLED" in
  "" | .* | *[!0-9A-Za-z.+-]*) die "archive has a missing or invalid version in addon.json: '$INSTALLED'" ;;
esac

DEST="$HOME_DIR/versions/$INSTALLED"
rm -rf "$DEST"
mkdir -p "$HOME_DIR/versions" "$BIN_DIR"
BIN_DIR=$(cd "$BIN_DIR" && pwd)
mv "$TMP/pkg" "$DEST"
ln -sfn "versions/$INSTALLED" "$HOME_DIR/current"

if [ "$TARGET" = portable ]; then
  RUN='exec bun "$FAB_MILL_HOME/current/fab-mill.js" "$@"'
else
  RUN='exec "$FAB_MILL_HOME/current/fab-mill" "$@"'
fi
cat >"$BIN_DIR/$NAME" <<EOF
#!/bin/sh
# fab-mill launcher written by install.sh. Re-run the installer to upgrade.
export FAB_MILL_HOME="\${FAB_MILL_HOME:-$HOME_DIR}"
export FAB_MILL_LAUNCHER="$BIN_DIR/$NAME"
export FAB_MILL_EXAMPLES_DIR="\${FAB_MILL_EXAMPLES_DIR:-\$FAB_MILL_HOME/current/examples}"
$RUN
EOF
chmod +x "$BIN_DIR/$NAME"

say "installed $NAME $INSTALLED ($TARGET) to $DEST"
say "launcher: $BIN_DIR/$NAME"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) say "add $BIN_DIR to your PATH, e.g.: export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac
say "start it with: $NAME   (then open http://127.0.0.1:4320)"
say "or accept jobs over the network: $NAME service install"
