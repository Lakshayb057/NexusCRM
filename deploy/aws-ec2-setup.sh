#!/usr/bin/env bash
set -euo pipefail

DOMAIN="${1:-}"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WEB_ROOT="/var/www/nexus-crm"

if [[ -z "$DOMAIN" ]]; then
  echo "Usage: bash deploy/aws-ec2-setup.sh <your-domain-or-duckdns>"
  echo "Example: bash deploy/aws-ec2-setup.sh nexuscrm.spikemarketingsolutions.in"
  exit 1
fi

if [[ ! -f "$APP_DIR/.env" ]]; then
  echo "ERROR: $APP_DIR/.env not found. Create .env with DATABASE_URL and secrets first."
  exit 1
fi

echo "==> 1. Ensuring 2GB swap space (protects npm install / Vite build on t3.micro)..."
if ! swapon --show | grep -q '/swapfile'; then
  if [[ ! -f /swapfile ]]; then
    sudo fallocate -l 2G /swapfile
    sudo chmod 600 /swapfile
    sudo mkswap /swapfile
  fi
  sudo swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

echo "==> 2. Installing system packages (Node.js 20, build tools, Nginx, Certbot, PM2)..."
sudo apt-get update -y
sudo apt-get install -y curl git build-essential python3 nginx certbot python3-certbot-nginx

if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 20 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

if ! command -v pm2 >/dev/null 2>&1; then
  sudo npm install -g pm2
fi

echo "==> 3. Installing backend dependencies and generating Prisma Client..."
cd "$APP_DIR"
npm install

echo "==> 4. Building React frontend (client/dist) for https://$DOMAIN..."
cd "$APP_DIR/client"
npm install
SITE_KEY_VAL="$(grep -E '^TURNSTILE_SITE_KEY=' "$APP_DIR/.env" | head -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d '\r' || true)"
VITE_API_URL="https://$DOMAIN/api" \
VITE_SERVER_URL="https://$DOMAIN" \
VITE_TURNSTILE_SITE_KEY="$SITE_KEY_VAL" \
npm run build

sudo mkdir -p "$WEB_ROOT"
sudo rm -rf "$WEB_ROOT"/*
sudo cp -r "$APP_DIR/client/dist/"* "$WEB_ROOT/"
sudo chmod -R a+rX "$WEB_ROOT"

echo "==> 5. Configuring Nginx (Frontend + API + Socket.IO) for $DOMAIN..."
sed "s/__DOMAIN__/$DOMAIN/g" "$APP_DIR/deploy/nginx-nexus-crm.conf" | sudo tee /etc/nginx/sites-available/nexus-crm >/dev/null
sudo ln -sf /etc/nginx/sites-available/nexus-crm /etc/nginx/sites-enabled/nexus-crm
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx

echo "==> 6. Starting/reloading Nexus CRM backend with PM2..."
cd "$APP_DIR"
pm2 startOrReload "$APP_DIR/ecosystem.config.cjs" --env production --update-env
pm2 save

echo "==> 7. Enabling PM2 auto-start on server reboot..."
PM2_BIN="$(which pm2)"
NODE_BIN_DIR="$(dirname "$(which node)")"
sudo env PATH="$PATH:$NODE_BIN_DIR" "$PM2_BIN" startup systemd -u "$USER" --hp "$HOME" || true

echo "==> 8. Ensuring HTTPS SSL certificate via Let's Encrypt..."
if sudo test -d "/etc/letsencrypt/live/$DOMAIN"; then
  sudo certbot --nginx -d "$DOMAIN" --redirect --keep-until-expiring --non-interactive --agree-tos
else
  sudo certbot --nginx -d "$DOMAIN" --redirect
fi

echo ""
echo "=========================================================="
echo "All-in-One Deployment complete!"
echo "  Web CRM : https://$DOMAIN"
echo "  Health  : curl -s https://$DOMAIN/health"
echo "=========================================================="
