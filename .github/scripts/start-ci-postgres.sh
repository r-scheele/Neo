#!/usr/bin/env bash
set -euo pipefail

image=public.ecr.aws/docker/library/postgres:17-alpine
if ! timeout 90s docker pull "$image"; then
  echo "PostgreSQL pull from Public ECR failed. Trying Docker Hub." >&2
  image=docker.io/library/postgres:17-alpine
  if ! timeout 90s docker pull "$image"; then
    echo "Could not pull PostgreSQL 17 from Public ECR or Docker Hub." >&2
    exit 1
  fi
fi

# The job discards this database, so keep it in memory and skip crash safety.
docker run --detach --pull=never --name neo-ci-postgres \
  --publish 127.0.0.1:5432:5432 \
  --tmpfs /var/lib/postgresql/data:rw,size=6g \
  --env POSTGRES_USER=neo --env POSTGRES_PASSWORD=neo --env POSTGRES_DB=neo_test \
  "$image" -c max_locks_per_transaction=1024 \
  -c fsync=off -c synchronous_commit=off -c full_page_writes=off

for attempt in {1..30}; do
  if timeout 3s docker exec neo-ci-postgres pg_isready -h 127.0.0.1 -U neo -d neo_test -t 1; then
    exit 0
  fi
  sleep 1
done

echo "PostgreSQL did not become ready on TCP port 5432 after 30 attempts." >&2
timeout 5s docker logs neo-ci-postgres >&2 || true
exit 1
