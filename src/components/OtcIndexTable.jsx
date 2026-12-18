// src/components/OtcIndexTable.jsx - Mobile-friendly version
import React, { useState, useEffect } from 'react';
import { Table, Typography, Tag, Tooltip, Badge, Button, List, Collapse } from 'antd';
import {
  ArrowUpOutlined,
  ArrowDownOutlined,
  InfoCircleOutlined,
  RightOutlined
} from '@ant-design/icons';
import { ReversalCell, ReversalDetails, WatchPool } from './ReversalPanel';
import { getPeriodQualityMeta } from '../utils/periodQualityMeta';
import { evaluateStrategySignal } from '../utils/strategySignals';
import { getCoinLogoFallbackUrl, getCoinLogoUrl } from '../utils/coinLogos';

const { Title, Text } = Typography;

// 谢林点常整体缺失（null）；parseFloat(null) 为 NaN，空串同理
const hasSchellingValue = value => value !== null && value !== undefined && value !== '' && Number.isFinite(parseFloat(value));
const { Panel } = Collapse;

// 默认一页显示全部币种；仍可切回固定条数分页
const PAGE_SIZE_ALL = 'all';
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];

function OtcIndexTable({
  coins,
  marketCoins = coins,
  reversals = null,
  liquidity = null,
  loading = false,
  onCoinSelect = null,
  selectedCoin = null,
}) {
  //console.log("OtcIndexTable received coins data:", coins); // <--- 添加这行来进行调试
  const [sortedInfo, setSortedInfo] = useState({
    columnKey: 'otcIndex',
    order: 'descend',
  });
  const [detailSymbol, setDetailSymbol] = useState(null);
  const renderReversal = coin => <ReversalCell item={reversals?.[coin.symbol]} onOpen={setDetailSymbol} />;
  const [isMobile, setIsMobile] = useState(window.innerWidth <= 768);
  const [pageSize, setPageSize] = useState(PAGE_SIZE_ALL);

  // Listen for window resize to adjust for mobile
  useEffect(() => {
    const handleResize = () => {
      setIsMobile(window.innerWidth <= 768);
    };

    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // 选中"全部"时使用独立哨兵值，避免当前列表恰有 10 条时与「10 条/页」混淆
  const allOptionValue = Math.max(coins.length + 1, 100000);
  const handlePageSizeChange = (size) => {
    setPageSize(size === allOptionValue ? PAGE_SIZE_ALL : size);
  };

  // Handle table sort change
  const handleChange = (pagination, filters, sorter) => {
    setSortedInfo(sorter);
    // 处理分页大小变化
    if (pagination && pagination.pageSize !== effectivePageSize) {
      handlePageSizeChange(pagination.pageSize);
    }
  };

  const effectivePageSize = pageSize === PAGE_SIZE_ALL ? allOptionValue : pageSize;
  const pageSizeSelectOptions = [
    ...PAGE_SIZE_OPTIONS
      .filter(size => size < coins.length)
      .map(size => ({ value: size, label: `${size} 条/页` })),
    { value: allOptionValue, label: '全部' },
  ];

  // Prepare table data (moved before getSortedData to be accessible)
  const tableData = coins.map((coin, index) => ({
    key: coin.symbol || `${index}`,
    symbol: coin.symbol,
    otcIndex: coin.otcIndex,
    explosionIndex: coin.explosionIndex,
    schellingPoint: coin.schellingPoint,
    entryExitType: coin.entryExitType,
    entryExitDay: coin.entryExitDay,
    previousDayData: coin.previousDayData || coin.previous_day_data,
    explosionIndexChangePercent: coin.explosionIndexChangePercent,
    otcIndexChangePercent: coin.otcIndexChangePercent,
    period_quality: coin.period_quality,
    strategy_signal: coin.strategy_signal || coin.strategySignal || null,
    strategySignal: coin.strategySignal || coin.strategy_signal || null,
    riskNotes: coin.riskNotes || coin.risk_notes || [],
    momentumIndicators: coin.momentumIndicators || [],
    nearThreshold: coin.nearThreshold || false,
    logo_url: coin.logo_url || coin.logoUrl || null,
  }));
  const strategyContext = { marketCoins, liquidity };

  const renderCoinLogo = (symbol, logoUrl) => {
    const fallbackLogoUrl = getCoinLogoFallbackUrl(symbol);

    return (
      <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-white overflow-hidden border border-gray-200 mr-2 shrink-0">
        <img
          src={getCoinLogoUrl(symbol, logoUrl)}
          alt={`${symbol} logo`}
          className="w-full h-full object-cover"
          loading="lazy"
          onError={(event) => {
            event.currentTarget.onerror = null;
            event.currentTarget.src = fallbackLogoUrl;
          }}
        />
      </span>
    );
  };

  const renderSymbolControl = (symbol) => {
    const isSelected = selectedCoin === symbol;
    if (typeof onCoinSelect !== 'function') {
      return <span className="font-medium">{symbol}</span>;
    }

    return (
      <Button
        type="link"
        size="small"
        className={`otc-index-table__coin-link${isSelected ? ' is-active' : ''}`}
        onClick={() => onCoinSelect(symbol)}
      >
        {symbol}
      </Button>
    );
  };

  const renderStrategySignal = (coin, compact = false) => {
    const signal = evaluateStrategySignal(coin, strategyContext);

    if (signal.direction === 'neutral') {
      return <Text type="secondary">{signal.label}</Text>;
    }

    const title = (
      <div>
        <div>{signal.description}</div>
        {signal.warnings?.length > 0 && (
          <div className="mt-1">提醒: {signal.warnings.join(' / ')}</div>
        )}
      </div>
    );

    return (
      <Tooltip title={title}>
        <Tag color={signal.color} className={compact ? 'text-xs' : 'px-2 py-1'}>
          {signal.label}
          {signal.confirmed ? ' · 已确认' : ' · 候选'}
        </Tag>
      </Tooltip>
    );
  };

  // Sort data based on current sort settings
  const getSortedData = () => {
    const sortKey = sortedInfo.columnKey || 'otcIndex';
    const sortOrder = sortedInfo.order === 'ascend' ? 1 : -1;

    return [...tableData].sort((a, b) => {
      // Ensure a and b, and their sortKey properties are defined
      if (a === undefined || a[sortKey] === undefined) return 1;
      if (b === undefined || b[sortKey] === undefined) return -1;

      // Attempt to parse as float for numeric comparison
      const valA = parseFloat(a[sortKey]);
      const valB = parseFloat(b[sortKey]);

      // Handle cases where parsing might result in NaN (e.g., non-numeric strings)
      // If valA is NaN, it should be placed after non-NaN values (or at the end if both are NaN)
      if (isNaN(valA)) return isNaN(valB) ? 0 : 1;
      // If valB is NaN, it should be placed after non-NaN values
      if (isNaN(valB)) return -1;

      return (valA - valB) * sortOrder;
    });
  };


  // Render momentum indicators helper function
  const renderMomentumIndicators = (momentumIndicators, isMobile = false) => {
    if (!momentumIndicators || momentumIndicators.length === 0) return null;
    
    const indicatorConfig = {
      '$': { color: '#52c41a', tooltip: '向上动能强劲，重点关注' },
      '*': { color: '#ff4d4f', tooltip: '高速油门期，爆破指数>200' },
      '※': { color: '#ff4d4f', tooltip: '高速油门期，爆破指数>200' },
      '‼': { color: '#faad14', tooltip: '短期撤出信号，爆破跌破200' },
      '↑': { color: '#1890ff', tooltip: '连续上涨，进入上升通道' },
      'w': { color: '#722ed1', tooltip: '巨头犹豫，退场期特殊情况' }
    };
    
    return (
      <div className="flex items-center flex-wrap">
        {momentumIndicators.map((symbol, index) => {
          const config = indicatorConfig[symbol];
          if (!config) return null;
          
          return (
            <Tooltip key={`${symbol}-${index}`} title={config.tooltip}>
              <span 
                className={`inline-block px-1 ${isMobile ? 'text-xs' : 'text-sm'} font-bold rounded mr-1 mb-1`}
                style={{ 
                  color: config.color,
                  backgroundColor: `${config.color}15`,
                  border: `1px solid ${config.color}50`
                }}
              >
                {symbol}
              </span>
            </Tooltip>
          );
        })}
      </div>
    );
  };

  // Table columns
  const columns = [
    {
      title: '币种',
      dataIndex: 'symbol',
      key: 'symbol',
      fixed: 'left',
      width: 140,
      render: (text, record) => (
        <div className="flex items-center">
          {renderCoinLogo(text, record.logo_url)}
          {renderSymbolControl(text)}
          {record.entryExitType && record.entryExitType !== 'neutral' && (
            <Tag
              color={record.entryExitType === 'entry' ? 'success' : 'error'}
              className="ml-2"
            >
              {record.entryExitType === 'entry' ? '进' : '退'}{record.entryExitDay}
            </Tag>
          )}
          {record.nearThreshold && (
            <Tooltip title="正在逼近关键阈值">
              <Tag 
                color="warning" 
                className="ml-1" 
                style={{ fontSize: '12px', backgroundColor: '#faad14', color: '#fff' }}
              >
                逼近
              </Tag>
            </Tooltip>
          )}
        </div>
      )
    },
    {
      title: '动能指标',
      dataIndex: 'momentumIndicators',
      key: 'momentumIndicators',
      width: 120,
      render: (indicators) => renderMomentumIndicators(indicators)
    },
    {
      title: '场外指数',
      dataIndex: 'otcIndex',
      key: 'otcIndex',
      width: 170,
      sorter: (a, b) => (parseFloat(a.otcIndex) || 0) - (parseFloat(b.otcIndex) || 0),
      sortOrder: sortedInfo.columnKey === 'otcIndex' ? sortedInfo.order : null,
      render: (value, record) => {
        const numericValue = parseFloat(value); // Ensure value is a number for comparisons
        const isNear1000 = numericValue > 950 && numericValue < 1050;
        const prevData = record.previousDayData || record.previous_day_data;
        const prevOtcIndex = prevData ? parseFloat(prevData.otc_index) : undefined;


        return (
          <div className="flex items-center">
            <span className={`text-blue-600 font-medium ${isNear1000 ? 'text-orange-500' : ''}`}>
              {numericValue}
            </span>

            {prevData && prevOtcIndex !== undefined && !isNaN(prevOtcIndex) && (
              <Tooltip title={`前一天: ${prevOtcIndex}`}>
                <span className="ml-2">
                  {numericValue > prevOtcIndex ? (
                    <Badge
                      count={<ArrowUpOutlined style={{ fontSize: '12px', color: '#52c41a' }} />}
                      style={{ backgroundColor: '#f6ffed', boxShadow: 'none' }}
                    />
                  ) : numericValue < prevOtcIndex ? (
                    <Badge
                      count={<ArrowDownOutlined style={{ fontSize: '12px', color: '#ff4d4f' }} />}
                      style={{ backgroundColor: '#fff1f0', boxShadow: 'none' }}
                    />
                  ) : null}
                </span>
              </Tooltip>
            )}

            {numericValue >= 1000 && (
              <Tooltip title="场外指数超过1000，最后加仓时机">
                <Tag color="gold" className="ml-2">1000+</Tag>
              </Tooltip>
            )}
          </div>
        );
      }
    },
    {
      title: '爆破指数',
      dataIndex: 'explosionIndex',
      key: 'explosionIndex',
      width: 180,
      sorter: (a, b) => (parseFloat(a.explosionIndex) || 0) - (parseFloat(b.explosionIndex) || 0),
      sortOrder: sortedInfo.columnKey === 'explosionIndex' ? sortedInfo.order : null,
      render: (value, record) => {
        const numericValue = parseFloat(value); // Ensure value is a number
        const isWarning = numericValue < 200;
        const prevData = record.previousDayData || record.previous_day_data;
        const prevExplosionIndex = prevData ? parseFloat(prevData.explosion_index) : undefined;

        // Debug log, can be removed after testing
        // if (record.symbol === 'SOL' && prevData && prevExplosionIndex !== undefined) {
        //   console.log(`SOL Explosion: Current=${numericValue}, Prev=${prevExplosionIndex}, Current > Prev? ${numericValue > prevExplosionIndex}`);
        // }

        const wasNegative = prevData && prevExplosionIndex !== undefined && !isNaN(prevExplosionIndex) && prevExplosionIndex < 0;
        // 由负转正：小于 0 变成大于等于 0
        const turnedPositive = wasNegative && numericValue >= 0;
        const brokeThreshold = prevData && prevExplosionIndex !== undefined && !isNaN(prevExplosionIndex) && prevExplosionIndex >= 200 && numericValue < 200;

        return (
          <div className="flex items-center">
            <span className={isWarning ? 'text-red-600' : 'text-green-600'}>
              {numericValue}
            </span>

            {prevData && prevExplosionIndex !== undefined && !isNaN(prevExplosionIndex) && (
              <Tooltip title={`前一天: ${prevExplosionIndex}`}>
                <span className="ml-2">
                  {turnedPositive ? (
                    <Tag color="success" className="ml-1">负转正</Tag>
                  ) : brokeThreshold ? (
                    <Tag color="error" className="ml-1">跌破200</Tag>
                  ) : numericValue > prevExplosionIndex ? (
                    <Badge
                      count={<ArrowUpOutlined style={{ fontSize: '12px', color: '#52c41a' }} />}
                      style={{ backgroundColor: '#f6ffed', boxShadow: 'none' }}
                    />
                  ) : numericValue < prevExplosionIndex ? (
                    <Badge
                      count={<ArrowDownOutlined style={{ fontSize: '12px', color: '#ff4d4f' }} />}
                      style={{ backgroundColor: '#fff1f0', boxShadow: 'none' }}
                    />
                  ) : null}
                </span>
              </Tooltip>
            )}

          </div>
        );
      }
    },
    {
      title: '谢林点',
      dataIndex: 'schellingPoint',
      key: 'schellingPoint',
      width: 150,
      sorter: (a, b) => (parseFloat(a.schellingPoint) || 0) - (parseFloat(b.schellingPoint) || 0),
      sortOrder: sortedInfo.columnKey === 'schellingPoint' ? sortedInfo.order : null,
      render: (value) => {
        const numericValue = parseFloat(value);
        return (
          <span className="text-purple-600">
            {typeof numericValue === 'number' && !isNaN(numericValue) ? (
              numericValue > 1000 ?
                numericValue.toLocaleString() :
                numericValue.toFixed(numericValue < 1 ? 3 : numericValue < 10 ? 2 : 0)
            ) : '-'}
          </span>
        )
      }
    },
    {
      title: '周期质量',
      dataIndex: 'period_quality',
      key: 'period_quality',
      width: 150,
      sorter: (a, b) => (a.period_quality || '').localeCompare(b.period_quality || ''),
      sortOrder: sortedInfo.columnKey === 'period_quality' ? sortedInfo.order : null,
      render: (quality) => renderQualityTag(quality)
    },
    ...(reversals ? [{
      title: '关键节点 / 日量比',
      key: 'reversal',
      width: 205,
      render: (_, record) => renderReversal(record),
    }] : []),
    {
      title: '交易建议',
      key: 'suggestion',
      width: 200,
      render: (_, record) => renderStrategySignal(record)
    }
  ];

  const showSchellingPoint = tableData.some(row => hasSchellingValue(row.schellingPoint));
  const visibleColumns = showSchellingPoint
    ? columns
    : columns.filter(column => column.key !== 'schellingPoint');

  // Sorting options for mobile
  const sortOptions = [
    { label: '场外指数从高到低', value: 'otcIndex-desc' },
    { label: '场外指数从低到高', value: 'otcIndex-asc' },
    { label: '爆破指数从高到低', value: 'explosionIndex-desc' },
    { label: '爆破指数从低到高', value: 'explosionIndex-asc' },
    ...(showSchellingPoint ? [
      { label: '谢林点从高到低', value: 'schellingPoint-desc' },
      { label: '谢林点从低到高', value: 'schellingPoint-asc' },
    ] : []),
  ];

  // Handle mobile sort change
  const handleMobileSortChange = (value) => {
    const [field, order] = value.split('-');
    setSortedInfo({
      columnKey: field,
      order: order === 'asc' ? 'ascend' : 'descend'
    });
  };

  // Render sort type label
  const renderSortLabel = () => {
    const field = sortedInfo.columnKey || 'otcIndex';
    const order = sortedInfo.order === 'ascend' ? '从低到高' : '从高到低';

    const fieldLabels = {
      'otcIndex': '场外指数',
      'explosionIndex': '爆破指数',
      'schellingPoint': '谢林点'
    };

    return `${fieldLabels[field] || field} ${order}`;
  };
  
  // Helper function to render the quality tag
  const renderQualityTag = (quality, isMobile = false) => {
    if (!quality) return <Tag>未知</Tag>;

    const meta = getPeriodQualityMeta(quality);
    const tag = <Tag color={meta.tagColor} className={isMobile ? "text-xs" : ""}>{meta.displayLabel}</Tag>;
    return isMobile ? (
      <Tooltip title={meta.description}>{tag}</Tooltip>
    ) : (
      <Tooltip title={meta.description}>{tag}</Tooltip>
    );
  }

  // Mobile coin list item renderer
  const renderCoinListItem = (coin) => {
    const numericExplosionIndex = parseFloat(coin.explosionIndex);
    const isExplosionSafe = numericExplosionIndex >= 200;
    const prevData = coin.previousDayData || coin.previous_day_data;
    const prevOtcIndex = prevData ? parseFloat(prevData.otc_index) : undefined;
    const prevExplosionIndex = prevData ? parseFloat(prevData.explosion_index) : undefined;

    const periodQuality = coin.period_quality;


    return (
      <List.Item
        className="px-3 py-2 border-b"
      >
        <div className="w-full">
          <div className="flex justify-between items-center">
            <div className="flex items-center">
              {renderCoinLogo(coin.symbol, coin.logo_url || coin.logoUrl)}
              {renderSymbolControl(coin.symbol)}
              {coin.entryExitType && coin.entryExitType !== 'neutral' && (
                <Tag
                  color={coin.entryExitType === 'entry' ? 'success' : 'error'}
                  className="ml-2"
                >
                  {coin.entryExitType === 'entry' ? '进' : '退'}{coin.entryExitDay}
                </Tag>
              )}
              {coin.nearThreshold && (
                <Tooltip title="正在逼近关键阈值">
                  <Tag 
                    color="warning" 
                    className="ml-1" 
                    style={{ fontSize: '12px', backgroundColor: '#faad14', color: '#fff' }}
                  >
                    逼近
                  </Tag>
                </Tooltip>
              )}
              {coin.momentumIndicators && coin.momentumIndicators.length > 0 && (
                <div className="ml-2">
                  {renderMomentumIndicators(coin.momentumIndicators, true)}
                </div>
              )}
            </div>

            {renderStrategySignal(coin, true)}
          </div>
          
          <div className="flex justify-between items-center mt-2">
            <Text type="secondary" className="text-xs">周期质量:</Text>
            {renderQualityTag(periodQuality, true)}
          </div>
          {reversals && renderReversal(coin)}

          <div className="grid grid-cols-2 gap-2 mt-1">
            <div>
              <Text type="secondary" className="text-xs">场外指数:</Text>
              <div className="flex items-center">
                <span className="text-blue-600 font-medium">{parseFloat(coin.otcIndex) || 0}</span>
                {prevData && prevOtcIndex !== undefined && !isNaN(prevOtcIndex) && (
                  <span className="ml-1">
                    {(parseFloat(coin.otcIndex) || 0) > prevOtcIndex ? (
                      <Badge
                        count={<ArrowUpOutlined style={{ fontSize: '10px', color: '#52c41a' }} />}
                        style={{ backgroundColor: '#f6ffed', boxShadow: 'none' }}
                      />
                    ) : (parseFloat(coin.otcIndex) || 0) < prevOtcIndex ? (
                      <Badge
                        count={<ArrowDownOutlined style={{ fontSize: '10px', color: '#ff4d4f' }} />}
                        style={{ backgroundColor: '#fff1f0', boxShadow: 'none' }}
                      />
                    ) : null}
                  </span>
                )}
                {(parseFloat(coin.otcIndex) || 0) >= 1000 && (
                  <Tag color="gold" className="ml-1 text-xs">1000+</Tag>
                )}
              </div>
            </div>

            <div>
              <Text type="secondary" className="text-xs">爆破指数:</Text>
              <div className="flex items-center">
                <span className={isExplosionSafe ? 'text-green-600' : 'text-red-600'}>
                  {numericExplosionIndex}
                </span>
                {prevData && prevExplosionIndex !== undefined && !isNaN(prevExplosionIndex) && (
                  <span className="ml-1">
                    {prevExplosionIndex < 0 && numericExplosionIndex >= 0 ? (
                      <Tag color="success" className="ml-1 text-xs">负转正</Tag>
                    ) : prevExplosionIndex >= 200 && numericExplosionIndex < 200 ? (
                      <Tag color="error" className="ml-1 text-xs">跌破200</Tag>
                    ) : numericExplosionIndex > prevExplosionIndex ? (
                      <Badge
                        count={<ArrowUpOutlined style={{ fontSize: '10px', color: '#52c41a' }} />}
                        style={{ backgroundColor: '#f6ffed', boxShadow: 'none' }}
                      />
                    ) : numericExplosionIndex < prevExplosionIndex ? (
                      <Badge
                        count={<ArrowDownOutlined style={{ fontSize: '10px', color: '#ff4d4f' }} />}
                        style={{ backgroundColor: '#fff1f0', boxShadow: 'none' }}
                      />
                    ) : null}
                  </span>
                )}
              </div>
            </div>
          </div>

          {hasSchellingValue(coin.schellingPoint) && (
            <div className="mt-1">
              <Text type="secondary" className="text-xs">谢林点:</Text>
              <span className="text-purple-600 ml-1">
                {parseFloat(coin.schellingPoint) > 1000 ?
                  Intl.NumberFormat('en', { notation: 'compact' }).format(parseFloat(coin.schellingPoint)) :
                  parseFloat(coin.schellingPoint).toFixed(parseFloat(coin.schellingPoint) < 1 ? 3 : parseFloat(coin.schellingPoint) < 10 ? 2 : 0)}
              </span>
            </div>
          )}
        </div>
      </List.Item>
    );
  };

  return (
    <div className="dashboard-panel mt-4 p-4">
      <div className="flex justify-between items-center mb-4">
        <Title level={4} className="mb-0">场外指数表</Title>
        <Tooltip title="点击表头可以对数据进行排序">
          <Button
            type="text"
            icon={<InfoCircleOutlined />}
            className="text-gray-400"
          />
        </Tooltip>
      </div>

      {reversals && <WatchPool items={coins.map(coin => reversals[coin.symbol])} onOpen={setDetailSymbol} />}
      {detailSymbol && <ReversalDetails item={reversals?.[detailSymbol]} onClose={() => setDetailSymbol(null)} />}
      {isMobile ? (
        // Mobile view - List with Collapse for sorting
        <div>
          <Collapse ghost className="mb-3">
            <Panel
              header={
                <div className="flex items-center justify-between">
                  <span>排序方式: {renderSortLabel()}</span>
                  <RightOutlined />
                </div>
              }
              key="1"
            >
              <div className="grid grid-cols-1 gap-2">
                {sortOptions.map(option => (
                  <Button
                    key={option.value}
                    type={sortedInfo.columnKey === option.value.split('-')[0] &&
                          sortedInfo.order === (option.value.split('-')[1] === 'asc' ? 'ascend' : 'descend') ?
                          'primary' : 'default'}
                    block
                    onClick={() => handleMobileSortChange(option.value)}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
            </Panel>
          </Collapse>

          <List
            dataSource={getSortedData()}
            renderItem={renderCoinListItem}
            loading={loading}
            locale={{ emptyText: '没有找到匹配的数据' }}
          />

          {/* Legend */}
          <div className="mt-3 text-xs text-gray-500 flex flex-wrap gap-2">
            <div className="flex items-center">
              <Badge
                count={<ArrowUpOutlined style={{ fontSize: '10px', color: '#52c41a' }} />}
                style={{ backgroundColor: '#f6ffed', boxShadow: 'none' }}
              />
              <Text className="ml-1">高于前一天</Text>
            </div>
            <div className="flex items-center">
              <Badge
                count={<ArrowDownOutlined style={{ fontSize: '10px', color: '#ff4d4f' }} />}
                style={{ backgroundColor: '#fff1f0', boxShadow: 'none' }}
              />
              <Text className="ml-1">低于前一天</Text>
            </div>
            <div className="flex items-center">
              <Tag color="success" className="text-xs">负转正</Tag>
              <Text className="ml-1">爆破指数由负转正</Text>
            </div>
            <div className="flex items-center">
              <Tag color="error" className="text-xs">跌破200</Tag>
              <Text className="ml-1">爆破指数跌破200</Text>
            </div>
            <div className="flex items-center">
              <Tag color="warning" className="text-xs" style={{ backgroundColor: '#faad14', color: '#fff' }}>逼近</Tag>
              <Text className="ml-1">正在逼近关键阈值</Text>
            </div>
          </div>
        </div>
      ) : (
        // Desktop view - Table
        <>
          <Table
            columns={visibleColumns}
            dataSource={tableData}
            pagination={tableData.length > PAGE_SIZE_OPTIONS[0] ? {
              pageSize: effectivePageSize,
              showSizeChanger: { options: pageSizeSelectOptions },
              showQuickJumper: true,
              showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条，共 ${total} 条`,
              onShowSizeChange: (current, size) => handlePageSizeChange(size)
            } : false}
            size="middle"
            className="overflow-x-auto"
            loading={loading}
            onChange={handleChange}
            scroll={{ x: reversals ? 975 : 770 }}
          />

          {/* Legend for desktop */}
          <div className="mt-3 text-xs text-gray-500 flex flex-col md:flex-row gap-2 md:gap-6">
            <div>
              <Badge
                count={<ArrowUpOutlined style={{ fontSize: '10px', color: '#52c41a' }} />}
                style={{ backgroundColor: '#f6ffed', boxShadow: 'none' }}
              />
              <Text className="ml-1">高于前一天</Text>
            </div>
            <div>
              <Badge
                count={<ArrowDownOutlined style={{ fontSize: '10px', color: '#ff4d4f' }} />}
                style={{ backgroundColor: '#fff1f0', boxShadow: 'none' }}
              />
              <Text className="ml-1">低于前一天</Text>
            </div>
            <div>
              <Tag color="success" className="text-xs">负转正</Tag>
              <Text className="ml-1">爆破指数由负转正</Text>
            </div>
            <div>
              <Tag color="error" className="text-xs">跌破200</Tag>
              <Text className="ml-1">爆破指数跌破200</Text>
            </div>
            <div>
              <Tag color="warning" className="text-xs" style={{ backgroundColor: '#faad14', color: '#fff' }}>逼近</Tag>
              <Text className="ml-1">正在逼近关键阈值</Text>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export default React.memo(OtcIndexTable);
