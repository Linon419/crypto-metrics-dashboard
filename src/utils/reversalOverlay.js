/** Match annotations to their own source. Never use chart alignment for signal math. */
export const reversalLayers = {
  nodes: '关键节点', entry: '进场', exit: '退场', volume: '放量突破', failure: '改善失效', drop: '跌破200',
};

const colors = { entry: '#2563eb', exit: '#d97706', volume: '#0891b2', failure: '#dc2626', drop: '#be123c' };
const day = 86400000;

/** Plot prior N bars on the current bar. A source change restarts the window. */
export function volumeAverages(klines, interval, cutoff, warmup = []) {
  const windows = [[], []];
  const bars = [...warmup, ...klines].sort((a, b) => Date.parse(a.openTime) - Date.parse(b.openTime));
  const step = interval === '1d' ? day : interval === '4h' ? day / 6 : day / 24;
  let values = [];
  let previous;
  const reset = () => {
    // A line point colors its outgoing segment. Omitting points alone bridges gaps.
    for (const points of windows) {
      if (points.length) points.at(-1).color = 'transparent';
    }
    values = [];
  };
  for (const bar of bars) {
    const time = Date.parse(bar.openTime);
    if (!Number.isFinite(time) || time > cutoff) continue;
    const sameSource = previous && previous.market === bar.market && previous.tradingSymbol === bar.tradingSymbol;
    const priorTime = Date.parse(previous?.openTime);
    const newDay = Math.floor(time / day) !== Math.floor(priorTime / day);
    const checkStep = bar.market?.startsWith('binance_') || (bar.market === 'yahoo_finance'
      && interval !== '1d' && !newDay);
    const consecutive = sameSource && ((interval === '1d' || newDay) && 'previousSessionCloseTime' in bar
      ? Date.parse(previous.volumeCloseTime) === Date.parse(bar.previousSessionCloseTime)
      : !checkStep || time - priorTime === step);
    if (!consecutive) reset();
    for (const [i, n] of [7, 30].entries()) {
      if (values.length >= n && !warmup.includes(bar)) windows[i].push({ time: Math.floor(time / 1000),
        value: values.slice(-n).reduce((sum, v) => sum + v, 0) / n });
    }
    // The current candle may display prior averages, but contributes only once final.
    const close = Date.parse('volumeCloseTime' in bar ? bar.volumeCloseTime : bar.closeTime);
    const refreshed = bar.isClosed ?? (Date.parse(bar.updatedAt) >= close);
    const volume = Number(bar.volume);
    if (refreshed && close <= cutoff && close > time && Number.isFinite(volume) && volume > 0) {
      values = [...values.slice(-29), volume];
    } else {
      reset();
    }
    previous = bar;
  }
  return windows;
}

/** Group visible markers and hover evidence on the corresponding chart bar. */
export function buildReversalOverlay(klines, reversal, layers, interval) {
  const markers = [];
  const hover = new Map();
  if (!reversal?.events?.length) return { markers, hover };
  const bars = klines.filter(bar => bar.market === reversal.market && bar.tradingSymbol === reversal.tradingSymbol)
    .map(bar => ({ start: Date.parse(bar.openTime), end: Date.parse(bar.closeTime) }));
  for (const event of reversal.events) {
    if (!layers[event.layer] || (event.layer === 'nodes' && !['改善', '劣化'].includes(event.label))) continue;
    const bar = bars.find(b => Number.isFinite(event.at) ? event.at >= b.start && event.at <= b.end
      : interval === '1d' && new Date(b.start).toISOString().slice(0, 10) === event.date);
    if (!bar) continue;
    const time = Math.floor(bar.start / 1000);
    const below = ['改善', '进场'].includes(event.label);
    const change = Number.isFinite(event.change) ? ` ${event.change > 0 ? '+' : ''}${event.change.toFixed(2)}%` : '';
    markers.push({ time, text: event.label + change, color: colors[event.layer] || (below ? '#059669' : '#dc2626'),
      position: below ? 'belowBar' : 'aboveBar', shape: below ? 'arrowUp' : 'arrowDown' });
    if (!hover.has(time)) hover.set(time, []);
    hover.get(time).push(event);
  }
  return { markers, hover };
}
