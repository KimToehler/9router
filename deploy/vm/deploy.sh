#!/usr/bin/env bash
# Deploy the 9router fork (+ optional headroom) + Traefik to the dedicated VM
# without dropping requests: blue/green slots behind Traefik.
#
#   deploy/vm/deploy.sh [--standby] [--update-traefik] [--ref <git-ref>] [--drain-timeout <s>] root@<vm-ip>
#
# Each release runs in one of two slots, compose project 9router-<slot> in
# /srv/9router-<slot> (blue/green). Both share the 9router-data volume. Steps:
#   1. ship `git archive <ref>` to /srv/9router-<idle>/src with
#      deploy/vm/9router/docker-compose.yml and .env ($SECRETS/9router.env +
#      deploy-managed keys); /srv/traefik/* from deploy/vm/traefik/* +
#      $SECRETS/traefik.env, /srv/traefik/acme.json from $SECRETS ONLY if the VM
#      has none, /root/.docker/config.json from $SECRETS/registry.json
#   2. build 9router:fork-<sha> on the VM while the live slot keeps serving
#   3. start the idle slot. Its Traefik router has a higher priority (deploy
#      time) but Traefik only routes to it once its healthcheck is healthy, so
#      the switch has no gap. The script waits until
#      https://$NINEROUTER_HOST/api/health answers from the new release.
#   4. drain the old slot: it gets no new requests, and the script waits until
#      Traefik holds no connection to it (in-flight SSE streams finished, at
#      most --drain-timeout seconds, default 900), then removes it.
# If the new slot never turns healthy, it is removed and the old slot keeps
# serving. The first run also drains and removes the pre-slot deployment
# (compose project 9router in /srv/9router).
#
# Token refresh: $DATA_DIR/active-release (in 9router-data) names the one
# release whose background OAuth refresh may run, so the two slots never spend
# the same rotating refresh token. A pre-slot deployment cannot read it; while
# one drains, the new slot does not refresh in the background.
#
# --standby  sets DISABLE_BACKGROUND_TOKEN_REFRESH=true. Use it while onara
#            still serves traffic: both instances hold the same OAuth refresh
#            tokens, and a refresh on the VM would rotate them and log onara's
#            accounts out. Deploy WITHOUT it at cutover (after migrate-data.sh).
#
# --update-traefik  pulls a newer traefik:v3.6 image. Recreating Traefik drops
#            every open connection, so a normal deploy leaves the running
#            Traefik alone (it is only recreated when its compose config changes).
#
# Secrets dir: ${DEPLOY_SECRETS_DIR:-~/.config/9router-deploy} (import-secrets.sh).
set -euo pipefail

STANDBY=0
UPDATE_TRAEFIK=0
REF=HEAD
DRAIN_TIMEOUT=900
VM_SSH=""
while [ $# -gt 0 ]; do
  case "$1" in
    --standby) STANDBY=1 ;;
    --update-traefik) UPDATE_TRAEFIK=1 ;;
    --ref) REF="${2:?--ref needs a value}"; shift ;;
    --drain-timeout) DRAIN_TIMEOUT="${2:?--drain-timeout needs seconds}"; shift ;;
    -h|--help) sed -n '2,41p' "$0"; exit 0 ;;
    *) VM_SSH="$1" ;;
  esac
  shift
done
[ -n "$VM_SSH" ] || { echo "usage: deploy.sh [--standby] [--update-traefik] [--ref <git-ref>] [--drain-timeout <s>] root@<vm-ip>" >&2; exit 2; }
case "$DRAIN_TIMEOUT" in ''|*[!0-9]*) echo "ERROR: --drain-timeout must be whole seconds" >&2; exit 2 ;; esac

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
SECRETS="${DEPLOY_SECRETS_DIR:-$HOME/.config/9router-deploy}"
VM_HOST="${VM_SSH#*@}"

for f in 9router.env registry.json acme.json traefik.env; do
  [ -s "$SECRETS/$f" ] || { echo "ERROR: missing $SECRETS/$f (run deploy/vm/import-secrets.sh)" >&2; exit 1; }
done

SHA="$(git -C "$REPO" rev-parse --short=12 "$REF^{commit}")"
VERSION="$(git -C "$REPO" show "$SHA:package.json" | sed -n 's/^  "version": "\(.*\)",$/\1/p')"
IMAGE="9router:fork-$SHA"
if [ "$REF" = HEAD ] && [ -n "$(git -C "$REPO" status --porcelain --untracked-files=no)" ]; then
  echo "WARN: uncommitted changes are NOT deployed; shipping commit $SHA" >&2
fi
NINEROUTER_HOST="$(sed -n 's/^NINEROUTER_HOST=//p' "$SECRETS/9router.env" | tr -d '"' | tail -n 1)"
NINEROUTER_HOST="${NINEROUTER_HOST:-router.onara.eu}"
DASHBOARD_HOST="$(sed -n 's/^TRAEFIK_DASHBOARD_HOST=//p' "$SECRETS/traefik.env" | tr -d "\"'" | tail -n 1)"

SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=30)
vm() { ssh "${SSH_OPTS[@]}" "$VM_SSH" "$@"; }
# put LOCAL REMOTE MODE: upload one file atomically.
put() { vm "umask 077; cat > '$2.tmp' && chmod $3 '$2.tmp' && mv '$2.tmp' '$2'" <"$1"; }

# Shell functions for every remote step. A slot is blue, green or legacy (the
# pre-slot compose project 9router in /srv/9router).
REMOTE_LIB='
slot_project() { [ "$1" = legacy ] && echo 9router || echo "9router-$1"; }
slot_dir() { [ "$1" = legacy ] && echo /srv/9router || echo "/srv/9router-$1"; }
slot_app() { [ "$1" = legacy ] && echo 9router || echo "9router-$1"; }
slot_running() {
  [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$(slot_project "$1")" \
    --filter label=com.docker.compose.service=9router)" ]
}
marker_path() { echo "$(docker volume inspect -f "{{.Mountpoint}}" 9router-data)/active-release"; }
# set_marker RELEASE: name the release allowed to refresh OAuth tokens in the
# background (empty: remove the marker, every release refreshes).
set_marker() {
  m="$(marker_path)"
  if [ -n "$1" ]; then printf "%s\n" "$1" >"$m.tmp" && chmod 644 "$m.tmp" && mv "$m.tmp" "$m"; else rm -f "$m"; fi
}
# Connections Traefik holds to the slot (container-local probes excluded).
slot_connections() {
  pid="$(docker inspect -f "{{.State.Pid}}" "$(slot_app "$1")-netns")"
  nsenter -t "$pid" -n ss -Htn state established "( sport = :20128 )" \
    | awk "\$4 !~ /^127\\./ && \$4 !~ /^\\[::1\\]/" | wc -l
}
# drain SLOT TIMEOUT: wait until no connection is left (or TIMEOUT), then remove.
drain() {
  waited=0
  while n="$(slot_connections "$1")" && [ "$n" -gt 0 ]; do
    if [ "$waited" -ge "$2" ]; then
      echo "drain timeout after ${2}s with $n open connection(s); stopping $1 anyway"
      break
    fi
    [ $((waited % 30)) -eq 0 ] && echo "$1: $n open connection(s), waiting (${waited}s)"
    sleep 5
    waited=$((waited + 5))
  done
  echo "$1 drained after ${waited}s; removing"
  (cd "$(slot_dir "$1")" && docker compose -p "$(slot_project "$1")" down --remove-orphans)
}
'
# rvm SCRIPT: run SCRIPT on the VM with REMOTE_LIB loaded.
rvm() { vm "set -euo pipefail; $REMOTE_LIB
$1"; }

echo "== Deploying $IMAGE (v$VERSION) to $VM_SSH (standby=$STANDBY)"
vm 'cloud-init status --wait >/dev/null 2>&1 || true; command -v docker >/dev/null && docker compose version >/dev/null && command -v nsenter >/dev/null && command -v ss >/dev/null' || {
  echo "ERROR: docker/compose/nsenter/ss not available on $VM_SSH (cloud-init still running or failed?)" >&2
  exit 1
}
vm 'mkdir -p /srv/traefik /root/.docker && docker volume create 9router-data >/dev/null && docker volume create headroom-workspace >/dev/null'

# Live slot: the running slot named in active-release (also as pending-<release>
# while a legacy slot drains); else the only running slot (a pre-marker
# deployment). Two running slots without a match mean a previous rollout
# stopped midway: refuse rather than guess.
DETECTED="$(rvm '
marker="$(cat "$(marker_path)" 2>/dev/null || true)"
running=""
for s in legacy blue green; do
  if slot_running "$s"; then running="$running $s"; fi
done
live=""
for s in $running; do
  if [ "$s" = legacy ]; then continue; fi
  release="$(docker inspect -f "{{range .Config.Env}}{{println .}}{{end}}" "$(slot_app "$s")" \
    | sed -n "s/^NINEROUTER_RELEASE=//p")"
  if [ -n "$marker" ] && { [ "$release" = "$marker" ] || [ "pending-$release" = "$marker" ]; }; then live="$s"; fi
done
if [ -z "$live" ]; then
  set -- $running
  if [ $# -gt 1 ]; then echo "ERROR: slots running:$running and none matches active-release \"$marker\"" >&2; exit 1; fi
  live="${1:-none}"
fi
legacy=no
if slot_running legacy; then legacy=yes; fi
echo "$live ${marker:--} $legacy"')"
read -r LIVE PREV_MARKER LEGACY_RUNNING <<<"$DETECTED"
if [ "$PREV_MARKER" = - ]; then PREV_MARKER=""; fi
case "$LIVE" in blue) SLOT=green ;; *) SLOT=blue ;; esac
RELEASE="$SLOT-$SHA"
PRIORITY="$(date +%s)"
echo "live slot: $LIVE; deploying to: $SLOT (release $RELEASE, router priority $PRIORITY)"

# The target slot may still run from an earlier rollout (stopped before it
# drained, or a failed start). It gets no new requests, so drain it first.
rvm "if slot_running $SLOT; then echo '$SLOT still running from an earlier rollout'; drain $SLOT $DRAIN_TIMEOUT; fi"

DIR="/srv/9router-$SLOT"
echo "== Shipping source"
git -C "$REPO" archive --format=tar.gz "$SHA" \
  | vm "mkdir -p $DIR && rm -rf $DIR/src.new && mkdir -p $DIR/src.new && tar -xzf - -C $DIR/src.new && rm -rf $DIR/src && mv $DIR/src.new $DIR/src"

echo "== Shipping config"
put "$HERE/9router/docker-compose.yml" "$DIR/docker-compose.yml" 644
ENV_TMP="$(mktemp)"
trap 'rm -f "$ENV_TMP"' EXIT
{
  grep -v -E '^(NINEROUTER_IMAGE|APP_VERSION|DISABLE_BACKGROUND_TOKEN_REFRESH|COMPOSE_PROJECT_NAME|SLOT|RELEASE|ROUTER_PRIORITY)=' "$SECRETS/9router.env"
  echo
  echo "# --- managed by deploy/vm/deploy.sh ---"
  echo "COMPOSE_PROJECT_NAME=9router-$SLOT"
  echo "SLOT=$SLOT"
  echo "RELEASE=$RELEASE"
  echo "ROUTER_PRIORITY=$PRIORITY"
  echo "NINEROUTER_IMAGE=$IMAGE"
  echo "APP_VERSION=$VERSION"
  [ "$STANDBY" -eq 1 ] && echo "DISABLE_BACKGROUND_TOKEN_REFRESH=true"
  true
} >"$ENV_TMP"
put "$ENV_TMP" "$DIR/.env" 600
put "$HERE/traefik/docker-compose.yaml" /srv/traefik/docker-compose.yaml 644
put "$HERE/traefik/docker-compose.dashboard.yaml" /srv/traefik/docker-compose.dashboard.yaml 644
put "$HERE/traefik/traefik.yml" /srv/traefik/traefik.yml 644
put "$SECRETS/traefik.env" /srv/traefik/.env 600
put "$SECRETS/registry.json" /root/.docker/config.json 600
if vm 'test -s /srv/traefik/acme.json'; then
  echo "keep /srv/traefik/acme.json (already on VM)"
else
  put "$SECRETS/acme.json" /srv/traefik/acme.json 600
fi

echo "== Starting Traefik"
TRAEFIK_FILES="-f docker-compose.yaml"
[ -n "$DASHBOARD_HOST" ] && TRAEFIK_FILES="$TRAEFIK_FILES -f docker-compose.dashboard.yaml"
TRAEFIK_PULL=""
[ "$UPDATE_TRAEFIK" -eq 1 ] && TRAEFIK_PULL="docker compose $TRAEFIK_FILES pull -q &&"
vm "docker network inspect traefik >/dev/null 2>&1 || docker network create traefik >/dev/null
cd /srv/traefik && $TRAEFIK_PULL docker compose $TRAEFIK_FILES up -d --remove-orphans"

echo "== Building $IMAGE on the VM"
vm "cd $DIR && docker compose pull -q --ignore-buildable && docker compose build 9router"

# Background refresh moves to the new release before it boots; an old slot
# stops at its next refresh. A legacy slot cannot read the marker, so while one
# runs the new slot stays out (pending-<release> matches no release).
if [ "$LEGACY_RUNNING" = yes ]; then START_MARKER="pending-$RELEASE"; else START_MARKER="$RELEASE"; fi
rvm "set_marker '$START_MARKER'"

# rollback: remove the new slot and hand refresh back to the old one.
rollback() {
  echo "ERROR: $1; removing $SLOT, $LIVE keeps serving" >&2
  rvm "set_marker '$PREV_MARKER'; cd $DIR && docker compose down --remove-orphans" || true
  exit 1
}

echo "== Starting slot $SLOT next to $LIVE"
vm "cd $DIR && docker compose up -d --remove-orphans" || rollback "docker compose up failed"

echo "== Waiting for 9router-$SLOT healthcheck"
vm "for i in \$(seq 1 60); do
  s=\"\$(docker inspect -f '{{.State.Health.Status}}' 9router-$SLOT 2>/dev/null || echo missing)\"
  [ \"\$s\" = healthy ] && { echo '9router-$SLOT healthy'; exit 0; }
  sleep 5
done
echo \"9router-$SLOT not healthy (last: \$s)\"; docker logs --tail 50 9router-$SLOT; exit 1" \
  || rollback "9router-$SLOT never turned healthy"

echo "== Probing https://$NINEROUTER_HOST/api/health via $VM_HOST for release $RELEASE"
RESOLVE_IP="$VM_HOST"
case "$RESOLVE_IP" in *:*) RESOLVE_IP="[$RESOLVE_IP]" ;; esac
served=""
for _ in $(seq 1 15); do
  headers="$(curl -sS -o /dev/null -D - --max-time 20 \
    --resolve "$NINEROUTER_HOST:443:$RESOLVE_IP" "https://$NINEROUTER_HOST/api/health" || true)"
  code="$(printf '%s' "$headers" | sed -n 's/^HTTP\/[0-9.]* \([0-9]*\).*/\1/p' | tail -n 1)"
  served="$(printf '%s' "$headers" | tr -d '\r' | sed -n 's/^[Xx]-9router-[Rr]elease: //p' | tail -n 1)"
  [ "$code" = 200 ] && [ "$served" = "$RELEASE" ] && break
  sleep 2
done
echo "HTTPS /api/health -> ${code:-none} from release ${served:-unknown}"
[ "$code" = 200 ] && [ "$served" = "$RELEASE" ] || rollback "Traefik does not route $NINEROUTER_HOST to $RELEASE"

echo "== Draining old slots (up to ${DRAIN_TIMEOUT}s each)"
rvm "for s in legacy blue green; do
  if [ \"\$s\" != $SLOT ] && slot_running \"\$s\"; then drain \"\$s\" $DRAIN_TIMEOUT; fi
done"
[ "$START_MARKER" = "$RELEASE" ] || rvm "set_marker '$RELEASE'"
vm 'docker ps --format "table {{.Names}}\t{{.Image}}\t{{.Status}}"; docker image prune -f >/dev/null'
echo "Deployed $IMAGE as $RELEASE."
