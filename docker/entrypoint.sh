#!/bin/sh
# OpenWrt keeps its timezone as a POSIX string in /etc/TZ (bind-mounted from the host);
# Go can't read it from /etc/localtime, so pass it as TZ like the native init script does.
if [ -z "${TZ:-}" ] && [ -r /etc/TZ ]; then
	TZ=$(cat /etc/TZ)
	export TZ
fi
exec /usr/bin/wan-tracker "$@"
