package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"time"
)

type DiscordConfig struct {
	Enabled              bool   `json:"discord_enabled"`
	WebhookURL           string `json:"-"` // decrypted; never sent to the browser
	WebhookSet           bool   `json:"discord_webhook_set"`
	WebhookHint          string `json:"discord_webhook_hint"`
	NotifyWatched        bool   `json:"discord_notify_watched"`
	NotifyBan            bool   `json:"discord_notify_ban"`
	NotifyInboundAllowed bool   `json:"discord_notify_inbound_allowed"`
}

func (e *Engine) initNotifySchema() {
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	defaults := map[string]string{
		"discord_enabled":                "0",
		"discord_webhook_url":            "",
		"discord_notify_watched":         "1",
		"discord_notify_ban":             "1",
		"discord_notify_inbound_allowed": "0",
	}
	for k, v := range defaults {
		_, _ = e.db.Exec(`INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)`, k, v)
	}

	// One-time: encrypt a webhook saved in plaintext by older versions, then rebuild the DB file and
	// truncate the WAL so no copy of the plaintext is left in free space.
	var stored string
	if e.db.QueryRow(`SELECT value FROM settings WHERE key = 'discord_webhook_url'`).Scan(&stored) != nil ||
		stored == "" || strings.HasPrefix(stored, secretPrefix) {
		return
	}
	sealed, err := sealSecret(stored)
	if err != nil {
		log.Printf("[secret] cannot encrypt stored webhook, leaving it as is: %v", err)
		return
	}
	if _, err := e.db.Exec(`UPDATE settings SET value = ? WHERE key = 'discord_webhook_url'`, sealed); err != nil {
		log.Printf("[secret] saving encrypted webhook failed: %v", err)
		return
	}
	if _, err := e.db.Exec(`VACUUM`); err != nil {
		log.Printf("[secret] vacuum after webhook encryption failed: %v", err)
	}
	_, _ = e.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	log.Printf("[secret] Discord webhook is now stored encrypted (key %s)", secretKeyPath)
}

func (e *Engine) getDiscordConfig() DiscordConfig {
	getStr := func(k, def string) string {
		var s string
		if e.db.QueryRow(`SELECT value FROM settings WHERE key = ?`, k).Scan(&s) == nil {
			return s
		}
		return def
	}
	e.dbMu.Lock()
	c := DiscordConfig{
		Enabled:              getStr("discord_enabled", "0") == "1",
		NotifyWatched:        getStr("discord_notify_watched", "1") == "1",
		NotifyBan:            getStr("discord_notify_ban", "1") == "1",
		NotifyInboundAllowed: getStr("discord_notify_inbound_allowed", "0") == "1",
	}
	stored := getStr("discord_webhook_url", "")
	e.dbMu.Unlock()
	if stored == "" {
		return c
	}
	plain, err := openSecret(stored)
	if err != nil {
		log.Printf("[secret] %v", err)
		c.WebhookHint = "无法解密，请重新填写"
		return c
	}
	c.WebhookURL, c.WebhookSet, c.WebhookHint = plain, true, webhookHint(plain)
	return c
}

func (e *Engine) setWebhook(plain string) error {
	sealed, err := sealSecret(strings.TrimSpace(plain))
	if err != nil {
		return err
	}
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	_, err = e.db.Exec(`INSERT INTO settings(key, value) VALUES ('discord_webhook_url', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, sealed)
	return err
}

func (e *Engine) setDiscordConfig(c DiscordConfig) {
	b2s := func(b bool) string {
		if b {
			return "1"
		}
		return "0"
	}
	vals := map[string]string{
		"discord_enabled":                b2s(c.Enabled),
		"discord_notify_watched":         b2s(c.NotifyWatched),
		"discord_notify_ban":             b2s(c.NotifyBan),
		"discord_notify_inbound_allowed": b2s(c.NotifyInboundAllowed),
	}
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	for k, v := range vals {
		_, _ = e.db.Exec(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, k, v)
	}
}

type discordField struct {
	Name   string `json:"name"`
	Value  string `json:"value"`
	Inline bool   `json:"inline"`
}

func sendDiscordEmbed(webhookURL, title, description string, color int, fields []discordField) error {
	url := strings.TrimSpace(webhookURL)
	if url == "" {
		return fmt.Errorf("未配置 Discord Webhook URL")
	}
	if !strings.HasPrefix(url, "https://discord.com/api/webhooks/") &&
		!strings.HasPrefix(url, "https://discordapp.com/api/webhooks/") &&
		!strings.HasPrefix(url, "https://canary.discord.com/api/webhooks/") &&
		!strings.HasPrefix(url, "https://ptb.discord.com/api/webhooks/") &&
		!strings.HasPrefix(url, "https://") {
		return fmt.Errorf("Webhook URL 必须以 https:// 开头")
	}
	payload := map[string]any{
		"username": "WAN Tracker",
		"embeds": []map[string]any{
			{
				"title":       title,
				"description": description,
				"color":       color,
				"fields":      fields,
				"timestamp":   time.Now().UTC().Format(time.RFC3339),
				"footer": map[string]string{
					"text": "ImmortalWrt WAN Tracker",
				},
			},
		},
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	client := &http.Client{Timeout: 10 * time.Second}
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return stripURL(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return stripURL(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		respBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("Discord 返回 HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBytes)))
	}
	return nil
}

type discordNotification struct {
	kind, ip, title, desc string
	color                 int
	fields                []discordField
}

func (e *Engine) notifyDiscordAsync(kind, ip, title, desc string, color int, fields []discordField) {
	go e.dispatchDiscord([]discordNotification{{kind, ip, title, desc, color, fields}})
}

// Run off the caller's goroutine: even reading disabled settings takes dbMu.
// A committed NFLOG batch only needs one settings lookup.
func (e *Engine) dispatchDiscord(batch []discordNotification) {
	cfg := e.getDiscordConfig()
	if !cfg.Enabled || cfg.WebhookURL == "" {
		return
	}
	for _, n := range batch {
		if (n.kind == "watched" && !cfg.NotifyWatched) ||
			(n.kind == "ban" && !cfg.NotifyBan) ||
			(n.kind == "inbound_allowed" && !cfg.NotifyInboundAllowed) {
			continue
		}

		// Rate-limit identical Discord notifications per (kind, ip) to once per 60s.
		key := n.kind + "|" + n.ip
		now := time.Now().Unix()
		e.notifyMu.Lock()
		if last, ok := e.notifyCooldown[key]; ok && now-last < 60 {
			e.notifyMu.Unlock()
			continue
		}
		e.notifyCooldown[key] = now
		e.notifyMu.Unlock()

		go func() {
			if err := sendDiscordEmbed(cfg.WebhookURL, n.title, n.desc, n.color, n.fields); err != nil {
				log.Printf("[discord] webhook push failed (%s %s): %v", n.kind, n.ip, err)
			}
		}()
	}
}

func (e *Engine) handleNotify(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		// discord_webhook_url is only sent when the user typed a new one; empty keeps the saved webhook.
		var body struct {
			DiscordConfig
			NewURL string `json:"discord_webhook_url"`
			Clear  bool   `json:"discord_webhook_clear"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, 400, map[string]string{"detail": "无效的 JSON"})
			return
		}
		newURL := strings.TrimSpace(body.NewURL)
		if newURL != "" && !strings.HasPrefix(newURL, "https://") {
			writeJSON(w, 400, map[string]string{"detail": "Webhook URL 必须以 https:// 开头"})
			return
		}
		if newURL != "" || body.Clear {
			if err := e.setWebhook(newURL); err != nil {
				writeJSON(w, 500, map[string]string{"detail": "保存 Webhook 失败: " + err.Error()})
				return
			}
		}
		e.setDiscordConfig(body.DiscordConfig)
		writeJSON(w, 200, map[string]any{"ok": true, "config": e.getDiscordConfig()})
		return
	}
	writeJSON(w, 200, e.getDiscordConfig())
}

func (e *Engine) handleNotifyTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, 405, map[string]string{"detail": "Method not allowed"})
		return
	}
	var body struct {
		WebhookURL string `json:"discord_webhook_url"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	url := strings.TrimSpace(body.WebhookURL)
	if url == "" {
		url = e.getDiscordConfig().WebhookURL
	}
	e.stateMu.RLock()
	wanV4 := e.wanMeta.WanIPv4
	iface := e.wanMeta.Iface
	e.stateMu.RUnlock()

	fields := []discordField{
		{Name: "WAN 接口", Value: iface, Inline: true},
		{Name: "公网 IPv4", Value: wanV4, Inline: true},
		{Name: "测试时间", Value: time.Now().Format("2006-01-02 15:04:05"), Inline: true},
	}
	if err := sendDiscordEmbed(url, "✅ WAN Tracker 告警推送测试成功", "Discord Webhook 已连通，后续重点追踪 IP、防火墙拉黑及 Dropbear 防爆破告警将实时推送至此频道。", 0x10B981, fields); err != nil {
		writeJSON(w, 400, map[string]string{"detail": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}
