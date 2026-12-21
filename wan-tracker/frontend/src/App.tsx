import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Chip, Input, Separator, Switch } from '@heroui/react';
import {
  Activity,
  ArrowDownLeft,
  ArrowUpRight,
  Ban,
  Bell,
  CheckCheck,
  Database,
  Download,
  Globe,
  History,
  LayoutDashboard,
  Menu,
  Moon,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  ShieldOff,
  Send,
  Star,
  Sun,
  Tag,
  Terminal,
  Webhook,
  X,
} from 'lucide-react';
import type { AIConfig, BanRecord, DiscordConfig, EventItem, GuardConfig, IntelStatus, IpProfile, LiveConnection, OverviewResponse, StorageSettings, WatchAlert } from './types';
import { apiFetch, CATEGORIES, confirmNetworkBan, errText, fmtBps, fmtBytes, fmtShortTime, fmtTime, unban } from './utils';
import { ThroughputChart } from './components/ThroughputChart';
import { WanGlobe } from './components/WanGlobe';
import { LiveFeed, type LiveMode } from './components/LiveFeed';
import { AnimatedNumber } from './components/AnimatedNumber';
import { AppFooter } from './components/AppFooter';
import { EmptyState, KPI } from './components/ui';
import { liveConns as liveConnsBus, liveEvents as liveEventsBus, liveIpPatch } from './live';
import { CategoryChip, DirectionChip, IpDetailDrawer } from './components/IpDetailDrawer';
import { AddIpModal } from './components/AddIpModal';
import { AiSettingsCard } from './components/AiSettingsCard';
import { ScanCampaigns } from './components/ScanCampaigns';
import { IntentBadge } from './components/IntentBadge';
import { assessEvent } from './intent';
import { getSideColumnDebug, getSideColumnSide, subscribeSideColumn, type SideColumnSide } from './utils/duoSideColumn';

type NavTab = 'overview' | 'ips' | 'events' | 'bans' | 'alerts' | 'settings';

const NAV_ITEMS: { id: NavTab; label: string; shortLabel: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'overview', label: '总览与实时监控', shortLabel: '总览', icon: LayoutDashboard },
  { id: 'ips', label: 'IP 台账与归类', shortLabel: 'IP 台账', icon: Globe },
  { id: 'events', label: '历史访问明细', shortLabel: '历史明细', icon: History },
  { id: 'bans', label: '防火墙拉黑', shortLabel: '拉黑', icon: ShieldBan },
  { id: 'alerts', label: '追踪告警', shortLabel: '告警', icon: Bell },
  { id: 'settings', label: '存储与设置', shortLabel: '设置', icon: Settings },
];

export default function App() {
  // Theme & Shell
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('wt_theme');
    return saved === 'light' ? 'light' : 'dark';
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    // iPad Pro 13" portrait (1024px) & foldable expanded (768-1279px) default to sleek icon rail
    return window.innerWidth < 1280;
  });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [duoSide, setDuoSide] = useState<SideColumnSide | null>(() => getSideColumnSide());

  useEffect(() => {
    return subscribeSideColumn(() => setDuoSide(getSideColumnSide()));
  }, []);

  // Toast
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.clearTimeout((window as unknown as { _wtToast?: number })._wtToast);
    (window as unknown as { _wtToast?: number })._wtToast = window.setTimeout(() => setToastMsg(null), 2600);
  }, []);

  // Data states
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [liveMode, setLiveMode] = useState<LiveMode>('events');
  const [sseConnected, setSseConnected] = useState(false);

  // IP directory state
  const [ipDir, setIpDir] = useState('all');
  const [ipCat, setIpCat] = useState('all');
  const [ipSort, setIpSort] = useState('last_seen');
  const [ipWatchedOnly, setIpWatchedOnly] = useState(false);
  const [ipSearch, setIpSearch] = useState('');
  const [ipPage, setIpPage] = useState(1);
  const [ipTotal, setIpTotal] = useState(0);
  const [ipItems, setIpItems] = useState<IpProfile[]>([]);
  const [selectedIps, setSelectedIps] = useState<Set<string>>(new Set());
  const [batchCat, setBatchCat] = useState('scanner');
  const [batchTag, setBatchTag] = useState('');

  // Events state
  const [evDir, setEvDir] = useState('all');
  const [evHours, setEvHours] = useState('24');
  const [evProto, setEvProto] = useState('');
  const [evPort, setEvPort] = useState('');
  const [evSearch, setEvSearch] = useState('');
  const [evPage, setEvPage] = useState(1);
  const [evTotal, setEvTotal] = useState(0);
  const [evItems, setEvItems] = useState<EventItem[]>([]);

  // Alerts, Bans & Settings
  const [alerts, setAlerts] = useState<WatchAlert[]>([]);
  const [bans, setBans] = useState<BanRecord[]>([]);
  const [guardCfg, setGuardCfg] = useState<GuardConfig>({
    dropbear_enabled: true,
    dropbear_max_retry: 5,
    dropbear_window_min: 10,
    dropbear_ban_hours: 24,
    scan_enabled: false,
    scan_max_hits: 30,
    scan_window_min: 5,
    scan_ban_hours: 24,
  });
  const [manualBanIp, setManualBanIp] = useState('');
  const [manualBanReason, setManualBanReason] = useState('');
  const [manualBanHours, setManualBanHours] = useState(0);
  const [retentionDays, setRetentionDays] = useState(60);
  const [outRetentionDays, setOutRetentionDays] = useState(14);
  const [dbSizeBytes, setDbSizeBytes] = useState(0);
  const [intelEnabled, setIntelEnabled] = useState(true);
  const [intelStatus, setIntelStatus] = useState<IntelStatus[]>([]);
  const [discordCfg, setDiscordCfg] = useState<DiscordConfig>({
    discord_enabled: false,
    discord_webhook_set: false,
    discord_webhook_hint: '',
    discord_notify_watched: true,
    discord_notify_ban: true,
    discord_notify_inbound_allowed: false,
  });
  const [testingDiscord, setTestingDiscord] = useState(false);
  const [webhookDraft, setWebhookDraft] = useState(''); // only a newly typed URL; empty = keep saved one
  const [aiReady, setAiReady] = useState(false);

  useEffect(() => {
    apiFetch<AIConfig>('/api/ai')
      .then((c) => setAiReady(c.ai_ready))
      .catch(() => {});
  }, []);

  // Overlays
  const [drawerIp, setDrawerIp] = useState<string | null>(null);
  const [addModalOpen, setAddModalOpen] = useState(false);

  // Apply theme class to <html>
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
      root.setAttribute('data-theme', 'dark');
    } else {
      root.classList.remove('dark');
      root.setAttribute('data-theme', 'light');
    }
    localStorage.setItem('wt_theme', theme);
  }, [theme]);

  // Carbon keyboard shortcut: Cmd/Ctrl + \ toggles sidebar
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const loadOverview = useCallback(async () => {
    try {
      const data = await apiFetch<OverviewResponse>('/api/overview');
      setOverview(data);
    } catch {
      // silent
    }
  }, []);

  const loadIps = useCallback(async () => {
    try {
      const params = new URLSearchParams({
        direction: ipDir,
        category: ipCat,
        sort: ipSort,
        watched_only: String(ipWatchedOnly),
        search: ipSearch.trim(),
        page: String(ipPage),
        page_size: '40',
      });
      const data = await apiFetch<{ total: number; items: IpProfile[] }>(`/api/ips?${params}`);
      setIpTotal(data.total);
      setIpItems(data.items || []);
    } catch {
      // silent
    }
  }, [ipDir, ipCat, ipSort, ipWatchedOnly, ipSearch, ipPage]);

  const loadEvents = useCallback(async () => {
    try {
      const params = new URLSearchParams({
        direction: evDir,
        hours: evHours,
        proto: evProto,
        search: evSearch.trim(),
        page: String(evPage),
        page_size: '80',
      });
      if (evPort.trim() && !Number.isNaN(Number(evPort.trim()))) {
        params.set('port', evPort.trim());
      }
      const data = await apiFetch<{ total: number; items: EventItem[] }>(`/api/events?${params}`);
      setEvTotal(data.total);
      setEvItems(data.items || []);
    } catch {
      // silent
    }
  }, [evDir, evHours, evProto, evPort, evSearch, evPage]);

  const loadAlerts = useCallback(async () => {
    try {
      const data = await apiFetch<{ items: WatchAlert[] }>('/api/alerts');
      setAlerts(data.items || []);
    } catch {
      // silent
    }
  }, []);

  const loadBans = useCallback(async () => {
    try {
      const data = await apiFetch<{ items: BanRecord[]; config: GuardConfig }>('/api/bans');
      setBans(data.items || []);
      if (data.config) setGuardCfg(data.config);
    } catch {
      // silent
    }
  }, []);

  const loadSettings = useCallback(async () => {
    try {
      const [sData, nData] = await Promise.all([
        apiFetch<StorageSettings>('/api/settings'),
        apiFetch<DiscordConfig>('/api/notify'),
      ]);
      setRetentionDays(sData.retention_days);
      setOutRetentionDays(sData.outbound_retention_days);
      setDbSizeBytes(sData.db_size_bytes);
      setIntelEnabled(sData.intel_enabled);
      setIntelStatus(sData.intel || []);
      setDiscordCfg(nData);
    } catch {
      // silent
    }
  }, []);

  const refreshActive = useCallback(() => {
    loadOverview();
    if (activeTab === 'ips') loadIps();
    else if (activeTab === 'events') loadEvents();
    else if (activeTab === 'bans') loadBans();
    else if (activeTab === 'alerts') loadAlerts();
    else if (activeTab === 'settings') loadSettings();
  }, [activeTab, loadOverview, loadIps, loadEvents, loadBans, loadAlerts, loadSettings]);

  useEffect(() => {
    refreshActive();
  }, [refreshActive]);

  // Real-time SSE stream: 1s telemetry ticks + every WAN event as it is logged (+ live
  // conntrack rows while the connection table is open). The EventSource only reconnects
  // when that conns subscription flips, never on tab / filter changes.
  const wantConns = activeTab === 'overview' && liveMode === 'conns';
  useEffect(() => {
    if (!autoRefresh) {
      setSseConnected(false);
      return;
    }
    const es = new EventSource(wantConns ? '/api/stream?conns=1' : '/api/stream');
    es.onopen = () => setSseConnected(true);
    es.onerror = () => setSseConnected(false);

    es.addEventListener('tick', (ev: MessageEvent) => {
      try {
        const msg = JSON.parse(ev.data);
        setOverview((prev) => {
          if (!prev) return prev;
          const nextHist = msg.point ? [...prev.throughput_history, msg.point].slice(-90) : prev.throughput_history;
          return {
            ...prev,
            wan: msg.wan || prev.wan,
            throughput_history: nextHist,
            active_connections: msg.active_connections ?? prev.active_connections,
            active_inbound: msg.active_inbound ?? prev.active_inbound,
            active_outbound: msg.active_outbound ?? prev.active_outbound,
            active_countries: msg.active_countries ?? prev.active_countries,
            active_country_speeds: msg.active_country_speeds ?? prev.active_country_speeds,
            banned_count: msg.banned_count ?? prev.banned_count,
            total_ips: msg.total_ips ?? prev.total_ips,
            watched_ips: msg.watched_ips ?? prev.watched_ips,
            unread_alerts: msg.unread_alerts ?? prev.unread_alerts,
            total_events: msg.total_events ?? prev.total_events,
            today_counts: msg.today_counts ?? prev.today_counts,
          };
        });
      } catch {
        // ignore parse glitch
      }
    });
    es.addEventListener('events', (ev: MessageEvent) => {
      try {
        const incoming: EventItem[] = JSON.parse(ev.data);
        if (Array.isArray(incoming) && incoming.length) liveEventsBus.emit(incoming);
      } catch {
        // ignore
      }
    });
    es.addEventListener('conns', (ev: MessageEvent) => {
      try {
        const rows: LiveConnection[] = JSON.parse(ev.data);
        if (Array.isArray(rows)) liveConnsBus.emit(rows);
      } catch {
        // ignore
      }
    });
    return () => {
      es.close();
      setSseConnected(false);
    };
  }, [autoRefresh, wantConns]);

  // Aggregates that don't need per-second precision (country ranking, top ports) — slow resync.
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  useEffect(() => {
    if (!autoRefresh) return;
    const t = window.setInterval(() => {
      if (activeTabRef.current === 'overview' && !document.hidden) loadOverview();
    }, 30000);
    return () => window.clearInterval(t);
  }, [autoRefresh, loadOverview]);

  const toggleWatch = async (ip: string, nextVal: boolean) => {
    try {
      await apiFetch(`/api/ips/${encodeURIComponent(ip)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_watched: nextVal }),
      });
      showToast(nextVal ? `已加入重点追踪 ${ip}` : `已取消追踪 ${ip}`);
      liveIpPatch.emit({ ip, is_watched: nextVal });
      refreshActive();
    } catch {
      showToast('操作失败');
    }
  };

  const quickBanToggle = async (ip: string, currentlyBanned: boolean) => {
    try {
      if (currentlyBanned) {
        const cover = await unban(ip);
        showToast(cover ? `已移除单 IP 规则，仍受网段 ${cover} 封禁` : `已从防火墙解封 ${ip}`);
        liveIpPatch.emit({ ip, is_banned: Boolean(cover) });
      } else {
        await apiFetch('/api/bans', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ip, reason: '列表一键拉黑', duration_hours: 0, source: 'manual' }),
        });
        showToast(`已写入防火墙拉黑 ${ip}`);
        liveIpPatch.emit({ ip, is_banned: true });
      }
      refreshActive();
    } catch (e) {
      showToast(errText(e, '防火墙操作失败'));
    }
  };

  const batchBanSelected = async () => {
    const ips = Array.from(selectedIps);
    if (!ips.length) return;
    try {
      const res = await apiFetch<{ banned: number }>('/api/bans/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ips, reason: 'IP台账批量拉黑', duration_hours: 0 }),
      });
      setSelectedIps(new Set());
      showToast(`已批量拉黑 ${res.banned} 个 IP（已写入 nftables）`);
      loadIps();
      loadOverview();
    } catch {
      showToast('批量拉黑失败');
    }
  };

  const applyBatch = async (watchOnly?: boolean) => {
    const ips = Array.from(selectedIps);
    if (!ips.length) return;
    await apiFetch('/api/ips/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        watchOnly
          ? { ips, is_watched: true }
          : { ips, category: batchCat, add_tag: batchTag.trim() || null }
      ),
    });
    setSelectedIps(new Set());
    setBatchTag('');
    showToast(watchOnly ? `已批量追踪 ${ips.length} 个 IP` : `已批量归类 ${ips.length} 个 IP`);
    loadIps();
    loadOverview();
  };

  const unreadAlerts = overview?.unread_alerts || 0;
  const bannedCount = overview?.banned_count || 0;
  const maxCountryCount = Math.max(1, ...(overview?.top_countries || []).map((c) => c.ip_count));
  const ipTotalPages = Math.max(1, Math.ceil(ipTotal / 40));
  const evTotalPages = Math.max(1, Math.ceil(evTotal / 80));

  const sidebarContent = (isMobile = false) => (
    <div className="flex flex-col h-full">
      {/* Brand Header */}
      <div className={`flex items-center ${sidebarCollapsed && !isMobile ? 'justify-center px-1' : 'justify-between px-3'} pt-2 pb-4`}>
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-[var(--accent)] text-[var(--accent-foreground)] flex items-center justify-center shrink-0 shadow-sm">
            <Network className="w-4 h-4" />
          </div>
          {(!sidebarCollapsed || isMobile) && (
            <div className="min-w-0">
              <div className="text-[14px] font-bold tracking-tight leading-none truncate">WAN Tracker</div>
              <div className="text-[11px] text-[var(--v-text-2)] mt-1 font-mono truncate">{window.location.host}</div>
            </div>
          )}
        </div>
        {isMobile ? (
          <Button isIconOnly size="sm" variant="ghost" onPress={() => setMobileMenuOpen(false)} aria-label="关闭菜单">
            <X className="w-4 h-4" />
          </Button>
        ) : !sidebarCollapsed ? (
          <button
            type="button"
            onClick={() => setSidebarCollapsed(true)}
            title="收起侧栏 (⌘\)"
            className="p-1.5 rounded-lg text-[var(--v-text-2)] hover:text-[var(--v-text)] hover:bg-[var(--v-surface-subtle)] transition-colors cursor-pointer"
          >
            <PanelLeftClose className="w-4 h-4" />
          </button>
        ) : null}
      </div>

      {/* Nav Items */}
      <nav className="flex-1 px-2 space-y-1">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setActiveTab(item.id);
                if (isMobile) setMobileMenuOpen(false);
              }}
              title={sidebarCollapsed && !isMobile ? item.label : undefined}
              className={`w-full flex items-center ${
                sidebarCollapsed && !isMobile ? 'justify-center px-2' : 'justify-between px-3'
              } py-2.5 rounded-xl text-[13px] font-medium transition-all cursor-pointer ${
                active
                  ? 'bg-[var(--accent)] text-[var(--accent-foreground)] shadow-sm'
                  : 'text-[var(--v-text-2)] hover:text-[var(--v-text)] hover:bg-[var(--v-surface-subtle)]'
              }`}
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <Icon className="w-4 h-4 shrink-0" />
                {(!sidebarCollapsed || isMobile) && <span className="truncate">{item.label}</span>}
              </span>
              {(!sidebarCollapsed || isMobile) && item.id === 'alerts' && unreadAlerts > 0 && (
                <span className="px-1.5 py-0.5 text-[10.5px] font-bold rounded-full bg-rose-500 text-white">
                  {unreadAlerts}
                </span>
              )}
              {(!sidebarCollapsed || isMobile) && item.id === 'bans' && bannedCount > 0 && (
                <span className="px-1.5 py-0.5 text-[10.5px] font-bold rounded-full bg-rose-500/20 text-rose-400 font-mono">
                  {bannedCount}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Bottom Carbon-style Controls: Collapse (when mini) + Theme Switcher */}
      <div className="p-2 mt-auto space-y-2 border-t border-[var(--v-border)] pt-3">
        {sidebarCollapsed && !isMobile && (
          <button
            type="button"
            onClick={() => setSidebarCollapsed(false)}
            title="展开侧栏 (⌘\)"
            className="w-full flex items-center justify-center p-2 rounded-xl text-[var(--v-text-2)] hover:text-[var(--v-text)] hover:bg-[var(--v-surface-subtle)] cursor-pointer"
          >
            <PanelLeftOpen className="w-4 h-4" />
          </button>
        )}
        {sidebarCollapsed && !isMobile ? (
          <button
            type="button"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            title="切换明暗主题"
            className="w-full flex items-center justify-center p-2 rounded-xl text-[var(--v-text-2)] hover:text-[var(--v-text)] hover:bg-[var(--v-surface-subtle)] cursor-pointer"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        ) : (
          <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[var(--v-surface-subtle)] border border-[var(--v-border)]">
            <button
              type="button"
              onClick={() => setTheme('light')}
              className={`flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-[12px] font-medium transition-all cursor-pointer ${
                theme === 'light'
                  ? 'bg-[var(--v-surface-solid)] text-[var(--v-text)] shadow-sm'
                  : 'text-[var(--v-text-2)] hover:text-[var(--v-text)]'
              }`}
            >
              <Sun className="w-3.5 h-3.5" />
              浅色
            </button>
            <button
              type="button"
              onClick={() => setTheme('dark')}
              className={`flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-[12px] font-medium transition-all cursor-pointer ${
                theme === 'dark'
                  ? 'bg-[var(--v-surface-solid)] text-[var(--v-text)] shadow-sm'
                  : 'text-[var(--v-text-2)] hover:text-[var(--v-text)]'
              }`}
            >
              <Moon className="w-3.5 h-3.5" />
              深色
            </button>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen relative">
      <div className="v-ambient" />

      {/* Tablet/Foldable/Desktop Floating Carbon Frosted Sidebar (md+ : iPhone Duo / iPad Pro 13 / Desktop) */}
      <aside
        className="v-desktop-sidebar hidden md:flex flex-col fixed top-3 bottom-3 left-3 z-30 rounded-[20px] p-2.5 v-sidebar transition-[width] duration-200"
        style={{ width: sidebarCollapsed ? 72 : 244 }}
      >
        {sidebarContent(false)}
      </aside>

      {/* Mobile Drawer Sidebar (optional fallback) */}
      {mobileMenuOpen && (
        <div className="md:hidden fixed inset-0 z-50 flex">
          <div className="fixed inset-0 bg-black/60 backdrop-blur-[2px]" onClick={() => setMobileMenuOpen(false)} />
          <aside className="relative z-10 w-[260px] h-full p-3 bg-[var(--v-surface-solid)] border-r border-[var(--v-border)]">
            {sidebarContent(true)}
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div
        className={`v-duo-main relative z-10 min-h-screen transition-[padding] duration-200 pb-[calc(76px+env(safe-area-inset-bottom,0px))] md:pb-0 ${
          sidebarCollapsed ? 'md:pl-[92px]' : 'md:pl-[264px]'
        }`}
      >
        {/* Minimal Vercel Sticky Top Toolbar (Duo safe-area & camera-aware hairline) */}
        <header className="v-topbar z-20 py-2.5 sm:py-3 backdrop-blur-xl bg-[var(--v-bg)]/85">
          <div className="max-w-[1400px] mx-auto flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="md:hidden w-7 h-7 rounded-lg bg-[var(--accent)] text-[var(--accent-foreground)] flex items-center justify-center shrink-0">
                <Network className="w-3.5 h-3.5" />
              </div>
              <h1 className="text-[14.5px] sm:text-[15px] font-semibold tracking-tight truncate">
                {NAV_ITEMS.find((n) => n.id === activeTab)?.label}
              </h1>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {overview && (
                <div className="hidden lg:flex items-center gap-3 px-3 py-1.5 rounded-full border border-[var(--v-border)] bg-[var(--v-surface)] text-[12px] font-mono">
                  <span className="inline-flex items-center gap-1.5 text-teal-400">
                    <ArrowDownLeft className="w-3.5 h-3.5" />
                    {fmtBps(overview.wan.rx_bps)}
                  </span>
                  <span className="text-[var(--v-border-strong)]">|</span>
                  <span className="inline-flex items-center gap-1.5 text-indigo-400">
                    <ArrowUpRight className="w-3.5 h-3.5" />
                    {fmtBps(overview.wan.tx_bps)}
                  </span>
                </div>
              )}

              <Switch size="sm" isSelected={autoRefresh} onChange={setAutoRefresh}>
                <Switch.Content>
                  <Switch.Control><Switch.Thumb /></Switch.Control>
                  <span className="text-[11.5px] sm:text-[12px] text-[var(--v-text-2)] inline-flex items-center gap-1 whitespace-nowrap">
                    <span className={`w-1.5 h-1.5 rounded-full ${sseConnected ? 'bg-emerald-500 v-pulse' : 'bg-zinc-500'}`} />
                    <span className="hidden sm:inline">{sseConnected ? '实时流' : '已暂停'}</span>
                  </span>
                </Switch.Content>
              </Switch>

              <Button
                isIconOnly
                size="sm"
                variant="secondary"
                className="md:hidden"
                onPress={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
                aria-label="切换明暗主题"
              >
                {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
              </Button>

              <Button
                isIconOnly
                size="sm"
                variant="secondary"
                className="md:hidden"
                onPress={() => setActiveTab('settings')}
                aria-label="设置与推送"
              >
                <Settings className="w-3.5 h-3.5" />
              </Button>

              <Button isIconOnly size="sm" variant="secondary" onPress={refreshActive} aria-label="刷新数据">
                <RefreshCw className="w-3.5 h-3.5" />
              </Button>

              <Button size="sm" variant="secondary" className="hidden sm:inline-flex whitespace-nowrap" onPress={() => setAddModalOpen(true)}>
                <Plus className="w-3.5 h-3.5" />
                <span>追踪 IP</span>
              </Button>
            </div>
          </div>
        </header>

        <main className="max-w-[1400px] mx-auto px-3.5 sm:px-6 pt-4 sm:pt-5 pb-3 space-y-4 sm:space-y-5">
          {/* ================= TAB 1: OVERVIEW & LIVE ================= */}
          {activeTab === 'overview' && (
            <div className="space-y-5">
              {/* Carbon-Style Hero WAN Banner */}
              <div className="v-card px-5 py-4 flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3.5 min-w-0">
                  <div className="w-11 h-11 rounded-2xl bg-[var(--v-surface-subtle)] border border-[var(--v-border)] flex items-center justify-center shrink-0">
                    <Activity className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="text-[17px] font-bold tracking-tight">ImmortalWrt WAN 哨兵</span>
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11.5px] font-semibold bg-emerald-500/12 text-emerald-500">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 v-pulse" />
                        在线 · {overview?.wan.iface || 'pppoe-wan'}
                      </span>
                    </div>
                    <p className="text-[12px] text-[var(--v-text-2)] mt-0.5">
                      双向流量全量采集 · nftables + ulogd + conntrack · 离线 GeoIP / ASN 归类
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-x-7 gap-y-2 text-[12px]">
                  <div>
                    <div className="text-[var(--v-text-2)] text-[11px]">公网 IPv4</div>
                    <div className="font-mono font-semibold text-[13.5px]">{overview?.wan.wan_ipv4 || '—'}</div>
                  </div>
                  <div>
                    <div className="text-[var(--v-text-2)] text-[11px]">公网 IPv6</div>
                    <div className="font-mono font-semibold text-[13px] max-w-[200px] truncate" title={overview?.wan.wan_ipv6}>
                      {overview?.wan.wan_ipv6 || '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--v-text-2)] text-[11px]">活跃连接</div>
                    <div className="font-mono font-semibold text-[13.5px]">
                      <AnimatedNumber value={overview?.active_connections ?? 0} />
                      <span className="text-[11px] font-normal text-[var(--v-text-2)] ml-1">
                        (入 <AnimatedNumber value={overview?.active_inbound ?? 0} /> / 出 <AnimatedNumber value={overview?.active_outbound ?? 0} />)
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* 4 KPI cards (2x2 on Phone/Foldable, 4x1 on iPad Pro 13 / Desktop) */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3.5">
                <KPI className="v-card !shadow-none !bg-[var(--v-surface)] !border !border-[var(--v-border)]">
                  <KPI.Header>
                    <KPI.Title className="text-[11.5px] sm:text-[12px] text-[var(--v-text-2)] whitespace-nowrap">累计外网 IP</KPI.Title>
                  </KPI.Header>
                  <KPI.Content className="items-baseline justify-between gap-1 flex-wrap">
                    <KPI.Value className="text-[22px] sm:text-[28px] font-bold tracking-tight font-mono"><AnimatedNumber value={overview?.total_ips ?? 0} /></KPI.Value>
                    <Chip size="sm" variant="soft" color="accent" className="font-mono whitespace-nowrap">
                      ⭐ {overview?.watched_ips ?? 0}
                    </Chip>
                  </KPI.Content>
                </KPI>

                <KPI className="v-card !shadow-none !bg-[var(--v-surface)] !border !border-[var(--v-border)]">
                  <KPI.Header>
                    <KPI.Title className="text-[11.5px] sm:text-[12px] text-[var(--v-text-2)] flex items-center gap-1.5 whitespace-nowrap">
                      <span className="w-2 h-2 rounded-full bg-rose-500 shrink-0" />
                      今日入站拦截
                    </KPI.Title>
                  </KPI.Header>
                  <KPI.Content className="items-baseline justify-between gap-1 flex-wrap">
                    <KPI.Value className="text-[22px] sm:text-[28px] font-bold tracking-tight font-mono text-rose-500"><AnimatedNumber value={overview?.today_counts.inbound_blocked ?? 0} /></KPI.Value>
                    <span className="text-[11px] text-[var(--v-text-2)] hidden sm:inline whitespace-nowrap">扫描 / 探测</span>
                  </KPI.Content>
                </KPI>

                <KPI className="v-card !shadow-none !bg-[var(--v-surface)] !border !border-[var(--v-border)]">
                  <KPI.Header>
                    <KPI.Title className="text-[11.5px] sm:text-[12px] text-[var(--v-text-2)] flex items-center gap-1.5 whitespace-nowrap">
                      <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
                      今日入站放行
                    </KPI.Title>
                  </KPI.Header>
                  <KPI.Content className="items-baseline justify-between gap-1 flex-wrap">
                    <KPI.Value className="text-[22px] sm:text-[28px] font-bold tracking-tight font-mono text-emerald-500"><AnimatedNumber value={overview?.today_counts.inbound_allowed ?? 0} /></KPI.Value>
                    <span className="text-[11px] text-[var(--v-text-2)] hidden sm:inline whitespace-nowrap">已达服务</span>
                  </KPI.Content>
                </KPI>

                <KPI className="v-card !shadow-none !bg-[var(--v-surface)] !border !border-[var(--v-border)]">
                  <KPI.Header>
                    <KPI.Title className="text-[11.5px] sm:text-[12px] text-[var(--v-text-2)] flex items-center gap-1.5 whitespace-nowrap">
                      <span className="w-2 h-2 rounded-full bg-sky-500 shrink-0" />
                      今日内网出站
                    </KPI.Title>
                  </KPI.Header>
                  <KPI.Content className="items-baseline justify-between gap-1 flex-wrap">
                    <KPI.Value className="text-[22px] sm:text-[28px] font-bold tracking-tight font-mono text-sky-500"><AnimatedNumber value={overview?.today_counts.outbound ?? 0} /></KPI.Value>
                    <span className="text-[11px] text-[var(--v-text-2)] font-mono hidden sm:inline whitespace-nowrap">总 <AnimatedNumber value={overview?.total_events ?? 0} /></span>
                  </KPI.Content>
                </KPI>
              </div>

              {/* Global topology — full width so the globe / flat map gets real estate */}
              <WanGlobe
                countries={overview?.top_countries || []}
                activeCountryCodes={overview?.active_countries || []}
                activeCountrySpeeds={overview?.active_country_speeds}
                wan={overview?.wan}
                theme={theme}
                onSelectCountry={(_code, name) => {
                  setIpSearch(name);
                  setIpDir('all');
                  setIpPage(1);
                  setActiveTab('ips');
                }}
              />

              {/* Throughput (7) + Top inbound ports (5) */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                <div className="lg:col-span-7">
                  <ThroughputChart
                    wan={
                      overview?.wan || {
                        iface: 'pppoe-wan', wan_ipv4: '', wan_ipv6: '', lan_ipv6: '',
                        rx_bytes: 0, tx_bytes: 0, rx_bps: 0, tx_bps: 0, ts: 0,
                      }
                    }
                    history={overview?.throughput_history || []}
                  />
                </div>
                <div className="lg:col-span-5 v-card overflow-hidden flex flex-col">
                  <div className="px-5 py-3.5 border-b border-[var(--v-border)] flex items-center justify-between">
                    <h3 className="text-[13.5px] font-semibold tracking-tight">24h 入站热门目标端口</h3>
                    <span className="text-[11.5px] text-[var(--v-text-2)]">拦截 / 放行</span>
                  </div>
                  <div className="overflow-x-auto flex-1">
                    <table className="w-full v-table">
                      <thead>
                        <tr>
                          <th>端口</th>
                          <th>协议</th>
                          <th>拦截</th>
                          <th>放行</th>
                          <th>合计</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(overview?.top_inbound_ports || []).slice(0, 8).map((p) => (
                          <tr
                            key={`${p.port}-${p.proto}`}
                            className="cursor-pointer"
                            onClick={() => {
                              setEvDir('inbound_any');
                              setEvPort(String(p.port));
                              setEvPage(1);
                              setActiveTab('events');
                            }}
                          >
                            <td className="font-mono font-semibold">{p.port}</td>
                            <td className="font-mono text-[var(--v-text-2)]">{p.proto}</td>
                            <td className="font-mono text-rose-500">{p.blocked}</td>
                            <td className="font-mono text-emerald-500">{p.allowed}</td>
                            <td className="font-mono font-semibold">{p.total}</td>
                          </tr>
                        ))}
                        {!(overview?.top_inbound_ports?.length) && (
                          <tr>
                            <td colSpan={5} className="text-center py-8 text-[var(--v-text-2)]">近 24 小时暂无入站端口记录</td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              <LiveFeed
                mode={liveMode}
                onModeChange={setLiveMode}
                onOpenIp={setDrawerIp}
                onToggleWatch={toggleWatch}
                onBanToggle={quickBanToggle}
              />
            </div>
          )}

          {/* ================= TAB 2: IP DIRECTORY & TRACKING ================= */}
          {activeTab === 'ips' && (
            <div className="v-card overflow-hidden">
              <div className="px-5 py-3.5 border-b border-[var(--v-border)] flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { id: 'all', label: '全部 IP' },
                    { id: 'inbound_any', label: '全部外网入站' },
                    { id: 'inbound_blocked', label: '入站 · 拦截' },
                    { id: 'inbound_allowed', label: '入站 · 放行' },
                    { id: 'outbound', label: '内网出站' },
                  ].map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => { setIpDir(d.id); setIpPage(1); }}
                      className={`px-3 py-1.5 rounded-lg text-[12px] font-medium transition-colors cursor-pointer ${
                        ipDir === d.id
                          ? 'bg-[var(--accent)] text-[var(--accent-foreground)]'
                          : 'bg-[var(--v-surface-subtle)] text-[var(--v-text-2)] hover:text-[var(--v-text)]'
                      }`}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
                <Button size="sm" onPress={() => setAddModalOpen(true)}>
                  <Plus className="w-3.5 h-3.5" />
                  手动建档追踪 IP
                </Button>
              </div>

              <div className="px-5 py-3 border-b border-[var(--v-border)] bg-[var(--v-surface-subtle)]/50 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <select className="v-input !py-1.5 !text-[12.5px]" value={ipCat} onChange={(e) => { setIpCat(e.target.value); setIpPage(1); }}>
                    <option value="all">全部分类</option>
                    {CATEGORIES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                  </select>
                  <select className="v-input !py-1.5 !text-[12.5px]" value={ipSort} onChange={(e) => { setIpSort(e.target.value); setIpPage(1); }}>
                    <option value="last_seen">按最近活跃</option>
                    <option value="inbound_blocked">按入站拦截最多</option>
                    <option value="inbound_allowed">按入站放行最多</option>
                    <option value="total_events">按访问次数最多</option>
                    <option value="bytes_total">按累计流量最高</option>
                    <option value="first_seen">按首次发现最新</option>
                  </select>
                  <Switch size="sm" isSelected={ipWatchedOnly} onChange={(v) => { setIpWatchedOnly(v); setIpPage(1); }}>
                    <Switch.Content>
                      <Switch.Control><Switch.Thumb /></Switch.Control><span className="text-[12.5px]">仅看 ⭐ 追踪</span></Switch.Content>
                  </Switch>
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--v-text-3)]" />
                    <input
                      className="v-input !pl-8 !py-1.5 !text-[12.5px] w-56"
                      placeholder="搜索 IP / 备注 / 标签 / ASN..."
                      value={ipSearch}
                      onChange={(e) => setIpSearch(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { setIpPage(1); loadIps(); } }}
                    />
                  </div>
                </div>

                {selectedIps.size > 0 && (
                  <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-xl bg-[var(--v-surface-solid)] border border-[var(--v-border-strong)]">
                    <span className="text-[12px] text-[var(--v-text-2)]">已选 <strong className="text-[var(--v-text)]">{selectedIps.size}</strong> 项</span>
                    <select className="v-input !py-1 !text-[12px]" value={batchCat} onChange={(e) => setBatchCat(e.target.value)}>
                      {CATEGORIES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                    </select>
                    <input
                      className="v-input !py-1 !text-[12px] w-28"
                      placeholder="追加标签"
                      value={batchTag}
                      onChange={(e) => setBatchTag(e.target.value)}
                    />
                    <Button size="sm" onPress={() => applyBatch(false)}>批量归类</Button>
                    <Button size="sm" variant="secondary" onPress={() => applyBatch(true)}>批量⭐</Button>
                    <Button size="sm" variant="danger" onPress={batchBanSelected}>
                      <Ban className="w-3.5 h-3.5" />
                      批量拉黑
                    </Button>
                  </div>
                )}
              </div>

              {/* Mobile Card View (< md) for IP Directory */}
              <div className="md:hidden">
                {ipItems.map((p) => (
                  <div key={p.ip} className="v-mobile-card space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1" onClick={() => setDrawerIp(p.ip)}>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-mono font-semibold text-[13.5px] break-all">{p.ip}</span>
                          {p.is_banned && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-rose-500/15 text-rose-500">已封禁</span>
                          )}
                        </div>
                        <div className="text-[11.5px] text-[var(--v-text-2)] truncate mt-0.5">
                          {p.alias ? `${p.alias} · ` : ''}{p.country_name || '未知'}{p.asn_org ? ` · ${p.asn_org}` : ''}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button type="button" onClick={() => toggleWatch(p.ip, !p.is_watched)} className="p-1.5" aria-label="追踪">
                          <Star className={`w-4 h-4 ${p.is_watched ? 'fill-amber-400 text-amber-400' : 'text-[var(--v-text-3)]'}`} />
                        </button>
                        <Button
                          size="sm"
                          variant={p.is_banned ? 'secondary' : 'danger-soft'}
                          onPress={() => p.ban_network ? setDrawerIp(p.ip) : quickBanToggle(p.ip, Boolean(p.is_banned))}
                        >
                          {p.ban_network ? '网段封禁' : p.is_banned ? '解封' : '拉黑'}
                        </Button>
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11.5px] flex-wrap">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <CategoryChip category={p.category} />
                        <span className="font-mono">
                          <span className="text-rose-500">{p.inbound_blocked_count}</span>/
                          <span className="text-emerald-500">{p.inbound_allowed_count}</span>/
                          <span className="text-sky-500">{p.outbound_count}</span>
                        </span>
                      </div>
                      <span className="font-mono text-[var(--v-text-2)]">
                        ↓{fmtBytes(p.bytes_in)} ↑{fmtBytes(p.bytes_out)}
                      </span>
                    </div>
                  </div>
                ))}
                {!ipItems.length && (
                  <div className="text-center py-12 text-[var(--v-text-2)]">没有符合条件的外网 IP</div>
                )}
              </div>

              {/* Tablet/Desktop Table View (md+) */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full v-table">
                  <thead>
                    <tr>
                      <th className="w-9">
                        <Checkbox
                          aria-label="全选"
                          isSelected={ipItems.length > 0 && ipItems.every((x) => selectedIps.has(x.ip))}
                          onChange={(checked) => {
                            if (checked) setSelectedIps(new Set(ipItems.map((x) => x.ip)));
                            else setSelectedIps(new Set());
                          }}
                        >
                          <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control></Checkbox.Content>
                        </Checkbox>
                      </th>
                      <th className="w-9">⭐</th>
                      <th>外网 IP / 备注名</th>
                      <th>国家 / ASN 运营商</th>
                      <th>分类 & 标签</th>
                      <th>拦截 / 放行 / 出站</th>
                      <th>累计流量 (↓ / ↑)</th>
                      <th>最近端口</th>
                      <th>最近出现</th>
                      <th className="w-20">防火墙</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ipItems.map((p) => (
                      <tr key={p.ip}>
                        <td>
                          <Checkbox
                            aria-label={`选择 ${p.ip}`}
                            isSelected={selectedIps.has(p.ip)}
                            onChange={(checked) => {
                              const next = new Set(selectedIps);
                              if (checked) next.add(p.ip);
                              else next.delete(p.ip);
                              setSelectedIps(next);
                            }}
                          >
                            <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control></Checkbox.Content>
                          </Checkbox>
                        </td>
                        <td>
                          <button type="button" onClick={() => toggleWatch(p.ip, !p.is_watched)} className="p-1 cursor-pointer" aria-label="星标追踪">
                            <Star className={`w-3.5 h-3.5 ${p.is_watched ? 'fill-amber-400 text-amber-400' : 'text-[var(--v-text-3)] hover:text-amber-400'}`} />
                          </button>
                        </td>
                        <td>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setDrawerIp(p.ip)}
                              className="font-mono font-semibold hover:underline cursor-pointer text-left"
                            >
                              {p.ip}
                            </button>
                            {p.is_banned && (
                              <span className="px-1.5 py-0.5 rounded text-[10.5px] font-semibold bg-rose-500/15 text-rose-500">已封禁</span>
                            )}
                          </div>
                          {p.alias && <div className="text-[11.5px] text-[var(--v-text-2)]">{p.alias}</div>}
                        </td>
                        <td>
                          <div className="text-[12.5px]">
                            {p.country_name || '未知'}{' '}
                            {p.asn > 0 && <span className="font-mono text-[11px] text-[var(--v-text-2)]">AS{p.asn}</span>}
                          </div>
                          <div className="text-[11px] text-[var(--v-text-2)] max-w-[210px] truncate">{p.asn_org || '—'}</div>
                        </td>
                        <td>
                          <div className="flex flex-wrap items-center gap-1">
                            <CategoryChip category={p.category} />
                            {(p.tags || []).slice(0, 3).map((t) => (
                              <span
                                key={t}
                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[11px] bg-[var(--v-surface-subtle)] border border-[var(--v-border)] text-[var(--v-text-2)]"
                              >
                                <Tag className="w-2.5 h-2.5" />
                                {t}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="font-mono text-[12px]">
                          <span className="text-rose-500">{p.inbound_blocked_count}</span>
                          <span className="text-[var(--v-text-3)]"> / </span>
                          <span className="text-emerald-500">{p.inbound_allowed_count}</span>
                          <span className="text-[var(--v-text-3)]"> / </span>
                          <span className="text-sky-500">{p.outbound_count}</span>
                        </td>
                        <td className="font-mono text-[12px]">
                          <div>
                            <span className="text-emerald-500">{fmtBytes(p.bytes_in)}</span>
                            <span className="text-[var(--v-text-3)]"> / </span>
                            <span className="text-sky-500">{fmtBytes(p.bytes_out)}</span>
                          </div>
                          {(p.live_rx_bps + p.live_tx_bps) > 0 && (
                            <div className="text-[11px] text-amber-500">实时 {fmtBps(p.live_rx_bps + p.live_tx_bps)}</div>
                          )}
                        </td>
                        <td className="font-mono text-[11.5px] text-[var(--v-text-2)] max-w-[140px] truncate">
                          {(p.last_ports || []).slice(0, 5).join(', ') || '—'}
                        </td>
                        <td className="font-mono text-[12px] text-[var(--v-text-2)]">{fmtShortTime(p.last_seen)}</td>
                        <td>
                          <Button
                            size="sm"
                            variant={p.is_banned ? 'secondary' : 'danger-soft'}
                            onPress={() => p.ban_network ? setDrawerIp(p.ip) : quickBanToggle(p.ip, Boolean(p.is_banned))}
                          >
                            {p.ban_network ? '网段封禁' : p.is_banned ? '解封' : '拉黑'}
                          </Button>
                        </td>
                      </tr>
                    ))}
                    {!ipItems.length && (
                      <tr>
                        <td colSpan={10} className="text-center py-12 text-[var(--v-text-2)]">没有符合条件的外网 IP</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              <div className="px-5 py-3 border-t border-[var(--v-border)] flex items-center justify-between text-[12px] text-[var(--v-text-2)]">
                <span>共 <strong className="text-[var(--v-text)] font-mono">{ipTotal}</strong> 个外网 IP（第 {ipPage} / {ipTotalPages} 页）</span>
                <div className="flex gap-2">
                  <Button size="sm" variant="secondary" isDisabled={ipPage <= 1} onPress={() => setIpPage((x) => Math.max(1, x - 1))}>上一页</Button>
                  <Button size="sm" variant="secondary" isDisabled={ipPage >= ipTotalPages} onPress={() => setIpPage((x) => x + 1)}>下一页</Button>
                </div>
              </div>
            </div>
          )}

          {/* ================= TAB 3: HISTORICAL EVENTS ================= */}
          {activeTab === 'events' && (
            <div className="v-card overflow-hidden">
              <div className="px-5 py-3.5 border-b border-[var(--v-border)] flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { id: 'all', label: '全部双向流量' },
                    { id: 'inbound_any', label: '全部外网入站' },
                    { id: 'inbound_blocked', label: '外网入站 · 拦截' },
                    { id: 'inbound_allowed', label: '外网入站 · 放行' },
                    { id: 'outbound', label: '内网出站' },
                  ].map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => { setEvDir(d.id); setEvPage(1); }}
                      className={`px-3 py-1.5 rounded-lg text-[12px] font-medium transition-colors cursor-pointer ${
                        evDir === d.id
                          ? 'bg-[var(--accent)] text-[var(--accent-foreground)]'
                          : 'bg-[var(--v-surface-subtle)] text-[var(--v-text-2)] hover:text-[var(--v-text)]'
                      }`}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  onPress={() => window.open(`/api/events/export?direction=${encodeURIComponent(evDir)}&hours=${Number(evHours) || 720}`, '_blank')}
                >
                  <Download className="w-3.5 h-3.5" />
                  导出 CSV
                </Button>
              </div>

              <div className="px-5 py-3 border-b border-[var(--v-border)] bg-[var(--v-surface-subtle)]/50 flex flex-wrap items-center gap-2.5">
                <select className="v-input !py-1.5 !text-[12.5px]" value={evHours} onChange={(e) => { setEvHours(e.target.value); setEvPage(1); }}>
                  <option value="1">最近 1 小时</option>
                  <option value="6">最近 6 小时</option>
                  <option value="24">最近 24 小时</option>
                  <option value="168">最近 7 天</option>
                  <option value="720">最近 30 天</option>
                  <option value="0">全部历史</option>
                </select>
                <select className="v-input !py-1.5 !text-[12.5px]" value={evProto} onChange={(e) => { setEvProto(e.target.value); setEvPage(1); }}>
                  <option value="">全部协议</option>
                  <option value="TCP">TCP</option>
                  <option value="UDP">UDP</option>
                  <option value="ICMP">ICMP</option>
                  <option value="ICMPv6">ICMPv6</option>
                </select>
                <input
                  className="v-input !py-1.5 !text-[12.5px] w-24 font-mono"
                  placeholder="端口"
                  value={evPort}
                  onChange={(e) => setEvPort(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { setEvPage(1); loadEvents(); } }}
                />
                <div className="relative">
                  <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--v-text-3)]" />
                  <input
                    className="v-input !pl-8 !py-1.5 !text-[12.5px] w-64"
                    placeholder="搜索外网 IP / 内网设备 / 备注 / ASN..."
                    value={evSearch}
                    onChange={(e) => setEvSearch(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { setEvPage(1); loadEvents(); } }}
                  />
                </div>
                <Button size="sm" onPress={() => { setEvPage(1); loadEvents(); }}>查询</Button>
              </div>

              {/* Mobile Card View (< md) for Historical Events */}
              <div className="md:hidden">
                {evItems.map((e) => {
                  const localDisp = e.local_host ? `${e.local_host}` : e.local_ip;
                  const path =
                    e.direction === 'outbound'
                      ? `${localDisp}:${e.local_port} → :${e.remote_port}`
                      : `:${e.remote_port} → ${localDisp}:${e.local_port}`;
                  return (
                    <div key={e.id} className="v-mobile-card space-y-1" onClick={() => setDrawerIp(e.remote_ip)}>
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <DirectionChip direction={e.direction} compact />
                          <IntentBadge intent={assessEvent(e)} />
                          <span className="font-mono font-semibold text-[13px] truncate">{e.remote_ip}</span>
                        </div>
                        <span className="font-mono text-[11px] text-[var(--v-text-3)] shrink-0">
                          {fmtShortTime(e.ts)}
                          {(e.hits || 1) > 1 && ` ×${e.hits}`}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--v-text-2)]">
                        <span className="truncate">{e.country_name || '未知'}{e.asn_org ? ` · ${e.asn_org}` : ''}</span>
                        <span className="font-mono shrink-0">{e.proto} · {e.pkt_len}B</span>
                      </div>
                      <div className="font-mono text-[11px] text-[var(--v-text-3)] truncate">{path}</div>
                    </div>
                  );
                })}
                {!evItems.length && (
                  <div className="text-center py-12 text-[var(--v-text-2)]">当前筛选条件下暂无历史访问明细</div>
                )}
              </div>

              {/* Tablet/Desktop Table View (md+) */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full v-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>流量类型 / 行为评估</th>
                      <th>外网 IP / 备注</th>
                      <th>归属地 / ASN</th>
                      <th>协议</th>
                      <th>连接路径（源 → 目标）</th>
                      <th>分类</th>
                      <th>包长</th>
                    </tr>
                  </thead>
                  <tbody>
                    {evItems.map((e) => {
                      const localDisp = e.local_host ? `${e.local_host} (${e.local_ip})` : e.local_ip;
                      const path =
                        e.direction === 'outbound'
                          ? `${localDisp}:${e.local_port} → ${e.remote_ip}:${e.remote_port}`
                          : `${e.remote_ip}:${e.remote_port} → ${localDisp}:${e.local_port}`;
                      return (
                        <tr key={e.id}>
                          <td className="font-mono text-[var(--v-text-2)] whitespace-nowrap">
                            {fmtTime(e.ts)}
                            {(e.hits || 1) > 1 && (
                              <div className="text-[11px] text-[var(--v-text-3)]">
                                ×{e.hits} · 至 {fmtShortTime(e.last_ts).slice(6)}
                              </div>
                            )}
                          </td>
                          <td>
                            <div className="flex items-center gap-1.5 whitespace-nowrap">
                              <DirectionChip direction={e.direction} />
                              <IntentBadge intent={assessEvent(e)} />
                            </div>
                          </td>
                          <td>
                            <button
                              type="button"
                              onClick={() => setDrawerIp(e.remote_ip)}
                              className="font-mono font-semibold hover:underline cursor-pointer"
                            >
                              {e.remote_ip}
                            </button>
                            {e.alias && <span className="ml-1.5 text-[11.5px] text-[var(--v-text-2)]">{e.alias}</span>}
                          </td>
                          <td>
                            <span>{e.country_name || '未知'}</span>{' '}
                            <span className="text-[11.5px] text-[var(--v-text-2)]">{(e.asn_org || '').slice(0, 22)}</span>
                          </td>
                          <td className="font-mono text-[var(--v-text-2)]">{e.proto}</td>
                          <td className="font-mono text-[11.5px]">{path}</td>
                          <td><CategoryChip category={e.category} /></td>
                          <td className="font-mono text-[var(--v-text-2)]">{e.pkt_len} B</td>
                        </tr>
                      );
                    })}
                    {!evItems.length && (
                      <tr>
                        <td colSpan={8} className="text-center py-12 text-[var(--v-text-2)]">当前筛选条件下暂无历史访问明细</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              <div className="px-5 py-3 border-t border-[var(--v-border)] flex items-center justify-between text-[12px] text-[var(--v-text-2)]">
                <span>共 <strong className="text-[var(--v-text)] font-mono">{evTotal}</strong> 条明细（第 {evPage} / {evTotalPages} 页）</span>
                <div className="flex gap-2">
                  <Button size="sm" variant="secondary" isDisabled={evPage <= 1} onPress={() => setEvPage((x) => Math.max(1, x - 1))}>上一页</Button>
                  <Button size="sm" variant="secondary" isDisabled={evPage >= evTotalPages} onPress={() => setEvPage((x) => x + 1)}>下一页</Button>
                </div>
              </div>
            </div>
          )}

          {/* ================= TAB 3.5: FIREWALL BANS & DROPBEAR / FAIL2BAN GUARD ================= */}
          {activeTab === 'bans' && (
            <div className="space-y-5">
              <ScanCampaigns bans={bans} onToast={showToast} onBanned={refreshActive} onOpenIp={setDrawerIp} />

              {/* Two Fail2ban-style Auto-Guard Cards */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="v-card p-5 space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-xl bg-[var(--v-surface-subtle)] border border-[var(--v-border)] flex items-center justify-center shrink-0">
                        <Terminal className="w-4 h-4" />
                      </div>
                      <div>
                        <h3 className="text-[14px] font-semibold">Dropbear SSH 防暴力破解（Fail2ban 模式）</h3>
                        <p className="text-[11.5px] text-[var(--v-text-2)]">实时监听 Dropbear 登录失败日志，自动联动 nftables 封禁外网爆破 IP</p>
                      </div>
                    </div>
                    <Switch
                      aria-label="Dropbear SSH 防暴力破解"
                      size="sm"
                      isSelected={guardCfg.dropbear_enabled}
                      onChange={(v) => setGuardCfg({ ...guardCfg, dropbear_enabled: v })}
                    >
                      <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                    </Switch>
                  </div>
                  <div className="grid grid-cols-3 gap-2.5 text-[12px]">
                    <div>
                      <label className="block text-[11px] text-[var(--v-text-2)] mb-1">失败次数阈值</label>
                      <input
                        type="number"
                        className="v-input w-full font-mono"
                        value={guardCfg.dropbear_max_retry}
                        onChange={(e) => setGuardCfg({ ...guardCfg, dropbear_max_retry: Number(e.target.value) || 5 })}
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-[var(--v-text-2)] mb-1">统计窗口 (分钟)</label>
                      <input
                        type="number"
                        className="v-input w-full font-mono"
                        value={guardCfg.dropbear_window_min}
                        onChange={(e) => setGuardCfg({ ...guardCfg, dropbear_window_min: Number(e.target.value) || 10 })}
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-[var(--v-text-2)] mb-1">封禁时长 (小时,0=永久)</label>
                      <input
                        type="number"
                        className="v-input w-full font-mono"
                        value={guardCfg.dropbear_ban_hours}
                        onChange={(e) => setGuardCfg({ ...guardCfg, dropbear_ban_hours: Math.max(0, Number(e.target.value) || 0) })}
                      />
                    </div>
                  </div>
                </div>

                <div className="v-card p-5 space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-xl bg-[var(--v-surface-subtle)] border border-[var(--v-border)] flex items-center justify-center shrink-0">
                        <ShieldAlert className="w-4 h-4 text-rose-500" />
                      </div>
                      <div>
                        <h3 className="text-[14px] font-semibold">WAN 端口扫描自动拉黑</h3>
                        <p className="text-[11.5px] text-[var(--v-text-2)]">外网 IP 短时间内高频触发入站拦截时自动拉黑（自动跳过「可信/白名单」）</p>
                      </div>
                    </div>
                    <Switch
                      aria-label="WAN 端口扫描自动拉黑"
                      size="sm"
                      isSelected={guardCfg.scan_enabled}
                      onChange={(v) => setGuardCfg({ ...guardCfg, scan_enabled: v })}
                    >
                      <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                    </Switch>
                  </div>
                  <div className="grid grid-cols-3 gap-2.5 text-[12px]">
                    <div>
                      <label className="block text-[11px] text-[var(--v-text-2)] mb-1">拦截次数阈值</label>
                      <input
                        type="number"
                        className="v-input w-full font-mono"
                        value={guardCfg.scan_max_hits}
                        onChange={(e) => setGuardCfg({ ...guardCfg, scan_max_hits: Number(e.target.value) || 30 })}
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-[var(--v-text-2)] mb-1">统计窗口 (分钟)</label>
                      <input
                        type="number"
                        className="v-input w-full font-mono"
                        value={guardCfg.scan_window_min}
                        onChange={(e) => setGuardCfg({ ...guardCfg, scan_window_min: Number(e.target.value) || 5 })}
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-[var(--v-text-2)] mb-1">封禁时长 (小时,0=永久)</label>
                      <input
                        type="number"
                        className="v-input w-full font-mono"
                        value={guardCfg.scan_ban_hours}
                        onChange={(e) => setGuardCfg({ ...guardCfg, scan_ban_hours: Math.max(0, Number(e.target.value) || 0) })}
                      />
                    </div>
                  </div>
                </div>
              </div>

              <div className="flex justify-end -mt-2">
                <Button
                  size="sm"
                  onPress={async () => {
                    await apiFetch('/api/bans/config', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify(guardCfg),
                    });
                    showToast('已保存 Dropbear / 扫描自动防护策略');
                    loadBans();
                  }}
                >
                  保存自动拉黑策略
                </Button>
              </div>

              {/* Manual Quick Ban + Active Firewall Set Table */}
              <div className="v-card overflow-hidden">
                <div className="px-5 py-3.5 border-b border-[var(--v-border)] flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <ShieldBan className="w-4 h-4 text-rose-500" />
                    <span className="text-[14px] font-semibold">防火墙黑名单（nftables 双向实时丢弃）</span>
                    <Chip size="sm" variant="soft" color="danger" className="font-mono">{bans.length} 条生效</Chip>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      className="v-input !py-1.5 !text-[12.5px] w-52 font-mono"
                      placeholder="外网 IP 或 CIDR 网段"
                      title="IPv4 最宽 /16，IPv6 最宽 /32。请填写网段起始地址。"
                      value={manualBanIp}
                      onChange={(e) => setManualBanIp(e.target.value)}
                    />
                    <input
                      className="v-input !py-1.5 !text-[12.5px] w-40"
                      placeholder="拉黑原因（可选）"
                      value={manualBanReason}
                      onChange={(e) => setManualBanReason(e.target.value)}
                    />
                    <select
                      className="v-input !py-1.5 !text-[12.5px]"
                      value={manualBanHours}
                      onChange={(e) => setManualBanHours(Number(e.target.value))}
                    >
                      <option value={0}>永久拉黑</option>
                      <option value={1}>1 小时</option>
                      <option value={24}>24 小时</option>
                      <option value={168}>7 天</option>
                    </select>
                    <Button
                      size="sm"
                      variant="danger"
                      onPress={async () => {
                        if (!manualBanIp.trim()) {
                          showToast('请输入要拉黑的外网 IP 或 CIDR 网段');
                          return;
                        }
                        if (manualBanIp.includes('/') && !confirmNetworkBan(manualBanIp.trim(), manualBanHours)) return;
                        try {
                          const res = await apiFetch<{ ip: string }>('/api/bans', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              ip: manualBanIp.trim(),
                              reason: manualBanReason.trim() || '手动拉黑',
                              duration_hours: manualBanHours,
                              source: 'manual',
                            }),
                          });
                          showToast(`已拉黑 ${res.ip} 并写入 nftables`);
                          setManualBanIp('');
                          setManualBanReason('');
                          loadBans();
                          loadOverview();
                        } catch (e) {
                          showToast(errText(e, '拉黑失败'));
                        }
                      }}
                    >
                      <Ban className="w-3.5 h-3.5" />
                      立即拉黑
                    </Button>
                  </div>
                </div>

                {bans.length ? (
                  <>
                    {/* Mobile Card View (< md) */}
                    <div className="md:hidden">
                      {bans.map((b) => (
                        <div key={b.ip} className="v-mobile-card space-y-1.5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0" onClick={() => !b.ip.includes('/') && setDrawerIp(b.ip)}>
                              <div className="font-mono font-semibold text-[13.5px] break-all">{b.ip}</div>
                              <div className="text-[11.5px] text-[var(--v-text-2)] truncate">
                                {b.ip.includes('/') ? 'CIDR 网段' : b.country_name || '未知'}{b.asn_org ? ` · ${b.asn_org}` : ''}
                              </div>
                            </div>
                            <Button size="sm" variant="secondary" onPress={() => quickBanToggle(b.ip, true)}>
                              <ShieldOff className="w-3.5 h-3.5" />
                              解封
                            </Button>
                          </div>
                          <div className="flex items-center justify-between gap-2 text-[11.5px] flex-wrap">
                            <Chip
                              size="sm"
                              variant="soft"
                              color={b.source === 'dropbear' ? 'warning' : b.source === 'scan_auto' ? 'danger' : 'default'}
                            >
                              {b.source === 'dropbear' ? 'Dropbear 防爆破' : b.source === 'scan_auto' ? '扫描自动' : '手动拉黑'}
                            </Chip>
                            <span className="font-mono text-rose-500">已丢弃 {b.drop_packets} 包 ({fmtBytes(b.drop_bytes)})</span>
                          </div>
                          <div className="text-[11px] text-[var(--v-text-2)] flex items-center justify-between gap-2">
                            <span className={b.ip.includes('/') ? 'break-words' : 'truncate'}>{b.reason}</span>
                            <span className="font-mono shrink-0">{b.expires_at > 0 ? `至 ${fmtShortTime(b.expires_at)}` : '永久'}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                    {/* Tablet/Desktop Table View (md+) */}
                    <div className="hidden md:block overflow-x-auto">
                    <table className="w-full v-table">
                      <thead>
                        <tr>
                          <th>已拉黑 IP / 网段</th>
                          <th>归属地 / ASN</th>
                          <th>来源</th>
                          <th>拉黑原因</th>
                          <th>防火墙实测丢包</th>
                          <th>拉黑时间</th>
                          <th>到期时间</th>
                          <th className="w-20">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {bans.map((b) => (
                          <tr key={b.ip}>
                            <td>
                              <button
                                type="button"
                                disabled={b.ip.includes('/')}
                                onClick={() => setDrawerIp(b.ip)}
                                className="font-mono font-semibold enabled:hover:underline enabled:cursor-pointer text-left block"
                              >
                                {b.ip}
                              </button>
                              {b.alias && <div className="text-[11.5px] text-[var(--v-text-2)]">{b.alias}</div>}
                            </td>
                            <td>
                              <div>{b.ip.includes('/') ? 'CIDR 网段' : b.country_name || '未知'} {b.asn > 0 && <span className="font-mono text-[11px] text-[var(--v-text-2)]">AS{b.asn}</span>}</div>
                              <div className="text-[11px] text-[var(--v-text-2)] max-w-[180px] truncate">{b.asn_org || '—'}</div>
                            </td>
                            <td>
                              <Chip
                                size="sm"
                                variant="soft"
                                color={b.source === 'dropbear' ? 'warning' : b.source === 'scan_auto' ? 'danger' : 'default'}
                              >
                                {b.source === 'dropbear' ? 'Dropbear 防爆破' : b.source === 'scan_auto' ? '扫描自动' : '手动拉黑'}
                              </Chip>
                            </td>
                            <td title={b.reason} className={b.ip.includes('/') ? 'max-w-[260px] !whitespace-normal break-words' : 'max-w-[220px] truncate'}>{b.reason}</td>
                            <td className="font-mono text-[12px]">
                              <span className="text-rose-500 font-semibold">{b.drop_packets}</span> 包
                              <span className="text-[var(--v-text-2)] ml-1">({fmtBytes(b.drop_bytes)})</span>
                            </td>
                            <td className="font-mono text-[12px] text-[var(--v-text-2)]">{fmtShortTime(b.created_at)}</td>
                            <td className="font-mono text-[12px]">
                              {b.expires_at > 0 ? fmtShortTime(b.expires_at) : <span className="text-rose-400">永久生效</span>}
                            </td>
                            <td>
                              <Button
                                size="sm"
                                variant="secondary"
                                onPress={() => quickBanToggle(b.ip, true)}
                              >
                                <ShieldOff className="w-3.5 h-3.5" />
                                解封
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  </>
                ) : (
                  <div className="py-12 px-4">
                    <EmptyState>
                      <EmptyState.Header>
                        <EmptyState.Media>
                          <ShieldCheck className="w-6 h-6" />
                        </EmptyState.Media>
                        <EmptyState.Title>当前黑名单为空</EmptyState.Title>
                        <EmptyState.Description>
                          你可以在「实时监控」「IP 台账」或任意 IP 详情抽屉点击「一键拉黑」，或通过上方策略自动封禁 Dropbear SSH 爆破与高频扫描 IP。
                        </EmptyState.Description>
                      </EmptyState.Header>
                    </EmptyState>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ================= TAB 4: WATCH ALERTS ================= */}
          {activeTab === 'alerts' && (
            <div className="v-card overflow-hidden">
              <div className="px-5 py-3.5 border-b border-[var(--v-border)] flex flex-wrap items-center justify-between gap-2">
                <span className="text-[14px] font-semibold flex items-center gap-2">
                  <Bell className="w-4 h-4" />
                  重点追踪 IP 来访告警
                </span>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="secondary" onPress={() => setActiveTab('settings')}>
                    <Webhook className="w-3.5 h-3.5" />
                    Discord 推送设置
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    isDisabled={unreadAlerts === 0}
                    onPress={async () => {
                      await apiFetch('/api/alerts/ack', { method: 'POST' });
                      showToast('已全部标记为已读');
                      loadAlerts();
                      loadOverview();
                    }}
                  >
                    <CheckCheck className="w-3.5 h-3.5" />
                    全部已读
                  </Button>
                </div>
              </div>
              {alerts.length ? (
                <div className="overflow-x-auto">
                  <table className="w-full v-table">
                    <thead>
                      <tr>
                        <th>时间</th>
                        <th>流量标注</th>
                        <th>外网 IP</th>
                        <th>归属地 / ASN</th>
                        <th>事件详情</th>
                        <th>状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {alerts.map((a) => (
                        <tr key={a.id}>
                          <td className="font-mono text-[var(--v-text-2)]">{fmtTime(a.ts)}</td>
                          <td>
                            <div className="flex items-center gap-1.5 whitespace-nowrap">
                              <DirectionChip direction={a.direction} compact />
                              <IntentBadge intent={assessEvent(a)} />
                            </div>
                          </td>
                          <td>
                            <button
                              type="button"
                              disabled={a.remote_ip.includes('/')}
                              onClick={() => setDrawerIp(a.remote_ip)}
                              className="font-mono font-semibold enabled:hover:underline enabled:cursor-pointer"
                            >
                              {a.remote_ip}
                            </button>
                            {a.alias && <span className="ml-1.5 text-[11.5px] text-[var(--v-text-2)]">{a.alias}</span>}
                          </td>
                          <td>
                            <span>{a.country_name || '未知'}</span>{' '}
                            <span className="text-[11.5px] text-[var(--v-text-2)]">{(a.asn_org || '').slice(0, 22)}</span>
                          </td>
                          <td>{a.message}</td>
                          <td>
                            {a.acknowledged ? (
                              <Chip size="sm" variant="soft" color="default">已读</Chip>
                            ) : (
                              <Chip size="sm" variant="soft" color="warning">未读</Chip>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="py-12 px-4">
                  <EmptyState>
                    <EmptyState.Header>
                      <EmptyState.Media>
                        <Star className="w-6 h-6" />
                      </EmptyState.Media>
                      <EmptyState.Title>暂无追踪告警</EmptyState.Title>
                      <EmptyState.Description>
                        在「IP 台账」或「实时监控」中点亮任意 IP 的 ⭐ 星标，该 IP 再次通过 WAN 出现时将自动记录于此。
                      </EmptyState.Description>
                    </EmptyState.Header>
                    <EmptyState.Content>
                      <Button size="sm" onPress={() => setAddModalOpen(true)}>
                        <Plus className="w-3.5 h-3.5" />
                        手动添加追踪 IP
                      </Button>
                    </EmptyState.Content>
                  </EmptyState>
                </div>
              )}
            </div>
          )}

          {/* ================= TAB 5: SETTINGS & DISCORD WEBHOOK ================= */}
          {activeTab === 'settings' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 max-w-[1160px]">
              {/* Discord Webhook Alert Push Card */}
              <div className="v-card p-5 sm:p-6 space-y-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-xl bg-[var(--v-surface-subtle)] border border-[var(--v-border)] flex items-center justify-center shrink-0">
                      <Webhook className="w-5 h-5" />
                    </div>
                    <div>
                      <h2 className="text-[15px] font-semibold">Discord Webhook 告警推送</h2>
                      <p className="text-[12px] text-[var(--v-text-2)]">将重点追踪来访、防火墙拉黑与 Dropbear 防爆破实时推送到 Discord 频道</p>
                    </div>
                  </div>
                  <Switch
                    aria-label="启用 Discord Webhook 推送"
                    size="sm"
                    isSelected={discordCfg.discord_enabled}
                    onChange={(v) => setDiscordCfg({ ...discordCfg, discord_enabled: v })}
                  >
                    <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                  </Switch>
                </div>

                <Separator />

                <div>
                  <label className="block text-[12px] text-[var(--v-text-2)] mb-1.5">Discord Webhook URL</label>
                  <Input
                    aria-label="Discord Webhook URL"
                    type="url"
                    autoComplete="off"
                    spellCheck={false}
                    value={webhookDraft}
                    onChange={(e) => setWebhookDraft(e.target.value)}
                    placeholder={discordCfg.discord_webhook_set ? '已保存 · 留空保持不变，粘贴新地址则替换' : 'https://discord.com/api/webhooks/...'}
                    className="w-full font-mono"
                  />
                  {discordCfg.discord_webhook_set ? (
                    <div className="mt-1.5 flex items-center justify-between gap-3 text-[11.5px] text-[var(--v-text-2)]">
                      <span className="truncate">已加密保存 · {discordCfg.discord_webhook_hint}</span>
                      <button
                        type="button"
                        className="shrink-0 text-rose-500 hover:underline cursor-pointer"
                        onClick={async () => {
                          if (!window.confirm('删除已保存的 Discord Webhook？删除后需要重新粘贴地址才能推送。')) return;
                          try {
                            const r = await apiFetch<{ config: DiscordConfig }>('/api/notify', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ ...discordCfg, discord_webhook_clear: true }),
                            });
                            setDiscordCfg(r.config);
                            showToast('已删除 Discord Webhook');
                          } catch (e) {
                            showToast(e instanceof Error ? e.message : '删除失败');
                          }
                        }}
                      >
                        删除
                      </button>
                    </div>
                  ) : (
                    discordCfg.discord_webhook_hint && (
                      <div className="mt-1.5 text-[11.5px] text-amber-500">{discordCfg.discord_webhook_hint}</div>
                    )
                  )}
                </div>

                <div className="space-y-3">
                  <div className="text-[12px] text-[var(--v-text-2)] font-medium">触发推送事件（同 IP 60 秒自动防刷屏）</div>
                  <div className="flex items-center justify-between py-1">
                    <div>
                      <div className="text-[13px] font-medium">⭐ 重点追踪 IP 来访告警</div>
                      <div className="text-[11.5px] text-[var(--v-text-2)]">点亮星标的 IP 再次出现在 WAN 上时立即推送</div>
                    </div>
                    <Switch
                      aria-label="重点追踪 IP 来访告警"
                      size="sm"
                      isSelected={discordCfg.discord_notify_watched}
                      onChange={(v) => setDiscordCfg({ ...discordCfg, discord_notify_watched: v })}
                    >
                      <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                    </Switch>
                  </div>

                  <div className="flex items-center justify-between py-1">
                    <div>
                      <div className="text-[13px] font-medium">🛡️ 防火墙拉黑 / Dropbear 自动防爆破</div>
                      <div className="text-[11.5px] text-[var(--v-text-2)]">手动拉黑、Dropbear SSH 爆破或端口扫描自动封禁时推送</div>
                    </div>
                    <Switch
                      aria-label="防火墙拉黑推送"
                      size="sm"
                      isSelected={discordCfg.discord_notify_ban}
                      onChange={(v) => setDiscordCfg({ ...discordCfg, discord_notify_ban: v })}
                    >
                      <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                    </Switch>
                  </div>

                  <div className="flex items-center justify-between py-1">
                    <div>
                      <div className="text-[13px] font-medium">🟢 外网入站放行通知</div>
                      <div className="text-[11.5px] text-[var(--v-text-2)]">有外部 IP 成功连入你开放的端口/服务时推送</div>
                    </div>
                    <Switch
                      aria-label="外网入站放行通知"
                      size="sm"
                      isSelected={discordCfg.discord_notify_inbound_allowed}
                      onChange={(v) => setDiscordCfg({ ...discordCfg, discord_notify_inbound_allowed: v })}
                    >
                      <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                    </Switch>
                  </div>
                </div>

                <div className="flex flex-wrap justify-end gap-2 pt-1">
                  <Button
                    size="sm"
                    variant="secondary"
                    isDisabled={testingDiscord || (!webhookDraft.trim() && !discordCfg.discord_webhook_set)}
                    onPress={async () => {
                      setTestingDiscord(true);
                      try {
                        await apiFetch('/api/notify/test', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ discord_webhook_url: webhookDraft.trim() }),
                        });
                        showToast('测试消息已成功发送至 Discord 频道');
                      } catch (e) {
                        showToast(e instanceof Error ? e.message : 'Discord 测试推送失败');
                      } finally {
                        setTestingDiscord(false);
                      }
                    }}
                  >
                    <Send className="w-3.5 h-3.5" />
                    {testingDiscord ? '发送中...' : '发送测试消息'}
                  </Button>
                  <Button
                    size="sm"
                    onPress={async () => {
                      try {
                        const r = await apiFetch<{ config: DiscordConfig }>('/api/notify', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ ...discordCfg, discord_webhook_url: webhookDraft.trim() }),
                        });
                        setDiscordCfg(r.config);
                        setWebhookDraft('');
                        showToast('已保存 Discord Webhook 推送设置');
                      } catch (e) {
                        showToast(e instanceof Error ? e.message : '保存失败');
                      }
                    }}
                  >
                    保存推送设置
                  </Button>
                </div>
              </div>

              {/* Storage & Retention Card */}
              <div className="v-card p-5 sm:p-6 space-y-5 h-fit">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-[var(--v-surface-subtle)] border border-[var(--v-border)] flex items-center justify-center shrink-0">
                    <Database className="w-5 h-5" />
                  </div>
                  <div>
                    <h2 className="text-[15px] font-semibold">历史明细保留与存储</h2>
                    <p className="text-[12px] text-[var(--v-text-2)]">IP 档案、分类、标签与笔记永久保存；同一条流 10 分钟内的重复只存一行并计次</p>
                  </div>
                </div>
                <Separator />
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-[12px] text-[var(--v-text-2)] mb-1.5">入站明细保留天数</label>
                    <Input
                      aria-label="历史明细保留天数"
                      type="number"
                      min={1}
                      max={3650}
                      value={String(retentionDays)}
                      onChange={(e) => setRetentionDays(Number(e.target.value) || 60)}
                      className="w-full font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[12px] text-[var(--v-text-2)] mb-1.5">出站明细保留天数</label>
                    <Input
                      aria-label="出站明细保留天数"
                      type="number"
                      min={1}
                      max={3650}
                      value={String(outRetentionDays)}
                      onChange={(e) => setOutRetentionDays(Number(e.target.value) || 14)}
                      className="w-full font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[12px] text-[var(--v-text-2)] mb-1.5">当前 SQLite 数据库占用</label>
                    <Input
                      aria-label="数据库占用"
                      readOnly
                      value={fmtBytes(dbSizeBytes)}
                      className="w-full font-mono"
                    />
                  </div>
                </div>
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    onPress={async () => {
                      const res = await apiFetch<{ deleted_events: number }>('/api/settings', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ retention_days: retentionDays, outbound_retention_days: outRetentionDays }),
                      });
                      showToast(`已保存（入站 ${retentionDays} 天 / 出站 ${outRetentionDays} 天，清理 ${res.deleted_events} 行过期明细）`);
                      loadSettings();
                    }}
                  >
                    保存并立即清理过期明细
                  </Button>
                </div>

                <Separator />
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="text-[13px] font-semibold">威胁情报黑名单</div>
                      <p className="text-[12px] text-[var(--v-text-2)]">路由器定时下载公开名单，在本地比对。命中只做提示，不会自动拉黑。</p>
                    </div>
                    <Switch
                      aria-label="启用威胁情报黑名单"
                      isSelected={intelEnabled}
                      onChange={async (on) => {
                        setIntelEnabled(on);
                        await apiFetch('/api/settings', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ intel_enabled: on }),
                        });
                        showToast(on ? '已启用威胁情报比对' : '已关闭威胁情报比对');
                        window.setTimeout(loadSettings, 4000);
                      }}
                    >
                      <Switch.Content>
                        <Switch.Control>
                          <Switch.Thumb />
                        </Switch.Control>
                      </Switch.Content>
                    </Switch>
                  </div>
                  <div className="rounded-lg border border-[var(--v-border)] divide-y divide-[var(--v-border)]">
                    {intelStatus.map((st) => (
                      <div key={st.key} className="px-3 py-2 flex items-center justify-between gap-3 text-[12px]">
                        <span className="font-medium">{st.label}</span>
                        <span className={`font-mono text-[11.5px] text-right ${st.error ? 'text-rose-500' : 'text-[var(--v-text-2)]'}`}>
                          {st.count ? `${st.count.toLocaleString()} 条 · ${fmtShortTime(st.updated)}` : '未下载'}
                          {st.error ? ` · ${st.error.slice(0, 60)}` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-[11.5px] text-[var(--v-text-2)]">
                      DROP 由 The Spamhaus Project 提供，每 24 小时更新一次，手动更新同样受限。
                    </p>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="shrink-0"
                      isDisabled={!intelEnabled}
                      onPress={async () => {
                        await apiFetch('/api/intel/refresh', { method: 'POST' });
                        showToast('已请求更新黑名单');
                        window.setTimeout(loadSettings, 5000);
                      }}
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      立即更新
                    </Button>
                  </div>
                </div>

                {/* iPhone Duo Side-Column Detection Diagnostics (AnotherLuminaPlus spec) */}
                <Separator />
                <div className="space-y-1.5">
                  <div className="text-[12px] font-medium text-[var(--v-text-2)]">iPhone Duo / 多端视口诊断</div>
                  <pre className="text-[11px] font-mono p-3 rounded-lg bg-[var(--v-surface-subtle)] border border-[var(--v-border)] text-[var(--v-text-2)] overflow-x-auto">
                    {JSON.stringify(getSideColumnDebug() || {}, null, 2)}
                  </pre>
                </div>
              </div>

              <AiSettingsCard
                discordReady={discordCfg.discord_enabled && discordCfg.discord_webhook_set}
                onToast={showToast}
                onChange={(c) => setAiReady(c.ai_ready)}
              />
            </div>
          )}

          <AppFooter />
        </main>
      </div>

      {/* iPhone Duo Transparent Side-Column Liquid Glass Nav Pill (only when Duo side-column is active) */}
      {duoSide && (
        <nav className="v-duo-rail" aria-label="iPhone Duo 侧栏导航">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                title={item.label}
                onClick={() => setActiveTab(item.id)}
                className={`v-duo-rail-btn cursor-pointer ${active ? 'active' : ''}`}
              >
                <Icon className="w-[18px] h-[18px]" />
                {item.id === 'alerts' && unreadAlerts > 0 && (
                  <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-rose-500" />
                )}
              </button>
            );
          })}
          <button
            type="button"
            title="切换明暗主题"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            className="v-duo-rail-btn cursor-pointer"
          >
            {theme === 'dark' ? <Sun className="w-[17px] h-[17px]" /> : <Moon className="w-[17px] h-[17px]" />}
          </button>
        </nav>
      )}

      {/* Straight Phone Frosted Bottom Tab Bar (< md) */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 z-30 v-bottom-nav">
        <div className="grid grid-cols-5 px-1 py-1.5">
          {NAV_ITEMS.filter((n) => n.id !== 'settings').map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`relative flex flex-col items-center justify-center gap-0.5 py-1 rounded-xl transition-colors ${
                  active ? 'text-[var(--v-text)]' : 'text-[var(--v-text-2)]'
                }`}
              >
                <span className="relative">
                  <Icon className="w-[18px] h-[18px]" />
                  {item.id === 'alerts' && unreadAlerts > 0 && (
                    <span className="absolute -top-1 -right-2 min-w-[14px] h-[14px] px-1 text-[9px] font-bold rounded-full bg-rose-500 text-white flex items-center justify-center">
                      {unreadAlerts > 99 ? '99+' : unreadAlerts}
                    </span>
                  )}
                  {item.id === 'bans' && bannedCount > 0 && (
                    <span className="absolute -top-1 -right-2 min-w-[14px] h-[14px] px-1 text-[9px] font-bold rounded-full bg-rose-500/85 text-white flex items-center justify-center">
                      {bannedCount}
                    </span>
                  )}
                </span>
                <span className="text-[10.5px] font-medium whitespace-nowrap">{item.shortLabel}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Overlays */}
      <IpDetailDrawer
        ip={drawerIp}
        onClose={() => setDrawerIp(null)}
        onUpdated={refreshActive}
        onToast={showToast}
        aiReady={aiReady}
      />

      <AddIpModal
        isOpen={addModalOpen}
        onClose={() => setAddModalOpen(false)}
        onAdded={(ip) => {
          refreshActive();
          setDrawerIp(ip);
        }}
        onToast={showToast}
      />

      {/* Vercel Floating Toast */}
      {toastMsg && (
        <div className="fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-xl bg-[var(--v-surface-solid)] border border-[var(--v-border-strong)] shadow-2xl text-[13px] font-medium flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-emerald-500" />
          <span>{toastMsg}</span>
        </div>
      )}
    </div>
  );
}
