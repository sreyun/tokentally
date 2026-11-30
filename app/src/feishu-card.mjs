/**
 * 飞书群机器人消息卡片（卡片 JSON 1.0）
 *
 * 布局：标题栏（主题色 + 副标题 + 状态标签）→ 指标面板（灰底分栏，用量在前、费用在后）→ 趋势图（VChart 柱状图，Token 在前）→ 排行表（分栏对齐名称 / 数值 / 占比）
 *      → 告警条目（彩色标签）→ 操作按钮 → 备注页脚。
 *
 * 兼容性：
 *  - 只使用 1.0 结构中长期支持的组件（column_set / markdown / hr / action / note / chart）；
 *  - 不使用 Markdown 列表语法（以“1. ”“- ”开头的行在飞书 7.6 以下显示为升级占位图），排名用灰色数字单独显示；
 *  - 图表组件需要飞书 7.1+，官方未说明自定义机器人是否支持：发送方按“含图表 → 不含图表 → 简洁卡片”依次降级，内容一定送达。
 *
 * 所有动态文本已由调用方清理（clean() 去掉 Markdown / HTML 特殊字符），这里再去掉尖括号，避免破坏 <font> / <text_tag> 标记。
 */
export const FEISHU_BYTES = 28000; // 自定义机器人请求体上限 30KB，留出签名字段与余量

const TEMPLATE = { bad: 'red', warn: 'orange', good: 'green', info: 'blue' };
const COLOR = { bad: 'red', warn: 'orange', good: 'green', info: 'blue', up: 'red', down: 'green' };
const safe = s => String(s ?? '').replace(/[<>]/g, '');
const md = (content, extra = {}) => ({ tag: 'markdown', content, ...extra });
const font = (color, s) => (color ? `<font color='${color}'>${s}</font>` : s);
const tagMd = (text, level) => `<text_tag color='${COLOR[level] || 'blue'}'>${safe(text)}</text_tag>`;
const col = (weight, elements, extra = {}) => ({ tag: 'column', width: 'weighted', weight, vertical_align: 'center', elements, ...extra });

/** 涨跌：费用上涨为红色 ↑，下降为绿色 ↓（费用越低越好）；goodUp（如缓存命中率）相反，上升为绿色 */
function deltaMd(d) {
  if (!d) return '';
  const arrow = d.dir === 'up' ? '↑ ' : d.dir === 'down' ? '↓ ' : '';
  const text = d.dir ? String(d.text).replace(/^[+−-]/, '') : d.text;
  // 用量（neutral）的涨跌不代表好坏：统一用蓝色
  const color = d.neutral ? (d.dir ? 'blue' : 'grey') : d.goodUp ? COLOR[d.dir === 'up' ? 'down' : d.dir === 'down' ? 'up' : ''] || 'grey' : COLOR[d.dir] || 'grey';
  return `${font('grey', safe(d.label))} ${font(color, arrow + safe(text))}`;
}

/**
 * 指标面板：灰底分栏，每栏为“标签 / 数值 / 说明”；数值较长时用小一号字体，窄屏下不折行。
 * 说明行为涨跌或补充说明；两者都有时（如缓存命中率的涨跌与估算节省）分两行显示
 */
function kpiPanel(kpis) {
  const long = kpis.some(k => String(k.value).length > 9) || kpis.length > 3;
  return {
    tag: 'column_set', flex_mode: 'none', background_style: 'grey', horizontal_spacing: 'default',
    columns: kpis.map(k => col(1, [
      md(font('grey', safe(k.label)), { text_size: 'notation' }),
      md(font(COLOR[k.tone], `**${safe(k.value)}**`), { text_size: long ? 'heading-4' : 'heading-3' }),
      ...(k.delta ? [md(deltaMd(k.delta), { text_size: 'notation' })] : []),
      ...(k.sub ? [md(font('grey', safe(k.sub)), { text_size: 'notation' })] : []),
    ], { vertical_align: 'top' })),
  };
}

/** 含 tokens 的文字（用量）：一律小号、不加粗，与金额区分主次 */
const isTok = v => /tokens/.test(String(v));
/**
 * 排行行（所有排行统一样式，含成本中心标签页）：左栏为灰色序号 + 名称（r.sub 如成本中心预算使用情况以小字显示在名称下方，
 * 超支 / 达到预警阈值时着色），右栏为数值与占比（小号字、右对齐）；金额加粗，用量（含 tokens）不加粗。
 * 每行一个分栏，名称折行也不会错位；不再单独显示表头行（排序依据与占比口径写在小标题下方的说明中）
 */
// 排行行的分栏只写必要的属性（默认水平间距、左栏默认顶部对齐）：两组按成本中心分页的排行共用约 30KB 的卡片上限，每行省下的字节决定能完整显示多少 Key
function rankRows(rows) {
  return rows.map((r, i) => ({
    tag: 'column_set',
    columns: [
      { tag: 'column', width: 'weighted', weight: 3, elements: [md(`${font('grey', String(i + 1))}　${safe(r.name)}`), ...(r.sub?.text ? [md(font(COLOR[r.sub.level] || 'grey', safe(r.sub.text)), { text_size: 'notation' })] : [])] },
      { tag: 'column', width: 'weighted', weight: 2, vertical_align: 'center', elements: [md(`${isTok(r.value) ? safe(r.value) : `**${safe(r.value)}**`}${r.share ? `　${font('grey', safe(r.share))}` : ''}`, { text_align: 'right', text_size: 'notation' })] },
    ],
  }));
}
/**
 * 紧凑的逐行文字排行（卡片放不下对齐分栏时使用；同一张卡片中的所有排行同时改用，保持一致）：
 * 每行“序号 名称 数值 占比”，多行合为一个小号文本块，名称过长时只有该行折行，数值不会错位到别的行；费用行的补充说明（如“已全部抵扣”）接在行尾
 */
const rankLines = rows => md(rows.map((r, k) => `${k + 1}　${safe(r.name)}　${isTok(r.value) ? safe(r.value) : `**${safe(r.value)}**`}${r.share ? `　${font('grey', safe(r.share))}` : ''}${r.sub?.text ? `　${font(COLOR[r.sub.level] || 'grey', safe(r.sub.text))}` : ''}`).join('\n'), { text_size: 'notation' });
/** 小标题 + 下方灰色小字说明（排行、图表共用：标题不带单位，单位与口径写在说明中） */
const titled = (title, note) => [md(`**${safe(title)}**`), ...(note ? [md(font('grey', safe(note)), { text_size: 'notation' })] : [])];

/** 条目列表（告警 / 异常提示）：彩色标签 + 粗体要点 + 说明；超出字节上限时从末尾整条删减并注明 */
function itemsMd(items, maxBytes, tail = '') {
  const lines = items.map(i => `${i.tag ? tagMd(i.tag, i.level) + ' ' : ''}${safe(i.body ?? i.text)}`);
  const sep = items.length <= 6 ? '\n\n' : '\n';
  let out = [], used = Buffer.byteLength(tail, 'utf8');
  for (let k = 0; k < lines.length; k++) {
    const n = Buffer.byteLength(lines[k], 'utf8') + sep.length;
    if (used + n + 60 > maxBytes) { out.push(font('grey', `…另有 ${lines.length - k} 项未显示，请在系统中查看`)); break; }
    out.push(lines[k]); used += n;
  }
  return out.join(sep) + tail;
}

/** VChart 柱状图：按 k 分组着色（如“此前 / 昨日”“前一周 / 上周”），不使用移动端不支持的纹理 / 渐变 / 脚本 */
function chartEl(c) {
  const seen = [...new Set(c.values.map(v => v.k))];
  const palette = c.colors || {};
  return {
    tag: 'chart', aspect_ratio: '2:1', preview: true,
    chart_spec: {
      type: 'bar', data: { values: c.values }, xField: 'd', yField: 'v', seriesField: 'k', stack: true,
      color: seen.map(k => palette[k] || '#3370FF'),
      bar: { style: { cornerRadius: 2 } },
      axes: [{ orient: 'bottom', label: { style: { fontSize: 10 } } }, { orient: 'left', label: { style: { fontSize: 10 } } }],
    },
  };
}

/**
 * 按成本中心分页的排行（s.tabs）：飞书卡片没有标签页组件，每页渲染为一个折叠面板（collapsible_panel，飞书 7.9+，
 * 纯客户端展开 / 收起，自定义机器人可用），第一页默认展开、其余收起，点击标题切换查看。表格组件（table）只能放在卡片根节点，不能放进折叠面板。
 * fit：
 *  - mode：rows = 与其他排行一致的对齐分栏（每行约 570 字节）；lines = 每行一条自成一体的文字（序号 · 名称 · 用量 · 占比，约 100 字节），
 *    多行合为一个文本块：名称过长时只有该行折行，数值不会错位到别的行
 *  - first：第一页（默认展开的页，通常是置顶的成本中心）最多显示的 Key 数；lim：其余成本中心页最多显示的 Key 数；
 *    overall：综合排名最多显示的 Key 数（综合排名与各成本中心页重复，最先缩减；各成本中心页都完整时注明其余 Key 已在各页列出）
 *  - max：最多显示的成本中心页数；超出时只显示前 max 页，综合排名仍在最后，并注明未显示的成本中心
 */
function tabPanels(s, { mode, first, lim, overall, max }) {
  const cc = s.tabs.filter(t => !t.overall), shown = cc.slice(0, max), hidden = cc.slice(shown.length);
  const ccFull = !hidden.length && shown.every((t, i) => !t.more && t.rows.length <= (i === 0 ? first : lim));
  const panels = [...shown, ...s.tabs.filter(t => t.overall)].map((t, i) => {
    const rows = t.rows.slice(0, t.overall ? overall : i === 0 ? first : lim), more = (t.more || 0) + (t.rows.length - rows.length);
    const moreText = t.overall && ccFull ? `其余 ${more} 个 Key 已在上方各成本中心页中列出` : `另有 ${more} 个 Key 未显示，请在系统中查看`;
    // 面板标题只能用同一字号：用量写作“337.69 M”（单位见小标题说明），不写 tokens
    const meta = `${safe(String(t.value).replace(/\s*tokens$/, ''))}${t.overall || !t.share ? '' : ` · 占 ${safe(t.share)}`}${t.pinned ? ' · 置顶' : ''}`;
    const body = mode === 'rows'
      ? rankRows(rows)
      : [rankLines(rows)];
    return {
      tag: 'collapsible_panel', expanded: i === 0,
      header: {
        title: { tag: 'markdown', content: `**${safe(t.name)}**　${font('grey', meta)}` },
        vertical_align: 'center', padding: '4px 0px 4px 8px',
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' }, icon_position: 'right', icon_expanded_angle: -180,
      },
      border: { color: 'grey', corner_radius: '5px' }, vertical_spacing: '4px', padding: '4px 8px 8px 8px',
      elements: rows.length
        ? [...body, ...(more ? [md(font('grey', moreText), { text_size: 'notation' })] : [])]
        : [md(font('grey', more ? `共 ${more} 个 Key，消息长度有限未展开，请在系统中查看` : s.emptyText || '本期无用量'), { text_size: 'notation' })],
    };
  });
  if (hidden.length) panels.push(md(font('grey', `另有 ${hidden.length} 个成本中心未显示（${safe(hidden.slice(0, 5).map(t => t.name).join('、'))}${hidden.length > 5 ? ' 等' : ''}），请在系统中查看`), { text_size: 'notation' }));
  return panels;
}

/**
 * 生成卡片；内容超出上限时返回 null（调用方改用简洁卡片）。
 * doc：{ tags:[{text, level}], kpis / usage:[{label, value, sub, delta, tone}], notes:[], chart / tokenChart:{title, values, colors}, sections:[{title, rows|items|tabs}], items:[{text, body, tag, level}] }
 * 有按成本中心分页的排行时，原则上显示每个成本中心下所有产生用量的 Key，尤其是置顶（默认展开的第一页）的成本中心。
 * 自定义机器人消息约 30KB 的上限按以下顺序取舍，取第一个放得下的方案：
 *  1. 对齐分栏、每页完整，放不下时先缩减与各成本中心页重复的综合排名（10 → 5 → 3 个），保持与其他排行一致的样式 →
 *  2. 改为紧凑的逐行文字，同样先缩减综合排名 → 3. 第一页保持完整，其余成本中心页依次减为 20 → 10 → 5 → 3 → 1 个，
 *     再减少显示的成本中心页数（15 → 10 → 6 → 3），最后其余页只保留标题（合计用量与占比）→
 *  4. 第一页本身超过上限（单个成本中心有数百个 Key）时才缩减第一页，并注明未显示的数量。
 * 同一张卡片中的所有排行（成本中心面板与其他排行）使用同一种样式（对齐分栏或逐行文字）。
 * 带趋势图的卡片（chart = true）只在不让排行降级时使用：第一页必须完整，且不含趋势图的卡片不能用更好的样式（对齐分栏）或让成本中心页更完整，
 * 否则返回 null，发送时改用不含趋势图的卡片——排行的完整与一致优先于趋势图
 */
const ALL = Infinity;
const TAB_FITS = [
  ...[ALL, 10, 5, 3].map(overall => ({ mode: 'rows', first: ALL, lim: ALL, overall, max: ALL })),
  ...[ALL, 10, 5, 3].map(overall => ({ mode: 'lines', first: ALL, lim: ALL, overall, max: ALL })),
  ...[20, 10, 5, 3, 1].map(lim => ({ mode: 'lines', first: ALL, lim, overall: Math.min(3, lim) || 1, max: ALL })),
  ...[15, 10, 6, 3].map(max => ({ mode: 'lines', first: ALL, lim: 1, overall: 1, max })),
  { mode: 'lines', first: ALL, lim: 0, overall: 0, max: 6 }, { mode: 'lines', first: ALL, lim: 0, overall: 0, max: 3 },
  ...[100, 50, 20, 10].map(first => ({ mode: 'lines', first, lim: 0, overall: 0, max: 3 })),
];
export function feishuCard(opts) {
  const fits = card => Buffer.byteLength(JSON.stringify(card), 'utf8') <= FEISHU_BYTES;
  const tabbed = (opts.doc?.sections || []).filter(s => s.tabs?.length);
  if (!tabbed.length) { const card = buildCard(opts, null); return fits(card) ? card : null; }
  const firstRows = Math.max(...tabbed.map(t => t.tabs[0].rows.length));
  const pick = chart => {
    for (const fit of TAB_FITS) {
      if (chart && fit.first < firstRows) return null;
      const card = buildCard({ ...opts, chart }, fit);
      if (fits(card)) return { card, fit };
    }
    return null;
  };
  if (opts.chart === false) return pick(false)?.card || null;
  const withChart = pick(true);
  if (!withChart) return null;
  // 趋势图不能让排行降级：不含趋势图时能用对齐分栏、或成本中心页更完整（只看成本中心页，不看与之重复的综合排名），就返回 null，
  // 发送时改用不含趋势图的卡片
  const rank = fit => [fit.mode === 'rows' ? 1 : 0, fit.first, fit.lim, fit.max];
  const without = pick(false);
  if (without) {
    const a = rank(without.fit), b = rank(withChart.fit);
    for (let k = 0; k < a.length; k++) { if (a[k] > b[k]) return null; if (a[k] < b[k]) break; }
  }
  return withChart.card;
}
function buildCard({ title, subtitle, level = 'info', doc = {}, footer, link, links = [], buttons = null, mentions, chart = true }, fit) {
  const E = [];
  // 用量优先：Token 指标卡与 Token 趋势图排在费用之前
  if (doc.usage?.length) E.push(kpiPanel(doc.usage));
  if (doc.kpis?.length) E.push(kpiPanel(doc.kpis));
  for (const n of doc.notes || []) E.push(md(font('grey', safe(n)), { text_size: 'notation' }));
  const at = mentions?.all ? '\n<at id=all></at>' : '';
  if (doc.items?.length) E.push(md(itemsMd(doc.items, 16000, at)));
  for (const c of chart ? [doc.tokenChart, doc.chart] : []) if (c?.values?.length >= 3) E.push(...titled(c.title, c.note), chartEl(c));
  const secs = (doc.sections || []).filter(s => s.rows?.length || s.items?.length || s.tabs?.length);
  if (secs.length && E.length) E.push({ tag: 'hr' });
  for (const s of secs) {
    // 小标题后用灰色小字说明排序依据与占比的分母，避免把占比误读为涨跌幅
    E.push(...titled(s.title, s.note));
    if (s.tabs?.length) E.push(...tabPanels(s, fit || TAB_FITS[0]));
    else if (s.rows?.length) E.push(...(fit?.mode === 'lines' ? [rankLines(s.rows)] : rankRows(s.rows)));
    else E.push(md(itemsMd(s.items, 6000)));
  }
  if (at && !doc.items?.length) E.push(md(at.trim()));
  E.push({ tag: 'hr' });
  const btns = (buttons || [link && { text: '查看详情', url: link, type: 'primary' }, ...links]).filter(Boolean).slice(0, 3);
  if (btns.length) E.push({ tag: 'action', layout: 'flow', actions: btns.map(b => ({ tag: 'button', text: { tag: 'plain_text', content: b.text }, type: b.type || 'default', url: b.url })) });
  E.push({ tag: 'note', elements: [{ tag: 'plain_text', content: safe(footer) }] });
  const header = { template: TEMPLATE[level] || 'blue', title: { tag: 'plain_text', content: safe(title) } };
  if (subtitle) header.subtitle = { tag: 'plain_text', content: safe(subtitle) };
  const tags = (doc.tags || []).filter(t => t && t.text).slice(0, 3);
  if (tags.length) header.text_tag_list = tags.map(t => ({ tag: 'text_tag', text: { tag: 'plain_text', content: safe(t.text) }, color: COLOR[t.level] || 'blue' }));
  return { msg_type: 'interactive', card: { config: { wide_screen_mode: true, enable_forward: true }, header, elements: E } };
}

/**
 * 飞书返回的错误是否属于“卡片内容不被接受”（应降级重发）：签名 / IP 白名单 / 频率限制等错误降级也无济于事，直接报错
 * （19001 机器人地址无效、19021 签名校验失败、19022 IP 不在白名单、11232 频率限制）。
 * 19024 关键词校验失败会降级：机器人设置了“自定义关键词”时，简洁卡片保留原有的“【品牌】标题”与正文写法，可能包含新卡片中没有的关键词
 */
export function feishuFormatError({ status, text }) {
  let j = null;
  try { j = JSON.parse(text); } catch { return false; }
  const code = Number(j?.code ?? j?.StatusCode);
  if (!Number.isFinite(code) || code === 0) return false;
  // 19001：机器人地址（access token）无效，换样式重发也无济于事
  if ([19001, 19021, 19022, 11232].includes(code)) return false;
  return status === 200 || status === 400;
}
