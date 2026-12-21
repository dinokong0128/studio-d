#!/usr/bin/env bash
set -eu
node apps/api/dist/main.js &
api=$!
node apps/worker/dist/main.js &
worker=$!
node apps/web/node_modules/next/dist/bin/next start apps/web -H 127.0.0.1 &
web=$!
trap 'kill "$web" "$worker" "$api" 2>/dev/null || true' EXIT
wait_for() {
  for attempt in {1..45}; do
    if ! kill -0 "$api" "$worker" "$web" 2>/dev/null; then return 1; fi
    if curl -fs --max-time 6 "http://127.0.0.1:$1" | grep -F "$2" >/dev/null; then return 0; fi
    sleep 1
  done
  echo "Timed out waiting for $1" >&2
  return 1
}
wait_for 4100/health '"ready"'
wait_for 4101/health '"ready"'
wait_for 3000/ 'API and PostgreSQL ready'
echo 'Web, API, database and worker ready'
