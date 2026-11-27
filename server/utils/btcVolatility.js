const BINANCE_USDM_KLINES_URL = 'https://fapi.binance.com/fapi/v1/klines';
const BINANCE_EAPI_INDEX_URL = 'https://eapi.binance.com/eapi/v1/index';
const BINANCE_EAPI_MARK_URL = 'https://eapi.binance.com/eapi/v1/mark';
const DERIBIT_API_URL = 'https://www.deribit.com/api/v2/public/get_volatility_index_data';
const DEFAULT_ATR_PERIOD = 14;
const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;
const DERIBIT_DIRECT_DVOL_RESOLUTIONS = new Set(['1', '60', '3600', '43200', '1D']);
// Deribit 每页最多 1000 个点，限制翻页次数避免极端区间打爆上游
const DERIBIT_DVOL_MAX_PAGES = 20;

function toNumber(value, fieldName) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new Error(`Invalid ${fieldName}: ${value}`);
  }
  return number;
}

function parseBinanceDailyKline(kline) {
  if (!Array.isArray(kline) || kline.length < 7) {
    throw new Error('Invalid Binance daily kline payload');
  }

  return {
    openTime: new Date(toNumber(kline[0], 'openTime')),
    open: toNumber(kline[1], 'open'),
    high: toNumber(kline[2], 'high'),
    low: toNumber(kline[3], 'low'),
    close: toNumber(kline[4], 'close'),
    closeTime: new Date(toNumber(kline[6], 'closeTime')),
  };
}

function calculateTrueRange(kline, previousClose) {
  return Math.max(
    kline.high - kline.low,
    Math.abs(kline.high - previousClose),
    Math.abs(kline.low - previousClose)
  );
}

function calculateAtr(klines, period = DEFAULT_ATR_PERIOD) {
  if (!Array.isArray(klines) || klines.length < period + 1) {
    throw new Error(`At least ${period + 1} daily klines are required to calculate ATR(${period})`);
  }

  const recent = klines.slice(-(period + 1));
  const trueRanges = [];

  for (let index = 1; index < recent.length; index += 1) {
    trueRanges.push(calculateTrueRange(recent[index], recent[index - 1].close));
  }

  const sum = trueRanges.reduce((total, value) => total + value, 0);
  return sum / period;
}

function calculateDailyRv({ atr, currentPrice }) {
  if (!Number.isFinite(atr) || atr <= 0) {
    throw new Error(`Invalid ATR: ${atr}`);
  }
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) {
    throw new Error(`Invalid current price: ${currentPrice}`);
  }

  return atr / currentPrice;
}

function calculateDailyIvFromDvol(dvolAnnualizedPercent) {
  const dvol = toNumber(dvolAnnualizedPercent, 'DVOL');
  if (dvol <= 0) {
    throw new Error(`Invalid DVOL: ${dvolAnnualizedPercent}`);
  }

  return (dvol / 100) / Math.sqrt(365);
}

function classifyVolatilityComparison({ dailyRv, dailyIv }) {
  if (!Number.isFinite(dailyRv) || !Number.isFinite(dailyIv) || dailyRv <= 0 || dailyIv <= 0) {
    return {
      label: '数据不足',
      bias: 'neutral',
      spread: null,
      ratio: null,
    };
  }

  const spread = dailyIv - dailyRv;
  const ratio = dailyIv / dailyRv;

  if (ratio >= 1.1) {
    return { label: 'IV溢价', bias: 'iv_premium', spread, ratio };
  }
  if (ratio <= 0.9) {
    return { label: 'RV高于IV', bias: 'rv_premium', spread, ratio };
  }
  return { label: '接近', bias: 'balanced', spread, ratio };
}

function buildBinanceDailyKlinesUrl({ symbol = 'BTCUSDT', limit = DEFAULT_ATR_PERIOD + 1 } = {}) {
  const params = new URLSearchParams({
    symbol,
    interval: '1d',
    limit: String(limit),
  });

  return `${BINANCE_USDM_KLINES_URL}?${params.toString()}`;
}

function buildDeribitDvolUrl({ currency = 'BTC', lookbackHours = 6, now = Date.now() } = {}) {
  const params = new URLSearchParams({
    currency,
    start_timestamp: String(now - lookbackHours * ONE_HOUR_MS),
    end_timestamp: String(now),
    resolution: '60',
  });

  return `${DERIBIT_API_URL}?${params.toString()}`;
}

async function fetchJson(url, fetchImpl) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is unavailable in this Node runtime');
  }

  const response = await fetchImpl(url, {
    headers: {
      accept: 'application/json',
      'user-agent': 'crypto-metrics-dashboard/0.1',
    },
    signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15000) : undefined,
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Market data request failed: ${response.status} ${body}`.trim());
  }

  return response.json();
}

async function fetchBinanceDailyKlines({ symbol = 'BTCUSDT', period = DEFAULT_ATR_PERIOD, fetchImpl = global.fetch } = {}) {
  const url = buildBinanceDailyKlinesUrl({ symbol, limit: period + 1 });
  const payload = await fetchJson(url, fetchImpl);
  if (!Array.isArray(payload) || payload.length < period + 1) {
    throw new Error('Binance daily kline response does not contain enough rows');
  }

  return payload.map(parseBinanceDailyKline);
}

async function fetchDeribitDvol({ currency = 'BTC', fetchImpl = global.fetch, now = Date.now() } = {}) {
  const url = buildDeribitDvolUrl({ currency, now });
  const payload = await fetchJson(url, fetchImpl);
  const rows = payload?.result?.data;

  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('Deribit DVOL response is empty');
  }

  const latest = rows[rows.length - 1];
  return parseDeribitDvolCandle(latest);
}

/**
 * 解析币安期权合约名，例如 "BTC-261225-62000-C" -> { underlying: 'BTC', expiryMs, strike: 62000, side: 'C' }
 */
function parseBinanceOptionSymbol(symbol) {
  const match = String(symbol || '').trim().match(/^([A-Z]+)-(\d{2})(\d{2})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/);
  if (!match) return null;
  const year = 2000 + Number(match[2]);
  const month = Number(match[3]) - 1;
  const day = Number(match[4]);
  // 币安期权统一在到期日 08:00 UTC 交割
  const expiryMs = Date.UTC(year, month, day, 8, 0, 0, 0);
  const strike = Number(match[5]);
  if (!Number.isFinite(expiryMs) || !Number.isFinite(strike) || strike <= 0) return null;

  return {
    underlying: match[1],
    expiryMs,
    strike,
    side: match[6],
  };
}

/**
 * Deribit 维护（如 503 system_maintenance）时，从 Binance Options 公共接口计算 ~30 天平值期权年化隐含波动率（百分比刻度，对齐 DVOL）
 */
async function fetchBinanceAtmOptionIv({
  underlying = 'BTCUSDT',
  spotPriceHint = null,
  fetchImpl = global.fetch,
  now = Date.now(),
} = {}) {
  const indexUrl = `${BINANCE_EAPI_INDEX_URL}?${new URLSearchParams({ underlying }).toString()}`;
  const [indexPayload, markPayload] = await Promise.all([
    fetchJson(indexUrl, fetchImpl).catch(() => null),
    fetchJson(BINANCE_EAPI_MARK_URL, fetchImpl),
  ]);

  if (!Array.isArray(markPayload) || markPayload.length === 0) {
    throw new Error('Binance Options markIV response is empty');
  }

  const indexSpot = Number(indexPayload?.indexPrice);
  const spotPrice = Number.isFinite(indexSpot) && indexSpot > 0
    ? indexSpot
    : (Number.isFinite(Number(spotPriceHint)) && Number(spotPriceHint) > 0 ? Number(spotPriceHint) : null);
  if (!spotPrice) {
    throw new Error('Unable to resolve BTC spot price for Binance Options ATM IV');
  }

  const baseAsset = underlying.replace(/USDT$/i, '') || 'BTC';
  const minExpiryMs = now + 2 * ONE_DAY_MS;
  const targetExpiryMs = now + 30 * ONE_DAY_MS;

  const parsedContracts = [];
  markPayload.forEach((entry) => {
    const meta = parseBinanceOptionSymbol(entry?.symbol);
    if (!meta || meta.underlying !== baseAsset || meta.expiryMs <= minExpiryMs) return;
    const rawMarkIv = Number(entry?.markIV);
    // Binance eapi markIV 为小数形式（0.486 表示 48.6%），兼容若大于 3 则已是百分比
    if (!Number.isFinite(rawMarkIv) || rawMarkIv <= 0) return;
    const annualizedPercent = rawMarkIv <= 3 ? rawMarkIv * 100 : rawMarkIv;
    if (annualizedPercent <= 0 || annualizedPercent > 500) return;

    parsedContracts.push({
      symbol: entry.symbol,
      expiryMs: meta.expiryMs,
      strike: meta.strike,
      strikeDistance: Math.abs(meta.strike - spotPrice),
      annualizedPercent,
    });
  });

  if (parsedContracts.length === 0) {
    throw new Error('No valid BTC option contracts found in Binance markIV payload');
  }

  const expiries = [...new Set(parsedContracts.map(c => c.expiryMs))]
    .sort((a, b) => Math.abs(a - targetExpiryMs) - Math.abs(b - targetExpiryMs));
  const bestExpiryMs = expiries[0];

  const atmCandidates = parsedContracts
    .filter(c => c.expiryMs === bestExpiryMs)
    .sort((a, b) => a.strikeDistance - b.strikeDistance)
    .slice(0, 4);

  const annualizedIvPercent = atmCandidates.reduce((sum, c) => sum + c.annualizedPercent, 0) / atmCandidates.length;
  const expiryDateStr = new Date(bestExpiryMs).toISOString().slice(0, 10);

  return {
    timestamp: new Date(Number(indexPayload?.time) || now).toISOString(),
    open: annualizedIvPercent,
    high: annualizedIvPercent,
    low: annualizedIvPercent,
    close: annualizedIvPercent,
    source: `Binance Options ATM IV (${expiryDateStr} 容灾回退)`,
    isFallback: true,
  };
}

function parseDeribitDvolCandle(row) {
  if (!Array.isArray(row) || row.length < 5) {
    throw new Error('Invalid Deribit DVOL candle payload');
  }

  return {
    timestamp: new Date(toNumber(row[0], 'dvolTimestamp')).toISOString(),
    open: toNumber(row[1], 'dvolOpen'),
    high: toNumber(row[2], 'dvolHigh'),
    low: toNumber(row[3], 'dvolLow'),
    close: toNumber(row[4], 'dvolClose'),
  };
}

function normalizeDvolResolution(resolution) {
  const value = String(resolution || '60').trim();
  return value.toLowerCase() === '1d' ? '1D' : value;
}

function parseResolutionSeconds(resolution) {
  const normalized = normalizeDvolResolution(resolution);
  if (normalized === '1D') {
    return 24 * 60 * 60;
  }

  const seconds = Number(normalized);
  if (!Number.isInteger(seconds) || seconds <= 0) {
    throw new Error(`Invalid DVOL resolution: ${resolution}`);
  }
  return seconds;
}

function resolveDvolSourceResolution(resolution) {
  const normalized = normalizeDvolResolution(resolution);
  if (DERIBIT_DIRECT_DVOL_RESOLUTIONS.has(normalized)) {
    return normalized;
  }

  const seconds = parseResolutionSeconds(normalized);
  if (seconds > 3600 && seconds % 3600 === 0) {
    return '3600';
  }
  if (seconds > 60 && seconds % 60 === 0) {
    return '60';
  }
  if (seconds > 1) {
    return '1';
  }

  throw new Error(`Unsupported DVOL resolution: ${resolution}`);
}

function aggregateDvolCandles(candles, resolution) {
  const targetSeconds = parseResolutionSeconds(resolution);
  const targetMs = targetSeconds * 1000;
  const sortedCandles = [...candles].sort((left, right) => (
    Date.parse(left.timestamp) - Date.parse(right.timestamp)
  ));
  const buckets = new Map();

  sortedCandles.forEach((candle) => {
    const timestampMs = Date.parse(candle.timestamp);
    if (!Number.isFinite(timestampMs)) {
      throw new Error(`Invalid DVOL candle timestamp: ${candle.timestamp}`);
    }

    const bucketMs = Math.floor(timestampMs / targetMs) * targetMs;
    const existing = buckets.get(bucketMs);
    if (existing) {
      existing.high = Math.max(existing.high, candle.high);
      existing.low = Math.min(existing.low, candle.low);
      existing.close = candle.close;
      return;
    }

    buckets.set(bucketMs, {
      timestamp: new Date(bucketMs).toISOString(),
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
    });
  });

  return Array.from(buckets.entries())
    .sort(([left], [right]) => left - right)
    .map(([, candle]) => candle);
}

async function fetchDeribitDvolCandles({
  currency = 'BTC',
  fetchImpl = global.fetch,
  lookbackHours = 24 * 30,
  now = Date.now(),
  resolution = '60',
  maxPages = DERIBIT_DVOL_MAX_PAGES,
} = {}) {
  const startTimestamp = now - lookbackHours * ONE_HOUR_MS;
  const pageLimit = Number.isFinite(Number(maxPages)) && Number(maxPages) > 0
    ? Math.floor(Number(maxPages))
    : DERIBIT_DVOL_MAX_PAGES;
  const candlesByTimestamp = new Map();
  let endTimestamp = now;

  // Deribit 单次最多返回 1000 个点，且丢掉的是靠前的一段，
  // 必须顺着 continuation（下一页的 end_timestamp）往回翻，否则历史会被静默截断
  for (let page = 0; page < pageLimit; page += 1) {
    const params = new URLSearchParams({
      currency,
      start_timestamp: String(startTimestamp),
      end_timestamp: String(endTimestamp),
      resolution: String(resolution),
    });
    const payload = await fetchJson(`${DERIBIT_API_URL}?${params.toString()}`, fetchImpl);
    const rows = payload?.result?.data;
    if (!Array.isArray(rows) || rows.length === 0) break;

    rows.forEach((row) => {
      const candle = parseDeribitDvolCandle(row);
      candlesByTimestamp.set(Date.parse(candle.timestamp), candle);
    });

    const continuation = Number(payload?.result?.continuation);
    if (
      payload?.result?.continuation === null
      || payload?.result?.continuation === undefined
      || !Number.isFinite(continuation)
      || continuation <= startTimestamp
      || continuation >= endTimestamp
    ) {
      break;
    }
    endTimestamp = continuation;
  }

  if (candlesByTimestamp.size === 0) {
    throw new Error('Deribit DVOL history response is empty');
  }

  return Array.from(candlesByTimestamp.entries())
    .sort(([left], [right]) => left - right)
    .map(([, candle]) => candle);
}

async function buildBtcVolatilityHistory({
  fetchImpl = global.fetch,
  lookbackHours = 24 * 30,
  now = Date.now(),
  resolution = '60',
} = {}) {
  const targetResolution = normalizeDvolResolution(resolution);
  const sourceResolution = resolveDvolSourceResolution(targetResolution);
  const sourceCandles = await fetchDeribitDvolCandles({
    fetchImpl,
    lookbackHours,
    now,
    resolution: sourceResolution,
  });
  const candles = sourceResolution === targetResolution
    ? sourceCandles
    : aggregateDvolCandles(sourceCandles, targetResolution);

  return {
    symbol: 'BTC',
    source: 'Deribit BTC DVOL',
    resolution: targetResolution,
    sourceResolution,
    lookbackHours,
    candles,
    timestamps: {
      generatedAt: new Date(now).toISOString(),
      firstCandleAt: candles[0]?.timestamp || null,
      lastCandleAt: candles[candles.length - 1]?.timestamp || null,
    },
  };
}

async function buildBtcVolatilitySnapshot({
  fetchImpl = global.fetch,
  period = DEFAULT_ATR_PERIOD,
  now = Date.now(),
  allowFallbackIv = true,
} = {}) {
  const klines = await fetchBinanceDailyKlines({ period, fetchImpl });
  const atr = calculateAtr(klines, period);
  const latestKline = klines[klines.length - 1];
  const currentPrice = latestKline.close;

  let dvol = null;
  let ivSource = 'Deribit BTC DVOL';
  let isFallbackIv = false;
  let fallbackReason = null;

  try {
    dvol = await fetchDeribitDvol({ fetchImpl, now });
  } catch (deribitError) {
    if (!allowFallbackIv) {
      throw deribitError;
    }
    fallbackReason = deribitError.message || String(deribitError);
    const binanceAtmIv = await fetchBinanceAtmOptionIv({
      spotPriceHint: currentPrice,
      fetchImpl,
      now,
    });
    dvol = binanceAtmIv;
    ivSource = binanceAtmIv.source;
    isFallbackIv = true;
  }

  const dailyRv = calculateDailyRv({ atr, currentPrice });
  const dailyIv = calculateDailyIvFromDvol(dvol.close);
  const comparison = classifyVolatilityComparison({ dailyRv, dailyIv });

  return {
    symbol: 'BTC',
    period,
    currentPrice,
    atr,
    dailyRv,
    dvolAnnualizedPercent: dvol.close,
    dailyIv,
    comparison,
    isFallbackIv,
    fallbackReason,
    sources: {
      rv: 'Binance USD-M BTCUSDT 1d klines',
      iv: ivSource,
    },
    timestamps: {
      generatedAt: new Date(now).toISOString(),
      latestKlineOpenTime: latestKline.openTime.toISOString(),
      latestKlineCloseTime: latestKline.closeTime.toISOString(),
      dvolTimestamp: dvol.timestamp,
    },
  };
}

module.exports = {
  BINANCE_EAPI_INDEX_URL,
  BINANCE_EAPI_MARK_URL,
  BINANCE_USDM_KLINES_URL,
  DERIBIT_API_URL,
  DERIBIT_DVOL_MAX_PAGES,
  DEFAULT_ATR_PERIOD,
  buildBinanceDailyKlinesUrl,
  buildBtcVolatilityHistory,
  buildBtcVolatilitySnapshot,
  buildDeribitDvolUrl,
  aggregateDvolCandles,
  calculateAtr,
  calculateDailyIvFromDvol,
  calculateDailyRv,
  calculateTrueRange,
  classifyVolatilityComparison,
  fetchBinanceAtmOptionIv,
  fetchBinanceDailyKlines,
  fetchDeribitDvol,
  fetchDeribitDvolCandles,
  parseBinanceDailyKline,
  parseBinanceOptionSymbol,
  parseDeribitDvolCandle,
  parseResolutionSeconds,
  resolveDvolSourceResolution,
};
