/* =========================================================================
 * 应用外壳：路由、导航、周期、筛选、同步状态、用户菜单、主题、提示、轮询
 * ========================================================================= */
import {
  $, $$, esc, LS, state, ui, app, http, toast, icon, opt, applyData, addDays, addMonths, lastDayOf, ago, fmtTime, uniq, sum, money, pct, metricVal,
  keyShort, wsName, channelLabel, ioInfo, NONE_KEY, isAdmin, activeFilterCount, METRICS, filterLines,
  PROVIDERS, multiCloud, NO_CC, NO_WS, NO_OWNER, ccName, ownerName, brandName, hasTags, emptyFilters, isSet, facetValues, dimName, DIM_LABEL,
} from './core.js';
import * as Overview from './views/overview.js';
import * as Keys from './views/keys.js';
import * as Key from './views/key.js';
import * as Models from './views/models.js';
import * as Groups from './views/groups.js';
import * as Pivot from './views/pivot.js';
import * as Detail from './views/detail.js';
import * as Gov from './views/governance.js';
import * as Changes from './views/changes.js';
import * as Admin from './views/admin.js';
import * as Day from './views/day.js';
import * as Setup from './setup.js';

const ROUTES = {
  overview: { label: '指挥总览', icon: 'overview', sub: 'AI 算力链路、价值收益、效率增长、成本趋势与治理全景', view: Overview, filters: true },
  keys: { label: 'Key 分析', icon: 'key', sub: '每个 API Key 的费用、用量、效率、预算与属性', view: Keys, filters: true },
  key: { label: 'API Key 详情', nav: 'keys', sub: '单个 Key 的费用、趋势、模型构成、计费项与变更', view: Key, arg: true },
  models: { label: '模型分析', icon: 'model', sub: '模型费用、Token 结构、单位成本与计费维度', view: Models, filters: true },
  workspaces: { label: '业务分析', icon: 'ws', sub: '按业务空间 / 成本中心 / 负责人 / 云厂商汇总费用，逐级下钻到 API Key 与模型', view: Groups, filters: true },
  group: { label: '业务空间详情', nav: 'workspaces', sub: '单个业务空间（或成本中心 / 负责人 / 云厂商）的费用、关联 API Key、模型与趋势', view: { render: (v, arg) => Groups.renderDetail(v, arg) }, arg: true },
  pivot: { label: '成本分摊', icon: 'layers', sub: '多维透视：任选维度交叉汇总，用于成本分摊与结构分析', view: Pivot, filters: true },
  detail: { label: '账单明细', icon: 'list', sub: '逐条账单，与云厂商费用中心账单对应（腾讯云 Key 级费用按用量分摊）', view: Detail, filters: true },
  governance: { label: 'Key 治理', icon: 'shield', sub: '描述、归属、闲置、权限、费用异常与预算检查', view: Gov },
  changes: { label: '变更记录', icon: 'history', sub: '与云厂商同步时检测到的 API Key / 业务空间变化', view: Changes, noData: true, noPeriod: true },
  admin: { label: '系统管理', icon: 'settings', sub: '云厂商接入、数据同步、预算与告警、用户、品牌与备份、安全审计、操作日志、系统日志', view: Admin, admin: true, noData: true, noPeriod: true, arg: true },
};
const NAV = [{ sec: '成本分析' }, 'overview', 'keys', 'models', 'workspaces', 'pivot', 'detail', { sec: '治理' }, 'governance', 'changes', { sec: '系统', admin: true }, 'admin'];
/**
 * 只读分享模式（/share）：share-boot.js 用链接令牌换取分享会话后加载本模块。统计周期与推送范围由服务端固定，
 * 只提供费用分析页面（无治理、变更记录、系统管理、同步、用户菜单），不上报操作日志、不轮询状态、不改写本地保存的周期
 */
const SHARE = window.__TT_SHARE__ || null;
const SHARE_ROUTES = new Set(['overview', 'keys', 'key', 'models', 'workspaces', 'group', 'pivot', 'detail']);
const SHARE_NAV = [{ sec: '成本分析' }, 'overview', 'keys', 'models', 'workspaces', 'pivot', 'detail'];
if (SHARE) { state.share = SHARE; document.documentElement.classList.add('share-mode'); }
let route = { name: 'overview', arg: '' };

/* ---------------- 路由 ----------------
 * 地址格式：#/<页面>[/<参数>]?<统计周期>&<全局筛选>，例如 #/keys?cycle=2026-10&ws=llm-xxx&model=qwen-max
 *  - 统计周期与筛选写入地址：链接可直接分享；每次下钻（点击图表 / 图例 / 单元格）生成一条浏览记录，浏览器“后退”即撤销下钻
 *  - 地址不带查询串时（旧书签、手工输入）沿用当前周期与筛选，并改写为完整地址
 */
const FQ_KEYS = ['provider', 'ws', 'cc', 'owner', 'key', 'model', 'dir', 'item', 'channel', 'q'];
const RANGE_PRESETS = ['today', 'yesterday', '7', '30', '90', '365', 'mtd', 'lastmonth', 'qtd', 'lastquarter', 'q1', 'q2', 'q3', 'q4', 'ytd', 'lastyear'];
function splitHash(h = location.hash) {
  const s = (h || '').replace(/^#\/?/, ''), i = s.indexOf('?');
  return { path: i < 0 ? s : s.slice(0, i), query: i < 0 ? null : s.slice(i + 1) };
}
function parseHash(h = location.hash) {
  const [name, ...rest] = (splitHash(h).path || 'overview').split('/');
  let arg = rest.join('/');
  try { arg = decodeURIComponent(arg); } catch { /* 保留原样 */ }
  // hasOwn：#/constructor、#/toString 等原型属性名不能被当成页面
  const r = Object.hasOwn(ROUTES, name) ? { name, arg: ROUTES[name].arg ? arg : '' } : { name: 'overview', arg: '' };
  if (ROUTES[r.name].admin && state.me && !isAdmin()) return { name: 'overview', arg: '' };
  if (SHARE && !SHARE_ROUTES.has(r.name)) return { name: 'overview', arg: '' };
  return r;
}
const argPath = (name, arg) => {
  if (name !== 'group') return encodeURIComponent(arg);
  const i = arg.indexOf('/');
  return i < 0 ? encodeURIComponent(arg) : `${encodeURIComponent(arg.slice(0, i))}/${encodeURIComponent(arg.slice(i + 1))}`;
};
function stateQuery(name) {
  const r = ROUTES[name];
  if (!r || r.noPeriod) return '';
  const sp = new URLSearchParams(), p = ui.period;
  if (p.mode === 'month') { if (p.cycle) sp.set('cycle', p.cycle); }
  else if (RANGE_PRESETS.includes(p.preset)) sp.set('preset', p.preset);
  else if (p.from && p.to) { sp.set('from', p.from); sp.set('to', p.to); }
  if (r.filters) for (const k of FQ_KEYS) if (isSet(k, ui.f[k])) sp.set(k, ui.f[k]);
  return sp.toString();
}
const buildHash = (name, arg) => { const q = stateQuery(name); return `#/${name}${arg ? '/' + argPath(name, arg) : ''}${q ? '?' + q : ''}`; };
const withState = hash => { if (String(hash).includes('?')) return hash; const r = parseHash(hash); return buildHash(r.name, r.arg); };
const periodKey = p => (p.mode === 'month' ? 'm' + p.cycle : `r${p.from}~${p.to}`);
/** 日期范围最多 400 天（与服务端一致）；严格校验日期（2026-02-31 无效） */
const MAX_RANGE_DAYS = 400;
const validDay = s => { if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false; const t = Date.parse(s + 'T00:00:00Z'); return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s; };
const spanDays = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5) + 1;
const rangeError = (from, to) => (!validDay(from) || !validDay(to) ? '请选择有效的日期' : from > to ? '开始日期不能晚于结束日期'
  : spanDays(from, to) > MAX_RANGE_DAYS ? `日期范围不能超过 ${MAX_RANGE_DAYS} 天` : '');
/** 读取地址中的周期与筛选；返回是否需要重新加载数据（周期变化） */
function applyQuery() {
  const { query } = splitHash();
  if (query == null) return false;
  const sp = new URLSearchParams(query), r = ROUTES[route.name];
  if (r.filters) for (const k of FQ_KEYS) { const v = sp.get(k); ui.f[k] = v == null ? (k === 'channel' ? '__all' : '') : v.slice(0, 300); }
  if (r.noPeriod || !state.today || SHARE) return false; // 分享链接的周期固定
  const p = ui.period, before = periodKey(p), snap = JSON.stringify(p), D = /^\d{4}-\d{2}-\d{2}$/;
  const c = sp.get('cycle'), pr = sp.get('preset'), fr = sp.get('from'), to = sp.get('to');
  if (c && /^\d{4}-(0[1-9]|1[0-2])$/.test(c) && c <= state.today.slice(0, 7)) { p.mode = 'month'; p.cycle = c; }
  else if (pr && RANGE_PRESETS.includes(pr)) { p.mode = 'range'; applyPreset(pr); }
  else if (fr && to && D.test(fr) && D.test(to) && fr <= state.today && !rangeError(fr, to > state.today ? state.today : to)) { p.mode = 'range'; p.preset = 'custom'; p.from = fr; p.to = to > state.today ? state.today : to; }
  else if (fr || to) toast(`地址中的日期范围无效（${rangeError(fr, to) || '晚于今天'}），已保留当前周期`, 'err', 4000);
  if (JSON.stringify(p) !== snap) savePeriod();
  return periodKey(p) !== before;
}
/** 地址规范化：补全 / 修正周期与筛选参数（不新增浏览记录） */
function canonicalize() {
  const full = buildHash(route.name, route.arg);
  if (full !== location.hash) { history.replaceState(history.state, '', full); navStack[navStack.length - 1] = full; lastHash = full; }
}
/*
 * 导航：应用内跳转（app.go）滚动到顶部；同一页面内的筛选 / 下钻保持滚动位置；浏览器前进/后退恢复离开时的滚动位置；
 * 维护应用内历史栈，详情页“返回”优先回到上一个页面。
 */
const scrollMem = new Map();
const navStack = [location.hash || '#/overview'];
let pushNav = false, lastHash = location.hash || '#/overview';
app.dirty = false;
const leaveOk = () => !app.dirty || confirm('当前页面有未保存的修改，确定离开吗？');
app.go = hash => {
  if (!leaveOk()) return;
  app.dirty = false;
  const full = withState(hash);
  if (location.hash === full) { render(); return; }
  pushNav = true;
  location.hash = full;
};
app.back = fallback => {
  if (!leaveOk()) return;
  app.dirty = false;
  if (navStack.length > 1) history.back(); else app.go(fallback);
};
/** 把当前筛选 / 周期写入地址：默认新增一条浏览记录（可后退撤销），replace 时改写当前记录 */
function commitUrl(replace = false) {
  const full = buildHash(route.name, route.arg);
  if (location.hash === full) { render(); return; }
  if (replace) { history.replaceState(history.state, '', full); navStack[navStack.length - 1] = full; lastHash = full; render(); return; }
  pushNav = true;
  location.hash = full;
}
window.addEventListener('hashchange', () => {
  // 浏览器前进 / 后退（非应用内跳转）离开有未保存修改的页面时同样需要确认；取消则回到原地址
  if (app.dirty && !pushNav && !confirm('当前页面有未保存的修改，确定离开吗？')) { history.pushState(history.state, '', lastHash); return; }
  scrollMem.set(lastHash, window.scrollY);
  const now = location.hash || '#/overview';
  if (pushNav) navStack.push(now);
  else if (navStack[navStack.length - 2] === now) navStack.pop();
  else navStack.push(now);
  app.dirty = false;
  const prev = route;
  route = parseHash();
  const reload = applyQuery();
  canonicalize();
  closePop();
  if ($('#drawer').open) $('#drawer').close();
  render();
  if (reload) loadData();
  const same = prev.name === route.name && prev.arg === route.arg;
  const y = pushNav ? (same ? window.scrollY : 0) : (scrollMem.get(location.hash) ?? (same ? window.scrollY : 0));
  requestAnimationFrame(() => window.scrollTo({ top: y }));
  pushNav = false; lastHash = location.hash;
});
window.addEventListener('beforeunload', e => { if (app.dirty) { e.preventDefault(); e.returnValue = ''; } });
app.render = () => render();
app.hasFilters = () => !!ROUTES[route.name]?.filters;
/**
 * 设置全局筛选（下钻）：hash 为空时留在当前页面（不支持筛选的页面跳转到成本概览）；reset 先清空其余筛选。
 * 每次下钻都会新增一条浏览记录，浏览器“后退”可撤销。
 */
app.setFilter = (patch, hash, reset = false) => {
  if (reset) Object.assign(ui.f, emptyFilters());
  Object.assign(ui.f, patch);
  if (hash) app.go(hash);
  else if (!ROUTES[route.name].filters) app.go('#/overview');
  else commitUrl();
};
app.openModel = (m, scope) => Models.openModel(m, scope);
app.openDay = (d, scope) => Day.openDay(d, scope);
/** 切换统计周期：url='push'（下钻，可后退）| 'replace'（顶栏切换）| false（随后由 app.go 写入地址） */
app.setPeriod = (p, { url = 'push' } = {}) => {
  if (SHARE) { toast(`分享链接的统计周期固定为 ${SHARE.periodLabel}`, '', 3000); return; }
  draft = null;
  Object.assign(ui.period, p); savePeriod(); renderPeriod();
  if (url) commitPeriodUrl(url === 'replace');
  loadData();
};
function commitPeriodUrl(replace) {
  const full = buildHash(route.name, route.arg);
  if (full === location.hash) return;
  if (replace) { history.replaceState(history.state, '', full); navStack[navStack.length - 1] = full; lastHash = full; }
  else { pushNav = true; location.hash = full; }
}
app.reload = () => loadData({ silent: true });
app.refreshStatus = async (background = false) => {
  try { state.status = await http('GET', '/api/status', undefined, { background }); state.statusAt = Date.now(); } catch { /* ignore */ }
  renderSyncBtn(); renderSideFoot();
  if (route.name === 'overview' && !SHARE) Setup.syncSetupCard(); // 首页的初始设置清单随状态更新（完成一步勾选一步）
};

/* ---------------- 数据 ---------------- */
let loadSeq = 0, lastGoodPeriod = null, lastGoodToday = null;
/** 等待首次数据加载结束（成功或失败）：管理页等先于数据渲染的页面需要完整的 Key 列表时使用 */
let dataWaiters = [];
// 首次加载已失败（且没有正在进行的加载）时立即返回，由调用方显示错误，不能一直等待
app.whenData = () => (state.data || (state.loadError && !state.loading) ? Promise.resolve() : new Promise(r => dataWaiters.push(r)));
async function loadData({ silent = false, background = false } = {}) {
  const seq = ++loadSeq;
  state.loading = true;
  state.loadError = null;
  $('#topbar').classList.add('loading');
  if (state.data && !silent) $('#content').classList.add('dim');
  if (!state.data && !ROUTES[parseHash().name]?.noData) renderSkeleton(); // 管理页等不依赖账单数据的页面已渲染，不覆盖
  const p = ui.period;
  const q = p.mode === 'month' ? `mode=month&cycle=${encodeURIComponent(p.cycle)}` : `mode=range&from=${encodeURIComponent(p.from)}&to=${encodeURIComponent(p.to)}`;
  const errs = [];
  let d = null, failed = null;
  try { d = SHARE ? await shareData() : await http('GET', '/api/data?' + q, undefined, { background }); }
  catch (e) { failed = e; if (seq === loadSeq) errs.push({ level: 'err', title: '数据加载失败', why: e.message }); }
  if (seq !== loadSeq) return; // 已有更新的请求（如用户连续切换账期），丢弃过期响应
  if (d) { applyData(d); lastGoodPeriod = JSON.parse(JSON.stringify(ui.period)); lastGoodToday = state.today; }
  else if (failed) {
    state.loadError = failed.message;
    // 新周期加载失败：周期选择回到当前显示的数据所属的周期，不能让“新周期”的标签配着旧数据（导出、分享链接也会错）
    if (state.data && lastGoodPeriod && periodKey(lastGoodPeriod) !== periodKey(ui.period)) {
      Object.assign(ui.period, lastGoodPeriod); if (lastGoodToday) state.today = lastGoodToday; // 跨天后的重新加载失败：日期一并回退，下次轮询会再次滚动
      savePeriod(); renderPeriod(); commitPeriodUrl(true);
      errs[0].why += '（已恢复为上一个统计周期）';
    }
  }
  for (const f of dataWaiters.splice(0)) f();
  state.loading = false;
  $('#topbar').classList.remove('loading');
  $('#content').classList.remove('dim');
  // 管理页不依赖账单数据：数据加载完成后只刷新导航与提示，不重绘页面，避免清空正在编辑的表单
  // （首次打开管理页时数据在页面渲染后才返回，之前会重绘并丢失已输入的内容）
  if (route.name === 'admin') { renderNav(); if (!silent) renderNotices(ROUTES.admin, errs); return; }
  render(errs);
}

/** 分享数据；分享会话过期（如服务重启）时用本标签页保存的令牌重新换取一次，链接失效时显示失效页 */
async function shareData() {
  const get = () => http('GET', '/api/share/data', undefined, { headers: SHARE.ref ? { 'X-Share-Ref': SHARE.ref } : null });
  try { return await get(); }
  catch (e) {
    // 401：分享会话过期（如服务重启）；409：同一浏览器的其他标签页打开了另一个链接（会话 Cookie 已切换）
    if (e.status === 401 || e.status === 409) {
      let t = null;
      try { t = sessionStorage.getItem('bc.share'); } catch { /* ignore */ }
      if (t) {
        const r = await fetch('/api/share/open', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: t }) }).catch(() => null);
        if (r?.ok) return get();
        if (r) { const j = await r.json().catch(() => ({})); Object.assign(e, { status: r.status, code: j.code, message: j.error || e.message }); }
      }
    }
    const TITLE = { expired: '链接已过期', revoked: '链接已被撤销', limited: '尝试次数过多' };
    if ([401, 404, 410, 429].includes(e.status)) window.__TT_SHARE_FAIL__?.(TITLE[e.code] || (e.status === 401 ? '分享会话已过期' : '链接已失效'), e.message + (e.status === 401 ? '。请从消息中重新打开链接。' : ''));
    throw e;
  }
}
/** 分享模式的页面外壳：品牌、侧栏说明卡片 */
function renderShareChrome() {
  const b = SHARE.brand || {};
  applyAccent(b.accent);
  $('#brandName').textContent = b.name || '大模型费用分析';
  $('#brandSub').textContent = '只读分享';
  $('#sideFoot').innerHTML = `<div class="side-card"><b>只读分享</b><br>${esc(SHARE.title)}<br>周期：${esc(SHARE.periodLabel)}<br>范围：${esc(SHARE.scopeLabel)}<br>有效期至 ${esc(fmtTime(SHARE.expiresAt))}</div>`;
}

/* ---------------- 渲染 ---------------- */
let refocus = null;
/**
 * layoutOnly：只因布局变化（折叠侧栏、窗口尺寸、关闭提示条）而重绘时，系统管理页与有未保存修改的页面不重绘视图，
 * 否则表单中未保存的输入会被清空
 */
function render(extraNotices = [], { layoutOnly = false } = {}) {
  route = parseHash();
  const r = ROUTES[route.name];
  renderNav(); renderTitle(r); renderPeriod(); renderSyncBtn(); renderUser(); renderSideFoot();
  // 系统中尚无账单、首页只显示初始设置清单时，周期、筛选与口径说明都没有意义，一并隐藏
  const setupOnly = route.name === 'overview' && !SHARE && !!state.data && Setup.setupVisible() && Setup.noBillData();
  $('#periodBox').hidden = !!r.noPeriod || !!SHARE || setupOnly;
  $('#btnRefresh').hidden = !!r.noPeriod;
  $('#note').hidden = !!r.noData || setupOnly;
  renderFilters(setupOnly ? { ...r, filters: false } : r);
  if (refocus) { const el = $(`[data-f="${refocus}"]`); refocus = null; el?.focus({ preventScroll: true }); }
  renderNotices(r, extraNotices);
  if (layoutOnly && (route.name === 'admin' || app.dirty)) return;
  const v = $('#view');
  if (!r.noData && !state.data) {
    // 首次加载失败：给出重试入口（并允许改回默认周期），而不是一直显示加载骨架
    if (state.loadError && !state.loading) v.innerHTML = `<div class="empty"><b>数据加载失败</b><div class="hint">${esc(state.loadError)}</div><div class="row" style="justify-content:center;margin-top:10px"><button class="btn primary" data-act="retry-load">${icon('sync')}重试</button><button class="btn" data-act="reset-period">改为本月并重试</button></div></div>`;
    else renderSkeleton();
    return;
  }
  try {
    if (route.name === 'admin') r.view.render(v, route.arg || 'aliyun');
    else if (r.arg) r.view.render(v, route.arg);
    else r.view.render(v);
    playEnter(v);
    trackView(r);
  } catch (e) {
    console.error(e);
    v.innerHTML = `<div class="notice err">${icon('warn')}<div><b>页面渲染出错</b><span class="why">${esc(e.message)}</span></div></div>`;
  }
}
/* ---------------- 操作日志上报 ----------------
 * 页面访问、导出等前端操作批量上报（每 5 秒或满 10 条发送一次；页面隐藏 / 关闭时用 keepalive 补发），失败不重试、不影响使用
 */
const opQueue = [];
let opTimer = 0, viewKey = '', viewTimer = 0;
function flushOps(keepalive = false) {
  clearTimeout(opTimer); opTimer = 0;
  if (!opQueue.length || !state.csrf) return;
  const events = opQueue.splice(0, 20);
  fetch('/api/oplog', { method: 'POST', keepalive, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrf }, body: JSON.stringify({ events }) }).catch(() => { /* ignore */ });
  if (opQueue.length) opTimer = setTimeout(flushOps, 1000);
}
app.track = (action, target, detail = null) => {
  if (SHARE) return; // 分享访问由服务端在打开链接时记录
  opQueue.push({ action, target: String(target || '').slice(0, 200), detail, route: location.hash.slice(0, 120), at: Date.now() });
  if (opQueue.length >= 10) flushOps(); else if (!opTimer) opTimer = setTimeout(flushOps, 5000);
};
addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushOps(true); });
addEventListener('pagehide', () => flushOps(true));
/** 页面访问：路由、子页签、统计周期或筛选变化时记录一次（停留不足 1 秒的中间跳转不记录） */
function trackView(r) {
  const title = $('#pageTitle')?.textContent || r.label;
  const f = Object.entries(ui.f).filter(([k, v]) => k !== 'metric' && k !== 'q' && (k === 'channel' ? v && v !== '__all' : v));
  const period = r.noPeriod ? '' : ui.period.mode === 'month' ? `账期 ${ui.period.cycle}` : `${ui.period.from} ~ ${ui.period.to}`;
  const key = [route.name, route.arg, period, JSON.stringify(f)].join('|');
  if (key === viewKey) return;
  viewKey = key;
  clearTimeout(viewTimer);
  viewTimer = setTimeout(() => app.track('page.view', title, { page: r.label, ...(period ? { period } : {}), ...(f.length ? { filters: f.map(([k, v]) => `${FILTER_LABEL[k] || k}：${filterValueLabel(k, v)}`).join('，').slice(0, 160) } : {}), ...(ui.f.metric !== 'pretax' ? { metric: ui.f.metric } : {}) }), 1000);
}

/* ---------------- 动效 ---------------- */
let animKey = '', animTimer = 0;
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
/** 页面进入动效（卡片依次浮现、图表生长、数字滚动）；同一页面的后台刷新、筛选与窗口缩放重绘不重复播放 */
function playEnter(v) {
  const k = `${route.name}/${route.arg || ''}`;
  if (k === animKey) return;
  animKey = k;
  if (reducedMotion()) return;
  v.classList.remove('anim'); void v.offsetWidth; v.classList.add('anim');
  clearTimeout(animTimer); animTimer = setTimeout(() => v.classList.remove('anim'), 1400);
  countUp(v);
}
/** KPI 数值从 0 滚动到目标值（保持原有前后缀、小数位与千分位） */
function countUp(root) {
  const items = [];
  for (const el of root.querySelectorAll('.kpi .value')) {
    const tn = [...el.childNodes].find(n => n.nodeType === 3 && /\d/.test(n.nodeValue));
    // 只滚动纯数值（可带货币符号前缀与 % / 万 / 亿 等单位后缀），排名“第 3”、模型名等文本不动
    const m = tn && tn.nodeValue.match(/^(\s*[¥$€£]?)(-?[\d,]*\.?\d+)(\s*(?:%|pp|万|亿|千|K|M|B)?\s*)$/);
    if (!m) continue;
    const target = parseFloat(m[2].replace(/,/g, ''));
    if (!Number.isFinite(target) || target === 0) continue;
    items.push({ tn, pre: m[1], suf: m[3], target, dec: (m[2].split('.')[1] || '').length, grp: m[2].includes(','), final: tn.nodeValue });
  }
  if (!items.length) return;
  const t0 = performance.now(), D = 700;
  const fmt = (x, it) => (it.grp ? x.toLocaleString('zh-CN', { minimumFractionDigits: it.dec, maximumFractionDigits: it.dec }) : x.toFixed(it.dec));
  const step = now => {
    const p = Math.min(1, (now - t0) / D), e = 1 - (1 - p) ** 3;
    for (const it of items) it.tn.nodeValue = p >= 1 ? it.final : it.pre + fmt(it.target * e, it) + it.suf;
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
/* 顶栏：页面滚动后显示分隔线与阴影 */
addEventListener('scroll', () => $('#topbar').classList.toggle('scrolled', scrollY > 4), { passive: true });

function renderSkeleton() {
  $('#view').innerHTML = `<div class="kpis">${'<div class="kpi skeleton" style="height:120px"></div>'.repeat(4)}</div><div class="bi"><div class="panel c8 skeleton" style="height:320px"></div><div class="panel c4 skeleton" style="height:320px"></div></div>`;
}
function renderNav() {
  let govCount = 0;
  try { govCount = state.data ? Gov.computeFindings().filter(f => f.severity !== 'low').length : 0; } catch { /* ignore */ }
  const badge = { keys: state.apiKeys.size || '', governance: govCount || '' };
  const active = ROUTES[route.name].nav || route.name;
  $('#nav').innerHTML = (SHARE ? SHARE_NAV : NAV).map(n => {
    if (typeof n === 'object') return n.admin && !isAdmin() ? '' : `<div class="nav-sec">${n.sec}</div>`;
    const r = ROUTES[n];
    if (r.admin && !isAdmin()) return '';
    return `<button class="nav-item" data-go="#/${n}" ${active === n ? 'aria-current="page"' : ''} title="${esc(r.label)}">${icon(r.icon)}<span>${r.label}</span>${badge[n] ? `<em class="badge">${badge[n]}</em>` : ''}</button>`;
  }).join('');
}
function renderTitle(r) {
  let title = r.label;
  if (route.name === 'key') title = route.arg === NONE_KEY ? '非 API Key 调用' : (state.data ? keyShort(route.arg) : 'API Key 详情');
  if (route.name === 'group') { const g = Groups.parseGroupArg(route.arg); title = g ? `${DIM_LABEL[g.dim]} · ${state.data ? dimName(g.dim, g.id) : g.id}` : '详情'; }
  if (route.name === 'admin') title = `系统管理 · ${Object.hasOwn(Admin.ADMIN_TABS, route.arg) ? Admin.ADMIN_TABS[route.arg] : '阿里云接入'}`;
  $('#pageTitle').textContent = title;
  $('#pageSub').textContent = r.sub;
  document.title = `${title} · ${brandName()}`;
}
function renderSideFoot() {
  const s = state.status;
  if (!s) return;
  const b = s.branding || {};
  applyAccent(b.accent);
  $('#brandName').textContent = b.name || '大模型费用分析';
  $('#brandSub').textContent = b.subtitle || '';
  const d = s.data;
  $('#sideFoot').innerHTML = `<div class="side-card"><b>数据范围</b><br>${d.minDay ? `${esc(d.minDay)} ~ ${esc(d.maxDay)}` : '尚无账单数据'}<br>日账单 ${Number(d.dailyLines || 0).toLocaleString()} 条 · ${d.cycles.length} 个账期<br>时区 ${esc(s.tz)} · v${esc(s.version)}</div>`;
  renderNav();
}

/* ---------------- 周期 ---------------- */
/** 保存周期；current 记录所选账期当时是否为本月：下次打开（跨月后）仍回到“本月”，而不是停留在旧月份 */
function savePeriod() { if (SHARE) return; LS.set('bc.period', { ...ui.period, current: ui.period.mode === 'month' && !!state.today && ui.period.cycle === state.today.slice(0, 7) }); }
function renderPeriod() {
  const p = ui.period;
  $$('#modeSeg button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === p.mode)));
  $('#monthBox').hidden = p.mode !== 'month';
  $('#rangeBox').hidden = p.mode !== 'range';
  const cur = (state.today || new Date().toISOString().slice(0, 10)).slice(0, 7);
  const synced = new Map((state.status?.data?.cycles || []).map(c => [c.cycle, c]));
  const sel = $('#cycleSel');
  sel.innerHTML = Array.from({ length: 18 }, (_, i) => addMonths(cur, -i)).map(c => {
    const [y, m] = c.split('-');
    // 当前选中的账期由右侧徽标显示状态（未同步 / 未出账 / 已出账），选项文字不再重复，窄屏下少占宽度
    return `<option value="${c}">${y} 年 ${Number(m)} 月${c === cur ? '（本月）' : ''}${synced.has(c) || c === p.cycle ? '' : ' · 未同步'}</option>`;
  }).join('');
  sel.value = p.cycle;
  const s = synced.get(p.cycle);
  $('#finalBadge').innerHTML = p.mode !== 'month' ? '' : !s ? '<span class="pill neutral period-badge">未同步</span>' : s.final ? '<span class="pill good period-badge" title="次月 3 日后阿里云已出账，为终版账单">已出账</span>' : '<span class="pill warn period-badge" title="账单持续入账中，数据随同步更新">未出账</span>';
  $('#btnNext').disabled = p.cycle >= cur;
  updatePresetLabels(state.today || new Date().toISOString().slice(0, 10));
  $('#preset').value = p.preset;
  // 未点“应用”的自定义日期只保存在草稿中：不写入当前周期，不进入地址，也不会被轮询刷新悄悄加载
  const from = draft?.from ?? p.from, to = draft?.to ?? p.to;
  $('#from').value = from; $('#to').value = to;
  $('#from').max = $('#to').max = state.today || '';
  $('#btnApply').hidden = p.preset !== 'custom';
  const err = from && to ? rangeError(from, to) : '';
  $('#from').classList.toggle('invalid', !!err); $('#to').classList.toggle('invalid', !!err);
  $('#from').title = err || '开始日期';
}
let draft = null;
/** 计算某年某季度的起止日期（q = 1..4） */
function quarterBounds(year, q) {
  const sm = String((q - 1) * 3 + 1).padStart(2, '0');
  const em = String(q * 3).padStart(2, '0');
  return { from: `${year}-${sm}-01`, to: lastDayOf(`${year}-${em}`) };
}
/** 随当前日期动态刷新季度 / 年度下拉项文字，清晰显示具体年份与季度 */
function updatePresetLabels(today) {
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7)), curQ = Math.ceil(m / 3);
  const prevY = curQ === 1 ? y - 1 : y, prevQ = curQ === 1 ? 4 : curQ - 1;
  const set = (val, text) => { const o = $(`#preset option[value="${val}"]`); if (o) o.textContent = text; };
  set('qtd', `本季度至今（${y} Q${curQ}）`);
  set('lastquarter', `上季度（${prevY} Q${prevQ}）`);
  for (let q = 1; q <= 4; q++) {
    const qy = q <= curQ ? y : y - 1;
    set(`q${q}`, `${qy} Q${q}${q === curQ && qy === y ? '（至今）' : ''}`);
  }
  set('ytd', `本年至今（${y}）`);
  set('lastyear', `上年度（${y - 1} 全年）`);
}
function applyPreset(preset) {
  const t = state.today, p = ui.period;
  const y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7)), curQ = Math.ceil(m / 3);
  p.preset = preset;
  if (preset === 'today') p.from = p.to = t;
  else if (preset === 'yesterday') p.from = p.to = addDays(t, -1);
  else if (/^\d+$/.test(preset)) { p.to = t; p.from = addDays(t, -(Number(preset) - 1)); }
  else if (preset === 'mtd') { p.from = t.slice(0, 7) + '-01'; p.to = t; }
  else if (preset === 'lastmonth') { const c = addMonths(t.slice(0, 7), -1); p.from = c + '-01'; p.to = lastDayOf(c); }
  else if (preset === 'qtd') { const b = quarterBounds(y, curQ); p.from = b.from; p.to = t; }
  else if (preset === 'lastquarter') {
    const py = curQ === 1 ? y - 1 : y, pq = curQ === 1 ? 4 : curQ - 1;
    const b = quarterBounds(py, pq); p.from = b.from; p.to = b.to;
  } else if (/^q[1-4]$/.test(preset)) {
    const q = Number(preset[1]);
    const qy = q <= curQ ? y : y - 1;
    const b = quarterBounds(qy, q);
    p.from = b.from; p.to = b.to > t ? t : b.to;
  } else if (preset === 'ytd') { p.from = `${y}-01-01`; p.to = t; }
  else if (preset === 'lastyear') { p.from = `${y - 1}-01-01`; p.to = `${y - 1}-12-31`; }
}
/** 顶栏切换周期：改写当前地址（不新增浏览记录）并重新加载 */
function periodApplied() { draft = null; savePeriod(); renderPeriod(); commitPeriodUrl(true); loadData(); }
$('#modeSeg').addEventListener('click', e => {
  const b = e.target.closest('[data-mode]'); if (!b || ui.period.mode === b.dataset.mode) return;
  ui.period.mode = b.dataset.mode;
  if (ui.period.mode === 'range' && (ui.period.preset !== 'custom' || !ui.period.from)) applyPreset(ui.period.preset === 'custom' ? '30' : ui.period.preset || '30');
  periodApplied();
});
$('#cycleSel').addEventListener('change', e => { ui.period.cycle = e.target.value; periodApplied(); });
$('#btnPrev').onclick = () => app.setPeriod({ cycle: addMonths(ui.period.cycle, -1) }, { url: 'replace' });
$('#btnNext').onclick = () => { const n = addMonths(ui.period.cycle, 1); if (n <= state.today.slice(0, 7)) app.setPeriod({ cycle: n }, { url: 'replace' }); };
$('#preset').addEventListener('change', e => {
  if (e.target.value === 'custom') { ui.period.preset = 'custom'; draft = { from: ui.period.from, to: ui.period.to }; savePeriod(); renderPeriod(); $('#from').focus(); return; }
  applyPreset(e.target.value); periodApplied();
});
['from', 'to'].forEach(id => {
  $('#' + id).addEventListener('change', e => {
    draft = { from: $('#from').value, to: $('#to').value, [id]: e.target.value };
    if (ui.period.preset !== 'custom') { ui.period.preset = 'custom'; savePeriod(); }
    renderPeriod();
  });
  $('#' + id).addEventListener('keydown', e => { if (e.key === 'Enter') { draft = { from: $('#from').value, to: $('#to').value, [id]: e.target.value }; $('#btnApply').click(); } });
});
$('#btnApply').onclick = () => {
  const from = draft?.from ?? ui.period.from, to = draft?.to ?? ui.period.to;
  const err = rangeError(from, to) || (from > state.today ? '开始日期不能晚于今天' : '');
  if (err) return toast(err, 'err');
  Object.assign(ui.period, { mode: 'range', preset: 'custom', from, to: to > state.today ? state.today : to });
  periodApplied();
};
$('#btnRefresh').onclick = () => loadData();

/* ---------------- 筛选 ---------------- */
const FILTER_LABEL = { provider: '云厂商', ws: '业务空间', cc: '成本中心', owner: '负责人', key: 'API Key', model: '模型', dir: 'Token 类型', item: '计费项', channel: '渠道', q: '关键字' };
const DIR_LABEL = { in: '输入（含缓存）', out: '输出', emb: '向量', other: '其他' };
function filterValueLabel(k, v) {
  if (k === 'ws') return v === NO_WS ? '（未归属）' : wsName(v);
  if (k === 'provider') return Object.hasOwn(PROVIDERS, v) ? PROVIDERS[v] : v;
  if (k === 'cc') return v === NO_CC ? '（未分配）' : ccName(v);
  if (k === 'owner') return v === NO_OWNER ? '（未指定）' : ownerName(v);
  if (k === 'key') return keyShort(v);
  if (k === 'dir') return DIR_LABEL[v] || v;
  if (k === 'item') return ioInfo(v).label;
  if (k === 'channel') return channelLabel(v);
  return v;
}
const byName = (a, b) => a[1].localeCompare(b[1], 'zh-CN');
/**
 * 级联筛选栏：每个下拉框只列出在其余筛选条件下有关联的取值（例如选择业务空间后，API Key 只列出该空间内的 Key，
 * 模型只列出这些 Key 使用过的模型）；当前选中值即使不在范围内也保留显示，避免“看不到自己选了什么”。
 */
function renderFilters(r) {
  const bar = $('#filterbar'), more = $('#moreFilters'), chips = $('#chips');
  if (!r.filters || !state.data) { bar.hidden = more.hidden = chips.hidden = true; return; }
  const f = ui.f;
  const fv = d => { const s = new Set(facetValues(d)); if (isSet(d, f[d])) s.add(f[d]); return s; };
  /**
   * 上级维度（云厂商 / 业务空间 / 成本中心 / 负责人 / 模型）：匹配的取值在前，不匹配当前筛选的取值放在“其他”分组，
   * 仍可直接切换（选择后自动清除冲突的筛选）；API Key 只列出匹配的取值。
   */
  const others = (d, match, toOpt, sort = (a, b) => String(a).localeCompare(String(b), 'zh-CN')) => {
    const rest = [...facetValues(d, emptyFilters())].filter(v => !match.has(v)).sort(sort);
    return rest.length ? `<optgroup label="其他（不匹配当前筛选，选择后清除冲突条件）">${rest.map(toOpt).join('')}</optgroup>` : '';
  };
  const cls = v => (v ? 'inp active' : 'inp');
  // extra 可能包含来自地址栏的筛选值（未知业务空间时原样显示）：属性值必须转义，否则可注入任意标签
  const sel = (d, label, allLabel, body, extra = '') => `<select class="${cls(isSet(d, f[d]))}" data-f="${d}" aria-label="${esc(label)}" title="${esc(label + extra)}">${opt(d === 'channel' ? '__all' : '', allLabel, f[d])}${body}</select>`;
  // Key 元数据按维度分组计数（业务空间 / 成本中心 下拉显示关联 Key 数）
  const keySet = fv('key');
  const keyCount = dim => { const m = new Map(); for (const id of keySet) { const k = state.apiKeys.get(id); if (!k) continue; const v = dim === 'ws' ? k.wsKey || NO_WS : dim === 'cc' ? k.costCenter || NO_CC : dim === 'owner' ? k.owner || NO_OWNER : k.provider || 'aliyun'; m.set(v, (m.get(v) || 0) + 1); } return m; };
  const withCount = (m, v, name) => (m.get(v) ? `${name} · ${m.get(v)} 个 Key` : name);
  // 业务空间
  const wsCnt = keyCount('ws');
  const wsLabel = v => (v === NO_WS ? '（未归属业务空间）' : (wsName(v) + (state.workspaces.get(v)?.deletedAt ? '（已删除）' : '')));
  const wsSet = fv('ws');
  const wsOpts = [...wsSet].map(v => [v, wsLabel(v)]).sort((a, b) => (a[0] === NO_WS) - (b[0] === NO_WS) || byName(a, b));
  const wsOther = others('ws', wsSet, v => opt(v, wsLabel(v), f.ws), (a, b) => (a === NO_WS) - (b === NO_WS) || wsLabel(a).localeCompare(wsLabel(b), 'zh-CN'));
  // API Key：未选业务空间时按业务空间分组（optgroup），选中后只列出该空间的 Key
  const keyIds = [...keySet].filter(id => id !== NONE_KEY).sort((a, b) => keyShort(a).localeCompare(keyShort(b), 'zh-CN'));
  const keyOpt = id => opt(id, `${keyShort(id)} · ${id}`, f.key);
  let keyBody;
  const groups = new Map();
  for (const id of keyIds) { const w = state.apiKeys.get(id)?.wsKey || NO_WS; if (!groups.has(w)) groups.set(w, []); groups.get(w).push(id); }
  if (!f.ws && groups.size > 1) {
    keyBody = [...groups.entries()].map(([w, ids]) => [w, w === NO_WS ? '（未归属业务空间）' : wsName(w), ids]).sort((a, b) => (a[0] === NO_WS) - (b[0] === NO_WS) || a[1].localeCompare(b[1], 'zh-CN'))
      .map(([w, name, ids]) => `<optgroup label="${esc(`${name}${multiCloud() ? ' · ' + (PROVIDERS[state.workspaces.get(w)?.provider] || '') : ''}（${ids.length}）`)}">${ids.map(keyOpt).join('')}</optgroup>`).join('');
  } else keyBody = keyIds.map(keyOpt).join('');
  if (keySet.has(NONE_KEY)) keyBody += opt(NONE_KEY, '无 API Key（控制台/订阅）', f.key);
  // 模型：多云时按云厂商分组
  const modelSet = fv('model');
  const models = [...modelSet].sort();
  let modelBody = models.map(m => opt(m, m, f.model)).join('');
  if (multiCloud() && !f.provider) {
    const pm = new Map();
    for (const l of state.lines) if (modelSet.has(l.model)) { if (!pm.has(l.provider)) pm.set(l.provider, new Set()); pm.get(l.provider).add(l.model); }
    if (pm.size > 1) {
      modelBody = state.providers.filter(p => pm.has(p)).map(p => `<optgroup label="${esc(PROVIDERS[p])}">${[...pm.get(p)].sort().map(m => opt(m, m, f.model)).join('')}</optgroup>`).join('');
      // 当前选中的模型本期没有账单时也要保留选项，否则下拉框显示“全部模型”而筛选仍然生效
      if (f.model && ![...pm.values()].some(s => s.has(f.model))) modelBody = `<optgroup label="当前选择">${opt(f.model, f.model, f.model)}</optgroup>` + modelBody;
    }
  }
  modelBody += others('model', modelSet, m => opt(m, m, f.model));
  const ccSet = fv('cc'), ccVals = [...ccSet], ccCnt = keyCount('cc');
  const showCc = hasTags() || f.cc;
  const ccLabel = v => (v === NO_CC ? '（未分配成本中心）' : v);
  const ccBody = ccVals.filter(v => v !== NO_CC).map(v => [v, v]).sort(byName).map(([v, n]) => opt(v, withCount(ccCnt, v, n), f.cc)).join('') + (ccVals.includes(NO_CC) ? opt(NO_CC, withCount(ccCnt, NO_CC, '（未分配成本中心）'), f.cc) : '')
    + others('cc', ccSet, v => opt(v, ccLabel(v), f.cc), (a, b) => (a === NO_CC) - (b === NO_CC) || a.localeCompare(b, 'zh-CN'));
  const provVals = fv('provider');
  const moreCount = ['owner', 'dir', 'item'].filter(k => f[k]).length + (f.channel !== '__all' ? 1 : 0);
  bar.hidden = false;
  bar.innerHTML = `<div class="fgroup">
    ${multiCloud() || f.provider ? sel('provider', '云厂商', '全部云厂商', state.providers.filter(p => provVals.has(p) || p === f.provider).map(p => opt(p, PROVIDERS[p], f.provider)).join('') + others('provider', provVals, p => opt(p, PROVIDERS[p] || p, f.provider))) : ''}
    ${sel('ws', '业务空间', `全部业务空间（${wsOpts.length}）`, wsOpts.map(([k, n]) => opt(k, withCount(wsCnt, k, n), f.ws)).join('') + wsOther, '：选择后 API Key、模型等下拉框只列出该空间关联的取值')}
    ${sel('key', 'API Key', `全部 API Key（${keyIds.length + (keySet.has(NONE_KEY) ? 1 : 0)}）`, keyBody, f.ws ? `（${filterValueLabel('ws', f.ws)}）` : '：按业务空间分组')}
    ${sel('model', '模型', `全部模型（${models.length}）`, modelBody)}
    ${showCc ? sel('cc', '成本中心', '全部成本中心', ccBody) : ''}
    <button class="btn" id="btnMore" aria-expanded="${ui.moreFilters}" aria-controls="moreFilters">${icon('filter')}更多筛选${moreCount ? `<span class="count">${moreCount}</span>` : ''}</button>
    <div class="search">${icon('search')}<input class="inp" type="search" data-f="q" value="${esc(f.q)}" placeholder="搜索 Key、模型、成本中心…（/）" title="搜索 Key、描述、模型、业务空间、成本中心、负责人（快捷键 /）" aria-label="关键字搜索（快捷键 /）"></div>
    </div>
    <div class="metric"><span class="lbl">费用口径</span><div class="seg sm" role="group" aria-label="费用口径">${Object.entries(METRICS).map(([k, l]) => `<button type="button" data-metric="${k}" aria-pressed="${f.metric === k}" title="${METRIC_TIP[k]}">${l.replace('金额', '')}</button>`).join('')}</div></div>`;
  more.hidden = !ui.moreFilters;
  if (ui.moreFilters) {
    const dirs = fv('dir'), items = [...fv('item')].filter(Boolean).sort(), channels = [...fv('channel')].sort();
    const ownSet = fv('owner'), owners = [...ownSet], ownCnt = keyCount('owner');
    const ownLabel = v => (v === NO_OWNER ? '（未指定负责人）' : v);
    more.innerHTML = `
      ${hasTags() || f.owner ? sel('owner', '负责人', '全部负责人', owners.filter(v => v !== NO_OWNER).map(v => [v, v]).sort(byName).map(([v, n]) => opt(v, withCount(ownCnt, v, n), f.owner)).join('') + (owners.includes(NO_OWNER) ? opt(NO_OWNER, withCount(ownCnt, NO_OWNER, '（未指定负责人）'), f.owner) : '')
        + others('owner', ownSet, v => opt(v, ownLabel(v), f.owner), (a, b) => (a === NO_OWNER) - (b === NO_OWNER) || a.localeCompare(b, 'zh-CN'))) : ''}
      ${sel('dir', 'Token 类型', '全部 Token 类型', Object.entries(DIR_LABEL).filter(([k]) => dirs.has(k)).map(([k, l]) => opt(k, l, f.dir)).join(''))}
      ${sel('item', '计费项', `全部计费项（${items.length}）`, items.map(i => opt(i, `${ioInfo(i).label}（${i}）`, f.item)).join(''))}
      ${sel('channel', '调用渠道', '全部调用渠道', channels.map(c => opt(c, channelLabel(c), f.channel)).join(''))}`;
  }
  const act = Object.keys(FILTER_LABEL).filter(k => isSet(k, f[k]));
  // 费用口径保存在浏览器中并沿用到所有页面：非默认的“应付金额”时始终醒目提示，避免与费用中心账单对比时误以为数据不一致
  const metricChip = f.metric !== 'pretax' && METRICS[f.metric]
    ? `<span class="fchip warn" title="${esc(METRIC_TIP[f.metric])}">费用口径：<b>${f.metric === 'after' ? '优惠后金额（未扣除优惠券）' : '原价（未扣除任何优惠）'}</b><button type="button" data-metric="pretax" aria-label="恢复为应付金额">${icon('x')}</button></span><span class="chip-note">与费用中心的“应付金额”不同，点 × 恢复</span>`
    : '';
  chips.hidden = !act.length && !metricChip;
  chips.innerHTML = metricChip + act.map(k => `<span class="fchip">${FILTER_LABEL[k]}：<b>${esc(filterValueLabel(k, f[k]))}</b><button type="button" data-unf="${k}" aria-label="移除筛选 ${FILTER_LABEL[k]}">${icon('x')}</button></span>`).join('')
    + (act.length > 1 ? '<button class="link" data-unf="*" style="font-size:12px;margin-left:4px">清除全部</button>' : '')
    + (act.length ? scopeSummary() : '');
}
/** 费用口径说明（与云厂商账单字段对应） */
const METRIC_TIP = {
  pretax: '应付金额 = 原价 − 折扣 − 优惠券 / 代金券、订阅抵扣（节省计划 / 资源包）、储值卡等抵扣（税前），与费用中心账单的“应付金额”一致（默认口径）',
  gross: '原价：按官网目录价计算的金额，未扣除任何折扣与优惠券',
  after: '优惠后金额 = 原价 − 折扣，尚未扣除优惠券 / 代金券抵扣；有优惠券抵扣时高于应付金额',
};
/** 当前筛选范围摘要：关联的业务空间 / Key / 模型数量与费用占比 */
function scopeSummary() {
  const L = filterLines();
  if (!state.lines.length) return '';
  const cost = sum(L, metricVal), all = sum(state.lines, metricVal);
  const n = fn => new Set(L.filter(l => metricVal(l) || l.tokens).map(fn)).size;
  const wsN = n(l => l.wsKey), keyN = n(l => l.apiKeyId || NONE_KEY), mN = n(l => l.model);
  return `<span class="scope-sum" title="当前筛选范围内有费用或用量的业务空间、API Key、模型数量，以及费用占全部的比例">范围：<b>${wsN}</b> 个业务空间 · <b>${keyN}</b> 个 Key · <b>${mN}</b> 个模型 · <b>${esc(money(cost))}</b>${all > 0 ? `（占全部 ${pct(cost, all)}）` : ''}</span>`;
}
/**
 * 联动校验：改变某个筛选后，清除与之不再匹配的其他筛选（例如切换业务空间后，原先选中的其他空间的 Key 会被清除），
 * 返回被清除的 [维度, 原值] 列表。
 */
function resolveConflicts(changed) {
  const out = [];
  if (!state.lines.length && !state.apiKeys.size) return out;
  // 从刚改变的条件出发逐级累积“彼此兼容”的条件：每个已有条件只与已保留的条件比较，
  // 不能拿稍后才会被清除的冲突条件去判断（否则仍然有效的下级条件会被误清除）
  const base = { ...emptyFilters(), q: ui.f.q, metric: ui.f.metric, [changed]: ui.f[changed] };
  for (const d of ['provider', 'ws', 'cc', 'owner', 'key', 'model', 'channel', 'dir', 'item']) {
    if (d === changed || !isSet(d, ui.f[d])) continue;
    if (!state.lines.length && ['item', 'dir', 'channel', 'model'].includes(d)) { base[d] = ui.f[d]; continue; } // 本期无账单时无法判断，保留
    if (facetValues(d, base).has(ui.f[d])) base[d] = ui.f[d];
    else { out.push([d, ui.f[d]]); ui.f[d] = d === 'channel' ? '__all' : ''; }
  }
  return out;
}

/* ---------------- 提示 ---------------- */
const noticeHidden = id => { try { return sessionStorage.getItem('bc.noticeHide.' + id) === '1'; } catch { return false; } };
const hideNotice = id => { try { sessionStorage.setItem('bc.noticeHide.' + id, '1'); } catch { /* ignore */ } };
function renderNotices(r, extra) {
  const list = extra.slice();
  if (SHARE) list.push({ level: 'info', title: `只读分享 · ${SHARE.title}`, why: `统计周期 ${SHARE.periodLabel} · 范围：${SHARE.scopeLabel} · 有效期至 ${fmtTime(SHARE.expiresAt)}。无需登录即可查看，请勿转发给无关人员。` });
  const s = state.status;
  // 首页显示初始设置清单时，“尚未配置访问密钥 / 暂无账单”由清单中的步骤说明，不再重复提示
  const setupShown = route.name === 'overview' && !SHARE && Setup.setupVisible();
  if (s?.demo && !noticeHidden('demo')) list.push({ dismiss: 'demo', level: 'info', title: '演示模式 · 当前为随机生成的演示数据', why: isAdmin() ? '在“系统管理 → 阿里云接入 / 腾讯云接入 / 模型供应商与代理”中配置真实访问密钥后，演示数据会被自动清除并开始同步真实账单。' : '演示数据仅用于体验功能，金额与 Key 均为虚构。', go: isAdmin() ? '#/admin/aliyun' : null });
  else if (s && !s.anyConfigured && !s.demo && !setupShown && !noticeHidden('noconfig')) list.push({ dismiss: 'noconfig', level: 'warn', title: '尚未配置云厂商访问密钥', why: isAdmin() ? '请在“系统管理”中配置阿里云、腾讯云或 DeepSeek / OpenRouter / Anthropic 等访问密钥，保存后系统会自动同步数据。' : '请联系管理员完成配置。', go: isAdmin() ? '#/admin/aliyun' : null });
  // 客户端 IP 识别为代理的内网地址（经反向代理访问但 IP 来源 / 代理层数设置不对）
  if (isAdmin() && s?.ipHint && !noticeHidden('iphint')) list.push({ dismiss: 'iphint', level: 'warn', title: `登录记录中的客户端 IP 将显示为代理地址（${s.ipHint.resolved}）`, why: s.ipHint.suggest + '。请在“系统管理 → 安全与审计 → 客户端 IP 识别”中设置。', go: '#/admin/security' });
  for (const p of Object.keys(PROVIDERS)) {
    const dk = `undecrypt-${p}`;
    if (s?.providers?.[p]?.secretState === 'undecryptable' && !noticeHidden(dk)) {
      const tab = p === 'aliyun' || p === 'tencent' ? p : 'providers';
      list.push({ dismiss: dk, level: 'warn', title: `已保存的${PROVIDERS[p]}访问密钥无法解密`, why: '主密钥（APP_MASTER_KEY）已变化，请重新填写访问密钥。', go: isAdmin() ? `#/admin/${tab}` : null });
    }
  }
  const d = state.data;
  if (d && !r.noData && route.name !== 'governance' && route.name !== 'key' && !state.lines.length && s?.anyConfigured && !(setupShown && Setup.noBillData()) && !noticeHidden('nobills')) {
    list.push({ dismiss: 'nobills', level: 'info', title: '所选周期暂无账单数据', why: d.period.mode === 'month' && !d.period.syncedAt ? '该账期尚未同步。管理员可在“系统管理 → 数据同步”中同步指定账期，或调大回溯月数。' : '该周期内没有大模型费用，或账单仍在同步中。' });
  } else if (d && r.filters && state.lines.length && activeFilterCount() && !filterLines().length) {
    list.push({ level: 'info', title: '当前筛选条件下没有数据', why: '可移除部分筛选条件，或切换统计周期。', unf: true });
  }
  $('#notices').innerHTML = list.map((n, i) => {
    const dk = n.dismiss || (!SHARE && !n.unf ? `tmp-${i}` : '');
    return `<div class="notice ${n.level}">${icon(n.level === 'info' ? 'info' : 'warn')}<div><b>${esc(n.title)}</b>${n.why ? `<span class="why">${esc(n.why)}</span>` : ''}${n.go ? `<button class="link" data-go="${n.go}">前往配置 →</button>` : ''}${n.unf ? '<button class="link" data-unf="*">清除全部筛选 →</button>' : ''}</div>${dk ? `<button class="btn ghost icon sm notice-x" data-act="dismiss-${esc(dk)}" aria-label="关闭提醒" title="关闭提醒">${icon('x')}</button>` : ''}</div>`;
  }).join('');
}

/* ---------------- 同步状态 / 用户菜单 ---------------- */
function syncSummary() {
  const s = state.status?.sync;
  if (!s) return { dot: '', text: '检测中…' };
  if (s.meta.running || s.bills.running) return { dot: 'busy', text: '同步中…' };
  const last = Math.max(s.meta.lastSuccessAt || 0, s.bills.lastSuccessAt || 0);
  const bad = s.meta.last?.status === 'error' || s.bills.last?.status === 'error';
  const warn = !s.bills.lastSuccessAt || s.meta.last?.status === 'partial' || s.bills.last?.status === 'partial';
  return { dot: bad ? 'bad' : warn ? 'warn' : 'ok', text: s.bills.lastSuccessAt ? `已同步 · ${ago(s.bills.lastSuccessAt)}` : last ? '部分已同步' : '尚未同步' };
}
function renderSyncBtn() {
  const x = syncSummary();
  // 中等宽度（≤1180px）只显示状态圆点，文字放在悬停提示与无障碍名称中
  $('#btnSync').innerHTML = `<span class="dot ${x.dot}"></span><span class="tb-hide-md">${esc(x.text)}</span>`;
  $('#btnSync').title = x.text;
  $('#btnSync').setAttribute('aria-label', '数据同步状态：' + x.text);
  if (popKind === 'sync') renderSyncPop();
}
function renderUser() {
  if (!state.me) return;
  $('#btnUser').innerHTML = `<span class="avatar">${esc(state.me.username.slice(0, 1))}</span><span class="tb-hide-md">${esc(state.me.username)}</span><svg class="ico tb-hide-md" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>`;
}
let pop = null, popKind = '';
function closePop() { if (pop) { pop.remove(); pop = null; popKind = ''; } }
function openPop(kind, anchor, html) {
  closePop();
  pop = document.createElement('div');
  pop.className = kind === 'sync' ? 'pop wide' : 'pop'; pop.setAttribute('role', kind === 'user' ? 'menu' : 'dialog');
  pop.setAttribute('aria-label', kind === 'user' ? '用户菜单' : '数据同步状态');
  pop.innerHTML = html;
  document.body.appendChild(pop);
  popKind = kind;
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  pop.style.top = r.bottom + 6 + 'px';
  pop.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.right - w)) + 'px';
  pop.querySelector('button, [tabindex]')?.focus();
}
function renderSyncPop() {
  const s = state.status;
  if (!s || !pop) return;
  const row = (name, x) => {
    const st = x.running ? 'busy' : x.last?.status === 'error' ? 'bad' : x.last?.status === 'partial' || !x.lastSuccessAt ? 'warn' : 'ok';
    const pr = x.progress;
    return `<div class="sync-row"><span class="dot ${st}" aria-hidden="true"></span><div class="sync-body"><b>${name}</b>
      <span>${x.running ? esc(pr?.text || '同步中…') : x.lastSuccessAt ? `最近成功 ${esc(fmtTime(x.lastSuccessAt))}（${esc(ago(x.lastSuccessAt))}）` : '尚未成功同步'}</span>
      ${x.running && pr?.total ? `<div class="progress"><i style="width:${Math.round(pr.done / pr.total * 100)}%"></i></div>` : ''}
      ${!x.running && x.last?.status === 'error' ? `<span class="bad-text">上次失败：${esc(x.last.error || '')}</span>` : ''}
      <span>每 ${x.intervalMin} 分钟自动同步${x.nextAt && !x.running ? ` · 下次约 ${esc(fmtTime(x.nextAt).slice(11))}` : ''}</span></div></div>`;
  };
  const p = state.data?.period;
  const conf = s.sync.configured || [];
  const rows = conf.length > 1
    ? conf.map(pv => `<div class="sync-prov">${esc(PROVIDERS[pv])}</div>${row('API Key / 业务空间', s.sync.providers[pv].meta)}${row('费用账单', s.sync.providers[pv].bills)}`).join('')
    : row('API Key / 业务空间', s.sync.meta) + row('费用账单', s.sync.bills);
  pop.innerHTML = `<div class="pop-h">数据同步状态${conf.length === 1 ? ` · ${esc(PROVIDERS[conf[0]])}` : ''}</div><div class="pop-body">
    ${rows}
    ${p ? `<div class="hint">${p.mode === 'month' ? `当前账期 ${esc(p.cycle)}：${p.final ? '已出账，为终版账单' : '未出账，账单持续入账中（约延迟数小时）'}` : `当前查询 ${esc(p.from)} ~ ${esc(p.to)}`}</div>` : ''}
    ${isAdmin() ? `<div class="row"><button class="btn sm primary" data-sync-now="meta">${icon('sync')}同步 Key</button><button class="btn sm" data-sync-now="bills">同步账单</button><button class="btn sm ghost" data-go="#/admin/sync">更多…</button></div>` : ''}
  </div>`;
}
$('#btnSync').onclick = e => {
  e.stopPropagation();
  if (popKind === 'sync') return closePop();
  openPop('sync', $('#btnSync'), '');
  renderSyncPop();
};
$('#btnUser').onclick = e => {
  e.stopPropagation();
  if (popKind === 'user') return closePop();
  openPop('user', $('#btnUser'), `<div class="pop-h">${esc(state.me.username)} · ${isAdmin() ? '管理员' : '只读用户'}</div>
    ${state.me.demo ? '' : `<button class="pop-item" role="menuitem" data-act="pwd">${icon('lock')}修改密码</button>`}
    ${isAdmin() ? `<button class="pop-item" role="menuitem" data-go="#/admin/users">${icon('user')}用户管理</button>` : ''}
    ${Setup.setupReopenable() ? `<button class="pop-item" role="menuitem" data-act="setup-show">${icon('bulb')}初始设置清单</button>` : ''}
    <div class="pop-sep"></div>
    <button class="pop-item" role="menuitem" data-act="logout">${icon('logout')}退出登录</button>`);
};
document.addEventListener('click', async e => {
  if (pop && !pop.contains(e.target)) closePop();
  const syncNow = e.target.closest('[data-sync-now]');
  if (syncNow) {
    try { const r = await http('POST', '/api/admin/sync', { kind: syncNow.dataset.syncNow, cycles: syncNow.dataset.syncNow === 'bills' && ui.period.mode === 'month' ? [ui.period.cycle] : undefined }); toast(r.queued ? '已有同类任务在运行，本次请求已排队' : r.alreadyRunning ? '已有同类同步任务在运行' : '同步任务已启动'); await app.refreshStatus(); }
    catch (ex) { toast('启动失败：' + ex.message, 'err', 4000); }
    return;
  }
  const cp = e.target.closest('[data-copy]');
  if (cp) { e.preventDefault(); copyText(cp.dataset.copy); return; }
  const back = e.target.closest('[data-back]');
  if (back) { e.preventDefault(); app.back(back.dataset.back); return; }
  const go = e.target.closest('[data-go]');
  if (go) { e.preventDefault(); closePop(); if ($('#drawer').open && go.closest('#drawer')) $('#drawer').close(); app.go(go.dataset.go); return; }
  // 行内下钻链接：模型详情抽屉 / 当日明细抽屉 / 追加筛选（data-scope 为 JSON 范围）
  const dm = e.target.closest('[data-model]');
  if (dm) { e.preventDefault(); app.openModel(dm.dataset.model, parseScope(dm.dataset.scope)); return; }
  const dd = e.target.closest('[data-day]');
  if (dd) { e.preventDefault(); app.openDay(dd.dataset.day, parseScope(dd.dataset.scope)); return; }
  const fp = e.target.closest('[data-fpatch]');
  if (fp) { e.preventDefault(); let patch = null; try { patch = JSON.parse(fp.dataset.fpatch); } catch { /* ignore */ } if (patch && typeof patch === 'object') { if ($('#drawer').open && fp.closest('#drawer')) $('#drawer').close(); app.setFilter(patch, fp.dataset.fgo || null, fp.dataset.freset === '1'); } return; }
  const seg = e.target.closest('[data-seg]');
  if (seg) { ui[seg.dataset.seg] = seg.dataset.v; if (seg.dataset.seg === 'density') LS.set('bc.density', seg.dataset.v); render(); return; }
  const met = e.target.closest('[data-metric]');
  if (met) { ui.f.metric = met.dataset.metric; LS.set('bc.metric', ui.f.metric); render(); return; }
  const unf = e.target.closest('[data-unf]');
  if (unf) { if (unf.dataset.unf === '*') app.setFilter({}, null, true); else app.setFilter({ [unf.dataset.unf]: unf.dataset.unf === 'channel' ? '__all' : '' }); return; }
  if (e.target.closest('#btnMore')) { ui.moreFilters = !ui.moreFilters; render(); return; }
  const act = e.target.closest('[data-act]');
  if (act?.dataset.act === 'pwd') { closePop(); openPwd(false); }
  if (act?.dataset.act?.startsWith('dismiss-')) {
    const id = act.dataset.act.slice(8);
    if (id.startsWith('tmp-')) act.closest('.notice')?.remove();
    else { hideNotice(id); render([], { layoutOnly: true }); }
    return;
  }
  if (act?.dataset.act === 'setup-hide') { Setup.hideSetup(true); toast('已隐藏初始设置清单，可在右上角用户菜单中重新打开', '', 3600); render(); return; }
  if (act?.dataset.act === 'setup-show') { closePop(); Setup.hideSetup(false); app.go('#/overview'); return; }
  if (act?.dataset.act === 'setup-tags') { Keys.editTags([...state.apiKeys.values()].filter(k => k.apiKeyId !== NONE_KEY && k.source !== 'deleted').map(k => k.apiKeyId)); return; }
  if (act?.dataset.act === 'logout') { closePop(); await logout(); return; }
  if (act?.dataset.act === 'retry-load') { loadData(); return; }
  if (act?.dataset.act === 'reset-period') { draft = null; Object.assign(ui.period, { mode: 'month', cycle: state.today.slice(0, 7) }); savePeriod(); renderPeriod(); commitPeriodUrl(true); loadData(); return; }
  const close = e.target.closest('[data-close]');
  if (close) close.closest('dialog').close();
});
const parseScope = s => { if (!s) return null; try { const o = JSON.parse(s); return o && typeof o === 'object' ? o : null; } catch { return null; } };
/**
 * 退出登录：服务端确认会话已删除后才跳转登录页。会话已在其他标签页重新登录时本页的 CSRF 令牌已过期，先取最新令牌重试一次；
 * 仍失败时提示错误并留在当前页面（直接跳转会被服务端以“已登录”重定向回应用，用户误以为已退出）
 */
async function logout() {
  try {
    try { await http('POST', '/api/logout'); }
    catch (ex) {
      if (ex.code !== 'CsrfFailed') throw ex;
      const me = await http('GET', '/api/me');
      state.csrf = me.csrf;
      await http('POST', '/api/logout');
    }
    location.href = '/login';
  } catch (ex) {
    if (ex.status) toast('退出登录失败：' + ex.message, 'err', 5000);
    else if (!/会话已过期|未登录/.test(ex.message)) toast('退出登录失败，请检查网络后重试', 'err', 5000);
  }
}
document.addEventListener('change', e => {
  const t = e.target.closest('[data-f]');
  if (!t || t.dataset.f === 'q') return;
  const d = t.dataset.f;
  ui.f[d] = t.value;
  const cleared = isSet(d, t.value) ? resolveConflicts(d) : [];
  if (cleared.length) toast(`已联动清除不再匹配的筛选：${cleared.map(([k, v]) => `${FILTER_LABEL[k]}「${filterValueLabel(k, v)}」`).join('、')}`, '', 3600);
  refocus = d; // 重绘后焦点回到刚操作的下拉框，便于继续用键盘调整
  commitUrl();
});
let qTimer;
document.addEventListener('input', e => {
  const t = e.target.closest('[data-f="q"]'); if (!t) return;
  clearTimeout(qTimer);
  qTimer = setTimeout(() => {
    ui.f.q = t.value;
    const pos = t.selectionStart;
    commitUrl(true);
    const n = $('[data-f="q"]'); if (n) { n.focus(); n.setSelectionRange(pos, pos); }
  }, 300);
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && pop) { closePop(); return; }
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '') || document.activeElement?.isContentEditable;
  if (typing || document.querySelector('dialog[open]') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/') { const q = $('[data-f="q"]'); if (q) { e.preventDefault(); q.focus(); } }
  if ((route.name === 'key' || route.name === 'group') && (e.key === '[' || e.key === ']')) { const b = $(`[data-nav="${e.key === '[' ? 'prev' : 'next'}"]`); if (b) { e.preventDefault(); b.click(); } }
});
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = t; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;opacity:0;top:0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
  }
  toast(`已复制：${t.length > 40 ? t.slice(0, 40) + '…' : t}`, '', 1800);
}
$('#btnCollapse').onclick = () => { $('#app').classList.toggle('collapsed'); LS.set('bc.collapsed', $('#app').classList.contains('collapsed')); setTimeout(() => render([], { layoutOnly: true }), 60); };
$('#drawer').addEventListener('click', e => { if (e.target === $('#drawer')) $('#drawer').close(); });

/* ---------------- 主题 ---------------- */
const ACCENTS = ['blue', 'indigo', 'violet', 'teal', 'graphite'];
/** 界面主题色（系统管理 → 品牌与备份）；图表数据颜色不随主题色变化 */
function applyAccent(a) {
  const v = ACCENTS.includes(a) && a !== 'blue' ? a : '';
  if ((document.documentElement.dataset.accent || '') === v) return;
  if (v) document.documentElement.dataset.accent = v; else delete document.documentElement.dataset.accent;
  try { localStorage.setItem('bc.accent', v || 'blue'); } catch { /* ignore */ }
}
app.applyAccent = applyAccent;
const THEMES = ['auto', 'light', 'dark'];
const getTheme = () => { try { const t = localStorage.getItem('bc.theme'); return THEMES.includes(t) ? t : 'auto'; } catch { return 'auto'; } };
function applyTheme(t) {
  if (t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  const b = $('#btnTheme');
  b.innerHTML = icon(t === 'light' ? 'sun' : t === 'dark' ? 'moon' : 'auto');
  b.title = `主题：${{ auto: '跟随系统', light: '浅色', dark: '深色' }[t]}（点击切换）`;
}
$('#btnTheme').onclick = () => {
  const next = THEMES[(THEMES.indexOf(getTheme()) + 1) % THEMES.length];
  try { localStorage.setItem('bc.theme', next); } catch { /* ignore */ }
  const html = document.documentElement;
  if (!reducedMotion()) { html.classList.add('theme-anim'); setTimeout(() => html.classList.remove('theme-anim'), 450); }
  applyTheme(next);
  toast(`已切换为${{ auto: '跟随系统', light: '浅色', dark: '深色' }[next]}主题`, '', 1500);
};

/* ---------------- 提示框 ---------------- */
const tipEl = $('#tip');
function showTip(t, x, y) {
  const html = t && t.getAttribute('data-tip');
  if (!html) { tipEl.style.display = 'none'; return; }
  tipEl.innerHTML = html; tipEl.style.display = 'block';
  placeTip(x, y);
}
function placeTip(x, y) {
  const w = tipEl.offsetWidth, h = tipEl.offsetHeight;
  let left = x + 14, top = y + 14;
  if (left + w > innerWidth - 8) left = x - w - 14;
  if (top + h > innerHeight - 8) top = y - h - 14;
  tipEl.style.left = Math.max(8, left) + 'px'; tipEl.style.top = Math.max(8, top) + 'px';
}
document.addEventListener('mouseover', e => showTip(e.target.closest?.('[data-tip]'), e.clientX, e.clientY));
document.addEventListener('mousemove', e => { if (tipEl.style.display === 'block') placeTip(e.clientX, e.clientY); });
document.addEventListener('focusin', e => { const t = e.target.closest?.('[data-tip]'); if (t) { const r = t.getBoundingClientRect(); showTip(t, r.left, r.bottom - 8); } });
document.addEventListener('focusout', () => { tipEl.style.display = 'none'; });
document.addEventListener('scroll', () => { tipEl.style.display = 'none'; }, true);
// 触屏：轻触显示提示，2.5 秒后自动隐藏
let tipTimer;
document.addEventListener('touchstart', e => {
  const t = e.target.closest?.('[data-tip]');
  clearTimeout(tipTimer);
  if (!t) { tipEl.style.display = 'none'; return; }
  const p = e.touches[0];
  showTip(t, p.clientX, p.clientY);
  tipTimer = setTimeout(() => { tipEl.style.display = 'none'; }, 2500);
}, { passive: true });
let rTimer, lastW = innerWidth;
addEventListener('resize', () => { clearTimeout(rTimer); rTimer = setTimeout(() => { if (Math.abs(innerWidth - lastW) > 40) { lastW = innerWidth; render([], { layoutOnly: true }); } }, 250); });

/* ---------------- 修改密码 ---------------- */
function openPwd(force) {
  const d = $('#dlgPwd');
  $('#pwdForce').hidden = !force;
  $('#btnPwdClose').hidden = force;
  d.dataset.force = force ? '1' : '';
  $('#pwdUser').value = state.me?.username || '';
  $('#pwdErr').textContent = '';
  $('#pwdOld').value = $('#pwdNew').value = $('#pwdNew2').value = '';
  if (!d.open) d.showModal();
  $('#pwdOld').focus();
}
$('#dlgPwd').addEventListener('cancel', e => { if ($('#dlgPwd').dataset.force) e.preventDefault(); });
$('#pwdForm').addEventListener('submit', async e => {
  e.preventDefault();
  const np = $('#pwdNew').value;
  if (np !== $('#pwdNew2').value) { $('#pwdErr').textContent = '两次输入的新密码不一致'; return; }
  try {
    await http('POST', '/api/me/password', { oldPassword: $('#pwdOld').value, newPassword: np });
    const forced = !!$('#dlgPwd').dataset.force;
    $('#dlgPwd').dataset.force = '';
    $('#dlgPwd').close();
    toast('密码已修改');
    if (forced) { state.me.mustChange = false; await start(); }
  } catch (ex) { $('#pwdErr').textContent = ex.message; }
});

/* ---------------- 启动 & 轮询 ---------------- */
/*
 * 轮询：每 20 秒读取同步状态；服务端数据版本（dataVersion）与当前数据不同时才重新加载（与同步记录无关，
 * 元数据同步没有任何变化时不会触发重新下载）。抽屉 / 对话框打开或正在加载时记为待刷新，关闭后补做。
 * 会话空闲：后台轮询不刷新空闲计时；用户在页面上有操作（点击、按键、滚动）时，下一次轮询以前台请求发送，避免正在使用的用户被判定为空闲。
 * 跨天：今天 / 近 N 天 / 本月至今 等相对周期随日期滚动，正在查看的“本月”跨月后切换到新的本月
 */
let lastBillsSeen = 0, pendingReload = false, lastActivity = 0, lastTouch = Date.now();
for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) document.addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true, capture: true });
function rollToday(today) {
  if (!today || !state.today || today === state.today) return false;
  const oldCur = state.today.slice(0, 7), p = ui.period;
  state.today = today;
  let changed = false;
  if (p.mode === 'range' && RANGE_PRESETS.includes(p.preset)) { applyPreset(p.preset); changed = true; }
  else if (p.mode === 'month' && p.cycle === oldCur && today.slice(0, 7) !== oldCur) { p.cycle = today.slice(0, 7); changed = true; }
  if (changed) { draft = null; savePeriod(); renderPeriod(); commitPeriodUrl(true); }
  return true;
}
async function poll() {
  if (document.hidden) return; // 页面在后台时不轮询，切回时立即刷新
  const active = lastActivity > lastTouch;
  await app.refreshStatus(!active);
  if (active) lastTouch = Date.now();
  const st = state.status;
  if (!st?.sync) return;
  const rolled = rollToday(st.today);
  // 首次加载失败时也在轮询中重试（系统管理等页面没有重试按钮）
  const stale = rolled || pendingReload || (!state.data && !!state.loadError) || (!!st.dataVersion && !!state.data && st.dataVersion !== state.data.dataVersion);
  if (!stale) return;
  if (state.loading || $('#drawer').open || document.querySelector('#dlgPwd[open]')) { pendingReload = true; return; }
  pendingReload = false;
  const billsChanged = (st.sync.bills.changedAt || 0) > lastBillsSeen;
  lastBillsSeen = st.sync.bills.changedAt || 0;
  await loadData({ silent: true, background: true });
  if (billsChanged && !rolled && route.name !== 'admin') toast('账单数据已同步更新', '', 2200);
}
for (const id of ['#drawer', '#dlgPwd']) $(id).addEventListener('close', () => { if (pendingReload) setTimeout(poll, 50); });
async function start() {
  if (!SHARE) {
    await app.refreshStatus();
    lastBillsSeen = state.status?.sync?.bills.changedAt || 0;
    const cur = state.today.slice(0, 7);
    if (!ui.period.cycle || ui.period.cycle > cur || (ui.period.mode === 'month' && ui.period.current)) ui.period.cycle = cur;
    if (ui.period.mode === 'range' && ui.period.preset !== 'custom') applyPreset(ui.period.preset);
    // 本地保存的自定义范围无效（如超过 400 天）时改回近 30 天，避免每次打开都加载失败
    if (ui.period.mode === 'range' && ui.period.preset === 'custom' && rangeError(ui.period.from, ui.period.to)) applyPreset('30');
  }
  route = parseHash();
  applyQuery(); // 分享链接 / 书签中的周期与筛选优先
  canonicalize();
  render();
  await loadData();
  if (SHARE) return; // 分享页不轮询同步状态（数据固定为链接的周期，可手动刷新）
  setInterval(poll, 20_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
}
let booting = 0;
(async function boot(attempt = 0) {
  const my = ++booting; // 自动重试与“立即重试”只保留最新的一次启动
  applyTheme(getTheme());
  if (LS.get('bc.collapsed', false)) $('#app').classList.add('collapsed');
  if (SHARE) {
    state.me = { username: '只读分享', role: 'share' }; state.csrf = ''; state.today = SHARE.today; state.tz = SHARE.tz;
    const p = SHARE.period || {};
    Object.assign(ui.period, p.mode === 'range' ? { mode: 'range', preset: 'custom', from: p.from, to: p.to, current: false } : { mode: 'month', cycle: p.cycle, current: false });
    renderShareChrome();
    await start();
    return;
  }
  try {
    const me = await http('GET', '/api/me');
    state.me = me.user; state.csrf = me.csrf; state.today = me.today; state.tz = me.tz;
  } catch (e) {
    if (!e.status && /会话已过期|未登录/.test(e.message)) return; // 401：已跳转登录页
    // 服务重启中（502/503）、网络错误等：显示错误并自动重试，而不是停在空白页面
    const wait = Math.min(30, 2 ** attempt * 2);
    $('#view').innerHTML = `<div class="empty"><b>无法连接服务</b><div class="hint">${esc(e.message || '网络错误')}，${wait} 秒后自动重试</div><div class="row" style="justify-content:center;margin-top:10px"><button class="btn primary" id="btnBootRetry">${icon('sync')}立即重试</button></div></div>`;
    if (my !== booting) return;
    const t = setTimeout(() => { if (my === booting) boot(attempt + 1); }, wait * 1000);
    $('#btnBootRetry').onclick = () => { clearTimeout(t); boot(attempt + 1); };
    return;
  }
  if (my !== booting) return; // 已有更新的启动在进行，避免重复启动（重复的轮询与数据加载）
  renderUser();
  if (state.me.mustChange) { route = parseHash(); renderNav(); openPwd(true); return; }
  await start();
})();
