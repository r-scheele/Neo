#!/usr/bin/env bash
# Builds the production image, then proves it starts, finishes one queued job and stops cleanly.
# Then starts and stops the same image with `npm start`, the way back that docs/DEPLOY_COOLIFY.md describes.
# Needs the PostgreSQL started by start-ci-postgres.sh. Every provider is mocked.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
image=neo-server-image-check
name=neo-server-image-check
base=http://127.0.0.1:3000
fail() { echo "::error::$1" >&2; docker logs --tail 60 "$name" >&2 || true; exit 1; }

# Docker Hub limits shared runners, so take the same base image from Public ECR first.
build() { docker build --file "$root/platform/neo-api/Dockerfile" --tag "$image" "$@" "$root"; }
build --build-context node:24-alpine=docker-image://public.ecr.aws/docker/library/node:24-alpine || build

start() {
  docker run --detach --name "$name" --network host \
    --env APP_ENV=local --env APP_URL="$base" --env PROCESS_ROLE=all --env PORT=3000 \
    --env DATABASE_URL=postgresql://neo:neo@127.0.0.1:5432/neo_test \
    --env MOCK_WHATSAPP_PROVIDER=true --env MOCK_AI_PROVIDER=true --env MOCK_PAYMENT_PROVIDER=true \
    --env MOCK_LOGISTICS_PROVIDER=true --env MOCK_IDENTITY_PROVIDER=true --env MOCK_UPLOAD_PROVIDER=true "$@"

  ready=false
  for _ in {1..90}; do
    if curl --fail --silent --max-time 2 "$base/ready" > /dev/null; then ready=true; break; fi
    [ "$(docker inspect --format '{{.State.Running}}' "$name")" = true ] || fail "The image stopped before it was ready."
    sleep 1
  done
  [ "$ready" = true ] || fail "The image was not ready after 90 seconds."
}

stop() {
  docker stop --time 20 "$name" > /dev/null
  code="$(docker inspect --format '{{.State.ExitCode}}' "$name")"
  [ "$code" = 0 ] || fail "The image exited with $code after a stop signal."
}

start "$image"

message='{"eventId":"image-check","providerMessageId":"image-check","fromPhoneNumber":"+2348000000001","messageType":"text","body":"Hello"}'
signature="$(printf '%s' "$message" | openssl dgst -sha256 -hmac mock-whatsapp-webhook-secret | sed 's/^.* //')"
curl --fail --silent --show-error --max-time 10 --header 'content-type: application/json' \
  --header "x-hub-signature-256: sha256=$signature" --data "$message" "$base/webhooks/whatsapp" || fail "The image refused a signed message."
query="SELECT status FROM inbox_events WHERE provider_event_id LIKE '%image-check'"
for _ in {1..30}; do
  status="$(docker exec neo-ci-postgres psql -U neo -d neo_test -Atc "$query")"
  [ "$status" = completed ] && break
  sleep 1
done
[ "$status" = completed ] || fail "The queued message ended as '${status:-missing}', not completed."
stop
echo "The production image started, finished one job and stopped cleanly."

docker rm "$name" > /dev/null
start --entrypoint npm "$image" start
stop
echo "The same image also started and stopped with npm start."
