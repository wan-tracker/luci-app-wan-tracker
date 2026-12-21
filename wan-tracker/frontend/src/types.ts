export type Direction = 'inbound_blocked' | 'inbound_allowed' | 'outbound';

export interface CategoryDef {
  id: string;
  label: string;
  color: string;
  chipColor: 'default' | 'accent' | 'success' | 'warning' | 'danger';
}

export interface WanMeta {
  iface: string;
  wan_ipv4: string;
  wan_ipv6: string;
  lan_ipv6: string;
  rx_bytes: number;
  tx_bytes: number;
  rx_bps: number;
  tx_bps: number;
  ts: number;
}

export interface ThroughputPoint {
  ts: number;
  rx_bps: number;
  tx_bps: number;
}

export interface CountryStat {
  country_code: string;
  country_name: string;
  ip_count: number;
  blocked: number;
  allowed: number;
  outbound: number;
  total_bytes: number;
}

export interface PortStat {
  port: number;
  proto: string;
  blocked: number;
  allowed: number;
  total: number;
}

export interface CountrySpeed {
  rx_bps: number;
  tx_bps: number;
  conns: number;
}

export interface OverviewResponse {
  wan: WanMeta;
  throughput_history: ThroughputPoint[];
  active_connections: number;
  active_inbound: number;
  active_outbound: number;
  active_countries?: string[];
  active_country_speeds?: Record<string, CountrySpeed>;
  total_ips: number;
  watched_ips: number;
  banned_count?: number;
  unread_alerts: number;
  total_events: number;
  today_counts: {
    inbound_blocked: number;
    inbound_allowed: number;
    outbound: number;
  };
  top_countries: CountryStat[];
  top_inbound_ports: PortStat[];
  category_counts: { category: string; cnt: number }[];
}

export interface IpProfile {
  ip: string;
  ip_version: number;
  country_code: string;
  country_name: string;
  asn: number;
  asn_org: string;
  category: string;
  tags: string[];
  alias: string;
  notes: string;
  is_watched: boolean;
  is_banned?: boolean;
  ban_network?: string;
  first_seen: number;
  last_seen: number;
  last_direction: Direction;
  total_events: number;
  inbound_allowed_count: number;
  inbound_blocked_count: number;
  outbound_count: number;
  bytes_in: number;
  bytes_out: number;
  last_ports: number[];
  live_rx_bps: number;
  live_tx_bps: number;
}

export interface EventItem {
  id: number;
  ts: number;
  direction: Direction;
  remote_ip: string;
  remote_port: number;
  local_ip: string;
  local_port: number;
  local_host: string;
  proto: string;
  iface_in: string;
  iface_out: string;
  bytes_in: number;
  bytes_out: number;
  pkt_len: number;
  country_code?: string;
  country_name?: string;
  asn?: number;
  asn_org?: string;
  alias?: string;
  category?: string;
  tags?: string[];
  is_watched?: boolean;
  is_banned?: boolean;
  hits?: number; // repeats merged into this row (10-minute window)
  last_ts?: number;
  threats?: string[];
  att_10m?: number;
  att_24h?: number;
  scan_ports?: number;
  fanout?: number;
  reply?: boolean; // blocked straggler of one of our own outbound connections
}

export interface LiveConnection {
  direction: Direction;
  proto: string;
  state: string;
  remote_ip: string;
  remote_port: number;
  local_ip: string;
  local_port: number;
  local_host: string;
  bytes_in: number;
  bytes_out: number;
  rx_bps: number;
  tx_bps: number;
  country_code: string;
  country_name: string;
  asn: number;
  asn_org: string;
  category: string;
  alias: string;
  tags: string[];
  is_watched: boolean;
  is_banned?: boolean;
  threats?: string[];
  att_10m?: number;
  att_24h?: number;
  scan_ports?: number;
  fanout?: number;
}

export interface IntelStatus {
  key: string;
  label: string;
  count: number;
  updated: number;
  error?: string;
}

export interface StorageSettings {
  retention_days: number;
  outbound_retention_days: number;
  db_size_bytes: number;
  intel_enabled: boolean;
  intel: IntelStatus[];
}

export interface IpDetailResponse {
  profile: IpProfile;
  active_connections: LiveConnection[];
  // reply rows: blocked stragglers grouped by the remote service port we connect to
  port_stats: { port: number; proto: string; direction: Direction; cnt: number; reply?: boolean }[];
  local_hosts: { local_ip: string; local_host: string; cnt: number }[];
  events_total: number;
  events_page: number;
  events_page_size: number;
  events: EventItem[];
  threats?: string[];
  scan_ports?: number;
}

export interface WatchAlert {
  id: number;
  ts: number;
  remote_ip: string;
  direction: Direction;
  local_port: number;
  remote_port: number;
  proto: string;
  message: string;
  acknowledged: number;
  country_name?: string;
  asn_org?: string;
  alias?: string;
  category?: string;
}

export interface BanRecord {
  ip: string;
  ip_version: number;
  reason: string;
  source: 'manual' | 'dropbear' | 'scan_auto' | string;
  created_at: number;
  expires_at: number;
  drop_packets: number;
  drop_bytes: number;
  country_code: string;
  country_name: string;
  asn: number;
  asn_org: string;
  alias: string;
  category: string;
}

export interface GuardConfig {
  dropbear_enabled: boolean;
  dropbear_max_retry: number;
  dropbear_window_min: number;
  dropbear_ban_hours: number;
  scan_enabled: boolean;
  scan_max_hits: number;
  scan_window_min: number;
  scan_ban_hours: number;
}

export interface DiscordConfig {
  discord_enabled: boolean;
  discord_webhook_set: boolean; // the router never sends the URL itself back
  discord_webhook_hint: string;
  discord_notify_watched: boolean;
  discord_notify_ban: boolean;
  discord_notify_inbound_allowed: boolean;
}

export type AIFormat = 'responses' | 'chat' | 'anthropic';

export interface AIConfig {
  ai_format: AIFormat;
  ai_base_url: string;
  ai_model: string;
  ai_key_set: boolean; // the key itself never leaves the router
  ai_key_hint: string;
  ai_digest_enabled: boolean;
  ai_digest_hour: number;
  ai_ready: boolean;
}

export type DigestLevel = 'normal' | 'attention' | 'action';

export interface DigestStats {
  window_start: string;
  window_end: string;
  generated_at: number;
  blocked_hits: number;
  blocked_ips: number;
  allowed_untrusted: number;
  allowed_untrusted_n: number;
  allowed_trusted: number;
  allowed_trusted_n: number;
  outbound_hits: number;
  outbound_ips: number;
  outbound_threat_ips: number;
  campaign_count: number;
  campaign_active: number;
  campaign_unbanned?: number;
  campaign_unbanned_ips?: number;
  new_bans: number;
  active_bans: number;
  watched_seen: number;
  new_ips: number;
}

export interface DigestReport {
  text: string;
  level: DigestLevel;
  stats: DigestStats;
  generated_at: number;
  sent: boolean;
  send_error?: string;
}

export interface CampaignNetwork {
  cidr: string;
  count: number;
  scanners: string[];
  outbound?: number;
  covered_by?: string;
}

export interface ScanCampaign {
  networks?: CampaignNetwork[];
  key: string; // "AS14061", or a /16 (IPv4) / /32 (IPv6) when the ASN is unknown
  asn: number;
  asn_org: string;
  country: string;
  ips: { ip: string; ports: number; hits: number; banned: boolean }[];
  ports: number; // distinct local ports probed by the whole group
  hits: number;
  first: number;
  last: number;
  active: boolean;
}
