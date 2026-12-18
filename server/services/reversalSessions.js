/** Closed daily bars for continuous markets and known US regular sessions only. */
const DAY = 86400000;
const US_SYMBOLS = new Set('^IXIC ^NDX ^GSPC SPY ASHR CRCL AAOI AAPL AMZN BABA COIN GOOG MSFT NVDA ORCL PLTR SNDK TSLA GLD SLV HOOD MU USO AXTI'.split(' '));
const nyHour = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' });
const midnight = time => Math.floor(time / DAY) * DAY;
const weekday = time => new Date(time).getUTCDay();

// Gregorian Easter (Meeus/Jones/Butcher), for the Good Friday closure.
function goodFriday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - c % 4) % 7;
  const base = h + l - 7 * Math.floor((a + 11 * h + 22 * l) / 451) + 114;
  return Date.UTC(year, Math.floor(base / 31) - 1, base % 31 - 1);
}

const years = new Map();
function calendar(year) {
  if (!years.has(year)) {
    const nth = (month, dow, n) => {
      const first = Date.UTC(year, month - 1, 1);
      return first + ((dow - weekday(first) + 7) % 7 + (n - 1) * 7) * DAY;
    };
    const observed = (month, day) => {
      const date = Date.UTC(year, month - 1, day);
      if (weekday(date) === 0) return date + DAY;
      return weekday(date) === 6 && month !== 1 ? date - DAY : date;
    };
    const mayEnd = Date.UTC(year, 4, 31);
    const thanksgiving = nth(11, 4, 4);
    const closed = new Set([observed(1, 1), nth(1, 1, 3), nth(2, 1, 3), goodFriday(year),
      mayEnd - ((weekday(mayEnd) + 6) % 7) * DAY, observed(7, 4), nth(9, 1, 1), thanksgiving,
      observed(12, 25), Date.UTC(2025, 0, 9), Date.UTC(2018, 11, 5)]);
    if (year >= 2022) closed.add(observed(6, 19));
    const short = new Set([Date.UTC(year, 6, 3), thanksgiving + DAY, Date.UTC(year, 11, 24)]);
    years.set(year, { closed, short });
  }
  return years.get(year);
}

function usOpen(day) {
  const utcOffset = 12 - Number(nyHour.format(day + 12 * 3600000));
  return day + (9.5 + utcOffset) * 3600000;
}

function usClose(day) {
  const { closed, short } = calendar(new Date(day).getUTCFullYear());
  if ([0, 6].includes(weekday(day)) || closed.has(day)) return null;
  return usOpen(day) + (short.has(day) ? 3.5 : 6.5) * 3600000;
}

/** Resolve the last expected session and validate the source before using volumes. */
function dailySessions(mapping) {
  if (!mapping?.enabled) return null;
  if (mapping.market.startsWith('binance_')) {
    return { close: row => Date.parse(row.close_time), expected: time => midnight(time + 1) - 1 };
  }
  if (mapping.market !== 'yahoo_finance' || !US_SYMBOLS.has(mapping.trading_symbol)) return null;
  return {
    close: row => usClose(midnight(Date.parse(row.open_time))),
    hourClose(row, at) {
      const open = Date.parse(row.open_time);
      const day = midnight(open);
      const end = usClose(day);
      const start = usOpen(day);
      if (!end || open < start || open >= end) return null;
      // Yahoo stores a nominal hour for the last 30 minutes. Once the session
      // ends, the preceding bar can still be under an hour old but is not the close.
      const close = Math.min(Date.parse(row.close_time), end);
      if (at >= end && (open !== end - 1800000 || close !== end)) return null;
      return close;
    },
    expected(time) {
      if (!Number.isFinite(time)) return null;
      for (let day = midnight(time); day >= time - 10 * DAY; day -= DAY) {
        const close = usClose(day);
        if (close && close <= time) return close;
      }
      return null;
    },
  };
}

/** Regular Yahoo hourly opens grouped into a UTC 4h bucket, including short sessions. */
function usBucketHours(row) {
  if (row.market !== 'yahoo_finance' || row.interval !== '4h' || !US_SYMBOLS.has(row.trading_symbol)) return null;
  const open = new Date(row.open_time).getTime();
  const day = midnight(open);
  const end = Math.min(usClose(day), open + 4 * 3600000);
  const hours = [];
  for (let hour = usOpen(day); hour < end; hour += 3600000) {
    if (hour >= open) hours.push(hour);
  }
  return hours;
}

/** Supply actual US close boundaries without changing the chart's candle timestamps. */
function volumeSessionTimes(row) {
  if (row.market !== 'yahoo_finance' || !US_SYMBOLS.has(row.trading_symbol)) return {};
  const sessions = dailySessions({ enabled: true, market: row.market, trading_symbol: row.trading_symbol });
  const end = sessions.close(row);
  if (!end) return { volumeCloseTime: null };
  if (row.interval === '1d') {
    return {
      volumeCloseTime: new Date(end).toISOString(),
      previousSessionCloseTime: new Date(sessions.expected(end - 1)).toISOString(),
    };
  }
  const open = new Date(row.open_time).getTime();
  let close = Math.min(new Date(row.close_time).getTime(), end);
  if (row.interval === '4h') {
    // Yahoo groups :30 hourly opens by UTC bucket. The last component of
    // 12:00–16:00 ends at 16:30, unless the regular session ends first.
    const lastHour = usBucketHours(row).at(-1);
    if (lastHour == null) return { volumeCloseTime: null };
    close = Math.min(lastHour + 3600000, end);
  }
  const times = { volumeCloseTime: close > open ? new Date(close).toISOString() : null };
  if (row.interval === '1h' || row.interval === '4h') {
    const start = usOpen(midnight(open));
    const first = row.interval === '4h' ? Math.floor(start / 14400000) * 14400000 : start;
    // 只有开盘第一根才允许承接前一交易日的最终成交量。
    times.previousSessionCloseTime = open === first ? new Date(sessions.expected(end - 1)).toISOString() : null;
  }
  return times;
}

module.exports = { dailySessions, usBucketHours, volumeSessionTimes };
