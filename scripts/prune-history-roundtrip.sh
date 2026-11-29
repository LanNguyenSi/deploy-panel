#!/usr/bin/env bash
# Round-trip check against a real Postgres: proves that the SQL of scripts/prune-history.sh
# reaches exactly the rows it documents. The stub test (prune-history.test.sh) pins the
# script's logic against a fake docker; this runs the REAL script against a real server, so a
# mistake in the window, the status condition or the cutoff fails here. Runs in CI against a
# throwaway Postgres 16 and can be run by hand against any scratch Postgres container; never
# point it at production.
#
# It creates one fresh database in the container (prune_drill; an existing database of that
# name is dropped), builds the schema of backend/prisma/schema.prisma in it with
# `prisma migrate diff --from-empty --to-schema-datamodel --script`, seeds four apps and an
# audit log, and runs the REAL script through a `docker` shim that maps
# `docker compose -f <file> exec -T db <cmd>` onto `docker exec -i <container> <cmd>`.
#
# Seed (ages in days before now; "rank" is the position among the app's deploys, newest first):
#   app p1: 2 recent success (1, 2), 3 old failed (95, 96, 97), 25 old success (100 .. 124).
#           Ranks 1 .. 20 are the 2 recent, the 3 failed and the 15 newest old success rows
#           (ages 100 .. 114). The 10 old success rows of ages 115 .. 124 are ranks 21 .. 30.
#   app p2: 5 old success (100 .. 104): all within its newest 20.
#   app p3: success at ages 1 .. 25, then 89 and 91: ranks 21 .. 27 are ages 21 .. 25, 89, 91.
#           Only the one aged 91 is older than 90 days.
#   app p4: 20 recent success (1 .. 20), then old failed (200 .. 202), rolled_back (203),
#           interrupted (204), running (205): ranks 21 .. 26, none of them success.
#   app p5: 19 recent success (1 .. 19), then three success rows p5-t0, p5-t1, p5-t2 with the
#           very same createdAt, 100 days back: ranks 20, 21, 22 by the tie break (id DESC), so
#           p5-t2 is rank 20 and kept, p5-t1 and p5-t0 are cleared.
#   audit_logs: rows aged 400, 200, 100 (old) and 1, 10 (recent).
# Expected with the defaults: exactly p1-s16 .. p1-s25 (10 rows), p3-a91, p5-t0 and p5-t1 lose
# their log (13 rows).
#
# Usage:
#   DRILL_PG_CONTAINER=<container of a postgres:16 started with user deploy_panel> \
#   scripts/prune-history-roundtrip.sh
# Run it from anywhere; it uses the checkout it lives in (needs `npm ci` done, for prisma).
# Exit 0: every check passed. Exit 1: a check failed or a step could not run.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
: "${DRILL_PG_CONTAINER:?set DRILL_PG_CONTAINER to the scratch Postgres container}"
DB=prune_drill
PG_ROLE=deploy_panel
TOTAL_DEPLOYS=110
# The rows that lose their log with the defaults, derived by hand from the seed above.
EXPECT_NULLED='p1-s16,p1-s17,p1-s18,p1-s19,p1-s20,p1-s21,p1-s22,p1-s23,p1-s24,p1-s25,p3-a91,p5-t0,p5-t1'

REAL_DOCKER="$(command -v docker)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin" "$WORK/tmp"
: > "$WORK/compose.yml"

# The shim answers only the compose calls the script makes.
cat > "$WORK/bin/docker" <<SHIM
#!/usr/bin/env bash
if [ "\$1" = compose ] && [ "\$2" = -f ]; then
  shift 3
  case "\$1" in
    ps) echo db; exit 0 ;;
    exec)
      shift
      [ "\$1" = -T ] && shift
      shift # service name
      exec "$REAL_DOCKER" exec -i "$DRILL_PG_CONTAINER" "\$@"
      ;;
  esac
fi
echo "roundtrip docker shim: unexpected call: \$*" >&2
exit 9
SHIM
chmod +x "$WORK/bin/docker"

sql() { # sql <database> <statement>: print the bare result
  "$REAL_DOCKER" exec -i -e PGOPTIONS='-c client_min_messages=warning' "$DRILL_PG_CONTAINER" \
    psql -v ON_ERROR_STOP=1 -U "$PG_ROLE" -d "$1" -tA -c "$2"
}
fail() { echo "prune-roundtrip: FAIL: $*" >&2; exit 1; }
expect() { # expect <label> <actual> <expected>
  [ "$2" = "$3" ] || fail "$1: got '$2', expected '$3'"
  echo "prune-roundtrip: ok: $1 = $3"
}
# run_prune [VAR=value ...] -- [args]: run the REAL script against the shim; sets rc and out_text
run_prune() {
  local envs=()
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  shift
  rc=0
  out_text="$(env PATH="$WORK/bin:$PATH" PRUNE_COMPOSE_FILE="$WORK/compose.yml" TMPDIR="$WORK/tmp" \
    PG_USER="$PG_ROLE" PG_DB="$DB" ${envs[@]+"${envs[@]}"} "$REPO_ROOT/scripts/prune-history.sh" "$@" 2>&1)" || rc=$?
}
nulled() { sql "$DB" "SELECT coalesce(string_agg(id, ',' ORDER BY id COLLATE \"C\"), '') FROM deploys WHERE log IS NULL"; }

# The script deletes data: refuse the production container. The name alone is not enough (a
# container may be addressed by id, or the stack started under another project name), so ask
# docker for the real name and the compose project label, and refuse the container named
# deploy-panel-db and every container of its compose project (or of COMPOSE_PROJECT_NAME).
guard_container() { # guard_container <container name or id>
  local info name project prod_project
  [ "$1" != deploy-panel-db ] || fail "refusing to run against the production container deploy-panel-db"
  info="$("$REAL_DOCKER" inspect -f '{{.Name}} {{index .Config.Labels "com.docker.compose.project"}}' "$1" 2> /dev/null)" \
    || fail "cannot inspect container $1; is DRILL_PG_CONTAINER a running container?"
  name="${info%% *}"
  project="${info#* }"
  [ "$project" != "$info" ] || project=""
  [ "$name" != /deploy-panel-db ] || fail "refusing to run against the production container deploy-panel-db"
  prod_project="$("$REAL_DOCKER" inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' deploy-panel-db 2> /dev/null)" || prod_project=""
  if [ -n "$project" ]; then
    [ "$project" != "$prod_project" ] || fail "refusing to run against $name: it belongs to the compose project '$project' of the production container deploy-panel-db"
    [ "$project" != "${COMPOSE_PROJECT_NAME:-}" ] || fail "refusing to run against $name: it belongs to the compose project '$project' (COMPOSE_PROJECT_NAME), the production stack"
  fi
}
guard_container "$DRILL_PG_CONTAINER"
[ "${ROUNDTRIP_GUARD_ONLY:-}" != 1 ] || { echo "prune-roundtrip: guard passed"; exit 0; }

echo "prune-roundtrip: creating the schema of backend/prisma/schema.prisma in a fresh database"
(cd "$REPO_ROOT/backend" && HOME="$WORK" npx prisma migrate diff --from-empty \
  --to-schema-datamodel prisma/schema.prisma --script) > "$WORK/schema.sql"
[ -s "$WORK/schema.sql" ] || fail "prisma produced an empty schema script"
sql postgres "DROP DATABASE IF EXISTS $DB" > /dev/null
sql postgres "CREATE DATABASE $DB OWNER $PG_ROLE" > /dev/null
"$REAL_DOCKER" exec -i "$DRILL_PG_CONTAINER" psql -v ON_ERROR_STOP=1 -q -U "$PG_ROLE" -d "$DB" < "$WORK/schema.sql" > /dev/null

echo "prune-roundtrip: seeding"
sql "$DB" "INSERT INTO servers (id, name, host, \"updatedAt\") VALUES ('prune-srv', 'prune', 'prune.example.invalid', now())" > /dev/null
for a in p1 p2 p3 p4 p5; do
  sql "$DB" "INSERT INTO apps (id, \"serverId\", name, path, \"updatedAt\") VALUES ('$a', 'prune-srv', 'app-$a', '/srv/$a', now())" > /dev/null
done
# ins <app> <id prefix> <status> <from> <to> <age offset>: one row per n in from..to, id
# <prefix><n, two digits>, aged n + offset days, with a non-null log.
ins() {
  sql "$DB" "INSERT INTO deploys (id, \"serverId\", \"appId\", status, log, \"createdAt\")
    SELECT '$2' || lpad(n::text, 2, '0'), 'prune-srv', '$1', '$3', 'log-$2' || lpad(n::text, 2, '0'),
           now() - make_interval(days => n + $6)
    FROM generate_series($4, $5) AS n" > /dev/null
}
ins p1 p1-r success 1 2 0
ins p1 p1-f failed 1 3 94
ins p1 p1-s success 1 25 99
ins p2 p2-s success 1 5 99
ins p3 p3-r success 1 20 0
ins p3 p3-m success 21 25 0
ins p3 p3-a success 89 89 0
ins p3 p3-a success 91 91 0
ins p4 p4-r success 1 20 0
ins p4 p4-f failed 1 3 199
ins p4 p4-b rolled_back 1 1 202
ins p4 p4-i interrupted 1 1 203
ins p4 p4-u running 1 1 204
ins p5 p5-r success 1 19 0
# One statement, so now() is the same for the three rows: identical createdAt.
sql "$DB" "INSERT INTO deploys (id, \"serverId\", \"appId\", status, log, \"createdAt\") VALUES
  ('p5-t0', 'prune-srv', 'p5', 'success', 'log-p5-t0', now() - interval '100 days'),
  ('p5-t1', 'prune-srv', 'p5', 'success', 'log-p5-t1', now() - interval '100 days'),
  ('p5-t2', 'prune-srv', 'p5', 'success', 'log-p5-t2', now() - interval '100 days')" > /dev/null
expect "p5 tied rows share one createdAt" "$(sql "$DB" "SELECT count(DISTINCT \"createdAt\") FROM deploys WHERE id LIKE 'p5-t%'")" 1
sql "$DB" "INSERT INTO audit_logs (id, action, \"createdAt\") VALUES
  ('au-400', 'deploy', now() - interval '400 days'),
  ('au-200', 'deploy', now() - interval '200 days'),
  ('au-100', 'deploy', now() - interval '100 days'),
  ('au-010', 'deploy', now() - interval '10 days'),
  ('au-001', 'deploy', now() - interval '1 day')" > /dev/null
expect "seeded deploys" "$(sql "$DB" 'SELECT count(*) FROM deploys')" "$TOTAL_DEPLOYS"
expect "seeded logs set" "$(sql "$DB" 'SELECT count(*) FROM deploys WHERE log IS NULL')" 0
expect "seeded audit rows" "$(sql "$DB" 'SELECT count(*) FROM audit_logs')" 5

echo "prune-roundtrip: dry run (no --yes) changes nothing"
run_prune -- ; [ "$rc" = 2 ] || fail "dry run exited $rc: $out_text"
grep -q 'would clear the log of 13 successful deploy' <<< "$out_text" || fail "dry run count: $out_text"
expect "logs cleared after the dry run" "$(nulled)" ""

echo "prune-roundtrip: a failing audit statement rolls the whole prune back"
sql "$DB" 'ALTER TABLE audit_logs RENAME TO audit_logs_moved' > /dev/null
run_prune PRUNE_AUDIT_DAYS=90 -- --yes
[ "$rc" = 1 ] || fail "expected exit 1 when the audit table is missing, got $rc: $out_text"
grep -q '^BEGIN$' <<< "$out_text" || fail "failed prune: the BEGIN of psql is not shown: $out_text"
grep -q '^UPDATE 13$' <<< "$out_text" || fail "failed prune: the UPDATE line of psql is not shown: $out_text"
if grep -qx 'COMMIT' <<< "$out_text"; then fail "failed prune: psql reported a COMMIT: $out_text"; fi
echo "prune-roundtrip: ok: the failed prune shows BEGIN and UPDATE 13 and no COMMIT"
sql "$DB" 'ALTER TABLE audit_logs_moved RENAME TO audit_logs' > /dev/null
expect "logs cleared after the failed prune" "$(nulled)" ""

echo "prune-roundtrip: --yes with the defaults (90 days, newest 20, audit untouched)"
run_prune -- --yes; [ "$rc" = 0 ] || fail "prune exited $rc: $out_text"
grep -q 'UPDATE 13' <<< "$out_text" || fail "expected 'UPDATE 13' in: $out_text"
expect "rows that lost their log" "$(nulled)" "$EXPECT_NULLED"
expect "deploys rows after the prune" "$(sql "$DB" 'SELECT count(*) FROM deploys')" "$TOTAL_DEPLOYS"
expect "non-success rows without a log" "$(sql "$DB" "SELECT count(*) FROM deploys WHERE status <> 'success' AND log IS NULL")" 0
expect "p1 failed logs" "$(sql "$DB" "SELECT count(*) FROM deploys WHERE \"appId\" = 'p1' AND status = 'failed' AND log LIKE 'log-p1-f%'")" 3
expect "p2 untouched" "$(sql "$DB" "SELECT count(*) FROM deploys WHERE \"appId\" = 'p2' AND log IS NOT NULL")" 5
expect "p3 rank 21 .. 25 and age 89 keep their logs" \
  "$(sql "$DB" "SELECT count(*) FROM deploys WHERE \"appId\" = 'p3' AND log IS NOT NULL")" 26
expect "p4 untouched (old rows are not success)" "$(sql "$DB" "SELECT count(*) FROM deploys WHERE \"appId\" = 'p4' AND log IS NOT NULL")" 26
expect "p1 newest 20 keep their logs" \
  "$(sql "$DB" "SELECT count(*) FROM (SELECT log FROM deploys WHERE \"appId\" = 'p1' ORDER BY \"createdAt\" DESC LIMIT 20) t WHERE log IS NULL")" 0
expect "p5 tie at rank 20 / 21: the kept row" "$(sql "$DB" "SELECT string_agg(id, ',' ORDER BY id COLLATE \"C\") FROM deploys WHERE \"appId\" = 'p5' AND log IS NOT NULL AND id LIKE 'p5-t%'")" "p5-t2"
expect "audit rows after the defaults" "$(sql "$DB" 'SELECT count(*) FROM audit_logs')" 5

echo "prune-roundtrip: a second run changes nothing"
run_prune -- --yes; [ "$rc" = 0 ] || fail "second prune exited $rc: $out_text"
grep -q 'UPDATE 0' <<< "$out_text" || fail "expected 'UPDATE 0' in: $out_text"
expect "rows without a log after the second run" "$(nulled)" "$EXPECT_NULLED"

echo "prune-roundtrip: a dry run with PRUNE_AUDIT_DAYS counts the audit rows and deletes none"
run_prune PRUNE_AUDIT_DAYS=90 --; [ "$rc" = 2 ] || fail "audit dry run exited $rc: $out_text"
grep -q 'would delete 3 audit log row(s)' <<< "$out_text" || fail "audit dry run count: $out_text"
expect "audit rows after the audit dry run" "$(sql "$DB" 'SELECT count(*) FROM audit_logs')" 5

echo "prune-roundtrip: PRUNE_AUDIT_DAYS deletes only the old audit rows"
run_prune PRUNE_AUDIT_DAYS=90 -- --yes; [ "$rc" = 0 ] || fail "audit prune exited $rc: $out_text"
grep -q 'DELETE 3' <<< "$out_text" || fail "expected 'DELETE 3' in: $out_text"
expect "audit rows left" "$(sql "$DB" "SELECT string_agg(id, ',' ORDER BY id COLLATE \"C\") FROM audit_logs")" "au-001,au-010"
expect "deploys rows after the audit prune" "$(sql "$DB" 'SELECT count(*) FROM deploys')" "$TOTAL_DEPLOYS"
expect "rows without a log after the audit prune" "$(nulled)" "$EXPECT_NULLED"

echo "prune-roundtrip: PRUNE_DEPLOY_LOG_DAYS moves the cutoff"
# A 120 day cutoff spares p3-a91 (91 days) and p1-s16 .. p1-s20 (115 .. 119 days). p1-s21 is
# seeded exactly 120 days back, so by the time the script runs it is already past the cutoff.
sql "$DB" "UPDATE deploys SET log = 'log-' || id WHERE log IS NULL" > /dev/null
run_prune PRUNE_DEPLOY_LOG_DAYS=120 -- --yes; [ "$rc" = 0 ] || fail "120 day prune exited $rc: $out_text"
expect "rows that lost their log with 120 days" "$(nulled)" "p1-s21,p1-s22,p1-s23,p1-s24,p1-s25"

echo "prune-roundtrip: the production container is refused"
if ( guard_container deploy-panel-db ) 2> "$WORK/guard.err"; then fail "guard_container accepted deploy-panel-db"; fi
grep -q 'production container' "$WORK/guard.err" || fail "guard_container failed for another reason: $(cat "$WORK/guard.err")"
echo "prune-roundtrip: ok: the production container is refused"

sql postgres "DROP DATABASE $DB" > /dev/null
echo "prune-roundtrip: PASSED"
