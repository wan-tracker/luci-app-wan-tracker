import type { Direction } from './types';

// Heuristic "what is this inbound packet trying to do", from target port, source port,
// protocol, the sender's ASN and how many ports the same IP has been probing.

export type Risk = 'info' | 'low' | 'mid' | 'high';

export interface Intent {
  label: string;
  detail: string;
  risk: Risk;
  meta?: string; // short counter shown inside the badge, e.g. "340次/10分"
}

/** A stored event / live connection plus the facts the router attaches to it. */
export interface EventLike {
  direction: Direction;
  proto: string;
  local_port: number;
  remote_port?: number;
  asn_org?: string;
  threats?: string[]; // blocklists containing the remote IP
  att_10m?: number; // inbound: tries from this IP on this port, last 10 min
  att_24h?: number; // … last 24 h
  scan_ports?: number; // inbound: distinct TCP ports this IP hit in 24 h
  fanout?: number; // outbound: distinct remote IPs this LAN device hit on this port in 10 min
  reply?: boolean; // inbound blocked: comes from a remote port we connected out to (router-side check)
}

type Rule = [ports: number[], proto: '' | 'TCP' | 'UDP', label: string, detail: string, risk: Risk];

const RULES: Rule[] = [
  [[22, 2222, 22222], 'TCP', 'SSH 爆破', '尝试 SSH 登录：多为僵尸网络用 root/弱口令字典爆破，得手后植入挖矿或 DDoS 木马', 'mid'],
  [[23, 2323], 'TCP', 'Telnet 爆破', 'Mirai 类 IoT 僵尸网络在找默认密码的路由器/摄像头，抓去当肉鸡', 'mid'],
  [[21], 'TCP', 'FTP 探测', '探测 FTP 匿名登录或弱口令，用来窃取或上传文件', 'low'],
  [[25, 465, 587], 'TCP', '邮件中继探测', '看能不能借你的 SMTP 服务转发垃圾邮件', 'low'],
  [[110, 143, 993, 995], 'TCP', '邮箱爆破', '针对 POP3/IMAP 的口令爆破', 'low'],
  [[53], '', 'DNS 反射探测', '测试你是不是开放 DNS 解析器——可被借来做 DNS 反射放大 DDoS', 'low'],
  [[123], 'UDP', 'NTP 反射探测', '探测 NTP monlist 等放大接口，用于反射放大 DDoS', 'low'],
  [[161, 162], 'UDP', 'SNMP 探测', '用默认团体字 public 读取设备信息，也可被用于反射放大', 'low'],
  [[1900], 'UDP', 'SSDP 反射探测', '探测 UPnP/SSDP 响应，用于枚举设备或反射放大 DDoS', 'low'],
  [[389], 'UDP', 'CLDAP 反射探测', '探测 CLDAP 服务，放大倍数很高的 DDoS 反射源', 'low'],
  [[11211], '', 'Memcached 探测', '找未授权 Memcached：可读写缓存，也是放大倍数极高的反射源', 'mid'],
  [[17, 19, 111, 137, 3702, 5353, 5683, 10001], 'UDP', '反射放大探测', '探测 chargen/portmap/NetBIOS/WS-Discovery/mDNS/CoAP 等可被滥用做反射放大的服务', 'low'],
  [[135, 139, 445], 'TCP', 'SMB 漏洞利用', '扫描 Windows 文件共享/RPC：永恒之蓝类漏洞、勒索蠕虫传播的入口', 'mid'],
  [[3389], '', 'RDP 爆破', '尝试远程桌面登录，勒索团伙入侵 Windows 的常用手法', 'mid'],
  [[5900, 5901, 5902, 5903], 'TCP', 'VNC 爆破', '寻找无密码或弱口令的 VNC 远程桌面', 'mid'],
  [[80, 81, 3000, 5000, 7001, 8000, 8001, 8008, 8080, 8081, 8088, 8090, 8888, 9000, 9090, 10000], 'TCP', 'Web 漏洞扫描', '探测 HTTP 服务：爬管理后台、试已知 CVE（路由器/NAS/OA/WebLogic 等）、找配置泄露', 'low'],
  [[443, 4443, 5001, 8443, 9443], 'TCP', 'HTTPS 测绘', '握手收集 TLS 证书/指纹，或扫描 HTTPS 管理面板漏洞', 'low'],
  [[1433], 'TCP', 'MSSQL 爆破', '爆破 SQL Server sa 账户，得手后执行系统命令植入木马', 'mid'],
  [[3306], 'TCP', 'MySQL 爆破', '爆破 MySQL root 弱口令，用于拖库或删库勒索', 'mid'],
  [[5432], 'TCP', 'PostgreSQL 爆破', '爆破 postgres 弱口令，挖矿木马的常见入口', 'mid'],
  [[1521, 5984, 8086, 9042], 'TCP', '数据库探测', '探测 Oracle/CouchDB/InfluxDB/Cassandra 等数据库是否暴露', 'low'],
  [[6379], 'TCP', 'Redis 未授权', '利用未授权 Redis 写入 SSH 公钥或计划任务，典型挖矿木马入口', 'mid'],
  [[27017], 'TCP', 'MongoDB 未授权', '寻找无密码 MongoDB，拖库后删库勒索', 'mid'],
  [[9200, 9300], 'TCP', 'ES 未授权', '寻找未授权 Elasticsearch 拖取数据', 'mid'],
  [[2375, 2376], 'TCP', 'Docker API 利用', '寻找暴露的 Docker API，直接起容器挖矿或逃逸到宿主机', 'high'],
  [[2379, 6443, 10250], 'TCP', 'K8s 未授权', '寻找暴露的 Kubernetes API/kubelet/etcd，接管集群', 'mid'],
  [[5555], 'TCP', 'ADB 植入', '寻找开着 ADB 调试的安卓设备/电视盒子，推送挖矿或僵尸程序', 'mid'],
  [[7547], 'TCP', 'TR-069 利用', '利用光猫/路由器远程管理协议 (CWMP) 漏洞控制设备', 'mid'],
  [[5431, 37215, 49152, 52869], 'TCP', '路由器漏洞利用', '华为 HG532、Realtek UPnP 等路由器远程命令执行漏洞，Mirai 变种常用', 'mid'],
  [[8291, 8728, 8729], 'TCP', 'MikroTik 利用', '针对 MikroTik Winbox/API 的漏洞与弱口令', 'mid'],
  [[554, 8554], '', '摄像头拉流探测', '寻找可以直接拉 RTSP 视频流的网络摄像头', 'low'],
  [[9527, 34567, 37777], 'TCP', '监控设备漏洞', '针对大华/雄迈等 NVR 摄像头的默认口令与漏洞', 'mid'],
  [[1883, 8883], 'TCP', 'MQTT 未授权', '寻找未授权 IoT 消息总线，窃听或下发指令', 'low'],
  [[102, 502, 20000, 44818, 47808], '', '工控协议测绘', 'Modbus/S7/DNP3/EtherNet-IP/BACnet 工控设备测绘', 'low'],
  [[1080, 3128, 8118], 'TCP', '开放代理探测', '看能否借你的 IP 当代理跳板（刷量、隐藏攻击来源）', 'low'],
  [[500, 1194, 1701, 1723, 4500, 51820], '', 'VPN 探测', 'IPsec/L2TP/PPTP/OpenVPN/WireGuard 指纹与口令探测', 'low'],
  [[5060, 5061], '', 'SIP 盗打探测', '扫描 VoIP 网关，爆破分机后盗打国际长途', 'low'],
  [[873], 'TCP', 'rsync 未授权', '寻找无口令 rsync 模块，直接下载整个目录', 'low'],
  [[2049], '', 'NFS 探测', '寻找对外开放的 NFS 共享', 'low'],
  [[9100], 'TCP', '打印机探测', '探测 RAW 打印端口，可乱打印或读取打印机信息', 'low'],
  [[25565], 'TCP', 'MC 服务器扫描', '扫描 Minecraft 服务器（收集服务器列表或爆破 RCON）', 'low'],
  [[1234, 4444, 6666, 6667, 31337], 'TCP', '后门端口探测', '寻找已被植入木马的主机或 IRC 僵尸网络控制端口', 'mid'],
  [[3478, 3479, 19302], 'UDP', 'STUN 打洞', '音视频通话/P2P 的 NAT 穿透包', 'info'],
  [[6881, 6882, 6883, 6884, 6885, 6886, 6887, 6888, 6889], '', 'BT/DHT 连入', 'BitTorrent 节点尝试连入，通常是内网有设备在跑 BT/PCDN', 'info'],
  [[41641], 'UDP', 'Tailscale 打洞', 'Tailscale 节点之间的 NAT 穿透包', 'info'],
];

const BY_PORT = new Map<string, Rule>();
for (const r of RULES) for (const p of r[0]) BY_PORT.set(`${r[1]}:${p}`, r);
const lookup = (proto: string, port: number) => BY_PORT.get(`${proto}:${port}`) || BY_PORT.get(`:${port}`);

// Source ports of common services: a packet *from* these to one of our high ports is almost always a
// reply that arrived after conntrack forgot the session (DNS timeout, closed HTTPS/QUIC, …).
const REPLY_FROM: Record<number, string> = {
  53: 'DNS', 80: 'HTTP', 123: 'NTP', 443: 'HTTPS/QUIC', 853: 'DoT', 993: 'IMAPS', 3478: 'STUN', 5223: '推送服务', 5228: 'Google 推送', 8080: 'HTTP', 8443: 'HTTPS',
};

// Public internet-measurement / research scanners.
const RESEARCH =
  /censys|shodan|shadowserver|palo alto|driftnet|onyphe|internet measurement|stretchoid|binaryedge|recyber|criminal ?ip|leakix|alpha strike|bitsight|modat|rapid7|securitytrails|netscout|cyber ?resilience|internet[- ]census|academ|universit/i;

const RISKS: Risk[] = ['info', 'low', 'mid', 'high'];
const bump = (r: Risk): Risk => RISKS[Math.min(3, RISKS.indexOf(r) + 1)];
const atLeast = (r: Risk, min: Risk): Risk => (RISKS.indexOf(r) < RISKS.indexOf(min) ? min : r);
export const riskRank = (r: Risk) => RISKS.indexOf(r);

// Blocklists the router matches remote IPs against (keys from /api/settings → intel).
const spamhausDrop = {
  short: 'Spamhaus',
  text: '该 IP 所属网段被 Spamhaus DROP 列为被劫持或用于恶意活动的网段',
  inRisk: 'high',
  outRisk: 'high',
} as const;
const THREATS: Record<string, { short: string; text: string; inRisk: Risk; outRisk: Risk }> = {
  spamhaus_drop_v4: spamhausDrop,
  spamhaus_drop_v6: spamhausDrop,
  firehol_l1: {
    short: '黑名单',
    text: '该 IP 在 FireHOL Level 1 名单里（Spamhaus DROP、DShield、Feodo 等汇总的恶意/被劫持网段）',
    inRisk: 'mid',
    outRisk: 'high',
  },
  firehol_l2: {
    short: '近期攻击源',
    text: '该 IP 在 FireHOL Level 2 名单里（blocklist.de、DShield 等近 48 小时记录到的攻击源）',
    inRisk: 'mid',
    outRisk: 'mid',
  },
  tor: { short: 'Tor', text: '该 IP 是 Tor 网络节点', inRisk: 'low', outRisk: 'mid' },
};
export const THREAT_LABEL: Record<string, string> = {
  spamhaus_drop_v4: 'Spamhaus DROP IPv4',
  spamhaus_drop_v6: 'Spamhaus DROP IPv6',
  firehol_l1: 'FireHOL L1',
  firehol_l2: 'FireHOL L2',
  tor: 'Tor 节点',
};

function withThreats(base: Intent, threats: string[] | undefined, outbound: boolean): Intent {
  const hits = (threats || []).filter((k) => THREATS[k]);
  if (!hits.length) return base;
  const t = hits.map((k) => THREATS[k]);
  let risk = base.risk;
  for (const x of t) risk = atLeast(risk, outbound ? x.outRisk : x.inRisk);
  return { ...base, label: `${t[0].short}·${base.label}`, detail: `${t.map((x) => x.text).join('；')}。${base.detail}`, risk };
}

function inboundBase(ev: EventLike): Intent {
  const allowed = ev.direction === 'inbound_allowed';
  const proto = (ev.proto || '').toUpperCase();
  const port = ev.local_port || 0;
  const rport = ev.remote_port || 0;

  if (proto === 'ICMP') {
    return allowed
      ? { label: 'Ping 已响应', detail: '对方在 ping 你的公网地址，路由器按 Allow-Ping 规则作答；只暴露"在线"这一信息', risk: 'info' }
      : { label: 'Ping 探测', detail: '存活探测：确认这个 IP 是否在线，常是扫描的第一步', risk: 'info' };
  }
  if (proto === 'ICMPV6') {
    return { label: 'IPv6 控制报文', detail: 'ICMPv6 回显/邻居发现/PMTU 等，IPv6 正常工作所需，按默认规则处理', risk: 'info' };
  }
  if (proto !== 'TCP' && proto !== 'UDP') {
    return { label: `${proto || '未知'} 报文`, detail: `非 TCP/UDP 协议 (${proto || '未知'}) 的入站报文，通常是隧道或路由协议`, risk: 'info' };
  }

  if (ev.reply && !allowed) {
    return {
      label: '过期会话回包',
      detail: `你这边主动连过对方的 :${rport}，这是那条连接关闭/断开后才到的残包，落在当时用过的本地临时端口上；路由器已不记得这条连接所以拦下。无害，也不算端口扫描`,
      risk: 'info',
    };
  }

  const rule = lookup(proto, port);
  let base: Intent;
  if (rule) {
    base = { label: rule[2], detail: rule[3], risk: rule[4] };
  } else if (!allowed && port >= 1024 && REPLY_FROM[rport]) {
    return {
      label: '过期会话回包',
      detail: `来自对方 ${REPLY_FROM[rport]} 端口 :${rport}，像是内网设备之前那条连接的迟到回包/关闭包——连接跟踪已超时所以被拦下，无害`,
      risk: 'info',
    };
  } else if (proto === 'UDP' && port >= 1024) {
    base = {
      label: 'P2P 打洞',
      detail: '对方在直连你的随机 UDP 端口：常见于 P2P 下载/PCDN、游戏或音视频通话的 NAT 穿透，也可能是过期会话回包',
      risk: 'info',
    };
  } else {
    base = { label: '端口扫描', detail: `探测非常用端口 ${port}/${proto}，看看你这里有没有开着的服务`, risk: 'low' };
  }

  const org = ev.asn_org || '';
  if (RESEARCH.test(org)) {
    return {
      label: '测绘扫描器',
      detail: `${org} 是公开的互联网测绘/安全研究机构，在全网收录开放服务（本次目标：${base.label}）。通常无恶意，但结果会被公开检索`,
      risk: 'info',
    };
  }
  const scan = ev.scan_ports || 0;
  if (proto === 'TCP' && scan >= 4) {
    base = {
      label: '多端口扫描',
      detail:
        base.label === '端口扫描'
          ? `该 IP 24 小时内已探测 ${scan} 个不同端口，属于批量端口扫描，在摸排你这里开着哪些服务`
          : `该 IP 24 小时内已探测 ${scan} 个不同端口，属于批量扫描；本次目标 ${base.label}：${base.detail}`,
      risk: atLeast(base.risk, 'low'),
    };
  }

  // How hard it is hammering this port.
  const a10 = ev.att_10m || 0;
  const a24 = ev.att_24h || 0;
  if (a10 >= 3) base.meta = `${a10}次/10分`;
  else if (a24 >= 3) base.meta = `${a24}次/24h`;
  if (a10 >= 30 && base.risk !== 'info') {
    base = { ...base, risk: bump(base.risk), detail: `${base.detail}。过去 10 分钟对该端口尝试 ${a10} 次（24 小时 ${a24} 次），属于高频持续攻击` };
  } else if (a24 >= 2) {
    base = { ...base, detail: `${base.detail}。过去 24 小时对该端口共 ${a24} 次${a10 ? `（最近 10 分钟 ${a10} 次）` : ''}` };
  }

  if (allowed) {
    base = { ...base, detail: `已放行：该端口对外开放，请求已到达服务。${base.detail}`, risk: bump(base.risk) };
  }
  return base;
}

type OutRule = [label: string, detail: string, risk: Risk];
const OUT_RULES: Record<number, OutRule> = {};
for (const p of [3333, 14433, 14444, 45560, 45700])
  OUT_RULES[p] = ['疑似矿池', '连接常见矿池 (Stratum) 端口：设备可能被植入了挖矿程序', 'mid'];
for (const p of [6667, 6697]) OUT_RULES[p] = ['IRC 连接', '连接 IRC 服务器：老式僵尸网络常用 IRC 做控制通道，正常设备很少用', 'mid'];
for (const p of [1337, 4444, 31337]) OUT_RULES[p] = ['后门端口外连', '连接常见后门/远控端口（如 Metasploit 默认的 4444）', 'mid'];
OUT_RULES[25] = ['直连发信', '直连外部 25 端口发邮件：正常邮件客户端用 465/587，直连 25 常见于垃圾邮件木马', 'low'];
OUT_RULES[23] = ['Telnet 外连', '在用明文 Telnet 连外网，可能是被控设备在向外扩散', 'low'];

/** Outbound rows only get a verdict when something looks off (null = normal traffic). */
function assessOutbound(ev: EventLike): Intent | null {
  const proto = (ev.proto || '').toUpperCase();
  const port = ev.remote_port || 0;
  const fan = ev.fanout || 0;
  let base: Intent | null = null;
  if (fan >= 10) {
    base = {
      label: '对外扫描',
      detail: `该内网设备 10 分钟内向 ${fan} 个不同 IP 的 ${port}/TCP 发起连接，像是中了蠕虫或被控后在对外扫描/爆破，建议马上检查这台设备`,
      risk: 'high',
      meta: `${fan}个目标/10分`,
    };
  } else if (proto === 'TCP' && OUT_RULES[port]) {
    const r = OUT_RULES[port];
    base = { label: r[0], detail: r[1], risk: r[2] };
  }
  const threats = (ev.threats || []).filter((k) => THREATS[k]);
  if (!threats.length) return base;
  if (!base) {
    base = threats.every((k) => k === 'tor')
      ? { label: '连接 Tor', detail: '内网设备在连接 Tor 网络：可能是你自己在用 Tor 或某些代理软件，也可能是木马借 Tor 隐藏控制通道', risk: 'mid' }
      : { label: '连接黑名单 IP', detail: '内网设备主动连接了黑名单 IP：可能是共享云主机误伤，也可能是设备已中招在回连控制服务器，值得查一下', risk: 'mid' };
    return { ...withThreats(base, threats, true), label: base.label };
  }
  return withThreats(base, threats, true);
}

/** Verdict for any stored event or live connection. */
export function assessEvent(ev: EventLike): Intent | null {
  if (ev.direction === 'outbound') return assessOutbound(ev);
  return withThreats(inboundBase(ev), ev.threats, false);
}
