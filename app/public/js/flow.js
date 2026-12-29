/* =========================================================================
 * 端到端 AI 算力链路与价值流向全景图（交互式发光 SVG Sankey + 动态光子流）
 * 链路：云算力供给 → 业务单元（成本中心/业务空间） → 大模型矩阵 → 价值产出
 * 零配置：自动根据当前筛选数据构建节点与流向，支持「算力流 / 资金流」切换与下钻。
 * ========================================================================= */
import {
  esc, state, ui, app, money, moneyShort, tokFmt, pct, sum, metricVal,
  DIMS, PROVIDERS, wsName, hasTags, NO_WS, NO_CC, groupHash, totalTokens,
} from './core.js';

const STAGE_TITLES = [
  { key: 'prov', title: '01 · 算力供给源', sub: '多云与代理网关' },
  { key: 'org', title: '02 · 业务单元', sub: '部门 / 业务空间' },
  { key: 'model', title: '03 · 大模型矩阵', sub: '主力推理引擎' },
  { key: 'out', title: '04 · 价值与效能出口', sub: '产出与节流转化' },
];

const OUT_NODES = {
  output: { label: 'AI 内容与代码产出', sub: '输出 Token 转化', color: '#10b981' },
  input: { label: '知识理解与上下文', sub: '输入推理处理', color: '#38bdf8' },
  cache: { label: '缓存命中节流', sub: '复用上下文省钱', color: '#818cf8' },
  other: { label: '向量检索与多模态', sub: 'Embedding / 扩展', color: '#c084fc' },
};

const PROV_COLORS = {
  aliyun: '#38bdf8',
  tencent: '#2dd4bf',
  deepseek: '#6366f1',
  openrouter: '#a855f7',
  anthropic: '#fb923c',
  openai_compat: '#f59e0b',
};

function outBucket(l) {
  if (l.ioi.dir === 'out') return 'output';
  if (l.ioi.dir === 'in' && l.ioi.cache === 'hit') return 'cache';
  if (l.ioi.dir === 'in') return 'input';
  return 'other';
}

function topNMap(map, limit, otherKey, otherLabel) {
  const arr = [...map.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const keep = new Set(arr.slice(0, limit).map(x => x[0]));
  const hasOther = arr.length > limit;
  return { keep, hasOther, otherKey, otherLabel };
}

/** 渲染 4 阶段端到端动态算力与价值流向图 */
export function renderFlowTopology(el, lines, { mode = 'tokens', valueStats = null } = {}) {
  if (!el) return;
  const isTok = mode === 'tokens';
  const valOf = l => (isTok ? Math.max(0, l.tokens || 0) : Math.max(0, metricVal(l) || 0));
  const fmt = v => (isTok ? tokFmt(v) : moneyShort(v));
  const fmtFull = v => (isTok ? `${tokFmt(v)} tokens` : money(v));

  const valid = (lines || []).filter(l => valOf(l) > 0);
  const total = sum(valid, valOf);
  if (!valid.length || total <= 0) {
    el.innerHTML = `<div class="flow-empty"><div class="flow-empty-orb"></div><b>暂无${isTok ? '算力 Token' : '费用'}流向数据</b><span class="muted">同步云厂商或代理商账单后，将自动绘制端到端算力链路与价值转化拓扑</span></div>`;
    return;
  }

  const useCc = hasTags();
  const orgOf = l => {
    if (useCc) return state.apiKeys.get(l.apiKeyId)?.costCenter || NO_CC;
    return l.wsKey || NO_WS;
  };
  const orgLabel = id => {
    if (id === '__other_org') return '其他业务单元';
    if (useCc) return id === NO_CC ? '未分配成本中心' : id;
    return id === NO_WS ? '未归属空间' : wsName(id);
  };

  // 聚合各阶段节点值
  const provTot = new Map(), orgTot = new Map(), modTot = new Map(), outTot = new Map();
  for (const l of valid) {
    const v = valOf(l);
    const p = l.provider || 'aliyun';
    const o = orgOf(l);
    const m = l.model || '(未知模型)';
    const u = outBucket(l);
    provTot.set(p, (provTot.get(p) || 0) + v);
    orgTot.set(o, (orgTot.get(o) || 0) + v);
    modTot.set(m, (modTot.get(m) || 0) + v);
    outTot.set(u, (outTot.get(u) || 0) + v);
  }

  const orgTop = topNMap(orgTot, 5, '__other_org', '其他业务单元');
  const modTop = topNMap(modTot, 6, '__other_mod', '其他模型');

  // 聚合 3 组有向边：prov→org, org→model, model→out
  const e1 = new Map(), e2 = new Map(), e3 = new Map();
  const addEdge = (mp, a, b, v) => { const k = a + '\u0001' + b; mp.set(k, (mp.get(k) || 0) + v); };
  const nProv = new Map(), nOrg = new Map(), nMod = new Map(), nOut = new Map();
  const inc = (mp, k, v) => mp.set(k, (mp.get(k) || 0) + v);

  for (const l of valid) {
    const v = valOf(l);
    const p = l.provider || 'aliyun';
    const rawO = orgOf(l);
    const o = orgTop.keep.has(rawO) ? rawO : orgTop.otherKey;
    const rawM = l.model || '(未知模型)';
    const m = modTop.keep.has(rawM) ? rawM : modTop.otherKey;
    const u = outBucket(l);
    inc(nProv, p, v); inc(nOrg, o, v); inc(nMod, m, v); inc(nOut, u, v);
    addEdge(e1, p, o, v);
    addEdge(e2, o, m, v);
    addEdge(e3, m, u, v);
  }

  // 构建 4 列节点
  const cols = [
    [...nProv.entries()].sort((a, b) => b[1] - a[1]).map(([id, val]) => ({
      stage: 0, id, key: `0:${id}`, label: PROVIDERS[id] || id,
      sub: pct(val, total), val, color: PROV_COLORS[id] || 'var(--s1)',
      action: { type: 'provider', id },
    })),
    [...nOrg.entries()].sort((a, b) => (a[0] === orgTop.otherKey ? 1 : b[0] === orgTop.otherKey ? -1 : b[1] - a[1])).map(([id, val], i) => ({
      stage: 1, id, key: `1:${id}`, label: orgLabel(id),
      sub: pct(val, total), val, color: id === orgTop.otherKey ? 'var(--other)' : (useCc ? DIMS.cc.color(id) : DIMS.ws.color(id)) || `var(--s${(i % 7) + 1})`,
      action: id === orgTop.otherKey ? null : { type: useCc ? 'cc' : 'ws', id },
    })),
    [...nMod.entries()].sort((a, b) => (a[0] === modTop.otherKey ? 1 : b[0] === modTop.otherKey ? -1 : b[1] - a[1])).map(([id, val]) => ({
      stage: 2, id, key: `2:${id}`, label: id === modTop.otherKey ? '其他模型' : id,
      sub: pct(val, total), val, color: id === modTop.otherKey ? 'var(--other)' : DIMS.model.color(id),
      action: id === modTop.otherKey ? null : { type: 'model', id },
    })),
    ['output', 'input', 'cache', 'other'].filter(id => nOut.has(id)).map(id => {
      const val = nOut.get(id);
      let extra = OUT_NODES[id].sub;
      if (id === 'output' && valueStats?.personDays > 0.05) extra = `≈ ${valueStats.personDays >= 10 ? valueStats.personDays.toFixed(0) : valueStats.personDays.toFixed(1)} 人·天产出`;
      else if (id === 'cache' && valueStats?.cacheSaved > 0.01) extra = `直省 ${moneyShort(valueStats.cacheSaved)}`;
      return {
        stage: 3, id, key: `3:${id}`, label: OUT_NODES[id].label,
        sub: extra, val, color: OUT_NODES[id].color, action: null,
      };
    }),
  ];

  // SVG 布局参数
  const W = 1160, H = 356, topY = 44, botY = 18, padX = 16, nodeW = 14, gap = 12;
  const usableH = H - topY - botY;
  const xs = [padX, 330, 675, W - padX - 188]; // 每列节点条 X 坐标（最后一列右侧留标签空间）
  const nodeMap = new Map();

  for (let c = 0; c < 4; c++) {
    const arr = cols[c];
    const totalGap = Math.max(0, arr.length - 1) * gap;
    const avail = Math.max(80, usableH - totalGap);
    const minH = 22;
    const rawH = arr.map(n => Math.max(minH, (n.val / total) * avail));
    const sumH = rawH.reduce((a, b) => a + b, 0);
    const scale = sumH > avail ? avail / sumH : 1;
    let y = topY + (avail - sumH * scale) / 2;
    arr.forEach((n, i) => {
      n.x = xs[c];
      n.y = y;
      n.h = Math.max(14, rawH[i] * scale);
      n.outOff = 0;
      n.inOff = 0;
      nodeMap.set(n.key, n);
      y += n.h + gap;
    });
  }

  // 构建连线路径与光子动画
  const links = [];
  const buildLinks = (edgeMap, sFrom, sTo) => {
    const sorted = [...edgeMap.entries()].sort((a, b) => b[1] - a[1]);
    for (const [k, v] of sorted) {
      const [aId, bId] = k.split('\u0001');
      const src = nodeMap.get(`${sFrom}:${aId}`);
      const dst = nodeMap.get(`${sTo}:${bId}`);
      if (!src || !dst || v <= 0) continue;
      const sh = Math.max(1.5, (v / src.val) * src.h);
      const dh = Math.max(1.5, (v / dst.val) * dst.h);
      const y0 = src.y + src.outOff + sh / 2;
      const y1 = dst.y + dst.inOff + dh / 2;
      src.outOff = Math.min(src.h, src.outOff + sh);
      dst.inOff = Math.min(dst.h, dst.inOff + dh);
      const x0 = src.x + nodeW;
      const x1 = dst.x;
      const mx = (x0 + x1) / 2;
      const thick = Math.max(1.6, Math.min(sh, dh));
      const d = `M${x0.toFixed(1)},${y0.toFixed(1)} C${mx.toFixed(1)},${y0.toFixed(1)} ${mx.toFixed(1)},${y1.toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`;
      links.push({
        id: `fl-${links.length}`, src, dst, v, d, thick,
        share: v / total,
        tip: `${src.label} → ${dst.label}\n${isTok ? '算力流量' : '费用金额'}：${fmtFull(v)}（占 ${pct(v, total)}）`,
      });
    }
  };
  buildLinks(e1, 0, 1);
  buildLinks(e2, 1, 2);
  buildLinks(e3, 2, 3);

  // 为流量前 14 条主链路添加流动光子颗粒
  const topLinks = [...links].sort((a, b) => b.v - a.v).slice(0, 14);
  const particleSet = new Set(topLinks.map(l => l.id));

  const defs = `
    <defs>
      <filter id="flGlow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="2.6" result="b"/>
        <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter>
      ${links.map(l => `<linearGradient id="g-${l.id}" gradientUnits="userSpaceOnUse" x1="${l.src.x}" y1="0" x2="${l.dst.x}" y2="0">
        <stop offset="0%" stop-color="${l.src.color}" stop-opacity="0.72"/>
        <stop offset="100%" stop-color="${l.dst.color}" stop-opacity="0.72"/>
      </linearGradient>`).join('')}
    </defs>`;

  const headers = STAGE_TITLES.map((s, i) => `
    <g class="fl-hdr" transform="translate(${xs[i]}, 14)">
      <text class="fl-hdr-t" x="0" y="0">${esc(s.title)}</text>
      <text class="fl-hdr-s" x="0" y="15">${esc(i === 1 ? (useCc ? '按成本中心' : '按业务空间') : s.sub)}</text>
    </g>`).join('');

  const linkSvg = links.map((l, idx) => {
    const dur = (2.8 + (idx % 5) * 0.55).toFixed(2);
    const delay = ((idx % 7) * 0.42).toFixed(2);
    const hasPulse = particleSet.has(l.id);
    return `<g class="fl-link-g" data-src="${esc(l.src.key)}" data-dst="${esc(l.dst.key)}">
      <path id="${l.id}" class="fl-link" d="${l.d}" stroke="url(#g-${l.id})" stroke-width="${l.thick.toFixed(1)}" fill="none" data-tip="${esc(l.tip)}"/>
      ${hasPulse ? `<circle class="fl-photon" r="${Math.min(3.4, Math.max(1.8, l.thick * 0.16)).toFixed(1)}" fill="${l.dst.color}" filter="url(#flGlow)">
        <animateMotion dur="${dur}s" begin="${delay}s" repeatCount="indefinite" rotate="auto"><mpath href="#${l.id}"/></animateMotion>
      </circle>` : ''}
    </g>`;
  }).join('');

  const nodeSvg = cols.flat().map(n => {
    const clickable = !!n.action;
    const lbl = n.label.length > 18 ? n.label.slice(0, 17) + '…' : n.label;
    const tx = n.x + nodeW + 9;
    const midY = n.y + n.h / 2;
    const tip = `${n.label}\n${isTok ? '总流量' : '总费用'}：${fmtFull(n.val)}（占 ${pct(n.val, total)}）${clickable ? '\n点击下钻查看详情' : ''}`;
    return `<g class="fl-node ${clickable ? 'clickable' : ''}" data-nkey="${esc(n.key)}" ${clickable ? `data-atype="${esc(n.action.type)}" data-aid="${esc(n.action.id)}" role="button" tabindex="0"` : ''} data-tip="${esc(tip)}">
      <rect class="fl-bar" x="${n.x}" y="${n.y.toFixed(1)}" width="${nodeW}" height="${n.h.toFixed(1)}" rx="4" fill="${n.color}" filter="url(#flGlow)"/>
      <text class="fl-nl" x="${tx}" y="${(midY - 2).toFixed(1)}">${esc(lbl)}</text>
      <text class="fl-nv" x="${tx}" y="${(midY + 12).toFixed(1)}">${esc(fmt(n.val))} · ${esc(n.sub)}</text>
    </g>`;
  }).join('');

  el.innerHTML = `<div class="flow-wrap">
    <svg class="flow-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="端到端 AI 算力与价值流向图">
      ${defs}
      <g class="fl-headers">${headers}</g>
      <g class="fl-links">${linkSvg}</g>
      <g class="fl-nodes">${nodeSvg}</g>
    </svg>
  </div>`;

  // 悬停联动高亮（整条上下游链路点亮）+ 点击下钻
  const svg = el.querySelector('svg');
  const allLinkGs = [...svg.querySelectorAll('.fl-link-g')];
  const allNodes = [...svg.querySelectorAll('.fl-node')];

  const highlightNode = key => {
    if (!key) {
      svg.classList.remove('dimmed');
      allLinkGs.forEach(g => g.classList.remove('active'));
      allNodes.forEach(n => n.classList.remove('active'));
      return;
    }
    const litNodes = new Set([key]);
    const litLinks = new Set();
    // 向前/向后传播高亮
    for (let pass = 0; pass < 3; pass++) {
      for (const g of allLinkGs) {
        const s = g.dataset.src, d = g.dataset.dst;
        if (litNodes.has(s) || litNodes.has(d)) { litLinks.add(g); litNodes.add(s); litNodes.add(d); }
      }
    }
    svg.classList.add('dimmed');
    allLinkGs.forEach(g => g.classList.toggle('active', litLinks.has(g)));
    allNodes.forEach(n => n.classList.toggle('active', litNodes.has(n.dataset.nkey)));
  };

  allNodes.forEach(n => {
    n.addEventListener('mouseenter', () => highlightNode(n.dataset.nkey));
    n.addEventListener('mouseleave', () => highlightNode(''));
    if (n.classList.contains('clickable')) {
      const go = () => {
        const t = n.dataset.atype, id = n.dataset.aid;
        if (t === 'provider') app.setFilter({ provider: id });
        else if (t === 'model') app.openModel(id);
        else if (t === 'ws' || t === 'cc') app.go(groupHash(t, id));
      };
      n.addEventListener('click', go);
      n.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    }
  });
}
