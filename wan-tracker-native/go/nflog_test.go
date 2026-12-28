package main

import (
	"testing"
	"time"
)

func TestNflogNotifications(t *testing.T) {
	// Discord is disabled by default. Even checking that setting used to
	// deadlock ingest by taking dbMu again inside the transaction.
	for _, tc := range []struct {
		name, line, direction string
		watched               bool
	}{
		{"watched", `{"oob.prefix":"WAN_OUT_NEW","src_ip":"192.168.1.2","dest_ip":"8.8.8.8","dest_port":53,"ip.protocol":17}`, "outbound", true},
		{"inbound_allowed", `{"oob.prefix":"WAN_IN_ALLOW","src_ip":"8.8.8.8","dest_ip":"192.168.1.2","dest_port":443,"ip.protocol":6}`, "inbound_allowed", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e, err := NewEngine(Config{DataDir: t.TempDir()})
			if err != nil {
				t.Fatal(err)
			}
			defer e.Stop()
			if tc.watched {
				if _, err := e.db.Exec(`INSERT INTO ip_profiles(ip, first_seen, last_seen, is_watched) VALUES ('8.8.8.8', 1, 1, 1)`); err != nil {
					t.Fatal(err)
				}
			}
			done := make(chan struct{})
			go func() {
				e.processNflogLines([][]byte{[]byte(tc.line)}, 123)
				e.getDiscordConfig() // the next DB reader must also be able to proceed
				close(done)
			}()
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatal("NFLOG ingest or subsequent DB read deadlocked")
			}
			var dir, pos string
			var alerted bool
			err = e.db.QueryRow(`SELECT direction, (SELECT value FROM settings WHERE key='nflog_pos'),
				EXISTS(SELECT 1 FROM watch_alerts WHERE remote_ip='8.8.8.8') FROM events`).Scan(&dir, &pos, &alerted)
			if err != nil || dir != tc.direction || pos != "0:123" || alerted != tc.watched {
				t.Fatalf("direction=%q pos=%q alerted=%v err=%v", dir, pos, alerted, err)
			}
		})
	}
}

func TestNotifyDiscordAsyncWhileDBLocked(t *testing.T) {
	e, err := NewEngine(Config{DataDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer e.Stop()
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	done := make(chan struct{})
	go func() {
		e.notifyDiscordAsync("ban", "8.8.8.8", "test", "", 0, nil)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("notifyDiscordAsync waited for dbMu")
	}
}
