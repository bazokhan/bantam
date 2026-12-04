#!/bin/sh
printf '{"commit":"%s","started":"%s"}\n' "${SOURCE_COMMIT:-unknown}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /usr/share/nginx/html/version.json
