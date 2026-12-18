const assert = require('assert');

const scheduler = require('../../telegram-bot/scheduler');
const UserAuth = require('../../telegram-bot/user-auth');

const {
  analyzeDataChanges,
  analyzeQualityOpportunities,
  analyzeStrategySignals,
  buildWebNotificationPayload,
  formatComprehensiveNotification,
  isExplosionDropBelow200,
  isExplosionTurnPositive,
  isImportantMomentumIndicator,
  getSchedulerJobDefinitions,
  getPendingDataDates,
  normalizeDateDataResponse,
  shouldProcessDataUpdate,
} = scheduler.__testUtils || {};

// 机器人的 sqlite 在测试里用内存结构模拟：发送记录（去重）、网页通知待发表、过期清理
function createFakeDb({ subscribers = [] } = {}) {
  const history = new Set();
  const outbox = [];
  const historyPrunes = [];
  let outboxId = 1;

  return {
    history,
    outbox,
    historyPrunes,
    all(sql, params, callback) {
      if (/FROM users/.test(sql)) {
        return callback(null, subscribers.map(chatId => ({ chat_id: chatId })));
      }
      if (/FROM web_notification_outbox/.test(sql)) {
        const rows = params.length > 0 ? outbox.filter(row => row.chat_id === params[0]) : outbox;
        return callback(null, rows.map(row => ({ ...row })));
      }
      return callback(new Error(`Unexpected all(): ${sql}`));
    },
    get(sql, params, callback) {
      if (/MAX\(notification_date\)/.test(sql)) {
        const dates = [...history]
          .map(key => key.split('|'))
          .filter(([chatId, symbol, type]) => chatId === String(params[0]) && symbol === 'SYSTEM' && type === params[1])
          .map(parts => parts[3])
          .sort();
        return callback(null, { last_date: dates[dates.length - 1] || null });
      }
      if (/FROM notification_history/.test(sql)) {
        return callback(null, history.has(params.join('|')) ? { id: 1 } : undefined);
      }
      return callback(new Error(`Unexpected get(): ${sql}`));
    },
    run(sql, params, callback) {
      if (typeof params === 'function') {
        callback = params;
        params = [];
      }
      if (/INSERT OR IGNORE INTO notification_history/.test(sql)) {
        history.add(params.join('|'));
      } else if (/INSERT OR IGNORE INTO web_notification_outbox/.test(sql)) {
        const [chatId, externalId, payload] = params;
        if (!outbox.some(row => row.chat_id === chatId && row.external_id === externalId)) {
          outbox.push({
            id: outboxId,
            chat_id: chatId,
            external_id: externalId,
            payload,
            attempts: 0,
            created_at: new Date().toISOString(),
          });
          outboxId += 1;
        }
      } else if (/DELETE FROM web_notification_outbox/.test(sql)) {
        const index = outbox.findIndex(row => row.id === params[0]);
        if (index >= 0) outbox.splice(index, 1);
      } else if (/UPDATE web_notification_outbox/.test(sql)) {
        const row = outbox.find(item => item.id === params[1]);
        if (row) {
          row.attempts += 1;
          row.last_error = params[0];
        }
      } else if (/DELETE FROM notification_history/.test(sql)) {
        historyPrunes.push(params[0]);
      } else {
        return callback?.(new Error(`Unexpected run(): ${sql}`));
      }
      return callback?.call({ lastID: outboxId, changes: 1 }, null);
    },
  };
}

function makeMetric(date, overrides = {}) {
  return {
    coin: { id: 1, symbol: 'BTC', name: 'Bitcoin' },
    date,
    otc_index: 1200,
    explosion_index: 210,
    entry_exit_type: 'entry',
    entry_exit_day: 1,
    period_quality: '高质量进场',
    momentum_indicators: [],
    previous_day_data: { date: '2026-08-17', explosion_index: 205 },
    ...overrides,
  };
}

async function run() {
  assert.strictEqual(typeof analyzeDataChanges, 'function');
  assert.strictEqual(typeof analyzeQualityOpportunities, 'function');
  assert.strictEqual(typeof analyzeStrategySignals, 'function');
  assert.strictEqual(typeof buildWebNotificationPayload, 'function');
  assert.strictEqual(typeof formatComprehensiveNotification, 'function');
  assert.strictEqual(typeof getSchedulerJobDefinitions, 'function');
  assert.strictEqual(typeof getPendingDataDates, 'function');
  assert.strictEqual(typeof normalizeDateDataResponse, 'function');
  assert.strictEqual(typeof shouldProcessDataUpdate, 'function');

  const baselineSnapshot = {
    date: '2026-07-29',
    totalCoins: 1,
    coins: [{
      symbol: 'BTC',
      otc_index: 1000,
      explosion_index: 200,
      entry_exit_type: 'entry',
      period_quality: '高质量进场',
      near_threshold: false,
      momentumIndicators: [],
      strategy_signal_level: null,
    }],
  };
  const unchangedSnapshot = JSON.parse(JSON.stringify(baselineSnapshot));
  const updatedSnapshot = JSON.parse(JSON.stringify(baselineSnapshot));
  updatedSnapshot.coins[0].otc_index = 1051;

  assert.strictEqual(
    shouldProcessDataUpdate(null, baselineSnapshot),
    false,
    'the first poll should establish a silent baseline'
  );
  assert.strictEqual(
    shouldProcessDataUpdate(baselineSnapshot, unchangedSnapshot),
    false,
    'unchanged data should stay silent'
  );
  assert.strictEqual(
    shouldProcessDataUpdate(baselineSnapshot, updatedSnapshot),
    true,
    'a meaningful data change should enter notification analysis'
  );
  assert.deepStrictEqual(
    getSchedulerJobDefinitions().map(job => job.jobName),
    ['checkDataUpdates', 'checkDataUpdates'],
    'all automatic notification jobs should flow through data update detection'
  );

  assert.deepStrictEqual(
    getPendingDataDates(
      '2026-08-17',
      '2026-08-19',
      ['2026-08-19', '2026-08-18', '2026-08-17']
    ),
    ['2026-08-18', '2026-08-19'],
    'all data dates added between polls should be processed in chronological order'
  );
  assert.deepStrictEqual(
    getPendingDataDates('2026-08-19', '2026-08-19', ['2026-08-19']),
    ['2026-08-19'],
    'the latest date should still be checked for same-date data changes'
  );

  const normalizedHistoricalData = normalizeDateDataResponse({
    success: true,
    date: '2026-08-18',
    coins: [{
      id: 1,
      symbol: 'BTC',
      name: 'Bitcoin',
      otcIndex: 1200,
      explosionIndex: 210,
      schellingPoint: 1.5,
      entryExitType: 'entry',
      entryExitDay: 2,
      momentumIndicators: ['$'],
      previousDayData: { date: '2026-08-17', explosion_index: 180 },
      strategy_signal: { level: 'otc_up_3' },
    }],
  });
  assert.strictEqual(normalizedHistoricalData.metrics[0].coin.symbol, 'BTC');
  assert.strictEqual(normalizedHistoricalData.metrics[0].otc_index, 1200);
  assert.strictEqual(normalizedHistoricalData.metrics[0].previous_day_data.date, '2026-08-17');
  assert.deepStrictEqual(normalizedHistoricalData.metrics[0].momentum_indicators, ['$']);

  const originalGetUserCredentials = UserAuth.getUserCredentials;
  const originalMakeUserAuthenticatedRequest = UserAuth.makeUserAuthenticatedRequest;
  const sentMessages = [];
  let latestRequestCount = 0;
  const makeLatestData = (date, entryExitDay, previousExplosion) => ({
    success: true,
    date,
    metrics: [{
      coin: { id: 1, symbol: 'BTC', name: 'Bitcoin' },
      date,
      otc_index: 1200 + entryExitDay,
      explosion_index: 210 + entryExitDay,
      entry_exit_type: entryExitDay > 0 ? 'entry' : 'neutral',
      entry_exit_day: entryExitDay,
      period_quality: entryExitDay > 0 ? '高质量进场' : '数据不足',
      momentum_indicators: [],
      previous_day_data: previousExplosion === null ? null : {
        date: '2026-08-17',
        explosion_index: previousExplosion,
      },
    }],
  });
  const baselineData = makeLatestData('2026-08-17', 0, null);
  const latestData = makeLatestData('2026-08-19', 2, 211);
  const fakeDb = createFakeDb({ subscribers: [7] });
  const notificationHistory = fakeDb.history;

  try {
    UserAuth.getUserCredentials = async () => ({ username: 'test' });
    UserAuth.makeUserAuthenticatedRequest = async (chatId, method, endpoint) => {
      if (endpoint === '/data/latest') {
        latestRequestCount += 1;
        return latestRequestCount === 1 ? baselineData : latestData;
      }
      if (endpoint === '/data/available-dates') {
        return {
          success: true,
          dates: ['2026-08-19', '2026-08-18', '2026-08-17'],
        };
      }
      if (endpoint === '/data/by-date/2026-08-18') {
        return {
          success: true,
          date: '2026-08-18',
          coins: [{
            id: 1,
            symbol: 'BTC',
            name: 'Bitcoin',
            otcIndex: 1201,
            explosionIndex: 211,
            entryExitType: 'entry',
            entryExitDay: 1,
            period_quality: '高质量进场',
            momentumIndicators: [],
            previousDayData: {
              date: '2026-08-17',
              explosion_index: 210,
            },
          }],
        };
      }
      if (endpoint === '/favorites') return [];
      if (endpoint === '/notifications' && method === 'post') return { success: true };
      throw new Error(`Unexpected request: ${method} ${endpoint}`);
    };
    scheduler.initializeDependencies({
      async sendMessage(chatId, message) {
        sentMessages.push({ chatId, message });
        return { message_id: sentMessages.length };
      },
    }, fakeDb);

    await scheduler.checkDataUpdates();
    await scheduler.checkDataUpdates();
    await scheduler.checkDataUpdates();
  } finally {
    UserAuth.getUserCredentials = originalGetUserCredentials;
    UserAuth.makeUserAuthenticatedRequest = originalMakeUserAuthenticatedRequest;
  }

  assert.deepStrictEqual(
    sentMessages.map(item => item.message.match(/数据日期：<b>(\d{4}-\d{2}-\d{2})<\/b>/)?.[1]),
    ['2026-08-18', '2026-08-19'],
    'two dates added between polls should produce two independently dated summaries'
  );
  assert.strictEqual(
    notificationHistory.has('7|SYSTEM|data_update|2026-08-18'),
    true,
    'the first summary should be deduplicated by its data date'
  );
  assert.strictEqual(fakeDb.historyPrunes.length, 1, '过期发送记录每天只清理一次');
  assert.match(fakeDb.historyPrunes[0], /^\d{4}-\d{2}-\d{2}$/);
  assert.strictEqual(
    notificationHistory.has('7|SYSTEM|data_update|2026-08-19'),
    true,
    'the second summary should be deduplicated by its data date'
  );

  // 2026-07-26 22:30 UTC 在悉尼已是 07-27：通知日期按机器人时区而非 UTC
  const notificationTime = new Date('2026-07-26T22:30:00.000Z');
  const webNotification = buildWebNotificationPayload(
    '<b>高质量进场期初期</b>\n\n<b>BTC</b> · Bitcoin\n场外：<b>1080</b>\n质量：高质量进场',
    { now: notificationTime }
  );
  assert.strictEqual(webNotification.title, '高质量进场期初期');
  assert.ok(webNotification.content.includes('BTC · Bitcoin'));
  assert.ok(webNotification.content.includes('场外：1080'));
  assert.strictEqual(webNotification.category, 'quality');
  assert.strictEqual(webNotification.notificationDate, '2026-07-27');
  assert.strictEqual(webNotification.priority, 'normal', '"高质量"字样本身不代表风险，不应抬高优先级');
  assert.strictEqual(webNotification.metadata, null, '不再把整段 TG 原文塞进 metadata');
  assert.match(webNotification.externalId, /^telegram:[a-f0-9]{64}$/);
  assert.strictEqual(
    buildWebNotificationPayload('<b>收藏币种跌破 200</b>\nBTC', { now: notificationTime }).priority,
    'high'
  );
  assert.strictEqual(
    buildWebNotificationPayload('<b>高质量进场期初期</b>\nBTC', { now: notificationTime }).externalId,
    buildWebNotificationPayload('<b>高质量进场期初期</b>\nBTC', { now: notificationTime }).externalId,
    'same Telegram content should produce a stable idempotency key'
  );

  const percentOnlyMove = {
    coin: { symbol: 'BTC', name: 'Bitcoin' },
    otc_index: 1500,
    explosion_index: 120,
    otc_index_change_percent: 45,
    explosion_index_change_percent: 80,
    entry_exit_type: 'neutral',
    entry_exit_day: 0,
  };

  assert.deepStrictEqual(
    analyzeDataChanges([percentOnlyMove]),
    [],
    'percent-only changes should stay out of TG push notifications'
  );

  const entryQualityChange = analyzeDataChanges([
    {
      coin: { symbol: 'BTC', name: 'Bitcoin' },
      otc_index: 1406,
      explosion_index: 176,
      entry_exit_type: 'entry',
      entry_exit_day: 36,
      period_quality: '低质量进场',
    },
  ], {
    coins: [
      {
        symbol: 'BTC',
        entry_exit_type: 'entry',
        period_quality: '高质量进场',
      },
    ],
  });

  assert.strictEqual(entryQualityChange.length, 1);
  assert.strictEqual(entryQualityChange[0].changeType, '进场质量变化');
  assert.strictEqual(entryQualityChange[0].description, '高质量进场 → 低质量进场');

  assert.deepStrictEqual(
    analyzeDataChanges([
      {
        coin: { symbol: 'ETH', name: 'Ethereum' },
        otc_index: 1200,
        explosion_index: 210,
        entry_exit_type: 'entry',
        entry_exit_day: 2,
        period_quality: '高质量进场',
      },
    ], {
      coins: [
        {
          symbol: 'ETH',
          entry_exit_type: 'entry',
          period_quality: '高质量进场',
        },
      ],
    }),
    [],
    'unchanged entry quality should not notify'
  );

  assert.strictEqual(isExplosionDropBelow200({
    explosion_index: 176,
    previous_day_data: { explosion_index: 204 },
  }), true);

  assert.strictEqual(isExplosionDropBelow200({
    explosion_index: 176,
    previous_day_data: { explosion_index: 180 },
  }), false);

  assert.strictEqual(isExplosionTurnPositive({
    explosion_index: 12,
    previous_day_data: { explosion_index: -5 },
  }), true);

  assert.strictEqual(isExplosionTurnPositive({
    explosion_index: 12,
    explosion_index_change_percent: 80,
  }), false);

  // 由负转正按字面：小于 0 变成大于等于 0
  assert.strictEqual(isExplosionTurnPositive({
    explosion_index: 0,
    previous_day_data: { explosion_index: -5 },
  }), true, '-5 → 0 算负转正');
  assert.strictEqual(isExplosionTurnPositive({
    explosion_index: 5,
    previous_day_data: { explosion_index: 0 },
  }), false, '0 → 5 不是由负转正');

  assert.strictEqual(isImportantMomentumIndicator('$'), true);
  assert.strictEqual(isImportantMomentumIndicator('‼'), true);
  assert.strictEqual(isImportantMomentumIndicator('※'), false);
  assert.strictEqual(isImportantMomentumIndicator('↑'), false);

  const opportunities = await analyzeQualityOpportunities([
    {
      coin: { symbol: 'SOL', name: 'Solana' },
      entry_exit_type: 'entry',
      entry_exit_day: 2,
      period_quality: '高质量进场',
      explosion_index: 230,
      otc_index: 1500,
    },
    {
      coin: { symbol: 'ETH', name: 'Ethereum' },
      entry_exit_type: 'neutral',
      entry_exit_day: 0,
      explosion_index: 15,
      previous_day_data: { explosion_index: -8 },
      explosion_index_change_percent: 200,
      otc_index: 1200,
    },
    {
      coin: { symbol: 'DOGE', name: 'Dogecoin' },
      entry_exit_type: 'neutral',
      entry_exit_day: 0,
      explosion_index: 15,
      explosion_index_change_percent: 200,
      otc_index: 900,
    },
  ], 1, '2026-05-20', async () => false);

  assert.deepStrictEqual(
    opportunities.map(item => item.coin.symbol),
    ['SOL', 'ETH'],
    'quality setup and real zero-crossing should notify, percent-only positive move should not'
  );

  const strategySignals = await analyzeStrategySignals([
    {
      coin: { symbol: 'BTC', name: 'Bitcoin' },
      otc_index: 1600,
      explosion_index: 120,
      strategy_signal: {
        direction: 'long',
        level: 'otc_up_3',
        label: '做多：场外三连升',
        reasons: ['场外指数连续3天大于1000且上升'],
      },
    },
    {
      coin: { symbol: 'ETH', name: 'Ethereum' },
      otc_index: 1100,
      explosion_index: 90,
      strategy_signal: {
        direction: 'short',
        level: 'otc_down_3',
        label: '做空：场外三连降',
        reasons: ['场外指数连续3天下降'],
      },
    },
    {
      coin: { symbol: 'SOL', name: 'Solana' },
      otc_index: 1500,
      explosion_index: 8,
      strategy_signal: {
        direction: 'long',
        level: 'long_trigger',
        label: '做多：触发',
        reasons: ['爆破指数负转正'],
      },
    },
  ], 1, '2026-05-20', async () => false);

  assert.deepStrictEqual(
    strategySignals.map(item => item.coin.symbol),
    ['BTC', 'ETH'],
    'otc three-day trend strategy signals should push to TG'
  );
  assert.strictEqual(strategySignals[0].notificationKey, 'strategy_otc_up_3');
  assert.strictEqual(strategySignals[1].notificationKey, 'strategy_otc_down_3');

  const message = formatComprehensiveNotification([
    {
      type: 'quality_opportunities',
      title: '重要机会',
      content: opportunities.slice(0, 1),
    },
    {
      type: 'strategy_signals',
      title: '策略关键信息',
      content: strategySignals,
    },
  ], '2026-08-19');

  assert.ok(message.includes('<b>Crypto Metrics</b>'));
  assert.ok(message.includes('数据日期：<b>2026-08-19</b>'));
  assert.ok(message.includes('<b>SOL</b>'));
  assert.ok(message.includes('场外三连升'));
  assert.ok(message.includes('场外三连降'));
  assert.ok(!message.includes('**SOL**'));

  await testSameDateNewVersionNotifiesOnlyNewNodes();
  await testRestartCatchUpForSameDateVersion();
  await testPeriodQualityAndKeyNodeCoverage();
  await testLongSummarySplitsIntoTelegramChunks();
  await testDataUpdateWebPayloads();
  await testRestartCatchUp();
  await testWebDeliveryIndependentOfTelegram();

  console.log('telegramScheduler.test.js passed');
}

// 同一数据日期可以录入多个版本（例如 9.29 00:27 与 9.29 18:53）：
// 每个版本各自判断，但同一天推过的节点不再重复推
function versionMetrics(timestamp, overridesBySymbol) {
  const base = {
    BTC: { coin: { id: 1, symbol: 'BTC', name: 'Bitcoin' }, entry_exit_type: 'entry', entry_exit_day: 1, period_quality: '高质量进场', explosion_index: 230, previous_day_data: { explosion_index: 220 } },
    ETH: { coin: { id: 2, symbol: 'ETH', name: 'Ethereum' }, entry_exit_type: 'entry', entry_exit_day: 20, period_quality: '高质量进场', explosion_index: 230, previous_day_data: { explosion_index: 230 } },
    SOL: { coin: { id: 3, symbol: 'SOL', name: 'Solana' }, entry_exit_type: 'entry', entry_exit_day: 30, period_quality: '高质量进场', explosion_index: 230, previous_day_data: { explosion_index: 230 } },
  };
  return Object.entries(base).map(([symbol, metric]) => ({
    date: '2026-08-20',
    timestamp,
    otc_index: 1200,
    momentum_indicators: [],
    ...metric,
    ...(overridesBySymbol[symbol] || {}),
  }));
}

const PREVIOUS_DAY_RESPONSE = {
  success: true,
  date: '2026-08-19',
  coins: ['BTC', 'ETH', 'SOL'].map((symbol, index) => ({
    id: index + 1,
    symbol,
    name: symbol,
    otcIndex: 1200,
    explosionIndex: 230,
    entryExitType: symbol === 'BTC' ? 'neutral' : 'entry',
    entryExitDay: symbol === 'BTC' ? 0 : 19,
    period_quality: symbol === 'BTC' ? '观望' : '高质量进场',
  })),
};

function installVersionedData({ latestSequence, favorites = [] }) {
  const posted = [];
  let latestCalls = 0;
  UserAuth.getUserCredentials = async () => ({ username: 'test' });
  UserAuth.makeUserAuthenticatedRequest = async (chatId, method, endpoint, data) => {
    if (endpoint === '/data/latest') {
      const index = Math.min(latestCalls, latestSequence.length - 1);
      latestCalls += 1;
      return { success: true, date: '2026-08-20', metrics: latestSequence[index] };
    }
    if (endpoint === '/data/available-dates') return { success: true, dates: ['2026-08-20', '2026-08-19'] };
    if (endpoint === '/data/by-date/2026-08-19') return PREVIOUS_DAY_RESPONSE;
    if (endpoint === '/favorites') return favorites;
    if (endpoint === '/notifications' && method === 'post') {
      posted.push(data);
      return { success: true };
    }
    throw new Error(`Unexpected request: ${method} ${endpoint}`);
  };
  return posted;
}

async function testSameDateNewVersionNotifiesOnlyNewNodes() {
  const fakeDb = createFakeDb({ subscribers: [11] });
  // 前一天已发过，机器人据此恢复基线
  fakeDb.history.add('11|SYSTEM|data_update|2026-08-19');
  const sent = [];
  const originalGetUserCredentials = UserAuth.getUserCredentials;
  const originalRequest = UserAuth.makeUserAuthenticatedRequest;

  // 早上版本：BTC 新进场；晚上版本：ETH 跌破 200（BTC 仍是进场第 1 天，不应重复）；
  // 再晚一版：数值变了但没有新节点
  const morning = versionMetrics('2026-08-20T00:27:00.000Z', {});
  const evening = versionMetrics('2026-08-20T08:53:00.000Z', {
    ETH: { explosion_index: 150, previous_day_data: { explosion_index: 230 } },
  });
  const later = versionMetrics('2026-08-20T10:00:00.000Z', {
    ETH: { explosion_index: 140, otc_index: 1100, previous_day_data: { explosion_index: 230 } },
  });

  try {
    const posted = installVersionedData({ latestSequence: [morning, morning, evening, later] });
    scheduler.initializeDependencies({
      async sendMessage(chatId, message) {
        sent.push(message);
        return { message_id: sent.length };
      },
    }, fakeDb);

    await scheduler.checkDataUpdates();
    assert.strictEqual(sent.length, 1, '早上版本正常推送');
    assert.match(sent[0], /新进入进场期/);
    assert.match(sent[0], /数据时间：<b>10:27<\/b>/, '摘要标明数据时间（悉尼时区）');

    await scheduler.checkDataUpdates();
    assert.strictEqual(sent.length, 1, '同一版本不重复推送');

    await scheduler.checkDataUpdates();
    assert.strictEqual(sent.length, 2, '同一天的新版本有新节点时要推送');
    assert.match(sent[1], /爆破跌破 200/);
    assert.match(sent[1], /数据时间：<b>18:53<\/b>/);
    assert.ok(!sent[1].includes('<b>BTC</b>'), '早上推过的 BTC 节点不重复');

    await scheduler.checkDataUpdates();
    assert.strictEqual(sent.length, 2, '没有新节点的版本不推送');

    assert.strictEqual(posted.length, 2);
    assert.notStrictEqual(posted[0].externalId, posted[1].externalId, '两个版本各自一条网页通知');
    assert.strictEqual(posted[1].title, '数据摘要 · 2026-08-20 18:53');
  } finally {
    UserAuth.getUserCredentials = originalGetUserCredentials;
    UserAuth.makeUserAuthenticatedRequest = originalRequest;
  }
}

// 部署当天的真实情况：旧代码已按日期发过早上版本（只有日期级记录），
// 重启后发现晚上版本没发过，要补发且只含新节点；收藏提醒沿用市场变化的记录去重
async function testRestartCatchUpForSameDateVersion() {
  const fakeDb = createFakeDb({ subscribers: [12] });
  ['12|SYSTEM|data_update|2026-08-20', '12|BTC|change_entry_day_1|2026-08-20',
    '12|BTC|quality_entry_start|2026-08-20', '12|ETH|explosion_drop_200|2026-08-20']
    .forEach(key => fakeDb.history.add(key));
  const sent = [];
  const originalGetUserCredentials = UserAuth.getUserCredentials;
  const originalRequest = UserAuth.makeUserAuthenticatedRequest;

  const evening = versionMetrics('2026-08-20T08:53:00.000Z', {
    ETH: { explosion_index: 150, previous_day_data: { explosion_index: 230 } },
    SOL: { entry_exit_type: 'exit', entry_exit_day: 1, period_quality: '高质量退场' },
  });

  try {
    installVersionedData({ latestSequence: [evening], favorites: ['ETH'] });
    scheduler.initializeDependencies({
      async sendMessage(chatId, message) {
        sent.push(message);
        return { message_id: sent.length };
      },
    }, fakeDb);

    await scheduler.checkDataUpdates();
  } finally {
    UserAuth.getUserCredentials = originalGetUserCredentials;
    UserAuth.makeUserAuthenticatedRequest = originalRequest;
  }

  assert.strictEqual(sent.length, 1, '重启后补发同一天漏掉的新版本');
  assert.match(sent[0], /<b>SOL<\/b>/, '新节点：SOL 进入退场期');
  assert.ok(!sent[0].includes('<b>BTC</b>'), '已推过的 BTC 新进场不重复');
  assert.ok(!sent[0].includes('<b>ETH</b>'), '已推过的 ETH 跌破 200（含收藏提醒）不重复');
}

// 退场质量变化也要推送；关键节点（市场变化、优质机会、收藏提醒）不能被条数上限截掉
async function testPeriodQualityAndKeyNodeCoverage() {
  const { checkUserFavoriteAlerts } = scheduler.__testUtils;

  const exitQualityChange = analyzeDataChanges([{
    coin: { symbol: 'ETH', name: 'Ethereum' },
    otc_index: 1300,
    explosion_index: 20,
    entry_exit_type: 'exit',
    entry_exit_day: 12,
    period_quality: '低质量退场',
  }], {
    coins: [{ symbol: 'ETH', entry_exit_type: 'exit', period_quality: '高质量退场' }],
  });
  assert.strictEqual(exitQualityChange.length, 1);
  assert.strictEqual(exitQualityChange[0].changeType, '退场质量变化');
  assert.strictEqual(exitQualityChange[0].description, '高质量退场 → 低质量退场');
  assert.strictEqual(exitQualityChange[0].notificationKey, 'change_exit_quality');

  // 「待观察」「数据不足」不是质量结论，与之相互切换不算质量变化
  assert.deepStrictEqual(analyzeDataChanges([{
    coin: { symbol: 'OPENAI', name: 'OPENAI' },
    otc_index: 1474,
    explosion_index: 230,
    entry_exit_type: 'entry',
    entry_exit_day: 12,
    period_quality: '数据不足',
  }], {
    coins: [{ symbol: 'OPENAI', entry_exit_type: 'entry', period_quality: '进场期 (待观察)' }],
  }), []);
  assert.deepStrictEqual(analyzeDataChanges([{
    coin: { symbol: 'LTC', name: 'LTC' },
    otc_index: 1457,
    explosion_index: 230,
    entry_exit_type: 'entry',
    entry_exit_day: 12,
    period_quality: '高质量进场',
  }], {
    coins: [{ symbol: 'LTC', entry_exit_type: 'entry', period_quality: '进场期 (待观察)' }],
  }), []);

  // 进场 → 退场是周期切换，由"新进入退场期"覆盖，不算质量变化
  assert.deepStrictEqual(analyzeDataChanges([{
    coin: { symbol: 'SOL', name: 'Solana' },
    otc_index: 1300,
    explosion_index: 20,
    entry_exit_type: 'exit',
    entry_exit_day: 3,
    period_quality: '低质量退场',
  }], {
    coins: [{ symbol: 'SOL', entry_exit_type: 'entry', period_quality: '高质量进场' }],
  }), []);

  const eightCoins = Array.from({ length: 8 }, (_, index) => ({
    coin: { symbol: `C${index}`, name: `Coin ${index}` },
    otc_index: 1000 + index,
    explosion_index: 150,
    previous_day_data: { explosion_index: 230 },
    entry_exit_type: 'entry',
    entry_exit_day: 10,
    period_quality: '高质量进场',
  }));
  assert.strictEqual(analyzeDataChanges(eightCoins).length, 8, '8 个币跌破 200 都要推送');

  const eightTurnPositive = eightCoins.map(coin => ({
    ...coin,
    explosion_index: 5,
    previous_day_data: { explosion_index: -10 },
  }));
  const opportunities = await analyzeQualityOpportunities(eightTurnPositive, 1, '2026-08-19', async () => false);
  assert.strictEqual(opportunities.length, 8, '8 个币负转正都要推送');

  const originalRequest = UserAuth.makeUserAuthenticatedRequest;
  try {
    UserAuth.makeUserAuthenticatedRequest = async () => eightCoins.map(coin => coin.coin.symbol);
    const favoriteAlerts = await checkUserFavoriteAlerts(1, eightCoins);
    assert.strictEqual(favoriteAlerts.length, 8, '收藏币种的风险提醒不能截断');
  } finally {
    UserAuth.makeUserAuthenticatedRequest = originalRequest;
  }
}

// 去掉条数上限后摘要可能超过 TG 单条 4096 字符：按行拆成多条，每条标签完整
async function testLongSummarySplitsIntoTelegramChunks() {
  const { splitTelegramMessage, deliverNotification } = scheduler.__testUtils;
  const changes = Array.from({ length: 60 }, (_, index) => ({
    coin: { symbol: `COIN${index}`, name: `Coin ${index}` },
    changeType: '爆破跌破 200',
    description: '爆破 230 → 150',
    notificationKey: 'explosion_drop_200',
    currentData: { otc_index: 1000 + index, explosion_index: 150 },
  }));
  const message = formatComprehensiveNotification([
    { type: 'market_changes', title: '📊 市场重要变化', content: changes },
  ], '2026-08-19');
  assert.ok(message.length > 4096, '测试前提：摘要超过单条上限');

  const chunks = splitTelegramMessage(message);
  assert.ok(chunks.length >= 2);
  chunks.forEach(chunk => {
    assert.ok(chunk.length <= 4000, `每条不超过上限，实际 ${chunk.length}`);
    assert.strictEqual((chunk.match(/<b>/g) || []).length, (chunk.match(/<\/b>/g) || []).length, '标签不能被拆开');
  });
  assert.strictEqual(chunks.join('\n'), message, '拆分不丢内容');
  assert.deepStrictEqual(splitTelegramMessage('短消息'), ['短消息']);

  const fakeDb = createFakeDb();
  const sent = [];
  scheduler.initializeDependencies({
    async sendMessage(chatId, text) {
      sent.push(text);
      return { message_id: sent.length };
    },
  }, fakeDb);
  const originalRequest = UserAuth.makeUserAuthenticatedRequest;
  try {
    UserAuth.makeUserAuthenticatedRequest = async () => ({ success: true });
    await deliverNotification(10, message, [
      { externalId: 'telegram:long', title: 't', content: 'c', category: 'market', priority: 'high' },
    ]);
  } finally {
    UserAuth.makeUserAuthenticatedRequest = originalRequest;
  }
  assert.strictEqual(sent.length, chunks.length, '长摘要按顺序分多条发送');
  assert.strictEqual(sent.join('\n'), message);
}

// 综合摘要：TG 与网页都是一期一条；分组、币种、各组优先级放进 metadata，未读数每期只加 1
async function testDataUpdateWebPayloads() {
  const { buildDataUpdateWebPayload } = scheduler.__testUtils;
  const groups = [
    {
      type: 'market_changes',
      title: '📊 市场重要变化',
      content: [
        { coin: { symbol: 'BTC', name: 'Bitcoin' }, changeType: '爆破跌破 200', description: '爆破 204 → 176', notificationKey: 'explosion_drop_200', currentData: { otc_index: 1100, explosion_index: 176 } },
        { coin: { symbol: 'ETH', name: 'Ethereum' }, changeType: '新进入进场期', description: '质量评估：高质量进场', notificationKey: 'change_entry_day_1', currentData: { otc_index: 1000, explosion_index: 220 } },
      ],
    },
    {
      type: 'favorite_alerts',
      title: '⭐ 收藏币种提醒',
      content: [{ coin: { symbol: 'SOL', name: 'Solana' }, alertType: '进入退场期', description: '退场期第1天', priority: 'high' }],
    },
    {
      type: 'quality_opportunities',
      title: '🌟 优质机会发现',
      content: [{ coin: { symbol: 'DOGE', name: 'Dogecoin' }, opportunityType: '🌟 刚进入高质量进场期', description: '第1天 - 高质量进场', indices: { otc: 900, explosion: 230 }, notificationKey: 'quality_entry_start' }],
    },
    {
      type: 'strategy_signals',
      title: '📌 策略关键信息',
      content: [{ coin: { symbol: 'LINK', name: 'Chainlink' }, signalType: '做多：场外三连升', direction: 'long', description: '场外指数连续3天大于1000且上升', indices: { otc: 1300, explosion: 240 }, notificationKey: 'strategy_otc_up_3' }],
    },
    {
      type: 'momentum_alerts',
      title: '⚡ 动能信号',
      content: [{ coin: { symbol: 'PEPE', name: 'Pepe' }, indicator: '‼', title: '⚠️ 短期撤出信号', indices: { otc: 800, explosion: 150 }, notificationKey: 'momentum_‼' }],
    },
  ];

  const payload = buildDataUpdateWebPayload(groups, '2026-08-18', new Date('2026-08-20T01:00:00.000Z'));
  assert.strictEqual(payload.title, '数据摘要 · 2026-08-18');
  assert.strictEqual(payload.notificationDate, '2026-08-18', '补发时通知日期是数据日期');
  assert.strictEqual(payload.priority, 'critical', '取本期各组里最高的优先级');
  assert.strictEqual(payload.category, 'favorite', '分类取最高优先级那一组');
  assert.strictEqual(payload.coinSymbol, null, '涉及多个币种时不填单一币种');
  assert.deepStrictEqual(payload.metadata, {
    dataDate: '2026-08-18',
    coins: ['BTC', 'ETH', 'SOL', 'DOGE', 'LINK', 'PEPE'],
    groups: [
      { type: 'market_changes', category: 'market', priority: 'high', coins: ['BTC', 'ETH'] },
      { type: 'favorite_alerts', category: 'favorite', priority: 'critical', coins: ['SOL'] },
      { type: 'quality_opportunities', category: 'quality', priority: 'normal', coins: ['DOGE'] },
      { type: 'strategy_signals', category: 'strategy', priority: 'normal', coins: ['LINK'] },
      { type: 'momentum_alerts', category: 'momentum', priority: 'high', coins: ['PEPE'] },
    ],
  });
  ['📊 市场重要变化', '⭐ 收藏币种提醒', '📌 策略关键信息', 'BTC · Bitcoin', 'PEPE · Pepe'].forEach(text => {
    assert.ok(payload.content.includes(text), `正文应包含 ${text}`);
  });

  // 同一期在不同时刻重建，去重键不变（TG 正文里带发送时刻，不能用正文做键）
  const rebuilt = buildDataUpdateWebPayload(groups, '2026-08-18', new Date('2026-08-21T09:00:00.000Z'));
  assert.strictEqual(rebuilt.externalId, payload.externalId);
  assert.notStrictEqual(buildDataUpdateWebPayload(groups, '2026-08-19').externalId, payload.externalId);

  // 只命中一组、一个币种时带上该币种
  const single = buildDataUpdateWebPayload([groups[3]], '2026-08-18');
  assert.strictEqual(single.coinSymbol, 'LINK');
  assert.strictEqual(single.category, 'strategy');
  assert.strictEqual(single.priority, 'normal');

  // 三连降仍按现有规则算 high（优先级规则本次未调整）
  const shortPayload = buildDataUpdateWebPayload([{
    type: 'strategy_signals',
    title: '📌 策略关键信息',
    content: [{ coin: { symbol: 'ETH', name: 'Ethereum' }, signalType: '做空：场外三连降', direction: 'short', description: '场外指数连续3天下降', indices: { otc: 1100, explosion: 90 } }],
  }], '2026-08-18');
  assert.strictEqual(shortPayload.priority, 'high');
}

// 机器人重启后内存基线为空：从发送记录找到上次发到哪一期，补发之后的日期
async function testRestartCatchUp() {
  const fakeDb = createFakeDb({ subscribers: [8] });
  fakeDb.history.add('8|SYSTEM|data_update|2026-08-18');
  const sentMessages = [];
  const originalGetUserCredentials = UserAuth.getUserCredentials;
  const originalRequest = UserAuth.makeUserAuthenticatedRequest;

  try {
    UserAuth.getUserCredentials = async () => ({ username: 'test' });
    UserAuth.makeUserAuthenticatedRequest = async (chatId, method, endpoint) => {
      if (endpoint === '/data/latest') {
        return { success: true, date: '2026-08-19', metrics: [makeMetric('2026-08-19', { entry_exit_type: 'exit', entry_exit_day: 1, period_quality: '高质量退场' })] };
      }
      if (endpoint === '/data/by-date/2026-08-18') {
        return { success: true, date: '2026-08-18', coins: [{ id: 1, symbol: 'BTC', name: 'Bitcoin', otcIndex: 1200, explosionIndex: 210, entryExitType: 'entry', entryExitDay: 9, period_quality: '高质量进场' }] };
      }
      if (endpoint === '/data/available-dates') {
        return { success: true, dates: ['2026-08-19', '2026-08-18'] };
      }
      if (endpoint === '/favorites') return [];
      if (endpoint === '/notifications' && method === 'post') return { success: true };
      throw new Error(`Unexpected request: ${method} ${endpoint}`);
    };
    scheduler.initializeDependencies({
      async sendMessage(chatId, message) {
        sentMessages.push(message);
        return { message_id: sentMessages.length };
      },
    }, fakeDb);

    await scheduler.checkDataUpdates();
  } finally {
    UserAuth.getUserCredentials = originalGetUserCredentials;
    UserAuth.makeUserAuthenticatedRequest = originalRequest;
  }

  assert.strictEqual(sentMessages.length, 1, '重启后第一次检查就要补发漏掉的那一期');
  assert.match(sentMessages[0], /数据日期：<b>2026-08-19<\/b>/);
  assert.strictEqual(fakeDb.history.has('8|SYSTEM|data_update|2026-08-19'), true);
}

// 网页通知与 TG 发送互不牵连：TG 失败不影响网页写入，网页失败留在待发表下次重试，且不产生重复
async function testWebDeliveryIndependentOfTelegram() {
  const fakeDb = createFakeDb({ subscribers: [9] });
  fakeDb.history.add('9|SYSTEM|data_update|2026-08-18');
  const posted = [];
  const sentMessages = [];
  let telegramMode = 'fail';
  let webMode = 'ok';
  const originalGetUserCredentials = UserAuth.getUserCredentials;
  const originalRequest = UserAuth.makeUserAuthenticatedRequest;
  const originalError = console.error;
  const originalWarn = console.warn;

  const telegramError = (statusCode) => {
    const error = new Error(`ETELEGRAM: ${statusCode}`);
    error.code = 'ETELEGRAM';
    error.response = { statusCode, body: { error_code: statusCode } };
    return error;
  };

  try {
    console.error = () => {};
    console.warn = () => {};
    UserAuth.getUserCredentials = async () => ({ username: 'test' });
    UserAuth.makeUserAuthenticatedRequest = async (chatId, method, endpoint, data) => {
      if (endpoint === '/data/latest') {
        return { success: true, date: '2026-08-19', metrics: [makeMetric('2026-08-19', { entry_exit_type: 'exit', entry_exit_day: 1, period_quality: '高质量退场' })] };
      }
      if (endpoint === '/data/by-date/2026-08-18') {
        return { success: true, date: '2026-08-18', coins: [{ id: 1, symbol: 'BTC', name: 'Bitcoin', otcIndex: 1200, explosionIndex: 210, entryExitType: 'entry', entryExitDay: 9, period_quality: '高质量进场' }] };
      }
      if (endpoint === '/data/available-dates') return { success: true, dates: ['2026-08-19', '2026-08-18'] };
      if (endpoint === '/favorites') return [];
      if (endpoint === '/notifications' && method === 'post') {
        if (webMode === 'fail') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        posted.push(data.externalId);
        return { success: true };
      }
      throw new Error(`Unexpected request: ${method} ${endpoint}`);
    };
    scheduler.initializeDependencies({
      async sendMessage(chatId, message) {
        if (telegramMode === 'fail') throw telegramError(502);
        if (telegramMode === 'blocked') throw telegramError(403);
        sentMessages.push(message);
        return { message_id: sentMessages.length };
      },
    }, fakeDb);

    // 第 1 轮：TG 502 失败 → 网页照写；本期不记为已发送，下轮重试
    await scheduler.checkDataUpdates();
    assert.strictEqual(sentMessages.length, 0);
    assert.strictEqual(posted.length, 1, 'TG 失败时网页通知仍然写入，且一期只有一条');
    const firstRoundIds = [...new Set(posted)].sort();
    assert.strictEqual(fakeDb.history.has('9|SYSTEM|data_update|2026-08-19'), false);

    // 第 2 轮：TG 恢复 → 补发 TG；网页去重键不变，服务端 findOrCreate 不会重复
    telegramMode = 'ok';
    await scheduler.checkDataUpdates();
    assert.strictEqual(sentMessages.length, 1);
    assert.deepStrictEqual([...new Set(posted)].sort(), firstRoundIds, '重试不产生新的网页通知');
    assert.strictEqual(fakeDb.history.has('9|SYSTEM|data_update|2026-08-19'), true);
    assert.strictEqual(fakeDb.outbox.length, 0);

    // 网页写入失败：留在待发表，下一轮检查时补写
    const { deliverNotification, flushWebNotificationOutbox } = scheduler.__testUtils;
    webMode = 'fail';
    await deliverNotification(9, '<b>收藏币种跌破 200</b>\nETH', [
      { externalId: 'telegram:retry-me', title: 't', content: 'c', category: 'favorite', priority: 'critical' },
    ]);
    assert.strictEqual(fakeDb.outbox.length, 1);
    assert.strictEqual(fakeDb.outbox[0].attempts, 1);
    webMode = 'ok';
    await flushWebNotificationOutbox();
    assert.ok(posted.includes('telegram:retry-me'));
    assert.strictEqual(fakeDb.outbox.length, 0);

    // 用户屏蔽了机器人（403）：不再无限重试，网页通知照常写入
    telegramMode = 'blocked';
    await deliverNotification(9, '<b>收藏币种进入退场期</b>\nETH', [
      { externalId: 'telegram:blocked', title: 't', content: 'c', category: 'favorite', priority: 'critical' },
    ]);
    assert.ok(posted.includes('telegram:blocked'));

    // 远期价值双条件共振通知测试（现价触碰 + 插针触碰格式化 + 去重幂等）
    const { checkUserLongTermValueAlerts, formatLongTermLayoutMessage } = scheduler.__testUtils;
    telegramMode = 'ok';
    const postedPayloads = [];
    UserAuth.makeUserAuthenticatedRequest = async (_chatId, method, endpoint, data) => {
      if (endpoint === '/long-term' && method === 'get') {
        return {
          success: true,
          items: [
            {
              symbol: 'BTC',
              label: 'BTC',
              enabled: true,
              bothMet: true,
              farSchellingPoint: 45600,
              condition1: {
                met: true,
                previousNode: { date: '2026-05-02', otcIndex: 920 },
                latestNode: { date: '2026-06-02', otcIndex: 1080 },
              },
              condition2: {
                met: true,
                spotTouched: true,
                wickTouched: true,
                currentPrice: 44900,
                recentLow: 44500,
              },
            },
            {
              symbol: 'TSM',
              label: 'TSM',
              enabled: true,
              bothMet: false,
              farSchellingPoint: 259.5,
            },
          ],
        };
      }
      if (endpoint === '/notifications' && method === 'post') {
        postedPayloads.push(data);
        return { success: true };
      }
      throw new Error(`Unexpected request in long-term test: ${method} ${endpoint}`);
    };

    const wickMsg = formatLongTermLayoutMessage({
      symbol: 'ETH',
      label: 'ETH',
      farSchellingPoint: 1017,
      condition1: {
        previousNode: { date: '2026-04-01', otcIndex: 600 },
        latestNode: { date: '2026-05-01', otcIndex: 720 },
      },
      condition2: {
        spotTouched: false,
        wickTouched: true,
        recentLow: 1005,
      },
    });
    assert.ok(wickMsg.includes('近期日线插针最低'));
    assert.ok(wickMsg.includes('1005'));

    const sentBeforeLt = sentMessages.length;
    const firstLtCount = await checkUserLongTermValueAlerts(9, '2026-08-19');
    assert.strictEqual(firstLtCount, 1);
    assert.strictEqual(sentMessages.length, sentBeforeLt + 1);
    assert.ok(sentMessages[sentMessages.length - 1].includes('远期价值左侧布局信号'));
    assert.strictEqual(postedPayloads.length, 1);
    assert.strictEqual(postedPayloads[0].category, 'long_term');
    assert.strictEqual(postedPayloads[0].externalId, 'long_term_layout:BTC:45600:2026-06-02');

    // 同一锚点再次轮询不再重复发送
    const secondLtCount = await checkUserLongTermValueAlerts(9, '2026-08-20');
    assert.strictEqual(secondLtCount, 0);
    assert.strictEqual(sentMessages.length, sentBeforeLt + 1);

    const { checkReversalAlerts } = scheduler.__testUtils;
    const anchor = { date: '2026-08-20', previousOtc: 973, otc: 1069, change: 9.87 };
    const item = { symbol: 'BTC', anchor, transitions: [], risks: [] };
    const poll = () => checkReversalAlerts(9, { items: [item] }, '2026-08-20');
    assert.strictEqual(await poll(), 0);
    item.transitions.push({ date: anchor.date, anchor: anchor.date, label: '发现改善', explosion: 48 });
    telegramMode = 'fail';
    await assert.rejects(poll());
    const retryId = postedPayloads.at(-1).externalId;
    telegramMode = 'ok';
    assert.strictEqual(await poll(), 1);
    assert.strictEqual(postedPayloads.at(-1).externalId, retryId);
    assert.strictEqual(await poll(), 0);
    item.transitions.push({ date: anchor.date, anchor: anchor.date, label: '量价确认', volume: { ratio7: 1.87, close: 105.47 } });
    assert.strictEqual(await poll(), 1);
    assert.match(sentMessages.at(-1), /1.87×/);
    item.risks.push({ date: anchor.date, anchor: anchor.date, label: '撤离增强' });
    assert.strictEqual(await poll(), 1);
    assert.strictEqual(await poll(), 0);
    assert.strictEqual(await checkReversalAlerts(10, { items: [item] }, '2026-08-20'), 0);
    assert.strictEqual(await checkReversalAlerts(10, { items: [item] }, '2026-08-21'), 0);
    assert.strictEqual(sentMessages.length, sentBeforeLt + 4);
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
    UserAuth.getUserCredentials = originalGetUserCredentials;
    UserAuth.makeUserAuthenticatedRequest = originalRequest;
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
