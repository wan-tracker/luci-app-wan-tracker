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

const aiDigestPrompt = `你是家庭网络安全审计助手，负责根据路由器过去 24 小时的统计数据，生成一份格式正规、逻辑严谨、一目了然的「每日网络安全摘要」（同时展示在路由面板并推送到 Discord）。
数据来源与术语：
- 数据来自 OpenWrt 防火墙日志与连接跟踪元数据（IP、端口、方向、次数、归属地/ASN），不含数据包载荷；同一条流 10 分钟内的重复会合并计次（×N）。
- 「有效入站拦截」= 外网主动探测被防火墙丢弃，已排除本机出站后的迟到残包；「入站放行」= 外部 IP 连入开放端口；「出站」= 内网设备主动外连（路由器可能运行代理，普通出站无需告警，仅关注命中威胁情报的出站）。
- 所有事实、IP、端口、次数、威胁情报与封禁状态必须严格依据给定数据，严禁编造或推测未给出的数据。

逻辑一致性硬性规则（必须全部遵守）：
1. 安全等级判定标准（三选一，必须与下文事实严格对应）：
   - 需处理：存在「内网设备主动连向威胁情报 IP」，或存在「未拉黑且命中威胁情报的非白名单入站放行」，或存在「进行中且未拉黑 IP ≥ 5 的分布式扫描」。
   - 关注：不满足「需处理」，但存在「非白名单入站放行」、或「尚有少量未拉黑 IP 的分布式扫描」、或「高强度针对性单端口探测」、或「重点追踪 IP 来访」。
   - 正常：无非白名单入站放行、无出站威胁命中、无待处理分布式扫描，仅为常规公网背景扫描。
2. 分类与计数严禁混淆：严禁把「白名单入站放行」计入非白名单数量，也不要与非白名单混写在同一条；核心结论中的数量、端口、风险判断必须与分节细节及总览数据完全一致（例如分布式扫描需写清总数与已全封/待处理组数）。
3. 封禁状态闭环：对重点 IP 和分布式扫描必须写明「已拉黑」或「未拉黑」；已在黑名单中的来源不要在【处置建议】中重复建议拉黑，白名单不建议封禁。面板「拉黑」页支持一键补封分布式扫描整批 IP，建议中可直接引导使用。
4. 客观边界：仅在存在非白名单入站放行时，注明“网络层放行不代表应用层认证成功”。

严格按以下固定版式输出纯中文文本（总字数控制在 450 字以内，不要使用 Markdown 的 #、** 或代码块，不要写客套开场白，不要把无关主题用分号挤在同一行）：

安全等级：正常 / 关注 / 需处理
核心结论：一句话概括过去 24 小时最关键的安全态势。

【入站放行审计】
- 非白名单：逐条分行列出（格式：IP（归属/标签）→ 协议 端口 ×次数｜未拉黑 或 已拉黑；若命中威胁情报则追加「｜命中 <来源>」，未命中威胁情报时不要写“无”）；若无非白名单放行，只写「- 无非白名单入站放行。」
- 白名单：一句话汇总白名单放行情况；若无则省略本行。
- 说明：（仅存在非白名单放行时保留）连接放行仅表示网络层可达，不代表应用层登录或认证成功。

【扫描与异常探测】
- 概括分布式扫描总数、已全部拉黑组数与尚有未拉黑 IP 的活跃组（写明 ASN/组织、已拉黑与未拉黑数量、端口数），以及最突出的被探单端口；普通背景扫描一句带过，无异常则写「- 仅常规公网背景扫描，均已由防火墙拦截。」

【内网出站与重点追踪】
- 出站威胁：明确写「未发现内网设备主动连接命中威胁情报的 IP」或逐条列出内网设备、目标 IP 与端口。
- 追踪与封禁：简述 24h 新增封禁与当前生效总数、重点追踪 IP 活动；若均无则写「无新增封禁，重点追踪 IP 未出现」。

【处置建议】
1. 仅针对当前尚未处理的风险点给出具体可执行建议（最多 3 条，编号列出；若安全等级为「正常」且无待办，只写「1. 当前无待处理风险，维持现有防护策略即可。」）。`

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

type DigestStats struct {
	WindowStart       string `json:"window_start"`
	WindowEnd         string `json:"window_end"`
	GeneratedAt       int64  `json:"generated_at"`
	BlockedHits       int    `json:"blocked_hits"`
	BlockedIPs        int    `json:"blocked_ips"`
	AllowedUntrusted  int    `json:"allowed_untrusted"`
	AllowedUntrustedN int    `json:"allowed_untrusted_n"`
	AllowedTrusted    int    `json:"allowed_trusted"`
	AllowedTrustedN   int    `json:"allowed_trusted_n"`
	OutboundHits      int    `json:"outbound_hits"`
	OutboundIPs       int    `json:"outbound_ips"`
	OutboundThreatIPs int    `json:"outbound_threat_ips"`
	CampaignCount       int    `json:"campaign_count"`
	CampaignActive      int    `json:"campaign_active"`
	CampaignUnbanned    int    `json:"campaign_unbanned"`
	CampaignUnbannedIPs int    `json:"campaign_unbanned_ips"`
	NewBans             int    `json:"new_bans"`
	ActiveBans        int    `json:"active_bans"`
	WatchedSeen       int    `json:"watched_seen"`
	NewIPs            int    `json:"new_ips"`
}

type DigestReport struct {
	Text        string      `json:"text"`
	Level       string      `json:"level"` // normal | attention | action
	Stats       DigestStats `json:"stats"`
	GeneratedAt int64       `json:"generated_at"`
	Sent        bool        `json:"sent"`
	SendError   string      `json:"send_error,omitempty"`
}

var banSourceLabel = map[string]string{
	"manual":    "手动拉黑",
	"dropbear":  "Dropbear 防爆破",
	"scan_auto": "端口扫描自动封禁",
}

func labelBanSource(src string) string {
	if s, ok := banSourceLabel[src]; ok {
		return s
	}
	return src
}

func fmtInt(n int) string {
	s := strconv.Itoa(n)
	if len(s) <= 3 {
		return s
	}
	var out []byte
	rem := len(s) % 3
	if rem > 0 {
		out = append(out, s[:rem]...)
		if len(s) > rem {
			out = append(out, ',')
		}
	}
	for i := rem; i < len(s); i += 3 {
		if i > rem {
			out = append(out, ',')
		}
		out = append(out, s[i:i+3]...)
	}
	return string(out)
}

func (e *Engine) digestStats(now time.Time) (string, DigestStats) {
	since := float64(now.Add(-24 * time.Hour).Unix())
	stats := DigestStats{
		WindowStart: localClock(since),
		WindowEnd:   localClock(float64(now.Unix())),
		GeneratedAt: now.Unix(),
	}
	var b strings.Builder
	w := func(format string, a ...any) { fmt.Fprintf(&b, format+"\n", a...) }
	w("统计区间：%s 至 %s（路由器本地时间）", stats.WindowStart, stats.WindowEnd)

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

	// 1. Effective blocked probes (stragglers of our own outbound connections already excluded).
	for _, h := range e.blockedHits(since) {
		stats.BlockedHits += h.Hits
		add(byIP, h.IP, strconv.Itoa(h.Port), h.Hits)
		add(byPort, h.Proto+" "+strconv.Itoa(h.Port), h.IP, h.Hits)
	}
	stats.BlockedIPs = len(byIP)

	// 2. Snapshot current active bans and distributed campaigns before locking dbMu.
	e.stateMu.RLock()
	bannedMap := make(map[string]bool, len(e.bannedSet))
	for ip := range e.bannedSet {
		bannedMap[ip] = true
	}
	e.stateMu.RUnlock()
	stats.ActiveBans = len(bannedMap)

	campaigns := e.campaignSnapshot()
	stats.CampaignCount = len(campaigns)
	for _, c := range campaigns {
		if c.Active {
			stats.CampaignActive++
		}
		unbanned := 0
		for _, ci := range c.IPs {
			if !bannedMap[ci.IP] {
				unbanned++
			}
		}
		if unbanned > 0 {
			stats.CampaignUnbanned++
			stats.CampaignUnbannedIPs += unbanned
		}
	}

	e.dbMu.Lock()
	defer e.dbMu.Unlock()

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
	for _, r := range totals {
		if r.proto == "outbound" {
			stats.OutboundHits = r.n
			stats.OutboundIPs = r.ports
		}
	}
	_ = e.db.QueryRow(`SELECT COUNT(*) FROM ip_profiles WHERE first_seen >= ?`, since).Scan(&stats.NewIPs)

	allowed = collect(`SELECT remote_ip, local_port, proto, SUM(hits) AS n FROM events
		WHERE direction = 'inbound_allowed' AND ts >= ? AND proto NOT LIKE 'ICMP%'
		GROUP BY remote_ip, local_port, proto ORDER BY n DESC LIMIT 200`,
		func(r *row) []any { return []any{&r.ip, &r.port, &r.proto, &r.n} }, since)
	outbound = collect(`SELECT remote_ip, MAX(local_ip), MAX(local_host), MAX(remote_port), SUM(hits) FROM events
		WHERE direction = 'outbound' AND ts >= ? GROUP BY remote_ip`,
		func(r *row) []any { return []any{&r.ip, &r.local, &r.host, &r.port, &r.n} }, since)
	bans = collect(`SELECT source, COUNT(*) FROM banned_ips WHERE created_at >= ? GROUP BY source`,
		func(r *row) []any { return []any{&r.proto, &r.n} }, since)
	for _, r := range bans {
		stats.NewBans += r.n
	}
	watched = collect(`SELECT ip, alias FROM ip_profiles WHERE is_watched = 1 AND last_seen >= ? ORDER BY last_seen DESC LIMIT 10`,
		func(r *row) []any { return []any{&r.ip, &r.host} }, since)
	stats.WatchedSeen = len(watched)

	type profMeta struct {
		cc, org, cat, alias string
		threats             []string
		banned              bool
	}
	profCache := map[string]profMeta{}
	getProf := func(ip string) profMeta {
		if pm, ok := profCache[ip]; ok {
			return pm
		}
		var pm profMeta
		_ = e.db.QueryRow(`SELECT country_name, asn_org, category, alias FROM ip_profiles WHERE ip = ?`, ip).
			Scan(&pm.cc, &pm.org, &pm.cat, &pm.alias)
		pm.threats = e.intel.lookup(ip)
		pm.banned = bannedMap[ip]
		profCache[ip] = pm
		return pm
	}
	who := func(ip string) string {
		pm := getProf(ip)
		parts := []string{orDash(pm.cc) + " " + orDash(pm.org)}
		if pm.cat != "" && pm.cat != "uncategorized" {
			parts = append(parts, "分类="+catLabel[pm.cat])
		}
		if pm.alias != "" {
			parts = append(parts, "别名="+pm.alias)
		}
		if len(pm.threats) > 0 {
			parts = append(parts, "威胁情报="+strings.Join(pm.threats, "、"))
		} else {
			parts = append(parts, "威胁情报=无")
		}
		if pm.banned {
			parts = append(parts, "当前状态=已拉黑")
		} else {
			parts = append(parts, "当前状态=未拉黑")
		}
		return strings.Join(parts, "，")
	}

	// Split inbound_allowed strictly into non-whitelist vs whitelist before truncating.
	var (
		allowedUntrusted, allowedTrusted []row
		untrustedIPs                     = map[string]struct{}{}
		untrustedBanned                  = map[string]struct{}{}
		untrustedThreat                  = map[string]struct{}{}
		trustedIPs                       = map[string]struct{}{}
	)
	for _, r := range allowed {
		pm := getProf(r.ip)
		if pm.cat == "trusted" {
			allowedTrusted = append(allowedTrusted, r)
			stats.AllowedTrustedN += r.n
			trustedIPs[r.ip] = struct{}{}
		} else {
			allowedUntrusted = append(allowedUntrusted, r)
			stats.AllowedUntrustedN += r.n
			untrustedIPs[r.ip] = struct{}{}
			if pm.banned {
				untrustedBanned[r.ip] = struct{}{}
			}
			if len(pm.threats) > 0 {
				untrustedThreat[r.ip] = struct{}{}
			}
		}
	}
	stats.AllowedUntrusted = len(untrustedIPs)
	stats.AllowedTrusted = len(trustedIPs)

	// Outbound threat intel hits.
	var outboundThreatRows []row
	for _, r := range outbound {
		if pm := getProf(r.ip); len(pm.threats) > 0 {
			outboundThreatRows = append(outboundThreatRows, r)
		}
	}
	stats.OutboundThreatIPs = len(outboundThreatRows)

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

	w("\n24h 概览统计：")
	w("- 有效入站拦截（已排除残包）：%d 次，来自 %d 个外部 IP", stats.BlockedHits, stats.BlockedIPs)
	w("- 非白名单入站放行（不含 ICMP）：%d 次，来自 %d 个外部 IP（其中 未拉黑 %d 个、已拉黑 %d 个、命中威胁情报 %d 个）",
		stats.AllowedUntrustedN, stats.AllowedUntrusted, stats.AllowedUntrusted-len(untrustedBanned), len(untrustedBanned), len(untrustedThreat))
	w("- 白名单入站放行（不含 ICMP）：%d 次，来自 %d 个外部 IP", stats.AllowedTrustedN, stats.AllowedTrusted)
	w("- 内网出站连接：%d 次，涉及 %d 个外部 IP（其中命中威胁情报 %d 个）", stats.OutboundHits, stats.OutboundIPs, stats.OutboundThreatIPs)
	w("- 新出现的外部 IP：%d 个", stats.NewIPs)
	w("- 防火墙黑名单：当前生效 %d 个，过去 24h 新增 %d 个", stats.ActiveBans, stats.NewBans)

	w("\n非白名单入站放行明细（需重点审计，不含 ICMP）：")
	if len(allowedUntrusted) == 0 {
		w("- 无")
	} else {
		for i, r := range allowedUntrusted {
			if i >= 12 {
				w("- … 另有 %d 条已省略", len(allowedUntrusted)-12)
				break
			}
			extra := ""
			if s, ok := byIP[r.ip]; ok {
				extra = fmt.Sprintf("；同时在拦截扫描榜 ×%d / %d 端口", s.n, len(s.uniq))
			}
			w("- %s → 本机 %s %d ×%d（%s%s）", r.ip, r.proto, r.port, r.n, who(r.ip), extra)
		}
	}

	w("\n白名单入站放行明细（用户已标记为可信/白名单，不含 ICMP）：")
	if len(allowedTrusted) == 0 {
		w("- 无")
	} else {
		for i, r := range allowedTrusted {
			if i >= 6 {
				w("- … 另有 %d 条已省略", len(allowedTrusted)-6)
				break
			}
			w("- %s → 本机 %s %d ×%d（%s）", r.ip, r.proto, r.port, r.n, who(r.ip))
		}
	}

	w("\n被拦最多的外部来源（Top 10，已排除残包）：")
	if len(byIP) == 0 {
		w("- 无")
	} else {
		for _, ip := range top(byIP, 10) {
			w("- %s ×%d，试探 %d 个端口（%s）", ip, byIP[ip].n, len(byIP[ip].uniq), who(ip))
		}
	}

	w("\n分布式扫描（同一网络多个 IP 分头慢速扫描）：")
	if len(campaigns) == 0 {
		w("- 无")
	} else {
		w("- 汇总：共 %d 组（已全部拉黑 %d 组，尚有未拉黑 IP %d 组 / 共 %d 个未拉黑 IP）",
			stats.CampaignCount, stats.CampaignCount-stats.CampaignUnbanned, stats.CampaignUnbanned, stats.CampaignUnbannedIPs)
		for _, c := range campaigns {
			bannedCnt := 0
			for _, ci := range c.IPs {
				if bannedMap[ci.IP] {
					bannedCnt++
				}
			}
			unbannedCnt := len(c.IPs) - bannedCnt
			state := "已结束"
			if c.Active {
				state = "进行中"
			}
			w("- %s %s（%s）：%d 个 IP（已拉黑 %d / 未拉黑 %d），共试探 %d 个端口、%d 次，状态=%s",
				c.Key, orDash(c.ASNOrg), orDash(c.Country), len(c.IPs), bannedCnt, unbannedCnt, c.Ports, c.Hits, state)
		}
	}

	w("\n被试探最多的本机端口（Top 8）：")
	if len(byPort) == 0 {
		w("- 无")
	} else {
		for _, k := range top(byPort, 8) {
			w("- %s ×%d，来自 %d 个 IP", k, byPort[k].n, len(byPort[k].uniq))
		}
	}

	w("\n内网设备主动连到命中威胁情报的 IP：")
	if len(outboundThreatRows) == 0 {
		w("- 无")
	} else {
		for i, r := range outboundThreatRows {
			if i >= 10 {
				w("- … 另有 %d 条已省略", len(outboundThreatRows)-10)
				break
			}
			w("- %s → %s:%d ×%d（%s）", lanLabel(r.local, r.host, "内网设备"), r.ip, r.port, r.n, who(r.ip))
		}
	}

	w("\n24h 新增拉黑明细：")
	if len(bans) == 0 {
		w("- 无")
	} else {
		var parts []string
		for _, r := range bans {
			parts = append(parts, fmt.Sprintf("%s %d 个", labelBanSource(r.proto), r.n))
		}
		w("- %s（当前生效黑名单共 %d 个）", strings.Join(parts, "，"), stats.ActiveBans)
	}

	w("\n重点追踪 IP 活动（过去 24h）：")
	if len(watched) == 0 {
		w("- 无")
	} else {
		for _, r := range watched {
			w("- %s（%s）", r.ip, who(r.ip))
		}
	}

	return b.String(), stats
}

func normalizeDigestText(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.TrimSpace(s)
	// Strip accidental fenced block wrapper if a model adds ```...```.
	if strings.HasPrefix(s, "```") {
		if idx := strings.Index(s, "\n"); idx >= 0 {
			s = s[idx+1:]
		}
		s = strings.TrimSuffix(strings.TrimSpace(s), "```")
		s = strings.TrimSpace(s)
	}
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	blank := 0
	for _, raw := range lines {
		line := strings.TrimRight(raw, " \t")
		// Remove stray bold markers around section headers like **【入站放行审计】**
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "**【") && strings.HasSuffix(trimmed, "】**") {
			line = strings.TrimSuffix(strings.TrimPrefix(trimmed, "**"), "**")
		}
		if strings.TrimSpace(line) == "" {
			blank++
			if blank > 1 {
				continue
			}
		} else {
			blank = 0
		}
		out = append(out, line)
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

func parseDigestLevel(text string, stats DigestStats) (level, label, emoji string, color int) {
	lines := strings.Split(text, "\n")
	head := ""
	for i := 0; i < len(lines) && i < 4; i++ {
		l := strings.TrimSpace(lines[i])
		if strings.Contains(l, "安全等级") || strings.Contains(l, "风险等级") {
			head = l
			break
		}
	}
	if head == "" && len(lines) > 0 {
		head = strings.TrimSpace(lines[0])
	}
	switch {
	case strings.Contains(head, "需处理") || strings.Contains(head, "高危") || strings.Contains(head, "告警"):
		return "action", "需处理", "🔴", 0xF43F5E
	case strings.Contains(head, "关注") || strings.Contains(head, "注意") || strings.Contains(head, "中危"):
		return "attention", "关注", "🟡", 0xF59E0B
	case strings.Contains(head, "正常") || strings.Contains(head, "平静") || strings.Contains(head, "低危"):
		return "normal", "正常", "🟢", 0x10B981
	}
	// Fallback strictly derived from stats if model omitted explicit label.
	if stats.OutboundThreatIPs > 0 {
		return "action", "需处理", "🔴", 0xF43F5E
	}
	if stats.AllowedUntrusted > 0 || stats.CampaignUnbanned > 0 {
		return "attention", "关注", "🟡", 0xF59E0B
	}
	return "normal", "正常", "🟢", 0x10B981
}

func formatDigestForDiscord(text string) string {
	lines := strings.Split(text, "\n")
	out := make([]string, 0, len(lines))
	for _, raw := range lines {
		t := strings.TrimSpace(raw)
		if strings.HasPrefix(t, "安全等级：") || strings.HasPrefix(t, "安全等级:") {
			// Already reflected clearly in the Embed title & color bar.
			continue
		}
		if strings.HasPrefix(t, "核心结论：") || strings.HasPrefix(t, "核心结论:") {
			val := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(t, "核心结论："), "核心结论:"))
			out = append(out, "**核心结论**："+val)
			continue
		}
		if strings.HasPrefix(t, "【") && strings.HasSuffix(t, "】") {
			out = append(out, "**"+t+"**")
			continue
		}
		out = append(out, raw)
	}
	res := strings.TrimSpace(strings.Join(out, "\n"))
	if r := []rune(res); len(r) > 3900 {
		res = string(r[:3900]) + "…"
	}
	return res
}

func (e *Engine) saveLastDigest(rep DigestReport) {
	b, err := json.Marshal(rep)
	if err != nil {
		return
	}
	e.putSetting("ai_digest_last_report", string(b))
}

func (e *Engine) loadLastDigest() *DigestReport {
	e.dbMu.Lock()
	var raw string
	err := e.db.QueryRow(`SELECT value FROM settings WHERE key = 'ai_digest_last_report'`).Scan(&raw)
	e.dbMu.Unlock()
	if err != nil || strings.TrimSpace(raw) == "" {
		return nil
	}
	var rep DigestReport
	if json.Unmarshal([]byte(raw), &rep) != nil || rep.Text == "" {
		return nil
	}
	return &rep
}

func (e *Engine) runDigest(ctx context.Context) (DigestReport, error) {
	now := time.Now()
	promptData, stats := e.digestStats(now)
	text, err := aiComplete(ctx, e.getAIConfig(), aiDigestPrompt, promptData, 2000)
	if err != nil {
		return DigestReport{}, err
	}
	text = normalizeDigestText(text)
	level, _, _, _ := parseDigestLevel(text, stats)
	return DigestReport{
		Text:        text,
		Level:       level,
		Stats:       stats,
		GeneratedAt: now.Unix(),
	}, nil
}

func (e *Engine) sendDigest(rep DigestReport) error {
	d := e.getDiscordConfig()
	if !d.Enabled || d.WebhookURL == "" {
		return errors.New("Discord 推送未启用")
	}
	_, label, emoji, color := parseDigestLevel(rep.Text, rep.Stats)
	st := rep.Stats

	untrustedVal := "0"
	if st.AllowedUntrusted > 0 {
		untrustedVal = fmt.Sprintf("%d IP · %s 次", st.AllowedUntrusted, fmtInt(st.AllowedUntrustedN))
	}
	blockedVal := fmt.Sprintf("%s 次 · %d IP", fmtInt(st.BlockedHits), st.BlockedIPs)
	campVal := "0 组"
	if st.CampaignCount > 0 {
		if st.CampaignUnbanned > 0 {
			campVal = fmt.Sprintf("%d 组（%d 组待封 · %d IP）", st.CampaignCount, st.CampaignUnbanned, st.CampaignUnbannedIPs)
		} else {
			campVal = fmt.Sprintf("%d 组（已全封禁）", st.CampaignCount)
		}
	}
	outboundThreatVal := "0"
	if st.OutboundThreatIPs > 0 {
		outboundThreatVal = fmt.Sprintf("⚠️ %d IP", st.OutboundThreatIPs)
	}
	banVal := fmt.Sprintf("生效 %d · 新增 %d", st.ActiveBans, st.NewBans)

	fields := []discordField{
		{Name: "统计周期", Value: st.WindowStart + " ~ " + st.WindowEnd, Inline: true},
		{Name: "非白名单放行", Value: untrustedVal, Inline: true},
		{Name: "有效扫描拦截", Value: blockedVal, Inline: true},
		{Name: "分布式扫描", Value: campVal, Inline: true},
		{Name: "出站威胁命中", Value: outboundThreatVal, Inline: true},
		{Name: "防火墙黑名单", Value: banVal, Inline: true},
	}

	ts := rep.GeneratedAt
	if ts == 0 {
		ts = time.Now().Unix()
	}
	title := fmt.Sprintf("%s 每日网络安全摘要 · %s（%s）", emoji, time.Unix(ts, 0).In(routerLoc).Format("01-02"), label)
	return sendDiscordEmbed(d.WebhookURL, title, formatDigestForDiscord(rep.Text), color, fields)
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
		rep, err := e.runDigest(ctx)
		cancel()
		if err == nil {
			if sendErr := e.sendDigest(rep); sendErr != nil {
				rep.SendError = sendErr.Error()
				err = sendErr
			} else {
				rep.Sent = true
			}
			e.saveLastDigest(rep)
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
	if r.Method == http.MethodGet {
		writeJSON(w, 200, map[string]any{"report": e.loadLastDigest()})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, 405, map[string]string{"detail": "GET or POST only"})
		return
	}
	var body struct {
		Send     *bool `json:"send"`
		SendLast bool  `json:"send_last"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	shouldSend := true
	if body.Send != nil {
		shouldSend = *body.Send
	}

	if body.SendLast {
		last := e.loadLastDigest()
		if last == nil {
			writeJSON(w, 404, map[string]string{"detail": "尚未生成过每日摘要"})
			return
		}
		if err := e.sendDigest(*last); err != nil {
			last.Sent = false
			last.SendError = err.Error()
		} else {
			last.Sent = true
			last.SendError = ""
		}
		e.saveLastDigest(*last)
		writeJSON(w, 200, last)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 180*time.Second)
	defer cancel()
	rep, err := e.runDigest(ctx)
	if err != nil {
		writeJSON(w, 502, map[string]string{"detail": "生成摘要失败: " + err.Error()})
		return
	}
	if shouldSend {
		if err := e.sendDigest(rep); err != nil {
			rep.SendError = err.Error()
		} else {
			rep.Sent = true
		}
	}
	e.saveLastDigest(rep)
	writeJSON(w, 200, rep)
}
