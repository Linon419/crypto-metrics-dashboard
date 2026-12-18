// lightweight-charts 为 ESM 包，CRA 的 Jest 不转换 node_modules，仅能以 mock 载入
jest.mock('lightweight-charts', () => ({
  ColorType: { Solid: 'solid' },
  CrosshairMode: { Normal: 0 },
  createChart: jest.fn(),
}));

import {
  buildTradingViewCycleModel,
  formatChartAxisTime,
  formatChartTickMark,
  formatVolume,
  mergeKlinesByOpenTime,
  resolveIsYahooFinanceSource,
  shouldUseYahooFinanceKlines,
  syncTimeRange,
} from './otcCycleChartModel';

describe('resolveIsYahooFinanceSource', () => {
  test('falls back to the static symbol set before klines arrive', () => {
    expect(shouldUseYahooFinanceKlines('TSLA')).toBe(true);
    expect(resolveIsYahooFinanceSource('TSLA', [])).toBe(true);
    expect(resolveIsYahooFinanceSource('BTC', [])).toBe(false);
    expect(resolveIsYahooFinanceSource('TSLA', null)).toBe(true);
  });

  test('trusts the market reported by loaded klines over the static set', () => {
    // 管理员手动把美股映射切到 Binance 后，静态表仍认为 TSLA 是 Yahoo，
    // 必须以数据实际来源为准，否则图表会继续 15 分钟轮询而不开 WebSocket
    const binanceRows = [{ market: 'binance_usdm_perpetual', close: 1 }];
    expect(resolveIsYahooFinanceSource('TSLA', binanceRows)).toBe(false);

    const yahooRows = [{ market: 'yahoo_finance', close: 1 }];
    expect(resolveIsYahooFinanceSource('BTC', yahooRows)).toBe(true);
  });

  test('skips rows without market info when probing', () => {
    const rows = [{ close: 1 }, { market: 'binance_usdm_perpetual', close: 2 }];
    expect(resolveIsYahooFinanceSource('TSLA', rows)).toBe(false);
  });

  test('uses the latest market when Yahoo history is followed by Binance rows', () => {
    const rows = [
      { market: 'yahoo_finance', close: 1 },
      { market: 'binance_usdm_perpetual', close: 2 },
    ];
    expect(resolveIsYahooFinanceSource('TSLA', rows)).toBe(false);
  });
});

describe('formatChartTickMark', () => {
  // 用本地 Date 计算期望值，使断言与运行时区无关：
  // 核心要求是刻度与十字线（formatChartAxisTime）同一时区
  const unixTime = Math.floor(Date.UTC(2026, 6, 26, 2, 30) / 1000);
  const local = new Date(unixTime * 1000);

  test('formats intraday ticks in the browser local timezone', () => {
    const expected = `${String(local.getHours()).padStart(2, '0')}:30`;
    expect(formatChartTickMark(unixTime, 3)).toBe(expected);
    // 与十字线悬浮时间同时区：悬浮串应以刻度的 HH:mm 结尾
    expect(formatChartAxisTime(unixTime).endsWith(expected)).toBe(true);
  });

  test('formats year/month/day ticks from the local calendar', () => {
    expect(formatChartTickMark(unixTime, 0)).toBe(String(local.getFullYear()));
    expect(formatChartTickMark(unixTime, 1)).toBe(`${local.getMonth() + 1}月`);
    expect(formatChartTickMark(unixTime, 2)).toBe(String(local.getDate()));
  });

  test('returns empty string for invalid input', () => {
    expect(formatChartTickMark(null, 3)).toBe('');
    expect(formatChartTickMark({ }, 3)).toBe('');
  });
});

describe('syncTimeRange', () => {
  const makeChart = (logicalRange, setVisibleRange = jest.fn()) => ({
    timeScale: () => ({
      getVisibleLogicalRange: () => logicalRange,
      setVisibleRange,
    }),
  });

  test('skips empty target charts while synchronizing a visible time range', () => {
    const readySetVisibleRange = jest.fn();
    const emptySetVisibleRange = jest.fn();
    const syncingRef = { current: false };
    const onRangeChange = jest.fn();
    const synchronize = syncTimeRange([
      makeChart({ from: 0, to: 2 }, readySetVisibleRange),
      makeChart(null, emptySetVisibleRange),
    ], syncingRef, onRangeChange);
    const range = { from: 100, to: 200 };

    synchronize(range);

    expect(readySetVisibleRange).toHaveBeenCalledWith(range);
    expect(emptySetVisibleRange).not.toHaveBeenCalled();
    expect(onRangeChange).toHaveBeenCalledWith(range);
    expect(syncingRef.current).toBe(false);
  });

  test('ignores ranges with null boundaries', () => {
    const setVisibleRange = jest.fn();
    const onRangeChange = jest.fn();
    const synchronize = syncTimeRange(
      [makeChart({ from: 0, to: 2 }, setVisibleRange)],
      { current: false },
      onRangeChange,
    );

    synchronize({ from: null, to: 200 });

    expect(setVisibleRange).not.toHaveBeenCalled();
    expect(onRangeChange).not.toHaveBeenCalled();
  });

  test('releases the synchronization guard when a chart update throws', () => {
    const syncingRef = { current: false };
    const synchronize = syncTimeRange([
      makeChart({ from: 0, to: 2 }, () => { throw new Error('chart update failed'); }),
    ], syncingRef);

    expect(() => synchronize({ from: 100, to: 200 })).toThrow('chart update failed');
    expect(syncingRef.current).toBe(false);
  });
});

describe('mergeKlinesByOpenTime', () => {
  const kline = (openTime, close) => ({ openTime, open: 1, high: 2, low: 0, close });

  test('sorts by open time and lets incoming klines replace existing ones', () => {
    const current = [
      kline('2026-01-02T00:00:00.000Z', 2),
      kline('2026-01-01T00:00:00.000Z', 1),
    ];
    const merged = mergeKlinesByOpenTime(current, [
      kline('2026-01-02T00:00:00.000Z', 20),
      kline('2026-01-03T00:00:00.000Z', 3),
    ]);

    expect(merged.map(item => item.close)).toEqual([1, 20, 3]);
    expect(current.map(item => item.close)).toEqual([2, 1]);
  });

  test('orders mixed timestamp formats by actual time', () => {
    const merged = mergeKlinesByOpenTime(
      [kline('2026-01-01T08:00:00.000+08:00', 1)],
      [kline('2025-12-31T23:30:00.000Z', 0)],
    );

    expect(merged.map(item => item.close)).toEqual([0, 1]);
  });
});

describe('buildTradingViewCycleModel metric alignment', () => {
  const hourlyKlines = Array.from({ length: 5 }, (_, index) => ({
    openTime: new Date(Date.UTC(2026, 2, 1, index)).toISOString(),
    open: 100 + index,
    high: 110 + index,
    low: 90 + index,
    close: 105 + index,
  }));
  const rowTime = index => Math.floor(Date.UTC(2026, 2, 1, index) / 1000);
  const metricAt = timestamp => ({ date: '2026-03-01', timestamp, otc_index: 1000, explosion_index: 200 });

  test('aligns each metric to the nearest candle, clamping outside the range', () => {
    const model = buildTradingViewCycleModel({
      klines: hourlyKlines,
      metrics: [
        metricAt('2026-02-28T20:00:00.000Z'),
        metricAt('2026-03-01T01:20:00.000Z'),
        metricAt('2026-03-01T02:40:00.000Z'),
        metricAt('2026-03-01T09:00:00.000Z'),
      ],
    });

    expect(model.metricEvents.map(event => event.alignedTime)).toEqual([
      rowTime(0),
      rowTime(1),
      rowTime(3),
      rowTime(4),
    ]);
  });

  test('prefers the earlier candle when a metric sits exactly between two candles', () => {
    const model = buildTradingViewCycleModel({
      klines: hourlyKlines,
      metrics: [metricAt('2026-03-01T02:30:00.000Z')],
    });

    expect(model.metricEvents[0].alignedTime).toBe(rowTime(2));
  });
});

describe('buildTradingViewCycleModel EMA', () => {
  const makeKlines = (count) => Array.from({ length: count }, (_, index) => {
    const close = 100 + index + (index % 7) * 1.5;
    return {
      openTime: new Date(Date.UTC(2026, 0, 1) + index * 86400000).toISOString(),
      open: close - 1,
      high: close + 2,
      low: close - 2,
      close,
    };
  });

  // 参考实现：前 period 根收盘价的简单平均作为起点，之后按 k = 2/(period+1) 递推
  const referenceEma = (closes, period) => {
    const k = 2 / (period + 1);
    let value = closes.slice(0, period).reduce((sum, close) => sum + close, 0) / period;
    const values = [value];
    for (let index = period; index < closes.length; index += 1) {
      value = closes[index] * k + value * (1 - k);
      values.push(value);
    }
    return values;
  };

  test('computes EMA100 and EMA200 on close prices', () => {
    const klines = makeKlines(260);
    const closes = klines.map(kline => kline.close);
    const model = buildTradingViewCycleModel({ klines, metrics: [] });

    expect(model.ema100).toHaveLength(260 - 99);
    expect(model.ema200).toHaveLength(260 - 199);
    // 第一个点落在第 period 根 K 线上
    expect(model.ema100[0].time).toBe(model.rows[99].time);
    expect(model.ema200[0].time).toBe(model.rows[199].time);

    const expected100 = referenceEma(closes, 100);
    const expected200 = referenceEma(closes, 200);
    model.ema100.forEach((point, index) => expect(point.value).toBeCloseTo(expected100[index], 8));
    model.ema200.forEach((point, index) => expect(point.value).toBeCloseTo(expected200[index], 8));
  });

  test('returns no EMA points when there are fewer bars than the period', () => {
    const model = buildTradingViewCycleModel({ klines: makeKlines(150), metrics: [] });

    expect(model.ema100).toHaveLength(51);
    expect(model.ema200).toEqual([]);
  });
});

describe('formatVolume', () => {
  test('compacts large volumes into K/M/B units', () => {
    expect(formatVolume(0)).toBe('0');
    expect(formatVolume(12.345)).toBe('12.35');
    expect(formatVolume(15320)).toBe('15.32K');
    expect(formatVolume(2_500_000)).toBe('2.50M');
    expect(formatVolume(7_100_000_000)).toBe('7.10B');
    expect(formatVolume(null)).toBe('--');
  });
});

describe('buildTradingViewCycleModel period quality', () => {
  const makeDailyKlines = count => Array.from({ length: count }, (_, index) => ({
    openTime: new Date(Date.UTC(2026, 4, 1) + index * 86400000).toISOString(),
    open: 100,
    high: 110,
    low: 90,
    close: 105,
  }));
  const metricOn = (index, phase, day, quality) => ({
    date: new Date(Date.UTC(2026, 4, 1) + index * 86400000).toISOString().slice(0, 10),
    otc_index: 1000,
    explosion_index: 100,
    entry_exit_type: phase,
    entry_exit_day: day,
    period_quality: quality,
  });

  test('splits phase bands by as-of quality and carries quality across missing metrics', () => {
    const model = buildTradingViewCycleModel({
      klines: makeDailyKlines(8),
      metrics: [
        metricOn(0, 'entry', 1, '进场期 (待观察)'),
        metricOn(2, 'entry', 3, '高质量进场'),
        metricOn(5, 'entry', 6, '低质量进场'),
        metricOn(7, 'exit', 1, '高质量退场'),
      ],
    });
    const t = index => model.rows[index].time;

    expect(model.phaseRanges).toEqual([
      { phase: 'entry', quality: 'pending', startTime: t(0), endTime: t(1) },
      { phase: 'entry', quality: 'high', startTime: t(2), endTime: t(4) },
      { phase: 'entry', quality: 'low', startTime: t(5), endTime: t(6) },
      { phase: 'exit', quality: 'high', startTime: t(7), endTime: t(7) },
    ]);
  });

  test('normalizes legacy labels and treats mismatched or neutral labels as pending', () => {
    const model = buildTradingViewCycleModel({
      klines: makeDailyKlines(4),
      metrics: [
        metricOn(0, 'exit', 1, '观察型退场'),
        metricOn(1, 'exit', 2, '计算出错'),
        metricOn(2, 'entry', 1, '高质量退场'),
        metricOn(3, 'neutral', 0, '观望'),
      ],
    });
    const t = index => model.rows[index].time;

    expect(model.phaseRanges).toEqual([
      { phase: 'exit', quality: 'low', startTime: t(0), endTime: t(0) },
      { phase: 'exit', quality: 'pending', startTime: t(1), endTime: t(1) },
      { phase: 'entry', quality: 'pending', startTime: t(2), endTime: t(3) },
    ]);
  });

  test('does not carry the previous period quality into a new same-phase period without quality', () => {
    const model = buildTradingViewCycleModel({
      klines: makeDailyKlines(3),
      metrics: [
        metricOn(0, 'entry', 1, '高质量进场'),
        { ...metricOn(2, 'entry', 1, null) },
      ],
    });
    const t = index => model.rows[index].time;

    expect(model.phaseRanges).toEqual([
      { phase: 'entry', quality: 'high', startTime: t(0), endTime: t(1) },
      { phase: 'entry', startTime: t(2), endTime: t(2) },
    ]);
  });

  test('labels in-period quality changes on the period track without dropping the day label', () => {
    const model = buildTradingViewCycleModel({
      klines: makeDailyKlines(8),
      metrics: [
        metricOn(0, 'entry', 1, '高质量进场'),
        metricOn(1, 'entry', 2, '高质量进场'),
        metricOn(2, 'entry', 3, '低质量进场'),
        metricOn(3, 'entry', 4, '高质量进场'),
        metricOn(4, 'exit', 1, '退场期 (待观察)'),
        metricOn(5, 'exit', 2, '高质量退场'),
        metricOn(6, 'exit', 3, '退场期 (待观察)'),
        metricOn(7, 'entry', 1, '低质量进场'),
      ],
    });

    expect(model.annotationTracks.period.map(label => label.text)).toEqual([
      '进1', '进2', '进3→低质量', '进4→高质量', '退1', '退2→高质量', '退3', '进1',
    ]);
  });

  test('keeps the quality change label when a later intrabar metric lands on the same candle', () => {
    const model = buildTradingViewCycleModel({
      klines: makeDailyKlines(3),
      metrics: [
        metricOn(0, 'entry', 1, '进场期 (待观察)'),
        { ...metricOn(1, 'entry', 2, '高质量进场'), timestamp: '2026-05-02T02:00:00.000Z' },
        { ...metricOn(1, 'entry', 2, '高质量进场'), timestamp: '2026-05-02T05:00:00.000Z' },
      ],
    });

    expect(model.annotationTracks.period.map(label => label.text)).toEqual(['进1', '进2→高质量']);
  });
});
