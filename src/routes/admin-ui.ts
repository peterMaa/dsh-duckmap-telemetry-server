function escapeAttr(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 零外部 CDN 依赖、单文件自包含的轻量管理看板页面（/admin）。
 * - 使用 sessionStorage + Bearer Token 鉴权（无 Cookie，免疫 CSRF）
 * - 所有动态数据均经 HTML 转义渲染（防 XSS）
 * - 支持：核心 KPI、SVG 趋势图、DSH/插件版本分布、模型分析、工具/功能排行、高频错误、显式反馈工单流转、实时事件明细
 */
export function renderAdminHtml(appVersion: string): string {
  const safeVersion = escapeAttr(appVersion)
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dsh-duckmap Telemetry Admin</title>
  <style>
    :root {
      --bg: #0f172a;
      --bg-soft: #1e293b;
      --card: #111c33;
      --border: #253351;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --accent-soft: rgba(56, 189, 248, 0.14);
      --ok: #34d399;
      --ok-soft: rgba(52, 211, 153, 0.14);
      --warn: #fbbf24;
      --warn-soft: rgba(251, 191, 36, 0.14);
      --err: #f87171;
      --err-soft: rgba(248, 113, 113, 0.15);
      --purple: #a78bfa;
      --radius: 12px;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--sans);
      background: radial-gradient(circle at top right, #172554 0%, var(--bg) 52%);
      color: var(--text);
      min-height: 100vh;
      line-height: 1.5;
    }
    .hidden { display: none !important; }
    .mono { font-family: var(--mono); }
    .muted { color: var(--muted); }

    /* Login overlay */
    .login-wrap {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .login-card {
      width: 100%;
      max-width: 420px;
      background: rgba(17, 28, 51, 0.94);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 28px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
    }
    .login-card h1 {
      margin: 0 0 6px;
      font-size: 20px;
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: var(--accent-soft);
      color: var(--accent);
      border: 1px solid rgba(56, 189, 248, 0.25);
    }
    .badge.ok { background: var(--ok-soft); color: var(--ok); border-color: rgba(52, 211, 153, 0.25); }
    .badge.warn { background: var(--warn-soft); color: var(--warn); border-color: rgba(251, 191, 36, 0.25); }
    .badge.err { background: var(--err-soft); color: var(--err); border-color: rgba(248, 113, 113, 0.25); }
    .badge.neutral { background: rgba(148, 163, 184, 0.14); color: var(--muted); border-color: rgba(148, 163, 184, 0.25); }

    input, select, button {
      font: inherit;
      color: inherit;
    }
    .input {
      width: 100%;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: #0b1325;
      color: var(--text);
      outline: none;
    }
    .input:focus { border-color: var(--accent); }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 8px 14px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg-soft);
      color: var(--text);
      cursor: pointer;
      font-size: 13px;
      font-weight: 500;
      transition: background 0.15s, border-color 0.15s;
    }
    .btn:hover { background: #26354f; border-color: #3b517a; }
    .btn.primary {
      background: linear-gradient(135deg, #0284c7, #2563eb);
      border-color: transparent;
      color: #fff;
    }
    .btn.primary:hover { filter: brightness(1.08); }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .login-err {
      margin-top: 10px;
      font-size: 12px;
      color: var(--err);
      min-height: 18px;
    }

    /* App Layout */
    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      backdrop-filter: blur(12px);
      background: rgba(15, 23, 42, 0.85);
      border-bottom: 1px solid var(--border);
      padding: 12px 24px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 700;
      font-size: 16px;
    }
    .controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .select {
      padding: 7px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg-soft);
      font-size: 13px;
      outline: none;
    }
    .container {
      max-width: 1360px;
      margin: 0 auto;
      padding: 20px 24px 48px;
    }
    .tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 20px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 12px;
    }
    .tab-btn {
      padding: 8px 16px;
      border-radius: 8px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted);
      cursor: pointer;
      font-size: 14px;
      font-weight: 600;
    }
    .tab-btn:hover { color: var(--text); background: rgba(255, 255, 255, 0.04); }
    .tab-btn.active {
      color: var(--accent);
      background: var(--accent-soft);
      border-color: rgba(56, 189, 248, 0.3);
    }

    /* Cards & Grids */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(195px, 1fr));
      gap: 14px;
      margin-bottom: 20px;
    }
    .kpi {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px 18px;
    }
    .kpi-label { font-size: 12px; color: var(--muted); margin-bottom: 6px; }
    .kpi-val { font-size: 26px; font-weight: 700; letter-spacing: -0.02em; }
    .kpi-sub { font-size: 12px; color: var(--muted); margin-top: 4px; }

    .grid-2 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(460px, 1fr));
      gap: 16px;
      margin-bottom: 18px;
    }
    @media (max-width: 640px) {
      .grid-2 { grid-template-columns: 1fr; }
      .container { padding: 14px; }
    }
    .panel {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px;
      margin-bottom: 18px;
    }
    .panel-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 14px;
    }
    .panel-title {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
    }

    /* Tables */
    .table-wrap { overflow-x: auto; }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    th, td {
      text-align: left;
      padding: 9px 10px;
      border-bottom: 1px solid rgba(37, 51, 81, 0.7);
      vertical-align: top;
    }
    th {
      color: var(--muted);
      font-weight: 600;
      font-size: 12px;
      white-space: nowrap;
    }
    tr:hover td { background: rgba(255, 255, 255, 0.02); }
    .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }

    .bar-bg {
      width: 100%;
      max-width: 110px;
      height: 6px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.16);
      overflow: hidden;
      display: inline-block;
      vertical-align: middle;
      margin-right: 6px;
    }
    .bar-fill {
      height: 100%;
      border-radius: 999px;
      background: linear-gradient(90deg, #38bdf8, #818cf8);
    }

    /* Chart */
    .chart-box { width: 100%; overflow-x: auto; }
    .chart-legend {
      display: flex;
      gap: 16px;
      font-size: 12px;
      color: var(--muted);
    }
    .dot {
      display: inline-block;
      width: 9px;
      height: 9px;
      border-radius: 50%;
      margin-right: 5px;
    }

    /* Feedback cards */
    .filter-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      margin-bottom: 14px;
    }
    .fb-item {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
      margin-bottom: 12px;
      background: rgba(11, 19, 37, 0.55);
    }
    .fb-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
      font-size: 12px;
    }
    .fb-comment {
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 14px;
      margin: 8px 0 10px;
      color: #f1f5f9;
    }
    .fb-tags {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 11px;
      color: var(--muted);
    }
    .tag-pill {
      padding: 2px 7px;
      border-radius: 6px;
      background: rgba(148, 163, 184, 0.12);
      border: 1px solid rgba(148, 163, 184, 0.2);
    }
    .status-banner {
      padding: 10px 14px;
      border-radius: 8px;
      margin-bottom: 14px;
      font-size: 13px;
      background: var(--err-soft);
      border: 1px solid rgba(248, 113, 113, 0.35);
      color: var(--err);
    }
    .empty {
      text-align: center;
      padding: 28px 12px;
      color: var(--muted);
      font-size: 13px;
    }
    .pager {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-top: 12px;
      font-size: 12px;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <!-- Login View -->
  <div id="loginView" class="login-wrap">
    <form id="loginForm" class="login-card">
      <h1>dsh-duckmap 埋点看板 <span class="badge">${safeVersion}</span></h1>
      <p class="muted" style="font-size:13px;margin:0 0 18px;">
        请输入服务端配置的 <span class="mono">ADMIN_TOKEN</span> 以访问统计指标与用户反馈工单。
      </p>
      <label style="display:block;font-size:12px;color:var(--muted);margin-bottom:6px;">管理员令牌（ADMIN_TOKEN）</label>
      <input id="tokenInput" class="input mono" type="password" autocomplete="current-password" placeholder="粘贴 ADMIN_TOKEN" required />
      <div id="loginErr" class="login-err"></div>
      <button id="loginBtn" class="btn primary" type="submit" style="width:100%;margin-top:8px;padding:10px;">
        验证并进入看板
      </button>
    </form>
  </div>

  <!-- Dashboard View -->
  <div id="appView" class="hidden">
    <header class="topbar">
      <div class="brand">
        <span>dsh-duckmap Telemetry Admin</span>
        <span id="serverVerBadge" class="badge">${safeVersion}</span>
        <span id="queueBadge" class="badge ok">队列正常</span>
      </div>
      <div class="controls">
        <select id="daysSelect" class="select" aria-label="统计时间范围">
          <option value="7">近 7 天</option>
          <option value="14">近 14 天</option>
          <option value="30" selected>近 30 天</option>
          <option value="90">近 90 天</option>
        </select>
        <button id="refreshBtn" class="btn">刷新数据</button>
        <button id="logoutBtn" class="btn">退出登录</button>
      </div>
    </header>

    <main class="container">
      <div id="errorBanner" class="status-banner hidden"></div>

      <nav class="tabs">
        <button class="tab-btn active" data-tab="overview">总览与版本</button>
        <button class="tab-btn" data-tab="models">模型与工具分析</button>
        <button class="tab-btn" data-tab="feedback">用户反馈工单 <span id="openFbBadge" class="badge warn" style="margin-left:4px;">0</span></button>
        <button class="tab-btn" data-tab="events">实时事件流水</button>
      </nav>

      <!-- Tab 1: Overview -->
      <section id="tab-overview">
        <div id="kpiGrid" class="kpi-grid"></div>

        <div class="panel">
          <div class="panel-head">
            <h2 class="panel-title">日级活跃与事件趋势（UTC）</h2>
            <div class="chart-legend">
              <span><i class="dot" style="background:#38bdf8"></i>事件数</span>
              <span><i class="dot" style="background:#a78bfa"></i>会话数</span>
              <span><i class="dot" style="background:#34d399"></i>DAU</span>
            </div>
          </div>
          <div id="trendChart" class="chart-box"></div>
        </div>

        <div class="grid-2">
          <div class="panel" style="margin-bottom:0;">
            <div class="panel-head"><h2 class="panel-title">DSH 客户端 × 插件版本分布</h2></div>
            <div id="versionsTable" class="table-wrap"></div>
          </div>
          <div class="panel" style="margin-bottom:0;">
            <div class="panel-head"><h2 class="panel-title">操作系统与架构分布</h2></div>
            <div id="platformsTable" class="table-wrap"></div>
          </div>
        </div>
      </section>

      <!-- Tab 2: Models & Tools -->
      <section id="tab-models" class="hidden">
        <div class="panel">
          <div class="panel-head"><h2 class="panel-title">会话模型分布、GIS 启用率、出图转化与报错率</h2></div>
          <div id="modelsTable" class="table-wrap"></div>
        </div>

        <div class="grid-2">
          <div class="panel" style="margin-bottom:0;">
            <div class="panel-head"><h2 class="panel-title">webgis_* 工具调用排行与 P95 耗时</h2></div>
            <div id="toolsTable" class="table-wrap"></div>
          </div>
          <div class="panel" style="margin-bottom:0;">
            <div class="panel-head"><h2 class="panel-title">核心功能事件排行与 P95 耗时</h2></div>
            <div id="featuresTable" class="table-wrap"></div>
          </div>
        </div>

        <div class="panel" style="margin-top:18px;">
          <div class="panel-head"><h2 class="panel-title">高频错误码排行（status = error）</h2></div>
          <div id="errorsTable" class="table-wrap"></div>
        </div>
      </section>

      <!-- Tab 3: Feedback -->
      <section id="tab-feedback" class="hidden">
        <div class="panel">
          <div class="panel-head">
            <h2 class="panel-title">显式用户反馈工单处理</h2>
            <span id="fbSummaryText" class="muted" style="font-size:12px;"></span>
          </div>
          <div class="filter-bar">
            <select id="fbStatusFilter" class="select">
              <option value="all">全部状态</option>
              <option value="0" selected>待处理 (new)</option>
              <option value="1">已分类 (triaged)</option>
              <option value="2">已解决 (resolved)</option>
              <option value="3">垃圾/无效 (spam)</option>
            </select>
            <select id="fbCatFilter" class="select">
              <option value="all">全部分类</option>
              <option value="bug">缺陷反馈 (bug)</option>
              <option value="feature">功能建议 (feature)</option>
              <option value="performance">性能问题 (performance)</option>
              <option value="ux">交互体验 (ux)</option>
              <option value="gis_accuracy">GIS 精度 (gis_accuracy)</option>
              <option value="other">其他 (other)</option>
            </select>
            <input id="fbSearchInput" class="input" style="max-width:260px;padding:7px 10px;" placeholder="搜索反馈内容 / 模型 / ID" />
            <button id="fbSearchBtn" class="btn">查询</button>
          </div>
          <div id="fbList"></div>
          <div id="fbPager" class="pager"></div>
        </div>
      </section>

      <!-- Tab 4: Recent Events -->
      <section id="tab-events" class="hidden">
        <div class="panel">
          <div class="panel-head">
            <h2 class="panel-title">最近 30 条埋点事件流水（已脱敏）</h2>
            <span id="lastUpdatedText" class="muted" style="font-size:12px;"></span>
          </div>
          <div id="recentEventsTable" class="table-wrap"></div>
        </div>
      </section>
    </main>
  </div>

  <script>
    (function () {
      const TOKEN_KEY = 'duckmap_telemetry_admin_token';
      const BASE_PATH = window.location.pathname.replace(/\\/+$/, '');
      const API_BASE = BASE_PATH + '/api';

      const state = {
        token: sessionStorage.getItem(TOKEN_KEY) || '',
        days: 30,
        tab: 'overview',
        fbPage: 1,
        fbLimit: 20,
      };

      const $ = (id) => document.getElementById(id);

      function esc(v) {
        if (v === null || v === undefined) return '';
        return String(v)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function fmtNum(n) {
        return Number(n || 0).toLocaleString('en-US');
      }

      function fmtMs(ms) {
        if (ms === null || ms === undefined) return '-';
        if (ms >= 1000) return (ms / 1000).toFixed(2) + 's';
        return Math.round(ms) + 'ms';
      }

      function showBanner(msg) {
        const el = $('errorBanner');
        if (!msg) {
          el.classList.add('hidden');
          el.textContent = '';
          return;
        }
        el.textContent = msg;
        el.classList.remove('hidden');
      }

      async function apiFetch(path, opts = {}) {
        const headers = Object.assign(
          { Authorization: 'Bearer ' + state.token },
          opts.headers || {},
        );
        const res = await fetch(API_BASE + path, Object.assign({}, opts, { headers }));
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) {
          logout('管理员令牌无效或已失效，请重新登录。');
          throw new Error('Unauthorized');
        }
        if (!res.ok) {
          throw new Error((data && data.error && data.error.message) || ('HTTP ' + res.status));
        }
        return data;
      }

      function showLogin(errMsg) {
        $('appView').classList.add('hidden');
        $('loginView').classList.remove('hidden');
        $('loginErr').textContent = errMsg || '';
        $('tokenInput').focus();
      }

      function showApp() {
        $('loginView').classList.add('hidden');
        $('appView').classList.remove('hidden');
      }

      function logout(msg) {
        state.token = '';
        sessionStorage.removeItem(TOKEN_KEY);
        $('tokenInput').value = '';
        showLogin(msg || '');
      }

      function renderKpis(summary, server) {
        const cards = [
          { label: 'DAU / WAU / MAU', val: fmtNum(summary.dau) + ' / ' + fmtNum(summary.wau) + ' / ' + fmtNum(summary.mau), sub: '粘性 DAU/MAU: ' + summary.stickiness_pct + '%' },
          { label: '累计授权用户', val: fmtNum(summary.total_opted_in_users), sub: '同意开启统计的独立设备' },
          { label: '窗口期会话数', val: fmtNum(summary.window_sessions), sub: '近 ' + state.days + ' 天活跃会话' },
          { label: '窗口期事件总量', val: fmtNum(summary.window_events), sub: '工具调用 ' + fmtNum(summary.tool_calls) + ' 次' },
          { label: '工具报错率', val: summary.tool_error_rate_pct + '%', sub: summary.tool_error_rate_pct > 5 ? '建议关注高频错误码' : '运行稳定' },
          { label: '待处理反馈 / 删除队列', val: fmtNum(summary.open_feedback_count) + ' / ' + fmtNum(summary.pending_deletions_count), sub: '运行版本 ' + (server.version || '-') + ' · 运行 ' + Math.floor((server.uptime_s || 0) / 60) + 'm' },
        ];
        $('kpiGrid').innerHTML = cards.map((c) =>
          '<div class="kpi"><div class="kpi-label">' + esc(c.label) + '</div><div class="kpi-val">' + esc(c.val) + '</div><div class="kpi-sub">' + esc(c.sub) + '</div></div>'
        ).join('');

        $('serverVerBadge').textContent = server.version || '-';
        const q = server.queue || {};
        const qEl = $('queueBadge');
        const utilPct = Math.round((q.utilizationRatio || 0) * 100);
        qEl.textContent = '队列 ' + fmtNum(q.depth || 0) + ' (' + utilPct + '%)';
        qEl.className = 'badge ' + (utilPct >= 80 ? 'err' : utilPct >= 40 ? 'warn' : 'ok');
        $('openFbBadge').textContent = String(summary.open_feedback_count || 0);
      }

      function renderTrendChart(trend) {
        if (!trend || trend.length === 0) {
          $('trendChart').innerHTML = '<div class="empty">暂无趋势数据</div>';
          return;
        }
        const W = 920, H = 220, padL = 44, padR = 16, padT = 16, padB = 30;
        const innerW = W - padL - padR;
        const innerH = H - padT - padB;
        const maxEvents = Math.max(1, ...trend.map((d) => d.events));
        const maxSub = Math.max(1, ...trend.map((d) => Math.max(d.sessions, d.dau)));
        const stepX = trend.length > 1 ? innerW / (trend.length - 1) : innerW;
        const barW = Math.max(4, Math.min(20, (innerW / trend.length) * 0.52));

        let bars = '';
        let sessPts = [];
        let dauPts = [];
        let labels = '';
        const labelStep = Math.max(1, Math.ceil(trend.length / 8));

        trend.forEach((d, i) => {
          const cx = padL + (trend.length > 1 ? i * stepX : innerW / 2);
          const bh = (d.events / maxEvents) * innerH;
          const by = padT + innerH - bh;
          bars += '<rect x="' + (cx - barW / 2).toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="2" fill="rgba(56,189,248,0.42)"><title>' + esc(d.date) + ' · 事件:' + d.events + ' · 会话:' + d.sessions + ' · DAU:' + d.dau + ' · 错误:' + d.errors + '</title></rect>';

          const sy = padT + innerH - (d.sessions / maxSub) * innerH;
          const dy = padT + innerH - (d.dau / maxSub) * innerH;
          sessPts.push(cx.toFixed(1) + ',' + sy.toFixed(1));
          dauPts.push(cx.toFixed(1) + ',' + dy.toFixed(1));

          if (i % labelStep === 0 || i === trend.length - 1) {
            labels += '<text x="' + cx.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" fill="#94a3b8" font-size="11">' + esc(d.date.slice(5)) + '</text>';
          }
        });

        let grid = '';
        for (let g = 0; g <= 4; g++) {
          const gy = padT + (innerH / 4) * g;
          const gv = Math.round(maxEvents * (1 - g / 4));
          grid += '<line x1="' + padL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + gy.toFixed(1) + '" stroke="rgba(148,163,184,0.14)" stroke-dasharray="3,3" />';
          grid += '<text x="' + (padL - 6) + '" y="' + (gy + 4).toFixed(1) + '" text-anchor="end" fill="#64748b" font-size="10">' + gv + '</text>';
        }

        $('trendChart').innerHTML =
          '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;min-width:560px;height:220px;display:block;">' +
          grid + bars +
          '<polyline fill="none" stroke="#a78bfa" stroke-width="2" points="' + sessPts.join(' ') + '" />' +
          '<polyline fill="none" stroke="#34d399" stroke-width="2" points="' + dauPts.join(' ') + '" />' +
          labels +
          '</svg>';
      }

      function renderTable(elId, cols, rows, emptyText) {
        if (!rows || rows.length === 0) {
          $(elId).innerHTML = '<div class="empty">' + esc(emptyText || '暂无数据') + '</div>';
          return;
        }
        const thead = '<thead><tr>' + cols.map((c) => '<th class="' + (c.num ? 'num' : '') + '">' + esc(c.label) + '</th>').join('') + '</tr></thead>';
        const tbody = '<tbody>' + rows.map((r) => '<tr>' + cols.map((c) => '<td class="' + (c.num ? 'num' : '') + '">' + c.render(r) + '</td>').join('') + '</tr>').join('') + '</tbody>';
        $(elId).innerHTML = '<table>' + thead + tbody + '</table>';
      }

      function renderOverviewData(resp) {
        const d = resp.data;
        renderKpis(d.summary, resp.server || {});
        renderTrendChart(d.daily_trend);

        renderTable('versionsTable', [
          { label: 'DSH 版本', render: (r) => '<span class="mono">' + esc(r.dsh_version) + '</span>' },
          { label: '插件版本', render: (r) => '<span class="badge">' + esc(r.plugin_version) + '</span>' },
          { label: '活跃用户', num: true, render: (r) => fmtNum(r.active_users) },
          { label: '占比', num: true, render: (r) => '<span class="bar-bg"><span class="bar-fill" style="width:' + Math.min(100, r.user_share_pct) + '%"></span></span>' + r.user_share_pct + '%' },
        ], d.versions, '暂无版本分布数据');

        renderTable('platformsTable', [
          { label: '操作系统', render: (r) => '<span class="mono">' + esc(r.os_name) + '</span>' },
          { label: 'CPU 架构', render: (r) => '<span class="mono muted">' + esc(r.os_arch) + '</span>' },
          { label: '活跃用户', num: true, render: (r) => fmtNum(r.active_users) },
        ], d.platforms, '暂无平台分布数据');

        renderTable('modelsTable', [
          { label: '模型供应商', render: (r) => '<span class="mono">' + esc(r.model_provider) + '</span>' },
          { label: '模型名称', render: (r) => '<span class="mono">' + esc(r.model_name) + '</span>' },
          { label: '会话数', num: true, render: (r) => fmtNum(r.session_count) },
          { label: '占比', num: true, render: (r) => r.session_share_pct + '%' },
          { label: '活跃用户', num: true, render: (r) => fmtNum(r.active_users) },
          { label: 'GIS 启用率', num: true, render: (r) => r.gis_mode_rate_pct + '%' },
          { label: '出图转化率', num: true, render: (r) => r.export_conv_pct + '%' },
          { label: '工具报错率', num: true, render: (r) => '<span class="badge ' + (r.tool_error_rate_pct > 5 ? 'err' : 'ok') + '">' + r.tool_error_rate_pct + '%</span>' },
        ], d.models, '暂无模型会话统计');

        renderTable('toolsTable', [
          { label: '工具名', render: (r) => '<span class="mono">' + esc(r.tool_name) + '</span>' },
          { label: '调用量', num: true, render: (r) => fmtNum(r.total_calls) },
          { label: '成功率', num: true, render: (r) => '<span class="badge ' + (r.success_rate_pct < 95 ? 'warn' : 'ok') + '">' + r.success_rate_pct + '%</span>' },
          { label: 'P95 耗时', num: true, render: (r) => '<span class="mono">' + esc(fmtMs(r.p95_duration_ms)) + '</span>' },
        ], d.tools, '暂无 webgis_* 工具调用记录');

        renderTable('featuresTable', [
          { label: '类别', render: (r) => '<span class="badge neutral">' + esc(r.event_type) + '</span>' },
          { label: '事件名', render: (r) => '<span class="mono">' + esc(r.event_name) + '</span>' },
          { label: '次数', num: true, render: (r) => fmtNum(r.total_calls) },
          { label: '成功率', num: true, render: (r) => r.success_rate_pct + '%' },
          { label: 'P95 耗时', num: true, render: (r) => '<span class="mono">' + esc(fmtMs(r.p95_duration_ms)) + '</span>' },
        ], d.features, '暂无功能事件记录');

        renderTable('errorsTable', [
          { label: '错误码', render: (r) => '<span class="badge err mono">' + esc(r.error_code) + '</span>' },
          { label: '关联事件', render: (r) => '<span class="mono">' + esc(r.event_name) + '</span>' },
          { label: '发生次数', num: true, render: (r) => fmtNum(r.occurrences) },
          { label: '影响用户', num: true, render: (r) => fmtNum(r.affected_users) },
        ], d.errors, '当前窗口期无错误事件');

        const statusBadge = (s) => s === 1 ? '<span class="badge ok">ok</span>' : s === 2 ? '<span class="badge warn">canceled</span>' : '<span class="badge err">error</span>';
        renderTable('recentEventsTable', [
          { label: '接收时间 (UTC)', render: (r) => '<span class="mono muted">' + esc(String(r.server_ts).slice(0, 19)) + '</span>' },
          { label: '端 / 类别', render: (r) => '<span class="badge neutral">' + esc(r.event_source) + '</span> <span class="badge">' + esc(r.event_type) + '</span>' },
          { label: '事件名', render: (r) => '<span class="mono">' + esc(r.event_name) + '</span>' },
          { label: '状态', render: (r) => statusBadge(r.status) + (r.error_code ? ' <span class="mono muted" style="font-size:11px;">' + esc(r.error_code) + '</span>' : '') },
          { label: '耗时', num: true, render: (r) => '<span class="mono">' + esc(fmtMs(r.duration_ms)) + '</span>' },
          { label: '模型', render: (r) => '<span class="mono muted">' + esc((r.model_provider ? r.model_provider + '/' : '') + (r.model_name || '-')) + '</span>' },
          { label: '版本 (DSH/插件)', render: (r) => '<span class="mono muted">' + esc((r.dsh_version || '-') + ' / ' + (r.plugin_version || '-')) + '</span>' },
          { label: 'UID', render: (r) => '<span class="mono muted">' + esc(r.uid_preview) + '</span>' },
        ], d.recent_events, '暂无埋点事件');

        $('lastUpdatedText').textContent = '更新于 ' + new Date().toLocaleTimeString();
      }

      const TRIAGE_LABELS = { 0: '待处理', 1: '已分类', 2: '已解决', 3: '垃圾/无效' };

      async function loadFeedback() {
        const status = $('fbStatusFilter').value;
        const category = $('fbCatFilter').value;
        const q = $('fbSearchInput').value.trim();
        const qs = new URLSearchParams({
          status,
          category,
          page: String(state.fbPage),
          limit: String(state.fbLimit),
        });
        if (q) qs.set('q', q);

        const resp = await apiFetch('/feedback?' + qs.toString());
        const d = resp.data;
        const c = d.counts_by_status || {};
        $('fbSummaryText').textContent =
          '待处理 ' + (c['0'] || 0) + ' · 已分类 ' + (c['1'] || 0) + ' · 已解决 ' + (c['2'] || 0) + ' · 垃圾 ' + (c['3'] || 0);
        $('openFbBadge').textContent = String(c['0'] || 0);

        if (!d.items || d.items.length === 0) {
          $('fbList').innerHTML = '<div class="empty">当前筛选条件下暂无用户反馈</div>';
        } else {
          $('fbList').innerHTML = d.items.map((item) => {
            const stars = item.rating ? '★'.repeat(item.rating) + '☆'.repeat(5 - item.rating) : '未评分';
            const tags = (item.context_tags || []).map((t) => '<span class="tag-pill">#' + esc(t) + '</span>').join('');
            const opts = [0, 1, 2, 3].map((v) =>
              '<option value="' + v + '"' + (item.triage_status === v ? ' selected' : '') + '>' + TRIAGE_LABELS[v] + '</option>'
            ).join('');
            return (
              '<div class="fb-item">' +
                '<div class="fb-meta">' +
                  '<div>' +
                    '<span class="badge">' + esc(item.category) + '</span> ' +
                    '<span class="badge warn">' + esc(stars) + '</span> ' +
                    '<span class="mono muted" style="margin-left:6px;">#' + item.id + ' · ' + esc(String(item.server_ts).slice(0, 19)) + ' UTC</span>' +
                  '</div>' +
                  '<div>' +
                    '<select class="select triage-select" data-id="' + item.id + '" style="padding:4px 8px;font-size:12px;">' + opts + '</select>' +
                  '</div>' +
                '</div>' +
                '<div class="fb-comment">' + esc(item.comment) + '</div>' +
                '<div class="fb-tags">' +
                  '<span class="tag-pill mono">UID: ' + esc(item.uid_preview) + '</span>' +
                  '<span class="tag-pill mono">DSH: ' + esc(item.dsh_version || '-') + '</span>' +
                  '<span class="tag-pill mono">Plugin: ' + esc(item.plugin_version || '-') + '</span>' +
                  (item.model_name ? '<span class="tag-pill mono">Model: ' + esc((item.model_provider ? item.model_provider + '/' : '') + item.model_name) + '</span>' : '') +
                  (item.os_name ? '<span class="tag-pill mono">OS: ' + esc(item.os_name) + '</span>' : '') +
                  tags +
                '</div>' +
              '</div>'
            );
          }).join('');

          document.querySelectorAll('.triage-select').forEach((sel) => {
            sel.addEventListener('change', async (e) => {
              const target = e.target;
              const id = target.getAttribute('data-id');
              const nextStatus = Number(target.value);
              target.disabled = true;
              try {
                await apiFetch('/feedback/' + encodeURIComponent(id) + '/triage', {
                  method: 'PATCH',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ triage_status: nextStatus }),
                });
                await loadFeedback();
              } catch (err) {
                showBanner('更新工单状态失败：' + err.message);
              } finally {
                target.disabled = false;
              }
            });
          });
        }

        const totalPages = Math.max(1, Math.ceil((d.total || 0) / state.fbLimit));
        $('fbPager').innerHTML =
          '<span>共 ' + fmtNum(d.total || 0) + ' 条 · 第 ' + state.fbPage + ' / ' + totalPages + ' 页</span>' +
          '<div style="display:flex;gap:8px;">' +
            '<button id="fbPrevBtn" class="btn"' + (state.fbPage <= 1 ? ' disabled' : '') + '>上一页</button>' +
            '<button id="fbNextBtn" class="btn"' + (state.fbPage >= totalPages ? ' disabled' : '') + '>下一页</button>' +
          '</div>';
        $('fbPrevBtn')?.addEventListener('click', () => { state.fbPage = Math.max(1, state.fbPage - 1); void loadFeedback(); });
        $('fbNextBtn')?.addEventListener('click', () => { state.fbPage = Math.min(totalPages, state.fbPage + 1); void loadFeedback(); });
      }

      async function loadAll() {
        showBanner('');
        $('refreshBtn').disabled = true;
        try {
          const overview = await apiFetch('/overview?days=' + state.days);
          renderOverviewData(overview);
          if (state.tab === 'feedback') {
            await loadFeedback();
          }
        } catch (err) {
          if (err.message !== 'Unauthorized') {
            showBanner('加载统计数据失败：' + err.message);
          }
        } finally {
          $('refreshBtn').disabled = false;
        }
      }

      function switchTab(tab) {
        state.tab = tab;
        document.querySelectorAll('.tab-btn').forEach((b) => {
          b.classList.toggle('active', b.getAttribute('data-tab') === tab);
        });
        ['overview', 'models', 'feedback', 'events'].forEach((t) => {
          $('tab-' + t).classList.toggle('hidden', t !== tab);
        });
        if (tab === 'feedback') {
          void loadFeedback().catch((err) => showBanner('加载反馈列表失败：' + err.message));
        }
      }

      $('loginForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const candidate = $('tokenInput').value.trim();
        if (!candidate) return;
        $('loginBtn').disabled = true;
        $('loginErr').textContent = '';
        state.token = candidate;
        try {
          const overview = await apiFetch('/overview?days=' + state.days);
          sessionStorage.setItem(TOKEN_KEY, candidate);
          showApp();
          renderOverviewData(overview);
        } catch (err) {
          state.token = '';
          $('loginErr').textContent = err.message === 'Unauthorized' ? '管理员令牌错误，请检查服务端 ADMIN_TOKEN。' : ('连接失败：' + err.message);
        } finally {
          $('loginBtn').disabled = false;
        }
      });

      $('logoutBtn').addEventListener('click', () => logout(''));
      $('refreshBtn').addEventListener('click', () => void loadAll());
      $('daysSelect').addEventListener('change', (e) => {
        state.days = Number(e.target.value) || 30;
        void loadAll();
      });
      document.querySelectorAll('.tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
      });
      $('fbStatusFilter').addEventListener('change', () => { state.fbPage = 1; void loadFeedback(); });
      $('fbCatFilter').addEventListener('change', () => { state.fbPage = 1; void loadFeedback(); });
      $('fbSearchBtn').addEventListener('click', () => { state.fbPage = 1; void loadFeedback(); });
      $('fbSearchInput').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); state.fbPage = 1; void loadFeedback(); }
      });

      if (state.token) {
        showApp();
        void loadAll();
      } else {
        showLogin('');
      }
    })();
  </script>
</body>
</html>`
}
