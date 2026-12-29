/**
 * 通用大模型供应商与代理商客户端（零第三方依赖，复用统一调用日志与错误解释）：
 *  - DeepSeek（https://api.deepseek.com）：/user/balance + /models，通过余额快照差值自动追踪每日真实消费
 *  - OpenRouter（https://openrouter.ai/api/v1）：支持 Provisioning Key（/keys + /activity 按日×模型精确明细 + /credits）与普通 Key（/key + /credits）
 *  - 通用 OpenAI 兼容代理商（OneAPI / NewAPI / LiteLLM / 硅基流动 / 月之暗面 / 自定义网关）：/models + /dashboard/billing/subscription + /dashboard/billing/usage + /user/balance 回退
 */
import { recordCall } from './calllog.mjs';

export const DEFAULT_DEEPSEEK = { baseUrl: 'https://api.deepseek.com', usdRate: 7.25 };
export const DEFAULT_OPENROUTER = { baseUrl: 'https://openrouter.ai/api/v1', usdRate: 7.25 };
export const DEFAULT_ANTHROPIC = { baseUrl: 'https://api.anthropic.com', version: '2023-06-01', usdRate: 7.25 };
export const DEFAULT_OPENAI_COMPAT = { name: '通用代理网关', protocol: 'openai', baseUrl: '', currency: 'CNY', usdRate: 7.25 };

export class ProviderError extends Error {
  constructor(provider, action, status, code, message) {
    super(`${provider}.${action}: ${code || status}${message ? ' ' + message : ''}`);
    Object.assign(this, { provider, action, status, code: String(code || status), aliMessage: message || '' });
  }
}

export function explainProviderError(provider, e) {
  const c = `${e?.code || ''} ${e?.aliMessage || e?.message || ''}`;
  if (/401|Unauthorized|invalid_api_key|Invalid.*key|Authentication/i.test(c)) return 'API Key 无效、已过期或格式不正确';
  if (/403|Forbidden|Permission|Provisioning/i.test(c)) return '该 Key 缺少接口访问权限';
  if (/429|RateLimit|Too Many/i.test(c)) return '请求触发上游限频，请稍后重试';
  if (/NetworkError|fetch failed|ENOTFOUND|ECONN|timeout/i.test(c)) return `无法连接 ${provider} 接口，请检查容器出网访问或代理地址`;
  return e?.aliMessage || e?.message || '';
}

export function maskSecretKey(k) {
  const s = String(k || '').trim();
  if (s.length <= 10) return s ? s.slice(0, 3) + '****' : '';
  return `${s.slice(0, 6)}****${s.slice(-4)}`;
}

const num = v => { const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };
const trimSlash = u => String(u || '').trim().replace(/\/+$/, '');

async function requestJson(provider, action, url, apiKey, { method = 'GET', body = null, timeoutMs = 30_000, extraHeaders = null, authMode = 'bearer' } = {}) {
  const t0 = Date.now();
  const entry = { ts: t0, provider, product: provider, action, query: '', status: 0, ms: 0, ok: false, code: '', message: '', requestId: '' };
  const headers = { Accept: 'application/json', 'User-Agent': 'tokentally/1.13', ...(extraHeaders || {}) };
  if (apiKey) {
    if (authMode === 'anthropic') headers['x-api-key'] = apiKey;
    else headers.Authorization = `Bearer ${apiKey}`;
  }
  if (body != null) headers['Content-Type'] = 'application/json';
  let res, text;
  try {
    res = await fetch(url, { method, headers, ...(body != null ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs) });
    text = await res.text();
  } catch (e) {
    Object.assign(entry, { ms: Date.now() - t0, code: 'NetworkError', message: e.cause?.code || e.message });
    recordCall(entry);
    throw new ProviderError(provider, action, 0, 'NetworkError', entry.message);
  }
  let json = null, parsed = true;
  try { json = JSON.parse(text); } catch { parsed = false; }
  const ok = parsed && res.ok && json && typeof json === 'object' && !json.error;
  const errObj = json?.error;
  const errCode = typeof errObj === 'object' ? (errObj.code || errObj.type || res.status) : (errObj || res.status);
  const errMsg = typeof errObj === 'object' ? (errObj.message || '') : (json?.message || (!parsed ? `非 JSON 响应（HTTP ${res.status}）` : ''));
  Object.assign(entry, {
    ms: Date.now() - t0, status: res.status, ok,
    code: ok ? '' : String(errCode),
    message: ok ? '' : String(errMsg).slice(0, 240),
    requestId: res.headers.get('x-request-id') || '',
  });
  recordCall(entry);
  if (!ok) throw new ProviderError(provider, action, res.status, entry.code, entry.message);
  return json;
}

/* ===================================================================
 * 1. DeepSeek 官方客户端
 * =================================================================== */
export class DeepSeekClient {
  constructor({ apiKey, baseUrl = DEFAULT_DEEPSEEK.baseUrl, usdRate = DEFAULT_DEEPSEEK.usdRate }) {
    this.apiKey = apiKey;
    this.baseUrl = trimSlash(baseUrl || DEFAULT_DEEPSEEK.baseUrl);
    this.usdRate = Number(usdRate) > 0 ? Number(usdRate) : DEFAULT_DEEPSEEK.usdRate;
    this.calls = 0;
  }
  async getBalance() {
    this.calls++;
    return requestJson('deepseek', 'GetBalance', `${this.baseUrl}/user/balance`, this.apiKey);
  }
  async listModels() {
    this.calls++;
    const r = await requestJson('deepseek', 'ListModels', `${this.baseUrl}/models`, this.apiKey);
    return Array.isArray(r.data) ? r.data : [];
  }
}

/* ===================================================================
 * 2. OpenRouter 客户端（兼容 Provisioning Key 与普通 API Key）
 * =================================================================== */
export class OpenRouterClient {
  constructor({ apiKey, baseUrl = DEFAULT_OPENROUTER.baseUrl, usdRate = DEFAULT_OPENROUTER.usdRate }) {
    this.apiKey = apiKey;
    this.baseUrl = trimSlash(baseUrl || DEFAULT_OPENROUTER.baseUrl);
    this.usdRate = Number(usdRate) > 0 ? Number(usdRate) : DEFAULT_OPENROUTER.usdRate;
    this.calls = 0;
  }
  async getCredits() {
    this.calls++;
    const r = await requestJson('openrouter', 'GetCredits', `${this.baseUrl}/credits`, this.apiKey);
    return r.data || r;
  }
  async listKeys() {
    this.calls++;
    const r = await requestJson('openrouter', 'ListKeys', `${this.baseUrl}/keys`, this.apiKey);
    return Array.isArray(r.data) ? r.data : [];
  }
  async getCurrentKey() {
    this.calls++;
    const r = await requestJson('openrouter', 'GetKey', `${this.baseUrl}/key`, this.apiKey);
    return r.data || r;
  }
  async getActivity() {
    this.calls++;
    const r = await requestJson('openrouter', 'GetActivity', `${this.baseUrl}/activity`, this.apiKey);
    return Array.isArray(r.data) ? r.data : [];
  }
  async listModels() {
    this.calls++;
    const r = await requestJson('openrouter', 'ListModels', `${this.baseUrl}/models`, this.apiKey);
    return Array.isArray(r.data) ? r.data : [];
  }
}

/* ===================================================================
 * 3. Anthropic（Claude 官方 Admin API / 普通 API Key / Anthropic 协议代理）
 * =================================================================== */
export class AnthropicClient {
  constructor({ apiKey, baseUrl = DEFAULT_ANTHROPIC.baseUrl, version = DEFAULT_ANTHROPIC.version, usdRate = DEFAULT_ANTHROPIC.usdRate }) {
    this.apiKey = apiKey;
    this.baseUrl = trimSlash(baseUrl || DEFAULT_ANTHROPIC.baseUrl);
    this.version = String(version || DEFAULT_ANTHROPIC.version).trim() || DEFAULT_ANTHROPIC.version;
    this.usdRate = Number(usdRate) > 0 ? Number(usdRate) : DEFAULT_ANTHROPIC.usdRate;
    this.calls = 0;
  }
  _v1(p) {
    return /\/v\d+$/i.test(this.baseUrl) ? `${this.baseUrl}${p}` : `${this.baseUrl}/v1${p}`;
  }
  _req(action, pathWithQuery) {
    this.calls++;
    return requestJson('anthropic', action, this._v1(pathWithQuery), this.apiKey, {
      authMode: 'anthropic',
      extraHeaders: { 'anthropic-version': this.version },
    });
  }
  async listModels() {
    const r = await this._req('ListModels', '/models?limit=100');
    return Array.isArray(r.data) ? r.data : [];
  }
  async listWorkspaces() {
    const out = [];
    let after = '';
    for (let i = 0; i < 20; i++) {
      const qs = `include_default=true&limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ''}`;
      const r = await this._req('ListWorkspaces', `/organizations/workspaces?${qs}`);
      const items = Array.isArray(r.data) ? r.data : [];
      out.push(...items);
      if (!r.has_more || !r.last_id || !items.length) break;
      after = r.last_id;
    }
    return out;
  }
  async listApiKeys() {
    const out = [];
    let after = '';
    for (let i = 0; i < 50; i++) {
      const qs = `limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ''}`;
      const r = await this._req('ListApiKeys', `/organizations/api_keys?${qs}`);
      const items = Array.isArray(r.data) ? r.data : [];
      out.push(...items);
      if (!r.has_more || !r.last_id || !items.length) break;
      after = r.last_id;
    }
    return out;
  }
  async getUsageReport(startingAt, endingAt) {
    const out = [];
    let page = '';
    for (let i = 0; i < 50; i++) {
      const qs = `starting_at=${encodeURIComponent(startingAt)}&ending_at=${encodeURIComponent(endingAt)}&bucket_width=1d&group_by[]=api_key_id&group_by[]=model&group_by[]=workspace_id${page ? `&page=${encodeURIComponent(page)}` : ''}`;
      const r = await this._req('GetUsageReport', `/organizations/usage_report/messages?${qs}`);
      const items = Array.isArray(r.data) ? r.data : [];
      out.push(...items);
      if (!r.has_more || !r.next_page || !items.length) break;
      page = r.next_page;
    }
    return out;
  }
  async getCostReport(startingAt, endingAt) {
    const out = [];
    let page = '';
    for (let i = 0; i < 50; i++) {
      const qs = `starting_at=${encodeURIComponent(startingAt)}&ending_at=${encodeURIComponent(endingAt)}&bucket_width=1d&group_by[]=workspace_id&group_by[]=description${page ? `&page=${encodeURIComponent(page)}` : ''}`;
      const r = await this._req('GetCostReport', `/organizations/cost_report?${qs}`);
      const items = Array.isArray(r.data) ? r.data : [];
      out.push(...items);
      if (!r.has_more || !r.next_page || !items.length) break;
      page = r.next_page;
    }
    return out;
  }
}

/* ===================================================================
 * 4. 通用兼容代理商 / 网关客户端（支持 OpenAI 协议 & Anthropic 协议）
 *    适配 OneAPI / NewAPI / LiteLLM / 硅基流动 / 月之暗面 / 智谱 / Claude 中转等
 * =================================================================== */
export class OpenAICompatClient {
  constructor({ apiKey, baseUrl, name = DEFAULT_OPENAI_COMPAT.name, protocol = 'openai', currency = 'CNY', usdRate = DEFAULT_OPENAI_COMPAT.usdRate }) {
    this.apiKey = apiKey;
    this.baseUrl = trimSlash(baseUrl);
    this.name = String(name || DEFAULT_OPENAI_COMPAT.name).trim() || DEFAULT_OPENAI_COMPAT.name;
    this.protocol = protocol === 'anthropic' ? 'anthropic' : 'openai';
    this.currency = currency === 'USD' ? 'USD' : 'CNY';
    this.usdRate = Number(usdRate) > 0 ? Number(usdRate) : DEFAULT_OPENAI_COMPAT.usdRate;
    this.calls = 0;
  }
  _v1(p) {
    return /\/v\d+$/i.test(this.baseUrl) ? `${this.baseUrl}${p}` : `${this.baseUrl}/v1${p}`;
  }
  _opts() {
    return this.protocol === 'anthropic'
      ? { authMode: 'anthropic', extraHeaders: { 'anthropic-version': DEFAULT_ANTHROPIC.version } }
      : { authMode: 'bearer' };
  }
  async listModels() {
    this.calls++;
    const r = await requestJson('openai_compat', 'ListModels', this._v1('/models'), this.apiKey, this._opts());
    return Array.isArray(r.data) ? r.data : [];
  }
  async getSubscription() {
    this.calls++;
    return requestJson('openai_compat', 'GetSubscription', this._v1('/dashboard/billing/subscription'), this.apiKey, this._opts());
  }
  async getUsage(startDate, endDate) {
    this.calls++;
    const qs = `start_date=${encodeURIComponent(startDate)}&end_date=${encodeURIComponent(endDate)}`;
    return requestJson('openai_compat', 'GetUsage', `${this._v1('/dashboard/billing/usage')}?${qs}`, this.apiKey, this._opts());
  }
  async getUserBalance() {
    this.calls++;
    const root = this.baseUrl.replace(/\/v\d+$/i, '');
    return requestJson('openai_compat', 'GetBalance', `${root}/user/balance`, this.apiKey, this._opts());
  }
}

/** 构造统一格式的单条 bill_line */
export function makeBillRow({
  day, provider, apiKeyId, workspaceId, model, io = 'input_token',
  tokens = null, cost = 0, gross = null, currency = 'CNY', productDetail = '', alloc = 0,
}) {
  const g = gross == null ? cost : gross;
  return {
    day, instance_id: `${provider}:${apiKeyId}:${model}`, api_key_id: apiKeyId, workspace_id: workspaceId,
    model, io, channel: 'api', stop_flag: '', kind: 'inference',
    billing_item: io === 'output_token' ? '输出 Token' : io === 'thinking_output_token' ? '思考输出 Token' : io === 'input_token' ? '输入 Token' : '按量费用',
    billing_item_code: io, commodity_code: provider, product_detail: productDetail || provider,
    usage: tokens, usage_unit: tokens != null ? 'tokens' : '', tokens,
    list_price: '', list_price_unit: '',
    gross: num(g), pretax: num(cost), after_discount: num(cost),
    invoice_discount: Math.max(0, num(g) - num(cost)), coupons: 0, cash_coupons: 0, prepaid: 0,
    resource_pkg: '', currency, region: '', item: 'API 调用', subscription_type: '按量计费', alloc,
  };
}

/** OpenRouter /activity 记录 → 归一化日账单行 + 用量行（美元自动按汇率折算为 CNY 便于统一汇总） */
export function openrouterActivityRows(activity, { usdRate = 7.25, workspaceId = 'or:default', apiKeyId = 'or:account' } = {}) {
  const bills = [];
  const usage = [];
  for (const it of activity || []) {
    const day = String(it.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const model = String(it.model || it.model_permaslug || '(未知模型)');
    const costCny = num(it.usage) * usdRate;
    const pTok = num(it.prompt_tokens);
    const cTok = num(it.completion_tokens);
    const rTok = num(it.reasoning_tokens);
    const reqs = num(it.requests);
    const totalTok = pTok + cTok + rTok;

    if (totalTok > 0 || reqs > 0) {
      usage.push({
        day, api_key_id: apiKeyId, model,
        input_tokens: pTok, output_tokens: cTok + rTok, cache_tokens: 0,
        total_tokens: totalTok, requests: reqs, fails: 0,
      });
    }
    if (totalTok > 0) {
      const inRatio = pTok / totalTok;
      const outRatio = (cTok + rTok) / totalTok;
      if (pTok > 0) bills.push(makeBillRow({ day, provider: 'openrouter', apiKeyId, workspaceId, model, io: 'input_token', tokens: pTok, cost: costCny * inRatio, productDetail: 'OpenRouter' }));
      if (cTok > 0) bills.push(makeBillRow({ day, provider: 'openrouter', apiKeyId, workspaceId, model, io: 'output_token', tokens: cTok, cost: costCny * (cTok / totalTok), productDetail: 'OpenRouter' }));
      if (rTok > 0) bills.push(makeBillRow({ day, provider: 'openrouter', apiKeyId, workspaceId, model, io: 'thinking_output_token', tokens: rTok, cost: costCny * (rTok / totalTok), productDetail: 'OpenRouter' }));
      if (!pTok && !cTok && !rTok && costCny > 0) bills.push(makeBillRow({ day, provider: 'openrouter', apiKeyId, workspaceId, model, io: '', tokens: null, cost: costCny, productDetail: 'OpenRouter' }));
      void outRatio;
    } else if (costCny > 0) {
      bills.push(makeBillRow({ day, provider: 'openrouter', apiKeyId, workspaceId, model, io: '', tokens: null, cost: costCny, productDetail: 'OpenRouter' }));
    }
  }
  return { bills, usage };
}

/**
 * Anthropic Admin API（usage_report/messages + cost_report）→ 归一化账单行与用量行
 * - cost_report 的 amount 字段为美分字符串（如 "123.45" 表示 $1.2345），除以 100 乘以汇率得 CNY
 * - 若同时有 usage_report（按 Key × Model × Day），按同日同工作空间 Token 占比把费用精确分摊到 Key 与模型
 */
export function anthropicReportsToRows(usageBuckets, costBuckets, { usdRate = 7.25 } = {}) {
  const usage = [];
  const usageByDayWs = new Map();
  for (const b of usageBuckets || []) {
    const day = String(b.starting_at || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    for (const r of b.results || []) {
      const apiKeyId = r.api_key_id ? 'ant:' + String(r.api_key_id) : 'ant:default';
      const workspaceId = r.workspace_id ? 'ant:' + String(r.workspace_id) : 'ant:default';
      const model = String(r.model || 'claude');
      const uncached = num(r.uncached_input_tokens);
      const cacheRead = num(r.cache_read_input_tokens);
      const cacheCreate = num(r.cache_creation?.ephemeral_5m_input_tokens) + num(r.cache_creation?.ephemeral_1h_input_tokens) + num(r.cache_creation_input_tokens);
      const inputTok = uncached + cacheRead + cacheCreate;
      const outputTok = num(r.output_tokens);
      const totalTok = inputTok + outputTok;
      if (!totalTok) continue;
      const u = { day, api_key_id: apiKeyId, workspace_id: workspaceId, model, uncached, cacheRead, cacheCreate, input_tokens: inputTok, output_tokens: outputTok, cache_tokens: cacheRead, total_tokens: totalTok, requests: 0, fails: 0 };
      usage.push(u);
      const k = `${day}|${workspaceId}`;
      if (!usageByDayWs.has(k)) usageByDayWs.set(k, []);
      usageByDayWs.get(k).push(u);
    }
  }

  const bills = [];
  for (const b of costBuckets || []) {
    const day = String(b.starting_at || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    for (const r of b.results || []) {
      // Anthropic cost_report amount 单位为美分（decimal string in cents）
      const costCny = (num(r.amount) / 100) * usdRate;
      if (costCny <= 0) continue;
      const workspaceId = r.workspace_id ? 'ant:' + String(r.workspace_id) : 'ant:default';
      const model = String(r.model || r.description || 'claude');
      const cands = usageByDayWs.get(`${day}|${workspaceId}`) || [];
      const totW = cands.reduce((s, u) => s + u.total_tokens, 0);
      if (cands.length && totW > 0) {
        let acc = 0;
        cands.forEach((u, i) => {
          const last = i === cands.length - 1;
          const shareCost = last ? costCny - acc : costCny * (u.total_tokens / totW);
          acc += shareCost;
          const io = String(r.token_type || '').includes('output') ? 'output_token' : String(r.token_type || '').includes('cache_read') ? 'input_token_cache' : String(r.token_type || '').includes('cache_creation') ? 'input_token_cache_creation' : 'input_token';
          bills.push(makeBillRow({ day, provider: 'anthropic', apiKeyId: u.api_key_id, workspaceId, model: u.model, io, tokens: io === 'output_token' ? u.output_tokens : io === 'input_token_cache' ? u.cacheRead : io === 'input_token_cache_creation' ? u.cacheCreate : u.uncached, cost: shareCost, productDetail: 'Anthropic Claude', alloc: 1 }));
        });
      } else {
        bills.push(makeBillRow({ day, provider: 'anthropic', apiKeyId: 'ant:default', workspaceId, model, io: '', tokens: null, cost: costCny, productDetail: 'Anthropic Claude' }));
      }
    }
  }

  // 若仅有 usage_report（暂无 cost_report），也保留 Token 用量行以便流量拓扑与 Token 趋势展示
  if (!bills.length && usage.length) {
    for (const u of usage) {
      if (u.uncached > 0) bills.push(makeBillRow({ day: u.day, provider: 'anthropic', apiKeyId: u.api_key_id, workspaceId: u.workspace_id, model: u.model, io: 'input_token', tokens: u.uncached, cost: 0, productDetail: 'Anthropic Claude' }));
      if (u.cacheRead > 0) bills.push(makeBillRow({ day: u.day, provider: 'anthropic', apiKeyId: u.api_key_id, workspaceId: u.workspace_id, model: u.model, io: 'input_token_cache', tokens: u.cacheRead, cost: 0, productDetail: 'Anthropic Claude' }));
      if (u.output_tokens > 0) bills.push(makeBillRow({ day: u.day, provider: 'anthropic', apiKeyId: u.api_key_id, workspaceId: u.workspace_id, model: u.model, io: 'output_token', tokens: u.output_tokens, cost: 0, productDetail: 'Anthropic Claude' }));
    }
  }
  return { bills, usage };
}
