#!/usr/bin/env bash
# Run this example against LOCAL builds of the TestChimp packages, before they are published.
#
#   scripts/local-link.sh
#   npm test
#
# What it does:
#   1. builds and `npm pack`s @testchimp/code-coverage, @testchimp/playwright and @testchimp/cli from local checkouts
#      into .local-link/ (git-ignored), then installs those tarballs here with --no-save, so package.json is untouched;
#   2. generates a git-ignored go.work that points the Go helper at a local testchimp-go-cover checkout, so go.mod
#      keeps the published-version `require` and a published-version build is not affected.
#
# Checkouts default to siblings of this repository; override with the variables below.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo="$(cd "$here/../.." && pwd)"
work="$(cd "$repo/.." && pwd)"

CODE_COVERAGE_DIR="${TC_CODE_COVERAGE_DIR:-$repo}"
PLAYWRIGHT_DIR="${TC_PLAYWRIGHT_DIR:-$work/playwright-testchimp-reporter}"
CLI_DIR="${TC_CLI_DIR:-$work/testchimp-mcp-client}"
GO_COVER_DIR="${TC_GO_COVER_DIR:-$work/testchimp-go-cover}"

for d in "$CODE_COVERAGE_DIR" "$PLAYWRIGHT_DIR" "$CLI_DIR" "$GO_COVER_DIR"; do
  [ -d "$d" ] || { echo "missing checkout: $d (set TC_CODE_COVERAGE_DIR, TC_PLAYWRIGHT_DIR, TC_CLI_DIR or TC_GO_COVER_DIR)" >&2; exit 1; }
done

out="$here/.local-link"
rm -rf "$out"
mkdir -p "$out"

pack() { # pack <dir> -> prints the tarball path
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

echo "Writing go.work (git-ignored) for the local Go helper..."
rm -f go.work go.work.sum
go work init . "$GO_COVER_DIR"

echo "Done. Next: npx playwright install chromium (once), then npm test."
