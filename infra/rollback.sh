#!/usr/bin/env bash
#
# Roll services back to the image the last deploy replaced.
#
# infra/deploy.sh promotes the outgoing image to :previous after a healthy deploy.
# This points :latest back at it and recreates the containers.
#
# THIS ROLLS BACK CODE ONLY. Migrations are forward-only — if the deploy you are
# undoing added one, it has already been applied and the older image may not
# understand the schema it now finds. Check whether packages/gateway/drizzle
# gained a file in the deploy you are reverting before relying on this.
#
# Usage: infra/rollback.sh [service...]    (default: gateway client)
set -euo pipefail
# shellcheck source=infra/compose-images.sh
source "$(dirname "$0")/compose-images.sh"

id_of() { docker image inspect --format '{{.Id}}' "$1" 2>/dev/null; }

# Resolve every service before changing anything, so a missing rollback point on
# the second service can't leave the first one already reverted.
#
# migrate and gateway share one image (docker-compose.prod.yml says why), so
# `rollback.sh migrate` repoints the GATEWAY's :latest while recreating only the
# migrate job — the gateway keeps running the newer image, and the next deploy
# would then save that stale :latest as its rollback point. Roll the gateway
# back by naming the gateway; there is nothing separate to undo for migrate,
# since migrations are forward-only and an older image simply finds none pending.
for svc in "${SERVICES[@]}"; do
  img=$(image_of "$svc")
  prev=$(previous_of "$img")
  if ! docker image inspect "$prev" >/dev/null 2>&1; then
    echo "error: $prev does not exist — no deploy has recorded a rollback point for $svc" >&2
    exit 1
  fi
  if [ "$(id_of "$prev")" = "$(id_of "$img")" ]; then
    echo "note: $svc is already running the :previous image; rolling it back changes nothing"
  fi
done

for svc in "${SERVICES[@]}"; do
  img=$(image_of "$svc")
  docker tag "$(previous_of "$img")" "$img"
  echo "$svc -> $(id_of "$img" | cut -c8-19)"
done

docker compose -f "$COMPOSE" up -d --wait --wait-timeout 120 --force-recreate "${SERVICES[@]}"
# An explicit rollback supersedes any interrupted deployment.
for svc in "${SERVICES[@]}"; do
  img=$(image_of "$svc")
  pending="${img%:*}:deploy-base"
  if docker image inspect "$pending" >/dev/null 2>&1; then
    docker image rm "$pending" >/dev/null
  fi
done
docker compose -f "$COMPOSE" ps --format 'table {{.Service}}\t{{.Status}}'
