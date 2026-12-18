const assert = require('assert');
const express = require('express');

const db = require('../models');
const { createLongTermRouter } = require('../routes/longTerm');
const { storeProcessedData } = require('../utils/dailyMetrics');
const {
  evaluateExplosionImprovement,
  evaluateFarSchellingTouch,
  extractAndStripLongTermSection,
  reconcileParsedLongTermSection,
} = require('../utils/longTermValue');
const { processRawData, __testUtils } = require('../services/openaiService');

const USER_LONG_TERM_SAMPLE = `◎◎◎◎全新远期价值板块◎◎◎◎

长期持有（超过一年）价值潜力观察

（同时满足两条件即可左侧布局
1出现改善爆破点，即该次爆破从负变正点超过上次爆破从负变正点
2触碰到远期谢林点 

黄金 远期谢林点 2910
白银 远期谢林点 27
纳斯达克指数  远期谢林点20950
Btc 远期谢林点 45600
Eth 远期谢林点 1017
Zec 远期谢林点 391
Hype 远期谢林点 49
Axti 远期谢林点 12.7
Mu 远期谢林点 315
Hood 远期谢林点 44.3
TSM 远期谢林点 259.5。`;

async function requestJson(baseUrl, path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: {
      'content-type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  });
  const payload = await response.json();
  return { response, payload };
}

async function run() {
  await db.sequelize.sync({ force: true });

  // 1. Prompt 检查：规则 0 白名单 + 规则 3 币种标准化 + 规则 6 longTermValue
  const defaultPrompt = __testUtils.getDefaultPrompt(USER_LONG_TERM_SAMPLE);
  assert.ok(defaultPrompt.includes('longTermValue'));
  assert.ok(defaultPrompt.includes('CN_ESTATE'));
  assert.ok(defaultPrompt.includes('US_ESTATE'));
  assert.ok(defaultPrompt.includes('CN_PCB'));
  assert.ok(defaultPrompt.includes('CN_MLCC'));
  assert.ok(defaultPrompt.includes('CN_SEMICONDUCTOR'));

  // 2. 原文确定性剥离与 11 个标的提取
  const { strippedText, extractedSection } = extractAndStripLongTermSection(USER_LONG_TERM_SAMPLE);
  assert.strictEqual(strippedText.trim(), '');
  assert.ok(extractedSection);
  assert.strictEqual(extractedSection.items.length, 11);

  const bySymbol = new Map(extractedSection.items.map(item => [item.symbol, item.farSchellingPoint]));
  assert.strictEqual(bySymbol.get('GOLD'), 2910);
  assert.strictEqual(bySymbol.get('XAG'), 27);
  assert.strictEqual(bySymbol.get('NASDAQ'), 20950);
  assert.strictEqual(bySymbol.get('BTC'), 45600);
  assert.strictEqual(bySymbol.get('ETH'), 1017);
  assert.strictEqual(bySymbol.get('ZEC'), 391);
  assert.strictEqual(bySymbol.get('HYPE'), 49);
  assert.strictEqual(bySymbol.get('AXTI'), 12.7);
  assert.strictEqual(bySymbol.get('MU'), 315);
  assert.strictEqual(bySymbol.get('HOOD'), 44.3);
  assert.strictEqual(bySymbol.get('TSM'), 259.5);

  // 2b. 千分位与中文量级：亿/万亿 换算成币安盘前合约的“十亿美元”报价，认不出的写法跳过而不是截断成 1
  const unitSection = extractAndStripLongTermSection([
    '远期价值板块，远期谢林点',
    'Openai 远期谢林点1.1万亿',
    'Anthropic 远期谢林点 1.4 万亿美元',
    '海力士 远期谢林点190000',
    'coin 远期谢林点1,000',
    'tsla 远期谢林点 1,200，已纳入',
    'Btc 远期谢林点4.5万',
    'Mu 远期谢林点 5000亿',
    '国内机器人etf远期谢林点5.5',
    'Nvda 远期谢林点1.1T',
    'goog 远期谢林点1,20',
  ].join('\n')).extractedSection;
  const unitBySymbol = new Map(unitSection.items.map(item => [item.symbol, item.farSchellingPoint]));
  assert.strictEqual(unitBySymbol.get('OPENAI'), 1100);
  assert.strictEqual(unitBySymbol.get('ANTHROPIC'), 1400);
  assert.strictEqual(unitBySymbol.get('SK_HYNIX'), 190000);
  assert.strictEqual(unitBySymbol.get('COIN'), 1000);
  assert.strictEqual(unitBySymbol.get('TSLA'), 1200);
  assert.strictEqual(unitBySymbol.get('BTC'), 45000);
  assert.strictEqual(unitBySymbol.get('MU'), 500);
  assert.strictEqual(unitBySymbol.get('CN_ROBOT'), 5.5);
  assert.strictEqual(unitBySymbol.has('NVDA'), false);
  assert.strictEqual(unitBySymbol.has('GOOG'), false);

  const standaloneUnit = extractAndStripLongTermSection('Openai 远期谢林点 1.1万亿').extractedSection;
  assert.deepStrictEqual(standaloneUnit.items.map(item => item.farSchellingPoint), [1100]);

  // AI 输出的字符串量级同样换算；确定性提取结果优先于 AI 的错值
  const aiUnitParsed = reconcileParsedLongTermSection({
    coins: [],
    longTermValue: {
      items: [
        { symbol: 'OPENAI', farSchellingPoint: 1.1 },
        { symbol: 'ANTHROPIC', farSchellingPoint: '1.4万亿' },
        { symbol: 'NVDA', farSchellingPoint: '1.1T' },
      ],
    },
  }, 'Openai 远期谢林点1.1万亿');
  const aiUnitBySymbol = new Map(aiUnitParsed.longTermValue.items.map(item => [item.symbol, item.farSchellingPoint]));
  assert.strictEqual(aiUnitBySymbol.get('OPENAI'), 1100);
  assert.strictEqual(aiUnitBySymbol.get('ANTHROPIC'), 1400);
  assert.strictEqual(aiUnitBySymbol.has('NVDA'), false);

  // 3. 纯远期板块输入免调外部 OpenAI 直接解析，且不污染 coins[]
  const pureParsed = await processRawData(`2026-06-20\n${USER_LONG_TERM_SAMPLE}`);
  assert.strictEqual(pureParsed.date, '2026-06-20');
  assert.deepStrictEqual(pureParsed.coins, []);
  assert.strictEqual(pureParsed.longTermValue.items.length, 11);

  // 4. 即使旧自定义 Prompt 在混合日报中误把远期板块解析进 coins[]（null 或错填远期谢林点），reconcile 也会保留真实日常币（含“美股纳指OTC”等别名）并剔除脏行
  const mixedRawText = [
    '2026-06-20',
    'BTC 场外指数1520 场外进场期第8天',
    '爆破指数195',
    '谢林点 68000',
    '美股纳指OTC场外指数1350场外进场期第12天',
    '爆破指数210',
    '',
    USER_LONG_TERM_SAMPLE,
  ].join('\n');
  const polluted = reconcileParsedLongTermSection({
    date: '2026-06-20',
    coins: [
      { symbol: 'BTC', otcIndex: 1520, explosionIndex: 195, schellingPoint: 68000 },
      { symbol: 'NASDAQ', otcIndex: 1350, explosionIndex: 210, schellingPoint: null },
      { symbol: 'GOLD', otcIndex: null, explosionIndex: null, schellingPoint: 2910 },
      { symbol: 'TSM', otcIndex: 259.5, explosionIndex: null, schellingPoint: 259.5 },
    ],
    longTermValue: null,
  }, mixedRawText);
  assert.deepStrictEqual(polluted.coins.map(c => c.symbol), ['BTC', 'NASDAQ']);
  assert.strictEqual(polluted.longTermValue.items.length, 11);

  // 5. 条件 1（改善爆破点）单测：含同日重录多版本去重、null 不误判为 0、保持状态
  const nullExplosionGuard = evaluateExplosionImprovement([
    { id: 1, date: '2026-03-01', otc_index: 900, explosion_index: -12 },
    { id: 2, date: '2026-03-02', otc_index: null, explosion_index: null },
    { id: 3, date: '2026-03-03', otc_index: 950, explosion_index: -5 },
  ]);
  assert.strictEqual(nullExplosionGuard.nodeCount, 0);
  assert.strictEqual(nullExplosionGuard.met, false);

  const cond1Improved = evaluateExplosionImprovement([
    { id: 1, date: '2026-03-01', otc_index: 920, explosion_index: -15 },
    { id: 2, date: '2026-03-02', otc_index: 880, explosion_index: 12 }, // 第1次负转正: OTC 880
    { id: 3, date: '2026-04-01', otc_index: 950, explosion_index: -8 },
    // 同日旧版本误录负数，新版本正数
    { id: 4, date: '2026-04-02', timestamp: '2026-04-02T01:00:00Z', otc_index: 800, explosion_index: -3 },
    { id: 5, date: '2026-04-02', timestamp: '2026-04-02T08:00:00Z', otc_index: 1050, explosion_index: 6 }, // 第2次负转正: OTC 1050 > 880
    { id: 6, date: '2026-04-10', otc_index: 1120, explosion_index: 95 }, // 后续未出现新负转正，保持 true
  ]);
  assert.strictEqual(cond1Improved.met, true);
  assert.strictEqual(cond1Improved.status, 'improved');
  assert.strictEqual(cond1Improved.previousNode.otcIndex, 880);
  assert.strictEqual(cond1Improved.latestNode.otcIndex, 1050);
  assert.strictEqual(cond1Improved.otcDelta, 170);

  // 6. 条件 2（触碰远期谢林点）单测：null close_price 不误判为 0；现价未破但日线插针触及
  const nullKlineGuard = evaluateFarSchellingTouch({
    farSchellingPoint: 45600,
    klineRows: [
      { open_time: new Date('2026-06-18T00:00:00Z'), low_price: null, close_price: null },
    ],
    fallbackPrice: null,
  });
  assert.strictEqual(nullKlineGuard.met, false);
  assert.strictEqual(nullKlineGuard.currentPrice, null);
  assert.strictEqual(nullKlineGuard.status, 'unavailable');

  const wickTouch = evaluateFarSchellingTouch({
    farSchellingPoint: 45600,
    klineRows: [
      { open_time: new Date('2026-06-18T00:00:00Z'), low_price: 45200, close_price: 46800 },
      { open_time: new Date('2026-06-19T00:00:00Z'), low_price: 46500, close_price: 47200 },
    ],
  });
  assert.strictEqual(wickTouch.met, true);
  assert.strictEqual(wickTouch.spotTouched, false);
  assert.strictEqual(wickTouch.wickTouched, true);
  assert.strictEqual(wickTouch.recentLow, 45200);

  // 7. 持久化 + 路由 CRUD + 站内通知生成端到端测试
  await db.User.create({
    username: 'admin_lt',
    email: 'admin_lt@example.com',
    password: 'hashed_password_value',
    role: 'admin',
  });

  const stored = await storeProcessedData(pureParsed);
  assert.strictEqual(stored.longTermTargetsUpdated, 11);

  // 写入 BTC 两次负转正历史与跌破远期谢林点的 K 线，验证双条件共振与通知
  const btcCoin = await db.Coin.findOne({ where: { symbol: 'BTC' } });
  await db.DailyMetric.bulkCreate([
    { coin_id: btcCoin.id, date: '2026-05-01', otc_index: 900, explosion_index: -20 },
    { coin_id: btcCoin.id, date: '2026-05-02', otc_index: 920, explosion_index: 5 },
    { coin_id: btcCoin.id, date: '2026-06-01', otc_index: 980, explosion_index: -12 },
    { coin_id: btcCoin.id, date: '2026-06-02', otc_index: 1080, explosion_index: 18 },
  ]);
  const nowOpen = new Date();
  nowOpen.setUTCHours(0, 0, 0, 0);
  await db.CoinKline.create({
    coin_id: btcCoin.id,
    coin_symbol: 'BTC',
    trading_symbol: 'BTCUSDT',
    market: 'binance_usdm_perpetual',
    interval: '1d',
    open_time: nowOpen,
    close_time: new Date(nowOpen.getTime() + 86400000 - 1),
    open_price: 46000,
    high_price: 46500,
    low_price: 44800,
    close_price: 45100,
    volume: 1000,
  });

  const app = express();
  app.use(express.json());
  let currentRole = 'admin';
  app.use((req, _res, next) => {
    req.user = { id: 1, username: 'admin_lt', role: currentRole, status: 'active' };
    next();
  });
  app.use('/api/long-term', createLongTermRouter({
    models: db,
    fetchImpl: async (url) => {
      if (String(url).includes('yahoo.com')) {
        return {
          ok: true,
          json: async () => ({
            chart: {
              result: [{
                meta: { symbol: '^IXIC' },
                timestamp: [Math.floor(nowOpen.getTime() / 1000)],
                indicators: {
                  quote: [{ open: [23500], high: [23600], low: [23400], close: [23550], volume: [100] }],
                },
              }],
            },
          }),
        };
      }
      return {
        ok: true,
        headers: new Map(),
        json: async () => [[
          nowOpen.getTime(), '3500', '3550', '3480', '3520', '100',
          nowOpen.getTime() + 86399999, '352000', 10, '50', '176000', '0',
        ]],
      };
    },
  }));

  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const getRes = await requestJson(baseUrl, '/api/long-term');
    assert.strictEqual(getRes.response.status, 200);
    assert.strictEqual(getRes.payload.items.length, 11);
    assert.strictEqual(getRes.payload.summary.bothMetCount, 1);
    assert.deepStrictEqual(getRes.payload.summary.readySymbols, ['BTC']);

    const nasdaqItem = getRes.payload.items.find(i => i.symbol === 'NASDAQ');
    assert.strictEqual(nasdaqItem.market, 'yahoo_finance');
    assert.strictEqual(nasdaqItem.tradingSymbol, '^IXIC');

    const goldItem = getRes.payload.items.find(i => i.symbol === 'GOLD');
    assert.strictEqual(goldItem.market, 'binance_usdm_perpetual');
    assert.strictEqual(goldItem.tradingSymbol, 'XAUUSDT');

    // 验证已自动生成幂等站内通知
    const notifCount = await db.Notification.count({ where: { category: 'long_term' } });
    assert.strictEqual(notifCount, 1);

    // 验证 sync=0 时即使标的 K 线保存在 fallback 市场（如 binance_spot）也能正常读取
    const zecCoin = await db.Coin.findOne({ where: { symbol: 'ZEC' } });
    await db.CoinKline.destroy({ where: { coin_id: zecCoin.id } });
    await db.CoinKline.create({
      coin_id: zecCoin.id,
      coin_symbol: 'ZEC',
      trading_symbol: 'ZECUSDT',
      market: 'binance_spot',
      interval: '1d',
      open_time: nowOpen,
      close_time: new Date(nowOpen.getTime() + 86400000 - 1),
      open_price: 380,
      high_price: 388,
      low_price: 375,
      close_price: 382,
      volume: 500,
    });
    const cacheOnlyRes = await requestJson(baseUrl, '/api/long-term?sync=0');
    const zecItem = cacheOnlyRes.payload.items.find(i => i.symbol === 'ZEC');
    assert.strictEqual(zecItem.market, 'binance_spot');
    assert.strictEqual(zecItem.condition2.currentPrice, 382);
    assert.strictEqual(zecItem.condition2.met, true);

    // 再次请求不会重复插入通知
    await requestJson(baseUrl, '/api/long-term');
    const notifCountAfter = await db.Notification.count({ where: { category: 'long_term' } });
    assert.strictEqual(notifCountAfter, 1);

    // 管理员更新点位
    const putRes = await requestJson(baseUrl, '/api/long-term/targets/TSM', {
      method: 'PUT',
      body: JSON.stringify({ farSchellingPoint: 265.5, label: '台积电 TSM' }),
    });
    assert.strictEqual(putRes.response.status, 200);
    assert.strictEqual(putRes.payload.target.far_schelling_point, 265.5);

    // 非管理员禁止修改
    currentRole = 'user';
    const forbiddenRes = await requestJson(baseUrl, '/api/long-term/targets/TSM', {
      method: 'DELETE',
    });
    assert.strictEqual(forbiddenRes.response.status, 403);
  } finally {
    server.close();
    await db.sequelize.close();
  }

  console.log('longTermValue.test.js passed');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
