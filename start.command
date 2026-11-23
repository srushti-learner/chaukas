#!/usr/bin/env bash
# Double-click this in Finder to run Chaukas as a web app at http://localhost:8080.
# First run sets everything up (a minute or two). Close the Terminal window (or press Ctrl+C) to stop.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.homebrew/bin:$PATH"

if [ ! -x .venv/bin/python ]; then
  echo "First run: setting up Chaukas..."
  if ! bash scripts/setup.sh; then
    echo; echo "Setup failed. Read the message above."; read -r -p "Press Return to close." _; exit 1
  fi
fi
# shellcheck disable=SC1091
source .venv/bin/activate

# Your Gemini key lives in secrets.env (never committed to git).
if [ -f secrets.env ]; then set -a; source secrets.env; set +a; fi
if [ -z "${GEMINI_API_KEY:-}${GOOGLE_API_KEY:-}" ]; then
  echo
  echo "No Gemini key yet: the page will open, but pressing Start shows an error."
  echo "To add one: open secrets.env in this folder, paste your key after GEMINI_API_KEY=, save, and run this again."
  echo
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
echo "Chaukas is starting at http://localhost:$PORT   (close this window to stop it)"
exec uvicorn chaukas.server:create_app --factory --host 127.0.0.1 --port "$PORT"
