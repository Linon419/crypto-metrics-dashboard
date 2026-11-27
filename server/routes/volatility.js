const express = require('express');
const { Op } = require('sequelize');
const db = require('../models');
const {
  aggregateDvolCandles,
  buildBtcVolatilityHistory,
  buildBtcVolatilitySnapshot,
  calculateDailyIvFromDvol,
  calculateDailyRv,
  calculateAtr,
  classifyVolatilityComparison,
  fetchBinanceAtmOptionIv,
  fetchBinanceDailyKlines,
  parseResolutionSeconds,
} = require('../utils/btcVolatility');

const CACHE_TTL_MS = 60 * 1000;
const HISTORY_CACHE_MAX_ENTRIES = 64;
const DEFAULT_LOOKBACK_HOURS = 24 * 30;
const MIN_LOOKBACK_HOURS = 6;
const MAX_LOOKBACK_HOURS = 24 * 120;
const DEFAULT_HISTORY_RESOLUTION = '60';
// 只放行 Deribit 直接支持或能整除聚合的粒度：
// 例如 61 既不是直连粒度也无法按 60 聚合，会退化成 1 秒粒度拉取最多 120 天
const SUPPORTED_HISTORY_RESOLUTIONS = ['60', '300', '900', '1800', '3600', '14400', '43200', '86400', '1D'];

const INTERVAL_SECONDS_MAP = Object.freeze({
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
});

function formatUpstreamError(error) {
  const msg = String(error?.message || error || '');
  if (msg.includes('system_maintenance') || msg.includes('11051')) {
    return 'Deribit 接口正在系统维护 (503 system_maintenance)';
  }
  return msg || 'Failed to fetch BTC volatility';
}

function normalizeLookbackHours(value) {
  const parsed = Number(value);
  const hours = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LOOKBACK_HOURS;
  return Math.min(Math.max(Math.floor(hours), MIN_LOOKBACK_HOURS), MAX_LOOKBACK_HOURS);
}

function normalizeHistoryResolution(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_HISTORY_RESOLUTION;
  const raw = String(value).trim();
  const canonical = raw.toLowerCase() === '1d' ? '1D' : raw;
  return SUPPORTED_HISTORY_RESOLUTIONS.includes(canonical) ? canonical : null;
}

async function readStoredDvolCandlesFromDb({
  CoinKlineModel,
  resolution = '3600',
  lookbackHours = DEFAULT_LOOKBACK_HOURS,
  now = Date.now(),
} = {}) {
  if (!CoinKlineModel?.findAll) return null;

  const targetSeconds = parseResolutionSeconds(resolution);
  // 仅选用粒度不粗于目标分辨率的本地存储周期，避免把日线伪装成 15m/1h
  const candidateIntervals = Object.entries(INTERVAL_SECONDS_MAP)
    .filter(([, sec]) => sec <= targetSeconds && targetSeconds % sec === 0)
    .sort((a, b) => b[1] - a[1])
    .map(([interval]) => interval);

  if (candidateIntervals.length === 0) return null;

  const startMs = now - lookbackHours * 60 * 60 * 1000;
  for (const interval of candidateIntervals) {
    const intervalSec = INTERVAL_SECONDS_MAP[interval] || targetSeconds;
    const expectedBars = Math.ceil((lookbackHours * 3600) / intervalSec) + 8;
    const queryLimit = Math.min(Math.max(expectedBars, 2000), 12000);

    // 按 open_time DESC 取最新一段，避免细粒度历史超限时截丢右侧最新 K 线造成图表断档
    const rows = await CoinKlineModel.findAll({
      where: {
        market: 'deribit_btc_dvol',
        interval,
        open_time: { [Op.gte]: new Date(startMs) },
      },
      order: [['open_time', 'DESC']],
      limit: queryLimit,
      raw: true,
    });
    if (!Array.isArray(rows) || rows.length === 0) continue;

    const rawCandles = [...rows]
      .sort((a, b) => new Date(a.open_time) - new Date(b.open_time))
      .map((row) => ({
        timestamp: new Date(row.open_time).toISOString(),
        open: Number(row.open_price),
        high: Number(row.high_price),
        low: Number(row.low_price),
        close: Number(row.close_price),
      }))
      .filter(c => [c.open, c.high, c.low, c.close].every(Number.isFinite));

    if (rawCandles.length === 0) continue;

    const aggregated = INTERVAL_SECONDS_MAP[interval] === targetSeconds
      ? rawCandles
      : aggregateDvolCandles(rawCandles, resolution);

    return {
      interval,
      candles: aggregated,
    };
  }

  return null;
}

async function readLatestStoredDvolClose(CoinKlineModel) {
  if (!CoinKlineModel?.findOne) return null;
  const row = await CoinKlineModel.findOne({
    where: { market: 'deribit_btc_dvol' },
    order: [['open_time', 'DESC']],
    raw: true,
  });
  const close = Number(row?.close_price);
  if (!row || !Number.isFinite(close) || close <= 0) return null;
  return {
    close,
    timestamp: new Date(row.close_time || row.open_time).toISOString(),
  };
}

function createVolatilityRouter({
  models = db,
  fetchImpl = global.fetch,
  nowProvider = Date.now,
} = {}) {
  const router = express.Router();

  let cache = {
    expiresAt: 0,
    data: null,
  };
  const historyCache = new Map();

  // 仅清理超出容量上限的最旧项，保留近期条目以便上游 503 维护时可作为 stale cache 回退
  function trimHistoryCache() {
    while (historyCache.size >= HISTORY_CACHE_MAX_ENTRIES) {
      const oldestKey = historyCache.keys().next().value;
      if (oldestKey === undefined) break;
      historyCache.delete(oldestKey);
    }
  }

  router.get('/btc', async (req, res) => {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const now = nowProvider();

    if (!forceRefresh && cache.data && cache.expiresAt > now) {
      return res.json({
        success: true,
        cached: true,
        data: cache.data,
      });
    }

    try {
      const data = await buildBtcVolatilitySnapshot({ now, fetchImpl });
      cache = {
        expiresAt: now + CACHE_TTL_MS,
        data,
      };

      return res.json({
        success: true,
        cached: false,
        data,
      });
    } catch (primaryError) {
      // 1. 如果内存里有上一轮快照，优先降级返回 stale 缓存，不让前端白屏报错
      if (cache.data) {
        return res.json({
          success: true,
          cached: true,
          isStale: true,
          data: {
            ...cache.data,
            isStale: true,
            fallbackReason: formatUpstreamError(primaryError),
          },
        });
      }

      // 2. 如果 Deribit + Binance 期权都不可达，尝试用 Binance 日线 RV + 本地数据库最近一根 VEGA (BTC-DVOL) K线兜底
      try {
        const storedDvol = await readLatestStoredDvolClose(models?.CoinKline);
        if (storedDvol) {
          const klines = await fetchBinanceDailyKlines({ fetchImpl });
          const atr = calculateAtr(klines);
          const latestKline = klines[klines.length - 1];
          const currentPrice = latestKline.close;
          const dailyRv = calculateDailyRv({ atr, currentPrice });
          const dailyIv = calculateDailyIvFromDvol(storedDvol.close);
          const fallbackSnapshot = {
            symbol: 'BTC',
            period: 14,
            currentPrice,
            atr,
            dailyRv,
            dvolAnnualizedPercent: storedDvol.close,
            dailyIv,
            comparison: classifyVolatilityComparison({ dailyRv, dailyIv }),
            isFallbackIv: true,
            isStale: true,
            fallbackReason: formatUpstreamError(primaryError),
            sources: {
              rv: 'Binance USD-M BTCUSDT 1d klines',
              iv: 'Local cached BTC-DVOL (Deribit 维护回退)',
            },
            timestamps: {
              generatedAt: new Date(now).toISOString(),
              latestKlineOpenTime: latestKline.openTime.toISOString(),
              latestKlineCloseTime: latestKline.closeTime.toISOString(),
              dvolTimestamp: storedDvol.timestamp,
            },
          };
          return res.json({
            success: true,
            cached: true,
            isStale: true,
            data: fallbackSnapshot,
          });
        }
      } catch {
        // 忽略二次兜底异常，走最终错误响应
      }

      console.error('Error fetching BTC volatility:', primaryError);
      return res.status(503).json({
        success: false,
        error: formatUpstreamError(primaryError),
      });
    }
  });

  router.get('/btc/history', async (req, res) => {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const lookbackHours = normalizeLookbackHours(req.query.lookbackHours);
    const resolution = normalizeHistoryResolution(req.query.resolution);

    if (!resolution) {
      return res.status(400).json({
        success: false,
        error: `不支持的 resolution，可选值：${SUPPORTED_HISTORY_RESOLUTIONS.join('、')}`,
      });
    }

    const cacheKey = `${lookbackHours}:${resolution}`;
    const now = nowProvider();
    const cached = historyCache.get(cacheKey);

    if (!forceRefresh && cached && cached.expiresAt > now) {
      return res.json({
        success: true,
        cached: true,
        data: cached.data,
      });
    }

    try {
      const data = await buildBtcVolatilityHistory({ now, lookbackHours, resolution, fetchImpl });
      trimHistoryCache();
      historyCache.set(cacheKey, {
        expiresAt: now + CACHE_TTL_MS,
        data,
      });

      return res.json({
        success: true,
        cached: false,
        data,
      });
    } catch (error) {
      const reason = formatUpstreamError(error);

      // 1. 内存 stale cache 回退
      if (cached?.data) {
        return res.json({
          success: true,
          cached: true,
          isStale: true,
          data: {
            ...cached.data,
            isStale: true,
            fallbackReason: reason,
          },
        });
      }

      // 2. 本地 SQLite 已持久化的 VEGA (deribit_btc_dvol) K线回退 + 拼接最新实时 Binance ATM IV 点
      try {
        const storedHistory = await readStoredDvolCandlesFromDb({
          CoinKlineModel: models?.CoinKline,
          resolution,
          lookbackHours,
          now,
        });
        let candles = storedHistory?.candles ? [...storedHistory.candles] : [];
        let fallbackSourceLabel = storedHistory
          ? `本地缓存 BTC-DVOL (${storedHistory.interval} 维护回退)`
          : 'Binance Options ATM IV (实时快照回退)';

        try {
          const livePoint = await fetchBinanceAtmOptionIv({ fetchImpl, now });
          const targetBucketMs = parseResolutionSeconds(resolution) * 1000;
          const bucketStartIso = new Date(Math.floor(now / targetBucketMs) * targetBucketMs).toISOString();
          const lastCandle = candles[candles.length - 1];
          if (!lastCandle || Date.parse(lastCandle.timestamp) < Date.parse(bucketStartIso)) {
            candles.push({
              timestamp: bucketStartIso,
              open: livePoint.open,
              high: livePoint.high,
              low: livePoint.low,
              close: livePoint.close,
            });
          }
          if (storedHistory) {
            fallbackSourceLabel = `本地 BTC-DVOL 历史 + Binance ATM IV 最新点（Deribit 维护中）`;
          }
        } catch {
          // 实时点补充失败时保留已读出的本地历史
        }

        if (candles.length > 0) {
          return res.json({
            success: true,
            cached: true,
            isStale: true,
            data: {
              symbol: 'BTC',
              source: fallbackSourceLabel,
              resolution: resolution.toLowerCase() === '1d' ? '1D' : resolution,
              sourceResolution: resolution,
              lookbackHours,
              isFallback: true,
              fallbackReason: reason,
              candles,
              timestamps: {
                generatedAt: new Date(now).toISOString(),
                firstCandleAt: candles[0]?.timestamp || null,
                lastCandleAt: candles[candles.length - 1]?.timestamp || null,
              },
            },
          });
        }
      } catch {
        // 忽略本地历史查询失败
      }

      console.error('Error fetching BTC volatility history:', error);
      return res.status(503).json({
        success: false,
        error: reason,
      });
    }
  });

  router.__volatilityCacheTestUtils = {
    clearCache() {
      cache = {
        expiresAt: 0,
        data: null,
      };
      historyCache.clear();
    },
  };

  return router;
}

const router = createVolatilityRouter();
router.createVolatilityRouter = createVolatilityRouter;

module.exports = router;
