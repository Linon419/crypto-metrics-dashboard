// src/components/OtcCycleChart.jsx
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createSeriesMarkers,
} from 'lightweight-charts';
import { Alert, Button, Segmented, Spin, Switch, Typography } from 'antd';
import { percent, ratio, sourceName } from './ReversalPanel';
import { buildReversalOverlay, reversalLayers, volumeAverages } from '../utils/reversalOverlay';
import { AimOutlined, ReloadOutlined, UndoOutlined } from '@ant-design/icons';
import { fetchCoinKlines, fetchCoinMetrics, subscribeCoinKlineStream } from '../services/api';
import {
  AUTO_LEFT_PAGE_THRESHOLD_BARS,
  BLUE,
  CHART_PERIODS,
  DEFAULT_CHART_INTERVAL,
  EMA100_COLOR,
  EMA200_COLOR,
  GREEN,
  LEFT_EXPAND_LIMIT,
  ORANGE,
  PURPLE,
  RED,
  RIGHT_PRICE_SCALE_WIDTH,
  YAHOO_FINANCE_REFRESH_INTERVAL_MS,
  buildPriceFormat,
  buildFallbackAnnotationLabels,
  buildMetricHoverValueLabels,
  buildPositionedAnnotationLabels,
  buildSynchronizedVisibleTimeRange,
  buildTradingViewCycleModel,
  calculateDateRangeKlineLimit,
  createBaseChart,
  findNearestMetricEventForTime,
  formatChartAxisTime,
  formatMetric,
  formatPrice,
  formatVolume,
  getKlineDateRange,
  getMedianRowTimeGap,
  getReviewVisibleBars,
  mergeKlinesByOpenTime,
  mergeMetricsByVersion,
  parseLocalDateBoundaryMs,
  shouldUsePagedDateRangeKlines,
  resolveIsYahooFinanceSource,
  syncTimeRange,
  toFiniteCoordinate,
} from '../utils/otcCycleChartModel';

const { Text } = Typography;

// 切币期间用同一个空数组引用，避免下游 useMemo 因为新数组白跑一次
const EMPTY_KLINES = [];
// 币安合约 K 线约 250ms 推一次，每次都会整套重建模型并重绘三张图。
// 合并到每秒最多一次写入，秒级以下的跳动对 K 线图没有意义。
const LIVE_KLINE_FLUSH_INTERVAL_MS = 1000;
// 成交量柱叠加在主图底部 20%，K 线下边距留出同样空间，两者基本不重叠
const PRICE_BOTTOM_SCALE_MARGIN = 0.22;
const VOLUME_TOP_SCALE_MARGIN = 0.8;

// 图表模型构建逻辑位于 utils/otcCycleChartModel；此处再导出测试所需的纯函数
export {
  buildMetricHoverValueLabels,
  buildOtcCycleChartOption,
  buildReviewVisibleTimeRange,
  buildSynchronizedVisibleTimeRange,
  buildTradingViewCycleModel,
  calculateDateRangeKlineLimit,
  findNearestMetricEventForTime,
  formatChartAxisTime,
  mergeKlinesByOpenTime,
  mergeMetricsByVersion,
} from '../utils/otcCycleChartModel';

function OtcCycleChart({
  symbol = 'BTC',
  reversal,
  startDate,
  endDate,
  useLatestKlineWindow = false,
  isViewingLatest = true,
  isLatestCustomRange = false,
  defaultInterval = DEFAULT_CHART_INTERVAL,
  farSchellingPoint = null,
  embedded = false,
  height = 640,
}) {
  const normalizedSymbol = String(symbol || '').toUpperCase();
  const [interval, setInterval] = useState(defaultInterval || DEFAULT_CHART_INTERVAL);
  // 切换周期或复盘日期时，新流和请求失败都不能沿用旧区间的蜡烛。
  const scope = JSON.stringify([normalizedSymbol, interval, startDate, endDate, isViewingLatest, useLatestKlineWindow]);
  const [klineState, setKlineState] = useState({ scope, klines: EMPTY_KLINES });
  const [metrics, setMetrics] = useState([]);
  const [volumeWarmup, setVolumeWarmup] = useState(EMPTY_KLINES);
  const [loading, setLoading] = useState(true);
  const [polling, setPolling] = useState(false);
  const [expandingLeft, setExpandingLeft] = useState(false);
  const [error, setError] = useState(null);
  const [showMetricEvents, setShowMetricEvents] = useState(true);
  const [includePrePostState, setIncludePrePostState] = useState({
    symbol: normalizedSymbol,
    value: false,
  });
  const [hoveredMetricEvent, setHoveredMetricEvent] = useState(null);
  const [hoverValueLabels, setHoverValueLabels] = useState(null);
  const [hoverAxisLabel, setHoverAxisLabel] = useState(null);
  const [layers, setLayers] = useState({ nodes: true });
  const [hoverTime, setHoverTime] = useState(null);
  const [hoverVolume, setHoverVolume] = useState(null);
  const [annotationLabels, setAnnotationLabels] = useState([]);
  const panelRootRef = useRef(null);
  const priceRootRef = useRef(null);
  const otcRootRef = useRef(null);
  const explosionRootRef = useRef(null);
  const phaseLayerRef = useRef(null);
  const syncingRef = useRef(false);
  const chartsRef = useRef([]);
  const chartHandlesRef = useRef(null);
  const chartContextRef = useRef({});
  const manualVisibleRangeRef = useRef(null);
  const userAdjustedVisibleRangeRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const hasMoreLeftRef = useRef(true);
  const loadRequestSeqRef = useRef(0);
  const loadingTicksRef = useRef(null);
  const [hasMoreLeft, setHasMoreLeft] = useState(true);

  const klines = klineState.scope === scope ? klineState.klines : EMPTY_KLINES;
  const setKlines = useCallback((updater) => {
    setKlineState((current) => {
      const base = current.scope === scope ? current.klines : EMPTY_KLINES;
      return {
        scope,
        klines: typeof updater === 'function' ? updater(base) : updater,
      };
    });
  }, [scope]);

  const selectedPeriod = CHART_PERIODS.find(period => period.value === interval) || CHART_PERIODS[0];
  // 优先信任已加载 K 线上报的 market：映射可能已切到币安，静态表只是初始猜测
  const isYahooFinanceSource = resolveIsYahooFinanceSource(normalizedSymbol, klines);
  const includePrePost = includePrePostState.symbol === normalizedSymbol
    ? includePrePostState.value
    : false;
  const handleIncludePrePostChange = useCallback((checked) => {
    setIncludePrePostState({
      symbol: normalizedSymbol,
      value: checked,
    });
  }, [normalizedSymbol]);
  const updateHasMoreLeft = useCallback((value) => {
    hasMoreLeftRef.current = value;
    setHasMoreLeft(value);
  }, []);
  const resetVisibleRangeTracking = useCallback(() => {
    manualVisibleRangeRef.current = null;
    userAdjustedVisibleRangeRef.current = false;
  }, []);
  const applyAutomaticReviewRange = useCallback((charts, rows, bars, metricEvents) => {
    const range = buildSynchronizedVisibleTimeRange(rows, metricEvents, bars);
    if (!range) return;
    charts.forEach((chart) => {
      chart.timeScale().setVisibleRange(range);
    });
  }, []);

  const loadChartData = useCallback(async ({ refresh = false, silent = false } = {}) => {
    // 后台轮询不打断正在加载的区间或左侧扩展。
    if (silent && (loadingTicksRef.current || loadingOlderRef.current)) return;
    const requestSeq = ++loadRequestSeqRef.current;
    const loadingTicks = new Map();
    loadingTicksRef.current = loadingTicks;
    setPolling(silent);
    if (!silent) {
      loadingOlderRef.current = false;
      setExpandingLeft(false);
      setLoading(true);
      resetVisibleRangeTracking();
      updateHasMoreLeft(true);
    }
    setError(null);
    try {
      // 最新指标可能比行情落后几天，实时图按当前时间计算分页，不能截在指标日。
      const startTime = parseLocalDateBoundaryMs(startDate, 'start');
      const range = {
        interval: selectedPeriod.value,
        startDate: startTime === null ? null : new Date(startTime).toISOString(),
        endDate: isViewingLatest ? new Date().toISOString() : endDate,
      };
      const shouldPageDateRange = !useLatestKlineWindow && shouldUsePagedDateRangeKlines(range);
      const klineLimit = useLatestKlineWindow
        ? selectedPeriod.limit
        : shouldPageDateRange
          ? LEFT_EXPAND_LIMIT
          : calculateDateRangeKlineLimit({ ...range, fallbackLimit: selectedPeriod.limit });
      const klineRequest = {
        interval: selectedPeriod.value,
        limit: klineLimit,
        refresh,
      };
      if (isYahooFinanceSource) {
        klineRequest.includePrePost = includePrePost;
        if (includePrePost) {
          klineRequest.refresh = true;
        }
      }
      // 区间按本地时区锚定，和轴刻度保持一致
      if (!useLatestKlineWindow && !shouldPageDateRange && startTime !== null) {
        klineRequest.startTime = startTime;
      }
      if (!isViewingLatest && !useLatestKlineWindow && endDate) {
        const endTime = parseLocalDateBoundaryMs(endDate, 'end');
        if (endTime !== null) klineRequest.endTime = endTime;
      }
      const klineResult = await fetchCoinKlines(symbol, klineRequest);
      if (loadRequestSeqRef.current !== requestSeq) return;
      const history = klineResult?.klines || [];
      const klineRange = getKlineDateRange(history);
      // 只给均线补足区间前的样本，不改变蜡烛、指标查询与可见范围。
      const boundary = klineRequest.startTime;
      const [metricResult, warmup] = await Promise.allSettled([
        fetchCoinMetrics(symbol, {
          startDate: klineRange?.startDate || startDate,
          endDate: endDate || klineRange?.endDate,
        }),
        boundary != null && history.length ? fetchCoinKlines(symbol, {
          interval: selectedPeriod.value, endTime: boundary - 1, limit: 30, includePrePost,
        }) : null,
      ]);
      if (loadRequestSeqRef.current !== requestSeq) return;
      if (!silent || warmup.status === 'fulfilled') {
        setVolumeWarmup((warmup.value?.klines || []).filter(bar => Date.parse(bar.openTime) < boundary).slice(-30));
      }
      const next = mergeKlinesByOpenTime(history, [...loadingTicks.values()]);
      setKlines(current => silent ? mergeKlinesByOpenTime(current, next) : next);
      const incoming = Array.isArray(metricResult.value) ? metricResult.value : [];
      setMetrics(current => silent ? mergeMetricsByVersion(current, incoming) : incoming);
      if (metricResult.status === 'rejected') setError(metricResult.reason?.message || '场外指标加载失败');
    } catch (err) {
      if (loadRequestSeqRef.current !== requestSeq) return;
      const ticks = [...loadingTicks.values()];
      if (ticks.length) setKlines(current => mergeKlinesByOpenTime(current, ticks));
      setError(err.message || '新版场外周期图加载失败');
    } finally {
      if (loadRequestSeqRef.current === requestSeq) {
        loadingTicksRef.current = null;
        if (silent) setPolling(false);
        else setLoading(false);
      }
    }
  }, [endDate, includePrePost, isViewingLatest, isYahooFinanceSource, resetVisibleRangeTracking, selectedPeriod.limit, selectedPeriod.value, setKlines, startDate, symbol, updateHasMoreLeft, useLatestKlineWindow]);

  useEffect(() => {
    setMetrics([]);
    setVolumeWarmup(EMPTY_KLINES);
  }, [scope]);

  useEffect(() => {
    loadChartData();
  }, [loadChartData]);

  useEffect(() => {
    if (!isYahooFinanceSource) return () => {};

    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        loadChartData({ refresh: true, silent: true });
      }
    }, YAHOO_FINANCE_REFRESH_INTERVAL_MS);

    return () => window.clearInterval(timer);
  }, [isYahooFinanceSource, loadChartData]);

  const loadOlderKlines = useCallback(async () => {
    if (loadingTicksRef.current || loadingOlderRef.current || expandingLeft || klines.length === 0 || !hasMoreLeftRef.current) return;

    const earliestOpenTime = klines.reduce((earliest, kline) => {
      const openTime = new Date(kline.openTime).getTime();
      return Number.isFinite(openTime) && openTime < earliest ? openTime : earliest;
    }, Infinity);

    if (!Number.isFinite(earliestOpenTime)) return;
    const lowerBoundary = !useLatestKlineWindow ? parseLocalDateBoundaryMs(startDate, 'start') : null;
    if (lowerBoundary !== null && earliestOpenTime <= lowerBoundary) {
      updateHasMoreLeft(false);
      return;
    }

    const activeSeqAtStart = loadRequestSeqRef.current;
    loadingOlderRef.current = true;
    setExpandingLeft(true);
    setError(null);
    try {
      const request = {
        interval: selectedPeriod.value,
        limit: LEFT_EXPAND_LIMIT,
        endTime: earliestOpenTime - 1,
      };
      if (isYahooFinanceSource) {
        request.includePrePost = includePrePost;
      }
      const result = await fetchCoinKlines(symbol, request);
      // 如果期间切换了周期或币种，丢弃过期的向左扩展响应，防止污染新周期数据
      if (loadRequestSeqRef.current !== activeSeqAtStart) return;

      const incomingKlines = (result?.klines || []).filter((kline) => {
        if (lowerBoundary === null) return true;
        const openTime = new Date(kline.openTime).getTime();
        return Number.isFinite(openTime) && openTime >= lowerBoundary;
      });
      const hasIncomingOlderKlines = incomingKlines.some((kline) => {
        const openTime = new Date(kline.openTime).getTime();
        return Number.isFinite(openTime) && openTime < earliestOpenTime;
      });
      if (!hasIncomingOlderKlines) {
        updateHasMoreLeft(false);
        return;
      }

      const expandedKlines = mergeKlinesByOpenTime(klines, incomingKlines);
      const expandedRange = getKlineDateRange(expandedKlines);
      const newEarliestOpenTime = expandedKlines.reduce((earliest, kline) => {
        const openTime = new Date(kline.openTime).getTime();
        return Number.isFinite(openTime) && openTime < earliest ? openTime : earliest;
      }, earliestOpenTime);
      // 蜡烛独立于指标提交，最后一页即使指标失败也不能只锁住扩展按钮。
      setKlines(current => mergeKlinesByOpenTime(incomingKlines, current));
      if (lowerBoundary !== null && newEarliestOpenTime <= lowerBoundary) {
        updateHasMoreLeft(false);
      }
      if (expandedRange) {
        const metricResult = await fetchCoinMetrics(symbol, {
          startDate: expandedRange.startDate,
          endDate: endDate || expandedRange.endDate,
        });
        if (loadRequestSeqRef.current !== activeSeqAtStart) return;
        setMetrics(current => mergeMetricsByVersion(
          current,
          Array.isArray(metricResult) ? metricResult : [],
        ));
      }
    } catch (err) {
      if (loadRequestSeqRef.current === activeSeqAtStart) {
        setError(err.message || '向左扩展K线失败');
      }
    } finally {
      if (loadRequestSeqRef.current === activeSeqAtStart) {
        loadingOlderRef.current = false;
        setExpandingLeft(false);
      }
    }
  }, [endDate, expandingLeft, includePrePost, isYahooFinanceSource, klines, selectedPeriod.value, setKlines, startDate, symbol, updateHasMoreLeft, useLatestKlineWindow]);

  useEffect(() => {
    if (!isViewingLatest || normalizedSymbol === 'VEGA' || isYahooFinanceSource) return undefined;
    let disposed = false;

    // 同一根 K 线在窗口内只保留最新一条
    const pendingKlines = new Map();
    let flushTimer = null;
    let lastFlushAt = 0;
    const flushPendingKlines = () => {
      flushTimer = null;
      lastFlushAt = Date.now();
      const incoming = Array.from(pendingKlines.values());
      pendingKlines.clear();
      if (incoming.length > 0) {
        // 主请求完成前到达的收盘和新开盘都要保留，且不能混入上一个周期的历史。
        if (loadingTicksRef.current) {
          for (const bar of incoming) loadingTicksRef.current.set(bar.openTime, bar);
        } else {
          setKlines(current => mergeKlinesByOpenTime(current, incoming));
        }
      }
    };

    const unsubscribe = subscribeCoinKlineStream(symbol, {
      interval: selectedPeriod.value,
      onMessage: (message) => {
        if (
          disposed || message?.interval !== selectedPeriod.value ||
          !message?.kline?.openTime
        ) return;
        pendingKlines.set(message.kline.openTime, { ...message.kline, isClosed: message.isClosed === true });
        if (flushTimer) return;
        const waitMs = LIVE_KLINE_FLUSH_INTERVAL_MS - (Date.now() - lastFlushAt);
        if (waitMs <= 0) {
          flushPendingKlines();
        } else {
          flushTimer = window.setTimeout(flushPendingKlines, waitMs);
        }
      },
      onError: (event) => {
        const message = event?.message || '实时K线连接异常';
        console.warn('[OtcCycleChart] live kline stream error:', message);
      },
    });

    return () => {
      disposed = true;
      if (flushTimer) window.clearTimeout(flushTimer);
      unsubscribe?.();
    };
  }, [isViewingLatest, isYahooFinanceSource, normalizedSymbol, selectedPeriod.value, setKlines, symbol]);

  const model = useMemo(
    () => buildTradingViewCycleModel({ klines, metrics }),
    [klines, metrics],
  );
  const overlay = useMemo(() => buildReversalOverlay(klines, reversal, layers, interval), [klines, reversal, layers, interval]);
  const averages = useMemo(() => {
    // 最新页的自定义区间只固定行情范围；历史复盘还必须受指标发布时间约束。
    const end = parseLocalDateBoundaryMs(endDate, 'end');
    const cutoff = isViewingLatest ? Date.now() : Math.min(end ?? Infinity,
      isLatestCustomRange ? Date.now() : reversal?.cutoff ?? 0);
    return volumeAverages(klines, interval, cutoff, volumeWarmup);
  }, [klines, interval, isViewingLatest, isLatestCustomRange, endDate, reversal?.cutoff, volumeWarmup]);
  const visibleBars = getReviewVisibleBars(interval, model.rows.length);
  const priceChartHeight = Math.max(300, Math.round((height - 86) * 0.64));
  const indicatorChartHeight = Math.max(98, Math.round((height - 86) * 0.18));
  const priceTopScaleMargin = useMemo(
    () => Math.min(0.32, Math.max(0.22, 84 / priceChartHeight)),
    [priceChartHeight],
  );

  const handleResetView = useCallback(() => {
    resetVisibleRangeTracking();
    const handles = chartHandlesRef.current;
    if (!handles) return;
    handles.charts.forEach((chart) => {
      chart.priceScale?.('right')?.applyOptions?.({ autoScale: true });
    });
    applyAutomaticReviewRange(handles.charts, model.rows, visibleBars, model.metricEvents);
    handles.updatePhaseLayer?.();
    handles.updateAnnotationLayer?.();
  }, [applyAutomaticReviewRange, model.metricEvents, model.rows, resetVisibleRangeTracking, visibleBars]);

  const handleCenterChartInViewport = useCallback(() => {
    const node = panelRootRef.current;
    if (!node || typeof window === 'undefined') return;
    const rect = node.getBoundingClientRect();
    const isDashboard = window.location?.pathname === '/' || window.location?.pathname?.startsWith('/dashboard');
    // 看板页顶栏支持收起，对齐时留 12px 呼吸边距；远期价值页常驻 64px 顶栏，留 74px
    const safeTopOffset = isDashboard ? 12 : 74;
    const nextScrollTop = Math.max(0, (window.scrollY || window.pageYOffset || 0) + rect.top - safeTopOffset);
    window.scrollTo({ top: nextScrollTop, behavior: 'smooth' });
  }, []);
  const hoverSnapSeconds = Math.max(60, Math.round(getMedianRowTimeGap(model.rows) * 1.5));
  const fallbackAnnotationLabels = useMemo(
    () => (showMetricEvents
      ? buildFallbackAnnotationLabels(model.annotationTracks, model.rows, visibleBars)
      : []),
    [model.annotationTracks, model.rows, showMetricEvents, visibleBars],
  );
  const renderedAnnotationLabels = annotationLabels.length > 0
    ? annotationLabels
    : fallbackAnnotationLabels;
  const hasChartRows = model.rows.length > 0;

  // 图表实例只在容器/尺寸变化时创建一次；下面注册的回调统一从这个 ref 读取最新渲染值，
  // 这样实时K线持续推送也不会把三个图表销毁重建。
  chartContextRef.current = {
    hoverSnapSeconds,
    indicatorChartHeight,
    loadOlderKlines,
    loading,
    model,
    priceChartHeight,
    priceTopScaleMargin,
    showMetricEvents,
    startDate,
    useLatestKlineWindow,
    visibleBars,
  };

  useEffect(() => {
    if (!priceRootRef.current || !otcRootRef.current || !explosionRootRef.current || !hasChartRows) {
      setAnnotationLabels([]);
      return undefined;
    }

    const priceChart = createBaseChart(priceRootRef.current, priceChartHeight, false, true, {
      top: priceTopScaleMargin,
      bottom: PRICE_BOTTOM_SCALE_MARGIN,
    });
    const otcChart = createBaseChart(otcRootRef.current, indicatorChartHeight, false);
    const explosionChart = createBaseChart(explosionRootRef.current, indicatorChartHeight, true);
    const phaseLayer = phaseLayerRef.current;
    const priceFormat = buildPriceFormat(chartContextRef.current.model.latest?.close);

    if (!priceChart || !otcChart || !explosionChart) {
      return undefined;
    }

    const candleSeries = priceChart.addSeries(CandlestickSeries, {
      upColor: GREEN,
      downColor: RED,
      borderUpColor: GREEN,
      borderDownColor: RED,
      wickUpColor: GREEN,
      wickDownColor: RED,
      priceLineVisible: false,
      lastValueVisible: true,
      priceFormat,
    });

    const volumeSeries = priceChart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: 'volume',
      priceLineVisible: false,
      lastValueVisible: false,
    });
    volumeSeries.priceScale?.()?.applyOptions?.({
      scaleMargins: { top: VOLUME_TOP_SCALE_MARGIN, bottom: 0 },
    });

    const bollUpperSeries = priceChart.addSeries(LineSeries, {
      color: '#64748b',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
      priceFormat,
    });

    const bollMiddleSeries = priceChart.addSeries(LineSeries, {
      color: ORANGE,
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      priceFormat,
    });

    const bollLowerSeries = priceChart.addSeries(LineSeries, {
      color: '#64748b',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
      priceFormat,
    });

    const ema100Series = priceChart.addSeries(LineSeries, {
      color: EMA100_COLOR,
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      priceFormat,
    });

    const ema200Series = priceChart.addSeries(LineSeries, {
      color: EMA200_COLOR,
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      priceFormat,
    });

    const otcSeries = otcChart.addSeries(LineSeries, {
      color: BLUE,
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
    });

    const explosionSeries = explosionChart.addSeries(LineSeries, {
      color: PURPLE,
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
    });

    // 固定阈值线与数据无关，只创建一次
    otcSeries.createPriceLine({
      price: 1000,
      color: ORANGE,
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: '1000',
    });
    explosionSeries.createPriceLine({
      price: 200,
      color: ORANGE,
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: '200',
    });
    explosionSeries.createPriceLine({
      price: 0,
      color: '#64748b',
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      axisLabelVisible: true,
      title: '0',
    });

    const averageSeries = ['#0891b2', '#d97706'].map(color => priceChart.addSeries(LineSeries, {
      color, priceScaleId: 'volume', priceFormat: { type: 'volume' }, lineWidth: 1,
      lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false,
    }));

    const candleMarkers = createSeriesMarkers(candleSeries, [], { zOrder: 'top' });
    const otcMarkers = createSeriesMarkers(otcSeries, [], { zOrder: 'top' });
    const explosionMarkers = createSeriesMarkers(explosionSeries, [], { zOrder: 'top' });

    const charts = [priceChart, otcChart, explosionChart];
    chartsRef.current = charts;
    const chartNodes = [priceRootRef.current, otcRootRef.current, explosionRootRef.current]
      .filter(Boolean);
    const markUserRangeInteraction = () => {
      userAdjustedVisibleRangeRef.current = true;
    };
    const markMouseDragInteraction = (event) => {
      if (event.buttons) markUserRangeInteraction();
    };
    chartNodes.forEach((node) => {
      // 捕获阶段先于 lightweight-charts 的画布处理器执行，确保首个缩放回调已带用户标记。
      node.addEventListener('wheel', markUserRangeInteraction, { capture: true, passive: true });
      node.addEventListener('mousemove', markMouseDragInteraction, true);
      node.addEventListener('touchmove', markUserRangeInteraction, { capture: true, passive: true });
    });

    const updateMetricHover = (param) => {
      const context = chartContextRef.current;
      const axisText = formatChartAxisTime(param?.time);
      const axisX = toFiniteCoordinate(param?.point?.x);
      if (axisText && axisX !== null) {
        const axisWidth = explosionRootRef.current?.clientWidth || priceRootRef.current?.clientWidth || 800;
        const left = Math.max(54, Math.min(axisWidth - RIGHT_PRICE_SCALE_WIDTH - 56, axisX));
        setHoverAxisLabel({ text: axisText, left });
      } else {
        setHoverAxisLabel(null);
      }
      const hoveredVolume = param?.seriesData?.get?.(volumeSeries)?.value;
      setHoverVolume(Number.isFinite(hoveredVolume) ? hoveredVolume : null);
      setHoverTime(param?.time ?? null);

      const event = findNearestMetricEventForTime(
        context.model.metricEvents,
        param?.time,
        context.hoverSnapSeconds,
      );
      setHoveredMetricEvent(event || null);
      if (!event) {
        setHoverValueLabels(null);
        return;
      }

      setHoverValueLabels(buildMetricHoverValueLabels(
        event,
        otcChart.timeScale(),
        otcSeries,
        explosionSeries,
      ));
    };

    priceChart.subscribeCrosshairMove(updateMetricHover);
    otcChart.subscribeCrosshairMove(updateMetricHover);
    explosionChart.subscribeCrosshairMove(updateMetricHover);

    const rememberVisibleRange = (range) => {
      if (!range || !userAdjustedVisibleRangeRef.current) return;
      const from = Number(range.from);
      const to = Number(range.to);
      if (!Number.isFinite(from) || !Number.isFinite(to)) return;
      manualVisibleRangeRef.current = { from, to };
    };
    const maybeLoadOlderFromVisibleRange = (range) => {
      const context = chartContextRef.current;
      rememberVisibleRange(range);
      if (
        !range ||
        context.loading ||
        loadingOlderRef.current ||
        !hasMoreLeftRef.current ||
        context.model.rows.length === 0
      ) return;

      const from = Number(range.from);
      const earliestTime = context.model.rows[0].time;
      if (!Number.isFinite(from) || !Number.isFinite(earliestTime)) return;

      const lowerBoundary = !context.useLatestKlineWindow
        ? parseLocalDateBoundaryMs(context.startDate, 'start')
        : null;
      if (lowerBoundary !== null && earliestTime * 1000 <= lowerBoundary) {
        updateHasMoreLeft(false);
        return;
      }

      const thresholdSeconds = getMedianRowTimeGap(context.model.rows) * AUTO_LEFT_PAGE_THRESHOLD_BARS;
      if (from <= earliestTime + thresholdSeconds) {
        context.loadOlderKlines();
      }
    };

    const priceSync = syncTimeRange([otcChart, explosionChart], syncingRef, rememberVisibleRange);
    const otcSync = syncTimeRange([priceChart, explosionChart], syncingRef, rememberVisibleRange);
    const explosionSync = syncTimeRange([priceChart, otcChart], syncingRef, rememberVisibleRange);
    priceChart.timeScale().subscribeVisibleTimeRangeChange(priceSync);
    priceChart.timeScale().subscribeVisibleTimeRangeChange(maybeLoadOlderFromVisibleRange);
    otcChart.timeScale().subscribeVisibleTimeRangeChange(otcSync);
    explosionChart.timeScale().subscribeVisibleTimeRangeChange(explosionSync);

    const updatePhaseLayer = () => {
      const { model: currentModel } = chartContextRef.current;
      const layer = phaseLayer;
      if (!layer) return;
      const chartWidth = priceRootRef.current?.clientWidth || 0;
      layer.innerHTML = '';
      if (chartWidth <= 0) return;

      const coordinates = currentModel.rows
        .map(row => priceChart.timeScale().timeToCoordinate(row.time))
        .filter(value => value !== null)
        .sort((left, right) => left - right);
      const gaps = coordinates
        .slice(1)
        .map((coordinate, index) => coordinate - coordinates[index])
        .filter(gap => gap > 0);
      const medianGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 8;
      const barHalfWidth = Math.max(4, Math.min(36, medianGap / 2));

      currentModel.phaseRanges.forEach((range) => {
        const startX = priceChart.timeScale().timeToCoordinate(range.startTime);
        const endX = priceChart.timeScale().timeToCoordinate(range.endTime);
        if (startX === null || endX === null) return;
        const left = Math.max(0, Math.min(startX, endX) - barHalfWidth);
        const right = Math.min(chartWidth, Math.max(startX, endX) + barHalfWidth);
        const band = document.createElement('div');
        band.className = `tv-cycle-chart__phase-band tv-cycle-chart__phase-band--${range.phase}`
          + (range.quality ? ` tv-cycle-chart__phase-band--${range.quality}` : '');
        band.style.left = `${left}px`;
        band.style.width = `${Math.max(2, right - left)}px`;
        layer.appendChild(band);
      });
    };

    const updateAnnotationLayer = () => {
      const { model: currentModel, showMetricEvents: showEvents } = chartContextRef.current;
      const chartWidth = priceRootRef.current?.clientWidth || 800;
      if (!showEvents || chartWidth <= 0) {
        setAnnotationLabels([]);
        return;
      }

      setAnnotationLabels(buildPositionedAnnotationLabels(
        currentModel.annotationTracks,
        chartWidth,
        time => priceChart.timeScale().timeToCoordinate(time),
      ));
    };

    priceChart.timeScale().subscribeVisibleTimeRangeChange(updatePhaseLayer);
    priceChart.timeScale().subscribeVisibleTimeRangeChange(updateAnnotationLayer);

    const resize = () => {
      const context = chartContextRef.current;
      const priceWidth = priceRootRef.current?.clientWidth || 800;
      const otcWidth = otcRootRef.current?.clientWidth || priceWidth;
      const explosionWidth = explosionRootRef.current?.clientWidth || priceWidth;
      priceChart.applyOptions({ width: priceWidth, height: context.priceChartHeight });
      priceChart.priceScale?.('right')?.applyOptions?.({
        scaleMargins: { top: context.priceTopScaleMargin, bottom: PRICE_BOTTOM_SCALE_MARGIN },
      });
      otcChart.applyOptions({ width: otcWidth, height: context.indicatorChartHeight });
      explosionChart.applyOptions({ width: explosionWidth, height: context.indicatorChartHeight });
      const manualRange = manualVisibleRangeRef.current;
      if (manualRange) {
        charts.forEach((chart) => {
          chart.timeScale().setVisibleRange(manualRange);
        });
      } else if (!userAdjustedVisibleRangeRef.current) {
        applyAutomaticReviewRange(
          charts,
          context.model.rows,
          context.visibleBars,
          context.model.metricEvents,
        );
      }
      updatePhaseLayer();
      updateAnnotationLayer();
    };

    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    [priceRootRef.current, otcRootRef.current, explosionRootRef.current].forEach((node) => {
      if (node && observer) observer.observe(node);
    });
    window.addEventListener('resize', resize);

    chartHandlesRef.current = {
      bollLowerSeries,
      bollMiddleSeries,
      bollUpperSeries,
      ema100Series,
      ema200Series,
      candleMarkers,
      candleSeries,
      charts,
      volumeSeries,
      averageSeries,
      explosionMarkers,
      explosionSeries,
      otcMarkers,
      otcSeries,
      priceChart,
      otcChart,
      explosionChart,
      updateAnnotationLayer,
      updatePhaseLayer,
    };

    return () => {
      chartHandlesRef.current = null;
      priceChart.timeScale().unsubscribeVisibleTimeRangeChange(priceSync);
      priceChart.timeScale().unsubscribeVisibleTimeRangeChange(maybeLoadOlderFromVisibleRange);
      priceChart.timeScale().unsubscribeVisibleTimeRangeChange(updatePhaseLayer);
      priceChart.timeScale().unsubscribeVisibleTimeRangeChange(updateAnnotationLayer);
      priceChart.unsubscribeCrosshairMove(updateMetricHover);
      otcChart.timeScale().unsubscribeVisibleTimeRangeChange(otcSync);
      otcChart.unsubscribeCrosshairMove(updateMetricHover);
      explosionChart.timeScale().unsubscribeVisibleTimeRangeChange(explosionSync);
      explosionChart.unsubscribeCrosshairMove(updateMetricHover);
      observer?.disconnect();
      window.removeEventListener('resize', resize);
      chartNodes.forEach((node) => {
        node.removeEventListener('wheel', markUserRangeInteraction, true);
        node.removeEventListener('mousemove', markMouseDragInteraction, true);
        node.removeEventListener('touchmove', markUserRangeInteraction, true);
      });
      charts.forEach(chart => chart.remove());
      chartsRef.current = [];
      if (phaseLayer) phaseLayer.innerHTML = '';
      setHoverValueLabels(null);
      setHoverAxisLabel(null);
      setHoverVolume(null);
    };
    // 窗口高度变化由下方独立 useEffect 原地 applyOptions 同步，避免销毁重建三个图表实例
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyAutomaticReviewRange, hasChartRows, updateHasMoreLeft]);

  useEffect(() => {
    const handles = chartHandlesRef.current;
    if (!handles) return;
    handles.priceChart?.applyOptions?.({ height: priceChartHeight });
    handles.priceChart?.priceScale?.('right')?.applyOptions?.({
      scaleMargins: { top: priceTopScaleMargin, bottom: PRICE_BOTTOM_SCALE_MARGIN },
    });
    handles.otcChart?.applyOptions?.({ height: indicatorChartHeight });
    handles.explosionChart?.applyOptions?.({ height: indicatorChartHeight });
    handles.updatePhaseLayer?.();
    handles.updateAnnotationLayer?.();
  }, [indicatorChartHeight, priceChartHeight, priceTopScaleMargin]);

  // 数据更新只走 setData / setMarkers，不重建图表实例
  useEffect(() => {
    const handles = chartHandlesRef.current;
    if (!handles) return undefined;

    // 六个 series 依次写入时，前一个图表会先触发可视区间事件。
    // 初始化期间暂停跨图同步，等三张图都有数据后再统一应用复盘区间。
    syncingRef.current = true;
    try {
      handles.candleSeries.setData(model.candles);
      handles.volumeSeries.setData(model.volumes);
      handles.averageSeries.forEach((series, i) => series.setData(averages[i]));
      handles.bollUpperSeries.setData(model.boll.upper);
      handles.bollMiddleSeries.setData(model.boll.middle);
      handles.bollLowerSeries.setData(model.boll.lower);
      handles.ema100Series.setData(model.ema100);
      handles.ema200Series.setData(model.ema200);
      handles.otcSeries.setData(model.otcIndex);
      handles.explosionSeries.setData(model.explosionIndex);
    } finally {
      syncingRef.current = false;
    }

    handles.candleMarkers?.setMarkers?.([...(showMetricEvents ? model.markers : []), ...overlay.markers]
      .sort((left, right) => left.time - right.time));
    handles.otcMarkers?.setMarkers?.(showMetricEvents ? model.otcPointMarkers : []);
    handles.explosionMarkers?.setMarkers?.(showMetricEvents ? model.explosionPointMarkers : []);

    // 最新值虚线跟着数据走，下一次更新前先撤掉旧的
    const latestPriceLines = [];
    const trackPriceLine = (series, line) => {
      if (line) latestPriceLines.push([series, line]);
    };
    if (model.latest) {
      trackPriceLine(handles.candleSeries, handles.candleSeries.createPriceLine({
        price: model.latest.close,
        color: model.candles.at(-1)?.close >= model.candles.at(-1)?.open ? GREEN : RED,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
      }));
    }
    const normalizedFarSchelling = Number(farSchellingPoint);
    if (Number.isFinite(normalizedFarSchelling) && normalizedFarSchelling > 0) {
      trackPriceLine(handles.candleSeries, handles.candleSeries.createPriceLine({
        price: normalizedFarSchelling,
        color: '#d9a441',
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: `远期谢林 ${formatPrice(normalizedFarSchelling)}`,
      }));
    }
    if (model.latest?.otcIndex !== null && model.latest?.otcIndex !== undefined) {
      trackPriceLine(handles.otcSeries, handles.otcSeries.createPriceLine({
        price: model.latest.otcIndex,
        color: BLUE,
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: '场外',
      }));
    }
    if (model.latest?.explosionIndex !== null && model.latest?.explosionIndex !== undefined) {
      trackPriceLine(handles.explosionSeries, handles.explosionSeries.createPriceLine({
        price: model.latest.explosionIndex,
        color: PURPLE,
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: '爆破',
      }));
    }

    // 自动更新保持默认复盘窗口；用户主动缩放后由图表保留其当前视角。
    if (!userAdjustedVisibleRangeRef.current) {
      applyAutomaticReviewRange(handles.charts, model.rows, visibleBars, model.metricEvents);
    }
    handles.updatePhaseLayer();
    handles.updateAnnotationLayer();

    return () => {
      // 图表实例已经被创建 effect 销毁时不需要（也不能）再摘价格线
      if (chartHandlesRef.current !== handles) return;
      latestPriceLines.forEach(([series, line]) => series.removePriceLine?.(line));
    };
  }, [applyAutomaticReviewRange, averages, overlay, farSchellingPoint, hasChartRows, indicatorChartHeight, model, priceChartHeight, showMetricEvents, visibleBars]);

  const latest = model.latest;
  const volumeTime = hoverTime ?? model.rows.at(-1)?.time;
  const metricStatusText = showMetricEvents
    ? '指标时间点 开'
    : '指标时间点 关';

  return (
    <section
      ref={panelRootRef}
      className={`otc-cycle-chart-panel${embedded ? ' otc-cycle-chart-panel--embedded' : ''}`}
    >
      <div className="otc-cycle-chart-panel__header">
        <div>
          <div className="otc-cycle-chart-panel__eyebrow">TradingView Quant Kline</div>
          <h2>量化 K 线</h2>
        </div>
        <div className="otc-cycle-chart-panel__actions">
          <Segmented
            options={CHART_PERIODS.map(period => ({ label: period.label, value: period.value }))}
            value={interval}
            onChange={setInterval}
          />
          <Switch
            className="otc-cycle-chart-panel__time-switch"
            size="small"
            checked={showMetricEvents}
            onChange={setShowMetricEvents}
            checkedChildren="指标点"
            unCheckedChildren="指标点"
            aria-label="指标时间点"
          />
          {isYahooFinanceSource && (
            <Switch
              className="otc-cycle-chart-panel__time-switch"
              size="small"
              checked={includePrePost}
              onChange={handleIncludePrePostChange}
              checkedChildren="盘前盘后"
              unCheckedChildren="盘前盘后"
              aria-label="盘前盘后"
            />
          )}
          <Button
            size="small"
            icon={<UndoOutlined />}
            disabled={loading || klines.length === 0}
            onClick={handleResetView}
          >
            重置视图
          </Button>
          <Button
            size="small"
            icon={<AimOutlined />}
            onClick={handleCenterChartInViewport}
          >
            对齐全图
          </Button>
          <Button
            size="small"
            loading={expandingLeft}
            disabled={loading || polling || klines.length === 0 || !hasMoreLeft}
            onClick={loadOlderKlines}
          >
            {hasMoreLeft ? '向左扩展 1500 根' : '已到最早K线'}
          </Button>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => loadChartData({ refresh: true })}
          >
            刷新K线
          </Button>
        </div>
      </div>

      {error && (
        <Alert
          type="warning"
          showIcon
          className="mb-3"
          message="新版场外周期图加载失败"
          description={error}
        />
      )}

      {reversal && (
        <div className="flex flex-wrap items-center gap-3 mb-2 text-xs">
          <Text type="secondary">分析源 {sourceName(reversal)} · {reversal.tradingSymbol || '—'}</Text>
          {Object.entries(reversalLayers).map(([key, label]) => (
            <label key={key}><input type="checkbox" aria-label={label} checked={Boolean(layers[key])}
              onChange={() => setLayers(current => ({ ...current, [key]: !current[key] }))} /> {label}</label>
          ))}
        </div>
      )}
      {loading && klines.length === 0 ? (
        <div className="otc-cycle-chart-panel__loading">
          <Spin size="small" />
          <Text>正在加载 {symbol} K 线与场外指标</Text>
        </div>
      ) : klines.length === 0 ? (
        // 空数组涵盖无数据与请求失败两种状态，界面提供对应说明
        <div className="otc-cycle-chart-panel__loading" data-testid="cycle-chart-empty">
          <Text type="secondary">
            {error
              ? `${symbol} K 线加载失败，请点击"刷新K线"重试`
              : `暂无 ${symbol} 的 K 线数据`}
          </Text>
        </div>
      ) : (
        <div className="tv-cycle-chart" data-testid="cycle-chart">
          <div className="tv-cycle-chart__summary">
            <span>{symbol} K线</span>
            <b>Close {formatPrice(latest?.close)}</b>
            <b><i className="tv-cycle-chart__legend-line tv-cycle-chart__legend-line--volume" />量 {formatVolume(hoverVolume ?? latest?.volume)}</b>
            {averages.map((points, i) => {
              const point = points.find(p => p.time === volumeTime);
              return <b key={i} style={{ color: i ? '#d97706' : '#0891b2' }}>量 MA{i ? 30 : 7}（{interval}）{point ? formatVolume(point.value) : '—'}</b>;
            })}
            {overlay.hover.get(hoverTime)?.map((event, i) => (
              <b key={`${event.label}-${i}`}>{event.date} {event.label} {event.previousDate && `上次 ${event.previousDate} · ${percent(event.change)} · 1H ${event.price ?? '—'}`}
                {` 场外 ${event.otc ?? '—'} · 量 ${formatVolume(event.volume?.volume)} · 7日 ${ratio(event.volume?.ratio7)}`}
              </b>
            ))}
            <b><i className="tv-cycle-chart__legend-line tv-cycle-chart__legend-line--boll" />BOLL(20,2)</b>
            <b><i className="tv-cycle-chart__legend-line tv-cycle-chart__legend-line--ema100" />EMA100 {formatPrice(model.ema100.at(-1)?.value)}</b>
            <b><i className="tv-cycle-chart__legend-line tv-cycle-chart__legend-line--ema200" />EMA200 {formatPrice(model.ema200.at(-1)?.value)}</b>
            <b><i className="tv-cycle-chart__legend-line tv-cycle-chart__legend-line--otc" />场外 {formatMetric(latest?.otcIndex)}</b>
            <b><i className="tv-cycle-chart__legend-line tv-cycle-chart__legend-line--explosion" />爆破 {formatMetric(latest?.explosionIndex)}</b>
            <b>最近 {visibleBars || 0} 根</b>
            {hoveredMetricEvent ? (
              <b className="tv-cycle-chart__metric-time">
                指标时间 {hoveredMetricEvent.displayTime} · 场外 {formatMetric(hoveredMetricEvent.otcIndex)} · 爆破 {formatMetric(hoveredMetricEvent.explosionIndex)}
              </b>
            ) : (
              <b className="tv-cycle-chart__metric-time">{metricStatusText}</b>
            )}
          </div>
          <div className="tv-cycle-chart__workspace">
            <div className="tv-cycle-chart__plots">
              <div className="tv-cycle-chart__plot tv-cycle-chart__plot--price" ref={priceRootRef} style={{ height: priceChartHeight }}>
                <div className="tv-cycle-chart__phase-layer" ref={phaseLayerRef} />
                <div className="tv-cycle-chart__annotation-layer">
                  {renderedAnnotationLabels.map(label => (
                    <div
                      key={label.id}
                      className={`tv-cycle-chart__annotation-label tv-cycle-chart__annotation-label--${label.track}`}
                      style={{
                        left: `${label.left}px`,
                        top: `${label.top}px`,
                        color: label.color,
                        borderColor: `${label.color}33`,
                        background: `${label.color}10`,
                      }}
                    >
                      {label.text}
                    </div>
                  ))}
                </div>
              </div>
              <div className="tv-cycle-chart__plot tv-cycle-chart__plot--otc" ref={otcRootRef} style={{ height: indicatorChartHeight }}>
                <div className="tv-cycle-chart__pane-label">场外指数 / 1000</div>
                {showMetricEvents && hoveredMetricEvent && Number.isFinite(hoverValueLabels?.otc?.top) ? (
                  <div
                    className="tv-cycle-chart__hover-value tv-cycle-chart__hover-value--otc"
                    style={{
                      top: `${hoverValueLabels.otc.top}px`,
                      left: `${hoverValueLabels.otc.left}px`,
                    }}
                  >
                    场外 {formatMetric(hoverValueLabels.otc.value)}
                  </div>
                ) : null}
              </div>
              <div className="tv-cycle-chart__plot tv-cycle-chart__plot--explosion" ref={explosionRootRef} style={{ height: indicatorChartHeight }}>
                <div className="tv-cycle-chart__pane-label">爆破指数 / 200 / 0</div>
                {hoverAxisLabel ? (
                  <div
                    className="tv-cycle-chart__axis-time-label"
                    style={{ left: `${hoverAxisLabel.left}px` }}
                  >
                    {hoverAxisLabel.text}
                  </div>
                ) : null}
                {showMetricEvents && hoveredMetricEvent && Number.isFinite(hoverValueLabels?.explosion?.top) ? (
                  <div
                    className="tv-cycle-chart__hover-value tv-cycle-chart__hover-value--explosion"
                    style={{
                      top: `${hoverValueLabels.explosion.top}px`,
                      left: `${hoverValueLabels.explosion.left}px`,
                    }}
                  >
                    爆破 {formatMetric(hoverValueLabels.explosion.value)}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export default OtcCycleChart;
