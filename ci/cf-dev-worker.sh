#!/usr/bin/env bash
# Serve the Cloudflare Workers build on workerd (`wrangler dev`) and print
# PORT:<n> once it answers /health, so ci/run-integration.sh can drive it like
# any HTTP worker:
#
#   WORKER="$PWD/ci/cf-dev-worker.sh" TRANSPORT=http ci/run-integration.sh
#
# Arguments (--http --port 0) are accepted and ignored: a free port is chosen
# here. VGI_TASTYTRADE_API_URL (the offline mock) is passed through as a var.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
PORT="$(bun -e 'const s = Bun.listen({hostname: "127.0.0.1", port: 0, socket: {data() {}}}); console.log(s.port); s.stop(true)')"
VARS=(--var "VGI_SIGNING_KEY:cf-dev-test-key")
[ -n "${VGI_TASTYTRADE_API_URL:-}" ] && VARS+=(--var "VGI_TASTYTRADE_API_URL:$VGI_TASTYTRADE_API_URL")
cd "$HERE"
bun x wrangler dev --port "$PORT" --ip 127.0.0.1 "${VARS[@]}" >&2 &
child=$!
trap 'kill "$child" 2>/dev/null || true' EXIT INT TERM
for _ in $(seq 1 120); do
  kill -0 "$child" 2>/dev/null || { echo "wrangler dev exited" >&2; exit 1; }
  if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    echo "PORT:$PORT"
    wait "$child"
    exit $?
  fi
  sleep 0.5
done
echo "wrangler dev never became healthy" >&2
exit 1
