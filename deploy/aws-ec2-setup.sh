#!/usr/bin/env bash
set -euo pipefail

DOMAIN="${1:-}"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ -z "$DOMAIN" ]]; then
  echo "Usage: bash deploy/aws-ec2-setup.sh <your-domain-or-duckdns>"
  echo "Example: bash deploy/aws-ec2-setup.sh nexus-crm.duckdns.org"
  exit 1
fi

if [[ ! -f "$APP_DIR/.env" ]]; then
  echo "ERROR: $APP_DIR/.env not found. Create .env with DATABASE_URL and secrets first."
  exit 1
fi

echo "==> 1. Ensuring 2GB swap space (protects npm install / prisma on small EC2 instances)..."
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

echo "==> 3. Installing Node dependencies and generating Prisma Client..."
cd "$APP_DIR"
npm install

echo "==> 4. Configuring Nginx reverse proxy for $DOMAIN..."
sed "s/__DOMAIN__/$DOMAIN/g" "$APP_DIR/deploy/nginx-nexus-crm.conf" | sudo tee /etc/nginx/sites-available/nexus-crm >/dev/null
sudo ln -sf /etc/nginx/sites-available/nexus-crm /etc/nginx/sites-enabled/nexus-crm
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx

echo "==> 5. Starting Nexus CRM backend with PM2..."
pm2 startOrReload "$APP_DIR/ecosystem.config.cjs" --env production
pm2 save

echo "==> 6. Enabling PM2 auto-start on server reboot..."
PM2_BIN="$(which pm2)"
NODE_BIN_DIR="$(dirname "$(which node)")"
sudo env PATH="$PATH:$NODE_BIN_DIR" "$PM2_BIN" startup systemd -u "$USER" --hp "$HOME" || true

echo "==> 7. Issuing free HTTPS SSL certificate via Let's Encrypt..."
sudo certbot --nginx -d "$DOMAIN" --redirect

echo ""
echo "=========================================================="
echo "Deployment complete! Test health endpoint:"
echo "  curl -s https://$DOMAIN/health"
echo "=========================================================="
