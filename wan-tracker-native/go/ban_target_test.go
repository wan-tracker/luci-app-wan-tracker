package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBanTargets(t *testing.T) {
	lan := netip.MustParsePrefix("240e:1234:beef::/64")
	e := &Engine{wanOwnIPs: map[string]struct{}{"138.226.9.1": {}}, lanV6Prefix: &lan}
	for _, raw := range []string{"as14061", "138.226.9.10/24", "0.0.0.0/0", "138.224.0.0/14", "10.1.0.0/16",
		"100.64.0.0/16", "198.18.0.0/16", "192.0.0.0/16", "138.226.0.0/16", "240e:1234::/32", "::/0",
		"::ffff:10.0.0.0/104", "fd00::/64", "fe80::1%eth0", "2600::/20", "ff00::/64"} {
		if p, err := parseBanTarget(raw); err == nil && e.validateBanTarget(p) == nil {
			t.Errorf("accepted unsafe target %q", raw)
		}
	}
	for raw, want := range map[string]string{" 138.226.2.0/24 ": "138.226.2.0/24", "2606:4700:0000::/32": "2606:4700::/32",
		"138.226.10.1/32": "138.226.10.1", "2606:4700::1/128": "2606:4700::1", "::ffff:8.8.8.8": "8.8.8.8"} {
		p, err := parseBanTarget(raw)
		if err != nil || e.validateBanTarget(p) != nil || banKey(p) != want {
			t.Errorf("parse %s: got %s (%v), want %s", raw, p, err, want)
		}
	}
}

func TestCampaignNetworkChoices(t *testing.T) {
	e := &Engine{bans: newBanIndex()}
	c := scanCampaign{Key: "138.226.0.0/16", IPs: []campaignIP{{IP: "138.226.9.1"}, {IP: "138.226.9.2"}, {IP: "138.226.1.1"}}}
	e.bans.put(netip.MustParsePrefix(c.Key), 0)
	c.Networks = campaignNetworks(c)
	nets := e.networksWithCoverage(c)
	if len(nets) != 3 || nets[0].CIDR != c.Key || nets[1].Count != 2 || nets[1].CoveredBy != c.Key {
		t.Fatalf("unexpected fallback networks: %+v", nets)
	}
	c.Key, c.ASN = "AS14061", 14061
	c.IPs = append(c.IPs, campaignIP{IP: "2606:4700:1111::abcd"})
	c.Networks = campaignNetworks(c)
	nets = e.networksWithCoverage(c)
	if strings.Join(nets[0].Scanners, ",") != "138.226.9.1,138.226.9.2" || c.Networks[0].CoveredBy != "" {
		t.Fatalf("wrong scanner list or cached ban flag: %+v", c.Networks)
	}
	if len(nets) != 3 || nets[0].CIDR != "138.226.9.0/24" || nets[2].CIDR != "2606:4700:1111::/64" || nets[2].CoveredBy != "" {
		t.Fatalf("unexpected AS networks: %+v", nets)
	}
}

func TestCampaignOutboundImpact(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	_, err = db.Exec(`CREATE TABLE events(remote_ip TEXT, direction TEXT, ts REAL);
		INSERT INTO events VALUES ('138.226.9.10','outbound',101),('138.226.9.10','outbound',102),
		('138.226.2.1','outbound',103),('138.226.9.20','outbound',99),('138.226.9.30','inbound_blocked',104),
		('2606:4700:1111::10','outbound',105),('2606:4700:1111:1::1','outbound',105)`)
	if err != nil {
		t.Fatal(err)
	}
	e := &Engine{db: db}
	items := []scanCampaign{
		{Key: "138.226.0.0/16", IPs: []campaignIP{{IP: "138.226.9.1"}}},
		{Key: "AS14061", IPs: []campaignIP{{IP: "138.226.9.2"}, {IP: "2606:4700:1111::1"}}},
	}
	for i := range items {
		items[i].Networks = campaignNetworks(items[i])
	}
	e.annotateOutbound(items, time.Unix(100, 0))
	for _, c := range items {
		for _, n := range c.Networks {
			want := 1
			if n.CIDR == "138.226.0.0/16" {
				want = 2
			}
			if n.Outbound != want {
				t.Errorf("%s: got %d outbound destinations, want %d", n.CIDR, n.Outbound, want)
			}
		}
	}
}

// Never touch the host firewall: record calls and emulate nft's JSON output.
func TestNetworkBanLifecycle(t *testing.T) {
	dir := t.TempDir()
	const fakeNFT = `#!/bin/sh
echo "$*" >> "$NFT_LOG"
if [ "$1" = "-j" ] && [ "$6" = wan_tracker_net4 ] && [ "$NFT_PRESENT" = 1 ]; then
 echo '{"nftables":[{"set":{"elem":[{"elem":{"val":{"prefix":{"addr":"138.226.0.0","len":16}},"counter":{"packets":12,"bytes":345}}}]}}]}'
elif [ "$1" = "$NFT_FAIL" ]; then
 exit 1
fi
`
	if err := os.WriteFile(filepath.Join(dir, "nft"), []byte(fakeNFT), 0755); err != nil {
		t.Fatal(err)
	}
	logFile := filepath.Join(dir, "calls")
	t.Setenv("PATH", dir)
	t.Setenv("NFT_LOG", logFile)
	t.Setenv("NFT_PRESENT", "0")
	t.Setenv("NFT_FAIL", "")
	calls := func() string {
		buf, err := os.ReadFile(logFile)
		if err != nil {
			t.Fatal(err)
		}
		return string(buf)
	}
	e, err := NewEngine(Config{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer e.Stop()
	mux := http.NewServeMux()
	mux.HandleFunc("/api/bans", e.handleBans)
	mux.HandleFunc("/api/bans/", e.handleBanItem)
	request := func(method, url, body string, code int) string {
		t.Helper()
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(method, url, strings.NewReader(body)))
		if w.Code != code {
			t.Fatalf("%s %s got %d: %s", method, url, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	const cidr = "138.226.0.0/16"
	const host = "138.226.1.10"
	const other = "138.226.255.255"
	const url = "/api/bans/138.226.0.0%2F16"
	request("POST", "/api/bans", `{"ip":"138.226.1.10"}`, 200)
	request("POST", "/api/bans", `{"ip":"138.226.0.0/16","duration_hours":168}`, 200)
	if !e.isIPBanned(other) || e.isIPBanned("138.227.0.0") || !strings.Contains(calls(), "add element inet fw4 wan_tracker_net4 { 138.226.0.0/16 timeout ") {
		t.Fatal(calls())
	}
	var count int
	if err := e.db.QueryRow(`SELECT COUNT(*) FROM ip_profiles WHERE ip LIKE '%/%'`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("unexpected CIDR profile: %d %v", count, err)
	}
	request("POST", "/api/bans", `{"ip":"138.226.1.0/24"}`, 400)
	request("DELETE", "/api/bans/"+other, "", 400)
	if strings.Contains(calls(), "delete element") {
		t.Fatal("a conflicting operation removed an active ban")
	}
	e.bans = newBanIndex()
	e.syncBansToFirewall()
	if !e.isIPBanned(other) || strings.Count(calls(), "add element inet fw4 wan_tracker_net4") != 2 {
		t.Fatal("failed to restore missing interval")
	}
	t.Setenv("NFT_PRESENT", "1")
	e.syncBansToFirewall()
	if e.banHits[cidr] != (nftHitStat{12, 345}) || strings.Count(calls(), "add element inet fw4 wan_tracker_net4") != 2 {
		t.Fatal("failed to recognize existing interval and its counters")
	}
	t.Setenv("NFT_FAIL", "delete")
	request("DELETE", url, "", 400)
	if !e.isIPBanned(other) {
		t.Fatal("failed delete lost the ban")
	}
	t.Setenv("NFT_FAIL", "")
	request("DELETE", url, "", 200)
	if !e.isIPBanned(host) || e.isIPBanned(other) {
		t.Fatal("unbanning the network should preserve only explicit host bans")
	}
	t.Setenv("NFT_PRESENT", "0")
	if _, err := e.db.Exec(`UPDATE ip_profiles SET category='trusted' WHERE ip=?`, host); err != nil {
		t.Fatal(err)
	}
	if msg := request("POST", "/api/bans", `{"ip":"138.226.0.0/16"}`, 400); !strings.Contains(msg, "白名单") {
		t.Fatal(msg)
	}
	request("POST", "/api/bans", `{"ip":"2606:4700::/32"}`, 200)
	request("POST", "/api/bans", `{"ip":"2606:4700::1"}`, 200)
	var result struct {
		CoveredBy string `json:"covered_by"`
	}
	body := request("DELETE", "/api/bans/2606:4700::1", "", 200)
	if json.Unmarshal([]byte(body), &result) != nil || result.CoveredBy != "2606:4700::/32" || !e.isIPBanned("2606:4700::1") {
		t.Fatalf("deleting a host rule should report remaining coverage: %s", body)
	}
	if _, err := e.db.Exec(`UPDATE banned_ips SET expires_at=? WHERE ip='2606:4700::/32'`, time.Now().Unix()-1); err != nil {
		t.Fatal(err)
	}
	e.syncBansToFirewall()
	if e.isIPBanned("2606:4700::1") || !strings.Contains(calls(), "delete element inet fw4 wan_tracker_net6 { 2606:4700::/32 }") {
		t.Fatal("expired network not removed")
	}
	t.Setenv("NFT_FAIL", "add")
	request("POST", "/api/bans", `{"ip":"2606:4700::/32"}`, 400)
	if e.isIPBanned("2606:4700::1") || strings.Count(calls(), "delete element inet fw4 wan_tracker_net6") != 1 {
		t.Fatal("failed add modified network state")
	}
}
