package main

import (
	"bufio"
	"bytes"
	"database/sql"
	"embed"
	"encoding/csv"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"math"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/oschwald/maxminddb-golang"
	_ "modernc.org/sqlite"
)

//go:embed static/*
var embeddedStatic embed.FS

var protoMap = map[int]string{
	1:   "ICMP",
	2:   "IGMP",
	6:   "TCP",
	17:  "UDP",
	41:  "IPv6",
	47:  "GRE",
	50:  "ESP",
	58:  "ICMPv6",
	132: "SCTP",
}

var countryZH = map[string]string{
	"CN": "中国", "HK": "中国香港", "TW": "中国台湾", "MO": "中国澳门",
	"US": "美国", "JP": "日本", "SG": "新加坡", "KR": "韩国",
	"DE": "德国", "GB": "英国", "FR": "法国", "NL": "荷兰",
	"RU": "俄罗斯", "CA": "加拿大", "AU": "澳大利亚", "IN": "印度",
	"BR": "巴西", "VN": "越南", "TH": "泰国", "MY": "马来西亚",
	"ID": "印度尼西亚", "PH": "菲律宾", "IT": "意大利", "ES": "西班牙",
	"SE": "瑞典", "CH": "瑞士", "PL": "波兰", "UA": "乌克兰",
	"TR": "土耳其", "FI": "芬兰", "NO": "挪威", "IE": "爱尔兰",
	"CZ": "捷克", "AT": "奥地利", "BE": "比利时", "DK": "丹麦",
	"RO": "罗马尼亚", "BG": "保加利亚", "MX": "墨西哥", "AR": "阿根廷",
	"ZA": "南非", "AE": "阿联酋", "IL": "以色列", "IR": "伊朗",
	"PK": "巴基斯坦", "BD": "孟加拉国", "NZ": "新西兰", "PT": "葡萄牙",
	"GR": "希腊", "HU": "匈牙利", "SK": "斯洛伐克", "LT": "立陶宛",
	"LV": "拉脱维亚", "EE": "爱沙尼亚", "SC": "塞舌尔", "LU": "卢森堡",
	"KZ": "哈萨克斯坦", "CO": "哥伦比亚", "CL": "智利", "PE": "秘鲁",
	"EG": "埃及", "NG": "尼日利亚", "KE": "肯尼亚", "SA": "沙特阿拉伯",
	"IS": "冰岛", "MD": "摩尔多瓦", "RS": "塞尔维亚", "HR": "克罗地亚",
	"SI": "斯洛文尼亚", "CY": "塞浦路斯", "PA": "巴拿马", "BZ": "伯利兹",
	"VG": "英属维尔京群岛",
}

// version is stamped at build time by build.sh (-ldflags "-X main.version=<ver>").
var version = "dev"

// hostNames are user-defined LAN device names (UCI "list host 'IP=name'"), taking precedence over DHCP names.
var hostNames = map[string]string{}

var (
	cgnatPrefix  = netip.MustParsePrefix("100.64.0.0/10")
	fakeIPPrefix = netip.MustParsePrefix("198.18.0.0/15")
)

type Config struct {
	Listen        string
	DataDir       string
	WanIface      string
	NflogPath     string
	CountryDB     string
	ASNDB         string
	RetentionDays int
}

type GeoResult struct {
	CountryCode string
	CountryName string
	ASN         int
	ASNOrg      string
}

type GeoResolver struct {
	mu            sync.RWMutex
	countryReader *maxminddb.Reader
	asnReader     *maxminddb.Reader
	cache         map[string]GeoResult
}

func NewGeoResolver(countryPath, asnPath string) *GeoResolver {
	g := &GeoResolver{cache: make(map[string]GeoResult, 4096)}
	for _, p := range []string{countryPath, "/etc/openclash/Country.mmdb"} {
		if p != "" {
			if r, err := maxminddb.Open(p); err == nil {
				g.countryReader = r
				log.Printf("[geoip] loaded Country DB: %s", p)
				break
			}
		}
	}
	if asnPath != "" {
		if r, err := maxminddb.Open(asnPath); err == nil {
			g.asnReader = r
			log.Printf("[geoip] loaded ASN DB: %s", asnPath)
		}
	}
	return g
}

func (g *GeoResolver) Lookup(ipStr string) GeoResult {
	g.mu.RLock()
	if v, ok := g.cache[ipStr]; ok {
		g.mu.RUnlock()
		return v
	}
	g.mu.RUnlock()

	res := GeoResult{CountryName: "未知"}
	ip := net.ParseIP(ipStr)
	if ip != nil {
		if g.countryReader != nil {
			var rec struct {
				Country struct {
					ISOCode string            `maxminddb:"iso_code"`
					Names   map[string]string `maxminddb:"names"`
				} `maxminddb:"country"`
				RegisteredCountry struct {
					ISOCode string            `maxminddb:"iso_code"`
					Names   map[string]string `maxminddb:"names"`
				} `maxminddb:"registered_country"`
			}
			if err := g.countryReader.Lookup(ip, &rec); err == nil {
				cc := rec.Country.ISOCode
				names := rec.Country.Names
				if cc == "" {
					cc = rec.RegisteredCountry.ISOCode
					names = rec.RegisteredCountry.Names
				}
				res.CountryCode = cc
				if zh, ok := countryZH[cc]; ok {
					res.CountryName = zh
				} else if n := names["zh-CN"]; n != "" {
					res.CountryName = n
				} else if n := names["en"]; n != "" {
					res.CountryName = n
				} else if cc != "" {
					res.CountryName = cc
				}
			}
		}
		if g.asnReader != nil {
			var rec struct {
				ASN uint   `maxminddb:"autonomous_system_number"`
				Org string `maxminddb:"autonomous_system_organization"`
			}
			if err := g.asnReader.Lookup(ip, &rec); err == nil {
				res.ASN = int(rec.ASN)
				res.ASNOrg = rec.Org
			}
		}
	}

	g.mu.Lock()
	if len(g.cache) > 50000 {
		g.cache = make(map[string]GeoResult, 4096)
	}
	g.cache[ipStr] = res
	g.mu.Unlock()
	return res
}

type WanMeta struct {
	Iface     string  `json:"iface"`
	WanIPv4   string  `json:"wan_ipv4"`
	WanIPv6   string  `json:"wan_ipv6"`
	LanIPv6   string  `json:"lan_ipv6"`
	RxBytes   int64   `json:"rx_bytes"`
	TxBytes   int64   `json:"tx_bytes"`
	RxBps     float64 `json:"rx_bps"`
	TxBps     float64 `json:"tx_bps"`
	Timestamp float64 `json:"ts"`
}

type ThroughputPoint struct {
	TS    float64 `json:"ts"`
	RxBps float64 `json:"rx_bps"`
	TxBps float64 `json:"tx_bps"`
}

type LiveConn struct {
	Direction   string   `json:"direction"`
	Proto       string   `json:"proto"`
	State       string   `json:"state"`
	RemoteIP    string   `json:"remote_ip"`
	RemotePort  int      `json:"remote_port"`
	LocalIP     string   `json:"local_ip"`
	LocalPort   int      `json:"local_port"`
	LocalHost   string   `json:"local_host"`
	BytesIn     int64    `json:"bytes_in"`
	BytesOut    int64    `json:"bytes_out"`
	RxBps       float64  `json:"rx_bps"`
	TxBps       float64  `json:"tx_bps"`
	CountryCode string   `json:"country_code"`
	CountryName string   `json:"country_name"`
	ASN         int      `json:"asn"`
	ASNOrg      string   `json:"asn_org"`
	Category    string   `json:"category"`
	Alias       string   `json:"alias"`
	Tags        []string `json:"tags"`
	IsWatched   bool     `json:"is_watched"`
	IsBanned    bool     `json:"is_banned"`
	Threats     []string `json:"threats,omitempty"`
	Att10m      int      `json:"att_10m,omitempty"`
	Att24h      int      `json:"att_24h,omitempty"`
	ScanPorts   int      `json:"scan_ports,omitempty"`
	Fanout      int      `json:"fanout,omitempty"`
}

type IpProfile struct {
	IP                  string   `json:"ip"`
	IPVersion           int      `json:"ip_version"`
	CountryCode         string   `json:"country_code"`
	CountryName         string   `json:"country_name"`
	ASN                 int      `json:"asn"`
	ASNOrg              string   `json:"asn_org"`
	Category            string   `json:"category"`
	Tags                []string `json:"tags"`
	Alias               string   `json:"alias"`
	Notes               string   `json:"notes"`
	IsWatched           bool     `json:"is_watched"`
	IsBanned            bool     `json:"is_banned"`
	BanNetwork          string   `json:"ban_network,omitempty"`
	FirstSeen           float64  `json:"first_seen"`
	LastSeen            float64  `json:"last_seen"`
	LastDirection       string   `json:"last_direction"`
	TotalEvents         int      `json:"total_events"`
	InboundAllowedCount int      `json:"inbound_allowed_count"`
	InboundBlockedCount int      `json:"inbound_blocked_count"`
	OutboundCount       int      `json:"outbound_count"`
	BytesIn             int64    `json:"bytes_in"`
	BytesOut            int64    `json:"bytes_out"`
	LastPorts           []int    `json:"last_ports"`
	LiveRxBps           float64  `json:"live_rx_bps"`
	LiveTxBps           float64  `json:"live_tx_bps"`
}

type EventRow struct {
	ID          int64    `json:"id"`
	TS          float64  `json:"ts"`
	Direction   string   `json:"direction"`
	RemoteIP    string   `json:"remote_ip"`
	RemotePort  int      `json:"remote_port"`
	LocalIP     string   `json:"local_ip"`
	LocalPort   int      `json:"local_port"`
	LocalHost   string   `json:"local_host"`
	Proto       string   `json:"proto"`
	IfaceIn     string   `json:"iface_in"`
	IfaceOut    string   `json:"iface_out"`
	BytesIn     int64    `json:"bytes_in"`
	BytesOut    int64    `json:"bytes_out"`
	PktLen      int      `json:"pkt_len"`
	Hits        int      `json:"hits"`    // packets/connections merged into this row (10-minute window)
	LastTS      float64  `json:"last_ts"` // time of the latest merged hit
	CountryCode string   `json:"country_code,omitempty"`
	CountryName string   `json:"country_name,omitempty"`
	ASN         int      `json:"asn,omitempty"`
	ASNOrg      string   `json:"asn_org,omitempty"`
	Alias       string   `json:"alias,omitempty"`
	Category    string   `json:"category,omitempty"`
	Tags        []string `json:"tags,omitempty"`
	IsWatched   bool     `json:"is_watched,omitempty"`
	IsBanned    bool     `json:"is_banned,omitempty"`
	Threats     []string `json:"threats,omitempty"`
	Att10m      int      `json:"att_10m,omitempty"`
	Att24h      int      `json:"att_24h,omitempty"`
	ScanPorts   int      `json:"scan_ports,omitempty"`
	Fanout      int      `json:"fanout,omitempty"`
	Reply       bool     `json:"reply,omitempty"` // blocked straggler of our own outbound connection
}

type flowKey struct {
	proto string
	src   string
	sport int
	dst   string
	dport int
}

type prevCTVal struct {
	bIn  int64
	bOut int64
	ts   float64
}

type preMatch struct {
	evID   int64
	ts     float64
	merged bool     // the PRE hit was added to an existing row (vs. created evID)
	mk     mergeKey // the blocked row's merge key
}

// Repeats of the same flow (direction, both ends, protocol, service port) within mergeWindow
// are stored as one events row with a hit counter instead of one row per connection.
const mergeWindow = 600.0

type mergeKey struct {
	dir, rip, lip, proto string
	port                 int
}

type mergeSlot struct {
	id    int64
	start float64
	hits  int
}

type CountrySpeed struct {
	RxBps float64 `json:"rx_bps"`
	TxBps float64 `json:"tx_bps"`
	Conns int     `json:"conns"`
}

type Engine struct {
	cfg    Config
	dbPath string
	db     *sql.DB
	dbMu   sync.Mutex
	geo    *GeoResolver

	stateMu             sync.RWMutex
	wanMeta             WanMeta
	wanOwnIPs           map[string]struct{}
	lanV6Prefix         *netip.Prefix
	dhcpHosts           map[string]string
	throughputHist      []ThroughputPoint
	liveConns           []LiveConn
	liveTotal           int // conntrack rows before the 500-row display cap
	liveInbound         int
	liveIPSpeed         map[string][2]float64
	activeCountries     []string
	activeCountrySpeeds map[string]CountrySpeed
	banMu               sync.Mutex // serialize nft + DB mutations and reconciliation
	bans                banIndex
	banHits             map[string]nftHitStat

	scanMu         sync.Mutex
	scanHits       map[string][]float64
	notifyMu       sync.Mutex
	notifyCooldown map[string]int64
	campaigns      campaignState
	sse            *sseHub

	prevMetaTS  float64
	prevMetaRx  int64
	prevMetaTx  int64
	hasPrevMeta bool

	prevCT        map[flowKey]prevCTVal
	recentInPre   map[flowKey]preMatch
	merge         map[mergeKey]*mergeSlot // open 10-minute rows; guarded by dbMu
	intel         *intelState
	act           *activityTracker
	alertCooldown map[string]float64

	nflogIno uint64
	nflogPos int64
	stopCh   chan struct{}

	// In-memory hit counters so the 1s SSE tick never scans the events table.
	// Today's counts re-sync every 60s, the all-time total on start and hourly.
	statMu          sync.Mutex
	statTotalEvents int
	statToday       map[string]int
	statDayStart    float64
}

func localDayStart(t time.Time) float64 {
	return float64(time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, t.Location()).Unix())
}

// refreshEventStats re-reads the hit counters from SQLite; full also recomputes the all-time total.
func (e *Engine) refreshEventStats(full bool) {
	dayStart := localDayStart(time.Now())
	today := map[string]int{"inbound_blocked": 0, "inbound_allowed": 0, "outbound": 0}
	total := -1
	e.dbMu.Lock()
	if full {
		_ = e.db.QueryRow(`SELECT COALESCE(SUM(hits), 0) FROM events`).Scan(&total)
	}
	if rows, err := e.db.Query(`SELECT direction, SUM(hits) FROM events WHERE ts >= ? GROUP BY direction`, dayStart); err == nil {
		for rows.Next() {
			var d string
			var c int
			if rows.Scan(&d, &c) == nil {
				today[d] = c
			}
		}
		rows.Close()
	}
	e.dbMu.Unlock()
	e.statMu.Lock()
	if total >= 0 {
		e.statTotalEvents = total
	}
	e.statToday, e.statDayStart = today, dayStart
	e.statMu.Unlock()
}

// bumpEventStats applies per-direction deltas from one ingest batch.
func (e *Engine) bumpEventStats(added int, dayDelta map[string]int) {
	dayStart := localDayStart(time.Now())
	e.statMu.Lock()
	if e.statToday == nil || dayStart != e.statDayStart {
		e.statToday = map[string]int{"inbound_blocked": 0, "inbound_allowed": 0, "outbound": 0}
		e.statDayStart = dayStart
	}
	e.statTotalEvents += added
	for k, v := range dayDelta {
		e.statToday[k] = max(0, e.statToday[k]+v)
	}
	e.statMu.Unlock()
}

func (e *Engine) eventStats() (int, map[string]int) {
	e.statMu.Lock()
	defer e.statMu.Unlock()
	today := map[string]int{"inbound_blocked": 0, "inbound_allowed": 0, "outbound": 0}
	if e.statDayStart == localDayStart(time.Now()) {
		for k, v := range e.statToday {
			today[k] = v
		}
	}
	return e.statTotalEvents, today
}

func normalizeIP(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	addr, err := netip.ParseAddr(s)
	if err != nil {
		return ""
	}
	return addr.Unmap().String()
}

func NewEngine(cfg Config) (*Engine, error) {
	if err := os.MkdirAll(cfg.DataDir, 0755); err != nil {
		return nil, err
	}
	dbPath := filepath.Join(cfg.DataDir, "wan_tracker.db")
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=busy_timeout(15000)&_pragma=temp_store(MEMORY)&_pragma=journal_size_limit(16777216)", dbPath)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)

	e := &Engine{
		cfg:                 cfg,
		dbPath:              dbPath,
		db:                  db,
		geo:                 NewGeoResolver(cfg.CountryDB, cfg.ASNDB),
		wanOwnIPs:           make(map[string]struct{}),
		dhcpHosts:           make(map[string]string),
		liveIPSpeed:         make(map[string][2]float64),
		activeCountrySpeeds: make(map[string]CountrySpeed),
		bans:                newBanIndex(),
		banHits:             make(map[string]nftHitStat),
		scanHits:            make(map[string][]float64),
		notifyCooldown:      make(map[string]int64),
		sse:                 newSSEHub(),
		prevCT:              make(map[flowKey]prevCTVal),
		recentInPre:         make(map[flowKey]preMatch),
		merge:               make(map[mergeKey]*mergeSlot),
		act:                 newActivityTracker(),
		alertCooldown:       make(map[string]float64),
		stopCh:              make(chan struct{}),
		wanMeta:             WanMeta{Iface: cfg.WanIface},
	}
	if err := e.initSchema(); err != nil {
		return nil, err
	}
	if err := e.initFirewallSchema(); err != nil {
		return nil, err
	}
	e.initNotifySchema()
	e.intel = newIntelState(cfg.DataDir, e.getIntSetting("intel_enabled", 1) != 0)
	e.backfillGeoIP()
	e.refreshHostMeta()
	e.refreshEventStats(true)
	e.rebuildActivity()
	e.restoreNflogPos()
	return e, nil
}

func (e *Engine) initSchema() error {
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	schema := `
	CREATE TABLE IF NOT EXISTS settings (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS ip_profiles (
		ip TEXT PRIMARY KEY,
		ip_version INTEGER NOT NULL DEFAULT 4,
		country_code TEXT NOT NULL DEFAULT '',
		country_name TEXT NOT NULL DEFAULT '未知',
		asn INTEGER NOT NULL DEFAULT 0,
		asn_org TEXT NOT NULL DEFAULT '',
		category TEXT NOT NULL DEFAULT 'uncategorized',
		tags TEXT NOT NULL DEFAULT '[]',
		alias TEXT NOT NULL DEFAULT '',
		notes TEXT NOT NULL DEFAULT '',
		is_watched INTEGER NOT NULL DEFAULT 0,
		first_seen REAL NOT NULL,
		last_seen REAL NOT NULL,
		last_direction TEXT NOT NULL DEFAULT 'outbound',
		total_events INTEGER NOT NULL DEFAULT 0,
		inbound_allowed_count INTEGER NOT NULL DEFAULT 0,
		inbound_blocked_count INTEGER NOT NULL DEFAULT 0,
		outbound_count INTEGER NOT NULL DEFAULT 0,
		bytes_in INTEGER NOT NULL DEFAULT 0,
		bytes_out INTEGER NOT NULL DEFAULT 0,
		last_ports TEXT NOT NULL DEFAULT '[]'
	);
	CREATE INDEX IF NOT EXISTS idx_ip_last_seen ON ip_profiles(last_seen DESC);
	CREATE INDEX IF NOT EXISTS idx_ip_category ON ip_profiles(category);
	CREATE INDEX IF NOT EXISTS idx_ip_watched ON ip_profiles(is_watched);
	CREATE INDEX IF NOT EXISTS idx_ip_country ON ip_profiles(country_code);
	CREATE TABLE IF NOT EXISTS events (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		ts REAL NOT NULL,
		direction TEXT NOT NULL,
		remote_ip TEXT NOT NULL,
		remote_port INTEGER NOT NULL DEFAULT 0,
		local_ip TEXT NOT NULL DEFAULT '',
		local_port INTEGER NOT NULL DEFAULT 0,
		local_host TEXT NOT NULL DEFAULT '',
		proto TEXT NOT NULL DEFAULT '',
		iface_in TEXT NOT NULL DEFAULT '',
		iface_out TEXT NOT NULL DEFAULT '',
		bytes_in INTEGER NOT NULL DEFAULT 0,
		bytes_out INTEGER NOT NULL DEFAULT 0,
		pkt_len INTEGER NOT NULL DEFAULT 0
	);
	CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts DESC);
	CREATE INDEX IF NOT EXISTS idx_events_remote_ts ON events(remote_ip, ts DESC);
	CREATE INDEX IF NOT EXISTS idx_events_dir_ts ON events(direction, ts DESC);
	CREATE INDEX IF NOT EXISTS idx_events_lport_ts ON events(local_port, ts DESC);
	CREATE TABLE IF NOT EXISTS watch_alerts (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		ts REAL NOT NULL,
		remote_ip TEXT NOT NULL,
		direction TEXT NOT NULL,
		local_port INTEGER NOT NULL DEFAULT 0,
		remote_port INTEGER NOT NULL DEFAULT 0,
		proto TEXT NOT NULL DEFAULT '',
		message TEXT NOT NULL DEFAULT '',
		acknowledged INTEGER NOT NULL DEFAULT 0
	);
	CREATE INDEX IF NOT EXISTS idx_alerts_ts ON watch_alerts(ts DESC);
	`
	if _, err := e.db.Exec(schema); err != nil {
		return err
	}
	if _, err := e.db.Exec(`INSERT OR IGNORE INTO settings(key, value) VALUES ('retention_days', ?), ('outbound_retention_days', '14'), ('intel_enabled', '1')`, strconv.Itoa(e.cfg.RetentionDays)); err != nil {
		return err
	}
	return e.migrateMergedEvents()
}

// migrateMergedEvents (one-off, v1.6): add hits/last_ts, fold existing per-connection rows into
// 10-minute rows, and switch the file to incremental auto-vacuum so retention deletes shrink it.
func (e *Engine) migrateMergedEvents() error {
	var n int
	if err := e.db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('events') WHERE name = 'hits'`).Scan(&n); err != nil || n > 0 {
		return err
	}
	log.Printf("migrating events: merging repeated flows into 10-minute rows")
	tx, err := e.db.Begin()
	if err != nil {
		return err
	}
	stmts := []string{
		// Earlier versions re-read nflog.jsonl from offset 0 on every restart: drop those exact re-imports.
		`DELETE FROM events WHERE id NOT IN (SELECT MIN(id) FROM events
			GROUP BY ts, direction, remote_ip, remote_port, local_ip, local_port, proto)`,
		`ALTER TABLE events ADD COLUMN hits INTEGER NOT NULL DEFAULT 1`,
		`ALTER TABLE events ADD COLUMN last_ts REAL NOT NULL DEFAULT 0`,
		`CREATE TEMP TABLE ev_agg AS SELECT MIN(id) AS keep_id, COUNT(*) AS n, MAX(ts) AS lt FROM events
			GROUP BY CAST(ts / 600 AS INTEGER), direction, remote_ip, local_ip, proto,
			CASE WHEN direction = 'outbound' THEN remote_port ELSE local_port END`,
		`CREATE INDEX temp.ev_agg_keep ON ev_agg(keep_id)`,
		`DELETE FROM events WHERE id NOT IN (SELECT keep_id FROM ev_agg)`,
		`UPDATE events SET hits = a.n, last_ts = a.lt FROM ev_agg a WHERE a.keep_id = events.id`,
		`DROP TABLE ev_agg`,
	}
	// The re-imports also inflated the per-IP counters. Rebuild them from the events, but only when
	// the events still cover each profile's whole history (nothing aged out by retention yet).
	var profStart, evStart float64
	_ = tx.QueryRow(`SELECT COALESCE(MIN(first_seen), 0) FROM ip_profiles`).Scan(&profStart) // tx holds the only connection
	_ = tx.QueryRow(`SELECT COALESCE(MIN(ts), 0) FROM events`).Scan(&evStart)
	if evStart > 0 && profStart >= evStart-60 {
		stmts = append(stmts, `UPDATE ip_profiles SET total_events = c.t, inbound_allowed_count = c.a,
			inbound_blocked_count = c.b, outbound_count = c.o
			FROM (SELECT remote_ip, SUM(hits) AS t,
				SUM(CASE WHEN direction = 'inbound_allowed' THEN hits ELSE 0 END) AS a,
				SUM(CASE WHEN direction = 'inbound_blocked' THEN hits ELSE 0 END) AS b,
				SUM(CASE WHEN direction = 'outbound' THEN hits ELSE 0 END) AS o
				FROM events GROUP BY remote_ip) c
			WHERE c.remote_ip = ip_profiles.ip`)
	}
	for _, stmt := range stmts {
		if _, err := tx.Exec(stmt); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("migrate events: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	_, _ = e.db.Exec(`PRAGMA auto_vacuum = INCREMENTAL`)
	if _, err := e.db.Exec(`VACUUM`); err != nil {
		return fmt.Errorf("vacuum: %w", err)
	}
	_, _ = e.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`) // VACUUM went through the WAL; hand that space back too
	log.Printf("migration done")
	return nil
}

func (e *Engine) backfillGeoIP() {
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	rows, err := e.db.Query(`SELECT ip FROM ip_profiles WHERE country_code = '' OR country_name = '未知'`)
	if err != nil {
		return
	}
	var ips []string
	for rows.Next() {
		var ip string
		if rows.Scan(&ip) == nil {
			ips = append(ips, ip)
		}
	}
	rows.Close()
	if len(ips) == 0 {
		return
	}
	tx, err := e.db.Begin()
	if err != nil {
		return
	}
	stmt, err := tx.Prepare(`UPDATE ip_profiles SET
		country_code = CASE WHEN ? != '' THEN ? ELSE country_code END,
		country_name = CASE WHEN ? != '未知' THEN ? ELSE country_name END,
		asn = CASE WHEN ? > 0 THEN ? ELSE asn END,
		asn_org = CASE WHEN ? != '' THEN ? ELSE asn_org END
		WHERE ip = ?`)
	if err != nil {
		tx.Rollback()
		return
	}
	defer stmt.Close()
	for _, ip := range ips {
		g := e.geo.Lookup(ip)
		if g.CountryCode != "" || g.ASNOrg != "" {
			_, _ = stmt.Exec(g.CountryCode, g.CountryCode, g.CountryName, g.CountryName, g.ASN, g.ASN, g.ASNOrg, g.ASNOrg, ip)
		}
	}
	_ = tx.Commit()
}

func (e *Engine) Start() {
	go e.nflogLoop()
	go e.conntrackLoop()
	go e.throughputTickLoop()
	go e.maintenanceLoop()
	go e.intel.loop(e.stopCh)
	go e.banSyncLoop()
	go e.dropbearGuardLoop()
	go e.aiDigestLoop()
	go e.campaignLoop()
}

func (e *Engine) Stop() {
	close(e.stopCh)
	_ = e.db.Close()
}

func (e *Engine) isValidExternalIP(ipStr string) bool {
	addr, err := netip.ParseAddr(ipStr)
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	if addr.IsPrivate() || addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsMulticast() || addr.IsUnspecified() {
		return false
	}
	if addr.Is4() {
		if cgnatPrefix.Contains(addr) || fakeIPPrefix.Contains(addr) {
			return false
		}
	}
	e.stateMu.RLock()
	_, isOwn := e.wanOwnIPs[addr.String()]
	lanNet := e.lanV6Prefix
	e.stateMu.RUnlock()
	if isOwn {
		return false
	}
	if addr.Is6() && lanNet != nil && lanNet.Contains(addr) {
		return false
	}
	return true
}

func (e *Engine) resolveLocalHost(ipStr string) string {
	if ipStr == "" {
		return ""
	}
	e.stateMu.RLock()
	defer e.stateMu.RUnlock()
	if _, ok := e.wanOwnIPs[ipStr]; ok {
		return "路由器 WAN"
	}
	if h, ok := hostNames[ipStr]; ok {
		return h
	}
	if h, ok := e.dhcpHosts[ipStr]; ok {
		return h
	}
	return ""
}

func readSysInt64(path string) int64 {
	b, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	v, _ := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
	return v
}

func (e *Engine) refreshHostMeta() {
	ifaceName := e.cfg.WanIface

	own := make(map[string]struct{})
	var wanV4, wanV6, lanV6Str string
	var lanV6Net *netip.Prefix

	if ifc, err := net.InterfaceByName(ifaceName); err == nil {
		if addrs, err := ifc.Addrs(); err == nil {
			for _, a := range addrs {
				if ipn, ok := a.(*net.IPNet); ok {
					s := normalizeIP(ipn.IP.String())
					if s == "" {
						continue
					}
					if addr, err := netip.ParseAddr(s); err == nil {
						if addr.IsLinkLocalUnicast() {
							continue
						}
						own[s] = struct{}{}
						if addr.Is4() && wanV4 == "" {
							wanV4 = s
						} else if addr.Is6() && wanV6 == "" {
							wanV6 = s
						}
					}
				}
			}
		}
	}
	if ifc, err := net.InterfaceByName("br-lan"); err == nil {
		if addrs, err := ifc.Addrs(); err == nil {
			for _, a := range addrs {
				if ipn, ok := a.(*net.IPNet); ok {
					s := normalizeIP(ipn.IP.String())
					if addr, err := netip.ParseAddr(s); err == nil && addr.Is6() && !addr.IsLinkLocalUnicast() && !addr.IsPrivate() {
						own[s] = struct{}{}
						ones, _ := ipn.Mask.Size()
						if pfx, err := netip.ParsePrefix(fmt.Sprintf("%s/%d", s, ones)); err == nil {
							masked := pfx.Masked()
							lanV6Net = &masked
							lanV6Str = masked.String()
						}
						break
					}
				}
			}
		}
	}

	dhcp := make(map[string]string)
	if b, err := os.ReadFile("/tmp/dhcp.leases"); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			f := strings.Fields(line)
			if len(f) >= 4 && f[3] != "*" {
				if ip := normalizeIP(f[2]); ip != "" {
					dhcp[ip] = f[3]
				}
			}
		}
	}

	e.stateMu.Lock()
	e.wanOwnIPs = own
	e.lanV6Prefix = lanV6Net
	e.dhcpHosts = dhcp
	e.wanMeta.Iface = ifaceName
	e.wanMeta.WanIPv4 = wanV4
	e.wanMeta.WanIPv6 = wanV6
	e.wanMeta.LanIPv6 = lanV6Str
	e.stateMu.Unlock()
}

func (e *Engine) upsertProfileTx(tx *sql.Tx, ip string, ts float64, dir string, port int, bInAdd, bOutAdd int64, evInc int, upgradeFromBlocked bool) (bool, string) {
	var isWatched int
	var alias, lastPortsJSON string
	err := tx.QueryRow(`SELECT is_watched, alias, last_ports FROM ip_profiles WHERE ip = ?`, ip).Scan(&isWatched, &alias, &lastPortsJSON)
	if err == sql.ErrNoRows {
		g := e.geo.Lookup(ip)
		ipVer := 4
		if strings.Contains(ip, ":") {
			ipVer = 6
		}
		ports := []int{}
		if port > 0 {
			ports = []int{port}
		}
		pb, _ := json.Marshal(ports)
		inAllow, inBlock, outCnt := 0, 0, 0
		if evInc > 0 {
			switch dir {
			case "inbound_allowed":
				inAllow = evInc
			case "inbound_blocked":
				inBlock = evInc
			default:
				outCnt = evInc
			}
		}
		_, _ = tx.Exec(`INSERT INTO ip_profiles (
			ip, ip_version, country_code, country_name, asn, asn_org,
			first_seen, last_seen, last_direction, total_events,
			inbound_allowed_count, inbound_blocked_count, outbound_count,
			bytes_in, bytes_out, last_ports
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			ip, ipVer, g.CountryCode, g.CountryName, g.ASN, g.ASNOrg,
			ts, ts, dir, evInc, inAllow, inBlock, outCnt, bInAdd, bOutAdd, string(pb))
		return false, ""
	}
	if err != nil {
		return false, ""
	}

	var ports []int
	_ = json.Unmarshal([]byte(lastPortsJSON), &ports)
	if port > 0 {
		found := false
		for _, p := range ports {
			if p == port {
				found = true
				break
			}
		}
		if !found {
			ports = append([]int{port}, ports...)
			if len(ports) > 20 {
				ports = ports[:20]
			}
		}
	}
	pb, _ := json.Marshal(ports)

	if upgradeFromBlocked {
		_, _ = tx.Exec(`UPDATE ip_profiles SET
			last_seen = MAX(last_seen, ?),
			last_direction = 'inbound_allowed',
			inbound_allowed_count = inbound_allowed_count + 1,
			inbound_blocked_count = MAX(0, inbound_blocked_count - 1),
			last_ports = ?
			WHERE ip = ?`, ts, string(pb), ip)
	} else {
		inAllow, inBlock, outCnt := 0, 0, 0
		if evInc > 0 {
			switch dir {
			case "inbound_allowed":
				inAllow = evInc
			case "inbound_blocked":
				inBlock = evInc
			default:
				outCnt = evInc
			}
		}
		_, _ = tx.Exec(`UPDATE ip_profiles SET
			last_seen = MAX(last_seen, ?),
			last_direction = CASE WHEN ? > 0 THEN ? ELSE last_direction END,
			total_events = total_events + ?,
			inbound_allowed_count = inbound_allowed_count + ?,
			inbound_blocked_count = inbound_blocked_count + ?,
			outbound_count = outbound_count + ?,
			bytes_in = bytes_in + ?,
			bytes_out = bytes_out + ?,
			last_ports = ?
			WHERE ip = ?`,
			ts, evInc, dir, evInc, inAllow, inBlock, outCnt, bInAdd, bOutAdd, string(pb), ip)
	}
	return isWatched != 0, alias
}

func (e *Engine) maybeRecordAlertTx(tx *sql.Tx, pending *[]discordNotification, ts float64, remoteIP, dir string, localPort, remotePort int, proto, alias string) {
	pRef := localPort
	if dir == "outbound" {
		pRef = remotePort
	}
	ckey := fmt.Sprintf("%s|%s|%d", remoteIP, dir, pRef)
	if last, ok := e.alertCooldown[ckey]; ok && ts-last < 60.0 {
		return
	}
	e.alertCooldown[ckey] = ts
	dirLabel := map[string]string{
		"inbound_allowed": "外网入站·放行",
		"inbound_blocked": "外网入站·拦截",
		"outbound":        "内网出站",
	}[dir]
	namePart := ""
	if alias != "" {
		namePart = "(" + alias + ") "
	}
	portInfo := fmt.Sprintf("目标端口 %d", localPort)
	if dir == "outbound" {
		portInfo = fmt.Sprintf("远端端口 %d", remotePort)
	}
	msg := fmt.Sprintf("重点追踪 IP %s %s触发 %s [%s %s]", remoteIP, namePart, dirLabel, proto, portInfo)
	_, _ = tx.Exec(`INSERT INTO watch_alerts (ts, remote_ip, direction, local_port, remote_port, proto, message) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		ts, remoteIP, dir, localPort, remotePort, proto, msg)
	g := e.geo.Lookup(remoteIP)
	*pending = append(*pending, discordNotification{
		kind: "watched", ip: remoteIP, title: "⭐ 重点追踪 IP 来访告警", desc: msg, color: 0xA855F7,
		fields: []discordField{
			{Name: "外网 IP", Value: "`" + remoteIP + "`", Inline: true},
			{Name: "流量方向", Value: dirLabel, Inline: true},
			{Name: "协议 / 端口", Value: fmt.Sprintf("%s %s", proto, portInfo), Inline: true},
			{Name: "归属地 / ASN", Value: fmt.Sprintf("%s · %s", g.CountryName, g.ASNOrg), Inline: false},
		},
	})
}

func jsonFloat(m map[string]any, k string) float64 {
	if v, ok := m[k]; ok {
		if f, ok := v.(float64); ok {
			return f
		}
	}
	return 0
}

func jsonStr(m map[string]any, k string) string {
	if v, ok := m[k]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

// processNflogLines ingests complete JSON lines; endPos (file offset after them) is saved in the same
// transaction so a restart resumes exactly there instead of re-importing the file.
func (e *Engine) processNflogLines(lines [][]byte, endPos int64) {
	type parsedEv struct {
		prefix     string
		ts         float64
		remoteIP   string
		remotePort int
		localIP    string
		localPort  int
		proto      string
		ifaceIn    string
		ifaceOut   string
		pktLen     int
	}
	var batch []parsedEv
	for _, raw := range lines {
		raw = bytes.TrimSpace(raw)
		if len(raw) == 0 {
			continue
		}
		var rec map[string]any
		if err := json.Unmarshal(raw, &rec); err != nil {
			continue
		}
		prefix := strings.TrimSpace(jsonStr(rec, "oob.prefix"))
		if prefix != "WAN_IN_PRE" && prefix != "WAN_IN_ALLOW" && prefix != "WAN_OUT_NEW" {
			continue
		}
		srcIP := normalizeIP(jsonStr(rec, "src_ip"))
		dstIP := normalizeIP(jsonStr(rec, "dest_ip"))
		if srcIP == "" || dstIP == "" {
			continue
		}
		sec := jsonFloat(rec, "oob.time.sec")
		usec := jsonFloat(rec, "oob.time.usec")
		ts := float64(time.Now().UnixNano()) / 1e9
		if sec > 0 {
			ts = sec + usec/1e6
		}
		pNum := int(jsonFloat(rec, "ip.protocol"))
		if pNum == 0 {
			pNum = int(jsonFloat(rec, "ip6.nexthdr"))
		}
		proto := protoMap[pNum]
		if proto == "" {
			if pNum > 0 {
				proto = strconv.Itoa(pNum)
			} else {
				proto = "OTHER"
			}
		}
		sport := int(jsonFloat(rec, "src_port"))
		dport := int(jsonFloat(rec, "dest_port"))
		pktLen := int(jsonFloat(rec, "raw.pktlen"))
		inIf := jsonStr(rec, "oob.in")
		outIf := jsonStr(rec, "oob.out")

		var rip, lip string
		var rport, lport int
		if prefix == "WAN_IN_PRE" || prefix == "WAN_IN_ALLOW" {
			rip, rport = srcIP, sport
			lip, lport = dstIP, dport
		} else {
			rip, rport = dstIP, dport
			lip, lport = srcIP, sport
		}
		if !e.isValidExternalIP(rip) {
			continue
		}
		batch = append(batch, parsedEv{prefix, ts, rip, rport, lip, lport, proto, inIf, outIf, pktLen})
	}
	if len(batch) == 0 {
		return
	}

	now := float64(time.Now().Unix())
	if len(e.recentInPre) > 2000 {
		for k, v := range e.recentInPre {
			if now-v.ts > 10 {
				delete(e.recentInPre, k)
			}
		}
	}

	e.dbMu.Lock()
	tx, err := e.db.Begin()
	if err != nil {
		e.dbMu.Unlock()
		return
	}
	var streamed []EventRow
	var pending []discordNotification
	hitsAdded := 0
	dayDelta := map[string]int{}
	bumpRow := func(id int64, ts float64) {
		_, _ = tx.Exec(`UPDATE events SET hits = hits + 1, last_ts = MAX(last_ts, ?) WHERE id = ?`, ts, id)
	}
	// mergeHit adds the hit to the open 10-minute row for mk, or starts a new row.
	mergeHit := func(mk mergeKey, ev parsedEv, lHost string) (id int64, hits int, start float64, merged bool) {
		if s, ok := e.merge[mk]; ok && ev.ts >= s.start && ev.ts-s.start < mergeWindow {
			bumpRow(s.id, ev.ts)
			s.hits++
			return s.id, s.hits, s.start, true
		}
		res, err := tx.Exec(`INSERT INTO events (
			ts, direction, remote_ip, remote_port, local_ip, local_port,
			local_host, proto, iface_in, iface_out, pkt_len, hits, last_ts
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
			ev.ts, mk.dir, ev.remoteIP, ev.remotePort, ev.localIP, ev.localPort,
			lHost, ev.proto, ev.ifaceIn, ev.ifaceOut, ev.pktLen, ev.ts)
		if err != nil {
			return 0, 0, 0, false
		}
		id, _ = res.LastInsertId()
		e.merge[mk] = &mergeSlot{id: id, start: ev.ts, hits: 1}
		return id, 1, ev.ts, false
	}
	for _, ev := range batch {
		k5 := flowKey{ev.proto, ev.remoteIP, ev.remotePort, ev.localIP, ev.localPort}
		lHost := e.resolveLocalHost(ev.localIP)

		if ev.prefix == "WAN_IN_ALLOW" {
			if pre, ok := e.recentInPre[k5]; ok && math.Abs(ev.ts-pre.ts) <= 3.0 {
				// The PRE log already recorded this packet as blocked; move that hit to an allowed row.
				delete(e.recentInPre, k5)
				ak := mergeKey{"inbound_allowed", ev.remoteIP, ev.localIP, ev.proto, ev.localPort}
				bs := e.merge[pre.mk]
				ownsSlot := bs != nil && bs.id == pre.evID
				var id int64
				hits, start := 1, pre.ts
				if as, ok := e.merge[ak]; ok && ev.ts >= as.start && ev.ts-as.start < mergeWindow {
					bumpRow(as.id, ev.ts)
					as.hits++
					id, hits, start = as.id, as.hits, as.start
					if pre.merged {
						_, _ = tx.Exec(`UPDATE events SET hits = hits - 1 WHERE id = ?`, pre.evID)
						if ownsSlot {
							bs.hits--
						}
					} else {
						_, _ = tx.Exec(`DELETE FROM events WHERE id = ?`, pre.evID)
						if ownsSlot {
							delete(e.merge, pre.mk)
						}
					}
				} else if !pre.merged {
					_, _ = tx.Exec(`UPDATE events SET direction = 'inbound_allowed' WHERE id = ?`, pre.evID)
					id = pre.evID
					if ownsSlot {
						delete(e.merge, pre.mk)
						e.merge[ak] = bs
						hits, start = bs.hits, bs.start
					}
				} else {
					_, _ = tx.Exec(`UPDATE events SET hits = hits - 1 WHERE id = ?`, pre.evID)
					if ownsSlot {
						bs.hits--
					}
					id, hits, start, _ = mergeHit(ak, ev, lHost)
				}
				dayDelta["inbound_blocked"]--
				dayDelta["inbound_allowed"]++
				watched, alias := e.upsertProfileTx(tx, ev.remoteIP, ev.ts, "inbound_allowed", ev.localPort, 0, 0, 0, true)
				if watched {
					e.maybeRecordAlertTx(tx, &pending, ev.ts, ev.remoteIP, "inbound_allowed", ev.localPort, ev.remotePort, ev.proto, alias)
				}
				g := e.geo.Lookup(ev.remoteIP)
				row := EventRow{
					ID: id, TS: start, LastTS: ev.ts, Hits: hits, Direction: "inbound_allowed", RemoteIP: ev.remoteIP, RemotePort: ev.remotePort,
					LocalIP: ev.localIP, LocalPort: ev.localPort, LocalHost: lHost, Proto: ev.proto, PktLen: ev.pktLen,
					CountryCode: g.CountryCode, CountryName: g.CountryName, ASNOrg: g.ASNOrg, Alias: alias,
					IsWatched: watched, IsBanned: e.isIPBanned(ev.remoteIP),
				}
				e.annotateEvent(&row, ev.ts)
				streamed = append(streamed, row)
				continue
			}
		}

		dir := "outbound"
		pRef := ev.remotePort
		var bIn, bOut int64
		if ev.prefix == "WAN_IN_PRE" {
			dir = "inbound_blocked"
			pRef = ev.localPort
			bIn = int64(ev.pktLen)
		} else if ev.prefix == "WAN_IN_ALLOW" {
			dir = "inbound_allowed"
			pRef = ev.localPort
			bIn = int64(ev.pktLen)
		} else {
			bOut = int64(ev.pktLen)
		}

		mk := mergeKey{dir, ev.remoteIP, ev.localIP, ev.proto, pRef}
		evID, hits, start, merged := mergeHit(mk, ev, lHost)
		if evID != 0 {
			hitsAdded++
			dayDelta[dir]++
			if ev.prefix == "WAN_IN_PRE" {
				e.recentInPre[k5] = preMatch{evID: evID, ts: ev.ts, merged: merged, mk: mk}
			}
		}
		// Stragglers of our own outbound connections are neither probes nor scan evidence.
		reply := dir == "inbound_blocked" && e.act.isReply(ev.remoteIP, ev.proto, ev.remotePort, ev.localPort)
		if dir == "outbound" {
			e.act.noteOut(ev.localIP, ev.remoteIP, ev.proto, ev.remotePort, ev.ts)
		} else if !reply {
			e.act.noteIn(ev.remoteIP, ev.proto, ev.localPort, ev.ts, 1)
		}
		watched, alias := e.upsertProfileTx(tx, ev.remoteIP, ev.ts, dir, pRef, bIn, bOut, 1, false)
		if watched {
			e.maybeRecordAlertTx(tx, &pending, ev.ts, ev.remoteIP, dir, ev.localPort, ev.remotePort, ev.proto, alias)
		}
		if dir == "inbound_blocked" && !reply {
			go e.recordBlockedHitForScanGuard(ev.remoteIP, ev.ts)
		}
		g := e.geo.Lookup(ev.remoteIP)
		if dir == "inbound_allowed" {
			pending = append(pending, discordNotification{
				kind: "inbound_allowed", ip: ev.remoteIP, title: "🟢 外网入站放行通知", color: 0x10B981,
				desc: fmt.Sprintf("外网 IP `%s` 已放行连接至 `%s:%d`", ev.remoteIP, ev.localIP, ev.localPort),
				fields: []discordField{
					{Name: "外网 IP", Value: "`" + ev.remoteIP + "`", Inline: true},
					{Name: "目标地址", Value: fmt.Sprintf("`%s:%d` (%s)", ev.localIP, ev.localPort, ev.proto), Inline: true},
					{Name: "归属地 / ASN", Value: fmt.Sprintf("%s · %s", g.CountryName, g.ASNOrg), Inline: false},
				},
			})
		}
		row := EventRow{
			ID: evID, TS: start, LastTS: ev.ts, Hits: hits, Direction: dir, RemoteIP: ev.remoteIP, RemotePort: ev.remotePort,
			LocalIP: ev.localIP, LocalPort: ev.localPort, LocalHost: lHost, Proto: ev.proto, PktLen: ev.pktLen,
			CountryCode: g.CountryCode, CountryName: g.CountryName, ASNOrg: g.ASNOrg, Alias: alias,
			IsWatched: watched, IsBanned: e.isIPBanned(ev.remoteIP),
		}
		e.annotateEvent(&row, ev.ts)
		streamed = append(streamed, row)
	}
	_, _ = tx.Exec(`INSERT INTO settings(key, value) VALUES ('nflog_pos', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		fmt.Sprintf("%d:%d", e.nflogIno, endPos))
	commitErr := tx.Commit()
	e.dbMu.Unlock()
	if commitErr != nil {
		log.Printf("[nflog] commit failed at offset %d: %v", endPos, commitErr)
		return
	}
	e.bumpEventStats(hitsAdded, dayDelta)
	if len(pending) > 0 {
		go e.dispatchDiscord(pending)
	}

	if len(streamed) > 0 {
		if len(streamed) > 40 {
			streamed = streamed[len(streamed)-40:]
		}
		e.sse.broadcast("events", streamed)
	}
}

// restoreNflogPos resumes reading nflog.jsonl where the last run stopped. Without a saved position
// (first start of this version) it starts at the end, since older versions already ingested the file.
func (e *Engine) restoreNflogPos() {
	st, err := os.Stat(e.cfg.NflogPath)
	if err != nil {
		return
	}
	var ino uint64
	if sys, ok := st.Sys().(*syscall.Stat_t); ok {
		ino = sys.Ino
	}
	e.dbMu.Lock()
	var val string
	_ = e.db.QueryRow(`SELECT value FROM settings WHERE key = 'nflog_pos'`).Scan(&val)
	e.dbMu.Unlock()
	var savedIno uint64
	var savedPos int64
	if _, err := fmt.Sscanf(val, "%d:%d", &savedIno, &savedPos); err != nil {
		e.nflogIno, e.nflogPos = ino, st.Size()
		return
	}
	if savedIno == ino && savedPos <= st.Size() {
		e.nflogIno, e.nflogPos = ino, savedPos
	}
	// Different inode: the file rotated while we were down; nflogLoop starts the new one from 0.
}

func (e *Engine) nflogLoop() {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	rotTick := 0
	for {
		select {
		case <-e.stopCh:
			return
		case <-ticker.C:
			st, err := os.Stat(e.cfg.NflogPath)
			if err != nil {
				continue
			}
			var ino uint64
			if sys, ok := st.Sys().(*syscall.Stat_t); ok {
				ino = sys.Ino
			}
			if e.nflogIno != ino || st.Size() < e.nflogPos {
				e.nflogIno = ino
				e.nflogPos = 0
			}
			if st.Size() > e.nflogPos {
				f, err := os.Open(e.cfg.NflogPath)
				if err == nil {
					_, _ = f.Seek(e.nflogPos, io.SeekStart)
					buf := make([]byte, 1024*1024)
					n, _ := f.Read(buf)
					_ = f.Close()
					if n > 0 {
						chunk := buf[:n]
						if lastNL := bytes.LastIndexByte(chunk, '\n'); lastNL >= 0 {
							complete := chunk[:lastNL+1]
							e.nflogPos += int64(len(complete))
							e.processNflogLines(bytes.Split(complete, []byte("\n")), e.nflogPos)
						}
					}
				}
			}
			rotTick++
			if rotTick%240 == 0 { // every 60s: close expired merge windows, age out activity counters
				now := float64(time.Now().Unix())
				e.dbMu.Lock()
				for k, s := range e.merge {
					if now-s.start >= mergeWindow {
						delete(e.merge, k)
					}
				}
				e.dbMu.Unlock()
				e.act.prune(now)
			}
			// Auto-rotate nflog.jsonl if > 15MB every ~30s
			if rotTick%120 == 0 && st.Size() > 15*1024*1024 {
				_ = os.Rename(e.cfg.NflogPath, e.cfg.NflogPath+".1")
				_ = exec.Command("sh", "-c", "PID=$(pidof ulogd); [ -n \"$PID\" ] && kill -HUP $PID").Run()
			}
		}
	}
}

func (e *Engine) parseConntrackLine(line string) (LiveConn, flowKey, bool) {
	fields := strings.Fields(line)
	if len(fields) < 10 || (fields[0] != "ipv4" && fields[0] != "ipv6") {
		return LiveConn{}, flowKey{}, false
	}
	proto := strings.ToUpper(fields[2])
	var srcs, dsts []string
	var sports, dports []int
	var bytesList []int64
	state := ""
	for _, p := range fields[4:] {
		if idx := strings.IndexByte(p, '='); idx > 0 {
			k, v := p[:idx], p[idx+1:]
			switch k {
			case "src":
				srcs = append(srcs, v)
			case "dst":
				dsts = append(dsts, v)
			case "sport":
				n, _ := strconv.Atoi(v)
				sports = append(sports, n)
			case "dport":
				n, _ := strconv.Atoi(v)
				dports = append(dports, n)
			case "bytes":
				n, _ := strconv.ParseInt(v, 10, 64)
				bytesList = append(bytesList, n)
			}
		} else {
			switch p {
			case "ESTABLISHED", "SYN_SENT", "SYN_RECV", "FIN_WAIT", "CLOSE_WAIT", "LAST_ACK", "TIME_WAIT", "CLOSE":
				state = p
			}
		}
	}
	if len(srcs) == 0 || len(dsts) == 0 {
		return LiveConn{}, flowKey{}, false
	}
	origSrc := normalizeIP(srcs[0])
	origDst := normalizeIP(dsts[0])
	if origSrc == "" || origDst == "" {
		return LiveConn{}, flowKey{}, false
	}
	srcExt := e.isValidExternalIP(origSrc)
	dstExt := e.isValidExternalIP(origDst)
	if srcExt == dstExt {
		return LiveConn{}, flowKey{}, false
	}
	var oSport, oDport int
	if len(sports) > 0 {
		oSport = sports[0]
	}
	if len(dports) > 0 {
		oDport = dports[0]
	}
	var oBytes, rBytes int64
	if len(bytesList) > 0 {
		oBytes = bytesList[0]
	}
	if len(bytesList) > 1 {
		rBytes = bytesList[1]
	}
	lc := LiveConn{Proto: proto, State: state}
	if lc.State == "" && proto == "UDP" {
		lc.State = "ACTIVE"
	}
	if srcExt {
		lc.Direction = "inbound_allowed"
		lc.RemoteIP, lc.RemotePort = origSrc, oSport
		lc.LocalIP, lc.LocalPort = origDst, oDport
		lc.BytesIn, lc.BytesOut = oBytes, rBytes
	} else {
		lc.Direction = "outbound"
		lc.RemoteIP, lc.RemotePort = origDst, oDport
		lc.LocalIP, lc.LocalPort = origSrc, oSport
		lc.BytesOut, lc.BytesIn = oBytes, rBytes
	}
	lc.LocalHost = e.resolveLocalHost(lc.LocalIP)
	return lc, flowKey{proto, origSrc, oSport, origDst, oDport}, true
}

func (e *Engine) conntrackLoop() {
	// 1s sampling so live speeds / connection list / globe are genuinely real-time;
	// byte deltas are batched into SQLite every 3 ticks to keep write load unchanged.
	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()
	type deltaInfo struct {
		dIn, dOut int64
		dir       string
		port      int
	}
	ipDeltas := make(map[string]deltaInfo)
	tick := 0
	for {
		select {
		case <-e.stopCh:
			return
		case <-ticker.C:
			tick++
			if tick%3 == 1 {
				e.refreshHostMeta()
			}
			f, err := os.Open("/proc/net/nf_conntrack")
			if err != nil {
				continue
			}
			now := float64(time.Now().UnixNano()) / 1e9
			newPrev := make(map[flowKey]prevCTVal, len(e.prevCT))
			var liveRows []LiveConn
			ipSpeed := make(map[string][2]float64)

			sc := bufio.NewScanner(f)
			buf := make([]byte, 0, 64*1024)
			sc.Buffer(buf, 512*1024)
			for sc.Scan() {
				lc, fk, ok := e.parseConntrackLine(sc.Text())
				if !ok {
					continue
				}
				newPrev[fk] = prevCTVal{bIn: lc.BytesIn, bOut: lc.BytesOut, ts: now}
				var dIn, dOut int64
				var rxBps, txBps float64
				if prev, exists := e.prevCT[fk]; exists {
					dt := math.Max(0.5, now-prev.ts)
					if lc.BytesIn >= prev.bIn {
						dIn = lc.BytesIn - prev.bIn
						rxBps = math.Round((float64(dIn)/dt)*10) / 10
					}
					if lc.BytesOut >= prev.bOut {
						dOut = lc.BytesOut - prev.bOut
						txBps = math.Round((float64(dOut)/dt)*10) / 10
					}
				} else {
					dIn = lc.BytesIn
					dOut = lc.BytesOut
				}
				lc.RxBps = rxBps
				lc.TxBps = txBps
				liveRows = append(liveRows, lc)

				if dIn > 0 || dOut > 0 {
					pRef := lc.LocalPort
					if lc.Direction == "outbound" {
						pRef = lc.RemotePort
					}
					cur := ipDeltas[lc.RemoteIP]
					cur.dIn += dIn
					cur.dOut += dOut
					cur.dir = lc.Direction
					cur.port = pRef
					ipDeltas[lc.RemoteIP] = cur
				}
				sp := ipSpeed[lc.RemoteIP]
				sp[0] += rxBps
				sp[1] += txBps
				ipSpeed[lc.RemoteIP] = sp
			}
			_ = f.Close()
			e.prevCT = newPrev

			if tick%3 == 0 && len(ipDeltas) > 0 {
				e.dbMu.Lock()
				if tx, err := e.db.Begin(); err == nil {
					for rip, d := range ipDeltas {
						e.upsertProfileTx(tx, rip, now, d.dir, d.port, d.dIn, d.dOut, 0, false)
					}
					_ = tx.Commit()
				}
				e.dbMu.Unlock()
				ipDeltas = make(map[string]deltaInfo)
			}

			liveTotal := len(liveRows)
			liveInbound := 0
			for i := range liveRows {
				if liveRows[i].Direction == "inbound_allowed" {
					liveInbound++
				}
			}

			sort.Slice(liveRows, func(i, j int) bool {
				si := liveRows[i].RxBps + liveRows[i].TxBps
				sj := liveRows[j].RxBps + liveRows[j].TxBps
				if si != sj {
					return si > sj
				}
				if liveRows[i].Direction != liveRows[j].Direction {
					return liveRows[i].Direction == "inbound_allowed"
				}
				return (liveRows[i].BytesIn + liveRows[i].BytesOut) > (liveRows[j].BytesIn + liveRows[j].BytesOut)
			})
			if len(liveRows) > 500 {
				liveRows = liveRows[:500]
			}
			activeCCMap := make(map[string]CountrySpeed)
			for _, lc := range liveRows {
				if g := e.geo.Lookup(lc.RemoteIP); g.CountryCode != "" {
					cs := activeCCMap[g.CountryCode]
					cs.RxBps = math.Round((cs.RxBps+lc.RxBps)*10) / 10
					cs.TxBps = math.Round((cs.TxBps+lc.TxBps)*10) / 10
					cs.Conns++
					activeCCMap[g.CountryCode] = cs
				}
			}
			activeCCs := make([]string, 0, len(activeCCMap))
			for cc := range activeCCMap {
				activeCCs = append(activeCCs, cc)
			}
			sort.Strings(activeCCs)

			e.stateMu.Lock()
			e.liveConns = liveRows
			e.liveTotal = liveTotal
			e.liveInbound = liveInbound
			e.liveIPSpeed = ipSpeed
			e.activeCountries = activeCCs
			e.activeCountrySpeeds = activeCCMap
			e.stateMu.Unlock()
		}
	}
}

func (e *Engine) getIntSetting(key string, def int) int {
	e.dbMu.Lock()
	defer e.dbMu.Unlock()
	var val string
	if err := e.db.QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&val); err == nil {
		if n, err := strconv.Atoi(val); err == nil && n >= 0 {
			return n
		}
	}
	return def
}

func (e *Engine) getRetentionDays() int {
	if n := e.getIntSetting("retention_days", e.cfg.RetentionDays); n > 0 {
		return n
	}
	return e.cfg.RetentionDays
}

// pruneEvents applies retention (inbound: retention_days, outbound: outbound_retention_days)
// and hands the freed pages back to the filesystem.
func (e *Engine) pruneEvents() int64 {
	now := float64(time.Now().Unix())
	days := e.getRetentionDays()
	outDays := max(1, e.getIntSetting("outbound_retention_days", 14))
	var del int64
	e.dbMu.Lock()
	if r, err := e.db.Exec(`DELETE FROM events WHERE ts < ?`, now-float64(days*86400)); err == nil {
		n, _ := r.RowsAffected()
		del += n
	}
	if r, err := e.db.Exec(`DELETE FROM events WHERE direction = 'outbound' AND ts < ?`, now-float64(outDays*86400)); err == nil {
		n, _ := r.RowsAffected()
		del += n
	}
	_, _ = e.db.Exec(`DELETE FROM watch_alerts WHERE ts < ? AND acknowledged = 1`, now-float64(days*86400))
	_, _ = e.db.Exec(`PRAGMA incremental_vacuum`)
	_, _ = e.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	e.dbMu.Unlock()
	e.refreshEventStats(true)
	return del
}

func (e *Engine) maintenanceLoop() {
	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-e.stopCh:
			return
		case <-ticker.C:
			e.pruneEvents()
		}
	}
}

// ==================== HTTP API ====================

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func queryInt(r *http.Request, key string, def, minV, maxV int) int {
	s := r.URL.Query().Get(key)
	if s == "" {
		return def
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return def
	}
	if n < minV {
		return minV
	}
	if n > maxV {
		return maxV
	}
	return n
}

func (e *Engine) scanProfile(sc interface{ Scan(...any) error }) (IpProfile, error) {
	var p IpProfile
	var tagsJSON, portsJSON string
	var watched int
	err := sc.Scan(
		&p.IP, &p.IPVersion, &p.CountryCode, &p.CountryName, &p.ASN, &p.ASNOrg,
		&p.Category, &tagsJSON, &p.Alias, &p.Notes, &watched,
		&p.FirstSeen, &p.LastSeen, &p.LastDirection, &p.TotalEvents,
		&p.InboundAllowedCount, &p.InboundBlockedCount, &p.OutboundCount,
		&p.BytesIn, &p.BytesOut, &portsJSON,
	)
	if err != nil {
		return p, err
	}
	p.IsWatched = watched != 0
	_ = json.Unmarshal([]byte(tagsJSON), &p.Tags)
	if p.Tags == nil {
		p.Tags = []string{}
	}
	_ = json.Unmarshal([]byte(portsJSON), &p.LastPorts)
	if p.LastPorts == nil {
		p.LastPorts = []int{}
	}
	e.stateMu.RLock()
	sp := e.liveIPSpeed[p.IP]
	p.IsBanned = e.bans.hasHost(p.IP)
	if !p.IsBanned {
		if cover := e.bans.covering(p.IP); cover.IsValid() {
			p.IsBanned = true
			p.BanNetwork = cover.String()
		}
	}
	e.stateMu.RUnlock()
	p.LiveRxBps = sp[0]
	p.LiveTxBps = sp[1]
	return p, nil
}

func (e *Engine) handleOverview(w http.ResponseWriter, r *http.Request) {
	now := time.Now()
	h24 := float64(now.Unix() - 86400)

	var totalIPs, watchedIPs, unreadAlerts, totalEvents int
	todayCounts := map[string]int{"inbound_blocked": 0, "inbound_allowed": 0, "outbound": 0}
	type countryRow struct {
		CountryCode string `json:"country_code"`
		CountryName string `json:"country_name"`
		IPCount     int    `json:"ip_count"`
		Blocked     int    `json:"blocked"`
		Allowed     int    `json:"allowed"`
		Outbound    int    `json:"outbound"`
		TotalBytes  int64  `json:"total_bytes"`
	}
	type portRow struct {
		Port    int    `json:"port"`
		Proto   string `json:"proto"`
		Blocked int    `json:"blocked"`
		Allowed int    `json:"allowed"`
		Total   int    `json:"total"`
	}
	type catRow struct {
		Category string `json:"category"`
		Cnt      int    `json:"cnt"`
	}
	topCountries := []countryRow{}
	topPorts := []portRow{}
	catCounts := []catRow{}

	e.dbMu.Lock()
	_ = e.db.QueryRow(`SELECT COUNT(*) FROM ip_profiles`).Scan(&totalIPs)
	_ = e.db.QueryRow(`SELECT COUNT(*) FROM ip_profiles WHERE is_watched = 1`).Scan(&watchedIPs)
	_ = e.db.QueryRow(`SELECT COUNT(*) FROM watch_alerts WHERE acknowledged = 0`).Scan(&unreadAlerts)

	if rows, err := e.db.Query(`SELECT country_code, country_name, COUNT(*) AS ip_count,
		SUM(inbound_blocked_count), SUM(inbound_allowed_count), SUM(outbound_count), SUM(bytes_in + bytes_out)
		FROM ip_profiles GROUP BY country_code, country_name ORDER BY ip_count DESC LIMIT 50`); err == nil {
		for rows.Next() {
			var cr countryRow
			if rows.Scan(&cr.CountryCode, &cr.CountryName, &cr.IPCount, &cr.Blocked, &cr.Allowed, &cr.Outbound, &cr.TotalBytes) == nil {
				topCountries = append(topCountries, cr)
			}
		}
		rows.Close()
	}

	if rows, err := e.db.Query(`SELECT local_port, proto,
		SUM(CASE WHEN direction='inbound_blocked' THEN hits ELSE 0 END),
		SUM(CASE WHEN direction='inbound_allowed' THEN hits ELSE 0 END),
		SUM(hits) AS total
		FROM events WHERE ts >= ? AND direction IN ('inbound_blocked','inbound_allowed') AND local_port > 0
		GROUP BY local_port, proto ORDER BY total DESC LIMIT 12`, h24); err == nil {
		for rows.Next() {
			var pr portRow
			if rows.Scan(&pr.Port, &pr.Proto, &pr.Blocked, &pr.Allowed, &pr.Total) == nil {
				topPorts = append(topPorts, pr)
			}
		}
		rows.Close()
	}

	if rows, err := e.db.Query(`SELECT category, COUNT(*) FROM ip_profiles GROUP BY category ORDER BY COUNT(*) DESC`); err == nil {
		for rows.Next() {
			var c catRow
			if rows.Scan(&c.Category, &c.Cnt) == nil {
				catCounts = append(catCounts, c)
			}
		}
		rows.Close()
	}
	e.dbMu.Unlock()

	e.stateMu.RLock()
	wan := e.wanMeta
	tp := append([]ThroughputPoint(nil), e.throughputHist...)
	activeConns := e.liveTotal
	activeIn := e.liveInbound
	activeCountries := append([]string(nil), e.activeCountries...)
	activeSpeeds := make(map[string]CountrySpeed, len(e.activeCountrySpeeds))
	for k, v := range e.activeCountrySpeeds {
		activeSpeeds[k] = v
	}
	bannedCount := e.bans.count()
	e.stateMu.RUnlock()
	if activeCountries == nil {
		activeCountries = []string{}
	}
	totalEvents, todayCounts = e.eventStats()

	writeJSON(w, 200, map[string]any{
		"wan":                   wan,
		"throughput_history":    tp,
		"active_connections":    activeConns,
		"active_inbound":        activeIn,
		"active_outbound":       activeConns - activeIn,
		"active_countries":      activeCountries,
		"active_country_speeds": activeSpeeds,
		"total_ips":             totalIPs,
		"watched_ips":           watchedIPs,
		"banned_count":          bannedCount,
		"unread_alerts":         unreadAlerts,
		"total_events":          totalEvents,
		"today_counts":          todayCounts,
		"top_countries":         topCountries,
		"top_inbound_ports":     topPorts,
		"category_counts":       catCounts,
	})
}

func (e *Engine) handleLive(w http.ResponseWriter, r *http.Request) {
	dir := r.URL.Query().Get("direction")
	if dir == "" {
		dir = "all"
	}
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("search")))
	watchedOnly := r.URL.Query().Get("watched_only") == "true"
	limit := queryInt(r, "limit", 200, 10, 500)

	e.stateMu.RLock()
	conns := append([]LiveConn(nil), e.liveConns...)
	wan := e.wanMeta
	e.stateMu.RUnlock()

	type miniProf struct {
		cc, cname, org, cat, alias string
		asn                        int
		tags                       []string
		watched                    bool
	}
	profs := make(map[string]miniProf)
	if len(conns) > 0 {
		ipSet := make(map[string]struct{})
		var args []any
		var ph []string
		for _, c := range conns {
			if _, ok := ipSet[c.RemoteIP]; !ok {
				ipSet[c.RemoteIP] = struct{}{}
				args = append(args, c.RemoteIP)
				ph = append(ph, "?")
			}
		}
		e.dbMu.Lock()
		rows, err := e.db.Query(fmt.Sprintf(`SELECT ip, country_code, country_name, asn, asn_org, category, alias, tags, is_watched FROM ip_profiles WHERE ip IN (%s)`, strings.Join(ph, ",")), args...)
		if err == nil {
			for rows.Next() {
				var ip, cc, cname, org, cat, alias, tagsJ string
				var asn, wt int
				if rows.Scan(&ip, &cc, &cname, &asn, &org, &cat, &alias, &tagsJ, &wt) == nil {
					var tags []string
					_ = json.Unmarshal([]byte(tagsJ), &tags)
					if tags == nil {
						tags = []string{}
					}
					profs[ip] = miniProf{cc, cname, org, cat, alias, asn, tags, wt != 0}
				}
			}
			rows.Close()
		}
		e.dbMu.Unlock()
	}

	nowF := float64(time.Now().Unix())
	enriched := []LiveConn{}
	for _, c := range conns {
		if dir != "all" && c.Direction != dir {
			continue
		}
		if p, ok := profs[c.RemoteIP]; ok {
			c.CountryCode, c.CountryName, c.ASN, c.ASNOrg = p.cc, p.cname, p.asn, p.org
			c.Category, c.Alias, c.Tags, c.IsWatched = p.cat, p.alias, p.tags, p.watched
		} else {
			g := e.geo.Lookup(c.RemoteIP)
			c.CountryCode, c.CountryName, c.ASN, c.ASNOrg = g.CountryCode, g.CountryName, g.ASN, g.ASNOrg
			c.Category = "uncategorized"
			c.Tags = []string{}
		}
		if watchedOnly && !c.IsWatched {
			continue
		}
		if q != "" {
			hay := strings.ToLower(fmt.Sprintf("%s %s %s %s %s %s %d %d %s", c.RemoteIP, c.LocalIP, c.LocalHost, c.Alias, c.CountryName, c.ASNOrg, c.LocalPort, c.RemotePort, strings.Join(c.Tags, " ")))
			if !strings.Contains(hay, q) {
				continue
			}
		}
		c.IsBanned = e.isIPBanned(c.RemoteIP)
		e.annotateConn(&c, nowF)
		enriched = append(enriched, c)
		if len(enriched) >= limit {
			break
		}
	}

	recentEvents := []EventRow{}
	e.dbMu.Lock()
	rows, err := e.db.Query(`SELECT e.id, e.ts, e.direction, e.remote_ip, e.remote_port, e.local_ip, e.local_port,
		e.local_host, e.proto, e.iface_in, e.iface_out, e.bytes_in, e.bytes_out, e.pkt_len, e.hits, e.last_ts,
		COALESCE(p.country_code,''), COALESCE(p.country_name,'未知'), COALESCE(p.asn_org,''),
		COALESCE(p.alias,''), COALESCE(p.category,'uncategorized'), COALESCE(p.is_watched,0)
		FROM events e LEFT JOIN ip_profiles p ON e.remote_ip = p.ip ORDER BY e.ts DESC LIMIT 40`)
	if err == nil {
		for rows.Next() {
			var ev EventRow
			var wt int
			if rows.Scan(&ev.ID, &ev.TS, &ev.Direction, &ev.RemoteIP, &ev.RemotePort, &ev.LocalIP, &ev.LocalPort,
				&ev.LocalHost, &ev.Proto, &ev.IfaceIn, &ev.IfaceOut, &ev.BytesIn, &ev.BytesOut, &ev.PktLen, &ev.Hits, &ev.LastTS,
				&ev.CountryCode, &ev.CountryName, &ev.ASNOrg, &ev.Alias, &ev.Category, &wt) == nil {
				ev.IsWatched = wt != 0
				ev.IsBanned = e.isIPBanned(ev.RemoteIP)
				e.annotateEvent(&ev, nowF)
				recentEvents = append(recentEvents, ev)
			}
		}
		rows.Close()
	}
	e.dbMu.Unlock()

	writeJSON(w, 200, map[string]any{"wan": wan, "connections": enriched, "recent_events": recentEvents})
}

func (e *Engine) handleIPsList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	dir := q.Get("direction")
	cat := q.Get("category")
	tag := q.Get("tag")
	country := q.Get("country")
	watchedOnly := q.Get("watched_only") == "true"
	search := strings.TrimSpace(q.Get("search"))
	sortKey := q.Get("sort")
	page := queryInt(r, "page", 1, 1, 100000)
	pageSize := queryInt(r, "page_size", 50, 10, 200)

	where := []string{"1=1"}
	var args []any
	switch dir {
	case "inbound_any":
		where = append(where, "(inbound_allowed_count > 0 OR inbound_blocked_count > 0)")
	case "inbound_allowed":
		where = append(where, "inbound_allowed_count > 0")
	case "inbound_blocked":
		where = append(where, "inbound_blocked_count > 0")
	case "outbound":
		where = append(where, "outbound_count > 0")
	}
	if cat != "" && cat != "all" {
		where = append(where, "category = ?")
		args = append(args, cat)
	}
	if watchedOnly {
		where = append(where, "is_watched = 1")
	}
	if country != "" {
		where = append(where, "(country_code = ? OR country_name = ?)")
		args = append(args, country, country)
	}
	if tag != "" {
		where = append(where, "tags LIKE ?")
		args = append(args, "%\""+tag+"\"%")
	}
	if search != "" {
		like := "%" + search + "%"
		where = append(where, "(ip LIKE ? OR alias LIKE ? OR notes LIKE ? OR asn_org LIKE ? OR country_name LIKE ? OR tags LIKE ?)")
		args = append(args, like, like, like, like, like, like)
	}

	orderMap := map[string]string{
		"last_seen":       "last_seen DESC",
		"first_seen":      "first_seen DESC",
		"total_events":    "total_events DESC",
		"bytes_total":     "(bytes_in + bytes_out) DESC",
		"inbound_blocked": "inbound_blocked_count DESC, last_seen DESC",
		"inbound_allowed": "inbound_allowed_count DESC, last_seen DESC",
		"outbound":        "outbound_count DESC, last_seen DESC",
	}
	orderBy := orderMap[sortKey]
	if orderBy == "" {
		orderBy = "last_seen DESC"
	}
	whereSQL := strings.Join(where, " AND ")
	offset := (page - 1) * pageSize

	var total int
	items := []IpProfile{}
	e.dbMu.Lock()
	_ = e.db.QueryRow("SELECT COUNT(*) FROM ip_profiles WHERE "+whereSQL, args...).Scan(&total)
	rows, err := e.db.Query("SELECT ip, ip_version, country_code, country_name, asn, asn_org, category, tags, alias, notes, is_watched, first_seen, last_seen, last_direction, total_events, inbound_allowed_count, inbound_blocked_count, outbound_count, bytes_in, bytes_out, last_ports FROM ip_profiles WHERE "+whereSQL+" ORDER BY "+orderBy+" LIMIT ? OFFSET ?", append(args, pageSize, offset)...)
	if err == nil {
		for rows.Next() {
			if p, err := e.scanProfile(rows); err == nil {
				items = append(items, p)
			}
		}
		rows.Close()
	}
	e.dbMu.Unlock()

	writeJSON(w, 200, map[string]any{"total": total, "page": page, "page_size": pageSize, "items": items})
}

func (e *Engine) handleIPItem(w http.ResponseWriter, r *http.Request) {
	rawIP := strings.TrimPrefix(r.URL.Path, "/api/ips/")
	ipNorm := normalizeIP(rawIP)
	if ipNorm == "" {
		writeJSON(w, 400, map[string]string{"detail": "Invalid IP address"})
		return
	}

	if r.Method == http.MethodPatch {
		var body struct {
			Category  *string   `json:"category"`
			Alias     *string   `json:"alias"`
			Notes     *string   `json:"notes"`
			Tags      *[]string `json:"tags"`
			IsWatched *bool     `json:"is_watched"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, 400, map[string]string{"detail": "Invalid JSON"})
			return
		}
		e.dbMu.Lock()
		var exists string
		if e.db.QueryRow(`SELECT ip FROM ip_profiles WHERE ip = ?`, ipNorm).Scan(&exists) == sql.ErrNoRows {
			g := e.geo.Lookup(ipNorm)
			now := float64(time.Now().Unix())
			ipVer := 4
			if strings.Contains(ipNorm, ":") {
				ipVer = 6
			}
			_, _ = e.db.Exec(`INSERT INTO ip_profiles (ip, ip_version, country_code, country_name, asn, asn_org, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				ipNorm, ipVer, g.CountryCode, g.CountryName, g.ASN, g.ASNOrg, now, now)
		}
		var sets []string
		var args []any
		if body.Category != nil {
			c := strings.TrimSpace(*body.Category)
			if c == "" {
				c = "uncategorized"
			}
			sets = append(sets, "category = ?")
			args = append(args, c)
		}
		if body.Alias != nil {
			sets = append(sets, "alias = ?")
			args = append(args, strings.TrimSpace(*body.Alias))
		}
		if body.Notes != nil {
			sets = append(sets, "notes = ?")
			args = append(args, strings.TrimSpace(*body.Notes))
		}
		if body.Tags != nil {
			seen := make(map[string]struct{})
			var clean []string
			for _, t := range *body.Tags {
				t = strings.TrimSpace(t)
				if t != "" {
					if _, ok := seen[t]; !ok {
						seen[t] = struct{}{}
						clean = append(clean, t)
					}
				}
			}
			sort.Strings(clean)
			if clean == nil {
				clean = []string{}
			}
			tb, _ := json.Marshal(clean)
			sets = append(sets, "tags = ?")
			args = append(args, string(tb))
		}
		if body.IsWatched != nil {
			v := 0
			if *body.IsWatched {
				v = 1
			}
			sets = append(sets, "is_watched = ?")
			args = append(args, v)
		}
		if len(sets) > 0 {
			args = append(args, ipNorm)
			_, _ = e.db.Exec("UPDATE ip_profiles SET "+strings.Join(sets, ", ")+" WHERE ip = ?", args...)
		}
		row := e.db.QueryRow(`SELECT ip, ip_version, country_code, country_name, asn, asn_org, category, tags, alias, notes, is_watched, first_seen, last_seen, last_direction, total_events, inbound_allowed_count, inbound_blocked_count, outbound_count, bytes_in, bytes_out, last_ports FROM ip_profiles WHERE ip = ?`, ipNorm)
		p, err := e.scanProfile(row)
		e.dbMu.Unlock()
		if err != nil {
			writeJSON(w, 404, map[string]string{"detail": "IP not found"})
			return
		}
		writeJSON(w, 200, p)
		return
	}

	// GET detail
	dir := r.URL.Query().Get("direction")
	if dir == "" {
		dir = "all"
	}
	d, err := e.loadIPDetail(ipNorm, dir, queryInt(r, "page", 1, 1, 100000), queryInt(r, "page_size", 100, 10, 500))
	if err != nil {
		writeJSON(w, 404, map[string]string{"detail": "IP not found"})
		return
	}
	writeJSON(w, 200, d)
}

type portStat struct {
	Port      int    `json:"port"`
	Proto     string `json:"proto"`
	Direction string `json:"direction"`
	Cnt       int    `json:"cnt"`
	Reply     bool   `json:"reply,omitempty"` // port = the remote service port we connect to
}

type localHostStat struct {
	LocalIP   string `json:"local_ip"`
	LocalHost string `json:"local_host"`
	Cnt       int    `json:"cnt"`
}

type ipDetail struct {
	Profile        IpProfile       `json:"profile"`
	Active         []LiveConn      `json:"active_connections"`
	PortStats      []portStat      `json:"port_stats"`
	LocalHosts     []localHostStat `json:"local_hosts"`
	EventsTotal    int             `json:"events_total"`
	EventsPage     int             `json:"events_page"`
	EventsPageSize int             `json:"events_page_size"`
	Events         []EventRow      `json:"events"`
	Threats        []string        `json:"threats"`
	ScanPorts      int             `json:"scan_ports"`
}

func (e *Engine) loadIPDetail(ipNorm, dir string, page, pageSize int) (*ipDetail, error) {
	e.dbMu.Lock()
	row := e.db.QueryRow(`SELECT ip, ip_version, country_code, country_name, asn, asn_org, category, tags, alias, notes, is_watched, first_seen, last_seen, last_direction, total_events, inbound_allowed_count, inbound_blocked_count, outbound_count, bytes_in, bytes_out, last_ports FROM ip_profiles WHERE ip = ?`, ipNorm)
	prof, err := e.scanProfile(row)
	if err != nil {
		e.dbMu.Unlock()
		return nil, err
	}
	d := &ipDetail{Profile: prof, EventsPage: page, EventsPageSize: pageSize,
		Active: []LiveConn{}, PortStats: []portStat{}, LocalHosts: []localHostStat{}, Events: []EventRow{}}
	where := "remote_ip = ?"
	args := []any{ipNorm}
	if dir != "all" {
		where += " AND direction = ?"
		args = append(args, dir)
	}
	_ = e.db.QueryRow("SELECT COUNT(*) FROM events WHERE "+where, args...).Scan(&d.EventsTotal)
	nowF := float64(time.Now().Unix())
	if rows, err := e.db.Query("SELECT id, ts, direction, remote_ip, remote_port, local_ip, local_port, local_host, proto, iface_in, iface_out, bytes_in, bytes_out, pkt_len, hits, last_ts FROM events WHERE "+where+" ORDER BY ts DESC LIMIT ? OFFSET ?", append(args, pageSize, (page-1)*pageSize)...); err == nil {
		for rows.Next() {
			var ev EventRow
			if rows.Scan(&ev.ID, &ev.TS, &ev.Direction, &ev.RemoteIP, &ev.RemotePort, &ev.LocalIP, &ev.LocalPort, &ev.LocalHost, &ev.Proto, &ev.IfaceIn, &ev.IfaceOut, &ev.BytesIn, &ev.BytesOut, &ev.PktLen, &ev.Hits, &ev.LastTS) == nil {
				e.annotateEvent(&ev, nowF)
				d.Events = append(d.Events, ev)
			}
		}
		rows.Close()
	}

	// Blocked stragglers of our own outbound connections land on random local ports; group them
	// under the remote service port they came from instead of listing each local port.
	if rows, err := e.db.Query(`WITH outp AS (
			SELECT DISTINCT proto, remote_port FROM events WHERE remote_ip = ? AND direction = 'outbound'),
		ev AS (
			SELECT direction, proto, local_port, remote_port, hits,
				(direction = 'inbound_blocked' AND local_port >= 1024 AND remote_port > 0
					AND (proto, remote_port) IN (SELECT proto, remote_port FROM outp)) AS reply
			FROM events WHERE remote_ip = ?)
		SELECT CASE WHEN direction = 'outbound' OR reply THEN remote_port ELSE local_port END AS port,
			proto, direction, reply, SUM(hits) AS n
		FROM ev GROUP BY port, proto, direction, reply ORDER BY n DESC LIMIT 20`, ipNorm, ipNorm); err == nil {
		for rows.Next() {
			var ps portStat
			if rows.Scan(&ps.Port, &ps.Proto, &ps.Direction, &ps.Reply, &ps.Cnt) == nil {
				d.PortStats = append(d.PortStats, ps)
			}
		}
		rows.Close()
	}

	if rows, err := e.db.Query(`SELECT local_ip, MAX(local_host), SUM(hits) AS n FROM events WHERE remote_ip = ? AND local_ip != '' GROUP BY local_ip ORDER BY n DESC LIMIT 15`, ipNorm); err == nil {
		for rows.Next() {
			var lh localHostStat
			if rows.Scan(&lh.LocalIP, &lh.LocalHost, &lh.Cnt) == nil {
				d.LocalHosts = append(d.LocalHosts, lh)
			}
		}
		rows.Close()
	}
	e.dbMu.Unlock()

	_, _, d.ScanPorts = e.act.inbound(ipNorm, "TCP", 0, nowF)
	e.stateMu.RLock()
	for _, c := range e.liveConns {
		if c.RemoteIP == ipNorm {
			d.Active = append(d.Active, c)
		}
	}
	e.stateMu.RUnlock()
	d.Threats = e.intel.lookup(ipNorm)
	return d, nil
}

func (e *Engine) handleIPsBatch(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IPs       []string `json:"ips"`
		Category  *string  `json:"category"`
		AddTag    *string  `json:"add_tag"`
		IsWatched *bool    `json:"is_watched"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, 400, map[string]string{"detail": "Invalid JSON"})
		return
	}
	var cleanIPs []string
	for _, x := range body.IPs {
		if ip := normalizeIP(x); ip != "" {
			cleanIPs = append(cleanIPs, ip)
		}
	}
	e.dbMu.Lock()
	if tx, err := e.db.Begin(); err == nil {
		for _, ip := range cleanIPs {
			var tagsJ string
			if tx.QueryRow(`SELECT tags FROM ip_profiles WHERE ip = ?`, ip).Scan(&tagsJ) != nil {
				continue
			}
			var sets []string
			var args []any
			if body.Category != nil {
				sets = append(sets, "category = ?")
				args = append(args, *body.Category)
			}
			if body.IsWatched != nil {
				v := 0
				if *body.IsWatched {
					v = 1
				}
				sets = append(sets, "is_watched = ?")
				args = append(args, v)
			}
			if body.AddTag != nil && strings.TrimSpace(*body.AddTag) != "" {
				var tags []string
				_ = json.Unmarshal([]byte(tagsJ), &tags)
				t := strings.TrimSpace(*body.AddTag)
				exists := false
				for _, x := range tags {
					if x == t {
						exists = true
						break
					}
				}
				if !exists {
					tags = append(tags, t)
					sort.Strings(tags)
				}
				tb, _ := json.Marshal(tags)
				sets = append(sets, "tags = ?")
				args = append(args, string(tb))
			}
			if len(sets) > 0 {
				args = append(args, ip)
				_, _ = tx.Exec("UPDATE ip_profiles SET "+strings.Join(sets, ", ")+" WHERE ip = ?", args...)
			}
		}
		_ = tx.Commit()
	}
	e.dbMu.Unlock()
	writeJSON(w, 200, map[string]int{"updated": len(cleanIPs)})
}

func (e *Engine) handleEvents(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	dir := q.Get("direction")
	if dir == "" {
		dir = "all"
	}
	remoteIP := strings.TrimSpace(q.Get("remote_ip"))
	localIP := strings.TrimSpace(q.Get("local_ip"))
	portStr := strings.TrimSpace(q.Get("port"))
	proto := strings.ToUpper(strings.TrimSpace(q.Get("proto")))
	hoursStr := strings.TrimSpace(q.Get("hours"))
	search := strings.TrimSpace(q.Get("search"))
	page := queryInt(r, "page", 1, 1, 100000)
	pageSize := queryInt(r, "page_size", 100, 10, 500)

	where := []string{"1=1"}
	var args []any
	if dir == "inbound_any" {
		where = append(where, "e.direction IN ('inbound_blocked','inbound_allowed')")
	} else if dir != "all" {
		where = append(where, "e.direction = ?")
		args = append(args, dir)
	}
	if remoteIP != "" {
		where = append(where, "e.remote_ip LIKE ?")
		args = append(args, "%"+remoteIP+"%")
	}
	if localIP != "" {
		where = append(where, "(e.local_ip LIKE ? OR e.local_host LIKE ?)")
		args = append(args, "%"+localIP+"%", "%"+localIP+"%")
	}
	if portStr != "" {
		if p, err := strconv.Atoi(portStr); err == nil {
			where = append(where, "(e.local_port = ? OR e.remote_port = ?)")
			args = append(args, p, p)
		}
	}
	if proto != "" {
		where = append(where, "e.proto = ?")
		args = append(args, proto)
	}
	if hoursStr != "" {
		if h, err := strconv.ParseFloat(hoursStr, 64); err == nil && h > 0 {
			where = append(where, "e.ts >= ?")
			args = append(args, float64(time.Now().Unix())-h*3600)
		}
	}
	if search != "" {
		like := "%" + search + "%"
		where = append(where, "(e.remote_ip LIKE ? OR e.local_ip LIKE ? OR e.local_host LIKE ? OR p.alias LIKE ? OR p.asn_org LIKE ? OR p.country_name LIKE ?)")
		args = append(args, like, like, like, like, like, like)
	}
	whereSQL := strings.Join(where, " AND ")
	offset := (page - 1) * pageSize

	var total int
	items := []EventRow{}
	nowF := float64(time.Now().Unix())
	e.dbMu.Lock()
	// Let SQLite count unfiltered rows directly instead of joining every profile under dbMu.
	if len(where) == 1 {
		_ = e.db.QueryRow("SELECT COUNT(*) FROM events").Scan(&total)
	} else {
		_ = e.db.QueryRow("SELECT COUNT(*) FROM events e LEFT JOIN ip_profiles p ON e.remote_ip = p.ip WHERE "+whereSQL, args...).Scan(&total)
	}
	rows, err := e.db.Query(`SELECT e.id, e.ts, e.direction, e.remote_ip, e.remote_port, e.local_ip, e.local_port,
		e.local_host, e.proto, e.iface_in, e.iface_out, e.bytes_in, e.bytes_out, e.pkt_len, e.hits, e.last_ts,
		COALESCE(p.country_code,''), COALESCE(p.country_name,'未知'), COALESCE(p.asn,0), COALESCE(p.asn_org,''),
		COALESCE(p.alias,''), COALESCE(p.category,'uncategorized'), COALESCE(p.tags,'[]'), COALESCE(p.is_watched,0)
		FROM events e LEFT JOIN ip_profiles p ON e.remote_ip = p.ip WHERE `+whereSQL+` ORDER BY e.ts DESC LIMIT ? OFFSET ?`, append(args, pageSize, offset)...)
	if err == nil {
		for rows.Next() {
			var ev EventRow
			var tagsJ string
			var wt int
			if rows.Scan(&ev.ID, &ev.TS, &ev.Direction, &ev.RemoteIP, &ev.RemotePort, &ev.LocalIP, &ev.LocalPort,
				&ev.LocalHost, &ev.Proto, &ev.IfaceIn, &ev.IfaceOut, &ev.BytesIn, &ev.BytesOut, &ev.PktLen, &ev.Hits, &ev.LastTS,
				&ev.CountryCode, &ev.CountryName, &ev.ASN, &ev.ASNOrg, &ev.Alias, &ev.Category, &tagsJ, &wt) == nil {
				_ = json.Unmarshal([]byte(tagsJ), &ev.Tags)
				if ev.Tags == nil {
					ev.Tags = []string{}
				}
				ev.IsWatched = wt != 0
				ev.IsBanned = e.isIPBanned(ev.RemoteIP)
				e.annotateEvent(&ev, nowF)
				items = append(items, ev)
			}
		}
		rows.Close()
	}
	e.dbMu.Unlock()

	writeJSON(w, 200, map[string]any{"total": total, "page": page, "page_size": pageSize, "items": items})
}

func (e *Engine) handleEventsExport(w http.ResponseWriter, r *http.Request) {
	dir := r.URL.Query().Get("direction")
	if dir == "" {
		dir = "all"
	}
	hours := 24.0
	if h, err := strconv.ParseFloat(r.URL.Query().Get("hours"), 64); err == nil && h > 0 {
		hours = h
	}
	where := []string{"e.ts >= ?"}
	args := []any{float64(time.Now().Unix()) - hours*3600}
	if dir == "inbound_any" {
		where = append(where, "e.direction IN ('inbound_blocked','inbound_allowed')")
	} else if dir != "all" {
		where = append(where, "e.direction = ?")
		args = append(args, dir)
	}

	var buf bytes.Buffer
	buf.WriteString("\xef\xbb\xbf")
	cw := csv.NewWriter(&buf)
	_ = cw.Write([]string{"时间", "最后一次", "次数", "流量类型", "外网IP", "外网端口", "内网/本机IP", "本地端口", "本地设备", "协议", "包长", "国家/地区", "运营商/ASN", "分类", "备注名"})
	dirLabel := map[string]string{"inbound_blocked": "外网入站·拦截", "inbound_allowed": "外网入站·放行", "outbound": "内网出站"}

	e.dbMu.Lock()
	rows, err := e.db.Query(`SELECT e.ts, e.last_ts, e.hits, e.direction, e.remote_ip, e.remote_port, e.local_ip, e.local_port, e.local_host, e.proto, e.pkt_len,
		COALESCE(p.country_name,''), COALESCE(p.asn_org,''), COALESCE(p.category,''), COALESCE(p.alias,'')
		FROM events e LEFT JOIN ip_profiles p ON e.remote_ip = p.ip WHERE `+strings.Join(where, " AND ")+` ORDER BY e.ts DESC LIMIT 50000`, args...)
	if err == nil {
		for rows.Next() {
			var ts, lts float64
			var d, rip, lip, lhost, proto, cname, org, cat, alias string
			var rport, lport, pkt, hits int
			if rows.Scan(&ts, &lts, &hits, &d, &rip, &rport, &lip, &lport, &lhost, &proto, &pkt, &cname, &org, &cat, &alias) == nil {
				tStr := time.Unix(int64(ts), 0).Format("2006-01-02 15:04:05")
				lbl := dirLabel[d]
				if lbl == "" {
					lbl = d
				}
				_ = cw.Write([]string{tStr, time.Unix(int64(max(ts, lts)), 0).Format("2006-01-02 15:04:05"), strconv.Itoa(hits), lbl, rip, strconv.Itoa(rport), lip, strconv.Itoa(lport), lhost, proto, strconv.Itoa(pkt), cname, org, cat, alias})
			}
		}
		rows.Close()
	}
	e.dbMu.Unlock()
	cw.Flush()

	fn := fmt.Sprintf("wan_events_%s.csv", time.Now().Format("20060102_150405"))
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, fn))
	_, _ = w.Write(buf.Bytes())
}

func (e *Engine) handleAlerts(w http.ResponseWriter, r *http.Request) {
	limit := queryInt(r, "limit", 100, 10, 500)
	type alertRow struct {
		ID           int64   `json:"id"`
		TS           float64 `json:"ts"`
		RemoteIP     string  `json:"remote_ip"`
		Direction    string  `json:"direction"`
		LocalPort    int     `json:"local_port"`
		RemotePort   int     `json:"remote_port"`
		Proto        string  `json:"proto"`
		Message      string  `json:"message"`
		Acknowledged int     `json:"acknowledged"`
		CountryName  string  `json:"country_name"`
		ASNOrg       string  `json:"asn_org"`
		Alias        string  `json:"alias"`
		Category     string  `json:"category"`
	}
	items := []alertRow{}
	e.dbMu.Lock()
	rows, err := e.db.Query(`SELECT a.id, a.ts, a.remote_ip, a.direction, a.local_port, a.remote_port, a.proto, a.message, a.acknowledged,
		COALESCE(p.country_name,'未知'), COALESCE(p.asn_org,''), COALESCE(p.alias,''), COALESCE(p.category,'uncategorized')
		FROM watch_alerts a LEFT JOIN ip_profiles p ON a.remote_ip = p.ip ORDER BY a.ts DESC LIMIT ?`, limit)
	if err == nil {
		for rows.Next() {
			var a alertRow
			if rows.Scan(&a.ID, &a.TS, &a.RemoteIP, &a.Direction, &a.LocalPort, &a.RemotePort, &a.Proto, &a.Message, &a.Acknowledged,
				&a.CountryName, &a.ASNOrg, &a.Alias, &a.Category) == nil {
				items = append(items, a)
			}
		}
		rows.Close()
	}
	e.dbMu.Unlock()
	writeJSON(w, 200, map[string]any{"items": items})
}

func (e *Engine) handleAlertsAck(w http.ResponseWriter, r *http.Request) {
	e.dbMu.Lock()
	_, _ = e.db.Exec(`UPDATE watch_alerts SET acknowledged = 1 WHERE acknowledged = 0`)
	e.dbMu.Unlock()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (e *Engine) handleSettings(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		var body struct {
			RetentionDays         *int  `json:"retention_days"`
			OutboundRetentionDays *int  `json:"outbound_retention_days"`
			IntelEnabled          *bool `json:"intel_enabled"`
		}
		okDays := func(p *int) bool { return p == nil || (*p >= 1 && *p <= 3650) }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || !okDays(body.RetentionDays) || !okDays(body.OutboundRetentionDays) {
			writeJSON(w, 400, map[string]string{"detail": "保留天数需在 1-3650 之间"})
			return
		}
		set := func(k, v string) {
			e.dbMu.Lock()
			_, _ = e.db.Exec(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, k, v)
			e.dbMu.Unlock()
		}
		if body.RetentionDays != nil {
			set("retention_days", strconv.Itoa(*body.RetentionDays))
		}
		if body.OutboundRetentionDays != nil {
			set("outbound_retention_days", strconv.Itoa(*body.OutboundRetentionDays))
		}
		if body.IntelEnabled != nil {
			v := "0"
			if *body.IntelEnabled {
				v = "1"
			}
			set("intel_enabled", v)
			e.intel.setEnabled(*body.IntelEnabled)
		}
		var del int64
		if body.RetentionDays != nil || body.OutboundRetentionDays != nil {
			del = e.pruneEvents()
		}
		writeJSON(w, 200, map[string]any{"ok": true, "deleted_events": del})
		return
	}
	var sz int64
	for _, suffix := range []string{"", "-wal"} {
		if st, err := os.Stat(e.dbPath + suffix); err == nil {
			sz += st.Size()
		}
	}
	writeJSON(w, 200, map[string]any{
		"retention_days":          e.getRetentionDays(),
		"outbound_retention_days": max(1, e.getIntSetting("outbound_retention_days", 14)),
		"db_size_bytes":           sz,
		"intel_enabled":           e.intel.isEnabled(),
		"intel":                   e.intel.snapshot(),
	})
}

func (e *Engine) handleIntelRefresh(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, 405, map[string]string{"detail": "POST only"})
		return
	}
	e.intel.refreshNow(true)
	writeJSON(w, 200, map[string]any{"ok": true})
}

func main() {
	cfg := Config{}
	flag.StringVar(&cfg.Listen, "listen", ":8088", "HTTP listen address")
	flag.StringVar(&cfg.DataDir, "data-dir", "/opt/docker/wan-tracker-data", "SQLite & GeoIP data directory")
	flag.StringVar(&cfg.WanIface, "wan-iface", "pppoe-wan", "WAN interface name")
	flag.StringVar(&cfg.NflogPath, "nflog-path", "/var/run/wan-tracker/nflog.jsonl", "ulogd nflog jsonl path")
	flag.StringVar(&cfg.CountryDB, "country-db", "/opt/docker/wan-tracker-data/Country.mmdb", "GeoLite2 Country MMDB path")
	flag.StringVar(&cfg.ASNDB, "asn-db", "/etc/openclash/ASN.mmdb", "ASN MMDB path")
	flag.IntVar(&cfg.RetentionDays, "retention-days", 60, "Default event retention days")
	flag.Func("host", "LAN device name as IP=name (repeatable)", func(v string) error {
		ip, name, ok := strings.Cut(v, "=")
		if ip = normalizeIP(strings.TrimSpace(ip)); !ok || ip == "" || strings.TrimSpace(name) == "" {
			return fmt.Errorf("want IP=name, got %q", v)
		}
		hostNames[ip] = strings.TrimSpace(name)
		return nil
	})
	flag.Parse()

	eng, err := NewEngine(cfg)
	if err != nil {
		log.Fatalf("init engine failed: %v", err)
	}
	eng.Start()

	mux := http.NewServeMux()
	mux.HandleFunc("/api/version", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, 200, map[string]string{"version": version})
	})
	mux.HandleFunc("/api/stream", eng.handleStream)
	mux.HandleFunc("/api/overview", eng.handleOverview)
	mux.HandleFunc("/api/live", eng.handleLive)
	mux.HandleFunc("/api/ips/batch", eng.handleIPsBatch)
	mux.HandleFunc("/api/ips/", eng.handleIPItem)
	mux.HandleFunc("/api/ips", eng.handleIPsList)
	mux.HandleFunc("/api/events/export", eng.handleEventsExport)
	mux.HandleFunc("/api/events", eng.handleEvents)
	mux.HandleFunc("/api/alerts/ack", eng.handleAlertsAck)
	mux.HandleFunc("/api/alerts", eng.handleAlerts)
	mux.HandleFunc("/api/bans/batch", eng.handleBansBatch)
	mux.HandleFunc("/api/scan-campaigns", eng.handleScanCampaigns)
	mux.HandleFunc("/api/bans/config", eng.handleBansConfig)
	mux.HandleFunc("/api/bans/", eng.handleBanItem)
	mux.HandleFunc("/api/bans", eng.handleBans)
	mux.HandleFunc("/api/notify/test", eng.handleNotifyTest)
	mux.HandleFunc("/api/notify", eng.handleNotify)
	mux.HandleFunc("/api/settings", eng.handleSettings)
	mux.HandleFunc("/api/intel/refresh", eng.handleIntelRefresh)
	mux.HandleFunc("/api/ai/test", eng.handleAITest)
	mux.HandleFunc("/api/ai/ip", eng.handleAIIP)
	mux.HandleFunc("/api/ai/digest", eng.handleAIDigest)
	mux.HandleFunc("/api/ai", eng.handleAI)
	mux.HandleFunc("/manifest.webmanifest", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
		_, _ = w.Write([]byte(`{"name":"WAN Tracker","short_name":"WAN Tracker","start_url":"/","display":"standalone","background_color":"#000000","theme_color":"#000000"}`))
	})

	staticSub, err := fs.Sub(embeddedStatic, "static")
	if err != nil {
		log.Fatalf("embedded static error: %v", err)
	}
	fileServer := http.FileServer(http.FS(staticSub))
	mux.Handle("/static/", http.StripPrefix("/static/", fileServer))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		b, err := fs.ReadFile(staticSub, "index.html")
		if err != nil {
			http.Error(w, "UI missing", 500)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(b)
	})

	srv := &http.Server{Addr: cfg.Listen, Handler: mux}
	go func() {
		log.Printf("wan-tracker listening on %s (data=%s wan=%s)", cfg.Listen, cfg.DataDir, cfg.WanIface)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("http server error: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh
	eng.Stop()
}
