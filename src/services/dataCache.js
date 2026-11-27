// src/services/dataCache.js
// 独立的纯 JS 缓存与会话事件常量模块（不引入 axios 等 ESM 依赖，便于 Redux slice 与 Jest 测试直接加载）

export const dataCache = {
  latestMetrics: null,
  lastFetchTime: 0,
  coinDetails: new Map(),
  allDatabaseData: null,
  lastDatabaseFetchTime: 0,
  favorites: null,
  lastFavoritesFetchTime: 0,
  btcVolatility: null,
  lastBtcVolatilityFetchTime: 0,
  btcVolatilityHistory: null,
  lastBtcVolatilityHistoryFetchTime: 0,
  btcVolatilityHistories: new Map(),
  btcOptionChain: null,
  lastBtcOptionChainFetchTime: 0,
  btcOptionStrategySetups: new Map(),
  coinKlines: new Map(),
  longTermOverview: null,
  lastLongTermOverviewFetchTime: 0,
};

export function resetDataCache() {
  dataCache.latestMetrics = null;
  dataCache.lastFetchTime = 0;
  dataCache.coinDetails.clear();
  dataCache.allDatabaseData = null;
  dataCache.lastDatabaseFetchTime = 0;
  dataCache.favorites = null;
  dataCache.lastFavoritesFetchTime = 0;
  dataCache.btcVolatility = null;
  dataCache.lastBtcVolatilityFetchTime = 0;
  dataCache.btcVolatilityHistory = null;
  dataCache.lastBtcVolatilityHistoryFetchTime = 0;
  dataCache.btcVolatilityHistories.clear();
  dataCache.btcOptionChain = null;
  dataCache.lastBtcOptionChainFetchTime = 0;
  dataCache.btcOptionStrategySetups.clear();
  dataCache.coinKlines.clear();
  dataCache.longTermOverview = null;
  dataCache.lastLongTermOverviewFetchTime = 0;
}

export const AUTH_SESSION_EVENT = 'cm-auth-session-changed';

export function dispatchAuthSessionEvent(detail) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(AUTH_SESSION_EVENT, { detail }));
  }
}
