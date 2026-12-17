#!/usr/bin/env bash
# Exercise only the FrameSeek mount on a disposable, loopback-only gateway.
set -euo pipefail

dir=$(cd "$(dirname "$0")" && pwd)
gateway=$(docker run -d -p 127.0.0.1::8080 -v "$dir/linyi.work.caddy:/site:ro" \
    caddy:2.11.4-alpine sh -ec '
        sed -e "/^www[.]linyi[.]work /,\$ d" -e "s/^linyi[.]work /:8080 /" \
            -e "s/reverse_proxy zhenxun:8000/respond upstream 200/" /site > /tmp/Caddyfile
        exec caddy run --config /tmp/Caddyfile --adapter caddyfile
    ')
cleanup() {
    if [[ $? -ne 0 ]]; then docker logs "$gateway" >&2; fi
    docker rm -fv "$gateway" >/dev/null
}
trap cleanup EXIT
port=$(docker port "$gateway" 8080/tcp)
python3 - "${port##*:}" <<'PY'
import http.client
import sys
import time


def check(path, location=None, *, body=b"upstream", method="GET"):
    conn = http.client.HTTPConnection("127.0.0.1", int(sys.argv[1]), timeout=3)
    try:
        conn.request(method, path)
        response = conn.getresponse()
        actual = response.status, response.getheader("Location")
        assert actual == (308 if location else 200, location), (path, actual)
        if not location:
            assert response.read() == body, path
        print(method, path, *actual)
    finally:
        conn.close()


for attempt in range(40):
    try:
        check("/ZhenXun/")
        break
    except OSError:
        if attempt == 39:
            raise
        time.sleep(0.1)
check("/ZhenXun/study/?q=1")
check("/zhenxun/", "/ZhenXun/")
check("/ZhenXun?from=app", "/ZhenXun/?from=app")
check("/zhenxun", "/ZhenXun/")
check("/ZhEnXUn/study/a%2Fb?x=1&x=%23", "/ZhenXun/study/a%2Fb?x=1&x=%23")
check("/zhenxun/api/study", "/ZhenXun/api/study", method="POST")
check("/zhenxun-other/", body=b"linyi.work")
PY
