#!/usr/bin/env bash
# Run this example against LOCAL builds of the TestChimp packages, before they are published.
#
#   scripts/local-link.sh
#   npm test
#
# What it does: builds and `npm pack`s @testchimp/code-coverage, @testchimp/playwright and @testchimp/cli from local
# checkouts (one after the other) into .local-link/ (git-ignored), then installs those tarballs here with --no-save,
# so package.json is untouched. Kotlin needs no helper library: the server only runs with the JaCoCo agent.
#
# Checkouts default to siblings of this repository; override with the variables below.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo="$(cd "$here/../.." && pwd)"
work="$(cd "$repo/.." && pwd)"

CODE_COVERAGE_DIR="${TC_CODE_COVERAGE_DIR:-$repo}"
PLAYWRIGHT_DIR="${TC_PLAYWRIGHT_DIR:-$work/playwright-testchimp-reporter}"
CLI_DIR="${TC_CLI_DIR:-$work/testchimp-mcp-client}"

for d in "$CODE_COVERAGE_DIR" "$PLAYWRIGHT_DIR" "$CLI_DIR"; do
  [ -d "$d" ] || { echo "missing checkout: $d (set TC_CODE_COVERAGE_DIR, TC_PLAYWRIGHT_DIR or TC_CLI_DIR)" >&2; exit 1; }
done

out="$here/.local-link"
rm -rf "$out"
mkdir -p "$out"

pack() { # pack <dir> -> prints the tarball file name
  local dir="$1"
  (cd "$dir" && npm run build >&2 && npm pack --pack-destination "$out" --silent | tail -n 1)
}

echo "Building and packing local packages..."
cc_tgz="$out/$(pack "$CODE_COVERAGE_DIR")"
pw_tgz="$out/$(pack "$PLAYWRIGHT_DIR")"
cli_tgz="$out/$(pack "$CLI_DIR")"

echo "Installing into $here ..."
cd "$here"
npm install --no-save --no-audit --no-fund "$cc_tgz" "$pw_tgz" "$cli_tgz"

echo "Done. Next: npx playwright install chromium (once), then npm test."
