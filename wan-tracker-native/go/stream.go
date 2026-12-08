package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

type sseClient struct {
	ch        chan []byte
	wantConns bool // only clients looking at the live-connection table get the (larger) conns frame
}

type sseHub struct {
	mu      sync.RWMutex
	clients map[*sseClient]struct{}
}

func newSSEHub() *sseHub {
	return &sseHub{clients: make(map[*sseClient]struct{})}
}

func (h *sseHub) subscribe(wantConns bool) *sseClient {
	c := &sseClient{ch: make(chan []byte, 64), wantConns: wantConns}
	h.mu.Lock()
	h.clients[c] = struct{}{}
	h.mu.Unlock()
	return c
}

func (h *sseHub) unsubscribe(c *sseClient) {
	h.mu.Lock()
	if _, ok := h.clients[c]; ok {
		delete(h.clients, c)
		close(c.ch)
	}
	h.mu.Unlock()
}

func (h *sseHub) counts() (all, conns int) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients {
		all++
		if c.wantConns {
			conns++
		}
	}
	return
}

func (h *sseHub) send(eventName string, payload any, connsOnly bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	if len(h.clients) == 0 {
		return
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return
	}
	frame := []byte(fmt.Sprintf("event: %s\ndata: %s\n\n", eventName, b))
	for c := range h.clients {
		if connsOnly && !c.wantConns {
			continue
		}
		select {
		case c.ch <- frame:
		default:
			// Slow consumer: drop the frame rather than blocking ingest
		}
	}
}

func (h *sseHub) broadcast(eventName string, payload any) { h.send(eventName, payload, false) }

func (e *Engine) throughputTickLoop() {
	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()
	tick := 0
	for {
		select {
		case <-e.stopCh:
			return
		case <-ticker.C:
			e.refreshThroughputOnly()
			tick++
			if tick%60 == 0 {
				e.refreshEventStats(false)
			}
			nAll, nConns := e.sse.counts()
			if nAll == 0 {
				continue
			}

			e.stateMu.RLock()
			wan := e.wanMeta
			activeConns := e.liveTotal
			activeIn := e.liveInbound
			activeCountries := append([]string(nil), e.activeCountries...)
			activeSpeeds := make(map[string]CountrySpeed, len(e.activeCountrySpeeds))
			for k, v := range e.activeCountrySpeeds {
				activeSpeeds[k] = v
			}
			bannedCount := len(e.bannedSet)
			var topConns []LiveConn
			if nConns > 0 {
				n := min(len(e.liveConns), 200)
				topConns = append([]LiveConn(nil), e.liveConns[:n]...)
			}
			e.stateMu.RUnlock()
			if activeCountries == nil {
				activeCountries = []string{}
			}

			totalEvents, todayCounts := e.eventStats()
			var totalIPs, watchedIPs, unreadAlerts int
			e.dbMu.Lock()
			_ = e.db.QueryRow(`SELECT COUNT(*) FROM ip_profiles`).Scan(&totalIPs)
			_ = e.db.QueryRow(`SELECT COUNT(*) FROM ip_profiles WHERE is_watched = 1`).Scan(&watchedIPs)
			_ = e.db.QueryRow(`SELECT COUNT(*) FROM watch_alerts WHERE acknowledged = 0`).Scan(&unreadAlerts)
			e.dbMu.Unlock()

			e.sse.broadcast("tick", map[string]any{
				"wan":                   wan,
				"point":                 ThroughputPoint{TS: wan.Timestamp, RxBps: wan.RxBps, TxBps: wan.TxBps},
				"active_connections":    activeConns,
				"active_inbound":        activeIn,
				"active_outbound":       activeConns - activeIn,
				"active_countries":      activeCountries,
				"active_country_speeds": activeSpeeds,
				"banned_count":          bannedCount,
				"total_ips":             totalIPs,
				"watched_ips":           watchedIPs,
				"unread_alerts":         unreadAlerts,
				"total_events":          totalEvents,
				"today_counts":          todayCounts,
			})

			if nConns > 0 {
				e.sse.send("conns", e.enrichLiveConns(topConns), true)
			}
		}
	}
}

// enrichLiveConns attaches GeoIP + profile (alias/watch/category) + ban state to conntrack rows.
func (e *Engine) enrichLiveConns(conns []LiveConn) []LiveConn {
	type miniProf struct {
		cc, cname, org, cat, alias string
		asn                        int
		watched                    bool
	}
	profs := make(map[string]miniProf)
	if len(conns) > 0 {
		seen := make(map[string]struct{})
		var args []any
		var ph []string
		for _, c := range conns {
			if _, ok := seen[c.RemoteIP]; !ok {
				seen[c.RemoteIP] = struct{}{}
				args = append(args, c.RemoteIP)
				ph = append(ph, "?")
			}
		}
		e.dbMu.Lock()
		rows, err := e.db.Query(fmt.Sprintf(`SELECT ip, country_code, country_name, asn, asn_org, category, alias, is_watched FROM ip_profiles WHERE ip IN (%s)`, strings.Join(ph, ",")), args...)
		if err == nil {
			for rows.Next() {
				var ip, cc, cname, org, cat, alias string
				var asn, wt int
				if rows.Scan(&ip, &cc, &cname, &asn, &org, &cat, &alias, &wt) == nil {
					profs[ip] = miniProf{cc, cname, org, cat, alias, asn, wt != 0}
				}
			}
			rows.Close()
		}
		e.dbMu.Unlock()
	}
	now := float64(time.Now().Unix())
	out := make([]LiveConn, 0, len(conns))
	for _, c := range conns {
		if p, ok := profs[c.RemoteIP]; ok {
			c.CountryCode, c.CountryName, c.ASN, c.ASNOrg = p.cc, p.cname, p.asn, p.org
			c.Category, c.Alias, c.IsWatched = p.cat, p.alias, p.watched
		} else {
			g := e.geo.Lookup(c.RemoteIP)
			c.CountryCode, c.CountryName, c.ASN, c.ASNOrg = g.CountryCode, g.CountryName, g.ASN, g.ASNOrg
			c.Category = "uncategorized"
		}
		c.Tags = []string{}
		c.IsBanned = e.isIPBanned(c.RemoteIP)
		e.annotateConn(&c, now)
		out = append(out, c)
	}
	return out
}

func (e *Engine) refreshThroughputOnly() {
	now := float64(time.Now().UnixNano()) / 1e9
	ifaceName := e.cfg.WanIface
	rxB := readSysInt64(fmt.Sprintf("/sys/class/net/%s/statistics/rx_bytes", ifaceName))
	txB := readSysInt64(fmt.Sprintf("/sys/class/net/%s/statistics/tx_bytes", ifaceName))

	var rxBps, txBps float64
	if e.hasPrevMeta {
		dt := now - e.prevMetaTS
		if dt > 0.2 && rxB >= e.prevMetaRx && txB >= e.prevMetaTx {
			rxBps = float64(rxB-e.prevMetaRx) / dt
			txBps = float64(txB-e.prevMetaTx) / dt
		}
	}
	e.prevMetaTS, e.prevMetaRx, e.prevMetaTx, e.hasPrevMeta = now, rxB, txB, true

	e.stateMu.Lock()
	e.wanMeta.RxBytes = rxB
	e.wanMeta.TxBytes = txB
	e.wanMeta.RxBps = float64(int64(rxBps*10)) / 10
	e.wanMeta.TxBps = float64(int64(txBps*10)) / 10
	e.wanMeta.Timestamp = now
	e.throughputHist = append(e.throughputHist, ThroughputPoint{TS: now, RxBps: e.wanMeta.RxBps, TxBps: e.wanMeta.TxBps})
	if len(e.throughputHist) > 90 {
		e.throughputHist = e.throughputHist[len(e.throughputHist)-90:]
	}
	e.stateMu.Unlock()
}

func (e *Engine) handleStream(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "Streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	client := e.sse.subscribe(r.URL.Query().Get("conns") == "1")
	defer e.sse.unsubscribe(client)

	// Tell EventSource to retry quickly after a router/service restart
	_, _ = w.Write([]byte("retry: 2000\n: connected\n\n"))
	flusher.Flush()

	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case <-e.stopCh:
			return
		case msg, ok := <-client.ch:
			if !ok {
				return
			}
			if _, err := w.Write(msg); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}
