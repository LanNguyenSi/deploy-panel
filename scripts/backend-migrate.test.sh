#!/usr/bin/env bash
# Tests for backend/scripts/migrate.sh and backend/backend-entrypoint.sh against
# a real Postgres and the real Prisma CLI installed in node_modules (npm ci at
# the repository root). Every scenario creates its own database, so the
# decision of the start-time migration step is checked on the four states a
# production database can be in:
#
#   fresh (empty) database          -> all migrations applied
#   already migrated                -> idempotent re-run
#   from before migrations, equal   -> baseline recorded as applied, data kept
#   from before migrations, differs -> refused, database untouched
#
# "Equal" and "differs" mean: compared with backend/prisma/baseline.prisma, the
# frozen schema of the baseline migration, never with the current schema.prisma.
# The scenarios that tell the two apart run the script from a scratch copy of
# the migrations folder (every committed migration) with one extra migration (a
# nullable column on servers) and a schema.prisma extended by the same column;
# nothing of it is committed.
#
# A history table without a finished migration is the other group of scenarios:
# next to tables it is refused (exit 1), unless another process holds Prisma's
# migration advisory lock (exit 3, the entrypoint retries); in an empty database
# the interrupted baseline of a killed start (the only open row, no error, no
# step) is marked as rolled back and every migration applied, and every other
# open row is left alone. A finished history without the baseline, next to
# tables, is refused; one with the baseline and extra finished migrations is not.
#
# plus the entrypoint's retry loop (database not ready, then ready; never
# ready; a definitive failure is not retried), its validation of
# MIGRATE_MAX_ATTEMPTS and MIGRATE_RETRY_DELAY, and every "could not check"
# branch of migrate.sh, driven through PRISMA_CLI with a stub that passes
# through to the real CLI except for one injected failure.
#
# Needs a Postgres 13+ server and psql, or Docker with a container to exec into.
#   MIGRATE_TEST_PG         server URL without a database name
#                           (default postgresql://postgres:postgres@127.0.0.1:5432),
#                           the CI service container
#   MIGRATE_TEST_PG_CONTAINER  when psql is not installed: name of a running
#                           Postgres container; SQL then runs through
#                           `docker exec <name> psql -U postgres`
#   MIGRATE_TEST_SH         shell that runs the scripts (default sh); the image
#                           runs busybox ash, CI's sh is dash
#
# Usage: bash scripts/backend-migrate.test.sh

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
BASELINE=20261029120000_baseline
PG="${MIGRATE_TEST_PG:-postgresql://postgres:postgres@127.0.0.1:5432}"
PG="${PG%/}"
PG_CONTAINER="${MIGRATE_TEST_PG_CONTAINER:-}"
SH_BIN="${MIGRATE_TEST_SH:-sh}"
RUN_ID="mt$$"
SCHEMA=backend/prisma/schema.prisma
BASELINE_SCHEMA=backend/prisma/baseline.prisma
PRISMA="${REPO_ROOT}/node_modules/.bin/prisma"

if [ ! -x "${PRISMA}" ]; then
  echo "node_modules/.bin/prisma not found: run npm ci at the repository root first" >&2
  exit 2
fi

# sql <database> <statement>: runs one statement, prints the unaligned result.
sql() {
  if [ -n "${PG_CONTAINER}" ]; then
    docker exec -i "${PG_CONTAINER}" psql -U postgres -d "$1" -v ON_ERROR_STOP=1 -At -c "$2"
  else
    psql "${PG}/$1" -v ON_ERROR_STOP=1 -At -c "$2"
  fi
}

DBS=()
new_db() { # new_db <suffix>: creates the database, sets DB and URL
  DB="${RUN_ID}_$1"
  sql postgres "CREATE DATABASE ${DB}" >/dev/null || { echo "cannot create database ${DB} (is Postgres reachable at ${PG}?)" >&2; exit 2; }
  DBS+=("${DB}")
  URL="${PG}/${DB}"
}
cleanup() {
  local d
  for d in "${DBS[@]:-}"; do
    [ -n "${d}" ] && sql postgres "DROP DATABASE IF EXISTS ${d} WITH (FORCE)" >/dev/null 2>&1
  done
  [ -n "${LOW_ROLE:-}" ] && sql postgres "DROP ROLE IF EXISTS ${LOW_ROLE}" >/dev/null 2>&1
  [ -n "${LATE_PID:-}" ] && kill "${LATE_PID}" 2>/dev/null
  [ -n "${HOLD_PID:-}" ] && kill "${HOLD_PID}" 2>/dev/null
  # WORK_DIR is the exact directory mktemp printed below, holding only this run's files.
  [ -n "${WORK_DIR:-}" ] && [ -d "${WORK_DIR}" ] && rm -rf "${WORK_DIR}"
}
trap cleanup EXIT
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/backend-migrate-test.XXXXXX")" || exit 2
OUT_FILE="${WORK_DIR}/out"
: > "${OUT_FILE}"
STUB="${WORK_DIR}/prisma-stub.sh"
STUB_COUNT="${WORK_DIR}/stub-count"
cat > "${STUB}" <<'STUBEOF'
#!/bin/sh
# Test stub for PRISMA_CLI: passes every call through to the real CLI ($STUB_REAL)
# except the STUB_FAIL_NTH-th call (or every call when it is "all") whose first
# two arguments equal STUB_FAIL_KEY, e.g. "migrate diff" or "db execute": that
# call prints an error and exits 1. Before the STUB_BEFORE_NTH-th call whose first
# two arguments equal STUB_BEFORE_KEY it runs the bash script STUB_BEFORE_HOOK: a
# state change that lands between two probes of the script under test.
if [ "$1 $2" = "${STUB_BEFORE_KEY:-}" ]; then
  b=$(cat "$STUB_COUNT.before" 2>/dev/null || echo 0)
  b=$((b + 1))
  echo "$b" > "$STUB_COUNT.before"
  if [ "$b" -eq "${STUB_BEFORE_NTH}" ]; then
    bash "$STUB_BEFORE_HOOK" </dev/null >/dev/null 2>&1 || { echo "stub: the before-hook failed" >&2; exit 99; }
  fi
fi
if [ "$1 $2" = "${STUB_FAIL_KEY:-}" ]; then
  n=$(cat "$STUB_COUNT" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "$STUB_COUNT"
  if [ "${STUB_FAIL_NTH}" = all ] || [ "$n" -eq "${STUB_FAIL_NTH}" ]; then
    echo "stub: injected failure on call $n of '$1 $2'" >&2
    exit 1
  fi
fi
exec "$STUB_REAL" "$@"
STUBEOF
chmod +x "${STUB}"
# stub_on <"command words"> <nth|all>: PRISMA_CLI becomes the stub until stub_off.
stub_on() {
  rm -f "${STUB_COUNT}" "${STUB_COUNT}.before"
  export PRISMA_CLI="${STUB}" STUB_REAL="${PRISMA}" STUB_COUNT STUB_FAIL_KEY="$1" STUB_FAIL_NTH="$2"
}
stub_off() { unset PRISMA_CLI STUB_REAL STUB_FAIL_KEY STUB_FAIL_NTH STUB_BEFORE_KEY STUB_BEFORE_NTH STUB_BEFORE_HOOK; }
# hook_on <nth> <bash code>: PRISMA_CLI becomes the stub until stub_off, and the code runs
# (as a bash script that knows sql, hold_lock and hold_writer, DB and LOCK_KEY) just before
# the nth `prisma db execute` call: a change between two probes of the script under test.
HOOK="${WORK_DIR}/before-hook.sh"
hook_on() {
  {
    echo '#!/usr/bin/env bash'
    printf 'PG=%q PG_CONTAINER=%q DB=%q LOCK_KEY=%q THIS_DB=%q HOLD_PID=\n' "${PG}" "${PG_CONTAINER}" "${DB}" "${LOCK_KEY}" "${THIS_DB}"
    declare -f sql wait_for_one hold_lock hold_writer
    echo "$2"
  } > "${HOOK}"
  rm -f "${STUB_COUNT}" "${STUB_COUNT}.before"
  export PRISMA_CLI="${STUB}" STUB_REAL="${PRISMA}" STUB_COUNT STUB_BEFORE_KEY="db execute" STUB_BEFORE_NTH="$1" STUB_BEFORE_HOOK="${HOOK}"
}

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL - $1"; [ -s "${OUT_FILE}" ] && sed 's/^/       | /' "${OUT_FILE}"; }

# run_migrate: runs migrate.sh against $URL from an unrelated directory (the
# script changes into the repository root itself); sets RC and OUT.
run_migrate() {
  (cd / && DATABASE_URL="${URL}" "${SH_BIN}" "${MIGRATE_SCRIPT:-${REPO_ROOT}/backend/scripts/migrate.sh}") >"${OUT_FILE}" 2>&1
  RC=$?
  OUT="$(cat "${OUT_FILE}")"
}
# run_entrypoint <args...>: runs the entrypoint from the repository root
# (the image's WORKDIR) with a short retry loop; sets RC and OUT.
run_entrypoint() {
  (cd "${REPO_ROOT}" && DATABASE_URL="${URL}" MIGRATE_MAX_ATTEMPTS="${ATTEMPTS:-3}" MIGRATE_RETRY_DELAY="${DELAY:-1}" \
    "${SH_BIN}" backend/backend-entrypoint.sh "$@") >"${OUT_FILE}" 2>&1
  RC=$?
  OUT="$(cat "${OUT_FILE}")"
}
# check <name> <condition...>: ok when the condition command succeeds.
check() { local name="$1"; shift; if "$@"; then ok "${name}"; else bad "${name}"; fi; }
has_text() { case "${OUT}" in *"$1"*) return 0 ;; *) return 1 ;; esac; }
lacks_text() { ! has_text "$1"; }
history_rows() { sql "${DB}" "SELECT count(*) FROM _prisma_migrations WHERE migration_name = '${BASELINE}' AND finished_at IS NOT NULL"; }
finished_rows() { sql "${DB}" "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL"; }
table_count() { sql "${DB}" "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'"; }
has_column() { test "$(sql "${DB}" "SELECT count(*) FROM information_schema.columns WHERE table_name = 'servers' AND column_name = '$1'")" = 1; }
has_history_table() { sql "${DB}" "SELECT to_regclass('public._prisma_migrations') IS NOT NULL"; }
# The migration lock Prisma Migrate takes around every command (advisory lock key).
LOCK_KEY=72707369
HOLD_PID=
# wait_for_one <query>: returns once the query answers 1 (a fixture is ready).
wait_for_one() {
  local i=0
  while [ "$(sql "${DB}" "$1" 2>/dev/null)" != 1 ]; do
    i=$((i + 1))
    if [ "${i}" -gt 100 ]; then echo "fixture: not ready: $1" >&2; exit 2; fi
    sleep 0.2
  done
}
# Locks and sessions are read for this database only: pg_locks and pg_stat_activity cover the
# whole server, and other databases on it may be in use.
THIS_DB="SELECT oid FROM pg_database WHERE datname = current_database()"
# hold_lock <seconds> [sql run just before the session ends]: a background session
# that holds the lock the way a start that is applying migrations does; returns
# once the lock is visible in pg_locks. release_lock ends it.
hold_lock() {
  sql "${DB}" "SELECT pg_advisory_lock(${LOCK_KEY}); SELECT pg_sleep($1); ${2:-SELECT 1}" >/dev/null 2>&1 &
  HOLD_PID=$!
  wait_for_one "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = ${LOCK_KEY} AND granted AND database = (${THIS_DB})"
}
release_lock() {
  sql "${DB}" "SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND objid = ${LOCK_KEY} AND granted AND database = (${THIS_DB})" >/dev/null 2>&1
  wait "${HOLD_PID}" 2>/dev/null
  HOLD_PID=
}
# hold_writer <seconds>: a background session with a write transaction open (it was assigned a
# transaction id) and no advisory lock, as a migration that runs with Prisma's lock disabled
# looks like. end_sessions ends it (and every other session of this database).
hold_writer() {
  sql "${DB}" "SELECT txid_current(), pg_sleep($1)" >/dev/null 2>&1 &
  HOLD_PID=$!
  wait_for_one "SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'transactionid' AND l.granted AND a.datname = current_database() AND a.pid <> pg_backend_pid()"
}
end_sessions() {
  sql "${DB}" "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()" >/dev/null 2>&1
  wait "${HOLD_PID}" 2>/dev/null
  HOLD_PID=
}
# db_state: the history rows (every column the script could change) and the number of application tables.
db_state() {
  sql "${DB}" "SELECT coalesce(string_agg(id || '|' || migration_name || '|' || coalesce(finished_at::text, '-') || '|' || coalesce(rolled_back_at::text, '-') || '|' || coalesce(logs, '-') || '|' || applied_steps_count, ',' ORDER BY id), 'none') FROM _prisma_migrations"
  sql "${DB}" "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'"
}
# schema_matches [schema file [root]]: the database equals the schema file.
schema_matches() { (cd "${2:-${REPO_ROOT}}" && "${PRISMA}" migrate diff --from-url "${URL}" --to-schema-datamodel "${1:-${SCHEMA}}" --exit-code >/dev/null 2>&1); }

# legacy_db <suffix> [schema file]: a database as the releases before migrations
# left it: a schema applied by prisma db push (only these fixtures use db push),
# one server row, no migration history. The schema is the frozen baseline
# (baseline.prisma) unless a second argument names another file.
legacy_db() {
  new_db "$1"
  (cd "${REPO_ROOT}" && DATABASE_URL="${URL}" "${PRISMA}" db push --schema "${2:-${BASELINE_SCHEMA}}" --skip-generate) >"${OUT_FILE}" 2>&1 \
    || { echo "fixture: prisma db push failed" >&2; cat "${OUT_FILE}" >&2; exit 2; }
  sql "${DB}" "INSERT INTO servers (id, name, host, status, \"updatedAt\") VALUES ('s1', 'prod', 'prod.example.test', 'unknown', now())" >/dev/null
}

# --- fresh database ----------------------------------------------------------
new_db fresh
run_migrate
check "fresh database: exit 0" test "${RC}" -eq 0
check "fresh database: takes the empty-database path" has_text "empty database, applying all migrations"
check "fresh database: baseline recorded and finished in _prisma_migrations" test "$(history_rows)" = 1
check "fresh database: tables match schema.prisma exactly" schema_matches
check "fresh database: servers table exists" test "$(sql "${DB}" "SELECT count(*) FROM servers")" = 0

# --- migrated database: idempotent -------------------------------------------
run_migrate
check "migrated database: exit 0" test "${RC}" -eq 0
check "migrated database: detects the migration history" has_text "migration history found"
check "migrated database: does not record the baseline again" test "$(history_rows)" = 1
check "migrated database: still matches schema.prisma" schema_matches

# --- from before migrations, equal to the baseline ---------------------------
legacy_db legacy
check "legacy fixture: tables exist and no migration history yet" test "$(has_history_table)" = f
run_migrate
check "legacy equal: exit 0" test "${RC}" -eq 0
check "legacy equal: baseline recorded as applied" has_text "recording the baseline migration ${BASELINE} as applied"
check "legacy equal: one finished baseline row" test "$(history_rows)" = 1
check "legacy equal: the existing row survived (baseline was not run)" test "$(sql "${DB}" "SELECT count(*) FROM servers")" = 1
run_migrate
check "legacy equal: second run is the idempotent path" has_text "migration history found"
check "legacy equal: second run keeps one baseline row" test "$(history_rows)" = 1

# --- from before migrations, differs from the schema -------------------------
legacy_db drifted
sql "${DB}" "ALTER TABLE servers ADD COLUMN legacy_note text" >/dev/null
sql "${DB}" "UPDATE servers SET legacy_note = 'keep me'" >/dev/null
run_migrate
check "legacy differs: exit 1" test "${RC}" -eq 1
check "legacy differs: says the schema differs from the baseline schema" has_text "differs from the baseline schema ${BASELINE_SCHEMA}"
check "legacy differs: shows the difference" has_text "legacy_note"
check "legacy differs: names the recovery and forbids db push" has_text "Do not run prisma db push"
check "legacy differs: no migration history created" test "$(has_history_table)" = f
check "legacy differs: rows untouched (count)" test "$(sql "${DB}" "SELECT count(*) FROM servers")" = 1
check "legacy differs: extra column and its data untouched" test "$(sql "${DB}" "SELECT legacy_note FROM servers")" = "keep me"

# --- database not reachable: retry, then fail --------------------------------
# A database that does not exist yet answers every check with an error (P1003),
# the same outcome as a server that is not accepting connections.
DB="${RUN_ID}_late"
URL="${PG}/${DB}"
DBS+=("${DB}")
run_migrate
check "database missing: migrate.sh exit 3 (could not check, nothing changed)" test "${RC}" -eq 3
check "database missing: says it could not tell" has_text "could not tell whether the database has a migration history"

ATTEMPTS=3 DELAY=1 run_entrypoint sh -c 'echo SERVER-STARTED'
check "never ready: entrypoint exits non-zero" test "${RC}" -ne 0
check "never ready: first attempt is retried" has_text "migration check attempt 1 failed, retrying in 1s"
check "never ready: second attempt is retried" has_text "migration check attempt 2 failed, retrying in 1s"
check "never ready: gives up after the last attempt" has_text "could not be checked after 3 attempts"
check "never ready: the server is not started" lacks_text "SERVER-STARTED"
check "never ready: the last line names the database as the cause" has_text "the database is not reachable, refuses the credentials, or another migration kept the migration lock"

# The database appears while the entrypoint is retrying.
(sleep 2; sql postgres "CREATE DATABASE ${DB}" >/dev/null 2>&1) &
LATE_PID=$!
ATTEMPTS=15 DELAY=1 run_entrypoint sh -c 'echo SERVER-STARTED'
wait "${LATE_PID}" 2>/dev/null
LATE_PID=
check "ready after retries: entrypoint exit 0" test "${RC}" -eq 0
check "ready after retries: at least one retry was logged" has_text "retrying in 1s"
check "ready after retries: migrations applied" has_text "Schema at the committed migrations"
check "ready after retries: baseline recorded" test "$(history_rows)" = 1
check "ready after retries: the server command runs last" has_text "SERVER-STARTED"

# --- the entrypoint on the other outcomes ------------------------------------
new_db entry_fresh
run_entrypoint sh -c 'echo SERVER-STARTED'
check "entrypoint, fresh database: starts the server, no retry needed" test "${RC}" -eq 0
check "entrypoint, fresh database: no retry logged" lacks_text "retrying in"
check "entrypoint, fresh database: server started" has_text "SERVER-STARTED"

legacy_db entry_drifted
sql "${DB}" "ALTER TABLE servers DROP COLUMN \"relayDir\"" >/dev/null
ATTEMPTS=5 DELAY=1 run_entrypoint sh -c 'echo SERVER-STARTED'
check "entrypoint, differing legacy database: exits non-zero" test "${RC}" -ne 0
check "entrypoint, differing legacy database: a definitive failure is not retried" lacks_text "retrying in"
check "entrypoint, differing legacy database: says so" has_text "Not retrying"
check "entrypoint, differing legacy database: server not started" lacks_text "SERVER-STARTED"
check "entrypoint, differing legacy database: untouched" test "$(has_history_table)" = f

# --- the baseline is compared with the frozen baseline schema ---------------
# A scratch copy of the migrations folder with one extra migration (a nullable
# column on servers) and a schema.prisma extended by the same column. The
# committed migrations after the baseline make schema.prisma differ from
# baseline.prisma already; the extra migration keeps the fixture independent of
# how many there are, and it is the one that tells apart a comparison with the
# baseline schema from one with the current schema.
FX_DIR="${WORK_DIR}/fx"
FX_SCRIPT="${FX_DIR}/backend/scripts/migrate.sh"
mkdir -p "${FX_DIR}/backend/scripts" "${FX_DIR}/backend/prisma/migrations/20261030000000_extra_note"
cp "${REPO_ROOT}/backend/scripts/migrate.sh" "${FX_SCRIPT}"
cp "${REPO_ROOT}/${BASELINE_SCHEMA}" "${FX_DIR}/${BASELINE_SCHEMA}"
COMMITTED=0
for m in "${REPO_ROOT}"/backend/prisma/migrations/*/; do
  cp -R "${m%/}" "${FX_DIR}/backend/prisma/migrations/"
  COMMITTED=$((COMMITTED + 1))
done
cp "${REPO_ROOT}/backend/prisma/migrations/migration_lock.toml" "${FX_DIR}/backend/prisma/migrations/"
awk '{ print } /^  sshKeyPath +String\?$/ { print "  extraNote String?" }' "${REPO_ROOT}/${SCHEMA}" > "${FX_DIR}/${SCHEMA}"
echo 'ALTER TABLE "servers" ADD COLUMN "extraNote" TEXT;' > "${FX_DIR}/backend/prisma/migrations/20261030000000_extra_note/migration.sql"
ln -s "${REPO_ROOT}/node_modules" "${FX_DIR}/node_modules"
check "extra-migration fixture: its schema.prisma differs from baseline.prisma" test "$(grep -c extraNote "${FX_DIR}/${SCHEMA}")" = 1
MIGRATE_SCRIPT="${FX_SCRIPT}"

legacy_db fx_baseline
run_migrate
check "extra migration, database at the baseline: exit 0 (baselined, then the extra migration applied)" test "${RC}" -eq 0
check "extra migration, database at the baseline: baseline recorded as applied" has_text "recording the baseline migration ${BASELINE} as applied"
check "extra migration, database at the baseline: every migration finished" test "$(finished_rows)" = "$((COMMITTED + 1))"
check "extra migration, database at the baseline: the extra column exists" has_column extraNote
check "extra migration, database at the baseline: data kept" test "$(sql "${DB}" "SELECT count(*) FROM servers")" = 1
check "extra migration, database at the baseline: now equals the extended schema.prisma" schema_matches "${SCHEMA}" "${FX_DIR}"

legacy_db fx_extended "${FX_DIR}/${SCHEMA}"
run_migrate
check "extra migration, no-history database equal to the extended schema: exit 1" test "${RC}" -eq 1
check "extra migration, extended no-history database: says it differs from the baseline schema" has_text "differs from the baseline schema ${BASELINE_SCHEMA}"
check "extra migration, extended no-history database: shows the extra column as the difference" has_text "extraNote"
check "extra migration, extended no-history database: no migration history created" test "$(has_history_table)" = f
check "extra migration, extended no-history database: row and column untouched" test "$(sql "${DB}" "SELECT count(*) FROM servers")$(has_column extraNote && echo c)" = 1c

new_db fx_fresh
run_migrate
check "extra migration, fresh database: exit 0" test "${RC}" -eq 0
check "extra migration, fresh database: every migration finished" test "$(finished_rows)" = "$((COMMITTED + 1))"
check "extra migration, fresh database: equals the extended schema.prisma" schema_matches "${SCHEMA}" "${FX_DIR}"

# A deployed database that has only the committed migrations in its history picks up the new migration.
new_db fx_upgrade
MIGRATE_SCRIPT=
run_migrate
check "upgrade: the repository's own migrations are applied" test "$(finished_rows)" = "${COMMITTED}"
MIGRATE_SCRIPT="${FX_SCRIPT}"
run_migrate
check "upgrade: exit 0" test "${RC}" -eq 0
check "upgrade: takes the migration-history path" has_text "migration history found"
check "upgrade: the extra migration is applied" test "$(finished_rows)$(has_column extraNote && echo c)" = "$((COMMITTED + 1))c"

legacy_db fx_nobaselinefile
mv "${FX_DIR}/${BASELINE_SCHEMA}" "${FX_DIR}/${BASELINE_SCHEMA}.off"
run_migrate
mv "${FX_DIR}/${BASELINE_SCHEMA}.off" "${FX_DIR}/${BASELINE_SCHEMA}"
check "baseline.prisma missing: exit 1" test "${RC}" -eq 1
check "baseline.prisma missing: says which file is missing" has_text "${BASELINE_SCHEMA} is missing"
check "baseline.prisma missing: database untouched" test "$(has_history_table)$(sql "${DB}" "SELECT count(*) FROM servers")" = f1
MIGRATE_SCRIPT=

# --- the baseline schema file matches the baseline migration ----------------
(cd "${REPO_ROOT}" && "${PRISMA}" migrate diff --from-empty --to-schema-datamodel "${BASELINE_SCHEMA}" --script) > "${WORK_DIR}/baseline-from-schema.sql" 2>"${OUT_FILE}"
if cmp -s "${WORK_DIR}/baseline-from-schema.sql" "${REPO_ROOT}/backend/prisma/migrations/${BASELINE}/migration.sql"; then
  ok "baseline.prisma produces ${BASELINE}/migration.sql byte for byte"
else
  bad "baseline.prisma no longer produces ${BASELINE}/migration.sql byte for byte (the frozen file drifted)"
fi

# --- history table without a finished migration ------------------------------
# What `prisma migrate` creates, so a stale or empty table looks real.
HISTORY_DDL='CREATE TABLE _prisma_migrations (id varchar(36) PRIMARY KEY NOT NULL, checksum varchar(64) NOT NULL, finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0)'
legacy_db stale_history
sql "${DB}" "${HISTORY_DDL}" >/dev/null
run_migrate
check "stale empty history table next to tables: exit 1" test "${RC}" -eq 1
check "stale empty history table: says no migration is finished" has_text "no migration is finished"
check "stale empty history table: the baseline SQL is not run (no failed row)" test "$(sql "${DB}" "SELECT count(*) FROM _prisma_migrations")" = 0
check "stale empty history table: application data untouched" test "$(sql "${DB}" "SELECT count(*) FROM servers")" = 1
check "stale empty history table: names the recovery and forbids db push" has_text "Do not run prisma db push"

legacy_db failed_history
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "INSERT INTO _prisma_migrations (id, checksum, migration_name) VALUES ('x', 'y', '${BASELINE}')" >/dev/null
run_migrate
check "history with only a failed row next to tables: exit 1" test "${RC}" -eq 1
check "history with only a failed row: refused before prisma migrate deploy" lacks_text "P3009"
check "history with only a failed row: the failed row is the only row" test "$(sql "${DB}" "SELECT count(*) FROM _prisma_migrations")" = 1

new_db empty_history
sql "${DB}" "${HISTORY_DDL}" >/dev/null
run_migrate
check "empty history table in an empty database: exit 0" test "${RC}" -eq 0
check "empty history table in an empty database: takes the deploy path" has_text "database has no tables; applying pending migrations"
check "empty history table in an empty database: baseline applied" test "$(history_rows)" = 1

legacy_db unreadable_history
sql "${DB}" "${HISTORY_DDL}" >/dev/null
stub_on "db execute" 3
run_migrate
stub_off
check "history unreadable (third probe fails): exit 3" test "${RC}" -eq 3
check "history unreadable: says so" has_text "could not read the migration history"
check "history unreadable: nothing changed" test "$(sql "${DB}" "SELECT count(*) FROM _prisma_migrations")$(sql "${DB}" "SELECT count(*) FROM servers")" = 01

# --- a history without a finished migration: another process, or a cut-off start --
# The baseline row as a start that was killed during the baseline leaves it: open
# (no finished_at, no rolled_back_at), no logs, no applied step. A baseline that
# failed with an SQL error has its error in logs.
OPEN_BASELINE="INSERT INTO _prisma_migrations (id, checksum, migration_name) VALUES ('x', 'y', '${BASELINE}')"
BASELINE_SUM="$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "${REPO_ROOT}/backend/prisma/migrations/${BASELINE}/migration.sql")"
FINISH_BASELINE="UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1, checksum = '${BASELINE_SUM}' WHERE migration_name = '${BASELINE}'"
# A finished migration this release does not know (a later release's).
FINISH_FOREIGN="INSERT INTO _prisma_migrations (id, checksum, migration_name, finished_at, applied_steps_count) VALUES ('f', 'y', '20271231000000_from_a_later_release', now(), 1)"

# Another process holds the migration lock while the history is unfinished and the tables are there
# (the other start is applying the baseline). No change, exit 3; the entrypoint retries until it is done.
legacy_db busy_history
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${OPEN_BASELINE}" >/dev/null
BEFORE="$(db_state)"
hold_lock 30
run_migrate
check "lock held, history unfinished, tables: exit 3" test "${RC}" -eq 3
check "lock held, history unfinished, tables: says another migration is running" has_text "another migration is running"
check "lock held, history unfinished, tables: nothing changed" test "$(db_state)" = "${BEFORE}"
release_lock
run_migrate
check "lock free again, history still unfinished, tables: exit 1 (the stale state)" test "${RC}" -eq 1
check "lock free again: says no migration is finished" has_text "no migration is finished"
check "lock free again: nothing changed" test "$(db_state)" = "${BEFORE}"

legacy_db busy_retry
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${OPEN_BASELINE}" >/dev/null
hold_lock 4 "${FINISH_BASELINE}"
ATTEMPTS=15 DELAY=1 run_entrypoint sh -c 'echo SERVER-STARTED'
release_lock
check "entrypoint, other start finishes meanwhile: retried" has_text "retrying in 1s"
check "entrypoint, other start finishes meanwhile: exit 0" test "${RC}" -eq 0
check "entrypoint, other start finishes meanwhile: server started" has_text "SERVER-STARTED"
check "entrypoint, other start finishes meanwhile: every migration finished" test "$(finished_rows)" = "${COMMITTED}"
check "entrypoint, other start finishes meanwhile: the existing row survived" test "$(sql "${DB}" "SELECT count(*) FROM servers")" = 1

# The lock stays held for every attempt: the entrypoint gives up, and its last line fits that cause too.
legacy_db busy_entry
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${OPEN_BASELINE}" >/dev/null
BEFORE="$(db_state)"
hold_lock 30
ATTEMPTS=2 DELAY=1 run_entrypoint sh -c 'echo SERVER-STARTED'
release_lock
check "entrypoint, lock held for every attempt: exits non-zero" test "${RC}" -ne 0
check "entrypoint, lock held for every attempt: the script said another migration is running" has_text "another migration is running"
check "entrypoint, lock held for every attempt: gives up after the last attempt" has_text "could not be checked after 2 attempts"
check "entrypoint, lock held for every attempt: the last line also names the held lock" has_text "or another migration kept the migration lock for every attempt"
check "entrypoint, lock held for every attempt: the server is not started" lacks_text "SERVER-STARTED"
check "entrypoint, lock held for every attempt: nothing changed" test "$(db_state)" = "${BEFORE}"

# An empty database and the interrupted baseline: marked as rolled back, everything applied.
new_db cutoff
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${OPEN_BASELINE}" >/dev/null
run_migrate
check "interrupted baseline: exit 0" test "${RC}" -eq 0
check "interrupted baseline: says the row was marked as rolled back" has_text "Marked that row as rolled back"
check "interrupted baseline: the old row is rolled back, not applied" test "$(sql "${DB}" "SELECT count(*) FROM _prisma_migrations WHERE id = 'x' AND rolled_back_at IS NOT NULL AND finished_at IS NULL AND applied_steps_count = 0")" = 1
check "interrupted baseline: every migration finished" test "$(finished_rows)" = "${COMMITTED}"
check "interrupted baseline: tables match schema.prisma exactly" schema_matches

# Everything else with an open row is left alone: the start ends with exit 1 (Prisma's P3009) and
# the history and the tables are exactly as they were. <suffix> <label> <expected rc> <expected text> <setup SQL>
refused_case() {
  new_db "$1"
  sql "${DB}" "${HISTORY_DDL}" >/dev/null
  sql "${DB}" "$5" >/dev/null
  BEFORE="$(db_state)"
  run_migrate
  check "$2: exit $3" test "${RC}" -eq "$3"
  check "$2: says '$4'" has_text "$4"
  check "$2: history and tables unchanged" test "$(db_state)" = "${BEFORE}"
  check "$2: no migration finished" test "$(finished_rows)" = 0
}
refused_case rf_error "baseline row with a recorded error" 1 "P3009" "INSERT INTO _prisma_migrations (id, checksum, migration_name, logs) VALUES ('x', 'y', '${BASELINE}', 'ERROR: relation exists')"
refused_case rf_other "open row of another migration" 1 "P3009" "INSERT INTO _prisma_migrations (id, checksum, migration_name) VALUES ('x', 'y', '20261202120000_deploy_kind')"
refused_case rf_two "two open rows" 1 "P3009" "INSERT INTO _prisma_migrations (id, checksum, migration_name) VALUES ('x', 'y', '${BASELINE}'), ('z', 'y', '20261202120000_deploy_kind')"
refused_case rf_step "baseline row with an applied step" 1 "P3009" "INSERT INTO _prisma_migrations (id, checksum, migration_name, applied_steps_count) VALUES ('x', 'y', '${BASELINE}', 1)"
# prisma migrate diff does not see a sequence or a view, so only the probe's own transaction does.
refused_case rf_seq "a sequence in public" 1 "P3009" "${OPEN_BASELINE}; CREATE SEQUENCE leftover_seq"
refused_case rf_view "a view in public" 1 "P3009" "${OPEN_BASELINE}; CREATE VIEW leftover_view AS SELECT 1"
refused_case rf_enum "an enum in public" 1 "no migration is finished" "${OPEN_BASELINE}; CREATE TYPE leftover_kind AS ENUM ('a')"
refused_case rf_table "a table in public" 1 "no migration is finished" "${OPEN_BASELINE}; CREATE TABLE leftover (id integer)"
# A rolled-back row is not open: the clean baseline row next to it is the only open one.
new_db rf_rolledback
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "INSERT INTO _prisma_migrations (id, checksum, migration_name, rolled_back_at) VALUES ('old', 'y', '${BASELINE}', now())" >/dev/null
sql "${DB}" "${OPEN_BASELINE}" >/dev/null
run_migrate
check "an earlier rolled-back row next to the open baseline row: exit 0" test "${RC}" -eq 0
check "an earlier rolled-back row next to the open baseline row: every migration finished" test "$(finished_rows)" = "${COMMITTED}"

new_db rf_lock
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${OPEN_BASELINE}" >/dev/null
BEFORE="$(db_state)"
hold_lock 30
run_migrate
release_lock
check "interrupted baseline, lock held: exit 3" test "${RC}" -eq 3
check "interrupted baseline, lock held: says another migration is running" has_text "another migration is running"
check "interrupted baseline, lock held: history and tables unchanged" test "$(db_state)" = "${BEFORE}"

new_db rf_nolock
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${OPEN_BASELINE}" >/dev/null
BEFORE="$(db_state)"
PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK=1 run_migrate
check "interrupted baseline, Prisma's lock disabled: exit 1 (a free lock proves nothing)" test "${RC}" -eq 1
check "interrupted baseline, Prisma's lock disabled: history and tables unchanged" test "$(db_state)" = "${BEFORE}"
legacy_db nolock_tables
sql "${DB}" "${HISTORY_DDL}" >/dev/null
BEFORE="$(db_state)"
PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK=1 run_migrate
check "stale history next to tables, Prisma's lock disabled: still exit 1" test "${RC}" -eq 1
check "stale history next to tables, Prisma's lock disabled: with the existing message" has_text "no migration is finished"
check "stale history next to tables, Prisma's lock disabled: nothing changed" test "$(db_state)" = "${BEFORE}"
# The script does not interpret the value: any value counts as set, an empty one too (refusing is always safe;
# Prisma itself still takes its lock for an empty value, so only the script's own reading is pinned here).
new_db rf_nolock_empty
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${OPEN_BASELINE}" >/dev/null
BEFORE="$(db_state)"
PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK='' run_migrate
check "interrupted baseline, the lock variable set but empty (counts as set): exit 1" test "${RC}" -eq 1
check "interrupted baseline, the lock variable set but empty: history and tables unchanged" test "$(db_state)" = "${BEFORE}"

# Prisma's lock can be disabled where the script cannot see it (an .env file the CLI loads, the
# other process): a free lock then proves nothing, but a baseline that runs is a write transaction.
new_db rf_writer
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${OPEN_BASELINE}" >/dev/null
BEFORE="$(db_state)"
hold_writer 30
run_migrate
end_sessions
check "interrupted baseline, a session has a write transaction open, lock free: exit 3" test "${RC}" -eq 3
check "interrupted baseline, a write transaction open: says another migration is running" has_text "another migration is running"
check "interrupted baseline, a write transaction open: history and tables unchanged" test "$(db_state)" = "${BEFORE}"

# A script role without superuser rights cannot read what kind of session another role's is; a hidden
# session counts, or a live baseline of that role would be taken for a killed one.
new_db rf_writer_hidden
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${OPEN_BASELINE}" >/dev/null
LOW_ROLE="${RUN_ID}_low"
sql "${DB}" "CREATE ROLE ${LOW_ROLE} LOGIN PASSWORD 'low'; ALTER DATABASE ${DB} OWNER TO ${LOW_ROLE}; ALTER SCHEMA public OWNER TO ${LOW_ROLE}; ALTER TABLE _prisma_migrations OWNER TO ${LOW_ROLE}" >/dev/null
BEFORE="$(db_state)"
URL="$(printf '%s' "${URL}" | sed "s#//[^@/]*@#//${LOW_ROLE}:low@#")"
hold_writer 30
run_migrate
end_sessions
check "write transaction of another role, script role not a superuser: exit 3" test "${RC}" -eq 3
check "write transaction of another role, script role not a superuser: says another migration is running" has_text "another migration is running"
check "write transaction of another role, script role not a superuser: history and tables unchanged" test "$(db_state)" = "${BEFORE}"
run_migrate
check "the same role once the transaction is gone: exit 0 (the role can do the recovery)" test "${RC}" -eq 0

# A write transaction in another database of the same server is nobody's migration here.
new_db rf_writer_elsewhere
hold_writer 60
ELSEWHERE="${DB}"
new_db rf_writer_here
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${OPEN_BASELINE}" >/dev/null
run_migrate
check "write transaction in another database: it was still open (the premise)" test "$(sql "${ELSEWHERE}" "SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'transactionid' AND l.granted AND a.datname = current_database()")" = 1
check "write transaction in another database: exit 0" test "${RC}" -eq 0
check "write transaction in another database: every migration finished" test "$(finished_rows)" = "${COMMITTED}"
HERE="${DB}"; DB="${ELSEWHERE}"; end_sessions; DB="${HERE}"

# The same with a baseline that really runs (slowed by a sleep at its end) under Prisma with its lock
# disabled: the open row, no table yet (the baseline has not committed) and no lock held.
SLOW_DIR="${WORK_DIR}/slow"
cp -R "${FX_DIR}" "${SLOW_DIR}"
echo 'SELECT pg_sleep(8);' >> "${SLOW_DIR}/backend/prisma/migrations/${BASELINE}/migration.sql"
new_db live_baseline
(cd "${SLOW_DIR}" && DATABASE_URL="${URL}" PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK=1 "${PRISMA}" migrate deploy --schema "${SCHEMA}") >"${WORK_DIR}/live.log" 2>&1 &
LIVE_PID=$!
wait_for_one "SELECT CASE WHEN to_regclass('public._prisma_migrations') IS NULL THEN 0 ELSE (SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'transactionid' AND l.granted AND a.datname = current_database()) END"
BEFORE="$(db_state)"
MIGRATE_SCRIPT="${SLOW_DIR}/backend/scripts/migrate.sh"
run_migrate
check "live baseline, its lock disabled: the other process holds no advisory lock (the premise)" test "$(sql "${DB}" "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = ${LOCK_KEY} AND database = (${THIS_DB})")" = 0
check "live baseline, its lock disabled: exit 3" test "${RC}" -eq 3
check "live baseline, its lock disabled: says another migration is running" has_text "another migration is running"
check "live baseline, its lock disabled: history and tables unchanged" test "$(db_state)" = "${BEFORE}"
wait "${LIVE_PID}"
check "live baseline, its lock disabled: the other process finished its migrations" test "$?" -eq 0
run_migrate
MIGRATE_SCRIPT=
check "live baseline, next start: exit 0" test "${RC}" -eq 0
check "live baseline, next start: the baseline row is finished and was never rolled back" test "$(sql "${DB}" "SELECT count(*) FROM _prisma_migrations WHERE migration_name = '${BASELINE}' AND finished_at IS NOT NULL AND rolled_back_at IS NULL")$(sql "${DB}" "SELECT count(*) FROM _prisma_migrations WHERE rolled_back_at IS NOT NULL")" = 10
check "live baseline, next start: every migration finished" test "$(finished_rows)" = "$((COMMITTED + 1))"

# A baseline that failed with an SQL error is a real failed row (its error is in logs) and is never retried.
BAD_DIR="${WORK_DIR}/bad"
cp -R "${FX_DIR}" "${BAD_DIR}"
echo 'SELECT 1 / 0;' >> "${BAD_DIR}/backend/prisma/migrations/${BASELINE}/migration.sql"
new_db failed_baseline
MIGRATE_SCRIPT="${BAD_DIR}/backend/scripts/migrate.sh"
run_migrate
check "failing baseline: exit 1" test "${RC}" -eq 1
check "failing baseline: the row records the error" test "$(sql "${DB}" "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL AND logs IS NOT NULL")" = 1
check "failing baseline: no table was created" test "$(table_count)" = 1
BEFORE="$(db_state)"
run_migrate
check "failing baseline, next start: exit 1 with the P3009 guidance" test "${RC}" -eq 1
check "failing baseline, next start: Prisma stops with P3009" has_text "P3009"
check "failing baseline, next start: names the guide" has_text "see docs/configuration.md"
check "failing baseline, next start: history unchanged (not retried)" test "$(db_state)" = "${BEFORE}"
MIGRATE_SCRIPT=
run_migrate
check "failing baseline, next start with the fixed files: still exit 1, never retried by itself" test "${RC}" -eq 1
check "failing baseline, next start with the fixed files: history unchanged" test "$(db_state)" = "${BEFORE}"

# --- a finished history next to tables ---------------------------------------
# A finished row of another migration, no finished baseline.
finished_without_baseline_db() {
  legacy_db "$1"
  sql "${DB}" "${HISTORY_DDL}" >/dev/null
  sql "${DB}" "INSERT INTO _prisma_migrations (id, checksum, migration_name, finished_at, applied_steps_count) VALUES ('f', 'y', '20261202120000_deploy_kind', now(), 1)" >/dev/null
}
finished_without_baseline_db nobaseline
BEFORE="$(db_state)"
run_migrate
check "finished history without the baseline, next to tables: exit 1" test "${RC}" -eq 1
check "finished history without the baseline: says the baseline is not recorded as finished" has_text "is not recorded as finished"
check "finished history without the baseline: points to the guide" has_text "A finished history without the baseline"
check "finished history without the baseline: the baseline SQL was not run (no failed row, nothing changed)" test "$(db_state)" = "${BEFORE}"
check "finished history without the baseline: prisma migrate deploy did not run" lacks_text "Applying migration"
finished_without_baseline_db nobaseline_failed
sql "${DB}" "INSERT INTO _prisma_migrations (id, checksum, migration_name) VALUES ('x', 'y', '${BASELINE}')" >/dev/null
BEFORE="$(db_state)"
run_migrate
check "finished history with only an open baseline row, next to tables: exit 1" test "${RC}" -eq 1
check "finished history with only an open baseline row: refused before any migration ran" lacks_text "Applying migration"
check "finished history with only an open baseline row: nothing changed" test "$(db_state)" = "${BEFORE}"

# Objects other than tables count too: a database with only an enum is not empty for the baseline SQL.
new_db nobaseline_enum
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "INSERT INTO _prisma_migrations (id, checksum, migration_name, finished_at, applied_steps_count) VALUES ('f', 'y', '20261202120000_deploy_kind', now(), 1)" >/dev/null
sql "${DB}" "CREATE TYPE leftover_kind AS ENUM ('a')" >/dev/null
BEFORE="$(db_state)"
run_migrate
check "finished history without the baseline, next to an enum only: exit 1" test "${RC}" -eq 1
check "finished history without the baseline, next to an enum only: says the baseline is not recorded as finished" has_text "is not recorded as finished"
check "finished history without the baseline, next to an enum only: nothing changed" test "$(db_state)" = "${BEFORE}"

# Which objects count, through the finished-history check (it reads the same object list as the recovery).
# <suffix> <label> <setup SQL>: a finished foreign history and one object: refused, nothing changed.
object_refused_case() {
  new_db "$1"
  sql "${DB}" "${HISTORY_DDL}" >/dev/null
  sql "${DB}" "${FINISH_FOREIGN}" >/dev/null
  sql "${DB}" "$3" >/dev/null
  BEFORE="$(db_state)"
  run_migrate
  check "finished history without the baseline, next to $2: exit 1" test "${RC}" -eq 1
  check "finished history without the baseline, next to $2: says the baseline is not recorded as finished" has_text "is not recorded as finished"
  check "finished history without the baseline, next to $2: nothing changed" test "$(db_state)" = "${BEFORE}"
}
object_refused_case ob_part "a partitioned table" "CREATE TABLE leftover_p (id integer) PARTITION BY RANGE (id)"
object_refused_case ob_dom "a domain" "CREATE DOMAIN leftover_d AS integer"
object_refused_case ob_matview "a materialized view" "CREATE MATERIALIZED VIEW leftover_m AS SELECT 1 AS a"
object_refused_case ob_foreign "a foreign table" "CREATE FOREIGN DATA WRAPPER leftover_w; CREATE SERVER leftover_s FOREIGN DATA WRAPPER leftover_w; CREATE FOREIGN TABLE leftover_f (a integer) SERVER leftover_s"
object_refused_case ob_seq "a sequence" "CREATE SEQUENCE leftover_seq"
object_refused_case ob_view "a view" "CREATE VIEW leftover_view AS SELECT 1 AS a"
# The baseline row is finished but was rolled back (a state a live baseline can be left in): Prisma does not count it as applied.
new_db nobaseline_rolledback
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "INSERT INTO _prisma_migrations (id, checksum, migration_name, finished_at, rolled_back_at, applied_steps_count) VALUES ('x', 'y', '${BASELINE}', now(), now(), 1)" >/dev/null
sql "${DB}" "CREATE TABLE leftover (id integer)" >/dev/null
BEFORE="$(db_state)"
run_migrate
check "finished baseline row that is rolled back, next to a table: exit 1" test "${RC}" -eq 1
check "finished baseline row that is rolled back: says the baseline is not recorded as finished" has_text "is not recorded as finished"
check "finished baseline row that is rolled back: nothing changed" test "$(db_state)" = "${BEFORE}"

# No application objects at all: the finished history without the baseline is migrated (the baseline is applied now).
new_db nobaseline_empty
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${FINISH_FOREIGN}" >/dev/null
run_migrate
check "finished history without the baseline, no objects: exit 0" test "${RC}" -eq 0
check "finished history without the baseline, no objects: every migration finished (and the foreign one stays)" test "$(finished_rows)" = "$((COMMITTED + 1))"
check "finished history without the baseline, no objects: tables match schema.prisma exactly" schema_matches

# Objects that belong to an extension are not the application's: the views of pg_stat_statements, and a
# sequence, an enum and a domain added to that extension, do not make the database "not empty".
new_db nobaseline_ext
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${FINISH_FOREIGN}" >/dev/null
sql "${DB}" "CREATE EXTENSION pg_stat_statements; CREATE SEQUENCE ext_seq; CREATE TYPE ext_kind AS ENUM ('a'); CREATE DOMAIN ext_dom AS integer; ALTER EXTENSION pg_stat_statements ADD SEQUENCE ext_seq; ALTER EXTENSION pg_stat_statements ADD TYPE ext_kind; ALTER EXTENSION pg_stat_statements ADD DOMAIN ext_dom" >/dev/null
run_migrate
check "finished history without the baseline, only objects of an extension: exit 0" test "${RC}" -eq 0
check "finished history without the baseline, only objects of an extension: every migration finished" test "$(finished_rows)" = "$((COMMITTED + 1))"

# A code rollback: the database is ahead of the release's migrations. Not refused.
new_db rollback
run_migrate
sql "${DB}" "INSERT INTO _prisma_migrations (id, checksum, migration_name, finished_at, applied_steps_count) VALUES ('future', 'y', '20271231000000_from_a_later_release', now(), 1)" >/dev/null
run_migrate
check "baseline and a finished migration this release does not know: exit 0" test "${RC}" -eq 0
check "baseline and an unknown finished migration: takes the migration-history path" has_text "migration history found"
check "baseline and an unknown finished migration: the unknown row is still there" test "$(sql "${DB}" "SELECT count(*) FROM _prisma_migrations WHERE id = 'future' AND finished_at IS NOT NULL")" = 1

# --- the new checks cannot be answered: exit 3, nothing changed ----------------
# Same injection by call position as below; the new probes sit behind the existing ones.
cannot_answer() { # <label> <nth db execute call to fail> <expected text>
  BEFORE="$(db_state)"
  stub_on "db execute" "$2"
  run_migrate
  stub_off
  check "$1: exit 3" test "${RC}" -eq 3
  check "$1: says what it could not tell" has_text "$3"
  check "$1: history and tables unchanged" test "$(db_state)" = "${BEFORE}"
}
new_db cna_baseline
run_migrate
cannot_answer "baseline probe of a healthy finished history fails" 3 "could not tell whether the baseline migration"
check "baseline probe fails: the history is intact" test "$(history_rows)" = 1
finished_without_baseline_db cna_refusal
cannot_answer "opposite baseline probe fails where the answer is the refusal" 4 "could not tell whether the baseline migration"
legacy_db cna_busy
sql "${DB}" "${HISTORY_DDL}" >/dev/null
cannot_answer "lock probe fails next to tables" 4 "could not tell whether another migration is running"
new_db cna_recover
sql "${DB}" "${HISTORY_DDL}" >/dev/null
sql "${DB}" "${OPEN_BASELINE}" >/dev/null
cannot_answer "recovery probe fails for an interrupted baseline" 4 "could not tell whether the open history row is an interrupted baseline"
run_migrate
check "recovery probe failed once: the next start recovers" test "${RC}" -eq 0

# --- the state changes between two probes ---------------------------------------
# A change that lands just before one `prisma db execute` call of the script (call 4 is the
# stale-history probe next to tables and the recovery probe in an empty database, call 6 is
# the opposite of the recovery probe). Each ends with exit 3 and the change is the only
# difference, or with the refusal of the real state.
race_case() { # <label> <suffix> <db setup: tables|empty> <setup SQL> <nth call> <bash code> <expected rc> <expected text>
  if [ "$3" = tables ]; then legacy_db "$2"; else new_db "$2"; fi
  sql "${DB}" "${HISTORY_DDL}" >/dev/null
  sql "${DB}" "$4" >/dev/null
  hook_on "$5" "$6"
  run_migrate
  stub_off
  end_sessions
  check "$1: exit $7" test "${RC}" -eq "$7"
  check "$1: says '$8'" has_text "$8"
}
# The history finishes between the first probe and the lock probe: not the stale state, so no refusal.
race_case "history finishes before the lock probe, tables" race_finish tables "${OPEN_BASELINE}" 4 "sql \"\${DB}\" \"${FINISH_BASELINE}\"" 3 "the history finished meanwhile"
check "history finishes before the lock probe: the finish is the only change (no migration ran)" test "$(finished_rows)" = 1 && lacks_text "Applying migration"
run_migrate
check "history finishes before the lock probe: the retry succeeds" test "${RC}" -eq 0
check "history finishes before the lock probe: every migration finished" test "$(finished_rows)" = "${COMMITTED}"
# A finished row appears after the first probes: the open baseline row is no longer the only state
# and nothing may be rolled back; prisma migrate deploy stops with P3009 on the open row.
race_case "a migration finishes before the recovery probe" race_foreign empty "${OPEN_BASELINE}" 4 "sql \"\${DB}\" \"${FINISH_FOREIGN}\"" 1 "P3009"
check "a migration finishes before the recovery probe: the open row is not rolled back" test "$(sql "${DB}" "SELECT count(*) FROM _prisma_migrations WHERE id = 'x' AND finished_at IS NULL AND rolled_back_at IS NULL")" = 1
check "a migration finishes before the recovery probe: no table was created" test "$(table_count)" = 1
# Not an interrupted baseline (an error is recorded), then the lock or a write transaction shows up before the opposite probe.
ERROR_ROW="INSERT INTO _prisma_migrations (id, checksum, migration_name, logs) VALUES ('x', 'y', '${BASELINE}', 'ERROR: relation exists')"
race_case "the lock is taken before the opposite probe" race_lock empty "${ERROR_ROW}" 6 "hold_lock 20" 3 "could not tell whether the open history row is an interrupted baseline"
race_case "a write transaction opens before the opposite probe" race_txn empty "${ERROR_ROW}" 6 "hold_writer 20" 3 "could not tell whether the open history row is an interrupted baseline"
check "a write transaction opens before the opposite probe: the row is unchanged" test "$(sql "${DB}" "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL AND logs IS NOT NULL")" = 1

# --- "could not check" branches: exit 3, nothing changed, entrypoint retries --
# One injected CLI failure per call position. Each time the database is left
# exactly as it was, migrate.sh answers 3, and the entrypoint's second attempt
# (the stub fails only once) completes the migration.
check_could_not_check() { # <name> <db state label> <command words> <nth> <expected text> <expected final history rows>
  stub_on "$3" "$4"
  run_migrate
  stub_off
  check "$1: exit 3" test "${RC}" -eq 3
  check "$1: says what it could not check" has_text "$5"
  check "$1: no migration history created" test "$(has_history_table)" = f
  if [ "$2" = fresh ]; then
    check "$1: no tables created" test "$(table_count)" = 0
  else
    check "$1: rows untouched" test "$(sql "${DB}" "SELECT count(*) FROM servers")" = 1
  fi
  stub_on "$3" "$4"
  ATTEMPTS=3 DELAY=1 run_entrypoint sh -c 'echo SERVER-STARTED'
  stub_off
  check "$1: entrypoint retries the exit 3" has_text "migration check attempt 1 failed, retrying in 1s"
  check "$1: entrypoint exit 0 after the retry" test "${RC}" -eq 0
  check "$1: server started after the retry" has_text "SERVER-STARTED"
  check "$1: migrations finished after the retry" test "$(history_rows)" = 1
}
new_db cnc_history
check_could_not_check "second history probe fails" fresh "db execute" 2 "could not tell whether the database has a migration history"
new_db cnc_empty
check_could_not_check "empty-database check fails" fresh "migrate diff" 1 "could not tell whether the database is empty"
legacy_db cnc_compare
check_could_not_check "baseline comparison fails" legacy "migrate diff" 2 "could not compare the database with ${BASELINE_SCHEMA}"

# --- entrypoint: MIGRATE_MAX_ATTEMPTS and MIGRATE_RETRY_DELAY ----------------
# The stub fails every history probe, so migrate.sh answers 3 at once and the
# loop length is what is measured. An unset or empty variable means the
# default (10 attempts, 2 seconds); the other variable keeps its own default.
new_db entry_values
# run_bounded <seconds> <command...>: runs the command in its own process group and
# ends the whole group after the limit: TERM first (exit 143, with a TIMEOUT line),
# KILL two seconds later for a command that ignores TERM. A value the
# entrypoint wrongly accepts (a loop of a million attempts, a delay of a million
# seconds) then fails the test within seconds instead of hanging the run.
run_bounded() {
  local secs="$1" pid wd rc
  shift
  set -m
  "$@" &
  pid=$!
  ( i=0
    while [ "${i}" -lt "${secs}" ]; do
      sleep 1
      i=$((i + 1))
      kill -0 "${pid}" 2>/dev/null || exit 0
    done
    echo "TIMEOUT: killed the process group after ${secs}s" >&2
    kill -TERM -- "-${pid}" 2>/dev/null
    sleep 2
    kill -KILL -- "-${pid}" 2>/dev/null ) &
  wd=$!
  wait "${pid}"
  rc=$?
  kill "${wd}" 2>/dev/null
  wait "${wd}" 2>/dev/null
  set +m
  return "${rc}"
}
env_entry() { # env_entry <MAX or ""> <DELAY or ""> : run the entrypoint with these values (unset when empty)
  stub_on "db execute" all
  (cd "${REPO_ROOT}" && unset MIGRATE_MAX_ATTEMPTS MIGRATE_RETRY_DELAY \
    && { [ -z "$1" ] || export MIGRATE_MAX_ATTEMPTS="$1"; } && { [ -z "$2" ] || export MIGRATE_RETRY_DELAY="$2"; } \
    && DATABASE_URL="${URL}" run_bounded 20 "${SH_BIN}" backend/backend-entrypoint.sh sh -c 'echo SERVER-STARTED') >"${OUT_FILE}" 2>&1
  RC=$?
  OUT="$(cat "${OUT_FILE}")"
  stub_off
}
env_entry 4 0
check "attempts 4, delay 0: gives up after 4 attempts" has_text "could not be checked after 4 attempts"
check "attempts 4, delay 0: waits 0s between attempts" has_text "retrying in 0s"
check "attempts 4, delay 0: server not started" lacks_text "SERVER-STARTED"
env_entry "" 0
check "attempts unset, delay 0: the default is 10 attempts" has_text "could not be checked after 10 attempts"
env_entry 08 0
check "attempts 08 is read as decimal 8, not octal" has_text "could not be checked after 8 attempts"
env_entry 2 ""
check "attempts 2, delay unset: the default delay is 2s" has_text "retrying in 2s"
env_entry 1 0
check "attempts 1: no retry, gives up at once" lacks_text "retrying in"
for bad_max in 0 abc -1 1.5 " 3" 1234567; do
  env_entry "${bad_max}" 0
  check "attempts '${bad_max}': exits 1 without migrating" test "${RC}" -eq 1
  check "attempts '${bad_max}': names the variable" has_text "MIGRATE_MAX_ATTEMPTS must be a whole number of at least 1"
  check "attempts '${bad_max}': neither migrates nor starts the server" test "$(has_text "Applying database migrations" && echo m)$(has_text SERVER-STARTED && echo s)" = ""
done
for bad_delay in abc -1 2.5 1234567; do
  env_entry 2 "${bad_delay}"
  check "delay '${bad_delay}': exits 1 without migrating" test "${RC}" -eq 1
  check "delay '${bad_delay}': names the variable" has_text "MIGRATE_RETRY_DELAY must be a whole number of at least 0"
  check "delay '${bad_delay}': neither migrates nor starts the server" test "$(has_text "Applying database migrations" && echo m)$(has_text SERVER-STARTED && echo s)" = ""
done

# --- contracts with the repository -------------------------------------------
script_baseline="$(sed -n 's/^BASELINE_MIGRATION=//p' "${REPO_ROOT}/backend/scripts/migrate.sh")"
first_migration="$(find "${REPO_ROOT}/backend/prisma/migrations" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; | LC_ALL=C sort | head -n 1)"
if [ "${script_baseline}" = "${BASELINE}" ] && [ "${first_migration}" = "${BASELINE}" ] && [ -s "${REPO_ROOT}/backend/prisma/migrations/${BASELINE}/migration.sql" ]; then
  ok "BASELINE_MIGRATION names the first committed migration, which has a migration.sql"
else
  : > "${OUT_FILE}"
  bad "BASELINE_MIGRATION is '${script_baseline}', the first migration directory is '${first_migration}', this test expects '${BASELINE}' with a migration.sql"
fi
if grep -qx 'provider = "postgresql"' "${REPO_ROOT}/backend/prisma/migrations/migration_lock.toml" 2>/dev/null; then
  ok "migration_lock.toml pins the postgresql provider"
else
  : > "${OUT_FILE}"
  bad "backend/prisma/migrations/migration_lock.toml is missing or not postgresql"
fi
if grep -q '^COPY backend/scripts/migrate.sh backend/scripts/migrate.sh$' "${REPO_ROOT}/backend/Dockerfile"; then
  ok "the runtime image copies migrate.sh (the entrypoint runs it)"
else
  : > "${OUT_FILE}"
  bad "backend/Dockerfile does not COPY backend/scripts/migrate.sh"
fi
if node -e '
  const p = require(process.argv[1]);
  process.exit(p.dependencies && p.dependencies.prisma && !(p.devDependencies && p.devDependencies.prisma) ? 0 : 1);
' "${REPO_ROOT}/backend/package.json"; then
  ok "prisma is a runtime dependency (the runtime image installs with --omit=dev)"
else
  : > "${OUT_FILE}"
  bad "backend/package.json: prisma must be in dependencies, not devDependencies"
fi

echo
echo "shell: ${SH_BIN}"
echo "passed=${PASS} failed=${FAIL}"
[ "${FAIL}" -eq 0 ]
