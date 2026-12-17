#!/usr/bin/env bash
# Fails when non-test TypeScript or JavaScript uses the MongoDB driver's client-side operation timeout
# (`timeoutMS`, `timeoutMode`). Runs from repo-guards.sh (CI, `pnpm verify`, pre-push) and the
# husky pre-commit, which passes --staged to check the index instead of the working tree.
#
# Usage: check-no-mongo-timeoutms.sh [--staged]
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

source_args=()
case "${1:-}" in
  '') ;;
  --staged) source_args=(--cached) ;;
  *) echo "usage: check-no-mongo-timeoutms.sh [--staged]" >&2; exit 2 ;;
esac

rc=0
matches=$(git grep ${source_args[@]+"${source_args[@]}"} -nwE 'timeoutMS|timeoutMode' -- \
  '*.ts' '*.tsx' '*.mts' '*.cts' '*.js' '*.jsx' '*.mjs' '*.cjs' \
  ':(exclude,glob)**/*.test.*' ':(exclude,glob)**/*.spec.*' \
  ':(exclude,glob)**/__tests__/**' ':(exclude,glob)**/__test__/**') || rc=$?
if [ "$rc" -gt 1 ]; then
  echo "check-no-mongo-timeoutms: git grep failed with exit $rc" >&2
  exit 2
fi

if [ -n "$matches" ]; then
  echo "$matches"
  echo "MongoDB timeoutMS/timeoutMode is not allowed (driver 6.22+/7.8+ ignore it); bound the work with maxTimeMS, maxCommitTimeMS, serverSelectionTimeoutMS, waitQueueTimeoutMS or socketTimeoutMS."
  exit 1
fi

echo "No MongoDB timeoutMS/timeoutMode in non-test source."
