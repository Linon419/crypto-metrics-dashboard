// src/hooks/useFavorites.js
import { useState, useEffect, useCallback, useRef } from 'react';
import { addFavorite, fetchFavorites, removeFavorite } from '../services/api';

function readStoredFavorites() {
  try {
    const parsed = JSON.parse(localStorage.getItem('favoriteCrypto') || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeStoredFavorites(items) {
  try {
    localStorage.setItem('favoriteCrypto', JSON.stringify(items));
  } catch {
    // ignore storage failure
  }
}

/**
 * 收藏功能Hook，用于管理币种收藏状态
 * @returns {Object} 收藏状态和操作函数
 */
export const useFavorites = () => {
  const [favorites, setFavorites] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const favoritesRef = useRef([]);

  const applyFavorites = useCallback((nextFavorites) => {
    favoritesRef.current = nextFavorites;
    setFavorites(nextFavorites);
  }, []);
  
  // 加载收藏列表
  const loadFavorites = useCallback(async (forceRefresh = false) => {
    try {
      setLoading(true);
      setError(null);

      // 从localStorage获取缓存数据以快速显示
      const cachedFavorites = readStoredFavorites();
      applyFavorites(cachedFavorites);

      // 从服务器获取最新数据
      const serverFavorites = await fetchFavorites(forceRefresh);

      // 只有当服务器数据有效时才更新
      if (Array.isArray(serverFavorites)) {
        applyFavorites(serverFavorites);
        writeStoredFavorites(serverFavorites);
      } else {
        console.warn('[收藏加载] 服务器返回无效数据，保持本地缓存');
      }
    } catch (err) {
      console.error('[收藏加载] 服务器请求失败:', err);
      const cachedFavorites = readStoredFavorites();
      applyFavorites(cachedFavorites);
      setError(err.displayMessage || err.message || '获取收藏失败');
    } finally {
      setLoading(false);
    }
  }, [applyFavorites]);
  
  // 切换收藏状态（基于最新 ref 状态显式调用 addFavorite / removeFavorite，避免先写 localStorage 导致 toggleFavorite 方向反转与连点闭包覆盖）
  const handleToggleFavorite = useCallback(async (symbol) => {
    if (!symbol) return;

    const currentFavorites = favoritesRef.current;
    const isCurrentlyFavorited = currentFavorites.includes(symbol);
    const optimisticNext = isCurrentlyFavorited
      ? currentFavorites.filter(s => s !== symbol)
      : [...currentFavorites, symbol];

    applyFavorites(optimisticNext);
    writeStoredFavorites(optimisticNext);

    try {
      if (isCurrentlyFavorited) {
        await removeFavorite(symbol);
      } else {
        await addFavorite(symbol);
      }
    } catch (err) {
      console.error(`[收藏操作] 服务器API调用失败: ${symbol}`, err);
      // 精确仅回滚本次 symbol 的变更，不影响期间其他币种的并发点击结果
      const reverted = isCurrentlyFavorited
        ? (favoritesRef.current.includes(symbol) ? favoritesRef.current : [...favoritesRef.current, symbol])
        : favoritesRef.current.filter(s => s !== symbol);
      applyFavorites(reverted);
      writeStoredFavorites(reverted);
      throw err;
    }
  }, [applyFavorites]);
  
  // 检查币种是否已收藏
  const isFavorite = useCallback((symbol) => {
    return favorites.includes(symbol);
  }, [favorites]);
  
  // 初始加载
  useEffect(() => {
    loadFavorites();
  }, [loadFavorites]);
  
  return {
    favorites,
    loading,
    error,
    toggleFavorite: handleToggleFavorite,
    isFavorite,
    refreshFavorites: () => loadFavorites(true)
  };
};

export default useFavorites;