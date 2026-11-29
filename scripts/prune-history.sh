#!/usr/bin/env bash
# Opt-in retention for the panel's two unbounded history tables (production stack,
# docker-compose.prod.yml).
#
# What grows: deploys.log (the full output of every deploy, an unbounded text column) and
# audit_logs (append-only by design). Nothing in the panel ever deletes either, so on a busy
# panel they are what slowly fills the database volume.
#
# What this script prunes, and nothing else:
#   * Deploy logs: sets deploys.log to NULL on a row only when ALL of these hold: its status
#     is 'success', it is older than PRUNE_DEPLOY_LOG_DAYS, and it is NOT one of the newest 20
#     deploys of its app (any status counts toward the 20). The deploy row itself (status,
#     commits, duration, trigger) is kept and no deploys row is ever deleted.
#     Logs of failed, rolled_back, interrupted and running deploys are never touched: the API
#     derives the `outcome` of a failed deploy from its log and the status fallback and the
#     startup recovery recognise blocked deploys by their log. A successful deploy's outcome is
#     `success` whatever its log. Blocked and conflicting deploys are written with status
#     failed, so the `status = 'success'` condition is what keeps every log that other code
#     reads. Keeping the newest 20 per app is an extra margin, not what makes this safe.
#   * Audit log: kept forever by default. Only when PRUNE_AUDIT_DAYS is set, rows older than
#     that many days are deleted.
#
# The prune runs in one transaction (both statements or neither), then VACUUM (ANALYZE) on the
# touched tables. Plain VACUUM, not FULL: the freed space is reused by later rows but is not
# returned to the host.
#
# Without --yes nothing is written: the script prints how many rows it would change and exits 2.
#
# Usage:   scripts/prune-history.sh [--yes]
# Cron:    43 3 * * 0 cd /path/to/deploy-panel && scripts/prune-history.sh --yes >> "$HOME/deploy-panel-prune.log" 2>&1
#
# Environment (all optional; an empty value counts as unset and the default applies):
#   PRUNE_COMPOSE_FILE     compose file of the stack (default: <repo>/docker-compose.prod.yml).
#                          The dev stack file docker-compose.yml of this checkout is refused.
#   PRUNE_DB_SERVICE       compose service that runs Postgres (default: db)
#   PG_USER / PG_DB        database user and name (default: deploy_panel / deploy_panel)
#   PRUNE_DEPLOY_LOG_DAYS  age in days after which a successful deploy's log is cleared
#                          (default: 90; a whole number from 1 to 999999)
#   PRUNE_AUDIT_DAYS       unset or empty: the audit log is not touched. Otherwise rows older
#                          than this many days are deleted (a whole number from 1 to 999999)
#
# Exit codes:
#   0  pruned (or nothing to prune)
#   1  the SQL or the VACUUM failed (a failed prune statement rolls the transaction back)
#   2  refused: bad configuration, compose file missing or the dev stack file, the db service
#      is not running, or --yes was not given (dry run)
set -euo pipefail
umask 077

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${PRUNE_COMPOSE_FILE:-$REPO_ROOT/docker-compose.prod.yml}"
DB_SERVICE="${PRUNE_DB_SERVICE:-db}"
PG_USER="${PG_USER:-deploy_panel}"
PG_DB="${PG_DB:-deploy_panel}"
DEPLOY_LOG_DAYS="${PRUNE_DEPLOY_LOG_DAYS:-90}"
AUDIT_DAYS="${PRUNE_AUDIT_DAYS:-}"
# The newest deploys of each app whose logs are never cleared: a margin over the 20-row
# lookbacks of the status fallback (backend/src/lib/stream-deploy.ts) and of the startup
# recovery (lib/startup.ts), which only read the logs of non-success rows.
KEEP_NEWEST=20

refuse() { echo "prune-history: $*" >&2; exit 2; }

confirmed=0
for arg in "$@"; do
  case "$arg" in
    --yes) confirmed=1 ;;
    *) refuse "unknown argument '$arg' (usage: scripts/prune-history.sh [--yes])" ;;
  esac
done

# whole_days <name> <value>: a plain decimal of at most 6 digits and at least 1; prints the
# value with leading zeros removed (08 and 010 are decimal).
whole_days() {
  case "$2" in ''|*[!0-9]*) refuse "$1 must be a whole number of days, got '$2'" ;; esac
  [ "${#2}" -le 6 ] || refuse "$1 has more than 6 digits: '$2'"
  local n=$((10#$2))
  [ "$n" -ge 1 ] || refuse "$1 must be at least 1"
  echo "$n"
}

DEPLOY_LOG_DAYS="$(whole_days PRUNE_DEPLOY_LOG_DAYS "$DEPLOY_LOG_DAYS")"
if [ -n "$AUDIT_DAYS" ]; then AUDIT_DAYS="$(whole_days PRUNE_AUDIT_DAYS "$AUDIT_DAYS")"; fi
[ -f "$COMPOSE_FILE" ] || refuse "compose file not found: $COMPOSE_FILE"

phys_repo="$(cd "$REPO_ROOT" && pwd -P)"
# The dev stack (docker-compose.yml) has its own throwaway database; pruning it from a
# production script is always a mistake. The -ef test also catches a symlink or hardlink.
phys_compose="$(cd "$(dirname "$COMPOSE_FILE")" && pwd -P)/$(basename "$COMPOSE_FILE")"
if [ "$phys_compose" = "$phys_repo/docker-compose.yml" ] || [ "$COMPOSE_FILE" -ef "$REPO_ROOT/docker-compose.yml" ]; then
  refuse "$COMPOSE_FILE is the development stack; this script only handles docker-compose.prod.yml"
fi

DC=(docker compose -f "$COMPOSE_FILE")

running="$("${DC[@]}" ps --status running --services)" \
  || refuse "docker compose could not list the services of $COMPOSE_FILE"
grep -qx "$DB_SERVICE" <<< "$running" \
  || refuse "service '$DB_SERVICE' is not running in $COMPOSE_FILE; start the production stack first"

# The rows the deploy statement reaches. One definition, used by the dry-run count and the update.
deploy_ids_sql="SELECT id FROM (
  SELECT id, status, log, \"createdAt\",
         row_number() OVER (PARTITION BY \"appId\" ORDER BY \"createdAt\" DESC, id DESC) AS rn
  FROM deploys
) ranked
WHERE rn > $KEEP_NEWEST
  AND status = 'success'
  AND log IS NOT NULL
  AND \"createdAt\" < now() - interval '$DEPLOY_LOG_DAYS days'"
deploy_update_sql="UPDATE deploys SET log = NULL WHERE id IN ($deploy_ids_sql);"
# The audit predicate exists only when PRUNE_AUDIT_DAYS is set; the dry-run count and the
# DELETE share it.
audit_where=""
audit_delete_sql=""
if [ -n "$AUDIT_DAYS" ]; then
  audit_where="\"createdAt\" < now() - interval '$AUDIT_DAYS days'"
  audit_delete_sql="DELETE FROM audit_logs WHERE $audit_where;"
fi

# psql_run: read SQL on stdin, run it in the db container, stop at the first error.
psql_run() { "${DC[@]}" exec -T "$DB_SERVICE" psql -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DB" -tA; }

if [ "$confirmed" -ne 1 ]; then
  count_sql="SELECT count(*) FROM ($deploy_ids_sql) t;"
  if [ -n "$AUDIT_DAYS" ]; then
    count_sql="$count_sql
SELECT count(*) FROM audit_logs WHERE $audit_where;"
  fi
  counts="$(psql_run <<< "$count_sql")" || { echo "prune-history: the count query failed" >&2; exit 1; }
  deploy_count="$(sed -n 1p <<< "$counts")"
  echo "prune-history: would clear the log of $deploy_count successful deploy(s) older than $DEPLOY_LOG_DAYS days (outside the newest $KEEP_NEWEST of each app)"
  if [ -n "$AUDIT_DAYS" ]; then
    echo "prune-history: would delete $(sed -n 2p <<< "$counts") audit log row(s) older than $AUDIT_DAYS days"
  else
    echo "prune-history: audit log untouched (PRUNE_AUDIT_DAYS is not set)"
  fi
  echo "prune-history: nothing was written; run with --yes to prune" >&2
  exit 2
fi

sql="BEGIN;
$deploy_update_sql"
if [ -n "$AUDIT_DAYS" ]; then
  sql="$sql
$audit_delete_sql"
fi
sql="$sql
COMMIT;"

# One session: the transaction first, then the VACUUMs (they cannot run inside it). With
# ON_ERROR_STOP a failed statement ends the session before COMMIT, which rolls it back.
vacuum_sql="VACUUM (ANALYZE) deploys;"
if [ -n "$AUDIT_DAYS" ]; then vacuum_sql="$vacuum_sql
VACUUM (ANALYZE) audit_logs;"; fi

if ! result="$(psql_run <<< "$sql
$vacuum_sql")"; then
  [ -z "$result" ] || echo "$result" >&2
  echo "prune-history: the SQL or the VACUUM failed; the prune is committed only if COMMIT appears in the output above" >&2
  exit 1
fi
while IFS= read -r line; do
  [ -z "$line" ] || echo "prune-history: $line"
done <<< "$result"
echo "prune-history: done"
