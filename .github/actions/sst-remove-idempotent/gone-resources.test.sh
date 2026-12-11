#!/usr/bin/env bash
# Fixture self-test for gone-resources.sh.
#
# Usage: bash .github/actions/sst-remove-idempotent/gone-resources.test.sh

set -uo pipefail

SCRIPT="$(cd "$(dirname "$0")" && pwd)/gone-resources.sh"
PASSED=0
FAILED=0

# Usage: check <name> <expected output> <sst output>
check() {
  local name="$1" expected="$2" input="$3" actual
  actual=$(printf '%s\n' "$input" | bash "$SCRIPT")
  if [ "$actual" = "$expected" ]; then
    echo "PASS: $name"
    PASSED=$((PASSED + 1))
  else
    echo "FAIL: $name"
    echo "  expected: $(printf '%s' "$expected" | tr '\n' ' ')"
    echo "  actual:   $(printf '%s' "$actual" | tr '\n' ' ')"
    FAILED=$((FAILED + 1))
  fi
}

BUCKET_ERR='|  Error       frontend sst:aws:Nextjs → frontendAssetFiles sst:aws:BucketFiles
operation error S3: DeleteObject, https response error StatusCode: 404, RequestID: BRRK5NX3E7PY0GZC, api error NoSuchBucket: The specified bucket does not exist
'
LISTENER_ERR='|  Error       alb aws:lb/loadBalancer:LoadBalancer → listener aws:lb/listener:Listener
deleting ELBv2 Listener: ListenerNotFound: One or more listeners not found
'
BUSY_ERR='|  Error       vpc aws:ec2/vpc:Vpc → albSecurityGroup aws:ec2/securityGroup:SecurityGroup
deleting Security Group: DependencyViolation: resource sg-0abc has a dependent object
'

check "dynamic resource gives both state names" \
  "frontendAssetFiles
frontendAssetFiles.sst.aws.BucketFiles" \
  "$BUCKET_ERR"

check "failure summary repeating the same lines adds nothing" \
  "frontendAssetFiles
frontendAssetFiles.sst.aws.BucketFiles" \
  "$BUCKET_ERR
✕  Failed

frontend sst:aws:Nextjs → frontendAssetFiles sst:aws:BucketFiles
operation error S3: DeleteObject, api error NoSuchBucket: The specified bucket does not exist"

check "regular resource also gets the plain name" \
  "listener
listener.aws.lb/listener.Listener" \
  "$LISTENER_ERR"

check "a failure that is not a not-found is left alone" "" "$BUSY_ERR"

check "not-found text on another resource does not condemn this one" \
  "listener
listener.aws.lb/listener.Listener" \
  "${BUSY_ERR}
${LISTENER_ERR}"

check "message of a gone resource does not leak into the next error" \
  "frontendAssetFiles
frontendAssetFiles.sst.aws.BucketFiles" \
  "${BUCKET_ERR}
${BUSY_ERR}"

check "not-found text outside any error line is ignored" "" \
  "|  Deleted     queue aws:sqs/queue:Queue
Stage not found
${BUSY_ERR}"

check "no errors" "" "|  Deleted     queue aws:sqs/queue:Queue"

echo
echo "passed: $PASSED  failed: $FAILED"
[ "$FAILED" -eq 0 ]
