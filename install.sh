#!/bin/sh
# modapp installer for Linux.
#
#   curl -fsSL https://xsamuraicoder.github.io/modapp/install.sh | sh
#       Installs the latest release: the .deb on apt systems, the .rpm on dnf / yum / zypper systems, and the
#       tar.gz everywhere else (Arch, Void, Gentoo, NixOS, Alpine, Slackware, ...).
#   ./install.sh                  (inside an extracted modapp-*.tar.gz)
#       Installs that copy for your user.
#
# Options:
#   --tar            always use the tar.gz, even where a .deb or .rpm would work
#   --prefix DIR     where the tar.gz copy goes (default: ~/.local/opt/modapp)
#   --uninstall      remove a tar.gz install (your settings and mods in ~/.config/modapp are kept)
#
# A tar.gz install needs no root: it lives in your home folder, adds modapp to your app menu, registers
# modapp:// links (used by the mod site's Install buttons), puts `modapp` in ~/.local/bin, and updates itself
# from inside the app.
set -eu

REPO="XSamuraiCoder/modapp"
PREFIX="${HOME}/.local/opt/modapp"
FORCE_TAR=0
UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --tar) FORCE_TAR=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --prefix) shift; PREFIX="${1:?--prefix needs a folder}" ;;
    --prefix=*) PREFIX="${1#--prefix=}" ;;
    -h|--help) sed -n '2,20p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "modapp: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

BIN_DIR="${HOME}/.local/bin"
DATA_HOME="${XDG_DATA_HOME:-${HOME}/.local/share}"
APPS_DIR="${DATA_HOME}/applications"
ICON_DIR="${DATA_HOME}/icons/hicolor/512x512/apps"
DESKTOP_FILE="${APPS_DIR}/modapp.desktop"

say() { printf '%s\n' "modapp: $*"; }
die() { printf '%s\n' "modapp: $*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

download() { # url file
  if have curl; then curl -fL --progress-bar -o "$2" "$1"
  elif have wget; then wget -q --show-progress -O "$2" "$1"
  else die "needs curl or wget to download"; fi
}

latest_version() {
  if have curl; then
    url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest")
  else
    url=$(wget -S --spider "https://github.com/${REPO}/releases/latest" 2>&1 | sed -n 's/^ *[Ll]ocation: *//p' | tail -n 1)
  fi
  version=${url##*/tag/v}
  version=$(printf '%s' "$version" | tr -d '\r')
  case "$version" in
    [0-9]*.[0-9]*.[0-9]*) printf '%s' "$version" ;;
    *) die "couldn't find the latest release on github.com/${REPO}" ;;
  esac
}

sudo_cmd() {
  if [ "$(id -u)" -eq 0 ]; then "$@"
  elif have sudo; then sudo "$@"
  elif have doas; then doas "$@"
  else die "installing the package needs root; run this as root, or use --tar for an install in your home folder"; fi
}

uninstall() {
  if [ -L "${BIN_DIR}/modapp" ]; then rm -f "${BIN_DIR}/modapp"; fi
  rm -f "$DESKTOP_FILE" "${ICON_DIR}/modapp.png"
  rm -rf "$PREFIX"
  have update-desktop-database && update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
  say "removed. Your settings and mods are still in ~/.config/modapp (delete that folder to remove them too)."
}

# The sandbox helper must be setuid root unless the kernel lets normal users create namespaces.
sandbox_hint() {
  [ -u "${PREFIX}/chrome-sandbox" ] && return 0
  restricted=0
  [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 1)" = 0 ] && restricted=1
  [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo 1)" = 0 ] && restricted=1
  [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ] && restricted=1
  [ "$restricted" = 1 ] || return 0
  say "this system doesn't let normal programs create sandboxes, so modapp may not start until you run:"
  say "  sudo chown root:root '${PREFIX}/chrome-sandbox' && sudo chmod 4755 '${PREFIX}/chrome-sandbox'"
}

# Copies an extracted modapp folder to $PREFIX and hooks it into the desktop.
install_from_dir() {
  src=$1
  version=${2:-}
  [ -x "${src}/modapp" ] && [ -d "${src}/resources" ] || die "${src} doesn't look like an extracted modapp tar.gz"
  mkdir -p "$(dirname "$PREFIX")" "$BIN_DIR" "$APPS_DIR" "$ICON_DIR"
  src_real=$(cd "$src" && pwd -P)
  dest_real=$(cd "$PREFIX" 2>/dev/null && pwd -P || printf '%s' "")
  if [ "$src_real" != "$dest_real" ]; then
    rm -rf "${PREFIX}.new"
    cp -R "$src" "${PREFIX}.new"
    if [ -d "$PREFIX" ]; then
      # Keep a sandbox helper someone made setuid root (it can't be recreated without root).
      if [ -u "${PREFIX}/chrome-sandbox" ]; then mv -f "${PREFIX}/chrome-sandbox" "${PREFIX}.new/chrome-sandbox"; fi
      rm -rf "${PREFIX}.old"
      mv "$PREFIX" "${PREFIX}.old"
    fi
    mv "${PREFIX}.new" "$PREFIX"
    rm -rf "${PREFIX}.old"
  fi

  ln -sf "${PREFIX}/modapp" "${BIN_DIR}/modapp"
  if [ -f "${PREFIX}/modapp.png" ]; then cp -f "${PREFIX}/modapp.png" "${ICON_DIR}/modapp.png"; fi
  cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Name=modapp
Comment=A modular desktop app
Exec="${PREFIX}/modapp" %U
Icon=modapp
Type=Application
Terminal=false
Categories=Utility;
MimeType=x-scheme-handler/modapp;
StartupWMClass=modapp
EOF
  have update-desktop-database && update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
  have xdg-mime && xdg-mime default modapp.desktop x-scheme-handler/modapp >/dev/null 2>&1 || true
  have gtk-update-icon-cache && gtk-update-icon-cache -q "${DATA_HOME}/icons/hicolor" >/dev/null 2>&1 || true

  if [ -z "$version" ]; then
    case "$(basename "$src_real")" in modapp-[0-9]*) version=${src_real##*/modapp-} ;; esac
  fi
  say "installed${version:+ v${version}} to ${PREFIX}"
  say "start it from your app menu, or run: modapp"
  case ":${PATH}:" in *":${BIN_DIR}:"*) ;; *) say "(add ${BIN_DIR} to your PATH to run \`modapp\` from a terminal)" ;; esac
  sandbox_hint
}

install_tar() {
  version=$1
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT INT TERM
  file="modapp-${version}.tar.gz"
  base="https://github.com/${REPO}/releases/download/v${version}"
  say "downloading ${file}"
  download "${base}/${file}" "${tmp}/${file}" || die "v${version} has no ${file} (tar.gz builds start with v3.7.1). Use the AppImage meanwhile: https://github.com/${REPO}/releases/latest"
  if download "${base}/${file}.sha256" "${tmp}/${file}.sha256" 2>/dev/null && have sha256sum; then
    (cd "$tmp" && sha256sum -c "${file}.sha256" >/dev/null) || die "the download doesn't match its checksum; try again"
  fi
  mkdir "${tmp}/x"
  tar -xzf "${tmp}/${file}" -C "${tmp}/x"
  dir=$(find "${tmp}/x" -maxdepth 2 -type f -name modapp -perm -u+x | head -n 1)
  [ -n "$dir" ] || die "the tar.gz doesn't contain modapp"
  install_from_dir "$(dirname "$dir")" "$version"
}

if [ "$UNINSTALL" = 1 ]; then uninstall; exit 0; fi

# Run from inside an extracted tar.gz: install that copy.
self_dir=$(cd "$(dirname "$0")" 2>/dev/null && pwd -P || printf '')
if [ -n "$self_dir" ] && [ -x "${self_dir}/modapp" ] && [ -d "${self_dir}/resources" ]; then
  install_from_dir "$self_dir"
  exit 0
fi

[ "$(uname -s)" = Linux ] || die "this installer is for Linux. Get modapp for other systems from https://github.com/${REPO}/releases/latest"
case "$(uname -m)" in
  x86_64|amd64) ;;
  *) die "modapp is built for x86_64 only (this is $(uname -m))" ;;
esac

version=$(latest_version)
say "latest version is ${version}"

if [ "$FORCE_TAR" = 0 ] && have apt-get && have dpkg; then
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT INT TERM
  download "https://github.com/${REPO}/releases/download/v${version}/modapp_${version}_amd64.deb" "${tmp}/modapp.deb"
  chmod 644 "${tmp}/modapp.deb"
  sudo_cmd apt-get install -y "${tmp}/modapp.deb"
  say "installed v${version} (deb). Start it from your app menu."
elif [ "$FORCE_TAR" = 0 ] && { have dnf || have yum || have zypper; } && have rpm; then
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT INT TERM
  download "https://github.com/${REPO}/releases/download/v${version}/modapp-${version}.x86_64.rpm" "${tmp}/modapp.rpm"
  chmod 644 "${tmp}/modapp.rpm"
  if have dnf; then sudo_cmd dnf install -y "${tmp}/modapp.rpm"
  elif have yum; then sudo_cmd yum install -y "${tmp}/modapp.rpm"
  else sudo_cmd zypper --non-interactive install --allow-unsigned-rpm "${tmp}/modapp.rpm"; fi
  say "installed v${version} (rpm). Start it from your app menu."
else
  install_tar "$version"
fi
