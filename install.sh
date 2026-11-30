#!/usr/bin/env bash
# Quick install of Oracle Access Admin on your own computer.
#
#   curl -fsSL https://raw.githubusercontent.com/adamhalvars/oracle-access-admin/main/install.sh | bash
#
# Options (after "bash -s --" when piped from curl):
#   --dir DIR    Where to put the app (default ~/oracle-access-admin)
#   --no-start   Install only, do not start the app
#   --network    Make it reachable from other computers: HTTPS on port 8443 with sign-in.
#                Saved in .env, so "npm start" keeps using it.
#   --server    Install as a systemd service on Debian/Ubuntu instead (runs deploy/install.sh with sudo).
#                Any options after --server are passed on, e.g. --server --hostnames "10.0.0.5"
#
# Run it again to update. connections.json, audit-log.jsonl and .env are kept.
set -euo pipefail

REPO_URL=https://github.com/adamhalvars/oracle-access-admin.git
INSTALL_DIR="${INSTALL_DIR:-$HOME/oracle-access-admin}"
START=1
NETWORK=0
SERVER=0
SERVER_ARGS=()
NODE_MAJOR=24

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --no-start) START=0; shift ;;
    --network) NETWORK=1; shift ;;
    --server) SERVER=1; shift; SERVER_ARGS=("$@"); break ;;
    -h|--help) sed -n '2,15p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null && SUDO=sudo
fi

node_ok() {
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 &&
    node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>=22?0:1)'
}

install_packages() { # install_packages git nodejs ...
  if command -v pacman >/dev/null; then
    $SUDO pacman -S --needed --noconfirm "$@"
  elif command -v apt-get >/dev/null; then
    $SUDO apt-get update -qq
    $SUDO apt-get install -y -qq "$@" >/dev/null
  elif command -v dnf >/dev/null; then
    $SUDO dnf install -y -q "$@"
  elif command -v zypper >/dev/null; then
    $SUDO zypper --non-interactive install "$@"
  elif command -v brew >/dev/null; then
    brew install "$@"
  else
    die "Could not find a package manager. Install $* yourself and run this again."
  fi
}

# ---------- 1. Git ----------
if ! command -v git >/dev/null; then
  log "Installing git"
  install_packages git
fi

# ---------- 2. Node.js 22+ ----------
if [ "$SERVER" -eq 0 ] && ! node_ok; then
  log "Installing Node.js"
  if command -v pacman >/dev/null; then
    install_packages nodejs npm
  elif command -v brew >/dev/null; then
    install_packages node
  elif command -v apt-get >/dev/null; then
    install_packages nodejs npm
    if ! node_ok; then
      log "The distribution's Node.js is too old, using NodeSource $NODE_MAJOR.x"
      install_packages ca-certificates curl
      curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | $SUDO bash - >/dev/null
      install_packages nodejs
    fi
  else
    install_packages nodejs npm
  fi
  node_ok || die "Node.js 22 or newer is required, found $(node -v 2>/dev/null || echo none). Install it from https://nodejs.org and run this again."
fi

# ---------- 3. Get or update the code ----------
if [ -d "$INSTALL_DIR/.git" ]; then
  log "Updating $INSTALL_DIR"
  git -C "$INSTALL_DIR" pull --ff-only
elif [ -e "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]; then
  die "$INSTALL_DIR exists and is not a git clone. Move it away or use --dir."
else
  log "Downloading the app to $INSTALL_DIR"
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

# ---------- 4a. Server install ----------
if [ "$SERVER" -eq 1 ]; then
  log "Installing as a systemd service"
  exec $SUDO "$INSTALL_DIR/deploy/install.sh" "${SERVER_ARGS[@]}"
fi

# ---------- 4b. Local install ----------
log "Installing dependencies"
(cd "$INSTALL_DIR" && npm ci --no-audit --no-fund --no-update-notifier --loglevel=error)

ENV_FILE="$INSTALL_DIR/.env"
if [ "$NETWORK" -eq 1 ]; then
  if [ -f "$ENV_FILE" ] && grep -q '^HOST=' "$ENV_FILE"; then
    log "Keeping the existing HOST setting in $ENV_FILE"
  else
    # The app puts this computer's own IP addresses in the certificate by itself.
    log "Turning on network access (saved in $ENV_FILE)"
    {
      echo "# Network access: HTTPS on port 8443 with sign-in. Remove this line to go back to 127.0.0.1:3000."
      echo "HOST=0.0.0.0"
    } >> "$ENV_FILE"
  fi
fi

local_ips() { # IPv4 addresses on the network, one per line
  if command -v ip >/dev/null; then
    ip -4 -o addr show scope global | awk '$2 !~ /^(docker|br-|veth|virbr)/ {print $4}' | cut -d/ -f1
  else
    ipconfig getifaddr en0 2>/dev/null || true
  fi
}

echo
log "Done. Oracle Access Admin is in $INSTALL_DIR"
echo "    Start it later with:  cd $INSTALL_DIR && npm start"
if [ -f "$ENV_FILE" ] && grep -q '^HOST=0.0.0.0' "$ENV_FILE"; then
  for ip in $(local_ips); do
    echo "    Then open:            https://$ip:8443"
  done
  echo "    The certificate is self-signed, so the browser warns the first time."
  echo "    First time: create the admin account with the setup code printed when the app starts."
  echo "    If it cannot be reached, open the port in the firewall (e.g. sudo ufw allow 8443/tcp)."
else
  echo "    Then open:            http://127.0.0.1:3000"
fi
echo "    Update:               run this installer again"

if [ "$START" -eq 1 ]; then
  echo
  log "Starting (press Ctrl+C to stop)"
  cd "$INSTALL_DIR"
  exec npm start
fi
