#!/bin/sh
# Brings the Postgres schema to the committed Prisma migrations in
# backend/prisma/migrations. The container entrypoint runs it before the server
# starts, and `make db-migrate` / `npm run db:migrate --workspace=backend` run
# it against a local database. It changes into the repository root (the image's
# WORKDIR /app) itself, so it works from any directory. It never runs
# `prisma db push`.
#
#   migration history (public._prisma_migrations) with a finished migration
#       -> prisma migrate deploy, once the baseline migration is known to be
#          finished (or the database has no tables)
#       -> a finished history in which the baseline is not recorded as finished
#          (not a code rollback: extra finished migrations are fine), next to
#          tables or other objects of the application: stop with exit 1 and
#          change nothing: running the baseline SQL on them would fail and leave
#          a failed row
#   migration history without a finished migration (empty table, or only a
#   failed or interrupted one), database has no tables
#       -> only the interrupted baseline is resolved by this script, and only
#          when one transaction that holds Prisma's migration advisory lock
#          (key 72707369) sees all of this: no table, view, sequence or enum of
#          the application in public (objects that belong to an extension do not
#          count), no other session of this database with a write transaction
#          open, exactly one open row, that row is the baseline migration with
#          no recorded error and zero applied steps. It then marks the row as
#          rolled back (never as applied) and prisma migrate deploy applies
#          everything. A process that holds the lock, or a session with a write
#          transaction open, is working: exit 3, retry. Any other open row (an
#          SQL error is recorded, another migration, more than one row) is left
#          alone: prisma migrate deploy stops with P3009 and the script exits 1.
#          With PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK set in this script's
#          environment a free lock proves nothing, so nothing is resolved
#          automatically. The same holds when the lock is disabled where the
#          script cannot see it (an .env file the Prisma CLI loads, another
#          process): a running baseline is a write transaction and is seen
#          that way. One moment stays open then: between the history row
#          Prisma inserts and the start of the baseline script no transaction
#          exists yet (no lock, no write); only the lock closes that moment
#   migration history without a finished migration, database has tables
#       -> the migration lock is held by another process: exit 3 and change
#          nothing (it is applying migrations; the entrypoint retries)
#       -> nobody holds the lock: stop with exit 1 and change nothing: running
#          the baseline SQL on a full database would fail and leave a failed row
#   no history, database empty
#       -> prisma migrate deploy (the baseline migration creates the schema)
#   no history, database not empty: a database from the releases that applied
#   the schema with prisma db push
#       -> only when it matches the frozen baseline schema
#          (backend/prisma/baseline.prisma, the schema the baseline migration
#          creates; NOT the current schema.prisma, which later migrations
#          change): record the baseline migration as applied (prisma migrate
#          resolve), then prisma migrate deploy applies every later migration
#       -> any difference: stop with exit 1 and change nothing
#
# Exit codes (the entrypoint retries only on 3):
#   0  the schema is at the committed migrations
#   1  a definite failure: the database differs from the baseline schema, has a
#      history table without a finished migration or a finished history without
#      the baseline (nothing was changed), or migrate resolve / migrate deploy
#      failed
#   3  a check could not be answered (typically the database is not reachable
#      yet), or another process holds the migration lock or, in a database
#      without tables, has a write transaction open; nothing was changed
#
# Each check is read from exit codes only. A check that neither confirms nor
# rules out its condition counts as an error and exits 3. The database URL comes
# from DATABASE_URL through the datasource in schema.prisma (Prisma also reads
# .env files), never from the command line. Only the default schema is
# supported: Prisma Migrate keeps its history in public unless DATABASE_URL
# selects another schema, and these checks look there.
set -u

# The first migration: the schema the db push releases applied, as one
# migration. Recording it as applied without running it is only right for a
# database that already has exactly this schema, and BASELINE_SCHEMA is that
# schema, frozen: CI keeps it equal to the migration's SQL.
BASELINE_MIGRATION=20261029120000_baseline
# The advisory lock every Prisma Migrate command holds while it works
# (pg_advisory_lock(72707369) in the schema engine, pinned with the CLI).
# `prisma db execute` does not take it, so a probe can see who holds it.
LOCK_KEY=72707369
SCHEMA=backend/prisma/schema.prisma
BASELINE_SCHEMA=backend/prisma/baseline.prisma
GUIDE='docs/configuration.md, "Database migrations"'

say() { echo "migrate: $*"; }
err() { echo "migrate: $*" >&2; }

cd "$(dirname "$0")/../.." || { err "cannot change into the repository root"; exit 1; }

# The CLI installed in node_modules, the version package-lock.json pins. Not
# npx: without a local install npx falls back to the registry or its download
# cache, which can hold any version. PRISMA_CLI replaces the path (the tests
# point it at a stub).
prisma() { "${PRISMA_CLI:-node_modules/.bin/prisma}" "$@"; }

run_sql() { printf '%s\n' "$1" | prisma db execute --stdin --schema "$SCHEMA"; }

# `prisma db execute` returns no rows, so each probe answers with its exit
# code: it raises an exception unless its condition holds. Two opposite probes,
# so that a connection or permission error (both fail) is not taken for an
# answer. The $ signs are SQL dollar quotes, not shell expansions.
# shellcheck disable=SC2016
HISTORY_PRESENT_SQL='DO $$ BEGIN IF to_regclass($q$public._prisma_migrations$q$) IS NULL THEN RAISE EXCEPTION $q$no migration history table$q$; END IF; END $$;'
# shellcheck disable=SC2016
HISTORY_ABSENT_SQL='DO $$ BEGIN IF to_regclass($q$public._prisma_migrations$q$) IS NOT NULL THEN RAISE EXCEPTION $q$migration history table exists$q$; END IF; END $$;'
# Only run once the history table is known to exist.
# shellcheck disable=SC2016
HISTORY_FINISHED_SQL='DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM public._prisma_migrations WHERE finished_at IS NOT NULL) THEN RAISE EXCEPTION $q$no finished migration$q$; END IF; END $$;'
# shellcheck disable=SC2016
HISTORY_UNFINISHED_SQL='DO $$ BEGIN IF EXISTS (SELECT 1 FROM public._prisma_migrations WHERE finished_at IS NOT NULL) THEN RAISE EXCEPTION $q$a finished migration exists$q$; END IF; END $$;'

# The probes below run in one transaction (a DO block is a single statement) and
# use the migration lock as a transaction lock: it is gone when the block ends.
# Application objects: a table, view, sequence or enum of public other than the
# history table (what the schema creates; extra objects only make a probe
# refuse). Objects that belong to an extension (pg_depend, deptype e: for example
# the views of pg_stat_statements) are not the application's and do not count.
# shellcheck disable=SC2016
OBJECTS_SQL='EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $q$public$q$ AND c.relkind IN ($q$r$q$, $q$p$q$, $q$v$q$, $q$m$q$, $q$S$q$, $q$f$q$) AND c.relname <> $q$_prisma_migrations$q$ AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = $q$pg_class$q$::regclass AND d.objid = c.oid AND d.deptype = $q$e$q$)) OR EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $q$public$q$ AND t.typtype IN ($q$e$q$, $q$d$q$) AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = $q$pg_type$q$::regclass AND d.objid = t.oid AND d.deptype = $q$e$q$))'
# Another session of this database (a client backend, or one whose kind or
# database this role cannot see: unknown counts as a session) holds a write
# transaction: the transaction id it was assigned at its first write is locked
# in pg_locks for every role to read. A baseline that runs is such a
# transaction, whatever the lock setting of the process that runs it. Read-only
# sessions have no transaction id and do not count.
# shellcheck disable=SC2016
WRITER_SQL='EXISTS (SELECT 1 FROM pg_locks l LEFT JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = $q$transactionid$q$ AND l.mode = $q$ExclusiveLock$q$ AND l.granted AND l.pid IS NOT NULL AND l.pid <> pg_backend_pid() AND (a.pid IS NULL OR a.datid IS NULL OR a.datid = (SELECT oid FROM pg_database WHERE datname = current_database())) AND (a.pid IS NULL OR a.backend_type IS NULL OR a.backend_type = $q$client backend$q$))'
# shellcheck disable=SC2016
BASELINE_ROW_SQL='SELECT 1 FROM public._prisma_migrations WHERE migration_name = $q$'"$BASELINE_MIGRATION"'$q$ AND finished_at IS NOT NULL AND rolled_back_at IS NULL'
# The one state that is safe to resolve: nothing of the application exists, no
# migration is finished, exactly one row is open, and that row is the baseline
# with no recorded error (a failed migration records its error in logs; a start
# that was killed leaves none) and no applied step.
# shellcheck disable=SC2016
INTERRUPTED_SQL='NOT ('"$OBJECTS_SQL"') AND NOT EXISTS (SELECT 1 FROM public._prisma_migrations WHERE finished_at IS NOT NULL) AND (SELECT count(*) FROM public._prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL) = 1 AND EXISTS (SELECT 1 FROM public._prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL AND migration_name = $q$'"$BASELINE_MIGRATION"'$q$ AND logs IS NULL AND applied_steps_count = 0)'
# Succeeds only when another process is working: it holds the migration lock or
# has a write transaction open.
# shellcheck disable=SC2016
BUSY_SQL='DO $$ BEGIN IF pg_try_advisory_xact_lock('"$LOCK_KEY"') AND NOT ('"$WRITER_SQL"') THEN RAISE EXCEPTION $q$nobody is working$q$; END IF; END $$;'
# shellcheck disable=SC2016
LOCK_FREE_UNFINISHED_SQL='DO $$ BEGIN IF NOT pg_try_advisory_xact_lock('"$LOCK_KEY"') THEN RAISE EXCEPTION $q$the migration lock is held$q$; END IF; IF EXISTS (SELECT 1 FROM public._prisma_migrations WHERE finished_at IS NOT NULL) THEN RAISE EXCEPTION $q$a finished migration exists$q$; END IF; END $$;'
# Marks the interrupted baseline row as rolled back (what `prisma migrate resolve
# --rolled-back` writes), or raises and changes nothing. Prisma's lock can be
# disabled where this script cannot see it, so a free lock is not enough: no
# other session may have a write transaction open.
# shellcheck disable=SC2016
RECOVER_SQL='DO $$ DECLARE n integer; BEGIN
IF NOT pg_try_advisory_xact_lock('"$LOCK_KEY"') THEN RAISE EXCEPTION $q$the migration lock is held$q$; END IF;
IF '"$WRITER_SQL"' THEN RAISE EXCEPTION $q$another session has a write transaction open$q$; END IF;
IF NOT ('"$INTERRUPTED_SQL"') THEN RAISE EXCEPTION $q$not an interrupted baseline in an empty database$q$; END IF;
UPDATE public._prisma_migrations SET rolled_back_at = now() WHERE finished_at IS NULL AND rolled_back_at IS NULL AND migration_name = $q$'"$BASELINE_MIGRATION"'$q$ AND logs IS NULL AND applied_steps_count = 0;
GET DIAGNOSTICS n = ROW_COUNT;
IF n <> 1 THEN RAISE EXCEPTION $q$expected to roll back exactly one row$q$; END IF;
END $$;'
# The opposite of RECOVER_SQL for the same state: succeeds only when the lock is
# free, no other session has a write transaction open and the state is not the
# interrupted baseline.
# shellcheck disable=SC2016
NOT_INTERRUPTED_SQL='DO $$ BEGIN IF NOT pg_try_advisory_xact_lock('"$LOCK_KEY"') THEN RAISE EXCEPTION $q$the migration lock is held$q$; END IF; IF '"$WRITER_SQL"' THEN RAISE EXCEPTION $q$another session has a write transaction open$q$; END IF; IF '"$INTERRUPTED_SQL"' THEN RAISE EXCEPTION $q$an interrupted baseline$q$; END IF; END $$;'
# A finished history is only usable when the baseline is finished in it or the
# database has no application objects; the second probe is its opposite.
# shellcheck disable=SC2016
BASELINE_FINISHED_SQL='DO $$ BEGIN IF NOT EXISTS ('"$BASELINE_ROW_SQL"') AND ('"$OBJECTS_SQL"') THEN RAISE EXCEPTION $q$objects, and the baseline is not finished$q$; END IF; END $$;'
# shellcheck disable=SC2016
BASELINE_MISSING_SQL='DO $$ BEGIN IF EXISTS ('"$BASELINE_ROW_SQL"') OR NOT ('"$OBJECTS_SQL"') THEN RAISE EXCEPTION $q$the baseline is finished, or there are no objects$q$; END IF; END $$;'

# probe <sql>: succeeds when the statement ran without raising; the output is in
# PROBE_OUT. A probe that fails is not an answer by itself: the callers pair it
# with its opposite, so that a connection error is not taken for a "no".
probe() {
  PROBE_OUT=$(run_sql "$1" 2>&1)
}

# lock_disabled: Prisma can be told to skip its lock. A free lock then proves
# nothing, so the script resolves nothing and does not wait for anyone. It sees
# only its own environment; a lock disabled elsewhere is caught by WRITER_SQL.
lock_disabled() { [ -n "${PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK+x}" ]; }

# Another process holds the migration lock or has a write transaction open: it is
# applying migrations.
lock_busy_exit() {
  err "another migration is running (a process holds the Prisma migration lock, advisory lock $LOCK_KEY, or another session has a write transaction open in this database). Nothing was changed; the server does not start. The entrypoint tries again; once the other process has finished, the start continues."
  exit 3
}

deploy_and_exit() {
  prisma migrate deploy --schema "$SCHEMA"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    err "prisma migrate deploy failed (exit $rc), see the Prisma error above."
    err "A failed migration stays recorded in _prisma_migrations and blocks the next deploys until it is resolved; see $GUIDE."
    exit 1
  fi
  say "the database schema is at the committed migrations."
  exit 0
}

case ${DATABASE_URL:-} in
  *'?schema=public' | *'&schema=public' | *'?schema=public&'* | *'&schema=public&'*) ;;
  *'?schema='* | *'&schema='*)
    err "DATABASE_URL selects a schema other than public; this script checks the migration history in public only and stops here. Nothing was changed."
    exit 1
    ;;
esac

# check_empty: sets EMPTY to yes (the database has no tables of its own) or no.
# `migrate diff` ignores the _prisma_migrations table, so this is about the
# application tables only. Exits 3 when the check cannot answer.
check_empty() {
  empty_out=$(prisma migrate diff --from-empty --to-schema-datasource "$SCHEMA" --exit-code 2>&1)
  rc=$?
  case $rc in
    0) EMPTY=yes ;;
    2) EMPTY=no ;;
    *)
      printf '%s\n' "$empty_out" >&2
      err "could not tell whether the database is empty (prisma migrate diff exit $rc, see above). Nothing was changed; the server does not start."
      exit 3
      ;;
  esac
}

# check_baseline_finished: a finished history next to tables must contain the
# finished baseline. Without it migrate deploy would run the baseline SQL on the
# existing tables, fail and leave a failed row (P3009 on every later start).
# Finished migrations this release does not know (a code rollback) are fine.
# One probe on the normal path; its opposite only when it did not pass. Exits 1
# (refused, nothing changed) or 3 (could not tell).
check_baseline_finished() {
  probe "$BASELINE_FINISHED_SQL" && return 0
  first_out=$PROBE_OUT
  if probe "$BASELINE_MISSING_SQL"; then
    err "the database has tables or other objects of the application and a migration history in which the baseline migration $BASELINE_MIGRATION is not recorded as finished. Running prisma migrate deploy would run the baseline SQL on the existing tables, fail and leave a failed row that blocks every later start (P3009)."
    err "Stopped before changing anything (no history row was added); the server does not start. See $GUIDE, \"A finished history without the baseline\"."
    exit 1
  fi
  printf '%s\n%s\n' "$first_out" "$PROBE_OUT" >&2
  err "could not tell whether the baseline migration $BASELINE_MIGRATION is recorded as finished (see the Prisma errors above). Nothing was changed; the server does not start."
  exit 3
}

# recover_interrupted_baseline: the history has no finished migration and the
# database has no tables. Marks the open row as rolled back only when RECOVER_SQL
# proves in one transaction that it is the baseline of a start that was cut off.
# Returns when migrate deploy should run; exits 3 when another process holds the
# lock or has a write transaction open, or the state could not be read.
recover_interrupted_baseline() {
  lock_disabled && return 0
  if probe "$RECOVER_SQL"; then
    say "the history holds the baseline migration $BASELINE_MIGRATION as the only open row, with no error recorded and no step applied, the database has no tables and nobody holds the migration lock or has a write transaction open: the start that began it was cut off. Marked that row as rolled back (it is not applied)."
    return 0
  fi
  first_out=$PROBE_OUT
  if probe "$BUSY_SQL"; then
    lock_busy_exit
  fi
  second_out=$PROBE_OUT
  if probe "$NOT_INTERRUPTED_SQL"; then
    return 0
  fi
  printf '%s\n%s\n%s\n' "$first_out" "$second_out" "$PROBE_OUT" >&2
  err "could not tell whether the open history row is an interrupted baseline (see the Prisma errors above). Nothing was changed; the server does not start."
  exit 3
}

# stop_or_wait: the history has no finished migration and the database has
# tables. A held migration lock means another process is applying migrations
# (exit 3, the entrypoint retries); a free lock with the history still unfinished
# is the stale state (exit 1). Both facts are read in one transaction.
stop_or_wait() {
  lock_disabled && return 0
  probe "$LOCK_FREE_UNFINISHED_SQL" && return 0
  first_out=$PROBE_OUT
  if probe "$BUSY_SQL"; then
    lock_busy_exit
  fi
  printf '%s\n%s\n' "$first_out" "$PROBE_OUT" >&2
  err "could not tell whether another migration is running (or the history finished meanwhile; see the Prisma errors above). Nothing was changed; the server does not start. The entrypoint tries again."
  exit 3
}

if out=$(run_sql "$HISTORY_PRESENT_SQL" 2>&1); then
  # A history table with a finished migration is the normal case. One without
  # (a stale or empty table) next to application tables must not reach the
  # baseline SQL: it would fail on the existing tables and leave a failed row
  # that blocks every later start (P3009).
  if finished_out=$(run_sql "$HISTORY_FINISHED_SQL" 2>&1); then
    check_baseline_finished
    say "migration history found, applying pending migrations."
    deploy_and_exit
  fi
  if ! unfinished_out=$(run_sql "$HISTORY_UNFINISHED_SQL" 2>&1); then
    printf '%s\n%s\n' "$finished_out" "$unfinished_out" >&2
    err "could not read the migration history (see the Prisma errors above). Nothing was changed; the server does not start."
    exit 3
  fi
  check_empty
  if [ "$EMPTY" = yes ]; then
    recover_interrupted_baseline
    say "migration history without a finished migration, database has no tables; applying pending migrations."
    deploy_and_exit
  fi
  stop_or_wait
  err "the database has tables and a migration history table (public._prisma_migrations) in which no migration is finished."
  err "Running the baseline migration would fail on the existing tables and leave a failed row that blocks every later start. Stopped before changing anything; the server does not start."
  err "Recovery ($GUIDE): back up the database (pg_dump), inspect the table (SELECT * FROM _prisma_migrations). If the tables are a database from before migrations and the history table is a leftover, drop the history table (DROP TABLE _prisma_migrations) and start the backend again; the next start compares the tables with $BASELINE_SCHEMA. Do not run prisma db push."
  exit 1
fi
if ! absent_out=$(run_sql "$HISTORY_ABSENT_SQL" 2>&1); then
  printf '%s\n%s\n' "$out" "$absent_out" >&2
  err "could not tell whether the database has a migration history (see the Prisma errors above). Nothing was changed; the server does not start."
  exit 3
fi

check_empty
if [ "$EMPTY" = yes ]; then
  say "empty database, applying all migrations."
  deploy_and_exit
fi

say "the database has tables but no migration history (a database from before migrations); comparing it with the baseline schema $BASELINE_SCHEMA."
if [ ! -f "$BASELINE_SCHEMA" ]; then
  err "$BASELINE_SCHEMA is missing (it is the schema the baseline migration $BASELINE_MIGRATION creates, committed with the migrations). Nothing was changed; the server does not start."
  exit 1
fi
diff_out=$(prisma migrate diff --from-schema-datasource "$SCHEMA" --to-schema-datamodel "$BASELINE_SCHEMA" --exit-code 2>&1)
rc=$?
case $rc in
  0) ;;
  2)
    printf '%s\n' "$diff_out" >&2
    err "the database schema differs from the baseline schema $BASELINE_SCHEMA (the changes above would make it match). The comparison is with the baseline, not with the current $SCHEMA: later migrations are applied after the baseline is recorded."
    err "Stopped before changing anything; the server does not start. The baseline migration $BASELINE_MIGRATION is recorded as applied only for a database that matches the baseline schema exactly."
    err "Recovery ($GUIDE): back up the database (pg_dump), then either align the database with the baseline (npx --no-install prisma migrate diff --from-schema-datasource $SCHEMA --to-schema-datamodel $BASELINE_SCHEMA --script prints the SQL; review it, it can drop columns and data) or, when the difference is known to be harmless, resolve by hand after review: npx --no-install prisma migrate resolve --applied $BASELINE_MIGRATION --schema $SCHEMA; then start the backend again (later migrations are applied by the start). Do not run prisma db push."
    exit 1
    ;;
  *)
    printf '%s\n' "$diff_out" >&2
    err "could not compare the database with $BASELINE_SCHEMA (prisma migrate diff exit $rc, see above). Nothing was changed; the server does not start."
    exit 3
    ;;
esac

say "the database matches the baseline schema $BASELINE_SCHEMA, recording the baseline migration $BASELINE_MIGRATION as applied."
if ! prisma migrate resolve --applied "$BASELINE_MIGRATION" --schema "$SCHEMA"; then
  err "prisma migrate resolve failed, see the Prisma error above. No migration was run; the server does not start. See $GUIDE."
  exit 1
fi
deploy_and_exit
