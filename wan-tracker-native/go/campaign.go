package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/netip"
	"sort"
	"strconv"
	"sync"
	"time"
)

// Distributed scans: many source IPs from one network each probe a slice of our ports slowly, so no
// single IP crosses the per-IP scan threshold. We group recent blocked probes by ASN (or /16 for IPv4,
// /32 for IPv6 when the ASN is unknown) and report groups where several IPs each probed many ports.

// Background scanning is constant (a day typically shows 20 networks with a few scanning IPs each), so
// only wide sweeps are listed and only very wide ones are pushed.
const (
	campaignWindow    = 24 * time.Hour
	campaignMinPorts  = 20   // distinct local ports one IP must probe to count as scanning
	campaignMinIPs    = 5    // scanning IPs in one network
	campaignListPorts = 1000 // distinct ports the whole group must probe to be listed
	campaignPushPorts = 5000 // ...to be pushed to Discord
	campaignActive    = 30 * time.Minute
)

type blockedHit struct {
	IP, Proto  string
	Port, Hits int // Port = our local port
	TS, LastTS float64
}

// blockedHits returns blocked inbound probes since `since`, leaving out stragglers of our own outbound
// connections. The straggler check runs in Go: a correlated SQL lookup per row scans every row of busy
// scanner IPs and takes minutes.
func (e *Engine) blockedHits(since float64) []blockedHit {
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	ours := map[string]struct{}{}
	if rows, err := e.db.Query(`SELECT DISTINCT remote_ip, proto, remote_port FROM events WHERE direction = 'outbound' AND ts >= ?`, since-86400); err == nil {
		for rows.Next() {
			var ip, proto string
			var port int
			if rows.Scan(&ip, &proto, &port) == nil {
				ours[ip+"|"+proto+"|"+strconv.Itoa(port)] = struct{}{}
			}
		}
		rows.Close()
	}
	var out []blockedHit
	rows, err := e.db.Query(`SELECT remote_ip, proto, remote_port, local_port, hits, ts, last_ts FROM events WHERE direction = 'inbound_blocked' AND ts >= ?`, since)
	if err != nil {
		log.Printf("[scan] blocked hits query failed: %v", err)
		return nil
	}
	defer rows.Close()
	for rows.Next() {
		var h blockedHit
		var rport int
		if rows.Scan(&h.IP, &h.Proto, &rport, &h.Port, &h.Hits, &h.TS, &h.LastTS) != nil {
			continue
		}
		if _, ok := ours[h.IP+"|"+h.Proto+"|"+strconv.Itoa(rport)]; ok && h.Port >= 1024 && rport > 0 {
			continue
		}
		out = append(out, h)
	}
	return out
}

type campaignIP struct {
	IP     string `json:"ip"`
	Ports  int    `json:"ports"`
	Hits   int    `json:"hits"`
	Banned bool   `json:"banned"`
}

type campaignNetwork struct {
	CIDR      string   `json:"cidr"`
	Count     int      `json:"count"`
	Scanners  []string `json:"scanners"`
	Outbound  int      `json:"outbound,omitempty"`
	CoveredBy string   `json:"covered_by,omitempty"`
}

type scanCampaign struct {
	Networks []campaignNetwork `json:"networks,omitempty"`
	Key      string            `json:"key"`
	ASN      int               `json:"asn"`
	ASNOrg   string            `json:"asn_org"`
	Country  string            `json:"country"`
	IPs      []campaignIP      `json:"ips"`
	Ports    int               `json:"ports"` // distinct local ports probed by the whole group
	Hits     int               `json:"hits"`
	First    float64           `json:"first"`
	Last     float64           `json:"last"`
	Active   bool              `json:"active"`
}

type campaignState struct {
	mu       sync.Mutex
	items    []scanCampaign
	notified map[string]float64 // campaign key -> when we last pushed it
}

func netKey(ip string, asn int) string {
	if asn > 0 {
		return "AS" + strconv.Itoa(asn)
	}
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return ip
	}
	bits := 16
	if !a.Unmap().Is4() {
		bits = 32
	}
	p, _ := a.Unmap().Prefix(bits)
	return p.String()
}

func (e *Engine) detectCampaigns(now time.Time) []scanCampaign {
	type perIP struct {
		ports       map[int]struct{}
		hits        int
		first, last float64
	}
	by := map[string]*perIP{}
	for _, h := range e.blockedHits(float64(now.Add(-campaignWindow).Unix())) {
		s := by[h.IP]
		if s == nil {
			s = &perIP{ports: map[int]struct{}{}, first: h.TS}
			by[h.IP] = s
		}
		s.ports[h.Port] = struct{}{}
		s.hits += h.Hits
		s.first = min(s.first, h.TS)
		s.last = max(s.last, h.LastTS)
	}

	type prof struct {
		asn          int
		org, country string
	}
	profs := map[string]prof{}
	e.dbMu.Lock()
	for ip, s := range by {
		if len(s.ports) < campaignMinPorts {
			continue
		}
		var p prof
		_ = e.db.QueryRow(`SELECT asn, asn_org, country_name FROM ip_profiles WHERE ip = ?`, ip).Scan(&p.asn, &p.org, &p.country)
		profs[ip] = p
	}
	e.dbMu.Unlock()

	groups := map[string]*scanCampaign{}
	union := map[string]map[int]struct{}{}
	countries := map[string]map[string]int{}
	for ip, p := range profs {
		s := by[ip]
		k := netKey(ip, p.asn)
		c := groups[k]
		if c == nil {
			c = &scanCampaign{Key: k, ASN: p.asn, ASNOrg: p.org, Country: p.country, First: s.first}
			groups[k] = c
			union[k] = map[int]struct{}{}
			countries[k] = map[string]int{}
		}
		countries[k][p.country]++
		c.IPs = append(c.IPs, campaignIP{IP: ip, Ports: len(s.ports), Hits: s.hits, Banned: e.isIPBanned(ip)})
		c.Hits += s.hits
		c.First, c.Last = min(c.First, s.first), max(c.Last, s.last)
		for port := range s.ports {
			union[k][port] = struct{}{}
		}
	}
	var out []scanCampaign
	for k, c := range groups {
		c.Ports = len(union[k])
		if len(c.IPs) < campaignMinIPs || c.Ports < campaignListPorts {
			continue
		}
		c.Active = now.Sub(time.Unix(int64(c.Last), 0)) < campaignActive
		best := 0
		for name, n := range countries[k] {
			if n > best || (n == best && name < c.Country) {
				c.Country, best = name, n
			}
		}
		if len(countries[k]) > 1 {
			c.Country += " 等"
		}
		sort.Slice(c.IPs, func(i, j int) bool { return c.IPs[i].Ports > c.IPs[j].Ports })
		c.Networks = campaignNetworks(*c)
		out = append(out, *c)
	}
	e.annotateOutbound(out, now.Add(-campaignWindow))
	sort.Slice(out, func(i, j int) bool { return len(out[i].IPs) > len(out[j].IPs) })
	return out
}

func (e *Engine) campaignLoop() {
	t := time.NewTicker(10 * time.Minute)
	defer t.Stop()
	for {
		e.refreshCampaigns()
		select {
		case <-e.stopCh:
			return
		case <-t.C:
		}
	}
}

func (e *Engine) refreshCampaigns() []scanCampaign {
	now := time.Now()
	items := e.detectCampaigns(now)
	e.campaigns.mu.Lock()
	e.campaigns.items = items
	if e.campaigns.notified == nil {
		e.campaigns.notified = map[string]float64{}
		e.dbMu.Lock()
		var saved string
		if e.db.QueryRow(`SELECT value FROM settings WHERE key = 'scan_campaign_notified'`).Scan(&saved) == nil {
			_ = json.Unmarshal([]byte(saved), &e.campaigns.notified)
		}
		e.dbMu.Unlock()
	}
	var fresh []scanCampaign
	for _, c := range items {
		// Push an active campaign once a day; one that was never pushed but is already over stays quiet.
		if last, ok := e.campaigns.notified[c.Key]; c.Active && c.Ports >= campaignPushPorts && (!ok || float64(now.Unix())-last > 86400) {
			e.campaigns.notified[c.Key] = float64(now.Unix())
			fresh = append(fresh, c)
		}
	}
	saved, _ := json.Marshal(e.campaigns.notified)
	e.campaigns.mu.Unlock()
	if len(fresh) > 0 {
		e.putSetting("scan_campaign_notified", string(saved))
	}
	for _, c := range fresh {
		org := c.ASNOrg
		if org == "" {
			org = c.Key
		}
		desc := fmt.Sprintf("%s（%s）的 %d 个 IP 正在分头慢速扫描你，过去 24 小时一共试探了 %d 个端口、%d 次。每个 IP 都很慢，单 IP 扫描检测不会触发；可在面板「拉黑」页一键拉黑整批。",
			org, orDash(c.Country), len(c.IPs), c.Ports, c.Hits)
		e.notifyDiscordAsync("ban", c.Key, "🛰️ 发现分布式扫描", desc, 0xF59E0B, []discordField{
			{Name: "网络", Value: c.Key, Inline: true},
			{Name: "IP 数", Value: strconv.Itoa(len(c.IPs)), Inline: true},
			{Name: "开始于", Value: localClock(c.First), Inline: true},
		})
	}
	return items
}

func (e *Engine) campaignSnapshot() []scanCampaign {
	e.campaigns.mu.Lock()
	defer e.campaigns.mu.Unlock()
	return e.campaigns.items
}

// An AS number isn't a prefix. Suggest only /24s and /64s seen in the
// campaign, plus the displayed grouping prefix for unknown-AS campaigns.
func campaignNetworks(c scanCampaign) []campaignNetwork {
	groups := make(map[netip.Prefix][]string)
	whole, _ := netip.ParsePrefix(c.Key)
	for _, x := range c.IPs {
		a, err := netip.ParseAddr(x.IP)
		if err != nil {
			continue
		}
		a = a.Unmap()
		bits := 24
		if a.Is6() {
			bits = 64
		}
		p, _ := a.Prefix(bits)
		groups[p] = append(groups[p], x.IP)
		if whole.IsValid() && whole != p && whole.Contains(a) {
			groups[whole] = append(groups[whole], x.IP)
		}
	}
	out := make([]campaignNetwork, 0, len(groups))
	for p, scanners := range groups {
		out = append(out, campaignNetwork{CIDR: p.String(), Count: len(scanners), Scanners: scanners})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CIDR == c.Key || out[j].CIDR == c.Key {
			return out[i].CIDR == c.Key && out[j].CIDR != c.Key
		}
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].CIDR < out[j].CIDR
	})
	return out
}

// Count distinct destinations in each candidate, not successful connections or
// domains. Do this once per detection, never on each dashboard request.
func (e *Engine) annotateOutbound(items []scanCampaign, since time.Time) {
	if len(items) == 0 {
		return
	}
	byPrefix := make(map[netip.Prefix][]*campaignNetwork)
	for _, c := range items {
		for i := range c.Networks {
			n := &c.Networks[i]
			p := netip.MustParsePrefix(n.CIDR)
			byPrefix[p] = append(byPrefix[p], n)
		}
	}
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	rows, err := e.db.Query(`SELECT DISTINCT remote_ip FROM events WHERE direction='outbound' AND ts >= ?`, since.Unix())
	if err != nil {
		log.Printf("[scan] outbound check: %v", err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var ip string
		if rows.Scan(&ip) != nil {
			continue
		}
		a, err := netip.ParseAddr(ip)
		if err != nil {
			continue
		}
		a = a.Unmap()
		widths := [2]int{16, 24}
		if a.Is6() {
			widths = [2]int{32, 64}
		}
		for _, bits := range widths {
			p, _ := a.Prefix(bits)
			for _, n := range byPrefix[p] {
				n.Outbound++
			}
		}
	}
}

func (e *Engine) networksWithCoverage(c scanCampaign) []campaignNetwork {
	nets := append([]campaignNetwork(nil), c.Networks...)
	e.stateMu.RLock()
	defer e.stateMu.RUnlock()
	for i, n := range nets {
		p := netip.MustParsePrefix(n.CIDR)
		if b := e.bans.covering(p.Addr().String()); b.IsValid() && b.Bits() <= p.Bits() {
			nets[i].CoveredBy = b.String()
		}
	}
	return nets
}

func (e *Engine) handleScanCampaigns(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Get("refresh") == "1" {
		e.refreshCampaigns()
	}
	items := e.campaignSnapshot()
	// Ban flags change between refreshes; report them live.
	out := make([]scanCampaign, len(items))
	for i, c := range items {
		c.Networks = e.networksWithCoverage(c)
		c.IPs = append([]campaignIP(nil), c.IPs...)
		for j := range c.IPs {
			c.IPs[j].Banned = e.isIPBanned(c.IPs[j].IP)
		}
		out[i] = c
	}
	writeJSON(w, 200, map[string]any{"items": out})
}
