import React, { useState } from 'react';
import { Button, Modal, Space, Tag, Typography } from 'antd';

const states = ['发现改善', '动能增强', '改善走弱', '量价确认', '改善失效', '正式进场'];
const colors = ['gold', 'cyan', 'orange', 'green', 'red', 'blue'];
const number = n => Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: 6 }) : '—';
const time = at => Number.isFinite(at) ? new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '时间未知';

export const percent = n => Number.isFinite(n) ? `${n > 0 ? '+' : ''}${n.toFixed(2)}%` : '—';
export const ratio = n => Number.isFinite(n) ? `${n.toFixed(2)}×` : '—';
export const sourceName = item => ({ binance_usdm_perpetual: 'Binance U 本位 · 24/7', binance_spot: 'Binance 现货 · 24/7',
  yahoo_finance: 'Yahoo Finance', china_futures_sina: '新浪期货', deribit_btc_dvol: 'Deribit' }[item.market] || item.market || '未配置');

/** Filter the current selection without changing the original market table. */
export function WatchPool({ items, onOpen }) {
  const [filter, setFilter] = useState('全部');
  const tracked = items.filter(item => item?.state);
  const matching = label => label === '全部' ? tracked : tracked.filter(item => item.state === label);
  return (
    <section aria-label="反转观察池" className="mb-4">
      <Space direction="vertical" style={{ width: '100%' }}>
        <Space wrap>
          <strong>反转观察池</strong>
          {['全部', ...states].map(label => (
            <Button key={label} size="small" aria-pressed={filter === label}
              type={filter === label ? 'primary' : 'text'} onClick={() => setFilter(label)}>
              {`${label} ${matching(label).length}`}
            </Button>
          ))}
        </Space>
        <Space wrap style={{ maxHeight: 155, overflowY: 'auto' }}>
          {matching(filter).map(item => (
            <Button key={item.symbol} onClick={() => onOpen(item.symbol)}
              aria-label={`${item.symbol} · ${item.state}`}>
              <Tag color={colors[states.indexOf(item.state)]}>{item.state}</Tag>
              {item.symbol} · {item.anchor?.date} · {percent(item.anchor?.change)}
            </Button>
          ))}
          {!matching(filter).length && <Typography.Text type="secondary">当前筛选下暂无跟踪记录</Typography.Text>}
        </Space>
      </Space>
    </section>
  );
}

/** Show the latest turn and current daily volume separately from period quality. */
export function ReversalCell({ item, onOpen }) {
  if (!item) return '—';
  const node = item.nodes.at(-1);
  return (
    <Button type="link" size="small" style={{ height: 'auto', textAlign: 'left' }}
      onClick={e => { e.stopPropagation(); onOpen(item.symbol); }}>
      <span>{node ? `${node.date.slice(5)} ${node.label} ${percent(node.change)}` : '查看量价'}<br />
        <small>7日 {ratio(item.volume?.ratio7)} · 30日 {ratio(item.volume?.ratio30)}</small>
      </span>
    </Button>
  );
}

function Volume({ bar }) {
  if (!bar) return <div>完整日线 —</div>;
  return (
    <div>
      <div>{time(bar.at)} · 收盘 {number(bar.close)} · 量 {number(bar.volume)}</div>
      <div>前 7 日均量 {number(bar.ma7)}（{ratio(bar.ratio7)}） · 前 30 日均量 {number(bar.ma30)}（{ratio(bar.ratio30)}）</div>
      {[bar.label, bar.trend, bar.break7 && '突破7日', bar.break30 && '突破30日'].filter(Boolean).join(' · ')}
    </div>
  );
}

/** Inspect the evidence available at each publication, not the latest chart price. */
export function ReversalDetails({ item, onClose }) {
  if (!item) return null;
  return (
    <Modal title={`${item.symbol} · 关键节点与量价`} open onCancel={onClose} footer={null} width={620}>
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <div>
          <strong>{sourceName(item)} · {item.tradingSymbol || '—'}</strong>
          <div>截至 {time(item.cutoff)}</div>
          {item.volumeSupported ? <Volume bar={item.volume} /> : '该来源暂不支持日线量价分析'}
        </div>
        {item.state && <div>
          <strong>最近一次改善 · {item.state}</strong>
          {item.risks?.map(risk => <div key={risk.label}><Tag color="red">{risk.label}</Tag>{risk.date} · 场外 {risk.otc} {risk.threshold && '＜ ' + risk.threshold}</div>)}
          {item.transitions.map((event, index) => (
            <div key={`${event.date}-${index}`}>
              {event.date} · {event.label} · {event.volume ? `收盘 ${number(event.volume.close)} / 量比 ${ratio(event.volume.ratio7)}`
                : `场外 ${number(event.otc)} / 爆破 ${number(event.explosion)}`}
            </div>
          ))}
        </div>}
        <div>
          <strong>退场转正节点 · {item.nodes.length} 个</strong>
          {item.nodes.map(node => (
            <div className="mt-2 border-t pt-2" key={node.date}>
              <strong>{node.date} · {node.label} {percent(node.change)}</strong> · {time(node.at)}
              <div>上次转正 {node.previousDate || '—'} · 场外 {number(node.previousOtc)} → {number(node.otc)} · 爆破 {number(node.before)} → {number(node.explosion)}</div>
              <div>发布前完整 1H 收盘 {number(node.previousPrice)} → {number(node.price)}（{percent(node.priceChange)}）</div>
              <Volume bar={node.volume} />
            </div>
          ))}
        </div>
        <Typography.Text type="secondary">
          改善只比较相邻爆破负转非负节点的场外指数，可跨周期，不等于周期质量。场外与爆破同升或同降标记增强或走弱，爆破转负则失效。
          日量比不含当日；改善后收盘突破前 7 日最高价且 7 日量比大于 1 才标记量价确认。30 日突破独立显示。缺少完整数据时显示 —。跟踪状态不代表交易建议。
        </Typography.Text>
      </Space>
    </Modal>
  );
}
