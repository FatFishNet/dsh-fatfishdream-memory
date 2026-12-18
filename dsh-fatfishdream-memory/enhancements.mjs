/**
 * 「增强功能」的纯逻辑（无 fs、无第三方依赖）。
 *
 * 配置位置：`<记忆根>/enhancements.json`，与 `state.json` 同级。
 * 开关在**插件装载时**读一次；拨动开关只写文件，重启 DSH 后才生效 ——
 * 这样运行中的会话不会因为开关切换而改变系统提示前缀。
 *
 * 本模块只负责归一化 / 文案 / 读文本结果判定；真正的文件读写
 * （`readCached` / `atomicWrite` / `parseJson`）由 `index.js` 注入。
 */

/** 缺省配置。`batchToolCalls` 默认关闭，缺文件 / 坏 JSON 都回落到这里。 */
export const DEFAULT_ENHANCEMENTS = Object.freeze({ version: 1, batchToolCalls: false })

/**
 * 注入给模型的提示段（A 版，2026-12-18 用户选定）。
 *
 * 逐字节稳定：不做语言自适应、不拼时间戳/随机数 —— 任何变化都会让
 * 下一次请求的前缀变化，造成一次缓存未命中。
 */
export const BATCH_TOOL_CALLS_TEXT = `## 省步数：一步内并发互不依赖的调用
每步都会重发整个上下文（命中缓存也计费）。互不依赖的只读调用（read / grep / glob / 只读命令）尽量同一步发 3–5 个；多条互不依赖的 shell 合并成一次；要拿两条结果用 ; 或分开调用，只有后一条依赖前一条成功时才用 &&。
需要上一步结果、同文件 edit、read→edit、破坏性操作都照旧单步。`

/** 固定文案的读取入口（测试与注册点共用，保证逐字节一致）。 */
export function buildBatchSectionText() {
  return BATCH_TOOL_CALLS_TEXT
}

/**
 * 归一化配置对象。
 *
 * - 非对象 / 数组 / null → 默认配置；
 * - `batchToolCalls` 只认布尔 `true`，其余一律 false；
 * - 未知键**保留**（给将来扩展留位，写回时不会把用户/新版本字段抹掉）；
 * - `version` 缺失或非整数时补 1。
 */
export function normalizeEnhancements(parsed) {
  const source =
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  return {
    ...source,
    version: Number.isInteger(source.version) ? source.version : DEFAULT_ENHANCEMENTS.version,
    batchToolCalls: source.batchToolCalls === true,
  }
}

/** 配置对象里开关是否为开（只认布尔 true）。 */
export function isBatchToolCallsEnabled(parsed) {
  return normalizeEnhancements(parsed).batchToolCalls === true
}

/**
 * 读文本 → 归一化配置。
 *
 * @param {() => string | undefined} readText 读文件文本；文件缺失返回 undefined
 * @param {(text: string) => unknown} parseJson 调用方的 parseJson（容忍 BOM）
 * @returns {{config: object, missing: boolean, corrupt: boolean, error?: string}}
 *
 * 语义：
 *   - 文件缺失 → 默认关闭，不报错（不自动创建文件）；
 *   - JSON 损坏 → 默认关闭，**不隔离不改名**（它是用户配置不是记忆数据）；
 *   - 读盘抛错 → 默认关闭，`error` 带上原因，由调用方记一次 diag；
 *   - 其余 → 归一化后的配置。
 */
export function readEnhancementsState(readText, parseJson) {
  let text
  try {
    text = readText()
  } catch (error) {
    return {
      config: { ...DEFAULT_ENHANCEMENTS },
      missing: false,
      corrupt: false,
      error: String(error?.message ?? error),
    }
  }
  if (text === undefined) {
    return { config: { ...DEFAULT_ENHANCEMENTS }, missing: true, corrupt: false }
  }
  try {
    return {
      config: normalizeEnhancements(parseJson(text)),
      missing: false,
      corrupt: false,
    }
  } catch (error) {
    return {
      config: { ...DEFAULT_ENHANCEMENTS },
      missing: false,
      corrupt: true,
      error: String(error?.message ?? error),
    }
  }
}

/** 粗略 token 估算（中文 1 字 ≈ 1 token，按 UTF-8 字节 / 3 取整）。只用于界面提示。 */
export function estimateTextTokens(text) {
  return Math.ceil(Buffer.byteLength(String(text), 'utf8') / 3)
}
