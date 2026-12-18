// src/components/Dashboard.jsx - Mobile-friendly version
import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Layout, Tag, Divider, Alert, DatePicker, Space, Typography, Button, Modal, notification, Dropdown, Menu, Tooltip, Drawer, Progress } from 'antd';
import {
  ReloadOutlined,
  SearchOutlined,
  FireOutlined,
  StarOutlined,
  DatabaseOutlined,
  UserOutlined,
  LogoutOutlined,
  LockOutlined,
  UserSwitchOutlined,
  RiseOutlined,
  FallOutlined,
  MenuOutlined,
  AppstoreOutlined,
  BugOutlined,
  CloudDownloadOutlined,
  SettingOutlined
} from '@ant-design/icons';
import { useDispatch, useSelector } from 'react-redux';
import { useNavigate } from 'react-router-dom';
import dayjs from 'dayjs';
import SearchBar from './SearchBar';
import CoinList from './CoinList';
import CoinDetailChart from './CoinDetailChart';
import OtcIndexTable from './OtcIndexTable';
import BtcVolatilityPanel from './BtcVolatilityPanel';
import LiquidityChart from './LiquidityChart';
import LoadingPlaceholder from './LoadingPlaceholder';
import FavoriteDebug from './FavoriteDebug';
import {
  fetchLatestMetrics,
  fetchReversals,
  fetchDataByDate,
  fetchAvailableDataDates,
  fetchKlineBackfillStatus,
  fetchLongTermOverview,
  startKlineBackfill,
} from '../services/api'; // Keep this
import { logout } from '../redux/slices/authSlice';
import ChangePassword from './ChangePassword';
import UserProfile from './UserProfile';
import { useFavorites } from '../hooks/useFavorites'; // Keep this
import { useAutoHideOnScroll } from '../hooks/useAutoHideOnScroll';
import { PERIOD_QUALITY_GUIDE, PERIOD_QUALITY_METHOD } from '../utils/periodQualityMeta';
import { hasStrategyDirection } from '../utils/strategySignals';
import {
  findNearestAvailableDate,
  isDateAvailable,
  normalizeAvailableDates,
} from '../utils/availableDates';
import { getOptionTuningLabel } from '../utils/optionTuningLabels';


const { Header, Content } = Layout;
const { Title, Text } = Typography;

// 热门币种的唯一定义：筛选条件与数量上限都放在这里，
// 计数、卡片列表和下方 OTC 表格都用同一份结果，避免"10 / 45"却只画 3 张卡。
const POPULAR_COIN_LIMIT = 10;
const POPULAR_OTC_INDEX_MIN = 1000;
const POPULAR_EXPLOSION_INDEX_MIN = 180;

export function selectPopularCoins(coins = []) {
  return coins
    .filter((coin) => {
      const otcIndex = Number(coin.otcIndex) || 0;
      const explosionIndex = Number(coin.explosionIndex) || 0;
      return otcIndex > POPULAR_OTC_INDEX_MIN && explosionIndex > POPULAR_EXPLOSION_INDEX_MIN;
    })
    .sort((a, b) => (b.otcIndex || 0) - (a.otcIndex || 0))
    .slice(0, POPULAR_COIN_LIMIT);
}

const VIEW_MODES = [
  {
    key: 'all',
    label: '全部币种',
    icon: <DatabaseOutlined />,
  },
  {
    key: 'favorites',
    label: '收藏币种',
    icon: <StarOutlined />,
  },
  {
    key: 'popular',
    label: '热门币种',
    icon: <FireOutlined />,
  },
  {
    key: 'long',
    label: '做多策略',
    icon: <RiseOutlined />,
    tooltip: '场外指数连续3天大于1000且上升，或爆破负转正 / 进场期第一天',
  },
  {
    key: 'short',
    label: '做空策略',
    icon: <FallOutlined />,
    tooltip: '场外指数连续3天下降，或爆破跌破200叠加低质量进场 / 退场期第一天',
  },
];

// 与后端 KLINE_BACKFILL_DEFAULT_INTERVALS 保持一致：15m 已停止采集
const KLINE_BACKFILL_INTERVALS = ['1h', '4h', '1d'];
const KLINE_BACKFILL_MODE_YAHOO_PREPOST_REFRESH = 'yahoo_prepost_refresh';
const KLINE_BACKFILL_INTERVAL_LABELS = {
  '15m': '15min',
  '1h': '1h',
  '4h': '4h',
  '1d': '日',
};

const KLINE_BACKFILL_DONE_STATUSES = new Set(['completed', 'completed_with_errors', 'failed']);

function OptionTuningPanel({ optionTuning }) {
  if (!optionTuning) return null;

  const items = [
    getOptionTuningLabel('deltaTarget', optionTuning.deltaTarget),
    getOptionTuningLabel('vegaTarget', optionTuning.vegaTarget),
    getOptionTuningLabel('strategy', optionTuning.strategy),
  ].filter(Boolean);

  if (items.length === 0) return null;

  return (
    <div className="option-tuning-panel" title={optionTuning.rawText || undefined}>
      <span className="option-tuning-panel__title">期权调参</span>
      <span className="option-tuning-panel__items">
        {items.map(item => (
          <span className="option-tuning-panel__chip" key={item}>{item}</span>
        ))}
      </span>
    </div>
  );
}

function Dashboard() {
  // State management
  const [selectedDate, setSelectedDate] = useState(dayjs());
  const [selectedCoin, setSelectedCoin] = useState(null);
  const [allCoins, setAllCoins] = useState([]);
  const {
    favorites,
    // loading: favoritesLoading, // favoritesLoading is not used, can be removed if not needed elsewhere
    error: favoritesError,
    toggleFavorite,
    refreshFavorites
  } = useFavorites();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [latestDateStr, setLatestDateStr] = useState('');
  const [latestAvailableDateStr, setLatestAvailableDateStr] = useState('');
  const [availableDates, setAvailableDates] = useState([]);
  const [availableDatesLoaded, setAvailableDatesLoaded] = useState(false);
  const [availableDatesError, setAvailableDatesError] = useState(null);
  const [infoModalVisible, setInfoModalVisible] = useState(false);
  const [apiStatusModalVisible, setApiStatusModalVisible] = useState(false);
  const [apiStatus, setApiStatus] = useState({ ok: false, message: '正在检查API状态...' });
  const [viewMode, setViewMode] = useState('all'); // 'all', 'favorites', 'popular', 'long', 'short'
  const [liquidityData, setLiquidityData] = useState(null);
  const [optionTuningData, setOptionTuningData] = useState(null);
  const [longTermSummary, setLongTermSummary] = useState(null);
  const [passwordModalVisible, setPasswordModalVisible] = useState(false);
  const [profileModalVisible, setProfileModalVisible] = useState(false);
  const [debugModalVisible, setDebugModalVisible] = useState(false);
  const [klineBackfillJob, setKlineBackfillJob] = useState(null);

  // Mobile-specific state
  const [menuDrawerVisible, setMenuDrawerVisible] = useState(false);
  const [filterDrawerVisible, setFilterDrawerVisible] = useState(false);
  const [isMobile, setIsMobile] = useState(window.innerWidth <= 768);
  const activeDataRequestRef = useRef(0);
  const viewingLatestRef = useRef(true);
  const klineBackfillPollRef = useRef(null);
  const selectedCoinDetailRef = useRef(null);
  const hideDashboardTopbar = useAutoHideOnScroll(true);

  // Authentication related
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { user } = useSelector(state => state.auth);
  // 写接口已在后端收敛为管理员专属，非管理员不展示对应入口
  const isAdmin = user?.role === 'admin';

  const refreshAvailableDates = useCallback(async () => {
    try {
      const result = await fetchAvailableDataDates();
      const normalizedDates = normalizeAvailableDates(result.dates);
      setAvailableDates(normalizedDates);
      setAvailableDatesLoaded(true);
      setAvailableDatesError(null);

      const newestDate = result.newestDate && normalizedDates.includes(result.newestDate)
        ? result.newestDate
        : normalizedDates[normalizedDates.length - 1] || '';

      if (newestDate) {
        setLatestAvailableDateStr(newestDate);
      }

      return normalizedDates;
    } catch (error) {
      console.error('加载可用日期失败:', error);
      setAvailableDates([]);
      setAvailableDatesLoaded(true);
      setAvailableDatesError(error.displayMessage || error.message || '未知错误');
      return [];
    }
  }, []);

  const disabledCalendarDate = useCallback((date) => {
    if (!date) return true;
    if (!availableDatesLoaded) return true;
    // 日期清单缺失时保留日历交互，让用户仍可切换日期
    if (availableDates.length === 0) return false;
    return !isDateAvailable(date, availableDates);
  }, [availableDates, availableDatesLoaded]);

  // Window resize handler for responsive design
  useEffect(() => {
    const handleResize = () => {
      setIsMobile(window.innerWidth <= 768);
    };

    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Load data
  // background=true 表示 5 分钟定时刷新：不抢占用户发起的请求槽位，
  // 也不会把用户正在看的历史日期拽回最新一天。
  const loadData = useCallback(async (forceRefresh = false, { background = false } = {}) => {
    const requestId = background
      ? activeDataRequestRef.current
      : activeDataRequestRef.current + 1;
    if (!background) {
      activeDataRequestRef.current = requestId;
      setLoading(true);
      setError(null);
    }

    try {
      console.log('[Dashboard] Loading data, forceRefresh:', forceRefresh, 'background:', background);
      const result = await fetchLatestMetrics(forceRefresh); // This already contains previousDayData
      // console.log("[DASHBOARD - fetchLatestMetrics result]", JSON.stringify(result, null, 2));

      if (activeDataRequestRef.current !== requestId) return;

      if (result && result.coins) { // Check if result and result.coins are valid
        // 后台刷新只在用户已经停在最新一天时才替换展示中的数据集
        const shouldApplyDataset = !background || viewingLatestRef.current;

        if (shouldApplyDataset) {
          // No need for an additional formatCoinsData if fetchLatestMetrics already prepares the data well
          setAllCoins(result.coins); // Directly use coins from fetchLatestMetrics

          setSelectedCoin(currentSelectedCoin => {
            if (currentSelectedCoin && result.coins.some(coin => coin.symbol === currentSelectedCoin)) {
              return currentSelectedCoin;
            }

            const btcCoin = result.coins.find(c => c.symbol === 'BTC');
            return btcCoin ? btcCoin.symbol : result.coins[0]?.symbol || null;
          });

          if (result.date) {
            console.log('[Dashboard] Setting date from API:', result.date);
            setLatestDateStr(result.date);
            setSelectedDate(dayjs(result.date));
            console.log('[Dashboard] Selected date set to:', dayjs(result.date).format('YYYY-MM-DD'));
          }

          if (result.liquidity) {
            setLiquidityData(result.liquidity);
          }
          setOptionTuningData(result.optionTuning || null);
        }

        // "最新一天是哪天"属于后台记账，任何情况下都要跟上
        if (result.date) {
          setLatestAvailableDateStr(result.date);
        }

        setError(null);
        setApiStatus({ ok: true, message: '数据加载成功，API连接正常' });
        refreshAvailableDates();
        if (typeof fetchLongTermOverview === 'function') {
          fetchLongTermOverview({ sync: false })
            .then(lt => {
              if (lt?.summary) setLongTermSummary(lt.summary);
            })
            .catch(() => {});
        }
      } else {
        // Handle case where result or result.coins is not as expected
        console.warn("loadData: fetchLatestMetrics did not return expected data structure.", result);
        if (!background) setAllCoins([]); // Set to empty array to avoid errors in child components
        setError("获取到的数据格式不正确");
      }
    } catch (err) {
      if (activeDataRequestRef.current !== requestId) return;
      console.error("加载数据失败:", err);
      setError(`加载数据失败：${err.message || "未知错误"}`);
      setApiStatus({ ok: false, message: `API连接错误: ${err.message}` });

      // 后台定时刷新失败只更新顶部提示，不每 5 分钟弹一次通知
      if (!background) {
        notification.error({
          message: '数据加载失败',
          description: err.message || '无法从服务器获取数据，请检查网络连接',
          duration: 4,
          btn: (
            <Button type="primary" size="small" onClick={() => checkApiStatus()}>
              检查API状态
            </Button>
          )
        });
      }
    } finally {
      if (!background && activeDataRequestRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [refreshAvailableDates]); // Removed formatCoinsData from dependencies as it's defined inside or constant

  // Filter coins based on view mode
  // 必须 memo：返回新数组会让 CoinList / OtcIndexTable 每次父级渲染都收到新引用
  const filteredCoins = useMemo(() => {
    // Ensure allCoins is an array before filtering
    const currentAllCoins = Array.isArray(allCoins) ? allCoins : [];

    switch (viewMode) {
      case 'favorites':
        return currentAllCoins.filter(coin => favorites.includes(coin.symbol));

      case 'popular':
        return selectPopularCoins(currentAllCoins);

      case 'long': // Long strategy
        return currentAllCoins.filter(coin => hasStrategyDirection(coin, 'long', {
          marketCoins: currentAllCoins,
          liquidity: liquidityData
        }));

      case 'short': // Short strategy
        return currentAllCoins.filter(coin => hasStrategyDirection(coin, 'short', {
          marketCoins: currentAllCoins,
          liquidity: liquidityData
        }));

      default:
        return currentAllCoins;
    }
  }, [allCoins, favorites, liquidityData, viewMode]);

  // Load data on mount
  useEffect(() => {
    refreshAvailableDates();
    loadData();

    const refreshInterval = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        loadData(false, { background: true });
      }
    }, 5 * 60 * 1000);

    return () => clearInterval(refreshInterval);
  }, [loadData, refreshAvailableDates]); // loadData is now stable due to useCallback

  const applyHistoricalData = useCallback((selectedDateStr, historicalData) => {
    if (!historicalData || !historicalData.success) {
      throw new Error(historicalData?.error || '获取历史数据失败');
    }

    const historicalCoins = historicalData.coins || [];
    const btcCoin = historicalCoins.find(c => c.symbol === 'BTC');

    setAllCoins(historicalCoins);
    setLatestDateStr(selectedDateStr);
    setLiquidityData(historicalData.liquidityOverview || historicalData.liquidity || null);
    setOptionTuningData(historicalData.optionTuning || null);
    setViewMode('all');
    setSelectedCoin(btcCoin ? btcCoin.symbol : historicalCoins[0]?.symbol || null);

    notification.success({
      message: '历史数据加载成功',
      description: `已获取 ${selectedDateStr} 的数据，包含 ${historicalData.totalCoins || 0} 个币种`,
      duration: 3
    });

    setApiStatus({ ok: true, message: `历史数据加载成功 (${selectedDateStr})` });
  }, []);

  const loadHistoricalDate = useCallback(async (dateStr, requestId) => {
    console.log(`加载 ${dateStr} 的历史数据...`);
    const historicalData = await fetchDataByDate(dateStr);
    if (activeDataRequestRef.current !== requestId) return false;
    applyHistoricalData(dateStr, historicalData);
    return true;
  }, [applyHistoricalData]);

  const resolveSelectableDate = (date) => {
    if (!date) return;

    let selectedDateStr = date.format('YYYY-MM-DD');
    let nextDate = date;

    if (availableDates.length > 0 && !isDateAvailable(date, availableDates)) {
      const fallbackDateStr = findNearestAvailableDate(selectedDateStr, availableDates);
      if (!fallbackDateStr) return;

      selectedDateStr = fallbackDateStr;
      nextDate = dayjs(fallbackDateStr);
      notification.info({
        message: '已回退到最近有数据日期',
        description: `所选日期暂无数据，已切换到 ${fallbackDateStr}`,
        duration: 3
      });
    }

    return { selectedDateStr, nextDate };
  };

  // Handle date change
  const handleDateChange = async (date) => {
    const resolvedDate = resolveSelectableDate(date);
    if (!resolvedDate) return;

    const { selectedDateStr, nextDate } = resolvedDate;
    const requestId = activeDataRequestRef.current + 1;
    activeDataRequestRef.current = requestId;

    setSelectedDate(nextDate);

    if (latestAvailableDateStr && selectedDateStr === latestAvailableDateStr) {
      viewingLatestRef.current = true;
      loadData(true);
      return;
    }

    // 立即标记为浏览历史日期，阻止请求在途期间后台 5 分钟刷新覆盖回最新一天
    viewingLatestRef.current = false;
    setLoading(true);
    setError(null);

    try {
      await loadHistoricalDate(selectedDateStr, requestId);
    } catch (error) {
      if (activeDataRequestRef.current !== requestId) return;
      console.error('加载历史数据失败:', error);
      const fallbackDateStr = findNearestAvailableDate(
        selectedDateStr,
        availableDates.filter(availableDate => availableDate !== selectedDateStr)
      );

      if (fallbackDateStr) {
        try {
          setSelectedDate(dayjs(fallbackDateStr));
          const fallbackApplied = await loadHistoricalDate(fallbackDateStr, requestId);
          if (!fallbackApplied) return;
          notification.info({
            message: '已回退到最近有数据日期',
            description: `${selectedDateStr} 加载失败，已切换到 ${fallbackDateStr}`,
            duration: 3
          });
          return;
        } catch (fallbackError) {
          console.error('回退日期加载失败:', fallbackError);
        }
      }

      if (activeDataRequestRef.current !== requestId) return;
      setError(`加载 ${selectedDateStr} 的数据失败: ${error.message}`);
      setApiStatus({ ok: false, message: `加载历史数据失败: ${error.message}` });

      notification.error({
        message: '历史数据加载失败',
        description: `无法获取 ${selectedDateStr} 的数据: ${error.message}`,
        duration: 5
      });
    } finally {
      if (activeDataRequestRef.current === requestId) {
        setLoading(false);
      }
    }
  };

  // Handle coin selection
  // 这些回调会传给已 memo 的列表组件，必须保持引用稳定
  const handleCoinSelect = useCallback((symbol, options = {}) => {
    if (symbol) {
      setSelectedCoin(symbol);
      if (isMobile) {
        setMenuDrawerVisible(false);
      }
      if (options.scrollToDetail) {
        requestAnimationFrame(() => {
          selectedCoinDetailRef.current?.scrollIntoView({
            behavior: 'smooth',
            block: 'start',
          });
        });
      }
    }
  }, [isMobile]);

  const handleCoinSelectWithScroll = useCallback((symbol) => {
    handleCoinSelect(symbol, { scrollToDetail: true });
  }, [handleCoinSelect]);

  // Refresh data manually（若当前正在查看历史日期则刷新该历史日期数据，不强行跳回最新一天）
  const handleRefresh = useCallback(async () => {
    console.log('[Dashboard] Force refreshing data...');
    refreshFavorites();
    const currentSelectedStr = selectedDate ? selectedDate.format('YYYY-MM-DD') : '';
    const onHistoricalView = Boolean(
      currentSelectedStr
      && latestAvailableDateStr
      && currentSelectedStr !== latestAvailableDateStr
    );
    if (onHistoricalView) {
      const requestId = activeDataRequestRef.current + 1;
      activeDataRequestRef.current = requestId;
      viewingLatestRef.current = false;
      setLoading(true);
      setError(null);
      try {
        await loadHistoricalDate(currentSelectedStr, requestId);
      } catch (err) {
        if (activeDataRequestRef.current === requestId) {
          setError(`加载 ${currentSelectedStr} 的数据失败: ${err.message}`);
        }
      } finally {
        if (activeDataRequestRef.current === requestId) {
          setLoading(false);
        }
      }
      return;
    }
    loadData(true); // 强制刷新，绕过缓存
  }, [latestAvailableDateStr, loadData, loadHistoricalDate, refreshFavorites, selectedDate]);

  const klineBackfillInFlightRef = useRef(false);
  const klineBackfillNotifiedJobIdRef = useRef(null);

  const stopKlineBackfillPolling = useCallback(() => {
    if (klineBackfillPollRef.current) {
      clearInterval(klineBackfillPollRef.current);
      klineBackfillPollRef.current = null;
    }
    klineBackfillInFlightRef.current = false;
  }, []);

  const refreshKlineBackfillStatus = useCallback(async () => {
    if (klineBackfillInFlightRef.current) return;
    klineBackfillInFlightRef.current = true;
    try {
      const result = await fetchKlineBackfillStatus();
      const job = result?.job || null;
      setKlineBackfillJob(job);

      if (job && KLINE_BACKFILL_DONE_STATUSES.has(job.status)) {
        stopKlineBackfillPolling();
        const doneKey = `${job.id || job.startedAt || 'job'}:${job.status}`;
        if (klineBackfillNotifiedJobIdRef.current !== doneKey) {
          klineBackfillNotifiedJobIdRef.current = doneKey;
          if (job.status === 'completed') {
            notification.success({
              message: 'K线回补完成',
              description: `已保存 ${job.saved || 0} 根K线，处理 ${job.completedCoins || 0} 个币种周期`,
              duration: 4,
            });
          } else if (job.status === 'completed_with_errors') {
            notification.warning({
              message: 'K线回补完成，有部分失败',
              description: `成功 ${job.completedCoins || 0} 个币种周期，失败 ${job.failedCoins || 0} 个`,
              duration: 6,
            });
          } else {
            notification.error({
              message: 'K线回补失败',
              description: job.error || '后台任务异常',
              duration: 6,
            });
          }
        }
      }
    } catch (error) {
      stopKlineBackfillPolling();
      notification.error({
        message: '回补进度获取失败',
        description: error.message || '无法读取后台任务状态',
        duration: 5,
      });
    } finally {
      klineBackfillInFlightRef.current = false;
    }
  }, [stopKlineBackfillPolling]);

  const startKlineBackfillPolling = useCallback(() => {
    stopKlineBackfillPolling();
    refreshKlineBackfillStatus();
    klineBackfillPollRef.current = setInterval(refreshKlineBackfillStatus, 2000);
  }, [refreshKlineBackfillStatus, stopKlineBackfillPolling]);

  const handleStartKlineBackfill = useCallback(async () => {
    try {
      const result = await startKlineBackfill({
        intervals: KLINE_BACKFILL_INTERVALS,
        delayMs: 5000,
        limit: 1500,
        maxChunksPerCoin: 40,
      });
      setKlineBackfillJob(result?.job || null);
      notification.info({
        message: result?.reused ? 'K线回补正在运行' : 'K线回补已启动',
        description: '后台会慢速顺序回补，进度会自动更新',
        duration: 4,
      });
      startKlineBackfillPolling();
    } catch (error) {
      notification.error({
        message: 'K线回补启动失败',
        description: error.message || '请检查后端服务',
        duration: 5,
      });
    }
  }, [startKlineBackfillPolling]);

  const handleStartYahooPrePostRefresh = useCallback(async () => {
    try {
      const result = await startKlineBackfill({
        mode: KLINE_BACKFILL_MODE_YAHOO_PREPOST_REFRESH,
        intervals: KLINE_BACKFILL_INTERVALS,
        delayMs: 5000,
        limit: 1500,
        maxChunksPerCoin: 40,
      });
      setKlineBackfillJob(result?.job || null);
      notification.info({
        message: result?.reused ? 'K线任务正在运行' : 'Yahoo盘前盘后重刷已启动',
        description: '后台会慢速重拉 Yahoo 映射的已覆盖区间，进度会自动更新',
        duration: 4,
      });
      startKlineBackfillPolling();
    } catch (error) {
      notification.error({
        message: 'Yahoo盘前盘后重刷启动失败',
        description: error.message || '请检查后端服务',
        duration: 5,
      });
    }
  }, [startKlineBackfillPolling]);

  useEffect(() => () => {
    stopKlineBackfillPolling();
  }, [stopKlineBackfillPolling]);

  const handleBackToLatest = () => {
    loadData(true);
  };

  // Handle favorite toggle
  const handleToggleFavorite = useCallback(async (symbol) => {
    try {
      await toggleFavorite(symbol);
      // Optionally: show success notification or update UI immediately if not handled by useFavorites hook
    } catch (error) {
      notification.error({
        message: '收藏失败',
        description: error.message || '操作收藏时出错，请稍后重试'
      });
    }
  }, [toggleFavorite]);


  // Get selected coin data
  const getSelectedCoinData = () => {
    // Ensure allCoins is an array
    const currentAllCoins = Array.isArray(allCoins) ? allCoins : [];
    return currentAllCoins.find(coin => coin.symbol === selectedCoin);
  };

  // Check API status
  const checkApiStatus = async () => {
    setApiStatusModalVisible(true);
    setApiStatus({ ok: false, message: '正在检查API连接...' });

    try {
      await fetchLatestMetrics(true); // 必须强制绕过内存缓存，否则后端宕机时在 5 分钟内仍假阳性报正常
      setApiStatus({ ok: true, message: 'API连接正常，服务器响应成功' });
    } catch (err) {
      setApiStatus({
        ok: false,
        message: `API连接失败: ${err.message || '未知错误'}`
      });
    }
  };

  // Logout handler
  const handleLogout = () => {
    dispatch(logout());
    navigate('/login');
  };

  // View mode handler
  const handleViewModeChange = (mode) => {
    setViewMode(mode);
    if (isMobile) {
      setFilterDrawerVisible(false);
    }
  };

  const klineBackfillRunning = klineBackfillJob
    ? ['queued', 'running'].includes(klineBackfillJob.status)
    : false;
  const klineBackfillProgress = klineBackfillJob?.progress || 0;
  const klineBackfillLatestLog = Array.isArray(klineBackfillJob?.logs)
    ? klineBackfillJob.logs[klineBackfillJob.logs.length - 1]?.message
    : '';
  const klineBackfillProgressStatus = ['failed', 'completed_with_errors'].includes(klineBackfillJob?.status)
    ? 'exception'
    : (klineBackfillJob?.status === 'completed' ? 'success' : 'active');
  const klineBackfillJobLabel = klineBackfillJob?.options?.mode === KLINE_BACKFILL_MODE_YAHOO_PREPOST_REFRESH
    ? 'Yahoo盘前盘后重刷'
    : 'K线回补';

  // Mobile menu items
  const mobileMenuItems = [
    {
      key: 'profile',
      icon: <UserOutlined />,
      label: user?.username || '用户',
      onClick: () => setProfileModalVisible(true)
    },
    {
      key: 'password',
      icon: <LockOutlined />,
      label: '修改密码',
      onClick: () => setPasswordModalVisible(true)
    },
    // 仅在开发环境显示调试选项
    ...(process.env.NODE_ENV === 'development' ? [{
      key: 'debug',
      icon: <BugOutlined />,
      label: '收藏调试',
      onClick: () => setDebugModalVisible(true)
    }] : []),
    // K线回补会写库并拉取外部数据，后端已限制为管理员专属
    ...(isAdmin ? [{
      key: 'kline-backfill',
      icon: <CloudDownloadOutlined />,
      label: klineBackfillRunning ? 'K线回补运行中' : '一键回补全部周期',
      onClick: handleStartKlineBackfill,
      disabled: klineBackfillRunning,
    },
    {
      key: 'yahoo-prepost-refresh',
      icon: <CloudDownloadOutlined />,
      label: klineBackfillRunning ? 'K线任务运行中' : '重刷Yahoo盘前盘后',
      onClick: handleStartYahooPrePostRefresh,
      disabled: klineBackfillRunning,
    }] : []),
    ...(isAdmin ? [{
      key: 'admin-settings',
      icon: <SettingOutlined />,
      label: 'Admin设置',
      onClick: () => navigate('/admin/settings'),
    }] : []),
    {
      key: 'logout',
      icon: <LogoutOutlined />,
      label: '退出登录',
      onClick: handleLogout,
      danger: true
    }
  ];

  // User dropdown menu (desktop)
  const userMenu = (
    <Menu>
      <Menu.Item key="username" disabled>
        <UserOutlined /> {user?.username || '用户'}
      </Menu.Item>
      <Menu.Divider />
      <Menu.Item
        key="profile"
        onClick={() => setProfileModalVisible(true)}
        icon={<UserSwitchOutlined />}
      >
        账户信息
      </Menu.Item>
      <Menu.Item
        key="change-password"
        onClick={() => setPasswordModalVisible(true)}
        icon={<LockOutlined />}
      >
        修改密码
      </Menu.Item>
      {isAdmin && (
        <Menu.Item
          key="kline-backfill"
          onClick={handleStartKlineBackfill}
          icon={<CloudDownloadOutlined />}
          disabled={klineBackfillRunning}
        >
          {klineBackfillRunning ? 'K线回补运行中' : '一键回补全部周期'}
        </Menu.Item>
      )}
      {isAdmin && (
        <Menu.Item
          key="yahoo-prepost-refresh"
          onClick={handleStartYahooPrePostRefresh}
          icon={<CloudDownloadOutlined />}
          disabled={klineBackfillRunning}
        >
          {klineBackfillRunning ? 'K线任务运行中' : '重刷Yahoo盘前盘后'}
        </Menu.Item>
      )}
      {isAdmin && (
        <Menu.Item
          key="admin-settings"
          onClick={() => navigate('/admin/settings')}
          icon={<SettingOutlined />}
        >
          Admin设置
        </Menu.Item>
      )}
      <Menu.Divider />
      <Menu.Item key="logout" onClick={handleLogout} icon={<LogoutOutlined />}>
        退出登录
      </Menu.Item>
    </Menu>
  );

  const marketCoins = useMemo(() => Array.isArray(allCoins) ? allCoins : [], [allCoins]);
  const selectedDateStr = selectedDate ? selectedDate.format('YYYY-MM-DD') : '';
  const isViewingLatest = latestAvailableDateStr
    ? (selectedDateStr === latestAvailableDateStr && latestDateStr === latestAvailableDateStr)
    : Boolean(latestDateStr && selectedDateStr === latestDateStr);
  const [analysis, setAnalysis] = useState(null);
  const snapshotKey = `${isViewingLatest ? 'live' : 'history'}:${latestDateStr}:${marketCoins[0]?.timestamp || ''}`;
  const snapshot = analysis?.key === snapshotKey && latestDateStr === selectedDateStr ? analysis : null;
  useEffect(() => {
    if (!marketCoins.length || !latestDateStr || latestDateStr !== selectedDateStr) return undefined;
    const controller = new AbortController();
    fetchReversals(isViewingLatest ? undefined : latestDateStr, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      const bySymbol = Object.fromEntries(result.items.map(item => [item.symbol, item]));
      // Trending-only symbols are not in DailyMetric and have no reversal analysis.
      const matchesVersion = result.items.length > 0 && result.items.every(item => {
        const coin = marketCoins.find(row => row.symbol === item.symbol);
        return coin && item.date === latestDateStr && (coin.timestamp || item.timestamp
          ? Date.parse(coin.timestamp) === Date.parse(item.timestamp) : true);
      });
      if (result.date !== latestDateStr || !matchesVersion) throw new Error('分析版本不同，请刷新看板');
      setAnalysis({ key: snapshotKey, bySymbol });
    }).catch(() => {
      if (!controller.signal.aborted) setAnalysis({ key: snapshotKey, error: true });
    });
    return () => controller.abort();
  }, [marketCoins, isViewingLatest, latestDateStr, selectedDateStr, snapshotKey]);

  // 后台刷新回调里读不到最新的渲染值，用 ref 同步一份
  useEffect(() => {
    viewingLatestRef.current = isViewingLatest;
  }, [isViewingLatest]);
  const activeView = VIEW_MODES.find(mode => mode.key === viewMode) || VIEW_MODES[0];
  const signalCounts = useMemo(() => ({
    long: marketCoins.filter(coin => hasStrategyDirection(coin, 'long', {
      marketCoins,
      liquidity: liquidityData
    })).length,
    short: marketCoins.filter(coin => hasStrategyDirection(coin, 'short', {
      marketCoins,
      liquidity: liquidityData
    })).length,
  }), [marketCoins, liquidityData]);
  const dashboardMetrics = [
    { label: '跟踪币种', value: marketCoins.length, hint: `当前显示 ${filteredCoins.length}` },
    { label: '做多信号', value: signalCounts.long, hint: '策略候选' },
    { label: '做空信号', value: signalCounts.short, hint: '风险候选' },
    { label: '收藏币种', value: favorites.length, hint: user?.username || '当前账户' },
  ];
    // console.log("[DASHBOARD - filteredCoins for OtcIndexTable[0]]", filteredCoins && filteredCoins.length > 0 ? JSON.stringify(filteredCoins[0], null, 2) : "empty or undefined");


  // Render mobile filter buttons in drawer
  const renderMobileFilterButtons = () => (
    <Menu mode="vertical" selectedKeys={[viewMode]}>
      <Menu.Item
        key="all"
        icon={<DatabaseOutlined />}
        onClick={() => handleViewModeChange('all')}
      >
        全部币种
      </Menu.Item>
      <Menu.Item
        key="favorites"
        icon={<StarOutlined />}
        onClick={() => handleViewModeChange('favorites')}
      >
        收藏币种
      </Menu.Item>
      <Menu.Item
        key="popular"
        icon={<FireOutlined />}
        onClick={() => handleViewModeChange('popular')}
      >
        热门币种
      </Menu.Item>
      <Menu.Item
        key="long"
        icon={<RiseOutlined />}
        onClick={() => handleViewModeChange('long')}
      >
        做多策略
      </Menu.Item>
      <Menu.Item
        key="short"
        icon={<FallOutlined />}
        onClick={() => handleViewModeChange('short')}
      >
        做空策略
      </Menu.Item>
    </Menu>
  );

  return (
    <Layout className="dashboard-shell">
      <Header className={`dashboard-topbar${hideDashboardTopbar ? ' is-hidden-on-scroll' : ''}`}>
        <div className="dashboard-brand">
          {isMobile && (
            <Button
              type="text"
              icon={<MenuOutlined />}
              onClick={() => setMenuDrawerVisible(true)}
              className="text-white mr-2"
            />
          )}
          <div className="dashboard-brand__identity">
            <div className="dashboard-brand__title">加密指标</div>
            <div className="dashboard-brand__meta">
              <span className="dashboard-status-dot" />
              <span>{apiStatus.ok ? '数据服务在线' : '等待 API 检查'}</span>
            </div>
          </div>
          <SearchBar
            coins={allCoins}
            onSelect={handleCoinSelect}
            favorites={favorites}
            onToggleFavorite={handleToggleFavorite}
            loading={loading}
          />
        </div>

        {/* Desktop controls */}
        {!isMobile && (
          <Space wrap className="dashboard-topbar__controls">
            {latestDateStr && (
              <Text className="dashboard-data-stamp hidden sm:inline">
                {!isViewingLatest
                  ? `历史数据: ${latestDateStr}`
                  : `最新数据: ${latestDateStr}`}
              </Text>
            )}
            <DatePicker
              value={selectedDate}
              onChange={handleDateChange}
              disabledDate={disabledCalendarDate}
              format="YYYY-MM-DD"
              allowClear={false}
              className="mr-2"
              placeholder="选择历史日期"
              disabled={loading || !availableDatesLoaded}
            />
            {!isViewingLatest && (
              <Button onClick={handleBackToLatest} disabled={loading}>
                回到最新
              </Button>
            )}
            <Button
              type="primary"
              icon={<ReloadOutlined />}
              onClick={handleRefresh}
              loading={loading}
              className="dashboard-action dashboard-action--refresh"
            >
              刷新
            </Button>

            {/* User dropdown menu */}
            <Dropdown overlay={userMenu} trigger={['click']}>
              <Button
                icon={<UserOutlined />}
                type="primary"
                className="dashboard-action dashboard-action--user"
              >
                {user?.username || '用户'} <span className="ml-1">▼</span>
              </Button>
            </Dropdown>
          </Space>
        )}

        {/* Mobile action buttons */}
        {isMobile && (
          <Space>
            <Button
              type="text"
              icon={<AppstoreOutlined />}
              onClick={() => setFilterDrawerVisible(true)}
              className="text-white"
            />
            <Button
              type="text"
              icon={<ReloadOutlined />}
              onClick={handleRefresh}
              loading={loading}
              className="text-white"
            />
          </Space>
        )}
      </Header>

      <Content className="dashboard-content">
        <section className="dashboard-overview-strip">
          <div className="dashboard-overview-strip__left">
            <span className="dashboard-overview-pill is-active">{activeView.label}</span>
            <span className="dashboard-overview-pill">日期 {latestDateStr || '加载中'}</span>
            {dashboardMetrics.map(metric => (
              <span className="dashboard-overview-pill" key={metric.label}>
                {metric.label} <strong>{metric.value}</strong>
              </span>
            ))}
            <Tooltip title="长期持有（>1年）远期价值板块：改善爆破点 + 触碰远期谢林点双条件监控（点击进入）">
              <button
                type="button"
                className={`dashboard-overview-pill dashboard-overview-pill--link${longTermSummary?.bothMetCount > 0 ? ' is-ready' : ''}`}
                onClick={() => navigate('/long-term')}
              >
                远期价值布局{' '}
                <strong>
                  {longTermSummary
                    ? `${longTermSummary.bothMetCount || 0}/${longTermSummary.total || 0}`
                    : '查看'}
                </strong>
              </button>
            </Tooltip>
          </div>
          <OptionTuningPanel optionTuning={optionTuningData} />
          <BtcVolatilityPanel />
        </section>

        {klineBackfillJob && (
          <section className="dashboard-kline-backfill">
            <div className="dashboard-kline-backfill__controls">
              <Space wrap align="center">
                <Text strong>{klineBackfillJobLabel}</Text>
                <Text type="secondary">
                  {klineBackfillJob.status} · {klineBackfillJob.completedChunks || 0}/{klineBackfillJob.totalChunks || 0} 段 · 保存 {klineBackfillJob.saved || 0} 根
                </Text>
                <Button
                  size="small"
                  icon={<CloudDownloadOutlined />}
                  disabled={klineBackfillRunning}
                  onClick={handleStartYahooPrePostRefresh}
                >
                  重刷Yahoo盘前盘后
                </Button>
              </Space>
            </div>
            <div className="dashboard-kline-backfill__progress">
              <Progress
                percent={klineBackfillProgress}
                size="small"
                status={klineBackfillProgressStatus}
              />
              <Text type="secondary">
                当前：{KLINE_BACKFILL_INTERVAL_LABELS[klineBackfillJob.currentInterval] || klineBackfillJob.currentInterval || '等待'} · {klineBackfillJob.currentCoin || '等待'} {klineBackfillJob.currentChunk || ''}
                {klineBackfillLatestLog ? ` · ${klineBackfillLatestLog}` : ''}
              </Text>
            </div>
          </section>
        )}

        {error && (
          <Alert
            message="数据加载错误"
            description={error}
            type="error"
            showIcon
            className="mb-4"
            action={
              <Space>
                <Button type="primary" size="small" onClick={handleRefresh}>
                  重试
                </Button>
                <Button size="small" onClick={checkApiStatus}>
                  检查API
                </Button>
              </Space>
            }
          />
        )}
        {availableDatesError && (
          <Alert
            message="可选日期列表加载失败"
            description={`${availableDatesError}。日历暂不做可用性校验，选中无数据的日期会提示加载失败。`}
            type="warning"
            showIcon
            className="mb-4"
            action={
              <Button size="small" onClick={refreshAvailableDates}>
                重试
              </Button>
            }
          />
        )}
        {/* 在这里添加收藏错误的代码 */}
        {favoritesError && (
            <Alert
            message="收藏加载错误"
            description={favoritesError}
            type="warning"
            showIcon
            className="mb-4"
            action={
                <Button size="small" onClick={refreshFavorites}>
                重试
                </Button>
            }
            />
        )}
        {/* Desktop coin filter buttons */}
        {!isMobile && (
          <div className="dashboard-filterbar">
            {VIEW_MODES.map(mode => {
              const button = (
                <Button
                  key={mode.key}
                  type={viewMode === mode.key ? 'primary' : 'default'}
                  icon={mode.icon}
                  onClick={() => handleViewModeChange(mode.key)}
                >
                  {mode.label}
                </Button>
              );

              return mode.tooltip ? (
                <Tooltip key={mode.key} title={mode.tooltip}>
                  {button}
                </Tooltip>
              ) : button;
            })}
            <Text type="secondary" className="dashboard-refresh-spacer">
              {filteredCoins.length} / {marketCoins.length} 个币种
            </Text>
          </div>
        )}

        {/* Current view mode indicator (mobile) */}
        {isMobile && (
          <div className="mb-3 flex justify-between items-center">
            <div className="flex items-center">
              <Text strong className="mr-2">当前视图: </Text>
              <Tag
                color={
                  viewMode === 'all' ? 'blue' :
                  viewMode === 'favorites' ? 'gold' :
                  viewMode === 'popular' ? 'red' :
                  viewMode === 'long' ? 'green' :
                  viewMode === 'short' ? 'volcano' : 'default'
                }
              >
                {
                  viewMode === 'all' ? '全部币种' :
                  viewMode === 'favorites' ? '收藏币种' :
                  viewMode === 'popular' ? '热门币种' :
                  viewMode === 'long' ? '做多策略' :
                  viewMode === 'short' ? '做空策略' : '未知'
                }
              </Tag>
            </div>
            {latestDateStr && (
              <Text type="secondary" className="text-xs">
                {latestDateStr}
              </Text>
            )}
          </div>
        )}

        {(loading && (!allCoins || allCoins.length === 0)) ? (
          <LoadingPlaceholder />
        ) : (
          <>
            <CoinList
              coins={filteredCoins}
              onCoinSelect={handleCoinSelect}
              selectedCoin={selectedCoin}
              favorites={favorites}
              onToggleFavorite={handleToggleFavorite}
              loading={loading && (!allCoins || allCoins.length === 0)} // Show loading in CoinList only if allCoins is truly empty
              error={error}
              onRefresh={handleRefresh}
              viewMode={viewMode}
            />

            {selectedCoin && getSelectedCoinData() ? (
              <div ref={selectedCoinDetailRef} className="dashboard-detail-anchor">
                {/* key 保证换币时整块重新挂载，不会把上一枚币的历史曲线留在图上 */}
                <CoinDetailChart
                  key={selectedCoin}
                  coin={getSelectedCoinData()}
                  reversal={snapshot?.bySymbol?.[selectedCoin]}
                  onRefresh={handleRefresh}
                  selectedDate={selectedDate}
                  isViewingLatest={isViewingLatest}
                />
              </div>
            ) : (
              !loading && ( // Only show placeholder if not loading and no coin selected
                <div className={`text-center ${isMobile ? 'py-6' : 'py-10'} bg-white rounded-lg shadow mb-4`}>
                  <SearchOutlined style={{ fontSize: isMobile ? 24 : 32 }} className="text-gray-400 mb-4" />
                  <Title level={isMobile ? 5 : 4}>请选择一个币种查看详情</Title>
                  <Text className="text-gray-500">
                    {isMobile ? '点击币种卡片查看图表' : '点击上方的币种卡片查看详细图表和指标数据'}
                  </Text>
                </div>
              )
            )}

            {/* Liquidity chart */}
            <LiquidityChart
              liquidity={liquidityData}
              loading={loading && !liquidityData} // Show loading if liquidity data is not yet available
            />

            {/* OTC index table */}
            {snapshot?.error && <Alert type="warning" showIcon message="反转分析暂不可用或版本不一致，请刷新看板。" />}
            <OtcIndexTable
              reversals={snapshot?.bySymbol}
              coins={filteredCoins}
              marketCoins={allCoins}
              liquidity={liquidityData}
              loading={loading && (!allCoins || allCoins.length === 0)} // Show loading in Table only if allCoins is truly empty
              onRefresh={handleRefresh}
              selectedCoin={selectedCoin}
              onCoinSelect={handleCoinSelectWithScroll}
            />
          </>
        )}
      </Content>

      {/* Mobile menu drawer */}
      <Drawer
        title={
          <div className="flex items-center">
            <UserOutlined className="mr-2" />
            <span>{user?.username || '用户'}</span>
          </div>
        }
        placement="left"
        open={menuDrawerVisible}
        onClose={() => setMenuDrawerVisible(false)}
        width={280}
        bodyStyle={{ padding: 0 }}
      >
        <Menu mode="vertical" style={{ border: 'none' }}>
          {mobileMenuItems.map(item => (
            <Menu.Item
              key={item.key}
              icon={item.icon}
              onClick={() => { item.onClick(); setMenuDrawerVisible(false); }} // Close drawer on click
              disabled={item.disabled}
              danger={item.danger}
              className={item.danger ? 'text-red-500' : ''}
            >
              {item.label}
            </Menu.Item>
          ))}
        </Menu>

        <Divider />

        <div className="p-4">
          <Text type="secondary">
            加密货币指标看板 ©{new Date().getFullYear()}
          </Text>
        </div>
      </Drawer>

      {/* Mobile filter drawer */}
      <Drawer
        title="筛选视图"
        placement="right"
        open={filterDrawerVisible}
        onClose={() => setFilterDrawerVisible(false)}
        width={280}
        bodyStyle={{ padding: 0 }}
      >
        {renderMobileFilterButtons()}

        <Divider />

        <div className="p-4">
          {latestDateStr && (
            <Text type="secondary" className="block mb-2">
              当前数据: {latestDateStr}
            </Text>
          )}
          <DatePicker
            value={selectedDate}
            onChange={(date) => {
              handleDateChange(date);
              setFilterDrawerVisible(false);
            }}
            disabledDate={disabledCalendarDate}
            format="YYYY-MM-DD"
            allowClear={false}
            className="w-full mb-3"
            placeholder="选择历史日期"
            disabled={loading || !availableDatesLoaded}
          />

          {!isViewingLatest && (
            <Button
              block
              onClick={() => {
                handleBackToLatest();
                setFilterDrawerVisible(false);
              }}
              disabled={loading}
              className="mb-3"
            >
              回到最新
            </Button>
          )}
        </div>
      </Drawer>

      {/* Modals remain the same */}
      <Modal
        title="指标说明"
        open={infoModalVisible}
        onCancel={() => setInfoModalVisible(false)}
        footer={[
          <Button key="close" onClick={() => setInfoModalVisible(false)}>
            关闭
          </Button>
        ]}
        width={isMobile ? '95%' : 700}
      >
        <div className="space-y-4">
          <div>
            <Title level={5}>场外指数 (OTC Index)</Title>
            <Text>场外指数是衡量加密货币场外交易活跃度的指标。数值越高表示场外交易越活跃，通常与市场情绪有关。</Text>
            <Text className="block mt-1">1000是重要临界值：高于1000是最后一次加仓的时机，后面考虑何时盈利退出；低于1000表示拉盘资金阻力大于动力，难以形成新高突破。</Text>
          </div>

          <div>
            <Title level={5}>爆破指数 (Explosion Index)</Title>
            <Text>爆破指数反映市场可能大幅波动的风险。当指数低于200时，表示市场处于风险区间，可能存在较大的下跌风险。指数高于200通常被视为安全区间。</Text>
            <Text className="block mt-1">爆破指数对抄底时机指示有奇效：由负变正时基本都可以在合适位置抄底。爆破指数转正和进场开始都是抄底和加仓的好时机。</Text>
          </div>

          <div>
            <Title level={5}>谢林点 (Schelling Point)</Title>
            <Text>谢林点是一种市场共识价格，表示多数交易者认为合理的价格水平。这个指标有助于判断市场对价格的整体预期。</Text>
          </div>

          <div>
            <Title level={5}>进/退场期 (Entry/Exit Period)</Title>
            <Text>进场期表示适合买入的市场阶段，退场期表示适合卖出的市场阶段。后面的数字表示当前阶段的持续天数。</Text>
          </div>

          <div>
            <Title level={5}>{PERIOD_QUALITY_METHOD.title}</Title>
            <Text>{PERIOD_QUALITY_METHOD.intro}</Text>
            <div className="mt-2 space-y-2">
              {PERIOD_QUALITY_METHOD.rules.map((rule) => (
                <Text key={rule} className="block">
                  • {rule}
                </Text>
              ))}
            </div>
            <div className={`mt-3 grid gap-3 ${isMobile ? 'grid-cols-1' : 'grid-cols-2'}`}>
              {PERIOD_QUALITY_GUIDE.map((item) => (
                <div key={item.key} className="rounded-lg border border-gray-100 bg-gray-50 p-3">
                  <Tag color={item.color} className="mb-2">
                    {item.label}
                  </Tag>
                  <Text className="block text-sm text-gray-600">
                    {item.description}
                  </Text>
                </div>
              ))}
            </div>
          </div>

          <div>
            <Title level={5}>策略筛选功能</Title>
            <Text className="block font-medium">做多策略：</Text>
            <Text>筛选出两类币种：场外指数连续3天大于1000且上升；爆破指数负转正或进场期第一天。</Text>

            <Text className="block font-medium mt-2">做空策略：</Text>
            <Text>筛选出两类币种：场外指数连续3天下降；爆破指数跌破200且处于低质量进场，或退场期第一天。</Text>
          </div>

          <div>
            <Title level={5}>流动性概况 (Liquidity Overview)</Title>
            <Text>流动性概况展示了主要加密货币资金流入流出情况，包括BTC、ETH和SOL的资金变化以及总市场资金变化。正值表示资金流入，负值表示资金流出，单位为亿美元。</Text>
          </div>
        </div>
      </Modal>

      {/* API status modal */}
      <Modal
        title="API连接状态"
        open={apiStatusModalVisible}
        onCancel={() => setApiStatusModalVisible(false)}
        footer={[
          <Button
            key="retry"
            type="primary"
            onClick={checkApiStatus}
            loading={apiStatus.message.includes('正在检查')}
          >
            重新检查
          </Button>,
          <Button key="close" onClick={() => setApiStatusModalVisible(false)}>
            关闭
          </Button>
        ]}
        width={isMobile ? '95%' : 'auto'}
      >
        <div className="p-4 flex items-center">
          {apiStatus.ok ? (
            <div className="w-4 h-4 rounded-full bg-green-500 mr-2"></div>
          ) : (
            <div className="w-4 h-4 rounded-full bg-red-500 mr-2"></div>
          )}
          <Text>{apiStatus.message}</Text>
        </div>

        <div className="mt-4 p-4 bg-gray-50 rounded-lg">
          <Title level={5}>API连接信息</Title>
          <Text>API基础URL: {window.runtimeConfig?.API_BASE_URL || process.env.REACT_APP_API_URL || 'http://localhost:3001/api'}</Text>

          <div className="mt-2">
            <Text strong>常见问题：</Text>
            <ul className="mt-1 list-disc pl-5">
              <li>检查API服务器是否正在运行</li>
              <li>确认网络连接正常</li>
              <li>验证API端点配置是否正确</li>
              <li>查看后端服务器日志获取详细错误信息</li>
            </ul>
          </div>
        </div>
      </Modal>

      {/* User profile and password modals */}
      <UserProfile
        visible={profileModalVisible}
        onClose={() => setProfileModalVisible(false)}
      />

      <ChangePassword
        visible={passwordModalVisible}
        onClose={() => setPasswordModalVisible(false)}
      />

      {/* Debug modal - only in development */}
      {process.env.NODE_ENV === 'development' && (
        <Modal
          title="收藏功能调试"
          open={debugModalVisible}
          onCancel={() => setDebugModalVisible(false)}
          footer={null}
          width={900}
        >
          <FavoriteDebug />
        </Modal>
      )}
    </Layout>
  );
}

export default Dashboard;
