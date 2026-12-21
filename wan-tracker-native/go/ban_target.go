package main

import (
	"fmt"
	"maps"
	"net/netip"
	"strings"
	"time"
)

// Hosts and networks have independent lifetimes, even when they cover the same IP.
type banIndex struct {
	hosts map[string]float64
	nets  map[netip.Prefix]float64
}

func newBanIndex() banIndex {
	return banIndex{make(map[string]float64), make(map[netip.Prefix]float64)}
}

func (b banIndex) clone() banIndex { return banIndex{maps.Clone(b.hosts), maps.Clone(b.nets)} }
func (b banIndex) count() int      { return len(b.hosts) + len(b.nets) }

func (b banIndex) put(p netip.Prefix, exp float64) {
	if p.IsSingleIP() {
		b.hosts[p.Addr().String()] = exp
	} else {
		b.nets[p] = exp
	}
}

func (b banIndex) covering(ip string) netip.Prefix {
	if len(b.nets) == 0 {
		return netip.Prefix{}
	}
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return netip.Prefix{}
	}
	a = a.Unmap()
	for p, exp := range b.nets {
		if p.Contains(a) && (exp == 0 || exp > float64(time.Now().Unix())) {
			return p
		}
	}
	return netip.Prefix{}
}

func (b banIndex) hasHost(ip string) bool {
	exp, ok := b.hosts[ip]
	return ok && (exp == 0 || exp > float64(time.Now().Unix()))
}

func (b banIndex) contains(ip string) bool {
	return b.hasHost(ip) || b.covering(ip).IsValid()
}

func parseBanTarget(raw string) (netip.Prefix, error) {
	s := strings.TrimSpace(raw)
	if !strings.Contains(s, "/") {
		a, err := netip.ParseAddr(s)
		if err != nil || a.Zone() != "" {
			return netip.Prefix{}, fmt.Errorf("无效的 IP 地址或 CIDR 网段")
		}
		a = a.Unmap()
		return netip.PrefixFrom(a, a.BitLen()), nil
	}
	p, err := netip.ParsePrefix(s)
	if err != nil || p.Addr().Is4In6() {
		return netip.Prefix{}, fmt.Errorf("无效的 CIDR 网段")
	}
	if p != p.Masked() {
		return netip.Prefix{}, fmt.Errorf("请确认网段范围并输入网络地址：%s", p.Masked())
	}
	return p, nil
}

func banKey(p netip.Prefix) string {
	if p.IsSingleIP() {
		return p.Addr().String()
	}
	return p.String()
}

// In addition to isValidExternalIP, check ranges that can be inside a larger
// otherwise public prefix, not just the first address of that prefix.
var protectedNetworks = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"), netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2001:2::/48"), netip.MustParsePrefix("3fff::/20"),
}

func (e *Engine) validateBanTarget(p netip.Prefix) error {
	a := p.Addr()
	if !e.isValidExternalIP(a.String()) {
		return fmt.Errorf("禁止拉黑内网 / 保留 / 路由器本机地址 (%s)", banKey(p))
	}
	if p.IsSingleIP() {
		return nil
	}
	if (a.Is4() && p.Bits() < 16) || (a.Is6() && p.Bits() < 32) {
		return fmt.Errorf("网段过大：IPv4 最宽为 /16，IPv6 最宽为 /32")
	}
	if a.Is6() && !netip.MustParsePrefix("2000::/3").Contains(a) {
		return fmt.Errorf("仅支持公网 IPv6 网段")
	}
	for _, reserved := range protectedNetworks {
		if p.Overlaps(reserved) {
			return fmt.Errorf("网段与保留地址 %s 重叠", reserved)
		}
	}
	e.stateMu.RLock()
	defer e.stateMu.RUnlock()
	if e.lanV6Prefix != nil && p.Overlaps(*e.lanV6Prefix) {
		return fmt.Errorf("网段与内网 IPv6 地址重叠")
	}
	for ip := range e.wanOwnIPs {
		if own, err := netip.ParseAddr(ip); err == nil && p.Contains(own.Unmap()) {
			return fmt.Errorf("网段包含路由器本机地址 %s", ip)
		}
	}
	return nil
}

// Called under banMu. Never auto-merge intervals: each ban must remain
// independently removable and retain its own timeout and counters.
func (e *Engine) checkNetworkConflict(p netip.Prefix) error {
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	rows, err := e.db.Query(`SELECT ip FROM ip_profiles WHERE category = 'trusted'
		UNION ALL SELECT ip FROM banned_ips WHERE ip LIKE '%/%' AND (expires_at = 0 OR expires_at > ?)`, time.Now().Unix())
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var ip string
		if err := rows.Scan(&ip); err != nil {
			return err
		}
		if a, err := netip.ParseAddr(ip); err == nil && p.Contains(a.Unmap()) {
			return fmt.Errorf("网段包含白名单 IP %s，已取消拉黑", ip)
		}
		if other, err := netip.ParsePrefix(ip); err == nil && p.Overlaps(other) {
			return fmt.Errorf("与已拉黑网段 %s 重叠，请先解封该网段", other)
		}
	}
	return rows.Err()
}
