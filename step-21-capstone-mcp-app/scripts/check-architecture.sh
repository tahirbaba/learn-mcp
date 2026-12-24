#!/usr/bin/env bash
# Checks the boundaries (from step 17) in ARCHITECTURE.md on every change (CI runs it).
#
# Each rule searches src/ for something that may only appear in the files the rule allows,
# and prints the rule, file and line of every hit outside them. Any hit fails the check.
# It also fails (never passes) if src/ or an allowed file is missing, or a search errors.
#
# What it CANNOT catch (a text search is not a type checker):
#   - code that reaches the same thing indirectly: a helper that re-exports the pg Client,
#     a KV namespace passed around as a variable, a secret copied into another variable
#   - a wrong key or object name built with the right helper but the wrong input
#   - SQL in a query file that forgets org_id = $1 (test/query-check.test.ts covers that)
#   - anything in widgets/, scripts/ or test/, which the rules do not cover
# Run from the step folder: bash scripts/check-architecture.sh
set -uo pipefail
cd "$(dirname "$0")/.."

SRC=src
failed=0

[ -d "$SRC" ] || { echo "FAIL: $SRC/ is missing, so nothing can be checked."; exit 2; }

# rule "<id and name>" "<extended regex>" "<allowed file>..." 
rule() {
  local name="$1" pattern="$2"; shift 2
  local allowed=("$@") file
  for file in ${allowed[@]+"${allowed[@]}"}; do
    [ -f "$file" ] || { echo "FAIL [$name]: allowed file $file is missing; fix the rule or the code."; failed=1; }
  done
  local hits status
  hits=$(grep -rnE --include='*.ts' --include='*.tsx' "$pattern" "$SRC")
  status=$?
  if [ "$status" -gt 1 ]; then echo "FAIL [$name]: the search itself failed (grep exit $status)."; failed=1; return; fi
  local bad=""
  while IFS= read -r hit; do
    [ -z "$hit" ] && continue
    local path="${hit%%:*}" ok=0
    for file in ${allowed[@]+"${allowed[@]}"}; do [ "$path" = "$file" ] && ok=1; done
    # A comment line that only mentions the thing is not a use of it.
    local code="${hit#*:*:}"
    [[ "$code" =~ ^[[:space:]]*(//|\*|/\*) ]] && ok=1
    [ "$ok" -eq 0 ] && bad+="$hit"$'\n'
  done <<< "$hits"
  if [ -n "$bad" ]; then
    echo "FAIL [$name]:"
    printf '%s' "$bad" | sed -E 's/^([^:]+):([0-9]+):(.*)$/  \1 line \2: \3/'
    failed=1
  else
    echo "ok   [$name]"
  fi
}

rule "A1 only the tenant module imports the database driver" \
  "^import[[:space:]]+[^t].*from[[:space:]]+[\"']pg[\"']|^import[[:space:]]+\{.*from[[:space:]]+[\"']pg[\"']|require\([\"']pg[\"']\)" \
  src/tenant/db.ts
rule "A2 only the tenant module opens a transaction or sets the tenant" \
  "set_config|[\"'\`]BEGIN[\"'\`; ]|new Client\(" \
  src/tenant/db.ts
rule "A3 only the settings module touches the settings KV namespace" \
  "SETTINGS_CACHE" \
  src/company/settings.ts
rule "A4 Durable Objects are reached only by a name from tenantObjectName" \
  "getByName\(|idFromName\(|idFromString\(|newUniqueId\(" \
  src/state/limits.ts
rule "A5 only auth and confirmations read BETTER_AUTH_SECRET" \
  "BETTER_AUTH_SECRET" \
  src/auth/auth.ts src/security/confirm.ts
rule "A6 no tool input takes a company or user ID" \
  "\b(org_?id|orgId|user_?id|userId|company_?id|companyId|tenant_?id|tenantId)\??[[:space:]]*:[[:space:]]*z\."
# The capstone's own rule: stock is the sum of its movements, so only the inventory query
# registry writes a stock movement or changes a purchase order's status.
rule "A9 only the inventory registry writes stock movements or purchase-order status" \
  "INTO[[:space:]]+stock_movements|UPDATE[[:space:]]+purchase_orders" \
  src/inventory/queries.ts

# A4 part two: the one place that names a Durable Object must use the tenant helper.
if ! grep -qE "getByName\(tenantObjectName\(" src/state/limits.ts; then
  echo "FAIL [A4 Durable Objects are reached only by a name from tenantObjectName]: src/state/limits.ts no longer calls getByName(tenantObjectName(...))."
  failed=1
fi

if [ "$failed" -ne 0 ]; then echo "Architecture check FAILED. See ARCHITECTURE.md."; exit 1; fi
echo "Architecture check passed (7 rules)."
