import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import {
  CheckCircleFilled,
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
  RollbackOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { useSelector } from 'react-redux';
import {
  deleteLongTermTarget,
  fetchLongTermOverview,
  resetDefaultLongTermTargets,
  updateLongTermTarget,
  upsertLongTermTarget,
} from '../services/api';
import { getCoinLogoFallbackUrl, getCoinLogoUrl } from '../utils/coinLogos';
import OtcCycleChart from './OtcCycleChart';

const { Text } = Typography;

const STAGE_PRIORITY = {
  layout_ready: 0,
  explosion_ready_near_price: 1,
  price_ready_wait_explosion: 2,
  near_price: 3,
  explosion_ready_wait_price: 4,
  watching: 5,
};

export function formatNumberDisplay(value, maxDecimals = 2) {
  if (value === null || value === undefined || value === '') return '-';
  const num = Number(value);
  if (!Number.isFinite(num)) return '-';
  if (Math.abs(num) >= 1000) {
    return num.toLocaleString('en-US', { maximumFractionDigits: maxDecimals });
  }
  if (Math.abs(num) >= 1) {
    return num.toLocaleString('en-US', { maximumFractionDigits: 4 });
  }
  return num.toPrecision(4);
}

function formatMarketLabel(market, tradingSymbol) {
  const sym = tradingSymbol || '-';
  if (market === 'yahoo_finance') return `Yahoo · ${sym}`;
  if (market === 'binance_spot') return `币安现货 · ${sym}`;
  if (market === 'china_futures_sina') return `国内期货 · ${sym}`;
  if (market === 'deribit_btc_dvol') return `Deribit · ${sym}`;
  return `币安合约 · ${sym}`;
}

function formatDistanceTag(condition2) {
  if (!condition2 || !Number.isFinite(condition2.distancePct)) {
    return <Tag>待同步价格</Tag>;
  }
  const pct = condition2.distancePct;
  const sign = pct > 0 ? '+' : '';
  if (pct <= 0) {
    return <Tag color="success">{sign}{pct.toFixed(2)}%（谢林点内）</Tag>;
  }
  if (pct <= 5) {
    return <Tag color="warning">{sign}{pct.toFixed(2)}%（临近击球区）</Tag>;
  }
  return <Tag color="default">{sign}{pct.toFixed(2)}%</Tag>;
}

function renderStageBadge(item) {
  if (item.bothMet) {
    return <Tag color="#2f8f61" icon={<CheckCircleFilled />}>可左侧布局</Tag>;
  }
  if (item.signalStage === 'explosion_ready_near_price') {
    return <Tag color="gold">爆破已改善 · 逼近谢林点</Tag>;
  }
  if (item.signalStage === 'price_ready_wait_explosion') {
    return <Tag color="processing">已触碰谢林点 · 待改善爆破</Tag>;
  }
  if (item.signalStage === 'explosion_ready_wait_price') {
    return <Tag color="blue">改善爆破已就绪 · 等价格回踩</Tag>;
  }
  if (item.signalStage === 'near_price') {
    return <Tag color="orange">逼近远期谢林点</Tag>;
  }
  return <Tag color="default">长线观察中</Tag>;
}

function LongTermValuePage() {
  const { user } = useSelector(state => state.auth);
  const isAdmin = user?.role === 'admin';

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [overview, setOverview] = useState({ items: [], summary: {} });
  const [filterMode, setFilterMode] = useState('all'); // all | ready | cond1 | cond2 | near
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedSymbol, setSelectedSymbol] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editingRecord, setEditingRecord] = useState(null);
  const [saving, setSaving] = useState(false);
  const [viewportHeight, setViewportHeight] = useState(() => (
    typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 860
  ));
  const [form] = Form.useForm();
  const chartSectionRef = useRef(null);

  useEffect(() => {
    const onResize = () => {
      if (window.innerHeight) setViewportHeight(window.innerHeight);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const adaptiveLongTermChartHeight = useMemo(
    () => Math.max(520, Math.min(720, Math.round(viewportHeight - 190))),
    [viewportHeight],
  );

  const loadData = useCallback(async ({ refresh = false } = {}) => {
    if (refresh) setRefreshing(true);
    else setLoading(true);
    setError('');
    try {
      const data = await fetchLongTermOverview({ refresh });
      setOverview(data);
      setSelectedSymbol((prev) => {
        if (prev && data.items?.some(item => item.symbol === prev)) {
          return prev;
        }
        const firstReady = data.items?.find(item => item.bothMet);
        return firstReady?.symbol || data.items?.[0]?.symbol || '';
      });
    } catch (err) {
      setError(err.message || '加载远期价值板块失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadData({ refresh: false });
  }, [loadData]);

  const sortedItems = useMemo(() => {
    const rawItems = Array.isArray(overview?.items) ? overview.items : [];
    const keyword = searchTerm.trim().toUpperCase();

    return [...rawItems]
      .filter((item) => {
        if (keyword) {
          const hitSymbol = String(item.symbol || '').toUpperCase().includes(keyword);
          const hitLabel = String(item.label || '').toUpperCase().includes(keyword);
          if (!hitSymbol && !hitLabel) return false;
        }
        if (filterMode === 'ready') return Boolean(item.bothMet);
        if (filterMode === 'cond1') return Boolean(item.condition1?.met);
        if (filterMode === 'cond2') return Boolean(item.condition2?.met);
        if (filterMode === 'near') return Boolean(item.condition2?.met || item.condition2?.nearThreshold);
        return true;
      })
      .sort((a, b) => {
        const pa = STAGE_PRIORITY[a.signalStage] ?? 9;
        const pb = STAGE_PRIORITY[b.signalStage] ?? 9;
        if (pa !== pb) return pa - pb;
        const da = Number.isFinite(a.condition2?.distancePct) ? a.condition2.distancePct : 999999;
        const db = Number.isFinite(b.condition2?.distancePct) ? b.condition2.distancePct : 999999;
        return da - db;
      });
  }, [overview?.items, filterMode, searchTerm]);

  const selectedTarget = useMemo(() => {
    const items = Array.isArray(overview?.items) ? overview.items : [];
    return items.find(item => item.symbol === selectedSymbol) || null;
  }, [overview?.items, selectedSymbol]);

  const handleOpenCreate = () => {
    setEditingRecord(null);
    form.resetFields();
    setModalOpen(true);
  };

  const handleOpenEdit = (record, event) => {
    event?.stopPropagation?.();
    setEditingRecord(record);
    form.setFieldsValue({
      symbol: record.symbol,
      label: record.label,
      farSchellingPoint: record.farSchellingPoint,
      notes: record.notes || '',
    });
    setModalOpen(true);
  };

  const handleSaveTarget = async () => {
    try {
      const values = await form.validateFields();
      setSaving(true);
      if (editingRecord) {
        await updateLongTermTarget(editingRecord.symbol, {
          label: values.label,
          farSchellingPoint: values.farSchellingPoint,
          notes: values.notes,
        });
        message.success(`已更新 ${editingRecord.symbol} 远期谢林点`);
      } else {
        const res = await upsertLongTermTarget({
          symbol: values.symbol,
          label: values.label,
          farSchellingPoint: values.farSchellingPoint,
          notes: values.notes,
        });
        const savedSym = res?.target?.symbol || values.symbol;
        setSelectedSymbol(String(savedSym).toUpperCase());
        message.success(`已保存远期标的 ${savedSym}`);
      }
      setModalOpen(false);
      await loadData({ refresh: false });
    } catch (err) {
      if (err?.errorFields) return;
      message.error(err.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteTarget = async (symbol) => {
    try {
      await deleteLongTermTarget(symbol);
      message.success(`已移除 ${symbol}`);
      await loadData({ refresh: false });
    } catch (err) {
      message.error(err.message || '删除失败');
    }
  };

  const handleResetDefaults = async () => {
    try {
      setRefreshing(true);
      await resetDefaultLongTermTargets();
      message.success('已恢复 11 个基准远期谢林点');
      await loadData({ refresh: false });
    } catch (err) {
      message.error(err.message || '恢复默认失败');
      setRefreshing(false);
    }
  };

  const summary = overview?.summary || {};
  const allCount = Array.isArray(overview?.items) ? overview.items.length : 0;

  const columns = [
    {
      title: '标的',
      dataIndex: 'symbol',
      key: 'symbol',
      width: 190,
      render: (_, record) => (
        <div className="long-term-asset-cell">
          <img
            src={getCoinLogoUrl(record.symbol, record.logoUrl)}
            alt={record.symbol}
            className="long-term-asset-logo"
            onError={(e) => {
              e.currentTarget.onerror = null;
              e.currentTarget.src = getCoinLogoFallbackUrl(record.symbol);
            }}
          />
          <div>
            <div className="long-term-asset-title">
              <strong>{record.label}</strong>
              <span className="long-term-asset-symbol">{record.symbol}</span>
            </div>
            <div className="long-term-asset-sub">
              {formatMarketLabel(record.market, record.tradingSymbol)}
            </div>
          </div>
        </div>
      ),
    },
    {
      title: '最新价格',
      key: 'currentPrice',
      width: 130,
      render: (_, record) => (
        <div>
          <div className="long-term-num-strong">
            {formatNumberDisplay(record.condition2?.currentPrice)}
          </div>
          {Number.isFinite(record.condition2?.recentLow) && (
            <div className="long-term-subtext">
              近7日低点 {formatNumberDisplay(record.condition2.recentLow)}
            </div>
          )}
        </div>
      ),
    },
    {
      title: '远期谢林点',
      dataIndex: 'farSchellingPoint',
      key: 'farSchellingPoint',
      width: 130,
      render: (val) => (
        <span className="long-term-schelling-value">
          {formatNumberDisplay(val)}
        </span>
      ),
    },
    {
      title: '偏离幅度',
      key: 'distancePct',
      width: 165,
      render: (_, record) => formatDistanceTag(record.condition2),
    },
    {
      title: '条件1：改善爆破点（负变正场外对比）',
      key: 'condition1',
      width: 280,
      render: (_, record) => {
        const c1 = record.condition1 || {};
        if (c1.status === 'improved') {
          return (
            <div>
              <Tag color="success">✅ 已改善 (+{formatNumberDisplay(c1.otcDelta, 0)})</Tag>
              <div className="long-term-subtext">
                {c1.previousNode?.date} (场外 {formatNumberDisplay(c1.previousNode?.otcIndex, 0)}) →{' '}
                <strong>{c1.latestNode?.date} (场外 {formatNumberDisplay(c1.latestNode?.otcIndex, 0)})</strong>
              </div>
            </div>
          );
        }
        if (c1.status === 'not_improved') {
          return (
            <div>
              <Tag color="default">未超上次 ({formatNumberDisplay(c1.otcDelta, 0)})</Tag>
              <div className="long-term-subtext">
                {c1.previousNode?.date} (场外 {formatNumberDisplay(c1.previousNode?.otcIndex, 0)}) →{' '}
                {c1.latestNode?.date} (场外 {formatNumberDisplay(c1.latestNode?.otcIndex, 0)})
              </div>
            </div>
          );
        }
        if (c1.status === 'single_node') {
          return (
            <div>
              <Tag color="default">仅 1 次负转正</Tag>
              <div className="long-term-subtext">
                基准：{c1.latestNode?.date} (场外 {formatNumberDisplay(c1.latestNode?.otcIndex, 0)})
              </div>
            </div>
          );
        }
        return (
          <div>
            <Tag color="default">待积累负转正节点</Tag>
            {c1.latestMetric && (
              <div className="long-term-subtext">
                最新({c1.latestMetric.date}) 场外 {formatNumberDisplay(c1.latestMetric.otcIndex, 0)} · 爆破 {formatNumberDisplay(c1.latestMetric.explosionIndex, 0)}
              </div>
            )}
          </div>
        );
      },
    },
    {
      title: '条件2：触碰远期谢林点',
      key: 'condition2',
      width: 190,
      render: (_, record) => {
        const c2 = record.condition2 || {};
        if (c2.spotTouched) {
          return <Tag color="success">✅ 现价已触及/跌破</Tag>;
        }
        if (c2.wickTouched) {
          return (
            <Tooltip title={`插针日期：${c2.recentLowDate || '-'}，最低 ${formatNumberDisplay(c2.recentLow)}`}>
              <Tag color="lime">⚡ 日线插针已触及</Tag>
            </Tooltip>
          );
        }
        if (c2.nearThreshold) {
          return <Tag color="warning">🎯 距谢林点 ≤ 5%</Tag>;
        }
        if (c2.status === 'above') {
          return <Tag color="default">未触碰（上方运行）</Tag>;
        }
        return <Tag>行情待同步</Tag>;
      },
    },
    {
      title: '左侧布局结论',
      key: 'signalStage',
      width: 190,
      render: (_, record) => renderStageBadge(record),
    },
    ...(isAdmin
      ? [{
          title: '操作',
          key: 'actions',
          width: 110,
          render: (_, record) => (
            <Space size={4} onClick={e => e.stopPropagation()}>
              <Tooltip title="修改远期谢林点">
                <Button
                  type="text"
                  size="small"
                  icon={<EditOutlined />}
                  onClick={(e) => handleOpenEdit(record, e)}
                  aria-label={`编辑 ${record.symbol}`}
                />
              </Tooltip>
              <Popconfirm
                title={`确认移除远期观察标的 ${record.label} (${record.symbol})？`}
                onConfirm={() => handleDeleteTarget(record.symbol)}
                okText="移除"
                cancelText="取消"
              >
                <Button
                  type="text"
                  danger
                  size="small"
                  icon={<DeleteOutlined />}
                  aria-label={`删除 ${record.symbol}`}
                />
              </Popconfirm>
            </Space>
          ),
        }]
      : []),
  ];

  return (
    <main className="long-term-page">
      <section className="long-term-hero">
        <div className="long-term-hero__left">
          <div className="dashboard-eyebrow">Long-Term Value Radar · &gt;1Y Horizon</div>
          <h1>全新远期价值板块 · 长期持有（超过一年）价值潜力观察</h1>
          <div className="long-term-rules">
            <span className="long-term-rules__badge">
              <ThunderboltOutlined /> 双条件共振即可左侧布局
            </span>
            <span><strong>条件 1：</strong>出现改善爆破点（本次爆破从负变正日的场外指数 &gt; 上次爆破从负变正日的场外指数）</span>
            <span><strong>条件 2：</strong>价格触碰到远期谢林点（最新价 ≤ 远期谢林点，或近期日线最低价插针触及）</span>
          </div>
        </div>
        <div className="long-term-hero__actions">
          <Space wrap>
            <Button
              icon={<ReloadOutlined spin={refreshing} />}
              onClick={() => loadData({ refresh: true })}
              loading={refreshing}
            >
              刷新实时行情
            </Button>
            {isAdmin && (
              <>
                <Button type="primary" icon={<PlusOutlined />} onClick={handleOpenCreate}>
                  新增/更新标的
                </Button>
                <Popconfirm
                  title="恢复首批 11 个标的的基准远期谢林点？"
                  description="保留你额外添加的其他标的，仅将默认 11 个标的恢复为初始点位。"
                  onConfirm={handleResetDefaults}
                  okText="恢复"
                  cancelText="取消"
                >
                  <Button icon={<RollbackOutlined />}>恢复默认点位</Button>
                </Popconfirm>
              </>
            )}
          </Space>
        </div>
      </section>

      <section className="long-term-stats-grid">
        <button
          type="button"
          className={`long-term-stat-card ${filterMode === 'all' ? 'is-active' : ''}`}
          onClick={() => setFilterMode('all')}
        >
          <span className="long-term-stat-card__label">远期观察池</span>
          <strong className="long-term-stat-card__value">{summary.total ?? allCount}</strong>
          <span className="long-term-stat-card__hint">跨周期核心资产</span>
        </button>
        <button
          type="button"
          className={`long-term-stat-card is-highlight ${filterMode === 'ready' ? 'is-active' : ''}`}
          onClick={() => setFilterMode('ready')}
        >
          <span className="long-term-stat-card__label">双条件满足 · 可左侧布局</span>
          <strong className="long-term-stat-card__value">{summary.bothMetCount ?? 0}</strong>
          <span className="long-term-stat-card__hint">
            {summary.readySymbols?.length ? summary.readySymbols.join(' / ') : '等待双条件共振'}
          </span>
        </button>
        <button
          type="button"
          className={`long-term-stat-card ${filterMode === 'cond1' ? 'is-active' : ''}`}
          onClick={() => setFilterMode('cond1')}
        >
          <span className="long-term-stat-card__label">条件1已就绪（改善爆破）</span>
          <strong className="long-term-stat-card__value">{summary.condition1MetCount ?? 0}</strong>
          <span className="long-term-stat-card__hint">负转正场外抬升</span>
        </button>
        <button
          type="button"
          className={`long-term-stat-card ${filterMode === 'cond2' ? 'is-active' : ''}`}
          onClick={() => setFilterMode('cond2')}
        >
          <span className="long-term-stat-card__label">条件2已就绪（触碰谢林点）</span>
          <strong className="long-term-stat-card__value">{summary.condition2MetCount ?? 0}</strong>
          <span className="long-term-stat-card__hint">
            另有 {summary.nearTouchCount ?? 0} 个距谢林点 ≤ 5%
          </span>
        </button>
      </section>

      {error && (
        <Alert
          type="error"
          showIcon
          message="远期价值数据加载异常"
          description={error}
          className="mb-4"
        />
      )}

      <section className="long-term-table-card">
        <div className="long-term-table-card__toolbar">
          <Space wrap>
            <Text strong>点击任意标的即可在下方展开日线大周期 K 线与远期谢林水平线</Text>
            {filterMode !== 'all' && (
              <Button size="small" onClick={() => setFilterMode('all')}>
                清除筛选
              </Button>
            )}
          </Space>
          <Input
            allowClear
            placeholder="搜索标的（如 GOLD / 黄金 / TSM）"
            value={searchTerm}
            onChange={e => setSearchTerm(e.target.value)}
            style={{ maxWidth: 260 }}
          />
        </div>

        {loading ? (
          <div className="py-12 text-center">
            <Spin size="large" />
            <div className="long-term-subtext mt-3">正在同步合约行情与历史负转正节点...</div>
          </div>
        ) : sortedItems.length === 0 ? (
          <Empty description="当前筛选下暂无远期观察标的" />
        ) : (
          <Table
            rowKey="symbol"
            columns={columns}
            dataSource={sortedItems}
            pagination={false}
            scroll={{ x: 1120 }}
            rowClassName={(record) => {
              const classes = ['long-term-table-row'];
              if (record.symbol === selectedSymbol) classes.push('is-selected');
              if (record.bothMet) classes.push('is-layout-ready');
              return classes.join(' ');
            }}
            onRow={(record) => ({
              onClick: () => {
                setSelectedSymbol(record.symbol);
                setTimeout(() => {
                  chartSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
                }, 60);
              },
            })}
          />
        )}
      </section>

      {selectedTarget && (
        <section className="long-term-chart-section" ref={chartSectionRef}>
          <div className="long-term-chart-section__header">
            <div>
              <Space align="center" wrap>
                <h2 className="m-0">
                  {selectedTarget.label} ({selectedTarget.symbol}) · 大周期远期谢林复盘图
                </h2>
                {renderStageBadge(selectedTarget)}
                <Tag color="gold">
                  远期谢林点：{formatNumberDisplay(selectedTarget.farSchellingPoint)}
                </Tag>
                {Number.isFinite(selectedTarget.condition2?.currentPrice) && (
                  <Tag>
                    最新价：{formatNumberDisplay(selectedTarget.condition2.currentPrice)}
                  </Tag>
                )}
              </Space>
              {selectedTarget.condition1?.turnPositiveNodes?.length > 0 && (
                <div className="long-term-node-strip">
                  <span>历史爆破负变正序列：</span>
                  {selectedTarget.condition1.turnPositiveNodes.map((node, idx, arr) => {
                    const prev = idx > 0 ? arr[idx - 1] : null;
                    const improved = prev
                      && Number.isFinite(node.otcIndex)
                      && Number.isFinite(prev.otcIndex)
                      && node.otcIndex > prev.otcIndex;
                    return (
                      <Tag
                        key={`${node.date}-${idx}`}
                        color={idx === arr.length - 1 && improved ? 'success' : 'default'}
                      >
                        {node.date} · 场外 {formatNumberDisplay(node.otcIndex, 0)} (爆破 {node.prevExplosionIndex}→{node.explosionIndex})
                      </Tag>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <OtcCycleChart
            key={`${selectedTarget.symbol}-${selectedTarget.farSchellingPoint}`}
            symbol={selectedTarget.symbol}
            defaultInterval="1d"
            useLatestKlineWindow
            farSchellingPoint={selectedTarget.farSchellingPoint}
            embedded
            height={adaptiveLongTermChartHeight}
          />
        </section>
      )}

      <Modal
        title={editingRecord ? `编辑远期谢林点 · ${editingRecord.symbol}` : '新增 / 更新远期价值标的'}
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        onOk={handleSaveTarget}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        destroyOnHidden
      >
        <Form form={form} layout="vertical">
          <Form.Item
            name="symbol"
            label="标的代码或常用名"
            rules={[{ required: true, message: '请输入标的代码（如 BTC、GOLD、TSM）' }]}
            extra="支持直接填代码（如 TSM、BTC、GOLD、XAG、NASDAQ）；除 NASDAQ 用 ^IXIC 外，其余自动映射币安合约。"
          >
            <Input
              placeholder="例如 TSM / GOLD / BTC"
              disabled={Boolean(editingRecord)}
            />
          </Form.Item>
          <Form.Item
            name="label"
            label="显示名称"
            rules={[{ required: true, message: '请输入显示名称' }]}
          >
            <Input placeholder="例如 黄金 / 纳斯达克指数 / TSM" />
          </Form.Item>
          <Form.Item
            name="farSchellingPoint"
            label="远期谢林点"
            rules={[{ required: true, message: '请输入远期谢林点数值' }]}
          >
            <InputNumber
              style={{ width: '100%' }}
              min={0.000001}
              step={0.1}
              placeholder="例如 2910"
            />
          </Form.Item>
          <Form.Item name="notes" label="备注（可选）">
            <Input.TextArea rows={2} placeholder="可选：记录长线估值锚点或分批建仓计划" />
          </Form.Item>
        </Form>
      </Modal>
    </main>
  );
}

export default LongTermValuePage;
