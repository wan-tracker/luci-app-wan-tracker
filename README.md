# luci-app-wan-tracker

OpenWrt / ImmortalWrt 上的 WAN 侧 IP 追踪面板。它记录所有进出 WAN 的外部 IP，告诉你谁在扫你、谁连进了你开放的端口、内网设备都在和谁通信，并可以一键拉黑。

后端是一个 Go 单文件程序（内嵌前端），在路由器上运行：可以装 `.apk` 原生运行，也可以用 Docker 镜像运行。

## 功能

- **实时面板**：WAN 实时吞吐、地球 / 平面地图、实时事件流（SSE）、当前活跃连接。
- **IP 台账**：每个外部 IP 的归属地、ASN、访问记录、端口分布，可加分类、标签、别名、备注，或设为重点追踪。
- **行为研判**：识别常见入站意图（SSH 爆破、端口扫描、各类服务探测等）；识别自己连接断开后才到的“残包”，避免误判为扫描；接入 Spamhaus DROP（IPv4 / IPv6）、FireHOL Level 1/2 和 Tor 节点威胁情报。
- **防火墙拉黑**：基于 nftables 集合，支持永久或定时双向封禁单个 IP 和 IPv4 / IPv6 网段；Dropbear SSH 爆破、端口扫描仍只自动封禁单个 IP。
- **Discord 推送**：重点追踪 IP 出现、拉黑、入站放行时推送；Webhook 加密保存。
- **AI 分析（可选）**：填入自己的模型接口（OpenAI Responses、OpenAI Chat Completions 或 Anthropic Messages 格式），可以让模型解读单个 IP，或每天推送一份摘要到 Discord。模型只给意见，不会改防火墙。
- **存储**：SQLite；同一条流 10 分钟内的重复只存一行并计次；入站、出站明细分别设置保留天数，IP 档案永久保存。

## 工作方式

```
nftables (90-wan-tracker.nft) ──NFLOG group 10──> ulogd ──JSON──> wan-tracker ──> SQLite
/proc/net/nf_conntrack ───────────────────────────────────────────┘      └──> Web 面板 :8088
```

- `pkgroot/etc/nftables.d/90-wan-tracker.nft` 在 fw4 的 `inet fw4` 表里加入日志规则和拉黑集合。
- ulogd 把日志写成 JSON，后端实时读取；活跃连接和流量来自 conntrack。
- GeoIP 使用 MaxMind 格式的 `Country.mmdb` 和 `ASN.mmdb`（默认读取 OpenClash 自带的库，路径可在 LuCI 中修改）。

## 环境要求

- 使用 apk 包管理器、fw4（nftables）的 OpenWrt / ImmortalWrt。
- 依赖包：`ulogd ulogd-mod-nflog ulogd-mod-json ulogd-mod-extra kmod-nfnetlink-log luci-base`（安装时自动拉取）。
- 默认 WAN 接口为 `pppoe-wan`。如果不同，需要同时修改 LuCI 里的 WAN 接口和 `90-wan-tracker.nft` 中的 `iifname` / `oifname`。

## 构建

前端：

```sh
cd wan-tracker/frontend
npm install
npm run build        # 输出到 wan-tracker-native/go/static，会被编译进二进制
```

> 前端只依赖公开的 npm 包（HeroUI 开源版 + Tailwind CSS），无需任何授权或 API Key。

打包：`build.sh` 通过 ssh 在一台装有 Go 1.23+ 和 Docker 的 Linux 主机上编译 Go 程序，并用 `apk mkpkg` 打包签名。签名密钥首次构建时生成在构建机的 `~/.local/share/wan-tracker-signing/`，之后一直复用。

```sh
cd wan-tracker-native
cat > build.env <<'EOF'          # 不会被提交
BUILD_HOST="user@build-box"
ROUTER="root@192.168.1.1"
EOF
./build.sh 1.7.1-r1              # 构建并安装到路由器
./build.sh 1.7.1-r1 --no-install # 只构建，产物在 ../export/
```

其他架构可设置 `GOARCH` 和 `APK_ARCH`（例如 `GOARCH=arm64 APK_ARCH=aarch64_generic`）。

## 安装

从 [Releases](https://github.com/wan-tracker/luci-app-wan-tracker/releases) 下载 `luci-app-wan-tracker-<版本>.apk` 和签名公钥 `wan-tracker-apk.pem`，传到路由器后执行（目前只提供 x86_64 版本；其他架构可以用下面的 Docker 镜像，或参照上文「构建」自行编译）：

```sh
cp wan-tracker-apk.pem /etc/apk/keys/
apk add luci-app-wan-tracker-<版本>.apk
```

装好后在 LuCI 的「服务 → WAN 流量追踪」中启用，并打开 `http://<路由器>:8088`。

安装脚本只在 nft 规则文件变化时才执行 `fw4 reload`：重载会重建整张 `inet fw4` 表，期间其他放在这张表里的规则（例如 OpenClash 的透明代理）会短暂失效。

## Docker 运行

镜像 `ghcr.io/wan-tracker/luci-app-wan-tracker`，支持 `linux/amd64`、`linux/arm64`、`linux/arm/v7`，适合已经装了 Docker 的路由器，或者 `.apk` 不支持的架构。

容器仍然要跑在路由器上：它读取路由器的 conntrack、ulogd 日志和 DHCP 租约，并往 `inet fw4` 的集合里写拉黑条目，所以需要宿主网络、宿主 PID（轮转日志后通知 ulogd）和 `NET_ADMIN` 权限。不要和 `.apk` 版同时运行。

1. 宿主机准备（只需一次）：安装 ulogd、写入 ulogd 配置和 nft 规则，并让日志目录在开机时自动重建。支持 apk 和 opkg 两种包管理器。

   ```sh
   wget -O host-setup.sh https://raw.githubusercontent.com/wan-tracker/luci-app-wan-tracker/main/docker/host-setup.sh
   sh host-setup.sh pppoe-wan    # 参数为 WAN 接口名
   ```

   脚本最后会执行一次 `fw4 reload`（影响同上）。

2. 把 `Country.mmdb`、`ASN.mmdb` 放进 `/opt/docker/wan-tracker-data`，或者在 compose 文件里挂载 OpenClash 的 `/etc/openclash`。

3. 启动：

   ```sh
   wget https://raw.githubusercontent.com/wan-tracker/luci-app-wan-tracker/main/docker/docker-compose.yml
   docker compose up -d
   ```

   没有 `docker compose` 时：

   ```sh
   docker run -d --name wan-tracker --restart unless-stopped \
     --network host --pid host --cap-add NET_ADMIN \
     -v /var/run/wan-tracker:/var/run/wan-tracker \
     -v /etc/wan-tracker:/etc/wan-tracker \
     -v /opt/docker/wan-tracker-data:/opt/docker/wan-tracker-data \
     --mount type=bind,src=/tmp/dhcp.leases,dst=/tmp/dhcp.leases,readonly \
     --mount type=bind,src=/etc/TZ,dst=/etc/TZ,readonly \
     ghcr.io/wan-tracker/luci-app-wan-tracker:latest \
     -wan-iface=pppoe-wan -asn-db=/opt/docker/wan-tracker-data/ASN.mmdb
   ```

Docker 版没有 LuCI 页面，下表中的选项改为容器启动参数：`-listen`、`-wan-iface`、`-data-dir`、`-retention-days`、`-country-db`、`-asn-db`、`-host IP=名称`（可重复）。其余设置仍在 Web 面板中完成。

卸载：删除容器后，删除 `/etc/nftables.d/90-wan-tracker.nft` 和 `/etc/init.d/wan-tracker-logdir`，用 `/etc/ulogd.conf.orig` 还原 ulogd 配置，再执行 `fw4 reload`。

## 配置

`/etc/config/wan-tracker`：

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `listen_port` | `8088` | 面板端口 |
| `wan_iface` | `pppoe-wan` | WAN 接口 |
| `data_dir` | `/opt/docker/wan-tracker-data` | 数据库目录，建议放在外置存储 |
| `retention_days` | `60` | 入站明细保留天数（出站在面板中单独设置） |
| `country_db` / `asn_db` | 见 LuCI | GeoIP 数据库路径 |
| `list host` | 无 | 内网设备名称，格式 `IP=名称`，优先于 DHCP 主机名 |

Discord 和 AI 在 Web 面板的「设置」页配置，拉黑策略在「防火墙拉黑」页配置。

在「防火墙拉黑 → 分布式扫描」点「拉黑网段」，可选卡片上的 CIDR 或出现过扫描来源的 IPv4 `/24`、IPv6 `/64`。ASN 不是单一网段，不会按整个运营商封禁。即使所有已知 IP 都已拉黑，也可以再封网段。手动输入框支持 CIDR 网络地址（IPv4 最宽 `/16`，IPv6 最宽 `/32`）。

选择网段时，面板会列出本组在该段的扫描来源、整个网段的地址总数和其余地址数。若近 24 小时有发往该网段的出站记录，还会显示不同目标 IP 的数量。出站记录不代表连接成功，也不能据此判断具体网站或服务；没有记录也不表示封禁一定无影响。

整段封禁会同时阻断路由器和内网对该网段的访问，包括从未扫描过的地址。新增网段不能覆盖本机、内网或已有白名单 IP，也不能和已封网段重叠。单 IP 规则与网段规则独立计时；解封或到期只移除对应规则。

**旧版升级**：`.apk` 会随包更新 nft 规则；Docker 用户还需同步新版 `wan-tracker-native/pkgroot/etc/nftables.d/90-wan-tracker.nft` 到宿主机 `/etc/nftables.d/`，保留实际 WAN 接口名并执行 `fw4 reload`，仅更新容器不会创建网段集合。

「设置 → 威胁情报黑名单」统一控制名单下载和本地比对。[Spamhaus DROP](https://www.spamhaus.org/blocklists/do-not-route-or-peer/) 由 The Spamhaus Project 提供，无需 API Key。IPv4、IPv6 名单分别缓存，每 24 小时更新一次，手动更新也遵守该间隔。命中会在事件和 IP 详情中标记，可在详情中手动拉黑该 IP；不会仅因命中就自动封禁。名单数据适用 [Spamhaus DROP 使用条款](https://www.spamhaus.org/blocklists/drop-fair-use-policy/)。

## 隐私与安全

- 面板没有登录认证，请只在局域网或 VPN 内访问 8088 端口，不要暴露到公网。
- Discord Webhook 和 AI 接口的 API Key 使用 AES-256-GCM 加密存入数据库，密钥在 `/etc/wan-tracker/secret.key`（升级时保留）。
- AI 分析会把相关统计发送给你配置的模型接口：对方 IP 的归属地、端口和访问记录，以及内网设备名和内网 IPv4 地址；不会发送你的公网 IPv4 / IPv6 地址。

## 许可证

[MIT](LICENSE)
