package main

import (
	"strings"
	"testing"
)

func TestFmtInt(t *testing.T) {
	cases := map[int]string{
		0:       "0",
		42:      "42",
		999:     "999",
		1000:    "1,000",
		1889:    "1,889",
		1234567: "1,234,567",
	}
	for in, want := range cases {
		if got := fmtInt(in); got != want {
			t.Errorf("fmtInt(%d) = %q, want %q", in, got, want)
		}
	}
}

func TestNormalizeAndParseDigest(t *testing.T) {
	raw := "```text\n安全等级：关注\n核心结论：过去 24 小时出现 2 个非白名单入站放行。\n\n\n**【入站放行审计】**\n- 非白名单：198.51.100.1 → TCP 5580 ×2｜未拉黑\n```"
	norm := normalizeDigestText(raw)
	if strings.Contains(norm, "```") || strings.Contains(norm, "**【") {
		t.Fatalf("normalizeDigestText did not clean wrappers: %q", norm)
	}
	level, label, _, color := parseDigestLevel(norm, DigestStats{})
	if level != "attention" || label != "关注" || color != 0xF59E0B {
		t.Fatalf("parseDigestLevel = (%s, %s, %x), want attention", level, label, color)
	}
	dc := formatDigestForDiscord(norm)
	if strings.Contains(dc, "安全等级：") {
		t.Fatalf("formatDigestForDiscord should omit redundant 安全等级 line: %q", dc)
	}
	if !strings.Contains(dc, "**核心结论**：") || !strings.Contains(dc, "**【入站放行审计】**") {
		t.Fatalf("formatDigestForDiscord missing bold markers: %q", dc)
	}
}

func TestParseDigestLevelFallback(t *testing.T) {
	lvl, _, _, _ := parseDigestLevel("无明确等级行", DigestStats{OutboundThreatIPs: 1})
	if lvl != "action" {
		t.Fatalf("want action, got %s", lvl)
	}
	lvl, _, _, _ = parseDigestLevel("无明确等级行", DigestStats{AllowedUntrusted: 2})
	if lvl != "attention" {
		t.Fatalf("want attention, got %s", lvl)
	}
	lvl, _, _, _ = parseDigestLevel("无明确等级行", DigestStats{})
	if lvl != "normal" {
		t.Fatalf("want normal, got %s", lvl)
	}
}
