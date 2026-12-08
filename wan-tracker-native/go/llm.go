package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// AI analysis: a user-supplied model endpoint explains one IP on demand and writes a daily digest.
// It only ever reads data and returns text; it never touches the firewall.

type AIConfig struct {
	Format        string `json:"ai_format"` // responses | chat | anthropic
	BaseURL       string `json:"ai_base_url"`
	Model         string `json:"ai_model"`
	APIKey        string `json:"-"` // decrypted; never sent to the browser
	KeySet        bool   `json:"ai_key_set"`
	KeyHint       string `json:"ai_key_hint"`
	DigestEnabled bool   `json:"ai_digest_enabled"`
	DigestHour    int    `json:"ai_digest_hour"`
	Ready         bool   `json:"ai_ready"`
}

var aiFormats = map[string]string{"responses": "/responses", "chat": "/chat/completions", "anthropic": "/messages"}

var aiHTTP = &http.Client{Timeout: 150 * time.Second}

func (e *Engine) putSetting(k, v string) {
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	_, _ = e.db.Exec(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, k, v)
}

func (e *Engine) getAIConfig() AIConfig {
	e.dbMu.Lock()
	get := func(k, def string) string {
		var s string
		if e.db.QueryRow(`SELECT value FROM settings WHERE key = ?`, k).Scan(&s) == nil {
			return s
		}
		return def
	}
	c := AIConfig{
		Format:        get("ai_format", "chat"),
		BaseURL:       get("ai_base_url", ""),
		Model:         get("ai_model", ""),
		DigestEnabled: get("ai_digest_enabled", "0") == "1",
	}
	c.DigestHour, _ = strconv.Atoi(get("ai_digest_hour", "9"))
	stored := get("ai_api_key", "")
	e.dbMu.Unlock()
	if stored != "" {
		if plain, err := openSecret(stored); err != nil {
			log.Printf("[secret] %v", err)
			c.KeyHint = "无法解密，请重新填写"
		} else {
			c.APIKey, c.KeySet, c.KeyHint = plain, true, "末尾 "+tail(plain, 4)
		}
	}
	c.Ready = c.BaseURL != "" && c.Model != ""
	return c
}

func tail(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

// aiForm is what the settings page posts; an empty key keeps the saved one.
type aiForm struct {
	Format        string `json:"ai_format"`
	BaseURL       string `json:"ai_base_url"`
	Model         string `json:"ai_model"`
	NewKey        string `json:"ai_api_key"`
	ClearKey      bool   `json:"ai_api_key_clear"`
	DigestEnabled bool   `json:"ai_digest_enabled"`
	DigestHour    int    `json:"ai_digest_hour"`
}

func (f *aiForm) validate() error {
	f.BaseURL = strings.TrimRight(strings.TrimSpace(f.BaseURL), "/")
	f.Model = strings.TrimSpace(f.Model)
	f.NewKey = strings.TrimSpace(f.NewKey)
	if _, ok := aiFormats[f.Format]; !ok {
		return errors.New("接口格式只能是 responses / chat / anthropic")
	}
	if f.BaseURL != "" && !strings.HasPrefix(f.BaseURL, "https://") && !strings.HasPrefix(f.BaseURL, "http://") {
		return errors.New("接口地址需要以 http:// 或 https:// 开头")
	}
	if f.DigestHour < 0 || f.DigestHour > 23 {
		return errors.New("摘要时间需在 0-23 点之间")
	}
	return nil
}

// configFrom applies an (unsaved) form on top of the saved config, for testing before saving.
func (e *Engine) configFrom(f aiForm) AIConfig {
	c := e.getAIConfig()
	c.Format, c.BaseURL, c.Model = f.Format, f.BaseURL, f.Model
	if f.NewKey != "" {
		c.APIKey = f.NewKey
	} else if f.ClearKey {
		c.APIKey = ""
	}
	c.Ready = c.BaseURL != "" && c.Model != ""
	return c
}

// aiEndpoint follows the SDK conventions: OpenAI base URLs include /v1, Anthropic ones don't.
// A full endpoint URL is used as is.
func aiEndpoint(format, base string) string {
	suffix := aiFormats[format]
	if strings.HasSuffix(base, suffix) {
		return base
	}
	if format == "anthropic" {
		if strings.HasSuffix(base, "/v1") {
			return base + suffix
		}
		return base + "/v1" + suffix
	}
	if u, err := url.Parse(base); err == nil && strings.Trim(u.Path, "/") == "" {
		return base + "/v1" + suffix
	}
	return base + suffix
}

func aiComplete(ctx context.Context, c AIConfig, system, user string, maxTokens int) (string, error) {
	if !c.Ready {
		return "", errors.New("还没配置 AI 接口地址和模型")
	}
	var body map[string]any
	switch c.Format {
	case "anthropic":
		body = map[string]any{"model": c.Model, "max_tokens": maxTokens, "system": system,
			"messages": []map[string]string{{"role": "user", "content": user}}}
	case "responses":
		body = map[string]any{"model": c.Model, "instructions": system, "input": user}
	default:
		body = map[string]any{"model": c.Model, "messages": []map[string]string{
			{"role": "system", "content": system}, {"role": "user", "content": user}}}
	}
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, aiEndpoint(c.Format, c.BaseURL), bytes.NewReader(b))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.Format == "anthropic" {
		req.Header.Set("anthropic-version", "2023-06-01")
		if c.APIKey != "" {
			req.Header.Set("x-api-key", c.APIKey)
		}
	} else if c.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}
	resp, err := aiHTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode/100 != 2 {
		return "", fmt.Errorf("HTTP %d: %s", resp.StatusCode, apiErrorText(raw))
	}

	var out struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Output []struct {
			Content []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"output"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", fmt.Errorf("返回的不是预期的 JSON，接口格式可能选错了: %s", snippet(raw))
	}
	var sb strings.Builder
	switch c.Format {
	case "anthropic":
		for _, p := range out.Content {
			if p.Type == "text" {
				sb.WriteString(p.Text)
			}
		}
	case "responses":
		for _, o := range out.Output {
			for _, p := range o.Content {
				if p.Type == "output_text" {
					sb.WriteString(p.Text)
				}
			}
		}
	default:
		if len(out.Choices) > 0 {
			sb.WriteString(out.Choices[0].Message.Content)
		}
	}
	text := strings.TrimSpace(sb.String())
	if text == "" {
		return "", fmt.Errorf("模型没有返回文字，接口格式可能选错了: %s", snippet(raw))
	}
	return text, nil
}

// apiErrorText pulls the message out of OpenAI ({"error":{"message"}}), Anthropic (same shape) and
// proxy-style ({"error":"..."} / {"message":"..."}) error bodies.
func apiErrorText(raw []byte) string {
	var v struct {
		Error   json.RawMessage `json:"error"`
		Message string          `json:"message"`
	}
	if json.Unmarshal(raw, &v) == nil {
		var obj struct {
			Message string `json:"message"`
		}
		var str string
		switch {
		case json.Unmarshal(v.Error, &obj) == nil && obj.Message != "":
			return obj.Message
		case json.Unmarshal(v.Error, &str) == nil && str != "":
			return str
		case v.Message != "":
			return v.Message
		}
	}
	return snippet(raw)
}

func snippet(raw []byte) string {
	s := strings.Join(strings.Fields(string(raw)), " ")
	if r := []rune(s); len(r) > 300 {
		return string(r[:300]) + "…"
	}
	return s
}

// ---------------- local time ----------------

// procd starts us with a POSIX TZ such as "CST-8" and the router ships no zoneinfo, so Go falls back
// to UTC. Derive the fixed offset ourselves (POSIX signs are inverted: CST-8 = UTC+8).
var routerLoc = func() *time.Location {
	if _, off := time.Now().Zone(); off != 0 {
		return time.Local
	}
	m := regexp.MustCompile(`^(?:<[^>]*>|[A-Za-z]+)([+-]?)(\d{1,2})(?::(\d{2}))?`).FindStringSubmatch(os.Getenv("TZ"))
	if m == nil {
		return time.Local
	}
	h, _ := strconv.Atoi(m[2])
	mins, _ := strconv.Atoi(m[3])
	off := h*3600 + mins*60
	if m[1] != "-" {
		off = -off
	}
	return time.FixedZone("local", off)
}()

func localClock(ts float64) string {
	return time.Unix(int64(ts), 0).In(routerLoc).Format("01-02 15:04")
}

// ---------------- prompts ----------------

const aiDataNote = `数据来源：用户家里 OpenWrt 路由器的防火墙日志和连接跟踪，只有连接元数据（IP、端口、方向、次数、字节数、归属地/ASN），没有包内容。同一条流 10 分钟内的重复合并成一条并计次（×N）。
术语：「入站拦截」= 对方主动发来、被防火墙丢弃；「入站放行」= 对方连进了用户开放的端口；「出站」= 用户内网设备主动连它；「残包」= 用户先连过对方，连接断开后才到的迟到包，被拦下但无害，不算扫描。
路由器上可能跑着代理（如 OpenClash），出站连接可能是代理节点或用户自己的服务器。用户写的别名、分类、备注最能说明它是谁。
只根据给出的数据推断，不要编造数据里没有的事实；拿不准就直说。用中文纯文本回答，不要 Markdown 标题和加粗。`

const aiIPPrompt = `你是家庭网络安全助手，帮用户看懂路由器面板里的一个外部 IP。
` + aiDataNote + `
回答控制在 250 字以内，分三段，每段以序号开头：
1. 它是谁：根据 ASN、归属地、端口推断（云厂商、CDN、扫描器、家宽、代理节点等）。
2. 它在做什么：结合端口分布和时间线说明行为。
3. 建议：忽略 / 继续观察 / 拉黑，给一句理由。
面板规则引擎的判定仅供参考，可以不同意，但要说明原因。`

const aiDigestPrompt = `你是家庭网络安全助手，根据路由器过去 24 小时的统计写一份每日摘要，会发到用户的 Discord。
` + aiDataNote + `
要求：350 字以内，可以用「•」列表。
第一句给总体结论（平静 / 有几件事值得看一眼 / 需要处理）。
然后列出最值得关注的 1-5 件事，每件带上 IP 或端口和理由。外网扫描和爆破是常态，除非有异常（命中威胁情报、入站被放行、内网设备连了黑名单 IP、针对性很强的端口），否则一句带过。
最后一句建议。没有值得注意的事就直说，不要凑数。`

var dirLabel = map[string]string{"inbound_blocked": "入站拦截", "inbound_allowed": "入站放行", "outbound": "出站"}

var catLabel = map[string]string{"uncategorized": "未分类", "trusted": "可信/白名单", "service": "正常服务/CDN",
	"scanner": "扫描/探测", "suspicious": "可疑/风险", "watched": "重点追踪"}

// lanLabel names the user's side of a connection without sending the home's public addresses:
// DHCP host name, else a private IPv4, else a generic word.
func lanLabel(ip, host, fallback string) string {
	if host != "" {
		return host
	}
	if a, err := netip.ParseAddr(ip); err == nil && a.Unmap().Is4() && a.Unmap().IsPrivate() {
		return a.Unmap().String()
	}
	return fallback
}

func describeIP(d *ipDetail, verdict string) string {
	p := d.Profile
	var b strings.Builder
	w := func(format string, a ...any) { fmt.Fprintf(&b, format+"\n", a...) }

	w("IP：%s（IPv%d）", p.IP, p.IPVersion)
	w("归属：%s，AS%d %s", orDash(p.CountryName), p.ASN, orDash(p.ASNOrg))
	if len(d.Threats) > 0 {
		w("威胁情报命中：%s", strings.Join(d.Threats, "、"))
	} else {
		w("威胁情报命中：无")
	}
	w("用户标注：分类=%s，别名=%s，标签=%s，备注=%s，重点追踪=%v，已拉黑=%v",
		catLabel[p.Category], orDash(p.Alias), orDash(strings.Join(p.Tags, "、")), orDash(p.Notes), p.IsWatched, p.IsBanned)
	w("首次出现 %s，最近出现 %s", localClock(p.FirstSeen), localClock(p.LastSeen))
	w("累计：入站拦截 %d 次，入站放行 %d 次，出站 %d 次；收 %s，发 %s",
		p.InboundBlockedCount, p.InboundAllowedCount, p.OutboundCount, humanBytes(p.BytesIn), humanBytes(p.BytesOut))
	if d.ScanPorts >= 3 {
		w("最近 10 分钟它试探过本机 %d 个不同端口", d.ScanPorts)
	}

	w("\n端口分布（按次数）：")
	for _, ps := range d.PortStats {
		switch {
		case ps.Reply:
			w("- 入站拦截 %s，来自对方 %d 端口 ×%d（残包）", ps.Proto, ps.Port, ps.Cnt)
		case ps.Direction == "outbound":
			w("- 出站 %s → 对方%s ×%d", ps.Proto, portText(ps.Proto, ps.Port), ps.Cnt)
		default:
			w("- %s %s → 本机%s ×%d", dirLabel[ps.Direction], ps.Proto, portText(ps.Proto, ps.Port), ps.Cnt)
		}
	}
	if len(d.LocalHosts) > 0 {
		var hs []string
		cnt := map[string]int{}
		for _, h := range d.LocalHosts {
			l := lanLabel(h.LocalIP, h.LocalHost, "本机/其他内网地址")
			if cnt[l] == 0 {
				hs = append(hs, l)
			}
			cnt[l] += h.Cnt
		}
		for i, l := range hs {
			hs[i] = fmt.Sprintf("%s ×%d", l, cnt[l])
		}
		w("涉及的本地设备：%s", strings.Join(hs, "，"))
	}
	if len(d.Active) > 0 {
		w("\n当前活跃连接：")
		for i, c := range d.Active {
			if i == 10 {
				break
			}
			w("- %s %s %s:%d ↔ 对方:%d，收 %s 发 %s", dirLabel[c.Direction], c.Proto, lanLabel(c.LocalIP, c.LocalHost, "内网设备"),
				c.LocalPort, c.RemotePort, humanBytes(c.BytesIn), humanBytes(c.BytesOut))
		}
	}
	w("\n最近 %d 条记录（共 %d 条，新的在前）：", len(d.Events), d.EventsTotal)
	for _, ev := range d.Events {
		line := fmt.Sprintf("- %s %s %s", localClock(ev.TS), dirLabel[ev.Direction], ev.Proto)
		if ev.Direction == "outbound" {
			line += fmt.Sprintf(" %s → 对方:%d", lanLabel(ev.LocalIP, ev.LocalHost, "内网设备"), ev.RemotePort)
		} else {
			line += fmt.Sprintf(" 对方:%d → %s:%d", ev.RemotePort, lanLabel(ev.LocalIP, ev.LocalHost, "本机"), ev.LocalPort)
		}
		if ev.Hits > 1 {
			line += fmt.Sprintf(" ×%d", ev.Hits)
		}
		if ev.Reply {
			line += "（残包）"
		}
		w("%s", line)
	}
	if verdict = strings.TrimSpace(verdict); verdict != "" {
		w("\n面板规则引擎的判定：%s", verdict)
	}
	return b.String()
}

func portText(proto string, port int) string {
	if strings.HasPrefix(proto, "ICMP") {
		return "（ICMP，无端口）"
	}
	return fmt.Sprintf(" %d 端口", port)
}

func orDash(s string) string {
	if strings.TrimSpace(s) == "" {
		return "无"
	}
	return s
}

func humanBytes(n int64) string {
	f := float64(n)
	for _, u := range []string{"B", "KB", "MB", "GB"} {
		if f < 1024 {
			return strconv.FormatFloat(f, 'f', 1, 64) + u
		}
		f /= 1024
	}
	return strconv.FormatFloat(f, 'f', 1, 64) + "TB"
}

// ---------------- daily digest ----------------

func (e *Engine) digestStats(now time.Time) string {
	since := float64(now.Add(-24 * time.Hour).Unix())
	var b strings.Builder
	w := func(format string, a ...any) { fmt.Fprintf(&b, format+"\n", a...) }
	w("统计区间：%s 至 %s（路由器本地时间）", localClock(since), localClock(float64(now.Unix())))

	type row struct {
		ip, proto, local, host string
		n, ports, port         int
	}
	type agg struct {
		n    int
		uniq map[string]struct{}
	}
	var (
		totals, allowed, outbound, bans, watched []row
		newIPs                                   int
		byIP                                     = map[string]*agg{}
		byPort                                   = map[string]*agg{}
	)
	add := func(m map[string]*agg, k, u string, n int) {
		a := m[k]
		if a == nil {
			a = &agg{uniq: map[string]struct{}{}}
			m[k] = a
		}
		a.n += n
		a.uniq[u] = struct{}{}
	}

	e.dbMu.Lock()
	collect := func(q string, scan func(*row) []any, args ...any) []row {
		var out []row
		rows, err := e.db.Query(q, args...)
		if err != nil {
			log.Printf("[ai] digest query failed: %v", err)
			return nil
		}
		defer rows.Close()
		for rows.Next() {
			var r row
			if rows.Scan(scan(&r)...) == nil {
				out = append(out, r)
			}
		}
		return out
	}
	totals = collect(`SELECT direction, SUM(hits), COUNT(DISTINCT remote_ip) FROM events WHERE ts >= ? GROUP BY direction`,
		func(r *row) []any { return []any{&r.proto, &r.n, &r.ports} }, since)
	_ = e.db.QueryRow(`SELECT COUNT(*) FROM ip_profiles WHERE first_seen >= ?`, since).Scan(&newIPs)

	// Blocked packets that are stragglers of our own outbound connections are left out. Done in Go:
	// a correlated SQL lookup per blocked row scans every row of busy scanner IPs and takes minutes.
	ours := map[string]struct{}{}
	for _, r := range collect(`SELECT DISTINCT remote_ip, proto, remote_port FROM events WHERE direction = 'outbound' AND ts >= ?`,
		func(r *row) []any { return []any{&r.ip, &r.proto, &r.port} }, since-86400) {
		ours[r.ip+"|"+r.proto+"|"+strconv.Itoa(r.port)] = struct{}{}
	}
	for _, r := range collect(`SELECT remote_ip, proto, remote_port, local_port, hits FROM events WHERE direction = 'inbound_blocked' AND ts >= ?`,
		func(r *row) []any { return []any{&r.ip, &r.proto, &r.port, &r.ports, &r.n} }, since) {
		if _, ok := ours[r.ip+"|"+r.proto+"|"+strconv.Itoa(r.port)]; ok && r.ports >= 1024 && r.port > 0 {
			continue
		}
		add(byIP, r.ip, strconv.Itoa(r.ports), r.n)
		add(byPort, r.proto+" "+strconv.Itoa(r.ports), r.ip, r.n)
	}

	allowed = collect(`SELECT remote_ip, local_port, proto, SUM(hits) AS n FROM events
		WHERE direction = 'inbound_allowed' AND ts >= ? AND proto NOT LIKE 'ICMP%' GROUP BY remote_ip, local_port, proto ORDER BY n DESC LIMIT 10`,
		func(r *row) []any { return []any{&r.ip, &r.port, &r.proto, &r.n} }, since)
	outbound = collect(`SELECT remote_ip, MAX(local_ip), MAX(local_host), MAX(remote_port), SUM(hits) FROM events
		WHERE direction = 'outbound' AND ts >= ? GROUP BY remote_ip`,
		func(r *row) []any { return []any{&r.ip, &r.local, &r.host, &r.port, &r.n} }, since)
	bans = collect(`SELECT source, COUNT(*) FROM banned_ips WHERE created_at >= ? GROUP BY source`,
		func(r *row) []any { return []any{&r.proto, &r.n} }, since)
	watched = collect(`SELECT ip, alias FROM ip_profiles WHERE is_watched = 1 AND last_seen >= ? ORDER BY last_seen DESC LIMIT 10`,
		func(r *row) []any { return []any{&r.ip, &r.host} }, since)

	// Profile lookups run after every cursor above is closed (the pool has a single connection).
	who := func(ip string) string {
		var cc, org, cat, alias string
		_ = e.db.QueryRow(`SELECT country_name, asn_org, category, alias FROM ip_profiles WHERE ip = ?`, ip).Scan(&cc, &org, &cat, &alias)
		s := orDash(cc) + " " + orDash(org)
		if cat != "" && cat != "uncategorized" {
			s += "，用户分类=" + catLabel[cat]
		}
		if alias != "" {
			s += "，别名=" + alias
		}
		if t := e.intel.lookup(ip); len(t) > 0 {
			s += "，威胁情报=" + strings.Join(t, "、")
		}
		return s
	}
	top := func(m map[string]*agg, n int) []string {
		keys := make([]string, 0, len(m))
		for k := range m {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return m[keys[i]].n > m[keys[j]].n })
		if len(keys) > n {
			keys = keys[:n]
		}
		return keys
	}

	w("\n总量：")
	for _, r := range totals {
		w("- %s：%d 次，%d 个外部 IP", dirLabel[r.proto], r.n, r.ports)
	}
	w("- 新出现的外部 IP：%d 个", newIPs)
	w("\n被拦最多的来源（已排除残包）：")
	for _, ip := range top(byIP, 10) {
		w("- %s ×%d，%d 个端口（%s）", ip, byIP[ip].n, len(byIP[ip].uniq), who(ip))
	}
	w("\n被试探最多的本机端口：")
	for _, k := range top(byPort, 8) {
		w("- %s ×%d，来自 %d 个 IP", k, byPort[k].n, len(byPort[k].uniq))
	}
	w("\n入站被放行（对方连进了开放的端口，不含 ping）：")
	if len(allowed) == 0 {
		w("- 无")
	}
	for _, r := range allowed {
		w("- %s → 本机 %s %d ×%d（%s）", r.ip, r.proto, r.port, r.n, who(r.ip))
	}
	w("\n内网设备连到命中威胁情报的 IP：")
	hits := 0
	for _, r := range outbound {
		if t := e.intel.lookup(r.ip); len(t) > 0 && hits < 10 {
			hits++
			w("- %s → %s:%d ×%d（%s）", lanLabel(r.local, r.host, "内网设备"), r.ip, r.port, r.n, who(r.ip))
		}
	}
	if hits == 0 {
		w("- 无")
	}
	if len(bans) > 0 {
		var parts []string
		for _, r := range bans {
			parts = append(parts, fmt.Sprintf("%s %d 个", r.proto, r.n))
		}
		w("\n新增拉黑：%s", strings.Join(parts, "，"))
	}
	if len(watched) > 0 {
		w("\n重点追踪的 IP 今天出现过：")
		for _, r := range watched {
			w("- %s %s", r.ip, r.host)
		}
	}
	e.dbMu.Unlock()
	return b.String()
}

func (e *Engine) runDigest(ctx context.Context) (string, error) {
	return aiComplete(ctx, e.getAIConfig(), aiDigestPrompt, e.digestStats(time.Now()), 2000)
}

func (e *Engine) sendDigest(text string) error {
	d := e.getDiscordConfig()
	if !d.Enabled || d.WebhookURL == "" {
		return errors.New("Discord 推送未启用")
	}
	if r := []rune(text); len(r) > 3900 {
		text = string(r[:3900]) + "…"
	}
	return sendDiscordEmbed(d.WebhookURL, "📋 每日网络摘要 · "+time.Now().In(routerLoc).Format("01-02"), text, 0x6366F1, nil)
}

func (e *Engine) aiDigestLoop() {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-e.stopCh:
			return
		case <-t.C:
		}
		c := e.getAIConfig()
		now := time.Now().In(routerLoc)
		if !c.DigestEnabled || !c.Ready || now.Hour() != c.DigestHour {
			continue
		}
		day := now.Format("2006-01-02")
		var last string
		e.dbMu.Lock()
		_ = e.db.QueryRow(`SELECT value FROM settings WHERE key = 'ai_digest_last'`).Scan(&last)
		e.dbMu.Unlock()
		if last == day {
			continue
		}
		e.putSetting("ai_digest_last", day) // once a day even if it fails; errors go to the log
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
		text, err := e.runDigest(ctx)
		cancel()
		if err == nil {
			err = e.sendDigest(text)
		}
		if err != nil {
			log.Printf("[ai] daily digest failed: %v", err)
		}
	}
}

// ---------------- HTTP ----------------

func (e *Engine) handleAI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, 200, e.getAIConfig())
		return
	}
	var f aiForm
	if err := json.NewDecoder(r.Body).Decode(&f); err != nil {
		writeJSON(w, 400, map[string]string{"detail": "无效的 JSON"})
		return
	}
	if err := f.validate(); err != nil {
		writeJSON(w, 400, map[string]string{"detail": err.Error()})
		return
	}
	if f.NewKey != "" || f.ClearKey {
		sealed, err := sealSecret(f.NewKey)
		if err != nil {
			writeJSON(w, 500, map[string]string{"detail": "保存 API Key 失败: " + err.Error()})
			return
		}
		e.putSetting("ai_api_key", sealed)
	}
	digest := "0"
	if f.DigestEnabled {
		digest = "1"
	}
	for k, v := range map[string]string{"ai_format": f.Format, "ai_base_url": f.BaseURL, "ai_model": f.Model,
		"ai_digest_enabled": digest, "ai_digest_hour": strconv.Itoa(f.DigestHour)} {
		e.putSetting(k, v)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "config": e.getAIConfig()})
}

func (e *Engine) handleAITest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, 405, map[string]string{"detail": "POST only"})
		return
	}
	var f aiForm
	if err := json.NewDecoder(r.Body).Decode(&f); err != nil {
		writeJSON(w, 400, map[string]string{"detail": "无效的 JSON"})
		return
	}
	if err := f.validate(); err != nil {
		writeJSON(w, 400, map[string]string{"detail": err.Error()})
		return
	}
	c := e.configFrom(f)
	endpoint := aiEndpoint(c.Format, c.BaseURL)
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()
	start := time.Now()
	text, err := aiComplete(ctx, c, "这是一次接口连通性测试。", "请只回复四个字：连接正常", 200)
	ms := time.Since(start).Milliseconds()
	if err != nil {
		writeJSON(w, 400, map[string]any{"detail": err.Error(), "endpoint": endpoint, "ms": ms})
		return
	}
	if r := []rune(text); len(r) > 300 {
		text = string(r[:300]) + "…"
	}
	writeJSON(w, 200, map[string]any{"ok": true, "reply": text, "endpoint": endpoint, "ms": ms})
}

func (e *Engine) handleAIIP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, 405, map[string]string{"detail": "POST only"})
		return
	}
	var body struct {
		IP      string `json:"ip"`
		Verdict string `json:"verdict"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, 400, map[string]string{"detail": "无效的 JSON"})
		return
	}
	c := e.getAIConfig()
	if !c.Ready {
		writeJSON(w, 400, map[string]string{"detail": "还没配置 AI 接口，请到「设置」里填写"})
		return
	}
	d, err := e.loadIPDetail(normalizeIP(body.IP), "all", 1, 40)
	if err != nil {
		writeJSON(w, 404, map[string]string{"detail": "没有这个 IP 的记录"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	start := time.Now()
	text, err := aiComplete(ctx, c, aiIPPrompt, describeIP(d, body.Verdict), 1500)
	if err != nil {
		writeJSON(w, 502, map[string]string{"detail": "AI 分析失败: " + err.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{"text": text, "model": c.Model, "ms": time.Since(start).Milliseconds()})
}

func (e *Engine) handleAIDigest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, 405, map[string]string{"detail": "POST only"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 180*time.Second)
	defer cancel()
	text, err := e.runDigest(ctx)
	if err != nil {
		writeJSON(w, 502, map[string]string{"detail": "生成摘要失败: " + err.Error()})
		return
	}
	res := map[string]any{"text": text, "sent": false}
	if err := e.sendDigest(text); err != nil {
		res["send_error"] = err.Error()
	} else {
		res["sent"] = true
	}
	writeJSON(w, 200, res)
}
