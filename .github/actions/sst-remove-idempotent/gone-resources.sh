#!/usr/bin/env bash
#
# gone-resources.sh < sst-remove-output
#
# Prints the state names to drop for every resource whose own error says AWS
# no longer has it, one per line. SST prints each failure as
#   |  Error  <parent> <type> -> <name> <type>
# followed by the provider message. A normal resource is named <name> in
# state, but an SST dynamic resource carries its type as a suffix
# (frontendAssetFiles.sst.aws.BucketFiles), and `sst state remove` matches the
# name exactly, so both spellings are printed.
set -uo pipefail

awk '
  function flush(   t) {
    if (name != "" && name ~ /^[A-Za-z0-9_.-]+$/ && tolower(msg) ~ gone) {
      print name
      if (type ~ /^[A-Za-z0-9_:.\/-]+$/) { t = type; gsub(":", ".", t); print name "." t }
    }
    name = ""; type = ""; msg = ""; open = 0
  }
  BEGIN { gone = "notfound|not found|does not exist|was not active|nosuch|no longer exists|could not be found" }
  /^\|[ \t]+Error/ {
    flush()
    line = $0
    if (sub(/.*→ /, "", line) == 0) sub(/^\|[ \t]+Error[ \t]+/, "", line)
    split(line, f, " ")
    name = f[1]; type = f[2]; open = 1
    next
  }
  open && ($0 ~ /^\|/ || $0 ~ /^[ \t]*$/ || $0 ~ /^✕/) { flush(); next }
  open { msg = msg " " $0 }
  END { flush() }
' | sort -u
