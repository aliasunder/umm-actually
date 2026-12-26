#!/usr/bin/env bash
# Runs the backup job on the Node version that .nvmrc names.
. "$NVM_DIR/nvm.sh"
set -e
node_path="$(nvm which --silent)"
exec "$node_path" dist/backup/main.js
