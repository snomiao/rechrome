#!/usr/bin/env bash
# DEV-ONLY: regenerate the committed vendor-src/ inputs from the lib/ submodules.
# Run this whenever the playwright-cli / playwright-core fork changes, then commit vendor-src/.
#
# vendor-src/ (committed) decouples publishing from a heavy playwright build: the release CI does
# not check out submodules or build playwright-core — scripts/vendor-cli.sh just unpacks these.
#
#   vendor-src/playwright-core.tgz   <- npm-packed patched playwright-core (honors its .npmignore)
#   vendor-src/playwright-cli.js     <- thin multi-tab CLI wrapper
#   vendor-src/SOURCE                <- the lib/ commits it was built from (checked by
#                                       scripts/check-vendor-src.sh at release)
#
# Normally run by .github/workflows/refresh-vendor.yml, which bumps the pins to the forks' main and
# opens a PR whenever a fork moved.
#
# Requires the lib/ submodules checked out and playwright-core already built.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CORE_SRC="$ROOT/lib/playwright/packages/playwright-core"
WRAPPER_SRC="$ROOT/lib/playwright-cli/playwright-cli.js"
SRC="$ROOT/vendor-src"

if [[ ! -f "$WRAPPER_SRC" || ! -f "$CORE_SRC/lib/tools/cli-client/program.js" ]]; then
  echo "refresh-vendor-src: missing lib/ submodules or unbuilt playwright-core" >&2
  echo "  expected: $WRAPPER_SRC" >&2
  echo "       and: $CORE_SRC/lib/tools/cli-client/program.js" >&2
  exit 1
fi

# The wrapper must load the playwright-core packed next to it: vendor/ ships no `playwright` package.
# A fork sync once replaced it with upstream's `require('playwright/lib/cli/client/program')`, and
# rechrome@1.39.0 shipped a CLI that could not start ("Cannot find module 'playwright/...'").
if ! grep -q "require('playwright-core/lib/tools/cli-client/program')" "$WRAPPER_SRC"; then
  echo "refresh-vendor-src: $WRAPPER_SRC does not load playwright-core/lib/tools/cli-client/program;" >&2
  echo "  the fork lost rechrome's wrapper (re-apply it in snomiao/playwright-cli). Not refreshing." >&2
  exit 1
fi

rm -rf "$SRC"
mkdir -p "$SRC"
cp "$WRAPPER_SRC" "$SRC/playwright-cli.js"
# The Apache License wants these two in every copy. They are in the fork's top folder only: playwright's own release script
# copies them into each package, which git ignores there.
cp "$ROOT/lib/playwright/LICENSE" "$ROOT/lib/playwright/NOTICE" "$CORE_SRC/"
TGZ="$(cd "$CORE_SRC" && npm pack --pack-destination "$SRC" --silent | tail -1)"
mv "$SRC/$TGZ" "$SRC/playwright-core.tgz"
for sub in playwright playwright-cli; do
  echo "$sub $(git -C "$ROOT/lib/$sub" rev-parse HEAD)"
done > "$SRC/SOURCE"

echo "refresh-vendor-src: wrote vendor-src/playwright-core.tgz ($(du -h "$SRC/playwright-core.tgz" | cut -f1)) + playwright-cli.js"
echo "  -> commit vendor-src/ so the release picks it up"
