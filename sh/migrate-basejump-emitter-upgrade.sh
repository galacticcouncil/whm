#!/usr/bin/env bash
set -euo pipefail

# Usage: migrate-basejump-emitter-upgrade.sh <env> [runner flags...]
#
# Deploy the BasejumpEmitter implementation on Ethereum for the live emitter proxy. The upgrade
# (upgradeToAndCall with setMinNetAmount) is owner-gated and the owner is the Ethereum TC Safe, so
# step 001 records the calldata; step 002 checks the result once the Safe has executed it.
#
# Arguments:
#   <env>   Environment context: prod | fork
#
# Required env vars (set in shell or root .env):
#   PK_ETHEREUM  Ethereum deployer (0x...)
#
# Example:
#   PK_ETHEREUM=0x... ./sh/migrate-basejump-emitter-upgrade.sh prod

ENV=${1:?Usage: migrate-basejump-emitter-upgrade.sh <env (prod|fork)>}
shift

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
TSX="$ROOT_DIR/node_modules/.bin/tsx"
RUNNER="$ROOT_DIR/migrations/run.ts"

# Load root .env if present (for PK overrides etc.)
if [ -f "$ROOT_DIR/.env" ]; then
  set -a
  source "$ROOT_DIR/.env"
  set +a
fi

if [ "$ENV" = "fork" ]; then
  PK_ETHEREUM=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
fi

PK_ETHEREUM=${PK_ETHEREUM:?Missing PK_ETHEREUM}

export PK_ETHEREUM

# The action deploys contracts/out, so build it from this checkout first.
(cd "$ROOT_DIR/contracts" && forge build)

"$TSX" "$RUNNER" --migration basejump-emitter-upgrade --env "$ENV" "$@"
