#!/bin/sh
# Fail fast if a declared endpoint is not answering.
# E2E_REQUIRE_ENDPOINTS=1 (default) makes an unreachable endpoint fatal.
set -u
[ "${E2E_REQUIRE_ENDPOINTS:-1}" = "1" ] || { echo "preflight: skipped"; exit 0; }

fail=0
for name in EMBED RERANK CHAT; do
  var="E2E_${name}_BASEURL"
  url=$(eval "echo \${$var:-}")
  [ -n "$url" ] || continue
  base=$(echo "$url" | sed 's|/v1/*$||')
  if wget -q -T5 -O- "$base/health" >/dev/null 2>&1; then
    echo "preflight: $name ok ($base)"
  else
    echo "preflight: $name UNREACHABLE ($base)" >&2
    fail=1
  fi
done
exit $fail
