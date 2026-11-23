// server/routes/public.js
const express = require('express');
const router = express.Router();
const { Op } = require('sequelize');
const { Coin, DailyMetric } = require('../models');
const dataRoutes = require('./data');
const { verifyToken, requireAdmin } = require('../middleware/auth');
const { getSystemSettings } = require('../utils/settings');
const { buildPeriodRiskNotes } = require('../utils/periodRiskNotes');
const { buildDateVersionWhere, getLatestMetricVersionForDate } = require('../utils/dailyMetrics');

// 公开接口：获取注册状态
router.get('/registration-status', async (req, res) => {
  try {
    const settings = await getSystemSettings();
    return res.json({ registrationEnabled: settings.registrationEnabled });
  } catch (error) {
    console.error('获取注册状态失败:', error);
    return res.status(500).json({ error: '获取注册状态失败' });
  }
});

const CRYPTO_SYMBOLS = [
  'BTC', 'ETH', 'BNB', 'SOL', 'DOGE', 'LTC', 'LDO', 'CRV', 'LINK', 'ADA', 'UNI',
  'ONDO', 'AAVE', 'AVAX', 'PEPE', 'SUI', 'SEI', 'WLD', 'HYPE', 'TRUMP', 'PUMP', 'ZEC'
];

function formatTimestamp(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

async function getPreviousDateWithData(currentDate) {
  try {
    const previousMetric = await DailyMetric.findOne({
      where: {
        date: { [Op.lt]: currentDate }
      },
      attributes: ['date'],
      order: [['date', 'DESC']],
      raw: true
    });

    return previousMetric ? previousMetric.date : null;
  } catch (error) {
    console.error('[PUBLIC_PREVIOUS_DATE] Error finding previous date:', error);
    return null;
  }
}

router.get('/top-otc-crypto', verifyToken, requireAdmin, async (req, res) => {
  try {
    const latestMetricDateEntry = await DailyMetric.findOne({
      attributes: ['date', 'timestamp', 'time_precision'],
      order: [['date', 'DESC'], ['timestamp', 'DESC'], ['id', 'DESC']],
      raw: true
    });

    if (!latestMetricDateEntry || !latestMetricDateEntry.date) {
      return res.status(404).json({ success: false, error: 'No metrics data found' });
    }

    const latestDate = latestMetricDateEntry.date;
    const latestVersionWhere = buildDateVersionWhere(latestDate, latestMetricDateEntry);
    const metricsRaw = await DailyMetric.findAll({
      where: {
        ...latestVersionWhere,
        otc_index: { [Op.ne]: null }
      },
      include: [{
        model: Coin,
        as: 'coin',
        attributes: ['id', 'symbol', 'name'],
        where: { symbol: CRYPTO_SYMBOLS },
        required: true
      }],
      order: [['timestamp', 'DESC'], ['id', 'DESC']]
    });

    // 每个币种只取同日最新一条，防止同日多版本（如 timestamp=null）导致同一币种重复霸榜
    const latestByCoin = new Map();
    for (const metric of metricsRaw) {
      if (!latestByCoin.has(metric.coin_id)) {
        latestByCoin.set(metric.coin_id, metric);
      }
    }
    const metrics = Array.from(latestByCoin.values())
      .sort((a, b) => Number(b.otc_index) - Number(a.otc_index))
      .slice(0, 5);

    const previousDate = await getPreviousDateWithData(latestDate);
    const previousExplosionMap = new Map();
    if (previousDate && metrics.length > 0) {
      const previousVersion = await getLatestMetricVersionForDate(previousDate);
      const previousMetrics = await DailyMetric.findAll({
        where: {
          ...buildDateVersionWhere(previousDate, previousVersion),
          coin_id: metrics.map(metric => metric.coin_id)
        },
        attributes: ['coin_id', 'explosion_index'],
        order: [['timestamp', 'DESC'], ['id', 'DESC']],
        raw: true
      });
      previousMetrics.forEach(metric => {
        if (!previousExplosionMap.has(metric.coin_id)) {
          previousExplosionMap.set(metric.coin_id, metric.explosion_index);
        }
      });
    }

    const calculatePeriodQuality = dataRoutes.calculatePeriodQuality;
    const items = await Promise.all(metrics.map(async (metric) => {
      const periodQuality = typeof calculatePeriodQuality === 'function'
        ? await calculatePeriodQuality(metric.coin_id)
        : null;
      const timestamp = formatTimestamp(metric.timestamp);
      const previousExplosionIndex = previousExplosionMap.has(metric.coin_id)
        ? previousExplosionMap.get(metric.coin_id)
        : null;

      return {
        symbol: metric.coin?.symbol || null,
        name: metric.coin?.name || metric.coin?.symbol || null,
        otc_index: metric.otc_index,
        explosion_index: metric.explosion_index,
        previous_explosion_index: previousExplosionIndex,
        period_quality: periodQuality,
        risk_notes: buildPeriodRiskNotes(metric),
        time: timestamp || metric.date,
        date: metric.date,
        timestamp: timestamp
      };
    }));

    res.json({
      success: true,
      date: latestDate,
      count: items.length,
      items
    });
  } catch (error) {
    // 仅回传通用错误信息，避免把内部实现细节暴露给客户端
    console.error('[PUBLIC_TOP_OTC] Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch top OTC crypto' });
  }
});

router.get('/bottom-otc-crypto', verifyToken, requireAdmin, async (req, res) => {
  try {
    const latestMetricDateEntry = await DailyMetric.findOne({
      attributes: ['date', 'timestamp', 'time_precision'],
      order: [['date', 'DESC'], ['timestamp', 'DESC'], ['id', 'DESC']],
      raw: true
    });

    if (!latestMetricDateEntry || !latestMetricDateEntry.date) {
      return res.status(404).json({ success: false, error: 'No metrics data found' });
    }

    const latestDate = latestMetricDateEntry.date;
    const latestVersionWhere = buildDateVersionWhere(latestDate, latestMetricDateEntry);
    const metricsRaw = await DailyMetric.findAll({
      where: {
        ...latestVersionWhere,
        otc_index: { [Op.ne]: null }
      },
      include: [{
        model: Coin,
        as: 'coin',
        attributes: ['id', 'symbol', 'name'],
        where: { symbol: CRYPTO_SYMBOLS },
        required: true
      }],
      order: [['timestamp', 'DESC'], ['id', 'DESC']]
    });

    const latestByCoin = new Map();
    for (const metric of metricsRaw) {
      if (!latestByCoin.has(metric.coin_id)) {
        latestByCoin.set(metric.coin_id, metric);
      }
    }
    const metrics = Array.from(latestByCoin.values())
      .sort((a, b) => Number(a.otc_index) - Number(b.otc_index))
      .slice(0, 5);

    const previousDate = await getPreviousDateWithData(latestDate);
    const previousExplosionMap = new Map();
    if (previousDate && metrics.length > 0) {
      const previousVersion = await getLatestMetricVersionForDate(previousDate);
      const previousMetrics = await DailyMetric.findAll({
        where: {
          ...buildDateVersionWhere(previousDate, previousVersion),
          coin_id: metrics.map(metric => metric.coin_id)
        },
        attributes: ['coin_id', 'explosion_index'],
        order: [['timestamp', 'DESC'], ['id', 'DESC']],
        raw: true
      });
      previousMetrics.forEach(metric => {
        if (!previousExplosionMap.has(metric.coin_id)) {
          previousExplosionMap.set(metric.coin_id, metric.explosion_index);
        }
      });
    }

    const calculatePeriodQuality = dataRoutes.calculatePeriodQuality;
    const items = await Promise.all(metrics.map(async (metric) => {
      const periodQuality = typeof calculatePeriodQuality === 'function'
        ? await calculatePeriodQuality(metric.coin_id)
        : null;
      const timestamp = formatTimestamp(metric.timestamp);
      const previousExplosionIndex = previousExplosionMap.has(metric.coin_id)
        ? previousExplosionMap.get(metric.coin_id)
        : null;

      return {
        symbol: metric.coin?.symbol || null,
        name: metric.coin?.name || metric.coin?.symbol || null,
        otc_index: metric.otc_index,
        explosion_index: metric.explosion_index,
        previous_explosion_index: previousExplosionIndex,
        period_quality: periodQuality,
        risk_notes: buildPeriodRiskNotes(metric),
        time: timestamp || metric.date,
        date: metric.date,
        timestamp: timestamp
      };
    }));

    res.json({
      success: true,
      date: latestDate,
      count: items.length,
      items
    });
  } catch (error) {
    // 同上：只回传通用错误信息
    console.error('[PUBLIC_BOTTOM_OTC] Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch bottom OTC crypto' });
  }
});

module.exports = router;
