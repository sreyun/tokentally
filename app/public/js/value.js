/* =========================================================================
 * 零配置价值收益、效率增长与 AI 运营健康度引擎（面向信息中心 / 高管视角）
 * 全部指标直接由已同步的真实账单、用量与 Key 元数据自动推算，无需任何人工配置。
 * ========================================================================= */
import {
  esc, state, money, moneyShort, tokFmt, pct, sum, metricVal, aggregate, aggAll, sortedAggs,
  DIMS, NONE_KEY, keyObj, keyShort, totalTokens, filterLines, forecastOf, budgetOf,
  activeFilterCount, addDays, daysBetween,
} from './core.js';
import { cacheSavings } from './insights.js';
import { computeFindings } from './views/governance.js';

/**
 * 行业保守折算基准（透明展示在页面提示中，无需人工配置）：
 * - 每 8,000 输出 tokens ≈ 约 6,000 中文字符 / 400 行代码 ≈ 1 小时人工撰写/研发/分析产出
 * - 每 80,000 非缓存输入 tokens ≈ 1 小时人工文档阅读/信息检索工时
 * - 综合人力成本基准：¥1,000 / 人·天（8 小时）
 */
export const VALUE_BENCHMARK = {
  outTokensPerHour: 8000,
  inTokensPerHour: 80000,
  hoursPerDay: 8,
  cnyPerPersonDay: 1000,
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** 计算本期 AI 价值收益、效率增长、健康度评分与零配置提效机会 */
export function computeExecutiveValue() {
  const p = state.data.period;
  const lines = filterLines();
  const prevLines = filterLines(state.prev);
  const daily = filterLines(state.daily);
  const cur = aggAll(lines);
  const prev = aggAll(prevLines);

  const tokens = totalTokens(cur);
  const pTokens = totalTokens(prev);
  const nonCacheIn = Math.max(0, cur.tIn - cur.tCache);
  const pNonCacheIn = Math.max(0, prev.tIn - prev.tCache);

  // 1. 直接成本节流：缓存命中估算节省 + 折扣与优惠券/资源包抵扣
  const cacheSaved = cacheSavings(lines);
  const discountSaved = Math.max(0, cur.gross - cur.pretax);
  const totalSaved = cacheSaved + discountSaved;
  const savingsBase = cur.gross + cacheSaved;
  const savingsRate = savingsBase > 0 ? totalSaved / savingsBase : 0;

  // 2. AI 生产力折算（等效工时、等效人天、等效人力产值、ROI 倍数）
  const outHours = cur.tOut / VALUE_BENCHMARK.outTokensPerHour;
  const inHours = nonCacheIn / VALUE_BENCHMARK.inTokensPerHour;
  const totalHours = outHours + inHours;
  const personDays = totalHours / VALUE_BENCHMARK.hoursPerDay;
  const estValue = personDays * VALUE_BENCHMARK.cnyPerPersonDay;

  const pOutHours = prev.tOut / VALUE_BENCHMARK.outTokensPerHour;
  const pInHours = pNonCacheIn / VALUE_BENCHMARK.inTokensPerHour;
  const pPersonDays = (pOutHours + pInHours) / VALUE_BENCHMARK.hoursPerDay;

  // 投入基数：优先用实际应付；若全额被优惠券抵扣（应付为 0）则用原价作为投入参考
  const spendBasis = cur.pretax > 0.005 ? cur.pretax : cur.gross;
  const roi = spendBasis > 0.005 && estValue > 0 ? estValue / spendBasis : null;
  const pSpendBasis = prev.pretax > 0.005 ? prev.pretax : prev.gross;
  const pRoi = pSpendBasis > 0.005 && pPersonDays > 0 ? (pPersonDays * VALUE_BENCHMARK.cnyPerPersonDay) / pSpendBasis : null;

  // 3. 效率增长指标
  const perM = tokens ? (cur.cost / tokens) * 1e6 : null;
  const pPerM = pTokens ? (prev.cost / pTokens) * 1e6 : null;
  const unitCostDrop = perM != null && pPerM ? (pPerM - perM) / pPerM : null; // 正值表示降本增效
  const hit = cur.tIn ? cur.tCache / cur.tIn : null;
  const pHit = prev.tIn ? prev.tCache / prev.tIn : null;
  const hitDeltaPp = hit != null && pHit != null ? (hit - pHit) * 100 : null;
  const outputGrowth = pPersonDays > 0 ? (personDays - pPersonDays) / pPersonDays : null;

  // 4. 资产活跃度与权限收敛度
  const byKey = aggregate(lines, DIMS.key.of);
  const usedKey = a => a.cost > 0 || a.gross >= 0.005 || totalTokens(a) > 0;
  const activeKeyIds = new Set([...byKey.values()].filter(a => usedKey(a) && a.key !== NONE_KEY).map(a => a.key));
  const liveKeys = [...state.apiKeys.values()].filter(k => k.source === 'api' && k.disabled !== true);
  const activeRate = liveKeys.length ? activeKeyIds.size / liveKeys.length : (activeKeyIds.size ? 1 : 0);
  const broadKeys = liveKeys.filter(k => k.authType === 'All' || k.allowAllModels);
  const restrictedRate = liveKeys.length ? (liveKeys.length - broadKeys.length) / liveKeys.length : 1;

  // 5. 四维 AI 运营健康度评分（每维 0–25 分，总分 0–100）
  const findings = computeFindings();
  const highFindings = findings.filter(f => f.severity === 'high').length;
  const medFindings = findings.filter(f => f.severity === 'medium').length;

  // 5a. 成本可控度（25）：有预算按预算执行，无预算按日均波动稳定性自动评估
  let costScore = 22;
  const budget = p.mode === 'month' && !activeFilterCount() ? budgetOf() : null;
  const fc = state.daily.length ? forecastOf(daily, l => l.pretax) : null;
  if (budget) {
    const ratio = (fc ? fc.value : cur.pretax) / budget;
    if (ratio <= 0.85) costScore = 25;
    else if (ratio <= 1.0) costScore = 20;
    else if (ratio <= 1.2) costScore = 12;
    else costScore = 6;
  } else if (daily.length >= 4) {
    const dm = new Map();
    for (const l of daily) dm.set(l.date, (dm.get(l.date) || 0) + (l.gross || 0));
    const vals = [...dm.values()];
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
    const cv = mean > 0 ? sd / mean : 0;
    costScore = clamp(Math.round(25 - cv * 8), 10, 25);
  }
  if (!state.lines.length) costScore = 20;

  // 5b. 算力能效（25）：缓存命中率 + 单位成本趋势
  let effScore = 15;
  if (hit != null) effScore = clamp(Math.round(12 + hit * 18), 10, 25);
  if (unitCostDrop != null && unitCostDrop > 0.05) effScore = clamp(effScore + 3, 0, 25);
  else if (unitCostDrop != null && unitCostDrop < -0.25) effScore = clamp(effScore - 3, 8, 25);

  // 5c. 安全与合规（25）：权限收敛 + 零高危风险
  let secScore = Math.round(12 + restrictedRate * 13);
  secScore = clamp(secScore - highFindings * 6 - Math.min(4, medFindings), 4, 25);

  // 5d. 资产利用率（25）：活跃 Key 占比
  const utilScore = liveKeys.length ? clamp(Math.round(10 + activeRate * 15), 8, 25) : 20;

  const healthScore = clamp(costScore + effScore + secScore + utilScore, 0, 100);
  const healthGrade = healthScore >= 85
    ? { label: '卓越运行', cls: 'good', color: 'var(--good-ink)' }
    : healthScore >= 70
      ? { label: '健康可控', cls: 'info', color: 'var(--accent-text)' }
      : healthScore >= 55
        ? { label: '待优化', cls: 'warn', color: 'var(--warn-ink)' }
        : { label: '重点预警', cls: 'bad', color: 'var(--crit-ink)' };

  const healthDims = [
    { key: 'cost', label: '成本可控', score: costScore, max: 25, tip: budget ? '基于月度预算达成率' : '基于日消费平稳度自动评估' },
    { key: 'eff', label: '算力能效', score: effScore, max: 25, tip: '基于缓存命中率与单位成本趋势' },
    { key: 'sec', label: '安全合规', score: secScore, max: 25, tip: '基于模型最小权限收敛度与治理风险' },
    { key: 'util', label: '资产利用', score: utilScore, max: 25, tip: '基于活跃 API Key 利用率' },
  ];

  // 6. 零配置智能提效机会（自动估算潜在可省资金）
  const opportunities = [];
  let potentialSavings = 0;

  // 6a. 缓存提升潜力：若当前缓存命中率 < 45%，估算提升至 45% 可节省的输入费用（按缓存命中平均省 75% 输入单价估算）
  if (cur.tIn > 1e5 && (hit ?? 0) < 0.45) {
    const inCost = sum(lines.filter(l => l.ioi.dir === 'in' && !l.ioi.cache), metricVal);
    const gap = 0.45 - (hit ?? 0);
    const estSave = inCost * gap * 0.75;
    if (estSave >= 1) {
      potentialSavings += estSave;
      opportunities.push({
        kind: 'cache',
        title: `提升提示词缓存命中率（当前 ${((hit ?? 0) * 100).toFixed(1)}% → 目标 45%）`,
        impact: `预计可省 ${moneyShort(estSave)}`,
        go: '#/models',
        action: '查看模型缓存',
      });
    }
  }

  // 6b. 峰时错峰潜力
  const peakCost = sum(lines.filter(l => l.ioi.time === 'peak'), metricVal);
  const offCost = sum(lines.filter(l => l.ioi.time === 'offpeak'), metricVal);
  if (peakCost > 10 && peakCost / (peakCost + offCost || 1) > 0.55) {
    const estSave = peakCost * 0.25;
    potentialSavings += estSave;
    opportunities.push({
      kind: 'time',
      title: `离线/批处理任务错峰至闲时（峰时占比 ${pct(peakCost, peakCost + offCost)}）`,
      impact: `预计可省 ${moneyShort(estSave)}`,
      go: '#/detail',
      action: '查看分时明细',
    });
  }

  // 6c. 权限收敛机会（直接联动模型授权功能！）
  if (broadKeys.length > 0) {
    opportunities.push({
      kind: 'auth',
      title: `${broadKeys.length} 个在用 Key 拥有“全部模型”权限，存在高价模型误调用风险`,
      impact: '建议按需收敛',
      authIds: broadKeys.map(k => k.apiKeyId),
      action: '一键批量授权',
    });
  }

  // 6d. 闲置 Key 清理
  const idleBefore = addDays(state.today, -30);
  const idleKeys = liveKeys.filter(k => {
    const act = state.keyActivity.get(k.apiKeyId);
    const age = k.gmtCreate ? Math.floor((Date.now() - Number(k.gmtCreate)) / 864e5) : 99;
    return age >= 30 && (!act?.lastDay || act.lastDay < idleBefore);
  });
  if (idleKeys.length > 0) {
    opportunities.push({
      kind: 'idle',
      title: `${idleKeys.length} 个启用中 Key 近 30 天零调用，建议回收降低泄露面`,
      impact: '安全减面',
      go: '#/governance',
      action: '前往治理',
    });
  }

  // 7. 高管每日速览（自动生成 3 条自然语言核心结论）
  const topKey = sortedAggs(byKey)[0];
  const byModel = aggregate(lines, DIMS.model.of);
  const topModel = sortedAggs(byModel)[0];
  const brief = [];

  if (!state.lines.length) {
    brief.push({ tag: '状态', tone: 'info', html: '当前统计周期暂无账单数据，接入云厂商密钥并完成首次同步后将自动呈现端到端算力链路与价值报告。' });
  } else {
    const calDays = Math.max(1, daysBetween(p.from, p.to < state.today ? p.to : state.today));
    brief.push({
      tag: '算力规模',
      tone: 'blue',
      html: `本期共调度 <b>${esc(tokFmt(tokens))} tokens</b>（日均 <b>${esc(tokFmt(tokens / calDays))}</b>），覆盖 <b>${activeKeyIds.size}</b> 个活跃 Key 与 <b>${byModel.size}</b> 个模型；主力由 <b>${esc(topModel?.key || '—')}</b>${topKey ? ` 与 <b>${esc(keyShort(topKey.key))}</b>` : ''} 驱动。`,
    });

    const roiText = roi != null ? `估算投入产出比 <b>${roi >= 100 ? roi.toFixed(0) : roi.toFixed(1)}×</b>，` : '';
    const saveText = totalSaved >= 0.01 ? `通过缓存与折扣累计直接节流 <b>${esc(moneyShort(totalSaved))}</b>（省钱率 ${(savingsRate * 100).toFixed(1)}%）。` : '建议结合提示词缓存进一步降低推理成本。';
    brief.push({
      tag: '价值产出',
      tone: 'good',
      html: `AI 推理累计折算等效生产力 <b>${personDays >= 10 ? personDays.toFixed(0) : personDays.toFixed(1)} 人·天</b>（约 <b>${esc(moneyShort(estValue))}</b> 人力价值），${roiText}${saveText}`,
    });

    if (highFindings > 0) {
      brief.push({
        tag: '优先关注',
        tone: 'bad',
        html: `检测到 <b>${highFindings} 项高风险</b>治理事项（含超预算或异常计费），建议立即核查。`,
        go: '#/governance',
        goLabel: '立即治理',
      });
    } else if (opportunities[0]) {
      const op = opportunities[0];
      brief.push({
        tag: '提效建议',
        tone: 'warn',
        html: `${esc(op.title)}（<b>${esc(op.impact)}</b>）。`,
        ...(op.authIds ? { authIds: op.authIds, goLabel: op.action } : { go: op.go, goLabel: op.action }),
      });
    } else {
      brief.push({
        tag: '运行态势',
        tone: 'good',
        html: '各项成本、能效与权限指标均处于健康区间，无高危风险。',
      });
    }
  }

  return {
    tokens, pTokens, spendBasis,
    cacheSaved, discountSaved, totalSaved, savingsRate,
    personDays, pPersonDays, estValue, roi, pRoi, outputGrowth,
    perM, pPerM, unitCostDrop, hit, pHit, hitDeltaPp,
    activeKeys: activeKeyIds.size, liveKeys: liveKeys.length, activeRate,
    broadKeys: broadKeys.length,
    healthScore, healthGrade, healthDims,
    potentialSavings, opportunities, brief,
  };
}
