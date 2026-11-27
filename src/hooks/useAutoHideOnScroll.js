import { useEffect, useRef, useState } from 'react';

function getChartOcclusionState(selector) {
  if (!selector || typeof document === 'undefined' || typeof window === 'undefined') {
    return { suppressReveal: false, occludedWhenSettled: false };
  }
  const viewportHeight = window.innerHeight || 0;
  if (viewportHeight <= 0) {
    return { suppressReveal: false, occludedWhenSettled: false };
  }

  const panels = document.querySelectorAll(selector);
  for (let i = 0; i < panels.length; i += 1) {
    const rect = panels[i]?.getBoundingClientRect?.();
    if (!rect || rect.height <= 0) continue;

    // 下界采用图表自身高度比例与视口比例的较小值，兼容 754px 笔记本与 1600px+ 高分竖屏
    const minVisibleBottom = Math.min(viewportHeight * 0.42, Math.max(160, rect.height * 0.25));
    const suppressReveal = rect.top <= 165 && rect.bottom >= minVisibleBottom;
    // 当滚动停稳时，若图表头部正好落在 0~148px 双顶栏遮挡带且主体仍在视口中，自动收起顶栏让出图表头部按钮与高点 K 线
    const occludedWhenSettled = (
      rect.top >= -32
      && rect.top <= 148
      && rect.bottom >= Math.min(viewportHeight * 0.45, Math.max(220, rect.height * 0.4))
    );

    if (suppressReveal || occludedWhenSettled) {
      return { suppressReveal, occludedWhenSettled };
    }
  }

  return { suppressReveal: false, occludedWhenSettled: false };
}

export function useAutoHideOnScroll(enabled, options = {}) {
  const {
    hideAfter = 72,
    minDelta = 8,
    revealDelta,
    settleDelayMs = 130,
    suppressRevealSelector = '.otc-cycle-chart-panel',
  } = options;
  // 未显式传 revealDelta 时：若自定义了 minDelta 则保持兼容，否则默认需要累计上滑 >= 110px 才唤出顶栏
  const effectiveRevealDelta = revealDelta !== undefined
    ? revealDelta
    : (options.minDelta !== undefined ? minDelta : 110);

  const [hidden, setHidden] = useState(false);
  const lastScrollYRef = useRef(0);
  const upwardTravelRef = useRef(0);
  const downwardTravelRef = useRef(0);
  const tickingRef = useRef(false);
  const settleTimerRef = useRef(null);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      setHidden(false);
      upwardTravelRef.current = 0;
      downwardTravelRef.current = 0;
      return undefined;
    }

    lastScrollYRef.current = Math.max(window.scrollY || window.pageYOffset || 0, 0);
    upwardTravelRef.current = 0;
    downwardTravelRef.current = 0;

    const clearSettleTimer = () => {
      if (settleTimerRef.current) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
    };

    const scheduleSettleCheck = () => {
      clearSettleTimer();
      if (settleDelayMs <= 0) return;
      settleTimerRef.current = setTimeout(() => {
        settleTimerRef.current = null;
        const currentScrollY = Math.max(window.scrollY || window.pageYOffset || 0, 0);
        if (currentScrollY <= hideAfter) return;
        const { occludedWhenSettled } = getChartOcclusionState(suppressRevealSelector);
        if (occludedWhenSettled) {
          setHidden(true);
        }
      }, settleDelayMs);
    };

    const updateHiddenState = () => {
      const currentScrollY = Math.max(window.scrollY || window.pageYOffset || 0, 0);
      const delta = currentScrollY - lastScrollYRef.current;

      if (currentScrollY <= hideAfter) {
        setHidden(false);
        upwardTravelRef.current = 0;
        downwardTravelRef.current = 0;
      } else if (delta > 0) {
        downwardTravelRef.current += delta;
        upwardTravelRef.current = 0;
        if (downwardTravelRef.current > minDelta) {
          setHidden(true);
        }
      } else if (delta < 0) {
        upwardTravelRef.current += Math.abs(delta);
        downwardTravelRef.current = 0;
        const { suppressReveal } = getChartOcclusionState(suppressRevealSelector);
        if (upwardTravelRef.current >= effectiveRevealDelta && !suppressReveal) {
          setHidden(false);
        }
      }

      lastScrollYRef.current = currentScrollY;
      tickingRef.current = false;
      scheduleSettleCheck();
    };

    const handleScroll = () => {
      if (tickingRef.current) return;
      tickingRef.current = true;

      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(updateHiddenState);
      } else {
        setTimeout(updateHiddenState, 0);
      }
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      clearSettleTimer();
      window.removeEventListener('scroll', handleScroll);
    };
  }, [effectiveRevealDelta, enabled, hideAfter, minDelta, settleDelayMs, suppressRevealSelector]);

  return hidden;
}
