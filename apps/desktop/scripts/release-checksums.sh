#!/usr/bin/env bash
# Signs and checks SHA256SUMS.txt with the release key; install.sh verifies the same signature.
#   release-checksums.sh sign <dir>     needs DESKTOP_RELEASE_SIGNING_KEY (PEM, ECDSA P-256) and DESKTOP_RELEASE_PUBLIC_KEY
#   release-checksums.sh verify <dir>   needs DESKTOP_RELEASE_PUBLIC_KEY
# DESKTOP_RELEASE_PUBLIC_KEY is the base64 SPKI DER that scripts/distribution.py bakes into install.sh.
set -euo pipefail
usage='usage: release-checksums.sh sign|verify <dir>'
command=${1:?$usage}
dir=${2:?$usage}
key=${DESKTOP_RELEASE_PUBLIC_KEY:-}
key=${key//[[:space:]]/}
if ! [[ "$key" =~ ^MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE[A-Za-z0-9+/]{86}==$ ]]; then
  echo 'DESKTOP_RELEASE_PUBLIC_KEY must be a base64 SPKI ECDSA P-256 public key' >&2
  exit 1
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Built exactly as install.sh builds it.
{
  echo '-----BEGIN PUBLIC KEY-----'
  printf '%s\n' "$key" | fold -w 64
  echo '-----END PUBLIC KEY-----'
} >"$work/release-key.pem"

verify() {
  [ -f "$dir/SHA256SUMS.txt.sig" ] || { echo 'SHA256SUMS.txt.sig is missing' >&2; exit 1; }
  openssl dgst -sha256 -verify "$work/release-key.pem" -signature "$dir/SHA256SUMS.txt.sig" \
    "$dir/SHA256SUMS.txt" >/dev/null 2>&1 ||
    { echo 'SHA256SUMS.txt.sig does not verify under DESKTOP_RELEASE_PUBLIC_KEY' >&2; exit 1; }
  echo 'Verified: SHA256SUMS.txt.sig'
}

case "$command" in
  sign)
    [ -n "${DESKTOP_RELEASE_SIGNING_KEY:-}" ] || { echo 'DESKTOP_RELEASE_SIGNING_KEY is empty' >&2; exit 1; }
    (umask 077 && printf '%s\n' "$DESKTOP_RELEASE_SIGNING_KEY" >"$work/signing-key.pem")
    # openssl's own messages are dropped: they are the only output derived from the private key.
    derived=$(openssl pkey -in "$work/signing-key.pem" -pubout -outform DER 2>/dev/null | base64 | tr -d '\n') || derived=''
    if [ "$derived" != "$key" ]; then
      echo 'DESKTOP_RELEASE_SIGNING_KEY is not the private half of DESKTOP_RELEASE_PUBLIC_KEY' >&2
      exit 1
    fi
    openssl dgst -sha256 -sign "$work/signing-key.pem" -out "$dir/SHA256SUMS.txt.sig" "$dir/SHA256SUMS.txt" 2>/dev/null ||
      { echo 'Could not sign SHA256SUMS.txt' >&2; exit 1; }
    verify
    ;;
  verify) verify ;;
  *) echo "$usage" >&2; exit 1 ;;
esac
