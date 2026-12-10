#!/usr/bin/env bash
# Fails when a tracked file (content or path) matches the overlay-literal pattern
# and is not on the temporary allowlist in scripts/overlay-literals-allowlist.txt.
#
# The pattern is stored base64-encoded so this script, the allowlist and any
# test do not themselves contain the literals.
#
# The allowlist is explicit and temporary: it may only shrink. An entry that no
# longer matches is also an error, so removals must be reflected in the list.
# Entries are exact paths, or `re:<ERE>` for a full-path regex; blank lines and
# lines starting with # are ignored.
#
# Two vendored bundles (SKIP_FILES) and a few known false-positive tokens
# (BENIGN_RE, LOCK_BENIGN_RE) are exempted from the content scan below instead
# of being allowlisted. A candidate file that cannot be read or stripped fails.
#
# Usage: check-no-overlay-literals.sh [--list]
#   --list  print every tracked path that currently matches (after the skips),
#           one per line

set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

PATTERN_B64='KFtvT11bcFBdW3RUXVtpSV1baEhdW2FBXVtzU11baEhdW2lJXXxbcVFdW3VVXVthQV1bbk5dW3RUXVt1VV1bbU1dfFtpSV1bb09dW25OXVtxUV0oW15hLXpdfCQpfFtxUV1bdVVdW2JCXVtvT118W3FRXVthQV1bb09dW2FBXSk='
PATTERN=$(printf '%s' "$PATTERN_B64" | base64 -d)
ALLOWLIST="scripts/overlay-literals-allowlist.txt"

# Content scan exclusions, kept here rather than in the allowlist (which may only
# shrink). Path names are still checked everywhere, including for SKIP_FILES.
# Vendored third-party bundles, exact paths:
SKIP_FILES=(apps/client/public/scalar/scalar.standalone.js apps/client/public/static/lib/mathjs@11.x.js)
# Known false-positive tokens (a third-party package name and a first-party env
# var name), stripped before a file is re-tested, so a real literal elsewhere in
# the same file still fails.
BENIGN_RE='asn1-x509-post-quan[t]um|POT[I]ONQUEST'
# pnpm-lock.yaml only: integrity hashes are random base64 that can spell a short
# term. Anchored on the closing brace so text glued after a hash is not stripped.
LOCK_BENIGN_RE='integrity: sha[0-9]+-[A-Za-z0-9+/]+=*[}]'

# Prints each content-matching path. Fails closed: a candidate whose content
# cannot be read, stripped or re-tested is printed as a match.
content_matches() {
  local excludes=() f path re stripped rc=0 list
  for f in ${SKIP_FILES[@]+"${SKIP_FILES[@]}"}; do excludes+=(":(exclude,literal)$f"); done
  list=$(mktemp) || {
    echo "ERROR: mktemp failed" >&2
    return 2
  }
  # C locale throughout: in a UTF-8 locale, regex matching and BSD sed skip or
  # reject bytes that are not valid UTF-8, which would drop a real match.
  LC_ALL=C git -c core.quotePath=false grep -z -lIE -e "$PATTERN" -- . ${excludes[@]+"${excludes[@]}"} > "$list" || rc=$?
  if [ "$rc" -gt 1 ]; then
    rm -f "$list"
    echo "ERROR: git grep failed with exit $rc" >&2
    return 2
  fi
  while IFS= read -r -d '' path; do
    re=$BENIGN_RE
    case "$path" in pnpm-lock.yaml | */pnpm-lock.yaml) re+="|$LOCK_BENIGN_RE" ;; esac
    if stripped=$(LC_ALL=C sed -E "s#${re}##g" "./$path"); then
      rc=0
      LC_ALL=C grep -qE -e "$PATTERN" <<< "$stripped" || rc=$?
      [ "$rc" -eq 1 ] && continue
    fi
    printf '%s\n' "$path"
  done < "$list"
  rm -f "$list"
}

all_matches() {
  local content tracked names
  content=$(content_matches) || return
  tracked=$(git -c core.quotePath=false ls-files) || return
  names=$(LC_ALL=C grep -E -e "$PATTERN" <<< "$tracked") || [ $? -eq 1 ] || return 2
  printf '%s\n%s\n' "$content" "$names" | { grep -v '^$' || [ $? -eq 1 ]; } | sort -u
}

if [ "${1:-}" = "--list" ]; then
  all_matches
  exit
fi

patterns=()
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in '' | '#'*) continue ;; esac
  patterns+=("$line")
done < "$ALLOWLIST"

entry_matches() {
  case "$1" in
    're:'*) [[ "$2" =~ ^(${1#re:})$ ]] ;;
    *) [ "$1" = "$2" ] ;;
  esac
}

allowed() {
  local p
  for p in ${patterns[@]+"${patterns[@]}"}; do
    entry_matches "$p" "$1" && return 0
  done
  return 1
}

violations=""
matches=$(all_matches)
while IFS= read -r path; do
  [ -z "$path" ] && continue
  allowed "$path" || violations+="$path"$'\n'
done <<< "$matches"

stale=""
for p in ${patterns[@]+"${patterns[@]}"}; do
  hit=0
  while IFS= read -r path; do
    entry_matches "$p" "$path" && { hit=1; break; }
  done <<< "$matches"
  [ "$hit" -eq 0 ] && stale+="$p"$'\n'
done

status=0
if [ -n "$violations" ]; then
  echo "ERROR: tracked files match the overlay-literal pattern and are not allowlisted:"
  printf '%s' "$violations" | sed 's/^/  /'
  echo ""
  echo "Remove the literal from these files. Do not extend $ALLOWLIST."
  status=1
fi
if [ -n "$stale" ]; then
  echo "ERROR: $ALLOWLIST has entries that no longer match anything:"
  printf '%s' "$stale" | sed 's/^/  /'
  echo ""
  echo "Delete these entries so the allowlist keeps shrinking."
  status=1
fi
if [ "$status" -eq 0 ]; then
  echo "No unallowlisted overlay literals in tracked files."
fi
exit "$status"
