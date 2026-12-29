#!/bin/sh
# POSIX installer for bmux prebuilt release binaries.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/qapquiz/bmux/main/install.sh | sh
#
# Options / environment variables:
#   --version TAG      Release tag to install (default: $BMUX_VERSION or "latest")
#   --dir DIR          Install directory (default: $BMUX_INSTALL_DIR or "$HOME/.local/bin")
#   --repo OWNER/REPO  GitHub repository (default: $BMUX_REPO or "qapquiz/bmux")
#   -h, --help         Show this help
set -eu

REPO="${BMUX_REPO:-qapquiz/bmux}"
VERSION="${BMUX_VERSION:-latest}"
INSTALL_DIR="${BMUX_INSTALL_DIR:-}"

say() { printf '%s\n' "$*"; }
die() { printf 'bmux-install: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --version TAG      Release tag to install (default: latest)
  --dir DIR          Install directory (default: ~/.local/bin)
  --repo OWNER/REPO  GitHub repository (default: qapquiz/bmux)
  -h, --help         Show this help

Environment variables:
  BMUX_VERSION, BMUX_INSTALL_DIR, BMUX_REPO
EOF
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --version)
        if [ $# -lt 2 ] || [ -z "$2" ]; then
          die "--version requires an argument"
        fi
        VERSION=$2
        shift 2
        ;;
      --version=*)
        VERSION=${1#*=}
        [ -n "$VERSION" ] || die "--version requires an argument"
        shift
        ;;
      --dir)
        if [ $# -lt 2 ] || [ -z "$2" ]; then
          die "--dir requires an argument"
        fi
        INSTALL_DIR=$2
        shift 2
        ;;
      --dir=*)
        INSTALL_DIR=${1#*=}
        [ -n "$INSTALL_DIR" ] || die "--dir requires an argument"
        shift
        ;;
      --repo)
        if [ $# -lt 2 ] || [ -z "$2" ]; then
          die "--repo requires an argument"
        fi
        REPO=$2
        shift 2
        ;;
      --repo=*)
        REPO=${1#*=}
        [ -n "$REPO" ] || die "--repo requires an argument"
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "unknown option: $1 (try --help)"
        ;;
    esac
  done
}

detect_target() {
  os=$(uname -s)
  arch=$(uname -m)
  case "$os:$arch" in
    Linux:x86_64|Linux:amd64)  printf 'linux-x86_64\n' ;;
    Linux:aarch64|Linux:arm64) printf 'linux-arm64\n' ;;
    *)
      die "unsupported platform: $os/$arch (supported: linux-x86_64, linux-arm64)"
      ;;
  esac
}

find_archive() {
  target=$1
  sums=$2
  archive=$(awk -v t="$target" '
    {
      f = $2
      sub(/^\*/, "", f)
      suffix = "-" t ".tar.gz"
      if (index(f, "bmux-") == 1 && length(f) >= length(suffix) + 4 && substr(f, length(f) - length(suffix) + 1) == suffix) {
        print f
        exit
      }
    }
  ' "$sums")
  [ -n "$archive" ] || die "release archive for ${target} not found in SHA256SUMS.txt"
  case "$archive" in
    */*|*..*)
      die "invalid archive name in SHA256SUMS.txt: ${archive}"
      ;;
  esac
  printf '%s\n' "$archive"
}

verify_sha256() {
  file=$1
  sums=$2
  expected=$(awk -v f="$file" '{ name = $2; sub(/^\*/, "", name); if (name == f) { print $1; exit } }' "$sums")
  [ -n "$expected" ] || die "checksum entry for $file not found in SHA256SUMS.txt"

  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$file" | awk '{ print $1 }')
  elif command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$file" | awk '{ print $1 }')
  else
    die "neither sha256sum nor shasum found"
  fi

  [ "$actual" = "$expected" ] || die "checksum mismatch for $file (expected $expected, got $actual)"
}

install_bin() {
  src=$1
  name=$2
  dest="${INSTALL_DIR}/${name}"
  stage="${INSTALL_DIR}/.${name}.tmp.$$"

  cp "$src" "$stage"
  chmod 0755 "$stage"
  mv -f "$stage" "$dest"
  say "Installed ${name} to ${dest}"
}

main() {
  parse_args "$@"

  if [ -z "$INSTALL_DIR" ]; then
    INSTALL_DIR="${HOME:?HOME is not set}/.local/bin"
  fi

  command -v curl >/dev/null 2>&1 || die "curl is required"
  command -v tar  >/dev/null 2>&1 || die "tar is required"

  target=$(detect_target)
  case "$VERSION" in
    latest)
      base="https://github.com/${REPO}/releases/latest/download"
      ;;
    [0-9]*)
      VERSION="v${VERSION}"
      base="https://github.com/${REPO}/releases/download/${VERSION}"
      ;;
    *)
      base="https://github.com/${REPO}/releases/download/${VERSION}"
      ;;
  esac

  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT INT TERM

  curl -fsSL --proto '=https' --tlsv1.2 "${base}/SHA256SUMS.txt" -o "${tmp}/SHA256SUMS.txt"
  archive=$(find_archive "$target" "${tmp}/SHA256SUMS.txt")

  say "Downloading ${archive} (${VERSION}) from ${REPO}..."
  curl -fsSL --proto '=https' --tlsv1.2 "${base}/${archive}" -o "${tmp}/${archive}"

  (cd "$tmp" && verify_sha256 "$archive" "SHA256SUMS.txt")

  tar -xzf "${tmp}/${archive}" -C "$tmp"
  src_dir="${tmp}/${archive%.tar.gz}"
  [ -x "${src_dir}/bmux" ] || die "expected executable bmux binary in archive"

  mkdir -p "$INSTALL_DIR"
  install_bin "${src_dir}/bmux" "bmux"

  case ":${PATH:-}:" in
    *":${INSTALL_DIR}:"*) ;;
    *)
      say ""
      say "Add ${INSTALL_DIR} to your PATH:"
      say "  export PATH=\"${INSTALL_DIR}:\$PATH\""
      ;;
  esac
}

main "$@"
