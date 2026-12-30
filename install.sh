#!/usr/bin/env bash
set -euo pipefail

# Standalone headless Covel CLI installer (Linux/macOS, x64/arm64).
# Installs binaries under ${PREFIX:-$HOME/.local} and keeps user saves/config in ${COVEL_HOME:-$HOME/.covel}.

REPO="${COVEL_REPO:-ackness/covel}"
PREFIX="${PREFIX:-$HOME/.local}"
LIB_DIR="$PREFIX/lib/covel"
BIN_DIR="$PREFIX/bin"
BIN_PATH="$BIN_DIR/covel"
NODE_VERSION="${COVEL_NODE_VERSION:-26.13.1}"
NODE_BASE_URL="${COVEL_NODE_BASE_URL:-https://nodejs.org/dist/v${NODE_VERSION}}"
MANAGED_MARKER="# covel-cli-managed-shim"

say() { printf '%s\n' "$*" >&2; }
die() { say "error: $*"; exit 1; }

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    die "neither sha256sum nor shasum is available"
  fi
}

download() {
  local url="$1" dest="$2"
  case "$url" in
    file://*)
      cp "${url#file://}" "$dest"
      ;;
    http://*|https://*)
      need_cmd curl
      curl -fsSL --proto '=https,http' --retry 2 "$url" -o "$dest"
      ;;
    *)
      die "unsupported download URL: $url"
      ;;
  esac
}

detect_platform() {
  local os arch
  case "$(uname -s)" in
    Linux) os="linux" ;;
    Darwin) os="darwin" ;;
    *) die "unsupported OS: $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) arch="x64" ;;
    arm64|aarch64) arch="arm64" ;;
    *) die "unsupported architecture: $(uname -m)" ;;
  esac
  printf '%s-%s\n' "$os" "$arch"
}

resolve_version() {
  if [ -n "${COVEL_VERSION:-}" ]; then
    printf '%s\n' "${COVEL_VERSION#v}"
    return 0
  fi
  need_cmd curl
  local tag
  tag="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  [ -n "$tag" ] || die "could not resolve latest release tag for ${REPO}; set COVEL_VERSION explicitly"
  printf '%s\n' "${tag#v}"
}

node_major() {
  "$1" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0
}

ensure_node() {
  local existing
  existing="$(command -v node 2>/dev/null || true)"
  if [ -n "$existing" ] && [ "$(node_major "$existing")" -ge 26 ]; then
    printf '%s\n' "$existing"
    return 0
  fi
  local managed="$LIB_DIR/node/current/bin/node"
  if [ -x "$managed" ] && [ "$(node_major "$managed")" -ge 26 ]; then
    printf '%s\n' "$managed"
    return 0
  fi

  local platform archive tmp expected actual node_dir
  platform="$(detect_platform)"
  archive="node-v${NODE_VERSION}-${platform}.tar.gz"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN

  say "Installing private Node.js v${NODE_VERSION} (${platform}) into $LIB_DIR/node ..."
  download "${NODE_BASE_URL}/${archive}" "$tmp/$archive"
  download "${NODE_BASE_URL}/SHASUMS256.txt" "$tmp/SHASUMS256.txt"

  expected="$(awk -v f="$archive" '$2 == f { print $1 }' "$tmp/SHASUMS256.txt")"
  [ -n "$expected" ] || die "checksum for ${archive} not found in Node SHASUMS256.txt"
  actual="$(sha256_file "$tmp/$archive")"
  [ "$actual" = "$expected" ] || die "Node checksum mismatch for ${archive}: expected ${expected}, got ${actual}"

  mkdir -p "$LIB_DIR/node"
  node_dir="$LIB_DIR/node/v${NODE_VERSION}"
  rm -rf "${node_dir}.tmp.$$"
  mkdir -p "${node_dir}.tmp.$$"
  tar -xzf "$tmp/$archive" --strip-components=1 -C "${node_dir}.tmp.$$"
  rm -rf "$node_dir"
  mv "${node_dir}.tmp.$$" "$node_dir"
  ln -sfn "v${NODE_VERSION}" "$LIB_DIR/node/current"
  printf '%s\n' "$LIB_DIR/node/current/bin/node"
}

check_tar_safe() {
  local archive="$1"
  local bad
  bad="$(tar -tzf "$archive" | awk '/^\// || /(^|\/)\.\.(\/|$)/ { print; exit 1 }')" || true
  if [ -n "$bad" ]; then
    die "refusing unsafe archive entry: $bad"
  fi
}

sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

validate_version() {
  local v="$1"
  case "$v" in
    ""|*..*|*/*) die "invalid release version: $v" ;;
  esac
  if ! printf '%s\n' "$v" | grep -Eq '^[0-9A-Za-z][0-9A-Za-z._-]*$'; then
    die "invalid release version: $v"
  fi
}

is_managed_bin() {
  local p="$1"
  if [ -L "$p" ]; then
    local target resolved_dir
    target="$(readlink "$p" 2>/dev/null || true)"
    case "$target" in
      /*) ;;
      *) target="$(dirname "$p")/$target" ;;
    esac
    resolved_dir="$(cd "$(dirname "$target")" 2>/dev/null && pwd || true)"
    case "${resolved_dir}/" in
      "${LIB_DIR}/"*) return 0 ;;
      *) return 1 ;;
    esac
  fi
  [ -f "$p" ] && grep -Fq "$MANAGED_MARKER" "$p" 2>/dev/null
}

do_uninstall() {
  if [ -e "$BIN_PATH" ] || [ -L "$BIN_PATH" ]; then
    if is_managed_bin "$BIN_PATH"; then
      rm -f "$BIN_PATH"
      say "Removed $BIN_PATH"
    else
      die "refusing to remove unmanaged file or symlink at $BIN_PATH"
    fi
  fi
  rm -rf "$LIB_DIR"
  say "Removed $LIB_DIR (user data in ${COVEL_HOME:-$HOME/.covel} was kept)"
}

if [ "${1:-}" = "--uninstall" ]; then
  do_uninstall
  exit 0
fi

need_cmd tar
VERSION="$(resolve_version)"
validate_version "$VERSION"
if { [ -e "$BIN_PATH" ] || [ -L "$BIN_PATH" ]; } && ! is_managed_bin "$BIN_PATH"; then
  die "refusing to overwrite existing unmanaged binary or symlink at $BIN_PATH"
fi
ARCHIVE="covel-cli-${VERSION}.tar.gz"
BASE_URL="${COVEL_RELEASE_BASE_URL:-https://github.com/${REPO}/releases/download/v${VERSION}}"
BASE_URL="${BASE_URL%/}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

say "Downloading Covel CLI v${VERSION} ..."
download "${BASE_URL}/${ARCHIVE}" "$TMP_DIR/$ARCHIVE"
download "${BASE_URL}/SHA256SUMS.txt" "$TMP_DIR/SHA256SUMS.txt"

EXPECTED_SHA="$(awk -v f="$ARCHIVE" '$2 == f { print $1 }' "$TMP_DIR/SHA256SUMS.txt")"
[ -n "$EXPECTED_SHA" ] || die "checksum for ${ARCHIVE} not found in SHA256SUMS.txt"
ACTUAL_SHA="$(sha256_file "$TMP_DIR/$ARCHIVE")"
[ "$ACTUAL_SHA" = "$EXPECTED_SHA" ] || die "checksum mismatch for ${ARCHIVE}: expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}"

check_tar_safe "$TMP_DIR/$ARCHIVE"
NODE_BIN="$(ensure_node)"

mkdir -p "$LIB_DIR/versions" "$BIN_DIR"
STAGE_VER="$LIB_DIR/versions/${VERSION}.tmp.$$"
FINAL_VER="$LIB_DIR/versions/${VERSION}"
rm -rf "$STAGE_VER"
mkdir -p "$STAGE_VER"
tar -xzf "$TMP_DIR/$ARCHIVE" --strip-components=1 -C "$STAGE_VER"

# Smoke test the extracted bundle in an isolated COVEL_HOME before switching current.
SMOKE_HOME="$TMP_DIR/smoke-home"
mkdir -p "$SMOKE_HOME"
GOT_VER="$(COVEL_HOME="$SMOKE_HOME" COVEL_NODE="$NODE_BIN" "$STAGE_VER/bin/covel" --version)"
[ "$GOT_VER" = "$VERSION" ] || die "smoke check version mismatch: expected ${VERSION}, got ${GOT_VER}"

# Prepare new shim before mutating existing version/current so failures never leave half-switched state.
SHIM_TMP="$BIN_DIR/.covel.tmp.$$"
NODE_BIN_Q="$(sh_quote "$NODE_BIN")"
COVEL_TARGET_Q="$(sh_quote "$LIB_DIR/current/bin/covel")"
cat > "$SHIM_TMP" <<EOF
#!/usr/bin/env sh
$MANAGED_MARKER
if [ -z "\${COVEL_NODE:-}" ] && [ -x $NODE_BIN_Q ]; then
  COVEL_NODE=$NODE_BIN_Q
  export COVEL_NODE
fi
exec $COVEL_TARGET_Q "\$@"
EOF
chmod 0755 "$SHIM_TMP"

BACKUP_VER=""
if [ -d "$FINAL_VER" ]; then
  BACKUP_VER="${FINAL_VER}.bak.$$"
  rm -rf "$BACKUP_VER"
  mv "$FINAL_VER" "$BACKUP_VER"
fi
if ! mv "$STAGE_VER" "$FINAL_VER" || ! ln -sfn "versions/${VERSION}" "$LIB_DIR/current" || ! mv -f "$SHIM_TMP" "$BIN_PATH"; then
  rm -f "$SHIM_TMP"
  if [ -n "$BACKUP_VER" ] && [ -d "$BACKUP_VER" ]; then
    rm -rf "$FINAL_VER"
    mv "$BACKUP_VER" "$FINAL_VER"
  fi
  die "failed to switch installed version; previous version preserved"
fi
if [ -n "$BACKUP_VER" ]; then
  rm -rf "$BACKUP_VER"
fi

say "Installed covel v${VERSION} to $BIN_PATH"
# Auto-sync standard Agent Skills into ${COVEL_HOME:-$HOME/.covel}/.agents/skills/ on install/upgrade.
if COVEL_HOME="${COVEL_HOME:-$HOME/.covel}" "$BIN_PATH" skills sync --quiet; then
  say "Synced Agent Skills to ${COVEL_HOME:-$HOME/.covel}/.agents/skills/"
else
  say "Warning: could not sync Agent Skills to ${COVEL_HOME:-$HOME/.covel}/.agents/skills/"
fi
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) say "Add $BIN_DIR to your PATH: export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac
