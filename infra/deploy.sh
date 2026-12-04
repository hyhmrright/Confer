#!/usr/bin/env bash
#
# Rebuild and restart production services, keeping the image each one replaces.
#
# `docker compose build` overwrites the :latest tag in place. The image that
# held it needs a temporary name through build and health verification. Only
# a successful replacement rotates the rollback point.
#
# Usage: infra/deploy.sh [service...]     (default: gateway client)
#
# Migrations need nothing extra here. The migrate service runs out of the
# gateway's own image — one tag, two commands — so rebuilding the gateway is
# what refreshes the migration set, and running it is compose's job: gateway
# depends_on migrate with service_completed_successfully, so `up` starts it and
# waits for exit 0 before the new gateway comes up, which is the order a
# forward-only migration needs anyway.
set -euo pipefail
# shellcheck source=infra/compose-images.sh
source "$(dirname "$0")/compose-images.sh"

bun run build

# Keep the last running image across a failed build/start and its retries.
# :previous continues to identify the last successful rollback point.
for svc in "${SERVICES[@]}"; do
  img=$(image_of "$svc")
  pending="${img%:*}:deploy-base"
  if docker image inspect "$pending" >/dev/null 2>&1; then
    continue
  fi
  container=$(docker compose -f "$COMPOSE" ps -q "$svc")
  if [[ -n "$container" ]]; then
    running=$(docker inspect --format '{{.Image}}' "$container")
    docker tag "$running" "$pending"
  fi
done

docker compose -f "$COMPOSE" build "${SERVICES[@]}"
docker compose -f "$COMPOSE" up -d --wait --wait-timeout 120 "${SERVICES[@]}"

for svc in "${SERVICES[@]}"; do
  img=$(image_of "$svc")
  pending="${img%:*}:deploy-base"
  if docker image inspect "$pending" >/dev/null 2>&1; then
    # A no-op build must not replace a distinct rollback point with :latest.
    if [[ $(docker image inspect --format '{{.Id}}' "$pending") != "$(docker image inspect --format '{{.Id}}' "$img")" ]]; then
      docker tag "$pending" "$(previous_of "$img")"
    fi
    docker image rm "$pending" >/dev/null
  fi
done

# -a, so the migrate job appears. It has exited by the time this runs, and a
# deploy whose closing report says nothing at all about the migration step is
# how a failed one goes unnoticed.
docker compose -f "$COMPOSE" ps -a --format 'table {{.Service}}\t{{.Status}}'
