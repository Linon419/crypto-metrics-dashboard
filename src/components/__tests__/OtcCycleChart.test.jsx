import React from 'react';
import { act } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { createChart, createSeriesMarkers } from 'lightweight-charts';
import OtcCycleChart, {
  buildMetricHoverValueLabels,
  buildReviewVisibleTimeRange,
  buildSynchronizedVisibleTimeRange,
  buildTradingViewCycleModel,
  calculateDateRangeKlineLimit,
  findNearestMetricEventForTime,
  formatChartAxisTime,
} from '../OtcCycleChart';
import { fetchCoinKlines, fetchCoinMetrics, subscribeCoinKlineStream } from '../../services/api';
import { volumeAverages } from '../../utils/reversalOverlay';

process.env.TZ = 'Australia/Sydney';

const mockChartInstances = [];
const mockSeriesInstances = [];
const mockMakeSeries = () => {
  const series = {
    setData: jest.fn(),
    createPriceLine: jest.fn(),
    priceToCoordinate: jest.fn(() => 40),
  };
  mockSeriesInstances.push(series);
  return series;
};

const mockMakeChart = () => {
  const scale = {
    fitContent: jest.fn(),
    subscribeVisibleLogicalRangeChange: jest.fn(),
    unsubscribeVisibleLogicalRangeChange: jest.fn(),
    setVisibleLogicalRange: jest.fn(),
    subscribeVisibleTimeRangeChange: jest.fn(),
    unsubscribeVisibleTimeRangeChange: jest.fn(),
    setVisibleRange: jest.fn(),
    timeToCoordinate: jest.fn(() => 10),
  };
  const chart = {
    addSeries: jest.fn(() => mockMakeSeries()),
    applyOptions: jest.fn(),
    remove: jest.fn(),
    subscribeCrosshairMove: jest.fn(),
    unsubscribeCrosshairMove: jest.fn(),
    timeScale: jest.fn(() => scale),
  };
  mockChartInstances.push(chart);
  return chart;
};

jest.mock('lightweight-charts', () => {
  return {
    CandlestickSeries: 'CandlestickSeries',
    ColorType: { Solid: 'solid' },
    CrosshairMode: { Normal: 0 },
    HistogramSeries: 'HistogramSeries',
    LineSeries: 'LineSeries',
    LineStyle: { Dashed: 2, Dotted: 1 },
    createChart: jest.fn(() => globalThis.__otcMakeChart()),
    createSeriesMarkers: jest.fn(),
  };
});

jest.mock('../../services/api', () => ({
  fetchCoinKlines: jest.fn(),
  fetchCoinMetrics: jest.fn(),
  subscribeCoinKlineStream: jest.fn(),
}));

const klines = [
  { openTime: '2026-01-01T00:00:00.000Z', closeTime: '2026-01-01T23:59:59.999Z', open: 100, high: 110, low: 90, close: 105, volume: 10 },
  { openTime: '2026-01-02T00:00:00.000Z', closeTime: '2026-01-02T23:59:59.999Z', open: 105, high: 120, low: 100, close: 115, volume: 12 },
  { openTime: '2026-01-03T00:00:00.000Z', closeTime: '2026-01-03T23:59:59.999Z', open: 115, high: 118, low: 95, close: 98, volume: 14 },
];

const metrics = [
  { date: '2026-01-01', otc_index: 900, explosion_index: -10, entry_exit_type: 'entry', entry_exit_day: 1 },
  { date: '2026-01-02', otc_index: 1200, explosion_index: 220, entry_exit_type: 'entry', entry_exit_day: 2 },
  { date: '2026-01-03', otc_index: 800, explosion_index: 150, entry_exit_type: 'exit', entry_exit_day: 1 },
];

function buildRangeTestKlines(count = 130) {
  return Array.from({ length: count }, (_, index) => {
    const openTime = new Date(Date.UTC(2026, 0, 1, index * 4));
    return {
      openTime: openTime.toISOString(),
      closeTime: new Date(openTime.getTime() + 4 * 60 * 60 * 1000 - 1).toISOString(),
      open: 500 + index,
      high: 503 + index,
      low: 498 + index,
      close: 501 + index,
      volume: 10,
    };
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockChartInstances.length = 0;
  mockSeriesInstances.length = 0;
  globalThis.__otcMakeChart = mockMakeChart;
  createChart.mockImplementation(() => globalThis.__otcMakeChart());
});

test('renders BTC cycle chart with TradingView-style panels', async () => {
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines });
  fetchCoinMetrics.mockResolvedValue(metrics);

  render(<OtcCycleChart symbol="BTC" />);

  expect(await screen.findByText('量化 K 线')).toBeInTheDocument();
  expect(screen.getByText('1h')).toBeInTheDocument();
  expect(screen.getByText('4h')).toBeInTheDocument();
  expect(screen.getByText('日')).toBeInTheDocument();
  // 15m 已停止采集：打开该周期会触发按需补库与实时流写入，选项不再提供
  expect(screen.queryByText('15min')).not.toBeInTheDocument();
  await waitFor(() => expect(fetchCoinKlines).toHaveBeenCalledWith('BTC', expect.objectContaining({ interval: '4h' })));
  expect(screen.getByTestId('cycle-chart')).toHaveTextContent('BTC K线');
  expect(screen.getByTestId('cycle-chart')).toHaveTextContent('BOLL(20,2)');
  // EMA10 已按需求移除；EMA100/EMA200 是另外加的长期均线，不能被这条断言误伤
  expect(screen.getByTestId('cycle-chart')).not.toHaveTextContent(/EMA10(?!\d)/);
  expect(screen.getByTestId('cycle-chart')).toHaveTextContent('场外指数');
  expect(screen.getByTestId('cycle-chart')).toHaveTextContent('爆破指数');
  expect(screen.getByText('场外指数 / 1000')).toBeInTheDocument();
  expect(screen.getByText('爆破指数 / 200 / 0')).toBeInTheDocument();
  await waitFor(() => expect(createChart).toHaveBeenCalledTimes(3));
  expect(createChart.mock.calls.map(([, options]) => options.rightPriceScale.minimumWidth)).toEqual([72, 72, 72]);
  await waitFor(() => expect(screen.getByText('场外900')).toBeInTheDocument());
  expect(screen.getByText('▲200/转正')).toBeInTheDocument();
  expect(screen.getByText('进1')).toBeInTheDocument();
});

test('preserves sub-dollar price precision when a low-priced symbol opens', async () => {
  const dogeKlines = klines.map((kline, index) => ({
    ...kline,
    open: [0.08124, 0.08472, 0.08691][index],
    high: [0.08315, 0.08726, 0.08804][index],
    low: [0.07982, 0.08391, 0.08542][index],
    close: [0.08273, 0.08635, 0.08723][index],
  }));
  fetchCoinKlines.mockResolvedValue({ symbol: 'DOGE', interval: '4h', klines: dogeKlines });
  fetchCoinMetrics.mockResolvedValue(metrics);

  render(<OtcCycleChart symbol="DOGE" />);

  expect(await screen.findByText('Close 0.08723')).toBeInTheDocument();
  await waitFor(() => expect(createChart).toHaveBeenCalledTimes(3));

  const expectedPriceFormat = {
    type: 'price',
    precision: 5,
    minMove: 0.00001,
  };
  expect(mockChartInstances[0].addSeries.mock.calls
    .filter(([seriesType]) => seriesType !== 'HistogramSeries')
    .slice(0, 4)
    .map(([, options]) => options.priceFormat)).toEqual([
    expectedPriceFormat,
    expectedPriceFormat,
    expectedPriceFormat,
    expectedPriceFormat,
  ]);
});

test('toggles reversal layers independently and plots volume averages on the daily chart', async () => {
  const setMarkers = jest.fn();
  createSeriesMarkers.mockReturnValueOnce({ setMarkers });
  const series = buildRangeTestKlines(32).map((bar, day) => ({ ...bar,
    openTime: new Date(Date.UTC(2026, 0, day + 1)).toISOString(),
    closeTime: new Date(Date.UTC(2026, 0, day + 2) - 1).toISOString(), market: 'binance_spot', tradingSymbol: 'BTCUSDT',
    updatedAt: new Date(Date.UTC(2026, 0, day + 2)).toISOString(),
  }));
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '1d', klines: series });
  fetchCoinMetrics.mockResolvedValue([]);
  const reversal = { symbol: 'BTC', market: 'binance_spot', tradingSymbol: 'BTCUSDT', events: [
    { at: Date.parse(series[3].openTime), label: '改善', layer: 'nodes', change: 13.57 },
    { at: Date.parse(series[7].closeTime), label: '突破30日', layer: 'volume' },
  ] };
  render(<OtcCycleChart symbol="BTC" defaultInterval="1d" reversal={reversal} />);
  await screen.findByTestId('cycle-chart');
  const labels = () => setMarkers.mock.calls.at(-1)[0].map(m => m.text);
  await waitFor(() => expect(labels()).toEqual(['改善 +13.57%']));
  fireEvent.click(screen.getByLabelText('放量突破'));
  expect(labels()).toEqual(['改善 +13.57%', '突破30日']);
  fireEvent.click(screen.getByLabelText('关键节点'));
  expect(labels()).toEqual(['突破30日']);
  const price = mockChartInstances[0];
  const lines = price.addSeries.mock.calls.flatMap(([type, options], i) => type === 'LineSeries' && options.priceScaleId === 'volume'
    ? [price.addSeries.mock.results[i].value.setData.mock.calls.at(-1)[0].at(-1).value] : []);
  expect(lines).toEqual([10, 10]);
  expect(screen.getByText('量 MA7（1d）10')).toBeInTheDocument();
  expect(screen.getByText('量 MA30（1d）10')).toBeInTheDocument();
});

test.each(['replay', 'custom without reversal'])('warms short daily averages only inside the range: %s', async mode => {
  const bars = buildRangeTestKlines(38).map((bar, i) => ({ ...bar, market: 'binance_spot',
    openTime: new Date(Date.UTC(2025, 10, i + 1)).toISOString(),
    closeTime: new Date(Date.UTC(2025, 10, i + 2) - 1).toISOString(),
    updatedAt: new Date(Date.UTC(2025, 10, i + 2)).toISOString() }));
  fetchCoinKlines.mockResolvedValueOnce({ klines: bars.slice(30) }).mockResolvedValueOnce({ klines: bars.slice(0, 30) });
  fetchCoinMetrics.mockResolvedValue([]);
  render(<OtcCycleChart symbol="BTC" defaultInterval="1d" startDate="2025-12-01" endDate="2025-12-08"
    isViewingLatest={false} isLatestCustomRange={mode !== 'replay'}
    reversal={mode === 'replay' ? { cutoff: Date.parse(bars.at(-1).openTime) } : undefined} />);
  await screen.findByText('最近 8 根');
  expect(subscribeCoinKlineStream).not.toHaveBeenCalled();
  expect(fetchCoinKlines).toHaveBeenLastCalledWith('BTC', expect.objectContaining({
    interval: '1d', endTime: new Date(2025, 11, 1).getTime() - 1, limit: 30,
  }));
  expect(fetchCoinMetrics).toHaveBeenCalledWith('BTC', { startDate: '2025-12-01', endDate: '2025-12-08' });
  const price = mockChartInstances[0];
  const lines = price.addSeries.mock.calls.flatMap(([type, options], i) => type === 'LineSeries' && options.priceScaleId === 'volume'
    ? [price.addSeries.mock.results[i].value.setData.mock.calls.at(-1)[0]] : []);
  expect(lines).toHaveLength(2);
  for (const line of lines) {
    expect(line).toHaveLength(8);
    expect(line[0]).toMatchObject({ time: Date.parse(bars[30].openTime) / 1000, value: 10 });
  }
});

test('restarts both averages after stale, missing or unclosed volume samples', () => {
  const bars = buildRangeTestKlines(39).map((bar, i) => ({ ...bar, market: 'binance_spot',
    openTime: new Date(Date.UTC(2025, 0, i + 1)).toISOString(),
    closeTime: new Date(Date.UTC(2025, 0, i + 2) - 1).toISOString(),
    updatedAt: new Date(Date.UTC(2025, 0, i + 2)).toISOString(),
  }));
  const cutoff = Date.parse(bars.at(-1).openTime);
  for (const bad of [{ updatedAt: bars[6].openTime }, { updatedAt: null }, { isClosed: false }]) {
    const series = bars.map((bar, i) => i === 6 ? { ...bar, ...bad } : bar);
    expect(volumeAverages(series.slice(0, 8), '1d', cutoff)[0]).toEqual([]);
    const [short, long] = volumeAverages(series, '1d', cutoff);
    expect(short[0].time).toBe(Date.parse(bars[14].openTime) / 1000);
    expect(long[0].time).toBe(Date.parse(bars[37].openTime) / 1000);
  }
  expect(volumeAverages(bars, '1d', Date.parse(bars[7].openTime) - 1)[0]).toEqual([]);
});

test('hides the outgoing MA segments across source changes and gaps', () => {
  const bars = buildRangeTestKlines(66).map((bar, i) => ({ ...bar, updatedAt: bar.closeTime,
    market: i < 33 ? 'yahoo_finance' : 'binance_spot', tradingSymbol: i < 33 ? 'TEST' : 'TESTUSDT',
    volume: i < 33 ? 10 : 1000,
  }));
  for (const points of volumeAverages(bars, '4h', Date.parse(bars.at(-1).openTime))) {
    const next = points.findIndex(p => p.value === 1000);
    expect(points[next - 1]).toMatchObject({ value: 10, color: 'transparent' });
    expect(points[next].color).toBeUndefined();
    expect(points.at(-1).value).toBe(1000);
  }
});

test.each([1, 4])('breaks a Yahoo %ih average on an intraday gap but not overnight', hours => {
  const bars = Array.from({ length: 18 }, (_, i) => {
    const day = [3, 4, 5, 8, 9, 10][Math.floor(i / 3)];
    const open = Date.UTC(2025, 11, day, hours === 1 ? 14 : 12, hours === 1 ? 30 : 0) + (i % 3) * hours * 3600000;
    return { market: 'yahoo_finance', tradingSymbol: '^IXIC', volume: i < 10 ? 10 : 500,
      openTime: new Date(open).toISOString(), closeTime: new Date(open + hours * 3600000 - 1).toISOString(),
      updatedAt: new Date(open + hours * 3600000).toISOString() };
  });
  const average = () => volumeAverages(bars, `${hours}h`, Date.parse(bars.at(-1).openTime))[0];
  expect(average()).toHaveLength(11);
  bars.splice(10, 1);
  const points = average();
  expect(points).toHaveLength(3);
  expect(points.at(-1)).toMatchObject({ value: 10, color: 'transparent' });
});

test('requires the prior session close and the next regular open across a weekend', () => {
  const bars = Array.from({ length: 9 }, (_, i) => {
    const open = Date.UTC(2025, 11, i < 7 ? 5 : 8, 14 + i % 7, 30);
    const close = new Date(open + (i === 6 ? 0.5 : 1) * 3600000).toISOString();
    return { market: 'yahoo_finance', tradingSymbol: '^IXIC', volume: 10,
      openTime: new Date(open).toISOString(), volumeCloseTime: close, updatedAt: close,
      previousSessionCloseTime: i === 7 ? '2025-12-05T21:00:00.000Z' : null };
  });
  const points = rows => volumeAverages(rows, '1h', Date.parse(bars[8].openTime))[0];
  expect(points(bars)).toHaveLength(2);
  expect(points(bars.filter((_, i) => i !== 7))).toEqual([]);
  expect(points(bars.filter((_, i) => i !== 6))).toEqual([]);
});

test('waits for the last component hour of a US 4h volume bucket', () => {
  const bars = [1, 2, 3].flatMap(day => [12, 16, 20].map(hour => {
    const open = Date.UTC(2025, 11, day, hour);
    const end = Math.min(open + 4.5 * 3600000, Date.UTC(2025, 11, day, 21));
    return { market: 'yahoo_finance', tradingSymbol: '^IXIC', volume: 10,
      openTime: new Date(open).toISOString(), closeTime: new Date(open + 4 * 3600000 - 1).toISOString(),
      volumeCloseTime: new Date(end).toISOString(), updatedAt: new Date(end).toISOString() };
  }));
  const average = cutoff => volumeAverages(bars, '4h', Date.parse(`2025-12-03T${cutoff}:00Z`))[0];
  bars[6].updatedAt = '2025-12-03T16:05:00Z';
  expect(average('16:05')).toEqual([]);
  expect(average('16:31')).toEqual([]);
  bars[6].updatedAt = '2025-12-03T16:31:00Z';
  expect(average('16:05')).toEqual([]);
  expect(average('16:31')).toHaveLength(1);
});

test('uses the US session close and requires consecutive sessions for daily averages', () => {
  const dates = [17, 18, 19, 20, 21, 24, 25, 26];
  const bars = dates.map((day, i) => ({ market: 'yahoo_finance', tradingSymbol: '^IXIC', volume: 10,
    openTime: new Date(Date.UTC(2025, 10, day, 14, 30)).toISOString(),
    closeTime: new Date(Date.UTC(2025, 10, day + 1, 14, 30) - 1).toISOString(),
    volumeCloseTime: new Date(Date.UTC(2025, 10, day, 21)).toISOString(),
    previousSessionCloseTime: new Date(Date.UTC(2025, 10, dates[i - 1] || 14, 21)).toISOString(),
    updatedAt: new Date(Date.UTC(2025, 10, day, 21, 1)).toISOString(),
  }));
  const averages = () => volumeAverages(bars, '1d', Date.parse(bars[7].openTime))[0];
  expect(averages()).toHaveLength(1);
  bars[6].updatedAt = bars[6].openTime;
  expect(averages()).toHaveLength(0);
  bars[6].updatedAt = bars[6].volumeCloseTime;
  bars[6].previousSessionCloseTime = bars[4].volumeCloseTime;
  expect(averages()).toHaveLength(0);
});

test('tracks live volume averages across rollover, hover and mouse leave without moving replay cutoff', async () => {
  const series = buildRangeTestKlines(33).map((bar, i) => ({ ...bar, market: 'binance_usdm_perpetual',
    tradingSymbol: 'BTCUSDT', updatedAt: bar.closeTime, volume: (i + 1) * 2 }));
  const reversal = { cutoff: Date.parse(series[31].openTime), events: [] };
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines: series.slice(0, 32) });
  fetchCoinMetrics.mockResolvedValue([]);
  const unsubscribe = jest.fn();
  subscribeCoinKlineStream.mockReturnValueOnce(unsubscribe);
  // A 3M preset is live even though it does not use the default 1M fetch window.
  const { rerender } = render(<OtcCycleChart symbol="BTC" reversal={reversal} isViewingLatest
    useLatestKlineWindow={false} startDate="2025-10-07" endDate="2026-01-06" />);
  await screen.findByTestId('cycle-chart');
  const legend = (short, long) => {
    expect(screen.getByText(`量 MA7（4h）${short}`)).toBeInTheDocument();
    expect(screen.getByText(`量 MA30（4h）${long}`)).toBeInTheDocument();
  };
  expect(fetchCoinKlines.mock.calls[0][1]).not.toHaveProperty('endTime');
  legend(56, 33);
  const onMessage = subscribeCoinKlineStream.mock.calls.at(-1)[1].onMessage;
  act(() => onMessage({ interval: '4h', isClosed: false, kline: series[32] }));
  legend(58, 35);
  const move = mockChartInstances[0].subscribeCrosshairMove.mock.calls[0][0];
  act(() => move({ time: Date.parse(series[30].openTime) / 1000, point: { x: 90, y: 80 } }));
  legend(54, 31);
  act(() => move({}));
  legend(58, 35);
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines: series });
  rerender(<OtcCycleChart symbol="BTC" reversal={reversal} isViewingLatest={false} />);
  await waitFor(() => legend('—', '—'));
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(subscribeCoinKlineStream).toHaveBeenCalledTimes(1);
  act(() => onMessage({ interval: '4h', isClosed: true, kline: { ...series[32], close: 999 } }));
  expect(screen.getByText('Close 533.00')).toBeInTheDocument();
});

test('draws a volume histogram overlay on the price pane with the latest volume in the legend', async () => {
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines });
  fetchCoinMetrics.mockResolvedValue([]);

  render(<OtcCycleChart symbol="BTC" />);

  await waitFor(() => expect(createChart).toHaveBeenCalledTimes(3));
  const priceChart = mockChartInstances[0];
  const volumeCallIndex = priceChart.addSeries.mock.calls
    .findIndex(([seriesType]) => seriesType === 'HistogramSeries');
  expect(volumeCallIndex).toBeGreaterThanOrEqual(0);
  expect(priceChart.addSeries.mock.calls[volumeCallIndex][1]).toEqual(expect.objectContaining({
    priceFormat: { type: 'volume' },
    priceScaleId: 'volume',
  }));
  // 成交量只叠在主图，不进场外/爆破副图
  mockChartInstances.slice(1).forEach((chart) => {
    expect(chart.addSeries.mock.calls.some(([seriesType]) => seriesType === 'HistogramSeries')).toBe(false);
  });

  const volumeSeries = priceChart.addSeries.mock.results[volumeCallIndex].value;
  await waitFor(() => expect(volumeSeries.setData).toHaveBeenCalled());
  const volumeData = volumeSeries.setData.mock.calls.at(-1)[0];
  expect(volumeData.map(bar => bar.value)).toEqual([10, 12, 14]);
  // 第三根收跌（115 → 98），柱子用红色
  expect(volumeData[0].color).toBe('rgba(34, 197, 94, 0.45)');
  expect(volumeData[2].color).toBe('rgba(239, 68, 68, 0.45)');
  expect(screen.getByText('量 14')).toBeInTheDocument();
});

test('draws EMA100 and EMA200 on the price pane with legend values', async () => {
  const longKlines = Array.from({ length: 220 }, (_, index) => {
    const openTime = new Date(Date.UTC(2026, 0, 1, index * 4));
    return {
      openTime: openTime.toISOString(),
      closeTime: new Date(openTime.getTime() + 4 * 60 * 60 * 1000 - 1).toISOString(),
      open: 100 + index,
      high: 102 + index,
      low: 99 + index,
      close: 101 + index,
      volume: 10,
    };
  });
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines: longKlines });
  fetchCoinMetrics.mockResolvedValue([]);

  render(<OtcCycleChart symbol="BTC" />);

  await screen.findByText('量化 K 线');
  await waitFor(() => expect(createChart).toHaveBeenCalledTimes(3));

  const priceChart = mockChartInstances[0];
  const priceSeriesOptions = priceChart.addSeries.mock.calls.map(([, options]) => options);
  const emaSeries = priceChart.addSeries.mock.results
    .map((result, index) => ({ series: result.value, options: priceSeriesOptions[index] }))
    .filter(({ options }) => options?.color === '#0f766e' || options?.color === '#1e3a8a');
  expect(emaSeries).toHaveLength(2);

  await waitFor(() => {
    emaSeries.forEach(({ series }) => expect(series.setData).toHaveBeenCalled());
  });
  const [ema100Data, ema200Data] = emaSeries.map(({ series }) => series.setData.mock.calls.at(-1)[0]);
  expect(ema100Data).toHaveLength(220 - 99);
  expect(ema200Data).toHaveLength(220 - 199);

  expect(screen.getByText(/EMA100/)).toBeInTheDocument();
  expect(screen.getByText(/EMA200/)).toBeInTheDocument();
});

test('does not add a symbol title to the current price axis label', async () => {
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines });
  fetchCoinMetrics.mockResolvedValue(metrics);

  render(<OtcCycleChart symbol="BTC" />);

  await screen.findByText('量化 K 线');
  await waitFor(() => expect(createChart).toHaveBeenCalledTimes(3));

  const candleSeries = mockSeriesInstances[0];
  const currentPriceLine = candleSeries.createPriceLine.mock.calls[0][0];
  expect(currentPriceLine).not.toHaveProperty('title');
});

test('formats the crosshair x-axis label with exact date and time', async () => {
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines });
  fetchCoinMetrics.mockResolvedValue(metrics);

  render(<OtcCycleChart symbol="BTC" />);

  await screen.findByText('量化 K 线');
  await waitFor(() => expect(createChart).toHaveBeenCalledTimes(3));

  const [, options] = createChart.mock.calls[2];
  expect(options.localization.timeFormatter(Math.floor(new Date('2026-01-02T04:30:00.000Z').getTime() / 1000))).toBe('2026-01-02 15:30');
  expect(formatChartAxisTime(Math.floor(new Date('2026-01-02T04:30:00.000Z').getTime() / 1000))).toBe('2026-01-02 15:30');
});

test('shows exact bottom-axis time while hovering the price kline pane', async () => {
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines });
  fetchCoinMetrics.mockResolvedValue(metrics);

  render(<OtcCycleChart symbol="BTC" />);

  await screen.findByText('量化 K 线');
  await waitFor(() => expect(createChart).toHaveBeenCalledTimes(3));

  const priceChart = mockChartInstances[0];
  const handlePriceCrosshair = priceChart.subscribeCrosshairMove.mock.calls[0][0];

  act(() => {
    handlePriceCrosshair({
      time: Math.floor(new Date('2026-01-02T04:30:00.000Z').getTime() / 1000),
      point: { x: 240, y: 180 },
    });
  });

  expect(await screen.findByText('2026-01-02 15:30')).toBeInTheDocument();
});

test('shows metric publish time in the browser timezone', () => {
  const localKlines = [
    { openTime: '2026-07-10T16:00:00.000Z', open: 100, high: 110, low: 90, close: 105, volume: 10 },
  ];
  const localMetrics = [
    {
      date: '2026-07-11',
      timestamp: '2026-07-10T14:04:00.000Z',
      time_precision: 'minute',
      otc_index: 818,
      explosion_index: 196,
    },
  ];

  const model = buildTradingViewCycleModel({ klines: localKlines, metrics: localMetrics });

  expect(model.metricEvents[0].displayTime).toBe('7/11 00:04');
});

test('loads 1500 older candles to the left and merges them with current candles', async () => {
  const olderKlines = [
    { openTime: '2025-12-30T00:00:00.000Z', closeTime: '2025-12-30T23:59:59.999Z', open: 90, high: 96, low: 88, close: 94, volume: 8 },
    { openTime: '2025-12-31T00:00:00.000Z', closeTime: '2025-12-31T23:59:59.999Z', open: 94, high: 102, low: 92, close: 100, volume: 9 },
    { openTime: '2026-01-01T00:00:00.000Z', closeTime: '2026-01-01T23:59:59.999Z', open: 100, high: 110, low: 90, close: 105, volume: 10 },
  ];
  const expandedMetrics = [
    { date: '2025-12-30', otc_index: 700, explosion_index: -50, entry_exit_type: 'entry', entry_exit_day: 1 },
    { date: '2025-12-31', otc_index: 820, explosion_index: -20, entry_exit_type: 'entry', entry_exit_day: 2 },
    ...metrics,
  ];
  fetchCoinKlines
    .mockResolvedValueOnce({ symbol: 'BTC', interval: '4h', klines })
    .mockResolvedValueOnce({ symbol: 'BTC', interval: '4h', klines: olderKlines });
  fetchCoinMetrics
    .mockResolvedValueOnce(metrics)
    .mockResolvedValueOnce(expandedMetrics);

  render(<OtcCycleChart symbol="BTC" />);

  expect(await screen.findByText('量化 K 线')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByText('最近 3 根')).toBeInTheDocument());

  fireEvent.click(screen.getByRole('button', { name: /向左扩展 1500 根/ }));

  await waitFor(() => expect(fetchCoinKlines).toHaveBeenCalledTimes(2));
  expect(fetchCoinKlines).toHaveBeenLastCalledWith('BTC', expect.objectContaining({
    interval: '4h',
    limit: 1500,
    endTime: new Date('2026-01-01T00:00:00.000Z').getTime() - 1,
  }));
  expect(fetchCoinKlines.mock.calls[1][1]).not.toHaveProperty('refresh');
  await waitFor(() => expect(fetchCoinMetrics).toHaveBeenCalledTimes(2));
  expect(fetchCoinMetrics).toHaveBeenLastCalledWith('BTC', {
    startDate: '2025-12-30',
    endDate: '2026-01-03',
  });
  await waitFor(() => expect(screen.getByText('最近 5 根')).toBeInTheDocument());
});

test('keeps the final left page at local midnight when its metrics fail', async () => {
  const start = new Date(2025, 0, 1).getTime();
  const bars = buildRangeTestKlines(3).map((bar, i) => ({ ...bar,
    openTime: new Date(start + i * 3600000).toISOString(),
    closeTime: new Date(start + (i + 1) * 3600000 - 1).toISOString() }));
  fetchCoinKlines.mockResolvedValueOnce({ klines: bars.slice(1) }).mockResolvedValueOnce({ klines: bars.slice(0, 1) });
  fetchCoinMetrics.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('older metrics unavailable'));
  render(<OtcCycleChart symbol="BTC" defaultInterval="1h" isViewingLatest={false}
    startDate="2025-01-01" endDate="2025-12-31" />);
  await screen.findByText('最近 2 根');
  fireEvent.click(screen.getByRole('button', { name: /向左扩展 1500 根/ }));
  await screen.findByText('older metrics unavailable');
  expect(screen.getByText('最近 3 根')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '已到最早K线' })).toBeDisabled();
});

test('releases left expansion after switching intervals while an older request is pending', async () => {
  const bars = buildRangeTestKlines(4);
  let finishOld;
  fetchCoinKlines.mockResolvedValueOnce({ klines: bars.slice(1) })
    .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockResolvedValueOnce({ klines: bars.slice(2) })
    .mockResolvedValueOnce({ klines: bars.slice(0, 2) });
  fetchCoinMetrics.mockResolvedValue([]);
  render(<OtcCycleChart symbol="BTC" />);
  await screen.findByText('最近 3 根');
  const expand = () => fireEvent.click(screen.getByRole('button', { name: /向左扩展 1500 根/ }));
  expand();
  fireEvent.click(screen.getByText('1h'));
  await screen.findByText('最近 2 根');
  await act(async () => finishOld({ klines: bars.slice(0, 1) }));
  expect(screen.getByText('最近 2 根')).toBeInTheDocument();
  expand();
  await screen.findByText('最近 4 根');
  expect(fetchCoinKlines).toHaveBeenLastCalledWith('BTC', expect.objectContaining({ interval: '1h' }));
});

test.each(['initial load', 'left expansion', 'metrics failure'])('preserves live closes arriving during %s', async phase => {
  const bars = buildRangeTestKlines(34).map(bar => ({ ...bar, updatedAt: bar.closeTime,
    market: 'binance_usdm_perpetual', tradingSymbol: 'BTCUSDT' }));
  const history = bars.slice(1, 33);
  history[31] = { ...history[31], updatedAt: history[31].openTime };
  let resolveMetrics;
  const pending = new Promise(resolve => { resolveMetrics = resolve; });
  fetchCoinKlines.mockResolvedValueOnce({ klines: history });
  if (phase === 'left expansion') {
    fetchCoinKlines.mockResolvedValueOnce({ klines: bars.slice(0, 1) });
    fetchCoinMetrics.mockResolvedValueOnce([]);
  }
  fetchCoinMetrics.mockReturnValueOnce(pending);
  render(<OtcCycleChart symbol="BTC" />);
  if (phase === 'left expansion') {
    await screen.findByText('最近 32 根');
    fireEvent.click(screen.getByRole('button', { name: /向左扩展 1500 根/ }));
  }
  await waitFor(() => expect(fetchCoinMetrics).toHaveBeenCalledTimes(phase === 'left expansion' ? 2 : 1));
  const { onMessage } = subscribeCoinKlineStream.mock.calls.at(-1)[1];
  act(() => onMessage({ interval: '4h', isClosed: true, kline: { ...bars[32], close: 876 } }));
  await act(async () => resolveMetrics(phase === 'metrics failure' ? Promise.reject(new Error('metrics unavailable')) : []));
  if (phase === 'metrics failure') expect(await screen.findByText('metrics unavailable')).toBeInTheDocument();
  expect(await screen.findByText('Close 876.00')).toBeInTheDocument();
  act(() => onMessage({ interval: '4h', isClosed: false, kline: bars[33] }));
  await screen.findByText('Close 534.00', {}, { timeout: 2000 });
  expect(screen.getByText('量 MA30（4h）10')).toBeInTheDocument();
  expect(screen.getByText(phase === 'left expansion' ? '最近 34 根' : '最近 33 根')).toBeInTheDocument();
});

test('updates the latest candle while the live kline is still open', async () => {
  let handleLiveKline;
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines });
  fetchCoinMetrics.mockResolvedValue(metrics);
  subscribeCoinKlineStream.mockImplementation((symbol, options) => {
    handleLiveKline = options.onMessage;
    return jest.fn();
  });

  render(<OtcCycleChart symbol="BTC" />);

  await screen.findByText('量化 K 线');
  await waitFor(() => expect(subscribeCoinKlineStream).toHaveBeenCalledWith('BTC', expect.objectContaining({
    interval: '4h',
    onMessage: expect.any(Function),
  })));

  act(() => {
    handleLiveKline({
      type: 'kline',
      symbol: 'BTC',
      interval: '4h',
      isClosed: false,
      kline: {
        openTime: '2026-01-03T00:00:00.000Z',
        closeTime: '2026-01-03T00:14:59.999Z',
        open: 98,
        high: 132,
        low: 96,
        close: 128.5,
        volume: 18,
      },
    });
  });

  await waitFor(() => expect(screen.getByText('Close 128.50')).toBeInTheDocument());

  act(() => {
    handleLiveKline({
      type: 'kline',
      symbol: 'BTC',
      interval: '4h',
      isClosed: true,
      kline: {
        openTime: '2026-01-03T00:00:00.000Z',
        closeTime: '2026-01-03T03:59:59.999Z',
        open: 98,
        high: 132,
        low: 96,
        close: 129.25,
        volume: 18,
      },
    });
  });

  // 第二条落在节流窗口内，最多延后 1 秒写入
  await waitFor(
    () => expect(screen.getByText('Close 129.25')).toBeInTheDocument(),
    { timeout: 2000 },
  );
});

test('keeps the same chart instances while live klines stream in', async () => {
  let handleLiveKline;
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines });
  fetchCoinMetrics.mockResolvedValue(metrics);
  subscribeCoinKlineStream.mockImplementation((symbol, options) => {
    handleLiveKline = options.onMessage;
    return jest.fn();
  });

  render(<OtcCycleChart symbol="BTC" />);

  await screen.findByText('量化 K 线');
  await waitFor(() => expect(createChart).toHaveBeenCalledTimes(3));

  const candleSeries = mockSeriesInstances[0];
  const setDataCallsBefore = candleSeries.setData.mock.calls.length;

  for (let index = 0; index < 4; index += 1) {
    // eslint-disable-next-line no-loop-func
    act(() => {
      handleLiveKline({
        type: 'kline',
        symbol: 'BTC',
        interval: '4h',
        isClosed: false,
        kline: {
          openTime: '2026-01-03T00:00:00.000Z',
          closeTime: '2026-01-03T03:59:59.999Z',
          open: 98,
          high: 132,
          low: 96,
          close: 120 + index,
          volume: 18,
        },
      });
    });
  }

  await waitFor(
    () => expect(screen.getByText('Close 123.00')).toBeInTheDocument(),
    { timeout: 2000 },
  );
  // 图表实例不重建，只通过 setData 推数据
  expect(createChart).toHaveBeenCalledTimes(3);
  expect(mockChartInstances.every(chart => chart.remove.mock.calls.length === 0)).toBe(true);
  expect(candleSeries.setData.mock.calls.length).toBeGreaterThan(setDataCallsBefore);
});

test('batches rapid live kline pushes instead of redrawing on every message', async () => {
  let handleLiveKline;
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines });
  fetchCoinMetrics.mockResolvedValue(metrics);
  subscribeCoinKlineStream.mockImplementation((symbol, options) => {
    handleLiveKline = options.onMessage;
    return jest.fn();
  });

  render(<OtcCycleChart symbol="BTC" />);

  await screen.findByText('量化 K 线');
  await waitFor(() => expect(createChart).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(handleLiveKline).toEqual(expect.any(Function)));

  const candleSeries = mockSeriesInstances[0];
  const setDataCallsBefore = candleSeries.setData.mock.calls.length;

  // 币安合约 K 线约 250ms 推送一次；真实消息各自在独立任务里到达，
  // 所以每条单独 act，模拟 React 无法自动合并的场景
  for (let index = 0; index < 10; index += 1) {
    // eslint-disable-next-line no-loop-func
    act(() => {
      handleLiveKline({
        type: 'kline',
        symbol: 'BTC',
        interval: '4h',
        isClosed: false,
        kline: {
          openTime: '2026-01-03T00:00:00.000Z',
          closeTime: '2026-01-03T03:59:59.999Z',
          open: 98,
          high: 140,
          low: 96,
          close: 130 + index,
          volume: 18,
        },
      });
    });
  }

  await waitFor(
    () => expect(screen.getByText('Close 139.00')).toBeInTheDocument(),
    { timeout: 2000 },
  );
  expect(candleSeries.setData.mock.calls.length - setDataCallsBefore).toBeLessThanOrEqual(2);
});

test('keeps the newest interval result when an older request resolves last', async () => {
  let resolveInitialRequest;
  const oneHourKlines = klines.map((kline, index) => ({
    ...kline,
    close: index === klines.length - 1 ? 205 : kline.close,
  }));
  fetchCoinKlines
    .mockImplementationOnce(() => new Promise((resolve) => {
      resolveInitialRequest = resolve;
    }))
    .mockResolvedValueOnce({ symbol: 'BTC', interval: '1h', klines: oneHourKlines });
  fetchCoinMetrics.mockResolvedValue(metrics);

  render(<OtcCycleChart symbol="BTC" />);
  await waitFor(() => expect(fetchCoinKlines).toHaveBeenCalledTimes(1));

  fireEvent.click(screen.getByText('1h'));

  await waitFor(() => expect(fetchCoinKlines).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByText('Close 205.00')).toBeInTheDocument());

  await act(async () => {
    resolveInitialRequest({ symbol: 'BTC', interval: '4h', klines });
    await Promise.resolve();
  });

  expect(screen.getByText('Close 205.00')).toBeInTheDocument();
  expect(fetchCoinMetrics).toHaveBeenCalledTimes(1);
});

test('can load latest kline window while keeping metric date range', async () => {
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines });
  fetchCoinMetrics.mockResolvedValue(metrics);

  await act(async () => {
    render(
      <OtcCycleChart
        symbol="BTC"
        startDate="2026-05-07"
        endDate="2026-06-06"
        useLatestKlineWindow
      />
    );
  });

  await screen.findByText('量化 K 线');
  await waitFor(() => expect(fetchCoinKlines).toHaveBeenCalledWith('BTC', expect.objectContaining({
    interval: '4h',
    limit: 500,
  })));
  expect(fetchCoinKlines).toHaveBeenCalledWith('BTC', expect.not.objectContaining({
    startTime: expect.any(Number),
    endTime: expect.any(Number),
  }));
  expect(fetchCoinMetrics).toHaveBeenCalledWith('BTC', {
    startDate: '2026-01-01',
    endDate: '2026-06-06',
  });
  await waitFor(() => expect(screen.getByText('最近 3 根')).toBeInTheDocument());
});

test('uses paged latest request for long date ranges', async () => {
  fetchCoinKlines.mockResolvedValue({ symbol: 'BTC', interval: '4h', klines });
  fetchCoinMetrics.mockResolvedValue(metrics);

  await act(async () => {
    render(
      <OtcCycleChart
        symbol="BTC"
        startDate="2023-01-01"
        endDate="2026-06-18"
        isViewingLatest={false}
      />
    );
  });

  await screen.findByText('量化 K 线');
  // 区间按浏览器本地时区锚定，和轴刻度保持一致（原实现按 UTC 锚定，UTC+8 会丢掉起始日前 8 小时）
  await waitFor(() => expect(fetchCoinKlines).toHaveBeenCalledWith('BTC', expect.objectContaining({
    interval: '4h',
    limit: 1500,
    endTime: new Date(2026, 5, 18, 23, 59, 59, 999).getTime(),
  })));
  const [, request] = fetchCoinKlines.mock.calls[0];
  expect(request).not.toHaveProperty('startTime');
});

test('automatically loads older candles when the visible range reaches the left edge', async () => {
  const olderKlines = [
    { openTime: '2025-12-30T00:00:00.000Z', closeTime: '2025-12-30T23:59:59.999Z', open: 90, high: 96, low: 88, close: 94, volume: 8 },
    { openTime: '2025-12-31T00:00:00.000Z', closeTime: '2025-12-31T23:59:59.999Z', open: 94, high: 102, low: 92, close: 100, volume: 9 },
  ];
  fetchCoinKlines
    .mockResolvedValueOnce({ symbol: 'BTC', interval: '4h', klines })
    .mockResolvedValueOnce({ symbol: 'BTC', interval: '4h', klines: olderKlines });
  fetchCoinMetrics
    .mockResolvedValueOnce(metrics)
    .mockResolvedValueOnce(metrics);

  render(<OtcCycleChart symbol="BTC" />);

  await screen.findByText('量化 K 线');
  await waitFor(() => expect(createChart).toHaveBeenCalledTimes(3));

  const priceScale = mockChartInstances[0].timeScale();
  const handlers = priceScale.subscribeVisibleTimeRangeChange.mock.calls.map(([handler]) => handler);
  const firstTime = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);

  await act(async () => {
    handlers.forEach(handler => handler({ from: firstTime, to: firstTime + 86400 }));
    await Promise.resolve();
  });

  await waitFor(() => expect(fetchCoinKlines).toHaveBeenCalledTimes(2));
  expect(fetchCoinKlines).toHaveBeenLastCalledWith('BTC', expect.objectContaining({
    interval: '4h',
    limit: 1500,
    endTime: new Date('2026-01-01T00:00:00.000Z').getTime() - 1,
  }));
  expect(fetchCoinKlines.mock.calls[1][1]).not.toHaveProperty('refresh');
});

test('caps calculated date-range kline limit at the single request ceiling', () => {
  expect(calculateDateRangeKlineLimit({
    interval: '15m',
    startDate: '2026-01-01',
    endDate: '2026-06-18',
    fallbackLimit: 500,
  })).toBe(1500);
});

test('retains the expanded history when Yahoo polls the current window', async () => {
  jest.useFakeTimers();
  try {
    const bars = buildRangeTestKlines(5);
    fetchCoinKlines.mockResolvedValueOnce({ klines: bars.slice(2, 4) })
      .mockResolvedValueOnce({ klines: bars.slice(0, 2) })
      .mockResolvedValueOnce({ klines: bars.slice(3) });
    fetchCoinMetrics.mockResolvedValue([]);
    render(<OtcCycleChart symbol="AAOI" />);
    await screen.findByText('最近 2 根');
    fireEvent.click(screen.getByRole('button', { name: /向左扩展 1500 根/ }));
    await screen.findByText('最近 4 根');
    await act(async () => { jest.advanceTimersByTime(15 * 60 * 1000); });
    expect(screen.getByText('最近 5 根')).toBeInTheDocument();
    expect(screen.getByText('Close 505.00')).toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

test('skips Yahoo polling while the initial request is outstanding', async () => {
  jest.useFakeTimers();
  try {
    let finish;
    fetchCoinKlines.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fetchCoinMetrics.mockResolvedValue([]);
    render(<OtcCycleChart symbol="AAOI" />);
    await act(async () => { jest.advanceTimersByTime(15 * 60 * 1000); });
    expect(fetchCoinKlines).toHaveBeenCalledTimes(1);
    await act(async () => finish({ klines }));
    expect(screen.getByRole('button', { name: /向左扩展 1500 根/ })).toBeEnabled();
  } finally {
    jest.useRealTimers();
  }
});

test('polls Yahoo Finance sources every 15 minutes without opening a kline stream', async () => {
  jest.useFakeTimers();
  try {
    fetchCoinKlines.mockResolvedValue({
      symbol: 'AAOI',
      interval: '4h',
      market: 'yahoo_finance',
      klines,
    });
    fetchCoinMetrics.mockResolvedValue(metrics);

    await act(async () => {
      render(<OtcCycleChart symbol="AAOI" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    await screen.findByText('量化 K 线');
    await waitFor(() => expect(fetchCoinKlines).toHaveBeenCalledTimes(1));
    expect(fetchCoinKlines).toHaveBeenCalledWith('AAOI', expect.objectContaining({
      interval: '4h',
      includePrePost: false,
    }));
    expect(subscribeCoinKlineStream).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(15 * 60 * 1000);
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(fetchCoinKlines).toHaveBeenCalledTimes(2));
    expect(fetchCoinKlines).toHaveBeenLastCalledWith('AAOI', expect.objectContaining({
      interval: '4h',
      refresh: true,
      includePrePost: false,
    }));
    expect(subscribeCoinKlineStream).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

test('lets Yahoo Finance sources opt into pre and post market klines', async () => {
  fetchCoinKlines.mockResolvedValue({
    symbol: 'AAOI',
    interval: '4h',
    market: 'yahoo_finance',
    klines,
  });
  fetchCoinMetrics.mockResolvedValue(metrics);

  render(<OtcCycleChart symbol="AAOI" />);

  await screen.findByText('量化 K 线');
  await waitFor(() => expect(fetchCoinKlines).toHaveBeenCalledWith('AAOI', expect.objectContaining({
    includePrePost: false,
  })));

  fireEvent.click(screen.getByLabelText('盘前盘后'));

  await waitFor(() => expect(fetchCoinKlines).toHaveBeenLastCalledWith('AAOI', expect.objectContaining({
    interval: '4h',
    includePrePost: true,
    refresh: true,
  })));
});

test('builds TradingView model with signal markers and quant panels', () => {
  const model = buildTradingViewCycleModel({ klines, metrics, symbol: 'BTC' });

  expect(model.candles).toHaveLength(3);
  expect(model).not.toHaveProperty('ema10');
  expect(model.otcIndex.map(point => point.value)).toEqual([900, 1200, 800]);
  expect(model.explosionIndex.map(point => point.value)).toEqual([-10, 220, 150]);
  expect(model.phaseRanges.length).toBeGreaterThan(0);
  expect(model.markers).toHaveLength(5);
  expect(model.markers.every(marker => !marker.text)).toBe(true);
  expect(model.markers.filter(marker => marker.color === '#0891b2' || marker.color === '#be123c')).toHaveLength(2);
  expect(model.markers).toEqual(expect.arrayContaining([
    expect.objectContaining({
      color: '#14b8a6',
      position: 'atPriceBottom',
      shape: 'arrowUp',
      time: model.rows[0].time,
    }),
  ]));
  expect(model.markers.find(marker => marker.color === '#14b8a6').price).toBeLessThan(klines[0].low);
  expect(model.annotationTracks.period.map(label => label.text)).toEqual(['进1', '进2', '退1']);
  expect(model.annotationTracks.explosion.map(label => label.text)).toEqual(['▲200/转正', '▼200']);
  expect(model.annotationTracks.otc.map(label => label.text)).toEqual(['场外900', '场外1200', '场外800']);
});

test('keeps early daily metrics visible across a wider four-hour kline window', () => {
  const fourHourKlines = Array.from({ length: 264 }, (_, index) => {
    const openTime = new Date(Date.UTC(2026, 2, 26, 4 + index * 4));
    return {
      openTime: openTime.toISOString(),
      open: 70000 + index,
      high: 70100 + index,
      low: 69900 + index,
      close: 70050 + index,
      volume: 10,
    };
  });
  const wideMetrics = [
    {
      date: '2026-03-26',
      timestamp: '2026-03-26 10:12:17.374 +00:00',
      time_precision: 'minute',
      otc_index: 1264,
      explosion_index: 77,
      entry_exit_type: 'entry',
      entry_exit_day: 20,
    },
    {
      date: '2026-04-01',
      timestamp: '2026-04-01 08:12:51.448 +00:00',
      time_precision: 'minute',
      otc_index: 1178,
      explosion_index: 73,
      entry_exit_type: 'exit',
      entry_exit_day: 6,
    },
    {
      date: '2026-05-07',
      timestamp: '2026-05-07 09:53:08.964 +00:00',
      time_precision: 'minute',
      otc_index: 1608,
      explosion_index: 238,
      entry_exit_type: 'entry',
      entry_exit_day: 25,
    },
  ];

  const model = buildTradingViewCycleModel({ klines: fourHourKlines, metrics: wideMetrics });
  const valuedOtcPoints = model.otcIndex.filter(point => point.value !== undefined);
  const valuedExplosionPoints = model.explosionIndex.filter(point => point.value !== undefined);

  expect(valuedOtcPoints[0].value).toBe(1264);
  expect(valuedOtcPoints.at(-1).value).toBe(1608);
  expect(valuedExplosionPoints[0].value).toBe(77);
  expect(valuedExplosionPoints.at(-1).value).toBe(238);
  expect(model.otcPointMarkers.map(point => point.price)).toEqual([1264, 1178, 1608]);
  expect(model.explosionPointMarkers.map(point => point.price)).toEqual([77, 73, 238]);
  expect(model.otcPointMarkers[0].time).toBeLessThan(model.otcPointMarkers[2].time);
  expect(model.annotationTracks.period.map(label => label.text)).toEqual(['进20', '退6', '进25']);
});

test('builds visible range from real candle time instead of sparse indicator logical index', () => {
  const model = buildTradingViewCycleModel({ klines, metrics });

  expect(buildReviewVisibleTimeRange(model.rows, 2)).toEqual({
    from: model.rows[1].time,
    to: model.rows[2].time,
  });
});

test('ignores a late programmatic range event after an ordinary chart click', async () => {
  const manyKlines = buildRangeTestKlines();
  fetchCoinKlines.mockResolvedValue({ symbol: 'BNB', interval: '4h', klines: manyKlines });
  fetchCoinMetrics.mockResolvedValue([]);

  render(<OtcCycleChart symbol="BNB" />);

  await waitFor(() => expect(createChart).toHaveBeenCalledTimes(3));
  const model = buildTradingViewCycleModel({ klines: manyKlines, metrics: [] });
  const expectedRange = buildReviewVisibleTimeRange(model.rows, 120);
  const transientRange = {
    from: model.rows.at(-3).time,
    to: model.rows.at(-1).time,
  };
  const priceScale = mockChartInstances[0].timeScale();
  await waitFor(() => expect(priceScale.setVisibleRange).toHaveBeenCalledWith(expectedRange));

  const rangeHandlers = priceScale.subscribeVisibleTimeRangeChange.mock.calls
    .map(([handler]) => handler);
  fireEvent.mouseDown(document.querySelector('.tv-cycle-chart__plot--price'));
  act(() => {
    rangeHandlers.slice(0, 2).forEach(handler => handler(transientRange));
    window.dispatchEvent(new Event('resize'));
  });

  expect(priceScale.setVisibleRange).toHaveBeenLastCalledWith(expectedRange);
});

test('preserves a range produced by an explicit user zoom', async () => {
  const manyKlines = buildRangeTestKlines();
  fetchCoinKlines.mockResolvedValue({ symbol: 'BNB', interval: '4h', klines: manyKlines });
  fetchCoinMetrics.mockResolvedValue([]);

  render(<OtcCycleChart symbol="BNB" />);

  await waitFor(() => expect(createChart).toHaveBeenCalledTimes(3));
  const model = buildTradingViewCycleModel({ klines: manyKlines, metrics: [] });
  const userRange = {
    from: model.rows.at(-24).time,
    to: model.rows.at(-1).time,
  };
  const priceScale = mockChartInstances[0].timeScale();
  const rangeHandlers = priceScale.subscribeVisibleTimeRangeChange.mock.calls
    .map(([handler]) => handler);
  const pricePlot = document.querySelector('.tv-cycle-chart__plot--price');

  fireEvent.wheel(pricePlot, { deltaY: -100 });
  act(() => {
    rangeHandlers.slice(0, 2).forEach(handler => handler(userRange));
    window.dispatchEvent(new Event('resize'));
  });

  expect(priceScale.setVisibleRange).toHaveBeenLastCalledWith(userRange);
});

test('keeps review range on the candle timeline when metrics publish inside a candle', () => {
  const fourHourKlines = [
    { openTime: '2026-05-12T00:00:00.000Z', open: 100, high: 108, low: 96, close: 103, volume: 10 },
    { openTime: '2026-05-12T04:00:00.000Z', open: 103, high: 109, low: 99, close: 105, volume: 12 },
  ];
  const intrabarMetrics = [
    { date: '2026-05-12', timestamp: '2026-05-12T05:15:00.000Z', otc_index: 1200, explosion_index: -30, entry_exit_type: 'exit', entry_exit_day: 1 },
  ];
  const model = buildTradingViewCycleModel({ klines: fourHourKlines, metrics: intrabarMetrics });

  expect(buildSynchronizedVisibleTimeRange(model.rows, model.metricEvents, 2)).toEqual({
    from: model.rows[0].time,
    to: model.rows[1].time,
  });
});

test('keeps entry and exit phase backgrounds continuous across missing metric dates', () => {
  const gapKlines = [
    { openTime: '2026-01-01T00:00:00.000Z', open: 100, high: 110, low: 90, close: 105, volume: 10 },
    { openTime: '2026-01-02T00:00:00.000Z', open: 105, high: 115, low: 95, close: 108, volume: 10 },
    { openTime: '2026-01-03T00:00:00.000Z', open: 108, high: 118, low: 98, close: 112, volume: 10 },
    { openTime: '2026-01-04T00:00:00.000Z', open: 112, high: 116, low: 100, close: 104, volume: 10 },
    { openTime: '2026-01-05T00:00:00.000Z', open: 104, high: 108, low: 94, close: 98, volume: 10 },
  ];
  const sparseMetrics = [
    { date: '2026-01-01', otc_index: 900, explosion_index: -10, entry_exit_type: 'entry', entry_exit_day: 1 },
    { date: '2026-01-04', otc_index: 800, explosion_index: 100, entry_exit_type: 'exit', entry_exit_day: 1 },
  ];

  const model = buildTradingViewCycleModel({ klines: gapKlines, metrics: sparseMetrics });

  expect(model.phaseRanges).toEqual([
    { phase: 'entry', startTime: model.rows[0].time, endTime: model.rows[2].time },
    { phase: 'exit', startTime: model.rows[3].time, endTime: model.rows[4].time },
  ]);
  expect(model.otcIndex.map(point => point.value)).toEqual([900, undefined, undefined, 800, undefined]);
  expect(model.explosionIndex.map(point => point.value)).toEqual([-10, undefined, undefined, 100, undefined]);
  expect(model.otcPointMarkers).toHaveLength(2);
  expect(model.explosionPointMarkers).toHaveLength(2);
});

test('marks each explosion down-cross below 200 and negative-to-positive cross', () => {
  const signalKlines = Array.from({ length: 7 }, (_, index) => ({
    openTime: `2026-02-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    open: 100 + index,
    high: 110 + index,
    low: 90 + index,
    close: 104 + index,
    volume: 10,
  }));
  const signalMetrics = [-20, 10, 240, 180, 260, 190, -5].map((explosionIndex, index) => ({
    date: `2026-02-${String(index + 1).padStart(2, '0')}`,
    otc_index: 1000,
    explosion_index: explosionIndex,
    entry_exit_type: index < 3 ? 'entry' : 'exit',
    entry_exit_day: index + 1,
  }));

  const model = buildTradingViewCycleModel({ klines: signalKlines, metrics: signalMetrics });
  const explosionTexts = model.annotationTracks.explosion.map(label => label.text);

  expect(explosionTexts.filter(text => text.includes('▼200'))).toHaveLength(2);
  expect(explosionTexts.filter(text => text.includes('转正'))).toHaveLength(1);
});

test('marks negative-to-positive only when crossing from below zero to zero or above', () => {
  const zeroKlines = Array.from({ length: 5 }, (_, index) => ({
    openTime: `2026-03-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    open: 100,
    high: 110,
    low: 90,
    close: 104,
    volume: 10,
  }));
  // -20→0 算，0→5 不算，5→-3 不算，-3→0 算
  const zeroMetrics = [-20, 0, 5, -3, 0].map((explosionIndex, index) => ({
    date: `2026-03-${String(index + 1).padStart(2, '0')}`,
    otc_index: 1000,
    explosion_index: explosionIndex,
    entry_exit_type: 'exit',
    entry_exit_day: index + 1,
  }));

  const model = buildTradingViewCycleModel({ klines: zeroKlines, metrics: zeroMetrics });
  const turnLabels = model.annotationTracks.explosion.filter(label => label.text.includes('转正'));

  expect(turnLabels).toHaveLength(2);
});

test('aligns metric timestamps to nearest kline while keeping original publish time', () => {
  const intradayKlines = [
    { openTime: '2026-03-01T00:00:00.000Z', open: 100, high: 106, low: 96, close: 104, volume: 10 },
    { openTime: '2026-03-01T00:15:00.000Z', open: 104, high: 108, low: 101, close: 106, volume: 11 },
    { openTime: '2026-03-01T00:30:00.000Z', open: 106, high: 112, low: 103, close: 110, volume: 12 },
  ];
  const timedMetrics = [
    {
      date: '2026-03-01',
      timestamp: '2026-03-01T00:18:00.000Z',
      time_precision: 'minute',
      otc_index: 1100,
      explosion_index: -20,
      entry_exit_type: 'entry',
      entry_exit_day: 1,
    },
    {
      date: '2026-03-01',
      timestamp: '2026-03-01T00:28:00.000Z',
      time_precision: 'minute',
      otc_index: 1180,
      explosion_index: 35,
      entry_exit_type: 'entry',
      entry_exit_day: 2,
    },
  ];

  const model = buildTradingViewCycleModel({ klines: intradayKlines, metrics: timedMetrics });

  expect(model.metricEvents).toEqual([
    expect.objectContaining({
      time: Math.floor(new Date('2026-03-01T00:18:00.000Z').getTime() / 1000),
      alignedTime: model.rows[1].time,
      publishedAt: '2026-03-01T00:18:00.000Z',
      displayTime: '3/1 11:18',
      otcIndex: 1100,
      explosionIndex: -20,
    }),
    expect.objectContaining({
      time: Math.floor(new Date('2026-03-01T00:28:00.000Z').getTime() / 1000),
      alignedTime: model.rows[2].time,
      publishedAt: '2026-03-01T00:28:00.000Z',
      displayTime: '3/1 11:28',
      otcIndex: 1180,
      explosionIndex: 35,
    }),
  ]);
  expect(model.otcPointMarkers).toHaveLength(2);
  expect(model.explosionPointMarkers).toHaveLength(2);
  expect(model.annotationTracks.explosion.map(label => label.text)).toEqual(expect.arrayContaining(['转正']));
  expect(model.annotationTracks.otc.map(label => label.text)).toEqual(expect.arrayContaining(['场外1180']));
});

test('finds metric event when hovering its aligned kline time', () => {
  const publishedTime = Math.floor(new Date('2026-06-06T09:09:00.000Z').getTime() / 1000);
  const alignedTime = Math.floor(new Date('2026-06-06T07:00:00.000Z').getTime() / 1000);
  const event = {
    time: publishedTime,
    alignedTime,
    otcIndex: 1426,
    explosionIndex: 77,
  };

  expect(findNearestMetricEventForTime([event], alignedTime, 90 * 60)).toBe(event);
});

test('plots the latest intrabar metric update on the candle timeline', () => {
  const fourHourKlines = [
    { openTime: '2026-05-12T00:00:00.000Z', open: 100, high: 108, low: 96, close: 103, volume: 10 },
    { openTime: '2026-05-12T04:00:00.000Z', open: 103, high: 109, low: 99, close: 105, volume: 12 },
  ];
  const intrabarMetrics = [
    { date: '2026-05-12', timestamp: '2026-05-12T04:15:00.000Z', otc_index: 1400, explosion_index: -24, entry_exit_type: 'exit', entry_exit_day: 1 },
    { date: '2026-05-12', timestamp: '2026-05-12T04:45:00.000Z', otc_index: 1300, explosion_index: 8, entry_exit_type: 'exit', entry_exit_day: 1 },
    { date: '2026-05-12', timestamp: '2026-05-12T05:15:00.000Z', otc_index: 1200, explosion_index: -30, entry_exit_type: 'exit', entry_exit_day: 1 },
  ];

  const model = buildTradingViewCycleModel({ klines: fourHourKlines, metrics: intrabarMetrics });

  expect(model.otcPointMarkers).toEqual([
    expect.objectContaining({
      time: model.rows[1].time,
      price: 1200,
    }),
  ]);
  expect(model.explosionPointMarkers).toEqual([
    expect.objectContaining({
      time: model.rows[1].time,
      price: -30,
    }),
  ]);
  expect(model.annotationTracks.period.filter(label => label.text === '退1')).toHaveLength(1);
  expect(model.annotationTracks.otc.filter(label => label.text === '场外1200')).toHaveLength(1);
});

test('uses the candle timeline for price and indicator panes', () => {
  const fourHourKlines = [
    { openTime: '2026-05-12T00:00:00.000Z', open: 100, high: 108, low: 96, close: 103, volume: 10 },
    { openTime: '2026-05-12T04:00:00.000Z', open: 103, high: 109, low: 99, close: 105, volume: 12 },
  ];
  const intrabarMetrics = [
    { date: '2026-05-12', timestamp: '2026-05-12T04:15:00.000Z', otc_index: 1400, explosion_index: -24, entry_exit_type: 'exit', entry_exit_day: 1 },
    { date: '2026-05-12', timestamp: '2026-05-12T04:45:00.000Z', otc_index: 1300, explosion_index: 8, entry_exit_type: 'exit', entry_exit_day: 1 },
  ];

  const model = buildTradingViewCycleModel({ klines: fourHourKlines, metrics: intrabarMetrics });
  const timeline = [
    Math.floor(new Date('2026-05-12T00:00:00.000Z').getTime() / 1000),
    Math.floor(new Date('2026-05-12T04:00:00.000Z').getTime() / 1000),
  ];

  expect(model.timeline).toEqual(timeline);
  expect(model.candles.map(point => point.time)).toEqual(timeline);
  expect(model.otcIndex.map(point => point.time)).toEqual(timeline);
  expect(model.explosionIndex.map(point => point.time)).toEqual(timeline);
  expect(model.otcIndex[0]).toEqual({ time: timeline[0] });
  expect(model.otcIndex[1]).toEqual({ time: timeline[1], value: 1300 });
  expect(model.explosionIndex[1]).toEqual({ time: timeline[1], value: 8 });
  expect(model.annotationTracks.period.find(label => label.text === '退1')).toEqual(expect.objectContaining({ time: timeline[1] }));
  expect(model.annotationTracks.explosion.find(label => label.text === '转正')).toEqual(expect.objectContaining({ time: timeline[1] }));
  expect(model.annotationTracks.otc.find(label => label.text === '场外1300')).toEqual(expect.objectContaining({ time: timeline[1] }));
});

test('snaps hover time to the nearest nearby metric event', () => {
  const metricEvents = [
    { time: 100, otcIndex: 900, explosionIndex: -10 },
    { time: 160, otcIndex: 1030, explosionIndex: 8 },
  ];

  expect(findNearestMetricEventForTime(metricEvents, 152, 15)).toBe(metricEvents[1]);
  expect(findNearestMetricEventForTime(metricEvents, 130, 15)).toBeNull();
});

test('builds hover labels inside both indicator panes at the same x coordinate', () => {
  const event = { time: 100, alignedTime: 90, otcIndex: 1406, explosionIndex: 176 };
  const timeScale = { timeToCoordinate: jest.fn(() => 240) };
  const otcSeries = { priceToCoordinate: jest.fn(() => 36) };
  const explosionSeries = { priceToCoordinate: jest.fn(() => 88) };

  expect(buildMetricHoverValueLabels(event, timeScale, otcSeries, explosionSeries)).toEqual({
    x: 240,
    otc: { value: 1406, top: 36, left: 240 },
    explosion: { value: 176, top: 88, left: 240 },
  });
  expect(timeScale.timeToCoordinate).toHaveBeenCalledWith(90);
});

test('builds BOLL lines after enough candles', () => {
  const longKlines = Array.from({ length: 25 }, (_, index) => ({
    openTime: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    open: 100 + index,
    high: 105 + index,
    low: 95 + index,
    close: 101 + index,
    volume: 10 + index,
  }));
  const model = buildTradingViewCycleModel({ klines: longKlines, metrics: [] });

  expect(model.boll.upper.length).toBe(6);
  expect(model.boll.middle.length).toBe(6);
  expect(model.boll.lower.length).toBe(6);
});

test('supports resetting view and aligning the whole chart into viewport', async () => {
  const scrollToSpy = jest.spyOn(window, 'scrollTo').mockImplementation(() => {});
  try {
    fetchCoinKlines.mockResolvedValue({
      symbol: 'BTC',
      interval: '4h',
      market: 'binance_usdm_perpetual',
      klines,
    });
    fetchCoinMetrics.mockResolvedValue(metrics);

    render(<OtcCycleChart symbol="BTC" height={580} />);

    await screen.findByText('量化 K 线');
    const resetBtn = await screen.findByRole('button', { name: /重置视图/ });
    const alignBtn = screen.getByRole('button', { name: /对齐全图/ });

    await waitFor(() => expect(resetBtn).not.toBeDisabled());
    fireEvent.click(resetBtn);
    fireEvent.click(alignBtn);

    expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({
      behavior: 'smooth',
    }));
  } finally {
    scrollToSpy.mockRestore();
  }
});
