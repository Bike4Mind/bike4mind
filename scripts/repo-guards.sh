#!/usr/bin/env bash
# The checks of ci.yml's `repo-guards` job except actionlint, shared with `pnpm verify` and the
# pre-push hook (scripts/verify-affected.mjs). Needs only bash, git, node and python3.
#
#   bash scripts/repo-guards.sh [--base <rev>] [--head <rev>]
#
#   --base  what the changed-lines checks diff against. Default: git merge-base HEAD origin/main.
#           Empty scans every tracked file under GitHub Actions, as in scripts/resolve-guard-base.sh;
#           locally it skips the checks that need a base, since a full scan fails on main's history.
#   --head  the change tip for the migration-id check. Empty skips that check, as CI does outside
#           pull_request. Default: HEAD.
#
# Runs every check in parallel (they are independent and mostly wait on I/O), prints each result
# in order, then repeats each failure's output and exits 1.
# actionlint stays a CI step: a local version other than CI's pinned one would fail pushes on
# workflows the change never touched.
set -o pipefail

usage() {
  echo "usage: repo-guards.sh [--base <rev>] [--head <rev>]" >&2
  exit 2
}

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

base=
base_set=
head=HEAD
while [ $# -gt 0 ]; do
  case "$1" in
    --base) [ $# -ge 2 ] || usage; base=$2; base_set=1; shift 2 ;;
    --base=*) base=${1#--base=}; base_set=1; shift ;;
    --head) [ $# -ge 2 ] || usage; head=$2; shift 2 ;;
    --head=*) head=${1#--head=}; shift ;;
    *) usage ;;
  esac
done

if [ -z "$base_set" ] && ! base=$(git merge-base HEAD origin/main 2>/dev/null); then
  echo "repo-guards: no merge-base with origin/main." >&2
  base=
fi

gha=
[ "${GITHUB_ACTIONS:-}" = true ] && gha=1

nobase=
[ -z "$gha" ] && [ -z "$base" ] && nobase='no base; pass --base or fetch origin/main'

logs=$(mktemp -d) || exit 1
trap 'rm -rf "$logs"' EXIT

failed=()
count=0
labels=()
commands=()
skipped=()

# check <label> <command...>: starts the check in the background; report() collects it.
check() {
  local label=$1
  shift
  count=$((count + 1))
  labels[count]=$label
  commands[count]="$*"
  (
    start=$SECONDS
    "$@" >"$logs/$count.log" 2>&1
    echo "$? $((SECONDS - start))" >"$logs/$count.status"
  ) &
}

skip() {
  count=$((count + 1))
  labels[count]=$1
  skipped[count]=$2
}

# Waits for every check, then prints the results in the order they were declared.
report() {
  wait
  local i status took
  for ((i = 1; i <= count; i++)); do
    if [ -n "${skipped[i]:-}" ]; then
      printf 'skip         %s (%s)\n' "${labels[i]}" "${skipped[i]}"
      continue
    fi
    read -r status took <"$logs/$i.status"
    if [ -n "$gha" ]; then
      echo "::group::${labels[i]} (${took}s)"
      cat "$logs/$i.log"
      echo "::endgroup::"
    fi
    if [ "$status" -eq 0 ]; then
      printf 'ok    %4ss  %s\n' "$took" "${labels[i]}"
    else
      printf 'FAIL  %4ss  %s\n' "$took" "${labels[i]}"
      [ -n "$gha" ] && echo "::error title=Repo Guards / ${labels[i]}::${commands[i]} exited $status"
      failed+=("$i|${labels[i]}|${commands[i]}")
    fi
  done
}

# check_with_base <label> <command...>: skipped locally when there is no base.
check_with_base() {
  if [ -n "$nobase" ]; then skip "$1" "$nobase"; else check "$@"; fi
}

# The python unittest suites below test scripts under scripts/ (and one .github action). Locally
# they run only when the change touches scripts/ or .github/; CI, a local run with no base, and a
# base git cannot diff against always run them.
suites_reason=
if [ -z "$gha" ] && [ -n "$base" ] && changed=$(git diff --no-renames --name-only "$base" 2>/dev/null) &&
  untracked=$(git ls-files --others --exclude-standard 2>/dev/null); then
  if ! printf '%s\n%s\n' "$changed" "$untracked" | grep -qE '^(scripts|\.github)/'; then
    suites_reason='nothing under scripts/ or .github/ changed; CI runs it'
  fi
fi

# check_suite <label> <command...>: skipped locally when the change cannot reach the suite.
check_suite() {
  if [ -n "$suites_reason" ]; then skip "$1" "$suites_reason"; else check "$@"; fi
}

check no-baseapi bash scripts/check-no-baseapi.sh
check contract-gate bash scripts/check-contract-gate.sh
# CI's default is the event's base sha. Locally the origin/main tip would read entries main dropped
# after this branch forked as growth.
if [ -n "$gha" ]; then
  check provider-call-inventory node scripts/check-provider-call-inventory.mjs
else
  check_with_base provider-call-inventory node scripts/check-provider-call-inventory.mjs --base "$base"
fi
check user-lookup-projection node scripts/check-user-lookup-projection.mjs
check no-mongo-timeoutms bash scripts/check-no-mongo-timeoutms.sh
check no-mongoose-new-option node scripts/check-no-mongoose-new-option.mjs
check no-overlay-literals bash scripts/check-no-overlay-literals.sh
# Mirrors the husky pre-commit guard so a `--no-verify` bypass is still caught.
check_with_base no-control-bytes bash scripts/check-no-control-bytes.sh --changed "$base"
# Added lines only, so the em-dashes already on main do not gate anything.
check_with_base no-smart-punctuation bash scripts/check-no-smart-punctuation.sh --changed "$base"
# Linux cannot see a casing collision in the checkout, so this checks the tracked paths directly.
check no-case-collisions bash scripts/check-no-case-collisions.sh
if [ -n "$head" ]; then
  check_with_base migration-ids node scripts/check-migration-ids.mjs --base "$base" --head "$head"
else
  skip migration-ids 'no --head'
fi
check deploy-contract python3 scripts/check-deploy-contract.py
check no-run-interpolation python3 scripts/check-no-run-interpolation.py
# ComposeIntegrationTests self-skip without docker, but a local docker lacking the compose plugin
# fails them, so they run on CI's runner only.
preflight_env=()
[ -n "$gha" ] && preflight_env=(B4M_PREFLIGHT_COMPOSE_TESTS=1)
check_suite selfhost-preflight-tests env "${preflight_env[@]}" \
  python3 -m unittest discover -v -s scripts -p 'test_selfhost_production_preflight.py'
check_suite selfhost-backup-tests python3 -m unittest discover -v -s scripts -p 'test_selfhost_backup.py'
check_suite selfhost-chunk-pipeline-tests python3 -m unittest discover -v -s scripts -p 'test_verify_selfhost_chunk_pipeline.py'
check_suite native-openapi-drift-tests python3 -m unittest discover -v -s scripts -p 'test_check_native_openapi_drift.py'
check_suite playwright-install-tests python3 -m unittest discover -v -s scripts -p 'test_install_playwright_chromium.py'
# CI sets DENY_ACCOUNT_IDS and DENY_BRAND_DOMAINS; unset, those two categories are skipped.
# Locally tracked files only, so a scratch file cannot fail a push; CI's checkout has no others.
account_ids_args=()
[ -z "$gha" ] && account_ids_args=(--tracked)
check no-account-ids bash scripts/check-no-account-ids.sh "${account_ids_args[@]}"
if [ -f scripts/check-export-ignore.sh ]; then
  check export-ignore bash scripts/check-export-ignore.sh
else
  skip export-ignore 'check-export-ignore.sh absent in a post-cut snapshot'
fi

report

if [ ${#failed[@]} -eq 0 ]; then
  echo "repo-guards: all checks passed."
  exit 0
fi

# The groups above already carried any workflow commands; this repeat must not annotate twice.
token="repo-guards-$$-$RANDOM"
[ -n "$gha" ] && echo "::stop-commands::$token"
for entry in "${failed[@]}"; do
  index=${entry%%|*}
  rest=${entry#*|}
  echo
  echo "=== FAILED: ${rest%%|*} (${rest#*|})"
  cat "$logs/$index.log"
done
[ -n "$gha" ] && echo "::$token::"
echo
echo "repo-guards: ${#failed[@]} check(s) failed."
exit 1
