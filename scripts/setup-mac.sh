#!/bin/bash
# Set up a Mac to build, flash and deploy this project. Safe to run again.
#   ./scripts/setup-mac.sh          install what is missing, then check
#   ./scripts/setup-mac.sh --check  only report, change nothing
# It never creates accounts, logs in, deploys, flashes, or prints secrets.
set -euo pipefail

IDF_VERSION=v6.1.1
ACTIVATE="$HOME/.espressif/tools/activate_idf_${IDF_VERSION}.sh"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

say()  { printf '\n==> %s\n' "$*"; }
die()  { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

node_ok() {
  have node && node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)'
}
has_browser() {
  [ -d "/Applications/Google Chrome.app" ] || [ -d "/Applications/Microsoft Edge.app" ] ||
    [ -d "$HOME/Applications/Google Chrome.app" ]
}
token_ok() { grep -Eq '^MQTT_WEBHOOK_TOKEN="?[a-f0-9]{64}"?$' "$ROOT/.env" 2>/dev/null; }
load_brew() {
  local b
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do
    if [ -x "$b" ]; then eval "$("$b" shellenv)"; return 0; fi
  done
  return 1
}

FAILED=0
check() { # label, command...
  local label="$1"; shift
  if "$@" >/dev/null 2>&1; then printf '  ok       %s\n' "$label"
  else printf '  MISSING  %s\n' "$label"; FAILED=1; fi
}
report() {
  say "Status"
  check "Xcode Command Line Tools"      xcode-select -p
  check "Homebrew"                      have brew
  check "Node.js 22.12 or newer"        node_ok
  check "pnpm"                          have pnpm
  check "ESP-IDF $IDF_VERSION"          test -f "$ACTIVATE"
  check "Chrome or Edge (Web Serial)"   has_browser
  check "Dashboard dependencies"        test -d "$ROOT/dashboard/node_modules"
  check ".env with a webhook token"     token_ok
  check "Firmware built"                test -f "$ROOT/build/sensor_reader.bin"
  local ports
  ports="$(ls /dev/cu.usbserial* /dev/cu.SLAB_USBtoUART* 2>/dev/null || true)"
  if [ -n "$ports" ]; then printf '  ok       Board port: %s\n' "$ports"
  else echo "  note     No board detected (fine if it is not plugged in)"; fi
}

[ "$(uname -s)" = Darwin ] || die "This script is for macOS."
load_brew || true

if [ "${1:-}" = "--check" ]; then report; exit "$FAILED"; fi
[ $# -eq 0 ] || die "Unknown option: $1"

if ! xcode-select -p >/dev/null 2>&1; then
  xcode-select --install || true
  die "Finish the Command Line Tools installer window, then run this script again."
fi

if ! have brew; then
  say "Installing Homebrew (it will ask for your Mac password)"
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  load_brew || die "Homebrew was not found after installation."
  line="eval \"\$($(command -v brew) shellenv)\""
  grep -qsF "$line" "$HOME/.zprofile" || printf '\n%s\n' "$line" >> "$HOME/.zprofile"
fi

say "Installing command-line tools"
node_ok   || brew install node
hash -r
node_ok   || die "'node' on your PATH is older than 22.12: $(command -v node). Update or remove it, then run again."
have pnpm || brew install pnpm
has_browser || brew install --cask google-chrome

if [ ! -f "$ACTIVATE" ]; then
  say "Installing ESP-IDF $IDF_VERSION (large download)"
  # Libraries listed in Espressif's macOS setup guide.
  brew install libgcrypt glib pixman sdl2 libslirp dfu-util cmake python
  if ! have eim; then
    brew tap espressif/eim
    brew install eim
  fi
  eim install -i "$IDF_VERSION" -t esp32
  [ -f "$ACTIVATE" ] || die "ESP-IDF finished, but $ACTIVATE does not exist. Run 'eim list' and look for activate_idf_* in the install folder."
fi

if [ ! -f "$ROOT/.env" ]; then
  say "Creating .env"
  (umask 077; cp "$ROOT/.env.example" "$ROOT/.env")
fi
if grep -q '^MQTT_WEBHOOK_TOKEN=""$' "$ROOT/.env"; then
  WEBHOOK_TOKEN="$(openssl rand -hex 32)" perl -pi -e \
    's/^MQTT_WEBHOOK_TOKEN=""$/MQTT_WEBHOOK_TOKEN="$ENV{WEBHOOK_TOKEN}"/' "$ROOT/.env"
  echo "Generated MQTT_WEBHOOK_TOKEN in .env (not shown)."
fi

say "Installing dashboard dependencies and running its tests"
(cd "$ROOT/dashboard" && pnpm install --frozen-lockfile && pnpm run check)

say "Building the firmware"
(
  set +eu
  # shellcheck disable=SC1090
  source "$ACTIVATE" || exit 1
  cd "$ROOT" || exit 1
  if [ ! -f sdkconfig ]; then idf.py set-target esp32 || exit 1; fi
  idf.py build
)

report
[ "$FAILED" -eq 0 ] || die "Something above is still missing."
say "Ready. Continue with HANDOFF.md, Part 2."
