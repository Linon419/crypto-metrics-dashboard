const assert = require('node:assert/strict');
const express = require('express');

process.env.DB_STORAGE = ':memory:';
const db = require('../models');
const router = require('../routes/data');
const { parseYahooChartResult, serializeCoinKline } = require('../utils/coinKlines');

async function run() {
  await db.sequelize.sync();
  const coin = await db.Coin.create({ symbol: 'ANTHROPIC', name: 'Fixture' });
  const metric = (day, otc, explosion, hour = 16) => ({
    coin_id: coin.id, date: `2025-11-${day}`, entry_exit_type: 'exit', entry_exit_day: day - 20,
    otc_index: otc, explosion_index: explosion, time_precision: 'minute',
    timestamp: new Date(Date.UTC(2025, 10, day, hour, 36)),
  });
  await db.DailyMetric.bulkCreate([
    metric(23, 621, -1), metric(24, 597, 9), metric(27, 617, -22),
    metric(28, 400, -10, 12), metric(28, 678, 46), metric(29, 738, 65),
    metric(30, 701, -2),
  ]);
  function bar(day, hour, close, volume = 10) {
    const time = Date.UTC(2025, 10, day, hour || 0);
    return {
      coin_id: coin.id, coin_symbol: coin.symbol, trading_symbol: 'ANTHROPICUSDT',
      interval: hour == null ? '1d' : '1h', open_time: new Date(time),
      close_time: new Date(time + (hour == null ? 86400000 : 3600000) - 1),
      open_price: 80, high_price: close + 1, low_price: 78, close_price: close, volume,
    };
  }
  await db.CoinKline.bulkCreate([
    bar(24, 15, 88.26), bar(28, 15, 89.86), bar(28, 16, 999),
    { ...bar(28, 15, 555), market: 'binance_spot' },
    ...Array.from({ length: 30 }, (_, i) => bar(i - 3, null, 80)),
    bar(27, null, 81, 11), bar(28, null, 105, 20),
  ]);
  const app = express();
  app.use('/data', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const get = date => fetch(`http://127.0.0.1:${server.address().port}/data/reversals?date=${date}`);
  try {
    const response = await get('2025-11-28');
    assert.equal(response.status, 200);
    const { items: [item] } = await response.json();
    assert.equal(item.state, '发现改善');
    assert.equal(item.nodes.length, 2);
    const node = item.nodes.at(-1);
    assert.equal(node.change.toFixed(2), '13.57');
    assert.equal(node.priceChange.toFixed(2), '1.81');
    assert.equal(node.price, 89.86);
    assert.equal(node.volume.ratio7, 1.1);
    assert.equal(node.volume.ratio30, 1.1);
    assert.equal((await get('2025-02-30')).status, 400);
    const snapshot = async date => (await (await get(date)).json()).items[0];
    const confirmed = await snapshot('2025-11-29');
    assert.equal(confirmed.state, '量价确认');
    assert.equal(confirmed.volume.label, '放量上涨');
    assert.equal(confirmed.volume.break30, true);
    const updateBar = (hour, values) => db.CoinKline.update({ volume: hour === null ? 20 : 10, ...values }, {
      where: { open_time: bar(28, hour, 80).open_time }, silent: true,
    });
    const capturedEarly = new Date('2025-11-28T15:30:00Z');
    await updateBar(15, { updatedAt: capturedEarly });
    await updateBar(null, { updatedAt: capturedEarly });
    const partial = await snapshot('2025-11-29');
    const staleDay = await db.CoinKline.findOne({ where: { coin_id: coin.id, interval: '1d',
      open_time: bar(28, null, 80).open_time }, raw: true });
    assert.equal(serializeCoinKline(staleDay).updatedAt, capturedEarly.toISOString());
    assert.equal(partial.anchor.price, null);
    assert.equal(partial.volume, null);
    assert.equal(partial.state, '动能增强');
    assert.ok(!partial.events.some(e => e.layer === 'volume'));
    await updateBar(15, { updatedAt: new Date() });
    await updateBar(null, { updatedAt: new Date(), volume: 10.1 });
    const longOnly = await snapshot('2025-11-29');
    assert.equal(longOnly.volume.break7, false);
    assert.equal(longOnly.volume.break30, true);
    assert.ok(longOnly.events.some(e => e.label === '突破30日'));
    assert.equal(longOnly.state, '动能增强');
    await updateBar(null, { volume: 20 });
    const failed = await snapshot('2025-11-30');
    assert.equal(failed.state, '改善失效');
    assert.deepEqual(failed.transitions.map(e => e.label), ['发现改善', '量价确认', '改善失效']);
    await db.DailyMetric.create({ ...metric(30, 800, 204, 17), entry_exit_type: 'entry', entry_exit_day: 1 });
    assert.equal((await snapshot('2025-11-30')).state, '正式进场');
    await db.DailyMetric.create({ ...metric(30, 800, 204, 18), entry_exit_day: 1 });
    assert.deepEqual((await snapshot('2025-11-30')).nodes, []);
    await db.DailyMetric.update({ entry_exit_type: 'entry' }, { where: { date: '2025-11-24' } });
    const cross = await snapshot('2025-11-28');
    assert.equal(cross.nodes.length, 1);
    assert.equal(cross.anchor.previousDate, '2025-11-24');
    assert.equal(cross.anchor.priceChange.toFixed(2), '1.81');
    assert.equal(cross.anchor.change.toFixed(2), '13.57');
    assert.equal((await snapshot('2025-11-30')).volume, null);
    await db.DailyMetric.create({ ...metric(24, 99, -3), timestamp: metric(30, 1, 1, 20).timestamp });
    assert.deepEqual(await snapshot('2025-11-28'), cross);
    await db.CoinKline.destroy({ where: { open_time: bar(26, null, 80).open_time } });
    const gap = await snapshot('2025-11-29');
    assert.equal(gap.state, '动能增强');
    assert.equal(gap.volume.ratio7, null);
    assert.equal(gap.volume.ratio30, null);
    assert.equal(gap.volume.break7, false);
    assert.equal(gap.anchor.volume.ratio7, null);
    await db.DailyMetric.update({ time_precision: 'day' }, { where: { date: '2025-11-28' } });
    const imprecise = await snapshot('2025-11-28');
    assert.equal(imprecise.nodes.at(-1).price, null);
    assert.equal(imprecise.nodes.at(-1).volume, null);
    assert.equal(imprecise.state, '发现改善');

    const btc = await db.Coin.create({ symbol: 'BTC', name: 'Gap fixture' });
    const btcRows = [[10, 980, -8], [11, 973, 20], [12, 900, -1], [13, 1069, 48],
      [14, 1027, 27], [15, 907, -16], [16, 801, -79], [25, 1100, 50], [26, 900, -7],
      [27, 950, 20], [28, 850, -7], [29, 1030, 50], [30, 900, null]];
    await db.DailyMetric.bulkCreate(btcRows.map(([day, otc, explosion]) => ({
      ...metric(day, otc, explosion, 22), coin_id: btc.id, entry_exit_day: day,
    })));
    const risk = await snapshot('2025-11-16');
    assert.equal(risk.state, '改善失效');
    assert.deepEqual(risk.risks.map(r => r.label), ['跌破前一转正节点', '场外连续三期下降', '撤离增强']);
    assert.equal(risk.risks[0].date, '2025-11-15');
    assert.equal(risk.risks[0].threshold, 973);
    assert.deepEqual((await snapshot('2025-11-25')).nodes, []);
    assert.equal((await snapshot('2025-11-27')).nodes[0].label, '基准');
    assert.equal((await snapshot('2025-11-29')).state, '发现改善');
    assert.equal((await snapshot('2025-11-30')).state, null);

    await db.DailyMetric.bulkCreate([[16, 800, 8], [17, 780, -1], [18, 720, -2], [19, 650, -3]]
      .map(([day, otc, explosion]) => ({ ...metric(day, otc, explosion, 23), coin_id: btc.id })));
    const afterTurn = await snapshot('2025-11-19');
    assert.equal(afterTurn.nodes.at(-1).label, '劣化');
    assert.deepEqual(afterTurn.risks.map(r => r.label), ['跌破前一转正节点']);

    const us = await db.Coin.create({ symbol: 'NASDAQ', name: 'US fixture' });
    await db.CoinKline.bulkCreate([12, 13, 14, 17, 18, 19, 20, 21, 24].map(day => {
      const open = Date.UTC(2025, 10, day, 14, 30);
      return { ...bar(day, null, 80, day === 24 ? 20 : 10), coin_id: us.id, coin_symbol: us.symbol,
        market: 'yahoo_finance', trading_symbol: '^IXIC', open_time: new Date(open), close_time: new Date(open + 86400000 - 1) };
    }));
    const usSnapshot = async hour => {
      await db.DailyMetric.create({ ...metric(24, 621, -2, hour), coin_id: us.id });
      return snapshot('2025-11-24');
    };
    await db.DailyMetric.destroy({ where: { date: '2025-11-24', coin_id: coin.id } });
    assert.equal((await usSnapshot(20)).volume.ratio7, 1);
    assert.equal((await usSnapshot(21)).volume.ratio7, 2);
    await db.CoinKline.update({ volume: 20, updatedAt: new Date('2025-11-24T20:55:00Z') }, {
      where: { coin_id: us.id, open_time: new Date('2025-11-24T14:30:00Z') }, silent: true,
    });
    assert.equal((await usSnapshot(22)).volume, null);
    await db.DailyMetric.destroy({ where: { coin_id: btc.id, date: ['2025-11-25', '2025-11-28'] } });
    // Missing source hours must survive a later upsert as unusable volume,
    // without losing the price candle or changing its UTC chart boundary.
    for (const [day, hours, expected] of [[25, [14, 15], 20], [25, [12, 13, 14, 15], 20],
      [25, [14, 14, 15], 0], [25, [12, 13, 15], 0], [25, [14], 0], [25, [15], 0],
      [25, [16, 17, 19], 0], [25, [20], 10], [28, [16, 17], 20]]) {
      const prices = hours.map(() => 81);
      const [bucket] = parseYahooChartResult({
        timestamp: hours.map(hour => Date.UTC(2025, 10, day, hour, hour < 14 ? 0 : 30) / 1000),
        indicators: { quote: [{ open: prices, high: prices, low: prices, close: prices, volume: hours.map(() => 10) }] },
      }, { coinId: us.id, coinSymbol: us.symbol, tradingSymbol: '^IXIC', interval: '4h' });
      const serialized = serializeCoinKline({ ...bucket, updatedAt: new Date(Date.UTC(2025, 10, day, 21, 31)) });
      assert.equal(serialized.close, 81);
      assert.equal(serialized.volume, expected, `day ${day}, hours ${hours}`);
    }
    for (const seconds of [0, 1]) {
      const quote = Date.UTC(2025, 10, 25, 15, 45, seconds) / 1000;
      const [staleBucket] = parseYahooChartResult({
        meta: { symbol: 'AAPL', regularMarketTime: seconds ? undefined : quote },
        timestamp: [Date.UTC(2025, 10, 25, 14, 30) / 1000, quote],
        indicators: { quote: [{ open: [80, 81], high: [81, 82], low: [79, 80], close: [81, 82], volume: [10, 3] }] },
      }, { interval: '4h' });
      assert.equal(serializeCoinKline({ ...staleBucket, updatedAt: new Date('2025-11-25T16:31:00Z') }).volume, 0);
    }
    for (const [day, hour] of [[25, 21], [28, 18]]) {
      const close = Date.UTC(2025, 10, day, hour);
      const usDay = serializeCoinKline({ ...bar(day, null, 81), market: 'yahoo_finance', trading_symbol: '^IXIC',
        open_time: new Date(Date.UTC(2025, 10, day, 14, 30)), updatedAt: new Date(close) });
      assert.equal(usDay.volumeCloseTime, new Date(close).toISOString());
      assert.equal(usDay.previousSessionCloseTime, new Date(Date.UTC(2025, 10, day === 28 ? 26 : 24, 21)).toISOString());
      // Yahoo groups :30 hourly opens into UTC buckets; the final hour can
      // extend past the nominal edge or be truncated by the session close.
      for (const [bucket, volumeEnd] of [[12, 16.5], [16, Math.min(20.5, hour)], [20, hour === 21 ? 21 : null]]) {
        const open = Date.UTC(2025, 10, day, bucket);
        const nominal = new Date(open + 4 * 3600000 - 1);
        const fourHour = serializeCoinKline({ ...bar(day, bucket, 81), interval: '4h', market: 'yahoo_finance',
          trading_symbol: '^IXIC', close_time: nominal });
        assert.equal(fourHour.closeTime, nominal.toISOString());
        assert.equal(fourHour.previousSessionCloseTime ?? null, bucket === 12 ? usDay.previousSessionCloseTime : null);
        assert.equal(fourHour.volumeCloseTime, volumeEnd == null ? null
          : new Date(Date.UTC(2025, 10, day) + volumeEnd * 3600000).toISOString());
      }
      const record = (d, at, explosion) => ({ ...metric(d, 691, explosion), coin_id: us.id, timestamp: new Date(at) });
      await db.DailyMetric.create(record(day - 1, close - 86400000, -2));
      await db.CoinKline.bulkCreate([0, 1].map(offset => {
        const open = close - (offset + 0.5) * 3600000;
        return { ...bar(day, hour, offset ? 81 : 92), coin_id: us.id, coin_symbol: us.symbol,
          market: 'yahoo_finance', trading_symbol: '^IXIC', open_time: new Date(open),
          close_time: new Date(open + 3600000 - 1), updatedAt: new Date(close + 60000) };
      }));
      for (const [offset, expected] of [[-5, 81], [5, 92]]) {
        const row = record(day, close + offset * 60000, 6);
        await db.DailyMetric.create(row);
        assert.equal((await snapshot(row.date)).nodes.at(-1).price, expected);
      }
      const lastBar = { coin_id: us.id, interval: '1h', open_time: new Date(close - 1800000) };
      const sessionDate = new Date(close).toISOString().slice(0, 10);
      const [updated] = await db.CoinKline.update({ volume: 9, updatedAt: new Date(close - 60000) }, {
        where: lastBar, silent: true,
      });
      assert.equal(updated, 1);
      assert.equal((await snapshot(sessionDate)).nodes.at(-1).price, null, `${sessionDate}: stale final bar`);
      await db.CoinKline.destroy({ where: lastBar });
      assert.equal((await snapshot(sessionDate)).nodes.at(-1).price, null, `${sessionDate}: missing final bar`);
    }
    await db.DailyMetric.create({ ...metric(30, 1050, 50, 23), coin_id: btc.id });
    const live = await (await fetch(`http://127.0.0.1:${server.address().port}/data/reversals`)).json();
    assert.equal(live.items[0].state, null, 'expired metrics must not trigger live alerts');
    assert.equal(live.items[0].anchor, null);
  } finally {
    server.close();
  }
}

run().finally(() => db.sequelize.close()).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
