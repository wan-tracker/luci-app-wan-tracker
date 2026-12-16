#!/bin/sh
# Build and sign luci-app-wan-tracker on a Linux build host (Go + Docker), then install it on the router.
#   usage: ./build.sh <version> [--no-install]      e.g. ./build.sh 1.7.1-r1
#
# Settings come from the environment or from ./build.env (git-ignored):
#   BUILD_HOST   ssh target of the build host, e.g. user@build-box            (required)
#   ROUTER       ssh target of the router, e.g. root@192.168.1.1   (required unless --no-install)
#   GOPROXY      Go module proxy                       (default https://proxy.golang.org,direct)
#   GOARCH       Go target architecture                                       (default amd64)
#   APK_ARCH     apk package architecture                                    (default x86_64)
#
# Build the frontend first (wan-tracker/frontend: npm run build); it writes into go/static.
# The signing key is created once on the build host (~/.local/share/wan-tracker-signing) and reused
# for every release, so the exported .pem stays valid across upgrades.
set -eu
VER="${1:?version, e.g. 1.7.1-r1}"
INSTALL="${2:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
[ -f "$HERE/build.env" ] && . "$HERE/build.env"
BUILD_HOST="${BUILD_HOST:?set BUILD_HOST (env or build.env)}"
GOPROXY="${GOPROXY:-https://proxy.golang.org,direct}"
GOARCH="${GOARCH:-amd64}"
APK_ARCH="${APK_ARCH:-x86_64}"
EXPORT="$HERE/../export"
APK="luci-app-wan-tracker-$VER.apk"

[ -f "$HERE/go/static/index.html" ] || { echo "go/static is empty: run 'npm run build' in wan-tracker/frontend first" >&2; exit 1; }

COPYFILE_DISABLE=1 tar --no-xattrs -C "$HERE" -cf - go pkgroot scripts | ssh "$BUILD_HOST" "
set -eu
B=/tmp/wt-build; rm -rf \$B; mkdir -p \$B; tar -C \$B -xf - 2>/dev/null
cd \$B/go
PATH=\$HOME/.local/go/bin:\$PATH GOPROXY='$GOPROXY' GOFLAGS=-mod=mod CGO_ENABLED=0 GOOS=linux GOARCH=$GOARCH \
  go build -trimpath -ldflags='-s -w -X main.version=$VER' -o \$B/pkgroot/usr/bin/wan-tracker .
chmod 755 \$B/pkgroot/usr/bin/wan-tracker \$B/pkgroot/etc/init.d/wan-tracker \$B/scripts/*
KEYDIR=\$HOME/.local/share/wan-tracker-signing; mkdir -p \$KEYDIR; chmod 700 \$KEYDIR
docker run --rm -e OWNER=\$(id -u):\$(id -g) -v \$B:/work -v \$KEYDIR:/keys alpine:edge sh -c '
  set -e
  apk add --no-cache openssl apk-tools >/dev/null
  if [ ! -f /keys/wan-tracker-apk.key ]; then
    openssl ecparam -name prime256v1 -genkey -noout -out /keys/wan-tracker-apk.key
    chmod 600 /keys/wan-tracker-apk.key
  fi
  openssl pkey -in /keys/wan-tracker-apk.key -pubout -out /work/wan-tracker-apk.pem
  apk mkpkg --compat 3.0.0 --sign-key /keys/wan-tracker-apk.key --files /work/pkgroot \
    --info name:luci-app-wan-tracker --info version:$VER --info arch:$APK_ARCH \
    --info \"description:Native WAN IP tracker for OpenWrt: live dashboard, nftables bans, Dropbear guard, Discord alerts, AI analysis\" \
    --info license:MIT \
    --info \"depends:ulogd ulogd-mod-nflog ulogd-mod-json ulogd-mod-extra kmod-nfnetlink-log luci-base\" \
    --script post-install:/work/scripts/post-install --script post-upgrade:/work/scripts/post-install \
    --script pre-deinstall:/work/scripts/pre-deinstall --script post-deinstall:/work/scripts/post-deinstall \
    --output /work/$APK
  chown -R \$OWNER /work /keys
'
"
mkdir -p "$EXPORT"
scp -q "$BUILD_HOST:/tmp/wt-build/$APK" "$BUILD_HOST:/tmp/wt-build/wan-tracker-apk.pem" "$EXPORT/"
ssh "$BUILD_HOST" 'rm -rf /tmp/wt-build'
echo "built $EXPORT/$APK"

[ "$INSTALL" = "--no-install" ] && exit 0
ROUTER="${ROUTER:?set ROUTER (env or build.env)}"
scp -q "$EXPORT/$APK" "$EXPORT/wan-tracker-apk.pem" "$ROUTER:/tmp/"
ssh "$ROUTER" "
set -e
cp /tmp/wan-tracker-apk.pem /etc/apk/keys/wan-tracker-apk.pem
apk add /tmp/$APK
rm -f /tmp/$APK /tmp/wan-tracker-apk.pem
"
echo "installed $APK on $ROUTER"
