/**
 * TokenTally 大模型 API Key 费用分析（阿里云百炼 + 腾讯云 TokenHub）- Web 服务
 * 零第三方依赖：node:http + node:sqlite + node:crypto
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import net from 'node:net';
import crypto from 'node:crypto';
import { config } from './config.mjs';
import { Store, PROVIDERS, NO_CC, MAX_CC_BUDGETS, ccKey } from './db.mjs';
import { SyncService, todayIn, addDays, addMonths, isCycleFinal, hourIn, PROVIDER_LIST } from './sync.mjs';
import { AlertService, ALERT_TYPES, EVENT_TYPES, MAX_CHANNELS, validateWebhook, cleanMobiles, isPrivateIp, cleanScope, cut, rejectedNote } from './alerts.mjs';
import { selfTest, AliyunClient, explainAliyunError, callLog, MS_REGIONS, BSS_ENDPOINTS } from './aliyun.mjs';
import { tc3SelfTest, TencentClient, explainTencentError, TC_REGIONS, TC_SITES } from './tencent.mjs';
import { DeepSeekClient, OpenRouterClient, AnthropicClient, OpenAICompatClient, explainProviderError, maskSecretKey } from './providers.mjs';
import { seedDemo, clearDemo, demoStale } from './demo.mjs';
import { PromClient, dayStartSec, validateCalls, discover, fetchCalls, buildUsageRows, buildQuery, DEFAULT_CALLS, MAPPING_FIELDS, PROM_AUTH } from './prom.mjs';
import { configureIpLoc, ipLoc, ipLocInfo } from './iploc.mjs';
import { normalizeSmtp, parseRecipients } from './smtp.mjs';
import { ShareService, filterData, SHARE_DAYS } from './share.mjs';
import { scopePredicate } from './overview-mail.mjs';
import { loadMasterKey, hashPassword, verifyPassword, burnPasswordCheck, checkPasswordPolicy, randomPassword, maskId, sha256 } from './crypto.mjs';
import {
  verifyLicenseToken, loadEnvLicense, hubUrl, machineCode, activateOnline,
  upgradePageHtml, upgradePageJs, licenseUpgradeHint, PRO_LIMITS, PRODUCT_CODE, DEFAULT_HUB_URL,
} from './license.mjs';

const VERSION = '1.14.3';

/* ===================================================================
 * 系统日志：所有运行日志同时输出到控制台并写入数据库（system_log，保留 SYSTEM_LOG_DAYS 天），
 * 在“系统管理 → 系统日志”中按级别 / 分类 / 关键字查看。数据库就绪前的日志先缓存，就绪后补写
 * =================================================================== */
const LOG_LEVEL = msg => (/失败|异常|错误|崩溃|中断|无法|拒绝|超时/.test(msg) ? 'error' : /警告|提示|注意|partial|部分成功|忽略/.test(msg) ? 'warn' : 'info');
const LOG_CATEGORY = msg => (/^同步|调用次数|^排队的同步|账单同步/.test(msg) ? 'sync'
  : /告警|报表/.test(msg) ? 'alert' : /备份/.test(msg) ? 'backup' : /^配置|环境变量|主密钥|密钥|TENCENT_ENDPOINT|代理|客户端 IP/.test(msg) ? 'config'
    : /演示/.test(msg) ? 'demo' : /请求处理异常|未处理|未捕获/.test(msg) ? 'runtime' : /启动|退出|收到 SIG|已创建管理员/.test(msg) ? 'service' : 'system');
let logSink = null;
const pendingLogs = [];
function writeLog(level, msg, { keep = true } = {}) {
  const ts = Date.now();
  (level === 'error' ? console.error : console.log)(new Date(ts).toISOString(), msg);
  if (!keep) return; // 含敏感内容（如首次生成的管理员密码）只输出到控制台
  const e = { ts, level, category: LOG_CATEGORY(msg), message: String(msg).slice(0, 4000) };
  if (logSink) { try { logSink(e); } catch { /* 数据库不可用时只保留控制台输出 */ } } else if (pendingLogs.length < 500) pendingLogs.push(e);
}
const log = (...a) => {
  const msg = a.map(x => (typeof x === 'string' ? x : x instanceof Error ? x.stack || x.message : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ');
  writeLog(LOG_LEVEL(msg), msg);
};

/* 配置校验：时区与 IP 白名单错误会导致所有接口 500 或安全限制失效，启动时直接报错；其他被忽略的配置给出警告 */
if (!config.billTzValid) { console.error(`BILL_TZ=${config.billTz} 不是有效的 IANA 时区（如 Asia/Shanghai），服务未启动`); process.exit(1); }
if (config.badCidrs.length) { console.error(`ALLOW_CIDRS / TRUSTED_PROXIES 中有无效的地址或网段：${config.badCidrs.join(', ')}，服务未启动`); process.exit(1); }
for (const w of config.warnings) log('配置警告：' + w);

{
  const a = selfTest(), t = tc3SelfTest();
  configureIpLoc({ dataDir: config.dataDir });
  if (process.argv.includes('--selftest')) {
    console.log(a ? 'ACS3-HMAC-SHA256（阿里云）签名自检通过' : 'ACS3-HMAC-SHA256（阿里云）签名自检失败');
    console.log(t ? 'TC3-HMAC-SHA256（腾讯云）签名自检通过' : 'TC3-HMAC-SHA256（腾讯云）签名自检失败');
    // IP 归属地离线库：缺失或损坏只影响归属地显示，不影响构建
    const g = ipLoc('114.114.114.114'), gi = ipLocInfo();
    console.log(g ? `IP 归属地离线库自检通过（${gi.v4.file}）` : `IP 归属地离线库不可用，将只区分内网 / 公网${gi.errors.length ? '：' + gi.errors.join('；') : ''}`);
    process.exit(a && t ? 0 : 1);
  }
  if (!a || !t) { console.error('云 API 签名自检失败，服务未启动'); process.exit(1); }
}

/* ===================================================================
 * 初始化：数据目录、主密钥、数据库、管理员、AccessKey
 * =================================================================== */
fs.mkdirSync(config.dataDir, { recursive: true });
const master = loadMasterKey(config.dataDir, config.masterKey);
const store = new Store(path.join(config.dataDir, 'bailian-cost.db'), master.key);
store.systemLogDays = config.systemLogDays;
store.opLogDays = config.opLogDays;
logSink = e => store.addSystemLog(e);
for (const e of pendingLogs.splice(0)) { try { store.addSystemLog(e); } catch { /* ignore */ } }
/* 运维：账号被锁定（如唯一的管理员被他人反复输错密码锁定）时，在服务器上执行 node src/server.mjs --unlock-user=<用户名> 解除 */
{
  const arg = process.argv.find(a => a.startsWith('--unlock-user='));
  if (arg) {
    const name = arg.slice('--unlock-user='.length).trim();
    const u = name && store.userByName(name);
    if (!u) { console.error(`用户不存在：${name}`); process.exit(1); }
    store.updateUser(u.id, { failed_count: 0, locked_until: null });
    store.audit('system', '', 'user.unlock.cli', { username: u.username });
    console.log(`已解除用户 ${u.username} 的登录锁定`);
    process.exit(0);
  }
}
store.failStaleRuns();

const SECRET_NAMES = {
  aliyun: ['aliyun.accessKeyId', 'aliyun.accessKeySecret'],
  tencent: ['tencent.secretId', 'tencent.secretKey'],
  deepseek: ['deepseek.apiKey'],
  openrouter: ['openrouter.apiKey'],
  anthropic: ['anthropic.apiKey'],
  openai_compat: ['openai_compat.apiKey'],
};
function secretState(p = 'aliyun') {
  const keys = SECRET_NAMES[p];
  if (!keys) return 'none';
  try { return keys.every(k => !!store.getSecret(k)) ? 'ok' : 'none'; }
  catch { return 'undecryptable'; }
}
const anyConfigured = () => PROVIDER_LIST.some(p => secretState(p) === 'ok');

if (store.countUsers() === 0) {
  const generated = !config.adminPassword;
  const pw = config.adminPassword || randomPassword();
  const err = generated ? '' : checkPasswordPolicy(pw, config.adminUsername);
  if (err) { console.error(`ADMIN_PASSWORD 不符合密码策略：${err}`); process.exit(1); }
  store.createUser({ username: config.adminUsername, passHash: await hashPassword(pw), role: 'admin', mustChange: generated });
  store.audit('system', '', 'user.bootstrap', { username: config.adminUsername });
  log(`已创建管理员账号：${config.adminUsername}`);
  if (generated) {
    writeLog('warn', '==================================================================', { keep: false });
    writeLog('warn', `初始管理员密码（仅显示一次，首次登录后必须修改）：${pw}`, { keep: false });
    writeLog('warn', '==================================================================', { keep: false });
    log('已生成初始管理员密码（只在容器日志中显示一次，首次登录后必须修改）');
  }
}
if (config.bootstrapAkId && config.bootstrapAkSecret && secretState() === 'none') {
  store.setSecret('aliyun.accessKeyId', config.bootstrapAkId.trim());
  store.setSecret('aliyun.accessKeySecret', config.bootstrapAkSecret.trim());
  store.audit('system', '', 'aliyun.ak.bootstrap', { accessKeyId: maskId(config.bootstrapAkId) });
  log(`已从环境变量导入 AccessKey ${maskId(config.bootstrapAkId)}（已加密保存，可从环境变量中移除）`);
}
if (config.bootstrapTcId && config.bootstrapTcKey && secretState('tencent') === 'none') {
  store.setSecret('tencent.secretId', config.bootstrapTcId.trim());
  store.setSecret('tencent.secretKey', config.bootstrapTcKey.trim());
  store.audit('system', '', 'tencent.key.bootstrap', { secretId: maskId(config.bootstrapTcId) });
  log(`已从环境变量导入腾讯云 SecretId ${maskId(config.bootstrapTcId)}（已加密保存，可从环境变量中移除）`);
}
if (master.source === 'file') log('提示：未设置 APP_MASTER_KEY，主密钥保存在数据目录 .master.key。生产环境建议通过环境变量单独保管主密钥。');
for (const p of PROVIDER_LIST) if (secretState(p) === 'undecryptable') log(`警告：已保存的${PROVIDERS[p]}密钥无法用当前主密钥解密，请在“系统管理”中重新配置。`);
if (config.tencentEndpoint) log(`注意：腾讯云 API 地址已被 TENCENT_ENDPOINT_OVERRIDE 覆盖为 ${config.tencentEndpoint}（仅用于测试或私有网关）`);

if (store.getSetting('demo', false) && anyConfigured()) { clearDemo(store); log('检测到已配置云厂商访问密钥，已清除演示数据'); }
if (config.demo && !store.getSetting('demo', false) && !anyConfigured() && store.q('SELECT COUNT(*) AS n FROM bill_lines').get().n === 0) {
  seedDemo(store, todayIn(config.billTz));
  log('已生成演示数据（DEMO_DATA=true）。在“系统管理”中配置真实访问密钥后，演示数据会被自动清除。');
}
/* 演示数据按生成日期刷新：长期运行的演示实例跨天后重新生成，否则本月数据逐渐变空、所有 Key 变为闲置 */
function refreshDemo() {
  const today = todayIn(config.billTz);
  if (!store.getSetting('demo', false) || anyConfigured() || !demoStale(store, today)) return;
  clearDemo(store, { keepDemo: true });
  seedDemo(store, today);
  log('演示数据已按当前日期重新生成');
}
refreshDemo();
const sync = new SyncService({ store, tz: config.billTz, log, tencentEndpoint: config.tencentEndpoint, promAllowLoopback: config.promAllowLoopback });
const alerts = new AlertService({ store, tz: config.billTz, log, publicUrl: config.publicUrl, allowPrivate: config.alertAllowPrivate, providers: () => sync.configured() });
// 只读分享链接（需设置 PUBLIC_URL）：报表 / 告警消息附带“查看交互报表”，收件人无需账号即可查看限定周期与范围的成本概览
const shares = new ShareService({ store, publicUrl: config.publicUrl, log });
alerts.shares = shares;
sync.onBillsSynced = () => alerts.check('bills');
sync.onRunFinished = (p, kind) => { if (kind === 'meta') alerts.check('sync'); };
sync.start();
setInterval(() => store.purgeSessions(config.sessionIdleMinutes * 60_000), 10 * 60_000).unref();
store.purgeOld(); // 启动时也清理（此前只在运行满 24 小时后才清理，频繁重启时同步记录无限增长）
setInterval(() => store.purgeOld(), 24 * 3600_000).unref();
setInterval(() => alerts.check('schedule'), 5 * 60_000).unref(); // 报表定时 & 无同步时的兜底检查
setInterval(() => { try { refreshDemo(); } catch (e) { log('演示数据刷新失败：' + e.message); } }, 3600_000).unref();

/* ---------------- 自动备份：每天 BACKUP_HOUR 点生成一份，保留最近 BACKUP_KEEP 份 ---------------- */
const BACKUP_DIR = path.join(config.dataDir, 'backups');
const BACKUP_RE = /^tokentally-\d{8}-\d{6}(-manual)?\.db$/;
function listBackups() {
  try {
    return fs.readdirSync(BACKUP_DIR).filter(f => BACKUP_RE.test(f)).map(f => { const st = fs.statSync(path.join(BACKUP_DIR, f)); return { name: f, size: st.size, mtime: st.mtimeMs, manual: f.includes('-manual') }; })
      .sort((a, b) => b.mtime - a.mtime);
  } catch { return []; }
}
/** 清理中断的备份（进程在备份过程中退出会留下 .partial 文件，列表中看不到，也不会被轮换） */
function cleanPartialBackups() {
  try { for (const f of fs.readdirSync(BACKUP_DIR)) if (f.endsWith('.partial')) fs.rmSync(path.join(BACKUP_DIR, f), { force: true }); } catch { /* 目录不存在 */ }
}
cleanPartialBackups();
/** 同一时间只允许一个备份任务；使用 SQLite 增量备份 API，备份期间服务照常响应 */
let backupBusy = null;
async function createBackup(manual = false) {
  if (backupBusy) throw Object.assign(new Error('已有备份任务正在进行，请稍后再试'), { busy: true });
  backupBusy = (async () => {
    fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
    cleanPartialBackups();
    // 文件名使用账单时区（与 BACKUP_HOUR 一致），不依赖容器 / 进程的本地时区
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: config.billTz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date()).map(x => [x.type, x.value]));
    const name = `tokentally-${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}${parts.second}${manual ? '-manual' : ''}.db`;
    const file = path.join(BACKUP_DIR, name);
    const tmp = file + '.partial';
    try { await store.backupTo(tmp); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
    fs.renameSync(tmp, file); // 写完再改名：列表中不会出现半成品
    try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
    // 只轮换自动备份；手动备份最多保留 10 份
    const all = listBackups();
    for (const [list, keep] of [[all.filter(b => !b.manual), Math.max(1, config.backupKeep)], [all.filter(b => b.manual), 10]]) for (const b of list.slice(keep)) fs.rmSync(path.join(BACKUP_DIR, b.name), { force: true });
    return { name, size: fs.statSync(file).size };
  })();
  try { return await backupBusy; } finally { backupBusy = null; }
}
let lastAutoBackup = '';
if (config.backupKeep > 0) {
  setInterval(() => {
    const today = todayIn(config.billTz);
    if (lastAutoBackup === today || hourIn(config.billTz) !== config.backupHour) return;
    if (listBackups().some(b => !b.manual && Date.now() - b.mtime < 20 * 3600_000)) { lastAutoBackup = today; return; }
    lastAutoBackup = today;
    createBackup(false).then(r => log(`自动备份完成：${r.name}（${(r.size / 1048576).toFixed(1)} MB）`)).catch(e => log('自动备份失败：' + e.message));
  }, 10 * 60_000).unref();
}

/* ===================================================================
 * 静态资源
 * =================================================================== */
const PUBLIC_DIR = path.join(import.meta.dirname, '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const PUBLIC_ROUTES = { '/login': 'login.html', '/login.js': 'login.js', '/boot.js': 'boot.js', '/share-boot.js': 'share-boot.js', '/app.css': 'app.css', '/favicon.svg': 'favicon.svg' };
const PRIVATE_ROUTES = { '/': 'index.html', '/index.html': 'index.html' };
/** 前端 ES 模块：仅允许 /js/xxx.js 与 /js/views/xxx.js，需登录 */
const MODULE_RE = /^\/js\/(?:views\/)?[a-z0-9-]+\.js$/;
const fileCache = new Map();
const DEV = process.env.NODE_ENV !== 'production';
/** 静态文件缓存（含 gzip）：开发模式下按文件修改时间失效，而不是每个请求都重新读取并压缩 */
function getFile(name) {
  const file = path.join(PUBLIC_DIR, name);
  let f = fileCache.get(name);
  const mtime = DEV ? fs.statSync(file).mtimeMs : 0;
  if (!f || (DEV && f.mtime !== mtime)) {
    const body = fs.readFileSync(file);
    f = { body, gz: zlib.gzipSync(body), type: TYPES[path.extname(name)] || 'application/octet-stream', etag: '"' + sha256(body).slice(0, 16) + '"', mtime };
    fileCache.set(name, f);
  }
  return f;
}

/* ===================================================================
 * HTTP 工具
 * =================================================================== */
class HttpError extends Error { constructor(status, msg, code) { super(msg); this.status = status; this.code = code; } }

const allowList = (() => {
  if (!config.allowCidrs.length) return null;
  const bl = new net.BlockList();
  for (const c of config.allowCidrs) {
    const [addr, prefix] = c.split('/');
    const type = net.isIPv6(addr) ? 'ipv6' : 'ipv4';
    if (prefix) bl.addSubnet(addr, Number(prefix), type); else bl.addAddress(addr, type);
  }
  return bl;
})();

/**
 * 客户端 IP：信任反向代理时取 X-Forwarded-For 从右往左第 proxyHops 个地址（由最近的可信代理追加）。
 * 最左侧的地址可由客户端任意填写（Nginx $proxy_add_x_forwarded_for 只在末尾追加），取它会让登录限流、IP 白名单与审计 IP 被伪造绕过
 */
/**
 * 只信任来自可信代理地址的 X-Forwarded-* 头（TRUSTED_PROXIES，默认本机、内网与运营商级 NAT 地址段）：
 * 服务端口可被直接访问时，任何客户端都能自己填写这些头，绕过 IP 白名单与登录限流
 */
const trustedProxies = (() => {
  const bl = new net.BlockList();
  const list = config.trustedProxies.length ? config.trustedProxies : ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '::1/128', 'fc00::/7'];
  for (const c of list) { const [a, p] = c.split('/'); const t = net.isIPv6(a) ? 'ipv6' : 'ipv4'; if (p) bl.addSubnet(a, Number(p), t); else bl.addAddress(a, t); }
  return bl;
})();
/*
 * 客户端 IP 来源：“系统管理 → 安全与审计”中的设置优先（无需改 .env、重启），未设置时跟随环境变量 TRUST_PROXY。
 *  - direct：使用 TCP 连接地址（直接访问本服务时）
 *  - xff：X-Forwarded-For 从右往左第 N 个地址（N = 可信代理层数，如 SLB → Nginx → 本服务为 2）
 *  - realip：代理设置的 X-Real-IP（Nginx / OpenResty 常用 proxy_set_header X-Real-IP $remote_addr）
 * 转发头只在连接来自可信代理（TRUSTED_PROXIES）时采用
 */
/** 界面主题色预设（与 app.css 中 [data-accent] 对应） */
const ACCENTS = ['blue', 'indigo', 'violet', 'teal', 'graphite'];
const IP_SOURCES = { env: '跟随环境变量 TRUST_PROXY', direct: '直连：使用连接地址', xff: 'X-Forwarded-For（按可信代理层数）', realip: 'X-Real-IP' };
let netCfg = { ipSource: 'env', hops: 1, ...(store.getSetting('network', null) || {}) };
function ipMode() {
  if (['direct', 'xff', 'realip'].includes(netCfg.ipSource)) return { source: netCfg.ipSource, hops: netCfg.hops || 1, from: 'ui' };
  return { source: config.trustProxy ? 'xff' : 'direct', hops: config.proxyHops, from: 'env' };
}
const peerOf = req => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
function peerTrusted(req) { const a = peerOf(req); return net.isIP(a) ? trustedProxies.check(a, net.isIPv6(a) ? 'ipv6' : 'ipv4') : false; }
function fromProxy(req) { return ipMode().source !== 'direct' && peerTrusted(req); }
const normIp = s => String(s || '').trim().replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '');
const firstIp = v => { for (const s of String(v || '').split(',')) { const t = normIp(s); if (net.isIP(t)) return t; } return ''; };
const xffList = req => String(req.headers['x-forwarded-for'] || '').split(',').map(normIp).filter(Boolean);
function clientIp(req) {
  const peer = peerOf(req);
  if (!fromProxy(req)) return peer;
  const m = ipMode(), real = firstIp(req.headers['x-real-ip']);
  if (m.source === 'realip' && real) return real;
  const list = xffList(req);
  if (list.length) { const ip = list[Math.max(0, list.length - m.hops)]; if (net.isIP(ip)) return ip; }
  return real || peer; // 代理只传递了 X-Real-IP 时也能识别
}
/** 客户端 IP 诊断：服务端实际收到的连接地址与转发头、当前解析结果，以及推荐的设置 */
function ipDiagnose(req) {
  const peer = peerOf(req), trusted = peerTrusted(req), list = xffList(req), real = firstIp(req.headers['x-real-ip']), m = ipMode();
  const isPub = ip => !!net.isIP(ip) && !isPrivateIp(ip);
  const candidates = list.map((ip, i) => ({ hops: list.length - i, ip, public: isPub(ip), loc: ipLoc(ip) })).reverse(); // 右起：第 1 个是最近一层代理追加的地址
  let suggest;
  if (!list.length && !real) {
    suggest = isPub(peer) ? { source: 'direct', ip: peer, text: '请求直接到达本服务，使用连接地址即可' }
      : { source: m.source, ip: peer, text: `连接地址 ${peer} 是内网地址，但请求中没有 X-Forwarded-For / X-Real-IP：请在反向代理中加入 proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;（或 X-Real-IP $remote_addr;）` };
  } else if (!trusted) {
    suggest = { source: m.source, ip: peerOf(req), text: `连接地址 ${peer} 不在可信代理范围内，不会采用转发头。如果它就是你的反向代理，请把它加入环境变量 TRUSTED_PROXIES` };
  } else {
    const pub = candidates.find(c => c.public);
    if (pub) suggest = { source: 'xff', hops: pub.hops, ip: pub.ip, text: `建议使用 X-Forwarded-For，可信代理层数 ${pub.hops}（解析为 ${pub.ip}）` };
    else if (isPub(real)) suggest = { source: 'realip', ip: real, text: `建议使用 X-Real-IP（解析为 ${real}）` };
    else suggest = { source: m.source, hops: m.hops, ip: list.at(-1) || real, text: '转发头中都是内网地址：如果你正在内网访问，这是正常的；否则请检查代理链是否把真实客户端地址传递下来' };
  }
  return {
    peer, peerLoc: ipLoc(peer), xRealIpLoc: ipLoc(real), resolvedLoc: ipLoc(clientIp(req)), trusted, xff: list, xRealIp: real, forwardedProto: String(req.headers['x-forwarded-proto'] || ''), forwardedHost: String(req.headers['x-forwarded-host'] || ''), host: String(req.headers.host || ''),
    resolved: clientIp(req), mode: m, sources: IP_SOURCES, saved: netCfg, candidates, suggest, envTrustProxy: config.trustProxy, envHops: config.proxyHops,
    trustedProxies: config.trustedProxies.length ? config.trustedProxies : ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '::1/128', 'fc00::/7'],
  };
}
/** 管理员提示：解析出的客户端 IP 是内网地址，而转发头里有公网地址（代理层数 / 来源设置不对） */
function ipHint(req) {
  const d = ipDiagnose(req);
  if (!net.isIP(d.resolved) || !isPrivateIp(d.resolved) || !d.suggest?.ip || isPrivateIp(d.suggest.ip) || d.suggest.ip === d.resolved) return null;
  return { resolved: d.resolved, suggest: d.suggest.text };
}
const isHttps = req => !!req.socket.encrypted || (fromProxy(req) && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');
const cookieSecure = req => (config.cookieSecure === 'true' ? true : config.cookieSecure === 'false' ? false : isHttps(req));

function securityHeaders(req, res) {
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

/** 压缩在线程池中进行：同步压缩（gzipSync）会在压缩大响应时占住事件循环，期间其他请求都得不到处理 */
const gzipAsync = promisify(zlib.gzip), gunzipAsync = promisify(zlib.gunzip);
/**
 * 发送响应。超过 1KB 且客户端接受 gzip 时异步压缩后发送，返回 Promise（路由处理函数 return 它即可）；
 * 压缩期间响应可能已由别处发出（如处理函数随后抛错、由统一错误处理返回 500）或连接已断开，此时不再重复发送
 */
function send(req, res, status, body, type, extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const write = (out, gzip) => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': out.length, ...(gzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}), ...extra });
    res.end(req.method === 'HEAD' ? undefined : out);
  };
  if (buf.length <= 1024 || !/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return write(buf, false);
  return gzipAsync(buf).then(out => write(out, true), () => write(buf, false));
}
const json = (req, res, status, obj) => { if (status >= 400 && obj?.error) res.opError = String(obj.error).slice(0, 200); return send(req, res, status, JSON.stringify(obj), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' }); };

function sendFile(req, res, name) {
  const f = getFile(name);
  if (etagMatches(req.headers['if-none-match'], f.etag)) { res.writeHead(304, { ETag: f.etag }); return res.end(); }
  const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const body = gzip ? f.gz : f.body;
  res.writeHead(200, { 'Content-Type': f.type, 'Content-Length': body.length, ETag: f.etag, 'Cache-Control': 'no-cache', ...(gzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}) });
  res.end(req.method === 'HEAD' ? undefined : body);
}

/** 同域其他应用可能写入非法百分号编码的 Cookie（如 a=100%）：解码失败时保留原值，不能让整个请求 500 */
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const v = part.slice(i + 1).trim();
    try { out[part.slice(0, i).trim()] = decodeURIComponent(v); } catch { out[part.slice(0, i).trim()] = v; }
  }
  return out;
}
const cookieName = secure => (secure ? '__Host-bcs' : 'bcs');
function setSessionCookie(req, res, token, maxAgeSec) {
  const secure = cookieSecure(req);
  const main = `${cookieName(secure)}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
  // 退出登录时两种名称都清除
  res.setHeader('Set-Cookie', token ? main : [main, `${cookieName(!secure)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${!secure ? '; Secure' : ''}`]);
}
/** HTTPS 下只接受 __Host- 前缀的会话 Cookie：无前缀的 bcs 可被同一主域下的其他子域写入，用来把用户登录到攻击者的账号 */
function sessionToken(req) { const c = parseCookies(req); return cookieSecure(req) ? c['__Host-bcs'] || '' : c.bcs || ''; }
/** 分享会话 Cookie（只读分享链接换取，最长 12 小时）：与登录会话完全独立，只能读取该链接的数据 */
function shareSid(req) { const c = parseCookies(req); return cookieSecure(req) ? c['__Host-bss'] || '' : c.bss || ''; }
function setShareCookie(req, res, sid, maxAgeSec) {
  const secure = cookieSecure(req);
  res.setHeader('Set-Cookie', `${secure ? '__Host-bss' : 'bss'}=${sid}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`);
}
/** 分享页外壳：与主页面同一份 index.html，把模块入口换成 share-boot.js（先用令牌换取分享会话，再加载前端模块） */
let shareShell = null;
function sendShareShell(req, res) {
  const f = getFile('index.html');
  if (!shareShell || shareShell.etag !== f.etag) {
    const html = f.body.toString('utf8').replace('<script type="module" src="/js/main.js"></script>', '<script src="/share-boot.js"></script>');
    if (!html.includes('/share-boot.js')) throw new Error('index.html 中缺少模块入口，无法生成分享页');
    const body = Buffer.from(html);
    shareShell = { etag: f.etag, body, gz: zlib.gzipSync(body) };
  }
  const gzip = /gzip/.test(req.headers['accept-encoding'] || '');
  const body = gzip ? shareShell.gz : shareShell.body;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', ...(gzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}) });
  res.end(req.method === 'HEAD' ? undefined : body);
}

/**
 * 读取 JSON 请求体。超出大小时立即返回 413，其余数据继续读取并丢弃；不能直接销毁套接字，否则客户端收不到 413，只看到连接被重置
 */
function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    if (req.headers['content-length'] && Number(req.headers['content-length']) > limit) return reject(new HttpError(413, '请求体过大'));
    const ct = String(req.headers['content-type'] || '');
    if (req.headers['content-length'] !== '0' && ct && !ct.startsWith('application/json')) return reject(new HttpError(415, '仅支持 application/json'));
    const chunks = [];
    let size = 0, tooBig = false;
    req.on('data', c => {
      if (tooBig) return; // 继续读取并丢弃，响应发出后连接关闭
      size += c.length;
      if (size > limit) { tooBig = true; chunks.length = 0; reject(new HttpError(413, '请求体过大')); } else chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return;
      if (!chunks.length) return resolve({});
      try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); const o = v && typeof v === 'object' ? v : {}; req.jsonBody = o; resolve(o); }
      catch { reject(new HttpError(400, 'JSON 格式错误')); }
    });
    req.on('error', reject);
  });
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = (fromProxy(req) && req.headers['x-forwarded-host']) || req.headers.host;
    return new URL(origin).host === String(host).split(',')[0].trim();
  } catch { return false; }
}
const safeEqual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/* 简易限流 */
const ipHits = new Map();       // 全局：每 IP 每分钟
const metricHits = new Map();   // /metrics 独立计数，避免与页面访问互相影响
const loginFails = new Map();   // 登录失败：每 IP 窗口
function rateLimited(ip, limit = 600, map = ipHits) {
  const now = Date.now();
  let e = map.get(ip);
  if (!e || now - e.t > 60_000) { e = { t: now, n: 0 }; map.set(ip, e); }
  return ++e.n > limit;
}
/*
 * 登录限流：密码校验（scrypt）是异步的，并发请求在校验结束前都看不到彼此的失败。
 * 因此每次尝试在校验前同步占用名额（IP：失败数 + 进行中；账号：failed_count + 进行中），成功后释放、失败后计入失败数
 */
const loginInflight = new Map(); // ip -> 校验中的请求数
const userInflight = new Map();  // userId -> 校验中的请求数
const bump = (m, k, d) => { const n = (m.get(k) || 0) + d; if (n > 0) m.set(k, n); else m.delete(k); };
function loginBlocked(ip) {
  const e = loginFails.get(ip);
  const n = e && Date.now() - e.t < config.login.ipWindowMinutes * 60_000 ? e.n : 0;
  return n + (loginInflight.get(ip) || 0) >= config.login.maxAttemptsPerIp;
}
function noteLoginFail(ip) {
  const now = Date.now();
  let e = loginFails.get(ip);
  if (!e || now - e.t > config.login.ipWindowMinutes * 60_000) { e = { t: now, n: 0 }; loginFails.set(ip, e); }
  e.n++;
}
setInterval(() => {
  const now = Date.now();
  for (const m of [ipHits, metricHits]) for (const [k, v] of m) if (now - v.t > 60_000) m.delete(k);
  for (const [k, v] of loginFails) if (now - v.t > config.login.ipWindowMinutes * 60_000) loginFails.delete(k);
  for (const [k, v] of pwFails) if (!v.inflight && !(v.lockUntil > now) && now - v.t > config.login.lockMinutes * 60_000) pwFails.delete(k);
}, 60_000).unref();

/* ===================================================================
 * 业务接口
 * =================================================================== */
const parseJsonArr = s => { try { return JSON.parse(s || '[]'); } catch { return []; } };
const keyOut = (k, tags) => {
  const t = tags?.get(k.api_key_id);
  return {
    apiKeyId: k.api_key_id, provider: k.provider || 'aliyun', apiKeyValue: k.api_key_masked, description: k.description, remark: k.remark || '', workspaceId: k.workspace_id, workspaceName: k.workspace_name,
    disabled: k.disabled == null ? null : !!k.disabled, authType: k.auth_type, allowAllModels: k.allow_all_models == null ? null : !!k.allow_all_models,
    accessibleModels: parseJsonArr(k.accessible_models), accessIps: parseJsonArr(k.access_ips), createdBy: k.created_by, gmtCreate: k.gmt_create,
    firstSeen: k.first_seen, lastSeen: k.last_seen, deletedAt: k.deleted_at, updatedAt: k.updated_at,
    costCenter: t?.cost_center || '', owner: t?.owner || '', note: t?.note || '',
  };
};
const wsOut = w => ({
  workspaceId: w.workspace_id, provider: w.provider || 'aliyun', workspaceName: w.name, region: w.region, serviceSite: w.service_site, apiHost: w.api_host, tenantId: w.tenant_id,
  gmtCreate: w.gmt_create, firstSeen: w.first_seen, lastSeen: w.last_seen, deletedAt: w.deleted_at,
});
/** API Key ID：阿里云为数字，腾讯云形如 ak-20260325-xxxxxx */
const KEY_ID_RE = /^([A-Za-z0-9][\w.-]{0,63}|__none__)$/;
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5) + 1;
const lastDayOf = cycle => addDays(addMonths(cycle, 1) + '-01', -1);
/** 严格日期：2026-02-31 这类不存在的日期会被 Date 顺延到下月，必须往返校验 */
const isDate = s => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const t = Date.parse(s + 'T00:00:00Z');
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
};

/** 日期范围查询返回的按日账单行上限（本期 + 对比期） */
const MAX_DATA_LINES = Math.max(10_000, Number(process.env.MAX_DATA_LINES) || 100_000);
/** 前端轮询用的数据版本：与 /api/data 的 ETag 使用同一组输入（不含查询参数），任何影响数据的变化都会改变。dv 为本次请求已读取的 store.dataVersion() */
function dataVersionTag(dv = store.dataVersion()) {
  return sha256([VERSION, dv, todayIn(config.billTz), sync.configured().join(',')].join('|')).slice(0, 16);
}
/** 每个 Key 的最近消费日与近 7/30 天费用：只与数据版本和日期有关，按版本缓存（不随每个统计周期的请求重新扫描全部日账单） */
let activityCache = { k: '', d: null };
function keyActivityCached(dv, today) {
  const k = dv + '|' + today;
  if (activityCache.k !== k) activityCache = { k, d: store.keyActivity(today) };
  return activityCache.d;
}
/**
 * 日期范围包含今天时的对比期：前 len-1 天完整对比，最后一天（与今天对应）按今天的已出账比例折算。
 * 今天的账单延迟数小时入账，直接与完整的对比日比较会让“今天 / 近 7 天”等每天上午显示大幅虚假下降
 */
function prevRangeOf(from, today, len, pFrom, pTo) {
  const fullCur = store.dailyCost(from, addDays(today, -1)), todayCost = store.dailyCost(today, today)[0]?.cost || 0;
  const days = len - 1;
  const base = days > 0 ? fullCur.reduce((s, r) => s + r.cost, 0) / days : store.dailyCost(addDays(today, -7), addDays(today, -1)).reduce((s, r) => s + r.cost, 0) / 7;
  const ratio = base > 0 ? Math.min(1, Math.max(0, todayCost / base)) : 0;
  const agg = store.queryAgg('D', pFrom, days > 0 ? addDays(pTo, -1) : '0000-00-00');
  if (ratio > 0) {
    const part = store.queryAgg('D', pTo, pTo);
    const idx = ['gross', 'pretax', 'after_discount', 'tokens'].map(c => part.cols.indexOf(c));
    for (const r of part.rows) { const x = r.slice(); for (const i of idx) if (x[i] != null) x[i] *= ratio; agg.rows.push(x); }
  }
  const label = [days > 0 ? `${pFrom} ~ ${addDays(pTo, -1)}` : '', ratio > 0 ? `${pTo} × ${Math.round(ratio * 100)}%（按今天已出账比例折算）` : ''].filter(Boolean).join(' + ') || '无可比数据';
  return { prev: agg, label };
}
/** /api/data 只认这些参数：其余参数不影响结果，也不能进入缓存键（否则任意参数都能绕过缓存、强制重新计算） */
function dataQueryKey(url) {
  const q = url.searchParams;
  return q.get('mode') === 'range' ? `range|${q.get('from') || ''}|${q.get('to') || ''}` : `month|${q.get('cycle') || ''}`;
}
/**
 * “较上月同期”的上月部分：上月 1 日 ~ (n-1) 日的完整日，加上上月第 n 日 × 今天的已出账比例。
 * 今天尚未结束且账单延迟数小时入账，直接与上月完整的第 n 日比较会在每月初显示大幅虚假下降（如 1 日上午“下降 90%”）。
 * 已出账比例 = 今天已出账金额 ÷ 本月完整日的日均（1 日用上月日均），限制在 0~1
 */
function prevMtdOf(cycle, pc, today) {
  const pad = n => String(n).padStart(2, '0');
  const n = Number(today.slice(8, 10)), pDays = Number(lastDayOf(pc).slice(8, 10));
  const fullTo = Math.min(n - 1, pDays), dayN = n <= pDays ? `${pc}-${pad(n)}` : null;
  const cur = store.dailyCost(cycle + '-01', today);
  const fullCur = cur.filter(r => r.day < today).reduce((s, r) => s + r.cost, 0), todayCost = cur.find(r => r.day === today)?.cost || 0;
  const base = n > 1 ? fullCur / (n - 1) : store.dailyCost(pc + '-01', lastDayOf(pc)).reduce((s, r) => s + r.cost, 0) / pDays;
  const ratio = dayN ? (base > 0 ? Math.min(1, Math.max(0, todayCost / base)) : 0) : 0;
  const agg = store.queryAgg('D', pc + '-01', fullTo >= 1 ? `${pc}-${pad(fullTo)}` : '0000-00-00'); // 1 日时没有完整日：空结果
  if (dayN && ratio > 0) {
    const part = store.queryAgg('D', dayN, dayN);
    const idx = ['gross', 'pretax', 'after_discount', 'tokens'].map(c => part.cols.indexOf(c));
    for (const r of part.rows) { const x = r.slice(); for (const i of idx) if (x[i] != null) x[i] *= ratio; agg.rows.push(x); }
  }
  const range = fullTo >= 1 ? `${pc}-01 ~ ${pc}-${pad(fullTo)}` : '';
  const label = [range, dayN && ratio > 0 ? `${dayN} × ${Math.round(ratio * 100)}%（按今天已出账比例折算）` : ''].filter(Boolean).join(' + ') || '无可比数据';
  return { prevMtd: agg, label };
}
function getData(url, dv = store.dataVersion()) {
  const today = todayIn(config.billTz);
  const mode = url.searchParams.get('mode') === 'range' ? 'range' : 'month';
  const tags = new Map(store.listKeyTags().map(t => [t.api_key_id, t]));
  const keys = store.listApiKeys();
  const known = new Set(keys.map(k => k.api_key_id));
  const out = {
    today, tz: config.billTz, dataVersion: dataVersionTag(dv), workspaces: store.listWorkspaces().map(wsOut), apiKeys: keys.map(k => keyOut(k, tags)),
    // 只出现在账单中的 Key（如首次同步前已删除）也可以设置成本中心 / 负责人：单独返回其标签，前端补到账单生成的 Key 上
    extraTags: [...tags.values()].filter(t => !known.has(t.api_key_id)).map(t => ({ apiKeyId: t.api_key_id, costCenter: t.cost_center || '', owner: t.owner || '', note: t.note || '' })),
    keyActivity: keyActivityCached(dv, today), budgets: store.budgets(), providers: sync.configured(),
    // 成本中心列表（顺序与置顶）：归属设置的候选项按此顺序排列
    costCenters: (c => ({ items: c.items, pinned: c.pinned, configured: c.configured }))(store.costCenterConfig()),
  };
  if (mode === 'month') {
    const cycle = url.searchParams.get('cycle') || today.slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(cycle)) throw new HttpError(400, '账期格式应为 YYYY-MM');
    const last = lastDayOf(cycle);
    const isCurrent = cycle === today.slice(0, 7);
    const to = isCurrent ? today : last;
    const pc = addMonths(cycle, -1);
    const c = store.getCycle(cycle);
    out.period = {
      mode, cycle, from: cycle + '-01', to, daysInPeriod: daysBetween(cycle + '-01', last), elapsedDays: Math.max(0, daysBetween(cycle + '-01', to)),
      // 终版以本地账期是否已定稿为准（日期到了但同步未完成 / 失败时不能显示为终版），与周期标签一致
      isCurrent, final: isCycleFinal(cycle, today) && !!c?.final, syncedAt: c?.synced_at || null, prevLabel: pc,
    };
    out.lines = store.queryLines('M', cycle, cycle);
    out.daily = store.queryLines('D', cycle + '-01', last, true);
    out.prev = store.queryAgg('M', pc, pc);
    out.prevDaily = store.queryLines('D', pc + '-01', lastDayOf(pc), true);
    if (isCurrent) { const m = prevMtdOf(cycle, pc, today); out.prevMtd = m.prevMtd; out.period.prevMtdLabel = m.label; }
    out.history = store.queryLines('M', addMonths(cycle, -11), cycle, true);
    out.usage = store.queryUsage(cycle + '-01', last);
  } else {
    const from = url.searchParams.get('from'), to = url.searchParams.get('to');
    if (!isDate(from) || !isDate(to) || from > to) throw new HttpError(400, '日期范围无效');
    const len = daysBetween(from, to);
    if (len > 400) throw new HttpError(400, '日期范围不能超过 400 天');
    const pFrom = addDays(from, -len), pTo = addDays(from, -1);
    // 响应整体在内存中生成（JSON + gzip）：账单行过多时直接提示缩短范围，避免大账号选择长范围时阻塞服务甚至内存耗尽
    const rows = store.countLines('D', from, to) + store.countLines('D', pFrom, pTo);
    if (rows > MAX_DATA_LINES) throw new HttpError(413, `所选日期范围的按日账单过多（本期与对比期共 ${rows.toLocaleString()} 行），请缩短日期范围，或按账期（月）查看`);
    out.period = { mode, from, to, daysInPeriod: len, elapsedDays: Math.max(0, daysBetween(from, to < today ? to : today)), isCurrent: to >= today, prevLabel: `${pFrom} ~ ${pTo}` };
    out.lines = store.queryLines('D', from, to);
    out.daily = null;
    if (to >= today && from <= today) { const m = prevRangeOf(from, today, len, pFrom, pTo); out.prev = m.prev; out.period.prevLabel = m.label; }
    else out.prev = store.queryAgg('D', pFrom, pTo);
    out.prevDaily = store.queryLines('D', pFrom, pTo, true);
    const endCycle = to.slice(0, 7);
    out.history = store.queryLines('M', addMonths(endCycle, -11), endCycle, true);
    out.usage = store.queryUsage(from, to);
  }
  return out;
}

/* 数据范围（全表统计）按数据版本缓存：状态接口每 20 秒被每个标签页轮询一次 */
let rangeCache = { v: '', d: null };
function dataRangeCached(v = store.dataVersion()) {
  if (rangeCache.v !== v) rangeCache = { v, d: store.dataRange() };
  return rangeCache.d;
}
/* 初始设置清单中的 Key 计数（全表统计）同样按数据版本缓存：Key 元数据与成本中心标签都计入数据版本 */
let keyTagCache = { v: '', d: null };
function keyTagCountsCached(v) {
  if (keyTagCache.v !== v) keyTagCache = { v, d: store.keyTagCounts() };
  return keyTagCache.d;
}
/**
 * 初始设置进度（仅管理员）：首页按 README 的部署步骤显示设置清单，完成一步勾选一步。
 * 只读取已有的状态与少量设置项，Key 计数按数据版本缓存；状态接口每 20 秒被每个标签页轮询一次，不能做全表扫描
 */
function setupOut(dv, st, providers) {
  const b = store.budgets(), kt = keyTagCountsCached(dv);
  return {
    providers: PROVIDER_LIST.filter(p => providers[p].configured),
    billsSynced: PROVIDER_LIST.some(p => !!st.providers[p]?.bills?.lastSuccessAt),
    keys: kt.keys, taggedKeys: kt.tagged,
    // 只统计大于 0 的预算（告警与页面都把 0 当作未设置）
    budget: Number(b.monthly) > 0 || Object.values(b.keys || {}).some(v => Number(v) > 0) || Object.values(b.costCenters || {}).some(v => Number(v) > 0),
    channels: alerts.settings().channels.filter(c => c.enabled).length,
    publicUrl: !!config.publicUrl,
  };
}
function statusOut({ admin = false } = {}) {
  const dv = store.dataVersion(); // 每个请求只计算一次
  const providers = Object.fromEntries(PROVIDER_LIST.map(p => [p, { name: PROVIDERS[p], configured: secretState(p) === 'ok', secretState: secretState(p) }]));
  const st = sync.status();
  return {
    version: VERSION, today: todayIn(config.billTz), tz: config.billTz,
    aliyun: providers.aliyun, providers, anyConfigured: anyConfigured(), branding: store.branding(), demo: !!store.getSetting('demo', false),
    // 调用次数数据源：阿里云需启用云监控 Prometheus（演示模式内置模拟数据）
    calls: ((c, demo) => ({ aliyun: !!c || demo, aliyunFails: !!c?.failMetric || demo }))(sync.callsConfig(), !!store.getSetting('demo', false)),
    sync: st, data: dataRangeCached(dv), dataVersion: dataVersionTag(dv),
    ...(admin ? { setup: setupOut(dv, st, providers) } : {}),
  };
}

function adminSettingsOut() {
  let id = '', tid = '', dsk = '', ork = '', ank = '', ock = '';
  try { id = store.getSecret('aliyun.accessKeyId'); } catch { /* undecryptable */ }
  try { tid = store.getSecret('tencent.secretId'); } catch { /* undecryptable */ }
  try { dsk = store.getSecret('deepseek.apiKey'); } catch { /* undecryptable */ }
  try { ork = store.getSecret('openrouter.apiKey'); } catch { /* undecryptable */ }
  try { ank = store.getSecret('anthropic.apiKey'); } catch { /* undecryptable */ }
  try { ock = store.getSecret('openai_compat.apiKey'); } catch { /* undecryptable */ }
  return {
    aliyun: { ...store.aliyunSettings(), accessKeyId: maskId(id), secretState: secretState('aliyun') },
    tencent: { ...store.tencentSettings(), secretId: maskId(tid), secretState: secretState('tencent'), endpointOverride: !!config.tencentEndpoint },
    deepseek: { ...store.deepseekSettings(), apiKey: maskSecretKey(dsk), secretState: secretState('deepseek'), balance: store.getSetting('deepseek.balance', null) },
    openrouter: { ...store.openrouterSettings(), apiKey: maskSecretKey(ork), secretState: secretState('openrouter'), credits: store.getSetting('openrouter.credits', null) },
    anthropic: { ...store.anthropicSettings(), apiKey: maskSecretKey(ank), secretState: secretState('anthropic') },
    openaiCompat: { ...store.openaiCompatSettings(), apiKey: maskSecretKey(ock), secretState: secretState('openai_compat') },
    aliyunCalls: aliyunCallsOut(),
    sync: store.syncSettings(),
    alerts: alerts.out(),
    branding: store.branding(),
    backup: { keep: config.backupKeep, hour: config.backupHour, list: listBackups() },
    metrics: { enabled: !!config.metricsToken },
    options: { msRegions: MS_REGIONS, bssSites: Object.keys(BSS_ENDPOINTS), tcRegions: TC_REGIONS, tcSites: Object.keys(TC_SITES) },
    security: {
      masterKeySource: master.source, encryption: 'AES-256-GCM', passwordHash: 'scrypt (N=32768, r=8, p=1)',
      sessionIdleMinutes: config.sessionIdleMinutes, sessionMaxHours: config.sessionMaxHours, trustProxy: ipMode().source !== 'direct', proxyHops: ipMode().hops, ipSource: ipMode().source, ipSourceFrom: ipMode().from,
      cookieSecure: config.cookieSecure, allowCidrs: config.allowCidrs, loginMaxFailures: config.login.maxFailuresPerUser, lockMinutes: config.login.lockMinutes,
      ipDb: ipLocInfo(),
    },
  };
}

/*
 * 敏感操作二次验证：校验当前登录密码，连续错误达到上限后强制退出该用户全部会话并锁定 LOGIN_LOCK_MINUTES 分钟。
 * 校验（scrypt）是异步的：尝试次数必须在校验开始前同步占用（失败数 + 进行中 < 上限），否则并发请求可以一次提交任意多个猜测；
 * 校验通过后还要确认会话仍然有效（并发的错误猜测可能已触发强制退出）。计数在 lockMinutes 内无新失败时自动清零。
 */
const pwFails = new Map(); // userId -> { n: 连续错误次数, t: 最近一次失败时间, inflight: 校验中的请求数, lockUntil }
async function confirmCurrentPassword(ctx, password, action, msg) {
  const id = ctx.user.id, max = config.login.maxFailuresPerUser, win = config.login.lockMinutes * 60_000;
  const now = Date.now();
  let e = pwFails.get(id);
  if (e && !e.inflight && !(e.lockUntil > now) && now - e.t > win) { pwFails.delete(id); e = null; }
  if (e?.lockUntil > now) throw new HttpError(429, '密码错误次数过多，请稍后再试');
  if (!e) { e = { n: 0, t: now, inflight: 0, lockUntil: 0 }; pwFails.set(id, e); }
  if (e.n + e.inflight >= max) throw new HttpError(429, '密码校验请求过于频繁，请稍后再试');
  e.inflight++;
  let u, ok = false;
  try {
    u = store.userById(id);
    ok = !!u && !u.disabled && (await verifyPassword(String(password || ''), u.pass_hash));
  } finally { e.inflight--; }
  if (ok) {
    if (!store.sessionExists(ctx.session.id_hash)) throw new HttpError(401, '会话已失效，请重新登录', 'Unauthorized');
    if (!e.n && !e.inflight && pwFails.get(id) === e) pwFails.delete(id);
    return u;
  }
  e.n++; e.t = Date.now();
  if (e.n >= max) {
    e.lockUntil = e.t + win;
    store.deleteUserSessions(id);
    store.audit(ctx.user.username, ctx.ip, action + '.lock', `当前密码连续错误 ${e.n} 次，已强制退出全部会话`);
    throw new HttpError(401, '密码错误次数过多，已强制退出登录', 'Unauthorized');
  }
  store.audit(ctx.user.username, ctx.ip, action + '.fail', `当前密码错误（${e.n}/${max}）`);
  throw new HttpError(403, `${msg}（还可尝试 ${max - e.n} 次）`);
}

const AK_ID_RE = /^[A-Za-z0-9]{12,64}$/;
const AK_SECRET_RE = /^[A-Za-z0-9]{16,64}$/;
const TC_ID_RE = /^[A-Za-z0-9]{16,128}$/;
const TC_KEY_RE = /^[A-Za-z0-9]{16,128}$/;
const int = (v, min, max, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
const pick = (o, ks) => Object.fromEntries(ks.filter(k => o && o[k] !== undefined).map(k => [k, o[k]]));
function callsSecretSet() {
  try { return !!(store.getSecret('aliyunCalls.token') || store.getSecret('aliyunCalls.password')); } catch { return true; }
}
/**
 * 发现 / 预览用的 Prometheus 客户端：使用页面上填写的地址与认证；未填写 Token 时，只有地址与已保存地址一致才使用已保存的 Token，
 * 避免把已保存的 Token 发往新填写的地址
 */
function callsClientFrom(b) {
  const cur = store.aliyunCallsSettings();
  let cfg;
  try { cfg = validateCalls({ ...cur, ...pick(b, Object.keys(DEFAULT_CALLS)), enabled: false }); } catch (e) { throw new HttpError(400, e.message); }
  if (!cfg.url) throw new HttpError(400, '请填写 Prometheus HTTP API 地址');
  const token = typeof b.token === 'string' ? b.token.trim() : '', password = typeof b.password === 'string' ? b.password : '';
  let auth = { token, password };
  if (!token && !password && cfg.authType !== 'none') {
    if (cfg.url !== cur.url || cfg.authType !== cur.authType) throw new HttpError(400, '地址或认证方式与已保存的不同，请重新填写 Token / 密码');
    try { auth = { token: store.getSecret('aliyunCalls.token'), password: store.getSecret('aliyunCalls.password') }; } catch { throw new HttpError(400, '已保存的认证信息无法解密，请重新填写'); }
  }
  return { cfg, client: new PromClient({ url: cfg.url, authType: cfg.authType, username: cfg.username, ...auth, allowLoopback: config.promAllowLoopback }) };
}
function aliyunCallsOut() {
  const c = store.aliyunCallsSettings();
  return { ...c, secretSet: callsSecretSet(), last: store.getSetting('aliyunCalls.last', null), authTypes: PROM_AUTH, query: c.metric && c.keyLabel ? buildQuery(c) : '' };
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
/**
 * 保存系统设置（可同时包含多个分区）。分三步：①校验全部分区（不写库）②需要时校验当前登录密码 ③统一落库并记一条审计。
 * 任何分区校验失败都不会留下部分已保存的设置
 */
async function putSettings(body, ctx) {
  const changed = [], applies = [], confirms = [];
  const diff = (prefix, cur, next) => { for (const k of Object.keys(next)) if (next[k] !== cur[k]) changed.push(`${prefix}.${k}`); };
  const clearDemoIfNeeded = () => {
    if (!store.getSetting('demo', false)) return;
    clearDemo(store); sync.resetSchedule(); store.audit(ctx.user.username, ctx.ip, 'demo.clear', null);
  };
  for (const k of ['aliyun', 'tencent', 'deepseek', 'openrouter', 'anthropic', 'openaiCompat', 'aliyunCalls', 'branding', 'sync']) if (body[k] != null && !obj(body[k])) throw new HttpError(400, `设置分区 ${k} 格式不正确`);

  if (body.aliyun) {
    const a = body.aliyun;
    const cur = store.aliyunSettings();
    const next = {
      msRegion: MS_REGIONS.includes(a.msRegion) ? a.msRegion : cur.msRegion,
      bssSite: Object.hasOwn(BSS_ENDPOINTS, a.bssSite) ? a.bssSite : cur.bssSite,
      productCode: typeof a.productCode === 'string' ? a.productCode.replace(/[^A-Za-z0-9_,\-]/g, '').slice(0, 100) : cur.productCode,
    };
    const id = typeof a.accessKeyId === 'string' ? a.accessKeyId.trim() : '';
    const secret = typeof a.accessKeySecret === 'string' ? a.accessKeySecret.trim() : '';
    if (id || secret) {
      if (id && !AK_ID_RE.test(id)) throw new HttpError(400, 'AccessKey ID 格式不正确');
      if (secret && !AK_SECRET_RE.test(secret)) throw new HttpError(400, 'AccessKey Secret 格式不正确');
      if (id && !secret) throw new HttpError(400, '更换 AccessKey ID 时必须同时填写 AccessKey Secret');
      if (!id && secret && secretState() !== 'ok') throw new HttpError(400, '请同时填写 AccessKey ID');
      // 敏感操作二次验证：更换 AccessKey 须输入当前登录密码
      if (!a.confirmPassword) throw new HttpError(400, '更换 AccessKey 需要输入当前登录密码确认');
      confirms.push([a.confirmPassword, 'aliyun.ak.update']);
    }
    applies.push(() => {
      store.setSetting('aliyun', next);
      diff('aliyun', cur, next);
      if (id || secret) {
        clearDemoIfNeeded();
        if (id) store.setSecret('aliyun.accessKeyId', id);
        store.setSecret('aliyun.accessKeySecret', secret);
        changed.push('aliyun.accessKey');
        store.audit(ctx.user.username, ctx.ip, 'aliyun.ak.update', { accessKeyId: maskId(id || store.getSecret('aliyun.accessKeyId')) });
      }
      // 换了密钥或地域/站点：运行中的同步用的是旧配置，排队在其结束后用新配置重新同步（元数据 + 账单）
      if ((id || secret || next.msRegion !== cur.msRegion || next.bssSite !== cur.bssSite) && secretState('aliyun') === 'ok') sync.credentialsChanged('aliyun');
    });
  }
  if (body.tencent) {
    const t = body.tencent;
    const cur = store.tencentSettings();
    const next = {
      region: TC_REGIONS.includes(t.region) ? t.region : cur.region,
      site: Object.hasOwn(TC_SITES, t.site) ? t.site : cur.site,
      businessCode: typeof t.businessCode === 'string' ? t.businessCode.replace(/[^A-Za-z0-9_,\-]/g, '').slice(0, 100) : cur.businessCode,
      estimate: t.estimate == null ? cur.estimate : !!t.estimate,
    };
    const id = typeof t.secretId === 'string' ? t.secretId.trim() : '';
    const key = typeof t.secretKey === 'string' ? t.secretKey.trim() : '';
    if (id || key) {
      if (id && !TC_ID_RE.test(id)) throw new HttpError(400, 'SecretId 格式不正确');
      if (key && !TC_KEY_RE.test(key)) throw new HttpError(400, 'SecretKey 格式不正确');
      if (id && !key) throw new HttpError(400, '更换 SecretId 时必须同时填写 SecretKey');
      if (!id && key && secretState('tencent') !== 'ok') throw new HttpError(400, '请同时填写 SecretId');
      if (!t.confirmPassword) throw new HttpError(400, '更换腾讯云 API 密钥需要输入当前登录密码确认');
      confirms.push([t.confirmPassword, 'tencent.key.update']);
    }
    applies.push(() => {
      store.setSetting('tencent', next);
      diff('tencent', cur, next);
      if (id || key) {
        clearDemoIfNeeded();
        if (id) store.setSecret('tencent.secretId', id);
        store.setSecret('tencent.secretKey', key);
        changed.push('tencent.secretKey');
        store.audit(ctx.user.username, ctx.ip, 'tencent.key.update', { secretId: maskId(id || store.getSecret('tencent.secretId')) });
      }
      if ((id || key || next.region !== cur.region || next.site !== cur.site) && secretState('tencent') === 'ok') sync.credentialsChanged('tencent');
    });
  }
  const cleanBaseUrl = (raw, fallback) => {
    const u = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
    if (!u) return fallback;
    if (!/^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/i.test(u) || u.length > 300) throw new HttpError(400, 'API Base URL 格式不正确（应为 http(s)://host[/path]）');
    return u;
  };
  const cleanRate = (v, fallback) => { const n = Number(v); return Number.isFinite(n) && n > 0 && n <= 100 ? +n.toFixed(4) : fallback; };
  if (body.deepseek) {
    const d = body.deepseek, cur = store.deepseekSettings();
    const next = { baseUrl: cleanBaseUrl(d.baseUrl, cur.baseUrl), usdRate: cleanRate(d.usdRate, cur.usdRate) };
    const apiKey = typeof d.apiKey === 'string' ? d.apiKey.trim() : '';
    if (apiKey.length > 512 || /[\r\n]/.test(apiKey)) throw new HttpError(400, 'DeepSeek API Key 格式不正确');
    if (apiKey || d.clearKey) {
      if (!d.confirmPassword) throw new HttpError(400, '修改 DeepSeek API Key 需要输入当前登录密码确认');
      confirms.push([d.confirmPassword, 'deepseek.key.update']);
    }
    applies.push(() => {
      store.setSetting('deepseek', next); diff('deepseek', cur, next);
      if (d.clearKey) { store.setSecret('deepseek.apiKey', ''); changed.push('deepseek.apiKey.cleared'); store.audit(ctx.user.username, ctx.ip, 'deepseek.key.update', { cleared: true }); }
      else if (apiKey) { clearDemoIfNeeded(); store.setSecret('deepseek.apiKey', apiKey); changed.push('deepseek.apiKey'); store.audit(ctx.user.username, ctx.ip, 'deepseek.key.update', { apiKey: maskSecretKey(apiKey) }); }
      if ((apiKey || next.baseUrl !== cur.baseUrl) && secretState('deepseek') === 'ok') sync.credentialsChanged('deepseek');
    });
  }
  if (body.openrouter) {
    const o = body.openrouter, cur = store.openrouterSettings();
    const next = { baseUrl: cleanBaseUrl(o.baseUrl, cur.baseUrl), usdRate: cleanRate(o.usdRate, cur.usdRate) };
    const apiKey = typeof o.apiKey === 'string' ? o.apiKey.trim() : '';
    if (apiKey.length > 512 || /[\r\n]/.test(apiKey)) throw new HttpError(400, 'OpenRouter API Key 格式不正确');
    if (apiKey || o.clearKey) {
      if (!o.confirmPassword) throw new HttpError(400, '修改 OpenRouter API Key 需要输入当前登录密码确认');
      confirms.push([o.confirmPassword, 'openrouter.key.update']);
    }
    applies.push(() => {
      store.setSetting('openrouter', next); diff('openrouter', cur, next);
      if (o.clearKey) { store.setSecret('openrouter.apiKey', ''); changed.push('openrouter.apiKey.cleared'); store.audit(ctx.user.username, ctx.ip, 'openrouter.key.update', { cleared: true }); }
      else if (apiKey) { clearDemoIfNeeded(); store.setSecret('openrouter.apiKey', apiKey); changed.push('openrouter.apiKey'); store.audit(ctx.user.username, ctx.ip, 'openrouter.key.update', { apiKey: maskSecretKey(apiKey) }); }
      if ((apiKey || next.baseUrl !== cur.baseUrl) && secretState('openrouter') === 'ok') sync.credentialsChanged('openrouter');
    });
  }
  if (body.anthropic) {
    const an = body.anthropic, cur = store.anthropicSettings();
    const ver = typeof an.version === 'string' && /^[0-9-]{4,20}$/.test(an.version.trim()) ? an.version.trim() : cur.version;
    const next = { baseUrl: cleanBaseUrl(an.baseUrl, cur.baseUrl), version: ver, usdRate: cleanRate(an.usdRate, cur.usdRate) };
    const apiKey = typeof an.apiKey === 'string' ? an.apiKey.trim() : '';
    if (apiKey.length > 512 || /[\r\n]/.test(apiKey)) throw new HttpError(400, 'Anthropic API Key 格式不正确');
    if (apiKey || an.clearKey) {
      if (!an.confirmPassword) throw new HttpError(400, '修改 Anthropic API Key 需要输入当前登录密码确认');
      confirms.push([an.confirmPassword, 'anthropic.key.update']);
    }
    applies.push(() => {
      store.setSetting('anthropic', next); diff('anthropic', cur, next);
      if (an.clearKey) { store.setSecret('anthropic.apiKey', ''); changed.push('anthropic.apiKey.cleared'); store.audit(ctx.user.username, ctx.ip, 'anthropic.key.update', { cleared: true }); }
      else if (apiKey) { clearDemoIfNeeded(); store.setSecret('anthropic.apiKey', apiKey); changed.push('anthropic.apiKey'); store.audit(ctx.user.username, ctx.ip, 'anthropic.key.update', { apiKey: maskSecretKey(apiKey) }); }
      if ((apiKey || next.baseUrl !== cur.baseUrl || next.version !== cur.version) && secretState('anthropic') === 'ok') sync.credentialsChanged('anthropic');
    });
  }
  if (body.openaiCompat) {
    const g = body.openaiCompat, cur = store.openaiCompatSettings();
    const name = typeof g.name === 'string' ? cut(g.name.replace(/[<>"'`\\\u0000-\u001f]/g, '').trim(), 32) || cur.name : cur.name;
    const next = {
      name,
      protocol: g.protocol === 'anthropic' ? 'anthropic' : 'openai',
      baseUrl: g.baseUrl === '' ? '' : cleanBaseUrl(g.baseUrl, cur.baseUrl),
      currency: g.currency === 'USD' ? 'USD' : 'CNY',
      usdRate: cleanRate(g.usdRate, cur.usdRate),
    };
    const apiKey = typeof g.apiKey === 'string' ? g.apiKey.trim() : '';
    if (apiKey.length > 512 || /[\r\n]/.test(apiKey)) throw new HttpError(400, '代理网关 API Key 格式不正确');
    if (apiKey || g.clearKey) {
      if (!g.confirmPassword) throw new HttpError(400, '修改通用代理网关 API Key 需要输入当前登录密码确认');
      confirms.push([g.confirmPassword, 'openai_compat.key.update']);
    }
    applies.push(() => {
      store.setSetting('openaiCompat', next); diff('openaiCompat', cur, next);
      if (g.clearKey) { store.setSecret('openai_compat.apiKey', ''); changed.push('openaiCompat.apiKey.cleared'); store.audit(ctx.user.username, ctx.ip, 'openai_compat.key.update', { cleared: true }); }
      else if (apiKey) { clearDemoIfNeeded(); store.setSecret('openai_compat.apiKey', apiKey); changed.push('openaiCompat.apiKey'); store.audit(ctx.user.username, ctx.ip, 'openai_compat.key.update', { apiKey: maskSecretKey(apiKey), baseUrl: next.baseUrl }); }
      if ((apiKey || next.baseUrl !== cur.baseUrl) && secretState('openai_compat') === 'ok' && next.baseUrl) sync.credentialsChanged('openai_compat');
    });
  }
  if (body.aliyunCalls) {
    const c = body.aliyunCalls, cur = store.aliyunCallsSettings();
    let next;
    try { next = validateCalls({ ...cur, ...pick(c, Object.keys(DEFAULT_CALLS)) }); } catch (e) { throw new HttpError(400, e.message); }
    const token = typeof c.token === 'string' ? c.token.trim() : '';
    const password = typeof c.password === 'string' ? c.password : '';
    if (token.length > 4096 || /[\r\n]/.test(token)) throw new HttpError(400, 'Token 格式不正确');
    if (password.length > 512 || /[\r\n]/.test(password)) throw new HttpError(400, '密码格式不正确');
    // 更换认证信息或地址都属于敏感操作：地址变化后原 Token 会发往新地址，因此同样需要二次验证
    const secretChange = token || password || c.clearToken || (next.url !== cur.url && cur.url && callsSecretSet());
    if (secretChange) {
      if (!c.confirmPassword) throw new HttpError(400, '修改 Prometheus 地址或认证信息需要输入当前登录密码确认');
      confirms.push([c.confirmPassword, 'aliyun.calls.secret']);
    }
    applies.push(() => {
      // 只改地址（如同一实例的公网地址换成 VPC 地址）不是口径变化：不清空已保存的调用次数（Prometheus 保留期外的日期无法再读回）
      const mappingChanged = MAPPING_FIELDS.filter(k => k !== 'url').some(k => (next[k] || '') !== (cur[k] || ''));
      store.setSetting('aliyunCalls', next);
      diff('aliyunCalls', cur, next);
      if (c.clearToken) { store.setSecret('aliyunCalls.token', ''); store.setSecret('aliyunCalls.password', ''); changed.push('aliyunCalls.secret'); }
      if (token) { store.setSecret('aliyunCalls.token', token); changed.push('aliyunCalls.token'); }
      if (password) { store.setSecret('aliyunCalls.password', password); changed.push('aliyunCalls.password'); }
      if (secretChange) store.audit(ctx.user.username, ctx.ip, 'aliyun.calls.secret', { url: next.url });
      // 口径变化：清空旧口径数据；运行中的调用次数同步在写入前会比对口径，发现变化即丢弃结果
      if (mappingChanged && (cur.metric || cur.url)) { store.clearUsage('aliyun'); store.setSetting('aliyunCalls.last', null); changed.push('aliyunCalls.cleared'); }
    });
  }
  if (body.branding) {
    const b = body.branding, cur = store.branding();
    const txt = (v, max, d) => (typeof v === 'string' ? cut(v.replace(/[<>"'`\\\u0000-\u001f]/g, '').trim(), max) || d : d);
    const next = { name: txt(b.name, 24, cur.name), subtitle: txt(b.subtitle, 48, ''), accent: ACCENTS.includes(b.accent) ? b.accent : (cur.accent || 'blue') };
    applies.push(() => { store.setSetting('branding', next); diff('branding', cur, next); });
  }
  if (body.sync) {
    const s = body.sync, cur = store.syncSettings();
    const next = {
      metaIntervalMin: int(s.metaIntervalMin, 1, 1440, cur.metaIntervalMin),
      billIntervalMin: int(s.billIntervalMin, 10, 1440, cur.billIntervalMin),
      backfillMonths: int(s.backfillMonths, 1, 18, cur.backfillMonths),
      perWorkspaceKeys: s.perWorkspaceKeys == null ? cur.perWorkspaceKeys : !!s.perWorkspaceKeys,
      concurrency: int(s.concurrency, 1, 6, cur.concurrency),
    };
    applies.push(() => { store.setSetting('sync', next); diff('sync', cur, next); });
  }
  // 同一次保存中多个分区需要确认时，每个分区填写的密码都要校验（不能用一个分区的密码放行另一个分区）
  const verified = new Set();
  for (const [pw, action] of confirms) {
    if (verified.has(pw)) continue;
    await confirmCurrentPassword(ctx, pw, action, '当前登录密码不正确');
    verified.add(pw);
  }
  for (const f of applies) f();
  if (changed.length) store.audit(ctx.user.username, ctx.ip, 'settings.update', { fields: changed });
  return adminSettingsOut();
}

const str = v => (typeof v === 'string' ? v.trim() : '');
/**
 * “用表单中的密钥测试”：使用表单当前选择的地域 / 站点（未选择时用已保存的），值先去掉首尾空白再校验（与保存一致）；
 * 只填写了新 Secret 时与已保存的 ID 组合测试（轮换 Secret 前先验证）
 */
function formCreds(body, idField, keyField, idRe, keyRe, savedName, label) {
  const id = str(body[idField]), key = str(body[keyField]);
  if (!id && !key) return null;
  if (id && !idRe.test(id)) throw new HttpError(400, `${label[0]} 格式不正确`);
  if (key && !keyRe.test(key)) throw new HttpError(400, `${label[1]} 格式不正确`);
  if (!key) throw new HttpError(400, `请同时填写 ${label[1]}`);
  if (id) return { id, key };
  let saved = '';
  try { saved = store.getSecret(savedName); } catch { /* 无法解密 */ }
  if (!saved) throw new HttpError(400, `请同时填写 ${label[0]}`);
  return { id: saved, key };
}
async function testTencent(body) {
  let client;
  const t = store.tencentSettings();
  const region = TC_REGIONS.includes(body.region) ? body.region : t.region, site = Object.hasOwn(TC_SITES, body.site) ? body.site : t.site;
  const cred = formCreds(body, 'secretId', 'secretKey', TC_ID_RE, TC_KEY_RE, 'tencent.secretId', ['SecretId', 'SecretKey']);
  if (cred) client = new TencentClient({ secretId: cred.id, secretKey: cred.key, region, site, endpoint: config.tencentEndpoint });
  else if (region !== t.region || site !== t.site) {
    const c = sync.credentials('tencent');
    if (!c) throw new HttpError(400, '尚未配置腾讯云 API 密钥，请在表单中填写后测试');
    client = new TencentClient({ secretId: c.id, secretKey: c.secret, region, site, endpoint: config.tencentEndpoint });
  } else {
    try { client = sync.client('tencent'); } catch (e) { throw new HttpError(400, e.message); }
  }
  const today = todayIn(config.billTz), cycle = today.slice(0, 7);
  const tests = [
    ['TokenHub · API Key 列表（DescribeApiKeyList）', async () => { const r = await client.call('tokenhub', 'DescribeApiKeyList', { Platform: 'maas', Limit: 1 }); return `${r.TotalCount ?? 0} 个 API Key`; }],
    ['TokenHub · 推理服务（DescribeModelEndpointList）', async () => { const r = await client.call('tokenhub', 'DescribeModelEndpointList', { Limit: 1 }); return `${r.TotalCount ?? 0} 个模型接入点`; }],
    ['TokenHub · 用量排行（DescribeUsageRankList）', async () => { const r = await client.call('tokenhub', 'DescribeUsageRankList', { Dimension: 'apikey', StartTime: `${addDays(today, -6)}T00:00:00+08:00`, EndTime: `${addDays(today, 1)}T00:00:00+08:00`, ShowAll: true }); return `近 7 天 ${r.Total ?? 0} 个 Key 有用量，合计 ${Number(r.TotalStats?.TotalToken || 0).toLocaleString()} Token`; }],
    ['计费 · 产品费用分布（DescribeBillSummaryByProduct）', async () => {
      const r = await client.call('billing', 'DescribeBillSummaryByProduct', { BeginTime: cycle, EndTime: cycle });
      const hit = (r.SummaryOverview || []).filter(x => /tokenhub|大模型|混元|hunyuan/i.test(`${x.BusinessCodeName} ${x.BusinessCode}`));
      return hit.length ? `本月大模型产品：${hit.map(x => `${x.BusinessCodeName}（${x.BusinessCode}）¥${Number(x.RealTotalCost || 0).toFixed(2)}`).join('；')}` : '可访问（本月暂无 TokenHub 账单）';
    }],
    ['计费 · 账单明细（DescribeBillDetail）', async () => { const r = await client.call('billing', 'DescribeBillDetail', { Month: cycle, Offset: 0, Limit: 1 }); return `可访问（本月明细 ${(r.DetailSet || []).length ? '有数据' : '暂无'}）`; }],
  ];
  const out = [];
  for (const [name, fn] of tests) {
    try { out.push({ name, ok: true, detail: await fn() }); }
    catch (e) { out.push({ name, ok: false, error: `${e.code || ''} ${e.aliMessage || e.message}`.trim(), hint: explainTencentError(e), requestId: e.requestId || '' }); }
  }
  return out;
}

async function testDeepSeek(body) {
  const cur = store.deepseekSettings();
  const apiKey = str(body.apiKey) || sync.credentials('deepseek')?.apiKey || '';
  if (!apiKey) throw new HttpError(400, '请先填写 DeepSeek API Key');
  const baseUrl = str(body.baseUrl) || cur.baseUrl;
  const client = new DeepSeekClient({ apiKey, baseUrl, usdRate: Number(body.usdRate) || cur.usdRate });
  const tests = [
    ['DeepSeek · 账户余额（GET /user/balance）', async () => {
      const r = await client.getBalance();
      const infos = (r.balance_infos || []).map(b => `${b.currency} ${b.total_balance}（赠金 ${b.granted_balance} / 充值 ${b.topped_up_balance}）`).join('；');
      return `${r.is_available === false ? '余额不足' : '可用'}${infos ? ' · ' + infos : ''}`;
    }],
    ['DeepSeek · 可用模型（GET /models）', async () => {
      const ms = await client.listModels();
      return `${ms.length} 个模型（${ms.slice(0, 4).map(m => m.id).join('、')}）`;
    }],
  ];
  const out = [];
  for (const [name, fn] of tests) {
    try { out.push({ name, ok: true, detail: await fn() }); }
    catch (e) { out.push({ name, ok: false, error: `${e.code || ''} ${e.aliMessage || e.message}`.trim(), hint: explainProviderError('DeepSeek', e) }); }
  }
  return out;
}

async function testOpenRouter(body) {
  const cur = store.openrouterSettings();
  const apiKey = str(body.apiKey) || sync.credentials('openrouter')?.apiKey || '';
  if (!apiKey) throw new HttpError(400, '请先填写 OpenRouter API Key');
  const baseUrl = str(body.baseUrl) || cur.baseUrl;
  const client = new OpenRouterClient({ apiKey, baseUrl, usdRate: Number(body.usdRate) || cur.usdRate });
  const tests = [
    ['OpenRouter · 账户额度（GET /credits）', async () => {
      const c = await client.getCredits();
      return `总额度 $${Number(c.total_credits || 0).toFixed(2)} · 已使用 $${Number(c.total_usage || 0).toFixed(4)}`;
    }],
    ['OpenRouter · 密钥管理（GET /keys · Provisioning Key）', async () => {
      try {
        const ks = await client.listKeys();
        return `Provisioning Key 权限正常，共 ${ks.length} 个 API Key`;
      } catch {
        const k = await client.getCurrentKey();
        return `普通 API Key（${k.label || '已认证'}），今日已用 $${Number(k.usage_daily || 0).toFixed(4)}（改用 Provisioning Key 可拉取全部 Key 与模型明细）`;
      }
    }],
    ['OpenRouter · 模型目录（GET /models）', async () => {
      const ms = await client.listModels();
      return `共 ${ms.length} 个在线模型`;
    }],
  ];
  const out = [];
  for (const [name, fn] of tests) {
    try { out.push({ name, ok: true, detail: await fn() }); }
    catch (e) { out.push({ name, ok: false, error: `${e.code || ''} ${e.aliMessage || e.message}`.trim(), hint: explainProviderError('OpenRouter', e) }); }
  }
  return out;
}

async function testAnthropic(body) {
  const cur = store.anthropicSettings();
  const apiKey = str(body.apiKey) || sync.credentials('anthropic')?.apiKey || '';
  if (!apiKey) throw new HttpError(400, '请先填写 Anthropic API Key');
  const baseUrl = str(body.baseUrl) || cur.baseUrl;
  const version = str(body.version) || cur.version;
  const client = new AnthropicClient({ apiKey, baseUrl, version, usdRate: Number(body.usdRate) || cur.usdRate });
  const tests = [
    ['Anthropic · 组织管理（Admin API /organizations/api_keys）', async () => {
      try {
        const [wss, ks] = await Promise.all([client.listWorkspaces(), client.listApiKeys()]);
        return `Admin Key 权限正常：${wss.length} 个工作空间 · ${ks.length} 个 API Key（支持同步精确用量与账单报告）`;
      } catch (e) {
        if (/401|403|permission|admin/i.test(`${e.code} ${e.aliMessage} ${e.message}`)) {
          return '当前为普通 API Key 或第三方 Anthropic 协议代理（如需同步官方组织用量与账单，请使用 sk-ant-admin...）';
        }
        throw e;
      }
    }],
    ['Anthropic · 可用模型（GET /v1/models · x-api-key）', async () => {
      const ms = await client.listModels();
      return `连接成功，共 ${ms.length} 个模型${ms.length ? '（' + ms.slice(0, 4).map(m => m.id).join('、') + '）' : ''}`;
    }],
  ];
  const out = [];
  for (const [name, fn] of tests) {
    try { out.push({ name, ok: true, detail: await fn() }); }
    catch (e) { out.push({ name, ok: false, error: `${e.code || ''} ${e.aliMessage || e.message}`.trim(), hint: explainProviderError('Anthropic', e) }); }
  }
  return out;
}

async function testOpenAICompat(body) {
  const cur = store.openaiCompatSettings();
  const apiKey = str(body.apiKey) || sync.credentials('openai_compat')?.apiKey || '';
  const baseUrl = str(body.baseUrl) || cur.baseUrl;
  if (!baseUrl) throw new HttpError(400, '请先填写代理网关 Base URL');
  if (!apiKey) throw new HttpError(400, '请先填写代理网关 API Key');
  const protocol = body.protocol === 'anthropic' ? 'anthropic' : (body.protocol === 'openai' ? 'openai' : cur.protocol);
  const client = new OpenAICompatClient({ apiKey, baseUrl, name: str(body.name) || cur.name, protocol, currency: body.currency || cur.currency, usdRate: Number(body.usdRate) || cur.usdRate });
  const today = todayIn(config.billTz);
  const protoTag = protocol === 'anthropic' ? 'Anthropic 协议' : 'OpenAI 协议';
  const tests = [
    [`${client.name} · 模型列表（${protoTag} GET /v1/models）`, async () => {
      const ms = await client.listModels();
      return `连接成功，发现 ${ms.length} 个模型${ms.length ? '（' + ms.slice(0, 4).map(m => m.id).join('、') + '）' : ''}`;
    }],
    [`${client.name} · 账单 / 余额探测`, async () => {
      try {
        const u = await client.getUsage(today.slice(0, 7) + '-01', addDays(today, 1));
        return `支持标准账单接口，本月累计用量 ${(Number(u.total_usage || 0) / 100).toFixed(2)} ${client.currency}`;
      } catch {
        const b = await client.getUserBalance();
        const infos = (b.balance_infos || []).map(x => `${x.currency} ${x.total_balance}`).join('；');
        return `支持余额接口：${infos || '已返回余额数据'}`;
      }
    }],
  ];
  const out = [];
  for (const [name, fn] of tests) {
    try { out.push({ name, ok: true, detail: await fn() }); }
    catch (e) { out.push({ name, ok: false, error: `${e.code || ''} ${e.aliMessage || e.message}`.trim(), hint: explainProviderError(client.name, e) }); }
  }
  return out;
}

async function testConnection(body) {
  if (body.provider === 'tencent') return testTencent(body);
  if (body.provider === 'deepseek') return testDeepSeek(body);
  if (body.provider === 'openrouter') return testOpenRouter(body);
  if (body.provider === 'anthropic') return testAnthropic(body);
  if (body.provider === 'openai_compat') return testOpenAICompat(body);
  let client;
  const a = store.aliyunSettings();
  const msRegion = MS_REGIONS.includes(body.msRegion) ? body.msRegion : a.msRegion, bssSite = Object.hasOwn(BSS_ENDPOINTS, body.bssSite) ? body.bssSite : a.bssSite;
  const cred = formCreds(body, 'accessKeyId', 'accessKeySecret', AK_ID_RE, AK_SECRET_RE, 'aliyun.accessKeyId', ['AccessKey ID', 'AccessKey Secret']);
  if (cred) client = new AliyunClient({ accessKeyId: cred.id, accessKeySecret: cred.key, msRegion, bssSite });
  else if (msRegion !== a.msRegion || bssSite !== a.bssSite) {
    const c = sync.credentials('aliyun');
    if (!c) throw new HttpError(400, '尚未配置阿里云 AccessKey，请在表单中填写后测试');
    client = new AliyunClient({ accessKeyId: c.id, accessKeySecret: c.secret, msRegion, bssSite });
  } else {
    try { client = sync.client('aliyun'); } catch (e) { throw new HttpError(400, e.message); }
  }
  const cycle = todayIn(config.billTz).slice(0, 7);
  const tests = [
    ['百炼 · 业务空间列表（ListWorkspaces）', async () => { const r = await client.call('modelstudio', 'ListWorkspaces', { maxResults: 10 }); return `${r.totalCount ?? (r.workspaces || []).length} 个业务空间`; }],
    ['百炼 · API Key 列表（ListApiKeys）', async () => { const r = await client.call('modelstudio', 'ListApiKeys', { maxResults: 10 }); return `${r.totalCount ?? (r.apiKeys || []).length} 个 API Key`; }],
    ['百炼 · 账单汇总（GetBillingOverview）', async () => { const r = await client.call('modelstudio', 'GetBillingOverview', { billMonth: cycle, groupBy: [{ code: 'MAAS_TYPE' }], locale: 'zh-CN' }); return `本月合计 ${Number(r.data?.totalAmount || 0).toFixed(2)} 元`; }],
    ['费用中心 · 账单总览（QueryBillOverview）', async () => {
      const r = await client.call('bss', 'QueryBillOverview', { BillingCycle: cycle });
      const items = Array.isArray(r.Data?.Items) ? r.Data.Items : (r.Data?.Items?.Item || []);
      const hit = items.filter(it => /百炼/.test(it.ProductName || '') || /^sfm/i.test(it.ProductCode || ''));
      return hit.length ? `百炼产品代码：${[...new Set(hit.map(x => x.ProductCode))].join(', ')}` : '本月暂无百炼账单';
    }],
    ['费用中心 · 实例账单（DescribeInstanceBill）', async () => { const r = await client.call('bss', 'DescribeInstanceBill', { BillingCycle: cycle, Granularity: 'MONTHLY', MaxResults: 1, IsBillingItem: true }); return `可访问（本月账单 ${r.Data?.TotalCount ?? 0} 条）`; }],
  ];
  const out = [];
  for (const [name, fn] of tests) {
    try { out.push({ name, ok: true, detail: await fn() }); }
    catch (e) { out.push({ name, ok: false, error: `${e.code || ''} ${e.aliMessage || e.message}`.trim(), hint: explainAliyunError(e), requestId: e.requestId || '' }); }
  }
  return out;
}

const USER_RE = /^[A-Za-z0-9_.@-]{3,32}$/;

/* ===================================================================
 * 演示账号（公开演示站点）：DEMO_DATA=true 且设置了 DEMO_USERNAME / DEMO_PASSWORD 时，启动时创建（或重置为）只读用户，
 * 登录页公开显示其用户名与密码，访客无需联系管理员即可体验。
 *  - 只在演示数据有效时可用：配置真实访问密钥、演示数据被清除后，登录页不再显示，该账号也不能再登录（密码已公开）
 *  - 不能修改密码；不受按账号的连续失败锁定（密码本就公开，锁定只会让其他访客无法登录；按 IP 的频率限制仍然有效）
 *  - 同名账号已是管理员时不启用：不能把管理员密码公开在登录页
 * =================================================================== */
let demoUserId = null;
if (config.demo && (config.demoUser || config.demoPassword)) {
  const err = !USER_RE.test(config.demoUser) ? 'DEMO_USERNAME 需为 3-32 位字母、数字或 _ . @ -' : checkPasswordPolicy(config.demoPassword, config.demoUser);
  const u = err ? null : store.userByName(config.demoUser);
  if (err) log(`演示账号未启用：${err}`);
  else if (u && u.role !== 'viewer') log(`演示账号未启用：已存在同名的管理员账号 ${u.username}（不能把管理员密码公开在登录页）`);
  else {
    const passHash = await hashPassword(config.demoPassword);
    if (u) store.updateUser(u.id, { pass_hash: passHash, disabled: 0, must_change: 0, failed_count: 0, locked_until: null });
    demoUserId = Number(u ? u.id : store.createUser({ username: config.demoUser, passHash, role: 'viewer', mustChange: false }));
    if (!u) store.audit('system', '', 'user.create', { username: config.demoUser, role: 'viewer', demo: true });
    log(`演示账号已启用：${config.demoUser}（只读，登录页显示用户名与密码）`);
  }
}
const isDemoUser = u => demoUserId != null && Number(u?.id) === demoUserId;
/** 演示数据仍然有效（配置真实访问密钥后演示数据会被清除，演示账号随之停用） */
const demoActive = () => demoUserId != null && !!store.getSetting('demo', false);
/** 登录页显示的演示账号：账号仍是未禁用的只读用户、演示数据仍然有效时才返回 */
function demoLogin() {
  if (!demoActive()) return null;
  const u = store.userById(demoUserId);
  return u && !u.disabled && u.role === 'viewer' ? { username: u.username, password: config.demoPassword } : null;
}

let lastActive = null;
const userOut = u => ({
  id: u.id, username: u.username, role: u.role, disabled: !!u.disabled, mustChange: !!u.must_change, locked: !!(u.locked_until && u.locked_until > Date.now()),
  lastActiveAt: lastActive?.get(u.username) || null, lastLoginAt: u.last_login_at, lastLoginIp: u.last_login_ip, lastLoginLoc: ipLoc(u.last_login_ip), pwChangedAt: u.pw_changed_at, createdAt: u.created_at, sessions: u.sessions ?? 0,
});

/* ===================================================================
 * 路由
 * =================================================================== */
const routes = [];
const route = (method, pattern, handler, opts = {}) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler, opts });

route('POST', '/api/login', async (req, res, ctx) => {
  if (loginBlocked(ctx.ip)) return json(req, res, 429, { error: '登录尝试过于频繁，请稍后再试' });
  const { username, password } = await readJson(req, 4096);
  const fail = msg => json(req, res, 401, { error: msg || '用户名或密码错误（连续失败将临时锁定账号）' });
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password || username.length > 64 || password.length > 256) {
    noteLoginFail(ctx.ip);
    return json(req, res, 400, { error: '请输入用户名和密码' });
  }
  // 读取请求体之后（同一同步步骤内）再检查并占用 IP 名额：只在读取前检查时，先发请求头、后发请求体的并发请求都能通过检查
  if (loginBlocked(ctx.ip)) return json(req, res, 429, { error: '登录尝试过于频繁，请稍后再试' });
  const u = store.userByName(username.trim());
  const now = Date.now();
  const max = config.login.maxFailuresPerUser;
  bump(loginInflight, ctx.ip, 1);
  let ok = false;
  try {
    if (!u) {
      await burnPasswordCheck(password); noteLoginFail(ctx.ip);
      // 不记录输入的原文：用户常把密码误填在用户名框中，原文会以明文留在审计日志与备份里
      store.audit(`?${sha256(username.trim().toLowerCase()).slice(0, 8)}`, ctx.ip, 'login.fail', `用户不存在（输入长度 ${username.trim().length}）`);
      return fail();
    }
    // 演示账号：演示数据被清除（已配置真实访问密钥）后停用，公开过的密码不能再登录
    const demo = isDemoUser(u);
    if (demo && !demoActive()) {
      await burnPasswordCheck(password); noteLoginFail(ctx.ip);
      store.audit(u.username, ctx.ip, 'login.fail', '演示账号已停用（演示数据已清除）');
      return json(req, res, 403, { error: '演示账号已停用' });
    }
    // 账号锁定中，或进行中的校验已占满剩余失败次数：不再校验密码（并发猜测不能超过失败上限）
    // failed_count 按上限截断：调低 LOGIN_MAX_FAILURES 后，旧的失败计数不能让账号在没有锁定记录的情况下永远无法登录
    // 演示账号不按账号锁定：密码本就公开，锁定只会让其他访客无法登录（按 IP 的频率限制仍然有效）
    if (!demo && ((u.locked_until && u.locked_until > now) || Math.min(u.failed_count, max - 1) + (userInflight.get(u.id) || 0) >= max)) {
      await burnPasswordCheck(password); noteLoginFail(ctx.ip);
      store.audit(u.username, ctx.ip, 'login.fail', '账号锁定中');
      return fail();
    }
    bump(userInflight, u.id, 1);
    try { ok = await verifyPassword(password, u.pass_hash); } finally { bump(userInflight, u.id, -1); }
    if (!ok) {
      noteLoginFail(ctx.ip);
      const r = demo ? null : store.noteUserLoginFail(u.id, max, config.login.lockMinutes * 60_000);
      store.audit(u.username, ctx.ip, 'login.fail', !r ? '密码错误（演示账号）' : r.locked ? `密码错误，账号锁定 ${config.login.lockMinutes} 分钟` : `密码错误（${r.n}/${max}）`);
      return fail();
    }
  } finally { bump(loginInflight, ctx.ip, -1); }
  // 校验期间账号可能已被并发的错误猜测锁定、被禁用或被删除：以最新状态为准
  const cur = store.userById(u.id);
  if (!cur || cur.disabled || (cur.locked_until && cur.locked_until > Date.now())) {
    noteLoginFail(ctx.ip);
    store.audit(u.username, ctx.ip, 'login.fail', !cur ? '用户不存在' : cur.disabled ? '账号已禁用' : '账号锁定中');
    return fail();
  }
  // 重新登录成功（已证明知道密码）：清除二次验证的失败计数与锁定（被强制退出后用户需要能正常继续操作）
  pwFails.delete(u.id);
  const old = sessionToken(req);
  if (old) store.deleteSession(sha256(old));
  store.updateUser(u.id, { failed_count: 0, locked_until: null, last_login_at: now, last_login_ip: ctx.ip });
  const { token } = store.createSession(u.id, ctx.ip, req.headers['user-agent'], config.sessionMaxHours * 3600_000);
  setSessionCookie(req, res, token, config.sessionMaxHours * 3600);
  store.audit(u.username, ctx.ip, 'login.success', null);
  return json(req, res, 200, { ok: true, mustChange: !!cur.must_change });
}, { public: true });

route('POST', '/api/logout', async (req, res, ctx) => {
  store.deleteSession(ctx.session.id_hash);
  setSessionCookie(req, res, '', 0);
  store.audit(ctx.user.username, ctx.ip, 'logout', null);
  return json(req, res, 200, { ok: true });
}, { allowMustChange: true });

route('GET', '/api/me', async (req, res, ctx) => json(req, res, 200, {
  user: { id: ctx.user.id, username: ctx.user.username, role: ctx.user.role, mustChange: !!ctx.user.mustChange, demo: isDemoUser(ctx.user) },
  csrf: ctx.session.csrf, tz: config.billTz, today: todayIn(config.billTz), sessionIdleMinutes: config.sessionIdleMinutes,
}), { allowMustChange: true });

route('POST', '/api/me/password', async (req, res, ctx) => {
  // 演示账号的密码公开在登录页：任何访客改掉它，其他人就无法登录
  if (isDemoUser(ctx.user)) throw new HttpError(403, '演示账号不能修改密码');
  const { oldPassword, newPassword } = await readJson(req, 4096);
  const u = await confirmCurrentPassword(ctx, oldPassword, 'password.change', '原密码不正确');
  const err = checkPasswordPolicy(newPassword, u.username);
  if (err) throw new HttpError(400, err);
  if (oldPassword === newPassword) throw new HttpError(400, '新密码不能与原密码相同');
  store.updateUser(u.id, { pass_hash: await hashPassword(newPassword), must_change: 0, pw_changed_at: Date.now() });
  store.deleteUserSessions(u.id, ctx.session.id_hash);
  store.audit(u.username, ctx.ip, 'password.change', null);
  return json(req, res, 200, { ok: true });
}, { allowMustChange: true });

route('GET', '/api/status', async (req, res, ctx) => json(req, res, 200, { ...statusOut({ admin: ctx.user.role === 'admin' }), license: licenseOut(), ...(ctx.user.role === 'admin' ? { ipHint: ipHint(req) } : {}) }));

function currentLicense() {
  if (demoActive()) {
    return { edition: 'pro', state: 'demo', reason: '演示模式已开放全部 Pro 能力', limits: PRO_LIMITS, claims: null };
  }
  const saved = store.getSetting('license_token', '') || loadEnvLicense();
  return verifyLicenseToken(saved);
}
function licenseOut() {
  const st = currentLicense();
  const base = hubUrl() || DEFAULT_HUB_URL;
  const isActivated = st.edition !== 'community' && (st.state === 'valid' || st.state === 'grace');
  const rawCust = st.claims?.customer || '';
  const customer = (isActivated || st.claims?.serial || String(rawCust).includes('@')) ? '' : rawCust;
  return {
    edition: st.edition,
    state: st.state,
    reason: st.reason || '',
    serial: st.claims?.serial || '',
    customer,
    expiresAt: st.expiresAt || null,
    perpetual: !!st.perpetual,
    limits: st.limits,
    machineCode: machineCode(config.dataDir),
    buyUrl: isActivated ? '' : `${base}/portal/products/${PRODUCT_CODE}`,
    upgradePath: '/upgrade',
  };
}
route('GET', '/upgrade', async (req, res) => {
  const out = licenseOut();
  return send(req, res, 200, upgradePageHtml({ status: out, buyUrl: out.buyUrl, machineId: out.machineCode }), 'text/html; charset=utf-8');
}, { public: true });
route('GET', '/upgrade.js', async (req, res) => send(req, res, 200, upgradePageJs(), 'application/javascript; charset=utf-8'), { public: true });
route('GET', '/api/admin/license', async (req, res) => json(req, res, 200, licenseOut()), { admin: true });
route('PUT', '/api/admin/license', async (req, res, ctx) => {
  const b = await readJson(req, 64 * 1024);
  const tok = String(b?.license || '').trim();
  const chk = verifyLicenseToken(tok);
  if (chk.state !== 'valid' && chk.state !== 'grace') throw new HttpError(400, chk.reason || 'License 校验失败');
  store.setSetting('license_token', tok);
  store.audit(ctx.user.username, ctx.ip, 'license.install', { edition: chk.edition, serial: chk.claims?.serial || null });
  return json(req, res, 200, licenseOut());
}, { admin: true });
route('POST', '/api/admin/license/activate', async (req, res, ctx) => {
  const b = await readJson(req, 16 * 1024);
  const email = String(b?.email || '').trim(), password = String(b?.password || ''), activationCode = String(b?.activationCode || b?.activation_code || '').trim();
  if (!activationCode) throw new HttpError(400, '请输入 20 位激活码');
  if ((email && !password) || (!email && password)) throw new HttpError(400, '使用账号密码模式时，请同时填写思锐云商城邮箱与密码');
  const mc = machineCode(config.dataDir);
  let resAct;
  try {
    resAct = await activateOnline({ email, password, totp: String(b?.totp || '').trim(), activationCode, machineId: mc });
  } catch (e) {
    throw new HttpError(422, e.message || '在线激活失败');
  }
  const chk = verifyLicenseToken(resAct.license);
  if (chk.state !== 'valid' && chk.state !== 'grace') throw new HttpError(400, chk.reason || '签发的 License 校验失败');
  store.setSetting('license_token', resAct.license);
  store.audit(ctx.user.username, ctx.ip, 'license.activate', { edition: chk.edition, serial: resAct.serial || chk.claims?.serial || null });
  return json(req, res, 200, licenseOut());
}, { admin: true });
route('DELETE', '/api/admin/license', async (req, res, ctx) => {
  store.setSetting('license_token', '');
  store.audit(ctx.user.username, ctx.ip, 'license.remove', null);
  return json(req, res, 200, licenseOut());
}, { admin: true });
/* 分析数据：按“数据版本 + 日期 + 查询参数”生成 ETag，数据未变化时返回 304，避免轮询刷新时重复下载 */
/* 同一 ETag 的响应体（JSON + gzip）缓存在内存中：多个用户 / 标签页、轮询刷新时不再重复查询与压缩（LRU，最多 8 份） */
/* 缓存按总字节数限制（而不只是条数）：长日期范围的响应可能很大，8 份同时留在内存中会超出容器内存 */
const dataCache = new Map();
const CACHE_MAX_BYTES = 96 * 1048576, CACHE_ITEM_MAX = 32 * 1048576;
let cacheBytes = 0;
const dataPending = new Map(); // etag -> 正在生成的响应：同一份数据的并发请求只查询、压缩一次
async function cachedData(etag, url, dv) {
  let c = dataCache.get(etag);
  if (c) { dataCache.delete(etag); dataCache.set(etag, c); return c; }
  let p = dataPending.get(etag);
  if (!p) { p = buildData(etag, url, dv).finally(() => dataPending.delete(etag)); dataPending.set(etag, p); }
  return p;
}
async function buildData(etag, url, dv) {
  const body = Buffer.from(JSON.stringify(getData(url, dv)));
  const gz = body.length > 1024 ? await gzipAsync(body) : null;
  // 大账号的月度数据可达数十 MB（压缩后约 1/7）：缓存中只保留压缩后的内容（浏览器都接受 gzip，不接受的客户端按需解压）。
  // 此前原文 + 压缩合计超过单项上限就不缓存，大账号每次打开页面都要重新查询、序列化、压缩，期间占住事件循环数秒
  const keepBody = !gz || body.length <= 4 * 1048576;
  const c = { body: keepBody ? body : null, gz, size: (keepBody ? body.length : 0) + (gz?.length || 0) };
  if (c.size > CACHE_ITEM_MAX) return { ...c, body }; // 过大的响应不缓存
  dataCache.set(etag, c); cacheBytes += c.size;
  while (dataCache.size > 8 || cacheBytes > CACHE_MAX_BYTES) {
    const k = dataCache.keys().next().value;
    cacheBytes -= dataCache.get(k).size; dataCache.delete(k);
  }
  return c;
}
/** If-None-Match 比较（RFC 9110 弱比较）：支持 W/ 前缀、逗号分隔的多个 ETag 与 * */
function etagMatches(header, etag) {
  if (!header) return false;
  const bare = t => t.trim().replace(/^W\//, '');
  return String(header).split(',').some(t => t.trim() === '*' || bare(t) === bare(etag));
}
route('GET', '/api/data', async (req, res, ctx) => {
  const dv = store.dataVersion();
  const etag = 'W/"' + sha256([dataVersionTag(dv), dataQueryKey(ctx.url)].join('|')).slice(0, 32) + '"';
  const headers = { 'Cache-Control': 'private, no-cache', ETag: etag };
  if (etagMatches(req.headers['if-none-match'], etag)) { res.writeHead(304, headers); return res.end(); }
  const c = await cachedData(etag, ctx.url, dv);
  const gzip = c.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const out = gzip ? c.gz : c.body || await gunzipAsync(c.gz); // 缓存中只有压缩内容（大响应）时按需解压
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': out.length, ...(gzip ? { 'Content-Encoding': 'gzip' } : {}), Vary: 'Accept-Encoding', ...headers });
  return res.end(req.method === 'HEAD' ? undefined : out);
});
/* 变更记录：默认最近 2000 条；带 entity_id 时返回该 Key / 业务空间的全部变更（详情页不能只在最近 2000 条中查找） */
route('GET', '/api/changes', async (req, res, ctx) => {
  const id = ctx.url.searchParams.get('entity_id');
  if (id != null) return json(req, res, 200, { changes: store.changesOf(String(id).slice(0, 128)) });
  return json(req, res, 200, { changes: store.listChanges(2000), total: store.maxChangeId() });
});
/* 品牌信息：登录页使用，无敏感内容 */
// 公开演示站点：演示账号有效时附带其用户名与密码，登录页显示并可一键填入
route('GET', '/api/branding', async (req, res) => { const d = demoLogin(); return json(req, res, 200, { ...store.branding(), ...(d ? { demoLogin: d } : {}) }); }, { public: true });

route('GET', '/api/admin/settings', async (req, res) => json(req, res, 200, adminSettingsOut()), { admin: true });
route('PUT', '/api/admin/settings', async (req, res, ctx) => json(req, res, 200, await putSettings(await readJson(req), ctx)), { admin: true });
route('POST', '/api/admin/test', async (req, res, ctx) => {
  const body = await readJson(req);
  const p = String(body.provider || 'aliyun');
  if (p === 'tencent') store.audit(ctx.user.username, ctx.ip, 'tencent.test', str(body.secretId) ? { secretId: maskId(str(body.secretId)) } : null);
  else if (['deepseek', 'openrouter', 'anthropic', 'openai_compat'].includes(p)) store.audit(ctx.user.username, ctx.ip, `${p}.test`, str(body.apiKey) ? { apiKey: maskSecretKey(str(body.apiKey)) } : null);
  else store.audit(ctx.user.username, ctx.ip, 'aliyun.test', str(body.accessKeyId) ? { accessKeyId: maskId(str(body.accessKeyId)) } : null);
  return json(req, res, 200, { results: await testConnection(body) });
}, { admin: true });
route('POST', '/api/admin/sync', async (req, res, ctx) => {
  const b = await readJson(req);
  const kind = b.kind === 'bills' ? 'bills' : 'meta';
  const conf = sync.configured();
  if (!conf.length) throw new HttpError(400, '请先在“系统管理”中配置阿里云或腾讯云的访问密钥');
  let targets;
  if (PROVIDER_LIST.includes(b.provider)) {
    if (!conf.includes(b.provider)) throw new HttpError(400, `尚未配置${PROVIDERS[b.provider]}访问密钥`);
    targets = [b.provider];
  } else targets = conf;
  const cycles = Array.isArray(b.cycles) ? b.cycles.filter(c => typeof c === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(c)).slice(0, 18) : undefined;
  // 指定账期或强制重新同步时，若同类任务正在运行则排队，在其结束后执行（不能被静默丢弃）
  const runs = targets.map(p => sync.run(kind, `manual:${ctx.user.username}`, { provider: p, cycles, force: !!b.force, queue: !!(cycles?.length || b.force) }));
  store.audit(ctx.user.username, ctx.ip, 'sync.trigger', { kind, providers: targets, cycles, force: !!b.force });
  return json(req, res, 200, { runs, runId: runs[0].runId, alreadyRunning: runs.every(r => r.alreadyRunning), queued: runs.some(r => r.queued) });
}, { admin: true });
/* 阿里云调用次数：发现指标 / 预览 / 立即同步 */
route('POST', '/api/admin/aliyun-calls/discover', async (req, res) => {
  const { client } = callsClientFrom(await readJson(req));
  try { return json(req, res, 200, await discover(client)); } catch (e) { throw new HttpError(502, e.message); }
}, { admin: true });
route('POST', '/api/admin/aliyun-calls/preview', async (req, res) => {
  const b = await readJson(req);
  const { cfg, client } = callsClientFrom(b);
  if (!cfg.metric || !cfg.keyLabel) throw new HttpError(400, '请先选择调用次数指标与 API Key 标签');
  const days = int(b.days, 1, 31, 7), today = todayIn(config.billTz), from = addDays(today, -(days - 1));
  let cells;
  try { cells = await fetchCalls(client, cfg, { from, to: today, tz: config.billTz }); } catch (e) { throw new HttpError(502, e.message); }
  const keys = store.listApiKeys().filter(k => k.provider === 'aliyun');
  const { rows, unmatched } = buildUsageRows(cells, { keys, billTokens: store.billTokenCells('aliyun', from, today) });
  const agg = new Map();
  for (const r of rows) {
    const k = r.api_key_id + '\u0001' + r.model;
    const a = agg.get(k) || { apiKeyId: r.api_key_id, model: r.model, requests: 0, fails: 0, tokens: 0, days: 0 };
    a.requests += r.requests; a.fails += r.fails; a.tokens += r.total_tokens; a.days++;
    agg.set(k, a);
  }
  const names = new Map(keys.map(k => [k.api_key_id, k.description || '']));
  const list = [...agg.values()].map(a => ({ ...a, name: names.get(a.apiKeyId) || '' })).sort((x, y) => y.requests - x.requests);
  const byDay = new Map();
  for (const r of rows) byDay.set(r.day, (byDay.get(r.day) || 0) + r.requests);
  return json(req, res, 200, {
    from, to: today, query: buildQuery(cfg), calls: client.calls,
    total: list.reduce((s, a) => s + a.requests, 0), fails: list.reduce((s, a) => s + a.fails, 0),
    days: [...byDay.entries()].sort().map(([day, requests]) => ({ day, requests })),
    rows: list.slice(0, 200), more: Math.max(0, list.length - 200),
    unmatched: [...unmatched.entries()].sort((a, b2) => b2[1] - a[1]).slice(0, 20).map(([value, requests]) => ({ value: String(value).slice(0, 80), requests })),
    unmatchedTotal: [...unmatched.values()].reduce((s, n) => s + n, 0),
  });
}, { admin: true });
route('POST', '/api/admin/aliyun-calls/sync', async (req, res, ctx) => {
  if (!sync.callsConfig()) throw new HttpError(400, '请先保存并启用调用次数配置');
  store.audit(ctx.user.username, ctx.ip, 'aliyun.calls.sync', null);
  try { return json(req, res, 200, await sync.syncAliyunCalls()); } catch (e) { throw new HttpError(502, e.message); }
}, { admin: true });
/*
 * 预算管理页：已保存的预算 + 上月按 Key 的应付金额，以及上月 / 本月按成本中心的应付金额（按 Key 当前的成本中心标签汇总，
 * 与成本中心预算告警口径一致）；均与页面当前选择的统计周期无关
 */
route('GET', '/api/admin/budgets', async (req, res) => {
  const cycle = todayIn(config.billTz).slice(0, 7), lastCycle = addMonths(cycle, -1);
  const lastMonth = {};
  for (const r of store.monthByKey(lastCycle)) lastMonth[r.id || '__none__'] = (lastMonth[r.id || '__none__'] || 0) + (r.cost || 0);
  // Object.fromEntries 为每个名称定义自有属性：名为 __proto__ 等的成本中心不会改动对象原型
  const ccCost = c => Object.fromEntries([...store.costCenterUsage(c)].map(([cc, v]) => [cc, v.cost]));
  return json(req, res, 200, { budgets: store.budgets(), cycle, lastCycle, lastMonth, ccLastMonth: ccCost(lastCycle), ccThisMonth: ccCost(cycle) });
}, { admin: true });
route('PUT', '/api/admin/budgets', async (req, res, ctx) => {
  const b = await readJson(req, 512 * 1024); // 2000 个 Key 预算 + 500 个成本中心预算（名称最多 40 字，中文 3 字节）
  if (!obj(b) || (b.keys != null && !obj(b.keys)) || (b.costCenters != null && !obj(b.costCenters))) throw new HttpError(400, '预算格式不正确');
  const money = v => (v === '' || v == null ? null : (Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) < 1e10 ? Math.round(Number(v) * 100) / 100 : NaN));
  const monthly = money(b.monthly);
  if (Number.isNaN(monthly)) throw new HttpError(400, '月度总预算金额无效');
  const alertPct = int(b.alertPct, 1, 100, 80);
  const keys = {};
  for (const [id, v] of Object.entries(b.keys || {})) {
    if (!KEY_ID_RE.test(id)) continue;
    const m = money(v);
    if (Number.isNaN(m)) throw new HttpError(400, `API Key ${id} 的预算金额无效`);
    if (m != null) keys[id] = m;
  }
  const lic = currentLicense();
  if (Object.keys(keys).length > lic.limits.maxKeyBudgets) throw new HttpError(402, licenseUpgradeHint(`超过 ${lic.limits.maxKeyBudgets} 条 API Key 预算`));
  if (Object.keys(keys).length > 2000) throw new HttpError(400, '预算条目过多');
  // 成本中心预算：键为成本中心名称（与 Key 标签相同的规范化：去掉首尾空白、最多 40 字）或 NO_CC（未分配成本中心）。
  // 与已有成本中心标签完全相同的名称原样接受：旧版本保存的标签可能以空白或半个表情结尾（在第 40 个字符处截断），
  // 规范化后与标签对不上，预算永远匹配不到费用，或整页预算因该行无法保存
  const tagNames = new Set(store.costCenterTags().values());
  const cc = new Map();
  for (const [raw, v] of Object.entries(b.costCenters || {})) {
    const exact = raw === NO_CC || tagNames.has(raw), name = exact ? raw : ccKey(raw);
    if (!exact && (!name || name.length < String(raw).trim().length)) throw new HttpError(400, `成本中心名称无效（最多 40 个字符）：${cut(String(raw).trim(), 40) || '（空）'}`);
    const m = money(v);
    if (Number.isNaN(m)) throw new HttpError(400, `成本中心「${name === NO_CC ? '未分配成本中心' : name}」的预算金额无效`);
    if (m != null) cc.set(name, m);
  }
  if (cc.size > lic.limits.maxCostCenters) throw new HttpError(402, licenseUpgradeHint(`超过 ${lic.limits.maxCostCenters} 个成本中心预算`));
  if (cc.size > MAX_CC_BUDGETS) throw new HttpError(400, `成本中心预算最多 ${MAX_CC_BUDGETS} 个`);
  // 请求中没有 costCenters 字段（只认识总预算与 Key 预算的旧页面缓存或脚本）时保留已保存的成本中心预算，不能静默清空
  const costCenters = Object.hasOwn(b, 'costCenters') ? Object.fromEntries(cc) : store.budgets().costCenters;
  const next = { monthly, alertPct, keys, costCenters };
  store.setSetting('budgets', next);
  store.audit(ctx.user.username, ctx.ip, 'budgets.update', { monthly, alertPct, keyBudgets: Object.keys(keys).length, ccBudgets: Object.keys(costCenters).length });
  // 不立即推送：新的预算条件由定时检查（每 5 分钟 / 账单同步后）发送，与“保存配置只保存”的规则一致
  return json(req, res, 200, next);
}, { admin: true });

/* 成本中心 / 负责人 / 备注（本地标签，不回写云厂商） */
route('PUT', '/api/admin/key-tags', async (req, res, ctx) => {
  const b = await readJson(req, 2 * 1024 * 1024); // 2000 条 × 成本中心 / 负责人 / 备注（中文 3 字节）
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) throw new HttpError(400, '没有需要保存的标签');
  if (items.length > 2000) throw new HttpError(400, '一次最多保存 2000 条');
  const out = {};
  if (items.some(it => !obj(it))) throw new HttpError(400, '标签条目格式不正确');
  store.tx(() => {
    for (const it of items) {
      const id = String(it.id || '');
      if (!KEY_ID_RE.test(id) || id === '__none__') throw new HttpError(400, `API Key ID 无效：${id.slice(0, 40)}`);
      out[id] = store.setKeyTag(id, { costCenter: it.costCenter, owner: it.owner, note: it.note }, ctx.user.username);
    }
  });
  // 输入了列表之外的新成本中心：追加到成本中心配置末尾（推送消息的标签页随之出现）
  const added = store.addCostCenters(Object.values(out).map(t => t?.costCenter).filter(Boolean));
  store.audit(ctx.user.username, ctx.ip, 'keytags.update', { count: items.length, keys: Object.keys(out).slice(0, 20), ...(added ? { costCentersAdded: added } : {}) });
  return json(req, res, 200, { ok: true, tags: out });
}, { admin: true });

/* ===================================================================
 * API Key 模型授权管理（阿里云百炼 UpdateApiKey / 腾讯云 TokenHub ModifyApiKeyBindings）
 * =================================================================== */
const MODEL_CACHE = new Map(); // cacheKey → { ts, data }
const MODEL_CACHE_TTL = 60_000;
const parseStrArr = s => { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a.map(String).filter(Boolean) : []; } catch { return []; } };
const isOpenIps = ips => !ips.length || ips.every(ip => ip === '0.0.0.0/0' || ip === '::/0');
const explainCloudErr = (provider, e) => (provider === 'tencent' ? explainTencentError(e) : explainAliyunError(e)) || e?.aliMessage || e?.message || '云厂商接口调用失败';

/* 获取可选模型 / 推理服务列表（优先从云厂商实时拉取，缺少列表权限时回退到本地已同步过的模型） */
route('GET', '/api/admin/key-models', async (req, res, ctx) => {
  const provider = String(ctx.url.searchParams.get('provider') || 'aliyun');
  if (!PROVIDER_LIST.includes(provider)) throw new HttpError(400, '不支持的云厂商');
  const workspaceId = String(ctx.url.searchParams.get('workspaceId') || '').trim();
  const refresh = ctx.url.searchParams.get('refresh') === '1';
  const cacheKey = `${provider}:${workspaceId}`;
  const hit = !refresh && MODEL_CACHE.get(cacheKey);
  if (hit && Date.now() - hit.ts < MODEL_CACHE_TTL) return json(req, res, 200, hit.data);

  const localModels = store.distinctModels(provider);
  const byId = new Map();
  let cloudOk = false, warning = '';
  const hasCreds = !!sync.credentials(provider);

  if (hasCreds) {
    try {
      const client = sync.client(provider);
      if (provider === 'aliyun') {
        let fetched = false;
        if (workspaceId) {
          try {
            const perms = await client.listModelPermissions(workspaceId);
            for (const p of perms) {
              const id = String(p.model || '').trim();
              if (!id) continue;
              byId.set(id, { id, name: p.name || id, sub: '业务空间已授权', resourceType: 'model', source: 'cloud' });
            }
            fetched = true;
          } catch (e) {
            warning = `获取业务空间已授权模型失败（${explainCloudErr('aliyun', e)}），已尝试拉取全量模型目录`;
          }
        }
        try {
          const models = await client.listModels();
          for (const m of models) {
            const id = String(m.model || '').trim();
            if (!id || byId.has(id)) continue;
            const sub = [m.provider, ...(Array.isArray(m.capabilities) ? m.capabilities.slice(0, 2) : [])].filter(Boolean).join(' · ');
            byId.set(id, { id, name: m.name || id, sub, resourceType: 'model', source: 'cloud' });
          }
          fetched = true;
          if (!workspaceId) warning = '';
        } catch (e) {
          if (!fetched) warning = `无法拉取阿里云模型目录（${explainCloudErr('aliyun', e)}），已回退到本地历史模型；你也可以手动输入模型 ID`;
        }
        cloudOk = fetched;
      } else {
        const eps = await client.listEndpoints().catch(e => { warning = `无法拉取腾讯云推理服务列表（${explainCloudErr('tencent', e)}）`; return null; });
        if (Array.isArray(eps)) {
          cloudOk = true;
          for (const ep of eps) {
            const epId = String(ep.EndpointId || '').trim();
            if (!epId) continue;
            const id = 'ep:' + epId;
            const modelId = String(ep.ModelId || '').trim();
            const label = ep.EndpointName && ep.EndpointName !== epId ? `${ep.EndpointName} (${epId})` : (ep.ModelName && ep.ModelName !== epId ? `${ep.ModelName} (${epId})` : epId);
            const sub = [modelId && modelId !== epId ? `模型 ${modelId}` : '', ep.Status === 'ACTIVE' ? '运行中' : ep.Status || ''].filter(Boolean).join(' · ');
            byId.set(id, { id, name: label, sub, resourceType: 'endpoint', source: 'cloud' });
          }
        }
        if (!byId.size) {
          const models = await client.listModels().catch(() => null);
          if (Array.isArray(models)) {
            cloudOk = true;
            for (const m of models) {
              const id = String(m.ModelId || '').trim();
              if (!id) continue;
              const epKey = 'ep:' + id;
              if (!byId.has(epKey)) byId.set(epKey, { id: epKey, name: m.ModelName && m.ModelName !== id ? `${m.ModelName} (${id})` : id, sub: '默认推理服务', resourceType: 'endpoint', source: 'cloud' });
            }
          }
        }
      }
    } catch (e) {
      warning = `拉取云端模型列表失败（${explainCloudErr(provider, e)}），已回退到本地历史模型`;
    }
  } else {
    warning = `尚未配置${provider === 'tencent' ? '腾讯云' : '阿里云'}访问密钥，仅显示本地历史模型`;
  }

  for (const m of localModels) {
    if (provider === 'tencent') {
      const epKey = m.startsWith('ep:') ? m : 'ep:' + m;
      if (byId.has(m) || byId.has(epKey)) continue;
      byId.set(epKey, { id: epKey, name: m.startsWith('ep:') ? m.slice(3) : m, sub: '历史记录', resourceType: 'endpoint', source: 'local' });
    } else if (!byId.has(m)) {
      byId.set(m, { id: m, name: m, sub: '历史记录', resourceType: 'model', source: 'local' });
    }
  }

  const items = [...byId.values()].sort((a, b) => (a.source === b.source ? a.id.localeCompare(b.id) : a.source === 'cloud' ? -1 : 1));
  const data = { provider, workspaceId, cloudOk, warning, items };
  MODEL_CACHE.set(cacheKey, { ts: Date.now(), data });
  return json(req, res, 200, data);
}, { admin: true });

/* 单个或批量修改 API Key 的模型授权（回写云厂商 + 立即更新本地数据库与变更记录） */
route('PUT', '/api/admin/key-model-auth', async (req, res, ctx) => {
  const b = await readJson(req, 512 * 1024);
  if (!obj(b)) throw new HttpError(400, '请求体格式不正确');
  const provider = String(b.provider || '');
  if (!PROVIDER_LIST.includes(provider)) throw new HttpError(400, '不支持的云厂商');
  const mode = String(b.mode || 'replace');
  if (!['replace', 'add', 'remove'].includes(mode)) throw new HttpError(400, '操作模式应为 replace / add / remove');
  const rawIds = Array.isArray(b.keyIds) ? b.keyIds : [];
  const keyIds = [...new Set(rawIds.map(x => String(x || '').trim()).filter(Boolean))];
  if (!keyIds.length) throw new HttpError(400, '请至少选择一个 API Key');
  if (keyIds.length > 1 && !currentLicense().limits.allowBatchModelAuth) {
    throw new HttpError(402, licenseUpgradeHint('批量 API Key 模型授权'));
  }
  if (keyIds.length > 100) throw new HttpError(400, '单次最多同时授权 100 个 API Key');
  for (const id of keyIds) if (!KEY_ID_RE.test(id) || id === '__none__') throw new HttpError(400, `API Key ID 无效：${id.slice(0, 40)}`);

  const allowAllModels = mode === 'replace' && b.allowAllModels === true;
  const rawModels = Array.isArray(b.models) ? b.models : [];
  const models = [...new Set(rawModels.map(x => String(x || '').trim()).filter(Boolean))];
  if (models.length > 500) throw new HttpError(400, '单次最多指定 500 个模型');
  if (!allowAllModels && !models.length) throw new HttpError(400, mode === 'remove' ? '请至少选择一个要移除的模型' : '请至少选择一个要授权的模型，或选择“全部模型”');
  for (const m of models) if (m.length > 160 || /[\u0000-\u001f]/.test(m)) throw new HttpError(400, `模型 ID 格式无效：${m.slice(0, 40)}`);

  if (!sync.credentials(provider)) throw new HttpError(400, `尚未配置${provider === 'tencent' ? '腾讯云' : '阿里云'}访问密钥，无法修改云端 Key 权限`);

  const keyRows = [];
  for (const id of keyIds) {
    const row = store.getApiKey(id);
    if (!row) throw new HttpError(404, `未找到 API Key：${id}`);
    if ((row.provider || 'aliyun') !== provider) throw new HttpError(400, `API Key ${id} 不属于${provider === 'tencent' ? '腾讯云' : '阿里云'}，请按云厂商分别授权`);
    if (row.deleted_at) throw new HttpError(400, `API Key ${id} 已删除，无法修改权限`);
    keyRows.push(row);
  }

  const client = sync.client(provider);
  const results = [];
  let succeeded = 0, failed = 0, skipped = 0;

  for (const row of keyRows) {
    const id = row.api_key_id;
    try {
      let curAllowAll = row.auth_type === 'All' || row.allow_all_models === 1;
      let curModels = parseStrArr(row.accessible_models);
      let curIps = parseStrArr(row.access_ips);

      // 阿里云：先拉取最新 Key 详情，确保不覆盖云端已配置的 IP 白名单或其他权限字段
      if (provider === 'aliyun') {
        try {
          const detail = await client.getApiKey(id);
          const ak = detail?.apiKey || detail;
          if (ak?.auth) {
            curAllowAll = ak.auth.type === 'All' || ak.auth.modelAccessScope?.allowAllModels === true;
            curModels = Array.isArray(ak.auth.modelAccessScope?.accessibleModels) ? ak.auth.modelAccessScope.accessibleModels.map(String) : curModels;
            curIps = Array.isArray(ak.auth.accessIps) ? ak.auth.accessIps.map(String) : curIps;
          }
        } catch { /* 若 GetApiKey 无权限则沿用本地已同步的 access_ips */ }
      }

      let nextAllowAll = allowAllModels;
      let nextModels = models;
      if (mode === 'add') {
        if (curAllowAll) {
          skipped++;
          results.push({ id, name: row.description || id, ok: true, skipped: true, reason: '当前已拥有全部模型权限，无需追加' });
          continue;
        }
        nextAllowAll = false;
        nextModels = [...new Set([...curModels, ...models])].sort();
      } else if (mode === 'remove') {
        if (curAllowAll) {
          skipped++;
          results.push({ id, name: row.description || id, ok: false, skipped: true, error: '当前为“全部模型”权限，请改用“覆盖”模式指定白名单' });
          continue;
        }
        const rm = new Set(models);
        // 腾讯云兼容：移除 ep:xxx 时同时匹配旧版无前缀 xxx，反之亦然
        if (provider === 'tencent') for (const m of models) rm.add(m.startsWith('ep:') ? m.slice(3) : 'ep:' + m);
        nextAllowAll = false;
        nextModels = curModels.filter(m => !rm.has(m));
        if (!nextModels.length) {
          failed++;
          results.push({ id, name: row.description || id, ok: false, error: '移除后可访问模型列表为空（云厂商不支持空模型白名单）' });
          continue;
        }
      }

      if (provider === 'aliyun') {
        let auth, authType;
        if (nextAllowAll) {
          if (isOpenIps(curIps)) {
            auth = { type: 'All' };
            authType = 'All';
          } else {
            auth = { type: 'Custom', accessIps: curIps, modelAccessScope: { allowAllModels: true } };
            authType = 'Custom';
          }
          nextModels = [];
        } else {
          auth = { type: 'Custom', ...(curIps.length ? { accessIps: curIps } : {}), modelAccessScope: { allowAllModels: false, accessibleModels: nextModels } };
          authType = 'Custom';
        }
        await client.updateApiKey(id, { auth });
        store.updateKeyModelAuth(id, { authType, allowAllModels: nextAllowAll, accessibleModels: nextModels });
      } else {
        const bindType = nextAllowAll ? 'all' : 'model_custom_endpoint_custom';
        const bindings = nextAllowAll ? [] : nextModels.map(m => (
          m.startsWith('ep:') ? { ResourceId: m.slice(3), ResourceType: 'endpoint' } : { ResourceId: m, ResourceType: 'model' }
        ));
        await client.modifyApiKeyBindings({ apiKeyId: id, bindType, bindings });
        const storedModels = nextAllowAll ? [] : bindings.map(x => (x.ResourceType === 'endpoint' ? 'ep:' + x.ResourceId : x.ResourceId));
        store.updateKeyModelAuth(id, { authType: bindType, allowAllModels: nextAllowAll, accessibleModels: storedModels });
        nextModels = storedModels;
      }

      succeeded++;
      results.push({ id, name: row.description || id, ok: true, allowAllModels: nextAllowAll, accessibleModels: nextModels });
    } catch (e) {
      failed++;
      results.push({ id, name: row.description || id, ok: false, error: explainCloudErr(provider, e) });
    }
  }

  store.audit(ctx.user.username, ctx.ip, 'keyauth.update', {
    provider, mode, allowAllModels, modelCount: models.length, models: models.slice(0, 20),
    total: keyRows.length, succeeded, failed, skipped, keys: keyIds.slice(0, 20),
  });
  log(`API Key 模型授权（${provider} / ${mode}）：共 ${keyRows.length} 个，成功 ${succeeded}，跳过 ${skipped}，失败 ${failed}`);
  return json(req, res, 200, { ok: failed === 0, provider, mode, total: keyRows.length, succeeded, failed, skipped, results });
}, { admin: true });

/*
 * 成本中心配置：列表顺序即推送消息中“按成本中心”用量排名的标签页顺序，可置顶一个（综合排名固定在最后）。
 * 改名同步 Key 标签与成本中心预算；删除时使用它的 Key 变为未分配成本中心、预算随之删除
 */
const ccOut = () => {
  const cfg = store.costCenterConfig(), counts = store.costCenterKeyCounts();
  const names = [...cfg.items, ...cfg.unlisted];
  // Object.fromEntries：名为 __proto__ 等的成本中心作为普通键返回
  return { ...cfg, counts: Object.fromEntries(names.map(n => [n, counts.get(n) || { keys: 0, tags: 0 }])), unassigned: store.keyTagCounts() };
};
route('GET', '/api/admin/cost-centers', async (req, res) => json(req, res, 200, ccOut()), { admin: true });
route('PUT', '/api/admin/cost-centers', async (req, res, ctx) => {
  const b = await readJson(req, 256 * 1024);
  if (!obj(b) || !Array.isArray(b.items)) throw new HttpError(400, '成本中心配置格式不正确');
  const maxCc = currentLicense().limits.maxCostCenters;
  if (b.items.length > maxCc) throw new HttpError(402, licenseUpgradeHint(`超过 ${maxCc} 个成本中心`));
  if (b.items.length > MAX_CC_BUDGETS) throw new HttpError(400, `成本中心最多 ${MAX_CC_BUDGETS} 个`);
  const cfg = store.costCenterConfig(), existing = new Set([...cfg.items, ...cfg.unlisted]);
  const items = [], names = new Set(), froms = new Set();
  for (const it of b.items) {
    if (!obj(it) || typeof it.name !== 'string') throw new HttpError(400, '成本中心条目格式不正确');
    const raw = it.name.trim(), name = ccKey(raw);
    // 原有名称原样接受（旧版本保存的标签可能以半个表情结尾，规范化后会与标签对不上）
    const keep = it.from === it.name && existing.has(it.name);
    if (!keep && (!name || name.length < raw.length)) throw new HttpError(400, `成本中心名称无效（1-40 个字符）：${cut(raw, 40) || '（空）'}`);
    const final = keep ? it.name : name;
    if (final === NO_CC || final === '未分配成本中心' || final === '综合排名') throw new HttpError(400, `“${final === NO_CC ? NO_CC : final}”是保留名称，请换一个名称`);
    if (names.has(final)) throw new HttpError(400, `成本中心名称重复：${final}`);
    let from = '';
    if (it.from != null && it.from !== '') {
      if (typeof it.from !== 'string' || !existing.has(it.from)) throw new HttpError(400, `成本中心“${cut(String(it.from), 40)}”已不存在，请刷新页面后再保存`);
      if (froms.has(it.from)) throw new HttpError(400, `成本中心“${it.from}”出现了两次，请刷新页面后再保存`);
      froms.add(it.from); from = it.from;
    }
    names.add(final); items.push({ name: final, from });
  }
  const pinned = typeof b.pinned === 'string' ? b.pinned : '';
  if (pinned && !names.has(pinned)) throw new HttpError(400, '置顶的成本中心不在列表中');
  const r = store.saveCostCenters(items, pinned, ctx.user.username);
  store.audit(ctx.user.username, ctx.ip, 'costcenters.update', { count: items.length, pinned: pinned || null, ...r });
  return json(req, res, 200, { ...ccOut(), result: r });
}, { admin: true });

/* ---------------- 告警通知（多渠道） ---------------- */
route('PUT', '/api/admin/alerts', async (req, res, ctx) => {
  const b = await readJson(req, 64 * 1024);
  const cur = alerts.settings();
  const curById = new Map(cur.channels.map(c => [c.id, c]));
  const list = Array.isArray(b.channels) ? b.channels : cur.channels;
  if (list.length > MAX_CHANNELS) throw new HttpError(400, `最多配置 ${MAX_CHANNELS} 个通知渠道`);
  if (list.some(c => !obj(c)) || (b.rules != null && !obj(b.rules)) || (b.anomaly != null && !obj(b.anomaly))) throw new HttpError(400, '告警配置格式不正确');
  const rules = Object.fromEntries(Object.keys(cur.rules).map(k => [k, b.rules?.[k] == null ? cur.rules[k] : !!b.rules[k]]));
  const anomaly = {
    ratio: Math.min(20, Math.max(1.2, Number(b.anomaly?.ratio) || cur.anomaly.ratio)),
    minAmount: Math.min(1e7, Math.max(0, Number.isFinite(Number(b.anomaly?.minAmount)) ? Number(b.anomaly.minAmount) : cur.anomaly.minAmount)),
    keys: b.anomaly?.keys == null ? cur.anomaly.keys : !!b.anomaly.keys,
  };
  const reportHour = int(b.reportHour, 0, 23, cur.reportHour);
  const shareDays = int(b.shareDays, SHARE_DAYS.min, SHARE_DAYS.max, cur.shareDays);
  const used = new Set(), plan = [], fields = [];
  for (const raw of list) {
    const old = raw.id && curById.get(raw.id);
    const id = old ? old.id : 'c' + crypto.randomBytes(4).toString('hex');
    if (used.has(id)) throw new HttpError(400, '渠道 ID 重复');
    used.add(id);
    const type = Object.hasOwn(ALERT_TYPES, raw.type) ? raw.type : old?.type;
    if (!type) throw new HttpError(400, '不支持的通知类型');
    const name = cut(String(raw.name || '').replace(/[<>"'`\\\u0000-\u001f]/g, '').trim(), 30) || ALERT_TYPES[type].label;
    const sec = old ? alerts.secretsOf(id) : { webhook: '', secret: '' };
    const webhookIn = typeof raw.webhook === 'string' ? raw.webhook.trim() : '';
    const secretIn = typeof raw.secret === 'string' ? raw.secret.trim() : '';
    if (secretIn.length > 256) throw new HttpError(400, `渠道「${name}」的加签密钥过长`);
    let webhook = '';
    if (webhookIn) {
      try { webhook = validateWebhook(type, webhookIn, { allowPrivate: config.alertAllowPrivate }); } catch (e) { throw new HttpError(400, `渠道「${name}」：${e.message}`); }
    } else if (sec.webhook && old && type !== old.type) {
      throw new HttpError(400, `渠道「${name}」已更换通知类型，请同时填写对应的${ALERT_TYPES[type].email ? '收件人邮箱' : ' Webhook 地址'}`); // 不同渠道的地址与密钥不能混用
    }
    if (ALERT_TYPES[type].email && raw.enabled && !alerts.smtpSettings().host) throw new HttpError(400, `渠道「${name}」：请先在“邮件服务器（SMTP）”中配置发信服务器`);
    // 新渠道必须填写地址；已有渠道的地址丢失或无法解密（主密钥变化）时仍允许保存其他配置（规则、其他渠道、删除），但该渠道保持停用，直到重新填写地址
    if (!webhook && !sec.webhook && !old) throw new HttpError(400, `渠道「${name}」请填写${ALERT_TYPES[type].email ? '收件人邮箱' : ' Webhook 地址'}`);
    const usable = !!(webhook || sec.webhook);
    const events = Object.fromEntries(Object.keys(EVENT_TYPES).map(k => [k, raw.events?.[k] == null ? (old?.events?.[k] ?? false) : !!raw.events[k]]));
    // 推送范围：指定 API Key / 业务空间时必须至少选择一项（选择后为空视为配置错误，不能悄悄变成“全部”）
    if (raw.scope != null && !obj(raw.scope)) throw new HttpError(400, `渠道「${name}」的推送范围格式不正确`);
    const scope = raw.scope == null ? cleanScope(old?.scope) : cleanScope(raw.scope);
    if (raw.scope && ['key', 'ws'].includes(raw.scope.type) && scope.type === 'all') throw new HttpError(400, `渠道「${name}」请至少选择一个${raw.scope.type === 'key' ? ' API Key' : '业务空间'}`);
    plan.push({ ch: { id, name, type, enabled: !!raw.enabled && usable, events, atAll: !!raw.atAll, atMobiles: cleanMobiles(raw.atMobiles), scope, share: raw.share == null ? !!old?.share : !!raw.share }, webhook, secretIn, clearSecret: !!raw.clearSecret, sec, isNew: !old });
  }
  // 校验全部通过后再落库，避免部分保存
  for (const p of plan) {
    const id = p.ch.id;
    if (p.webhook) { store.setSecret(`alerts.ch.${id}.webhook`, p.webhook); fields.push(`${p.ch.name}.webhook`); }
    if (p.clearSecret) { store.setSecret(`alerts.ch.${id}.secret`, ''); fields.push(`${p.ch.name}.secret.clear`); }
    else if (p.secretIn) { store.setSecret(`alerts.ch.${id}.secret`, p.secretIn); fields.push(`${p.ch.name}.secret`); }
    else if (p.webhook && p.webhook !== p.sec.webhook && p.sec.secret) { store.setSecret(`alerts.ch.${id}.secret`, ''); fields.push(`${p.ch.name}.secret.reset`); } // 换了机器人，旧密钥不再适用
  }
  for (const old of cur.channels) {
    if (used.has(old.id)) continue;
    store.setSecret(`alerts.ch.${old.id}.webhook`, ''); store.setSecret(`alerts.ch.${old.id}.secret`, '');
    fields.push(`${old.name}.removed`);
  }
  const next = { channels: plan.map(p => p.ch), rules, anomaly, reportHour, shareDays };
  store.setSetting('alerts', next);
  // 只保存、不推送：新订阅（新渠道 / 重新启用 / 新勾选事件 / 修改推送范围 / 报表时间改到已过的时刻）当前已到点的内容不补发
  let armed = 0;
  try { armed = alerts.arm(cur, alerts.settings()); } catch (e) { log('登记告警基线失败（配置已保存）：' + e.message); }
  store.audit(ctx.user.username, ctx.ip, 'alert.update', { channels: next.channels.map(c => ({ name: c.name, type: c.type, enabled: c.enabled, events: Object.keys(c.events).filter(k => c.events[k]), ...(c.scope?.type !== 'all' ? { scope: { type: c.scope.type, n: c.scope.ids.length } } : {}), ...(c.share ? { share: true } : {}) })), rules, anomaly, reportHour, shareDays, fields });
  return json(req, res, 200, { ...alerts.out(), armed });
}, { admin: true });
/*
 * 邮件服务器（SMTP）：密码（或授权码）只写不回显，AES-256-GCM 加密保存；
 * 修改密码、清除密码，或在已保存密码时修改服务器 / 端口 / 加密方式 / 用户名，都需要当前登录密码确认（防止把凭据与邮件内容转发到其他服务器）
 */
route('PUT', '/api/admin/smtp', async (req, res, ctx) => {
  const b = await readJson(req, 8192);
  const cur = alerts.smtpSettings(), hadPw = alerts.smtpPasswordSet();
  let next;
  try { next = normalizeSmtp(b, cur); } catch (e) { throw new HttpError(400, e.message); }
  const password = typeof b.password === 'string' ? b.password : '';
  if (password.length > 512 || /[\r\n]/.test(password)) throw new HttpError(400, 'SMTP 密码格式不正确');
  if (next.security === 'none' && (password || (hadPw && !b.clearPassword))) throw new HttpError(400, '未加密的连接不能使用密码：请改用 SSL / TLS 或 STARTTLS，或清除密码');
  const sensitive = !!password || !!b.clearPassword || (hadPw && ['host', 'port', 'security', 'username'].some(k => next[k] !== cur[k]));
  if (sensitive) {
    if (!b.confirmPassword) throw new HttpError(400, '修改 SMTP 密码或服务器地址需要输入当前登录密码确认');
    await confirmCurrentPassword(ctx, b.confirmPassword, 'smtp.update', '当前登录密码不正确');
  }
  const fields = Object.keys(next).filter(k => next[k] !== cur[k]);
  store.setSetting('smtp', next);
  if (password) { store.setSecret('smtp.password', password); fields.push('password'); } else if (b.clearPassword && hadPw) { store.setSecret('smtp.password', ''); fields.push('password.clear'); }
  if (fields.length) { store.audit(ctx.user.username, ctx.ip, 'smtp.update', { fields }); log(`邮件服务器（SMTP）配置已修改：${fields.join(', ')}（${ctx.user.username}）`); }
  return json(req, res, 200, { smtp: { ...alerts.smtpSettings(), passwordSet: alerts.smtpPasswordSet() } });
}, { admin: true });
/* 发送测试邮件（使用已保存的 SMTP 配置，内容包含本月成本概览） */
route('POST', '/api/admin/smtp/test', async (req, res, ctx) => {
  const b = await readJson(req, 4096);
  let to;
  try { to = parseRecipients(b.to); } catch (e) { throw new HttpError(400, e.message); }
  if (to.length > 5) throw new HttpError(400, '测试邮件最多发送给 5 个收件人');
  try { await alerts.test({ id: 'smtp-test', name: '邮件测试', type: 'email' }, { webhook: to.join(', ') }); }
  catch (e) {
    store.audit(ctx.user.username, ctx.ip, 'smtp.test.fail', { to: to.join(', '), error: String(e.message).slice(0, 200) });
    throw new HttpError(502, '测试邮件发送失败：' + e.message);
  }
  store.audit(ctx.user.username, ctx.ip, 'smtp.test', { to: to.join(', ') });
  return json(req, res, 200, { ok: true, to });
}, { admin: true });
route('POST', '/api/admin/alerts/test', async (req, res, ctx) => {
  const b = await readJson(req, 8192);
  const saved = alerts.settings().channels.find(c => c.id === b.channelId);
  const type = Object.hasOwn(ALERT_TYPES, b.type) ? b.type : saved?.type;
  if (!type) throw new HttpError(400, '请选择通知类型');
  const sec = saved ? alerts.secretsOf(saved.id) : { webhook: '', secret: '' };
  const webhookIn = typeof b.webhook === 'string' ? b.webhook.trim() : '';
  if (!webhookIn && !sec.webhook) throw new HttpError(400, ALERT_TYPES[type].email ? '请先填写收件人邮箱' : '请先填写 Webhook 地址');
  if (!webhookIn && saved && type !== saved.type) throw new HttpError(400, '已更换通知类型，请填写对应的 Webhook 地址后再测试');
  let webhook;
  try { webhook = validateWebhook(type, webhookIn || sec.webhook, { allowPrivate: config.alertAllowPrivate }); }
  catch (e) { throw new HttpError(400, e.message); }
  const secretIn = typeof b.secret === 'string' ? b.secret.trim().slice(0, 256) : '';
  const secret = secretIn || (webhook === sec.webhook ? sec.secret : '');
  const ch = { id: saved?.id || 'test', name: saved?.name || ALERT_TYPES[type].label, type, atAll: !!b.atAll, atMobiles: cleanMobiles(b.atMobiles), scope: b.scope != null ? cleanScope(b.scope) : saved?.scope, share: b.share != null ? !!b.share : !!saved?.share };
  let style = null;
  try { style = await alerts.test(ch, { webhook, secret }); }
  catch (e) {
    store.audit(ctx.user.username, ctx.ip, 'alert.test.fail', { type, error: String(e.message).slice(0, 200) });
    throw new HttpError(502, '发送失败：' + e.message);
  }
  const warning = rejectedNote(style); // 邮件：部分收件人被服务器拒绝时提示（其余收件人已收到）
  store.audit(ctx.user.username, ctx.ip, 'alert.test', { type, channel: ch.name, ...(warning ? { warning } : {}) });
  return json(req, res, 200, { ok: true, style: typeof style === 'string' ? style : null, warning });
}, { admin: true });
/*
 * 报表预览 / 立即发送（不影响定时发送记录）。按所选渠道的推送范围生成：限定范围的渠道只能收到范围内的数据
 * （此前预览与“立即发送”总是使用全部范围的报表，项目群会收到全公司的费用、预算与排行）
 */
route('POST', '/api/admin/alerts/report', async (req, res, ctx) => {
  const b = await readJson(req, 4096);
  const kind = ['daily', 'weekly', 'monthly'].includes(b.kind) ? b.kind : 'daily';
  const ch = typeof b.channelId === 'string' && b.channelId ? alerts.settings().channels.find(c => c.id === b.channelId) : null;
  if (b.send && !ch) throw new HttpError(400, '请选择已保存的通知渠道');
  const scope = ch ? alerts.scopeOf(ch) : null;
  const r = scope ? alerts.scopedReport(kind, todayIn(config.billTz), scope) : alerts.report(kind);
  const out = { title: r.title, lines: r.lines, doc: r.doc, empty: !!r.empty, scope: scope?.label || null };
  if (b.send) {
    const sec = alerts.secretsOf(ch.id);
    if (!sec.webhook) throw new HttpError(400, '该渠道尚未配置 Webhook 地址');
    let style = null;
    try { style = await alerts.send(ch, sec, { title: r.title + '（手动发送）', level: r.level, lines: r.lines, doc: r.doc, event: kind, path: r.path }); }
    catch (e) { throw new HttpError(502, '发送失败：' + e.message); }
    const warning = rejectedNote(style);
    store.audit(ctx.user.username, ctx.ip, 'alert.report.send', { kind, channel: ch.name, ...(scope ? { scope: scope.label } : {}), ...(warning ? { warning } : {}) });
    return json(req, res, 200, { ...out, sent: true, style: typeof style === 'string' ? style : null, warning });
  }
  return json(req, res, 200, { ...out, sent: false });
}, { admin: true });

/* ---------------- 只读分享链接 ---------------- */
const SHARE_REASON = { not_found: '链接无效', expired: '链接已过期', revoked: '链接已被管理员撤销', no_session: '分享会话已过期，请重新打开链接' };
const specLabel = s => (s?.mode === 'range' ? `${s.from} ~ ${s.to}` : `账期 ${s?.cycle || ''}`);
const shareScopeLabel = scope => (scope && scope.type !== 'all' ? alerts.scopeOf({ scope })?.label || '指定范围' : '全部');
function shareMeta(l) {
  // ref：链接标识（不是令牌），数据请求带上它，用于发现同一浏览器的其他标签页打开了另一个链接、分享会话已被切换
  return { ref: l.id.slice(0, 16), title: l.title, period: l.spec, periodLabel: specLabel(l.spec), scopeLabel: shareScopeLabel(l.scope), channel: l.channel_name || '', createdAt: l.created_at, expiresAt: l.expires_at, today: todayIn(config.billTz), tz: config.billTz, brand: store.branding() };
}
/** 访问记入操作日志（同一链接同一 IP 10 分钟内只记一次） */
const shareSeen = new Map();
function recordShareView(l, ctx, req) {
  const k = l.id + '|' + ctx.ip, now = Date.now();
  if (now - (shareSeen.get(k) || 0) < 10 * 60_000) return;
  shareSeen.set(k, now);
  if (shareSeen.size > 5000) for (const [x, t] of shareSeen) if (now - t > 10 * 60_000) shareSeen.delete(x);
  recordOp({ ts: now, userId: null, username: '分享链接', role: 'share', ip: ctx.ip, action: 'share.view', category: 'view', target: l.title, detail: { period: specLabel(l.spec), scope: shareScopeLabel(l.scope), channel: l.channel_name || undefined }, method: 'POST', path: '/api/share/open', status: 200, ms: 0, ua: req.headers['user-agent'], sid: l.id.slice(0, 10), source: 'server' });
}
route('POST', '/api/share/open', async (req, res, ctx) => {
  const b = await readJson(req, 1024);
  const r = shares.open(typeof b.token === 'string' ? b.token : '', ctx.ip);
  if (r.reason === 'limited') return json(req, res, 429, { error: '尝试次数过多，请 10 分钟后再试', code: 'limited' });
  if (!r.sid) return json(req, res, r.reason === 'not_found' ? 404 : 410, { error: SHARE_REASON[r.reason] || '链接无效', code: r.reason });
  setShareCookie(req, res, r.sid, r.maxAge);
  recordShareView(r.link, ctx, req);
  return json(req, res, 200, shareMeta(r.link));
}, { public: true });
/**
 * 分享数据：与 /api/data 结构相同，固定为链接的周期，并按链接的推送范围过滤。
 * 按“数据版本 + 日期 + 链接”缓存序列化结果（同一群消息被多人同时打开时不重复查询与过滤），总量不超过 32MB
 */
const shareDataCache = new Map();
let shareDataBytes = 0;
route('GET', '/api/share/data', async (req, res) => {
  const r = shares.session(shareSid(req));
  if (!r.link) return json(req, res, r.reason === 'no_session' ? 401 : 410, { error: SHARE_REASON[r.reason] || '链接无效', code: r.reason });
  // 分享会话 Cookie 按浏览器共享：另一个标签页打开了其他链接时会话已切换，返回 409 由页面用自己的令牌重新打开
  const want = String(req.headers['x-share-ref'] || '');
  if (want && want !== r.link.id.slice(0, 16)) return json(req, res, 409, { error: '同一浏览器中打开了另一个分享链接', code: 'switched' });
  const ck = `${dataVersionTag(store.dataVersion())}|${todayIn(config.billTz)}|${r.link.id}`;
  const hit = shareDataCache.get(ck);
  if (hit) return send(req, res, 200, hit, 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
  const s = r.link.spec, u = new URL('http://localhost/');
  if (s.mode === 'range') { u.searchParams.set('mode', 'range'); u.searchParams.set('from', s.from); u.searchParams.set('to', s.to); }
  else { u.searchParams.set('mode', 'month'); u.searchParams.set('cycle', s.cycle); }
  const out = getData(u);
  const keys = new Map(store.listApiKeys().map(k => [k.api_key_id, k]));
  filterData(out, scopePredicate(r.link.scope, keys));
  // 分享给系统外的人：去掉分析用不到的敏感字段（Key 的访问 IP 白名单与创建账号、业务空间的接入地址与租户 ID）
  out.apiKeys = out.apiKeys.map(({ accessIps, createdBy, ...k }) => k);
  out.workspaces = out.workspaces.map(({ apiHost, tenantId, ...w }) => w);
  delete out.dataVersion;
  out.share = shareMeta(r.link);
  const body = Buffer.from(JSON.stringify(out));
  if (body.length <= 8 * 1024 * 1024) {
    shareDataCache.set(ck, body); shareDataBytes += body.length;
    while (shareDataCache.size > 16 || shareDataBytes > 32 * 1024 * 1024) { const [k, v] = shareDataCache.entries().next().value; shareDataBytes -= v.length; shareDataCache.delete(k); }
  }
  return send(req, res, 200, body, 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
}, { public: true });
function shareOut(l, labels = null) {
  const now = Date.now(), sk = JSON.stringify(l.scope || null);
  // 列表中大量链接共享少数几个推送范围：同一请求内按范围缓存名称（scopeOf 每次都要读取全部 Key）
  const scopeLabel = labels ? (labels.get(sk) ?? labels.set(sk, shareScopeLabel(l.scope)).get(sk)) : shareScopeLabel(l.scope);
  return { id: l.id, title: l.title, periodLabel: specLabel(l.spec), scopeLabel, channel: l.channel_name || '', event: l.event || '', createdBy: l.created_by, createdAt: l.created_at, expiresAt: l.expires_at, revokedAt: l.revoked_at, revokedBy: l.revoked_by || '',
    views: l.views, lastViewAt: l.last_view_at, lastViewIp: l.last_view_ip || '', lastViewLoc: l.last_view_ip ? ipLoc(l.last_view_ip) : '', status: l.revoked_at ? 'revoked' : l.expires_at <= now ? 'expired' : 'active' };
}
route('GET', '/api/admin/shares', async (req, res, ctx) => {
  const q = ctx.url.searchParams.get('status'), status = ['active', 'expired', 'revoked', 'all'].includes(q) ? q : 'active';
  const labels = new Map();
  return json(req, res, 200, { available: shares.available, days: alerts.settings().shareDays, limits: SHARE_DAYS, stats: store.shareStats(), status, links: store.listShares({ status: status === 'all' ? '' : status }).map(l => shareOut(l, labels)) });
}, { admin: true });
/** 手动生成分享链接（全部范围）：指定账期或日期范围；链接只在本次响应中返回一次 */
route('POST', '/api/admin/shares', async (req, res, ctx) => {
  if (!currentLicense().limits.allowShareLinks) throw new HttpError(402, licenseUpgradeHint('只读分享报表链接'));
  if (!shares.available) throw new HttpError(400, '请先设置环境变量 PUBLIC_URL（系统对外访问地址），才能生成分享链接');
  const b = await readJson(req, 4096), today = todayIn(config.billTz);
  let spec;
  if (b.mode === 'range') {
    if (!isDate(b.from) || !isDate(b.to) || b.from > b.to || b.to > today) throw new HttpError(400, '日期范围无效');
    if (daysBetween(b.from, b.to) > 400) throw new HttpError(400, '日期范围不能超过 400 天');
    spec = { mode: 'range', from: b.from, to: b.to };
  } else {
    const cycle = typeof b.cycle === 'string' ? b.cycle : today.slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(cycle) || cycle > today.slice(0, 7)) throw new HttpError(400, '账期无效');
    spec = { mode: 'month', cycle };
  }
  const title = cut(String(b.title || '').replace(/[<>"'`\\\u0000-\u001f]/g, '').trim(), 60) || `成本概览 · ${specLabel(spec)}`;
  const days = int(b.days, SHARE_DAYS.min, SHARE_DAYS.max, alerts.settings().shareDays);
  const l = shares.create({ title, spec, createdBy: ctx.user.username, days });
  store.audit(ctx.user.username, ctx.ip, 'share.create', { title, period: specLabel(spec), days });
  return json(req, res, 200, { url: l.url, id: l.id, expiresAt: l.expiresAt, title });
}, { admin: true });
route('POST', '/api/admin/shares/revoke', async (req, res, ctx) => {
  const b = await readJson(req, 1024);
  const id = typeof b.id === 'string' && /^[0-9a-f]{64}$/.test(b.id) ? b.id : null;
  if (!id && b.all !== true) throw new HttpError(400, '请指定要撤销的链接');
  const n = shares.revoke(id, ctx.user.username);
  store.audit(ctx.user.username, ctx.ip, 'share.revoke', { id: id ? id.slice(0, 12) : 'all', count: n });
  return json(req, res, 200, { revoked: n });
}, { admin: true });

/* ---------------- 数据备份 ---------------- */
route('GET', '/api/admin/backups', async (req, res) => json(req, res, 200, { keep: config.backupKeep, hour: config.backupHour, list: listBackups() }), { admin: true });
route('POST', '/api/admin/backups', async (req, res, ctx) => {
  let r;
  try { r = await createBackup(true); } catch (e) { if (e.busy) throw new HttpError(409, e.message); throw e; }
  store.audit(ctx.user.username, ctx.ip, 'backup.create', r);
  return json(req, res, 200, { ...r, list: listBackups() });
}, { admin: true });
/* 下载备份须再次验证登录密码（备份包含加密后的密钥与密码哈希） */
route('POST', '/api/admin/backups/download', async (req, res, ctx) => {
  const b = await readJson(req, 4096);
  const name = String(b.name || '');
  if (!BACKUP_RE.test(name)) throw new HttpError(400, '备份文件名无效');
  const file = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(file)) throw new HttpError(404, '备份文件不存在');
  await confirmCurrentPassword(ctx, b.password, 'backup.download', '当前登录密码不正确');
  store.audit(ctx.user.username, ctx.ip, 'backup.download', { name });
  const st = fs.statSync(file);
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
  // 读流出错（如文件在下载过程中被轮换删除）时中断连接，而不是让未处理的 error 事件导致进程退出
  const rs = fs.createReadStream(file);
  rs.on('error', e => { log('备份下载中断：' + e.message); res.destroy(e); });
  res.on('close', () => rs.destroy());
  rs.pipe(res);
}, { admin: true });
route('GET', '/api/admin/runs', async (req, res) => json(req, res, 200, { runs: store.listRuns(200) }), { admin: true });
/* 系统日志：服务启停、同步、告警、备份、配置警告与运行异常 */
route('GET', '/api/admin/logs', async (req, res, ctx) => {
  const q = ctx.url.searchParams;
  const level = ['info', 'warn', 'error'].includes(q.get('level')) ? q.get('level') : '';
  const category = /^[a-z]{1,16}$/.test(q.get('category') || '') ? q.get('category') : '';
  const logs = store.listSystemLogs({ level, category, q: String(q.get('q') || '').slice(0, 100), before: Number(q.get('before')) || 0, limit: int(q.get('limit'), 1, 2000, 500) });
  return json(req, res, 200, { logs, stats24h: store.systemLogStats(Date.now() - 864e5), retentionDays: config.systemLogDays });
}, { admin: true });
/* 客户端 IP：诊断当前请求，以及在页面上设置 IP 来源（敏感设置，需要当前登录密码确认） */
route('GET', '/api/admin/ip-check', async (req, res) => json(req, res, 200, ipDiagnose(req)), { admin: true });
route('PUT', '/api/admin/network', async (req, res, ctx) => {
  const b = await readJson(req, 4096);
  if (!Object.hasOwn(IP_SOURCES, b.ipSource)) throw new HttpError(400, '客户端 IP 来源无效');
  const next = { ipSource: b.ipSource, hops: int(b.hops, 1, 10, 1) };
  if (!b.confirmPassword) throw new HttpError(400, '修改客户端 IP 来源需要输入当前登录密码确认');
  await confirmCurrentPassword(ctx, b.confirmPassword, 'network.update', '当前登录密码不正确');
  const before = { ...netCfg };
  store.setSetting('network', next);
  netCfg = next;
  store.audit(ctx.user.username, ctx.ip, 'network.update', { from: before, to: next });
  log(`客户端 IP 来源已修改为：${IP_SOURCES[next.ipSource]}${next.ipSource === 'xff' ? `（可信代理 ${next.hops} 层）` : ''}（${ctx.user.username}）`);
  return json(req, res, 200, ipDiagnose(req));
}, { admin: true });
route('GET', '/api/admin/calls', async (req, res) => json(req, res, 200, { calls: callLog }), { admin: true });
/* 前端上报的操作（页面访问、导出 CSV、打印 / 导出 PDF、复制链接）：每次最多 20 条，按白名单清洗 */
const CLIENT_OPS = { 'page.view': 'view', 'export.csv': 'export', 'export.print': 'export', 'link.copy': 'view', 'drill.down': 'view' };
/** 前端上报限流：每个用户每 10 分钟最多 300 条（操作日志有总条数上限，不能被刷屏挤掉正常的历史记录），超出时只记录一条提示 */
const clientOpBudget = new Map(); // userId -> { t: 窗口开始, n: 已接受条数, warned }
function takeClientOps(userId, want) {
  const now = Date.now();
  let b = clientOpBudget.get(userId);
  if (!b || now - b.t > 10 * 60_000) { b = { t: now, n: 0, warned: false }; clientOpBudget.set(userId, b); }
  if (clientOpBudget.size > 5000) for (const [k, v] of clientOpBudget) if (now - v.t > 10 * 60_000) clientOpBudget.delete(k);
  const n = Math.max(0, Math.min(want, 300 - b.n));
  b.n += n;
  const throttled = n < want && !b.warned;
  if (throttled) b.warned = true;
  return { n, throttled };
}
route('POST', '/api/oplog', async (req, res, ctx) => {
  const b = await readJson(req, 32 * 1024);
  const all = Array.isArray(b.events) ? b.events.slice(0, 20) : [];
  const quota = takeClientOps(ctx.user.id, all.length);
  const events = all.slice(0, quota.n);
  const now = Date.now();
  if (quota.throttled) recordOp({ ts: now, userId: ctx.user.id, username: ctx.user.username, role: ctx.user.role, ip: ctx.ip, action: 'oplog.throttled', category: 'denied', target: '页面操作上报过于频繁，已暂停记录（10 分钟内超过 300 条）', detail: null, status: 429, ua: req.headers['user-agent'], sid: sidOf(ctx.session), source: 'server' });
  let n = 0;
  for (const e of events) {
    if (!e || typeof e !== 'object' || !Object.hasOwn(CLIENT_OPS, e.action)) continue;
    const ts = Number.isFinite(e.at) && e.at <= now && e.at > now - 10 * 60_000 ? e.at : now; // 只接受最近 10 分钟内的时间
    let detail = null;
    if (e.detail && typeof e.detail === 'object') detail = Object.fromEntries(Object.entries(e.detail).filter(([k]) => !SECRET_KEY.test(k)).slice(0, 12).map(([k, v]) => [ostr(k, 24), typeof v === 'number' || typeof v === 'boolean' ? v : ostr(v, 160)]));
    recordOp({ ts, userId: ctx.user.id, username: ctx.user.username, role: ctx.user.role, ip: ctx.ip, action: e.action, category: CLIENT_OPS[e.action], target: ostr(e.target, 200), detail, method: null, path: ostr(e.route, 120) || null, status: null, ms: null, ua: req.headers['user-agent'], sid: sidOf(ctx.session), source: 'client' });
    n++;
  }
  return json(req, res, 200, { ok: true, n });
}, { allowMustChange: true });
route('GET', '/api/admin/oplog', async (req, res, ctx) => {
  const q = ctx.url.searchParams, day = s => (/^\d{4}-\d{2}-\d{2}$/.test(s || '') ? dayStartSec(s, config.billTz) * 1000 : 0);
  const from = day(q.get('from')), to = q.get('to') && day(q.get('to')) ? day(q.get('to')) + 864e5 : 0;
  const category = /^[a-z]{1,16}$/.test(q.get('category') || '') ? q.get('category') : '';
  const result = ['ok', 'fail'].includes(q.get('result')) ? q.get('result') : '';
  const rows = store.listOps({ username: ostr(q.get('user'), 64), category, result, from, to, q: ostr(q.get('q'), 100), before: Number(q.get('before')) || 0, limit: int(q.get('limit'), 1, 2000, 200) });
  const out = { ops: rows.map(r => ({ ...r, loc: ipLoc(r.ip) })), retentionDays: config.opLogDays };
  if (!Number(q.get('before'))) { const since = Date.now() - 864e5; out.stats24h = store.opStats(since); out.users = store.userActivity(Date.now() - 7 * 864e5).map(u => ({ ...u, loc: ipLoc(u.ip) })); }
  return json(req, res, 200, out);
}, { admin: true });
route('GET', '/api/admin/audit', async (req, res) => json(req, res, 200, { audit: store.listAudit(1000).map(r => ({ ...r, loc: ipLoc(r.ip) })) }), { admin: true });
route('GET', '/api/admin/users', async (req, res) => { lastActive = store.lastActiveByUser(); try { return json(req, res, 200, { users: store.listUsers().map(userOut) }); } finally { lastActive = null; } }, { admin: true });
/*
 * 用户管理：创建管理员、提升为管理员、重置他人密码属于提权 / 接管账号的敏感操作，与更换密钥一样需要当前登录密码确认；
 * 修改自己的密码必须走 /api/me/password（校验原密码）。“至少保留一个管理员”只统计启用的管理员，已禁用的管理员可以删除或降级
 */
route('POST', '/api/admin/users', async (req, res, ctx) => {
  const { username, password, role, confirmPassword } = await readJson(req, 4096);
  if (typeof username !== 'string' || !USER_RE.test(username)) throw new HttpError(400, '用户名需为 3-32 位字母、数字或 _ . @ -');
  if (!['admin', 'viewer'].includes(role)) throw new HttpError(400, '角色无效');
  if (store.userByName(username)) throw new HttpError(409, '用户名已存在');
  const err = checkPasswordPolicy(password, username);
  if (err) throw new HttpError(400, err);
  if (role === 'admin') {
    if (!confirmPassword) throw new HttpError(400, '创建管理员需要输入当前登录密码确认');
    await confirmCurrentPassword(ctx, confirmPassword, 'user.create', '当前登录密码不正确');
  }
  if (store.userByName(username)) throw new HttpError(409, '用户名已存在');
  const id = store.createUser({ username, passHash: await hashPassword(password), role, mustChange: true });
  pwFails.delete(Number(id)); // 用户 ID 可能复用已删除用户的 ID
  store.audit(ctx.user.username, ctx.ip, 'user.create', { username, role });
  return json(req, res, 200, { id: Number(id) });
}, { admin: true });
route('PUT', '/api/admin/users/:id', async (req, res, ctx) => {
  const u = store.userById(ctx.params.id);
  if (!u) throw new HttpError(404, '用户不存在');
  const b = await readJson(req, 4096);
  const self = u.id === ctx.user.id;
  const fields = {};
  let sensitive = '';
  if (b.role != null) {
    if (!['admin', 'viewer'].includes(b.role)) throw new HttpError(400, '角色无效');
    if (self && b.role !== 'admin') throw new HttpError(400, '不能降低自己的权限');
    if (u.role === 'admin' && !u.disabled && b.role !== 'admin' && store.countAdmins() <= 1) throw new HttpError(400, '至少需要保留一个管理员');
    if (b.role === 'admin' && u.role !== 'admin') sensitive = 'user.promote';
    fields.role = b.role;
  }
  if (b.disabled != null) {
    if (self && b.disabled) throw new HttpError(400, '不能禁用自己');
    if (b.disabled && !u.disabled && u.role === 'admin' && store.countAdmins() <= 1) throw new HttpError(400, '至少需要保留一个启用的管理员');
    fields.disabled = b.disabled ? 1 : 0;
  }
  if (b.unlock) { fields.locked_until = null; fields.failed_count = 0; }
  if (b.password != null) {
    if (self) throw new HttpError(400, '修改自己的密码请使用右上角“修改密码”（需要验证原密码）');
    if (typeof b.password !== 'string') throw new HttpError(400, '密码格式不正确');
    const err = checkPasswordPolicy(b.password, u.username);
    if (err) throw new HttpError(400, err);
    sensitive ||= 'user.reset';
  }
  if (sensitive) {
    if (!b.confirmPassword) throw new HttpError(400, sensitive === 'user.promote' ? '设为管理员需要输入当前登录密码确认' : '重置他人密码需要输入当前登录密码确认');
    await confirmCurrentPassword(ctx, b.confirmPassword, sensitive, '当前登录密码不正确');
  }
  if (b.password != null) {
    fields.pass_hash = await hashPassword(b.password);
    fields.failed_count = 0; fields.locked_until = null; // 管理员重置密码同时解除锁定
    fields.must_change = 1;
    fields.pw_changed_at = Date.now();
  }
  store.updateUser(u.id, fields);
  if (fields.disabled || fields.pass_hash || fields.role) store.deleteUserSessions(u.id, self ? ctx.session.id_hash : '');
  store.audit(ctx.user.username, ctx.ip, 'user.update', { username: u.username, fields: Object.keys(fields).map(f => (f === 'pass_hash' ? 'password' : f)) });
  return json(req, res, 200, { ok: true });
}, { admin: true });
route('DELETE', '/api/admin/users/:id', async (req, res, ctx) => {
  const u = store.userById(ctx.params.id);
  if (!u) throw new HttpError(404, '用户不存在');
  if (u.id === ctx.user.id) throw new HttpError(400, '不能删除自己');
  if (u.role === 'admin' && !u.disabled && store.countAdmins() <= 1) throw new HttpError(400, '至少需要保留一个管理员');
  store.deleteUser(u.id);
  pwFails.delete(u.id);
  store.audit(ctx.user.username, ctx.ip, 'user.delete', { username: u.username });
  return json(req, res, 200, { ok: true });
}, { admin: true });

/* Prometheus 文本格式指标（不含任何密钥与 Key 描述） */
function metricsText() {
  const st = sync.status(), today = todayIn(config.billTz), cycle = today.slice(0, 7);
  const L = [], g = (name, help, rows) => { L.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`); for (const [labels, v] of rows) L.push(`${name}${labels} ${Number.isFinite(v) ? v : 0}`); };
  const lb = o => '{' + Object.entries(o).map(([k, v]) => `${k}="${String(v).replace(/["\\\n]/g, '')}"`).join(',') + '}';
  g('tokentally_info', '版本信息', [[lb({ version: VERSION }), 1]]);
  g('tokentally_provider_configured', '云厂商访问密钥是否已配置', PROVIDER_LIST.map(p => [lb({ provider: p }), secretState(p) === 'ok' ? 1 : 0]));
  const sy = [], ok = [], run = [];
  for (const p of PROVIDER_LIST) for (const k of ['meta', 'bills']) {
    const x = st.providers[p][k];
    sy.push([lb({ provider: p, kind: k }), x.last?.status === 'error' ? 0 : 1]);
    ok.push([lb({ provider: p, kind: k }), x.lastSuccessAt ? Math.floor(x.lastSuccessAt / 1000) : 0]);
    run.push([lb({ provider: p, kind: k }), x.running ? 1 : 0]);
  }
  g('tokentally_sync_last_ok', '最近一次同步是否成功（1 成功/部分成功，0 失败）', sy);
  g('tokentally_sync_last_success_timestamp_seconds', '最近一次成功同步的 Unix 时间', ok);
  g('tokentally_sync_running', '同步任务是否运行中', run);
  const month = store.monthByKey(cycle), byProv = new Map();
  for (const r of month) byProv.set(r.provider, (byProv.get(r.provider) || 0) + (r.cost || 0));
  g('tokentally_cost_month_to_date', '本账期应付金额（元）', [...byProv.entries()].map(([p, v]) => [lb({ provider: p, cycle }), +v.toFixed(4)]));
  const b = store.budgets(), total = [...byProv.values()].reduce((s, v) => s + v, 0);
  if (b.monthly) g('tokentally_budget_usage_ratio', '月度总预算使用率', [[lb({ cycle }), +(total / b.monthly).toFixed(4)]]);
  const keys = store.listApiKeys();
  g('tokentally_api_keys', 'API Key 数量', PROVIDER_LIST.map(p => [lb({ provider: p, state: 'active' }), keys.filter(k => k.provider === p && !k.deleted_at).length]));
  const al = alerts.out();
  g('tokentally_alert_channel_error', '告警渠道最近一次发送是否失败', al.channels.map(c => [lb({ channel: c.name, type: c.type }), c.lastError && (!c.lastSentAt || c.lastErrorAt > c.lastSentAt) ? 1 : 0]));
  g('tokentally_sessions_active', '有效登录会话数', [['', store.countSessions()]]);
  return L.join('\n') + '\n';
}

/* ===================================================================
 * 请求处理
 * =================================================================== */
let proxyWarned = false;
/* ===================================================================
 * 用户操作日志：记录所有用户（含只读用户）的登录、数据查询、配置变更、下载与权限拒绝；页面访问与导出由前端上报。
 * 只按白名单摘取请求中的非敏感字段（密码、密钥、Webhook、Token 一律不记录）；后台轮询（X-Background）不记录
 * =================================================================== */
const OPS = [ // [方法, 路径, 操作代码, 分类]
  ['POST', /^\/api\/logout$/, 'auth.logout', 'auth'], ['POST', /^\/api\/me\/password$/, 'account.password', 'auth'],
  ['GET', /^\/api\/data$/, 'data.query', 'query'],
  ['PUT', /^\/api\/admin\/settings$/, 'settings.update', 'config'], ['POST', /^\/api\/admin\/test$/, 'provider.test', 'config'],
  ['POST', /^\/api\/admin\/sync$/, 'sync.trigger', 'sync'], ['POST', /^\/api\/admin\/aliyun-calls\/discover$/, 'calls.discover', 'config'],
  ['POST', /^\/api\/admin\/aliyun-calls\/preview$/, 'calls.preview', 'config'], ['POST', /^\/api\/admin\/aliyun-calls\/sync$/, 'calls.sync', 'sync'],
  ['PUT', /^\/api\/admin\/budgets$/, 'budget.update', 'config'], ['PUT', /^\/api\/admin\/key-tags$/, 'keytags.update', 'config'], ['PUT', /^\/api\/admin\/key-model-auth$/, 'keyauth.update', 'config'], ['PUT', /^\/api\/admin\/cost-centers$/, 'costcenters.update', 'config'],
  ['PUT', /^\/api\/admin\/alerts$/, 'alert.update', 'alert'], ['POST', /^\/api\/admin\/alerts\/test$/, 'alert.test', 'alert'], ['POST', /^\/api\/admin\/alerts\/report$/, 'alert.report', 'alert'],
  ['PUT', /^\/api\/admin\/smtp$/, 'smtp.update', 'alert'], ['POST', /^\/api\/admin\/smtp\/test$/, 'smtp.test', 'alert'],
  ['POST', /^\/api\/admin\/backups$/, 'backup.create', 'config'], ['POST', /^\/api\/admin\/backups\/download$/, 'backup.download', 'export'],
  ['PUT', /^\/api\/admin\/network$/, 'network.update', 'config'],
  ['POST', /^\/api\/admin\/shares$/, 'share.create', 'config'], ['POST', /^\/api\/admin\/shares\/revoke$/, 'share.revoke', 'config'],
  ['POST', /^\/api\/admin\/users$/, 'user.create', 'user'], ['PUT', /^\/api\/admin\/users\/[^/]+$/, 'user.update', 'user'], ['DELETE', /^\/api\/admin\/users\/[^/]+$/, 'user.delete', 'user'],
];
const SECRET_KEY = /pass|secret|token|webhook|key(secret|value)?$|^confirm|authorization|cookie/i;
const ostr = (v, n = 80) => (v == null ? '' : String(v).replace(/[\u0000-\u001f]/g, ' ').slice(0, n));
/** 请求摘要（白名单）：对象（target）与详情（detail），不含任何敏感值 */
function opDescribe(action, req, ctx, b = req.jsonBody || {}) {
  const q = ctx.url.searchParams;
  switch (action) {
    case 'data.query': return { target: q.get('mode') === 'range' ? `${ostr(q.get('from'), 10)} ~ ${ostr(q.get('to'), 10)}` : `账期 ${ostr(q.get('cycle'), 7) || '本月'}`, detail: null };
    case 'sync.trigger': return { target: b.kind === 'bills' ? '账单' : 'API Key 与业务空间', detail: { provider: ostr(b.provider, 16) || 'all', cycles: Array.isArray(b.cycles) ? b.cycles.slice(0, 18).map(c => ostr(c, 7)) : undefined, force: !!b.force } };
    case 'alert.report': return { target: ostr(b.kind, 16), detail: { send: !!b.send } };
    case 'settings.update': case 'smtp.update': case 'network.update': case 'budget.update': case 'alert.update':
      return { target: null, detail: { fields: Object.keys(b).filter(k => !SECRET_KEY.test(k)).slice(0, 20), ...(action === 'network.update' ? { ipSource: ostr(b.ipSource, 10), hops: b.hops } : {}), ...(action === 'budget.update' ? { monthly: b.monthly ?? null, keys: b.keys && typeof b.keys === 'object' ? Object.keys(b.keys).length : 0, costCenters: b.costCenters && typeof b.costCenters === 'object' ? Object.keys(b.costCenters).length : 0 } : {}) } };
    case 'keytags.update': return { target: null, detail: { count: Array.isArray(b.items) ? b.items.length : 0 } };
    case 'keyauth.update': return { target: ostr(b.provider, 16) || null, detail: { mode: ostr(b.mode, 16), allowAllModels: !!b.allowAllModels, keys: Array.isArray(b.keyIds) ? b.keyIds.length : 0, models: Array.isArray(b.models) ? b.models.length : 0 } };
    case 'costcenters.update': return { target: null, detail: { count: Array.isArray(b.items) ? b.items.length : 0, pinned: ostr(b.pinned, 40) || undefined } };
    case 'backup.download': return { target: ostr(b.name, 120), detail: null };
    case 'share.create': return { target: ostr(b.title, 60) || (b.mode === 'range' ? `${ostr(b.from, 10)} ~ ${ostr(b.to, 10)}` : `账期 ${ostr(b.cycle, 7) || '本月'}`), detail: { days: b.days } };
    case 'share.revoke': return { target: b.all === true ? '全部有效链接' : ostr(b.id, 12), detail: null };
    case 'smtp.test': return { target: ostr(b.to, 200), detail: null };
    case 'provider.test': return { target: ostr(b.provider, 16) || 'aliyun', detail: null };
    case 'user.create': return { target: ostr(b.username, 64), detail: { role: ostr(b.role, 10) } };
    case 'user.update': return { target: null, detail: { fields: Object.keys(b).filter(k => !SECRET_KEY.test(k) || k === 'password').map(k => (k === 'password' ? 'password' : k)).slice(0, 10) } };
    default: return { target: null, detail: null };
  }
}
const sidOf = session => (session?.id_hash ? sha256(session.id_hash).slice(0, 10) : null);
function recordOp(e) { try { store.addOp(e); } catch (err) { if (!recordOp.warned) { recordOp.warned = true; log('写入操作日志失败：' + err.message); } } }
/** 登录（公开接口）：成功与失败都记录；不存在的用户名只记录摘要 */
function recordLogin(req, res, ctx, t0) {
  const name = ostr(req.jsonBody?.username, 64).trim();
  const u = name ? store.userByName(name) : null;
  recordOp({ ts: t0, userId: u?.id, username: u ? u.username : name ? `?${sha256(name.toLowerCase()).slice(0, 8)}` : '?', role: u?.role, ip: ctx.ip, action: res.statusCode < 400 ? 'auth.login' : 'auth.login.fail', category: 'auth', target: null, detail: res.statusCode >= 400 && res.opError ? { error: res.opError } : null, method: 'POST', path: '/api/login', status: res.statusCode, ms: Date.now() - t0, ua: req.headers['user-agent'], source: 'server' });
}

async function handle(req, res) {
  const ip = clientIp(req);
  // 经反向代理访问、却仍按直连识别 IP：登录记录 / 审计 / 白名单 / 限流都会使用代理地址，记录一次提示
  if (!proxyWarned && ipMode().source === 'direct' && peerTrusted(req) && (req.headers['x-forwarded-for'] || req.headers['x-real-ip'])) {
    proxyWarned = true;
    log(`提示：请求经反向代理（${peerOf(req)}）转发，但客户端 IP 来源为“直连”，登录记录与审计中的 IP 将显示为代理地址。请在“系统管理 → 安全与审计 → 客户端 IP 识别”中设置`);
  }
  securityHeaders(req, res);
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return send(req, res, 400, 'Bad Request', 'text/plain'); }
  const p = url.pathname;
  // 健康检查不受 IP 白名单限制（容器 HEALTHCHECK 来自 127.0.0.1），且不返回任何业务信息
  if (p === '/healthz') return send(req, res, 200, 'ok', 'text/plain', { 'Cache-Control': 'no-store' });
  if (p === '/readyz') {
    try { store.q('SELECT 1').get(); return send(req, res, 200, 'ready', 'text/plain', { 'Cache-Control': 'no-store' }); }
    catch { return send(req, res, 503, 'database unavailable', 'text/plain', { 'Cache-Control': 'no-store' }); }
  }
  if (allowList && (!net.isIP(ip) || !allowList.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4'))) return send(req, res, 403, 'Forbidden', 'text/plain; charset=utf-8');
  if (p === '/metrics') {
    if (!config.metricsToken) return send(req, res, 404, 'Not Found', 'text/plain; charset=utf-8');
    if (rateLimited(ip, 120, metricHits)) return send(req, res, 429, 'Too Many Requests', 'text/plain');
    const auth = String(req.headers.authorization || '');
    if (!safeEqual(auth, `Bearer ${config.metricsToken}`)) return send(req, res, 401, 'Unauthorized', 'text/plain', { 'WWW-Authenticate': 'Bearer' });
    return send(req, res, 200, metricsText(), 'text/plain; version=0.0.4; charset=utf-8', { 'Cache-Control': 'no-store' });
  }
  if (!['GET', 'HEAD', 'POST', 'PUT', 'DELETE'].includes(req.method)) return send(req, res, 405, 'Method Not Allowed', 'text/plain', { Allow: 'GET, HEAD, POST, PUT, DELETE' });
  // HEAD 与 GET 走同一路由（响应不带正文）；只读方法不做跨站 / CSRF 校验
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const isStatic = method === 'GET' && (PUBLIC_ROUTES[p] || PRIVATE_ROUTES[p] || MODULE_RE.test(p) || p === '/share');
  // 静态资源（页面与前端模块，带 ETag 缓存）不计入接口限流：多人共用出口 IP 时不能因为加载模块触发 429 导致页面无法启动
  if (!isStatic && rateLimited(ip, config.rateLimitPerMin)) return json(req, res, 429, { error: '请求过于频繁' });

  const token = sessionToken(req);
  // 前端后台轮询带 X-Background: 1，不刷新空闲计时：无人操作的页面会按 SESSION_IDLE_MINUTES 正常过期
  const session = token ? store.getSession(token, config.sessionIdleMinutes * 60_000, req.headers['x-background'] !== '1') : null;

  if (method === 'GET' && PUBLIC_ROUTES[p]) {
    if (p === '/login' && session) { res.writeHead(302, { Location: '/' }); return res.end(); }
    return sendFile(req, res, PUBLIC_ROUTES[p]);
  }
  if (method === 'GET' && PRIVATE_ROUTES[p]) {
    if (!session) { res.writeHead(302, { Location: '/login' }); return res.end(); }
    return sendFile(req, res, PRIVATE_ROUTES[p]);
  }
  if (method === 'GET' && p === '/share') return sendShareShell(req, res);
  if (method === 'GET' && p === '/upgrade') {
    const out = licenseOut();
    return send(req, res, 200, upgradePageHtml({ status: out, buyUrl: out.buyUrl, machineId: out.machineCode }), 'text/html; charset=utf-8');
  }
  if (method === 'GET' && p === '/upgrade.js') {
    return send(req, res, 200, upgradePageJs(), 'application/javascript; charset=utf-8');
  }
  if (method === 'GET' && MODULE_RE.test(p)) {
    // 前端模块：登录会话或有效的分享会话
    if (!session && !shares.session(shareSid(req)).link) return send(req, res, 401, 'Unauthorized', 'text/plain; charset=utf-8');
    if (!fs.existsSync(path.join(PUBLIC_DIR, p.slice(1)))) return send(req, res, 404, 'Not Found', 'text/plain; charset=utf-8');
    return sendFile(req, res, p.slice(1));
  }
  if (!p.startsWith('/api/')) return send(req, res, 404, 'Not Found', 'text/plain; charset=utf-8');

  const r = routes.find(x => x.method === method && x.re.test(p));
  if (!r) return json(req, res, 404, { error: '接口不存在' });
  const ctx = { ip, url, params: p.match(r.re).groups || {}, session };
  const t0 = Date.now();
  if (p === '/api/login' && method === 'POST') res.once('close', () => recordLogin(req, res, ctx, t0));
  else if (session && req.headers['x-background'] !== '1') {
    const spec = OPS.find(o => o[0] === method && o[1].test(p));
    const targetUser = spec && /^user\.(update|delete)$/.test(spec[2]) && ctx.params.id ? store.userById(ctx.params.id)?.username || `#${ostr(ctx.params.id, 12)}` : null;
    res.once('close', () => {
      if (!res.writableFinished) res.statusCode = 499; // 客户端在响应完成前断开（如取消下载）
      const denied = res.statusCode === 403 && !spec;
      if (!spec && !denied) return;
      const d = spec ? opDescribe(spec[2], req, ctx) : { target: `${method} ${p}`, detail: null };
      recordOp({ ts: t0, userId: session.user_id, username: session.username, role: session.role, ip, action: spec ? spec[2] : 'access.denied', category: spec ? spec[3] : 'denied', target: targetUser || d.target,
        detail: res.statusCode >= 400 && res.opError ? { ...(d.detail || {}), error: res.opError } : d.detail, method, path: p, status: res.statusCode, ms: Date.now() - t0, ua: req.headers['user-agent'], sid: sidOf(session) });
    });
  }
  if (method !== 'GET' && !sameOrigin(req)) return json(req, res, 403, { error: '跨站请求被拒绝' });
  if (!r.opts.public) {
    if (!session) return json(req, res, 401, { error: '未登录或会话已过期', code: 'Unauthorized' });
    ctx.user = { id: session.user_id, username: session.username, role: session.role, mustChange: !!session.must_change };
    if (method !== 'GET' && !safeEqual(req.headers['x-csrf-token'] || '', session.csrf)) return json(req, res, 403, { error: 'CSRF 校验失败，请刷新页面', code: 'CsrfFailed' });
    if (ctx.user.mustChange && !r.opts.allowMustChange) return json(req, res, 403, { error: '请先修改初始密码', code: 'MustChangePassword' });
    if (r.opts.admin && ctx.user.role !== 'admin') return json(req, res, 403, { error: '需要管理员权限', code: 'Forbidden' });
  }
  return r.handler(req, res, ctx);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    if (e instanceof HttpError) {
      if (res.headersSent) return res.end();
      // 请求体过大时剩余的请求体由 Node 读取并丢弃（受 requestTimeout 限制）：客户端上传完毕后能收到 413，而不是连接被重置
      return json(req, res, e.status, { error: e.message, code: e.code });
    }
    log('请求处理异常', req.method, req.url, e.stack || e);
    if (!res.headersSent) json(req, res, 500, { error: '服务器内部错误' });
    else res.end();
  });
});
server.requestTimeout = 60_000;
server.headersTimeout = 20_000;
server.keepAliveTimeout = 5_000;
server.listen(config.port, config.host, () => log(`TokenTally 大模型费用分析服务 v${VERSION} 已启动：http://${config.host}:${config.port}  数据目录：${config.dataDir}  账单时区：${config.billTz}`));

server.on('error', e => {
  log(`HTTP 服务启动失败：${e.code === 'EADDRINUSE' ? `端口 ${config.port} 已被占用` : e.code === 'EACCES' ? `没有权限监听端口 ${config.port}` : e.message}`);
  process.exit(1);
});

let exiting = false;
/**
 * 退出：停止接收新请求，等待进行中的请求与告警推送结束后再关闭数据库。
 * 告警推送不能被中途打断：已送达飞书 / 钉钉 / 企业微信的消息必须先记录为“已发送”，否则重启后会再推送一次。
 * 总时限 9 秒（docker stop 默认 10 秒后强制结束）；单条推送最长 15 秒，超时仍未完成时强制退出
 */
const shutdown = async (sig, code = 0) => {
  if (exiting) return;
  exiting = true;
  log(`收到 ${sig}，正在退出…`);
  setTimeout(() => process.exit(code), 9000).unref();
  alerts.stop();
  const closed = new Promise(r => server.close(r));
  server.closeIdleConnections?.();
  const timeout = new Promise(r => setTimeout(r, 8500).unref());
  const drained = alerts.drain(8000).then(ok => { if (!ok) log('告警推送未在 8 秒内完成，强制退出：正在发送的那一条可能在重启后重复推送'); });
  await Promise.race([Promise.all([closed, drained]), timeout]);
  try { store.db.close(); } catch { /* ignore */ }
  process.exit(code);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
// 未处理的异步异常只记录不退出；同步未捕获异常说明状态可能已不一致，记录后优雅退出（由容器 restart 策略拉起）
process.on('unhandledRejection', e => log('未处理的异步异常：', e?.stack || e));
process.on('uncaughtException', e => { log('未捕获异常：', e?.stack || e); shutdown('uncaughtException', 1); });
