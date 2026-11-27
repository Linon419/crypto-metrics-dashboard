const DERIBIT_PUBLIC_API_BASE_URL = 'https://www.deribit.com/api/v2';
const BINANCE_EAPI_BASE_URL = 'https://eapi.binance.com/eapi/v1';
const USER_AGENT = 'crypto-metrics-dashboard/0.1';
const INSTRUMENTS_CACHE_TTL_MS = 10 * 60 * 1000;
const BOOK_SUMMARY_CACHE_TTL_MS = 30 * 1000;
const TICKER_CACHE_TTL_MS = 10 * 1000;
const BINANCE_FALLBACK_CACHE_TTL_MS = 30 * 1000;
const MAX_TICKER_CACHE_ENTRIES = 500;
const REQUEST_TIMEOUT_MS = 15 * 1000;

function createTimeoutSignal(timeoutMs = REQUEST_TIMEOUT_MS) {
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
}

const caches = {
  instruments: { expiresAt: 0, data: null },
  bookSummary: { expiresAt: 0, data: null },
  chain: { expiresAt: 0, data: null },
  binanceFallback: {
    expiresAt: 0,
    refreshedAt: 0,
    inFlight: null,
    chain: null,
    tickerByName: new Map(),
  },
  tickers: new Map(),
};

function toNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toNumber(value, fieldName) {
  const number = toNumberOrNull(value);
  if (number === null) {
    throw new Error(`Invalid ${fieldName}: ${value}`);
  }
  return number;
}

function buildDeribitPublicUrl(method, params = {}) {
  const normalizedMethod = String(method || '').replace(/^\/+/, '');
  const url = new URL(`${DERIBIT_PUBLIC_API_BASE_URL}/${normalizedMethod}`);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, String(value));
    }
  });
  return url.toString();
}

async function fetchDeribitJson(method, params, fetchImpl = global.fetch) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is unavailable in this Node runtime');
  }

  const url = buildDeribitPublicUrl(method, params);
  const response = await fetchImpl(url, {
    headers: {
      accept: 'application/json',
      'user-agent': USER_AGENT,
    },
    signal: createTimeoutSignal(),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Deribit request failed: ${response.status} ${body}`.trim());
  }

  const payload = await response.json();
  if (!payload || !Object.prototype.hasOwnProperty.call(payload, 'result')) {
    throw new Error(`Deribit response missing result for ${method}`);
  }
  return payload.result;
}

function formatExpirationDate(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function normalizeInstrument(row) {
  const expirationTimestamp = toNumber(row.expiration_timestamp, 'expiration_timestamp');
  return {
    instrumentName: String(row.instrument_name || ''),
    expirationTimestamp,
    expirationDate: formatExpirationDate(expirationTimestamp),
    strike: toNumber(row.strike, 'strike'),
    optionType: row.option_type,
    state: row.state || 'unknown',
    isActive: row.is_active !== false,
    minTradeAmount: toNumberOrNull(row.min_trade_amount),
    tickSize: toNumberOrNull(row.tick_size),
    raw: row,
  };
}

function normalizeBookSummary(row) {
  return {
    instrumentName: String(row.instrument_name || ''),
    bidPrice: toNumberOrNull(row.bid_price),
    askPrice: toNumberOrNull(row.ask_price),
    midPrice: toNumberOrNull(row.mid_price),
    markPrice: toNumberOrNull(row.mark_price),
    markIv: toNumberOrNull(row.mark_iv),
    openInterest: toNumberOrNull(row.open_interest),
    underlyingPrice: toNumberOrNull(row.underlying_price),
    underlyingIndex: row.underlying_index || null,
    interestRate: toNumberOrNull(row.interest_rate),
    volumeUsd: toNumberOrNull(row.volume_usd),
    volume: toNumberOrNull(row.volume),
    raw: row,
  };
}

function normalizeTicker(row, now = Date.now()) {
  const greeks = row.greeks || {};
  return {
    instrumentName: String(row.instrument_name || ''),
    bidPrice: toNumberOrNull(row.bid_price),
    askPrice: toNumberOrNull(row.ask_price),
    bestBidPrice: toNumberOrNull(row.best_bid_price),
    bestAskPrice: toNumberOrNull(row.best_ask_price),
    markPrice: toNumberOrNull(row.mark_price),
    markIv: toNumberOrNull(row.mark_iv),
    bidIv: toNumberOrNull(row.bid_iv),
    askIv: toNumberOrNull(row.ask_iv),
    underlyingPrice: toNumberOrNull(row.underlying_price),
    interestRate: toNumberOrNull(row.interest_rate),
    timestamp: row.timestamp ? new Date(toNumber(row.timestamp, 'timestamp')).toISOString() : new Date(now).toISOString(),
    greeks: {
      delta: toNumberOrNull(greeks.delta),
      gamma: toNumberOrNull(greeks.gamma),
      theta: toNumberOrNull(greeks.theta),
      vega: toNumberOrNull(greeks.vega),
      rho: toNumberOrNull(greeks.rho),
    },
    state: row.state || null,
    raw: row,
  };
}

function isOpenOption(option) {
  return Boolean(
    option.instrumentName &&
    option.state === 'open' &&
    option.isActive &&
    (option.optionType === 'call' || option.optionType === 'put')
  );
}

function mergeOptionChain({ instruments, summaries, now = Date.now(), cached = false, isStale = false, warnings = [] }) {
  const summaryByName = new Map(summaries.map(summary => [summary.instrumentName, summary]));
  const options = instruments
    .filter(isOpenOption)
    .map(instrument => ({
      ...instrument,
      ...(summaryByName.get(instrument.instrumentName) || {}),
      instrumentName: instrument.instrumentName,
      expirationTimestamp: instrument.expirationTimestamp,
      expirationDate: instrument.expirationDate,
      strike: instrument.strike,
      optionType: instrument.optionType,
      state: instrument.state,
      isActive: instrument.isActive,
      minTradeAmount: instrument.minTradeAmount,
      tickSize: instrument.tickSize,
    }))
    .filter(option => option.markPrice !== null || option.bidPrice !== null || option.askPrice !== null)
    .sort((left, right) => (
      left.expirationTimestamp - right.expirationTimestamp ||
      left.strike - right.strike ||
      left.optionType.localeCompare(right.optionType)
    ));

  const expirations = [...new Set(options.map(option => option.expirationDate))];
  const underlyingPrice = options.find(option => option.underlyingPrice !== null)?.underlyingPrice || null;

  return {
    currency: 'BTC',
    source: 'Deribit public API',
    cached,
    isStale,
    warnings,
    options,
    expirations,
    underlyingPrice,
    updatedAt: new Date(now).toISOString(),
    cacheAgeMs: 0,
  };
}

function resolveCache(cache, now) {
  if (cache.data && cache.expiresAt > now) {
    return cache.data;
  }
  return null;
}

function parseBinanceOptionContractName(symbol) {
  const match = String(symbol || '').trim().match(/^BTC-(\d{2})(\d{2})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/);
  if (!match) return null;
  const year = 2000 + Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const expirationTimestamp = Date.UTC(year, month, day, 8, 0, 0, 0);
  const strike = Number(match[4]);
  if (!Number.isFinite(expirationTimestamp) || !Number.isFinite(strike) || strike <= 0) return null;
  return {
    instrumentName: symbol,
    expirationTimestamp,
    expirationDate: formatExpirationDate(expirationTimestamp),
    strike,
    optionType: match[5] === 'C' ? 'call' : 'put',
  };
}

function toIvPercent(rawIv) {
  const num = toNumberOrNull(rawIv);
  if (num === null || num <= 0) return null;
  return num <= 3 ? num * 100 : num;
}

// 同一轮 setup?refresh=1 内 getChain 与多腿 getBtcOptionTicker 共享刚刷新的快照，避免并发打爆 eapi
const FORCE_REFRESH_COALESCE_MS = 3000;

async function fetchBinanceOptionFallbackBundle({ fetchImpl = global.fetch, forceRefresh = false, now = Date.now(), reason = '' } = {}) {
  const fbCache = caches.binanceFallback;
  if (fbCache.chain) {
    if (!forceRefresh && fbCache.expiresAt > now) {
      return fbCache;
    }
    if (
      forceRefresh
      && fbCache.refreshedAt > 0
      && now >= fbCache.refreshedAt
      && (now - fbCache.refreshedAt) <= FORCE_REFRESH_COALESCE_MS
    ) {
      return fbCache;
    }
  }

  if (fbCache.inFlight) {
    return fbCache.inFlight;
  }

  const loadPromise = (async () => {
    const fetchRawJson = async (url) => {
      const res = await fetchImpl(url, {
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        signal: createTimeoutSignal(),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Binance Options fallback failed: ${res.status} ${body}`.trim());
      }
      return res.json();
    };

    const [indexPayload, markList, tickerList] = await Promise.all([
      fetchRawJson(`${BINANCE_EAPI_BASE_URL}/index?underlying=BTCUSDT`),
      fetchRawJson(`${BINANCE_EAPI_BASE_URL}/mark`),
      fetchRawJson(`${BINANCE_EAPI_BASE_URL}/ticker`),
    ]);

    const underlyingPrice = toNumber(indexPayload?.indexPrice, 'Binance BTC indexPrice');
    if (!Array.isArray(markList) || !Array.isArray(tickerList)) {
      throw new Error('Invalid Binance Options mark/ticker list');
    }

    const tickerMap = new Map(tickerList.map(row => [String(row.symbol || ''), row]));
    const tickerByName = new Map();
    const options = [];

    markList.forEach((markRow) => {
      const meta = parseBinanceOptionContractName(markRow?.symbol);
      if (!meta || meta.expirationTimestamp <= now) return;

      const tk = tickerMap.get(meta.instrumentName) || {};
      const markUsd = toNumberOrNull(markRow.markPrice);
      const bidUsd = toNumberOrNull(tk.bidPrice);
      const askUsd = toNumberOrNull(tk.askPrice);
      // 统一换算为与 Deribit 完全一致的 BTC 本位价格（USD / underlyingPrice）
      const markPrice = markUsd !== null && markUsd >= 0 ? markUsd / underlyingPrice : null;
      const bidPrice = bidUsd !== null && bidUsd > 0 ? bidUsd / underlyingPrice : null;
      const askPrice = askUsd !== null && askUsd > 0 ? askUsd / underlyingPrice : null;
      const midPrice = bidPrice !== null && askPrice !== null
        ? (bidPrice + askPrice) / 2
        : markPrice;

      if (markPrice === null && bidPrice === null && askPrice === null) return;

      const markIv = toIvPercent(markRow.markIV);
      const bidIv = toIvPercent(markRow.bidIV);
      const askIv = toIvPercent(markRow.askIV);
      const interestRate = toNumberOrNull(markRow.riskFreeInterest) ?? 0;

      options.push({
        instrumentName: meta.instrumentName,
        expirationTimestamp: meta.expirationTimestamp,
        expirationDate: meta.expirationDate,
        strike: meta.strike,
        optionType: meta.optionType,
        state: 'open',
        isActive: true,
        minTradeAmount: 0.01,
        tickSize: 0.0001,
        bidPrice,
        askPrice,
        midPrice,
        markPrice,
        markIv,
        openInterest: null,
        underlyingPrice,
        underlyingIndex: 'BTCUSDT',
        interestRate,
        volumeUsd: toNumberOrNull(tk.amount),
        volume: toNumberOrNull(tk.volume),
      });

      tickerByName.set(meta.instrumentName, {
        instrumentName: meta.instrumentName,
        bidPrice,
        askPrice,
        bestBidPrice: bidPrice,
        bestAskPrice: askPrice,
        markPrice,
        markIv,
        bidIv,
        askIv,
        underlyingPrice,
        interestRate,
        timestamp: new Date(now).toISOString(),
        greeks: {
          delta: toNumberOrNull(markRow.delta),
          gamma: toNumberOrNull(markRow.gamma),
          theta: toNumberOrNull(markRow.theta),
          vega: toNumberOrNull(markRow.vega),
          rho: null,
        },
        state: 'open',
        cached: false,
        isStale: false,
        isFallback: true,
        source: 'Binance Options public API (Deribit 维护回退)',
        updatedAt: new Date(now).toISOString(),
        cacheAgeMs: 0,
      });
    });

    options.sort((left, right) => (
      left.expirationTimestamp - right.expirationTimestamp
      || left.strike - right.strike
      || left.optionType.localeCompare(right.optionType)
    ));

    if (options.length === 0) {
      throw new Error('Binance Options fallback returned no open BTC contracts');
    }

    const expirations = [...new Set(options.map(o => o.expirationDate))];
    const warningText = reason && reason.includes('system_maintenance')
      ? 'Deribit 正在系统维护 (503)，已自动切换至币安期权 (Binance Options) 实时行情。'
      : `Deribit 暂不可用，已自动切换至币安期权实时行情。`;

    const chain = {
      currency: 'BTC',
      source: 'Binance Options public API (Deribit 维护回退)',
      cached: false,
      isStale: false,
      isFallback: true,
      warnings: [warningText],
      options,
      expirations,
      underlyingPrice,
      updatedAt: new Date(now).toISOString(),
      cacheAgeMs: 0,
    };

    caches.binanceFallback = {
      expiresAt: now + BINANCE_FALLBACK_CACHE_TTL_MS,
      refreshedAt: now,
      inFlight: null,
      chain,
      tickerByName,
    };
    return caches.binanceFallback;
  })();

  caches.binanceFallback.inFlight = loadPromise;
  try {
    return await loadPromise;
  } finally {
    if (caches.binanceFallback.inFlight === loadPromise) {
      caches.binanceFallback.inFlight = null;
    }
  }
}

async function fetchBtcOptionInstruments({ fetchImpl = global.fetch, forceRefresh = false, now = Date.now() } = {}) {
  const cached = forceRefresh ? null : resolveCache(caches.instruments, now);
  if (cached) return cached;

  const result = await fetchDeribitJson('public/get_instruments', {
    currency: 'BTC',
    kind: 'option',
    expired: false,
  }, fetchImpl);

  const data = result.map(normalizeInstrument);
  caches.instruments = {
    expiresAt: now + INSTRUMENTS_CACHE_TTL_MS,
    data,
  };
  return data;
}

async function fetchBtcOptionBookSummary({ fetchImpl = global.fetch, forceRefresh = false, now = Date.now() } = {}) {
  const cached = forceRefresh ? null : resolveCache(caches.bookSummary, now);
  if (cached) return cached;

  const result = await fetchDeribitJson('public/get_book_summary_by_currency', {
    currency: 'BTC',
    kind: 'option',
  }, fetchImpl);

  const data = result.map(normalizeBookSummary);
  caches.bookSummary = {
    expiresAt: now + BOOK_SUMMARY_CACHE_TTL_MS,
    data,
  };
  return data;
}

async function getBtcOptionChain({ fetchImpl = global.fetch, forceRefresh = false, now = Date.now() } = {}) {
  const cachedChain = forceRefresh ? null : resolveCache(caches.chain, now);
  if (cachedChain) {
    return {
      ...cachedChain,
      cached: true,
      cacheAgeMs: Math.max(0, now - Date.parse(cachedChain.updatedAt)),
    };
  }

  try {
    const [instruments, summaries] = await Promise.all([
      fetchBtcOptionInstruments({ fetchImpl, forceRefresh, now }),
      fetchBtcOptionBookSummary({ fetchImpl, forceRefresh, now }),
    ]);
    const data = mergeOptionChain({ instruments, summaries, now });
    caches.chain = {
      expiresAt: now + BOOK_SUMMARY_CACHE_TTL_MS,
      data,
    };
    return data;
  } catch (error) {
    if (caches.chain.data) {
      return {
        ...caches.chain.data,
        cached: true,
        isStale: true,
        cacheAgeMs: Math.max(0, now - Date.parse(caches.chain.data.updatedAt)),
        warnings: [`Using stale Deribit option chain: ${error.message}`],
      };
    }

    try {
      const fallback = await fetchBinanceOptionFallbackBundle({
        fetchImpl,
        forceRefresh,
        now,
        reason: error.message || String(error),
      });
      return fallback.chain;
    } catch {
      throw error;
    }
  }
}

async function getBtcOptionTicker({ instrumentName, fetchImpl = global.fetch, forceRefresh = false, now = Date.now() } = {}) {
  if (!instrumentName) {
    throw new Error('instrumentName is required');
  }

  // 若合约名是币安 YYMMDD 格式（如 BTC-261225-62000-C），直接走币安容灾缓存/拉取，严禁未命中时向 Deribit 穿透发送无效合约名
  if (/^BTC-\d{6}-\d+(?:\.\d+)?-[CP]$/.test(instrumentName)) {
    const bundle = await fetchBinanceOptionFallbackBundle({ fetchImpl, forceRefresh, now });
    const fbTicker = bundle.tickerByName.get(instrumentName);
    if (!fbTicker) {
      throw new Error(`Binance option instrument not found or expired: ${instrumentName}`);
    }
    return fbTicker;
  }

  const cached = caches.tickers.get(instrumentName);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return {
      ...cached.data,
      cached: true,
      cacheAgeMs: Math.max(0, now - Date.parse(cached.data.updatedAt)),
    };
  }

  let result;
  try {
    result = await fetchDeribitJson('public/ticker', {
      instrument_name: instrumentName,
    }, fetchImpl);
  } catch (error) {
    if (cached?.data) {
      return {
        ...cached.data,
        cached: true,
        isStale: true,
        cacheAgeMs: Math.max(0, now - Date.parse(cached.data.updatedAt)),
      };
    }
    throw error;
  }

  const data = {
    ...normalizeTicker(result, now),
    cached: false,
    isStale: false,
    updatedAt: new Date(now).toISOString(),
    cacheAgeMs: 0,
  };

  if (caches.tickers.has(instrumentName)) {
    caches.tickers.delete(instrumentName);
  } else if (caches.tickers.size >= MAX_TICKER_CACHE_ENTRIES) {
    // 优先淘汰已过期项，仍超上限则按插入顺序淘汰最旧项
    for (const [key, entry] of caches.tickers.entries()) {
      if (entry.expiresAt <= now) {
        caches.tickers.delete(key);
      }
    }
    while (caches.tickers.size >= MAX_TICKER_CACHE_ENTRIES) {
      caches.tickers.delete(caches.tickers.keys().next().value);
    }
  }

  caches.tickers.set(instrumentName, {
    expiresAt: now + TICKER_CACHE_TTL_MS,
    data,
  });
  return data;
}

module.exports = {
  DERIBIT_PUBLIC_API_BASE_URL,
  buildDeribitPublicUrl,
  fetchBtcOptionBookSummary,
  fetchBtcOptionInstruments,
  getBtcOptionChain,
  getBtcOptionTicker,
  mergeOptionChain,
  normalizeBookSummary,
  normalizeInstrument,
  normalizeTicker,
  __testUtils: {
    clearCaches() {
      caches.instruments = { expiresAt: 0, data: null };
      caches.bookSummary = { expiresAt: 0, data: null };
      caches.chain = { expiresAt: 0, data: null };
      caches.binanceFallback = {
        expiresAt: 0,
        refreshedAt: 0,
        inFlight: null,
        chain: null,
        tickerByName: new Map(),
      };
      caches.tickers.clear();
    },
  },
};
