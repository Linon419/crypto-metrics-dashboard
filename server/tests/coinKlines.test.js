const assert = require('assert');
const express = require('express');
const { Op } = require('sequelize');

const {
  DERIBIT_BTC_DVOL_MARKET,
  DERIBIT_BTC_DVOL_SYMBOL,
  CHINA_FUTURES_SINA_MARKET,
  YAHOO_FINANCE_MARKET,
  YAHOO_FINANCE_SYNC_MIN_INTERVAL_MS,
  buildChinaFuturesSinaUrl,
  buildCoinKlineBackfillChunks,
  buildBinanceUsdmKlinesUrl,
  buildYahooFinanceChartUrl,
  clearYahooSyncCache,
  fetchBinanceUsdmKlines,
  fetchChinaFuturesSinaKlines,
  findCoinKlineBackfillGaps,
  findStoredCoinKlines,
  getPreferredKlineMarket,
  mergePreferredAndYahooKlines,
  normalizeInterval,
  parseBinanceKlineRow,
  parseChinaFuturesSinaKlineRows,
  resolveYahooSymbol,
  shouldBlendYahooHistory,
  shouldRefreshStoredCoinKlines,
  shouldUseYahooFinance,
  syncCoinKlines,
} = require('../utils/coinKlines');
const coinsRouter = require('../routes/coins');

async function run() {
  assert.throws(
    () => normalizeInterval('15m'),
    error => error?.code === 'KLINE_INTERVAL_DISABLED',
    '底层 K 线同步必须拒绝已停用的 15m 周期'
  );

  const defaultBackfillOptions = coinsRouter.__test.normalizeBackfillOptions({});
  // 15m 已停止采集，不再进入默认回补周期
  assert.deepStrictEqual(defaultBackfillOptions.intervals, ['1h', '4h', '1d']);
  assert.strictEqual(defaultBackfillOptions.interval, '1h');
  assert.strictEqual(defaultBackfillOptions.limit, 1500);

  assert.throws(
    () => coinsRouter.__test.normalizeBackfillOptions({ interval: '15m' }),
    error => error?.code === 'KLINE_INTERVAL_DISABLED',
    '管理后台不得重新提交 15m 回填任务'
  );

  const app = express();
  app.use('/api/coins', coinsRouter);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/coins/BTC/klines?interval=15m`
    );
    const body = await response.json();
    assert.strictEqual(response.status, 400);
    assert.strictEqual(body.code, 'KLINE_INTERVAL_DISABLED');
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()));
    });
  }

  const legacyBackfillOptions = coinsRouter.__test.normalizeBackfillOptions({
    interval: '4h',
    limit: 2000,
    delayMs: 100,
    maxChunksPerCoin: 300,
  });
  assert.deepStrictEqual(legacyBackfillOptions.intervals, ['4h']);
  assert.strictEqual(legacyBackfillOptions.limit, 1500);
  assert.strictEqual(legacyBackfillOptions.delayMs, 3000);
  assert.strictEqual(legacyBackfillOptions.maxChunksPerCoin, 200);

  const multiBackfillOptions = coinsRouter.__test.normalizeBackfillOptions({
    intervals: ['4h', '1h', '4h', '1d'],
  });
  assert.deepStrictEqual(multiBackfillOptions.intervals, ['4h', '1h', '1d']);

  const row = [
    Date.UTC(2026, 0, 1),
    '100.5',
    '111.25',
    '95.75',
    '108.125',
    '1234.5',
    Date.UTC(2026, 0, 1, 23, 59, 59, 999),
    '130000',
    2500,
    '620.2',
    '65500',
    '0',
  ];

  const parsed = parseBinanceKlineRow(row, {
    coinId: 7,
    coinSymbol: 'BTC',
    tradingSymbol: 'BTCUSDT',
    interval: '1d',
  });

  assert.deepStrictEqual(parsed, {
    coin_id: 7,
    coin_symbol: 'BTC',
    trading_symbol: 'BTCUSDT',
    market: 'binance_usdm_perpetual',
    interval: '1d',
    open_time: new Date(Date.UTC(2026, 0, 1)),
    close_time: new Date(Date.UTC(2026, 0, 1, 23, 59, 59, 999)),
    open_price: 100.5,
    high_price: 111.25,
    low_price: 95.75,
    close_price: 108.125,
    volume: 1234.5,
    quote_volume: 130000,
    trade_count: 2500,
  });

  const url = buildBinanceUsdmKlinesUrl({
    symbol: 'ETHUSDT',
    interval: '4h',
    limit: 300,
    startTime: Date.UTC(2026, 0, 1),
    endTime: Date.UTC(2026, 1, 1),
  });

  assert.match(url, /\/fapi\/v1\/klines\?/);
  assert.match(url, /symbol=ETHUSDT/);
  assert.match(url, /interval=4h/);
  assert.match(url, /limit=300/);
  assert.match(url, /startTime=1767225600000/);
  assert.match(url, /endTime=1769904000000/);

  const maxLimitUrl = buildBinanceUsdmKlinesUrl({
    symbol: 'BTC',
    interval: '4h',
    limit: 9999,
  });
  assert.match(maxLimitUrl, /limit=1500/);

  const storedQueryOptions = [];
  await findStoredCoinKlines({
    coinId: 1,
    interval: '4h',
    limit: 1500,
    startTime: Date.UTC(2023, 0, 1),
    endTime: Date.UTC(2026, 5, 18, 23, 59, 59, 999),
    CoinKlineModel: {
      async findAll(options) {
        storedQueryOptions.push(options);
        return [];
      },
    },
  });
  assert.ok(storedQueryOptions[0].limit > 1500);
  assert.strictEqual(storedQueryOptions[0].limit, 7592);

  const latestWindowQueryOptions = [];
  await findStoredCoinKlines({
    coinId: 1,
    interval: '4h',
    limit: 9999,
    CoinKlineModel: {
      async findAll(options) {
        latestWindowQueryOptions.push(options);
        return [];
      },
    },
  });
  assert.strictEqual(latestWindowQueryOptions[0].limit, 1500);

  const yahooRegularSessionQueryOptions = [];
  await findStoredCoinKlines({
    coinId: 1,
    interval: '1h',
    market: YAHOO_FINANCE_MARKET,
    tradingSymbol: 'AMZN',
    limit: 1500,
    CoinKlineModel: {
      async findAll(options) {
        yahooRegularSessionQueryOptions.push(options);
        return [];
      },
    },
  });
  assert.strictEqual(yahooRegularSessionQueryOptions[0].where.volume[Op.gt], 0);

  const regularBuckets = await findStoredCoinKlines({
    coinId: 1, interval: '4h', market: YAHOO_FINANCE_MARKET, tradingSymbol: 'AMZN',
    CoinKlineModel: {
      async findAll({ where }) {
        assert.strictEqual(where.volume, undefined);
        return [16, 12, 8].map(hour => ({ ...where, open_time: new Date(Date.UTC(2025, 10, 25, hour)),
          volume: hour === 16 ? 100 : 0 }));
      },
    },
  });
  assert.deepStrictEqual(regularBuckets.map(row => row.volume), [100, 0]);

  const stockRows = [20, 16, 12].map(hour => ({ market: YAHOO_FINANCE_MARKET, trading_symbol: 'AAPL',
    interval: '4h', open_time: new Date(Date.UTC(2025, 6, 8, hour)), volume: hour === 20 ? 0 : 100 }));
  const latestStock = () => findStoredCoinKlines({
    coinId: 1, interval: '4h', market: YAHOO_FINANCE_MARKET, tradingSymbol: 'AAPL', limit: 1,
    CoinKlineModel: {
      async findAll({ where, limit }) {
        const before = where.open_time?.[Op.lt];
        return stockRows.filter(row => !before || row.open_time < before).slice(0, limit);
      },
    },
  });
  assert.deepStrictEqual(await latestStock(), [stockRows[1]]);
  stockRows[0].volume = 17;
  assert.deepStrictEqual(await latestStock(), [stockRows[1]]);

  const yahooIndexSessionQueryOptions = [];
  await findStoredCoinKlines({
    coinId: 1,
    interval: '4h',
    market: YAHOO_FINANCE_MARKET,
    tradingSymbol: '^HSNP',
    limit: 1500,
    CoinKlineModel: {
      async findAll(options) {
        yahooIndexSessionQueryOptions.push(options);
        return [];
      },
    },
  });
  assert.strictEqual(yahooIndexSessionQueryOptions[0].where.volume, undefined);

  const yahooExtendedSessionQueryOptions = [];
  await findStoredCoinKlines({
    coinId: 1,
    interval: '4h',
    market: YAHOO_FINANCE_MARKET,
    tradingSymbol: 'AMZN',
    includePrePost: true,
    limit: 1500,
    CoinKlineModel: {
      async findAll(options) {
        yahooExtendedSessionQueryOptions.push(options);
        return [];
      },
    },
  });
  assert.strictEqual(yahooExtendedSessionQueryOptions[0].where.volume, undefined);

  const preferredRows = [
    {
      market: 'binance_usdm_perpetual',
      open_time: new Date(Date.UTC(2026, 0, 2)),
    },
    {
      market: 'binance_usdm_perpetual',
      open_time: new Date(Date.UTC(2026, 0, 1)),
    },
  ];
  const yahooRows = [
    {
      market: YAHOO_FINANCE_MARKET,
      open_time: new Date(Date.UTC(2026, 0, 1)),
    },
    {
      market: YAHOO_FINANCE_MARKET,
      open_time: new Date(Date.UTC(2025, 11, 31)),
    },
  ];
  const blendedRows = mergePreferredAndYahooKlines({
    preferredRows,
    yahooRows,
    interval: '1d',
    limit: 365,
  });
  assert.deepStrictEqual(
    blendedRows.map(item => [item.market, item.open_time.toISOString()]),
    [
      ['binance_usdm_perpetual', '2026-01-02T00:00:00.000Z'],
      ['binance_usdm_perpetual', '2026-01-01T00:00:00.000Z'],
      [YAHOO_FINANCE_MARKET, '2025-12-31T00:00:00.000Z'],
    ]
  );

  const yahooOnlyRows = mergePreferredAndYahooKlines({
    preferredRows: [],
    yahooRows,
    interval: '1d',
    limit: 365,
  });
  assert.deepStrictEqual(yahooOnlyRows, yahooRows);
  assert.strictEqual(shouldBlendYahooHistory('TSLA', {
    enabled: true,
    market: 'binance_usdm_perpetual',
  }), true);
  assert.strictEqual(shouldBlendYahooHistory('BTC', {
    enabled: true,
    market: 'binance_usdm_perpetual',
  }), false);
  assert.strictEqual(shouldBlendYahooHistory('TSLA', {
    enabled: true,
    market: YAHOO_FINANCE_MARKET,
  }), false);
  assert.strictEqual(shouldUseYahooFinance('TSLA', {
    enabled: true,
    market: 'binance_usdm_perpetual',
  }), false);

  assert.strictEqual(shouldRefreshStoredCoinKlines({
    rows: [{
      open_time: new Date(Date.UTC(2026, 5, 8)),
      close_time: new Date(Date.UTC(2026, 5, 8, 23, 59, 59, 999)),
    }],
    interval: '1d',
    now: Date.UTC(2026, 5, 17, 9),
  }), true);

  assert.strictEqual(shouldRefreshStoredCoinKlines({
    rows: [{
      open_time: new Date(Date.UTC(2026, 5, 17, 8)),
      close_time: new Date(Date.UTC(2026, 5, 17, 11, 59, 59, 999)),
    }],
    interval: '4h',
    now: Date.UTC(2026, 5, 17, 9),
  }), false);

  assert.strictEqual(shouldRefreshStoredCoinKlines({
    rows: [{
      open_time: new Date(Date.UTC(2026, 5, 8)),
      close_time: new Date(Date.UTC(2026, 5, 8, 23, 59, 59, 999)),
    }],
    interval: '1d',
    endTime: Date.UTC(2026, 5, 9) - 1,
    now: Date.UTC(2026, 5, 17, 9),
  }), false);

  const upserted = [];
  const fakeModel = {
    async upsert(payload) {
      upserted.push(payload);
    },
  };
  const fetchImpl = async () => ({
    ok: true,
    json: async () => [row],
  });

  const result = await syncCoinKlines({
    coin: { id: 7, symbol: 'BTC' },
    interval: '1d',
    limit: 1,
    fetchImpl,
    CoinKlineModel: fakeModel,
  });

  assert.strictEqual(result.saved, 1);
  assert.strictEqual(result.tradingSymbol, 'BTCUSDT');
  assert.strictEqual(upserted.length, 1);
  assert.strictEqual(upserted[0].open_price, 100.5);
  assert.strictEqual(upserted[0].close_price, 108.125);

  const rateLimitUpserted = [];
  const rateLimitFetchImpl = async () => ({
    ok: true,
    headers: {
      get(name) {
        const headers = {
          'x-mbx-used-weight-1m': '1234',
          'retry-after': '7',
        };
        return headers[String(name).toLowerCase()] || null;
      },
    },
    json: async () => [row],
  });
  const rateLimitResult = await syncCoinKlines({
    coin: { id: 70, symbol: 'BTC' },
    interval: '1d',
    limit: 1,
    fetchImpl: rateLimitFetchImpl,
    CoinKlineModel: {
      async upsert(payload) {
        rateLimitUpserted.push(payload);
      },
    },
  });

  assert.strictEqual(rateLimitResult.rateLimit.usedWeight1m, 1234);
  assert.strictEqual(rateLimitResult.rateLimit.retryAfterMs, 7000);
  assert.strictEqual(rateLimitUpserted.length, 1);

  let rateLimitError = null;
  try {
    await fetchBinanceUsdmKlines({
      symbol: 'BTC',
      interval: '1d',
      limit: 1,
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        headers: {
          get(name) {
            const headers = {
              'x-mbx-used-weight-1m': '2401',
              'retry-after': '11',
            };
            return headers[String(name).toLowerCase()] || null;
          },
        },
        text: async () => '{"code":-1003,"msg":"Too many requests"}',
      }),
    });
  } catch (error) {
    rateLimitError = error;
  }
  assert.strictEqual(rateLimitError.status, 429);
  assert.strictEqual(rateLimitError.retryAfterMs, 11000);
  assert.strictEqual(rateLimitError.rateLimit.usedWeight1m, 2401);

  const fallbackUrls = [];
  const spotUpserted = [];
  const spotModel = {
    async upsert(payload) {
      spotUpserted.push(payload);
    },
  };
  const fallbackFetchImpl = async (url) => {
    fallbackUrls.push(String(url));
    if (String(url).includes('/fapi/')) {
      return {
        ok: false,
        text: async () => '{"code":-1121,"msg":"Invalid symbol."}',
      };
    }
    return {
      ok: true,
      json: async () => [row],
    };
  };

  const fallbackResult = await syncCoinKlines({
    coin: { id: 8, symbol: 'AIOZ' },
    interval: '1d',
    limit: 1,
    fetchImpl: fallbackFetchImpl,
    CoinKlineModel: spotModel,
  });

  assert.strictEqual(fallbackResult.market, 'binance_spot');
  assert.match(fallbackUrls[0], /fapi\/v1\/klines/);
  assert.match(fallbackUrls[1], /api\/v3\/klines/);
  assert.strictEqual(spotUpserted[0].market, 'binance_spot');

  assert.strictEqual(resolveYahooSymbol('CIRCLE'), 'CRCL');
  assert.strictEqual(resolveYahooSymbol('NASDAQ'), '^IXIC');
  assert.strictEqual(resolveYahooSymbol('CN_AI_ETF'), '159819.SZ');
  assert.strictEqual(resolveYahooSymbol('CN_INDEX'), '000300.SS');
  assert.strictEqual(resolveYahooSymbol('CN_ROBOT'), '562500.SS');
  assert.strictEqual(getPreferredKlineMarket('VEGA'), DERIBIT_BTC_DVOL_MARKET);
  assert.strictEqual(getPreferredKlineMarket('SK_HYNIX'), null);
  assert.strictEqual(getPreferredKlineMarket('AXTI'), null);
  assert.strictEqual(getPreferredKlineMarket('GOLD'), null);
  assert.strictEqual(getPreferredKlineMarket('NASDAQ'), YAHOO_FINANCE_MARKET);
  assert.strictEqual(getPreferredKlineMarket('AAOI'), YAHOO_FINANCE_MARKET);
  assert.strictEqual(getPreferredKlineMarket('BTC'), null);
  const yahooUrl = buildYahooFinanceChartUrl({ symbol: 'CRCL', interval: '1d', range: '1y' });
  assert.match(yahooUrl, /query1\.finance\.yahoo\.com\/v8\/finance\/chart\/CRCL/);
  assert.match(yahooUrl, /interval=1d/);
  assert.match(yahooUrl, /includePrePost=false/);
  assert.match(yahooUrl, /range=1y/);
  const yahooPrePostUrl = buildYahooFinanceChartUrl({
    symbol: 'CRCL',
    interval: '1d',
    range: '1y',
    includePrePost: true,
  });
  assert.match(yahooPrePostUrl, /includePrePost=true/);

  const oilYahooUrl = buildYahooFinanceChartUrl({ symbol: 'OIL', interval: '1d', range: '1y' });
  assert.match(oilYahooUrl, /query1\.finance\.yahoo\.com\/v8\/finance\/chart\/BZ%3DF/);

  assert.strictEqual(getPreferredKlineMarket('CN_HOG'), CHINA_FUTURES_SINA_MARKET);
  const hogMinuteUrl = buildChinaFuturesSinaUrl({ symbol: 'LH0', interval: '4h' });
  assert.match(hogMinuteUrl, /InnerFuturesNewService\.getFewMinLine/);
  assert.match(hogMinuteUrl, /symbol=LH0/);
  assert.match(hogMinuteUrl, /type=240/);
  const hogDailyUrl = buildChinaFuturesSinaUrl({ symbol: 'LH0', interval: '1d', limit: 500 });
  assert.match(hogDailyUrl, /InnerFuturesNewService\.getDailyKLine/);
  assert.match(hogDailyUrl, /datalen=500/);

  const parsedHogRows = parseChinaFuturesSinaKlineRows([
    { d: '2026-06-19 10:00:00', o: '13500.000', h: '13520.000', l: '13445.000', c: '13450.000', v: '7930', p: '77198' },
    { d: '2026-06-19 14:00:00', o: '13450.000', h: '13480.000', l: '13410.000', c: '13475.000', v: '4457', p: '78792' },
  ], {
    coinId: 14,
    coinSymbol: 'CN_HOG',
    tradingSymbol: 'LH0',
    interval: '4h',
  });
  assert.strictEqual(parsedHogRows.length, 2);
  assert.strictEqual(parsedHogRows[0].market, CHINA_FUTURES_SINA_MARKET);
  assert.strictEqual(parsedHogRows[0].trading_symbol, 'LH0');
  assert.strictEqual(parsedHogRows[0].close_price, 13450);
  assert.strictEqual(parsedHogRows[0].quote_volume, 77198);

  const hogUrls = [];
  const hogUpserted = [];
  const hogResult = await syncCoinKlines({
    coin: { id: 14, symbol: 'CN_HOG' },
    interval: '4h',
    limit: 2,
    fetchImpl: async (url) => {
      hogUrls.push(String(url));
      return {
        ok: true,
        text: async () => 'var _LH0_240_20260623000000=([{"d":"2026-06-19 10:00:00","o":"13500.000","h":"13520.000","l":"13445.000","c":"13450.000","v":"7930","p":"77198"}]);',
      };
    },
    CoinKlineModel: {
      async upsert(payload) {
        hogUpserted.push(payload);
      },
    },
  });

  assert.strictEqual(hogResult.market, CHINA_FUTURES_SINA_MARKET);
  assert.strictEqual(hogResult.tradingSymbol, 'LH0');
  assert.match(hogUrls[0], /InnerFuturesNewService\.getFewMinLine/);
  assert.strictEqual(hogUpserted.length, 1);
  assert.strictEqual(hogUpserted[0].coin_symbol, 'CN_HOG');
  assert.strictEqual(hogUpserted[0].close_price, 13450);

  // 回归：Yahoo 没有 4h 粒度，必须取 1h 再聚合成真正的 4h 蜡烛，不能把小时线打上 4h 标签
  const yahoo4hUrls = [];
  const yahoo4hUpserted = [];
  const yahoo4hBars = [
    [Date.UTC(2026, 0, 2, 0), 10, 12, 9, 11, 100],
    [Date.UTC(2026, 0, 2, 1), 11, 13, 10, 12, 200],
    [Date.UTC(2026, 0, 2, 2), 12, 14, 8, 9, 300],
    [Date.UTC(2026, 0, 2, 3), 9, 15, 7, 14, 400],
    [Date.UTC(2026, 0, 2, 4), 14, 16, 13, 15, 500],
  ];
  await syncCoinKlines({
    coin: { id: 15, symbol: 'AAPL' },
    interval: '4h',
    limit: 10,
    fetchImpl: async (url) => {
      yahoo4hUrls.push(String(url));
      return {
        ok: true,
        json: async () => ({
          chart: {
            result: [{
              meta: { symbol: 'AAPL' },
              timestamp: yahoo4hBars.map(bar => bar[0] / 1000),
              indicators: {
                quote: [{
                  open: yahoo4hBars.map(bar => bar[1]),
                  high: yahoo4hBars.map(bar => bar[2]),
                  low: yahoo4hBars.map(bar => bar[3]),
                  close: yahoo4hBars.map(bar => bar[4]),
                  volume: yahoo4hBars.map(bar => bar[5]),
                }],
              },
            }],
            error: null,
          },
        }),
      };
    },
    CoinKlineModel: {
      async upsert(payload) {
        yahoo4hUpserted.push(payload);
      },
    },
  });

  assert.match(yahoo4hUrls[0], /interval=1h/);
  assert.strictEqual(yahoo4hUpserted.length, 2);
  assert.deepStrictEqual(yahoo4hUpserted.map(item => item.interval), ['4h', '4h']);
  assert.deepStrictEqual(yahoo4hUpserted[0].open_time, new Date(Date.UTC(2026, 0, 2, 0)));
  assert.deepStrictEqual(
    yahoo4hUpserted[0].close_time,
    new Date(Date.UTC(2026, 0, 2, 4) - 1)
  );
  assert.strictEqual(yahoo4hUpserted[0].open_price, 10);
  assert.strictEqual(yahoo4hUpserted[0].high_price, 15);
  assert.strictEqual(yahoo4hUpserted[0].low_price, 7);
  assert.strictEqual(yahoo4hUpserted[0].close_price, 14);
  assert.strictEqual(yahoo4hUpserted[0].volume, 1000);
  assert.deepStrictEqual(yahoo4hUpserted[1].open_time, new Date(Date.UTC(2026, 0, 2, 4)));
  assert.strictEqual(yahoo4hUpserted[1].open_price, 14);
  assert.strictEqual(yahoo4hUpserted[1].close_price, 15);
  assert.strictEqual(yahoo4hUpserted[1].volume, 500);
  // 相邻蜡烛不得重叠：上一根的 close_time 必须正好接在下一根 open_time 前 1ms
  assert.strictEqual(
    yahoo4hUpserted[1].open_time.getTime() - yahoo4hUpserted[0].close_time.getTime(),
    1
  );

  // Yahoo 正在形成的最后一根K线会带当前报价时间戳，需要对齐回周期，避免每次同步都新增脏行
  const yahooInProgressUpserted = [];
  await syncCoinKlines({
    coin: { id: 16, symbol: 'OIL' },
    interval: '1d',
    limit: 10,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        chart: {
          result: [{
            meta: {
              symbol: 'BZ=F',
              regularMarketTime: Date.UTC(2026, 0, 3, 5, 55, 46) / 1000,
            },
            timestamp: [
              Date.UTC(2026, 0, 1, 5) / 1000,
              Date.UTC(2026, 0, 2, 5) / 1000,
              Date.UTC(2026, 0, 3, 5, 55, 46) / 1000,
            ],
            indicators: {
              quote: [{
                open: [10, 11, 12],
                high: [12, 13, 14],
                low: [9, 10, 11],
                close: [11, 12, 13],
                volume: [1, 2, 3],
              }],
            },
          }],
          error: null,
        },
      }),
    }),
    CoinKlineModel: {
      async upsert(payload) {
        yahooInProgressUpserted.push(payload);
      },
    },
  });

  assert.strictEqual(yahooInProgressUpserted.length, 3);
  assert.deepStrictEqual(
    yahooInProgressUpserted[2].open_time,
    new Date(Date.UTC(2026, 0, 3, 5))
  );

  const yahooUrls = [];
  const yahooUpserted = [];
  const yahooModel = {
    async upsert(payload) {
      yahooUpserted.push(payload);
    },
  };
  const yahooFetchImpl = async (url) => {
    yahooUrls.push(String(url));
    return {
      ok: true,
      json: async () => ({
        chart: {
          result: [{
            meta: { symbol: 'CRCL' },
            timestamp: [Date.UTC(2026, 0, 2) / 1000],
            indicators: {
              quote: [{
                open: [70],
                high: [74],
                low: [66],
                close: [72],
                volume: [987654],
              }],
            },
          }],
          error: null,
        },
      }),
    };
  };

  const yahooResult = await syncCoinKlines({
    coin: { id: 9, symbol: 'CIRCLE' },
    interval: '1d',
    limit: 1,
    fetchImpl: yahooFetchImpl,
    CoinKlineModel: yahooModel,
  });

  assert.strictEqual(yahooResult.market, 'yahoo_finance');
  assert.strictEqual(yahooResult.tradingSymbol, 'CRCL');
  assert.strictEqual(yahooUrls.length, 1);
  assert.match(yahooUrls[0], /finance\/chart\/CRCL/);
  assert.match(yahooUrls[0], /includePrePost=false/);
  assert.strictEqual(yahooUpserted.length, 1);
  assert.strictEqual(yahooUpserted[0].market, 'yahoo_finance');
  assert.strictEqual(yahooUpserted[0].trading_symbol, 'CRCL');
  assert.strictEqual(yahooUpserted[0].close_price, 72);

  const yahooPrePostUrls = [];
  const yahooPrePostResult = await syncCoinKlines({
    coin: { id: 9, symbol: 'CIRCLE' },
    interval: '1d',
    limit: 1,
    includePrePost: true,
    fetchImpl: async (url) => {
      yahooPrePostUrls.push(String(url));
      return yahooFetchImpl(url);
    },
    CoinKlineModel: yahooModel,
  });
  assert.strictEqual(yahooPrePostResult.market, 'yahoo_finance');
  assert.match(yahooPrePostUrls[0], /includePrePost=true/);

  const stockUrls = [];
  const stockUpserted = [];
  const stockFetchImpl = async (url) => {
    stockUrls.push(String(url));
    if (!String(url).includes('/v8/finance/chart/AAOI')) {
      throw new Error(`Unexpected non-Yahoo stock URL: ${url}`);
    }
    return {
      ok: true,
      json: async () => ({
        chart: {
          result: [{
            meta: { symbol: 'AAOI' },
            timestamp: [Date.UTC(2026, 0, 2) / 1000],
            indicators: {
              quote: [{
                open: [2.1],
                high: [2.3],
                low: [2.0],
                close: [2.2],
                volume: [123456],
              }],
            },
          }],
          error: null,
        },
      }),
    };
  };

  const stockResult = await syncCoinKlines({
    coin: { id: 11, symbol: 'AAOI' },
    interval: '4h',
    limit: 1,
    fetchImpl: stockFetchImpl,
    CoinKlineModel: {
      async upsert(payload) {
        stockUpserted.push(payload);
      },
    },
  });

  assert.strictEqual(stockResult.market, YAHOO_FINANCE_MARKET);
  assert.strictEqual(stockResult.tradingSymbol, 'AAOI');
  assert.strictEqual(stockUrls.length, 1);
  assert.strictEqual(stockUpserted[0].market, YAHOO_FINANCE_MARKET);
  assert.strictEqual(stockUpserted[0].close_price, 2.2);

  const mappedYahooUrls = [];
  const mappedYahooFetchImpl = async (url) => {
    mappedYahooUrls.push(String(url));
    if (!String(url).includes('/v8/finance/chart/159819.SZ')) {
      throw new Error(`Unexpected mapped Yahoo URL: ${url}`);
    }
    return {
      ok: true,
      json: async () => ({
        chart: {
          result: [{
            meta: { symbol: '159819.SZ' },
            timestamp: [Date.UTC(2026, 0, 2) / 1000],
            indicators: {
              quote: [{
                open: [1.1],
                high: [1.2],
                low: [1.0],
                close: [1.15],
                volume: [345678],
              }],
            },
          }],
          error: null,
        },
      }),
    };
  };
  const mappedYahooUpserted = [];
  const mappedYahooResult = await syncCoinKlines({
    coin: { id: 13, symbol: 'CUSTOM_AI' },
    klineMapping: {
      market: YAHOO_FINANCE_MARKET,
      trading_symbol: '159819.SZ',
      enabled: true,
    },
    interval: '1d',
    limit: 1,
    fetchImpl: mappedYahooFetchImpl,
    CoinKlineModel: {
      async upsert(payload) {
        mappedYahooUpserted.push(payload);
      },
    },
  });

  assert.strictEqual(mappedYahooResult.market, YAHOO_FINANCE_MARKET);
  assert.strictEqual(mappedYahooResult.tradingSymbol, '159819.SZ');
  assert.strictEqual(mappedYahooUrls.length, 1);
  assert.strictEqual(mappedYahooUpserted[0].trading_symbol, '159819.SZ');

  clearYahooSyncCache();
  const throttledUrls = [];
  const throttledFetchImpl = async (url) => {
    throttledUrls.push(String(url));
    return {
      ok: true,
      json: async () => ({
        chart: {
          result: [{
            meta: { symbol: 'AAOI' },
            timestamp: [Date.UTC(2026, 0, 3) / 1000],
            indicators: {
              quote: [{
                open: [2.2],
                high: [2.4],
                low: [2.1],
                close: [2.3],
                volume: [234567],
              }],
            },
          }],
          error: null,
        },
      }),
    };
  };
  const throttledModel = { async upsert() {} };
  const syncAt = Date.UTC(2026, 0, 3, 0, 0, 0);

  const firstThrottledSync = await syncCoinKlines({
    coin: { id: 12, symbol: 'AAOI' },
    interval: '4h',
    limit: 1,
    fetchImpl: throttledFetchImpl,
    CoinKlineModel: throttledModel,
    minSyncIntervalMs: YAHOO_FINANCE_SYNC_MIN_INTERVAL_MS,
    now: syncAt,
  });
  const secondThrottledSync = await syncCoinKlines({
    coin: { id: 12, symbol: 'AAOI' },
    interval: '4h',
    limit: 1,
    fetchImpl: throttledFetchImpl,
    CoinKlineModel: throttledModel,
    minSyncIntervalMs: YAHOO_FINANCE_SYNC_MIN_INTERVAL_MS,
    now: syncAt + 60 * 1000,
  });
  const forcedThrottledSync = await syncCoinKlines({
    coin: { id: 12, symbol: 'AAOI' },
    interval: '4h',
    limit: 1,
    fetchImpl: throttledFetchImpl,
    CoinKlineModel: throttledModel,
    minSyncIntervalMs: YAHOO_FINANCE_SYNC_MIN_INTERVAL_MS,
    force: true,
    now: syncAt + 2 * 60 * 1000,
  });

  assert.strictEqual(firstThrottledSync.skipped, false);
  assert.strictEqual(secondThrottledSync.skipped, true);
  assert.strictEqual(forcedThrottledSync.skipped, false);
  assert.strictEqual(throttledUrls.length, 2);

  const dvolUrls = [];
  const dvolUpserted = [];
  const dvolModel = {
    async upsert(payload) {
      dvolUpserted.push(payload);
    },
  };
  const dvolFetchImpl = async (url) => {
    dvolUrls.push(String(url));
    return {
      ok: true,
      json: async () => ({
        jsonrpc: '2.0',
        result: {
          data: [
            [Date.UTC(2026, 0, 2, 0), 36, 38, 35, 37],
            [Date.UTC(2026, 0, 2, 1), 37, 39, 36, 38],
          ],
        },
      }),
    };
  };

  const dvolResult = await syncCoinKlines({
    coin: { id: 10, symbol: 'VEGA' },
    interval: '1h',
    limit: 2,
    fetchImpl: dvolFetchImpl,
    CoinKlineModel: dvolModel,
  });

  assert.strictEqual(dvolResult.market, DERIBIT_BTC_DVOL_MARKET);
  assert.strictEqual(dvolResult.tradingSymbol, DERIBIT_BTC_DVOL_SYMBOL);
  assert.match(dvolUrls[0], /deribit\.com\/api\/v2\/public\/get_volatility_index_data/);
  assert.match(dvolUrls[0], /currency=BTC/);
  assert.strictEqual(dvolUpserted.length, 2);
  assert.strictEqual(dvolUpserted[0].coin_symbol, 'VEGA');
  assert.strictEqual(dvolUpserted[0].market, DERIBIT_BTC_DVOL_MARKET);
  assert.strictEqual(dvolUpserted[0].trading_symbol, DERIBIT_BTC_DVOL_SYMBOL);
  assert.strictEqual(dvolUpserted[1].close_price, 38);

  let storedWhere = null;
  await findStoredCoinKlines({
    coinId: 10,
    interval: '1h',
    market: DERIBIT_BTC_DVOL_MARKET,
    tradingSymbol: DERIBIT_BTC_DVOL_SYMBOL,
    limit: 2,
    CoinKlineModel: {
      async findAll(options) {
        storedWhere = options.where;
        return [];
      },
    },
  });
  assert.strictEqual(storedWhere.market, DERIBIT_BTC_DVOL_MARKET);
  assert.strictEqual(storedWhere.trading_symbol, DERIBIT_BTC_DVOL_SYMBOL);

  const fakeCoins = [
    { id: 21, symbol: 'BTC', name: 'Bitcoin' },
    { id: 22, symbol: 'ETH', name: 'Ethereum' },
    { id: 23, symbol: 'AAOI', name: 'AAOI' },
    { id: 24, symbol: 'EMPTY', name: 'Empty' },
    { id: 25, symbol: 'NOKLINE', name: 'No Kline' },
    { id: 26, symbol: 'STALE', name: 'Stale' },
  ];
  const fakeMetricByCoinId = new Map([
    [21, {
      coin_id: 21,
      date: '2026-01-01',
      timestamp: null,
    }],
    [22, {
      coin_id: 22,
      date: '2026-01-01',
      timestamp: null,
    }],
    [23, {
      coin_id: 23,
      date: '2026-01-01',
      timestamp: new Date(Date.UTC(2026, 0, 1, 10, 53)).toISOString(),
    }],
    [25, {
      coin_id: 25,
      date: '2026-01-01',
      timestamp: null,
    }],
    [26, {
      coin_id: 26,
      date: '2025-12-01',
      timestamp: null,
    }],
  ]);
  const fakeLatestMetricByCoinId = new Map([
    [21, {
      coin_id: 21,
      date: '2026-01-05',
      timestamp: null,
    }],
    [22, {
      coin_id: 22,
      date: '2026-01-05',
      timestamp: null,
    }],
    [23, {
      coin_id: 23,
      date: '2026-01-05',
      timestamp: new Date(Date.UTC(2026, 0, 5, 10, 53)).toISOString(),
    }],
    [25, {
      coin_id: 25,
      date: '2026-01-05',
      timestamp: null,
    }],
    [26, fakeMetricByCoinId.get(26)],
  ]);
  const fakeEarliestKlineByCoinId = new Map([
    [21, {
      coin_id: 21,
      interval: '4h',
      open_time: new Date(Date.UTC(2026, 4, 1)),
    }],
    [22, {
      coin_id: 22,
      interval: '4h',
      open_time: new Date(Date.UTC(2026, 0, 1)),
    }],
    [23, {
      coin_id: 23,
      interval: '4h',
      open_time: new Date(Date.UTC(2026, 0, 2)),
      market: YAHOO_FINANCE_MARKET,
    }],
  ]);
  const klineFindOneWhereByCoinId = new Map();

  const backfillPlan = await findCoinKlineBackfillGaps({
    interval: '4h',
    CoinModel: {
      async findAll() {
        return fakeCoins;
      },
    },
    DailyMetricModel: {
      async findOne(options) {
        if (!options.where?.coin_id) {
          return { date: '2026-01-05' };
        }
        if (options.order?.[0]?.[1] === 'DESC') {
          return fakeLatestMetricByCoinId.get(options.where.coin_id) || null;
        }
        return fakeMetricByCoinId.get(options.where.coin_id) || null;
      },
      async findAll(options) {
        if (options.where?.date === '2026-01-05') {
          return [
            { coin_id: 21 },
            { coin_id: 22 },
            { coin_id: 23 },
            { coin_id: 25 },
          ];
        }
        return [];
      },
    },
    CoinKlineModel: {
      async findOne(options) {
        klineFindOneWhereByCoinId.set(options.where.coin_id, options.where);
        return fakeEarliestKlineByCoinId.get(options.where.coin_id) || null;
      },
    },
  });

  assert.strictEqual(backfillPlan.interval, '4h');
  assert.strictEqual(backfillPlan.totalCoins, 6);
  assert.strictEqual(backfillPlan.items.length, 3);
  assert.strictEqual(backfillPlan.skippedCovered, 1);
  assert.strictEqual(backfillPlan.skippedNoMetrics, 1);
  assert.strictEqual(backfillPlan.skippedStaleMetrics, 1);
  assert.deepStrictEqual(backfillPlan.items[0], {
    coinId: 21,
    coinSymbol: 'BTC',
    coinName: 'Bitcoin',
    market: 'binance_usdm_perpetual',
    klineMapping: {
      market: 'binance_usdm_perpetual',
      trading_symbol: 'BTCUSDT',
      enabled: true,
      notes: '默认映射',
    },
    interval: '4h',
    startTime: Date.UTC(2026, 0, 1),
    endTime: Date.UTC(2026, 4, 1) - 1,
    metricStartTime: Date.UTC(2026, 0, 1),
    earliestKlineTime: Date.UTC(2026, 4, 1),
  });
  assert.strictEqual(klineFindOneWhereByCoinId.get(21).trading_symbol, 'BTCUSDT');
  assert.strictEqual(backfillPlan.items[1].coinSymbol, 'AAOI');
  assert.strictEqual(backfillPlan.items[1].market, YAHOO_FINANCE_MARKET);
  assert.strictEqual(backfillPlan.items[1].startTime, Date.UTC(2026, 0, 1, 8));
  assert.strictEqual(backfillPlan.items[1].endTime, Date.UTC(2026, 0, 2) - 1);
  assert.strictEqual(klineFindOneWhereByCoinId.get(23).trading_symbol, 'AAOI');
  assert.strictEqual(backfillPlan.items[2].coinSymbol, 'NOKLINE');
  assert.strictEqual(backfillPlan.items[2].startTime, Date.UTC(2026, 0, 1));
  assert.strictEqual(backfillPlan.items[2].endTime, Date.UTC(2026, 0, 5, 4) - 1);

  fakeEarliestKlineByCoinId.set(23, {
    coin_id: 23,
    interval: '4h',
    open_time: new Date(Date.UTC(2026, 0, 1, 8)),
    market: YAHOO_FINANCE_MARKET,
  });

  const yahooPrePostRefreshPlan = await findCoinKlineBackfillGaps({
    interval: '4h',
    marketFilter: YAHOO_FINANCE_MARKET,
    refreshCovered: true,
    CoinModel: {
      async findAll() {
        return fakeCoins;
      },
    },
    DailyMetricModel: {
      async findOne(options) {
        if (!options.where?.coin_id) {
          return { date: '2026-01-05' };
        }
        if (options.order?.[0]?.[1] === 'DESC') {
          return fakeLatestMetricByCoinId.get(options.where.coin_id) || null;
        }
        return fakeMetricByCoinId.get(options.where.coin_id) || null;
      },
      async findAll() {
        return [];
      },
    },
    CoinKlineModel: {
      async findOne(options) {
        return fakeEarliestKlineByCoinId.get(options.where.coin_id) || null;
      },
    },
  });
  assert.strictEqual(yahooPrePostRefreshPlan.items.length, 1);
  assert.strictEqual(yahooPrePostRefreshPlan.items[0].coinSymbol, 'AAOI');
  assert.strictEqual(yahooPrePostRefreshPlan.items[0].market, YAHOO_FINANCE_MARKET);
  assert.strictEqual(yahooPrePostRefreshPlan.items[0].startTime, Date.UTC(2026, 0, 1, 8));
  assert.strictEqual(yahooPrePostRefreshPlan.items[0].endTime, Date.UTC(2026, 0, 5, 12) - 1);
  assert.strictEqual(yahooPrePostRefreshPlan.items[0].earliestKlineTime, Date.UTC(2026, 0, 1, 8));
  assert.strictEqual(yahooPrePostRefreshPlan.skippedMarket, 3);
  assert.strictEqual(yahooPrePostRefreshPlan.skippedCovered, 0);

  const backfillChunks = buildCoinKlineBackfillChunks({
    startTime: Date.UTC(2026, 0, 1),
    endTime: Date.UTC(2026, 0, 11) - 1,
    interval: '1d',
    limit: 3,
  });
  assert.deepStrictEqual(backfillChunks, [
    {
      startTime: Date.UTC(2026, 0, 1),
      endTime: Date.UTC(2026, 0, 4) - 1,
    },
    {
      startTime: Date.UTC(2026, 0, 4),
      endTime: Date.UTC(2026, 0, 7) - 1,
    },
    {
      startTime: Date.UTC(2026, 0, 7),
      endTime: Date.UTC(2026, 0, 10) - 1,
    },
    {
      startTime: Date.UTC(2026, 0, 10),
      endTime: Date.UTC(2026, 0, 11) - 1,
    },
  ]);

  // 回归：endTime 未落在周期边界时（雅虎日线 13:30 UTC、新浪国内期货 16:00 UTC），
  // 游标向下对齐会倒退，旧实现会一直推同一个分片直到撞上 maxChunks
  const unalignedChunks = buildCoinKlineBackfillChunks({
    startTime: Date.UTC(2023, 0, 1),
    endTime: Date.UTC(2024, 0, 2, 14, 29, 59, 999),
    interval: '1d',
    limit: 1500,
    maxChunks: 40,
  });
  const unalignedChunkKeys = new Set(
    unalignedChunks.map(chunk => `${chunk.startTime}:${chunk.endTime}`)
  );
  assert.strictEqual(unalignedChunks.length, 1);
  assert.strictEqual(unalignedChunkKeys.size, unalignedChunks.length);
  assert.deepStrictEqual(unalignedChunks[0], {
    startTime: Date.UTC(2023, 0, 1),
    endTime: Date.UTC(2024, 0, 2, 14, 29, 59, 999),
  });
  unalignedChunks.slice(1).forEach((chunk, index) => {
    assert.ok(chunk.startTime > unalignedChunks[index].startTime, '分片游标必须严格递增');
  });

  const unalignedSmallChunks = buildCoinKlineBackfillChunks({
    startTime: Date.UTC(2026, 0, 1),
    endTime: Date.UTC(2026, 0, 4, 14, 29, 59, 999),
    interval: '1d',
    limit: 1,
    maxChunks: 40,
  });
  assert.deepStrictEqual(unalignedSmallChunks, [
    { startTime: Date.UTC(2026, 0, 1), endTime: Date.UTC(2026, 0, 2) - 1 },
    { startTime: Date.UTC(2026, 0, 2), endTime: Date.UTC(2026, 0, 3) - 1 },
    { startTime: Date.UTC(2026, 0, 3), endTime: Date.UTC(2026, 0, 4) - 1 },
    { startTime: Date.UTC(2026, 0, 4), endTime: Date.UTC(2026, 0, 4, 14, 29, 59, 999) },
  ]);

  // 回归：国内期货日线开在 UTC 16:00（CST 00:00），不能按 UTC 整日判断新鲜度
  assert.strictEqual(shouldRefreshStoredCoinKlines({
    rows: [
      { open_time: new Date(Date.UTC(2026, 5, 21, 16)) },
      { open_time: new Date(Date.UTC(2026, 5, 22, 16)) },
    ],
    interval: '1d',
    now: Date.UTC(2026, 5, 23, 9),
  }), false);

  assert.strictEqual(shouldRefreshStoredCoinKlines({
    rows: [
      { open_time: new Date(Date.UTC(2026, 5, 21, 16)) },
      { open_time: new Date(Date.UTC(2026, 5, 22, 16)) },
    ],
    interval: '1d',
    now: Date.UTC(2026, 5, 23, 17),
  }), true);

  // 回归：新浪国内期货也要走同步节流，不能每个请求都真打一次 HTTP
  clearYahooSyncCache();
  const throttledHogUrls = [];
  const throttledHogFetchImpl = async (url) => {
    throttledHogUrls.push(String(url));
    return {
      ok: true,
      text: async () => 'var _LH0_D_20260623000000=([{"d":"2026-06-22","o":"13500.000","h":"13520.000","l":"13445.000","c":"13450.000","v":"7930","p":"77198"}]);',
    };
  };
  const hogSyncAt = Date.UTC(2026, 5, 23, 9);
  const firstHogSync = await syncCoinKlines({
    coin: { id: 17, symbol: 'CN_HOG' },
    interval: '1d',
    limit: 1,
    fetchImpl: throttledHogFetchImpl,
    CoinKlineModel: { async upsert() {} },
    minSyncIntervalMs: YAHOO_FINANCE_SYNC_MIN_INTERVAL_MS,
    now: hogSyncAt,
  });
  const secondHogSync = await syncCoinKlines({
    coin: { id: 17, symbol: 'CN_HOG' },
    interval: '1d',
    limit: 1,
    fetchImpl: throttledHogFetchImpl,
    CoinKlineModel: { async upsert() {} },
    minSyncIntervalMs: YAHOO_FINANCE_SYNC_MIN_INTERVAL_MS,
    now: hogSyncAt + 60 * 1000,
  });

  assert.strictEqual(firstHogSync.skipped, false);
  assert.strictEqual(secondHogSync.skipped, true);
  assert.strictEqual(secondHogSync.market, CHINA_FUTURES_SINA_MARKET);
  assert.strictEqual(secondHogSync.tradingSymbol, 'LH0');
  assert.strictEqual(throttledHogUrls.length, 1);

  console.log('coinKlines.test.js passed');
}

run().catch(error => {
  console.error(error);
  process.exit(1);
});
