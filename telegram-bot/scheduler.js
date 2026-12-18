const cron = require('node-cron');
const axios = require('axios');
const crypto = require('crypto');
require('dotenv').config();

const API_BASE_URL = process.env.API_BASE_URL || 'http://localhost:3001/api';

// 所有定时任务统一使用的时区，去重日期也必须按它计算
const SCHEDULER_TIMEZONE = 'Australia/Sydney';

// 导入用户认证模块
const UserAuth = require('./user-auth');

// 全局变量存储引用
let bot = null;
let db = null;

// 存储上次检查的数据快照
const lastDataSnapshot = new Map();

// 定时任务并发闸门：node-cron 的 noOverlap 只作用于单个 job，跨 job 的重叠再加一层保护
const runningJobs = new Set();

// 综合通知的去重键，查询和写入必须共用同一个常量
const DATA_UPDATE_NOTIFICATION_KEY = 'data_update';

// 发送记录与网页通知统一保留 180 天
const NOTIFICATION_HISTORY_RETENTION_DAYS = 180;
let lastHistoryPruneDate = null;

// 网页通知待发表：写不进去的留到下次检查重试，超过这个时长仍失败才放弃
const WEB_OUTBOX_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const WEB_OUTBOX_BATCH_SIZE = 100;

// 所有自动通知统一经过数据快照变化检测，避免规则轮询在静置期间单独推送。
const SCHEDULER_JOB_DEFINITIONS = Object.freeze([
    Object.freeze({
        cronExpression: '*/5 * * * *',
        jobName: 'checkDataUpdates',
        logMessage: 'Running frequent data update check'
    }),
    Object.freeze({
        cronExpression: '*/2 14-20 * * *',
        jobName: 'checkDataUpdates',
        logMessage: 'Running intensive data update check (core hours)'
    })
]);

function getSchedulerJobDefinitions() {
    return SCHEDULER_JOB_DEFINITIONS.map(job => ({ ...job }));
}

// 上一轮还没跑完就跳过本轮，避免请求卡住时执行堆积、两次运行同时推送
async function runExclusiveJob(jobName, jobFn) {
    if (runningJobs.has(jobName)) {
        console.log(`Skipping ${jobName}: previous run still in progress`);
        return;
    }

    runningJobs.add(jobName);
    try {
        await jobFn();
    } catch (error) {
        console.error(`Error running ${jobName}:`, error);
    } finally {
        runningJobs.delete(jobName);
    }
}

// 去重日期必须和 cron 时区一致，否则窗口会在悉尼时间上午重置
function getSchedulerDate(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: SCHEDULER_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(date);
}

// /data/latest 返回 snake_case 且动能指标是 TEXT 列里的原始 JSON 字符串，
// /data/by-date 已归一化成 camelCase 数组，这里统一兼容两种形态
function getMomentumIndicators(metric) {
    const value = metric?.momentumIndicators ?? metric?.momentum_indicators;

    if (Array.isArray(value)) {
        return value;
    }

    if (typeof value === 'string') {
        const trimmedValue = value.trim();
        if (!trimmedValue) {
            return [];
        }

        try {
            const parsedValue = JSON.parse(trimmedValue);
            return Array.isArray(parsedValue) ? parsedValue : [];
        } catch (error) {
            return [];
        }
    }

    return [];
}

// 同一数据日期可以录入多个版本（例如 9.29 00:27 与 9.29 18:53），用数据时间区分版本
function getDataVersion(data) {
    const times = (Array.isArray(data?.metrics) ? data.metrics : [])
        .map(metric => new Date(metric?.timestamp).getTime())
        .filter(Number.isFinite);
    return times.length > 0 ? new Date(Math.max(...times)).toISOString() : '';
}

// 没有数据时间时退回按日期去重（旧行为）
function getDataUpdateVersionKey(version) {
    return version ? `${DATA_UPDATE_NOTIFICATION_KEY}@${version}` : DATA_UPDATE_NOTIFICATION_KEY;
}

// 与录入时的浏览器时区一致，按机器人时区显示数据时间
function formatDataVersionTime(version) {
    if (!version) return '';
    const date = new Date(version);
    if (!Number.isFinite(date.getTime())) return '';
    return new Intl.DateTimeFormat('en-GB', {
        timeZone: SCHEDULER_TIMEZONE,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).format(date);
}

// 创建数据快照用于比较
function createDataSnapshot(data) {
    return {
        date: data.date,
        version: getDataVersion(data),
        totalCoins: data.metrics.length,
        coins: data.metrics.map(metric => ({
            symbol: metric.coin.symbol,
            otc_index: metric.otc_index,
            explosion_index: metric.explosion_index,
            entry_exit_type: metric.entry_exit_type,
            entry_exit_day: metric.entry_exit_day,
            period_quality: metric.period_quality,
            near_threshold: metric.near_threshold,
            momentumIndicators: getMomentumIndicators(metric),
            strategy_signal_level: getStrategySignal(metric)?.level || null
        }))
    };
}

// 检查数据是否有变化
function hasDataChanged(lastSnapshot, currentSnapshot) {
    // 如果数据日期不同，说明有更新
    if (lastSnapshot.date !== currentSnapshot.date) {
        return true;
    }

    // 同一天录入了新版本
    if (lastSnapshot.version !== currentSnapshot.version) {
        return true;
    }

    // 如果币种数量不同
    if (lastSnapshot.totalCoins !== currentSnapshot.totalCoins) {
        return true;
    }

    // 检查关键指标变化
    for (let i = 0; i < currentSnapshot.coins.length; i++) {
        const current = currentSnapshot.coins[i];
        const last = lastSnapshot.coins.find(c => c.symbol === current.symbol);

        // 同日等量换币（新增了上次快照里不存在的币种）也视为有数据变化
        if (!last) return true;

        // 检查关键变化
        if (Math.abs((current.otc_index || 0) - (last.otc_index || 0)) > 50 ||
            Math.abs((current.explosion_index || 0) - (last.explosion_index || 0)) > 20 ||
            current.entry_exit_type !== last.entry_exit_type ||
            current.period_quality !== last.period_quality ||
            current.near_threshold !== last.near_threshold ||
            current.strategy_signal_level !== last.strategy_signal_level ||
            JSON.stringify(getMomentumIndicators(current)) !== JSON.stringify(getMomentumIndicators(last))) {
            return true;
        }
    }

    return false;
}

function clearUserSnapshot(chatId) {
    lastDataSnapshot.delete(chatId);
    lastDataSnapshot.delete(String(chatId));
    lastDataSnapshot.delete(Number(chatId));
}

function shouldProcessDataUpdate(lastSnapshot, currentSnapshot) {
    return Boolean(lastSnapshot) && hasDataChanged(lastSnapshot, currentSnapshot);
}

// 初始化函数
function initializeDependencies(botInstance, dbInstance) {
    bot = botInstance;
    db = dbInstance;
    UserAuth.setDatabase(dbInstance);
}

// 获取用户数据的辅助函数
async function getUserLatestData(chatId) {
    try {
        const data = await UserAuth.makeUserAuthenticatedRequest(chatId, 'get', '/data/latest');
        return data;
    } catch (error) {
        console.error(`Error fetching latest data for user ${chatId}:`, error.message);
        return null;
    }
}

function isDataDate(value) {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function getPendingDataDates(lastDate, latestDate, availableDates) {
    if (!isDataDate(latestDate)) {
        return [];
    }

    if (!isDataDate(lastDate) || lastDate >= latestDate) {
        return [latestDate];
    }

    const pendingDates = new Set(
        (Array.isArray(availableDates) ? availableDates : [])
            .filter(date => isDataDate(date) && date > lastDate && date <= latestDate)
    );
    pendingDates.add(latestDate);
    return [...pendingDates].sort();
}

function normalizeDateDataResponse(data) {
    const metrics = (Array.isArray(data?.coins) ? data.coins : []).map(coin => ({
        id: coin.id,
        coin_id: coin.id,
        date: coin.date || data.date,
        timestamp: coin.timestamp || null,
        time_precision: coin.timePrecision || coin.time_precision || 'day',
        coin: {
            id: coin.id,
            symbol: coin.symbol,
            name: coin.name,
            current_price: coin.current_price,
            logo_url: coin.logo_url
        },
        otc_index: coin.otcIndex ?? coin.otc_index,
        explosion_index: coin.explosionIndex ?? coin.explosion_index,
        schelling_point: coin.schellingPoint ?? coin.schelling_point,
        entry_exit_type: coin.entryExitType ?? coin.entry_exit_type,
        entry_exit_day: coin.entryExitDay ?? coin.entry_exit_day,
        near_threshold: coin.nearThreshold ?? coin.near_threshold,
        momentum_indicators: coin.momentumIndicators ?? coin.momentum_indicators,
        previous_day_data: coin.previousDayData ?? coin.previous_day_data ?? null,
        otc_index_change_percent: coin.otcChangePercent ?? coin.otc_index_change_percent,
        explosion_index_change_percent: coin.explosionChangePercent ?? coin.explosion_index_change_percent,
        period_quality: coin.period_quality,
        risk_notes: coin.riskNotes ?? coin.risk_notes ?? [],
        strategy_signal: coin.strategySignal ?? coin.strategy_signal ?? null
    }));

    return {
        success: Boolean(data?.success),
        date: data?.date,
        metrics,
        liquidity: data?.liquidityOverview ?? data?.liquidity ?? null,
        optionTuning: data?.optionTuning ?? null,
        trendingCoins: Array.isArray(data?.trendingCoins) ? data.trendingCoins : []
    };
}

async function getUserDataUpdates(chatId, lastSnapshot, latestData) {
    if (!lastSnapshot || lastSnapshot.date >= latestData.date) {
        return [latestData];
    }

    const availableData = await UserAuth.makeUserAuthenticatedRequest(
        chatId,
        'get',
        '/data/available-dates'
    );
    if (!availableData?.success || !Array.isArray(availableData.dates)) {
        throw new Error('Available data dates could not be loaded');
    }

    const pendingDates = getPendingDataDates(
        lastSnapshot.date,
        latestData.date,
        availableData.dates
    );
    const updates = [];

    for (const date of pendingDates) {
        if (date === latestData.date) {
            updates.push(latestData);
            continue;
        }

        const dateData = await UserAuth.makeUserAuthenticatedRequest(
            chatId,
            'get',
            `/data/by-date/${encodeURIComponent(date)}`
        );
        const normalizedData = normalizeDateDataResponse(dateData);
        if (!normalizedData.success || normalizedData.metrics.length === 0) {
            throw new Error(`Data for ${date} could not be loaded`);
        }
        updates.push(normalizedData);
    }

    return updates;
}

async function getUserFavoriteCoins(chatId) {
    try {
        const data = await UserAuth.makeUserAuthenticatedRequest(chatId, 'get', '/favorites');
        // GET /api/favorites 返回的是裸数组，这里同时兼容 { favorites: [] } 包装形态
        if (Array.isArray(data)) {
            return data;
        }
        return Array.isArray(data?.favorites) ? data.favorites : [];
    } catch (error) {
        console.error(`Error fetching favorite coins for user ${chatId}:`, error.message);
        return [];
    }
}

// 检查用户是否已认证
async function isUserAuthenticated(chatId) {
    try {
        const credentials = await UserAuth.getUserCredentials(chatId);
        return credentials !== null;
    } catch (error) {
        return false;
    }
}

// 数据库查询函数
function getAllSubscribedUsers() {
    return new Promise((resolve, reject) => {
        db.all(`SELECT chat_id FROM users WHERE is_subscribed = 1`, [], (err, rows) => {
            if (err) reject(err);
            else resolve(rows.map(row => row.chat_id));
        });
    });
}

// 本地收藏功能已移除，现在使用Dashboard API

function hasNotificationSent(chatId, coinSymbol, notificationType, date) {
    return new Promise((resolve, reject) => {
        db.get(`SELECT id FROM notification_history 
                WHERE chat_id = ? AND coin_symbol = ? AND notification_type = ? AND notification_date = ?`,
            [chatId, coinSymbol, notificationType, date], (err, row) => {
                if (err) reject(err);
                else resolve(!!row);
            });
    });
}

function recordNotification(chatId, coinSymbol, notificationType, date) {
    return new Promise((resolve, reject) => {
        db.run(`INSERT OR IGNORE INTO notification_history 
                (chat_id, coin_symbol, notification_type, notification_date) VALUES (?, ?, ?, ?)`,
            [chatId, coinSymbol, notificationType, date], function(err) {
                if (err) reject(err);
                else resolve(this.lastID);
            });
    });
}

function escapeHtml(value) {
    return String(value ?? 'N/A')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function telegramHtmlToText(message) {
    return String(message || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<a\s+[^>]*>(.*?)<\/a>/gis, '$1')
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function inferWebNotificationCategory(text) {
    if (/动能|撤出信号|油门期/.test(text)) return 'momentum';
    if (/策略|做多|做空|三连升|三连降/.test(text)) return 'strategy';
    if (/收藏/.test(text)) return 'favorite';
    if (/质量|进场期|退场期/.test(text)) return 'quality';
    if (/系统|服务/.test(text)) return 'system';
    return 'market';
}

// 单条提醒只能从文案推断风险；"高质量"不是风险词，不能用来抬高优先级
function inferWebNotificationPriority(text) {
    return /⚠️|‼|撤出|跌破|进入退场/.test(text) ? 'high' : 'normal';
}

// options 里显式给出的字段优先，未给出的再从 TG 文案推断。
// dedupeKey 用于摘要这类正文里带发送时刻的消息：重试时正文会变，去重键不能变。
function buildWebNotificationPayload(message, options = {}) {
    const now = options.now || new Date();
    const rawMessage = String(message || '');
    const content = telegramHtmlToText(rawMessage);
    const titleMatch = rawMessage.match(/^\s*<b>(.*?)<\/b>/is);
    const title = options.title
        || telegramHtmlToText(titleMatch?.[1] || content.split('\n')[0] || '市场通知');
    const coinMatch = rawMessage.match(/<b>([A-Z0-9][A-Z0-9._:-]{0,19})<\/b>\s*·/);
    const notificationDate = isDataDate(options.notificationDate)
        ? options.notificationDate
        : getSchedulerDate(now);
    const digest = crypto
        .createHash('sha256')
        .update(options.dedupeKey || `${notificationDate}\n${rawMessage}`)
        .digest('hex');

    return {
        externalId: options.externalId || `telegram:${digest}`,
        source: options.source || 'telegram',
        title: String(title).slice(0, 160),
        content: content.slice(0, 12000),
        category: options.category || inferWebNotificationCategory(content),
        priority: options.priority || inferWebNotificationPriority(content),
        coinSymbol: options.coinSymbol !== undefined ? options.coinSymbol : (coinMatch?.[1] || null),
        notificationDate,
        metadata: options.metadata || null
    };
}

const DATA_UPDATE_GROUP_CATEGORIES = Object.freeze({
    market_changes: 'market',
    favorite_alerts: 'favorite',
    quality_opportunities: 'quality',
    strategy_signals: 'strategy',
    momentum_alerts: 'momentum'
});

// 优先级按实际命中的信号判定：收藏币种出风险最紧急，其余风险信号为 high，机会类为 normal
function getDataUpdateGroupPriority(group) {
    const items = Array.isArray(group?.content) ? group.content : [];
    switch (group?.type) {
        case 'favorite_alerts':
            return items.length > 0 ? 'critical' : 'normal';
        case 'market_changes':
            return items.some(item => ['explosion_drop_200', 'change_exit_day_1'].includes(item.notificationKey))
                ? 'high' : 'normal';
        case 'quality_opportunities':
            return items.some(item => item.notificationKey === 'quality_exit_start') ? 'high' : 'normal';
        case 'strategy_signals':
            return items.some(item => item.direction === 'short') ? 'high' : 'normal';
        case 'momentum_alerts':
            return items.some(item => item.indicator === '‼') ? 'high' : 'normal';
        default:
            return 'normal';
    }
}

function getDataUpdateGroupCoins(group) {
    const symbols = (Array.isArray(group?.content) ? group.content : [])
        .map(item => item?.coin?.symbol)
        .filter(Boolean);
    return [...new Set(symbols)];
}

const PRIORITY_RANK = Object.freeze({ normal: 0, high: 1, critical: 2 });

// 一期一条网页通知：未读数每期只加 1；各组的分类、优先级、币种放进 metadata 供筛选和 Agent 使用。
// 整条的优先级与分类取本期最高优先级那一组。
function buildDataUpdateWebPayload(notifications, dataDate, now = new Date(), dataVersion = '') {
    const groups = notifications.map(group => ({
        type: group.type,
        category: DATA_UPDATE_GROUP_CATEGORIES[group.type] || 'market',
        priority: getDataUpdateGroupPriority(group),
        coins: getDataUpdateGroupCoins(group)
    }));
    const topGroup = groups.reduce(
        (top, group) => (!top || PRIORITY_RANK[group.priority] > PRIORITY_RANK[top.priority] ? group : top),
        null
    );
    const coins = [...new Set(groups.flatMap(group => group.coins))];
    const body = notifications
        .map(group => `<b>${escapeHtml(group.title)}</b>\n${formatNotificationGroupBody(group)}`)
        .join('\n\n');

    return buildWebNotificationPayload(body, {
        now,
        title: `数据摘要 · ${dataDate}${formatDataVersionTime(dataVersion) ? ` ${formatDataVersionTime(dataVersion)}` : ''}`,
        notificationDate: dataDate,
        dedupeKey: `${DATA_UPDATE_NOTIFICATION_KEY}:${dataDate}${dataVersion ? `:${dataVersion}` : ''}`,
        category: topGroup?.category || 'market',
        priority: topGroup?.priority || 'normal',
        coinSymbol: coins.length === 1 ? coins[0] : null,
        metadata: { dataDate, coins, groups }
    });
}

function formatNumber(value) {
    return value === null || value === undefined ? 'N/A' : String(value);
}

function formatPercent(value) {
    return Number.isFinite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(1)}%` : 'N/A';
}

function getPreviousExplosionIndex(metric) {
    return metric?.previous_day_data?.explosion_index
        ?? metric?.previousDayData?.explosionIndex
        ?? metric?.previousDay?.explosionIndex
        ?? null;
}

function isExplosionDropBelow200(metric) {
    const currentExplosion = Number(metric?.explosion_index);
    const previousExplosionValue = getPreviousExplosionIndex(metric);
    const previousExplosion = Number(previousExplosionValue);
    const hasShortExitSignal = getMomentumIndicators(metric).includes('‼');

    if (hasShortExitSignal && Number.isFinite(currentExplosion) && currentExplosion < 200) {
        return true;
    }

    return Number.isFinite(currentExplosion)
        && previousExplosionValue !== null
        && previousExplosionValue !== undefined
        && Number.isFinite(previousExplosion)
        && previousExplosion >= 200
        && currentExplosion < 200;
}

function isExplosionTurnPositive(metric) {
    const currentExplosion = Number(metric?.explosion_index);
    const previousExplosionValue = getPreviousExplosionIndex(metric);
    const previousExplosion = Number(previousExplosionValue);

    return Number.isFinite(currentExplosion)
        && previousExplosionValue !== null
        && previousExplosionValue !== undefined
        && Number.isFinite(previousExplosion)
        // 由负转正按字面：小于 0 变成大于等于 0，与周期质量的节点定义一致
        && previousExplosion < 0
        && currentExplosion >= 0;
}

function isImportantMomentumIndicator(indicator) {
    return indicator === '$' || indicator === '‼';
}

function getStrategySignal(metric) {
    return metric?.strategy_signal || metric?.strategySignal || null;
}

function isOtcTrendStrategySignal(signal) {
    return signal?.level === 'otc_up_3' || signal?.level === 'otc_down_3';
}

function getTelegramMessageOptions() {
    return {
        parse_mode: 'HTML',
        disable_web_page_preview: true
    };
}

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function(err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
}

function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });
}

function enqueueWebNotification(chatId, payload) {
    return dbRun(
        `INSERT OR IGNORE INTO web_notification_outbox (chat_id, external_id, payload) VALUES (?, ?, ?)`,
        [chatId, payload.externalId, JSON.stringify(payload)]
    );
}

// sqlite 的 CURRENT_TIMESTAMP 是不带时区的 UTC 文本
function parseOutboxTimestamp(value) {
    const text = String(value || '');
    const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text.replace(' ', 'T')}Z`;
    const time = new Date(normalized).getTime();
    return Number.isFinite(time) ? time : Date.now();
}

// 4xx（除鉴权类）说明载荷本身有问题，重试也没用
function isPermanentWebSyncError(error) {
    const status = error?.response?.status;
    return Number.isInteger(status) && status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);
}

// 逐条补写网页通知；成功即删除，失败累计次数，过期或永久性错误才放弃。不向外抛错。
async function flushWebNotificationOutbox({ chatId = null } = {}) {
    let rows;
    try {
        rows = chatId === null
            ? await dbAll(`SELECT id, chat_id, external_id, payload, attempts, created_at FROM web_notification_outbox ORDER BY id LIMIT ${WEB_OUTBOX_BATCH_SIZE}`)
            : await dbAll(`SELECT id, chat_id, external_id, payload, attempts, created_at FROM web_notification_outbox WHERE chat_id = ? ORDER BY id LIMIT ${WEB_OUTBOX_BATCH_SIZE}`, [chatId]);
    } catch (error) {
        console.error('Failed to read web notification outbox:', error.message);
        return;
    }

    const blockedChatIds = new Set();
    for (const row of rows) {
        if (blockedChatIds.has(row.chat_id)) {
            continue;
        }
        try {
            const payload = JSON.parse(row.payload);
            await UserAuth.makeUserAuthenticatedRequest(row.chat_id, 'post', '/notifications', payload);
            await dbRun(`DELETE FROM web_notification_outbox WHERE id = ?`, [row.id]);
        } catch (error) {
            const expired = Date.now() - parseOutboxTimestamp(row.created_at) > WEB_OUTBOX_MAX_AGE_MS;
            const unauthenticated = error?.authFailure === true
                || error?.message === 'No credentials stored'
                || error?.response?.data?.code === 'DEMO_ACCOUNT_READ_ONLY';
            if (expired || unauthenticated || isPermanentWebSyncError(error) || error instanceof SyntaxError) {
                console.error(`Dropping web notification ${row.external_id} for ${row.chat_id}:`, error.message);
                await dbRun(`DELETE FROM web_notification_outbox WHERE id = ?`, [row.id]).catch(() => {});
            } else {
                // 同一轮中某个用户鉴权/网络受阻时跳过其后续积压条目，防止单用户拖慢整轮调度
                if (error?.response?.status === 403 || error?.code === 'ECONNABORTED') {
                    blockedChatIds.add(row.chat_id);
                }
                console.warn(`Web notification ${row.external_id} for ${row.chat_id} will retry:`, error.message);
                await dbRun(
                    `UPDATE web_notification_outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?`,
                    [String(error.message || error).slice(0, 500), row.id]
                ).catch(() => {});
            }
        }
    }
}

// 用户屏蔽或删除了机器人：TG 永远发不出去，不能因此卡住整期的发送记录
function isTelegramChatUnavailable(error) {
    return error?.response?.statusCode === 403 || error?.response?.body?.error_code === 403;
}

// TG 单条上限 4096 字符；留出余量。摘要里每个 HTML 标签都在同一行内闭合，按行拆分不会拆坏标签
const TELEGRAM_MESSAGE_LIMIT = 3800;

function splitTelegramMessage(message, limit = TELEGRAM_MESSAGE_LIMIT) {
    const text = String(message || '');
    if (text.length <= limit) return [text];

    const chunks = [];
    let current = [];
    let currentLength = 0;
    const flush = () => {
        if (current.length > 0) chunks.push(current.join('\n'));
        current = [];
        currentLength = 0;
    };

    text.split('\n').forEach((line) => {
        const addedLength = line.length + (current.length > 0 ? 1 : 0);
        if (currentLength + addedLength > limit) flush();
        current.push(line);
        currentLength += line.length + (current.length > 1 ? 1 : 0);
    });
    flush();
    return chunks;
}

async function sendTelegramChunks(chatId, message) {
    let lastResult = null;
    for (const chunk of splitTelegramMessage(message)) {
        lastResult = await bot.sendMessage(chatId, chunk, getTelegramMessageOptions());
    }
    return lastResult;
}

// TG 与网页并行、互不牵连：网页先入待发表再立即尝试写入；
// TG 失败时抛错让本期不记为已发送，下次检查重试（网页去重键稳定，不会重复）
async function deliverNotification(chatId, telegramMessage, webPayloads) {
    for (const payload of webPayloads) {
        await enqueueWebNotification(chatId, payload);
    }

    const [telegramResult] = await Promise.allSettled([
        sendTelegramChunks(chatId, telegramMessage),
        flushWebNotificationOutbox({ chatId })
    ]);

    if (telegramResult.status === 'rejected') {
        if (isTelegramChatUnavailable(telegramResult.reason)) {
            console.warn(`Telegram chat ${chatId} unavailable, delivered to web only`);
            return null;
        }
        throw telegramResult.reason;
    }
    return telegramResult.value;
}

async function sendTelegramNotification(chatId, message) {
    return deliverNotification(chatId, message, [buildWebNotificationPayload(message)]);
}

function getLastDataUpdateDate(chatId) {
    return new Promise((resolve, reject) => {
        db.get(`SELECT MAX(notification_date) AS last_date FROM notification_history
                WHERE chat_id = ? AND coin_symbol = 'SYSTEM' AND notification_type = ?`,
            [chatId, DATA_UPDATE_NOTIFICATION_KEY], (err, row) => {
                if (err) reject(err);
                else resolve(row?.last_date || null);
            });
    });
}

// 内存基线在重启后为空：用上次已发送那一期的数据当基线，之后的日期照常逐日补发。
// 从没发过（新订阅）或已经发到最新一期时返回 null，保持静默建立基线。
async function getPreviousDataDate(chatId, date) {
    const availableData = await UserAuth.makeUserAuthenticatedRequest(chatId, 'get', '/data/available-dates');
    const dates = (Array.isArray(availableData?.dates) ? availableData.dates : [])
        .filter(value => isDataDate(value) && value < date)
        .sort();
    return dates[dates.length - 1] || null;
}

async function restoreBaselineSnapshot(chatId, latestData) {
    const lastSentDate = await getLastDataUpdateDate(chatId);
    if (!isDataDate(lastSentDate)) {
        return null;
    }

    let baselineDate = lastSentDate;
    if (lastSentDate >= latestData.date) {
        // 最新日期已发过：只有同一天出现了还没发过的新版本才需要补发
        const versionKey = getDataUpdateVersionKey(getDataVersion(latestData));
        if (
            versionKey === DATA_UPDATE_NOTIFICATION_KEY
            || await hasNotificationSent(chatId, 'SYSTEM', versionKey, latestData.date)
        ) {
            return null;
        }
        baselineDate = await getPreviousDataDate(chatId, latestData.date);
        if (!baselineDate) return null;
    }

    try {
        const dateData = await UserAuth.makeUserAuthenticatedRequest(
            chatId,
            'get',
            `/data/by-date/${encodeURIComponent(baselineDate)}`
        );
        const normalizedData = normalizeDateDataResponse(dateData);
        if (!normalizedData.success || normalizedData.metrics.length === 0) {
            return null;
        }
        return createDataSnapshot(normalizedData);
    } catch (error) {
        console.error(`Failed to restore baseline for ${chatId} from ${baselineDate}:`, error.message);
        return null;
    }
}

function shiftDataDate(date, days) {
    const value = new Date(`${date}T00:00:00Z`);
    value.setUTCDate(value.getUTCDate() + days);
    return value.toISOString().slice(0, 10);
}

// 每天清理一次过期发送记录
async function pruneNotificationHistory(now = new Date()) {
    const today = getSchedulerDate(now);
    if (lastHistoryPruneDate === today) return;
    lastHistoryPruneDate = today;

    try {
        await dbRun(
            `DELETE FROM notification_history WHERE notification_date < ?`,
            [shiftDataDate(today, -NOTIFICATION_HISTORY_RETENTION_DAYS)]
        );
    } catch (error) {
        console.error('Failed to prune notification history:', error.message);
    }
}

function formatCoinHeader(coin) {
    return `<b>${escapeHtml(coin?.symbol)}</b> · ${escapeHtml(coin?.name || coin?.symbol)}`;
}

function formatMetricState(metric) {
    if (!metric?.entry_exit_type || metric.entry_exit_type === 'neutral') {
        return '观望';
    }

    const dayText = metric.entry_exit_day ? `第${metric.entry_exit_day}天` : '';
    return `${getTypeDisplay(metric.entry_exit_type)}${dayText}`;
}

function getLastSnapshotCoin(lastSnapshot, symbol) {
    if (!lastSnapshot?.coins || !symbol) {
        return null;
    }

    return lastSnapshot.coins.find(coin => coin.symbol === symbol) || null;
}

// 同一周期内质量标签变化（进场、退场都算）；进退场切换由"新进入进场/退场期"覆盖，不在这里重复
function getPeriodQualityChange(metric, lastSnapshot) {
    const symbol = metric?.coin?.symbol;
    const lastCoin = getLastSnapshotCoin(lastSnapshot, symbol);
    const periodType = metric?.entry_exit_type;

    // 只在明确的质量结论之间切换才算变化；「待观察」「数据不足」不是结论
    const isDefinitiveQuality = quality => /^(高|低)质量(进场|退场)$/.test(String(quality || ''));

    if (
        !['entry', 'exit'].includes(periodType)
        || lastCoin?.entry_exit_type !== periodType
        || !isDefinitiveQuality(metric.period_quality)
        || !isDefinitiveQuality(lastCoin.period_quality)
        || metric.period_quality === lastCoin.period_quality
    ) {
        return null;
    }

    return {
        periodType,
        previousQuality: lastCoin.period_quality,
        currentQuality: metric.period_quality
    };
}

function formatSingleCoinAlert({ title, coinData, reason, action }) {
    const coin = coinData.coin || { symbol: coinData.symbol, name: coinData.name };

    return [
        `<b>${escapeHtml(title)}</b>`,
        '',
        formatCoinHeader(coin),
        `触发：${escapeHtml(reason)}`,
        '',
        `场外：<b>${escapeHtml(formatNumber(coinData.otc_index))}</b>`,
        `爆破：<b>${escapeHtml(formatNumber(coinData.explosion_index))}</b>`,
        `状态：${escapeHtml(formatMetricState(coinData))}`,
        `质量：${escapeHtml(coinData.period_quality || '待评估')}`,
        `谢林：${escapeHtml(formatNumber(coinData.schelling_point))}`,
        '',
        escapeHtml(action)
    ].join('\n');
}

// 每2小时轮询所有币种，检查高质量进场期且在进场期初期的币种
async function checkAllCoinsQualityEntry() {
    console.log('Polling all coins for quality entry opportunities...');
    
    try {
        const subscribedUsers = await getAllSubscribedUsers();
        const currentDate = getSchedulerDate(); // 悉尼时区的 YYYY-MM-DD

        console.log(`Checking quality entry for ${subscribedUsers.length} subscribed users`);

        for (const chatId of subscribedUsers) {
            // 检查用户是否已认证
            const isAuthenticated = await isUserAuthenticated(chatId);
            if (!isAuthenticated) {
                console.log(`User ${chatId} not authenticated, skipping polling`);
                continue;
            }

            try {
                const data = await getUserLatestData(chatId);
                if (!data || !data.success) {
                    console.log(`No data available for user ${chatId}`);
                    continue;
                }

                // 找到高质量进场期且在关键初期（1-3天）的币种
                const qualityEarlyEntryCoins = data.metrics.filter(metric => 
                    metric.entry_exit_type === 'entry' && 
                    (metric.period_quality === '高质量进场' || metric.period_quality?.includes('高质量')) &&
                    metric.entry_exit_day >= 1 && metric.entry_exit_day <= 3
                );

                // 找到爆破指数由负转正的币种
                const explosionTurnPositiveCoins = data.metrics.filter(isExplosionTurnPositive);

                console.log(`Found ${qualityEarlyEntryCoins.length} quality early entry coins and ${explosionTurnPositiveCoins.length} explosion turn positive coins for user ${chatId}`);

                for (const coinData of qualityEarlyEntryCoins) {
                    const coinSymbol = coinData.coin.symbol;
                    
                    // 检查是否已经在今天发送过通知
                    const alreadySent = await hasNotificationSent(chatId, coinSymbol, 'quality_early_entry', currentDate);
                    
                    if (!alreadySent) {
                        const message = formatSingleCoinAlert({
                            title: '高质量进场期初期',
                            coinData,
                            reason: `${coinData.period_quality || '高质量进场'} · ${getTypeDisplay(coinData.entry_exit_type)}第${coinData.entry_exit_day}天`,
                            action: '重要窗口：只在高质量进场初期提醒，后续以 dashboard 跟踪。'
                        });
                        
                        try {
                            await sendTelegramNotification(chatId, message);
                            await recordNotification(chatId, coinSymbol, 'quality_early_entry', currentDate);
                            console.log(`Quality early entry notification sent to ${chatId} for ${coinSymbol}`);
                        } catch (error) {
                            console.error(`Failed to send quality early entry notification to ${chatId}:`, error);
                        }
                    }
                }

                // 处理爆破指数由负转正的币种通知
                for (const coinData of explosionTurnPositiveCoins) {
                    const coinSymbol = coinData.coin.symbol;
                    
                    // 检查是否已经在今天发送过通知
                    const alreadySent = await hasNotificationSent(chatId, coinSymbol, 'explosion_turn_positive', currentDate);
                    
                    if (!alreadySent) {
                        const message = formatSingleCoinAlert({
                            title: '爆破指数由负转正',
                            coinData,
                            reason: `爆破 ${formatNumber(getPreviousExplosionIndex(coinData))} → ${formatNumber(coinData.explosion_index)}`,
                            action: '情绪修复信号：确认是否配合场外和周期质量。'
                        });
                        
                        try {
                            await sendTelegramNotification(chatId, message);
                            await recordNotification(chatId, coinSymbol, 'explosion_turn_positive', currentDate);
                            console.log(`Explosion turn positive notification sent to ${chatId} for ${coinSymbol}`);
                        } catch (error) {
                            console.error(`Failed to send explosion turn positive notification to ${chatId}:`, error);
                        }
                    }
                }
            } catch (userError) {
                console.error(`Error processing quality entry polling for user ${chatId}:`, userError);
            }
        }
    } catch (error) {
        console.error('Error in quality entry polling:', error);
    }
}

// 轮询用户收藏的币种，检查爆破指数跌破200和退场期
async function checkFavoriteCoinsAlerts() {
    console.log('Polling favorite coins for explosion drop and exit alerts...');
    
    try {
        const subscribedUsers = await getAllSubscribedUsers();
        const currentDate = getSchedulerDate(); // 悉尼时区的 YYYY-MM-DD

        console.log(`Checking favorite alerts for ${subscribedUsers.length} subscribed users`);

        for (const chatId of subscribedUsers) {
            // 检查用户是否已认证
            const isAuthenticated = await isUserAuthenticated(chatId);
            if (!isAuthenticated) {
                console.log(`User ${chatId} not authenticated, skipping favorite alerts`);
                continue;
            }

            try {
                // 获取用户的最新数据
                const data = await getUserLatestData(chatId);
                if (!data || !data.success) {
                    console.log(`No latest data available for user ${chatId}`);
                    continue;
                }

                // 获取用户Dashboard的收藏列表（API调用）
                const userFavoriteCoins = await getUserFavoriteCoins(chatId);
                console.log(`User ${chatId} has ${userFavoriteCoins.length} favorite coins from Dashboard`);

                for (const favoriteSymbol of userFavoriteCoins) {
                    const coinData = data.metrics.find(m => m.coin.symbol === favoriteSymbol);
                    
                    if (!coinData) {
                        console.log(`No data found for favorite coin ${favoriteSymbol} for user ${chatId}`);
                        continue;
                    }

                    // 使用当前日期进行去重检查

                    // 1. 检查爆破指数跌破200（从 >=200 降到 <200，或原文出现 ‼）
                    if (isExplosionDropBelow200(coinData)) {
                        const alreadySentExplosion = await hasNotificationSent(chatId, favoriteSymbol, 'explosion_drop_200', currentDate);
                        
                        if (!alreadySentExplosion) {
                            const message = formatSingleCoinAlert({
                                title: '收藏币种跌破 200',
                                coinData,
                                reason: `爆破 ${formatNumber(getPreviousExplosionIndex(coinData))} → ${formatNumber(coinData.explosion_index)}`,
                                action: '关键节点：检查是否需要降低仓位或等待修复。'
                            });
                            
                            try {
                                await sendTelegramNotification(chatId, message);
                                await recordNotification(chatId, favoriteSymbol, 'explosion_drop_200', currentDate);
                                console.log(`Explosion drop notification sent to ${chatId} for ${favoriteSymbol}`);
                            } catch (error) {
                                console.error(`Failed to send explosion drop notification to ${chatId}:`, error);
                            }
                        }
                    }

                    // 2. 检查进入退场期首日
                    if (coinData.entry_exit_type === 'exit' && coinData.entry_exit_day === 1) {
                        const alreadySentExit = await hasNotificationSent(chatId, favoriteSymbol, 'favorite_exit_alert', currentDate);
                        
                        if (!alreadySentExit) {
                            const message = formatSingleCoinAlert({
                                title: '收藏币种进入退场期',
                                coinData,
                                reason: '退场期第1天',
                                action: '周期切换：优先复核持仓和止盈/止损计划。'
                            });
                            
                            try {
                                await sendTelegramNotification(chatId, message);
                                await recordNotification(chatId, favoriteSymbol, 'favorite_exit_alert', currentDate);
                                console.log(`Favorite exit alert sent to ${chatId} for ${favoriteSymbol}`);
                            } catch (error) {
                                console.error(`Failed to send favorite exit alert to ${chatId}:`, error);
                            }
                        }
                    }

                    // 逼近期和单纯场外大涨会留在 dashboard 里看，TG 只推关键节点。
                }
            } catch (userError) {
                console.error(`Error processing favorite alerts for user ${chatId}:`, userError);
            }
        }
    } catch (error) {
        console.error('Error in favorite coins alerts check:', error);
    }
}

async function collectDataUpdateNotifications(chatId, data, lastSnapshot, dataDate) {
    const allNotifications = [];
    const notificationGroups = [
        {
            type: 'market_changes',
            title: '📊 市场重要变化',
            content: analyzeDataChanges(data.metrics, lastSnapshot)
        },
        {
            type: 'favorite_alerts',
            title: '⭐ 收藏币种提醒',
            content: await checkUserFavoriteAlerts(chatId, data.metrics)
        },
        {
            type: 'quality_opportunities',
            title: '🌟 优质机会发现',
            content: await analyzeQualityOpportunities(data.metrics, chatId, dataDate)
        },
        {
            type: 'strategy_signals',
            title: '📌 策略关键信息',
            content: await analyzeStrategySignals(data.metrics, chatId, dataDate)
        },
        {
            type: 'momentum_alerts',
            title: '⚡ 动能信号',
            content: await analyzeMomentumIndicators(data.metrics, chatId, dataDate)
        }
    ];

    notificationGroups.forEach(group => {
        if (group.content.length > 0) {
            allNotifications.push(group);
        }
    });
    return allNotifications;
}

async function recordDataUpdateNotifications(chatId, notifications, dataDate, versionKey = DATA_UPDATE_NOTIFICATION_KEY) {
    // 日期级记录供重启恢复基线（MAX(notification_date)）使用，版本级记录用于同一天多版本去重
    await recordNotification(chatId, 'SYSTEM', DATA_UPDATE_NOTIFICATION_KEY, dataDate);
    if (versionKey !== DATA_UPDATE_NOTIFICATION_KEY) {
        await recordNotification(chatId, 'SYSTEM', versionKey, dataDate);
    }

    for (const notification of notifications) {
        for (const item of notification.content) {
            if (item.notificationKey && item.coin?.symbol) {
                await recordNotification(
                    chatId,
                    item.coin.symbol,
                    item.notificationKey,
                    dataDate
                );
            }
        }
    }
}

// 旧版本的收藏提醒没有节点标识；它们与市场变化里的同名节点是同一事件，用来兼容去重
const FAVORITE_EQUIVALENT_KEYS = Object.freeze({
    favorite_explosion_drop_200: 'explosion_drop_200',
    favorite_exit_day_1: 'change_exit_day_1'
});

// 同一数据日期内已经推过的节点（币种 + 节点类型）不再重复推送
async function filterAlreadyNotifiedItems(chatId, notifications, dataDate) {
    const remaining = [];
    for (const group of notifications) {
        const content = [];
        for (const item of group.content) {
            const symbol = item.coin?.symbol;
            if (!symbol || !item.notificationKey) {
                content.push(item);
                continue;
            }
            const keys = [item.notificationKey, FAVORITE_EQUIVALENT_KEYS[item.notificationKey]].filter(Boolean);
            let alreadySent = false;
            for (const key of keys) {
                if (await hasNotificationSent(chatId, symbol, key, dataDate)) {
                    alreadySent = true;
                    break;
                }
            }
            if (!alreadySent) content.push(item);
        }
        if (content.length > 0) remaining.push({ ...group, content });
    }
    return remaining;
}

async function processDataUpdate(chatId, data, lastSnapshot, currentSnapshot) {
    const dataDate = currentSnapshot.date;
    const version = currentSnapshot.version || '';
    const versionKey = getDataUpdateVersionKey(version);
    const alreadyNotified = await hasNotificationSent(chatId, 'SYSTEM', versionKey, dataDate);
    if (alreadyNotified) {
        console.log(`Data summary for ${dataDate} ${version} already sent to ${chatId}`);
        return;
    }

    const collected = await collectDataUpdateNotifications(
        chatId,
        data,
        lastSnapshot,
        dataDate
    );
    const notifications = await filterAlreadyNotifiedItems(chatId, collected, dataDate);
    if (notifications.length === 0) {
        // 同一天的新版本没有新节点：记为已处理，不再重复分析
        if (collected.length > 0) {
            await recordNotification(chatId, 'SYSTEM', versionKey, dataDate);
            console.log(`No new key nodes for ${dataDate} ${version}, skipped for ${chatId}`);
        }
        return;
    }

    const message = formatComprehensiveNotification(notifications, dataDate, version);
    await deliverNotification(chatId, message, [buildDataUpdateWebPayload(notifications, dataDate, new Date(), version)]);
    await recordDataUpdateNotifications(chatId, notifications, dataDate, versionKey);
    console.log(
        `Comprehensive notification for ${dataDate} sent to ${chatId} with ${notifications.length} types`
    );
}

function formatLongTermLayoutMessage(item) {
    const touchText = item?.condition2?.spotTouched
        ? `现价 <b>${escapeHtml(formatNumber(item.condition2.currentPrice))}</b> ≤ 远期谢林点 <b>${escapeHtml(formatNumber(item.farSchellingPoint))}</b>`
        : `近期日线插针最低 <b>${escapeHtml(formatNumber(item?.condition2?.recentLow))}</b> ≤ 远期谢林点 <b>${escapeHtml(formatNumber(item.farSchellingPoint))}</b>`;
    const prevNode = item?.condition1?.previousNode;
    const latestNode = item?.condition1?.latestNode;

    return [
        `<b>🎯 远期价值左侧布局信号</b>`,
        ``,
        `<b>${escapeHtml(item.symbol)}</b> · ${escapeHtml(item.label || item.symbol)}`,
        `条件1（改善爆破）：${escapeHtml(prevNode?.date || '-')} (OTC ${escapeHtml(formatNumber(prevNode?.otcIndex))}) → <b>${escapeHtml(latestNode?.date || '-')} (OTC ${escapeHtml(formatNumber(latestNode?.otcIndex))})</b>`,
        `条件2（远期谢林）：${touchText}`,
        `周期定位：长期持有（&gt;1年）左侧击球区已双条件共振`
    ].join('\n');
}

async function checkUserLongTermValueAlerts(chatId, currentDate = getSchedulerDate()) {
    if (!UserAuth?.makeUserAuthenticatedRequest) return 0;

    let overview;
    try {
        overview = await UserAuth.makeUserAuthenticatedRequest(chatId, 'get', '/long-term');
    } catch (error) {
        console.warn(`Skipping long-term value check for ${chatId}:`, error.message);
        return 0;
    }

    const readyItems = (Array.isArray(overview?.items) ? overview.items : [])
        .filter(item => item?.enabled && item?.bothMet);
    if (readyItems.length === 0) return 0;

    let sentCount = 0;
    for (const item of readyItems) {
        const anchorDate = item?.condition1?.latestNode?.date || currentDate;
        const notificationType = `long_term_layout:${item.farSchellingPoint}`;
        const alreadySent = await hasNotificationSent(chatId, item.symbol, notificationType, anchorDate);
        if (alreadySent) continue;

        const message = formatLongTermLayoutMessage(item);
        const externalId = `long_term_layout:${item.symbol}:${item.farSchellingPoint}:${anchorDate}`;
        const webPayload = buildWebNotificationPayload(message, {
            externalId,
            source: 'long_term',
            title: `🎯 远期左侧布局信号：${item.label || item.symbol} (${item.symbol})`,
            category: 'long_term',
            priority: 'high',
            coinSymbol: item.symbol,
            notificationDate: currentDate,
            metadata: {
                symbol: item.symbol,
                label: item.label,
                farSchellingPoint: item.farSchellingPoint,
                currentPrice: item?.condition2?.currentPrice ?? null,
                recentLow: item?.condition2?.recentLow ?? null,
            }
        });

        await deliverNotification(chatId, message, [webPayload]);
        await recordNotification(chatId, item.symbol, notificationType, anchorDate);
        sentCount += 1;
    }

    return sentCount;
}

/** Establish a silent per-subscriber baseline; retry unacknowledged changes on later polls. */
async function checkReversalAlerts(chatId, overview, today = getSchedulerDate()) {
    if (!overview?.items?.length) return 0;
    const baselineKey = 'reversal_baseline';
    const baseline = await new Promise((resolve, reject) => {
        db.get(`SELECT MAX(notification_date) AS last_date FROM notification_history
                WHERE chat_id = ? AND coin_symbol = 'SYSTEM' AND notification_type = ?`,
            [chatId, baselineKey], (err, row) => err ? reject(err) : resolve(row?.last_date));
    });
    const since = shiftDataDate(today, -7);
    let count = 0;
    for (const item of overview.items) {
        if (!item.anchor) continue;
        const changes = [...item.transitions, ...(item.risks || [])].sort((a, b) => a.date.localeCompare(b.date));
        for (const event of changes) {
            if (event.date < since) continue;
            const key = `reversal:${event.anchor}:${event.label}`;
            if (await hasNotificationSent(chatId, item.symbol, key, event.date)) continue;
            if (baseline) {
                const info = event.volume
                    ? `收盘 ${formatNumber(event.volume.close)} · 7日量比 ${event.volume.ratio7.toFixed(2)}×`
                    : `场外 ${formatNumber(event.otc)} · 爆破 ${formatNumber(event.explosion)}`;
                const message = [
                    `<b>${escapeHtml(item.symbol)} · ${escapeHtml(event.label)}</b> ${escapeHtml(event.date)}`,
                    `改善点 ${escapeHtml(event.anchor)} · ${formatNumber(item.anchor.previousOtc)} → ${formatNumber(item.anchor.otc)} (+${item.anchor.change.toFixed(2)}%)`,
                    escapeHtml(info),
                ].join('\n');
                await deliverNotification(chatId, message, [buildWebNotificationPayload(message, {
                    externalId: `${key}:${item.symbol}:${event.date}`, category: 'market',
                    title: `${item.symbol} · ${event.label}`, coinSymbol: item.symbol, notificationDate: event.date,
                })]);
                count += 1;
            }
            await recordNotification(chatId, item.symbol, key, event.date);
        }
    }
    if (baseline !== today) await recordNotification(chatId, 'SYSTEM', baselineKey, today);
    return count;
}

// 检查数据更新并按数据日期逐日推送通知
async function checkDataUpdates() {
    console.log('Checking for dashboard data updates...');

    try {
        await flushWebNotificationOutbox();
        await pruneNotificationHistory();

        const subscribedUsers = await getAllSubscribedUsers();
        console.log(`Checking data updates for ${subscribedUsers.length} subscribed users`);

        for (const chatId of subscribedUsers) {
            const isAuthenticated = await isUserAuthenticated(chatId);
            if (!isAuthenticated) {
                console.log(`User ${chatId} not authenticated, skipping data update check`);
                continue;
            }

            try {
                const latestData = await getUserLatestData(chatId);
                if (!latestData || !latestData.success) {
                    console.log(`No latest data available for user ${chatId}`);
                    continue;
                }

                // A daily bar can close between two metric updates. Keep this check independent.
                try {
                    const overview = await UserAuth.makeUserAuthenticatedRequest(chatId, 'get', '/data/reversals');
                    if (overview?.success && overview.date === latestData.date) {
                        await checkReversalAlerts(chatId, overview);
                    }
                } catch (error) {
                    console.warn(`Skipping reversal check for ${chatId}:`, error.message);
                }

                let lastSnapshot = lastDataSnapshot.get(chatId);
                if (!lastSnapshot) {
                    lastSnapshot = await restoreBaselineSnapshot(chatId, latestData);
                    if (!lastSnapshot) {
                        lastDataSnapshot.set(chatId, createDataSnapshot(latestData));
                        console.log(`Initial data baseline stored for user ${chatId}, skipping notifications`);
                        continue;
                    }
                    console.log(`Restored baseline for user ${chatId} from ${lastSnapshot.date}, catching up`);
                }

                const dataUpdates = await getUserDataUpdates(chatId, lastSnapshot, latestData);
                for (const data of dataUpdates) {
                    const currentSnapshot = createDataSnapshot(data);
                    if (shouldProcessDataUpdate(lastSnapshot, currentSnapshot)) {
                        console.log(
                            `Data changes detected for user ${chatId} on ${currentSnapshot.date}, checking notifications...`
                        );
                        await processDataUpdate(chatId, data, lastSnapshot, currentSnapshot);
                    } else {
                        console.log(`No data changes detected for user ${chatId} on ${currentSnapshot.date}`);
                    }

                    lastDataSnapshot.set(chatId, currentSnapshot);
                    lastSnapshot = currentSnapshot;
                }

                await checkUserLongTermValueAlerts(chatId);
            } catch (userError) {
                console.error(`Error checking data updates for user ${chatId}:`, userError);
            }
        }
    } catch (error) {
        console.error('Error in data update check:', error);
    }
}

// 分析数据变化
function analyzeDataChanges(metrics, lastSnapshot = null) {
    const significantChanges = [];
    
    metrics.forEach(metric => {
        const qualityChange = getPeriodQualityChange(metric, lastSnapshot);
        if (qualityChange) {
            const isEntry = qualityChange.periodType === 'entry';
            significantChanges.push({
                coin: metric.coin,
                changeType: isEntry ? '进场质量变化' : '退场质量变化',
                description: `${qualityChange.previousQuality} → ${qualityChange.currentQuality}`,
                notificationKey: isEntry ? 'change_entry_quality' : 'change_exit_quality',
                currentData: {
                    otc_index: metric.otc_index,
                    explosion_index: metric.explosion_index
                }
            });
        }

        // 检查爆破跌破200关键节点
        if (isExplosionDropBelow200(metric)) {
            significantChanges.push({
                coin: metric.coin,
                changeType: '爆破跌破 200',
                description: `爆破 ${formatNumber(getPreviousExplosionIndex(metric))} → ${formatNumber(metric.explosion_index)}`,
                notificationKey: 'explosion_drop_200',
                currentData: {
                    otc_index: metric.otc_index,
                    explosion_index: metric.explosion_index
                }
            });
        }
        
        // 检查进退场状态变化
        if (metric.entry_exit_type === 'entry' && metric.entry_exit_day === 1) {
            significantChanges.push({
                coin: metric.coin,
                changeType: '新进入进场期',
                description: `质量评估：${metric.period_quality || '待评估'}`,
                notificationKey: 'change_entry_day_1',
                currentData: {
                    otc_index: metric.otc_index,
                    explosion_index: metric.explosion_index
                }
            });
        }
        
        if (metric.entry_exit_type === 'exit' && metric.entry_exit_day === 1) {
            significantChanges.push({
                coin: metric.coin,
                changeType: '新进入退场期',
                description: `质量评估：${metric.period_quality || '待评估'}`,
                notificationKey: 'change_exit_day_1',
                currentData: {
                    otc_index: metric.otc_index,
                    explosion_index: metric.explosion_index
                }
            });
        }
    });
    
    // 关键节点不设上限；摘要过长时由 splitTelegramMessage 拆成多条发送
    return significantChanges;
}

// 检查用户收藏币种的所有状态
async function checkUserFavoriteAlerts(chatId, metrics) {
    const alerts = [];
    
    try {
        // 获取用户Dashboard的收藏列表
        const userFavoriteCoins = await getUserFavoriteCoins(chatId);
        
        for (const favoriteSymbol of userFavoriteCoins) {
            const coinData = metrics.find(m => m.coin.symbol === favoriteSymbol);
            
            if (!coinData) continue;
            
            // 检查爆破指数跌破200关键节点
            if (isExplosionDropBelow200(coinData)) {
                alerts.push({
                    coin: coinData.coin,
                    alertType: '爆破跌破 200',
                    description: `爆破 ${formatNumber(getPreviousExplosionIndex(coinData))} → ${formatNumber(coinData.explosion_index)}`,
                    notificationKey: 'favorite_explosion_drop_200',
                    priority: 'high'
                });
            }
            
            // 检查退场期首日
            if (coinData.entry_exit_type === 'exit' && coinData.entry_exit_day === 1) {
                alerts.push({
                    coin: coinData.coin,
                    alertType: '进入退场期',
                    description: `退场期第${coinData.entry_exit_day}天`,
                    notificationKey: 'favorite_exit_day_1',
                    priority: 'high'
                });
            }
        }
    } catch (error) {
        console.error(`Error checking favorite alerts for user ${chatId}:`, error);
    }
    
    // 收藏币种的风险提醒不设上限
    return alerts;
}

// 检查动能指标并发送通知
async function checkMomentumIndicators() {
    console.log('Checking momentum indicators for all subscribed users...');
    
    try {
        const subscribedUsers = await getAllSubscribedUsers();
        const currentDate = getSchedulerDate(); // 悉尼时区的 YYYY-MM-DD

        console.log(`Checking momentum indicators for ${subscribedUsers.length} subscribed users`);

        for (const chatId of subscribedUsers) {
            // 检查用户是否已认证
            const isAuthenticated = await isUserAuthenticated(chatId);
            if (!isAuthenticated) {
                console.log(`User ${chatId} not authenticated, skipping momentum indicators`);
                continue;
            }

            try {
                const data = await getUserLatestData(chatId);
                if (!data || !data.success) {
                    console.log(`No data available for user ${chatId}`);
                    continue;
                }

                // 查找有动能指标的币种
                const coinsWithMomentum = data.metrics.filter(metric =>
                    getMomentumIndicators(metric).length > 0
                );

                console.log(`Found ${coinsWithMomentum.length} coins with momentum indicators for user ${chatId}`);

                for (const coinData of coinsWithMomentum) {
                    const coinSymbol = coinData.coin.symbol;
                    const momentumIndicators = getMomentumIndicators(coinData);
                    
                    // 只推送强动能和短期撤出信号
                    for (const indicator of momentumIndicators.filter(isImportantMomentumIndicator)) {
                        const notificationKey = `momentum_${indicator}`;
                        const alreadySent = await hasNotificationSent(chatId, coinSymbol, notificationKey, currentDate);
                        
                        if (!alreadySent) {
                            const message = formatMomentumNotification(coinData, indicator);
                            
                            try {
                                await sendTelegramNotification(chatId, message);
                                await recordNotification(chatId, coinSymbol, notificationKey, currentDate);
                                console.log(`Momentum ${indicator} notification sent to ${chatId} for ${coinSymbol}`);
                            } catch (error) {
                                console.error(`Failed to send momentum ${indicator} notification to ${chatId}:`, error);
                            }
                        }
                    }
                }
            } catch (userError) {
                console.error(`Error processing momentum indicators for user ${chatId}:`, userError);
            }
        }
    } catch (error) {
        console.error('Error in momentum indicators check:', error);
    }
}

// 格式化动能指标通知消息
function formatMomentumNotification(coinData, indicator) {
    const coin = coinData.coin;
    
    // 动能指标的含义和颜色配置
    const indicatorConfig = {
        '$': { 
            title: '🌟 向上动能强劲', 
            description: '该币种此时有较大的向上动能，可以重点关注',
            priority: 'high'
        },
        '※': { 
            title: '🚀 高速油门期', 
            description: '爆破指数高于200，处于高速油门期',
            priority: 'high'
        },
        '‼': { 
            title: '⚠️ 短期撤出信号', 
            description: '爆破指数从200以上跌至200以下，短期可撤出落袋为安的信号',
            priority: 'high'
        },
        '↑': { 
            title: '📈 连续上涨通道', 
            description: '爆破指数连续2-3天持续上涨，最灵敏的走出阴跌行情进入上升通道指标',
            priority: 'medium'
        },
        'w': { 
            title: '🤔 巨头犹豫期', 
            description: '在退场天数后标注，表示场外巨头准备撤场但可能有犹豫的特殊情况',
            priority: 'medium'
        }
    };
    
    const config = indicatorConfig[indicator] || { 
        title: `📊 动能信号 ${indicator}`, 
        description: '检测到特殊动能信号',
        priority: 'medium'
    };
    
    let message = `<b>${escapeHtml(config.title)}</b>\n\n`;
    message += `${formatCoinHeader(coin)}\n\n`;
    message += `信号：<b>${escapeHtml(indicator)}</b>\n`;
    message += `含义：${escapeHtml(config.description)}\n\n`;
    message += `场外：<b>${escapeHtml(formatNumber(coinData.otc_index))}</b>\n`;
    message += `爆破：<b>${escapeHtml(formatNumber(coinData.explosion_index))}</b>\n`;
    message += `谢林：${escapeHtml(formatNumber(coinData.schelling_point))}\n`;
    
    if (coinData.entry_exit_type && coinData.entry_exit_type !== 'neutral') {
        message += `状态：${escapeHtml(getTypeDisplay(coinData.entry_exit_type))}第${escapeHtml(coinData.entry_exit_day)}天\n`;
    }
    
    if (coinData.period_quality) {
        message += `质量：${escapeHtml(coinData.period_quality)}\n`;
    }
    
    // 根据不同指标添加特定建议
    if (indicator === '$') {
        message += `\n动作：重点关注，确认是否配合周期质量。\n`;
    } else if (indicator === '‼') {
        message += `\n动作：短期撤出信号，优先看风险控制。\n`;
    }
    
    return message;
}

// 分析优质机会
async function analyzeQualityOpportunities(metrics, chatId, currentDate, notificationSentChecker = hasNotificationSent) {
    const opportunities = [];
    
    // 优质进场期机会：只保留前3天
    const qualityEntryCoins = metrics.filter(metric => 
        metric.entry_exit_type === 'entry' && 
        (metric.period_quality === '高质量进场' || metric.period_quality?.includes('高质量')) &&
        metric.entry_exit_day >= 1 && metric.entry_exit_day <= 3
    );
    
    for (const coin of qualityEntryCoins) {
        if (coin.entry_exit_day === 1) {
            const notificationKey = 'quality_entry_start';
            const alreadySent = await notificationSentChecker(chatId, coin.coin.symbol, notificationKey, currentDate);

            if (!alreadySent) {
                opportunities.push({
                    coin: coin.coin,
                    opportunityType: '🌟 刚进入高质量进场期',
                    description: `第${coin.entry_exit_day}天 - ${coin.period_quality}`,
                    indices: {
                        explosion: coin.explosion_index,
                        otc: coin.otc_index
                    },
                    notificationKey: notificationKey,
                    isEarlyEntry: false
                });
            }
            continue;
        }

        // 对于前3天的进场期，使用特殊的去重逻辑（每天都可以通知）
        if (coin.entry_exit_day <= 3) {
            const notificationKey = `quality_entry_day_${coin.entry_exit_day}`;
            const alreadySent = await notificationSentChecker(chatId, coin.coin.symbol, notificationKey, currentDate);
            
            if (!alreadySent) {
                opportunities.push({
                    coin: coin.coin,
                    opportunityType: '🌟 高质量进场期初期',
                    description: `第${coin.entry_exit_day}天 - ${coin.period_quality}`,
                    indices: {
                        explosion: coin.explosion_index,
                        otc: coin.otc_index
                    },
                    notificationKey: notificationKey,
                    isEarlyEntry: true
                });
            }
        }
    }

    const qualityExitStartCoins = metrics.filter(metric =>
        metric.entry_exit_type === 'exit' &&
        (metric.period_quality === '高质量退场' || metric.period_quality?.includes('高质量')) &&
        metric.entry_exit_day === 1
    );

    for (const coin of qualityExitStartCoins) {
        const notificationKey = 'quality_exit_start';
        const alreadySent = await notificationSentChecker(chatId, coin.coin.symbol, notificationKey, currentDate);

        if (!alreadySent) {
            opportunities.push({
                coin: coin.coin,
                opportunityType: '📉 刚进入高质量退场期',
                description: `第${coin.entry_exit_day}天 - ${coin.period_quality}`,
                indices: {
                    explosion: coin.explosion_index,
                    otc: coin.otc_index
                },
                notificationKey: notificationKey,
                isEarlyEntry: false
            });
        }
    }
    
    // 爆破指数由负转正
    const explosionTurnPositiveCoins = metrics.filter(isExplosionTurnPositive);
    
    explosionTurnPositiveCoins.forEach(coin => {
        opportunities.push({
            coin: coin.coin,
            opportunityType: '🚀 爆破指数转正',
            description: `爆破 ${formatNumber(getPreviousExplosionIndex(coin))} → ${formatNumber(coin.explosion_index)}`,
            indices: {
                explosion: coin.explosion_index,
                otc: coin.otc_index
            },
            // 与 checkAllCoinsQualityEntry 共用同一个键，推送后互相去重
            notificationKey: 'explosion_turn_positive',
            isEarlyEntry: false
        });
    });
    
    // 进场/退场首日与负转正都是关键节点，不设上限
    return opportunities;
}

// 分析策略关键信息
async function analyzeStrategySignals(metrics, chatId, currentDate, notificationSentChecker = hasNotificationSent) {
    const alerts = [];

    for (const metric of metrics) {
        const signal = getStrategySignal(metric);
        if (!isOtcTrendStrategySignal(signal)) {
            continue;
        }

        const coin = metric.coin || { symbol: metric.symbol, name: metric.name };
        const coinSymbol = coin?.symbol;
        const notificationKey = `strategy_${signal.level}`;
        const alreadySent = await notificationSentChecker(chatId, coinSymbol, notificationKey, currentDate);

        if (alreadySent) {
            continue;
        }

        const reasons = Array.isArray(signal.reasons) ? signal.reasons.filter(Boolean) : [];
        alerts.push({
            coin,
            signalType: signal.label || (signal.level === 'otc_up_3' ? '做多：场外三连升' : '做空：场外三连降'),
            direction: signal.direction || (signal.level === 'otc_up_3' ? 'long' : 'short'),
            description: reasons.join(' / ') || (signal.level === 'otc_up_3' ? '场外指数连续3天大于1000且上升' : '场外指数连续3天下降'),
            indices: {
                explosion: metric.explosion_index,
                otc: metric.otc_index
            },
            notificationKey
        });
    }

    return alerts.slice(0, 5);
}

// 分析动能指标
async function analyzeMomentumIndicators(metrics, chatId, currentDate) {
    const alerts = [];
    
    // 查找有动能指标的币种
    const coinsWithMomentum = metrics.filter(metric =>
        getMomentumIndicators(metric).length > 0
    );

    for (const coin of coinsWithMomentum) {
        for (const indicator of getMomentumIndicators(coin)) {
            if (!isImportantMomentumIndicator(indicator)) {
                continue;
            }

            const notificationKey = `momentum_${indicator}`;
            const alreadySent = await hasNotificationSent(chatId, coin.coin.symbol, notificationKey, currentDate);
            
            if (!alreadySent) {
                const indicatorConfig = {
                    '$': { title: '🌟 向上动能强劲', priority: 'high' },
                    '※': { title: '🚀 高速油门期', priority: 'high' },
                    '‼': { title: '⚠️ 短期撤出信号', priority: 'high' },
                    '↑': { title: '📈 连续上涨通道', priority: 'medium' },
                    'w': { title: '🤔 巨头犹豫期', priority: 'medium' }
                };
                
                const config = indicatorConfig[indicator] || { 
                    title: `📊 动能信号 ${indicator}`, 
                    priority: 'medium'
                };
                
                alerts.push({
                    coin: coin.coin,
                    indicator: indicator,
                    title: config.title,
                    priority: config.priority,
                    indices: {
                        explosion: coin.explosion_index,
                        otc: coin.otc_index
                    },
                    notificationKey: notificationKey
                });
            }
        }
    }
    
    return alerts.slice(0, 3); // 最多显示3个动能信号
}

// 格式化综合通知消息
function formatComprehensiveNotification(notifications, dataDate = null, dataVersion = '') {
    let message = `<b>Crypto Metrics</b>\n`;
    message += `重要时间提醒\n`;
    if (isDataDate(dataDate)) {
        message += `数据日期：<b>${escapeHtml(dataDate)}</b>\n`;
    }
    const dataTime = formatDataVersionTime(dataVersion);
    if (dataTime) {
        message += `数据时间：<b>${escapeHtml(dataTime)}</b>\n`;
    }
    message += `${new Date().toLocaleString('zh-CN', { timeZone: 'Australia/Sydney' })}\n\n`;

    notifications.forEach((notification, index) => {
        message += `<b>${escapeHtml(notification.title)}</b>\n`;
        message += formatNotificationGroupBody(notification);

        if (index < notifications.length - 1) {
            message += '\n\n';
        }
    });

    message += `\n只推送关键节点；普通波动在 dashboard 查看。`;

    return message;
}

// 单个分组的正文（不含组标题），TG 综合摘要和网页分组通知共用
function formatNotificationGroupBody(notification) {
    let message = '';

        if (notification.type === 'market_changes') {
            notification.content.forEach((change, i) => {
                // 使用分隔线和更清晰的布局
                message += `\n━━━━━━━━━━━━━━━━━━━━\n`;
                message += `${formatCoinHeader(change.coin)}\n`;
                message += `触发：${escapeHtml(change.changeType)}\n`;
                message += `${escapeHtml(change.description)}\n`;
                message += `场外：<b>${escapeHtml(formatNumber(change.currentData?.otc_index))}</b>\n`;
                message += `爆破：<b>${escapeHtml(formatNumber(change.currentData?.explosion_index))}</b>\n`;
                if (i < notification.content.length - 1) {
                    message += `\n`;
                }
            });
        } else if (notification.type === 'favorite_alerts') {
            notification.content.forEach((alert, i) => {
                message += `\n━━━━━━━━━━━━━━━━━━━━\n`;
                message += `${formatCoinHeader(alert.coin)}\n`;
                message += `触发：${escapeHtml(alert.alertType)}\n`;
                message += `${escapeHtml(alert.description)}\n`;
                if (i < notification.content.length - 1) {
                    message += `\n`;
                }
            });
        } else if (notification.type === 'quality_opportunities') {
            notification.content.forEach((opp, i) => {
                message += `\n━━━━━━━━━━━━━━━━━━━━\n`;
                message += `${formatCoinHeader(opp.coin)}\n`;
                message += `触发：${escapeHtml(opp.opportunityType)}\n`;
                message += `${escapeHtml(opp.description)}\n`;
                if (opp.isEarlyEntry) {
                    message += `窗口：高质量进场初期\n`;
                }
                message += `场外：<b>${escapeHtml(formatNumber(opp.indices.otc))}</b>\n`;
                message += `爆破：<b>${escapeHtml(formatNumber(opp.indices.explosion))}</b>\n`;
                if (i < notification.content.length - 1) {
                    message += `\n`;
                }
            });
        } else if (notification.type === 'strategy_signals') {
            notification.content.forEach((signal, i) => {
                message += `\n━━━━━━━━━━━━━━━━━━━━\n`;
                message += `${formatCoinHeader(signal.coin)}\n`;
                message += `触发：${escapeHtml(signal.signalType)}\n`;
                message += `${escapeHtml(signal.description)}\n`;
                message += `方向：${escapeHtml(signal.direction === 'long' ? '做多' : '做空')}\n`;
                message += `场外：<b>${escapeHtml(formatNumber(signal.indices.otc))}</b>\n`;
                message += `爆破：<b>${escapeHtml(formatNumber(signal.indices.explosion))}</b>\n`;
                if (i < notification.content.length - 1) {
                    message += `\n`;
                }
            });
        } else if (notification.type === 'momentum_alerts') {
            notification.content.forEach((alert, i) => {
                message += `\n━━━━━━━━━━━━━━━━━━━━\n`;
                message += `${formatCoinHeader(alert.coin)}\n`;
                message += `触发：${escapeHtml(alert.title)}\n`;
                message += `信号：<b>${escapeHtml(alert.indicator)}</b>\n`;
                message += `场外：<b>${escapeHtml(formatNumber(alert.indices.otc))}</b>\n`;
                message += `爆破：<b>${escapeHtml(formatNumber(alert.indices.explosion))}</b>\n`;
                if (i < notification.content.length - 1) {
                    message += `\n`;
                }
            });
        }

    return message;
}

// 删除原有的checkExitAlerts函数，功能已合并到checkFavoriteCoinsAlerts中

// 辅助函数：判断是否应该发送优质进场期通知
async function shouldSendQualityEntryNotification(coinSymbol, coinData) {
    // 简化的连续3天逻辑 - 在实际应用中，可以查询历史数据来确认
    // 这里基于进场天数和质量评估来判断
    
    if (coinData.entry_exit_day >= 1 && coinData.entry_exit_day <= 7) {
        // 进场期前7天内，且是高质量
        return coinData.period_quality?.includes('高质量');
    }
    
    return false;
}

function getTypeDisplay(type) {
    switch (type) {
        case 'entry': return '进场期';
        case 'exit': return '退场期';
        default: return '观望期';
    }
}

// 定时任务设置
function initializeScheduler() {
    console.log('Initializing scheduler...');

    getSchedulerJobDefinitions().forEach(job => {
        cron.schedule(job.cronExpression, async () => {
            console.log(job.logMessage);
            await runExclusiveJob(job.jobName, checkDataUpdates);
        }, {
            timezone: SCHEDULER_TIMEZONE,
            noOverlap: true
        });
    });

    console.log('Scheduler initialized with the following jobs:');
    console.log('- Every 5 minutes (24/7): Regular data update checks');
    console.log('- Every 2 minutes (2:00 PM - 8:00 PM): Intensive monitoring during core hours');
}

// 立即执行一次检查（用于测试）
async function runImmediateCheck() {
    console.log('Running immediate check...');
    await runExclusiveJob('checkDataUpdates', checkDataUpdates);
    console.log('Immediate check completed');
}

module.exports = {
    initializeDependencies,
    initializeScheduler,
    runImmediateCheck,
    clearUserSnapshot,
    checkAllCoinsQualityEntry,
    checkFavoriteCoinsAlerts,
    checkDataUpdates,
    checkMomentumIndicators,
    __testUtils: {
        analyzeDataChanges,
        analyzeQualityOpportunities,
        analyzeStrategySignals,
        analyzeMomentumIndicators,
        buildDataUpdateWebPayload,
        buildWebNotificationPayload,
        checkUserFavoriteAlerts,
        checkUserLongTermValueAlerts,
        checkReversalAlerts,
        clearUserSnapshot,
        createDataSnapshot,
        deliverNotification,
        flushWebNotificationOutbox,
        formatLongTermLayoutMessage,
        hasDataChanged,
        splitTelegramMessage,
        formatComprehensiveNotification,
        formatMomentumNotification,
        isExplosionDropBelow200,
        isExplosionTurnPositive,
        isImportantMomentumIndicator,
        getSchedulerJobDefinitions,
        getPendingDataDates,
        normalizeDateDataResponse,
        shouldProcessDataUpdate
    }
};
