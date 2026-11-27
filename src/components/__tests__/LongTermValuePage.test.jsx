import React from 'react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import LongTermValuePage, { formatNumberDisplay } from '../LongTermValuePage';
import {
  fetchLongTermOverview,
  updateLongTermTarget,
} from '../../services/api';

jest.mock('../OtcCycleChart', () => function MockOtcCycleChart(props) {
  return (
    <div data-testid="mock-cycle-chart">
      chart:{props.symbol}:far={props.farSchellingPoint}:interval={props.defaultInterval}
    </div>
  );
});

jest.mock('../../services/api', () => ({
  deleteLongTermTarget: jest.fn(),
  fetchLongTermOverview: jest.fn(),
  resetDefaultLongTermTargets: jest.fn(),
  updateLongTermTarget: jest.fn(),
  upsertLongTermTarget: jest.fn(),
}));

function renderWithAuth(role = 'admin') {
  const store = configureStore({
    reducer: {
      auth: () => ({
        isAuthenticated: true,
        user: { id: 1, username: role, role },
      }),
    },
  });

  return render(
    <Provider store={store}>
      <LongTermValuePage />
    </Provider>
  );
}

const SAMPLE_OVERVIEW = {
  success: true,
  summary: {
    total: 2,
    bothMetCount: 1,
    condition1MetCount: 1,
    condition2MetCount: 1,
    nearTouchCount: 0,
    readySymbols: ['BTC'],
  },
  items: [
    {
      id: 1,
      symbol: 'BTC',
      label: 'BTC',
      farSchellingPoint: 45600,
      market: 'binance_usdm_perpetual',
      tradingSymbol: 'BTCUSDT',
      bothMet: true,
      signalStage: 'layout_ready',
      condition1: {
        met: true,
        status: 'improved',
        otcDelta: 160,
        previousNode: { date: '2026-05-02', otcIndex: 920 },
        latestNode: { date: '2026-06-02', otcIndex: 1080 },
        turnPositiveNodes: [
          { date: '2026-05-02', otcIndex: 920, prevExplosionIndex: -15, explosionIndex: 5 },
          { date: '2026-06-02', otcIndex: 1080, prevExplosionIndex: -8, explosionIndex: 18 },
        ],
      },
      condition2: {
        met: true,
        status: 'spot_touched',
        currentPrice: 44900,
        recentLow: 44500,
        spotTouched: true,
        wickTouched: true,
        distancePct: -1.54,
        nearThreshold: false,
      },
    },
    {
      id: 2,
      symbol: 'NASDAQ',
      label: '纳斯达克指数',
      farSchellingPoint: 20950,
      market: 'yahoo_finance',
      tradingSymbol: '^IXIC',
      bothMet: false,
      signalStage: 'watching',
      condition1: {
        met: false,
        status: 'no_nodes',
        turnPositiveNodes: [],
      },
      condition2: {
        met: false,
        status: 'above',
        currentPrice: 23585,
        recentLow: 23100,
        spotTouched: false,
        wickTouched: false,
        distancePct: 12.58,
        nearThreshold: false,
      },
    },
  ],
};

beforeEach(() => {
  jest.clearAllMocks();
});

test('renders long-term targets, dual conditions, and embeds daily chart with far Schelling line', async () => {
  fetchLongTermOverview.mockResolvedValue(SAMPLE_OVERVIEW);

  renderWithAuth('admin');

  await waitFor(() => expect(fetchLongTermOverview).toHaveBeenCalledTimes(1));
  expect(screen.getByText(/全新远期价值板块/)).toBeInTheDocument();
  expect(await screen.findByText('纳斯达克指数')).toBeInTheDocument();
  expect(screen.getAllByText('可左侧布局').length).toBeGreaterThan(0);

  // 默认自动选中首个已满足双条件的 BTC 并传入 farSchellingPoint 与 1d 周期
  expect(screen.getByTestId('mock-cycle-chart')).toHaveTextContent('chart:BTC:far=45600:interval=1d');

  // 点击纳指切换到 NASDAQ 大周期图
  fireEvent.click(screen.getByText('纳斯达克指数'));
  expect(screen.getByTestId('mock-cycle-chart')).toHaveTextContent('chart:NASDAQ:far=20950:interval=1d');

  // 管理员可打开编辑弹窗修改点位
  updateLongTermTarget.mockResolvedValue({ success: true });
  fireEvent.click(screen.getByLabelText('编辑 BTC'));
  const numberInput = await screen.findByRole('spinbutton');
  fireEvent.change(numberInput, { target: { value: '46000' } });
  fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));

  await waitFor(() => expect(updateLongTermTarget).toHaveBeenCalledWith('BTC', expect.objectContaining({
    farSchellingPoint: 46000,
  })));
});

test('hides write controls for non-admin users and formats null values safely', async () => {
  expect(formatNumberDisplay(null)).toBe('-');
  expect(formatNumberDisplay(undefined)).toBe('-');
  expect(formatNumberDisplay('')).toBe('-');
  expect(formatNumberDisplay(2910)).toBe('2,910');

  fetchLongTermOverview.mockResolvedValue(SAMPLE_OVERVIEW);

  renderWithAuth('user');

  await screen.findByText('纳斯达克指数');
  expect(screen.queryByText('新增/更新标的')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('编辑 BTC')).not.toBeInTheDocument();
});
