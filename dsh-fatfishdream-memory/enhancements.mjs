/**
 * 「增强功能」的纯逻辑（无 fs、无第三方依赖）。
 *
 * 配置位置：`<记忆根>/enhancements.json`，与 `state.json` 同级。
 * 开关在**插件装载时**读一次；拨动开关只写文件，重启 DSH 后才生效 ——
 * 这样运行中的会话不会因为开关切换而改变系统提示前缀。
 *
 * 现有两个开关：
 *   - `batchToolCalls`：给系统提示追加「一步内并发调用」提示段（PTC 模式不注入）；
 *   - `disableWaitAgent`：给每个 agent 用 `tools.restrict({ deny: ['wait_agent'] })`
 *     隐藏 wait_agent 工具（不改系统提示、不注册工具）。
 *
 * 本模块只负责归一化 / 文案 / 读文本结果判定；真正的文件读写
 * （`readCached` / `atomicWrite` / `parseJson`）由 `index.js` 注入。
 */

/** 缺省配置。两个开关默认关闭，缺文件 / 坏 JSON 都回落到这里。 */
export const DEFAULT_ENHANCEMENTS = Object.freeze({
  version: 1,
  batchToolCalls: false,
  disableWaitAgent: false,
})

/**
 * 注入给模型的提示段（A 版，2026-12-18 用户选定）。
 *
 * 逐字节稳定：不做语言自适应、不拼时间戳/随机数 —— 任何变化都会让
 * 下一次请求的前缀变化，造成一次缓存未命中。
 */
export const BATCH_TOOL_CALLS_TEXT = `## 省步数：一步内并发互不依赖的调用
每步都会重发整个上下文（命中缓存也计费）。互不依赖的只读调用（read / grep / glob / 只读命令）尽量同一步发 3–5 个；多条互不依赖的 shell 合并成一次；要拿两条结果用 ; 或分开调用，只有后一条依赖前一条成功时才用 &&。
需要上一步结果、同文件 edit、read→edit、破坏性操作都照旧单步。`

/**
 * PTC 预设 id（0.4.0-rc.2 / 0.4.1-alpha.1 的 web-app 预设均为 `ptc`）。
 *
 * PTC 模式下模型只能直接调用 `run_code`，工具并发规则已由宿主生成在 SDK 说明里；
 * 我们这段传统「直接并发调用 read/grep/glob」的提示段不再适用，按预设跳过注入。
 */
export const PTC_PRESET_ID = 'ptc'

/** 当前会话预设是否需要注入 batchToolCalls 提示段：PTC 返回 false。 */
export function shouldInjectBatchToolCalls(agentPreset) {
  return agentPreset !== PTC_PRESET_ID
}

/** 按会话预设返回提示段文本：PTC 返回空字符串（零注入），其余返回固定文案。 */
export function buildBatchSectionTextForPreset(agentPreset) {
  return shouldInjectBatchToolCalls(agentPreset) ? BATCH_TOOL_CALLS_TEXT : ''
}

/**
 * 读取会话当前生效的 agent preset。
 *
 * ⚠️ `session.header.agentPreset` 是会话创建时的冻结值；会话中途切换 preset
 * 只追加 `agent-preset/selected` 事件（当前会话 header=standard、实际=ptc）。
 * 必须优先读宿主 `agentPresets.presetForSession(session)` 的投影值；
 * 服务不可用（老会话 / 无 registry）时才退回 header。
 */
export function resolveAgentPreset(agent) {
  const live = agent?.ctx?.get?.('agentPresets')?.presetForSession?.(agent.session)
  return live ?? agent?.session?.header?.agentPreset
}

/** 固定文案的读取入口（测试与注册点共用，保证逐字节一致）。 */
export function buildBatchSectionText() {
  return BATCH_TOOL_CALLS_TEXT
}

/**
 * 归一化配置对象。
 *
 * - 非对象 / 数组 / null → 默认配置；
 * - `batchToolCalls` 只认布尔 `true`，其余一律 false；
 * - `disableWaitAgent` 只认布尔 `true`，其余一律 false；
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
    disableWaitAgent: source.disableWaitAgent === true,
  }
}

/** 配置对象里开关是否为开（只认布尔 true）。 */
export function isBatchToolCallsEnabled(parsed) {
  return normalizeEnhancements(parsed).batchToolCalls === true
}

/** 第二个开关：是否隐藏 wait_agent（只认布尔 true）。 */
export function isDisableWaitAgentEnabled(parsed) {
  return normalizeEnhancements(parsed).disableWaitAgent === true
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
 *   - JSON 损坏，或内容是 null / 数组 / 数字等非对象 → `corrupt: true`，默认关闭，
 *     **不隔离不改名**（它是用户配置不是记忆数据；2026-12-24 P2-5：非对象原来标 corrupt:false
 *     会让 GUI 当成正常「已关闭」展示，用户不知道配置文件被外部写坏过）；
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
    const parsed = parseJson(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const kind = parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed
      return {
        config: { ...DEFAULT_ENHANCEMENTS },
        missing: false,
        corrupt: true,
        error: `配置内容必须是 JSON 对象（实际为 ${kind}），已按损坏处理`,
      }
    }
    return {
      config: normalizeEnhancements(parsed),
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
