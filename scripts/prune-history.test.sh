#!/usr/bin/env bash
# Test driver for scripts/prune-history.sh. A fake `docker` on PATH stands in for compose and
# psql, so no container or Postgres is needed; it records every call and the SQL the script
# sends. The real SQL is exercised against Postgres by scripts/prune-history-roundtrip.sh.
# Run directly or from CI:
#   bash scripts/prune-history.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PRUNE_SCRIPT="$SCRIPT_DIR/prune-history.sh"
REPO="$(cd "$SCRIPT_DIR/.." && pwd)"

# Every case sets its inputs explicitly; nothing may leak in from the caller.
unset PRUNE_COMPOSE_FILE PRUNE_DB_SERVICE PRUNE_DEPLOY_LOG_DAYS PRUNE_AUDIT_DAYS PG_USER PG_DB

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT
FAKE_BIN="$WORKDIR/bin"
mkdir -p "$FAKE_BIN"

export FAKE_DOCKER_LOG="$WORKDIR/docker.log"
export FAKE_SQL_LOG="$WORKDIR/sql.log"
COMPOSE_FILE="$WORKDIR/compose.yml"
: > "$COMPOSE_FILE"

fail_count=0
pass_count=0
pass() { pass_count=$((pass_count + 1)); echo "PASS: $1"; }
fail() { fail_count=$((fail_count + 1)); echo "FAIL: $1"; }

# Fake docker. FAKE_RUNNING lists the running compose services, FAKE_PS_FAIL=1 makes the
# service listing fail, FAKE_PSQL_FAIL=1 makes `exec ... psql` fail, FAKE_COUNTS is the
# output of a count query. Every call is logged; the stdin of every psql call is appended to
# FAKE_SQL_LOG, one marker line per call.
cat > "$FAKE_BIN/docker" <<'EOF2'
#!/usr/bin/env bash
echo "$*" >> "$FAKE_DOCKER_LOG"
case "$*" in
  *" ps "*) [ "${FAKE_PS_FAIL:-0}" = 1 ] && exit 1; printf '%s\n' ${FAKE_RUNNING:-backend db}; exit 0 ;;
  *" exec "*psql*)
    echo "-- psql call" >> "$FAKE_SQL_LOG"
    sql="$(cat)"
    printf '%s\n' "$sql" >> "$FAKE_SQL_LOG"
    [ "${FAKE_PSQL_FAIL:-0}" = 1 ] && { echo "psql: ERROR: boom" >&2; exit 3; }
    [ "${FAKE_PSQL_FAIL:-0}" = 2 ] && { printf 'BEGIN\nUPDATE 4\n'; echo "psql: ERROR: boom" >&2; exit 3; }
    case "$sql" in
      *BEGIN*) printf 'BEGIN\nUPDATE 4\nCOMMIT\nVACUUM\n' ;;
      *) printf '%s\n' "${FAKE_COUNTS:-7}" ;;
    esac
    exit 0 ;;
  *) echo "fake docker: unexpected call: $*" >&2; exit 9 ;;
esac
EOF2
chmod +x "$FAKE_BIN/docker"

# run_prune [VAR=value ...] [-- args...]: sets rc, out_text, sql_text. PRUNE_COMPOSE_FILE is
# the temp compose file unless the caller sets it.
run_prune() {
  : > "$FAKE_DOCKER_LOG"; : > "$FAKE_SQL_LOG"
  local envs=() args=()
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  [ "$#" -eq 0 ] || shift
  args=("$@")
  rc=0
  out_text="$(env PATH="$FAKE_BIN:$PATH" PRUNE_COMPOSE_FILE="$COMPOSE_FILE" ${envs[@]+"${envs[@]}"} "$PRUNE_SCRIPT" ${args[@]+"${args[@]}"} 2>&1)" || rc=$?
  sql_text="$(cat "$FAKE_SQL_LOG")"
}
psql_calls() { grep -c ' exec ' "$FAKE_DOCKER_LOG" || true; }
sql_has() { grep -qF -- "$1" <<< "$sql_text"; }
# line number of the first line containing a string, 0 when absent
sql_line() { grep -nF -- "$1" "$FAKE_SQL_LOG" | head -1 | cut -d: -f1 | grep . || echo 0; }

# (a) --yes with defaults: one psql session, one BEGIN/COMMIT pair around the deploy
#     statement, cutoff 90 days, newest 20 kept, only success rows, VACUUM after COMMIT, no
#     audit statement and no audit vacuum
{
  run_prune -- --yes
  b=$(sql_line 'BEGIN;'); u=$(sql_line 'UPDATE deploys SET log = NULL'); c=$(sql_line 'COMMIT;'); v=$(sql_line 'VACUUM (ANALYZE) deploys;')
  if [ "$rc" -eq 0 ] && [ "$(psql_calls)" = 1 ] && [ "$(grep -c 'BEGIN;' "$FAKE_SQL_LOG")" = 1 ] && [ "$(grep -c 'COMMIT;' "$FAKE_SQL_LOG")" = 1 ] \
    && [ "$b" -gt 0 ] && [ "$b" -lt "$u" ] && [ "$u" -lt "$c" ] && [ "$c" -lt "$v" ] \
    && sql_has "interval '90 days'" && sql_has 'rn > 20' && sql_has "status = 'success'" && sql_has 'log IS NOT NULL' \
    && sql_has 'PARTITION BY "appId" ORDER BY "createdAt" DESC' \
    && ! sql_has 'audit_logs' && ! sql_has 'DELETE' \
    && grep -q "compose -f $COMPOSE_FILE exec -T db psql -v ON_ERROR_STOP=1 -U deploy_panel -d deploy_panel" "$FAKE_DOCKER_LOG" \
    && grep -q 'UPDATE 4' <<< "$out_text" && grep -q 'done' <<< "$out_text"; then
    pass "(a) --yes defaults: one session, BEGIN/UPDATE/COMMIT/VACUUM in order, 90 days, newest 20, success only, no audit statement"
  else
    fail "(a) --yes defaults: rc=$rc calls=$(psql_calls) b=$b u=$u c=$c v=$v"
  fi
}

# (b) the deploy statement never deletes a deploys row
{
  run_prune -- --yes
  if ! sql_has 'DELETE FROM deploys' && ! sql_has 'TRUNCATE' && ! sql_has 'DROP'; then
    pass "(b) no statement deletes, truncates or drops anything of deploys"
  else
    fail "(b) the SQL touches deploys rows destructively"
  fi
}

# (c) without --yes: exit 2, only the read-only count query reaches the database
{
  run_prune
  if [ "$rc" -eq 2 ] && [ "$(psql_calls)" = 1 ] && sql_has 'SELECT count(*)' \
    && ! sql_has 'BEGIN' && ! sql_has 'UPDATE' && ! sql_has 'DELETE' && ! sql_has 'VACUUM' && ! sql_has 'COMMIT' \
    && grep -q 'would clear the log of 7 successful deploy' <<< "$out_text" && grep -q 'nothing was written' <<< "$out_text" \
    && grep -q 'audit log untouched' <<< "$out_text"; then
    pass "(c) no --yes: counts printed, exit 2, no write statement sent"
  else
    fail "(c) no --yes: rc=$rc calls=$(psql_calls) out=$out_text"
  fi
}

# (c2) dry run with the audit variable set counts audit rows too and still writes nothing
{
  run_prune PRUNE_AUDIT_DAYS=30 FAKE_COUNTS=$'7\n3'
  if [ "$rc" -eq 2 ] && sql_has "FROM audit_logs WHERE" && sql_has "interval '30 days'" \
    && ! sql_has 'DELETE' && ! sql_has 'UPDATE' && ! sql_has 'BEGIN' \
    && grep -q 'would delete 3 audit log row' <<< "$out_text"; then
    pass "(c2) dry run with PRUNE_AUDIT_DAYS: audit count printed, nothing written"
  else
    fail "(c2) dry run with audit: rc=$rc out=$out_text"
  fi
}

# (d) PRUNE_AUDIT_DAYS unset, empty, set: the audit DELETE is absent, absent, present; the
#     audit VACUUM follows the same rule; the single BEGIN/COMMIT pair wraps both statements
{
  run_prune -- --yes; r1=$rc; a1=0; sql_has 'audit_logs' && a1=1
  run_prune PRUNE_AUDIT_DAYS= -- --yes; r2=$rc; a2=0; sql_has 'audit_logs' && a2=1
  run_prune PRUNE_AUDIT_DAYS=30 -- --yes; r3=$rc; a3=0; sql_has 'DELETE FROM audit_logs' && a3=1
  u=$(sql_line 'UPDATE deploys SET log = NULL'); d=$(sql_line 'DELETE FROM audit_logs'); c=$(sql_line 'COMMIT;'); b=$(sql_line 'BEGIN;')
  if [ "$r1$r2$r3" = 000 ] && [ "$a1" = 0 ] && [ "$a2" = 0 ] && [ "$a3" = 1 ] \
    && sql_has "interval '30 days'" && sql_has 'VACUUM (ANALYZE) audit_logs;' && sql_has 'VACUUM (ANALYZE) deploys;' \
    && [ "$(grep -c 'BEGIN;' "$FAKE_SQL_LOG")" = 1 ] && [ "$(grep -c 'COMMIT;' "$FAKE_SQL_LOG")" = 1 ] \
    && [ "$b" -lt "$u" ] && [ "$u" -lt "$d" ] && [ "$d" -lt "$c" ] && [ "$(psql_calls)" = 1 ]; then
    pass "(d) PRUNE_AUDIT_DAYS unset / empty / set: audit statement absent / absent / present, one BEGIN/COMMIT around both"
  else
    fail "(d) audit variable: rc=$r1/$r2/$r3 audit=$a1/$a2/$a3 b=$b u=$u d=$d c=$c"
  fi
}

# (e) PRUNE_DEPLOY_LOG_DAYS unset, empty and set: 90, 90 and the value; leading zeros are decimal
{
  run_prune -- --yes; r1=$rc; n1=0; sql_has "interval '90 days'" && n1=1
  run_prune PRUNE_DEPLOY_LOG_DAYS= -- --yes; r2=$rc; n2=0; sql_has "interval '90 days'" && n2=1
  run_prune PRUNE_DEPLOY_LOG_DAYS=30 -- --yes; r3=$rc; n3=0; sql_has "interval '30 days'" && ! sql_has "interval '90 days'" && n3=1
  run_prune PRUNE_DEPLOY_LOG_DAYS=008 -- --yes; r4=$rc; n4=0; sql_has "interval '8 days'" && n4=1
  run_prune PRUNE_DEPLOY_LOG_DAYS=010 -- --yes; r5=$rc; n5=0; sql_has "interval '10 days'" && n5=1
  run_prune PRUNE_DEPLOY_LOG_DAYS=999999 -- --yes; r6=$rc; n6=0; sql_has "interval '999999 days'" && n6=1
  if [ "$r1$r2$r3$r4$r5$r6" = 000000 ] && [ "$n1$n2$n3$n4$n5$n6" = 111111 ]; then
    pass "(e) PRUNE_DEPLOY_LOG_DAYS unset / empty -> 90, set -> the value; 008 and 010 are decimal; 6 digits accepted"
  else
    fail "(e) deploy days: rc=$r1$r2$r3$r4$r5$r6 cutoffs=$n1$n2$n3$n4$n5$n6"
  fi
}

# (f) both variables set together: each is used for its own table
{
  run_prune PRUNE_DEPLOY_LOG_DAYS=45 PRUNE_AUDIT_DAYS=200 -- --yes
  if [ "$rc" -eq 0 ] && sql_has "interval '45 days'" && sql_has "interval '200 days'" \
    && grep -F "interval '200 days'" "$FAKE_SQL_LOG" | grep -q 'audit_logs\|createdAt' && ! sql_has "interval '90 days'"; then
    pass "(f) both variables set: 45 days for deploy logs, 200 days for the audit log"
  else
    fail "(f) both variables: rc=$rc"
  fi
}

# (g) every bad value of PRUNE_DEPLOY_LOG_DAYS is refused with exit 2 before any docker call
{
  bad=0
  for v in 0 00 -5 abc 1.5 ' 5' '5 ' 1e3 1000000 1234567890 0000000001 ; do
    run_prune PRUNE_DEPLOY_LOG_DAYS="$v" -- --yes
    if [ "$rc" -ne 2 ] || [ -s "$FAKE_DOCKER_LOG" ] || ! grep -q 'PRUNE_DEPLOY_LOG_DAYS' <<< "$out_text"; then
      bad=$((bad + 1)); echo "  not refused: '$v' rc=$rc"
    fi
  done
  if [ "$bad" = 0 ]; then
    pass "(g) PRUNE_DEPLOY_LOG_DAYS 0, 00, -5, abc, 1.5, ' 5', '5 ', 1e3, 7 and 10 digits (also with leading zeros): exit 2, no docker call"
  else
    fail "(g) $bad bad PRUNE_DEPLOY_LOG_DAYS value(s) accepted"
  fi
}

# (h) every bad value of PRUNE_AUDIT_DAYS is refused the same way, also without --yes
{
  bad=0
  for v in 0 00 -5 abc 1.5 ' 5' 1000000 1234567890; do
    run_prune PRUNE_AUDIT_DAYS="$v" -- --yes
    if [ "$rc" -ne 2 ] || [ -s "$FAKE_DOCKER_LOG" ] || ! grep -q 'PRUNE_AUDIT_DAYS' <<< "$out_text"; then
      bad=$((bad + 1)); echo "  not refused: '$v' rc=$rc"
    fi
  done
  run_prune PRUNE_AUDIT_DAYS=0
  if [ "$rc" -ne 2 ] || [ -s "$FAKE_DOCKER_LOG" ]; then bad=$((bad + 1)); echo "  dry run did not refuse 0"; fi
  if [ "$bad" = 0 ]; then
    pass "(h) PRUNE_AUDIT_DAYS 0, 00, -5, abc, 1.5, ' 5', 7 and 10 digits: exit 2, no docker call"
  else
    fail "(h) $bad bad PRUNE_AUDIT_DAYS value(s) accepted"
  fi
}

# (i) a bad value is refused even when the other variable is fine and both are set
{
  run_prune PRUNE_DEPLOY_LOG_DAYS=30 PRUNE_AUDIT_DAYS=0 -- --yes; r1=$rc; u1=0; [ -s "$FAKE_DOCKER_LOG" ] && u1=1
  run_prune PRUNE_DEPLOY_LOG_DAYS=0 PRUNE_AUDIT_DAYS=30 -- --yes; r2=$rc; u2=0; [ -s "$FAKE_DOCKER_LOG" ] && u2=1
  if [ "$r1" = 2 ] && [ "$u1" = 0 ] && [ "$r2" = 2 ] && [ "$u2" = 0 ]; then
    pass "(i) one bad value of the two refuses the run"
  else
    fail "(i) mixed values: $r1 $u1 $r2 $u2"
  fi
}

# (j) the development stack file is refused before any docker call, also via .. , a symlink
#     to the directory and a file symlink
{
  run_prune PRUNE_COMPOSE_FILE="$REPO/docker-compose.yml" -- --yes; r1=$rc; u1=0; [ -s "$FAKE_DOCKER_LOG" ] && u1=1
  run_prune PRUNE_COMPOSE_FILE="$REPO/scripts/../docker-compose.yml" -- --yes; r2=$rc
  ln -sfn "$REPO" "$WORKDIR/repo_link"
  run_prune PRUNE_COMPOSE_FILE="$WORKDIR/repo_link/docker-compose.yml" -- --yes; r3=$rc
  ln -sf "$REPO/docker-compose.yml" "$WORKDIR/compose_symlink.yml"
  run_prune PRUNE_COMPOSE_FILE="$WORKDIR/compose_symlink.yml" -- --yes; r4=$rc
  if [ "$r1" = 2 ] && [ "$u1" = 0 ] && [ "$r2" = 2 ] && [ "$r3" = 2 ] && [ "$r4" = 2 ] && grep -q 'development stack' <<< "$out_text"; then
    pass "(j) docker-compose.yml (the dev stack) is refused, also via .. , a directory symlink and a file symlink"
  else
    fail "(j) dev stack file: $r1 docker=$u1 $r2 $r3 $r4"
  fi
}

# (k) a missing compose file is refused
{
  run_prune PRUNE_COMPOSE_FILE="$WORKDIR/nope.yml" -- --yes
  if [ "$rc" = 2 ] && [ ! -s "$FAKE_DOCKER_LOG" ] && grep -q 'compose file not found' <<< "$out_text"; then
    pass "(k) missing compose file -> exit 2, no docker call"
  else
    fail "(k) missing compose file: rc=$rc"
  fi
}

# (l) db service not running (also when the service listing fails): exit 2, no psql call; a
#     service whose name only contains "db" is not the db service; PRUNE_DB_SERVICE picks another
{
  run_prune FAKE_RUNNING=backend -- --yes; r1=$rc; e1=$(psql_calls)
  run_prune FAKE_PS_FAIL=1 -- --yes; r2=$rc; e2=$(psql_calls)
  run_prune FAKE_RUNNING="backend mydb" -- --yes; r3=$rc; e3=$(psql_calls)
  run_prune FAKE_RUNNING="backend mydb" PRUNE_DB_SERVICE=mydb -- --yes; r4=$rc; e4=$(psql_calls)
  if [ "$r1$e1" = 20 ] && [ "$r2$e2" = 20 ] && [ "$r3$e3" = 20 ] && [ "$r4" = 0 ] && [ "$e4" = 1 ] \
    && grep -q 'exec -T mydb psql' "$FAKE_DOCKER_LOG"; then
    pass "(l) db service not running / listing fails / name only contains db -> exit 2 with no psql call; PRUNE_DB_SERVICE honoured"
  else
    fail "(l) db service: $r1/$e1 $r2/$e2 $r3/$e3 $r4/$e4"
  fi
}

# (m) PG_USER / PG_DB are passed through to psql
{
  run_prune PG_USER=other_user PG_DB=other_db -- --yes
  if [ "$rc" -eq 0 ] && grep -q 'psql -v ON_ERROR_STOP=1 -U other_user -d other_db' "$FAKE_DOCKER_LOG"; then
    pass "(m) PG_USER / PG_DB override the defaults"
  else
    fail "(m) PG_USER/PG_DB: rc=$rc"
  fi
}

# (n) an unknown argument is refused before any docker call
{
  run_prune -- --force; r1=$rc; u1=0; [ -s "$FAKE_DOCKER_LOG" ] && u1=1
  run_prune -- --yes extra; r2=$rc
  if [ "$r1" = 2 ] && [ "$u1" = 0 ] && [ "$r2" = 2 ] && grep -q 'unknown argument' <<< "$out_text"; then
    pass "(n) unknown arguments -> exit 2, no docker call"
  else
    fail "(n) unknown argument: $r1 $u1 $r2"
  fi
}

# (o) a failing psql run is exit 1 for the prune and for the dry-run count
{
  run_prune FAKE_PSQL_FAIL=1 -- --yes; r1=$rc
  run_prune FAKE_PSQL_FAIL=1; r2=$rc
  if [ "$r1" = 1 ] && [ "$r2" = 1 ] && grep -q 'failed' <<< "$out_text"; then
    pass "(o) psql failure -> exit 1 (prune and dry-run count)"
  else
    fail "(o) psql failure: $r1 $r2"
  fi
}

# (p) a psql run that fails after printing output: the output reaches stderr (before the
#     failure message), shows no COMMIT, and the exit code is 1
{
  : > "$FAKE_DOCKER_LOG"; : > "$FAKE_SQL_LOG"
  rc=0
  env PATH="$FAKE_BIN:$PATH" PRUNE_COMPOSE_FILE="$COMPOSE_FILE" FAKE_PSQL_FAIL=2 "$PRUNE_SCRIPT" --yes > "$WORKDIR/p.out" 2> "$WORKDIR/p.err" || rc=$?
  b=$(grep -n '^BEGIN$' "$WORKDIR/p.err" | head -1 | cut -d: -f1 | grep . || echo 0)
  u=$(grep -n '^UPDATE 4$' "$WORKDIR/p.err" | head -1 | cut -d: -f1 | grep . || echo 0)
  m=$(grep -n 'failed; the prune is committed only if' "$WORKDIR/p.err" | head -1 | cut -d: -f1 | grep . || echo 0)
  if [ "$rc" = 1 ] && [ "$b" -gt 0 ] && [ "$b" -lt "$u" ] && [ "$u" -lt "$m" ] && ! grep -qx COMMIT "$WORKDIR/p.err" && ! grep -q 'prune-history: done' "$WORKDIR/p.out"; then
    pass "(p) psql fails after output: BEGIN and UPDATE reach stderr before the failure message, no COMMIT, exit 1"
  else
    fail "(p) failure output: rc=$rc b=$b u=$u m=$m"
  fi
}

echo "prune-history tests: $pass_count passed, $fail_count failed"
[ "$fail_count" -eq 0 ]
