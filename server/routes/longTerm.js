const express = require('express');
const db = require('../models');
const { requireAdmin } = require('../middleware/auth');
const {
  DEFAULT_LONG_TERM_TARGETS,
  evaluateLongTermValueOverview,
  normalizeLongTermAssetName,
} = require('../utils/longTermValue');

function createLongTermRouter({
  models = db,
  fetchImpl = global.fetch,
} = {}) {
  const router = express.Router();

  // 获取远期价值全量评估与汇总（默认按需刷新过期K线；传 refresh=1 强制刷新；传 sync=0 仅读本地缓存）
  router.get('/', async (req, res) => {
    try {
      const refreshQuotes = req.query.refresh === '1' || req.query.refresh === 'true';
      const syncStaleQuotes = !(req.query.sync === '0' || req.query.sync === 'false');
      const includeDisabled = req.query.includeDisabled === '1' || req.query.includeDisabled === 'true';

      const result = await evaluateLongTermValueOverview({
        models,
        refreshQuotes,
        syncStaleQuotes,
        includeDisabled,
        emitNotifications: true,
        fetchImpl,
      });

      res.json({
        success: true,
        ...result,
      });
    } catch (error) {
      console.error('[LONG_TERM] Failed to evaluate long-term value targets:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to load long-term value overview',
      });
    }
  });

  // 管理员新增或按 symbol 更新远期谢林点标的
  router.post('/targets', requireAdmin, async (req, res) => {
    try {
      const body = req.body || {};
      const rawName = body.label || body.name || body.symbol || '';
      const { symbol, label: defaultLabel } = normalizeLongTermAssetName(rawName, body.symbol);
      if (!symbol || symbol.length > 32) {
        return res.status(400).json({
          success: false,
          error: '请输入有效的标的代码或名称',
        });
      }

      const point = Number(body.farSchellingPoint ?? body.far_schelling_point);
      if (!Number.isFinite(point) || point <= 0) {
        return res.status(400).json({
          success: false,
          error: '远期谢林点必须是大于 0 的数字',
        });
      }

      const label = body.label && String(body.label).trim()
        ? String(body.label).trim()
        : defaultLabel;
      const notes = typeof body.notes === 'string' && body.notes.trim()
        ? body.notes.trim()
        : null;
      const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
      const sortOrder = Number.isFinite(Number(body.sortOrder ?? body.sort_order))
        ? Number(body.sortOrder ?? body.sort_order)
        : 99;

      if (models.Coin?.findOrCreate) {
        await models.Coin.findOrCreate({
          where: { symbol },
          defaults: {
            symbol,
            name: label || symbol,
            current_price: null,
          },
        });
      }

      const [target, created] = await models.LongTermValueTarget.findOrCreate({
        where: { symbol },
        defaults: {
          symbol,
          label,
          far_schelling_point: point,
          sort_order: sortOrder,
          enabled,
          source_date: new Date().toISOString().slice(0, 10),
          notes,
        },
      });

      if (!created) {
        await target.update({
          label,
          far_schelling_point: point,
          enabled,
          ...(body.sortOrder !== undefined || body.sort_order !== undefined ? { sort_order: sortOrder } : {}),
          notes,
          source_date: new Date().toISOString().slice(0, 10),
        });
      }

      res.status(created ? 201 : 200).json({
        success: true,
        action: created ? 'created' : 'updated',
        target: typeof target.get === 'function' ? target.get({ plain: true }) : target,
      });
    } catch (error) {
      console.error('[LONG_TERM] Failed to upsert target:', error);
      res.status(500).json({
        success: false,
        error: '保存远期价值标的失败',
      });
    }
  });

  // 管理员按 symbol 更新单个标的
  router.put('/targets/:symbol', requireAdmin, async (req, res) => {
    try {
      const symbol = String(req.params.symbol || '').trim().toUpperCase();
      if (!symbol) {
        return res.status(400).json({ success: false, error: '无效的标的代码' });
      }

      const target = await models.LongTermValueTarget.findOne({ where: { symbol } });
      if (!target) {
        return res.status(404).json({ success: false, error: `未找到远期标的 ${symbol}` });
      }

      const body = req.body || {};
      const updates = {};

      if (body.farSchellingPoint !== undefined || body.far_schelling_point !== undefined) {
        const point = Number(body.farSchellingPoint ?? body.far_schelling_point);
        if (!Number.isFinite(point) || point <= 0) {
          return res.status(400).json({ success: false, error: '远期谢林点必须是大于 0 的数字' });
        }
        updates.far_schelling_point = point;
      }

      if (body.label !== undefined) {
        const nextLabel = String(body.label || '').trim();
        if (!nextLabel) {
          return res.status(400).json({ success: false, error: '显示名称不能为空' });
        }
        updates.label = nextLabel;
      }

      if (body.notes !== undefined) {
        updates.notes = typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim() : null;
      }

      if (body.enabled !== undefined) {
        updates.enabled = Boolean(body.enabled);
      }

      if (body.sortOrder !== undefined || body.sort_order !== undefined) {
        const sortOrder = Number(body.sortOrder ?? body.sort_order);
        if (Number.isFinite(sortOrder)) {
          updates.sort_order = sortOrder;
        }
      }

      updates.source_date = new Date().toISOString().slice(0, 10);
      await target.update(updates);

      res.json({
        success: true,
        target: typeof target.get === 'function' ? target.get({ plain: true }) : target,
      });
    } catch (error) {
      console.error('[LONG_TERM] Failed to update target:', error);
      res.status(500).json({ success: false, error: '更新远期价值标的失败' });
    }
  });

  // 管理员删除单个远期标的
  router.delete('/targets/:symbol', requireAdmin, async (req, res) => {
    try {
      const symbol = String(req.params.symbol || '').trim().toUpperCase();
      if (!symbol) {
        return res.status(400).json({ success: false, error: '无效的标的代码' });
      }

      const target = await models.LongTermValueTarget.findOne({ where: { symbol } });
      if (!target) {
        return res.status(404).json({ success: false, error: `未找到远期标的 ${symbol}` });
      }

      await target.destroy();
      res.json({ success: true, deletedSymbol: symbol });
    } catch (error) {
      console.error('[LONG_TERM] Failed to delete target:', error);
      res.status(500).json({ success: false, error: '删除远期价值标的失败' });
    }
  });

  // 管理员一键恢复默认 11 个远期标的（不删用户额外自定义的标的，仅恢复默认清单点位）
  router.post('/targets/reset-defaults', requireAdmin, async (req, res) => {
    try {
      for (const item of DEFAULT_LONG_TERM_TARGETS) {
        if (models.Coin?.findOrCreate) {
          await models.Coin.findOrCreate({
            where: { symbol: item.symbol },
            defaults: {
              symbol: item.symbol,
              name: item.label || item.symbol,
              current_price: null,
            },
          });
        }
        const [target, created] = await models.LongTermValueTarget.findOrCreate({
          where: { symbol: item.symbol },
          defaults: {
            symbol: item.symbol,
            label: item.label,
            far_schelling_point: item.farSchellingPoint,
            sort_order: item.sortOrder,
            enabled: true,
            source_date: new Date().toISOString().slice(0, 10),
            notes: '默认远期谢林点配置',
          },
        });
        if (!created) {
          await target.update({
            label: item.label,
            far_schelling_point: item.farSchellingPoint,
            sort_order: item.sortOrder,
            enabled: true,
          });
        }
      }

      res.json({
        success: true,
        restoredCount: DEFAULT_LONG_TERM_TARGETS.length,
      });
    } catch (error) {
      console.error('[LONG_TERM] Failed to reset defaults:', error);
      res.status(500).json({ success: false, error: '恢复默认远期配置失败' });
    }
  });

  return router;
}

const router = createLongTermRouter();
router.createLongTermRouter = createLongTermRouter;

module.exports = router;
