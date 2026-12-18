// server/services/openaiService.js - 修复日期解析问题
const { OpenAI } = require('openai');
require('dotenv').config();
const { parseFlexibleDateTime, formatToISO } = require('../utils/timeParser');
const {
  getOpenAIPromptSettings,
  renderPromptTemplate,
} = require('../utils/openaiPromptSettings');
const { resolveOpenAIModelSettings } = require('../utils/openaiModelSettings');
const {
  extractAndStripLongTermSection,
  reconcileParsedLongTermSection,
} = require('../utils/longTermValue');

// 按实际生效配置复用客户端；Admin 配置更新后会自动创建新客户端。
let openaiClientCache = null;

const MOMENTUM_INDICATORS = ['$', '*', '※', '‼', '↑', 'w'];
const DEFAULT_SYSTEM_PROMPT = '你是一个数据清洗专家，请将加密货币指标数据转换为结构化JSON格式。';
// 大批量数据清洗耗时较长，超时放到 6 分钟；同时收紧重试，避免超时后 SDK 再自动重试两轮
const OPENAI_REQUEST_TIMEOUT_MS = 360000;
const OPENAI_MAX_RETRIES = 1;

function getOpenAIClient(settings) {
  if (!settings.apiKey) {
    throw new Error(`请在 Admin AI模型设置或环境变量中配置 ${settings.provider} API Key`);
  }

  const signature = `${settings.baseURL}\u0000${settings.apiKey}`;
  if (openaiClientCache?.signature !== signature) {
    openaiClientCache = {
      signature,
      client: new OpenAI({
        apiKey: settings.apiKey,
        baseURL: settings.baseURL,
        maxRetries: OPENAI_MAX_RETRIES,
        timeout: OPENAI_REQUEST_TIMEOUT_MS,
      }),
    };
  }
  return openaiClientCache.client;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeMomentumIndicators(value) {
  if (Array.isArray(value)) {
    return value
      .map(indicator => String(indicator).trim())
      .filter(indicator => MOMENTUM_INDICATORS.includes(indicator));
  }

  if (typeof value === 'string') {
    const trimmedValue = value.trim();
    if (!trimmedValue) return [];

    try {
      return normalizeMomentumIndicators(JSON.parse(trimmedValue));
    } catch (error) {
      return MOMENTUM_INDICATORS.includes(trimmedValue) ? [trimmedValue] : [];
    }
  }

  return [];
}

function lineContainsCoinAnchor(line, coin) {
  const upperLine = line.toUpperCase();
  const symbol = coin.symbol ? String(coin.symbol).toUpperCase() : '';
  const name = coin.name ? String(coin.name).toUpperCase() : '';

  if (symbol && upperLine.includes(symbol)) return true;
  if (name && upperLine.includes(name)) return true;

  return false;
}

function lineContainsMetricAnchor(line, coin) {
  const hasOtcIndex = Number.isFinite(coin.otcIndex) && line.includes(String(coin.otcIndex));
  const hasExplosionIndex = Number.isFinite(coin.explosionIndex) && line.includes(String(coin.explosionIndex));

  return hasOtcIndex || hasExplosionIndex;
}

function getCoinEvidenceBlock(rawText, coin) {
  if (!rawText || !coin) return '';

  const lines = rawText
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

  const startIndex = lines.findIndex(line => (
    line.includes('场外指数') &&
    (lineContainsCoinAnchor(line, coin) || lineContainsMetricAnchor(line, coin))
  ));

  if (startIndex === -1) {
    return '';
  }

  const blockLines = [lines[startIndex]];
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    if (lines[index].includes('场外指数')) break;
    blockLines.push(lines[index]);
  }

  return blockLines.join('\n');
}

function hasIndicatorSource(indicator, evidenceBlock) {
  if (!indicator || !evidenceBlock) return false;

  const escapedIndicator = escapeRegExp(indicator);
  const numericPrefixPattern = new RegExp(`[-+]?\\d+(?:\\.\\d+)?\\s*${escapedIndicator}(?=$|[\\s,，。;；])`);
  if (numericPrefixPattern.test(evidenceBlock)) {
    return true;
  }

  const standalonePattern = new RegExp(`(^|[\\s,，。;；])${escapedIndicator}(?=$|[\\s,，。;；])`);
  return standalonePattern.test(evidenceBlock);
}

function filterMomentumIndicatorsByRawText(parsedData, rawText) {
  if (!parsedData || !Array.isArray(parsedData.coins)) {
    return parsedData;
  }

  parsedData.coins = parsedData.coins.map(coin => {
    const evidenceBlock = getCoinEvidenceBlock(rawText, coin);
    const sourcedIndicators = normalizeMomentumIndicators(coin.momentumIndicators)
      .filter(indicator => hasIndicatorSource(indicator, evidenceBlock));

    return {
      ...coin,
      momentumIndicators: sourcedIndicators,
    };
  });

  return parsedData;
}

/**
 * 获取默认的AI提示模板
 * @param {string} processedText - 预处理后的文本
 * @returns {string} - 完整的提示文本
 */
function getDefaultPrompt(processedText) {
  return `你是一个加密货币和美股数据解析专家。你的任务是将非结构化的加密货币/美股数据转换为规范的JSON格式。

**当前日期**: ${new Date().toISOString().split('T')[0]} (YYYY-MM-DD)

## 输入数据
\`\`\`
${processedText}
\`\`\`

## 核心解析规则

### 0. 忽略噪音板块（注意与“远期价值板块”严格区分）

- 输入中出现“今日潜力观察”时，从该行开始，到“昨日复盘”或下一个明确主板块标题为止，整段内容一律忽略
- “今日潜力观察”板块里的币种、谢林兜底区、价格点位都不写入 coins、dailyReminder、optionTuning 或任何输出字段
- 示例：\`今日潜力观察 日内大盘不稳时不必操作\\nAgt 谢林兜底区0.0263\\nHood谢林兜底区 105.2\\n昨日复盘\` 中，AGT、HOOD 和对应谢林兜底区全部忽略
- **例外白名单（严禁忽略）**：当出现“◎◎◎◎全新远期价值板块◎◎◎◎”或“长期持有（超过一年）价值潜力观察”或“XX 远期谢林点 N”时，它属于【远期价值板块】，**绝对不能当作“今日潜力观察”忽略**，也**绝对不能写入常规 coins 数组**，必须按下方第 6 节规则解析到独立的 \`longTermValue\` 字段。

### 1. 时间格式解析与输出

#### 输入格式支持
- **日精度**：\`5.9\` 或 \`2024.5.9\`
- **小时精度**：\`5.9 14\` 或 \`2024.5.9 14\`
- **分钟精度**：\`5.9 14:30\` 或 \`2024.5.9 14:30\`
- **ISO日期时间**：\`2026-05-20\`、\`2026-05-20 00:01\` 或 \`2026-05-20T00:01\`

#### 年份处理逻辑
- **省略年份时**：使用当前年份（从上方"当前日期"获取）
- **完整年份**：\`2024.5.9\` → 按指定年份解析
- **简化年份**：\`24.5.9\` → 解析为 \`2024.5.9\`（前两位补20）

#### 输出格式要求（ISO标准）
- 日精度 → \`YYYY-MM-DD\`
- 小时精度 → \`YYYY-MM-DD HH:00\`
- 分钟精度 → \`YYYY-MM-DD HH:MM\`

#### 日期顺序
始终使用美式顺序：**年.月.日** 或 **月.日**

---

### 2. 动能指标识别规则

#### 指标符号定义
| 符号 | 含义 |
|------|------|
| \`$\` | 较大向上动能，重点关注 |
| \`*\` | 爆破指数>200，高速油门期 |
| \`※\` | 爆破指数>200，高速油门期 |
| \`‼\` | 爆破指数从>200跌至<200，短期撤出信号 |
| \`↑\` | 爆破指数连续2-3天上涨，进入上升通道 |
| \`w\` | 场外巨头撤场犹豫信号 |

#### 识别决策树

**✅ 应识别为动能指标**：
- 数值后紧跟的符号：\`爆破指数490$\`、\`场外指数1200※\`
- 数值后用空格分隔的星号：\`爆破指数249 *\`
- 独立出现在数据行中：\`BTC ↑ 场外指数1500\`
- momentumIndicators 只收录输入原文逐字出现的符号
- 爆破指数数值只用于 explosionIndex 字段；原文没有符号时 momentumIndicators 返回 []

#### 币种名称符号处理
- 币种名称前缀：\`$Trump\`、\`$DOGE\` 中的 \`$\` 是名称组成部分
- 标准命名里的符号归入 symbol 解析

#### 识别流程（按顺序执行）
1. **先识别币种名称**（包括其前缀符号）
2. **再查找动能符号**（数值后或独立出现的符号）
3. **验证来源**（确保符号来自同一币种的原始文本）

---

### 3. 币种符号标准化

| 原始名称 | 标准符号 |
|----------|----------|
| 标准币种 | 大写（BTC, ETH, SOL, ZEC, HYPE） |
| 美股纳指OTC / 纳斯达克指数 / 纳指 | NASDAQ |
| 币市流动性 | LIQUIDITY |
| 期权波动率/比特币Vega交易 | VEGA |
| Trump / $Trump | TRUMP |
| 黄金OTC / 黄金 | GOLD |
| 白银 / Xag / XAG / Silver / SILVER | XAG |
| 中国地产 | CN_ESTATE |
| 美国地产 | US_ESTATE |
| 地产/水泥 | ESTATE |
| 布伦特原油 | OIL |
| 美股个股 | 保持原样大写（HOOD, COIN, CIRCLE, TSLA, NVDA, AAPL, GOOG, AXTI, MU, TSM等） |
| 国内人工智能ETF | CN_AI_ETF |
| 国内机器人ETF | CN_ROBOT |
| 国内PCB | CN_PCB |
| 国内MLCC | CN_MLCC |
| 国内半导体 | CN_SEMICONDUCTOR |
| A股指数 | CN_INDEX |
| 国内生猪 / 生猪 / 猪肉CPI / 消费CPI生猪 | CN_HOG |
| 海力士 / SK 海力士 / SK海力士 / SK Hynix / HYNIX / SK_HYNIX | SK_HYNIX |
| 三星电子 / Samsung Electronics / 三星 | SAMSUNG |

---

### 4. 进退场类型识别

| 原文描述 | entryExitType值 |
|----------|-----------------|
| 进场期 | "entry" |
| 退场期 | "exit" |
| 未明确说明 | "neutral" |

---

### 5. 期权调参识别

当输入出现“期权调参”“delta调为中性”“vega正数”“组成 iron condor”“组成 gamma squeeze”等内容时，输出独立的 optionTuning 对象。

| 原文描述 | 输出字段 |
|----------|----------|
| delta调为中性 / delta 中性 / delta neutral | optionTuning.deltaTarget = "neutral" |
| vega 正数 / vega为正 / positive vega | optionTuning.vegaTarget = "positive" |
| 组成 iron condor / 铁鹰 / iron condor | optionTuning.strategy = "iron_condor" |
| 组成 gamma squeeze / gamma squeeze / 伽马挤压 | optionTuning.strategy = "gamma_squeeze" |

遇到其他“组成 X”策略时，将 X 转为小写 snake_case 后填入 optionTuning.strategy，例如“组成 long straddle”输出 "long_straddle"。

保留期权调参相关原文到 optionTuning.rawText。没有期权调参板块时，optionTuning 返回 null。

---

### 6. 全新远期价值板块识别

当输入出现“◎◎◎◎全新远期价值板块◎◎◎◎”“长期持有（超过一年）价值潜力观察”或“标的 远期谢林点 数值”时，输出独立的 \`longTermValue\` 对象：
- 将每一条远期谢林点解析进 \`longTermValue.items\` 数组：\`{ "symbol": "GOLD", "label": "黄金", "farSchellingPoint": 2910 }\`
- \`farSchellingPoint\` 必须是数字：千分位去掉逗号（\`1,200 -> 1200\`）；\`万\` 按普通数值换算（\`4.5万 -> 45000\`）；\`亿\` / \`万亿\` 视为美元估值，按“十亿美元”单位换算以对齐币安盘前合约报价（\`1.1万亿 -> 1100\`、\`5000亿 -> 500\`）
- \`symbol\` 严格遵循上方第 3 节符号标准化（如 \`黄金 -> GOLD\`、\`白银 -> XAG\`、\`纳斯达克指数 -> NASDAQ\`、\`Btc -> BTC\`、\`Eth -> ETH\`、\`Zec -> ZEC\`、\`Hype -> HYPE\`、\`Axti -> AXTI\`、\`Mu -> MU\`、\`Hood -> HOOD\`、\`TSM -> TSM\`）
- **严禁**将远期价值板块中的标的写入 \`coins\` 数组（除非输入其他段落单独给出了该标的当日的 \`场外指数\` / \`爆破指数\`）
- 没有远期价值板块时，\`longTermValue\` 返回 \`null\`

---

## 输出格式（JSON Schema）

{
  "date": "YYYY-MM-DD HH:MM",
  "coins": [
    {
      "symbol": "BTC",
      "otcIndex": 1756,
      "entryExitType": "entry",
      "entryExitDay": 25,
      "explosionIndex": 196,
      "schellingPoint": 96900,
      "nearThreshold": false,
      "momentumIndicators": ["$", "*", "※"]
    }
  ],
  "liquidity": {
    "btcFundChange": 0.2,
    "ethFundChange": -1.7,
    "solFundChange": 0.8,
    "totalMarketFundChange": 0.5,
    "comments": "..."
  },
  "optionTuning": {
    "deltaTarget": "neutral",
    "vegaTarget": "positive",
    "strategy": "gamma_squeeze",
    "rawText": "期权调参原文"
  },
  "longTermValue": {
    "items": [
      {
        "symbol": "GOLD",
        "label": "黄金",
        "farSchellingPoint": 2910
      }
    ],
    "rawText": "远期价值板块原文"
  },
  "dailyReminder": "..."
}

**字段说明**：
- date: 根据输入精度调整格式
- symbol: 标准化大写符号
- otcIndex: 场外指数（数值）
- entryExitType: "entry" | "exit" | "neutral"
- entryExitDay: 进/退场天数（数值）
- explosionIndex: 爆破指数（数值）
- schellingPoint: 谢林点位（数值）
- nearThreshold: 是否逼近阈值（布尔值）
- momentumIndicators: 动能指标数组，无则为[]
- liquidity.btcFundChange: 单位亿美元
- liquidity.comments: 原文描述，保持完整不遗漏
- optionTuning: 期权调参板块；无该板块时返回null
- optionTuning.deltaTarget: "neutral"
- optionTuning.vegaTarget: "positive"
- optionTuning.strategy: "iron_condor" | "gamma_squeeze" | 其他小写 snake_case 策略名
- optionTuning.rawText: 期权调参原文
- longTermValue: 远期价值板块；无该板块时返回null
- longTermValue.items: 远期谢林点数组，每项含 symbol、label、farSchellingPoint（数值）
- longTermValue.rawText: 远期价值板块原文
- dailyReminder: 每日提醒原文

---

## 输出要求

1. **仅返回有效JSON**，无其他文本或解释
2. **保证JSON可解析**，注意逗号、引号、括号匹配
3. **数值类型正确**：数字用number，文本用string，布尔值用boolean
4. **数组处理**：momentumIndicators即使为空也返回[]而非null

---

## 时间格式输出示例（假设当前年份为2025）

| 输入 | 输出 |
|------|------|
| \`5.9\` | \`"2025-05-09"\` |
| \`2024.5.9\` | \`"2024-05-09"\` |
| \`5.9 14\` | \`"2025-05-09 14:00"\` |
| \`2024.5.9 14\` | \`"2024-05-09 14:00"\` |
| \`5.9 14:30\` | \`"2025-05-09 14:30"\` |
| \`2024.5.9 14:30\` | \`"2024-05-09 14:30"\` |
| \`24.5.9\` | \`"2024-05-09"\` |

开始解析数据。`;
}

function getDefaultPromptTemplate() {
  const currentDate = new Date().toISOString().split('T')[0];
  return getDefaultPrompt('{{processedText}}')
    .replace(`**当前日期**: ${currentDate} (YYYY-MM-DD)`, '**当前日期**: {{currentDate}} (YYYY-MM-DD)');
}

async function resolvePromptConfig(processedText) {
  const savedSettings = await getOpenAIPromptSettings();
  const systemPrompt = savedSettings.systemPrompt
    || process.env.OPENAI_SYSTEM_PROMPT
    || DEFAULT_SYSTEM_PROMPT;
  const promptTemplate = savedSettings.userPromptTemplate || process.env.OPENAI_PROMPT || null;
  const prompt = promptTemplate
    ? renderPromptTemplate(promptTemplate, { processedText })
    : getDefaultPrompt(processedText);

  return {
    prompt,
    systemPrompt,
    source: {
      systemPrompt: savedSettings.systemPrompt ? 'database' : (process.env.OPENAI_SYSTEM_PROMPT ? 'env' : 'default'),
      userPromptTemplate: savedSettings.userPromptTemplate ? 'database' : (process.env.OPENAI_PROMPT ? 'env' : 'default'),
    },
  };
}

/**
 * 处理原始加密货币指标数据
 * @param {string} rawText - 原始文本数据
 * @param {Object} [options]
 * @param {string|null} [options.model] - 本次使用的模型名，留空用 Admin 设置里的默认模型
 * @returns {Promise<Object>} - 处理后的结构化JSON数据
 */
async function processRawData(rawText, { model: modelOverride = null } = {}) {
  try {
    console.log('============ 原始输入数据 ============');
    console.log(rawText);

    // 预处理日期 - 在发送到AI前先修复常见格式问题
    const processedText = preprocessDateFormat(rawText);
    const { strippedText, extractedSection } = extractAndStripLongTermSection(processedText);

    // 若用户只提交了“全新远期价值板块”而没有任何常规场外指标/流动性/期权调参，直接确定性秒级返回，免调外部大模型且百分百精准
    const hasRemainingBody = strippedText
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      // 排除第一行纯日期行
      .filter((line, idx) => !(idx === 0 && /^(\d{1,4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?)/.test(line)))
      .length > 0;

    if (extractedSection && !hasRemainingBody) {
      const currentYear = new Date().getFullYear();
      const resolvedDate = validateAndFixDate('', rawText, currentYear);
      console.log('[OPENAI_SERVICE] 纯远期价值板块输入，采用确定性解析快速返回:', resolvedDate);
      return reconcileParsedLongTermSection({
        date: resolvedDate,
        coins: [],
        liquidity: null,
        optionTuning: null,
        longTermValue: extractedSection,
        dailyReminder: null,
      }, rawText);
    }

    const savedPromptCheck = await getOpenAIPromptSettings();
    const customTemplateLacksLongTerm = Boolean(
      savedPromptCheck?.userPromptTemplate
      && !savedPromptCheck.userPromptTemplate.includes('longTermValue')
    );
    // 如果数据库存有旧版自定义 Prompt（未声明 longTermValue），先把远期板块剥离再喂给 AI，彻底防止旧 Prompt 把它当普通币塞进 coins[]
    const textForAI = (extractedSection && customTemplateLacksLongTerm)
      ? strippedText
      : processedText;

    const { prompt, systemPrompt, source: promptSource } = await resolvePromptConfig(textForAI);
    const modelSettings = await resolveOpenAIModelSettings();

    console.log('============ API请求开始 ============');
    const apiStartTime = Date.now();

    // 调用OpenAI API
    const openaiClient = getOpenAIClient(modelSettings);
    const model = modelOverride || modelSettings.model;
    console.log('使用的供应商:', modelSettings.provider);
    console.log('使用的 Base URL:', modelSettings.baseURL);
    console.log('使用的模型:', model);
    console.log('模型来源:', modelOverride ? 'request' : modelSettings.sources.model);
    console.log('模型配置来源:', modelSettings.sources);
    console.log('Prompt来源:', promptSource);
    console.log('数据大小:', rawText.length, '字符');

    // 设置OpenAI API调用超时（6分钟）
    // Promise.race 本身取消不了 HTTP 请求，这里用 AbortController 真正中断，
    // 并在 finally 里清掉定时器，避免每次成功调用都在事件循环里留 6 分钟的悬挂 timer
    const timeoutMs = OPENAI_REQUEST_TIMEOUT_MS;
    const abortController = new AbortController();
    let timeoutTimer = null;
    let response = null;

    try {
      const timeoutPromise = new Promise((_, reject) => {
        timeoutTimer = setTimeout(() => {
          abortController.abort();
          reject(new Error(`OpenAI API 调用超时（${timeoutMs/1000}秒）`));
        }, timeoutMs);
      });

      const apiPromise = openaiClient.chat.completions.create({
        model: model,
        messages: [
          {
            role: "system",
            content: systemPrompt
          },
          {
            role: "user",
            content: prompt
          }
        ],
        response_format: { type: "json_object" }
      }, { signal: abortController.signal });

      response = await Promise.race([apiPromise, timeoutPromise]);
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }

    const apiEndTime = Date.now();
    const apiDuration = ((apiEndTime - apiStartTime) / 1000).toFixed(2);

    console.log('============ API响应 ============');
    console.log(`⏱️ OpenAI API 调用耗时: ${apiDuration} 秒`);

    // 供应商返回结构异常时直接报错，避免伪装成"解析失败"误导排查
    const responseMessage = response?.choices?.[0]?.message;
    if (!responseMessage || typeof responseMessage.content !== 'string' || !responseMessage.content.trim()) {
      console.error('供应商响应结构异常:', JSON.stringify(response, null, 2));
      throw new Error('AI 供应商未返回有效的响应内容');
    }

    console.log(JSON.stringify(responseMessage, null, 2));

    const responseContent = responseMessage.content;
    console.log('============ 响应内容 ============');
    console.log(responseContent);

    // 解析JSON响应
    try {
      const parsedData = JSON.parse(responseContent);
      
      console.log('============ 解析后的数据结构 ============');
      console.log(JSON.stringify(parsedData, null, 2));
      
      // 验证关键字段
      console.log('============ 数据验证 ============');
      console.log('日期存在:', !!parsedData.date);
      console.log('原始日期:', parsedData.date);
      
      // 处理日期 - 确保正确解析并格式化
      const currentYear = new Date().getFullYear();
      if (!parsedData.date) {
        const today = new Date();
        parsedData.date = today.toISOString().split('T')[0];
        console.log('添加默认日期:', parsedData.date);
      } else {
        // 二次检查日期格式，确保正确解析
        parsedData.date = validateAndFixDate(parsedData.date, rawText, currentYear);
        console.log('最终日期:', parsedData.date);
      }
      
      filterMomentumIndicatorsByRawText(parsedData, rawText);
      reconcileParsedLongTermSection(parsedData, rawText);

      // 验证币种数据
      console.log('币种数组存在:', !!parsedData.coins);
      console.log('币种数量:', parsedData.coins ? parsedData.coins.length : 0);
      
      if (parsedData.coins && parsedData.coins.length > 0) {
        console.log('第一个币种示例:');
        console.log(JSON.stringify(parsedData.coins[0], null, 2));
        
        // 验证每个币种的字段
        for (let i = 0; i < parsedData.coins.length; i++) {
          const coin = parsedData.coins[i];
          console.log(`验证币种 ${i+1} (${coin.symbol}):`);
          console.log('- symbol:', typeof coin.symbol, coin.symbol);
          console.log('- otcIndex:', typeof coin.otcIndex, coin.otcIndex);
          console.log('- explosionIndex:', typeof coin.explosionIndex, coin.explosionIndex);
          console.log('- entryExitType:', typeof coin.entryExitType, coin.entryExitType);
          console.log('- entryExitDay:', typeof coin.entryExitDay, coin.entryExitDay);
          console.log('- schellingPoint:', typeof coin.schellingPoint, coin.schellingPoint);
        }
      }
      
      return parsedData;
    } catch (parseError) {
      console.error('解析JSON响应失败:', parseError);
      console.error('原始响应内容:', responseContent);
      throw new Error('Failed to parse the processed data');
    }
  } catch (error) {
    console.error('OpenAI API调用错误:', error);
    console.error('错误详情:', error.stack);
    throw new Error(`Failed to process data: ${error.message}`);
  }
}

/**
 * 预处理原始文本中的日期格式，确保AI能正确理解
 * @param {string} rawText - 原始文本
 * @returns {string} - 预处理后的文本
 */
function preprocessDateFormat(rawText) {
  if (!rawText) return rawText;
  
  // 查找类似"5.9"格式的日期（通常在第一行）
  const lines = rawText.split('\n');
  if (lines.length > 0) {
    // 尝试匹配第一行中的日期格式 x.y
    const dateMatch = lines[0].match(/^\s*(\d{1,2})\.(\d{1,2})\s*$/);
    if (dateMatch) {
      const month = parseInt(dateMatch[1], 10);
      const day = parseInt(dateMatch[2], 10);
      
      // 添加显式标记，帮助AI正确理解
      const currentYear = new Date().getFullYear();
      const formattedDate = `${month}.${day} (月.日，即 ${currentYear}年${month}月${day}日)`;
      lines[0] = formattedDate;
      
      console.log(`预处理日期: 原始"${dateMatch[0]}" -> 处理后"${formattedDate}"`);
      return lines.join('\n');
    }
  }
  
  return rawText;
}

/**
 * 验证并修复日期格式，确保正确解析日期
 * @param {string} date - 原始日期字符串
 * @param {string} rawText - 原始输入文本
 * @param {number} currentYear - 当前年份
 * @returns {string} - 修复后的日期字符串 (YYYY-MM-DD)
 */
function getRawFirstLineTime(rawText) {
  const firstLine = (rawText || '').split('\n')[0]?.trim();
  if (!firstLine) return null;

  const parsedFirstLine = parseFlexibleDateTime(firstLine);
  return parsedFirstLine.isValid ? parsedFirstLine : null;
}

function formatParsedDateByPrecision(parsedDate) {
  if (!parsedDate?.isValid) return null;

  if (parsedDate.precision === 'minute') {
    return formatToISO(parsedDate.timestamp, 'minute');
  }

  if (parsedDate.precision === 'hour') {
    return formatToISO(parsedDate.timestamp, 'hour');
  }

  return parsedDate.date;
}

function extractExplicitYearFromLine(firstLine) {
  if (!firstLine) return null;
  const isoOrSlash = firstLine.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:\b|\s|$)/);
  if (isoOrSlash) return Number(isoOrSlash[1]);
  const shortDot = firstLine.match(/^(\d{2})\.(\d{1,2})\.(\d{1,2})(?:\b|\s|$)/);
  if (shortDot) return 2000 + Number(shortDot[1]);
  const chineseYear = firstLine.match(/(\d{4})年/);
  if (chineseYear) return Number(chineseYear[1]);
  return null;
}

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year
    && check.getUTCMonth() === month - 1
    && check.getUTCDate() === day
  );
}

function validateAndFixDate(date, rawText, currentYear = new Date().getFullYear()) {
  const firstLine = (rawText || '').split('\n')[0]?.trim() || '';
  const explicitYearInFirstLine = extractExplicitYearFromLine(firstLine);
  const rawFirstLineTime = getRawFirstLineTime(rawText);

  if (rawFirstLineTime && rawFirstLineTime.precision !== 'day') {
    return formatParsedDateByPrecision(rawFirstLineTime);
  }

  const parsedReturnedDate = parseFlexibleDateTime(date);
  if (parsedReturnedDate.isValid && parsedReturnedDate.precision !== 'day') {
    return formatParsedDateByPrecision(parsedReturnedDate);
  }

  if (rawFirstLineTime) {
    // 原文首行已经能无歧义解析出有效日期（含 2024.5.9 / 2024-05-09 / 5.9）：
    // 若原文显式带年份则直接采用该年份，否则以传入的 currentYear 拼装，杜绝正则把 2024.5.9 误切为 24.5
    const [parsedYearStr, parsedMonthStr, parsedDayStr] = rawFirstLineTime.date.split('-');
    const resolvedYear = explicitYearInFirstLine || currentYear || Number(parsedYearStr);
    const month = Number(parsedMonthStr);
    const day = Number(parsedDayStr);
    if (isValidCalendarDate(resolvedYear, month, day)) {
      return `${resolvedYear}-${parsedMonthStr}-${parsedDayStr}`;
    }
    return rawFirstLineTime.date;
  }

  // 处理预处理后的首行，如 "5.9 (月.日，即 2026年5月9日)"：仅匹配非年.月.日的独立月.日前缀
  const monthDayPrefixMatch = !/^\d{2,4}\.\d{1,2}\.\d{1,2}/.test(firstLine)
    ? firstLine.match(/^(\d{1,2})\.(\d{1,2})(?!\.\d)(?:\s|\(|$)/)
    : null;
  if (monthDayPrefixMatch) {
    const origMonth = parseInt(monthDayPrefixMatch[1], 10);
    const origDay = parseInt(monthDayPrefixMatch[2], 10);
    const resolvedYear = explicitYearInFirstLine || currentYear;
    if (isValidCalendarDate(resolvedYear, origMonth, origDay)) {
      return `${resolvedYear}-${String(origMonth).padStart(2, '0')}-${String(origDay).padStart(2, '0')}`;
    }
  }

  // 如果 AI 返回了 YYYY-MM-DD 格式，校验日历合法性并尊重显式历史年份
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
    const [yearStr, monthStr, dayStr] = date.trim().split('-');
    const year = parseInt(yearStr, 10);
    const month = parseInt(monthStr, 10);
    const day = parseInt(dayStr, 10);
    if (isValidCalendarDate(year, month, day)) {
      return date.trim();
    }
  }

  if (parsedReturnedDate.isValid) {
    return parsedReturnedDate.date;
  }

  // 兜底：使用本地日历日期而非 UTC 日期，避免东八区/悉尼凌晨差一天
  return formatToISO(new Date(), 'day');
}

module.exports = {
  processRawData,
  __testUtils: {
    DEFAULT_SYSTEM_PROMPT,
    filterMomentumIndicatorsByRawText,
    getCoinEvidenceBlock,
    getDefaultPrompt,
    getDefaultPromptTemplate,
    getOpenAIClient,
    hasIndicatorSource,
    normalizeMomentumIndicators,
    resolveOpenAIModelSettings,
    resolvePromptConfig,
    validateAndFixDate,
  },
};
