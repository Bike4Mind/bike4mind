#!/usr/bin/env bash
# Fails when non-test TypeScript or JavaScript passes the deprecated Mongoose `new: true|false`
# option (findOneAndUpdate / findByIdAndUpdate / findOneAndReplace). Mongoose 9 warns on it at
# error level; use `returnDocument: 'after'|'before'`. Runs from repo-guards.sh (CI, `pnpm verify`,
# pre-push) and the husky pre-commit, which passes --staged to check the index.
#
# Usage: check-no-mongoose-new-option.sh [--staged]
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

source_args=()
case "${1:-}" in
  '') ;;
  --staged) source_args=(--cached) ;;
  *) echo "usage: check-no-mongoose-new-option.sh [--staged]" >&2; exit 2 ;;
esac

rc=0
matches=$(git grep ${source_args[@]+"${source_args[@]}"} -nE '(^|[^A-Za-z0-9_$.])new: *(true|false)([^A-Za-z0-9_]|$)' -- \
  '*.ts' '*.tsx' '*.mts' '*.cts' '*.js' '*.jsx' '*.mjs' '*.cjs' \
  ':(exclude,glob)**/*.test.*' ':(exclude,glob)**/*.spec.*' \
  ':(exclude,glob)**/__tests__/**' ':(exclude,glob)**/__test__/**') || rc=$?
if [ "$rc" -gt 1 ]; then
  echo "check-no-mongoose-new-option: git grep failed with exit $rc" >&2
  exit 2
fi

if [ -n "$matches" ]; then
  echo "$matches"
  echo "The Mongoose \`new\` option is deprecated; use returnDocument: 'after' (or 'before')."
  exit 1
fi

echo "No deprecated Mongoose new option in non-test source."
