#!/usr/bin/env bash
set -euo pipefail

# Usage: migrate-ntt-pauser.sh <env> [runner flags...]
#
# Deploy NttPauser on Hydration: implementation and a proxy initialized with the emergency admin as
# owner and the live committee as members. Handing the managers' pauser role to it is a TC motion
# afterwards, printed by chopsticks/probes/_probeNttPauser.ts.
#
# Required env vars:
#   PK_HYDRATION  Hydration deployer (0x...), with an EVMAccounts.ContractDeployer slot
#
# Build the contracts first:
#   pnpm --filter @whm/contracts build

ENV=${1:?Usage: migrate-ntt-pauser.sh <env (prod|fork)>}
shift

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
TSX="$ROOT_DIR/node_modules/.bin/tsx"
RUNNER="$ROOT_DIR/migrations/run.ts"

if [ -f "$ROOT_DIR/.env" ]; then
  set -a
  source "$ROOT_DIR/.env"
  set +a
fi

if [ "$ENV" = "fork" ]; then
  PK_HYDRATION=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
fi

PK_HYDRATION=${PK_HYDRATION:?Missing PK_HYDRATION (Hydration EVM private key)}
export PK_HYDRATION

"$TSX" "$RUNNER" --migration ntt-pauser --env "$ENV" "$@"

if [ "$ENV" = "prod" ]; then
  node "$ROOT_DIR/scripts/ntt-pauser/verify-neckwork.mjs"
fi
