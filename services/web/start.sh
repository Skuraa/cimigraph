#!/bin/sh
set -eu

: "${CIMIGRAPH_UPSTREAM_URL:?Set the backend HTTP origin}"
: "${PORT:=4173}"
: "${CIMIGRAPH_PROXY_TIMEOUT_MS:=120000}"
: "${CIMIGRAPH_PROXY_RETRY_ATTEMPTS:=3}"

# Only accept a service origin. Never interpolate credentials or arbitrary
# configuration directives into the nginx template.
printf '%s' "$CIMIGRAPH_UPSTREAM_URL" | grep -Eq '^http://[a-zA-Z0-9.-]+(:[0-9]+)?$'
case "$CIMIGRAPH_UPSTREAM_URL" in *[!a-zA-Z0-9.:/-]*) exit 1;; esac
for value in "$PORT" "$CIMIGRAPH_PROXY_TIMEOUT_MS" "$CIMIGRAPH_PROXY_RETRY_ATTEMPTS"; do
    case "$value" in ''|*[!0-9]*|0) echo "Expected a positive integer" >&2; exit 1;; esac
done
export PORT CIMIGRAPH_UPSTREAM_URL CIMIGRAPH_PROXY_TIMEOUT_MS CIMIGRAPH_PROXY_RETRY_ATTEMPTS
envsubst '$PORT $CIMIGRAPH_UPSTREAM_URL $CIMIGRAPH_PROXY_TIMEOUT_MS $CIMIGRAPH_PROXY_RETRY_ATTEMPTS' \
    < /etc/nginx/nginx.conf > /tmp/web.conf
exec nginx -c /tmp/web.conf -g 'daemon off;'
