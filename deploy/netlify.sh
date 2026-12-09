#!/usr/bin/env bash
# Checks and deploys Holon to the Netlify site this repo is linked to (`netlify link`).
#
#   deploy/netlify.sh            production
#   deploy/netlify.sh preview    a draft deploy at its own address, with its own data
#
# The type check, the tests and the build run first; any failure stops the deploy.
set -euo pipefail
cd "$(dirname "$0")/.."
npm run typecheck
npm test
npm run build
if [ "${1:-}" = "preview" ]; then
  netlify deploy --no-build --dir dist --functions netlify/functions
else
  netlify deploy --prod --no-build --dir dist --functions netlify/functions
fi
