#!/bin/sh
# One-time host setup for running the wan-tracker container on OpenWrt / ImmortalWrt (fw4/nftables).
# Does on the router what the .apk's install scripts do:
#   - ulogd + /etc/ulogd.conf: NFLOG group 10 -> JSON lines the container reads
#   - /etc/nftables.d/90-wan-tracker.nft: log rules + ban sets in fw4's inet table
#   - /etc/init.d/wan-tracker-logdir: recreate the tmpfs log dir on boot, before ulogd starts
# usage: sh host-setup.sh [wan-iface]          (default pppoe-wan; REF=<git ref> picks the rule file version)
# The final `fw4 reload` briefly drops other rules in the inet fw4 table (e.g. OpenClash TProxy).
set -eu
WAN="${1:-pppoe-wan}"
REF="${REF:-main}"
NFT_URL="https://raw.githubusercontent.com/wan-tracker/luci-app-wan-tracker/$REF/wan-tracker-native/pkgroot/etc/nftables.d/90-wan-tracker.nft"
LOG_DIR=/var/run/wan-tracker

PKGS="ulogd ulogd-mod-nflog ulogd-mod-json ulogd-mod-extra kmod-nfnetlink-log"
if command -v apk >/dev/null 2>&1; then
	apk add $PKGS
else
	opkg update && opkg install $PKGS
fi

wget -qO /tmp/90-wan-tracker.nft "$NFT_URL"
sed "s/\"pppoe-wan\"/\"$WAN\"/g" /tmp/90-wan-tracker.nft > /etc/nftables.d/90-wan-tracker.nft
rm -f /tmp/90-wan-tracker.nft

# /var/run is tmpfs: ulogd (START=20) needs the dir to exist before it opens its JSON output.
cat > /etc/init.d/wan-tracker-logdir <<EOF
#!/bin/sh /etc/rc.common
# Added by wan-tracker docker/host-setup.sh: ulogd's JSON output dir lives on tmpfs.
START=19
start() { mkdir -p $LOG_DIR; }
EOF
chmod 755 /etc/init.d/wan-tracker-logdir
/etc/init.d/wan-tracker-logdir enable
mkdir -p "$LOG_DIR" /etc/wan-tracker /opt/docker/wan-tracker-data

# Same ulogd stack as the .apk's init script (pkgroot/etc/init.d/wan-tracker).
[ -f /etc/ulogd.conf ] && [ ! -f /etc/ulogd.conf.orig ] && cp /etc/ulogd.conf /etc/ulogd.conf.orig
cat > /etc/ulogd.conf <<EOF
[global]
logfile="/var/log/ulogd.log"
loglevel=5
plugin="/usr/lib/ulogd/ulogd_inppkt_NFLOG.so"
plugin="/usr/lib/ulogd/ulogd_raw2packet_BASE.so"
plugin="/usr/lib/ulogd/ulogd_filter_IFINDEX.so"
plugin="/usr/lib/ulogd/ulogd_filter_IP2STR.so"
plugin="/usr/lib/ulogd/ulogd_output_JSON.so"
stack=log10:NFLOG,base1:BASE,ifi1:IFINDEX,ip2str1:IP2STR,json_nflog:JSON
[log10]
group=10
netlink_socket_buffer_size=524288
netlink_socket_buffer_maxsize=2097152
[json_nflog]
file="$LOG_DIR/nflog.jsonl"
sync=1
EOF
/etc/init.d/ulogd enable
/etc/init.d/ulogd restart

fw4 reload
echo "host ready (WAN $WAN). Put Country.mmdb / ASN.mmdb in /opt/docker/wan-tracker-data, then: docker compose up -d"
