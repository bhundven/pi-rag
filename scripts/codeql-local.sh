#!/usr/bin/env bash
# CodeQL, locally, with the same suite CI runs — so a finding is a pre-push failure rather than a
# surprise on the security tab a day later.
#
# `docs/SPEC.md` §8 lists this row and issue #34 records that it did not exist: the gate claimed CodeQL
# ran locally with `security-and-quality`, which is the worst kind of claim because a local run with a
# different suite reports "0 findings" on code CI rejects.
#
# Usage:
#   scripts/codeql-local.sh              # analyse, print findings, fail if there are any
#   scripts/codeql-local.sh --keep-db    # keep the database for `codeql database analyze` by hand
#
# Requires the CodeQL CLI on PATH (`codeql version`). It is deliberately not a package.json dependency:
# it is a ~1 GB bundle with its own updater, and a devDependency would make `npm ci` pay for it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB="${CODEQL_DB:-${TMPDIR:-/tmp}/pi-rag-codeql-db}"
SARIF="${CODEQL_SARIF:-${TMPDIR:-/tmp}/pi-rag-codeql.sarif}"
KEEP_DB=0
for arg in "$@"; do
  case "$arg" in
    --keep-db) KEEP_DB=1 ;;
    *) echo "codeql-local: unknown argument $arg" >&2; exit 2 ;;
  esac
done

if ! command -v codeql >/dev/null; then
  echo "codeql-local: the CodeQL CLI is not on PATH — install it from https://github.com/github/codeql-cli-binaries/releases" >&2
  echo "codeql-local: CI still runs it, so a finding will be reported there; this is the local half of the same check" >&2
  exit 3
fi

# The suite name is the contract with CI: `.github/workflows/codeql.yml` uses `security-and-quality`.
SUITE="codeql/javascript-queries:codeql-suites/javascript-security-and-quality.qls"

echo "codeql-local: creating database in $DB"
rm -rf "$DB"
codeql database create "$DB" \
  --language=javascript-typescript \
  --source-root "$ROOT" \
  --overwrite \
  --quiet

echo "codeql-local: analysing with security-and-quality"
codeql database analyze "$DB" "$SUITE" \
  --format=sarif-latest \
  --output "$SARIF" \
  --quiet

if [ "$KEEP_DB" -eq 0 ]; then rm -rf "$DB"; fi

# The findings, named the way a fix needs them: rule, file, line, message. A bare count is not actionable.
# shellcheck disable=SC2016 # the script is JavaScript: $ and backticks are not meant to expand here
node --input-type=module -e '
const fs = await import("node:fs");
const sarif = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const results = (sarif.runs ?? []).flatMap((run) => {
  const rules = new Map((run.tool?.driver?.rules ?? []).map((rule) => [rule.id, rule]));
  return (run.results ?? []).map((result) => {
    const rule = rules.get(result.ruleId ?? "");
    const level =
      rule?.properties?.["security-severity"] !== undefined
        ? `security ${rule.properties["security-severity"]}`
        : (result.level ?? "warning");
    const where = (result.locations ?? [])[0]?.physicalLocation ?? {};
    const line = where.region?.startLine ?? "?";
    return `${result.ruleId} [${level}] ${where.artifactLocation?.uri ?? "?"}:${line}\n    ${(result.message?.text ?? "").split("\n")[0]}`;
  });
});
if (results.length === 0) {
  process.stdout.write("codeql-local: no findings\n");
  process.exit(0);
}
process.stdout.write(`codeql-local: ${results.length} finding(s)\n`);
for (const entry of results) process.stdout.write(`  ${entry}\n`);
process.stdout.write(`codeql-local: full SARIF at ${process.argv[2]}\n`);
process.exit(1);
' "$SARIF" "$SARIF"
