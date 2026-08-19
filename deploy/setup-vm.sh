#!/usr/bin/env bash
#
# Provisions a Debian 12 VM (GCP e2-micro or similar) to run the poll bot.
# Idempotent - safe to re-run.
#
#   bash deploy/setup-vm.sh
#
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_USER="$(whoami)"
SWAP_SIZE="${SWAP_SIZE:-4G}"
NODE_MAJOR="${NODE_MAJOR:-22}"

log() { printf '\n\033[1;34m==>\033[0m %s\n' "$1"; }

# --------------------------------------------------------------------- swap
# e2-micro has 1GB of RAM. Chromium plus WhatsApp Web sits right at that
# ceiling, so swap is what separates "slow but stable" from "OOM-killed
# halfway through login". This is the single most important step here.
if swapon --show | grep -q '/swapfile'; then
    log "Swap already active, skipping."
else
    log "Creating ${SWAP_SIZE} swap file"
    sudo fallocate -l "$SWAP_SIZE" /swapfile 2>/dev/null || \
        sudo dd if=/dev/zero of=/swapfile bs=1M count=4096 status=none
    sudo chmod 600 /swapfile
    sudo mkswap /swapfile >/dev/null
    sudo swapon /swapfile
    grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

# Prefer RAM, but do not refuse to swap when the browser spikes.
sudo sysctl -w vm.swappiness=10 >/dev/null
grep -q '^vm.swappiness' /etc/sysctl.conf || echo 'vm.swappiness=10' | sudo tee -a /etc/sysctl.conf >/dev/null

# ----------------------------------------------------------------- packages
log "Installing base packages"
sudo apt-get update -qq
sudo apt-get install -y -qq ca-certificates curl gnupg git

if ! command -v node >/dev/null || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt "$NODE_MAJOR" ]; then
    log "Installing Node.js ${NODE_MAJOR}.x"
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | sudo -E bash - >/dev/null
    sudo apt-get install -y -qq nodejs
else
    log "Node $(node -v) already installed, skipping."
fi

# Google Chrome Stable rather than Puppeteer's bundled download: it is the
# build whatsapp-web.js is exercised against, and apt keeps it patched. Emoji
# fonts matter too - WhatsApp chat names routinely contain them, and without
# the font they render as boxes.
log "Installing Google Chrome and fonts"
if ! command -v google-chrome >/dev/null; then
    curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
        | sudo gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg
    echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
        | sudo tee /etc/apt/sources.list.d/google-chrome.list >/dev/null
    sudo apt-get update -qq
fi
sudo apt-get install -y -qq \
    google-chrome-stable \
    fonts-liberation \
    fonts-noto \
    fonts-noto-color-emoji

# -------------------------------------------------------------- application
log "Installing npm dependencies in ${APP_DIR}"
cd "$APP_DIR"
# Skip Puppeteer's Chromium download - we installed Google Chrome above.
PUPPETEER_SKIP_DOWNLOAD=true npm ci --omit=dev

# ------------------------------------------------------------------ systemd
log "Installing the systemd service"
sudo cp "${APP_DIR}/deploy/whatsapp-poll-bot.service" /etc/systemd/system/pollbot.service
sudo sed -i "s|__APP_DIR__|${APP_DIR}|g; s|__APP_USER__|${APP_USER}|g" /etc/systemd/system/pollbot.service
sudo systemctl daemon-reload

log "Setup complete."
cat <<EOF

Next:

  1. Create your .env (it is gitignored, so it is not in the repo):
       cp ${APP_DIR}/.env.example ${APP_DIR}/.env
       nano ${APP_DIR}/.env

     MONGODB_URI and ADMIN_TOKEN are required. Add this VM's external IP to
     MongoDB Atlas -> Network Access, or the connection is refused.

  2. Check it without starting WhatsApp:
       cd ${APP_DIR} && node index.js --check

  3. Start it on boot:
       sudo systemctl enable --now pollbot
       journalctl -u pollbot -f

  4. From your LAPTOP, tunnel in and scan the QR code:
       gcloud compute ssh <instance> --zone=<zone> -- -L 3000:localhost:3000
     then open http://localhost:3000

  5. Wait for "Session backed up to MongoDB" before rebooting - the first
     backup happens ~60s after the scan, and a restart before it loses the
     session.

EOF
