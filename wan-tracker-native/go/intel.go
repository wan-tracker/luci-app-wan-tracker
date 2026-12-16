package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// ==================== Threat intel: public IP blocklists ====================
// Downloaded by the router itself, cached under <data>/intel, matched in memory.

type intelSource struct {
	Key    string
	Label  string
	URL    string
	Kind   string // netset, onionoo, or Spamhaus DROP (drop4/drop6 JSON Lines)
	MaxAge time.Duration
}

var intelSources = []intelSource{
	{"spamhaus_drop_v4", "Spamhaus DROP IPv4", "https://www.spamhaus.org/drop/drop_v4.json", "drop4", 24 * time.Hour},
	{"spamhaus_drop_v6", "Spamhaus DROP IPv6", "https://www.spamhaus.org/drop/drop_v6.json", "drop6", 24 * time.Hour},
	{"firehol_l1", "FireHOL L1 恶意网段", "https://iplists.firehol.org/files/firehol_level1.netset", "netset", 24 * time.Hour},
	{"firehol_l2", "FireHOL L2 近48小时攻击源", "https://iplists.firehol.org/files/firehol_level2.netset", "netset", 6 * time.Hour},
	{"tor", "Tor 节点", "https://onionoo.torproject.org/summary?type=relay&running=true", "onionoo", 12 * time.Hour},
}

type v4Range struct{ lo, hi uint32 }

type intelSet struct {
	v4    []v4Range
	v6    map[netip.Addr]struct{}
	v6p   []netip.Prefix
	count int
}

func newIntelSet() *intelSet { return &intelSet{v6: map[netip.Addr]struct{}{}} }

func (s *intelSet) add(p netip.Prefix) {
	p = p.Masked()
	s.count++
	if p.Addr().Is4() {
		b := p.Addr().As4()
		lo := binary.BigEndian.Uint32(b[:])
		s.v4 = append(s.v4, v4Range{lo, lo | (^uint32(0) >> uint(p.Bits()))})
	} else if p.Bits() == 128 {
		s.v6[p.Addr()] = struct{}{}
	} else {
		s.v6p = append(s.v6p, p)
	}
}

// finish sorts and merges overlapping IPv4 ranges so lookups are a binary search.
func (s *intelSet) finish() {
	sort.Slice(s.v4, func(i, j int) bool { return s.v4[i].lo < s.v4[j].lo })
	out := s.v4[:0]
	for _, r := range s.v4 {
		if n := len(out); n > 0 && (out[n-1].hi == ^uint32(0) || r.lo <= out[n-1].hi+1) {
			if r.hi > out[n-1].hi {
				out[n-1].hi = r.hi
			}
			continue
		}
		out = append(out, r)
	}
	s.v4 = out
}

func (s *intelSet) contains(a netip.Addr) bool {
	if a.Is4() {
		b := a.As4()
		x := binary.BigEndian.Uint32(b[:])
		i := sort.Search(len(s.v4), func(i int) bool { return s.v4[i].lo > x }) - 1
		return i >= 0 && s.v4[i].hi >= x
	}
	if _, ok := s.v6[a]; ok {
		return true
	}
	for _, p := range s.v6p {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

func parseIntel(kind string, data []byte) (*intelSet, error) {
	s := newIntelSet()
	addStr := func(v string) {
		v = strings.Trim(strings.TrimSpace(v), "[]")
		if v == "" {
			return
		}
		if strings.Contains(v, "/") {
			if p, err := netip.ParsePrefix(v); err == nil {
				s.add(p)
			}
		} else if a, err := netip.ParseAddr(v); err == nil {
			a = a.Unmap()
			s.add(netip.PrefixFrom(a, a.BitLen()))
		}
	}
	switch kind {
	case "drop4", "drop6":
		// The final metadata record lets us reject truncated downloads before replacing the cache.
		sc := bufio.NewScanner(bytes.NewReader(data))
		complete := false
		for sc.Scan() {
			if len(bytes.TrimSpace(sc.Bytes())) == 0 {
				continue
			}
			var row struct {
				CIDR    string `json:"cidr"`
				Type    string `json:"type"`
				Records int    `json:"records"`
			}
			if complete || json.Unmarshal(sc.Bytes(), &row) != nil {
				return nil, fmt.Errorf("Spamhaus DROP 数据格式错误")
			}
			if row.Type == "metadata" {
				if row.Records != s.count {
					return nil, fmt.Errorf("Spamhaus DROP 记录数不匹配")
				}
				complete = true
				continue
			}
			p, err := netip.ParsePrefix(row.CIDR)
			if err != nil || p.Bits() == 0 || p.Addr().Is4() != (kind == "drop4") || p.Addr().Is4In6() {
				return nil, fmt.Errorf("Spamhaus DROP 网段无效")
			}
			s.add(p)
		}
		if err := sc.Err(); err != nil {
			return nil, err
		}
		if !complete {
			return nil, fmt.Errorf("Spamhaus DROP 缺少元数据")
		}
	case "onionoo":
		var doc struct {
			Relays []struct {
				A []string `json:"a"`
			} `json:"relays"`
		}
		if err := json.Unmarshal(data, &doc); err != nil {
			return nil, err
		}
		for _, r := range doc.Relays {
			for _, a := range r.A {
				addStr(a)
			}
		}
	default:
		sc := bufio.NewScanner(bytes.NewReader(data))
		for sc.Scan() {
			line := sc.Text()
			if i := strings.IndexByte(line, '#'); i >= 0 {
				line = line[:i]
			}
			addStr(line)
		}
	}
	if s.count == 0 {
		return nil, fmt.Errorf("列表为空")
	}
	s.finish()
	return s, nil
}

type intelStatus struct {
	Key     string  `json:"key"`
	Label   string  `json:"label"`
	Count   int     `json:"count"`
	Updated float64 `json:"updated"`
	Error   string  `json:"error,omitempty"`
}

type intelState struct {
	dir     string
	mu      sync.RWMutex
	enabled bool
	sets    map[string]*intelSet
	status  map[string]*intelStatus
	kick    chan bool // true = force re-download
}

func newIntelState(dataDir string, enabled bool) *intelState {
	st := &intelState{
		dir:     filepath.Join(dataDir, "intel"),
		enabled: enabled,
		sets:    map[string]*intelSet{},
		status:  map[string]*intelStatus{},
		kick:    make(chan bool, 1),
	}
	_ = os.MkdirAll(st.dir, 0755)
	for _, src := range intelSources {
		ss := &intelStatus{Key: src.Key, Label: src.Label}
		st.status[src.Key] = ss
		path := filepath.Join(st.dir, src.Key+".txt")
		if data, err := os.ReadFile(path); err == nil {
			if set, err := parseIntel(src.Kind, data); err == nil {
				st.sets[src.Key] = set
				ss.Count = set.count
				if fi, err := os.Stat(path); err == nil {
					ss.Updated = float64(fi.ModTime().Unix())
				}
			}
		}
	}
	return st
}

func (st *intelState) setEnabled(on bool) {
	st.mu.Lock()
	st.enabled = on
	st.mu.Unlock()
	if on {
		st.refreshNow(false)
	}
}

func (st *intelState) isEnabled() bool {
	st.mu.RLock()
	defer st.mu.RUnlock()
	return st.enabled
}

func (st *intelState) refreshNow(force bool) {
	select {
	case st.kick <- force:
	default:
	}
}

func (st *intelState) snapshot() []intelStatus {
	st.mu.RLock()
	defer st.mu.RUnlock()
	out := make([]intelStatus, 0, len(intelSources))
	for _, src := range intelSources {
		out = append(out, *st.status[src.Key])
	}
	return out
}

// lookup returns the keys of every list containing ip (nil when disabled / not listed).
func (st *intelState) lookup(ip string) []string {
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return nil
	}
	a = a.Unmap()
	if a.IsPrivate() || a.IsLoopback() || a.IsMulticast() || a.IsLinkLocalUnicast() || a.IsUnspecified() ||
		(a.Is4() && (cgnatPrefix.Contains(a) || fakeIPPrefix.Contains(a))) {
		return nil // FireHOL L1 contains bogons; never flag our own/private space
	}
	st.mu.RLock()
	defer st.mu.RUnlock()
	if !st.enabled {
		return nil
	}
	var hits []string
	for _, src := range intelSources {
		if set := st.sets[src.Key]; set != nil && set.contains(a) {
			hits = append(hits, src.Key)
		}
	}
	return hits
}

func (st *intelState) download(src intelSource) error {
	client := &http.Client{Timeout: 90 * time.Second}
	req, _ := http.NewRequest(http.MethodGet, src.URL, nil)
	req.Header.Set("User-Agent", "wan-tracker")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return err
	}
	set, err := parseIntel(src.Kind, data)
	if err != nil {
		return err
	}
	path := filepath.Join(st.dir, src.Key+".txt")
	if err := os.WriteFile(path+".tmp", data, 0644); err == nil {
		_ = os.Rename(path+".tmp", path)
	}
	st.mu.Lock()
	st.sets[src.Key] = set
	ss := st.status[src.Key]
	ss.Count, ss.Updated, ss.Error = set.count, float64(time.Now().Unix()), ""
	st.mu.Unlock()
	return nil
}

func (src intelSource) due(age, sinceAttempt time.Duration, force bool) bool {
	// Respect Spamhaus download limits even for manual refreshes and failed requests.
	if src.Kind == "drop4" || src.Kind == "drop6" {
		return age >= src.MaxAge && sinceAttempt >= time.Hour
	}
	return force || age >= src.MaxAge
}

func (st *intelState) loop(stop <-chan struct{}) {
	lastAttempt := make(map[string]time.Time)
	t := time.NewTicker(30 * time.Minute)
	defer t.Stop()
	force := false
	for {
		if st.isEnabled() {
			for _, src := range intelSources {
				st.mu.RLock()
				age := time.Since(time.Unix(int64(st.status[src.Key].Updated), 0))
				st.mu.RUnlock()
				if !src.due(age, time.Since(lastAttempt[src.Key]), force) {
					continue
				}
				lastAttempt[src.Key] = time.Now()
				if err := st.download(src); err != nil {
					log.Printf("intel %s: %v", src.Key, err)
					st.mu.Lock()
					st.status[src.Key].Error = err.Error()
					st.mu.Unlock()
				}
			}
		}
		select {
		case <-stop:
			return
		case <-t.C:
			force = false
		case force = <-st.kick:
		}
	}
}

// ==================== Activity tracker ====================
// Per-minute hit counters so every inbound row can say "N tries in 10 min / 24 h" and how many
// distinct ports the sender has probed, and outbound rows can flag a LAN device fanning out.

type minuteSeries struct {
	mins []int64
	cnts []int32
}

func (s *minuteSeries) add(m int64, n int) {
	if k := len(s.mins); k > 0 && s.mins[k-1] >= m {
		s.cnts[k-1] += int32(n)
		return
	}
	s.mins = append(s.mins, m)
	s.cnts = append(s.cnts, int32(n))
}

func (s *minuteSeries) since(m int64) int {
	t := 0
	for i := len(s.mins) - 1; i >= 0 && s.mins[i] >= m; i-- {
		t += int(s.cnts[i])
	}
	return t
}

func (s *minuteSeries) prune(cut int64) {
	i := 0
	for i < len(s.mins) && s.mins[i] < cut {
		i++
	}
	if i > 0 {
		s.mins = append(s.mins[:0], s.mins[i:]...)
		s.cnts = append(s.cnts[:0], s.cnts[i:]...)
	}
}

type portKey struct {
	proto string
	port  int
}

type outKey struct {
	local string
	proto string
	port  int
}

// Services a worm/compromised device would spray at many hosts.
var wormPorts = map[int]bool{22: true, 23: true, 139: true, 445: true, 1433: true, 2323: true, 2375: true, 3306: true,
	3389: true, 5432: true, 5555: true, 5900: true, 6379: true, 7547: true, 8291: true, 9200: true, 27017: true, 37215: true, 52869: true}

type peerKey struct {
	ip    string
	proto string
	port  int
}

type activityTracker struct {
	mu    sync.Mutex
	in    map[string]map[portKey]*minuteSeries // remote IP → target port → hits/minute (24 h)
	out   map[outKey]map[string]int64          // LAN device + service → remote IP → last minute (10 min)
	peers map[peerKey]int64                    // remote services we connected out to → last minute (24 h)
}

func newActivityTracker() *activityTracker {
	return &activityTracker{in: map[string]map[portKey]*minuteSeries{}, out: map[outKey]map[string]int64{}, peers: map[peerKey]int64{}}
}

func minuteOf(ts float64) int64 { return int64(ts) / 60 }

func (t *activityTracker) noteIn(ip, proto string, port int, ts float64, n int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	m := t.in[ip]
	if m == nil {
		m = map[portKey]*minuteSeries{}
		t.in[ip] = m
	}
	k := portKey{proto, port}
	s := m[k]
	if s == nil {
		s = &minuteSeries{}
		m[k] = s
	}
	s.add(minuteOf(ts), n)
}

func (t *activityTracker) noteOut(local, remote, proto string, port int, ts float64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.peers[peerKey{remote, proto, port}] = minuteOf(ts)
	if proto != "TCP" || !wormPorts[port] {
		return
	}
	k := outKey{local, proto, port}
	m := t.out[k]
	if m == nil {
		m = map[string]int64{}
		t.out[k] = m
	}
	m[remote] = minuteOf(ts)
}

// isReply: a blocked packet sent from a remote service port that we ourselves connected out to,
// aimed at one of our high (ephemeral) ports, is a straggler of that connection arriving after
// conntrack dropped it (e.g. the proxy closed it with RST) — not a probe of a new port.
func (t *activityTracker) isReply(remote, proto string, remotePort, localPort int) bool {
	if localPort < 1024 || remotePort == 0 {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	_, ok := t.peers[peerKey{remote, proto, remotePort}]
	return ok
}

// inbound: tries on this port in 10 min / 24 h, and distinct TCP ports the IP hit in 24 h.
func (t *activityTracker) inbound(ip, proto string, port int, now float64) (att10, att24, scanPorts int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	m := t.in[ip]
	if m == nil {
		return
	}
	nowM := minuteOf(now)
	if s := m[portKey{proto, port}]; s != nil {
		att10 = s.since(nowM - 9)
		att24 = s.since(nowM - 1439)
	}
	for k, s := range m {
		if k.proto == "TCP" && len(s.mins) > 0 {
			scanPorts++
		}
	}
	return
}

func (t *activityTracker) fanout(local, proto string, port int, now float64) int {
	if proto != "TCP" || !wormPorts[port] {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	cut := minuteOf(now) - 9
	n := 0
	for _, m := range t.out[outKey{local, proto, port}] {
		if m >= cut {
			n++
		}
	}
	return n
}

func (t *activityTracker) prune(now float64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	nowM := minuteOf(now)
	for ip, m := range t.in {
		for k, s := range m {
			s.prune(nowM - 1439)
			if len(s.mins) == 0 {
				delete(m, k)
			}
		}
		if len(m) == 0 {
			delete(t.in, ip)
		}
	}
	for k, last := range t.peers {
		if last < nowM-1439 {
			delete(t.peers, k)
		}
	}
	for k, m := range t.out {
		for ip, last := range m {
			if last < nowM-9 {
				delete(m, ip)
			}
		}
		if len(m) == 0 {
			delete(t.out, k)
		}
	}
}

// rebuildActivity seeds the tracker from the last 24 h of stored (merged) rows after a restart.
func (e *Engine) rebuildActivity() {
	now := float64(time.Now().Unix())
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	if rows, err := e.db.Query(`SELECT local_ip, remote_ip, proto, remote_port, last_ts FROM events
		WHERE direction = 'outbound' AND last_ts >= ? ORDER BY last_ts`, now-86400); err == nil {
		for rows.Next() {
			var lip, rip, proto string
			var port int
			var lt float64
			if rows.Scan(&lip, &rip, &proto, &port, &lt) == nil {
				e.act.noteOut(lip, rip, proto, port, lt)
			}
		}
		rows.Close()
	}
	if rows, err := e.db.Query(`SELECT direction, remote_ip, proto, local_port, remote_port, hits, last_ts FROM events
		WHERE direction IN ('inbound_blocked','inbound_allowed') AND ts >= ? ORDER BY last_ts`, now-86400); err == nil {
		for rows.Next() {
			var dir, ip, proto string
			var port, rport, hits int
			var lt float64
			if rows.Scan(&dir, &ip, &proto, &port, &rport, &hits, &lt) == nil {
				if dir == "inbound_blocked" && e.act.isReply(ip, proto, rport, port) {
					continue
				}
				e.act.noteIn(ip, proto, port, lt, hits)
			}
		}
		rows.Close()
	}
}

// ==================== Row annotation ====================

func (e *Engine) annotateEvent(ev *EventRow, now float64) {
	ev.Threats = e.intel.lookup(ev.RemoteIP)
	if ev.Direction == "outbound" {
		ev.Fanout = e.act.fanout(ev.LocalIP, ev.Proto, ev.RemotePort, now)
		return
	}
	if ev.Direction == "inbound_blocked" && e.act.isReply(ev.RemoteIP, ev.Proto, ev.RemotePort, ev.LocalPort) {
		ev.Reply = true
		return
	}
	ev.Att10m, ev.Att24h, ev.ScanPorts = e.act.inbound(ev.RemoteIP, ev.Proto, ev.LocalPort, now)
}

func (e *Engine) annotateConn(c *LiveConn, now float64) {
	c.Threats = e.intel.lookup(c.RemoteIP)
	if c.Direction == "outbound" {
		c.Fanout = e.act.fanout(c.LocalIP, c.Proto, c.RemotePort, now)
		return
	}
	c.Att10m, c.Att24h, c.ScanPorts = e.act.inbound(c.RemoteIP, c.Proto, c.LocalPort, now)
}
