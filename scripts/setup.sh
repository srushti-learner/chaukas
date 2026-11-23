#!/usr/bin/env bash
# One-time local setup: virtualenv, dependencies, tests. Run from anywhere: bash scripts/setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."

PY=""
for c in python3.13 python3.12 python3.11 python3; do
  if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3,11) else 1)'; then PY="$c"; break; fi
done
if [ -z "$PY" ]; then
  echo "Need Python 3.11 or newer (FastAPI requires it). On a Mac with Homebrew: brew install python@3.13" >&2
  exit 1
fi
echo "Using $($PY --version) ($PY)"

[ -d .venv ] || "$PY" -m venv .venv
# shellcheck disable=SC1091
source .venv/bin/activate
python -m pip install -q --upgrade pip
python -m pip install -q -r requirements.txt
echo "Running tests..."
python -m pytest -q
echo
echo "Setup done. Next:"
echo "  source .venv/bin/activate"
echo "  export GEMINI_API_KEY=...   # from aistudio.google.com"
echo "  uvicorn chaukas.server:create_app --factory --port 8080"
echo "  open http://localhost:8080"
