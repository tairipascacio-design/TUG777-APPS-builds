#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# TUG777 — Script de Despliegue Autónomo en Ubuntu Server (22.04 / 24.04)
# ==============================================================================

APP_DIR="${APP_DIR:-/opt/tug777-standalone}"
PB_VERSION="${PB_VERSION:-0.25.9}"
PB_PORT="${PB_PORT:-8090}"
NODE_MAJOR="${NODE_MAJOR:-22}"

echo ">>> [TUG777] Preparando directorios en ${APP_DIR}..."
sudo mkdir -p "${APP_DIR}/projects" "${APP_DIR}/keys" "${APP_DIR}/artifacts" "${APP_DIR}/data" "${APP_DIR}/pb_data"
sudo chown -R "$USER":"$USER" "${APP_DIR}"

echo ">>> [TUG777] Instalando dependencias base del sistema (git, curl, unzip, OpenJDK 17)..."
sudo apt-get update -y
sudo apt-get install -y git curl unzip openjdk-17-jdk gradle

if ! command -v node >/dev/null 2>&1; then
  echo ">>> [TUG777] Instalando Node.js ${NODE_MAJOR}..."
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | sudo -E bash -
  sudo apt-get install -y nodejs
fi

if ! command -v pm2 >/dev/null 2>&1; then
  echo ">>> [TUG777] Instalando PM2 global..."
  sudo npm install -g pm2
fi

if [ ! -f "${APP_DIR}/pocketbase" ]; then
  echo ">>> [TUG777] Descargando PocketBase v${PB_VERSION}..."
  ARCH=$(dpkg --print-architecture)
  PB_ARCH="amd64"
  [ "${ARCH}" = "arm64" ] && PB_ARCH="arm64"
  curl -fsSL "https://github.com/pocketbase/pocketbase/releases/download/v${PB_VERSION}/pocketbase_${PB_VERSION}_linux_${PB_ARCH}.zip" -o /tmp/pb.zip
  unzip -o /tmp/pb.zip -d "${APP_DIR}"
  rm -f /tmp/pb.zip
  chmod +x "${APP_DIR}/pocketbase"
fi

if [ ! -f ".env" ] && [ -f ".env.example" ]; then
  cp .env.example .env
  chmod 600 .env
  echo ">>> [TUG777] Archivo .env inicializado con permisos 600. Completa tus credenciales."
fi

echo ">>> [TUG777] Instalando dependencias npm y compilando frontend..."
npm install
npm run build

echo ">>> [TUG777] Iniciando servicios con PM2..."
pm2 start deploy/ecosystem.config.cjs
pm2 save

echo ">>> [TUG777] Despliegue completado. Accede al panel en http://$(hostname -I | awk '{print $1}'):${PORT:-3000}"
