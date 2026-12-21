package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/netip"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type BanRecord struct {
	IP          string  `json:"ip"`
	IPVersion   int     `json:"ip_version"`
	Reason      string  `json:"reason"`
	Source      string  `json:"source"`
	CreatedAt   float64 `json:"created_at"`
	ExpiresAt   float64 `json:"expires_at"`
	DropPackets int64   `json:"drop_packets"`
	DropBytes   int64   `json:"drop_bytes"`
	CountryCode string  `json:"country_code"`
	CountryName string  `json:"country_name"`
	ASN         int     `json:"asn"`
	ASNOrg      string  `json:"asn_org"`
	Alias       string  `json:"alias"`
	Category    string  `json:"category"`
}

type GuardConfig struct {
	DropbearEnabled   bool `json:"dropbear_enabled"`
	DropbearMaxRetry  int  `json:"dropbear_max_retry"`
	DropbearWindowMin int  `json:"dropbear_window_min"`
	DropbearBanHours  int  `json:"dropbear_ban_hours"`
	ScanEnabled       bool `json:"scan_enabled"`
	ScanMaxHits       int  `json:"scan_max_hits"`
	ScanWindowMin     int  `json:"scan_window_min"`
	ScanBanHours      int  `json:"scan_ban_hours"`
}

type nftHitStat struct {
	Packets int64
	Bytes   int64
}

func (e *Engine) initFirewallSchema() error {
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	_, err := e.db.Exec(`
	CREATE TABLE IF NOT EXISTS banned_ips (
		ip TEXT PRIMARY KEY,
		ip_version INTEGER NOT NULL DEFAULT 4,
		reason TEXT NOT NULL DEFAULT '',
		source TEXT NOT NULL DEFAULT 'manual',
		created_at REAL NOT NULL,
		expires_at REAL NOT NULL DEFAULT 0
	);
	CREATE INDEX IF NOT EXISTS idx_banned_created ON banned_ips(created_at DESC);
	`)
	if err != nil {
		return err
	}
	defaults := map[string]string{
		"guard_dropbear_enabled":    "1",
		"guard_dropbear_max_retry":  "5",
		"guard_dropbear_window_min": "10",
		"guard_dropbear_ban_hours":  "24",
		"guard_scan_enabled":        "0",
		"guard_scan_max_hits":       "30",
		"guard_scan_window_min":     "5",
		"guard_scan_ban_hours":      "24",
	}
	for k, v := range defaults {
		_, _ = e.db.Exec(`INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)`, k, v)
	}
	return nil
}

func (e *Engine) getGuardConfig() GuardConfig {
	getInt := func(k string, def int) int {
		var s string
		if e.db.QueryRow(`SELECT value FROM settings WHERE key = ?`, k).Scan(&s) == nil {
			if n, err := strconv.Atoi(s); err == nil {
				return n
			}
		}
		return def
	}
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	return GuardConfig{
		DropbearEnabled:   getInt("guard_dropbear_enabled", 1) != 0,
		DropbearMaxRetry:  getInt("guard_dropbear_max_retry", 5),
		DropbearWindowMin: getInt("guard_dropbear_window_min", 10),
		DropbearBanHours:  getInt("guard_dropbear_ban_hours", 24),
		ScanEnabled:       getInt("guard_scan_enabled", 0) != 0,
		ScanMaxHits:       getInt("guard_scan_max_hits", 30),
		ScanWindowMin:     getInt("guard_scan_window_min", 5),
		ScanBanHours:      getInt("guard_scan_ban_hours", 24),
	}
}

func (e *Engine) setGuardConfig(c GuardConfig) {
	b2s := func(b bool) string {
		if b {
			return "1"
		}
		return "0"
	}
	clamp := func(v, lo, hi int) int {
		if v < lo {
			return lo
		}
		if v > hi {
			return hi
		}
		return v
	}
	vals := map[string]string{
		"guard_dropbear_enabled":    b2s(c.DropbearEnabled),
		"guard_dropbear_max_retry":  strconv.Itoa(clamp(c.DropbearMaxRetry, 2, 100)),
		"guard_dropbear_window_min": strconv.Itoa(clamp(c.DropbearWindowMin, 1, 1440)),
		"guard_dropbear_ban_hours":  strconv.Itoa(clamp(c.DropbearBanHours, 0, 8760)),
		"guard_scan_enabled":        b2s(c.ScanEnabled),
		"guard_scan_max_hits":       strconv.Itoa(clamp(c.ScanMaxHits, 5, 10000)),
		"guard_scan_window_min":     strconv.Itoa(clamp(c.ScanWindowMin, 1, 1440)),
		"guard_scan_ban_hours":      strconv.Itoa(clamp(c.ScanBanHours, 0, 8760)),
	}
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	for k, v := range vals {
		_, _ = e.db.Exec(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, k, v)
	}
}

func (e *Engine) isIPBanned(ip string) bool {
	e.stateMu.RLock()
	defer e.stateMu.RUnlock()
	return e.bans.contains(ip)
}

func nftSetName(ip string) string {
	name := "wan_tracker_ban"
	if strings.Contains(ip, "/") {
		name = "wan_tracker_net"
	}
	if strings.Contains(ip, ":") {
		return name + "6"
	}
	return name + "4"
}

func nftAddBan(ip string, expiresAt float64) error {
	setName := nftSetName(ip)
	elem := ip
	if expiresAt > 0 {
		rem := int64(expiresAt - float64(time.Now().Unix()))
		if rem <= 0 {
			return nil
		}
		elem = fmt.Sprintf("%s timeout %ds", ip, rem)
	}
	cmd := exec.Command("nft", "add", "element", "inet", "fw4", setName, fmt.Sprintf("{ %s }", elem))
	out, err := cmd.CombinedOutput()
	if err != nil {
		if strings.Contains(ip, "/") {
			// A conflicting interval may belong to another rule. Never delete it on failure.
			log.Printf("[ban] nft add %s failed: %v (%s)", ip, err, strings.TrimSpace(string(out)))
			return fmt.Errorf("无法写入 %s，请检查 90-wan-tracker.nft 是否已更新并加载", setName)
		}
		// Element might already exist with a different timeout; replace cleanly
		_ = exec.Command("nft", "delete", "element", "inet", "fw4", setName, fmt.Sprintf("{ %s }", ip)).Run()
		cmd2 := exec.Command("nft", "add", "element", "inet", "fw4", setName, fmt.Sprintf("{ %s }", elem))
		if out2, err2 := cmd2.CombinedOutput(); err2 != nil {
			log.Printf("[ban] nft add %s failed: %v (%s / %s)", ip, err2, strings.TrimSpace(string(out)), strings.TrimSpace(string(out2)))
			return err2
		}
	}
	return nil
}

func nftDelBan(ip string) error {
	out, err := exec.Command("nft", "delete", "element", "inet", "fw4", nftSetName(ip), fmt.Sprintf("{ %s }", ip)).CombinedOutput()
	if err != nil && !strings.Contains(string(out), "No such file or directory") {
		return fmt.Errorf("防火墙规则删除失败: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func nftBanHits() map[string]nftHitStat {
	hits := make(map[string]nftHitStat)
	for _, name := range []string{"wan_tracker_ban4", "wan_tracker_ban6", "wan_tracker_net4", "wan_tracker_net6"} {
		readNftSetHits(name, hits)
	}
	return hits
}

func nftBanKey(val any) string {
	s, ok := val.(string)
	if !ok {
		obj, _ := val.(map[string]any)
		prefix, _ := obj["prefix"].(map[string]any)
		s = fmt.Sprintf("%v/%v", prefix["addr"], prefix["len"])
	}
	if p, err := parseBanTarget(s); err == nil {
		return banKey(p)
	}
	return ""
}

func readNftSetHits(setName string, dst map[string]nftHitStat) {
	out, err := exec.Command("nft", "-j", "list", "set", "inet", "fw4", setName).Output()
	if err != nil {
		return
	}
	var root struct {
		Nftables []struct {
			Set *struct {
				Elem []any `json:"elem"`
			} `json:"set"`
		} `json:"nftables"`
	}
	if err := json.Unmarshal(out, &root); err != nil {
		return
	}
	for _, entry := range root.Nftables {
		if entry.Set == nil {
			continue
		}
		for _, raw := range entry.Set.Elem {
			val := raw
			var st nftHitStat
			if obj, ok := raw.(map[string]any); ok {
				if em, ok := obj["elem"].(map[string]any); ok {
					val = em["val"]
					cnt, _ := em["counter"].(map[string]any)
					packets, _ := cnt["packets"].(float64)
					bytes, _ := cnt["bytes"].(float64)
					st = nftHitStat{int64(packets), int64(bytes)}
				}
			}
			if key := nftBanKey(val); key != "" {
				dst[key] = st
			}
		}
	}
}

func (e *Engine) BanIP(rawIP, reason, source string, durationHours int) error {
	return e.banIP(rawIP, reason, source, durationHours, true)
}

func (e *Engine) banIP(rawIP, reason, source string, durationHours int, notify bool) error {
	p, err := parseBanTarget(rawIP)
	if err != nil {
		return err
	}
	if err := e.validateBanTarget(p); err != nil {
		return err
	}
	e.banMu.Lock()
	defer e.banMu.Unlock()
	if !p.IsSingleIP() {
		if err := e.checkNetworkConflict(p); err != nil {
			return err
		}
	}
	ipNorm := banKey(p)
	now := float64(time.Now().Unix())
	var expiresAt float64
	if durationHours > 0 {
		expiresAt = now + float64(durationHours*3600)
	}
	if source == "" {
		source = "manual"
	}
	if strings.TrimSpace(reason) == "" {
		reason = "手动一键拉黑"
	}
	ipVer := 4
	if strings.Contains(ipNorm, ":") {
		ipVer = 6
	}

	if err := nftAddBan(ipNorm, expiresAt); err != nil {
		return fmt.Errorf("防火墙规则写入失败: %w", err)
	}

	e.dbMu.Lock()
	_, err = e.db.Exec(`INSERT INTO banned_ips (ip, ip_version, reason, source, created_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(ip) DO UPDATE SET reason=excluded.reason, source=excluded.source, created_at=excluded.created_at, expires_at=excluded.expires_at`,
		ipNorm, ipVer, reason, source, now, expiresAt)
	if err != nil {
		e.dbMu.Unlock()
		_ = nftDelBan(ipNorm)
		return err
	}
	// CIDRs are rules, not hosts. Never create synthetic IP profiles for them.
	if p.IsSingleIP() {
		var curCat string
		if e.db.QueryRow(`SELECT category FROM ip_profiles WHERE ip = ?`, ipNorm).Scan(&curCat) == nil {
			if curCat == "uncategorized" {
				_, _ = e.db.Exec(`UPDATE ip_profiles SET category = 'suspicious' WHERE ip = ?`, ipNorm)
			}
		} else {
			g := e.geo.Lookup(ipNorm)
			_, _ = e.db.Exec(`INSERT INTO ip_profiles (ip, ip_version, country_code, country_name, asn, asn_org, category, first_seen, last_seen)
			VALUES (?, ?, ?, ?, ?, ?, 'suspicious', ?, ?)`,
				ipNorm, ipVer, g.CountryCode, g.CountryName, g.ASN, g.ASNOrg, now, now)
		}
	}
	// Record in watch_alerts for audit trail
	durText := "永久"
	if durationHours > 0 {
		durText = fmt.Sprintf("%d 小时", durationHours)
	}
	msg := fmt.Sprintf("防火墙已拉黑 %s（%s · 时长: %s）", ipNorm, reason, durText)
	_, _ = e.db.Exec(`INSERT INTO watch_alerts (ts, remote_ip, direction, proto, message) VALUES (?, ?, 'inbound_blocked', 'NFT', ?)`,
		now, ipNorm, msg)
	e.dbMu.Unlock()

	e.stateMu.Lock()
	e.bans.put(p, expiresAt)
	e.stateMu.Unlock()

	if !notify {
		return nil
	}
	if !p.IsSingleIP() {
		e.notifyDiscordAsync("ban", ipNorm, "🛡️ 防火墙已拉黑网段", msg, 0xF43F5E, nil)
		return nil
	}
	g := e.geo.Lookup(ipNorm)
	srcLabel := map[string]string{"manual": "手动拉黑", "dropbear": "Dropbear SSH 防爆破", "scan_auto": "WAN 扫描自动拉黑"}[source]
	if srcLabel == "" {
		srcLabel = source
	}
	e.notifyDiscordAsync("ban", ipNorm, "🛡️ 防火墙已拉黑恶意 IP", msg, 0xF43F5E, []discordField{
		{Name: "封禁 IP", Value: "`" + ipNorm + "`", Inline: true},
		{Name: "触发来源", Value: srcLabel, Inline: true},
		{Name: "封禁时长", Value: durText, Inline: true},
		{Name: "原因", Value: reason, Inline: false},
		{Name: "归属地 / ASN", Value: fmt.Sprintf("%s · %s", g.CountryName, g.ASNOrg), Inline: false},
	})
	return nil
}

func (e *Engine) UnbanIP(rawIP string) error {
	p, err := parseBanTarget(rawIP)
	if err != nil {
		return err
	}
	ipNorm := banKey(p)
	e.banMu.Lock()
	defer e.banMu.Unlock()
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	var exists bool
	if err := e.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM banned_ips WHERE ip = ?)`, ipNorm).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		e.stateMu.RLock()
		cover := e.bans.covering(ipNorm)
		e.stateMu.RUnlock()
		if cover.IsValid() {
			return fmt.Errorf("该 IP 由网段 %s 封禁，请在防火墙黑名单中解封该网段", cover)
		}
		return nil
	}
	if err := nftDelBan(ipNorm); err != nil {
		return err
	}
	if _, err := e.db.Exec(`DELETE FROM banned_ips WHERE ip = ?`, ipNorm); err != nil {
		return err
	}
	e.stateMu.Lock()
	delete(e.bans.hosts, ipNorm)
	delete(e.bans.nets, p)
	delete(e.banHits, ipNorm)
	e.stateMu.Unlock()
	return nil
}

func (e *Engine) syncBansToFirewall() {
	e.banMu.Lock()
	defer e.banMu.Unlock()
	now := float64(time.Now().Unix())
	type row struct {
		p   netip.Prefix
		exp float64
	}
	var active []row
	var expired []string

	e.dbMu.Lock()
	rows, err := e.db.Query(`SELECT ip, expires_at FROM banned_ips`)
	if err != nil {
		e.dbMu.Unlock()
		log.Printf("[ban] read bans: %v", err)
		return
	}
	for rows.Next() {
		var ip string
		var exp float64
		if err := rows.Scan(&ip, &exp); err != nil {
			continue
		}
		p, err := parseBanTarget(ip)
		if err != nil || banKey(p) != ip {
			continue
		}
		if exp > 0 && exp <= now {
			expired = append(expired, ip)
		} else {
			active = append(active, row{p, exp})
		}
	}
	rows.Close()
	e.dbMu.Unlock()
	if err := rows.Err(); err != nil {
		log.Printf("[ban] read bans: %v", err)
		return
	}
	for _, ip := range expired {
		if err := nftDelBan(ip); err != nil {
			log.Printf("[ban] expire %s: %v", ip, err)
			continue
		}
		e.dbMu.Lock()
		_, _ = e.db.Exec(`DELETE FROM banned_ips WHERE ip = ?`, ip)
		e.dbMu.Unlock()
	}

	// Restore missing elements after fw4 reload or reboot.
	hits := nftBanHits()
	newSet := newBanIndex()
	for _, r := range active {
		key := banKey(r.p)
		if !r.p.IsSingleIP() && e.validateBanTarget(r.p) != nil {
			// The router's WAN address or delegated LAN prefix may have changed.
			_ = nftDelBan(key)
			continue
		}
		if _, present := hits[key]; !present {
			if err := nftAddBan(key, r.exp); err != nil {
				continue
			}
		}
		newSet.put(r.p, r.exp)
	}

	e.stateMu.Lock()
	e.bans = newSet
	e.banHits = hits
	e.stateMu.Unlock()
}

func (e *Engine) banSyncLoop() {
	e.syncBansToFirewall()
	ticker := time.NewTicker(20 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-e.stopCh:
			return
		case <-ticker.C:
			e.syncBansToFirewall()
		}
	}
}

var (
	reDropbearFrom = regexp.MustCompile(`from <?([0-9a-fA-F:.]+):(\d+)>?`)
	reDropbearFail = regexp.MustCompile(`(?i)(Bad password attempt|Login attempt for nonexistent user|Bad PAM password attempt|Auth failed|Max auth tries reached|Exit before auth.*(?:failed|disconnect|timeout))`)
)

func (e *Engine) dropbearGuardLoop() {
	// Stream live dropbear logs via logread -f (fail2ban-style native OpenWrt guard)
	attempts := make(map[string][]float64)
	for {
		select {
		case <-e.stopCh:
			return
		default:
		}
		cmd := exec.Command("logread", "-f", "-e", "dropbear")
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			time.Sleep(10 * time.Second)
			continue
		}
		if err := cmd.Start(); err != nil {
			time.Sleep(10 * time.Second)
			continue
		}
		go func() {
			<-e.stopCh
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
		}()

		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			line := sc.Text()
			if !reDropbearFail.MatchString(line) {
				continue
			}
			m := reDropbearFrom.FindStringSubmatch(line)
			if len(m) < 2 {
				continue
			}
			ip := normalizeIP(m[1])
			if ip == "" || !e.isValidExternalIP(ip) {
				continue
			}
			cfg := e.getGuardConfig()
			if !cfg.DropbearEnabled {
				continue
			}
			if e.isIPBanned(ip) || e.isIPTrusted(ip) {
				continue
			}
			now := float64(time.Now().Unix())
			win := float64(cfg.DropbearWindowMin * 60)
			list := attempts[ip]
			var recent []float64
			for _, t := range list {
				if now-t <= win {
					recent = append(recent, t)
				}
			}
			recent = append(recent, now)
			attempts[ip] = recent
			if len(recent) >= cfg.DropbearMaxRetry {
				reason := fmt.Sprintf("Dropbear SSH 暴力破解 (%d 分钟内失败 %d 次)", cfg.DropbearWindowMin, len(recent))
				if err := e.BanIP(ip, reason, "dropbear", cfg.DropbearBanHours); err == nil {
					log.Printf("[dropbear-guard] auto-banned %s: %s", ip, reason)
					delete(attempts, ip)
				}
			}
		}
		_ = cmd.Wait()
		select {
		case <-e.stopCh:
			return
		case <-time.After(5 * time.Second):
		}
	}
}

func (e *Engine) isIPTrusted(ip string) bool {
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	var cat string
	if e.db.QueryRow(`SELECT category FROM ip_profiles WHERE ip = ?`, ip).Scan(&cat) == nil {
		return cat == "trusted"
	}
	return false
}

func (e *Engine) recordBlockedHitForScanGuard(ip string, ts float64) {
	cfg := e.getGuardConfig()
	if !cfg.ScanEnabled {
		return
	}
	if e.isIPBanned(ip) || e.isIPTrusted(ip) {
		return
	}
	win := float64(cfg.ScanWindowMin * 60)
	e.scanMu.Lock()
	list := e.scanHits[ip]
	var recent []float64
	for _, t := range list {
		if ts-t <= win {
			recent = append(recent, t)
		}
	}
	recent = append(recent, ts)
	e.scanHits[ip] = recent
	cnt := len(recent)
	if cnt >= cfg.ScanMaxHits {
		delete(e.scanHits, ip)
	}
	e.scanMu.Unlock()

	if cnt >= cfg.ScanMaxHits {
		reason := fmt.Sprintf("WAN 高频端口扫描 (%d 分钟内触发拦截 %d 次)", cfg.ScanWindowMin, cnt)
		if err := e.BanIP(ip, reason, "scan_auto", cfg.ScanBanHours); err == nil {
			log.Printf("[scan-guard] auto-banned %s: %s", ip, reason)
		}
	}
}

// ==================== FIREWALL BAN HTTP HANDLERS ====================

func (e *Engine) handleBans(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		var body struct {
			IP            string `json:"ip"`
			Reason        string `json:"reason"`
			DurationHours int    `json:"duration_hours"`
			Source        string `json:"source"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, 400, map[string]string{"detail": "无效的请求体"})
			return
		}
		if err := e.BanIP(body.IP, body.Reason, body.Source, body.DurationHours); err != nil {
			writeJSON(w, 400, map[string]string{"detail": err.Error()})
			return
		}
		p, _ := parseBanTarget(body.IP)
		writeJSON(w, 200, map[string]any{"ok": true, "ip": banKey(p)})
		return
	}

	hits := nftBanHits()
	e.stateMu.Lock()
	e.banHits = hits
	e.stateMu.Unlock()

	items := []BanRecord{}
	e.dbMu.Lock()
	rows, err := e.db.Query(`SELECT b.ip, b.ip_version, b.reason, b.source, b.created_at, b.expires_at,
		COALESCE(p.country_code,''), COALESCE(p.country_name,'未知'), COALESCE(p.asn,0),
		COALESCE(p.asn_org,''), COALESCE(p.alias,''), COALESCE(p.category,'suspicious')
		FROM banned_ips b LEFT JOIN ip_profiles p ON b.ip = p.ip
		WHERE b.expires_at = 0 OR b.expires_at > ? ORDER BY b.created_at DESC`, time.Now().Unix())
	if err == nil {
		for rows.Next() {
			var rec BanRecord
			if rows.Scan(&rec.IP, &rec.IPVersion, &rec.Reason, &rec.Source, &rec.CreatedAt, &rec.ExpiresAt,
				&rec.CountryCode, &rec.CountryName, &rec.ASN, &rec.ASNOrg, &rec.Alias, &rec.Category) == nil {
				if st, ok := hits[rec.IP]; ok {
					rec.DropPackets = st.Packets
					rec.DropBytes = st.Bytes
				}
				items = append(items, rec)
			}
		}
		rows.Close()
	}
	e.dbMu.Unlock()

	writeJSON(w, 200, map[string]any{
		"total":  len(items),
		"items":  items,
		"config": e.getGuardConfig(),
	})
}

func (e *Engine) handleBansBatch(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IPs           []string `json:"ips"`
		Reason        string   `json:"reason"`
		DurationHours int      `json:"duration_hours"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, 400, map[string]string{"detail": "Invalid JSON"})
		return
	}
	banned := 0
	var failed []string
	notifyEach := len(body.IPs) == 1
	for _, raw := range body.IPs {
		if err := e.banIP(raw, body.Reason, "manual", body.DurationHours, notifyEach); err != nil {
			failed = append(failed, raw)
		} else {
			banned++
		}
	}
	if !notifyEach && banned > 0 {
		durText := "永久"
		if body.DurationHours > 0 {
			durText = fmt.Sprintf("%d 小时", body.DurationHours)
		}
		e.notifyDiscordAsync("ban", "batch", "🛡️ 防火墙已批量拉黑", fmt.Sprintf("新增 %d 条拉黑规则（%s · 时长: %s）", banned, body.Reason, durText), 0xF43F5E, nil)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "banned": banned, "failed": failed})
}

func (e *Engine) handleBanItem(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodDelete {
		writeJSON(w, 405, map[string]string{"detail": "Method not allowed"})
		return
	}
	rawIP := strings.TrimPrefix(r.URL.Path, "/api/bans/")
	if err := e.UnbanIP(rawIP); err != nil {
		writeJSON(w, 400, map[string]string{"detail": err.Error()})
		return
	}
	p, _ := parseBanTarget(rawIP)
	key := banKey(p)
	e.stateMu.RLock()
	cover := e.bans.covering(key)
	e.stateMu.RUnlock()
	response := map[string]any{"ok": true, "ip": key}
	if cover.IsValid() {
		response["covered_by"] = cover.String()
	}
	writeJSON(w, 200, response)
}

func (e *Engine) handleBansConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		var cfg GuardConfig
		if err := json.NewDecoder(r.Body).Decode(&cfg); err != nil {
			writeJSON(w, 400, map[string]string{"detail": "Invalid JSON"})
			return
		}
		e.setGuardConfig(cfg)
		writeJSON(w, 200, map[string]any{"ok": true, "config": e.getGuardConfig()})
		return
	}
	writeJSON(w, 200, e.getGuardConfig())
}
