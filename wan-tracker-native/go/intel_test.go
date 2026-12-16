package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"
)

func TestSpamhausDropDownloadAndCache(t *testing.T) {
	const v4 = `{"cidr":"203.0.113.0/24","sblid":"SBL123","rir":"example"}
{"cidr":"198.51.100.0/24"}
{"type":"metadata","records":2,"timestamp":1700000000,"copyright":"The Spamhaus Project"}`
	const v6 = `{"cidr":"2001:db8:abcd::/48"}
{"type":"metadata","records":1}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/drop4":
			io.WriteString(w, v4)
		case "/drop6":
			io.WriteString(w, v6)
		default:
			io.WriteString(w, `{"cidr":"192.0.2.0/24"}`) // no metadata: incomplete download
		}
	}))
	defer server.Close()
	dir := t.TempDir()
	st := newIntelState(dir, true)
	for _, src := range intelSources {
		if src.Kind != "drop4" && src.Kind != "drop6" {
			continue
		}
		src.URL = server.URL + "/" + src.Kind
		if err := st.download(src); err != nil {
			t.Fatal(err)
		}
		src.URL = server.URL + "/partial"
		if err := st.download(src); err == nil {
			t.Fatal("accepted truncated DROP list")
		}
	}
	for _, state := range []*intelState{st, newIntelState(dir, true)} {
		for ip, want := range map[string][]string{
			"203.0.113.255":       {"spamhaus_drop_v4"},
			"::ffff:198.51.100.1": {"spamhaus_drop_v4"},
			"2001:db8:abcd::1":    {"spamhaus_drop_v6"},
			"2001:db8:abce::1":    nil,
			"192.0.2.1":           nil,
		} {
			if got := state.lookup(ip); !slices.Equal(got, want) {
				t.Errorf("lookup(%s) = %v, want %v", ip, got, want)
			}
		}
		state.setEnabled(false)
		if got := state.lookup("203.0.113.1"); len(got) != 0 {
			t.Errorf("disabled intel returned %v", got)
		}
	}
}

func TestSpamhausDropValidation(t *testing.T) {
	for _, data := range []string{
		`{"cidr":"2001:db8::/32"}`,
		`{"cidr":"0.0.0.0/0"}`,
		`{"cidr":"invalid"}`,
		`{"cidr":"192.0.2.0/24"}` + "\n" + `{"cidr":"203.0.113.0/24"}`,
	} {
		if _, err := parseIntel("drop4", []byte(data+"\n"+`{"type":"metadata","records":1}`)); err == nil {
			t.Errorf("accepted invalid feed: %s", data)
		}
	}
}

func TestSpamhausDropRefreshInterval(t *testing.T) {
	for _, src := range intelSources {
		if src.Kind == "drop4" || src.Kind == "drop6" {
			if src.due(23*time.Hour, 23*time.Hour, true) || src.due(25*time.Hour, time.Minute, true) || !src.due(24*time.Hour, time.Hour, false) {
				t.Errorf("unexpected refresh interval for %s", src.Key)
			}
		} else if !src.due(0, 0, true) {
			t.Errorf("manual refresh disabled for %s", src.Key)
		}
	}
}
