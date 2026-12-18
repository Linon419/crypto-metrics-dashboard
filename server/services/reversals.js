/** Read-only reversal snapshots. Times are exchange close or metric publication times. */
const { Op } = require('sequelize');

const db = require('../models');
const { resolveEffectiveKlineMapping } = require('../utils/coinKlineMappings');
const { dailySessions } = require('./reversalSessions');
const { getQualityHistoryMapForCoins } = require('../utils/periodQualityEvaluation');

const DAY = 86400000;
const HOUR = 3600000;
const isoDate = time => new Date(time).toISOString().slice(0, 10);
const change = (value, base) => Number.isFinite(value) && base > 0 ? 100 * (value - base) / base : null;

function publication(metric) {
  if (!metric.timestamp || !['minute', 'hour'].includes(metric.time_precision)) return null;
  const time = Date.parse(metric.timestamp);
  return Number.isFinite(time) ? time : null;
}

function connected(row, prev) {
  return Number.isFinite(prev?.explosion_index) && Number.isFinite(row.explosion_index)
    && Date.parse(row.date) - Date.parse(prev.date) <= 7 * DAY;
}

function isTurn(row, prev) {
  return connected(row, prev) && prev.explosion_index < 0 && row.explosion_index >= 0;
}

function volumeSeries(daily, sessions, cutoff) {
  if (!sessions) return [];
  const rows = daily.map(bar => ({ ...bar, at: sessions.close(bar) }))
    .filter(bar => bar.at && bar.at <= cutoff && Date.parse(bar.updatedAt) >= bar.at
      && Number.isFinite(bar.volume) && bar.volume > 0);
  let streak = 0;
  return rows.map((bar, index) => {
    const prior = rows[index - 1];
    streak = prior && prior.at === sessions.expected(bar.at - 1) ? streak + 1 : 0;
    const result = { at: bar.at, close: bar.close_price, volume: bar.volume };
    for (const n of [7, 30]) {
      const window = rows.slice(Math.max(0, index - n), index);
      const mean = streak >= n ? window.reduce((sum, row) => sum + row.volume, 0) / n : null;
      result[`ma${n}`] = mean;
      result[`ratio${n}`] = mean > 0 ? bar.volume / mean : null;
      result[`break${n}`] = result[`ratio${n}`] > 1 && bar.close_price > Math.max(...window.map(row => row.high_price));
    }
    if (prior && result.ratio7 !== null) {
      const direction = bar.close_price - prior.close_price;
      result.label = (result.ratio7 > 1 ? '放量' : result.ratio7 < 1 ? '缩量' : '平量')
        + (direction > 0 ? '上涨' : direction < 0 ? '下跌' : '持平');
    }
    if (result.ratio7 !== null && streak >= 8) {
      const mean = rows.slice(index - 8, index - 1).reduce((sum, row) => sum + row.volume, 0) / 7;
      if (mean > 0 && result.ratio7 > 1) result.trend = prior.volume > mean ? '连续放量' : '首次放量';
      if (prior.volume > mean && result.ratio7 < 1 && bar.volume <= prior.volume / 2) result.trend = '放量后快速缩量';
    }
    return result;
  });
}

function analyze({ coin, mapping, metrics, daily, hourly }, cutoff) {
  const sessions = dailySessions(mapping);
  const days = volumeSeries(daily, sessions, cutoff);
  const byClose = new Map(days.map(day => [day.at, day]));
  const volumeAt = time => byClose.get(sessions?.expected(time)) ?? null;
  const events = [];
  let lastTurn = null;
  let nodes = [];
  let state = null;
  let anchor = null;
  let active = false;
  let transitions = [];
  let risks = [];
  let declines = 0;
  let cursor = 0;
  function transition(label, event) {
    if (label === state) return;
    state = label;
    transitions.push({ ...event, label, anchor: anchor.date });
  }
  function consumeCloses(through) {
    while (cursor < days.length && days[cursor].at <= through) {
      const day = days[cursor++];
      if ((!day.break7 && !day.break30) || day.at < Date.parse(metrics[0].date)) continue;
      const event = { at: day.at, date: isoDate(day.at), layer: 'volume', label: day.break30 ? '突破30日' : '突破7日', volume: day };
      events.push(event);
      if (day.break7 && active && anchor.at !== null && day.at > anchor.at) transition('量价确认', event);
    }
  }
  for (const [index, row] of metrics.entries()) {
    const previous = metrics[index - 1];
    const gap = !connected(row, previous);
    const prev = gap ? null : previous;
    if (gap) lastTurn = null;
    const at = publication(row);
    consumeCloses(at ?? Date.parse(row.date));
    const phase = row.entry_exit_type;
    const newPhase = phase !== prev?.entry_exit_type || row.entry_exit_day === 1;
    const event = { date: row.date, at, otc: row.otc_index, explosion: row.explosion_index };
    if (newPhase && ['entry', 'exit'].includes(phase) && (prev || row.entry_exit_day === 1)) {
      events.push({ ...event, layer: phase, label: phase === 'entry' ? '进场' : '退场' });
    }
    if (prev?.explosion_index >= 200 && Number.isFinite(row.explosion_index) && row.explosion_index < 200) {
      events.push({ ...event, layer: 'drop', label: '‼ 跌破200' });
    }
    if (gap || (phase === 'exit' && newPhase) || !['exit', 'entry'].includes(phase)) {
      risks = [];
      declines = 0;
      nodes = [];
      transitions = [];
      active = false;
      state = null;
      anchor = null;
    }
    if (active && phase === 'entry') {
      transition('正式进场', event);
      active = false;
    } else if (active && row.explosion_index < 0) {
      transition('改善失效', event);
      events.push({ ...event, label: state, layer: 'failure' });
      active = false;
    } else if (active && [row.otc_index, row.explosion_index, prev?.otc_index, prev?.explosion_index].every(Number.isFinite)) {
      if (row.otc_index < prev.otc_index && row.explosion_index < prev.explosion_index) {
        transition('改善走弱', event);
      } else if (state !== '量价确认' && row.otc_index > prev.otc_index && row.explosion_index > prev.explosion_index) {
        transition('动能增强', event);
      }
    }
    // Failure ends confirmation, but keep gathering downside evidence until another turn.
    if (anchor && lastTurn === anchor && phase === 'exit' && !isTurn(row, prev)) {
      const addRisk = (label, threshold) => {
        if (!risks.some(r => r.label === label)) risks.push({ ...event, label, threshold, anchor: anchor.date });
      };
      const valid = Number.isFinite(row.otc_index) && Number.isFinite(prev?.otc_index);
      declines = valid && row.otc_index < prev.otc_index ? declines + 1 : 0;
      if (Number.isFinite(row.otc_index) && row.otc_index < anchor.previousOtc) {
        addRisk('跌破前一转正节点', anchor.previousOtc);
      }
      if (declines >= 3) {
        addRisk('场外连续三期下降');
        if (state === '改善失效' && row.explosion_index < 0) addRisk('撤离增强');
      }
    }
    if (!isTurn(row, prev)) continue;
    // The comparison crosses phases; only the active tracking timeline resets.
    const prior = lastTurn;
    const price = at === null ? null : hourly.findLast(bar => {
      const close = sessions?.hourClose ? sessions.hourClose(bar, at) : Date.parse(bar.close_time);
      return Number.isFinite(close) && close <= at && at - close < HOUR && Date.parse(bar.updatedAt) >= close;
    })?.close_price ?? null;
    const otc = row.otc_index;
    const delta = change(otc, prior?.otc);
    const label = delta === null ? '基准' : delta > 0 ? '改善' : delta < 0 ? '劣化' : '持平';
    const node = {
      date: row.date, at, otc, label, change: delta, price, priceChange: change(price, prior?.price),
      explosion: row.explosion_index, before: prev.explosion_index, previousDate: prior?.date,
      previousOtc: prior?.otc, previousPrice: prior?.price,
      volume: at === null ? null : volumeAt(at),
    };
    lastTurn = node;
    if (phase !== 'exit') continue;
    nodes.push(node);
    declines = 0;
    if (label === '改善') {
      risks = [];
      anchor = node;
      transitions = [];
      active = true;
      state = null;
      transition('发现改善', event);
    }
    events.push({ ...node, layer: 'nodes' });
  }
  const stale = Date.parse(isoDate(cutoff)) - Date.parse(metrics.at(-1).date) > 7 * DAY;
  if (stale) active = false;
  consumeCloses(cutoff);
  return {
    ...(stale ? { anchor: null, transitions: [], risks: [], state: null } : { anchor, transitions, risks, state }),
    symbol: coin.symbol, market: mapping?.market, tradingSymbol: mapping?.trading_symbol,
    date: metrics.at(-1).date, timestamp: metrics.at(-1).timestamp ? new Date(metrics.at(-1).timestamp).toISOString() : null, cutoff,
    nodes, events, volume: volumeAt(cutoff), volumeSupported: Boolean(sessions),
  };
}

// Batch the exact sources and time windows. Never fetch a year of hourly bars per coin.
async function loadBars(groups, interval, windows) {
  for (let i = 0; i < windows.length; i += 80) {
    const bars = await db.CoinKline.findAll({
      attributes: ['coin_id', 'open_time', 'close_time', 'updatedAt', 'high_price', 'close_price', 'volume'],
      where: { interval, [Op.or]: windows.slice(i, i + 80) },
      order: [['close_time', 'ASC']], raw: true,
    });
    for (const bar of bars) groups.get(bar.coin_id)[interval === '1d' ? 'daily' : 'hourly'].push(bar);
  }
}

/** Replay up to the selected version, or include closed bars through now for live tracking. */
async function getReversals(date) {
  const now = Date.now();
  const version = await db.DailyMetric.findOne({
    attributes: ['date', 'timestamp', 'time_precision'], where: date ? { date } : {},
    order: [['date', 'DESC'], ['timestamp', 'DESC'], ['id', 'DESC']], raw: true,
  });
  if (!version) return { date, items: [] };
  const cutoff = date ? Math.min(now, publication(version) ?? Date.parse(date)) : now;
  const publishedThrough = new Date(Math.min(now, Date.parse(version.timestamp) || cutoff));
  const current = await db.DailyMetric.findAll({
    where: { date: version.date, timestamp: version.timestamp ? new Date(version.timestamp) : null }, attributes: ['coin_id'],
    include: [{ model: db.Coin, as: 'coin', attributes: ['id', 'symbol'], required: true }],
  });
  const ids = current.map(row => row.coin_id);
  const history = await getQualityHistoryMapForCoins(ids, { upToDate: version.date, publishedThrough, limitDays: 0 });
  const mappings = await db.CoinKlineMapping.findAll({ where: { coin_id: ids }, raw: true });
  const groups = new Map();
  const daily = [];
  const hourly = [];
  for (const { coin } of current) {
    const metrics = (history.get(coin.id) || []).filter(row => (publication(row) ?? 0) <= cutoff).reverse();
    if (metrics.at(-1)?.date !== version.date || groups.has(coin.id)) continue;
    const mapping = resolveEffectiveKlineMapping(coin, mappings.find(row => row.coin_id === coin.id));
    groups.set(coin.id, { coin, metrics, mapping, daily: [], hourly: [] });
    if (!mapping?.enabled) continue;
    const source = { coin_id: coin.id, trading_symbol: mapping.trading_symbol, market: mapping.market };
    const start = Date.parse(metrics[0].date);
    if (dailySessions(mapping)) {
      daily.push({ ...source, open_time: { [Op.between]: [new Date(start - 60 * DAY), new Date(cutoff)] } });
    }
    metrics.forEach((row, i) => {
      const time = publication(row);
      if (time !== null && isTurn(row, metrics[i - 1])) {
        hourly.push({ ...source, open_time: { [Op.between]: [new Date(time - 2 * HOUR), new Date(time)] } });
      }
    });
  }
  await loadBars(groups, '1d', daily);
  await loadBars(groups, '1h', hourly);
  return { date: version.date, items: Array.from(groups.values(), group => analyze(group, cutoff)) };
}

module.exports = { getReversals };
