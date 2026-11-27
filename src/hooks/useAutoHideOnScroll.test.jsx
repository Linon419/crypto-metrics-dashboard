import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { useAutoHideOnScroll } from './useAutoHideOnScroll';

function ScrollProbe({ enabled = true, options = { hideAfter: 50, minDelta: 5 } }) {
  const hidden = useAutoHideOnScroll(enabled, options);
  return <div data-testid="scroll-state">{hidden ? 'hidden' : 'visible'}</div>;
}

const setScrollY = (value) => {
  Object.defineProperty(window, 'scrollY', {
    configurable: true,
    writable: true,
    value,
  });
};

describe('useAutoHideOnScroll', () => {
  let requestAnimationFrameSpy;

  beforeEach(() => {
    setScrollY(0);
    requestAnimationFrameSpy = jest
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback) => {
        callback();
        return 1;
      });
  });

  afterEach(() => {
    requestAnimationFrameSpy.mockRestore();
  });

  it('hides on downward scroll and shows on upward scroll', () => {
    render(<ScrollProbe />);

    expect(screen.getByTestId('scroll-state')).toHaveTextContent('visible');

    act(() => {
      setScrollY(80);
      window.dispatchEvent(new Event('scroll'));
    });

    expect(screen.getByTestId('scroll-state')).toHaveTextContent('hidden');

    act(() => {
      setScrollY(60);
      window.dispatchEvent(new Event('scroll'));
    });

    expect(screen.getByTestId('scroll-state')).toHaveTextContent('visible');
  });

  it('stays visible when disabled', () => {
    render(<ScrollProbe enabled={false} />);

    act(() => {
      setScrollY(80);
      window.dispatchEvent(new Event('scroll'));
    });

    expect(screen.getByTestId('scroll-state')).toHaveTextContent('visible');
  });

  it('keeps sticky headers tucked when scrolling up from below to view the full chart, and settles hidden if stopped in the occlusion zone', () => {
    jest.useFakeTimers();
    const inlineRafSpy = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback();
      return 1;
    });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 754 });

    // 模拟真实文档坐标：图表位于文档 Y = 500 .. 1150（总高 650px），视口高 754px
    const chartDocTop = 500;
    const chartHeight = 650;
    const chartPanel = document.createElement('section');
    chartPanel.className = 'otc-cycle-chart-panel';
    chartPanel.getBoundingClientRect = () => {
      const currentY = window.scrollY || 0;
      const top = chartDocTop - currentY;
      return {
        top,
        bottom: top + chartHeight,
        height: chartHeight,
      };
    };
    document.body.appendChild(chartPanel);

    try {
      render(<ScrollProbe enabled options={{}} />);

      // 1. 用户向下滚到图表下方的统计卡片区域（scrollY = 920 -> rect.top = -420, rect.bottom = 230）
      act(() => {
        setScrollY(920);
        window.dispatchEvent(new Event('scroll'));
      });
      expect(screen.getByTestId('scroll-state')).toHaveTextContent('hidden');

      // 2. 用户向上滑 120px（scrollY = 800 -> rect.top = -300, rect.bottom = 350）再滑到图表对齐（scrollY = 470 -> rect.top = +30）
      act(() => {
        setScrollY(800);
        window.dispatchEvent(new Event('scroll'));
      });
      expect(screen.getByTestId('scroll-state')).toHaveTextContent('hidden');

      act(() => {
        setScrollY(470);
        window.dispatchEvent(new Event('scroll'));
      });
      expect(screen.getByTestId('scroll-state')).toHaveTextContent('hidden');

      // 3. 场景 B：用户从页面最底部表格（scrollY = 1800，此时图表完全在视口外 rect.bottom = -650）大幅上滑
      act(() => {
        setScrollY(1800);
        window.dispatchEvent(new Event('scroll'));
      });
      act(() => {
        setScrollY(1600);
        window.dispatchEvent(new Event('scroll'));
      });
      // 在底部表格区上滑时顶栏正常唤出
      expect(screen.getByTestId('scroll-state')).toHaveTextContent('visible');

      // 随后用户继续上滑并正好停在图表区域阅读（scrollY = 460 -> rect.top = +40 落在 0~148px 遮挡带）
      act(() => {
        setScrollY(460);
        window.dispatchEvent(new Event('scroll'));
      });
      act(() => {
        jest.advanceTimersByTime(160);
      });
      // 停稳后自动收起顶栏，让出图表头部按钮与顶部高点 K 线
      expect(screen.getByTestId('scroll-state')).toHaveTextContent('hidden');

      // 4. 继续往上滑到图表上方的币种卡片列表（scrollY = 200 -> rect.top = +300）时顶栏正常恢复显示
      act(() => {
        setScrollY(200);
        window.dispatchEvent(new Event('scroll'));
      });
      expect(screen.getByTestId('scroll-state')).toHaveTextContent('visible');
    } finally {
      document.body.removeChild(chartPanel);
      inlineRafSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});
