'use strict';
'require form';
'require poll';
'require rpc';
'require uci';
'require view';

const callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: ['name'],
	expect: { '': {} }
});

function getServiceStatus() {
	return L.resolveDefault(callServiceList('wan-tracker'), {}).then(function(res) {
		var isRunning = false;
		try {
			isRunning = res['wan-tracker']['instances']['instance1']['running'];
		} catch (e) {}
		return isRunning;
	});
}

function renderStatus(isRunning, port) {
	if (isRunning) {
		var url = 'http://' + window.location.hostname + ':' + port;
		return '<span style="color:#16a34a;font-weight:600;">● WAN 流量追踪 运行中</span>' +
			'&#160;&#160;<a class="btn cbi-button cbi-button-apply" href="' + url + '" target="_blank" rel="noreferrer noopener">打开 Web 监控面板 (' + port + ')</a>';
	}
	return '<span style="color:#e5484d;font-weight:600;">● WAN 流量追踪 未运行</span>';
}

return view.extend({
	load: function() {
		return uci.load('wan-tracker');
	},

	render: function(data) {
		var m, s, o;
		var webport = uci.get(data, 'config', 'listen_port') || '8088';

		m = new form.Map(
			'wan-tracker',
			'WAN 流量追踪',
			'原生实时监控所有经过 WAN 的双向流量 IP，自动标注外网入站拦截、入站放行与内网出站，支持 3D 全球流量拓扑球、永久历史访问明细及自定义归类追踪。'
		);

		s = m.section(form.TypedSection);
		s.anonymous = true;
		s.render = function() {
			poll.add(function() {
				return L.resolveDefault(getServiceStatus(), false).then(function(running) {
					var el = document.getElementById('wt_service_status');
					if (el) el.innerHTML = renderStatus(running, webport);
				});
			});
			return E('div', { class: 'cbi-section', id: 'wt_status_bar' }, [
				E('p', { id: 'wt_service_status' }, '正在获取服务状态...')
			]);
		};

		s = m.section(form.NamedSection, 'config', 'wan_tracker', '基础设置');

		o = s.option(form.Flag, 'enabled', '启用服务');
		o.default = o.enabled;
		o.rmempty = false;

		o = s.option(form.Value, 'listen_port', 'Web 面板端口');
		o.datatype = 'port';
		o.default = '8088';
		o.rmempty = false;

		o = s.option(form.Value, 'wan_iface', 'WAN 接口名称');
		o.default = 'pppoe-wan';
		o.rmempty = false;

		o = s.option(form.Value, 'data_dir', '数据库存放目录');
		o.default = '/opt/docker/wan-tracker-data';
		o.description = 'SQLite 历史数据库与离线 GeoIP 库目录，建议放在外置存储上。';
		o.rmempty = false;

		o = s.option(form.Value, 'retention_days', '历史明细保留天数');
		o.datatype = 'range(1,3650)';
		o.default = '60';
		o.description = '仅自动清理超期连接明细，IP 档案与分类标签永久保存。';
		o.rmempty = false;

		o = s.option(form.Value, 'country_db', 'GeoIP 国家库路径');
		o.default = '/opt/docker/wan-tracker-data/Country.mmdb';

		o = s.option(form.Value, 'asn_db', 'ASN 运营商库路径');
		o.default = '/etc/openclash/ASN.mmdb';

		o = s.option(form.DynamicList, 'host', '内网设备名称');
		o.placeholder = '192.168.1.10=NAS';
		o.description = '格式为 IP=名称，面板中优先于 DHCP 主机名显示。';

		return m.render();
	}
});
