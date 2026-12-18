export const PERIOD_QUALITY_METHOD = {
  title: '关键节点趋势识别',
  intro: '以最近一组可比较的相邻关键节点判断当前周期质量，周期首日也可参与比较。退场改善另算，不替代周期质量。',
  rules: [
    '进场期最近一组场外指数上升为高质量，持平或下降为低质量。',
    '退场期最近一组场外指数下降为高质量，持平或上升为低质量。',
    '缺少可比较的关键节点时保持待观察。',
    '进场首日爆破高于 200 作为短线偏热提示，不直接改变周期质量。',
    '进场满一周后，若首周未跌回 200 且爆破均值走弱，系统直接下调为低质量进场。',
  ],
};

export const PERIOD_QUALITY_GUIDE = [
  {
    key: 'high',
    color: 'success',
    label: '高质量',
    description: '最近一组进场节点上升或退场节点下降。',
  },
  {
    key: 'low',
    color: 'error',
    label: '低质量',
    description: '最近一组节点持平、反向，或触发进场首周走弱规则。',
  },
  {
    key: 'pending',
    color: 'warning',
    label: '待观察',
    description: '当前缺少可比较的关键节点，后续节点形成后继续判断。',
  },
];

const LEGACY_QUALITY_ALIASES = {
  修复型进场: '低质量进场',
  观察型进场: '低质量进场',
  修复型退场: '低质量退场',
  观察型退场: '低质量退场',
  '低质量进场（需调仓）': '低质量进场',
};

export function normalizePeriodQualityLabel(quality) {
  return LEGACY_QUALITY_ALIASES[quality] || quality;
}

const META = {
  高质量进场: {
    tagColor: 'success',
    ribbonColor: 'green',
    shortText: '高进',
    description: '最近一组进场关键节点场外指数上升。',
  },
  低质量进场: {
    tagColor: 'error',
    ribbonColor: '#ff4d4f',
    shortText: '低进',
    description: '最近一组进场节点持平、下降，或首周爆破均值走弱且未跌回 200。',
  },
  '进场期 (待观察)': {
    tagColor: 'warning',
    ribbonColor: '#faad14',
    shortText: '待观',
    description: '当前还缺少可比较的关键节点，后续 2→3 或 3→4 会继续更新判断。',
  },
  高质量退场: {
    tagColor: 'success',
    ribbonColor: 'green',
    shortText: '高退',
    description: '最近一组退场关键节点场外指数下降。',
  },
  低质量退场: {
    tagColor: 'error',
    ribbonColor: '#ff4d4f',
    shortText: '低退',
    description: '最近一组退场关键节点场外指数持平或上升。',
  },
  '退场期 (待观察)': {
    tagColor: 'warning',
    ribbonColor: '#faad14',
    shortText: '待观',
    description: '当前还缺少可比较的关键节点，后续 2→3 或 3→4 会继续更新判断。',
  },
  观望: {
    tagColor: 'default',
    ribbonColor: 'default',
    shortText: '观望',
    description: '当前阶段以等待为主，新的进退场信号尚未形成。',
  },
  数据不足: {
    tagColor: 'default',
    ribbonColor: 'default',
    shortText: '无数据',
    description: '历史样本不足，当前无法完成关键节点比较。',
  },
  计算出错: {
    tagColor: 'error',
    ribbonColor: '#ff4d4f',
    shortText: '异常',
    description: '本次质量计算出现异常，刷新后可再次确认。',
  },
};

export function getPeriodQualityMeta(quality) {
  if (!quality) {
    return {
      tagColor: 'default',
      ribbonColor: 'default',
      shortText: '',
      description: '当前没有质量标签。',
    };
  }

  const normalizedQuality = normalizePeriodQualityLabel(quality);
  const meta = META[normalizedQuality] || {
    tagColor: 'default',
    ribbonColor: 'default',
    shortText: normalizedQuality,
    description: '当前标签已生成，说明文案稍后补充。',
  };

  return {
    ...meta,
    displayLabel: normalizedQuality,
  };
}

export function getQualityRibbonProps(quality) {
  if (!quality) {
    return { display: 'none', text: '', color: 'blue' };
  }

  const meta = getPeriodQualityMeta(quality);
  return {
    display: 'block',
    text: meta.shortText,
    color: meta.ribbonColor,
  };
}
