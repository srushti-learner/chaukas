#!/usr/bin/env bash
# Double-click this in Finder to run Chaukas at http://localhost:8080 (same as `npm install` once, then `npm start`).
# Close the Terminal window (or press Ctrl+C) to stop it.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.homebrew/bin:$PATH"
# shellcheck disable=SC1091
[ -s "$HOME/.nvm/nvm.sh" ] && source "$HOME/.nvm/nvm.sh" >/dev/null 2>&1

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Install the LTS from https://nodejs.org, or run: brew install node"
  read -r -p "Press Return to close." _; exit 1
fi

if [ ! -d node_modules ] || [ package.json -nt node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  echo "Installing what the app needs to run (first run or after an update)..."
  # --omit=dev skips the test and typecheck tools; run a plain `npm install` when you want `npm test`.
  if ! npm install --omit=dev --no-audit --no-fund; then
    echo; echo "npm install failed. Read the message above."; read -r -p "Press Return to close." _; exit 1
  fi
fi

PORT="${PORT:-8080}"
if command -v lsof >/dev/null && lsof -i ":$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Something is already running on port $PORT. Close the other Chaukas window first."
  read -r -p "Press Return to close." _; exit 1
fi
# Open the browser once the server answers.
( for _ in $(seq 1 60); do
    if curl -s -o /dev/null "http://localhost:$PORT/"; then
      command -v open >/dev/null && open "http://localhost:$PORT/"; exit 0
    fi
    sleep 0.5
  done ) &
export PORT
exec npm start
