// src/services/longTermApi.js
import { api, dataCache, callApiWithRetry } from './apiClient';

export const invalidateLongTermCache = () => {
  dataCache.longTermOverview = null;
  dataCache.lastLongTermOverviewFetchTime = 0;
};

export const fetchLongTermOverview = async ({
  refresh = false,
  sync = true,
  includeDisabled = false,
} = {}) => {
  const now = Date.now();
  const canUseCache = !refresh && !includeDisabled && dataCache.longTermOverview && (now - dataCache.lastLongTermOverviewFetchTime < 45 * 1000);
  if (canUseCache) {
    return dataCache.longTermOverview;
  }

  try {
    const params = {};
    if (refresh) params.refresh = '1';
    if (!sync) params.sync = '0';
    if (includeDisabled) params.includeDisabled = '1';

    const response = await callApiWithRetry(() => api.get('/long-term', { params }));
    if (response.data && response.data.success) {
      if (!includeDisabled) {
        dataCache.longTermOverview = response.data;
        dataCache.lastLongTermOverviewFetchTime = now;
      }
      return response.data;
    }
    throw new Error(response.data?.error || '获取远期价值板块失败');
  } catch (error) {
    console.error('[fetchLongTermOverview] 失败:', error.displayMessage || error.message);
    throw new Error(error.displayMessage || error.message || '获取远期价值板块失败');
  }
};

export const upsertLongTermTarget = async (payload) => {
  try {
    const response = await api.post('/long-term/targets', payload);
    invalidateLongTermCache();
    return response.data;
  } catch (error) {
    throw new Error(error.displayMessage || error.response?.data?.error || '保存远期标的失败');
  }
};

export const updateLongTermTarget = async (symbol, payload) => {
  try {
    const response = await api.put(`/long-term/targets/${encodeURIComponent(symbol)}`, payload);
    invalidateLongTermCache();
    return response.data;
  } catch (error) {
    throw new Error(error.displayMessage || error.response?.data?.error || '更新远期标的失败');
  }
};

export const deleteLongTermTarget = async (symbol) => {
  try {
    const response = await api.delete(`/long-term/targets/${encodeURIComponent(symbol)}`);
    invalidateLongTermCache();
    return response.data;
  } catch (error) {
    throw new Error(error.displayMessage || error.response?.data?.error || '删除远期标的失败');
  }
};

export const resetDefaultLongTermTargets = async () => {
  try {
    const response = await api.post('/long-term/targets/reset-defaults');
    invalidateLongTermCache();
    return response.data;
  } catch (error) {
    throw new Error(error.displayMessage || error.response?.data?.error || '恢复默认配置失败');
  }
};
