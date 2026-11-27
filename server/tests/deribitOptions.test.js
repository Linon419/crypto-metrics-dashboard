const assert = require('assert');

const {
  DERIBIT_PUBLIC_API_BASE_URL,
  buildDeribitPublicUrl,
  getBtcOptionChain,
  getBtcOptionTicker,
  normalizeBookSummary,
  normalizeInstrument,
  __testUtils,
} = require('../utils/deribitOptions');

function jsonResponse(payload, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function buildInstrument(name, overrides = {}) {
  return {
    instrument_name: name,
    expiration_timestamp: Date.UTC(2026, 5, 26, 8),
    strike: 65000,
    option_type: name.endsWith('-P') ? 'put' : 'call',
    state: 'open',
    min_trade_amount: 0.1,
    tick_size: 0.0005,
    ...overrides,
  };
}

function buildSummary(name, overrides = {}) {
  return {
    instrument_name: name,
    bid_price: 0.01,
    ask_price: 0.012,
    mid_price: 0.011,
    mark_price: 0.0115,
    mark_iv: 62.5,
    open_interest: 12,
    underlying_price: 64000,
    interest_rate: 0,
    volume_usd: 20000,
    ...overrides,
  };
}

async function run() {
  __testUtils.clearCaches();

  const url = buildDeribitPublicUrl('public/get_instruments', {
    currency: 'BTC',
    kind: 'option',
    expired: false,
  });
  assert.strictEqual(url.startsWith(`${DERIBIT_PUBLIC_API_BASE_URL}/public/get_instruments?`), true);
  assert.strictEqual(url.includes('currency=BTC'), true);
  assert.strictEqual(url.includes('kind=option'), true);
  assert.strictEqual(url.includes('expired=false'), true);

  const instrument = normalizeInstrument(buildInstrument('BTC-26JUN26-65000-C'));
  assert.deepStrictEqual({
    instrumentName: instrument.instrumentName,
    expirationTimestamp: instrument.expirationTimestamp,
    strike: instrument.strike,
    optionType: instrument.optionType,
    state: instrument.state,
    minTradeAmount: instrument.minTradeAmount,
  }, {
    instrumentName: 'BTC-26JUN26-65000-C',
    expirationTimestamp: Date.UTC(2026, 5, 26, 8),
    strike: 65000,
    optionType: 'call',
    state: 'open',
    minTradeAmount: 0.1,
  });
  assert.strictEqual(instrument.expirationDate, '2026-06-26');

  const summary = normalizeBookSummary(buildSummary('BTC-26JUN26-65000-C'));
  assert.strictEqual(summary.instrumentName, 'BTC-26JUN26-65000-C');
  assert.strictEqual(summary.markPrice, 0.0115);
  assert.strictEqual(summary.markIv, 62.5);
  assert.strictEqual(summary.underlyingPrice, 64000);

  const calls = [];
  const fetchImpl = async requestUrl => {
    calls.push(String(requestUrl));
    if (String(requestUrl).includes('get_instruments')) {
      return jsonResponse({
        jsonrpc: '2.0',
        result: [
          buildInstrument('BTC-26JUN26-65000-C'),
          buildInstrument('BTC-26JUN26-63000-P', { strike: 63000, option_type: 'put' }),
          buildInstrument('BTC-26JUN26-70000-C', { strike: 70000, state: 'inactive' }),
        ],
      });
    }
    if (String(requestUrl).includes('get_book_summary_by_currency')) {
      return jsonResponse({
        jsonrpc: '2.0',
        result: [
          buildSummary('BTC-26JUN26-65000-C'),
          buildSummary('BTC-26JUN26-63000-P', { mark_price: 0.008, mark_iv: 65.2 }),
        ],
      });
    }
    throw new Error(`Unexpected URL ${requestUrl}`);
  };

  const chain = await getBtcOptionChain({
    fetchImpl,
    now: Date.UTC(2026, 5, 8, 12),
  });

  assert.strictEqual(chain.currency, 'BTC');
  assert.strictEqual(chain.options.length, 2);
  assert.strictEqual(chain.expirations.length, 1);
  assert.strictEqual(chain.underlyingPrice, 64000);
  assert.strictEqual(chain.isStale, false);
  assert.strictEqual(chain.options[0].instrumentName, 'BTC-26JUN26-63000-P');
  assert.strictEqual(calls.length, 2);

  const cached = await getBtcOptionChain({
    fetchImpl: async () => {
      throw new Error('cache should be used');
    },
    now: Date.UTC(2026, 5, 8, 12, 0, 10),
  });
  assert.strictEqual(cached.cached, true);
  assert.strictEqual(cached.options.length, 2);

  const stale = await getBtcOptionChain({
    fetchImpl: async () => jsonResponse({ error: 'temporary' }, false, 503),
    forceRefresh: true,
    now: Date.UTC(2026, 5, 8, 12, 1),
  });
  assert.strictEqual(stale.isStale, true);
  assert.strictEqual(stale.options.length, 2);
  assert.strictEqual(stale.warnings.length, 1);

  const ticker = await getBtcOptionTicker({
    instrumentName: 'BTC-26JUN26-65000-C',
    fetchImpl: async requestUrl => {
      assert.strictEqual(String(requestUrl).includes('instrument_name=BTC-26JUN26-65000-C'), true);
      return jsonResponse({
        jsonrpc: '2.0',
        result: {
          instrument_name: 'BTC-26JUN26-65000-C',
          mark_price: 0.0114,
          bid_price: 0.011,
          ask_price: 0.012,
          mark_iv: 63.1,
          bid_iv: 62.4,
          ask_iv: 64.2,
          underlying_price: 64100,
          interest_rate: 0.01,
          timestamp: Date.UTC(2026, 5, 8, 12),
          greeks: {
            delta: 0.48,
            gamma: 0.00012,
            theta: -112.4,
            vega: 25.3,
            rho: 2.1,
          },
        },
      });
    },
    now: Date.UTC(2026, 5, 8, 12),
  });

  assert.strictEqual(ticker.instrumentName, 'BTC-26JUN26-65000-C');
  assert.strictEqual(ticker.markPrice, 0.0114);
  assert.strictEqual(ticker.greeks.delta, 0.48);
  assert.strictEqual(ticker.markIv, 63.1);

  // Ticker stale cache 回退：Deribit 临时 503 时保留上一轮有效 Greeks
  const staleTicker = await getBtcOptionTicker({
    instrumentName: 'BTC-26JUN26-65000-C',
    forceRefresh: true,
    fetchImpl: async () => jsonResponse({ jsonrpc: '2.0', error: { message: 'system_maintenance', code: 11051 } }, false, 503),
    now: Date.UTC(2026, 5, 8, 12, 5),
  });
  assert.strictEqual(staleTicker.isStale, true);
  assert.strictEqual(staleTicker.markIv, 63.1);

  // 冷启动 Deribit 503 时自动切换至 Binance Options 期权链与 BTC 本位计价换算
  __testUtils.clearCaches();
  let binanceEapiHits = 0;
  let deribitTickerHits = 0;
  const coldFallbackFetch = async (requestUrl) => {
    const u = String(requestUrl);
    if (u.includes('deribit.com')) {
      if (u.includes('public/ticker')) deribitTickerHits += 1;
      return jsonResponse({ jsonrpc: '2.0', error: { message: 'system_maintenance', code: 11051 } }, false, 503);
    }
    if (u.includes('eapi.binance.com/eapi/v1/')) {
      binanceEapiHits += 1;
    }
    if (u.includes('eapi.binance.com/eapi/v1/index')) {
      return jsonResponse({ indexPrice: '60000', time: Date.UTC(2026, 5, 8, 12) });
    }
    if (u.includes('eapi.binance.com/eapi/v1/mark')) {
      return jsonResponse([
        {
          symbol: 'BTC-260626-60000-C',
          markPrice: '1500',
          markIV: '0.52',
          bidIV: '0.51',
          askIV: '0.53',
          delta: '0.51',
          gamma: '0.0001',
          theta: '-45',
          vega: '22',
          riskFreeInterest: '0.04',
        },
        {
          symbol: 'BTC-260626-60000-P',
          markPrice: '1440',
          markIV: '0.52',
          bidIV: '0.51',
          askIV: '0.53',
          delta: '-0.49',
          gamma: '0.0001',
          theta: '-43',
          vega: '22',
          riskFreeInterest: '0.04',
        },
      ]);
    }
    if (u.includes('eapi.binance.com/eapi/v1/ticker')) {
      return jsonResponse([
        { symbol: 'BTC-260626-60000-C', bidPrice: '1480', askPrice: '1520', volume: '12', amount: '18000' },
        { symbol: 'BTC-260626-60000-P', bidPrice: '1420', askPrice: '1460', volume: '10', amount: '14400' },
      ]);
    }
    throw new Error(`Unexpected URL in cold fallback test: ${u}`);
  };

  const fbChain = await getBtcOptionChain({
    fetchImpl: coldFallbackFetch,
    forceRefresh: true,
    now: Date.UTC(2026, 5, 8, 12),
  });
  assert.strictEqual(fbChain.isFallback, true);
  assert.strictEqual(fbChain.underlyingPrice, 60000);
  assert.strictEqual(fbChain.options.length, 2);
  // 1500 USDT / 60000 = 0.025 BTC，0.52 -> 52%
  const callOpt = fbChain.options.find(o => o.optionType === 'call');
  assert.strictEqual(callOpt.markPrice, 0.025);
  assert.strictEqual(callOpt.markIv, 52);

  const fbTicker = await getBtcOptionTicker({
    instrumentName: 'BTC-260626-60000-C',
    fetchImpl: coldFallbackFetch,
    forceRefresh: true,
    now: Date.UTC(2026, 5, 8, 12),
  });
  assert.strictEqual(fbTicker.isFallback, true);
  assert.strictEqual(fbTicker.markPrice, 0.025);
  assert.strictEqual(fbTicker.greeks.delta, 0.51);
  // 同一时间戳内 getChain(forceRefresh=true) + 多腿并发 getBtcOptionTicker(forceRefresh=true) 共享单轮 3 次 eapi 请求，不产生请求风暴
  const [fbTicker2, fbTicker3] = await Promise.all([
    getBtcOptionTicker({
      instrumentName: 'BTC-260626-60000-P',
      fetchImpl: coldFallbackFetch,
      forceRefresh: true,
      now: Date.UTC(2026, 5, 8, 12) + 500,
    }),
    getBtcOptionTicker({
      instrumentName: 'BTC-260626-60000-C',
      fetchImpl: coldFallbackFetch,
      forceRefresh: true,
      now: Date.UTC(2026, 5, 8, 12) + 500,
    }),
  ]);
  assert.strictEqual(fbTicker2.greeks.delta, -0.49);
  assert.strictEqual(fbTicker3.greeks.delta, 0.51);
  assert.strictEqual(binanceEapiHits, 3);

  // 未命中的币安格式合约直接报错，绝不向 Deribit public/ticker 穿透请求
  await assert.rejects(
    () => getBtcOptionTicker({
      instrumentName: 'BTC-260626-99999-C',
      fetchImpl: coldFallbackFetch,
      now: Date.UTC(2026, 5, 8, 12) + 500,
    }),
    /Binance option instrument not found/
  );
  assert.strictEqual(deribitTickerHits, 0);

  console.log('deribitOptions.test.js passed');
}

run().catch(error => {
  console.error(error);
  process.exit(1);
});
