/**
 * 全新远期价值板块（长期持有 > 1 年价值潜力观察）核心模块：
 * 1. 默认 11 个基准标的种子初始化（单次幂等，支持删除不复活）
 * 2. 原文确定性解析与防污染清洗（兼容旧版自定义 Prompt）
 * 3. 双条件判定引擎：
 *    - 条件 1（改善爆破点）：最近一次爆破指数由负转正日的场外指数 > 上一次由负转正日的场外指数
 *    - 条件 2（触碰远期谢林点）：现价 <= 远期谢林点，或近期日线最低价插针 <= 远期谢林点
 * 4. 站内通知幂等触发
 */

const { Op } = require('sequelize');
const {
  KLINE_MARKETS,
  resolveEffectiveKlineMapping,
} = require('./coinKlineMappings');
const {
  YAHOO_FINANCE_SYNC_MIN_INTERVAL_MS,
  findStoredCoinKlines,
  getPreferredKlineMarket,
  shouldRefreshStoredCoinKlines,
  syncCoinKlines,
} = require('./coinKlines');

const LONG_TERM_INIT_KEY = ['long_term', 'targets', 'initialized'].join('_');
const RECENT_WICK_LOOKBACK_DAYS = 7;
const NEAR_TOUCH_THRESHOLD_PCT = 5;

const DEFAULT_LONG_TERM_TARGETS = Object.freeze([
  { symbol: 'GOLD', label: '黄金', farSchellingPoint: 2910, sortOrder: 1 },
  { symbol: 'XAG', label: '白银', farSchellingPoint: 27, sortOrder: 2 },
  { symbol: 'NASDAQ', label: '纳斯达克指数', farSchellingPoint: 20950, sortOrder: 3 },
  { symbol: 'BTC', label: 'BTC', farSchellingPoint: 45600, sortOrder: 4 },
  { symbol: 'ETH', label: 'ETH', farSchellingPoint: 1017, sortOrder: 5 },
  { symbol: 'ZEC', label: 'ZEC', farSchellingPoint: 391, sortOrder: 6 },
  { symbol: 'HYPE', label: 'HYPE', farSchellingPoint: 49, sortOrder: 7 },
  { symbol: 'AXTI', label: 'AXTI', farSchellingPoint: 12.7, sortOrder: 8 },
  { symbol: 'MU', label: 'MU', farSchellingPoint: 315, sortOrder: 9 },
  { symbol: 'HOOD', label: 'HOOD', farSchellingPoint: 44.3, sortOrder: 10 },
  { symbol: 'TSM', label: 'TSM', farSchellingPoint: 259.5, sortOrder: 11 },
]);

const LONG_TERM_SYMBOL_ALIASES = Object.freeze({
  黄金: { symbol: 'GOLD', label: '黄金' },
  黄金OTC: { symbol: 'GOLD', label: '黄金' },
  XAU: { symbol: 'GOLD', label: '黄金' },
  GOLD: { symbol: 'GOLD', label: '黄金' },
  白银: { symbol: 'XAG', label: '白银' },
  白银OTC: { symbol: 'XAG', label: '白银' },
  SILVER: { symbol: 'XAG', label: '白银' },
  XAG: { symbol: 'XAG', label: '白银' },
  纳斯达克指数: { symbol: 'NASDAQ', label: '纳斯达克指数' },
  纳斯达克: { symbol: 'NASDAQ', label: '纳斯达克指数' },
  美股纳指OTC: { symbol: 'NASDAQ', label: '纳斯达克指数' },
  美股纳指: { symbol: 'NASDAQ', label: '纳斯达克指数' },
  纳指: { symbol: 'NASDAQ', label: '纳斯达克指数' },
  NASDAQ: { symbol: 'NASDAQ', label: '纳斯达克指数' },
  QQQ: { symbol: 'NASDAQ', label: '纳斯达克指数' },
  海力士: { symbol: 'SK_HYNIX', label: 'SK海力士' },
  SK海力士: { symbol: 'SK_HYNIX', label: 'SK海力士' },
  HYNIX: { symbol: 'SK_HYNIX', label: 'SK海力士' },
  三星: { symbol: 'SAMSUNG', label: '三星电子' },
  三星电子: { symbol: 'SAMSUNG', label: '三星电子' },
  布伦特原油: { symbol: 'OIL', label: '布伦特原油' },
  原油: { symbol: 'OIL', label: '布伦特原油' },
  中国地产: { symbol: 'CN_ESTATE', label: '中国地产' },
  美国地产: { symbol: 'US_ESTATE', label: '美国地产' },
  地产: { symbol: 'ESTATE', label: '地产' },
  国内人工智能ETF: { symbol: 'CN_AI_ETF', label: '国内人工智能ETF' },
  国内机器人ETF: { symbol: 'CN_ROBOT', label: '国内机器人ETF' },
  国内PCB: { symbol: 'CN_PCB', label: '国内PCB' },
  国内MLCC: { symbol: 'CN_MLCC', label: '国内MLCC' },
  国内半导体: { symbol: 'CN_SEMICONDUCTOR', label: '国内半导体' },
  A股指数: { symbol: 'CN_INDEX', label: 'A股指数' },
  国内生猪: { symbol: 'CN_HOG', label: '国内生猪' },
  生猪: { symbol: 'CN_HOG', label: '国内生猪' },
});

const LONG_TERM_SECTION_HEADER_RE = /(全新远期价值板块|远期价值板块|长期持有[（(]?超过一年[）)]?价值潜力观察)/i;
const NEXT_MAJOR_SECTION_RE = /^(昨日复盘|今日潜力观察|期权调参|每日提醒|币市流动性|BTC场外|btc\s*场外|[A-Za-z\u4e00-\u9fa5$]+\s*场外指数)/i;

function normalizeLongTermAssetName(rawName, explicitSymbol = null) {
  const cleanedName = String(rawName || '')
    .trim()
    .replace(/^[•·\-*\d.)、\s]+/, '')
    .replace(/^\$/, '')
    .trim();
  const compactUpper = cleanedName.replace(/\s+/g, '').toUpperCase();
  const explicitUpper = explicitSymbol
    ? String(explicitSymbol).trim().replace(/^\$/, '').toUpperCase()
    : '';

  if (explicitUpper && LONG_TERM_SYMBOL_ALIASES[explicitUpper]) {
    const matched = LONG_TERM_SYMBOL_ALIASES[explicitUpper];
    return {
      symbol: matched.symbol,
      label: cleanedName || matched.label,
    };
  }

  if (LONG_TERM_SYMBOL_ALIASES[cleanedName]) {
    return LONG_TERM_SYMBOL_ALIASES[cleanedName];
  }
  if (LONG_TERM_SYMBOL_ALIASES[compactUpper]) {
    const matched = LONG_TERM_SYMBOL_ALIASES[compactUpper];
    return {
      symbol: matched.symbol,
      label: /[\u4e00-\u9fa5]/.test(cleanedName) ? cleanedName : matched.label,
    };
  }

  const symbol = explicitUpper || compactUpper;
  const defaultTarget = DEFAULT_LONG_TERM_TARGETS.find(item => item.symbol === symbol);
  return {
    symbol,
    label: defaultTarget?.label || (cleanedName ? cleanedName.toUpperCase() : symbol),
  };
}

// 远期谢林点数值：支持千分位（1,200）与中文量级（4.5万、5000亿、1.1万亿，可带“美元”）。
// 数值后若紧跟数字或“.数字”“,数字”（如 1.1T、1,20）则整体不匹配，避免截断成 1。
const LONG_TERM_POINT_VALUE_PATTERN = '([-+]?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?)\\s*(万亿|亿|万)?\\s*(?:美元|美金|USD)?(?![\\d.,]?\\d)';
const LONG_TERM_STANDALONE_ITEM_RE = new RegExp(
  `^(.+?)\\s*远期谢林点[位]?\\s*[:：]?\\s*${LONG_TERM_POINT_VALUE_PATTERN}\\s*$`,
  'i'
);
const LONG_TERM_SECTION_ITEM_RE = new RegExp(
  `^(.+?)\\s*远期谢林点[位]?\\s*[:：]?\\s*${LONG_TERM_POINT_VALUE_PATTERN}(?:[。.,，;；\\s].*)?$`,
  'i'
);
// “亿/万亿”量级视为美元估值，换算成币安盘前合约（OPENAIUSDT 等）使用的“十亿美元”报价单位
const LONG_TERM_POINT_UNIT_MULTIPLIERS = Object.freeze({
  万: 1e4,
  亿: 0.1,
  万亿: 1000,
});

/**
 * 把远期谢林点的数字与量级单位换算成与行情报价一致的数值。
 *
 * Args:
 *   numberText: 数字部分，可含千分位逗号，如 "1,200"、"1.1"。
 *   unit: 量级单位 "万" | "亿" | "万亿"，无单位时为 undefined。
 *
 * Returns:
 *   换算后的正数；无法解析时返回 null。
 */
function convertLongTermPointValue(numberText, unit) {
  const base = Number(String(numberText || '').replace(/,/g, ''));
  if (!Number.isFinite(base)) return null;
  const multiplier = unit ? LONG_TERM_POINT_UNIT_MULTIPLIERS[unit] : 1;
  if (!multiplier) return null;
  // 消除 1.1 * 1000 = 1100.0000000000002 这类浮点误差
  const value = Number((base * multiplier).toPrecision(12));
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 解析 AI 或接口传入的远期谢林点（数字或 "1.1万亿" 这类字符串）。
 *
 * Args:
 *   rawPoint: 原始值。
 *
 * Returns:
 *   换算后的正数；无法解析时返回 null。
 */
function parseLongTermPointInput(rawPoint) {
  if (typeof rawPoint === 'number') {
    return Number.isFinite(rawPoint) && rawPoint > 0 ? rawPoint : null;
  }
  if (typeof rawPoint !== 'string') return null;
  const match = rawPoint.trim().match(new RegExp(`^${LONG_TERM_POINT_VALUE_PATTERN}$`, 'i'));
  return match ? convertLongTermPointValue(match[1], match[2]) : null;
}

/**
 * 从原始日报文本中确定性识别并剥离“远期价值板块”。
 * 返回 { strippedText, extractedSection }：
 * - strippedText: 剥离远期板块后的日报文本，送给旧版自定义 Prompt 时绝不会误解析进 coins[]
 * - extractedSection: { items: [{ symbol, label, farSchellingPoint }], rawText } | null
 */
function extractAndStripLongTermSection(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { strippedText: rawText || '', extractedSection: null };
  }

  const lines = rawText.split(/\r?\n/);
  let inSection = false;
  const keptLines = [];
  const sectionLines = [];
  const itemsBySymbol = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!inSection) {
      if (LONG_TERM_SECTION_HEADER_RE.test(trimmed)) {
        inSection = true;
        sectionLines.push(line);
        continue;
      }

      // 即使没有写大标题，单行显式写了“XXX 远期谢林点 1234”且不含“场外指数”，也按远期条目提取
      const standaloneMatch = !trimmed.includes('场外指数')
        ? trimmed.match(LONG_TERM_STANDALONE_ITEM_RE)
        : null;
      if (standaloneMatch) {
        const { symbol, label } = normalizeLongTermAssetName(standaloneMatch[1]);
        const point = convertLongTermPointValue(standaloneMatch[2], standaloneMatch[3]);
        if (symbol && Number.isFinite(point) && point > 0) {
          sectionLines.push(line);
          itemsBySymbol.set(symbol, {
            symbol,
            label,
            farSchellingPoint: point,
          });
          continue;
        }
      }

      keptLines.push(line);
      continue;
    }

    // 已经在远期板块内部：检查是否遇到了下一个独立主板块（如后面接着贴了常规场外指数日报）
    if (trimmed && NEXT_MAJOR_SECTION_RE.test(trimmed) && !trimmed.includes('远期谢林点')) {
      inSection = false;
      keptLines.push(line);
      continue;
    }

    sectionLines.push(line);
    const itemMatch = trimmed.match(LONG_TERM_SECTION_ITEM_RE);
    if (itemMatch) {
      const { symbol, label } = normalizeLongTermAssetName(itemMatch[1]);
      const point = convertLongTermPointValue(itemMatch[2], itemMatch[3]);
      if (symbol && Number.isFinite(point) && point > 0) {
        itemsBySymbol.set(symbol, {
          symbol,
          label,
          farSchellingPoint: point,
        });
      }
    }
  }

  const items = Array.from(itemsBySymbol.values());
  if (items.length === 0 && sectionLines.length === 0) {
    return { strippedText: rawText, extractedSection: null };
  }

  return {
    strippedText: keptLines.join('\n'),
    extractedSection: items.length > 0
      ? {
          items,
          rawText: sectionLines.join('\n').trim(),
        }
      : null,
  };
}

function normalizeLongTermValueInput(value) {
  if (!value) return null;

  const rawItems = Array.isArray(value)
    ? value
    : (Array.isArray(value.items) ? value.items : (Array.isArray(value.targets) ? value.targets : []));

  const normalizedMap = new Map();
  rawItems.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const rawPoint = entry.farSchellingPoint ?? entry.far_schelling_point ?? entry.schellingPoint ?? entry.point;
    const point = parseLongTermPointInput(rawPoint);
    if (point === null) return;

    const { symbol, label } = normalizeLongTermAssetName(
      entry.label || entry.name || entry.symbol,
      entry.symbol
    );
    if (!symbol) return;

    normalizedMap.set(symbol, {
      symbol,
      label: entry.label ? String(entry.label).trim() : label,
      farSchellingPoint: point,
      sortOrder: Number.isFinite(Number(entry.sortOrder ?? entry.sort_order))
        ? Number(entry.sortOrder ?? entry.sort_order)
        : idx + 1,
      enabled: entry.enabled === undefined ? true : Boolean(entry.enabled),
      notes: typeof entry.notes === 'string' && entry.notes.trim() ? entry.notes.trim() : null,
    });
  });

  if (normalizedMap.size === 0) return null;

  return {
    items: Array.from(normalizedMap.values()),
    rawText: typeof value?.rawText === 'string'
      ? value.rawText.trim()
      : (typeof value?.raw_text === 'string' ? value.raw_text.trim() : null),
  };
}

function toOptionalFiniteNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function strippedTextHasCoinOtcEvidence(strippedText, symbol, label, coinName = null) {
  if (!strippedText) return false;
  const lines = strippedText
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const symUpper = String(symbol || '').trim().toUpperCase();

  const candidateAnchors = new Set();
  if (symUpper) candidateAnchors.add(symUpper);
  if (label) candidateAnchors.add(String(label).trim().toUpperCase());
  if (coinName) candidateAnchors.add(String(coinName).trim().toUpperCase());

  Object.entries(LONG_TERM_SYMBOL_ALIASES).forEach(([aliasKey, aliasMeta]) => {
    if (aliasMeta?.symbol === symUpper) {
      candidateAnchors.add(aliasKey.toUpperCase());
      if (aliasMeta.label) candidateAnchors.add(aliasMeta.label.toUpperCase());
    }
  });

  const anchors = Array.from(candidateAnchors).filter(Boolean);

  return lines.some((line) => {
    if (!line.includes('场外指数')) return false;
    const upper = line.toUpperCase();
    const compactUpper = upper.replace(/\s+/g, '');
    return anchors.some(anchor => upper.includes(anchor) || compactUpper.includes(anchor));
  });
}

/**
 * 合并 AI 输出的 longTermValue 与原文确定性提取结果，并剔除被误塞入 coins[] 的无场外指数脏行
 */
function reconcileParsedLongTermSection(parsedData, rawText) {
  if (!parsedData || typeof parsedData !== 'object') return parsedData;

  const { strippedText, extractedSection } = extractAndStripLongTermSection(rawText);
  const aiNormalized = normalizeLongTermValueInput(parsedData.longTermValue || parsedData.longTermTargets);
  const detNormalized = normalizeLongTermValueInput(extractedSection);

  if (aiNormalized || detNormalized) {
    const mergedMap = new Map();
    if (aiNormalized) {
      aiNormalized.items.forEach(item => mergedMap.set(item.symbol, item));
    }
    // 原文确定性正则提取结果优先级更高，防止大模型漏项或改错小数位
    if (detNormalized) {
      detNormalized.items.forEach(item => mergedMap.set(item.symbol, item));
    }
    parsedData.longTermValue = {
      items: Array.from(mergedMap.values()),
      rawText: detNormalized?.rawText || aiNormalized?.rawText || null,
    };
  } else {
    parsedData.longTermValue = null;
  }

  // 防污染：如果某个 coin 在剥离远期板块后的原文中完全没有对应的“场外指数”锚点，或两项核心指标都缺失，则从 coins[] 剔除
  if (Array.isArray(parsedData.coins) && parsedData.longTermValue?.items?.length) {
    const longTermMap = new Map(parsedData.longTermValue.items.map(i => [i.symbol, i]));
    parsedData.coins = parsedData.coins.filter((coin) => {
      const sym = String(coin?.symbol || '').trim().toUpperCase();
      const ltItem = longTermMap.get(sym);
      if (!ltItem) return true;

      const otcNum = toOptionalFiniteNumber(coin?.otcIndex);
      const expNum = toOptionalFiniteNumber(coin?.explosionIndex);
      if (otcNum === null && expNum === null) return false;

      if (!strippedTextHasCoinOtcEvidence(strippedText, sym, ltItem.label, coin?.name)) {
        return false;
      }
      return true;
    });
  }

  return parsedData;
}

function toDateKey(value) {
  if (value instanceof Date) return value.toISOString().split('T')[0];
  return String(value ?? '').split('T')[0];
}

function dedupeMetricsChronological(metrics = []) {
  if (!Array.isArray(metrics)) return [];

  const isNewer = (candidate, current) => {
    const ct = candidate.timestamp ? new Date(candidate.timestamp).getTime() : NaN;
    const rt = current.timestamp ? new Date(current.timestamp).getTime() : NaN;
    if (Number.isFinite(ct) && Number.isFinite(rt) && ct !== rt) return ct > rt;
    return Number(candidate.id || 0) > Number(current.id || 0);
  };

  const latestByDate = new Map();
  for (const metric of metrics) {
    const key = toDateKey(metric?.date);
    if (!key) continue;
    const current = latestByDate.get(key);
    if (!current || isNewer(metric, current)) {
      latestByDate.set(key, metric);
    }
  }

  // 按日期升序返回，便于正向扫描负转正节点
  return Array.from(latestByDate.values())
    .sort((a, b) => toDateKey(a.date).localeCompare(toDateKey(b.date)));
}

/**
 * 评估条件 1：出现改善爆破点（最近一次爆破从负变正日的场外指数 > 上次爆破从负变正日的场外指数）
 */
function evaluateExplosionImprovement(rawMetrics = []) {
  const sorted = dedupeMetricsChronological(rawMetrics);
  const turnPositiveNodes = [];

  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    const prevExp = toOptionalFiniteNumber(prev?.explosion_index);
    const currExp = toOptionalFiniteNumber(curr?.explosion_index);
    const currOtc = toOptionalFiniteNumber(curr?.otc_index);

    if (prevExp !== null && currExp !== null && prevExp < 0 && currExp >= 0) {
      turnPositiveNodes.push({
        date: toDateKey(curr.date),
        otcIndex: currOtc,
        prevExplosionIndex: prevExp,
        explosionIndex: currExp,
      });
    }
  }

  const latestMetric = sorted.length > 0 ? sorted[sorted.length - 1] : null;
  const latestNode = turnPositiveNodes.length >= 1 ? turnPositiveNodes[turnPositiveNodes.length - 1] : null;
  const previousNode = turnPositiveNodes.length >= 2 ? turnPositiveNodes[turnPositiveNodes.length - 2] : null;

  const serializedLatestMetric = latestMetric
    ? {
        date: toDateKey(latestMetric.date),
        otcIndex: toOptionalFiniteNumber(latestMetric.otc_index),
        explosionIndex: toOptionalFiniteNumber(latestMetric.explosion_index),
      }
    : null;

  if (!latestNode || !previousNode) {
    return {
      met: false,
      status: turnPositiveNodes.length === 0 ? 'no_nodes' : 'single_node',
      nodeCount: turnPositiveNodes.length,
      latestNode,
      previousNode: null,
      otcDelta: null,
      otcChangePct: null,
      latestMetric: serializedLatestMetric,
      turnPositiveNodes: turnPositiveNodes.slice(-6),
    };
  }

  const hasValidOtc = latestNode.otcIndex !== null && previousNode.otcIndex !== null;
  const otcDelta = hasValidOtc ? latestNode.otcIndex - previousNode.otcIndex : null;
  const otcChangePct = hasValidOtc && previousNode.otcIndex !== 0
    ? ((latestNode.otcIndex - previousNode.otcIndex) / Math.abs(previousNode.otcIndex)) * 100
    : null;
  const met = Boolean(hasValidOtc && latestNode.otcIndex > previousNode.otcIndex);

  return {
    met,
    status: met ? 'improved' : 'not_improved',
    nodeCount: turnPositiveNodes.length,
    latestNode,
    previousNode,
    otcDelta,
    otcChangePct,
    latestMetric: serializedLatestMetric,
    turnPositiveNodes: turnPositiveNodes.slice(-6),
  };
}

/**
 * 评估条件 2：触碰到远期谢林点
 * - 现价触碰：currentPrice <= farSchellingPoint
 * - 插针触碰：近 RECENT_WICK_LOOKBACK_DAYS 根日线（或自最近一次改善转正节点以来）最低价 <= farSchellingPoint
 */
function evaluateFarSchellingTouch({
  farSchellingPoint,
  klineRows = [],
  fallbackPrice = null,
  condition1 = null,
  wickLookbackDays = RECENT_WICK_LOOKBACK_DAYS,
}) {
  const target = toOptionalFiniteNumber(farSchellingPoint);
  if (target === null || target <= 0) {
    return {
      met: false,
      status: 'invalid_target',
      currentPrice: null,
      recentLow: null,
      recentLowDate: null,
      spotTouched: false,
      wickTouched: false,
      distancePct: null,
      nearThreshold: false,
    };
  }

  const sortedKlines = [...(Array.isArray(klineRows) ? klineRows : [])]
    .filter((row) => {
      const closeVal = toOptionalFiniteNumber(row?.close_price ?? row?.close);
      return closeVal !== null && closeVal > 0;
    })
    .sort((a, b) => new Date(a.open_time ?? a.openTime) - new Date(b.open_time ?? b.openTime));

  const latestKline = sortedKlines.length > 0 ? sortedKlines[sortedKlines.length - 1] : null;
  const parsedFallback = toOptionalFiniteNumber(fallbackPrice);
  const currentPrice = latestKline
    ? toOptionalFiniteNumber(latestKline.close_price ?? latestKline.close)
    : (parsedFallback !== null && parsedFallback > 0 ? parsedFallback : null);

  // 回看窗口：默认最近 N 根日线；若条件 1 已激活且最近一次转正节点在近期（30天内），合并纳入以防转正后插针拉回漏检
  let windowRows = sortedKlines.slice(-Math.max(1, wickLookbackDays));
  if (condition1?.met && condition1?.latestNode?.date && sortedKlines.length > 0) {
    const nodeStartMs = new Date(`${condition1.latestNode.date}T00:00:00.000Z`).getTime();
    const maxLookbackMs = Date.now() - 30 * 24 * 60 * 60 * 1000;
    if (Number.isFinite(nodeStartMs) && nodeStartMs >= maxLookbackMs) {
      const sinceNodeRows = sortedKlines.filter((row) => {
        const t = new Date(row.open_time ?? row.openTime).getTime();
        return Number.isFinite(t) && t >= nodeStartMs;
      });
      if (sinceNodeRows.length > windowRows.length) {
        windowRows = sinceNodeRows;
      }
    }
  }

  let recentLow = null;
  let recentLowDate = null;
  windowRows.forEach((row) => {
    const low = toOptionalFiniteNumber(row?.low_price ?? row?.low);
    if (low === null || low <= 0) return;
    if (recentLow === null || low < recentLow) {
      recentLow = low;
      recentLowDate = toDateKey(row.open_time ?? row.openTime);
    }
  });

  const spotTouched = Number.isFinite(currentPrice) && currentPrice <= target;
  const wickTouched = Number.isFinite(recentLow) && recentLow <= target;
  const met = Boolean(spotTouched || wickTouched);

  // 现价相对远期谢林点的偏离百分比：正数表示高于谢林点 X%，负数表示已跌破谢林点
  const distancePct = Number.isFinite(currentPrice)
    ? ((currentPrice - target) / target) * 100
    : null;
  const nearThreshold = Boolean(
    !met
    && Number.isFinite(distancePct)
    && distancePct > 0
    && distancePct <= NEAR_TOUCH_THRESHOLD_PCT
  );

  let status = 'unavailable';
  if (spotTouched) {
    status = 'spot_touched';
  } else if (wickTouched) {
    status = 'wick_touched';
  } else if (nearThreshold) {
    status = 'near';
  } else if (Number.isFinite(currentPrice)) {
    status = 'above';
  }

  return {
    met,
    status,
    currentPrice,
    recentLow,
    recentLowDate,
    spotTouched,
    wickTouched,
    distancePct,
    nearThreshold,
    priceUpdatedAt: latestKline ? (latestKline.close_time || latestKline.open_time) : null,
  };
}

/**
 * 首次初始化 11 个默认远期标的（通过 AppSetting 保证只执行一次，管理员删除后不会自动复活）
 */
async function ensureDefaultLongTermTargetsSeeded(models = {}) {
  const { LongTermValueTarget, AppSetting, Coin } = models;
  if (!LongTermValueTarget?.findAll || !LongTermValueTarget?.findOrCreate) {
    return false;
  }

  if (AppSetting?.findOne) {
    const seededFlag = await AppSetting.findOne({
      where: { key: LONG_TERM_INIT_KEY },
    });
    if (seededFlag) return false;
  }

  const existingCount = await LongTermValueTarget.count();
  if (existingCount === 0) {
    for (const item of DEFAULT_LONG_TERM_TARGETS) {
      await LongTermValueTarget.findOrCreate({
        where: { symbol: item.symbol },
        defaults: {
          symbol: item.symbol,
          label: item.label,
          far_schelling_point: item.farSchellingPoint,
          sort_order: item.sortOrder,
          enabled: true,
          source_date: null,
          notes: '初始远期谢林点配置',
        },
      });
      if (Coin?.findOrCreate) {
        await Coin.findOrCreate({
          where: { symbol: item.symbol },
          defaults: {
            symbol: item.symbol,
            name: item.label || item.symbol,
            current_price: null,
          },
        });
      }
    }
  }

  if (AppSetting?.findOrCreate) {
    await AppSetting.findOrCreate({
      where: { key: LONG_TERM_INIT_KEY },
      defaults: {
        key: LONG_TERM_INIT_KEY,
        value: new Date().toISOString(),
      },
    });
  }

  return existingCount === 0;
}

/**
 * 在 storeProcessedData 中批量写入/更新解析到的远期标的
 */
async function upsertLongTermTargetsFromParsedData({
  longTermValue,
  sourceDate = null,
  models = {},
  transaction = null,
}) {
  const normalized = normalizeLongTermValueInput(longTermValue);
  if (!normalized || normalized.items.length === 0) {
    return { updatedCount: 0, items: [] };
  }

  const { LongTermValueTarget, Coin, AppSetting } = models;
  if (!LongTermValueTarget?.findOrCreate) {
    return { updatedCount: 0, items: [] };
  }

  const txOpts = transaction ? { transaction } : {};
  const results = [];

  for (let index = 0; index < normalized.items.length; index += 1) {
    const item = normalized.items[index];
    if (Coin?.findOrCreate) {
      await Coin.findOrCreate({
        where: { symbol: item.symbol },
        defaults: {
          symbol: item.symbol,
          name: item.label || item.symbol,
          current_price: null,
        },
        ...txOpts,
      });
    }

    const payload = {
      symbol: item.symbol,
      label: item.label || item.symbol,
      far_schelling_point: item.farSchellingPoint,
      sort_order: item.sortOrder ?? (index + 1),
      enabled: item.enabled !== false,
      source_date: sourceDate || null,
      notes: item.notes || null,
    };

    const [instance, created] = await LongTermValueTarget.findOrCreate({
      where: { symbol: item.symbol },
      defaults: payload,
      ...txOpts,
    });

    if (!created) {
      await instance.update({
        label: payload.label,
        far_schelling_point: payload.far_schelling_point,
        enabled: true,
        ...(sourceDate ? { source_date: sourceDate } : {}),
        ...(payload.notes ? { notes: payload.notes } : {}),
      }, txOpts);
    }

    results.push({
      symbol: item.symbol,
      farSchellingPoint: item.farSchellingPoint,
      action: created ? 'created' : 'updated',
    });
  }

  if (AppSetting?.findOrCreate) {
    await AppSetting.findOrCreate({
      where: { key: LONG_TERM_INIT_KEY },
      defaults: {
        key: LONG_TERM_INIT_KEY,
        value: new Date().toISOString(),
      },
      ...txOpts,
    });
  }

  return {
    updatedCount: results.length,
    items: results,
  };
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * 为已达成双条件共振（或首次触碰远期谢林点）的标的幂等生成站内通知
 */
async function emitLongTermInAppNotifications(models = {}, evaluatedItems = []) {
  const { Notification, User } = models;
  if (!Notification?.findOrCreate || !User?.findAll || !Array.isArray(evaluatedItems)) {
    return 0;
  }

  const triggered = evaluatedItems.filter(item => item.enabled && item.bothMet);
  if (triggered.length === 0) return 0;

  let users = [];
  try {
    users = await User.findAll({ attributes: ['id'], raw: true });
  } catch {
    return 0;
  }
  if (!users.length) return 0;

  let createdCount = 0;
  const todayStr = new Date().toISOString().slice(0, 10);

  for (const item of triggered) {
    const anchorDate = item.condition1?.latestNode?.date || todayStr;
    const externalId = `long_term_layout:${item.symbol}:${item.farSchellingPoint}:${anchorDate}`;
    const title = `🎯 远期左侧布局信号：${item.label} (${item.symbol})`;
    const touchText = item.condition2?.spotTouched
      ? `现价 ${item.condition2.currentPrice}`
      : `近期日线插针最低 ${item.condition2?.recentLow}`;
    const content = [
      `${item.label} (${item.symbol}) 已同时满足远期价值左侧布局双条件：`,
      `1) 改善爆破点：${item.condition1?.previousNode?.date} (OTC ${item.condition1?.previousNode?.otcIndex}) → ${item.condition1?.latestNode?.date} (OTC ${item.condition1?.latestNode?.otcIndex})`,
      `2) 触碰远期谢林点：${touchText} ≤ 远期谢林点 ${item.farSchellingPoint}`,
    ].join('\n');

    for (const user of users) {
      const userId = Number(user.id);
      if (!Number.isInteger(userId) || userId <= 0) continue;
      try {
        const [, created] = await Notification.findOrCreate({
          where: { user_id: userId, external_id: externalId },
          defaults: {
            user_id: userId,
            external_id: externalId,
            source: 'long_term',
            title,
            content,
            category: 'long_term',
            priority: 'high',
            coin_symbol: item.symbol,
            notification_date: todayStr,
            metadata: JSON.stringify({
              symbol: item.symbol,
              label: item.label,
              farSchellingPoint: item.farSchellingPoint,
              currentPrice: item.condition2?.currentPrice ?? null,
              recentLow: item.condition2?.recentLow ?? null,
              latestTurnPositive: item.condition1?.latestNode ?? null,
              previousTurnPositive: item.condition1?.previousNode ?? null,
            }),
          },
        });
        if (created) createdCount += 1;
      } catch {
        // 单用户通知失败不阻塞接口返回
      }
    }
  }

  return createdCount;
}

/**
 * 完整评估远期价值板块所有标的
 */
async function evaluateLongTermValueOverview({
  models = {},
  refreshQuotes = false,
  syncStaleQuotes = true,
  includeDisabled = false,
  emitNotifications = true,
  fetchImpl = global.fetch,
} = {}) {
  const {
    LongTermValueTarget,
    Coin,
    DailyMetric,
    CoinKline,
    CoinKlineMapping,
  } = models;

  await ensureDefaultLongTermTargetsSeeded(models);

  const targetRows = LongTermValueTarget?.findAll
    ? await LongTermValueTarget.findAll({
        where: includeDisabled ? {} : { enabled: true },
        order: [['sort_order', 'ASC'], ['id', 'ASC']],
      })
    : [];

  const plainTargets = targetRows.map(row => (typeof row.get === 'function' ? row.get({ plain: true }) : row));
  if (plainTargets.length === 0) {
    return {
      items: [],
      summary: {
        total: 0,
        bothMetCount: 0,
        condition1MetCount: 0,
        condition2MetCount: 0,
        nearTouchCount: 0,
      },
      updatedAt: new Date().toISOString(),
    };
  }

  const symbols = plainTargets.map(t => String(t.symbol).toUpperCase());

  // 确保对应 Coin 存在以便关联 K 线与历史指标
  if (Coin?.findOrCreate) {
    for (const target of plainTargets) {
      await Coin.findOrCreate({
        where: { symbol: target.symbol.toUpperCase() },
        defaults: {
          symbol: target.symbol.toUpperCase(),
          name: target.label || target.symbol.toUpperCase(),
          current_price: null,
        },
      });
    }
  }

  const coins = Coin?.findAll
    ? await Coin.findAll({
        where: { symbol: { [Op.in]: symbols } },
        raw: true,
      })
    : [];
  const coinBySymbol = new Map(coins.map(c => [String(c.symbol).toUpperCase(), c]));
  const coinIds = coins.map(c => c.id).filter(Boolean);

  // 批量加载映射
  const mappings = CoinKlineMapping?.findAll && coinIds.length > 0
    ? await CoinKlineMapping.findAll({
        where: { coin_id: { [Op.in]: coinIds } },
        raw: true,
      })
    : [];
  const mappingByCoinId = new Map(mappings.map(m => [Number(m.coin_id), m]));

  // 批量加载全部历史 DailyMetric 用于扫描爆破负变正节点
  const allMetrics = DailyMetric?.findAll && coinIds.length > 0
    ? await DailyMetric.findAll({
        where: { coin_id: { [Op.in]: coinIds } },
        attributes: ['id', 'coin_id', 'date', 'timestamp', 'otc_index', 'explosion_index'],
        order: [['date', 'ASC'], ['timestamp', 'ASC'], ['id', 'ASC']],
        raw: true,
      })
    : [];
  const metricsByCoinId = new Map();
  allMetrics.forEach((metric) => {
    const cid = Number(metric.coin_id);
    if (!metricsByCoinId.has(cid)) metricsByCoinId.set(cid, []);
    metricsByCoinId.get(cid).push(metric);
  });

  // 受控并发（最多 4 并发）读取/刷新日线 K 线并计算双条件
  const items = await runWithConcurrency(plainTargets, 4, async (target) => {
    const symbol = String(target.symbol).toUpperCase();
    const coin = coinBySymbol.get(symbol) || { id: null, symbol, name: target.label || symbol };
    const rawMapping = coin.id ? mappingByCoinId.get(Number(coin.id)) : null;
    const effectiveMapping = resolveEffectiveKlineMapping(coin, rawMapping);
    const preferredMarket = getPreferredKlineMarket(symbol, effectiveMapping);
    const preferredTradingSymbol = effectiveMapping?.trading_symbol || null;

    const coinMetrics = coin.id ? (metricsByCoinId.get(Number(coin.id)) || []) : [];
    const condition1 = evaluateExplosionImprovement(coinMetrics);

    let resolvedMarket = preferredMarket;
    let resolvedTradingSymbol = preferredTradingSymbol;
    let klineRows = [];
    let quoteError = null;
    if (coin.id && CoinKline?.findAll) {
      try {
        klineRows = await findStoredCoinKlines({
          coinId: coin.id,
          interval: '1d',
          limit: 40,
          market: resolvedMarket,
          tradingSymbol: resolvedTradingSymbol,
          coinSymbol: symbol,
          CoinKlineModel: CoinKline,
        });

        // 当未显式配置映射且默认市场无本地行时（例如先前同步曾自动降级到 binance_spot 或 yahoo_finance），回退读取已存任意市场日线
        if (klineRows.length === 0 && !rawMapping?.enabled) {
          const fallbackRows = await findStoredCoinKlines({
            coinId: coin.id,
            interval: '1d',
            limit: 40,
            coinSymbol: symbol,
            CoinKlineModel: CoinKline,
          });
          if (fallbackRows.length > 0) {
            klineRows = fallbackRows;
            const latestStored = fallbackRows[0];
            if (latestStored?.market) resolvedMarket = latestStored.market;
            if (latestStored?.trading_symbol) resolvedTradingSymbol = latestStored.trading_symbol;
          }
        }

        const isStale = shouldRefreshStoredCoinKlines({
          rows: klineRows,
          interval: '1d',
        });

        if (CoinKline.upsert && (refreshQuotes || (syncStaleQuotes && (klineRows.length === 0 || isStale)))) {
          const isYahooPreferred = resolvedMarket === KLINE_MARKETS.YAHOO_FINANCE;
          const syncRes = await syncCoinKlines({
            coin,
            interval: '1d',
            limit: 40,
            // Yahoo 免费源受 15 分钟节流保护，只有本地完全无数据时才强制穿透
            force: isYahooPreferred
              ? klineRows.length === 0
              : Boolean(refreshQuotes || klineRows.length === 0),
            minSyncIntervalMs: isYahooPreferred
              ? YAHOO_FINANCE_SYNC_MIN_INTERVAL_MS
              : 60 * 1000,
            CoinKlineModel: CoinKline,
            klineMapping: rawMapping,
            fetchImpl,
          });
          if (syncRes?.market) {
            resolvedMarket = syncRes.market;
          }
          if (syncRes?.tradingSymbol) {
            resolvedTradingSymbol = syncRes.tradingSymbol;
          }
          if (!syncRes?.skipped) {
            klineRows = await findStoredCoinKlines({
              coinId: coin.id,
              interval: '1d',
              limit: 40,
              market: resolvedMarket,
              tradingSymbol: resolvedTradingSymbol,
              coinSymbol: symbol,
              CoinKlineModel: CoinKline,
            });
          }
        }
      } catch (err) {
        quoteError = err.message;
      }
    }

    const condition2 = evaluateFarSchellingTouch({
      farSchellingPoint: target.far_schelling_point,
      klineRows,
      fallbackPrice: coin?.current_price ?? null,
      condition1,
    });

    const bothMet = Boolean(condition1.met && condition2.met);
    let signalStage = 'watching';
    if (bothMet) {
      signalStage = 'layout_ready';
    } else if (condition2.met && !condition1.met) {
      signalStage = 'price_ready_wait_explosion';
    } else if (condition1.met && condition2.nearThreshold) {
      signalStage = 'explosion_ready_near_price';
    } else if (condition1.met) {
      signalStage = 'explosion_ready_wait_price';
    } else if (condition2.nearThreshold) {
      signalStage = 'near_price';
    }

    return {
      id: target.id,
      symbol,
      label: target.label || symbol,
      farSchellingPoint: Number(target.far_schelling_point),
      sortOrder: target.sort_order ?? 0,
      enabled: Boolean(target.enabled),
      sourceDate: target.source_date || null,
      notes: target.notes || null,
      market: resolvedMarket,
      tradingSymbol: resolvedTradingSymbol,
      logoUrl: coin?.logo_url || null,
      condition1,
      condition2,
      bothMet,
      signalStage,
      quoteError,
      updatedAt: target.updatedAt || null,
    };
  });

  if (emitNotifications) {
    await emitLongTermInAppNotifications(models, items);
  }

  const enabledItems = items.filter(item => item.enabled);
  const summary = {
    total: enabledItems.length,
    bothMetCount: enabledItems.filter(item => item.bothMet).length,
    condition1MetCount: enabledItems.filter(item => item.condition1.met).length,
    condition2MetCount: enabledItems.filter(item => item.condition2.met).length,
    nearTouchCount: enabledItems.filter(item => item.condition2.nearThreshold).length,
    readySymbols: enabledItems.filter(item => item.bothMet).map(item => item.symbol),
  };

  return {
    items,
    summary,
    updatedAt: new Date().toISOString(),
  };
}

module.exports = {
  DEFAULT_LONG_TERM_TARGETS,
  LONG_TERM_INIT_KEY,
  LONG_TERM_SYMBOL_ALIASES,
  NEAR_TOUCH_THRESHOLD_PCT,
  RECENT_WICK_LOOKBACK_DAYS,
  dedupeMetricsChronological,
  emitLongTermInAppNotifications,
  ensureDefaultLongTermTargetsSeeded,
  evaluateExplosionImprovement,
  evaluateFarSchellingTouch,
  evaluateLongTermValueOverview,
  extractAndStripLongTermSection,
  normalizeLongTermAssetName,
  normalizeLongTermValueInput,
  reconcileParsedLongTermSection,
  upsertLongTermTargetsFromParsedData,
};
