const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

class AdminDateRecordError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'AdminDateRecordError';
    this.statusCode = statusCode;
  }
}

function normalizeDateParam(date) {
  if (typeof date !== 'string' || !DATE_PATTERN.test(date)) {
    throw new AdminDateRecordError('日期格式无效，应为 YYYY-MM-DD');
  }

  return date;
}

function parseDateParts(date) {
  const [year, month, day] = normalizeDateParam(date).split('-').map(Number);
  const timestamp = new Date(year, month - 1, day);

  if (
    timestamp.getFullYear() !== year ||
    timestamp.getMonth() !== month - 1 ||
    timestamp.getDate() !== day
  ) {
    throw new AdminDateRecordError('日期无效');
  }

  return { year, month, day };
}

function normalizeTimePrecision(timePrecision) {
  if (timePrecision === 'day' || timePrecision === 'hour' || timePrecision === 'minute') {
    return timePrecision;
  }

  throw new AdminDateRecordError('时间精度无效，应为 day、hour 或 minute');
}

function parseTimeForPrecision(time, timePrecision) {
  if (timePrecision === 'day') {
    return { hour: 0, minute: 0 };
  }

  if (typeof time !== 'string' || time.trim() === '') {
    throw new AdminDateRecordError('小时或分钟精度需要提供时间');
  }

  const trimmedTime = time.trim();

  if (timePrecision === 'hour') {
    const match = trimmedTime.match(/^(\d{1,2})(?::00)?$/);
    if (!match) {
      throw new AdminDateRecordError('小时精度时间格式应为 HH 或 HH:00');
    }

    const hour = Number.parseInt(match[1], 10);
    if (hour < 0 || hour > 23) {
      throw new AdminDateRecordError('小时必须在 0 到 23 之间');
    }

    return { hour, minute: 0 };
  }

  const match = trimmedTime.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    throw new AdminDateRecordError('分钟精度时间格式应为 HH:mm');
  }

  const hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);

  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new AdminDateRecordError('时间必须在 00:00 到 23:59 之间');
  }

  return { hour, minute };
}

function parseDateTimeUpdate({ date, time, timePrecision }) {
  const normalizedDate = normalizeDateParam(date);
  const normalizedPrecision = normalizeTimePrecision(timePrecision);
  const { year, month, day } = parseDateParts(normalizedDate);
  const { hour, minute } = parseTimeForPrecision(time, normalizedPrecision);

  return {
    date: normalizedDate,
    timestamp: new Date(year, month - 1, day, hour, minute, 0, 0),
    time_precision: normalizedPrecision,
  };
}

async function getDateRecordSummary(models, date) {
  const normalizedDate = normalizeDateParam(date);
  const [dailyMetrics, liquidityOverviews, trendingCoins, optionTunings] = await Promise.all([
    models.DailyMetric.count({ where: { date: normalizedDate } }),
    models.LiquidityOverview.count({ where: { date: normalizedDate } }),
    models.TrendingCoin.count({ where: { date: normalizedDate } }),
    models.OptionTuning?.count ? models.OptionTuning.count({ where: { date: normalizedDate } }) : 0,
  ]);

  const counts = {
    dailyMetrics,
    liquidityOverviews,
    trendingCoins,
    total: dailyMetrics + liquidityOverviews + trendingCoins + optionTunings,
  };
  if (models.OptionTuning?.count) {
    counts.optionTunings = optionTunings;
  }

  return {
    date: normalizedDate,
    counts,
  };
}

async function updateDateRecordTime(models, { date, time, timePrecision, transaction }) {
  const parsed = parseDateTimeUpdate({ date, time, timePrecision });
  const updatePayload = {
    timestamp: parsed.timestamp,
    time_precision: parsed.time_precision,
  };

  const [dailyMetrics, liquidityOverviews, trendingCoins, optionTunings] = await Promise.all([
    models.DailyMetric.update(updatePayload, { where: { date: parsed.date }, transaction }),
    models.LiquidityOverview.update(updatePayload, { where: { date: parsed.date }, transaction }),
    models.TrendingCoin.update(updatePayload, { where: { date: parsed.date }, transaction }),
    models.OptionTuning?.update
      ? models.OptionTuning.update(updatePayload, { where: { date: parsed.date }, transaction })
      : [0],
  ]);

  const optionTuningsCount = optionTunings[0] || 0;
  const updated = {
    dailyMetrics: dailyMetrics[0] || 0,
    liquidityOverviews: liquidityOverviews[0] || 0,
    trendingCoins: trendingCoins[0] || 0,
    total: (dailyMetrics[0] || 0) + (liquidityOverviews[0] || 0) + (trendingCoins[0] || 0) + optionTuningsCount,
  };
  if (models.OptionTuning?.update) {
    updated.optionTunings = optionTuningsCount;
  }

  return {
    date: parsed.date,
    timestamp: parsed.timestamp,
    timePrecision: parsed.time_precision,
    updated,
  };
}

/**
 * BtcPricePoints.daily_metric_id 是 NOT NULL 外键且没有 ON DELETE 级联，
 * 直接删 DailyMetrics 会触发外键约束让整个事务回滚。
 * 删除当天 DailyMetrics 之前，先清掉挂在这些指标上的价格点。
 */
async function deleteBtcPricePointsForDate(models, date, transaction) {
  const BtcPricePointModel = models.BtcPricePoint;
  if (!BtcPricePointModel?.destroy || !models.DailyMetric?.findAll) return 0;

  const metrics = await models.DailyMetric.findAll({
    where: { date },
    attributes: ['id'],
    transaction,
    raw: true,
  });
  const metricIds = metrics.map(metric => metric.id).filter(id => id !== undefined && id !== null);
  if (metricIds.length === 0) return 0;

  return BtcPricePointModel.destroy({
    where: { daily_metric_id: metricIds },
    transaction,
  });
}

async function deleteDateRecords(models, { date, transaction }) {
  const normalizedDate = normalizeDateParam(date);
  const btcPricePoints = await deleteBtcPricePointsForDate(models, normalizedDate, transaction);
  const [dailyMetrics, liquidityOverviews, trendingCoins, optionTunings] = await Promise.all([
    models.DailyMetric.destroy({ where: { date: normalizedDate }, transaction }),
    models.LiquidityOverview.destroy({ where: { date: normalizedDate }, transaction }),
    models.TrendingCoin.destroy({ where: { date: normalizedDate }, transaction }),
    models.OptionTuning?.destroy
      ? models.OptionTuning.destroy({ where: { date: normalizedDate }, transaction })
      : 0,
  ]);

  const deleted = {
    dailyMetrics,
    liquidityOverviews,
    trendingCoins,
    btcPricePoints,
    total: dailyMetrics + liquidityOverviews + trendingCoins + btcPricePoints + optionTunings,
  };
  if (models.OptionTuning?.destroy) {
    deleted.optionTunings = optionTunings;
  }

  return {
    date: normalizedDate,
    deleted,
  };
}

module.exports = {
  AdminDateRecordError,
  deleteDateRecords,
  getDateRecordSummary,
  normalizeDateParam,
  parseDateTimeUpdate,
  updateDateRecordTime,
};
