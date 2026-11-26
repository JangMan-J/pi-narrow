#!/usr/bin/env bash
# Point node_modules at the fork checkout's (../pi by default), which `.fork/install-tests.sh` installs and builds.
# Everything this package imports (@earendil-works/* workspace packages, typebox, vitest, typescript) lives there.
set -euo pipefail
cd "$(dirname "$0")/.."
fork="${PI_FORK_DIR:-../pi}"
[[ -d "$fork/node_modules" ]] || { echo "link-fork: $fork has no node_modules; run $fork/.fork/install-tests.sh first" >&2; exit 1; }
[[ -d "$fork/packages/durable/dist" ]] || { echo "link-fork: $fork is not built; run $fork/.fork/install-tests.sh first" >&2; exit 1; }
[[ -d "$fork/packages/virtual-models/dist" ]] || { echo "link-fork: $fork/packages/virtual-models is not built; run $fork/.fork/install-tests.sh first" >&2; exit 1; }
if [[ -e node_modules && ! -L node_modules ]]; then rm -rf node_modules; fi
ln -sfn "$fork/node_modules" node_modules
echo "node_modules -> $fork/node_modules"
