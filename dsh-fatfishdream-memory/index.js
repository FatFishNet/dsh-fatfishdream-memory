/**
 * dsh-memory — 本地分层记忆（安全版）
 *
 * 存储（2026-11-13 起以 SQLite 为唯一主存储）：
 *
 *   <root>/
 *     memory.db             ★ 主存储（SQLite，WAL）。四张表：
 *                              profile  用户画像（跨项目，每轮注入）
 *                              rules    规则与偏好（含 scope/kind，按项目注入）
 *                              emotion  情绪记录（插件自动写，不注入）
 *                              logs     记忆流水（不注入，只检索）
 *     policy.md             ★ 唯一的 .md。行为规则，每轮注入「给模型的规则」小节
 *     state.json            项目映射、上次整理日期、待判情绪队列
 *     logs/YYYY-MM-DD.log   插件诊断日志（只给人看，不是记忆）
 *
 * ⚠️ 除 policy.md 外，运行时**不创建、不读取任何 .md 文件**。
 *    记忆全部存在 memory.db 的四张表里。
 *
 * ⚠️ 安全边界（2026-11-11 事故后的设计原则）
 *
 * 事件：工具 schema 里写了 `output.schema: { type: 'json' }`，被宿主拒绝；
 * 修复后仍触发上游 400「工具的参数结构不符合当前模型要求」，导致该 profile
 * 下**所有项目**的会话全部无法发出请求 —— 因为工具 schema 会拼进每一次模型
 * 请求，一个工具坏了就是全局故障。
 *
 * 因此本版本把风险面砍到最小：
 *   1. 永久不注册任何工具，只做注入与情绪捕获 ——
 *      这两者不进入模型请求 schema，坏不了会话。
 *   2. 配置里若还留着 `toolsEnabled`（旧版本字段），会被忽略并留一条诊断日志。
 *
 * 依赖面同样收窄：只硬依赖 systemPrompt。commands / webServer 全部
 * 用 ctx.inject 可选读取，缺失时对应能力自动退化，不会让整行插件不加载。
 */
import { mkdir, readFile, readdir, stat, writeFile, rename, unlink, rm } from 'node:fs/promises'
import { readFileSync, writeFileSync, statSync, statfsSync, appendFileSync, mkdirSync, rmSync, renameSync, unlinkSync, realpathSync, lstatSync } from 'node:fs'
import { dirname, join, resolve, isAbsolute, basename, relative as relativePath } from 'node:path'
import { homedir } from 'node:os'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { fileURLToPath } from 'node:url'

// 数据库存储层（2026-11-13 起为主存储）。
// 放本地模块而不是依赖包：插件仍保持零第三方依赖。
import { createDbStore } from './db-store.mjs'
import { PERSONA_FORBIDDEN } from './db-store.mjs'
// ★ R03：仅 journal 重放与 __testWindow.writeLog 持有的内部 legacy 能力（Symbol）
import { LEGACY_LOG_SCOPE } from './db-store.mjs'
// 表名白名单（2026-11-16 第 7 条）：table 会从 HTTP body 传进来并拼进 SQL，
// 路由层提前校验一次，错误信息才能说清「哪个路由、收到什么值」。
import { assertTable } from './db-store.mjs'
// 工作区清理（2026-12-12）的纯逻辑：env 门 / 禁止 scope / 指纹 / 校验 / 令牌 / 目录归集
import {
  isScopeDeleteEnabled,
  isForbiddenScope,
  fingerprintScopeCounts,
  validateDeleteInput,
  createTokenStore,
  createUnlockGate,
  collectProjectsForScope,
  avoidReservedScope,
  SCOPE_DELETE_UNLOCK_TTL_MS,
} from './scope-delete.mjs'
// 记忆目录权限收窄（2026-12-04）：把默认继承的 `Users: Read` /
// `Authenticated Users: Modify` 收到「只有当前用户」。
// 失败一律降级不抛出 —— 它是加固，不是启动前提，详见该模块头注。
import { securePathPerms } from './dir-perms.mjs'
import { promoteIntegrityLevel, readIntegrityLevel } from './dir-perms.mjs'
// 增强功能（2026-12-18）：纯逻辑放独立模块，index.js 只做 IO 与注册。
import {
  BATCH_TOOL_CALLS_TEXT,
  buildBatchSectionTextForPreset, resolveAgentPreset,
  normalizeEnhancements,
  isBatchToolCallsEnabled,
  isDisableWaitAgentEnabled,
  readEnhancementsState,
  estimateTextTokens,
} from './enhancements.mjs'

/**
 * 插件自身的版本号（显示在 GUI 标题旁）。
 *
 * ⚠️ **单一真相来源是 `package.json`，不要在这里硬编码。**
 * 硬编码的版本号必然会在某次发版时忘记改 —— 界面上就会一直显示旧版本，
 * 而且没有任何报错。所以这里用 `import.meta.url` 反查包目录，
 * 读不到就返回空串（界面自然不显示，不会显示错的）。
 *
 * 为什么同步读：它只在模块加载时跑一次，且是几十字节的文件。
 */
const PACKAGE_VERSION = (() => {
  try {
    // 包目录 = 本文件所在目录。不用 createRequire('./package.json')，
    // 因为 exports 里虽然导出了 ./package.json，但走相对路径更直接、更少依赖。
    //
    // ⚠️ 必须用 fileURLToPath，不能用 new URL(...).pathname ——
    // pathname 是**百分号编码**的：路径含空格会变成 `%20`、含中文会变
    // `%E4%B8%AD`，拼出来的路径根本不存在 → readFileSync 抛 ENOENT →
    // 被下面的 catch 吞成空串 → 界面永远不显示版本号，且零报错。
    //   2026-11-16 实测：克隆到 `D:/我的 项目/` 时版本号静默变空。
    const here = dirname(fileURLToPath(import.meta.url))
    const raw = readFileSync(join(here, 'package.json'), 'utf8')
    // ⚠️ 这里刻意**不调用 parseJson()**：它定义在后面（L613），
    // 虽然函数声明会提升、实际能跑，但让模块顶部的常量依赖后面才出现的工具
    // 太脆弱了 —— 将来有人把它改成 const 箭头函数就会在加载期炸掉。
    // 只用 Node 内置的 JSON.parse 就够，这份文件是包作者自己写的，不会有 BOM。
    const pkg = JSON.parse(raw)
    return typeof pkg?.version === 'string' ? pkg.version : ''
  } catch {
    // 打包/校验环境下读不到是正常情况，静默降级为空串
    return ''
  }
})()

export const name = 'dsh-fatfishdream-memory'

/** 只硬依赖 systemPrompt。其余服务可选，缺失即退化。 */
export const inject = ['systemPrompt']

/**
 * R18-B01：健康自检用的**独立**预期路由清单。
 *
 * 原先 `expectedRoutes` 直接由 `routes.map(...)` 派生，与被测对象同源：
 * 路由表漏了一条，预期清单也跟着少一条，健康检查照样「全部就位」。
 * 这里手写一份独立清单，健康自检拿 `registeredRoutes` 与它精确比对，
 * 路由表多一条 / 少一条都会红。新增或删除路由时必须同步这份清单。
 */
const EXPECTED_ROUTE_PATHS = [
  '/api/dsh-memory/state',
  '/api/dsh-memory/entries',
  '/api/dsh-memory/entry',
  '/api/dsh-memory/archive',
  '/api/dsh-memory/stats-breakdown',
  '/api/dsh-memory/entry/update',
  '/api/dsh-memory/entry/create',
  '/api/dsh-memory/log',
  '/api/dsh-memory/purge',
  '/api/dsh-memory/vacuum',
  '/api/dsh-memory/heartbeat',
  '/api/dsh-memory/entry/delete',
  '/api/dsh-memory/entry/topic',
  '/api/dsh-memory/entry/status',
  '/api/dsh-memory/entry/upgrade-global',
  '/api/dsh-memory/persona-check',
  '/api/dsh-memory/client-report',
  '/api/dsh-memory/search',
  '/api/dsh-memory/root/move',
  '/api/dsh-memory/project/move',
  '/api/dsh-memory/scope/rename',
  '/api/dsh-memory/scope/list',
  '/api/dsh-memory/enhancements',
  '/api/dsh-memory/scope/delete/unlock',
  '/api/dsh-memory/scope/delete/status',
  '/api/dsh-memory/scope/delete/arm',
  '/api/dsh-memory/scope/delete/delete',
]

/**
 * 生产者自有的消息 source.kind。
 *
 * ⚠️ DSH 的 v4 消息格式要求 kind 形如 `plugin:<包名>` —— 一个带冒号的
 * 单字符串，而不是 `{ kind: 'plugin', plugin: '...' }` 这样的两字段结构。
 * 写错会让整个请求以
 *   `format v4 message requires a producer-owned source kind`
 * 失败，而且因为 turn-stopping 是 serial 事件，异常会直接中断本轮会话。
 *
 * 这个值抄自已安装且工作正常的 dsh-auto-handoff（`plugin:` + PLUGIN_ID）。
 */
const PLUGIN_SOURCE_KIND = 'plugin:dsh-fatfishdream-memory'

/**
 * 安全地往对话里插一条消息。
 *
 * 任何失败都必须被吞掉：注入一条提醒是锦上添花，
 * 绝不能因为它让用户的会话发不出请求 —— 这个教训付过两次代价。
 *
 * @returns 是否成功投递
 */
function safePushMessage(agent, text, method = 'steer') {
  try {
    const push = method === 'inject' ? agent?.inject : agent?.steer
    if (typeof push !== 'function') return false
    push.call(agent, {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: PLUGIN_SOURCE_KIND },
    })
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- 配置

/**
 * 最近一次健康自检的结果。
 *
 * 为什么放在模块级：apply（注册点）和 createStore.overview（读状态）
 * 在两个不同的闭包里，只有模块级状态能让两边共享。
 *
 * 为什么需要它：logger 的输出在 DSH 桌面版里用户看不到（没有可访问的
 * console 日志目录）。所以自检结论必须落到用户真能看见的两处 ——
 * 日志文件的 [health-check-verdict] 行，以及设置页「大肥鱼的梦」面板。
 */
const healthState = {
  checked: false,
  ok: false,
  total: 0,
  failed: [],
  // 事件注册失败明细（2026-12-24，A3）：`safeOn` 失败时记录的原因，
  // 由 `runHealthCheck` 写入，供 `/state` 的 health 与面板查看。
  registrationErrors: [],
  checkedAt: undefined,
  // 心跳（2026-11-16 22:35）：最近一次周期心跳的时间戳（epoch ms）。
  //
  // 与 `checkedAt` 的区别，**别混用**：
  //   checkedAt  = 健康**自检**跑完的时刻（只在 apply 后跑一次，或手动触发）
  //   lastBeat   = 周期**心跳**的时刻（每 5 分钟一次，不看任何状态就写）
  //
  // 为什么需要它：内存里有 `Date.now()` 在走，说明进程还活着 ——
  // 这是「进程存活度」这个维度里最便宜、最不会说谎的证据。
  // 它**不表示**记忆在正常写入（那是 writeFailStreak 的职责），
  // 也不表示代码没坏（那是回归测试的职责）。三者各读一个维度，不要互相顶替。
  lastBeat: undefined,
}

const DEFAULT_CONFIG = {
  root: '',
  // 注入预算（字节数，不是 token）。
  //
  // 这几个值被反复顶穿过：facts 300 → 1500，project 300 → 500 → 2048 → 4096。
  // （注：facts / project 是 .md 时代的计量单位，现在分别对应 profile+rules 与项目段，
  //   数值沿用是为了保留「预算总在临界点」这个教训。）
  // 规律是「项目一活跃，结论就长」，每次一小步地加，永远在临界点上。
  // 2026-11-11 一次性给足余量，代价与收益算清楚过：
  //
  //   factsBytes  8000 ≈ 76 条 ≈ 1778 token/轮
  //   policyBytes 8000 ≈ 76 条 ≈ 1778 token/轮
  //   projectBytes 4096 ≈ 39 条 ≈  910 token/轮
  //
  // 注意：这是**上限而非固定开销**。实际只按现有内容的字节数计费，
  // 内容少的时候花得少。所以给足上限不等于每轮多花这些 token。
  //
  // 但仍然保留「用量 N/M 字节」显示：内容真的堆到接近上限时，
  // 该精简的是文件（合并同类、标 [stale]），不是继续加预算 ——
  // 无限膨胀的上下文会稀释真正重要的内容。
  factsBytes: 8000,
  // 全局规则（policy.md「给模型的规则」小节）的注入上限。
  // 规则是「必须遵守的行为约定」而非事实，单独给预算避免互相挤占。
  policyBytes: 8000,
  projectBytes: 4096,
  consolidateDays: 7,
  logMonths: 3,
}

// ---------------------------------------------------------------- 注入序号实验（2026-11-19）

/**
 * 是否给「写流水」那一行追加递增序号，强制它每轮 cache miss。
 *
 * ## 这个实验要回答什么
 *
 * `policy.md` 的「立即执行 log.ps1」那条规则，**每轮都在注入里**（实测
 * `injectedHasWriteRule` 恒 true）。但实测缓存命中率 99.37%，且 84.8% 的
 * step miss < 2000 token —— 说明注入段一直在命中区里，模型拿到的可能是
 * 「算好的旧 KV」而不是每轮重读一遍。
 *
 * 用户假设（2026-11-19）：**规则只有作为 cache miss 时才真正"新鲜"**。
 * 如果成立，让这一行每轮字节不同，就该提高「写流水」的执行率。
 * 如果不成立，说明它一直是共因（有实事才写），本实验会给出否证。
 *
 * ## 成本（实测口径）
 *
 * 本会话 433 step，每 step 多约 2000 miss → +86.6 万 token → **约 0.87 元**。
 * 上限值，实际更低（部分单元会重新命中）。
 *
 * ## 怎么关
 *
 * 改成 `false` 即可。下面三个函数保留，不删。
 */
// 【开关作用】在注入里「写流水」那一行末尾追加不可见递增序号（U+2063#N），
// 强制每轮 cache miss。2026-11-19 实验结论：漏记率 60%→12.9%（p<0.001）。
// 但霍桑效应未排除，且一直没升成正式配置项 —— 现按用户决定禁用（保留代码，不删）。
const POLICY_INJECT_SEQ = false

/** 序号计数器（模块级，进程内递增；重载插件归零） */
let policyInjectSeq = 0

/** 实验开关 + 序号自增。返回本轮的序号。 */
function nextInjectSeq() {
  policyInjectSeq += 1
  return policyInjectSeq
}

/** 开关的统一出口（便于以后加环境变量控制而不改调用点） */
function injectSeqEnabled() {
  return process.env.DSH_MEMORY_NO_INJECT_SEQ === undefined
}

/**
 * 把序号附到「写流水」那一行末尾。
 *
 * ## 为什么用 U+2063 而不是可见字符
 *
 * U+2063 (INVISIBLE SEPARATOR) 在字节层面**确实不同**（必然 cache miss），
 * 但界面上不占位置、不改变阅读体验，也不影响模型对那句话的理解。
 *
 * ⚠️ **不要改成可见的 `#N`** —— 那会让每一轮注入里多出人眼可见的噪音，
 *    而这个实验要验证的正是「不可见的变化是否足够」。
 *
 * ## 匹配失败怎么办
 *
 * 如果 `policy.md` 那一行被用户改写过（不再匹配正则），**原样返回**，
 * 不报错、不阻断注入。实验失效比注入失败轻得多。
 */
function appendInjectSeq(text, seq) {
  const lineRe = /(- 立即执行[^\n]*log\.ps1[^\n]*)/
  if (!lineRe.test(text)) return text
  const mark = `\u2063#${seq}`
  return text.replace(lineRe, (_m, line) => `${line}${mark}`)
}


/**
 * 记忆目录名。盘符探测（第 3 级选址）与首次安装都按这个名字找/建。
 *
 * 2026-11-13 从 `FatFishDream-memory` 改成 `dsh-fatfishdream-memory`：
 * 跟着插件包名走，用户在自己的盘上能一眼认出这是哪个插件的数据目录。
 *
 * 为什么没保留旧名探测（`LEGACY_DIR_NAMES` 那套）：
 * 改名前确认过还没有对外发布、没有老用户，因此不存在「旧库突然读不到」的
 * 风险。**将来若真的要再改名，必须先加旧名探测** —— 否则老用户的记忆会
 * 看着像凭空消失（插件会新建一个空库），这比目录名不直观严重得多。
 *
 * 本机的记忆库仍留在 `<旧记忆根>` 没动：
 * 指针文件（~/.dsh/memory-root.json）优先级高于盘符探测，
 * 所以改常量不影响已有安装的实际位置。
 */
const MEMORY_DIR_NAME = 'dsh-fatfishdream-memory'
const PREFERRED_DRIVE = 'D'

/**
 * 是否 Windows。**必须显式判断，不能靠「有没有 SystemDrive」推断。**
 *
 * 2026-11-17 加：此前所有选址逻辑都假设 Windows 盘符体系。
 * 在 macOS / Linux 上不会崩，但会**静默走到错误的位置**：
 *
 *   `expandRoot('')` → `join('D:\\', NAME)` = `'D:\\dsh-fatfishdream-memory'`
 *   → 在 POSIX 下这是**相对路径** → `resolve()` 补成
 *     `<cwd>/<记忆根>`
 *
 * 于是记忆会**建进当前工作区**，而工作区是「LLM 可以随意操作」的地方
 * —— 恰好违反硬约束 11b（记忆目录必须留在工作区之外，那是安全边界）。
 * 比「找不到记忆」严重得多：用户会以为记忆丢了，实际是写到了仓库里。
 */
const IS_WINDOWS = process.platform === 'win32'

// ---------------------------------------------------------------- 路径工具

function systemDriveLetter() {
  const raw = String(process.env.SystemDrive ?? 'C:').trim().toUpperCase()
  const letter = raw.slice(0, 1)
  return /^[A-Z]$/.test(letter) ? letter : 'C'
}

function isSystemDriveTarget(target) {
  // 非 Windows 没有「盘符」概念：`/` 是唯一根，全部算系统盘。
  // 不能让它恒返回 false —— 那样「记忆在系统盘」的警告永远不会触发。
  if (!IS_WINDOWS) return true
  const letter = String(target ?? '').trim().slice(0, 1).toUpperCase()
  return /^[A-Z]$/.test(letter) && letter === systemDriveLetter()
}

/**
 * 非 Windows 上的默认落点。
 *
 * 选 `~/.dsh/<名称>` 而不是 `~/Documents/<名称>`，理由：
 *   ① 与指针文件 `~/.dsh/memory-root.json` 同处，用户找起来是一处不是两处；
 *   ② macOS 的 `~/Documents` 受 TCC 保护，首次访问会弹「想访问你的文稿」对话框，
 *      而且大概率被 iCloud Drive 同步 —— 记忆库是 SQLite（WAL 模式），
 *      被同步服务在写入中途抓取有损坏风险（硬约束 5 的同源问题）；
 *   ③ `~/.dsh` 是 DSH 自己的目录，语义上就是「这个工具的私有数据」。
 *
 * 本机已证实 `~/.dsh` 存在（`$env:DSH_HOME = <用户主目录>\.dsh`）。
 */
function posixFallbackRoot() {
  const dshHome = String(process.env.DSH_HOME ?? '').trim()
  if (dshHome !== '') return join(dshHome, MEMORY_DIR_NAME)
  return join(homedir(), '.dsh', MEMORY_DIR_NAME)
}

function expandRoot(raw) {
  const value = String(raw ?? '').trim()
  if (value === '') {
    // ⚠️ 这里必须分平台，否则 POSIX 下 `D:\...` 会被当相对路径建进工作区。
    if (!IS_WINDOWS) return posixFallbackRoot()
    return resolve(DEFAULT_CONFIG.root || join(`${PREFERRED_DRIVE}:\\`, MEMORY_DIR_NAME))
  }
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return resolve(homedir(), value.slice(2))
  return resolve(value)
}

/**
 * 枚举非系统盘，D 优先，其余按剩余空间降序。
 *
 * 非 Windows 直接返回 `[]`：没有盘符这东西。
 * 2026-11-17 前这里会循环试 `D:\`~`Z:\` 共 23 次，每次 statSync 都失败 ——
 * 不崩，但白做 23 次同步 IO，且日志里看着像「磁盘全都不可用」。
 */
function listCandidateDrives() {
  if (!IS_WINDOWS) return []
  const systemLetter = systemDriveLetter()
  const found = []
  for (let code = 68; code <= 90; code += 1) {
    const letter = String.fromCharCode(code)
    if (letter === systemLetter) continue
    const root = `${letter}:\\`
    try {
      if (!statSync(root).isDirectory()) continue
    } catch {
      continue
    }
    let free = 0
    try {
      const info = statfsSync(root)
      free = Number(info.bavail) * Number(info.bsize)
    } catch {
      free = 0
    }
    if (free > 0) found.push({ letter, root, free }) // 2026-12-13 修：0 字节可用的只读盘（如 VirtualBox 光驱）不算候选，回落系统盘
  }
  found.sort((left, right) => {
    if (left.letter === PREFERRED_DRIVE) return -1
    if (right.letter === PREFERRED_DRIVE) return 1
    return right.free - left.free || left.letter.localeCompare(right.letter)
  })
  return found
}

function syncPathExists(path) {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * 真写一个探针文件再删掉，验证**记忆根现在能不能写**（2026-12-14，待办 J7）。
 *
 * ## 为什么不能只判存在（这就是 J7 的根因）
 *
 * `syncPathExists()`（上一行）只做 `statSync` —— 它回答的是
 * **「这个路径存在吗」，不是「我现在还能往里写吗」**。
 * 而「根被改成只读 / 磁盘满 / ACL 被改 / 网络盘掉线」这几种状态里，
 * 文件**全都还在**、`statSync` **全都成功**，`root:readable` 一路全绿，
 * 直到模型某轮真去写流水才失败 —— 那时现场已经过去很久了。
 *
 * ## 为什么抽成独立纯函数
 *
 * 原来这段逻辑只活在 `apply` 闭包里的 `checkWritableRoot()` 里，
 * 且它**只记一条 diag、不影响 healthState**。于是同一个「根可写吗」
 * 在文件里有两个口径：日志说不可写、GUI 面板说一切正常。
 * 抽出来让 `checkWritableRoot`（启动探针）与 `runHealthCheck`（周期自检）
 * 调**同一份**实现，判据同源，不可能再出现「一处说能写、一处说不能写」。
 *
 * ## 返回 `{ ok, message }` 而不是抛
 *
 * 调用方一侧要记日志、一侧要填 health 检查项，都不需要异常；
 * 抛出去只会被各自 catch 一次，还把「哪一步失败」的信息丢成 stack。
 *
 * ⚠️ 这是**真写盘**，不是只读探测：网络盘 / 杀软扫描会明显更慢。
 *    所以调用它的频率必须受控（周期自检每 15 分钟一次，见 heartbeat 处注释），
 *    不允许挂到每条消息、每轮、每次注入这些热路径上。
 */
function probeRootWritable(root) {
  try {
    const probe = join(root, `.write-probe-${randomUUID().slice(0, 8)}`)
    writeFileSync(probe, 'ok', 'utf8')
    rmSync(probe, { force: true })
    return { ok: true, message: '' }
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) }
  }
}

/**
 * 记忆目录的「指针」文件：放在 userData 侧，用来记住上次用的根目录。
 *
 * ⚠️ 2026-11-28 删（待办 A5）：这里原本是一个名为 POINTER_FILE 的常量，
 *    值是 `_root.json`。**它已经不存在了，别按旧文档去找它。**
 *
 * 它是**工具路线遗留的死常量**：值是 `_root.json`，而 `pointerPath()` 实际写死用的是
 * `memory-root.json`，**两者不一致**；且全文件零引用。
 *
 * 为什么必须删而不是留着：一个名字正确、值错误的常量**比没有更危险** ——
 * 将来谁「顺手用它」（它有语义、有注释、看着就该用），指针就会被写到
 * 另一个文件名上，表现为「改完记忆根，重启后又变回去」，而实际文件默默多出一个。
 * 这正是本项目反复记的「写死了值、却没人读的字段 = 恒假分支」的邻居形态。
 *
 * 现在文件名只在一处出现（见下面 `POINTER_BASENAME`），值与用法同源，不可能再漂。
 */
const POINTER_BASENAME = 'memory-root.json'

function pointerPath() {
  try {
    return join(homedir(), '.dsh', POINTER_BASENAME)
  } catch {
    return undefined
  }
}

/**
 * 指针文件的诊断留痕。
 *
 * ⚠️ 2026-11-28（待办 D）：这两个函数在**模块级**，而 `diag` 定义在 `apply` 闭包里，
 * 拿不到。所以走「注入 sink」：`apply` 里装配一个写 `diag` 的函数进来。
 * 没装配时退化成空操作 —— 但**至少要有人能接上**，不能像原来那样两个 catch 全空。
 *
 * 为什么需要它：指针写坏 / 读坏时，上游 `resolveRoot` 会当成「没有指针」，
 * 于是**重新选址并覆盖写入指针** → 记忆根**静默漂移**。
 * 用户看到的是「记忆不见了」，日志里一个字都没有。
 */
let pointerLog = () => {}
/** 装配指针诊断 sink（apply 里调）。 */
function setPointerLog(fn) {
  pointerLog = typeof fn === 'function' ? fn : () => {}
}

// ============================================================
// 迁移窗口写入缓冲（待办 B，2026-12-03）
// ============================================================
//
// ## 为什么是**模块级**而不是放在 `apply` 闭包里
//
// 这段逻辑有两个访问方：`/root/move` 路由（在 `apply` 里）和
// `createStore` 暴露的测试钩子（在模块级导出）。放进 `apply` 闭包的话，
// 测试**根本触发不到** —— 而本项目记过判据：「一项能力的证据如果只来自
// 一次性手工实测，它就是零覆盖」。
//
// 所以照 `pointerLog` / `setPointerLog` 的既有手法：状态放模块级，
// `apply` 启动时把 `diag` 装配进来。**不新增第二条日志通道**。
//
// ## 问题长什么样
//
// `/api/dsh-memory/root/move` 的真实顺序：
//
//     migrateRoot()      ← 内部用 VACUUM INTO 把旧库定格成新库快照
//       … 期间 copyTree 各项目 / logs / 根级目录（本机实测 0.35 秒起）
//     rebindDbStore()    ← 在**路由层**，migrateRoot 返回之后才执行
//
// 这两步之间 `dbStore` 仍闭着**旧库**路径（`createDbStore(dbPath)` 把路径
// 闭在对象里）。期间任何写都只落旧库，而新库是切换前那一刻的快照 ——
// 于是窗口内那几条在新库里**不存在**。
//
// 最要命的是 `archive` 原文层：**不可再生**（没有第二份副本，
// `session/event` 也不会重放）。按硬约束 15 的判据，这是数据丢失。
//
// ## 为什么不是「窗口内拒绝写」
//
// docs/TODO.md 早期写的「返回 409 让调用方重试」是错的。`archive` 的两次
// 写在 `session/event` 监听器里，是**先发生、后写库**的事件：拒了就永久没了。
// 那是把「可救回的丢」升级成「救不回的丢」。所以只能**补写**，不能拒绝。
//
// ## 做法：写穿旧库 + 记重放账（不是纯内存缓冲）
//
// 窗口内的写**照常落旧库**（旧库此刻完全健康，且按设计迁移后保留不删），
// 同时把**原始参数**记进 `pendingReplay`；切到新库后逐条重放进新库。
//
// 比「只进内存队列」多两层保险：
//   ① 进程在窗口内崩溃 → 数据已经在旧库，不会凭空消失；
//   ② 迁移失败 → 直接丢弃重放账即可，因为旧库仍是当前库、数据就在里面。
//
// ## 已知代价（写出来，别以为它完美）
//
//   · 重放后新库里的行是**新 id**。窗口内调用方拿到的旧库 id 在新库无意义。
//     目前没有调用方跨迁移使用这个 id，但这是真实的口径差异。
//   · 重放自身失败（新库打不开等）逐条记 `migrate-window-replay-FAILED`，
//     残留数据仍在旧库，需要人处理 —— **绝不静默**。
//   · 只覆盖经 `dbStore` 的这三类写（log / archive / emotion）。GUI 的删除、
//     改分类等操作若在窗口内点下，仍走各自路由的旧行为，不在本缓冲覆盖范围内。

/** 窗口内诊断 sink，由 apply 装配（同 pointerLog）。 */
let migrateWindowLog = () => {}

/** 是否正处于迁移窗口（同步标志，不是 Promise 状态）。 */
let migratingWindow = false

/**
 * 是否已有 `/root/move` 正在执行（2026-12-24 P2-1）。
 * 与 `migratingWindow` 互补：从路由检查到 `beginMigrateWindow()` 同步不可交错；
 * 同时 `migratingWindow === true` 也能拦下通过 `store.migrateWindow.begin()` 已开的窗口。
 */
let rootMoveInFlight = false

/**
 * 迁移根目录前等待在途的增强配置写入落盘（2026-12-24，B5）。
 *
 * 由 apply 装配为当前的 `enhancementWriteQueue`（闭包读取最新队列）。
 * 迁移窗口的 409 只拦新请求；已经进入串行队列的写可能还在
 * 「读旧根配置 → 写盘」途中。不等它，新根会复制到旧值。
 * 默认 resolve：store 被独立使用（没有 apply）时也能正常迁移。
 */
let awaitEnhancementWrites = () => Promise.resolve()

/**
 * 迁移根目录前等待在途的收尾语（policy.md）写入落盘（A03，2026-12-28）。
 * 由 apply 装配为 `heartbeatWriteQueue`；新请求在窗口内由 /heartbeat 直接 409。
 */
let awaitHeartbeatWrites = () => Promise.resolve()

/** 窗口内已落旧库、还需补写进新库的写。 */
const pendingReplay = []

/**
 * 迁移 journal（A03，2026-12-28）：`pendingReplay` 的磁盘副本。
 *
 * 为什么必须有：旧版把「切指针 → 关窗重放」放在内存里，指针一落盘、进程就崩
 * 的话，重放账随进程一起消失，新根永远缺窗口里那几条写（`archive` 不可再生）。
 * 现在在切指针**之前**先把账本原子写到目标根；启动时当前根里若有它，
 * 按幂等键补齐（重放复用旧库行 id，重复重放不会多出行）。
 */
const MIGRATE_JOURNAL_FILE = '.dsh-migrate-journal.json'

/** 最近一次迁移 journal 的位置（迁移是单飞的，一个槽够用）。 */
let activeMigrateJournal = null

/** 按规范化路径比较两个根（Windows 不区分大小写）。 */
function sameRootPath(a, b) {
  try {
    const norm = (p) => (process.platform === 'win32' ? resolve(String(p)).toLowerCase() : resolve(String(p)))
    return norm(a) === norm(b)
  } catch {
    return false
  }
}

/** 删掉迁移 journal（单文件、尽力而为；只删目标根里的迁移账本，不碰源数据）。 */
function removeMigrateJournal(file) {
  if (typeof file !== 'string' || file === '') return false
  try {
    unlinkSync(file)
    return true
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      migrateWindowLog('migrate-journal-remove-FAILED', {
        file,
        code: error?.code ?? null,
        message: String(error?.message ?? error),
      })
    }
    return false
  }
}

/** 清空重放账并复位标志（开窗 / 放弃 / 重放出错时共用）。 */
function clearMigrateWindow() {
  const n = pendingReplay.length
  pendingReplay.length = 0
  migratingWindow = false
  return n
}

function beginMigrateWindow() {
  pendingReplay.length = 0
  migratingWindow = true
  migrateWindowLog('migrate-window-open', { pending: 0 })
}

/**
 * 记录一次窗口内的写，供切库后重放。
 *
 * @param {'log'|'archive'|'emotion'} kind - 要重放的行为
 * @param {object} payload - **原样**的调用参数（不要传已加工过的值）
 * @param {number|null} [sourceId] - 这条写在旧库里的行 id（`logs` / `archive`）。
 *   传入时它就是**幂等键**：切指针后崩溃、启动重放同一份 journal 时按主键
 *   跳过已存在的行（见 replayMigrateItems）。
 * @returns {boolean} true = 已记入重放账；false = 不在窗口内，无需重放
 */
function noteMigrateWindowWrite(kind, payload, sourceId = null) {
  if (migratingWindow !== true) return false
  const sid = Number.isInteger(sourceId) && sourceId > 0 ? sourceId : null
  pendingReplay.push({
    kind,
    payload,
    sourceId: sid,
    key: sid !== null ? `${kind}:${sid}` : `${kind}:${randomUUID()}`,
  })
  migrateWindowLog('migrate-window-write-recorded', { kind, pending: pendingReplay.length })
  return true
}

/**
 * 把取出的重放账逐条写进给定库。
 *
 * 幂等：`sourceId` 是旧库里的主键（窗口内的写落旧库时拿到的 id）。
 * 在目标库按同一主键插入；若该 id 已存在（说明上一次重放已经写过），跳过。
 * 这样「切指针后崩溃 → 重启从 journal 重放」即使重复执行也不会多出行。
 * 生产路径里 rebind 与重放之间没有 await，新库不会在重放前分配出这些 id。
 */
function replayMigrateItems(dbStore, items) {
  let replayed = 0
  let skipped = 0
  let failed = 0
  for (const item of items) {
    try {
      const sid = Number.isInteger(item?.sourceId) && item.sourceId > 0 ? item.sourceId : null
      if (item.kind === 'archive') {
        if (sid !== null && dbStore.getById?.('archive', sid)) {
          skipped += 1
          continue
        }
        dbStore.appendArchive({ ...item.payload, ...(sid !== null ? { id: sid } : {}) })
      } else if (item.kind === 'log') {
        if (sid !== null && dbStore.getById?.('logs', sid)) {
          skipped += 1
          continue
        }
        dbStore.appendLog(item.payload.scope, item.payload.text, {
          ...(item.payload.opts ?? {}),
          // ★ R03：历史账本可能含合法时期写下的 __global__ 流水，显式走 legacy 通道
          allowLegacyScope: LEGACY_LOG_SCOPE,
          ...(sid !== null ? { id: sid } : {}),
        })
      } else if (item.kind === 'emotion') {
        // emotion 没有「按主键静默跳过」的必要：recordEmotion 自己按文本查重（B13）。
        dbStore.recordEmotion(item.payload)
      } else {
        throw new Error(`未知的重放类型：${item.kind}`)
      }
      replayed += 1
    } catch (error) {
      failed += 1
      // 逐条留痕而不是只报总数：重放失败要能定位到是哪一条。
      migrateWindowLog('migrate-window-replay-FAILED', {
        kind: item?.kind,
        message: String(error?.message ?? error),
        note: '该条仍在旧库，新库里没有',
      })
    }
  }
  return { replayed, failed, skipped }
}

/**
 * 提交前把窗口内已落旧库、尚未重放的那批写补进**新库**（A03）。
 *
 * 与 endMigrateWindow 不同：这里**不关窗**。调用方（migrateRoot 的提交段）
 * 在「rebind 新库之后、切指针之前」同步执行它，这样崩溃在切指针之后时
 * 新库已经含有窗口内的写。
 */
function flushMigrateWindowWrites(dbStore) {
  if (migratingWindow !== true) return { replayed: 0, failed: 0, skipped: 0, queued: 0 }
  const queued = pendingReplay.splice(0, pendingReplay.length)
  if (queued.length === 0) return { replayed: 0, failed: 0, skipped: 0, queued: 0 }
  if (dbStore === undefined || dbStore === null) {
    migrateWindowLog('migrate-window-replay-SKIPPED', {
      pending: queued.length,
      reason: 'dbStore 不可用（新库打不开？）',
      note: '这些写仍在旧库，未丢；提交会被中止，旧根保持可用',
    })
    return { replayed: 0, failed: queued.length, skipped: 0, queued: queued.length }
  }
  const rep = replayMigrateItems(dbStore, queued)
  migrateWindowLog('migrate-window-flush', { ...rep, queued: queued.length })
  return { ...rep, queued: queued.length }
}

/**
 * 关窗并处理重放账。
 *
 * @param {object} dbStore - 当前库句柄（切库后传入的应是**新库**）
 * @param {boolean} success - 是否已成功切到新库
 * @returns {{replayed:number, failed:number, discarded:number, skipped:number}}
 */
function endMigrateWindow(dbStore, success) {
  if (migratingWindow !== true) {
    // 没开过窗就关：说明调用方漏了 begin，或 catch 被走了两次。
    // 不抛错（迁移失败路径上抛错会更乱），但必须留痕。
    migrateWindowLog('migrate-window-close-without-open', {
      success,
      pending: pendingReplay.length,
    })
    return { replayed: 0, failed: 0, discarded: 0, skipped: 0 }
  }
  migratingWindow = false
  const journal = activeMigrateJournal
  activeMigrateJournal = null

  if (success !== true) {
    // 迁移失败：root 与 dbStore 都没真正切换，旧库仍是当前库，
    // 数据本来就在里面 —— 丢掉重放账是**正确**的，不是丢数据。
    const discarded = clearMigrateWindow()
    if (journal !== null) removeMigrateJournal(journal.path)
    migrateWindowLog('migrate-window-abort', {
      discarded,
      note: '迁移未成功，数据已在旧库，无需重放',
    })
    return { replayed: 0, failed: 0, discarded, skipped: 0 }
  }

  const queued = pendingReplay.splice(0, pendingReplay.length)
  if (queued.length === 0) {
    if (journal !== null) removeMigrateJournal(journal.path)
    migrateWindowLog('migrate-window-close', { replayed: 0, failed: 0, skipped: 0 })
    return { replayed: 0, failed: 0, discarded: 0, skipped: 0 }
  }
  if (dbStore === undefined || dbStore === null) {
    // 新库没起来（记忆库不可用）：不能假装重放成功。journal 留着，下次启动再试。
    migrateWindowLog('migrate-window-replay-SKIPPED', {
      pending: queued.length,
      reason: 'dbStore 不可用（新库打不开？）',
      note: '这些写仍在旧库，未丢，但新库里没有',
    })
    return { replayed: 0, failed: queued.length, discarded: 0, skipped: 0 }
  }

  const rep = replayMigrateItems(dbStore, queued)
  if (rep.failed > 0) {
    // 有失败条目：journal 留着，下次启动可以再补齐（幂等键保证不会重复）。
    migrateWindowLog('migrate-window-close-with-failures', { ...rep, queued: queued.length })
  } else {
    if (journal !== null) removeMigrateJournal(journal.path)
    migrateWindowLog('migrate-window-close', { ...rep, queued: queued.length })
  }
  return { replayed: rep.replayed, failed: rep.failed, discarded: 0, skipped: rep.skipped }
}

/**
 * 把 `pendingReplay` 原子写到目标根（切指针之前；A03）。
 * 只写目标根 —— 启动时当前根若指向了新根，才找得到它并补齐。
 */
async function persistMigrateJournal(sourceRoot, targetRoot) {
  const path = join(targetRoot, MIGRATE_JOURNAL_FILE)
  const journal = {
    version: 1,
    createdAt: new Date().toISOString(),
    sourceRoot,
    targetRoot,
    items: pendingReplay.map((item) => ({ ...item })),
  }
  await atomicWrite(path, `${JSON.stringify(journal, null, 2)}\n`)
  activeMigrateJournal = { path, sourceRoot, targetRoot }
  migrateWindowLog('migrate-journal-persisted', { path, pending: journal.items.length })
  return path
}

/**
 * 启动时补齐上次迁移留下的 journal（A03）。
 *
 * 只在 `journal.targetRoot === 当前根` 时重放；若当前根还是 sourceRoot
 * （指针未切 / 迁移中止），说明那批写在旧库里，直接删掉账本即可。
 * 重放失败则保留 journal，下次启动再试。**同步**执行（dbStore 方法都是同步的）。
 */
function recoverMigrateJournal(root, dbStore, log = () => {}) {
  const path = join(root, MIGRATE_JOURNAL_FILE)
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { found: false }
    log('migrate-journal-read-FAILED', {
      path,
      code: error?.code ?? null,
      message: String(error?.message ?? error),
    })
    return { found: false, error: 'read-failed' }
  }
  let journal = null
  try {
    journal = parseJson(text)
  } catch (error) {
    log('migrate-journal-CORRUPT', {
      path,
      message: String(error?.message ?? error),
      note: '无法解析，保留原文件供人工检查；启动不因此失败',
    })
    return { found: true, error: 'corrupt' }
  }
  if (!journal || journal.version !== 1 || !Array.isArray(journal.items)) {
    log('migrate-journal-INVALID', { path, note: '结构不符合 version=1，保留原文件' })
    return { found: true, error: 'invalid' }
  }
  if (!sameRootPath(journal.targetRoot, root)) {
    // 不是本根的账本（例如用户把旧目标目录又当成普通目录搬了）。不动。
    log('migrate-journal-foreign', {
      path,
      journalTarget: journal.targetRoot,
      currentRoot: root,
    })
    return { found: true, ignored: true }
  }
  if (sameRootPath(journal.sourceRoot, root)) {
    removeMigrateJournal(path)
    log('migrate-journal-stale-removed', { path, reason: '当前根仍是源根，迁移未提交' })
    return { found: true, stale: true }
  }
  if (dbStore === undefined || dbStore === null) {
    log('migrate-journal-replay-SKIPPED', {
      path,
      pending: journal.items.length,
      reason: 'db-unavailable',
    })
    return { found: true, error: 'db-unavailable' }
  }
  const rep = replayMigrateItems(dbStore, journal.items)
  log('migrate-journal-recovered', { path, ...rep, total: journal.items.length })
  if (rep.failed === 0) removeMigrateJournal(path)
  return { found: true, ...rep }
}

/**
 * 原子写一个 UTF-8 文本文件（同步版）。
 *
 * 为什么不用 `writeFileSync` 直接写：**写到一半掉电 / 进程被杀**，
 * 留下的是**半截 JSON** —— 下次启动 `parseJson` 抛错 → 退回 fallback →
 * 指针被当成「没有」→ 记忆根漂移。`temp + rename` 保证「要么旧内容、要么新内容」。
 *
 * 为什么是同步版：调用方 `resolveRoot` 是同步函数（启动路径，且被 4 处同步调用），
 * 改成 async 会波及整条启动链。`renameSync` 本来就够用。
 */
function atomicWriteFileSync(path, content) {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temp, content, 'utf8')
  try {
    renameSync(temp, path)
  } catch (error) {
    // rename 失败别留下垃圾 temp 文件（它会一直被误认为是「写了一半的新内容」）
    try {
      unlinkSync(temp)
    } catch {
      /* temp 清不掉也不影响正确性，只是脏 */
    }
    throw error
  }
}

/**
 * 读取上次记录的根目录。指针只作提示，路径不存在时会被忽略。
 *
 * ⚠️ 2026-11-28（待办 D）：两种失败必须**分开**，原来共用一个空 catch。
 *
 * | 情况 | 正确反应 |
 * |---|---|
 * | 文件不存在（ENOENT） | 静默返回 undefined —— 这是**首次安装的正常路径**，不该报错 |
 * | 文件存在但内容坏了 | **留痕** —— 否则它会一路静默到「重新选址 + 覆盖指针」 |
 */
function readPointer() {
  const path = pointerPath()
  if (path === undefined) return undefined
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    // 只有 ENOENT 才是「从来没写过指针」，其余（EACCES / EBUSY / EIO）都是异常
    if (error?.code !== 'ENOENT') {
      pointerLog('pointer-read-FAILED', {
        path,
        code: error?.code ?? null,
        message: String(error?.message ?? error),
      })
    }
    return undefined
  }
  try {
    const parsed = parseJson(text)
    const root = typeof parsed?.root === 'string' ? parsed.root.trim() : ''
    if (root === '') {
      // 文件在、但结构不对（空对象 / root 不是字符串 / 被手工改坏）
      pointerLog('pointer-INVALID', { path, bytes: Buffer.byteLength(text, 'utf8') })
      return undefined
    }
    return { root, savedAt: parsed?.savedAt ?? null }
  } catch (error) {
    // 文件在但**解析不了** —— 这是最该留痕的一种，它意味着「指针内容没了」
    pointerLog('pointer-CORRUPT', {
      path,
      bytes: Buffer.byteLength(text, 'utf8'),
      message: String(error?.message ?? error),
    })
    return undefined
  }
}

/** 记录当前根目录，供下次启动与多盘场景复用。 */
function writePointer(root) {
  const path = pointerPath()
  if (path === undefined) return
  try {
    mkdirSync(dirname(path), { recursive: true })
    const payload = JSON.stringify({ root, savedAt: new Date().toISOString() }, null, 2)
    // ⚠️ 2026-11-28（待办 D）：原来是裸 `writeFileSync` —— 写一半就是坏 JSON，
    // 而坏指针会被下一次启动当成「没有指针」→ 记忆根漂移。
    atomicWriteFileSync(path, `${payload}\n`)
  } catch (error) {
    // ⚠️ 原来这里是**空 catch**（注释写「指针写不了不该影响插件」）。
    //    不影响插件是对的，但**不留痕是错的** —— 指针写失败 =
    //    下次启动找不到记忆目录，而这个失败当时完全不可见。
    //    仍然不抛（启动路径上抛错会让插件起不来），但必须留痕。
    pointerLog('pointer-write-FAILED', {
      path,
      root,
      code: error?.code ?? null,
      message: String(error?.message ?? error),
    })
  }
}

/**
 * 系统盘上的兜底位置：`<用户文档>\<MEMORY_DIR_NAME>`（当前即 FatFishDream-memory）。
 *
 * 为什么不用 `C:\<MEMORY_DIR_NAME>`：
 *   系统盘根目录是最容易被清理工具、重装流程、磁盘清理向导丢掉的地方；
 *   而「文档」目录在系统重装、换机、迁移时通常会被用户备份或由工具带走
 *   （OneDrive 等同步客户端默认也会覆盖它）。记忆是纯文本，放进用户
 *   自己的文档里，用户能看见、能复制走、能一起备份 —— 这是最后一道防线。
 *
 * 取不到文档目录时退回用户主目录下的同名目录。
 *
 * ⚠️ 目录名一律走 MEMORY_DIR_NAME 常量，不要在代码或 UI 文案里写死。
 * 2026-11-11 踩过：常量改成 FatFishDream-memory 之后，设置页说明文字
 * 还写着「Documents\dsh-memory」，界面上显示的是旧名字。
 */
function systemFallbackRoot() {
  // ⚠️ 2026-11-17：非 Windows 走独立分支，不再复用「~/Documents」。
  //   原因见 posixFallbackRoot() 的注释（TCC 弹窗 + iCloud 同步 SQLite 的风险）。
  if (!IS_WINDOWS) return posixFallbackRoot()
  const home = homedir()
  const documents = join(home, 'Documents')
  try {
    if (statSync(documents).isDirectory()) return join(documents, MEMORY_DIR_NAME)
  } catch {
    /* 没有 Documents 目录（少见），落到下面的兜底 */
  }
  return join(home, MEMORY_DIR_NAME)
}

/**
 * 解析记忆根目录。四级优先，顺序是刻意设计的：
 *
 *   1. config 里写了明确路径
 *      用户在 patch 或设置页亲手指定的，最高优先级，不再做任何猜测。
 *
 *   2. 指针文件记录的路径（`~/.dsh/memory-root.json`）
 *      这是本插件上次实际使用的目录。它解决了「多块数据盘」的歧义：
 *      盘符探测可能同时命中 E:\<名称> 和 F:\<名称>，
 *      不知道哪个才是真的；指针记得清楚。
 *      指针里的路径不存在时（盘被拔掉、目录被删）自动跳过，不会卡死。
 *
 *   3. 已知盘上的同名目录（`<X>:\<MEMORY_DIR_NAME>`）
 *      兜底：老版本没有指针文件时的兼容路径。按 D 优先、其余按剩余空间
 *      降序探测，第一个含 state.json 或 memory.db 的胜出。
 *      系统盘上同时检查盘根的旧名目录和「文档\同名目录」两个位置，
 *      保证老安装能找到自己。
 *
 *   4. 首次安装选址
 *      优先 D 盘；没有 D 盘则选剩余空间最大的非系统盘；
 *      **一块数据盘都没有时，落到「文档\同名目录」而不是盘根**。
 *      选完立刻写入指针。
 */
function resolveRoot(rawRoot, log) {
  const explicit = String(rawRoot ?? '').trim()
  // R16（B08）：显式 root 非法被丢弃时记录原因，只读透传到 /state，
  // 避免用户只看到「记忆空了」却不知道配置被忽略。合法配置 / auto 恒为 null。
  let rootIgnoredReason = null

  // ⚠️ 2026-11-17 防护：配置里写了 Windows 盘符路径，但当前不是 Windows。
  //
  //   典型现场：用户把 `cordis.patch.yml` 连同 `root: '<记忆根>'`
  //   一起带到了 Mac 上（或跟着 profile 同步过去）。此时：
  //     · `resolve('D:\dsh-...')` 在 POSIX 下把它当**相对路径**
  //     · 结果 = `<当前工作区>/D:\dsh-...` —— 一个名字里带反斜杠和冒号的怪目录
  //     · 记忆**建进工作区**，违反硬约束 11b（安全边界）
  //
  //   这里不静默接受：打警告并**丢弃这个值**，走自动选址。
  //   宁可落到 ~/.dsh 让用户能找回来，也不要建进工作区。
  //
  // ⚠️ 2026-11-17 修：原来的判据是「像不像 Windows 盘符」`/^[A-Za-z]:[\\/]/`，
  //   它要求冒号后必须有分隔符，于是这四种形态**全部漏过**（已实测）：
  //     `D:`            → POSIX resolve 成 `<cwd>/D:`
  //     `D:mem`         → `<cwd>/D:mem`
  //     `\\server\share`（UNC）    → `<cwd>/\\server\share`
  //     `\\?\C:\mem`（长路径前缀） → `<cwd>/\\?\C:\mem`
  //   全部把记忆建进工作区，正是这条守卫要防的事。
  //
  //   现在改成**正向判据**：非 Windows 上，这个值必须是「本平台可用的绝对路径」
  //   或 `~` 开头，否则一律丢弃。这比「枚举几种像 Windows 的写法」可靠得多 ——
  //   黑名单永远会漏，白名单不会。
  const isPosixAcceptable =
    process.platform !== 'win32'
      ? isAbsolute(explicit) || explicit.startsWith('~')
      : true // Windows 上另外两个分支会处理，这里不干预
  const rejectOnPosix = explicit !== '' && explicit.toLowerCase() !== 'auto' && !IS_WINDOWS && !isPosixAcceptable
  // B08（2026-12-27）：显式 root 只认 auto / 绝对路径 / 精确 `~`、`~/...`、`~\...`。
  //   之前 Windows 对任何相对路径（如 `dsh-memory`）直接 expandRoot → resolve() 到 cwd；
  //   POSIX 上 `~foo` 因 `startsWith('~')` 放行，但 expandRoot 只展开 `~` 与 `~/`/`~\`，
  //   `resolve('~foo')` 同样落进 cwd —— 两者都会把记忆建进工作区（硬约束 14）。
  //   处理沿用 rejectOnPosix：丢弃非法显式值、打明确告警、走自动选址，不抛错拦住插件启动。
  //   ⚠️ POSIX「是否绝对路径」仍只由上面的 isPosixAcceptable 把守，这里只收紧 `~` 形态
  //   与 Windows 相对路径（faultinject-posix-paths.mjs ⑥ 依赖这一点）。
  const hasExplicit = explicit !== '' && explicit.toLowerCase() !== 'auto'
  const isExactTilde = explicit === '~' || explicit.startsWith('~/') || explicit.startsWith('~\\')
  const rejectInvalidExplicit =
    !rejectOnPosix && hasExplicit &&
    ((IS_WINDOWS && !isExactTilde && !isAbsolute(explicit)) ||
      (!IS_WINDOWS && explicit.startsWith('~') && !isExactTilde))
  if (rejectInvalidExplicit) {
    rootIgnoredReason =
      `配置里的记忆根目录不是受支持的绝对路径（${explicit}）：已忽略它并改用自动选址，` +
      `相对路径或 ~foo 这类写法会被 resolve() 解析进当前工作区，违反「记忆不能在工作区」的安全边界。`
    log?.(
      `[dsh-memory] 配置里的记忆根目录不是受支持的绝对路径（${explicit}），已忽略它并改用自动选址 —— ` +
        `相对路径或 ~foo 这类写法会被 resolve() 解析进当前工作区，违反「记忆不能在工作区」的安全边界。` +
        `请改成绝对路径、'~'、'~/...'、'~\\...' 或 'auto'。`,
    )
  } else if (rejectOnPosix) {
    rootIgnoredReason =
      `配置里的记忆根目录不是当前系统可用的绝对路径（${explicit}），当前系统不是 Windows：` +
      `已忽略它并改用自动选址，否则会把这个路径当相对路径解析进当前工作区。`
    log?.(
      `[dsh-memory] 配置里的记忆根目录不是当前系统可用的绝对路径（${explicit}），` +
        `当前系统不是 Windows。已忽略它并改用自动选址 —— ` +
        `否则会把这个路径当相对路径，把记忆建进当前工作区里。` +
        `请在配置里改成绝对路径（如 /Users/<你>/...）、'~/...' 或 'auto'。`,
    )
  } else if (hasExplicit) {
    const resolved = expandRoot(explicit)
    if (isSystemDriveTarget(resolved)) {
      log?.(
        `[dsh-memory] 记忆根目录在系统盘（${resolved}）。` +
          `系统重装或清理会丢失，建议用设置页迁到其他盘；也可以直接备份这个文件夹。`,
      )
    }
    writePointer(resolved)
    return { root: resolved, reason: 'configured', rootIgnoredReason }
  }

  // 2. 指针：上次实际使用的目录
  const pointer = readPointer()
  if (pointer !== undefined) {
    const candidate = resolve(pointer.root)
    if (syncPathExists(join(candidate, 'state.json')) || syncPathExists(join(candidate, 'memory.db'))) {
      return { root: candidate, reason: 'pointer', savedAt: pointer.savedAt, rootIgnoredReason }
    }
    // 指针指向的路径已不可用（盘离线/目录被删），继续往下探测，不报错。
    log?.(`[dsh-memory] 记录的记忆目录已不可用（${pointer.root}），改从磁盘探测`)
  }

  // 3. 盘符探测：兼容没有指针的老安装
  const drives = listCandidateDrives()
  for (const drive of drives) {
    const candidate = join(drive.root, MEMORY_DIR_NAME)
    if (syncPathExists(join(candidate, 'state.json')) || syncPathExists(join(candidate, 'memory.db'))) {
      writePointer(candidate)
      return { root: candidate, reason: `discovered-on-${drive.letter}`, rootIgnoredReason }
    }
  }
  // 系统盘上的两个历史位置都要认，否则老用户的记忆会凭空消失。
  // ⚠️ 非 Windows 没有 `<C>:\` 这种路径，只查 fallback 那一个。
  const systemCandidates = IS_WINDOWS
    ? [join(`${systemDriveLetter()}:\\`, MEMORY_DIR_NAME), systemFallbackRoot()]
    : [systemFallbackRoot()]
  for (const candidate of systemCandidates) {
    if (syncPathExists(join(candidate, 'state.json')) || syncPathExists(join(candidate, 'memory.db'))) {
      writePointer(candidate)
      return { root: candidate, reason: 'discovered-on-system', rootIgnoredReason }
    }
  }

  // 4. 首次安装
  const chosen =
    drives.length > 0
      ? { root: join(drives[0].root, MEMORY_DIR_NAME), reason: `first-install-on-${drives[0].letter}`, rootIgnoredReason }
      : { root: systemFallbackRoot(), reason: 'first-install-system-fallback', rootIgnoredReason }
  writePointer(chosen.root)
  if (drives.length === 0) {
    log?.(
      `[dsh-memory] 这台机器没有系统盘以外的可用磁盘，记忆落在「${chosen.root}」。` +
        `这是用户文档目录，系统重装时通常会被保留或随备份带走；` +
        `建议定期把这个文件夹复制到移动硬盘或云盘。`,
    )
  }
  return chosen
}

// ---------------------------------------------------------------- 通用工具

function pad(n) {
  return String(n).padStart(2, '0')
}

function localDay(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function daysBetween(fromDay, toDay) {
  const a = Date.parse(`${fromDay}T00:00:00`)
  const b = Date.parse(`${toDay}T00:00:00`)
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.POSITIVE_INFINITY
  return Math.round((b - a) / 86_400_000)
}

function projectNameOf(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
  const value = basename(resolve(cwd)).trim()
  return value === '' ? undefined : value
}

function slugify(name) {
  return String(name)
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

/**
 * 解析 JSON，容忍 UTF-8 BOM。
 *
 * Windows 上用记事本、PowerShell 的 Set-Content -Encoding UTF8、
 * 或一些编辑器保存 JSON 时会带上 BOM（U+FEFF）。原生 JSON.parse 遇到它会
 * 直接抛 SyntaxError，表现为「记忆突然读不到了」，但文件看起来完全正常。
 * 实测踩过一次：手动改 state.json 引入 BOM，导致 /memory search 全部未命中。
 *
 * 所有读取用户可编辑 JSON 的地方都必须走这里，而不是裸 JSON.parse。
 *
 * 关于 BOM 的形态（2026-11-16 实测确认，别再猜）：
 *   `Buffer.from([0xEF,0xBB,0xBF,...]).toString('utf8')` 的结果
 *   **首字符就是 U+FEFF**（Node 的 utf8 解码器会把它识别成 BOM 字符，
 *   不会留下 0xEF/0xBB/0xBF 三个独立字符）。
 *   所以只需判断 U+FEFF 一种形态 —— 不要为「字节层 BOM」再加分支，
 *   那是基于错误假设的补丁。
 */
function parseJson(text) {
  if (typeof text !== 'string') throw new TypeError('parseJson expects a string')
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  return JSON.parse(cleaned)
}

/**
 * 把 HTTP body 里的 `id` 解析成正整数；不合法返回 `null`。
 *
 * ⚠️ 2026-11-17 新增（TODO 待办 P）：**不能直接 `Number(body.id)`**。
 *
 * 原来的写法是 `const id = Number(body.id)` 配 `Number.isInteger(id)`，
 * 看起来在类型检查，实际漏得很彻底 —— 因为 `Number()` 的强制转换非常宽容：
 *
 *     Number(true)   === 1         ← 布尔被当成 id=1
 *     Number(false)  === 0
 *     Number([7])    === 7         ← 单元素数组被当成 id=7
 *     Number(null)   === 0
 *     Number('')     === 0
 *     Number('  7 ') === 7         ← 前后空格也认
 *     Number('7abc') === NaN       ← 这个才会被拦住
 *
 * 于是 `POST /entry/delete {"id": true}` 会**软删掉 id=1 的那条真实记忆**，
 * 而 `{"id": [7]}` 会改到 #7 —— 调用方传错类型，不该命中任何条目。
 *
 * 判据：**只接受 number 或纯数字字符串**，其余一律 null。
 * 这不是「更严格」，而是「不接受看起来像数字的其他类型」。
 *
 * @param {unknown} raw
 * @returns {number|null}
 */
function parseId(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null
  }
  if (typeof raw === 'string') {
    const t = raw.trim()
    // 只认纯十进制数字。不用 Number() 是刻意的 —— 见上面的反例。
    if (!/^\d+$/.test(t)) return null
    const n = Number(t)
    return Number.isSafeInteger(n) && n > 0 ? n : null
  }
  // boolean / null / undefined / object / array 一律拒绝
  return null
}

/**
 * 把 query 参数解析成**限定范围内的整数**；不合法就返回默认值。
 *
 * ⚠️ 2026-11-17 新增（TODO 待办 O）：原来各处写的是
 * `Number(url.searchParams.get('limit')) || 30` 这类表达式，有四个坑：
 *
 *   ① `Number('-1') || 30` → **-1**（负数是真值，`||` 兜不住）
 *      于是 `for (let i = 0; out.length < -1; ...)` 一次都不进 → **静默返回 0 条**。
 *      看起来像「记忆里没有这段」，实际是参数非法。
 *
 *   ② `Number('2.5') || 30` → **2.5** → 传给 SQLite 的 LIMIT 是小数
 *      → `datatype mismatch` → 整个请求 500。
 *
 *   ③ `Number('1e21') || 30` → **1e21**（是整数，`Number.isInteger` 也通过）
 *      → 同样 datatype mismatch。
 *
 *   ④ `Number('0') || 30` → **30** —— `0` 是假值被兜掉。
 *      用户明确要 0 条（探活/调试）却拿到 30 条。这是经典 `||` vs `??` 的坑。
 *
 * 所以判据必须是「**先判是否合法整数，再判范围**」，不能靠 `||` 兜底。
 *
 * @param {string|null} raw  query 参数原值（可能为 null）
 * @param {number} def       缺省值（参数没传时用）
 * @param {{min?: number, max?: number}} [range]
 * @returns {number}
 */
function clampInt(raw, def, range = {}) {
  const min = range.min ?? 0
  const max = range.max ?? Number.MAX_SAFE_INTEGER
  if (raw === null || raw === undefined) return def
  const t = String(raw).trim()
  // 只认整数形态：允许前导负号，不接受小数点 / 科学计数法 / ABC
  if (!/^-?\d+$/.test(t)) return def
  const n = Number(t)
  if (!Number.isSafeInteger(n)) return def
  return Math.max(min, Math.min(max, n))
}

function shortHash(value) {
  return createHash('sha1').update(String(value)).digest('hex').slice(0, 8)
}

function isSafeSlug(slug) {
  return typeof slug === 'string' && slug !== '' && !/[\\/:*?"<>|]/.test(slug) && slug !== '.' && slug !== '..'
}

/**
 * C25（2026-12-28）：UNC / 网络共享路径判据与共享拒绝。
 *
 * Windows 下与 `/root/move` 的 UNC 守卫同口径：只拒 `\\` / `//` 开头的 UNC；
 * 单个 `\server\share` 是当前盘根路径，不拒。
 * R16：UNC 是 Windows 网络共享语义；POSIX 下 `//server/share` 是合法的
 * 本地绝对路径形态，不能按 UNC 拒绝项目/根目录迁移。平台可由第二参数注入以便测试。
 * 必须在任何文件系统 / state 变更前调用，防止把项目目录搬到网络共享。
 */
function isUncPath(value, platform = process.platform) {
  if (platform === 'win32') {
    return typeof value === 'string' && (value.startsWith('\\\\') || value.startsWith('//'))
  }
  return false
}

function assertNotUncPath(value, platform = process.platform) {
  if (isUncPath(value, platform)) throw new Error('不支持 UNC / 网络共享路径（\\\\ 或 // 开头）')
}

function isInside(root, target) {
  const rel = relativePath(root, target)
  // ⚠️ 判越界不能只看 rel 是否以两个点开头：`..backup`、`..config` 这类
  // **正常的子目录**也会那样开头，会被误判成「在 root 之外」。
  // 必须只在两个点**独立成段**时才算上跳（`..` 本身，或后接 `/`、`\`）。
  //   2026-11-16 实测：`isInside('D:/a', 'D:/a/..backup')` 旧写法返回 false（错）。
  return rel === '' || (!/^\.\.($|[\\/])/.test(rel) && !isAbsolute(rel))
}

/**
 * 真实路径规范化（B11）：已存在部分走 realpath 解析 junction / 符号链接；
 * 目标不存在时，对最近已存在祖先做 realpath 再拼回剩余路径段。
 *
 * `isInside` 本身只做词法比较，Windows junction / 符号链接可以让「root 外的路径」
 * 实际落回 root 内部（或反过来），绕过迁移守卫把数据写回旧记忆树。
 * 所以迁移 / 搬家 / 沙盒判据在调用 `isInside` 前，先把两边都过一遍本函数。
 *
 * realpath 失败（断链 / 权限 / 盘离线）时退回 resolve() 的词法结果，不抛错 ——
 * 守卫是安全加固，不能让正常路径因探测失败而崩。
 */
function resolveRealPath(input) {
  const abs = resolve(input)
  let cur = abs
  const tail = []
  for (;;) {
    try {
      const real = realpathSync(cur)
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        const parent = dirname(cur)
        if (parent === cur) return abs
        tail.push(basename(cur))
        cur = parent
        continue
      }
      return abs
    }
  }
}

/**
 * 拒绝目标路径本身或其任一祖先是 junction / 符号链接（B11）。
 *
 * 只看 realpath 是否落回 root 不够：链接此刻可能指向外部，但链接本身可被改指向，
 * 且 mkdir / copyTree 会顺着链接写入。迁移 / 搬家入口一律不接受链接路径。
 * 不存在的段本身不可能是链接，但仍要继续向上查祖先 ——
 * 目标常是不存在的子路径，其父目录才可能是 junction。
 */
function assertNoPathLinks(input) {
  let cur = resolve(input)
  for (;;) {
    let isLink = false
    try {
      isLink = lstatSync(cur).isSymbolicLink()
    } catch (error) {
      // 这一段不存在（ENOENT）或父级不是目录（ENOTDIR）：继续向上查祖先，
      // 因为目标可能是不存在的子路径，其父目录才是 junction。
      // 其它错误（权限 / 盘离线）无法判定，停止上溯。
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) return
    }
    if (isLink) {
      throw new Error(`目标路径包含 junction / 符号链接，拒绝迁移：链接祖先路径 ${cur}。请改用不含 junction / 符号链接的真实路径`)
    }
    const parent = dirname(cur)
    if (parent === cur) return
    cur = parent
  }
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * 数一条消息里有几处「每轮收尾语」（心跳）。
 *
 * ## 为什么单独抽成顶层纯函数（2026-11-17）
 *
 * 它原先内联在 `session/event` 的归档分支里。内联版本**无法写出会失败的断言**：
 * 要验「补写那条消息没加收尾语」，只能事后查 `archive` 表，而那时我已经
 * 把同一轮其它正常回复的收尾语也算进去了 —— **数错对象**，得出过
 * 「补写又加了一条」的错误结论。
 *
 * 抽成纯函数后，测试可以直接喂四种形态：
 *   ① 正常回复（1 处，且在末行）
 *   ② 补写消息（0 处）
 *   ③ 正文里引用了收尾语（引用不该计数）
 *   ④ 一条消息出现 2 处（用户形容的「打嗝」）
 * 这四种都能写「改坏了它会红」的断言，不再依赖事后查表。
 *
 * ## 为什么跳过表格行与引用行
 *
 * 收尾语是一句带感叹号的人话，很容易被**引用**：做对比表、贴日志、
 * 复述用户说过的话时都会原样出现。那些不是「本条消息在执行收尾」。
 * 判据：以 `|`（表格）或 `>`（引用）开头的行不算。
 *
 * ⚠️ 但**行首无标记的裸引用仍然会被计入** —— 纯字符串匹配分不清
 * 「在说这句话」和「在提这句话」。这是已知局限，不是 bug：
 * 需要精确判断时看 `heartbeatLast`（末行是不是收尾语）。
 *
 * @param {string} text     消息正文
 * @param {string} heartbeat 用户配置的收尾语（取自 policy.md），空串表示没配
 * @returns {number|null} 出现次数；`null` 表示没配置收尾语、无从判断
 */
function countHeartbeat(text, heartbeat) {
  if (typeof heartbeat !== 'string' || heartbeat === '') return null
  if (typeof text !== 'string') return 0
  let count = 0
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (t === '' || t.startsWith('|') || t.startsWith('>')) continue
    // C31：JSDoc 写的是「出现次数」，不是「含收尾语的行数」。
    // 同一行出现两次时按行 +1 会把 duplicated 漏报成 ok；用 split 数非重叠出现次数。
    count += t.split(heartbeat).length - 1
  }
  return count
}

/**
 * 收尾语是不是本条消息的**最后一行**（`policy.md` 明确要求「放在最后一行」）。
 *
 * 与 `countHeartbeat` 分开的理由：「出现 1 次」和「出现在末行」是**两件事**。
 * 实测过的形态：正文末尾有收尾语、但插件补记的步骤又在后面追加了一段 ——
 * 那一条的 `count` 是 0（补记段自己没加），可**整轮看**收尾语就不在最后了。
 * 两者都要能单独观测，才不会又把两件事混成一件。
 *
 * @returns {boolean|null} `null` 表示没配置收尾语
 */
function isHeartbeatLast(text, heartbeat) {
  if (typeof heartbeat !== 'string' || heartbeat === '') return null
  if (typeof text !== 'string') return false
  return text.trimEnd().endsWith(heartbeat)
}

/**
 * C1-A（2026-11-18 修正版）：**补记消息不该带收尾语**。
 *
 * ## 用户原话（比我最初的判据更准）
 *
 * > 「你在一段话感觉要结束的时候，收尾语会先出来，但是下面显示你依然在执行指令，
 * >  指令结束后打嗝并发出第二条收尾语」
 *
 * 实盘三轮（本会话，`archive` 实测）：
 *
 * | turn | 真回答带收尾语 | 补记带收尾语 | 用户看到的 |
 * |---|---|---|---|
 * | 13 | ✅ len=831  | ✅ len=33 | 两条 → 打嗝 |
 * | 14 | ❌ len=2816 | ✅ len=33 | 一条，但在**补记**上 |
 * | 15 | ✅ len=1225 | ✅ len=33 | 两条 → 打嗝 |
 *
 * **共同点：补记那条每次都带。**
 *
 * 补记是插件用 `steer` 触发的一步「POST 一条流水」，**不是一轮回复**，
 * 所以它本来就不该有收尾语 —— `policy.md` 那条规则说的是「每轮**回复**的结尾」。
 *
 * ## 为什么必须由代码兜底
 *
 * v3 的提醒文案**已经写明**「不要写『已补记』『id=xxx』之类的确认，
 * 也不要写正文、**不要加收尾语**」。模型仍然加。
 *
 * 历史上三个版本的文案全部失败：
 *   ①「不要再重复一遍收尾语」  → 照样发
 *   ②「本步只发 id / topic」   → 收尾语连续消失（副作用更糟）
 *   ③「不要输出任何文字」      → 改成发一个「。」
 *
 * **每一版都在管「模型想发什么」；放行点在代码里。**
 * 与 `selfcheck-filler-guard.mjs` 同一思路：那次也是文案三版失败，
 * 最后靠归档闸门拦住「。」。
 *
 * ## ⚠️ 它只改**归档那一份**，不改界面已显示的消息
 *
 * 要改显示中的消息需要 surface replace，已证实**结构上不可能**
 * （`assistant/message` 禁止带 `sourceEventSeqs`，而 replace 要求它覆盖
 * 被遮蔽节点，两条约束互相锁死 —— 见 `_archive/C1-C4-现有功能说明.md`）。
 *
 * 所以本函数的效果是：**数据库 `archive` 里不再打嗝**。
 * 界面上那一下仍在，除非将来走 message projection 方案。
 *
 * @param {string} text      这条消息的正文
 * @param {string} heartbeat 用户在 `policy.md` 里配的收尾语；空串表示没配
 * @param {boolean} isToolStep 这条消息是不是「补记」这类工具性步骤产生的
 * @returns {string} 应该写进 archive 的正文
 */
function stripHeartbeatFromToolStep(text, heartbeat, isToolStep) {
  if (typeof heartbeat !== 'string' || heartbeat === '') return text
  if (typeof text !== 'string') return text
  // 非工具步骤（真正的回答）一个字都不动 —— 那是 policy.md 要求的
  if (isToolStep !== true) return text

  let out = text.trimEnd()
  // 只删**末尾**那一次；正文中间提到收尾语是正常的（讨论这条规则本身）
  if (!out.endsWith(heartbeat)) return text
  out = out.slice(0, out.length - heartbeat.length)
  // 去掉因删除残留的尾随空白，不留空尾行
  out = out.replace(/[\s\u3000]+$/, '')
  return out
}

/**
 * C1-A「打嗝」判据：同一个 turn 里，多出来的收尾语该从哪条消息里去掉。
 *
 * ## 要解决的现象（2026-11-18 实测，全库 1055 个 turn）
 *
 * 97 个 turn（9.2%）里**两条或多条 assistant 消息各自带了一次收尾语**。
 * 其中 95 个形态完全一致：
 *
 *     第 1 条（真正的回答）以收尾语结尾   ← 位置正确，不动
 *     最后 1 条（补记/补充）又加了一次     ← 这是「打嗝」
 *
 * 用户形容它像打嗝：正话说完了，嗝一下又出来一句。
 *
 * ## 判据为什么按「末尾」而不是「包含」
 *
 * `policy.md` 要求的是「**每轮回复的结尾**加固定一句」。所以：
 *   · 一条消息**以**收尾语结尾 → 它履行了这条规则
 *   · 一条消息**中间**提到收尾语 → 可能是在讨论这条规则本身，不算
 *
 * 只按「包含」判会误伤后者 —— 本项目里真的发生过：我讨论收尾语时
 * 在正文中间引用过它。那种情况不该被当成「重复」。
 *
 * ## 为什么返回「最后一条之外」而不是「删掉最后一条」
 *
 * 保留**最后**一条的收尾语是有意的：轮次结束时最后那条消息位于最底部，
 * 收尾语在那里才符合「每轮回复的结尾」这个语义。
 * 而中间那些（包括真正的回答）如果也各带一次，就形成了打嗝。
 *
 * ⚠️ 等等 —— 这与上面的「95 个形态」矛盾，必须说清楚：
 *
 *   实测的 95 个里，**第 1 条是真正的回答、位置也正确**。
 *   如果按「只留最后一条」，那就会把**正确的那条**的收尾语删掉，
 *   反而删错对象。
 *
 * 所以正确规则是：**保留第一条（最先出现的）里的收尾语，删掉后续的**。
 * 理由：第一条是「这一轮真正说给人听的话」，它在那一刻就是本轮回复的
 * 结尾；后面的补记消息是**工具性收尾**，不该再嗝一次。
 *
 * 这个方向与「删最后一条」相反 —— 判据必须按实测形态定，不能按直觉。
 *
 * @param {Array<{seq:number, text:string}>} messages 同一 turn 的 assistant 消息（按 seq 升序）
 * @param {string} heartbeat 用户在 `policy.md` 里配的收尾语；空串表示没配
 * @returns {Array<{seq:number, newText:string}>} 需要改写的那几条及其新正文
 */
function planHiccupFix(messages, heartbeat) {
  if (typeof heartbeat !== 'string' || heartbeat === '') return []
  if (!Array.isArray(messages) || messages.length < 2) return []

  // 找出「以收尾语结尾」的那些消息，按出现顺序
  const carriers = []
  for (const msg of messages) {
    const text = typeof msg?.text === 'string' ? msg.text : ''
    if (text === '') continue
    if (text.trimEnd().endsWith(heartbeat)) carriers.push(msg)
  }
  // 只有 0 或 1 条带收尾语 → 没有打嗝
  if (carriers.length < 2) return []

  // —— 保留第一条（真正的回答），删掉其余各条里的收尾语 ——
  const keep = carriers[0]
  const plan = []
  for (const msg of carriers) {
    if (msg === keep) continue
    const text = msg.text
    // 只删末尾那一次；正文中间出现的原样保留（见上面「为什么按末尾」）
    let newText = text.trimEnd()
    newText = newText.slice(0, newText.length - heartbeat.length)
    // 去掉因删除而残留的尾随空白/分隔符，不留空尾行
    newText = newText.replace(/[\s\u3000]+$/, '')
    // 删完变空的话不写回（那会让这条消息消失）；此时放弃这次修复
    if (newText.trim() === '') continue
    plan.push({ seq: msg.seq, newText })
  }
  return plan
}

/**
 * 消息去重键：`<sessionId>:<turn>:<step>`。
 *
 * ## 为什么单独抽成函数（2026-11-16）
 *
 * 原先是内联在 `session/event` 监听器里的两行模板字符串。那份实现
 * **无法黑盒验证** —— 要确认「键里有 sessionId」，得伪造两个会话消费
 * 相同的 `turn:step`，而脚本没有伪造 `session/event` 的手段；单会话测试里
 * `sid` 恒定，加不加前缀行为完全一样，那种测试会绿却证明不了任何事。
 *
 * 抽成顶层纯函数后，可以直接构造两个不同 session 调两次、断言键不等 ——
 * 见 `_dbpreview/selfcheck-message-key.mjs`。
 *
 * ## 键为什么必须带 sessionId
 *
 * `handledMessageIds` 是 apply 级**全局** Set。只按 `turn:step` 作键时，
 * 两个不同会话的同一 `turn:step` 会互相压制 —— 被撞的那条既不进 archive
 * （**原文永久丢失**）、也不解析标记，且**无任何日志**。
 *   2026-11-16 实测：全库 2858 条 assistant 只有 1884 个不同键；
 *   两个会话的 step 集合交集为空，其中一个会话的 assistant **一行都没有**。
 *
 * @param {{id?: unknown}|null|undefined} session 会话对象（只读 `.id`）
 * @param {{turn?: unknown, step?: unknown}|null|undefined} payload 事件 data
 * @returns {string} 去重键；缺字段一律降级为 `'?'`，绝不抛错
 */
function makeMessageKey(session, payload) {
  const id = session === null || session === undefined ? undefined : session.id
  const sid = id === undefined || id === null ? '?' : String(id)
  const turn = payload === null || payload === undefined ? undefined : payload.turn
  const step = payload === null || payload === undefined ? undefined : payload.step
  return `${sid}:${turn ?? '?'}:${step ?? '?'}`
}

/**
 * C33 / D05：非文本消息（图片/附件）的 archive 占位文本。
 *
 * 只读 block.type 做计数，不读取 attachment / data 等字段 ——
 * 占位里绝不带附件本体、二进制或 base64。
 * 返回 null 表示这条消息里没有图片/附件块，调用方保持原有「空文本不归档」行为。
 *
 * @param {unknown} content 消息 content 块数组
 * @returns {string|null}
 */
function attachmentArchivePlaceholder(content) {
  if (!Array.isArray(content)) return null
  const counts = new Map()
  for (const block of content) {
    const type = block?.type
    if (type !== 'image' && type !== 'file' && type !== 'attachment') continue
    counts.set(type, (counts.get(type) ?? 0) + 1)
  }
  if (counts.size === 0) return null
  const labels = { image: '图片', file: '文件', attachment: '附件' }
  const parts = [...counts].map(([type, n]) => `${labels[type] ?? type}×${n}`)
  return `[非文本消息占位：仅含${parts.join('、')}，未保存附件本体]`
}

/**
 * 按 UTF-8 字节上限截断，且保证不切断字符。
 *
 * ⚠️ 这里必须按**完整字符**边界回退。旧实现只跳过了末尾的续接字节，
 * 当截断点正好落在一个多字节字符中间时，那个残缺字符仍会留在结果里，
 * `toString('utf8')` 会把它变成 U+FFFD（`�`），写进记忆文件就是乱码。
 *
 * 实现要点：先把字节切成「字符序列」再累加，而不是在字节数组里做索引算术。
 * 后者容易把「起始字节位置」和「切片终点」混为一谈 —— 实测踩过，
 * 一个完整的 3 字节汉字会被整段丢掉。
 */
function truncateBytes(text, maxBytes) {
  if (byteLength(text) <= maxBytes) return { text, truncated: false }
  const limit = Math.max(0, maxBytes)

  let used = 0
  let cut = 0
  // Array.from 按码点切分，emoji（代理对）也是单个元素，不会被拆开
  for (const char of text) {
    const size = byteLength(char)
    if (used + size > limit) break
    used += size
    cut += char.length
  }

  const result = text.slice(0, cut)
  // 防御：理论上不会发生，但截断结果里出现替换字符就说明有 bug，宁可少给一点
  if (result.includes('\uFFFD')) {
    return { text: result.replace(/\uFFFD+$/u, ''), truncated: true }
  }
  return { text: result, truncated: true }
}

// ⚠️ 保留一份敏感信息模式表，但**当前没有任何调用点**（2026-11-15 确认）。
//
// 历史：原本配了 findSecret() 想用它扫描待写入的记忆，防止把 API key 存进库里。
// 但写入路径从没接上（从 1.0.0 首版起就是这样），findSecret 已删除。
//
// 为什么常量还留着：它记录的是「哪些形态算密钥」这个**知识**，不是一段逻辑。
// 将来真要在写入路径加脱敏，这张表可以直接用。
// 如果确定不再做这件事，连这张表一起删 —— 别让它变成下一个「孤儿常量」。
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{25,}\b/,
  /\bgh[pousr]_[0-9A-Za-z]{20,}\b/,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
]

/**
 * 读文件为**原始字节**，不存在返回 undefined。
 *
 * 与 readIfExists 的分工（2026-11-16 加，见 copyTree 的注释）：
 *   readIfExists  按 utf8 读 → 只用于**确定是文本**的文件（policy.md / state.json）
 *   readBytes     原样读 Buffer → 用于**可能是任意二进制**的文件（copyTree）
 *
 * ⚠️ 用 utf8 读二进制再写回会**永久损坏**文件：所有非 UTF-8 合法的字节序列
 * 都会变成 U+FFFD（EF BF BD），而且文件通常变大。实测 14 字节 PNG → 24 字节。
 * 这种损坏是不可逆的 —— 原字节序列已经丢在解码这一步了。
 */
async function readBytesIfExists(path) {
  try {
    return await readFile(path)
  } catch (error) {
    if (error && error.code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * 把临时文件搬成目标文件，**保证原文件不会因为搬失败而消失**。
 *
 * ## 2026-11-16 修：原来的 EPERM fallback 是个数据丢失窗口
 *
 * 旧代码（两个 write 函数都这么写）：
 *
 *     try { await rename(temp, path) }
 *     catch (error) {
 *       if (EEXIST || EPERM) {
 *         await unlink(path)        // ← 原文件在这一行就没了
 *         await rename(temp, path)  // ← 这一行再失败 = 永久丢失
 *         return
 *       }
 *       ...
 *     }
 *
 * 中间那行 `unlink` 之后，任何一步失败（磁盘满、杀毒软件锁文件、
 * 进程被结束、断电）都会让**原文件和新内容同时不存在**。
 * 受影响的是 `state.json`（项目映射）与 `policy.md`（用户手写的规则）。
 *
 * ## 现在的做法：先把原文件改名成 .bak，再搬临时文件
 *
 *     rename(temp, path) 失败
 *       → rename(path, bak)      原文件挪到旁边（同目录，原子操作）
 *       → rename(temp, path)     搬新内容
 *       → 失败则 rename(bak, path) 回滚，原文件完好
 *       → 成功则删掉 bak
 *
 * 关键区别：**原文件在任何时刻都有一份完整的副本存在**（要么在原位，
 * 要么在 .bak）。最坏情况是留下一个 `.bak` 文件，而不是文件消失。
 *
 * `rename` 在同一分区内是原子的（Windows 的 MoveFileEx 与 POSIX 的 rename(2)
 * 都保证），所以「原→bak」这一步本身不会产生半个文件。
 */
async function replaceFile(tempPath, targetPath) {
  try {
    await rename(tempPath, targetPath)
    return
  } catch (error) {
    if (!error || (error.code !== 'EEXIST' && error.code !== 'EPERM' && error.code !== 'EACCES')) {
      await unlink(tempPath).catch(() => {})
      throw error
    }
  }

  // 目标被占用（Windows 上很常见：另一个进程正开着它）。
  // 先把它挪到 .bak —— 而不是删掉它。
  const backupPath = `${targetPath}.${process.pid}.bak`
  try {
    await rename(targetPath, backupPath)
  } catch (error) {
    // 连挪都不行：放弃，保持目标文件原样，删掉临时文件
    await unlink(tempPath).catch(() => {})
    throw error
  }

  try {
    await rename(tempPath, targetPath)
    // 成功：原文件已无用了
    // （不需要 `if (moved)` —— 走到这里说明上面的 rename 已经成功，
    //   moved 恒为 true；原来那个判断是恒真的死代码，2026-11-16 复查时删掉）
    await unlink(backupPath).catch(() => {})
  } catch (error) {
    // ⚠️ 关键回滚：把原文件挪回原位，绝不留下「目标不存在」的状态
    try {
      await rename(backupPath, targetPath)
    } catch {
      // 回滚也失败了 —— 此时原文件仍完整躺在 backupPath，
      // 必须把路径告诉调用方，否则用户不知道去哪里找。
      throw new Error(
        `写入失败且回滚失败。原文件已保存在：${backupPath}` +
          `（新内容写入失败原因：${error?.message ?? error}）`,
      )
    }
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

/**
 * 原子写**原始字节**。与 atomicWrite 同构，只是不做 utf8 编码。
 */
async function atomicWriteBytes(path, buffer) {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temp, buffer)
  await replaceFile(temp, path)
}

async function readIfExists(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * 这个路径是否**存在且是目录**。
 *
 * ⚠️ 2026-11-17 新增。为什么不能直接用 `exists()`：
 * `exists()` 走的是 `stat()`，**文件和目录都返回 true**。
 *
 * 而 `/log` 的 cwd 校验需要的是「这是个真实的工作区目录」这个判断。
 * 2026-11-17 实测复现：我在 `<用户主目录>\.dsh\profiles\desktop` 下执行命令
 * （pnpm 操作留下的 cwd），POST /log 时不传 scope、只传 cwd →
 * `exists(cwd)` 为真 → `resolveProjectKey` 取 basename = `desktop`
 * → **凭空建出一个只有 2 条流水的假工作区**。
 *
 * 更极端的形态：传一个**文件**路径（如 `.../AGENTS.md`）也能通过校验，
 * 于是 `AGENTS.md` 成为一个真实 scope，污染 /state 的 byScope、
 * GUI 的工作区下拉框、以及注入里的「记忆索引」。
 */
async function isDirectoryPath(path) {
  try {
    const info = await stat(path)
    return info.isDirectory()
  } catch {
    return false
  }
}

/**
 * A05：显式 `scope` 的最小合法性校验（纯函数，便于回归与后续审计复用）。
 *
 * 拒绝四类值：空/纯空白、超长（>128 UTF-16 码元）、控制字符、
 * 以及全局规则保留值 `__global__`（流水不该写进全局规则 scope）。
 *
 * 注意：这里**不要求** scope 已登记在 `state.projects` —— 显式 scope 的本意
 * 就是「人不在项目里也要补一条」，只挡住会污染库的非法名字。
 */
export function validateLogScopeName(scope) {
  if (typeof scope !== 'string') return false
  const name = scope.trim()
  if (name === '' || name.length > 128) return false
  if (/[\x00-\x1f\x7f]/.test(name)) return false
  if (name === '__global__') return false
  return true
}

/**
 * B06：scope 名校验的公共入口（长度 / 控制字符 / 保留名）。
 *
 * 直接复用 A05 的 `validateLogScopeName`，保证「/log 显式 scope」与
 * 「/scope/rename 的 from/to」走**同一套规则**：空、超过 128 UTF-16 码元、
 * 含控制字符、或等于保留值 `__global__` 一律拒绝。
 *
 * 不要求 scope 已登记在 `state.projects` —— 显式 scope 的本意就是
 * 「人不在项目里也要补一条」。前端 `client.js` 的 `validateScopeName`
 * 镜像同一组规则（上限 128），改这里必须同步改前端。
 */
export function validateScopeName(scope) {
  return validateLogScopeName(scope)
}

/**
 * C26：`/log` 的 `sessionId` 合法性校验（纯函数）。
 *
 * 真实 DSH 会话 id 为 `session-<uuid>` 或子代理裸 `<uuid>`（前缀可选，2026-12-28 实测；
 * 见 `docs/DECISIONS.md` 2026-11-14 附近记录），长度上限 44 不变，字符集/连字符位置严格；
 * 这里只做格式闸门，格式合法 ≠ 真实会话：是否真实由 `/log` 的会话生命周期 Map 判定，
 * 请求体可伪造任何 uuid，不能把格式合法当真实会话的充分条件。
 */
const SESSION_ID_MAX_LEN = 44
function isValidSessionId(sid) {
  if (typeof sid !== 'string' || sid === '' || sid.length > SESSION_ID_MAX_LEN) return false
  return /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid)
}

/**
 * C26：按会话分键的状态 Map 的硬上界（防御性兜底）。
 *
 * 正常路径只对真实会话建键且 `turn/end` / `turn-stopping` 会清理；
 * 但任何一处判定失效都不该让进程内存被任意 sid 撑爆。超限时按
 * Map 插入顺序淘汰最旧的键。
 */
const SESSION_STATE_LIMIT = 1024
function capSessionMap(map, limit) {
  if (!map || typeof map.delete !== 'function' || typeof map.keys !== 'function') return 0
  if (!Number.isInteger(limit) || limit <= 0) return 0
  let dropped = 0
  while (map.size > limit) {
    const oldest = map.keys().next().value
    map.delete(oldest)
    dropped++
  }
  return dropped
}

/**
 * D07 / C26：内部补记请求的请求头名与校验。
 *
 * `runBackfillTask` 与 `/log` 在同一进程、同一 `apply` 闭包里，因此用
 * 进程内随机生成的 nonce 作为凭据：只有真正由本插件发出的补记请求
 * 才带这个头。请求体里的 `backfill: true` 不再被采信（可被任意伪造）。
 * 比较用 `timingSafeEqual`，且 nonce 不出现在任何响应/诊断/状态里。
 */
const BACKFILL_AUTH_HEADER = 'x-dsh-memory-backfill'
function isInternalBackfillRequest(req, nonce) {
  if (typeof nonce !== 'string' || nonce === '') return false
  const headers = req?.headers
  if (!headers || typeof headers !== 'object') return false
  let raw = headers[BACKFILL_AUTH_HEADER] ?? headers['X-DSH-Memory-Backfill']
  if (Array.isArray(raw)) raw = raw[0]
  if (typeof raw !== 'string' || raw === '') return false
  const given = Buffer.from(raw, 'utf8')
  const expected = Buffer.from(nonce, 'utf8')
  if (given.length !== expected.length) return false
  return timingSafeEqual(given, expected)
}

/**
 * 工作区里那个放短命令脚本的目录名。
 *
 * 为什么叫这个名字、以点开头：与 `.dsh/`（dsh-skill-switch 的技能开关状态）、
 * `.dsh-handoff/`（交接文档）是同一类 —— **只对本机有意义的运行时状态**。
 * 用户在 proj-other 的 .gitignore 里就是这么归类的：
 *   「DSH 技能开关状态与本机会话交接单：都是本机绑定，对 clone 仓库的人无意义」
 *
 * ⚠️ 本插件**不自动改任何 .gitignore**（2026-11-18 用户明确要求）：
 * 那是别人的文件，改它等于替用户做仓库决策；而且有些工作区（做文档、做视频
 * 网页的）根本不进 git，对着它跑 git 判断本身就是错的。
 * 想忽略就由用户自己加，README 里给了一句建议。
 */
const WORKSPACE_DIR_NAME = '.dsh-fatfishdream-memory'

/**
 * 写流水用的短命令脚本。
 *
 * 设计目标：**调用方只需要记住「说一句什么」**。
 * cwd / sessionId / JSON 编码 / POST 方法 / Content-Type 全部固化在这里，
 * 调用形状只有：`& .\.dsh-fatfishdream-memory\log.ps1 "一句话"`
 *
 * 幂等：服务端在 topic 缺省时补「开发日志」、summary 缺省时从正文截取
 * （见 /log 路由的 `topicFinal = topic ?? '开发日志'`），所以只传 text 就够。
 */
const WORKSPACE_LOG_PS1 = `\uFEFFparam(
    [Parameter(Position = 0, Mandatory = $true)][string]$Text,
    [Parameter(Position = 1)][string]$Topic
)
# 由 dsh-fatfishdream-memory 插件生成。删掉没关系，下次在该工作区对话时会重建。⚠️ 本文件必须是 UTF-8 **带 BOM**：Windows PowerShell 5.1 对无 BOM 的 .ps1 按 ANSI 解码，中文注释会被解成乱码、直接 ParserError（2026-12-13 实测），别用「无 BOM 另存」修它。
if (-not $env:DSH_WEB_URL) { Write-Error 'DSH_WEB_URL 未设置：不在 DSH 会话里？'; exit 1 }
$body = @{ text = $Text; cwd = (Split-Path -Parent $PSScriptRoot); sessionId = $env:DSH_SESSION_ID }
if ($Topic) { $body.topic = $Topic }
try {
    $r = Invoke-RestMethod -Method Post "$env:DSH_WEB_URL/api/dsh-memory/log" -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json)))  # ★ 2026-12-13：必须发 UTF-8 **字节**。Windows PowerShell 5.1 传字符串 body 会按 ANSI 编码（本机 $OutputEncoding=us-ascii），中文全变 ?，中文 topic 还会因白名单匹配不上被 400 拒收；传 byte[] 就绕开这条隐式转换，5.1 / 7.x 行为一致。

    # ★ 2026-11-19：**必须把 turnWrites 打出来**。
    #
    # ## 为什么加这一行（真实事故）
    #
    # 原来只打 \`ok id=N turn=M\`。于是同一轮里连写 5 条时，输出是：
    #     ok id=972 turn=54
    #     ok id=973 turn=54     ← turn 没变，但我没注意
    #     ...
    # 我据此得出了「连续 5 轮都写了」的错误结论 —— 实际那**5 条全是同一轮**。
    # 服务端一直在响应里返回 \`turnWrites\`，**是脚本没打出来**。
    #
    # 判据：一条信息如果服务端已经给了、只是没显示，那「没显示」就是缺陷。
    #
    # ★ 2026-11-20：**同理补上 topic**（第三次同源）。
    #
    # ## 为什么（真实事故，就在补 turnWrites 的第二天）
    #
    # 我调用时只传了一个参数：
    #     & .\\log.ps1 "…判为闲聊"          ← 少了第二个参数
    # 而 \`param\` 里 \`$Topic\` 是 Position 1 的可选参数 → 它是 \$null →
    # 请求体里没有 topic → 服务端补默认值「开发日志」。
    # 结果：正文写着「判为闲聊」，实际**归进了开发日志**，而输出只说
    #     ok id=1105 turn=48 (本轮第 1 条)
    # —— **一个字都没提 topic**，所以我以为写对了。
    #
    # 服务端响应里一直有 topic 字段，**又是脚本没打出来**。
    #
    # ⚠️ 别把这件事当成「三个输出字段的事」。它们的共同点是：
    # **脚本把服务端的响应剪裁成一行，剪掉了判断对错所需的信息。**
    # 以后要加输出，先问：**这个字段缺了，我会不会看不出自己写错了？**
    if ($r.turnWrites -and $r.turnWrites -gt 1) {
        Write-Output "ok id=$($r.id) turn=$($r.turn) topic=$($r.topic) —— ⚠️ 本轮第 $($r.turnWrites) 条（同一轮重复写入，不是新一轮！）"
    } else {
        Write-Output "ok id=$($r.id) turn=$($r.turn) topic=$($r.topic) (本轮第 $($r.turnWrites) 条)"
    }
    # 没传第二个参数时**显式警告**：这次多半是分类写错了
    #
    # 为什么不静默：不传 topic 是**合法调用**（服务端会补默认值），
    # 所以它永远不报错 —— 而「没报错」正是它危险的原因。
    # 想按类记录却忘了传时，这条警告是唯一的现场。
    if (-not $Topic) {
        Write-Output "  ℹ️ 未指定 topic，服务端补了「$($r.topic)」。要归到别的类请传第二个参数：log.ps1 '正文' '闲聊'。"
    }
} catch {
    # ★ 2026-12-14（C6）：**catch 必须把服务端的错误正文读出来**。
    #
    # ## 修之前的样子
    #
    #     } catch { Write-Error "写流水失败: $($_.Exception.Message)"; exit 1 }
    #
    # 而服务端在 400 时返回的是完整 JSON，例如：
    #     {"ok":false,"error":"topic 不在允许的 14 类里：\"不存在的分类\"。请改用其中之一（开发日志 / 技术讨论 / ...）"}
    # 那句话**把合法分类清单写全了**，是唯一能让人当场改对的提示。
    # 而 $_.Exception.Message 只有 The remote server returned an error: (400) Bad Request.
    # —— **服务端写好的说明被丢掉了**，用户只能去猜 topic 有哪些。
    #
    # ## 三层回退：JSON.error → 原始响应文本 → Exception.Message
    #
    # 为什么不直接取已解析的 error 一刀切：响应可能不是 JSON（反代 502、
    # 网关返回 HTML），那时原始响应文本本身才是唯一线索。取原文加 400 字符上限，
    # 是为了不把一整页 HTML 喷进终端。
    # 每一层都包在 try 里、最内层 catch 为空：**读错误详情失败绝不能盖掉原错误**
    # —— 那样会从「报了错但看不清原因」退化成「连错都没报」。
    #
    # ## ⚠️ PS 5.1 与 PS 7 拿响应体的方式**完全不同**，各只有一条路走得通
    #
    # 2026-12-14 实测（同一台机器，同一个 400 响应，三种取法逐个试过）：
    #
    #   | 取法                                  | PS 5.1            | PS 7                      |
    #   |---------------------------------------|-------------------|---------------------------|
    #   | $_.Exception.Message                  | 只有 (400) Bad Request | 只有 400 (Bad Request) |
    #   | $_.ErrorDetails.Message               | **空**            | **有完整 JSON** ✅        |
    #   | $_.Exception.Response.GetResponseStream() | **有完整 JSON** ✅ | 方法不存在              |
    #   | $_.Exception.Response.Content.ReadAsStringAsync() | 属性不存在 | 抛 disposed（已被释放）  |
    #
    # 所以**两条分支都得写，缺一条就有一半环境修不好**：
    #   · PS 5.1 → GetResponseStream()
    #   · PS 7   → $_.ErrorDetails.Message（这是唯一的活路，Content 已 dispose）
    #
    # 为什么本机必须管 PS 7：宿主进程里的 pwsh **就是 PS 7**
    # （实测 $PSVersionTable.PSVersion = 7.6.11）。只写 PS 5.1 那条分支，
    # 本机永远看不到效果 —— 等于没修。而测试机是 PS 5.1，两条都要能跑。
    #
    # ⚠️ 还有一个坑：**catch 块里的美元下划线会被重新绑定**成当前错误。
    #    所以在内层 catch 里再写 异常点Response 拿不到原来的响应，
    #    必须在外层 catch 一进来就先存进变量（下面 resp 变量就是这么来的）。
    #
    # ⚠️ 本段是 JS 模板字符串里的内容：不要写裸反引号，不要出现美元加左花括号。
    $detail = $_.Exception.Message
    $resp = $_.Exception.Response
    $raw = $null

    # 分支一：PS 7+ —— ErrorDetails 里已经是解好的响应正文
    try {
        if ($_.ErrorDetails -and $_.ErrorDetails.Message) {
            $raw = $_.ErrorDetails.Message
        }
    } catch { }

    # 分支二：PS 5.1 —— 只能从 Response 的流里读
    if (-not $raw) {
        try {
            if ($resp) {
                $stream = $resp.GetResponseStream()
                if ($stream) {
                    $reader = New-Object System.IO.StreamReader($stream)
                    $raw = $reader.ReadToEnd()
                    $reader.Close()
                }
            }
        } catch { }
    }

    # 统一解析：JSON 里取 error 字段，取不到就用原文（限长，避免喷一整页 HTML）
    if ($raw) {
        try {
            $parsed = $raw | ConvertFrom-Json
            if ($parsed.error) { $detail = $parsed.error }
        } catch {
            if ($raw.Length -lt 400) { $detail = $raw }
        }
    }
    Write-Error "写流水失败: $detail"
    exit 1
}
`

/**
 * 给使用者看的说明。放纯文本而不是 .md：它只在用户翻到这个目录时才读一次，
 * 不需要渲染，也不该被当成项目文档维护。
 *
 * ⚠️ 刻意**不写记忆库的绝对路径**：记忆根可以被 `/memory root move` 迁走，
 * 写死的路径迟早过期，而过期的说明比没有说明更误导。
 */
const WORKSPACE_README_TXT = `此文件夹是 DSH 记忆插件「大肥鱼的梦」的依赖项，请不要删除。

如果你看到这个文件夹，说明插件已经在这个工作区里记录过对话。

【里面有什么】
  log.ps1     写流水用的短命令，把一句结论发到本机记忆库
  README.txt  就是你正在看的这份

【为什么需要它】
  记忆插件要求每轮对话结束后写一条「流水」到数据库。
  原先要手写六个参数的完整命令，实测漏记率约 58% ——
  现在压缩成一行，只留「说一句什么」这一个决定。

【关于 git】
  本目录与 .dsh/、.dsh-handoff/ 一样，属于「只对本机有意义」的运行时状态，
  对 clone 这个仓库的人没有价值。如果这个工作区提交进 git，
  建议自己把它加进 .gitignore（插件不会替你改那个文件）：

      .dsh-fatfishdream-memory/

【注意】
  · 这个文件夹删掉也没关系，下次在该工作区对话时插件会重建。
  · 如果脚本报「无法加载，因为在此系统上禁止运行脚本」，
    说明文件被 Windows 打了「来自网络」标记，执行一次：
        Unblock-File .\\.dsh-fatfishdream-memory\\log.ps1
  · 记忆数据本身不在这个文件夹里 —— 它由插件管理，位置见插件设置。
    请不要手工改动记忆数据。

【备注】
  这个文件由插件生成，每次重建时会被覆盖。想改措辞请改插件源码。
`

/**
 * 确保工作区里有短命令脚本（2026-11-18）。
 *
 * 判据是「文件存在**且内容与模板一致**」，不是「目录存在」，也不只是「文件存在」。
 *
 * ## 为什么从 `exists()` 改成比内容（2026-11-19 实踩）
 *
 * 原实现是 `if (await exists(scriptPath)) return false` —— 只看**存在**。
 * 于是模板一旦改过，已经生成过的那些工作区**永远不会更新**，而且失败是静默的：
 *
 *   · `log.ps1` 里新加的 `turnWrites` 输出分支（同日刚加）一次都没执行过；
 *   · 三个工作区的脚本全都停在 11-18 那版（718 字节 vs 模板 1599 字节），
 *     手动覆盖后才拿到新行为；
 *   · 这个函数返回 `false` 兼作「没新建」，上层只在 `true` 时打
 *     `workspace-script-installed`，所以「跳过了旧的」在日志里**一个字都没有**。
 *
 * 这正是 AGENTS.md 记过的「改了代码，但跑的不是这版」在**派生文件**上的形态：
 * 源码改了、插件重载了，可工作区里那份副本是旧的。
 *
 * ## 为什么用 sha256 比全文
 *
 * 直接 `have !== WORKSPACE_LOG_PS1` 也能判，但比较字符串会把整个模板留在
 * 两个变量里多占一份内存；哈希只有 64 个字符，且失败时更容易一眼看出不同。
 * `createHash` 本文件早已导入（L38，另有一处 sha1 的用途），不引入新依赖。
 *
 * ## 代价
 *
 * 从一次 `stat` 变成一次 `readFile`（模板约 1.6 KB）。相比「静默跑旧版」，
 * 这点 I/O 可以忽略。
 *
 * ## 已知取舍：会覆盖用户手改
 *
 * 用户若自己往 `log.ps1` 里加了调试输出，这里会**静默覆盖**。
 * 这是**有意选择**（2026-11-19 用户定）：`log.ps1` 是插件生成的派生文件，
 * 保证它与模板一致比保留手改更重要，而且删掉也能自愈 ——
 * README.txt 里已经写明「这个文件由插件生成」。
 * 想加调试请改源码里的 `WORKSPACE_LOG_PS1`，那才是唯一真相源。
 *
 * ⚠️ `README.txt` **不参与比较**：它只是给人看的说明，内容陈旧不影响功能，
 * 而每次会话都重写它属于无谓的写盘。所以它仍然只在「新建」这一支里写。
 *
 * 调用方必须自己包 try —— 这个函数会抛（上层负责降级成一条诊断日志）。
 *
 * ## 2026-12-14 C2：抬 IL 移出首消息路径（两个调用点不再 await）
 *
 * 本函数在 `agent/created` 监听器里被 await，而宿主契约（见调用点注释）
 * 是「监听器全部跑完才放行排队的首条消息」。实测 `readIntegrityLevel` 一次
 * icacls 读 ~26ms、真要抬时 set+verify ~49ms（本机 2026-12-14 实测）——
 * 每次会话重启（startup/resume/clear/compact 各触发一次）首消息都白等一刀。
 * 改法：两处 `promoteScriptIntegrity(...)` 改为**不 await**，挂
 * `.catch(() => {})`（它内部全程 try/catch、失败都走 log，能漏出去的只剩
 * log 本身抛错 —— 同样必须吞掉；也是不让 detached promise 变成
 * unhandledRejection 打掉插件进程）。
 *
 * ### 为什么这不是 2026-12-13「Set 缓存」事故的复发
 *
 * 缓存事故错在**跳过读**：外力降回 Low 后再也不复检，日志还说谎。
 * 这里每次 `agent/created` 仍**完整执行**「真读 IL → 不是 Medium 就抬」，
 * 一步不少；变的只是「等它跑完的人」从会话创建变成了没有人等。
 *
 * ### race 论证：后台还没抬完，模型就执行 log.ps1 怎么办
 *
 * 时序链条：agent/created 监听器返回 → 宿主才放行首条消息 → 模型推理出
 * 响应文本 → 响应里的 `& .\log.ps1` 才被执行。log.ps1 最早的可能执行点
 * 落在**一次完整模型推理之后**：真实日志量级（diag 日志可复核）——
 * APCR 工作区 2026-12-13T14:44:42.636 创建完成 → 14:45:22.517 首条流水，
 * 间隔 ~40s；icacls 全程只要 ~26–49ms，比例 ≥ 数百倍。
 * 真撞上的后果：那一次执行报 `not digitally signed`（PS 报错可见，不是
 * 静默丢数据），后台链完成（几十 ms）后自愈，下一次写就正常 ——
 * 远小于「每个会话首消息必付 26ms」的代价。
 *
 * ### 并发：同一工作区两个会话同时创建
 *
 * 两条后台链只会「读 IL / 设 Medium / 复查」：`/setintegritylevel Medium`
 * 无条件幂等，各自的 verify 都排在自己的 set 之后（set 只升不降），
 * 不会交错出「把 Medium 读成 Low」的假象，最坏只是两条 applied 日志。
 */
async function ensureWorkspaceScripts(cwd, log) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return false
  const base = join(cwd, WORKSPACE_DIR_NAME)
  const scriptPath = join(base, 'log.ps1')
  const note = typeof log === 'function' ? log : () => {}

  const wanted = createHash('sha256').update(WORKSPACE_LOG_PS1, 'utf8').digest('hex')
  // 读失败（不存在 / 权限 / 编码）一律当作「内容不符」→ 走覆写分支自愈。
  // 这里**不能用 exists() 先探一次**：那是两次 I/O，而且中间有竞态窗口。
  const current = await readFile(scriptPath, 'utf8').catch(() => undefined)
  if (current !== undefined) {
    const actual = createHash('sha256').update(current, 'utf8').digest('hex')
    // ⚠️ 内容一致时**不能直接 return**：IL 可能还是 Low（旧版插件生成的、
    //    或用户删目录后重建的）。加固与版本同步是两件事，各判各的。
    if (actual === wanted) {
      promoteScriptIntegrity(scriptPath, note).catch(() => {}) // C2 后台抬升：不 await，race 论证见函数 doc
      return false
    }
  }

  await mkdir(base, { recursive: true })
  await writeFile(scriptPath, WORKSPACE_LOG_PS1, 'utf8')
  promoteScriptIntegrity(scriptPath, note).catch(() => {}) // C2 后台抬升：刚写完的文件继承目录 Low，必须抬，但不等它
  // README 只在「新建」时写：它内容陈旧不影响任何行为，
  // 而每次重写它会让文件时间戳一直在变、干扰「这个工作区最近动过吗」的判断。
  if (current === undefined) {
    await writeFile(join(base, 'README.txt'), WORKSPACE_README_TXT, 'utf8')
  }
  return true
}

/**
 * 确保 `log.ps1` 的完整性级别是 Medium，失败一律降级（绝不抛）。
 *
 * 详见 `dir-perms.mjs` 的 `promoteIntegrityLevel()`：DSH 沙箱给工作区打的
 * `Low(I)` 标签会让 PS 5.1 在 RemoteSigned 下拒绝执行这个未签名脚本，
 * 而 `log.ps1` 是写记忆的主通道 —— 跑不起来 = 流水一条都写不进。
 *
 * ## 2026-12-14 C2：本函数被调用方（ensureWorkspaceScripts）改为后台执行
 *
 * 两个调用点不再 await 本函数（race 论证见其 doc 注释）。本函数自身不变：
 * 仍是「await 真读 IL → 不是 Medium 才抬 → 记日志」的完整链路，每次会话
 * 创建都完整跑；`readIntegrityLevel` 已同步改成真异步（await）。
 *
 * ## ⚠️ 判据是「现在是不是 Medium」，不是「我抬过没有」（2026-12-13 修）
 *
 * 第一版用进程内 Set 缓存「这个路径抬过了」省一次 `icacls`。那是一个
 * **永久失效**的陷阱，实测复现过：
 *
 *   1. 抬起 → 缓存记上
 *   2. 外力降回 Low（沙箱重新授权 / 删了重建 / 别的工具还原）
 *   3. 此后每次 `agent/created` 都命中缓存 → **再也不抬**
 *
 * 而日志里第 1 步早就打过 `script-integrity-promoted` —— **日志说谎**。
 * 现在每次先真读一次 IL；只有确实已是 Medium 才跳过。
 *
 * ⚠️ **不能自己调 `diag`**：`diag` 定义在 `apply()` 内部，本函数是模块级函数，
 * 作用域里没有它。所以由调用方把 logger 传进来。
 */
async function promoteScriptIntegrity(scriptPath, log) {
  // 调用链终点在 `agent/created`（经 ensureWorkspaceScripts 后台调用，
  // 2026-12-14 C2 起不再 await）。依旧全程 try/catch：失败只记日志，绝不抛 ——
  // 加固失败顶多退回「PS 7 能跑、5.1 需 Bypass」，绝不能影响会话创建。
  try {
    // 先读现状：已经是 Medium 就什么都不做（幂等，且不会每次白跑 icacls）。
    // 读不到（null）也继续走抬升 —— 宁可多调一次，也不要因为读不出来就放弃。
    if ((await readIntegrityLevel(scriptPath)) === 'medium') return

    const promo = await promoteIntegrityLevel(scriptPath)
    if (promo?.status === 'applied') {
      log('script-integrity-promoted', { script: 'log.ps1' })
    } else if (promo?.status === 'degraded') {
      log('script-integrity-degraded', { script: 'log.ps1', reason: promo.reason })
    }
    // SKIPPED（非 Windows / 文件不存在）不记日志：那是正常路径，不是问题
  } catch (error) {
    log('script-integrity-failed', { script: 'log.ps1', message: String(error?.message ?? error) })
  }
}

/**
 * 注入路径的同步读缓存（组装回调必须同步返回）。
 *
 * 声明在 `atomicWrite` 之前：`atomicWrite` 每次落盘成功后必须
 * `syncCache.delete(path)` 清掉对应缓存项（2026-12-24 P1-3）。
 * 不清的后果：`readCached` 只看 `mtimeMs + size`，两次同字节数写落在
 * 同一毫秒时命中旧缓存，`writeEnhancementConfig` 串行队列会把前一个
 * 补丁静默回滚（实测 100 次出现 12 次）。
 */
const syncCache = new Map()

async function atomicWrite(path, content) {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temp, content, 'utf8')
  // 2026-11-16：搬文件的逻辑抽到 replaceFile，两处共用。
  // 原来这里内联的 `unlink(path)` 是个数据丢失窗口，见 replaceFile 的注释。
  await replaceFile(temp, path)
  // 2026-12-24：写后立刻失效缓存，避免紧随其后的 readCached 读到旧内容。
  syncCache.delete(path)
}

/**
 * 递归复制目录内容，返回复制的文件数。
 *
 * 2026-11-13 修：不再在开头 `mkdir(to)`。
 *
 * 原先的实现一进来就建目标目录，于是**空目录也会被复制成一个空壳**。
 * 迁移时每个项目都会走一遍 copyTree，而数据库模式下项目目录里
 * 早就没有文件了（数据全在 memory.db 里）—— 结果新根里凭空多出
 * 一堆以项目名命名的空文件夹：proj-old / design / proj-other ...
 * 用户看到会以为是"迁移出错了"。
 *
 * 改法：只有真的写入了文件才创建目录。这样空目录自然不产生任何东西。
 *
 * ## 2026-11-16：改成**二进制复制**（原来用 utf8 文本往返，会毁掉文件）
 *
 * 原实现是 `readIfExists(source)` + `atomicWrite(target, text)` ——
 * 两者都是 utf8。对文本文件没问题，但这个函数复制的是**用户目录下的任意文件**：
 * 图片、压缩包、图标、数据库副产物都可能在里面。
 *
 * 实测（14 字节 PNG）：读成 utf8 再写回 → **24 字节，内容全变**。
 * 所有非 UTF-8 合法的字节序列变成 U+FFFD，不可逆。
 *
 * 现在改为 `readBytesIfExists` + `atomicWriteBytes`，字节原样搬运。
 * 文本文件也走这条路径 —— 字节级复制对文本同样正确，而且更快（不做编解码）。
 *
 * ## 2026-11-16（第二次）：跳过 junction / 符号链接时要**说出来**
 *
 * `readdir(withFileTypes)` 对 junction 和符号链接返回的 Dirent 是
 * `isFile()=false` / `isDirectory()=false` / `isSymbolicLink()=true`。
 * 原来的 `if (isDirectory) … else if (isFile) …` 没有 else 分支，
 * 于是这类条目被**静默跳过** —— 迁移完文件凭空少了，日志里一个字都没有。
 *
 * 为什么选择「跳过」而不是「跟进去复制」：
 *   - 跟进去要先 `realpath`，而链接可能指向任意位置（甚至指回自己 → 无限递归）
 *   - 链接语义本身有歧义：用户可能是想「共享这个目录」，也可能是想「复制一份」，
 *     迁移时无法替用户决定
 *   - 记忆目录里出现链接是极少数情况（当前用户的实际目录里没有）
 *
 * 所以：**跳过，但把跳过的清单返回给调用方**，由上层写日志 / 报给用户。
 * 静默丢失是最难排查的失败形态 —— 这条的整个意义就是「不要静默」。
 *
 * @param {string} from
 * @param {string} to
 * @param {string[]} [skipped] 收集被跳过的条目路径（由调用方传入，跨递归累积）
 * @returns {Promise<number>} 复制的文件数（空目录返回 0，且不留痕迹）
 */
async function copyTree(from, to, skipped = []) {
  let entries
  try {
    entries = await readdir(from, { withFileTypes: true })
  } catch (error) {
    // ⚠️ 2026-11-17 修（TODO 待办 C）：**不能一律 return 0**。
    //
    // `return 0` 在语义上是「这个目录是空的」，但真实原因可能是：
    // 权限不足（EACCES）、被占用（EBUSY）、路径过长（ENAMETOOLONG）、
    // 盘离线（ENODEV）、或一个断掉的 junction。
    //
    // 原来把这些全当成「空目录」→ 迁移照常完成、`setRoot` 照常切根、
    // 接口照常返回 `ok:true, moved:N` —— **用户看到「迁完了，少了一部分」，
    // 而日志里一个字都没有**。
    //
    // 这条最刺眼的地方：本函数自己的注释（上方）写着「静默丢失是最难排查的
    // 失败形态 —— 这条的整个意义就是『不要静默』」，而对 junction 做了
    // skippedEntries 收集，**唯独漏了「连目录都读不进去」这一种**。
    //
    // 修法与 junction 那路保持一致：ENOENT 视为真的空（合理），其余一律记账。
    if (error && error.code === 'ENOENT') return 0
    skipped.push(`${from}（读取失败：${error?.code ?? error?.message ?? error}）`)
    return 0
  }
  let count = 0
  for (const entry of entries) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) {
      // 子目录只在真有文件时才被创建 —— 递归内部会自己 mkdir
      count += await copyTree(source, target, skipped)
    } else if (entry.isFile()) {
      // ⚠️ 必须按**字节**读，不能按 utf8 —— 这里可能是任意二进制文件。
      const bytes = await readBytesIfExists(source)
      if (bytes !== undefined) {
        // 第一个文件落地时才建父目录（递归可能已建过，mkdir 幂等）
        await mkdir(to, { recursive: true })
        await atomicWriteBytes(target, bytes)
        count += 1
      }
    } else {
      // 既不是文件也不是目录：junction / 符号链接 / 设备文件 / FIFO 等。
      // 这些**不复制**，但必须记下来（见上方注释）。
      skipped.push(source)
    }
  }
  return count
}

/**
 * 安全复制一个 SQLite 库到目标路径。
 *
 * 为什么不直接用 copyFile：WAL 模式下库文件里可能还没有最近提交的数据
 * （它们躺在 -wal 里），单纯复制 .db 会漏数据；而把 -wal / -shm 一起复制
 * 又可能拿到不一致的组合。VACUUM INTO 由 SQLite 自己生成一致快照，
 * 且产出的是自包含的库（不带 -wal 依赖）。
 *
 * 前提：源库可被打开。调用方负责保证插件此时不会并发写坏它
 * —— 迁移是低频的用户主动操作，且 VACUUM INTO 是只读事务，风险可接受。
 *
 * @param {string} from - 源库路径
 * @param {string} to - 目标库路径（若已存在会被 VACUUM INTO 拒绝，先删掉）
 */
async function backupDbFile(from, to) {
  // VACUUM INTO 要求目标不存在
  await rm(to, { force: true }).catch(() => {})
  await rm(`${to}-wal`, { force: true }).catch(() => {})
  await rm(`${to}-shm`, { force: true }).catch(() => {})
  // 动态 import：node:sqlite 在插件加载早期可能还没被用到，
  // 放这里调用可以避免顶层 import 影响 host 启动。
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(from, { readOnly: true })
  try {
    // 路径里的单引号要转义，否则 SQL 语法会断
    db.exec(`VACUUM INTO '${String(to).replace(/'/g, "''")}'`)
  } finally {
    db.close()
  }
}

function readCached(path) {
  try {
    const info = statSync(path)
    const hit = syncCache.get(path)
    if (hit !== undefined && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit.text
    const text = readFileSync(path, 'utf8')
    // 2026-12-27 A08：记事本等保存的 policy.md（及 JSON）可能带 UTF-8 BOM，
    // 首字符 U+FEFF 会让 `^#{1,2}` 小节锚点整段失配（全局规则/心跳静默消失）。
    // 在统一读入口剥掉至多一个前导 BOM；只读不改盘，用户文件原样保留（硬约束 9）。
    const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
    syncCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, text: cleaned })
    return cleaned
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      syncCache.delete(path)
      return undefined
    }
    throw error
  }
}

// -------------------------------------------------------------- 收尾语解析

/**
 * 收尾语在 `policy.md` 里的**固定句式锚点**。
 *
 * ## 为什么要有这一对常量（2026-11-19 实踩）
 *
 * 旧实现要求那一行**以「每轮…结尾」开头**：
 *     /^[ \t]*-[ \t]*每轮(?:回复)?的?结尾[^\n]*$/m
 * 我把注入改成「脚本在前、回执在后」的句式后，行首变成「脚本执行成功**之后**」，
 * 四个读取点**全部静默返回空串** —— 整套收尾语检测无声关闭，
 * 而日志里只有 `heartbeat: null`，看不出是「没配」还是「解析挂了」。
 *
 * 所以改成语义锚点：只要那行里含「才允许在回复最后一行输出」，
 * 就取它后面第一个冒号之后、到「这句是」之前的内容当收尾语。
 *
 * ⚠️ 起点/终点都**不要带 markdown 修饰**（`**` 之类）——
 *    用户随手删一个星号就会让解析落空，而落空是静默的。
 */
const HEARTBEAT_START = '才允许在回复最后一行输出'
const HEARTBEAT_END = '这句是'
/** 未命中任何锚点时的常见原因，供诊断区分「没配」与「格式坏了」。 */
const HEARTBEAT_LEGACY_RE = /^[ \t]*-[ \t]*每轮(?:回复)?的?结尾[^\n]*$/m

/**
 * 从 `policy.md` 全文里解出收尾语那一行与纯句子。
 *
 * 返回 `{ found, raw, value }`：
 *   · `found=false`  → 没有收尾语行（`value=''`）
 *   · `found=true` 且 `value=''` → **行在、但截不出句子**（格式坏了，必须诊断）
 *
 * ## 为什么返回对象而不是裸字符串
 *
 * 旧四个实现都返回 `''`，调用方**无法区分**「用户清空了收尾语」与
 * 「解析失败」。这正是今天那次静默失效的根源。多给一个 `found` 字段，
 * 让调用方能对第二种情况打日志。
 */
function parseHeartbeatFromPolicy(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = src.split('\n')

  // ① 新句式：含固定起点短语的那一行
  let idx = lines.findIndex((line) => line.includes(HEARTBEAT_START))
  let isLegacy = false
  // ② 兼容旧句式：「每轮…结尾」开头（模板尚未迁移的老用户）
  if (idx === -1) {
    idx = lines.findIndex((line) => HEARTBEAT_LEGACY_RE.test(line))
    isLegacy = idx !== -1
  }
  if (idx === -1) return { found: false, raw: '', value: '' }

  const raw = lines[idx]

  // 旧句式保留原有切法：「第一个冒号之后，再切掉两种执行说明」
  if (isLegacy) {
    const m = raw.match(/[：:]\s*(.+)$/)
    if (!m) return { found: true, raw, value: '' }
    let rest = m[1].trim()
    rest = rest.split(/这是会话的[「"]?心跳/)[0]
    rest = rest.split(/用来确认本轮执行完整/)[0]
    return { found: true, raw, value: rest.trim().replace(/[。.]\s*$/, '') }
  }

  // 新句式：起点之后找第一个冒号，取到终点之前
  const afterStart = raw.slice(raw.indexOf(HEARTBEAT_START) + HEARTBEAT_START.length)
  const colonAt = afterStart.search(/[：:]/)
  if (colonAt === -1) return { found: true, raw, value: '' }
  let rest = afterStart.slice(colonAt + 1)
  const endAt = rest.indexOf(HEARTBEAT_END)
  if (endAt !== -1) rest = rest.slice(0, endAt)
  // ⚠️ 2026-11-19：**保留句末标点**。
  //
  // 这里一度写成 `.replace(/[。！？!?…．.]$/, '')`（照抄旧实现），实测立刻出问题：
  // `isHeartbeatLast()` 用 `text.trimEnd().endsWith(heartbeat)` 判断「末行是不是收尾语」，
  // 而正文末行是「<收尾语原文>**！**」——去掉感叹号后 endsWith 恒为 false，
  // 「末行判定」这一路直接失效（`includes` 那路因为前缀匹配还能过，所以更要命：
  //  它俩结论不一致，但都不会报错）。
  //
  // 结论：解析出来的必须是**能字符级对齐正文原样**的串，标点不能动。
  return { found: true, raw, value: rest.trim() }
}

/**
 * 生成收尾语那一行的完整文本（写入时用）。
 *
 * 与 `parseHeartbeatFromPolicy` **互为逆运算**：写进去的必须能被读出来。
 * 这条约束今天被违反过一次（写入仍用旧句式、读取已换新锚点），
 * 所以两者放在相邻位置，改一个时不可能看不见另一个。
 */
function buildHeartbeatLine(sentence) {
  return (
    `- 脚本执行成功**之后**，才允许在回复最后一行输出：${sentence} ` +
    `这句是**执行回执**，不是执行本身；没先跑脚本就不许输出它。` +
    `放在最后一行，不用解释、不用变形。`
  )
}

/**
 * 定位收尾语那一行的**块级正则**（含它的缩进续行，不含空行与标题）。
 *
 * 与 `buildHeartbeatLine`/`parseHeartbeatFromPolicy` 同一套锚点：
 * 新句式优先，旧句式兜底。`(?:\n[ \t]+[^\n]*)*` 只吃缩进续行 ——
 * 这段历史见 `writeHeartbeat` 里那两版被否的写法，别改回去。
 *
 * ⚠️ **必须写成字面量正则，不能用 `new RegExp` 动态拼接。**
 *
 * 原因：`selfcheck-policy-sync.mjs` 有 20 处断言靠正则从**源码文本**里抓
 * 「blockRe 的等号定义」再 `eval` 出来跑真实行为（场景7/8/9 全靠它）。
 * 写成动态拼接后它抓到 0 处，**整个场景静默失效**（2026-11-19 实测：
 * 「场景7：源码里能找到 blockRe 定义 — 找到 0 处，实际 0 行」）。
 *
 * ⚠️⚠️ 另一个坑：**注释里也别写出那个抓取模式本身**。
 * 第一次修的时候我在注释里原样引用了抓取正则，结果它先命中了注释、
 * 抓到一串 `/…/m` —— 测试报「匹配旧格式 false / 匹配新格式 false」，
 * 看起来像正则写错，实际是**注释把抓取器骗了**。
 *
 * 那套自检的设计意图是「测的是生产代码，不是抄一份」，值得保留；
 * 所以这里牺牲一点表达力，把两个锚点**字面量写死**。
 * 改锚点时：`HEARTBEAT_START` / `HEARTBEAT_END` 与下面两条正则必须同步。
 */
// ⚠️ 正则体内**不能出现 `|`** —— 两个自检脚本会从源码文本里抓这两个函数
// 返回的字面量再 eval 执行，`|` 会把抓取边界切断（2026-11-19 实测）。
// 所以「新句式 / 旧句式」不用 alternation，改成两条独立正则、取「先命中者」。
/**
 * 新句式（2026-11-19 起的主力）：行内含「才允许在回复最后一行输出」。
 */
function heartbeatBlockReNew() {
  return /^[ \t]*-[^\n]*才允许在回复最后一行输出[^\n]*(?:\n[ \t]+[^\n]*)*\n?/m
}

/**
 * 旧句式（模板尚未迁移的老用户）：以「每轮…结尾」开头那一条。
 */
function heartbeatBlockRe() {
  return /^[ \t]*-[ \t]*每轮(?:回复)?的?结尾[^\n]*(?:\n[ \t]+[^\n]*)*\n?/m
}

/**
 * 取当前 `policy.md` 该用的那条块级正则：新句式优先，旧句式兜底。
 *
 * 为什么拆成两条而不是一条带 `|`：见上面 `heartbeatBlockReNew` 的说明。
 */
function pickHeartbeatBlockRe(text) {
  const src = String(text ?? '')
  return src.includes(HEARTBEAT_START) ? heartbeatBlockReNew() : heartbeatBlockRe()
}

/** 是否存在收尾语行（新句式或旧句式都算）。 */
function hasHeartbeatLine(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  return src.split('\n').some(
    (line) => line.includes(HEARTBEAT_START) || HEARTBEAT_LEGACY_RE.test(line),
  )
}

/**
 * 定位 `## 给模型的规则` 小节，返回**该段最后一条 `- ` 规则之后**的插入位置。
 *
 * ## 为什么需要它（2026-11-20 用户实报）
 *
 * 原来 `writeHeartbeat` / `restoreHeartbeat` 在「文件里没有收尾语行」时，
 * 用 `const anchor = /^(#{1,2}\s*.*给模型的规则[^\n]*\n)/m` 把新行**插到标题正下方**，
 * 也就是**第 2 行**。于是「删掉收尾语 → 再填一遍」不幂等：
 *
 *     初始（用户实例）          删除后              重新填入后
 *     1 ## 给模型的规则         1 ## 给模型的规则    1 ## 给模型的规则
 *     2 - 必须执行 log.ps1      2 - 必须执行         2 - 收尾语   ← 挤进来了
 *     3 - 收尾语                3 （空）            3 - 必须执行 ← 被挤到第 3 行
 *
 * ## 用户定死的格式（2026-11-20）
 *
 *   **第 1 行必须是 `## 给模型的规则`，
 *     第 2 行必须是「- **每轮必须无条件执行** `& ...log.ps1 ...`」那条。**
 *   无论发生什么（初始化覆盖、删收尾语重建、GUI 反复改），这两行都不许动。
 *
 * 所以插入点改成「该段最后一条 `- ` 规则的末尾」—— 新行排在末尾，
 * 永远够不到第 2 行。
 *
 * @returns {{ insertAt: number, eol: string, leadingEol: string } | null}
 *   字符偏移 + 文件换行符 + 写新行前需补的换行符；找不到标题时返回 null
 *   （B09：`insertAt` 始终是对原始 `text` 的精确偏移；末尾无换行时由 `leadingEol`
 *   保证新行落在下一行行首，而不是粘到最后一条规则上）
 */
function locateRulesSection(text) {
  const raw = String(text ?? '')

  // ⚠️ 关键：**不能在归一化后的文本上算偏移。**
  //
  // 第一版写成 `src.replace(/\r\n?/g, '\n')` 再按 `\n` 切行、累加长度求偏移，
  // 于是偏移是**相对 LF 版本文本**的字节位置；而调用方拿它去切**原始（可能是
  // CRLF）文本** —— 每经过一个 `\r` 就少算 1 个字符，偏移越往后越偏。
  //
  // 实测（2026-11-20，本机 policy.md 是 CRLF）：
  //   第 3 行起偏移 应为 127，归一化算出来是 126 —— 插入点落在句子中间，
  //   写出来变成「…不许套模板\n。\n」这种断句。
  //
  // 正确做法：**在原始文本上按 `\r?\n` 切行时保留行尾长度**，
  // 或者干脆用 `split` 后的原始长度累加。这里选后者：
  // 用带捕获的 split 拿到每行 + 它自己的换行符长度。
  const parts = raw.split(/(\r\n|\n|\r)/)
  // parts = [line0, sep0, line1, sep1, ...]
  const lines = []
  const seps = []
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) lines.push(parts[i])
    else seps.push(parts[i])
  }

  // 1) 找标题行
  let head = -1
  for (let i = 0; i < lines.length; i++) {
    // A08：只在标题匹配时容忍首行 BOM，`raw` 与偏移保持原样，
    // 调用方直接 slice 原始 `current` 时 insertAt 仍精确对齐。
    if (/^\uFEFF?#{1,2}\s*.*给模型的规则/.test(lines[i])) {
      head = i
      break
    }
  }
  if (head < 0) return null

  // 2) 找小节结束（下一个 `#`/`##` 标题）；没有就是文件末尾
  let end = lines.length
  for (let i = head + 1; i < lines.length; i++) {
    if (/^#{1,2}\s/.test(lines[i])) {
      end = i
      break
    }
  }

  // 3) 该段里**最后一条** `- ` 规则；插入点 = 它以及缩进续行之后
  let lastRule = -1
  for (let i = head + 1; i < end; i++) {
    if (/^[ \t]*-[ \t]+\S/.test(lines[i])) lastRule = i
  }

  let insertLine
  if (lastRule >= 0) {
    insertLine = lastRule + 1
    while (insertLine < end && /^[ \t]+\S/.test(lines[insertLine])) insertLine++
  } else {
    // 该段一条规则都没有 —— 退回标题下一行（此时不存在「挤走第 2 行」的风险）
    insertLine = head + 1
  }

  // 4) 原始文本里的字符偏移 = 前 insertLine 行的内容 + 它们各自的换行符
  let offset = 0
  for (let i = 0; i < insertLine && i < lines.length; i++) {
    offset += lines[i].length
    if (i < seps.length) offset += seps[i].length
  }
  // ⚠️ B09：`split` 的 seps 恒比 lines 少 1，所以 `insertLine >= lines.length`
  // 等价于「插入点落在文件末尾且原文最后一行没有换行符」。此时若直接把新行
  // 拼在 insertAt，会粘到最后一条规则/标题上（`- 最后一条- 收尾语…`）。
  // 由定位函数统一给出 `leadingEol`，调用方先补它再写新行 = 下一行行首；
  // 不改变 insertAt 的 CRLF 偏移语义，也不动 A08 的 BOM 容忍。
  const eol = seps[0] ?? '\n'
  const leadingEol = insertLine >= lines.length ? eol : ''
  return { insertAt: Math.min(offset, raw.length), eol, leadingEol }
}

// ---------------------------------------------------------------- 模板

const POLICY_TEMPLATE = `## 给模型的规则
- **每轮必须无条件执行** \`& .\\.dsh-fatfishdream-memory\\log.ps1 "<本轮一句话结论>"\`：不跳轮、不加判断、不等用户要求。括号里那句必须概括**本轮用户提出的具体问题**，不许套模板。

## 简单用法
- 绝不要用 \`write\` / \`edit\` / pwsh 去碰 \`memory.db\`,会损坏数据库。
- **项目规则与用户画像由用户在 GUI 手工维护，模型不要写**。
- **查记忆**：用 pwsh 请求本机接口，\`scope\` 必带（不传会返回 400）；
- 先加 \`&summary=1\` 看摘要，确认相关再取全文（按 id 取单条：\`entry?id=<id>&table=<table>\`，table 用摘要里的字段）。
- 完整查法（必查场景、端口、跨项目、不去重）见本文件末尾「怎么查记忆」。

## 强制录入：用户的情绪表达（不可关闭）
- 用户在对话里表达情绪时，插件自动把原话写入 emotion 表，不依赖模型判断。
- 覆盖六个簇：夸赞、吐槽、爱意、友善、喜悦、低落。
- 判定方式是情感词典打分，叠加否定、程度、转折三条语言学规则，输出连续置信分。
- **命中即录入**：词典命中的每一条都会进库，只标「强 / 弱」两档，不再按阈值丢弃。
  判错了可以回原文层（archive）追溯；判漏了就永远没了，所以宁可多记。
- 只认真人消息；代码块、行内代码、引号内被讨论的字样、URL 都不计入。
- 情绪记录不占常驻注入预算，**也不在检索池里**（只给用户自己在 GUI「情绪记录」页签看）。
  它是「个人兴趣记录」，不是可检索的知识；模型搜不到情绪不等于没记过。
- 自动推断可能出错，不应用作对用户性格的判断依据。

## 记什么

**模型能写的只有流水。** 其余三类由用户维护。

- 流水（logs 表）：做了什么、踩坑、验证结果。事实，不含判断。← **模型写这个**
- 项目规则（rules 表，scope=项目名）：本项目独有的约定、决策、架构、坑。一条一行。← 用户维护
- 用户画像（profile 表）：跨项目通用的事实与偏好，以及用户的处境。← 用户维护
- 情绪表达由插件自动录入 emotion 表，模型无需干预。

## 不记什么

**这一节只约束「进 rules / 画像的条目」，不约束流水。** 流水照常每轮写。

- 密钥值（记"去哪找"，不记值）。
- 会腐烂的当前状态：版本号、tip commit、测试数量 —— **不要写进 rules / 画像**
  （它们会被长期注入，写死的数字很快就会说谎）。
  > 流水里可以写「本轮 34/34 全绿」，因为流水是**带时间戳的过程记录**，
  > 它不注入、也不会被当成长期事实引用。这是两者的关键区别。
- 代码和 git 已经记录的内容。

## 怎么写（流水）
- 一条 = 一个结论，一行。**正文 ≤150 字、最多 5 行**，一行一个要点，不写解释。
- 同一件事改写旧条，不要新增重复条。

> ⚠️ **旧版这里写「3~5 行」，已废弃**（2026-11-18 统一）。
> 原因见「流水要短」那节：2026-11-16 实测，写成「3~5 行」时我连续十几轮
> 写到 400~900 字 —— **含糊的规则等于没有规则**，所以改成可执行的数字上限。

## 存储位置
- 记忆优先放在**非系统盘**（Windows 上 D 盘优先，其余按剩余空间选）；
  只有系统盘时落用户文档目录。macOS 建议用 \`~/.dsh\` 或自定义路径。
- 可用侧边栏面板随时整体迁移。

---

## 记忆使用说明

> **这一节不注入。** 需要写记忆时再来读这里。
> 注入里只保留了「不做就会出错」的几条动作；topic 分类、写法细节在这。
>
> **注入的到底是哪一段**（别靠感觉）：从含「给模型的规则」字样的 \`#\` 或 \`##\` 标题行起，
> 到**下一个同级标题为止**（当前就是 \`## 强制录入：用户的情绪表达\` 之前）。
> 判定逻辑见 \`index.js\` 的 \`policyTextSync()\`：用 \`/^#{1,2}\\s*.*给模型的规则/\` 定位起点，
> 用 \`/^#{1,2}\\s/\` 判终点。
> **改别的小节不会影响注入，改这一段才会每轮生效。**

### 写入：工作区脚本（主通道，2026-11-18 起）

**正常路径就一行命令**，在工作区根目录执行：

\`\`\`powershell
& .\\.dsh-fatfishdream-memory\\log.ps1 "一句话结论"
\`\`\`

\`cwd\` / \`sessionId\` / JSON 编码 / POST 方法 / Content-Type 全部固化在脚本里；
\`topic\` 与 \`summary\` 服务端会补（见下节）。**不要自己拼参数。**

**脚本不存在时**（新工作区首轮可能还没生成）才退回长命令：

\`\`\`powershell
$body = @{
    text      = '正文'
    topic     = '开发日志'
    summary   = '≤35 字概述'
    keywords  = '词A｜词B'
    sessionId = $env:DSH_SESSION_ID
    cwd       = (Get-Location).Path
}
Invoke-RestMethod -Method Post "$env:DSH_WEB_URL/api/dsh-memory/log" \`
  -ContentType 'application/json; charset=utf-8' \`
  -Body ([System.Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json)))
\`\`\`

脚本由插件在**该工作区第一次对话时**自动生成，判据是 \`log.ps1\` 是否存在
（删了整个目录，下次对话会重建）。

| 参数 | 约束 |
|---|---|
| \`text\` | **必填**，为空返回 400 |
| \`topic\` | **可省** —— 不传自动补「开发日志」。**但传了就必须是 14 类之一**，写错返回 400（\`可省 ≠ 可以乱写\`） |
| \`summary\` | **可省** —— 不传从正文截取（去 markdown 记号 + 35 字截断）；传了超长也会截断 |
| \`keywords\` | 检索用技术名词，全角竖线 \`｜\` 分隔（**不要用逗号**）；抽不出就写 \`无\` |
| \`scope\` | 可省。省略时按 \`cwd\` 解析成项目名 |
| \`cwd\` | **目录必须真实存在**，否则 400（防止写错路径凭空造出假工作区） |
| \`sessionId\` | 脚本自动带。**手写命令时不传**：流水照样写进去，但「本轮已写」不会被计入 |

只接受 \`POST\`（写流水有副作用，GET 可能被浏览器预取重复触发）。

**为什么不用正文标记**：标记必须出现在回复正文里，而正文会在界面上被渲染 ——
不擦就永久占屏，擦就先显示后消失（闪）。换成 HTTP 后正文干净，两个问题一起消失，
而且标记不再留在会话上下文里（一条长标记约 300~600 token，按 10 轮算是几千 token 的纯开销）。

### topic 与 summary 都是可省的（2026-11-18 修正）

> ⚠️ **旧版这里写的是「流水必须带 topic 和 summary」，与代码不符。**
> 实际行为（\`index.js\` 的 \`/log\` 路由）：\`const topicFinal = topic ?? '开发日志'\`，
> \`summary\` 不传则由 \`summary-derived\` 从正文截取。**两者都能省。**

- **topic** 不传 → 补「开发日志」。**传了但不在 14 类**才 400 ——
  静默改掉调用方的错误 topic 才是真的坏事。
- **summary** 不传 → 从正文前部截取。但它仍是**检索与注入都依赖**的字段，
  自己写一句 ≤35 字的说清楚更好；截取经常落在句子中间、丢掉技术名词。
- **keywords** 不传就空着。抽不出名词写 \`无\`，不要硬凑 —— 硬凑只会污染检索。

**分类只用这 14 个**（别自创，否则索引会碎）：

\`\`\`
开发日志 / 技术讨论 / 构建/编译 / 注入/预算 / 插件/装载 / 路径/沙箱 /
格式/编码 / 文档/行号 / 情绪判据 / 用户画像 / 数据清理 / GUI/界面 / Git / 闲聊
\`\`\`

**三类最容易混的怎么分**：
- 开发日志 = 做了某事、有过程与验证（改了代码、跑了测试、踩了坑并解决）
- 技术讨论 = 还在权衡、没落成改动（用户提问、方案比较、认知澄清）
- **闲聊 = 纯陪伴 / 情感互动，没有技术内容**（打招呼、撒娇、晚安、问我累不累）

### 兜底通道：正文标记

**只在 HTTP 接口不可用时才用**（端口异常、接口报错）。

它直接写在**回复正文**里，所以会在界面上闪一下 —— 这是它的固有代价，不是 bug。
能走 HTTP 就不要用它。

\`\`\`
<!--mem-log topic=开发日志 summary=概述 keywords=词A｜词B
正文写在这里
-->
\`\`\`

写法：标记从**行首**开始，参数与 topic **同一行、顺序固定**
（\`topic\` → \`summary\` → \`keywords\`），之后换行写正文，用一个 \`-->\` 收尾。
**顺序写反**时后面的参数会被前一个整段吞掉（summary 会丢、keywords 被污染），别试。
**不要**写闭合标签（不存在 \`<!--/mem-log-->\` 这种东西）——写了它会变成正文的一部分，永久留在库里。
**正文不要写空行** —— 擦掉后每个空行会留一个空段，界面底部会空一块。

\`mem-note\` / \`mem-fact\` / \`mem-fix\` **已于 2026-11-13 移除**：
它们会往注入里自动写规则，而项目段预算只有 4096 字节、很快被顶满。
现在规则与画像一律由用户在 GUI 手工维护。

### 流水要短

**正文 ≤ 150 字，最多 5 行，一行一个要点，不写解释。**

为什么给死上限而不是「尽量短」：2026-11-16 实测，写成「3~5 行」时我连续十几轮
写到 400~900 字（一趟流水比正文还长）。**含糊的规则等于没有规则**，
所以这里给可执行的数字。

超了怎么办：把细节留在对话里 —— 用户已经看过一遍了。流水只记
「做了什么 / 发现什么 / 踩了什么坑」，不记推导过程。

流水是索引不是报告。写成大段说明会让用户每轮滚屏。

### 什么时候记

**每轮都记，不跳轮。** 不加判断条件 —— 任何判据都会变成省略的理由
（实测三种判据都导致漏记：只记技术价值 → 闲聊永远不满足，当天漏 12+ 轮）。

> ⚠️ **2026-11-18 现状：这条要求目前没有自动兜底。**
>
> 原先靠 \`writeFailStreak\` 阈值 1 + \`steer\` 把模型拉回来补记，但 \`steer\` 会让本轮
> **不关闭、多跑一步**（用户侧表现为「打嗝」约 8 秒）。已用常量
> \`WRITE_FAIL_NUDGE_ENABLED = false\` 临时关闭。
>
> **也就是说：漏记之后不会被提醒、不会自动补。** 只能靠人工看流水。
> 恢复方法：把那个常量改回 \`true\`（代码与三次文案迭代的注释全部保留）。
>
> 这条写在文档里是为了让下一个人知道**「要求还在、保障没了」** ——
> 别看到「每轮都记」就以为有机制兜着。

写什么：**对话本身就是有意义的事情，必须记录**。

**判成情绪不影响记流水 —— 两者是独立的通道。**
用户指出的问题、提出的需求、讲的做事偏好，**一律记流水**，即便那条消息同时
被判成情绪（emotion 表由插件自动写，与 logs 完全独立，互不排斥）。
典型漏记（2026-11-16 实报）：「你缺少实用的技能包」「你有可爱的手手只是用得少」
「走正规流程想想你刚才回复的是什么」—— 这些句子命中了情绪词典（宝贝 / 漂亮 / 想你），
于是只写了 emotion，技术内容一个字没留，下一个会话完全不知道用户提过这些。

卡住时：同一处试 2~3 次仍不对，停下来说「找不到规律，需要指方向」，
记一条流水说明当时无可靠依据 —— 这比记十条「我又错了」有用。

> **下面的「不要自己写进记忆」不是「这一轮可以不记」的例外** ——
> 它只约束**写到哪里**（别写进 rules/画像），流水照常要写。
> 记流水时把「用户确立了某条约定」这件事本身写进流水即可。

**确立了约定或发现用户的新偏好时，不要自己写进记忆** ——
告诉用户「这条适合记进项目规则 / 全局规则吗」，由他在 GUI 里决定。

### 人称

指用户写「用户」，指 AI 写「AI」，不要用「我」「你」。
（记忆的写者和读者都是 AI，但 GUI 里看它的是用户 —— 「我」会让人读错视角。）

### 预算

画像 8000 / 规则 8000 / 项目 4096 字节，均由用户在 GUI 维护。
看到「已截断」不要补写：内容仍在库里，只是本轮没注入。
流水不受此限制：它不注入，写多少都不会占预算。

### 怎么查记忆（2026-11-14 从「给模型的规则」移到这里）

> 这一节不进注入；注入里的版本见每轮上下文末尾的「记忆使用说明」。
> 放在这里是为了人查阅时能看到完整流程，同时不让同一段指引每轮付两遍 token。

- 只读本身没有风险，但注入里只有「有哪些主题、各多少条」，没有流水正文。
- **要查具体内容，用 pwsh 请求本机接口：**
  \`$env:DSH_WEB_URL/api/dsh-memory/search?q=<关键词>&scope=<当前项目名>\`（返回正文命中，可直接读）。
- **scope 必须带**，注入段里已给出本项目的真实名字，照抄即可；不传会返回 400。
- **用户点名其他项目时**（例：上次在「proj-old」做的），用 \`scope=<该项目名>\` 精确查，
  不要用 \`all=1\` 翻全库；项目名含中文或中英混编时，用 fetch 直接传原字（自动编码），
  用 curl 需先 URL 编码。项目名不确定就先问用户，不要猜。
- **必须先查、禁止凭上下文猜历史的情况：**
  - 工具调用报错且一次内无法定位原因
  - 连续两轮尝试没解决同一个问题
  - 用户提到「之前」「上次」「按我们的规范」
  - 需要确认项目约定、历史决策、踩过的坑
- 查法：先加 \`&summary=1\` 只看摘要（3 条约 100 token），确认相关再按 id 取全文：
  \`entry?id=<id>&table=<table>\`（\`table\` 用摘要里的字段；四张表 id 各自编号，只给 id 会取错表）。
  **命中多条相似时不要去重**：靠时间戳判断是「同一件事记两遍」还是「两个阶段」。
- **原文归档（2026-11-14 起）**：流水（logs）只存整理过的结论，没被整理的对话在
  \`archive\` 表里。要回溯「当时原话怎么说的」，用：
  \`$env:DSH_WEB_URL/api/dsh-memory/archive?scope=<当前项目名>&q=<关键词>\`，
  可选 \`role=user|assistant\`、\`from=\`/\`to=\`（YYYY-MM-DD）、\`limit\`/\`offset\`（默认 50，上限 500）。
  原文层**不进默认 \`/search\`**，所以用 search 查不到时不要断言「没有」——先想到 archive。
- **⚠️ 读原文层必须看 \`role\`，别把「我自己说的」当成「我们讨论过」**（2026-11-15 实盘踩过）：
  \`rows\` 每行都带 \`role\` 字段，\`user\` 是用户说的、\`assistant\` 是**你自己**说的。
  用户问「我们之前讨论过 X 吗」时，如果 archive 里只有 \`role=assistant\` 的大段回答、
  没有 \`role=user\` 的对应提问，**那不能答「我们讨论过」** —— 那是你单方面说过。
  要确认用户真的说过什么，**只认 \`role=user\` 的行**。
  同理，\`/search\` 命中的 \`logs\` 也是**你自己整理的结论**，
  拿它证明「讨论过 X」等于用自己写的话证明自己的结论 —— 那是自证，不是证据。
- **三个入口的返回字段名不一样**（2026-11-14 踩过，读错会得到 \`undefined\`，看着像"搜不到"）：

  | 入口 | 结果字段 | 备注 |
  |---|---|---|
  | \`/search\` | \`hits\` | 只搜结论层（流水/规则/画像） |
  | \`/archive\` | \`rows\` | 只搜原文层，分页 \`limit\`/\`offset\` |
  | \`/entries\` | \`entries\` | GUI 翻页用；**\`table\` 必填**，四张表 id 各自编号 |
  | \`/entry\` | \`entry\` | 按 id 取单条，必须带 \`table\` |
- 端口每次启动都变，**必须读 \`$env:DSH_WEB_URL\`，不要写死**。
- 不要用 grep / read / pwsh 直连 \`memory.db\`：它是 SQLite 二进制，
  grep 只会得到乱码，直连又容易误写成写操作。
- **真查过还是一无所获，才说「这段我没记住」**；不要没查就说，也不要猜、不要编。

`

// ---------------------------------------------------------------- 情绪分析

const STRONG_THRESHOLD = 0.62
const WEAK_THRESHOLD = 0.3

/**
 * 非情绪复合词：单字/短词被更大的中性词包住时不算情绪。
 *
 * 2026-11-14 实测两次误判（emotion #17、#20）：
 *   用户写「还需要**麻烦**你通过记忆系统去回忆一下」，
 *   单字词条「烦」命中「麻**烦**」→ 记成「用户表达吐槽（烦·0.80）」。
 *   同一模式在 #17 和 #20 各出现一次，都是正常的礼貌请求。
 *
 * 为什么不能只把「烦」删掉：真实表达里「好烦」「烦死了」仍要能识别。
 * 所以保留词条，改成**按出现的复合词排除**；并且扫描同一词的所有出现位置
 * （原来只取第一处，若第一处是「麻烦」会连后面真实的「好烦」一起漏掉）。
 *
 * 同类候选（按中文构词习惯补的，宁多勿漏；多排只会少记一条，不会记错）：
 *   - 烦：麻烦 / 烦请 / 烦劳（都是请托语气，不是抱怨）
 *   - 累：累积 / 积累 / 累计 / 累加 / 累进 / 累赘 / 拖累 / 连累 / 累及
 *   - 无语：无语义 / 无语言 / 无语法（技术文档里的「无语义」并不表示吐槽）
 */
const NON_EMOTION_COMPOUNDS = {
  烦: ['麻烦', '烦请', '烦劳'],
  累: ['累积', '积累', '累计', '累加', '累进', '累赘', '拖累', '连累', '累及'],
  无语: ['无语义', '无语言', '无语法'],
}

/**
 * 取出 word 在 text 里的**所有**出现位置（最多 limit 处）。
 *
 * 为什么不能只用 indexOf 一次：词的一个出现可能落在非情绪复合词里
 * （如「麻烦」），真实表达可能在其后（如「…但是好烦」），只看第一处会漏。
 */
function occurrencesOf(text, word, limit = 20) {
  const out = []
  if (word === '') return out
  let from = 0
  while (out.length < limit) {
    const at = text.indexOf(word, from)
    if (at === -1) break
    out.push(at)
    from = at + word.length
  }
  return out
}

/** 该位置的命中是否被包在「非情绪复合词」里 */
function inNonEmotionCompound(text, at, word) {
  const compounds = NON_EMOTION_COMPOUNDS[word]
  if (compounds === undefined) return false
  for (const compound of compounds) {
    for (const start of occurrencesOf(text, compound)) {
      if (at >= start && at + word.length <= start + compound.length) return true
    }
  }
  return false
}

const LEXICON = [
  // 爱意
  { cls: '爱意', i: 0.95, words: ['我爱你', '爱你哦', '爱你呀'] },
  { cls: '爱意', i: 0.9, words: ['喜欢', '最喜欢', '好喜欢', '只喜欢', '中意'] },
  { cls: '爱意', i: 0.85, words: ['想你', '想你了', '好想你', '想念你', '惦记你', '挂念你'] },
  { cls: '爱意', i: 0.85, words: ['抱抱', '亲亲', '么么', '贴贴', '蹭蹭'] },
  { cls: '爱意', i: 0.85, words: ['亲爱的', '宝贝', '乖乖', '小可爱', '心肝', '小笨蛋'] },
  { cls: '爱意', i: 0.85, words: ['心疼你', '舍不得你', '离不开你', '一直陪着你'] },
  { cls: '爱意', i: 0.8, words: ['眷恋', '着迷', '倾心', '钟情'] },
  // 夸赞
  { cls: '夸赞', i: 0.85, words: ['你真棒', '你太棒了', '你真好'] },
  { cls: '夸赞', i: 0.85, words: ['你太厉害了', '你好厉害', '你真厉害', '真厉害', '好厉害'] },
  { cls: '夸赞', i: 0.8, words: ['你太强了', '太强了', '太牛了', '牛啊', '厉害啊'] },
  { cls: '夸赞', i: 0.8, words: ['写得真好', '写得很好', '做得很好', '做得真好', '解释得很清楚'] },
  { cls: '夸赞', i: 0.8, words: ['很到位', '太到位了', '一针见血', '正中要害', '说到点子上'] },
  { cls: '夸赞', i: 0.8, words: ['正是我要的', '这就是我要的', '帮了大忙', '省了不少事'] },
  { cls: '夸赞', i: 0.8, words: ['比我想得好', '比我做得好', '比之前好多了'] },
  { cls: '夸赞', i: 0.7, words: ['很靠谱', '真靠谱', '很专业', '很优雅', '写得干净'] },
  { cls: '夸赞', i: 0.75, words: ['佩服', '钦佩', '崇拜', '敬仰', '自愧不如'] },
  { cls: '夸赞', i: 0.7, words: ['欣慰', '满足感', '为你高兴'] },
  { cls: '夸赞', i: 0.7, words: ['优秀啊', '做得好', '干得好'] },
  // 纯粹的形容词夸赞：不含「你」，靠词本身表达正面评价。
  // 之前只有「你+形容词」的组合，导致「你好可爱」「天下第一可爱」这类
  // 完全没有「你」字的夸赞被漏判 —— 实测踩过。
  { cls: '夸赞', i: 0.85, words: ['可爱', '好可爱', '真可爱', '太可爱', '可爱死'] },
  { cls: '夸赞', i: 0.85, words: ['天下第一', '最棒', '第一可爱', '最可爱'] },
  // 「好看」在技术语境里多半指 UI 外观（「界面好看吗」），不算情绪，故不收。
  { cls: '夸赞', i: 0.8, words: ['好美', '真美', '漂亮', '帅气', '好帅'] },
  { cls: '夸赞', i: 0.8, words: ['聪明', '机灵', '懂事', '贴心', '温柔', '善良'] },
  // 「有意思」也常描述技术特性（「正则匹配有意思」），强度压低到弱信号。
  { cls: '夸赞', i: 0.55, words: ['有意思'] },
  { cls: '夸赞', i: 0.75, words: ['有趣', '好玩'] },
  // 吐槽
  { cls: '吐槽', i: 0.9, words: ['你怎么这么笨', '你真笨', '你太蠢了', '真蠢', '太傻了'] },
  { cls: '吐槽', i: 0.85, words: ['又错了', '还是错了', '又搞错', '又忘了', '又漏了', '你怎么又'] },
  { cls: '吐槽', i: 0.85, words: ['答非所问', '文不对题', '不知所云', '胡说八道', '瞎说'] },
  { cls: '吐槽', i: 0.85, words: ['我说了好几遍', '说了多少遍', '讲了多少次', '强调过很多次'] },
  { cls: '吐槽', i: 0.8, words: ['能不能认真', '能不能仔细', '认真点行不行', '仔细看看'] },
  { cls: '吐槽', i: 0.9, words: ['越改越糟', '更糟了', '帮倒忙', '越弄越乱'] },
  { cls: '吐槽', i: 0.95, words: ['我服了', '无语', '我醉了', '麻了', '受够了', '真是够了'] },
  { cls: '吐槽', i: 0.8, words: ['别重复了', '不要再说', '别又这样', '别犯同样的错'] },
  { cls: '吐槽', i: 0.8, words: ['太啰嗦', '很啰嗦', '太冗长', '废话太多', '太敷衍', '敷衍了事'] },
  { cls: '吐槽', i: 0.8, words: ['恼火', '抓狂', '气死了', '火大', '烦', '烦躁', '烦人'] },
  { cls: '吐槽', i: 0.8, words: ['失望透顶', '简直了', '无话可说', '看不起', '不靠谱'] },
  { cls: '吐槽', i: 0.7, words: ['这个方案不行', '这个回答不行', '这样不行', '不太行'] },
  // 友善
  { cls: '友善', i: 0.85, words: ['谢谢你', '谢谢您', '感谢你', '感谢您', '多谢', '谢啦', '谢谢啦'] },
  { cls: '友善', i: 0.8, words: ['辛苦了', '辛苦啦', '麻烦你了', '麻烦您了', '受累'] },
  { cls: '友善', i: 0.85, words: ['有你真好', '还好有你', '幸亏有你', '多亏了你', '幸好有你'] },
  { cls: '友善', i: 0.75, words: ['加油啊', '加油！', '你可以的', '相信你', '支持你', '看好你', '挺你'] },
  { cls: '友善', i: 0.8, words: ['注意休息', '别太累', '别累着', '早点休息', '早点睡', '保重身体', '记得吃饭', '多喝水'] },
  { cls: '友善', i: 0.75, words: ['我懂你', '理解你', '懂你的意思', '放心交给你', '交给你了', '难为你了'] },
  { cls: '友善', i: 0.7, words: ['感激', '感激不尽', '信赖', '投缘', '相处舒服'] },
  // 喜悦
  { cls: '喜悦', i: 0.8, words: ['太好了', '太棒了', '好开心', '很开心', '开心死了', '太爽了'] },
  { cls: '喜悦', i: 0.8, words: ['终于搞定', '搞定了', '终于好了', '跑通了', '成功了', '终于成了'] },
  { cls: '喜悦', i: 0.75, words: ['完美！', '完美了', '太完美了'] },
  { cls: '喜悦', i: 0.7, words: ['有趣', '好笑', '逗乐', '开怀', '笑死'] },
  // 低落
  { cls: '低落', i: 0.85, words: ['难过', '不开心', '失落', '沮丧', '郁闷', '心烦', '委屈'] },
  { cls: '低落', i: 0.85, words: ['压力好大', '压力很大', '有点崩溃', '快崩溃', '要崩溃'] },
  { cls: '低落', i: 0.8, words: ['累', '疲惫', '撑不住', '熬不住', '扛不住'] },
  { cls: '低落', i: 0.8, words: ['失望', '心灰', '提不起劲', '打不起精神', '没动力'] },
]

const LEXICON_EN = [
  { cls: '爱意', i: 0.9, words: ['love you', 'i love', 'miss you', 'hug you', 'my dear', 'darling', 'sweetheart'] },
  { cls: '夸赞', i: 0.85, words: ["you're great", 'you are great', 'nice job', 'impressive', 'you nailed it', 'spot on'] },
  { cls: '吐槽', i: 0.85, words: ["that's wrong", "you're wrong", 'useless', 'terrible', 'awful', 'stop repeating'] },
  { cls: '友善', i: 0.8, words: ['thank you', 'thanks', 'appreciate it', 'good job', 'well done', 'proud of you', 'kudos'] },
  { cls: '喜悦', i: 0.8, words: ['awesome', 'amazing', 'excellent', 'brilliant', 'so happy'] },
  { cls: '低落', i: 0.8, words: ['feeling down', 'exhausted', 'stressed out', 'frustrated', 'burned out', 'so tired'] },
]

const EMOJI = [
  { cls: '爱意', i: 0.9, re: /[❤💕💖💗💓💞💘🥰😘🤗😍]/u },
  { cls: '夸赞', i: 0.8, re: /[👏👌💯🔥]/u },
  { cls: '吐槽', i: 0.85, re: /[😤😠😡🙄👎💢]/u },
  { cls: '喜悦', i: 0.75, re: /[🎉✨😆🤩]/u },
  { cls: '低落', i: 0.8, re: /[😔😞😢😭]/u },
  { cls: '友善', i: 0.7, re: /[😊😄🙏👍🤝😌]/u },
]

const NEGATIONS = ['不', '没', '别', '无', '未', '不要', '不是', '不算', '不怎么', '毫无']

const NON_NEGATION_PHRASES = [
  '非常', '不错', '不好意思', '没关系', '没事', '不错过',
  '别有', '无线', '无数', '无论', '未来', '无比', '无妨',
  '特别', '除非', '非但',
]

const INTENSIFIERS = [
  { words: ['太', '超', '非常', '特别', '极其', '巨', '贼', 'so', 'very'], factor: 1.5 },
  { words: ['真', '好', '很', '相当', '挺'], factor: 1.2 },
]

const DIMINISHERS = [
  { words: ['有点', '稍微', '略微', '些许', '几分'], factor: 0.6 },
  { words: ['还算', '勉强', '凑合'], factor: 0.5 },
  // A13：「不太」是否定 + 弱化的合体（「我不太喜欢」≠「我非常喜欢」）。
  // 它不在 NON_NEGATION_PHRASES 里（negatedBefore 仍按「不」判否定），
  // 这里先于 INTENSIFIERS 命中，避免其中的「太」被当成加强词反向放大。
  { words: ['不太'], factor: 0.5 },
  // 2026-11-15 加：「部分」「一半」「局部」这类**完成度**限定。
  //
  // 实测漏判：「部分搞定了，剩下的明天做」被判成 strong 喜悦（0.8）。
  // 「部分」在命中词**前面**，而原来的 DIMINISHERS 只有「稍微/有点」这类
  // **程度**词，没有**完成度**词 —— 二者的区别：
  //   程度轻微（有点开心）→ 情绪本身弱
  //   完成度部分（部分搞定）→ 事情本身没完成，谈不上喜悦
  // 后者更该降权，所以因子更低（0.45）。
  { words: ['部分', '一半', '局部', '大半'], factor: 0.45 },
]

const ADVERSATIVES = ['但是', '不过', '可是', '然而']

const MENTION_MARKERS = ['文案', '字样', '这两个字', '三个字', '这句话', '这个词', '变量名', '函数名', '字符串', '注释里']

/**
 * 元讨论标记：句子在描述「某句话/某条规则」本身，而不是在表达情绪。
 *
 * 为什么需要它（2026-11-11 实际误判）：
 *   用户说「之前我给另一个项目的 AGENTS.md 写入了一条怪规则，
 *   就是每次对话结束要加一句：你可爱的大肥鱼一直都在」
 *   这句话里的「可爱」是**引用规则内容**，不是夸赞。
 *   但「可爱」词条强度 0.85 直接命中，整段技术讨论被记成
 *   「用户表达夸赞（可爱·高置信·0.85）」，原话还是被截断的半句。
 *
 * 之前的 MENTION_MARKERS 只覆盖「紧接着」的元指称（如 可爱"这个词」），
 * 覆盖不到这种「整句都在讲规则/约定」的场景。
 *
 * 策略：这些词出现在句子里（或邻近 ±20 字符内），说明整句在谈"说法/规则"，
 * 情绪词大概率只是被引用的内容，按在讨论处理，跳过判定。
 */
const META_DISCUSSION_MARKERS = [
  '规则', '约定', '每次对话', '每次回复', '要加一句', '加一句', '固定一句',
  '写入', '记下来', '这句话', '那句话', '句子', '措辞', '原话', '文案',
  'AGENTS.md', 'policy.md', 'README.md', 'STORAGE.md', '标记', '注释',
  '重写', '修改一下', '改成', '全局记忆', '共享',
]

const WEAK_CUES = [
  { cue: '算了', i: 0.4 },
  { cue: '随便吧', i: 0.4 },
  { cue: '随你', i: 0.35 },
  { cue: '行吧', i: 0.35 },
  { cue: '也行', i: 0.3 },
  { cue: '无所谓', i: 0.4 },
  { cue: '呵呵', i: 0.45 },
  { cue: '……', i: 0.3 },
  { cue: '...', i: 0.3 },
  { cue: '唉', i: 0.4 },
  { cue: '好吧', i: 0.3 },
  { cue: '你说呢', i: 0.4 },
  { cue: '你看着办', i: 0.45 },
]

/** 反讽标记词：出现在句子里时，「正面词」的可信度大幅下降。 */
const IRONY_MARKERS = [
  '可真', '倒是', '真好意思', '真会', '真行', '呵呵', '真棒呢', '厉害了呢',
  '好得很',
]

// A13：常规礼貌语（谢谢啊/谢了啊/真贴心/真周到/辛苦了呢/真是辛苦）
// 单独出现不能算反讽 —— 真诚道谢会被记成吐槽 0.8。
// 需要反讽时由「可真/倒是/呵呵/好得很」这类明确标记触发，
// 或由「负面语境 + 下方的非礼貌类正面字面词」共现触发。

/** 负面语境词：和正面词共现时，提示可能是在反讽。 */
const NEGATIVE_CONTEXT = [
  // 工作场景里的负面事件
  '加班', '重做', '返工', '白干', '白忙', '催', '投诉', '罚款', '背锅',
  '周六', '周日', '半夜', '凌晨',
  // 问题复现
  '又出', '又坏', '又错', '又给', '又来了', '又崩', '又挂', '又炸',
  '崩溃', '卡死', '报错', '失败', '挂了', '炸了', 'bug',
]

/**
 * 宽松的正面字面词表，**专供反讽判断**，不参与情绪分类。
 *
 * 为什么不复用情绪词典：反讽句里的正面词往往是裸词（「开心」「真棒」），
 * 而情绪词典收的是组合形式（「很开心」「你真棒」）—— 用词典会漏掉大部分反讽。
 * 这里宁可宽松，因为它的唯一用途是「检查字面和负面语境是否错位」。
 */
const POSITIVE_SURFACE = [
  '开心', '高兴', '棒', '好得', '厉害', '优秀', '完美', '满意', '舒坦',
  '会安排', '真行', '真好',
]

// A13：谢谢/感谢/辛苦/贴心/周到 不再作为反讽的「正面字面词」证据。
// 否则「报错修好了，谢谢」会因 负面语境「报错」+ 正面「谢谢」被误判反讽。

// R05（2026-12-29 复查收窄）：礼貌语拆成两类。
// 评价型（真贴心/真周到）：放在负面语境里几乎总是反讽，进 POLITE_SARCASM_WORDS 触发信号 3。
// 道谢/体恤型（谢谢啊/谢了啊/辛苦了呢/真是辛苦）：「周六辛苦了呢，早点休息」
// 这类真诚体恤会因负面语境词（周六/凌晨）被翻成反讽，不再进触发列表；
// 要判反讽必须另有 IRONY_MARKERS 的明确标记（如「可真谢谢啊，又崩了」）。
// POLITE_SINCERE_WORDS 只作说明与断言用（selfcheck-audit-a13），looksIronic 不引用它。
const POLITE_SARCASM_WORDS = [
  '真贴心', '真周到',
]

const POLITE_SINCERE_WORDS = [
  '谢谢啊', '谢了啊', '辛苦了呢', '真是辛苦',
]

/** R05：问题已解决的标记，出现时豁免礼貌语反讽判定（保住真诚道谢）。
 * 豁免带否定感知：marker 前紧邻否定词的该次出现不算已解决，见 looksIronic。 */
const RESOLUTION_MARKERS = [
  '修好了', '搞定', '解决了', '成功', '完成', '好了', '没问题', '已经好',
]

/**
 * 反讽检测（规则版，只覆盖字面特征明显的 case）。
 *
 * 依据 CUE-Bench 的「显式-隐式立场矩阵」思路：当**显式正面**和
 * **隐含负面**同时出现时，实际立场是 Sarcastic Negative（反讽）。
 *
 * ⚠️ 这里不依赖词典命中的「正面词」。
 * 实测教训：反讽句里的正面词常常是裸词（「开心」「真棒」），而词典里
 * 存的是组合形式（「很开心」「你真棒」），命中不了。若要求先有 positiveHits
 * 才判反讽，就会出现「明明有反讽标记却检测不到」的盲区。
 *
 * 规则能识别三种可观察信号，任一成立即判反讽：
 *   1. 句中出现反讽标记词（可真 / 倒是 / 呵呵 / 好得很）
 *   2. 句中出现负面语境词（周六 / 加班 / 又崩了）且同时有正面字面词
 *   3. 句中出现评价型礼貌语（真贴心 / 真周到）且同时有负面语境词、
 *      无否定感知的解决标记（R05，2026-12-29 收窄）
 *
 * 更深的反讽（客套、压抑、委婉否定）需要语义理解，规则做不到 ——
 * 那部分交给对话中的模型判断，不在这里硬猜。
 *
 * @returns {boolean} 疑似反讽
 */
function looksIronic(text) {
  // 信号 1：反讽标记词。这类词本身就带着「说的和想的不一样」的意味，
  // 单独出现即可判定，不需要再找正面词。
  if (IRONY_MARKERS.some((marker) => text.includes(marker))) return true

  // 信号 2：负面语境词 + 正面字面词共现。
  // 这里用一份宽松的正面字面词表，专门用于反讽判断 ——
  // 不复用情绪词典，避免受「组合词 vs 裸词」的影响。
  const hasNegativeContext = NEGATIVE_CONTEXT.some((word) => text.includes(word))
  if (!hasNegativeContext) return false
  if (POSITIVE_SURFACE.some((word) => text.includes(word))) return true

  // 信号 3（R05）：评价型礼貌语（真贴心/真周到）+ 负面语境 + 无解决标记 → 反讽。
  // 2026-12-29 收窄：道谢/体恤型礼貌语（谢谢啊/辛苦了呢…）不再进触发列表，
  // 真诚体恤不再因「周六/凌晨」这类负面语境词被翻成反讽（见 POLITE_SINCERE_WORDS 注释）。
  // 解决标记判据带否定感知：「需求还没完成」虽含「完成」但不豁免 ——
  // 同一 marker 可出现多次，只要有一次未被否定就算已解决。
  const hasResolved = (() => {
    // 否定词按长词优先排列（避免「没」抢在「没有/还没」之前命中）；
    // 只检查 marker 起始位置之前的 4 个字符 —— 「没问题」自带的「没」不算否定。
    const RESOLUTION_NEGATION_RE = /(?:还没|没有|尚未|并未|并不|不算|谈不上|没|未|不|别)$/
    for (const marker of RESOLUTION_MARKERS) {
      let at = text.indexOf(marker)
      while (at >= 0) {
        const before = text.slice(Math.max(0, at - 4), at)
        if (!RESOLUTION_NEGATION_RE.test(before)) return true
        at = text.indexOf(marker, at + marker.length)
      }
    }
    return false
  })()
  if (POLITE_SARCASM_WORDS.some((word) => text.includes(word)) &&
      hasNegativeContext &&
      !hasResolved) return true
  return false
}

/**
 * 清洗文本：剥离代码、URL，以及「被讨论的词」。
 *
 * 引号的处理是这里最微妙的地方。中文里双引号既用于强调真实表达
 * （我那句"谢谢你"没落盘），也用于引用一个被讨论的词
 * （把"我爱你"的文案改一下）。一律剥离会漏掉前者 ——
 * 实测就漏掉过一次真实致谢。
 *
 * 现在的规则：引号内容只有在**紧跟元指称标记**（文案/这个词/字样…）
 * 或本身很短（≤6 字）且是纯词语时才剥离；否则保留，按正常表达参与判定。
 *
 * C30：配对方式改为线性扫描 —— 每类引号一次只配「开引号 → 紧接着的闭引号」，
 * 不再用 `[^\n]{1,40}` 贪婪正则跨引号配对。旧实现里长引文（>40 字）自己
 * 配不上对时，它的收尾引号会被当成下一对的开头，把夹在中间的真实情绪词
 * （如长引文之后的「好开心」）连同短引号一起当「被讨论的词」删掉。
 * R18-C30 补：同形引号遇到**前导未闭合引号**时纯奇偶配对会整体错位，
 * 比较从第 1 / 第 2 个引号开始的可剥离配对数，只有后者严格更多才放弃
 * 前导引号，从第一个「能配对」的引号开始。
 * 2026-12-29 复查修正：该启发式只在引号总数为奇数（确实可能存在前导
 * 未闭合 + 后续完整配对）时启用；偶数引号时 score(1) 更高可能只是把
 * 两段正常长引文之间的短词误配成引号内容（如 `"长"好开心"长"`），
 * 必须保持从第 1 个引号开始的正常配对。
 * 配对后的改写规则与旧语义一致：只改写单行、1..40 字（按码点）的内容；
 * 长引文、含换行、空引号原样保留；未闭合的引号也原样保留。
 */
function stripNoise(text) {
  const fence = String.fromCharCode(96, 96, 96)
  const tick = String.fromCharCode(96)
  // 剥离判据（紧跟元指称标记，或很短且像术语）；配对对齐与改写共用同一口径。
  const isStrippable = (inner, after) => {
    const spanLength = [...inner].length
    if (spanLength < 1 || spanLength > 40 || inner.includes('\n')) return false
    const trimmed = inner.trim()
    return (
      MENTION_MARKERS.some((marker) => after.includes(marker)) ||
      (trimmed.length <= 6 && !/[\s，。！？、；：,.!?;:]/u.test(trimmed))
    )
  }
  let out = text
    .split(fence).filter((_, index) => index % 2 === 0).join(' ')
    .split(tick).filter((_, index) => index % 2 === 0).join(' ')
    .replace(/https?:\/\/\S+/giu, ' ')

  // 逐类引号处理：只在"明显是在讨论这个词"时才剥掉。
  const quotePairs = [
    ['"', '"'],
    ['「', '」'],
    ['《', '》'],
    ['\u201c', '\u201d'],
    ['\u2018', '\u2019'],
  ]
  for (const [open, close] of quotePairs) {
    // 先线性扫描出这一组配对。同形引号（"）默认按出现顺序两两成对；
    // 若句首有未闭合引号导致奇偶错位，改从第一个「能配对」的引号开始；
    // 异形引号用栈处理嵌套，只保留最外层配对，内层引号随外层内容原样保留。
    const pairs = []
    if (open === close) {
      const positions = []
      for (let i = 0; i < out.length; i += 1) {
        if (out[i] === open) positions.push(i)
      }
      const score = (start) => {
        let n = 0
        for (let i = start; i + 1 < positions.length; i += 2) {
          const inner = out.slice(positions[i] + open.length, positions[i + 1])
          const after = out.slice(positions[i + 1] + close.length, positions[i + 1] + close.length + 8)
          if (isStrippable(inner, after)) n += 1
        }
        return n
      }
      // 平局维持原有从左到右口径（尾部未闭合引号仍留在末尾）；
      // 只有「从第 2 个开始」严格更多，才判定首引号是前导未闭合引号。
      // R18-C30 复查：偶数引号时不存在「前导未闭合 + 后面完整配对」的
      // 唯一奇偶错位（score(1) 更高可能只是两段长引文夹短词），不偏移。
      const startAt =
        positions.length >= 3 && positions.length % 2 === 1 && score(1) > score(0) ? 1 : 0
      for (let i = startAt; i + 1 < positions.length; i += 2) {
        pairs.push([positions[i], positions[i + 1]])
      }
    } else {
      const stack = []
      for (let i = 0; i < out.length; i += 1) {
        if (out[i] === open) stack.push(i)
        else if (out[i] === close && stack.length > 0) {
          const openAt = stack.pop()
          if (stack.length === 0) pairs.push([openAt, i])
        }
      }
    }
    if (pairs.length === 0) continue

    let rebuilt = ''
    let cursor = 0
    for (const [openAt, closeAt] of pairs) {
      rebuilt += out.slice(cursor, openAt)
      const inner = out.slice(openAt + open.length, closeAt)
      const spanLength = [...inner].length
      // 与旧正则 `[^\n]{1,40}` 同口径：空引号 / 含换行 / 超 40 字都不改写
      if (spanLength >= 1 && spanLength <= 40 && !inner.includes('\n')) {
        const after = out.slice(closeAt + close.length, closeAt + close.length + 8)
        const trimmed = inner.trim()
        if (isStrippable(inner, after)) rebuilt += ' '
        // 否则保留内容参与判定
        else rebuilt += ` ${trimmed} `
      } else {
        rebuilt += out.slice(openAt, closeAt + close.length)
      }
      cursor = closeAt + close.length
    }
    rebuilt += out.slice(cursor)
    out = rebuilt
  }
  return out.trim()
}

function negatedBefore(text, pos, window = 3) {
  const slice = text.slice(Math.max(0, pos - window), pos)
  if (slice === '') return false
  let cleaned = slice
  for (const phrase of NON_NEGATION_PHRASES) cleaned = cleaned.split(phrase).join('')
  if (cleaned === '') return false
  return NEGATIONS.some((word) => cleaned.includes(word))
}

function modifierBefore(text, pos, window = 3) {
  const slice = text.slice(Math.max(0, pos - window), pos)
  for (const group of DIMINISHERS) {
    if (group.words.some((word) => slice.includes(word))) return group.factor
  }
  for (const group of INTENSIFIERS) {
    if (group.words.some((word) => slice.includes(word))) return group.factor
  }
  return 1
}

/**
 * 词条**后面**的限定词：`成功了一半`、`对了三分之一`、`开心了一点点`。
 *
 * 为什么单独一个函数、而不是并进 modifierBefore（2026-11-15 实修）：
 *   `modifierBefore` 只看命中词**前面** 3 个字符。而中文的削弱语
 *   大量出现在**后面** —— 「成功了一半」的「一半」、「开心一点」的「一点」。
 *   只看前面 = 这类句子永远按满强度记。
 *
 * 实测事故（情绪 #29）：
 *   用户原话「…能够影响你怎么看待这些代码，就已经**成功了一半**，如何看懂代码是另一回事。」
 *   词典词是「成功了」（喜悦 0.8）。而「成功了一半」里**含有**「成功了」这个子串
 *   （成 功 了 一 半），于是 indexOf 命中，按 0.8 记成「高置信喜悦」。
 *   但那是一句**方法论陈述**，「一半」明确表示未完成，不是喜悦表达。
 *
 * 为什么不能靠「换个更长的词」解决：
 *   「成功了一半」不是固定搭配，「对了一半」「猜对了一半」都会出现。
 *   要治的是**结构**：命中词后紧跟表示「部分/未完成」的限定成分 → 整体降权。
 *
 * 与 modifierBefore 的差异：
 *   - 只看紧跟其后的字（不跨标点），因为限定词必须直接修饰该词；
 *   - 因子更狠（0.45），因为「部分达成」离「情绪表达」比「程度轻微」更远；
 *   - **只降不升**：后面出现「很/太」之类的加强词不让它变强
 *     （「成功了很激动」里，加强的是后面的「激动」，不是「成功了」）。
 */
const POST_LIMITERS = [
  // 「一半」「三分之一」「几分之一」这类分数表达
  { re: /^(了)?(一|半|三|四|几)?(半|分|成|部|些)|^之[一二三]/u, factor: 0.45 },
  // 「一点」「一些」「一下」「有一定」
  { re: /^(了)?(一)?(点|些|下|部分|局部)/u, factor: 0.5 },
]

/**
 * 命中词后紧跟的限定成分带来的降权因子。
 * @returns {number} 没有限定词时返回 1（不影响原分数）
 */
function limiterAfter(text, end) {
  const tail = text.slice(end, end + 4)
  if (tail === '') return 1
  for (const group of POST_LIMITERS) {
    if (group.re.test(tail)) return group.factor
  }
  return 1
}

/**
 * 词条基础强度 × 程度修饰，并做上限钳制。
 *
 * ⚠️ 为什么需要钳制：弱信号词（基础强度 < STRONG_THRESHOLD）被程度副词放大后，
 * 可能越过强信号阈值，被当成确定的情绪记下来。
 *
 * 实测踩过：用户说「这是中文里一个很有意思的地方」——「有意思」基础强度 0.55
 * 本是弱信号，但前一个「很」字乘 1.2 得 0.66，刚过 0.62 阈值，
 * 于是被记成「用户表达夸赞（有意思·高置信·0.66）」。那只是描述一个话题有趣，
 * 不是对助手表达情绪 —— 属于误记。
 *
 * 规则：基础强度本身就是弱的（< STRONG_THRESHOLD），无论怎么修饰都封顶在
 * 强阈值之下，让它保持「弱信号」身份，进待判队列而不是直接落盘。
 * 反过来，基础强度够强的词（如「好可爱」1.0）正常放大，不受影响。
 */
function capScore(baseIntensity, modifier) {
  const scored = Math.min(1, baseIntensity * modifier)
  if (baseIntensity < STRONG_THRESHOLD) {
    // 留一点余量，确保严格低于强阈值，不会因浮点误差越界
    return Math.min(scored, STRONG_THRESHOLD - 0.01)
  }
  return scored
}

function splitByAdversative(text) {
  let cut = -1
  for (const word of ADVERSATIVES) {
    const at = text.indexOf(word)
    if (at > 0 && (cut === -1 || at < cut)) cut = at
  }
  if (cut === -1) return [{ text, weight: 1 }]
  return [
    { text: text.slice(0, cut), weight: 0.8 },
    { text: text.slice(cut), weight: 1.4 },
  ]
}

/**
 * 分析情绪。返回连续置信分而非离散标签。
 * @returns {{hits: Array<{cls: string, score: number, evidence: string}>,
 *   strong: boolean, weak: boolean, candidates: string[], weakCue: string[]}}
 */
function analyzeEmotion(raw) {
  const empty = { hits: [], strong: false, weak: false, candidates: [], weakCue: [], ironic: false }
  if (typeof raw !== 'string' || raw.trim() === '') return empty

  // 整体跳过：消息里在粘贴/引用记忆系统的自身产物。
  //
  // 2026-11-11 实测误判：用户把记忆里的几行贴出来讨论
  //   「目前有语句判断多次错误的 你看看：
  //    - [active] 2026-11-11 用户表达夸赞（可爱·高置信·0.85）：…」
  // 这整段是**引用历史记录**，但其中「可爱」命中词条强度 0.85，
  // 于是又生成了一条新的「用户表达夸赞（可爱·0.85）」，原话还是那行引用。
  // 结果是：讨论误判本身造成了新的误判，越滚越多。
  //
  // 特征很明确 —— 这类消息里带着记忆行格式（`- [active]` / `- [stale]`）
  // 或情绪行格式（`用户表达…（…高置信…）`）。整条消息都是引用时，
  // 里面的情绪词一律不参与判定。
  const looksLikeMemoryDump =
    /^\s*[-*]\s*\[(active|stale|superseded)\]/mu.test(raw) ||
    /用户表达[^\n]{0,20}（[^）]{0,40}置信/u.test(raw)
  if (looksLikeMemoryDump) return empty

  const text = stripNoise(raw)
  if (text === '') return empty

  // A13：转折权重必须在 capScore 之前并入 modifier。
  // 否则弱词基础强度 < 强阈值的封顶承诺会被 ×1.4 顶穿
  // （「不行，但是很有意思」曾被判成 strong 0.854）。
  const segments = splitByAdversative(text)
  const segmentCut = segments.length > 1 ? segments[0].text.length : text.length
  const weightAt = (pos) => (pos >= segmentCut ? segments[segments.length - 1].weight : 1)

  const best = new Map()
  const record = (cls, score, evidence) => {
    const previous = best.get(cls)
    if (previous === undefined || score > previous.score) best.set(cls, { cls, score, evidence })
  }

  for (const entry of LEXICON) {
    for (const word of entry.words) {
      // 2026-11-14：改成扫描**所有**出现位置（原来是 indexOf 一次）。
      // 理由见 NON_EMOTION_COMPOUNDS 的注释：第一处可能被「麻烦/积累」包住，
      // 而后面还可能有一次真实表达。
      for (const at of occurrencesOf(text, word)) {
        // 单字词被中性复合词包住时不算情绪（麻烦≠烦、积累≠累、无语义≠无语）
        if (inNonEmotionCompound(text, at, word)) continue
        const context = text.slice(Math.max(0, at - 6), at + word.length + 6)
        if (MENTION_MARKERS.some((marker) => context.includes(marker))) continue

        // 元讨论过滤：整句在讲"规则/约定/该怎么写"时，情绪词只是被引用的内容。
        // 取命中词前后 ±40 字符作窗口，覆盖「…要加一句：你可爱的大肥鱼…」这种
        // 情绪词在句末、元讨论特征在句首的情况。
        const wideContext = text.slice(Math.max(0, at - 40), Math.min(text.length, at + word.length + 40))
        if (META_DISCUSSION_MARKERS.some((marker) => wideContext.includes(marker))) continue

        // 引用特征：命中词紧跟着「的」且句末是标点，常见于「你可爱的大肥鱼」这类
        // 被当作固定说法/名字引用的片段。仅对「可爱」这类高误判词生效，
        // 不影响「你太可爱了」这种真实夸赞（后面跟的是「了」不是「的」）。
        if (/^可爱$/.test(word) && /^的/u.test(text.slice(at + word.length, at + word.length + 1))) {
          continue
        }

        const modifier = modifierBefore(text, at) * weightAt(at)
        // 后置限定词（「成功了一半」的「一半」）与前置程度副词相乘。
        // 必须在 capScore 之前乘进去：capScore 会用**基础强度**判断它算不算弱信号，
        // 若在它之后再乘，0.8×0.45=0.36 仍会被当成「基础强度 0.8 的强信号」。
        const limiter = limiterAfter(text, at + word.length)
        const isFixedNegative = NEGATIONS.some((neg) => word.startsWith(neg))
        if (isFixedNegative) {
          record(entry.cls, capScore(entry.i, modifier * limiter), word)
          continue
        }
        if (negatedBefore(text, at)) {
          record(entry.cls, Math.min(1, entry.i * modifier * limiter * 0.35), `不${word}`)
          continue
        }
        record(entry.cls, capScore(entry.i, modifier * limiter), word)
      }
    }
  }

  const lower = text.toLowerCase()
  for (const entry of LEXICON_EN) {
    for (const word of entry.words) {
      const at = lower.indexOf(word)
      if (at === -1) continue
      if (negatedBefore(lower, at, 6)) continue
      record(entry.cls, Math.min(1, entry.i * modifierBefore(lower, at, 6) * weightAt(at)), word)
    }
  }

  for (const entry of EMOJI) {
    const match = entry.re.exec(text)
    if (match !== null) record(entry.cls, Math.min(1, entry.i * weightAt(match.index)), match[0])
  }

  const hits = [...best.values()].sort((left, right) => right.score - left.score)
  const weakCueHits = WEAK_CUES.filter((entry) => text.includes(entry.cue)).map((entry) => entry.cue)

  // 反讽修正：先独立判断是否反讽，再把正面翻转成吐槽。
  //
  // 依据 CUE-Bench 的显式-隐式立场矩阵：显式正面 + 隐含负面 = 反讽。
  // 「你可真会安排，周六开会最让人开心了」这类句子，靠词面只会抓到「开心」，
  // 判成喜悦 —— 那是完全相反的意思。
  //
  // 注意：反讽判断独立于 hits，因为它要处理「正面词没被词典命中」的情况。
  const ironic = looksIronic(text)
  if (ironic) {
    // 清掉所有正面判定，换成一条吐槽
    for (const cls of ['喜悦', '夸赞', '友善', '爱意']) best.delete(cls)
    const existing = best.get('吐槽')
    const ironicScore = 0.8
    if (existing === undefined || existing.score < ironicScore) {
      best.set('吐槽', { cls: '吐槽', score: ironicScore, evidence: '反讽' })
    }
  }

  const finalHits = [...best.values()].sort((left, right) => right.score - left.score)

  if (finalHits.length === 0) {
    if (weakCueHits.length === 0) return { ...empty, ironic }
    const cueScore = Math.max(...WEAK_CUES.filter((e) => text.includes(e.cue)).map((e) => e.i))
    return { hits: [], strong: false, weak: cueScore >= WEAK_THRESHOLD, candidates: [], weakCue: weakCueHits, ironic }
  }

  const strong = finalHits.some((hit) => hit.score >= STRONG_THRESHOLD)
  const weakHits = finalHits.filter((hit) => hit.score >= WEAK_THRESHOLD)
  return {
    hits: finalHits,
    strong,
    weak: !strong && (weakHits.length > 0 || weakCueHits.length > 0),
    candidates: weakHits.map((hit) => hit.cls),
    weakCue: weakCueHits,
    ironic,
  }
}

// ---------------------------------------------------------------- 存储

/**
 * 记忆存储。
 *
 * root 可变：迁移根目录之后，内存里的 root、paths 以及所有派生路径立即切换，
 * 后续的注入读取与写入都指向新位置，不需要重启。
 *
 * 项目文件夹的归属规则：
 *   - state.projects[key].dir 缺省 → 视为「跟随根目录」，落在 <root>/<key>
 *   - 显式设置过 dir（用 moveProject 单独搬过）→ 那个绝对路径
 * 迁移根目录时，「跟随根目录」的项目自动落到新根下；单独搬过的不动。
 * 但用 relocateAll=true 可以强制全部收回新根（GUI 的「整体迁移」用这个）。
 */
export function createStore(config) {
  let root = config.root
  // resolveRoot 给出的选址理由，原样保存供 /state 与诊断使用。
  // 它不是运行时可变状态：迁移根目录（migrateRoot）不改变「当初怎么选中的」，
  // 所以这里用普通变量而非跟随 setRoot 更新。
  let rootReason = config.rootReason ?? null
  // R11：启动期快照的指针根，同样只供 /state 与诊断使用；
  // 不随 resolveRoot 回写指针或迁移改变，语义与 rootReason 一致。
  let pointerRoot = config.pointerRoot ?? null
  // R16：非法显式 root 被忽略的原因（只读快照，供 /state 暴露）。
  const rootIgnoredReason = config.rootIgnoredReason ?? null

  /**
   * 上一次 `ensureLayout` 的权限收窄结果（2026-12-04）。
   *
   * 为什么不混进 `ensureLayout` 的返回值：那个返回值有既有契约
   *（「已同步且无需动作 → null」），`selfcheck-policy-sync` 直接断言它。
   * 往里塞字段就是静默改契约 —— 本项目记过这个坑（2026-12-04 实测，
   * 改成 `{...null}` 当场把两个场景测试拖红）。
   *
   * 空数组 = 一切正常；有元素 = 哪些目标没收到位、为什么。
   * 只作诊断，**任何地方都不能据此失败**。
   */
  let lastPermsReport = []

  /**
   * 上一次 `ensureLayout` 中 `securePathPerms` 的「重试/回读成功」事件。
   *
   * 与 `lastPermsReport` 同一个模式：`createStore` 里不能直接 `diag()`，
   * 把日志回调收到的 `dir-perms-applied`（带 `recovered`）收集起来，
   * 由 `apply` 侧写 `dir-perms-recovered`。只记成功恢复，不刷正常成功。
   */
  let lastPermsRecovered = []

  /**
   * 上一次 `ensureLayout` 是否**用模板重建了缺失的 `policy.md`**（2026-12-14，待办 J2）。
   *
   * ## 为什么要有这个标记
   *
   * `ensureLayout` 里那句
   *
   *     if (!(await paths.policy 存在)) await atomicWrite(paths.policy, POLICY_TEMPLATE)
   *
   * 其实**已经会重建**。问题是**一行日志都没有**：删掉 `policy.md` 之后，
   * 日志里只剩每 5 分钟刷屏的 `heartbeat-parse-failed`（`readHeartbeat` 报 ENOENT），
   * 没有任何一句「你的规则文件没了、我已经放了模板回去」。
   * 重建了看不出来，没重建更看不出来 —— 这正是本项目最忌的「静默改用户数据」。
   *
   * ## 为什么用模块级/闭包标记，而不是在这里直接 `diag()`
   *
   * `diag` 定义在 `apply()` 的作用域里，`createStore` 拿不到（会 `ReferenceError`）。
   * 这与 `lastPermsReport`（2026-12-04）是**同一个模式**：store 只做纯数据操作，
   * 把「发生了什么」收集起来，由 `apply` 侧读走并决定怎么记日志。
   * ⚠️ 回归脚本 `selfcheck-pointer-corrupt.mjs` 会扫 `createStore` 函数体里的
   *    裸 `diag(` —— 加日志就往 `apply` 侧加，不要在这里加。
   *
   * ## 语义边界（很重要，别粉饰）
   *
   * `true` 表示「这次放回去的是 `POLICY_TEMPLATE` 模板」，
   * **不是**「用户原来那份恢复了」。用户手写的规则、收尾语**回不来** ——
   * `policy.md` 的内容不存在 `memory.db` 里，`policy.md.pre-sync` 只在
   * 「升级同步覆盖」时产生，删文件这条路不会留任何备份。
   * 所以消费端（`apply`）的日志措辞必须让人一眼看出「现在这份是模板，原来那份没了」。
   *
   * 空值语义：`false` = 这次没重建（文件在）；`undefined` = 还没跑过 `ensureLayout`。
   */
  let lastPolicyRebuild = undefined

  /**
   * 确保 `policy.md` 存在；缺失就按模板重建，并**记下这件事**。
   *
   * 抽成内部函数的理由（2026-12-14，J2）：重建要在**两个**地方发生 ——
   * `ensureLayout`（插件装载时/布局自愈）与 `agent/created`（跑着的会话里
   * 用户删了文件，下一次新会话自愈）。两处各写一遍就会分口径：
   * 一处置标记、一处不置，日志就又开始漏。
   *
   * ## ⚠️ 「首次安装」必须与「用户删了文件」分开（2026-12-14 自己踩到）
   *
   * 第一版只看「文件在不在」，于是**全新安装**也会置 `true`，`apply` 侧就会
   * 在用户第一次装插件时打一条「policy.md 不见了、原稿回不来」的 warn ——
   * 那是**噪音**，而且会让真正的事故混在正常路径里（本项目反复记的那条：
   * 会自己变红的告警等于没有告警）。
   *
   * 判据不是「文件在不在」，而是**「根目录是不是第一次被初始化」**：
   *   · `state.json` 不存在 → 这个根是全新的（`ensureLayout` 就是它的初始化点），
   *     此时建 `policy.md` 属于**开箱预建**，不是重建，`lastPolicyRebuild = false`；
   *   · `state.json` 在、`policy.md` 不在 → 只有「用户删了」这一种解释，
   *     才置 `true` 并让上层报警。
   * 这个判据复用了文件里已有的「全新安装」语义（`syncPolicyOnce` 的
   * `isFreshTemplate` 那段用的是同一个思路），不新造概念。
   *
   * @returns {Promise<boolean>} true = **这次真的把用户删掉的 policy.md 重建了**
   */
  async function ensurePolicyFile() {
    if (await exists(paths.policy)) {
      lastPolicyRebuild = false
      return false
    }
    // 判断是不是全新根：`state.json` 是 `ensureLayout` 同一趟里写的兄弟文件，
    // 它在 = 这个根早就初始化过 = 现在缺 policy.md 只可能是被删了。
    // ⚠️ 2026-12-15（J2×J3 叠加）：损坏的 `state.json` 会被 `readState()` 改名
    // 隔离成 `state.json.corrupt-<ts>`，此时 state 原文件已不存在 —— 若只看它
    // 在不在，会把「曾经初始化、state 刚被隔离」误判成全新根，模板重建就不留
    // `policy-recreated-from-template`。所以再看根目录里有没有隔离产物；
    // readdir 失败按「没有」处理（不抛，保持原降级行为）。
    const stateMissing = !(await exists(paths.state))
    let hasQuarantinedState = false
    if (stateMissing) {
      const corruptPrefix = `${basename(paths.state)}.corrupt-`
      const rootEntries = await readdir(root).catch(() => [])
      hasQuarantinedState = rootEntries.some((name) => String(name).startsWith(corruptPrefix))
    }
    const freshRoot = stateMissing && !hasQuarantinedState
    await atomicWrite(paths.policy, POLICY_TEMPLATE)
    lastPolicyRebuild = !freshRoot
    return lastPolicyRebuild
  }

  /** 所有依赖 root 的路径都从这一处派生，迁移后重新计算即可。 */
  const computePaths = () => ({
    policy: join(root, 'policy.md'),
    state: join(root, 'state.json'),
    // 增强功能配置（用户可编辑 JSON，走 parseJson 读取）
    enhancements: join(root, 'enhancements.json'),
    // 覆盖 policy.md 前备份到这里的旧文件（数据安全网，见 syncPolicyOnce 注释）
    policyBackup: join(root, 'policy.md.pre-sync'),
  })
  let paths = computePaths()

  /** 根目录切换：更新 root 与全部派生路径。 */
  function setRoot(nextRoot) {
    root = nextRoot
    paths = computePaths()
  }

  const defaultProjectDir = (key) => join(root, key)
  const projectDir = (key, state) => state?.projects?.[key]?.dir ?? defaultProjectDir(key)
  // 2026-11-13 移除 projectLogDir / logPath：
  // 它们是 .md 时代的产物（拼 <项目>/log/YYYY-MM.md），
  // 剥离后流水只存 logs 表，这两个函数已无任何调用方。

  let writeQueue = Promise.resolve()

  /**
   * 当前正在执行的 serialize 任务令牌（仅在 `task()` 执行期间非空）。
   * 配合下面的 `AsyncLocalStorage` 区分「真重入」与「锁忙时的合法并发」。
   */
  let currentOwner = null
  const serializeAls = new AsyncLocalStorage()

  /**
   * 所有 `state.json` 读-改-写的唯一队列（D13）。
   *
   * ⚠️ 2026-11-28 修（待办 J / A1）：**真重入会永久死锁，且完全静默。**
   *
   * 原实现是三行：
   *
   *     const run = writeQueue.then(() => task())
   *     writeQueue = run.then(() => undefined, () => undefined)
   *     return run
   *
   * 在锁内再调一次 `serialize` 会发生什么：
   *   内层把 `writeQueue` 指向「外层 run 完成之后」才 resolve 的 Promise，
   *   而外层要等内层返回才完成 —— **互相等对方**，两边永不 settle。
   *   2026-11-24 子代理实测：`3 秒后 innerRan=false outerSettled=false`，
   *   此后**所有排队写入一并停摆**，日志里一个字都没有。
   *
   * 为什么必须「直接 reject」而不是「排队等待」：
   *   等待就是等自己，那正是死锁本身。这里要的是**立刻失败并留痕**，
   *   而不是把调用方挂在那里 —— 挂住的表现是「写记忆没生效，但一切看着正常」，
   *   属于硬约束 15 那类「该写却没写」的数据丢失形态。
   *
   * ⚠️ 2026-12-24 修（P1-1）：**区分真重入与锁忙时的并发调用。**
   *   旧实现只用一个全局布尔 `inSerialize`，只要任务 1 还在 `await readState()`，
   *   另一个独立调用方（别的会话启动、另一个 HTTP 请求）进来也会被当成重入直接
   *   `SERIALIZE_REENTRY` 拒掉 —— `registerProject` 静默丢项目登记，`/scope/rename`
   *   曾因此漏同步 `state.json`。生产里 6 处 serialize 任务内部都没有嵌套调用，
   *   旧逻辑拒掉的全是合法并发。
   *   现在用 `AsyncLocalStorage` 携带当前任务的 token：只有 `getStore() === currentOwner`
   *   （同一执行链在任务内部再调）才判重入；其它异步上下文一律正常排队。
   *   `finally` 里复位 `currentOwner = null`，任务结束后遗留的定时器回调再调也正常排队。
   *
   * @param {() => Promise<any>} task
   */
  function serialize(task) {
    // 真重入：立刻拒绝，并把「谁撞的」交给调用方留痕（不污染 writeQueue）。
    if (currentOwner !== null && serializeAls.getStore() === currentOwner) {
      const err = new Error(
        'serialize() 不允许重入：同一任务内部再调会永久死锁。' +
          '请把嵌套的那段逻辑并入同一次读-改-写，或拆成两个独立任务。',
      )
      err.code = 'SERIALIZE_REENTRY'
      // 留痕：createStore 的作用域里没有 logger/diag（它们定义在 apply 内），
      // 所以走注入的回调；没注入就退化成「有 Error 但无日志」——
      // 至少调用方的 catch 能看见，不会像原来那样静默挂起。
      try {
        config.onSerializeReentry?.({ error: err })
      } catch {
        /* 留痕回调自己出错也不能影响主流程 */
      }
      return Promise.reject(err)
    }

    const token = Symbol('serialize-owner')
    const run = writeQueue.then(() =>
      serializeAls.run(token, async () => {
        currentOwner = token
        try {
          return await task()
        } finally {
          currentOwner = null
        }
      }),
    )
    writeQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * 建目录与初始文件。
   *
   * 只预建 `policy.md`（行为规则，不进数据库）。
   * 别的记忆全部存在 memory.db 里，由数据库层自己创建。
   *
   * ⚠️ 曾写「policy.md 仍然双模式都需要」。双模式（文件 / 数据库）已不存在，
   *    现在只有一种存储；policy.md 是唯一的例外，因为它不进数据库。
   *
   * 判据传参而不是自己读全局状态：createStore 在 apply 里比 dbStore 先创建，
   * 这里拿不到 dbStoreExists()，只能由调用方按当前模式告知。
   */
  /**
   * **一次性**把 policy.md 覆盖为当前模板（2026-11-16，用户明确授权）。
   *
   * ## 为什么允许这一次（硬约束 9 的唯一例外）
   *
   * 硬约束 9 说「policy.md 是用户数据，不要改」。2026-11-16 用户明确指示：
   * **「新安装的用户和老用户 本次更新直接覆盖 policy.md」** ——
   * 因为写入通道从「正文标记」换成 HTTP 接口，旧 policy.md 里写着完全相反的
   * 指令（「写记忆只能用回复正文里的 mem-log 标记」），那条会每轮注入、
   * 把模型拽回旧行为。只改模板对新装用户生效，老用户永远读不到。
   *
   * 所以这是**用户授权的一次性迁移**，不是「以后可以随便改」。
   *
   * ## 怎么保证「只一次」
   *
   * 用两个哨兵，任一命中就跳过：
   *   ① `state.policySyncVersion === POLICY_SYNC_VERSION` —— 已经同步过
   *   ② policy.md 里已含 `POLICY_SYNC_MARK` —— 文件本身已是最新
   *
   * 为什么需要 ②：用户可能删 state.json（或换机器复制了 policy.md 但没带 state）。
   * 只看 state 会「以为没同步过」→ 把用户又改过的文件覆盖掉。
   * 有 ② 才能保证「这个文件已经是新版」就绝不碰。
   *
   * ## v2（2026-11-17）：模板换成用户自己维护的那份完整规则
   *
   * 用户指示：**「把我们目前的记忆目录中的 policy.md 作为通用模板写入新用户预设，
   * 仅覆盖一次即可」**。所以 v2 的模板 = 用户 policy.md 的全文（233 行），
   * 不再是那份精简版。好处是新用户开箱就有一份完整、经实战打磨的规则。
   *
   * ⚠️ 两个常量必须同时改：只改 VERSION 不改 MARK 的话，哨兵②会用**旧标记**
   * 命中用户的旧文件 → 判定「已是最新」→ 覆盖永不发生（静默失效）。
   * ⚠️ 用户说过：**这个版本推送后会让把覆盖命令注释掉**。到那时改这里即可，
   * 不要顺手删掉备份与收尾语恢复逻辑 —— 它们仍是数据安全网。
   */
  const POLICY_SYNC_VERSION = 2
  const POLICY_SYNC_MARK = '<!-- policy-sync:2 -->'

  async function syncPolicyOnce(state) {
    if (state?.policySyncVersion === POLICY_SYNC_VERSION) return { skipped: 'state' }
    const current = await readIfExists(paths.policy)
    if (current !== undefined && current.includes(POLICY_SYNC_MARK)) {
      // 文件已是最新，只是 state 丢了 —— 补记 state，不再动文件
      return { skipped: 'marked' }
    }
    const beforeBytes = current === undefined ? 0 : Buffer.byteLength(current, 'utf8')

    // ★ 覆盖前先备份旧文件（数据安全网）。
    //
    // 为什么必须有这一步：覆盖是**不可逆**的，而旧 policy.md 里可能有用户
    // 手写过、但模板里没有的内容（典型是「每轮收尾语」）。2026-11-16 实测
    // 覆盖后收尾语与手写段落**全部丢失**，且当时根目录里没有任何备份可捞。
    //
    // 备份文件写为 `policy.md.pre-sync`，只在「确实要覆盖」时产生 ——
    // 已经同步过（哨兵命中）就绝不写，避免每次启动都留一份冗余备份。
    //
    // 但「全新安装」这一种情况要跳过备份：ensureLayout 刚预建了 POLICY_TEMPLATE，
    // 这个「旧文件」其实是模板本体（没有任何用户内容），备份它纯属冗余。
    // 判据：当前文件与模板逐字节相同 → 视为全新预建，不备份。
    const isFreshTemplate = current !== undefined && current.trim() === POLICY_TEMPLATE.trim()
    if (current !== undefined && !isFreshTemplate) {
      await atomicWrite(paths.policyBackup, current)
    }

    // 覆盖前从旧文件里提取「每轮收尾语」，覆盖后再写回 —— 因为收尾语
    // 是用户的私人偏好（硬约束 9 明说模板不能夹带本机个人偏好），模板里
    // 已经**没有**这行了，不写回的话用户升级后收尾语就永久消失。
    const oldHeartbeat = current === undefined ? '' : extractHeartbeat(current)

    // 标记放在**末尾**：不影响「给模型的规则」小节的解析（那一节从文件开头取）
    await atomicWrite(paths.policy, `${POLICY_TEMPLATE}\n${POLICY_SYNC_MARK}\n`)

    // 写回收尾语（若旧文件里有）。用与 writeHeartbeat 相同的归一化与超长校验，
    // 但**不调用 writeHeartbeat** —— 它在 apply() 闭包里，这里（createStore 闭包）
    // 拿不到它。所以把「提取 + 写回」做成自包含的一小段，见下方两个 helper。
    let heartbeatRestored = false
    if (oldHeartbeat !== '') {
      const normalized = normalizeHeartbeat(oldHeartbeat)
      if (normalized !== '') {
        const updated = await restoreHeartbeat(normalized)
        if (updated) heartbeatRestored = true
      }
    }

    // ⚠️ 这里不能调 diag/logger —— createStore 的作用域里没有它们
    // （它们定义在 apply 内部）。只把结果 return 出去，由调用方记录。
    return {
      written: true,
      from: beforeBytes,
      to: Buffer.byteLength(POLICY_TEMPLATE, 'utf8'),
      heartbeatRestored,
      backedUp: current !== undefined && !isFreshTemplate,
    }
  }

  /**
   * 从 policy.md 文本里提取「每轮收尾语」，返回纯句子（不含执行说明）。
   *
   * ⚠️ 2026-11-19：**改为调用模块级的 `parseHeartbeatFromPolicy`**。
   * 原来这里是第 1/4 份自包含实现（原因见下），四份副本各写一套正则，
   * 我改注入句式时四份同时失配、全部静默返回空串。
   * 「自包含」在当时是必要的（syncPolicyOnce 在 createStore 闭包内，
   * 拿不到 apply() 里的 readHeartbeat），但**不必连解析逻辑一起复制** ——
   * 模块级函数本来就两个闭包都看得见。
   */
  function extractHeartbeat(text) {
    try {
      return parseHeartbeatFromPolicy(text).value
    } catch {
      return ''
    }
  }

  /** 与 writeHeartbeat 相同的归一化：换行/连续空白压成一个空格。 */
  function normalizeHeartbeat(text) {
    return String(text ?? '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .join(' ')
      .trim()
  }

  /**
   * 把归一化后的收尾语写回刚覆盖过的 policy.md。
   *
   * 复用与 writeHeartbeat 相同的插入规则：已有那一行就替换，没有就在
   * 「给模型的规则」小节后补一行。返回是否真的写入（false = 没写入）。
   */
  async function restoreHeartbeat(text) {
    const current = await readIfExists(paths.policy)
    if (current === undefined) return false
    // ⚠️ 2026-11-19：改用共享锚点（原来是 4 份副本中的第 3 份）。
    // 读写必须同一套定位 —— 否则会出现「读得出来、写不回去」。
    const hasLine = hasHeartbeatLine(current)
    // ⚠️ 与 writeHeartbeat 保持完全一致：只跟踪「缩进续行」，不碰空行和标题。
    // 中间经过两次修正（吞标题 → 留孤儿续行），最终形态见 writeHeartbeat 的注释。
    const blockRe = pickHeartbeatBlockRe(current)
    const sentence = /[。！？!?…．.]$/.test(text) ? text : `${text}。`
    const newLine = buildHeartbeatLine(sentence)
    let updated
    if (hasLine) {
      // ⚠️ 2026-11-17 修：**必须用函数形式做 replacement**。
      //
      // 原写法 `current.replace(blockRe, `${newLine}\n`)` 把 newLine 当**替换字符串**，
      // 于是用户输入的 `$&`、`` $` ``、`$'` 会被 String.replace 当成特殊模式展开：
      //   `$&`  = 整个匹配到的原文（那一行本身）
      //   `` $` `` = 匹配位置**之前**的全部内容（会把 policy.md 前缀整段插进这一行）
      //   `$'` = 匹配位置之后的内容
      // 2026-11-17 实测：用户把收尾语写成「模板 $` 开头」，
      // 结果那一行变成「- 每轮回复的结尾，加固定一句：模板 # 给模型的规则」——
      // 整份 policy.md 的结构被破坏，且 80 字节上限拦不住（这些只有 2 个字符）。
      //
      // 函数形式的返回值**不做 $ 展开**，这是唯一正确的写法。
      updated = current.replace(blockRe, () => `${newLine}\n`)
    } else {
      // ⚠️ 2026-11-20：**不许插到「给模型的规则」标题下第一行。**
      //
      // ## 原来的写法（已废弃）
      //
      //     const anchor = /^(#{1,2}\s*.*给模型的规则[^\n]*\n)/m
      //     updated = current.replace(anchor, (_m, heading) => `${heading}\n${newLine}\n`)
      //
      // 它插在标题正下方 = 第 2 行。于是「删掉收尾语 → 再填一遍」不幂等：
      //
      //   初始（用户实例）          删除后              重新填入后
      //   1 ## 给模型的规则         1 ## 给模型的规则    1 ## 给模型的规则
      //   2 - 必须执行 log.ps1      2 - 必须执行         2 - 收尾语   ← 挤进来了
      //   3 - 收尾语                3 （空）            3 - 必须执行 ← 被挤到第 3 行
      //
      // 用户 2026-11-20 实报：「手动删除收尾语再重新填进去，
      // 『每轮必须无条件执行』就会变成第三行」。
      //
      // ## 硬性格式（用户 2026-11-20 定）
      //
      //   **第 1 行固定 `## 给模型的规则`，第 2 行固定「每轮必须无条件执行」那条。**
      //   无论发生什么（初始化覆盖、删收尾语重建、GUI 反复改），这两行都不许动。
      //
      // 所以这里改成：**插在该段最后一条 `- ` 规则的后面**，
      // 让第 2 行那条永远留在原地。找不到任何规则行时才退回标题下。
      const seg = locateRulesSection(current)
      if (seg) {
        const before = current.slice(0, seg.insertAt)
        const after = current.slice(seg.insertAt)
        // ⚠️ 用**文件自己的换行符**（`seg.eol`），不要硬写 `\n`。
        //    本机 policy.md 是 CRLF；混进孤立 LF 会让文件变成混合换行，
        //    后续按 `\r?\n` 切行的代码仍然能读，但 diff/编辑器会显示异常。
        //    B09：末尾无尾随换行时先补 `seg.leadingEol`，否则新行粘到最后一条规则上。
        updated = `${before}${seg.leadingEol}${newLine}${seg.eol}${after}`
      } else {
        // 连「给模型的规则」标题都找不到 —— 退回文件末尾（不动任何已有行）
        updated = `${current.trimEnd()}\n\n${newLine}\n`
      }
    }
    await atomicWrite(paths.policy, updated)
    return true
  }

  /**
   * 记忆根目录就绪：建目录 + 预建 policy.md + **一次性同步 policy.md**。
   *
   * 返回值里的 `policySync` 供 apply 记日志 —— createStore 拿不到 logger，
   * 由调用方决定怎么打。这是既有的分层约定（store 只做纯数据操作）。
   */
  async function ensureLayout() {
    // ⚠️ 2026-11-28 修（待办 H）：**建目录/建文件的 IO 留在锁外，只有
    // 「读 state → 改 → 写回」这一段进锁。**
    //
    // 为什么不能整段包进锁：`mkdir` 与写 `policy.md` 可能是慢 IO
    //（网络盘、杀软扫描），把它们塞进全局唯一的写队列会让**所有**
    // state 写入排在后面 —— 等于给正常流量加了一个无关的长锁。
    // 判据：锁保护的是**共享可变状态**，不是「这个函数」。
    await mkdir(root, { recursive: true })

    // ★ 2026-12-04 新增：收窄记忆目录权限（安全加固，见 dir-perms.mjs 头注）。
    //
    // ## 为什么放在这里
    //
    // `ensureLayout` 是「记忆目录第一次可用」的唯一必经点：新建时它建目录，
    // **老用户升级后首次启动也会走到这里**。所以放在这里能同时覆盖
    // 新装与升级两种情形 —— 只在「新建目录」时做的话，老用户永远是默认权限。
    //
    // ## 为什么整段包在 try 里、且只记日志不抛
    //
    // 这是**加固**，不是启动前提。权限改不动（无权限、盘不支持 ACL、
    // icacls 不存在）时，插件照常工作，只是没加固。
    // 判据抄自 `dsh-shiori` 的 `degradeOnMkdirFailure: true`：
    // mkdir 失败不让 apply 失败。反过来做，等于用一个安全增强换了
    // 「插件起不来」这个更大的可用性事故。
    //
    // ⚠️ 不要把它挪到 `mkdir` 之前 —— 目录还不存在时 icacls 会报找不到路径。
    // ⚠️ 这里**不能调 diag/logger** —— 它们定义在 apply 闭包里，createStore
    //    拿不到（会 ReferenceError）。把结果收集起来返回，由调用方记日志。
    //    这条规矩有回归脚本守着：`selfcheck-pointer-corrupt.mjs` 会扫
    //    createStore 函数体里的裸 `diag(`。
    const permsReport = []
    const permsRecovered = []
    const permsLog = (target) => (stage, detail) => {
      if (stage === 'dir-perms-applied' && detail?.recovered) {
        permsRecovered.push({ target, stage, detail: { ...detail } })
      }
    }
    try {
      const perms = await securePathPerms(root, { log: permsLog('root') })
      if (perms.status !== 'applied' && perms.status !== 'already') {
        permsReport.push({ target: 'root', status: perms.status, reason: perms.reason ?? null, detail: perms.detail ?? null })
      }
      // ★ 数据库文件单独收一次。
      //   为什么目录收了还要收文件：目录收窄挡的是「新建文件时的继承」，
      //   而 `memory.db` / `-wal` / `-shm` 是**早先已经建好的**，它们身上
      //   已经带着旧的继承 ACE（2026-12-04 实测：目录收完后 memory.db 仍是
      //   `inherit=True`）。不补这一刀，老库就还是个可读文件。
      //   只在文件存在时才收 —— 首次启动时库还没建。
      const dbFiles = ['memory.db', 'memory.db-wal', 'memory.db-shm']
        .map((n) => join(root, n))
        .filter((p) => {
          try {
            return statSync(p).isFile()
          } catch {
            return false
          }
        })
      for (const f of dbFiles) {
        try {
          const r = await securePathPerms(f, { log: permsLog(f) })
          if (r.status !== 'applied' && r.status !== 'already') {
            permsReport.push({ target: f, status: r.status, reason: r.reason ?? null, detail: r.detail ?? null })
          }
        } catch (error) {
          permsReport.push({ target: f, status: 'degraded', reason: String(error?.message ?? error), detail: null })
        }
      }
    } catch (error) {
      // 兜底：securePathPerms 自己已经全吞了，这里是最后一道
      permsReport.push({ target: 'root', status: 'crashed', reason: String(error?.message ?? error), detail: null })
    }

    // 唯一需要预建的文件：policy.md（行为规则，不进数据库）
    //
    // ★ 2026-12-14（J2）：判据抽进 `ensurePolicyFile()` —— 它同时置位
    //   `lastPolicyRebuild`，好让 `apply` 侧记一条「重建了 + 重建的是模板」。
    //   原来这行是裸的一句，重建**零日志**：用户删了 policy.md，日志里只剩
    //   刷屏的 `heartbeat-parse-failed`，看不出规则文件已经不在了。
    //   ⚠️ `selfcheck-full.mjs` 断言仍要求本文件里出现
    //   `atomicWrite(paths.policy, POLICY_TEMPLATE)` —— 那行现在在
    //   `ensurePolicyFile()` 里（同一文件），断言照旧成立。
    await ensurePolicyFile()

    // ⚠️ 原来这段是裸的读-改-写，且**调用点没 await**（见 L4045 附近）：
    // 启动窗口内若有会话触发 `registerProject` 抢在「读」与「写」之间写入，
    // `{ ...st }` 的**过期快照会把它抹掉** —— 正是 D13「记忆还在但项目不见了」。
    //
    // 修法两件事，缺一不可：
    //   ① 读-改-写进 `serialize`（同一把队列，不是新造一把）；
    //   ② **在锁内重新读一次**，不要用函数顶部读到的旧快照。
    //      （本函数原来就是 `const st = await readState()` 之后 `{ ...st }`
    //       写回 —— 那份 st 从读出来到写回去之间随时可能过期。）
    //
    // ⚠️ 2026-11-16 的一次性覆盖语义不变：仍然只做一次，
    //    仍由 state.policySyncVersion / 文件内标记双重把关。
    let policySync = null
    try {
      // 前半段（判要不要同步、要不要备份文件）在锁外做 —— 它只读文件、不碰 state。
      // 真正需要锁的是「读 state → 决定 version → 写 state」这一小段。
      const probe = await serialize(async () => {
        const st = await readState()
        const r = await syncPolicyOnce(st)
        if (r.written) {
          await writeState({ ...st, policySyncVersion: POLICY_SYNC_VERSION })
          return { ok: r }
        }
        if (r.skipped === 'marked') {
          await writeState({ ...st, policySyncVersion: POLICY_SYNC_VERSION })
          return { ok: null }
        }
        return { ok: null }
      })
      policySync = probe.ok
    } catch (e) {
      // 同步失败不应阻断插件启动：policy.md 只是行为规则，旧版仍可用
      //
      // ⚠️ 这个 catch 也会接住 `serialize` 的**重入拒绝**（SERIALIZE_REENTRY）。
      //    那种情况下不是「policy 同步失败」，而是「有人在锁内又调了 ensureLayout」
      //    —— 必须区分，否则又是一次静默误导。下面单独标出来。
      if (e?.code === 'SERIALIZE_REENTRY') {
        policySync = { error: 'serialize 重入被拒', code: e.code }
      } else {
        policySync = { error: String(e?.message ?? e) }
      }
    }
    // 返回值：`policySync` 的**语义必须原样保留** —— 调用方与回归脚本都依赖
    // 「已同步且无需动作时为 null」这个判据（`selfcheck-policy-sync` 场景 2/3
    // 直接断言它返回 null）。所以不能在 null 的情况下改成 `{}`：
    // 那会让「无需动作」变成「有返回但没字段」，静默改变契约。
    // 权限结果放模块级 `lastPermsReport`，由 apply 读走 —— 不混进这个返回值。
    lastPermsReport = permsReport
    lastPermsRecovered = permsRecovered
    return policySync
  }

  async function readState() {
    // 2026-11-18：`ambiguous` 字段已随待判队列一并删除（见 enqueueAmbiguous 删除处）。
    //
    // ⚠️ 老用户的 state.json 里**仍然有这个键**。这里**刻意不读它**，
    // 但也不报错 —— 多出来的键被忽略即可。下一次 writeState 会把它自然抹掉。
    // 千万不要为了「清理」而写一段迁移去删键：那会在启动路径上做
    // 读-改-写，一旦中途失败整个插件起不来，而代价只是省下几十字节。
    const fallback = { version: 2, lastConsolidate: null, projects: {} }
    const text = await readIfExists(paths.state)
    if (text === undefined) return fallback

    // ⚠️ 2026-11-28 修（待办 G）：**「文件不存在」与「文件坏了」必须分开。**
    //
    // 原实现三种失败都 `return fallback`，不记日志也不标记坏文件。后果：
    //   下游 `registerProject` 拿这份空 state 改 `projects` 再 `writeState`
    //   → **坏文件被一份 `projects: {}` 覆盖掉** → 原项目映射和
    //   `policySyncVersion` 全丢。用户看不到任何错误。
    //
    // ## 为什么**不**改成「返回 null 让调用方跳过写回」
    //
    // 待办原提议是「解析失败返回 null，所有写回点读到 null 时跳过」。
    // 实测否决：`readState()` 有 **10 个调用点**，其中多处直接写
    //   `state.projects[...]` / `state.lastConsolidate = …`
    // 返回 null 会当场抛出 TypeError，波及面远大于收益 —— 等于用一个
    // 启动期崩溃换一个罕见场景下的保护。
    //
    // ## 采取的做法：**留底 + 留痕，契约不变**
    //
    //   ① 解析失败时把坏文件**改名留底**（`state.json.corrupt-<ts>`），
    //      这样原内容还在，用户/我们都能事后捞回来；
    //   ② 打一条 diag，**明确指出发生过什么**；
    //   ③ 仍然返回 fallback —— 但此时磁盘上已经没有 `state.json` 了
    //      （已被改名），所以哪怕下游立刻 writeState，覆盖的也只是
    //      **我们自己刚留底之后的新文件**，原内容完好。
    //
    // 判据（硬约束 15）：这是「该保留的信息真的会丢」的形态 ——
    // 区别只在于它**不报错**，日志干净、界面正常，只是项目映射没了。
    let corruptReason = null
    let parsed = null
    try {
      parsed = parseJson(text)
      if (!parsed || typeof parsed !== 'object') corruptReason = 'not-an-object'
    } catch (error) {
      corruptReason = `parse-failed: ${error?.message ?? error}`
    }

    if (corruptReason !== null) {
      // 留底：改名而不是删除（用户的真实数据，宁可留着脏文件也不丢）
      const backup = `${paths.state}.corrupt-${Date.now()}`
      try {
        await rename(paths.state, backup)
        pointerLog('state-CORRUPT-quarantined', {
          reason: corruptReason,
          bytes: Buffer.byteLength(text, 'utf8'),
          movedTo: backup,
        })
      } catch (error) {
        // 连改名都失败（文件被占用等）：**尤其不能继续往下走**，
        // 因为那意味着下游写回会直接覆盖坏文件。这里宁可抛，
        // 让上层看到明确的失败，也不要静默丢数据。
        pointerLog('state-CORRUPT-quarantine-FAILED', {
          reason: corruptReason,
          message: String(error?.message ?? error),
        })
        throw new Error(
          `state.json 内容损坏（${corruptReason}），且无法改名留底（${error?.code ?? error?.message ?? error}）。` +
            `为避免覆盖原始数据已中止读取。请关闭占用该文件的程序后重试。`,
        )
      }
      return fallback
    }

    return {
      version: 2,
      lastConsolidate: parsed.lastConsolidate ?? null,
      projects: parsed.projects && typeof parsed.projects === 'object' ? parsed.projects : {},
      // ⚠️ 2026-11-16：policy.md 一次性同步的版本号（见 syncPolicyOnce）。
      // **必须在这里透传**，否则每次 readState 都把它丢掉 →
      // 每次启动都以为「没同步过」→ **每次启动都覆盖 policy.md**，
      // 那就正好违反了用户「仅此一次」的要求。
      policySyncVersion: Number.isInteger(parsed.policySyncVersion)
        ? parsed.policySyncVersion
        : null,
    }
  }

  async function writeState(state) {
    await atomicWrite(paths.state, `${JSON.stringify(state, null, 2)}\n`)
  }

  /**
   * cwd → 项目标识。
   *
   * ## 两个名字，别混
   *
   * - **键（key）**：`state.projects` 的键，来自 cwd 的 basename —— 即**目录名**
   * - **scope**：数据库里 `rules` / `logs` / `archive` 的分类名 —— 即**记忆名**
   *
   * 平时两者相同，所以大多数时候看不出区别。但用户在工作区改名功能里
   * 只改「记忆名」而不动磁盘目录时，两者会分叉 —— 这时必须靠
   * `state.projects[key].scope` 记住映射，否则下次开会话会按目录名
   * 建一个**新的空 scope**，而数据全在旧名字下永远见不到。
   * （2026-11-15 审出，这是改名需求最容易漏的一层。）
   *
   * `scope` 字段缺省 = 跟随 key，所以老数据不需要迁移。
   */
  function resolveProjectKey(cwd, state) {
    const name = projectNameOf(cwd)
    if (name === undefined) return undefined
    const base = slugify(name)
    if (base === '') return undefined
    const claimed = state?.projects?.[base]
    // A07：state.json 是用户可编辑的，`claimed.cwd` 可能是 null / 数字 / 对象。
    // 裸 `resolve(claimed.cwd)` 会抛 TypeError，把归档与注入一起带塌。
    // 非字符串/空值一律视为「没有冲突登记」，按 base 解析（语义与缺 cwd 一致）。
    const claimedCwd = typeof claimed?.cwd === 'string' && claimed.cwd.trim() !== '' ? claimed.cwd : null
    const key =
      claimedCwd !== null && resolve(claimedCwd) !== resolve(cwd)
        ? `${base}-${shortHash(cwd)}`
        : base
    const entry = state?.projects?.[key]
    // 记录项目时用的是目录名，记忆挂在 scope 名下；两者不同名时以 scope 为准。
    // ⚠️ 目录名恰好 `__global__` 时，scope 要避开保留值（锁成 __GLOBAL__），
    //    否则它的规则/流水会和全局规则混在同一个 scope 里，且无法单独管理。
    const rawScope = typeof entry?.scope === 'string' && entry.scope !== '' ? entry.scope : key
    const scope = avoidReservedScope(rawScope)
    // `dir` 同样可能坏成非字符串，join(root, dir) 会抛；坏值退回默认目录。
    const dir = typeof entry?.dir === 'string' ? entry.dir : defaultProjectDir(key)
    return { key, name, scope, dir }
  }

  async function registerProject(cwd) {
    // ⚠️ 2026-11-17：包进 serialize()。
    //
    // 这里是典型的**读-改-写**：readState() → 改 state.projects → writeState()。
    // 两个会话同时进入时（各自调用这个函数），会读到同一份 state，
    // 各自加一个项目、各自写回 —— 后写的那个把先写的项目**覆盖掉**。
    // 症状不是「记忆丢了」，而是「记忆还在，但项目不见了」，
    // 正是 DECISIONS D13 记的那个坑（「并发 12 条丢到只剩 1 条」）。
    //
    // 之前 serialize() 只用在 enqueueAmbiguous / clearAmbiguous 两处，
    // 这个函数漏了。它比那两个更常被调用（每个新项目第一次说话就会进）。
    return await serialize(async () => {
      const state = await readState()
      const resolved = resolveProjectKey(cwd, state)
      if (resolved === undefined) return undefined
      if (state.projects[resolved.key] === undefined) {
        const entry = {
          name: resolved.name,
          dir: resolved.dir,
          cwd: resolve(cwd),
          createdAt: new Date().toISOString(),
        }
        // 记忆名与目录名不同名时必须落盘（含目录名 __global__ → scope __GLOBAL__），
        // 否则下次会话又按目录名算回保留值、数据找不到。
        if (resolved.scope !== resolved.key) entry.scope = resolved.scope
        state.projects[resolved.key] = entry
        await writeState(state)
      }
      return resolved
    })
  }



  

  /**
   * 提取可注入的结论行。
   *
   * ⚠️ 必须支持多行续行。
   *
   * Markdown 里写长结论时，作者自然会折行：
   *   - [active] 这是一条比较长的结论，第一段
   *     第二段内容（用两个空格缩进续行）
   *
   * 早先的实现只认以 `- ` 开头的行，缩进的续行被**整行丢弃**——
   * 表现为注入上下文里每条结论都只剩半句话。这个 bug 极隐蔽：
   * 文件本身完全正常，编辑器里看着也没问题，只有注入结果缺一半。
   * 另一个项目踩到过，反馈「第 25、27、31… 行都被截断了」。
   *
   * 现在把缩进的行接到上一条结论后面（用空格连接），
   * 并继续应用 `[active]` / `[stale]` / `[superseded]` 的过滤规则。
   *
   * ## ⚠️ 文件字节 ≠ 注入字节（2026-11-12 的教训，值得一直记着）
   *
   * 本函数会过滤掉 `[stale]` / `[superseded]` 行，所以
   * **文件 4823 字节的项目，实际注入可能只有 3665 字节**。
   * 判断「会不会被截断」只能看过滤后的字节数，不能看文件大小 ——
   * 按文件大小算会得出「已经超预算了」的假警报。
   *
   * 当某一段被写到预算之上时，注入会被截断，而**写入者看不到水位**，
   * 于是会一直往上加，直到新条目永远看不见。
   * （曾有个 measureInjection() 专门量这个水位，2026-11-15 确认已无调用点并删除；
   *   现在由 renderFromDb 里各段的 `truncated` 返回值直接在注入文案里提示模型。）
   */
  function activeLines(markdown) {
    if (markdown === undefined) return []

    // 先把物理行聚合成逻辑条目：以 `- ` 开头的是新条目的起点，
    // 其它非空行（通常是缩进的续行）并入当前条目。
    const items = []
    let current = null
    for (const raw of markdown.split('\n')) {
      const line = raw.trimEnd()
      if (line.trim() === '') {
        // 空行结束当前条目，避免把后文并入
        if (current !== null) {
          items.push(current)
          current = null
        }
        continue
      }
      if (line.startsWith('- ')) {
        if (current !== null) items.push(current)
        current = line
        continue
      }
      // 章节标题（# / ## / ###）不是续行，它是新段落的开始 ——
      // 遇到标题就结束当前条目，否则「## 另一个标题」会被拼进上一条结论。
      if (/^#{1,6}\s/.test(line)) {
        if (current !== null) {
          items.push(current)
          current = null
        }
        continue
      }
      // 续行：接到当前条目。没有当前条目就忽略（比如段落正文）
      if (current !== null) current = `${current} ${line.trim()}`
    }
    if (current !== null) items.push(current)

    const lines = []
    for (const item of items) {
      const line = item.trimEnd()
      if (/^- \[superseded\b/i.test(line)) continue
      if (/^- \[stale\b/i.test(line)) continue
      if (/^-\s*[（(].*[）)]\s*$/u.test(line)) continue
      if (line.startsWith('- [active]')) {
        lines.push(`- ${line.slice('- [active]'.length).trim()}`)
      } else if (line.startsWith('- ')) {
        lines.push(line)
      }
    }
    return lines
  }

  /**
   * policy.md 的「给模型的规则」小节，供全局注入。
   *
   * policy.md 有两类内容：
   *   - 「给模型的规则」：要求模型每轮遵守的行为约定（如收尾语）—— 注入
   *   - 其余（插件行为说明、存储位置等）：给人看的文档，模型控制不了 —— 不注入
   *
   * 区分方式：只取小节标题里含「给模型的规则」字样的段落下的 active 行。
   * 这类约定是用户手工维护的，所以不与 rules 表共用预算，单独给 policyBytes。
   */
  function policyTextSync(maxBytes) {
    const raw = readCached(paths.policy)
    if (raw === undefined) return { text: '', truncated: false }

    // 找到目标小节：从「给模型的规则」标题行起，到下一个同级标题止
    const lines = raw.split('\n')
    let start = -1
    for (let i = 0; i < lines.length; i++) {
      if (/^#{1,2}\s*.*给模型的规则/.test(lines[i])) {
        start = i + 1
        break
      }
    }
    if (start === -1) return { text: '', truncated: false }

    const collected = []
    for (let i = start; i < lines.length; i++) {
      const line = lines[i]
      // 遇到下一个二级标题，小节结束
      if (/^#{1,2}\s/.test(line)) break
      collected.push(line)
    }

    const active = activeLines(collected.join('\n'))
    if (active.length === 0) return { text: '', truncated: false }
    return truncateBytes(active.join('\n'), maxBytes)
  }

  /**
   * 把 policy.md「给模型的规则」里的固定文本从待分析文本中剥掉。
   *
   * 为什么需要它（2026-11-11 的连锁误判）：
   *   用户给某个项目定了一条收尾语规则：
   *     「你可爱的大肥鱼一直都在，等待下一轮任务。」
   *   这条规则现在通过 policy.md 注入所有项目。于是用户**引用或讨论它**时，
   *   消息里就带着「可爱」两个字 —— 情绪词典命中 0.85，整段技术讨论
   *   被记成「用户表达夸赞（可爱·高置信·0.85）」，原话还是被截断的半句。
   *
   *   更糟的是它会自我复制：误判产生的条目被用户贴出来讨论，
   *   贴出来的内容又含「可爱」，于是再产生一条新的误判。
   *
   * 前后加的两层启发式（元讨论标记 / 记忆内容粘贴检测）只能挡住一部分场景，
   * 挡不住「规则本身就是用户话里的普通内容」。这里的做法是**确定性的**：
   * 插件知道自己注入过哪些规则文本，判定前先把它们从输入里删掉 ——
   * 不是猜「这像不像在讨论规则」，而是确知「这段是规则内容」。
   *
   * 实现：取规则行里长度 ≥6 的连续片段（去掉 `- [active]` 前缀和标点），
   * 原文中出现就替换成空格。只剥离长片段，避免把「规则」这种通用词也删掉。
   */
  function stripPolicyPhrases(text) {
    const raw = readCached(paths.policy)
    if (raw === undefined) return text
    if (typeof text !== 'string' || text === '') return text

    const lines = raw.split('\n')
    let start = -1
    for (let i = 0; i < lines.length; i++) {
      if (/^#{1,2}\s*.*给模型的规则/.test(lines[i])) {
        start = i + 1
        break
      }
    }
    if (start === -1) return text

    const phrases = []
    for (let i = start; i < lines.length; i++) {
      const line = lines[i]
      if (/^#{1,2}\s/.test(line)) break
      // 去掉列表前缀和状态标记，剩下的正文才可能出现在用户话里
      const body = line
        .replace(/^\s*[-*]\s*/, '')
        .replace(/^\[(active|stale|superseded)\]\s*/i, '')
        .trim()
      if (body === '') continue
      // 按标点切成分句，只保留足够长的片段，避免误删通用词
      for (const chunk of body.split(/[，。；：、！？,.;:!?]/u)) {
        const trimmed = chunk.trim()
        if (trimmed.length >= 6) phrases.push(trimmed)
      }
    }
    if (phrases.length === 0) return text

    // 长片段优先替换，避免短片段先删掉导致长片段匹配不上
    phrases.sort((a, b) => b.length - a.length)
    let out = text
    for (const phrase of phrases) {
      if (out.includes(phrase)) out = out.split(phrase).join(' ')
    }
    return out
  }

  // ---- 已删除：待判情绪队列的三个函数（2026-11-18）----
  //
  // 这里原本有 `enqueueAmbiguous` / `peekAmbiguous` / `clearAmbiguous`，
  // 配合 `state.ambiguous` 数组，做「规则判不准的句子先入队、轮末由模型裁决」。
  //
  // ## 它为什么该删
  //
  // ① **生产者从来没接上。** `enqueueAmbiguous` 有定义、有导出，
  //    但全项目 **0 个调用点**。2026-11-14 的需求变更就把它停用了
  //    （那段原委写在 `session/event` 的情绪录入分支末尾）：
  //    弱信号改为**直接入库**，不再排队等模型判「算不算情绪」。
  //
  // ② **仅剩的一条永远出不了队。** `state.json` 里唯一一条的
  //    `sessionId` 是 `"session-1"`，而真实会话 id 形如
  //    `session-1c419e4d-a1d2-4402-b411-6640da935f99`。消费端过滤条件是
  //
  //        item.sessionId === null || undefined || === sessionKey
  //
  //    `"session-1"` 与任何真实会话都不等 → 永远被过滤 → 永远留在队列里。
  //    日志吻合：`[ambiguous-consumed]` 最后一次是 2026-11-13，之后 0 次。
  //
  // ③ **它还在向用户报假数。** `/memory status` 那句
  //    「情绪记录：待判 N 条」数的是这个死队列（实测一直是 1 条）。
  //
  // ## 删掉的连带影响（已逐一确认）
  //
  //   · `readState` / `readStateSync` 的 `ambiguous` 字段 —— 已同步删
  //     （老用户的 state.json 里还剩这个键，**故意不迁移**，读取时忽略即可）
  //   · `turn-stopping` 里整段弱信号消费 —— 已同步删
  //   · `overview()` 的 `ambiguous` 计数与 `/memory status` 那行 —— 已同步删
  //
  // 情绪录入本身**没有**被删：弱信号仍然由 `recordEmotion` 直接写库，
  // 那才是 2026-11-14 之后的现状。守卫脚本：
  // `_dbpreview/selfcheck-ambiguous-queue-removed.mjs`。



  async function overview() {
    // 2026-11-13 剥离后只保留数据库模式需要的字段。
    // 只返回数据库模式需要的字段；真实条数在 /api/dsh-memory/state 的 db.byTable / db.byScope 里。
    const state = await readState()
    const policy = await readIfExists(paths.policy)

    const projects = []
    for (const [key, entry] of Object.entries(state.projects)) {
      projects.push({
        key,
        name: entry.name ?? key,
        // 记忆挂在哪个 scope 名下。平时 === key；用户只改记忆名后会分叉，
        // 此时 GUI 与调试脚本必须按 scope 看数据，按 key 看会以为数据没了。
        scope: typeof entry.scope === 'string' && entry.scope !== '' ? entry.scope : key,
        dir: entry.dir ?? defaultProjectDir(key),
        cwd: entry.cwd ?? null,
      })
    }
    projects.sort((l, r) => l.key.localeCompare(r.key))

    return {
      root,
      lastConsolidate: state.lastConsolidate ?? null,
      policy: { bytes: policy === undefined ? 0 : byteLength(policy) },
      projects,
      // 2026-11-18：`ambiguous` 计数已删（待判队列不存在了）。
      // ⚠️ 不要换成 `ambiguous: 0` —— 那会让 `/memory status` 继续显示
      //    「待判 0 条」，等于告诉用户「这个功能还在，只是空的」。
      //    删干净的做法是连字段一起删，让读它的地方一起改。
      statsSource: 'db',
      // 记忆目录名。设置页的说明文字要引用它，不能在前端硬编码 ——
      // 常量改过一次（dsh-memory → FatFishDream-memory），UI 文案漏改导致
      // 界面上显示旧名字。由 Host 提供，前端永远跟着走。
      dirName: MEMORY_DIR_NAME,
      // 健康自检结论：桌面版看不到 console，这是用户能直接看到的地方之一
      health: { ...healthState },
      totals: { projects: projects.length },
    }
  }

  /**
   * C27（硬约束 14 / D04 A）：找出包含 target 的**已登记工作区**。
   *
   * 登记口径 = `state.projects[*].cwd`（registerProject 写入的 `resolve(cwd)`）
   * 与项目自定义 `state.projects[*].dir`（moveProject 只写绝对路径；相对值只可能
   * 来自手改 / 旧 state，按 `resolve(dir)` 即**进程 cwd** 解释 —— 与 migrateRoot
   * 对 entry.dir 的实际搬移口径一致（resolveRealPath(dir) / copyTree 都按 cwd），
   * 见下方行内注释）。
   * R16：只保护 cwd 会让单独搬过家的项目目录（自定义 dir）成为边界缺口，
   * 根目录可被迁移进这些项目工作区，拆掉硬约束 14 的沙箱防线。
   * R16-C27 复查（2026-12-29）：项目**默认数据目录** `<root>/<key>`
   * （defaultProjectDir 写入的 dir）不算工作区 —— 它本来就在当前记忆根内部，
   * 目标落进它时应由 migrateRoot 的根内守卫报「新位置不能是当前记忆目录的
   * 子目录」，而不是这里报工作区错误。只跳过「词法与 realpath 都等于该 key
   * 默认位置」的 dir：根内非默认位置的自定义 dir 与 junction 别名仍是候选
   * （落进根内自定义 dir 由根内检查拒绝，junction 指向的工作区仍受保护）。
   * 命中条件含**相等**（目标就是工作区）与**嵌套**（工作区子目录）。
   * 除词法比较外再做一遍 realpath 比较：外部 junction / 符号链接指进工作区时，
   * 词法上看不出越界，必须拿解析后的路径判断（与 B11 的路径守卫同口径）。
   * resolveRealPath 在 realpath 失败（断链 / 权限 / 盘离线）时退回 resolve 的词法
   * 结果，不会把合法目标误拒；state 里坏掉的 cwd / dir（非字符串 / 空 / 非法相对值）
   * 直接跳过，避免一份脏 state 让所有迁移都失败。
   * ⚠️ 未登记的工作区与无法解析的损坏登记条目仍会「空过」——该风险需在清单/文档写明。
   *
   * @returns {{key: string, cwd: string, dir: string} | null}
   */
  function findRegisteredWorkspaceContaining(target, state) {
    const projects =
      state && typeof state === 'object' && state.projects && typeof state.projects === 'object'
        ? state.projects
        : {}
    const targetReal = resolveRealPath(target)
    for (const [key, entry] of Object.entries(projects)) {
      const cwd = typeof entry?.cwd === 'string' ? entry.cwd.trim() : ''
      const rawDir = typeof entry?.dir === 'string' ? entry.dir.trim() : ''
      const candidates = []
      if (cwd !== '' && isAbsolute(cwd)) candidates.push(cwd)
      if (rawDir !== '') {
        try {
          // C27 相对 dir 口径（2026-12-29 复查修复，复查记录 §3.1）：moveProject
          // 只写绝对路径，state 里的相对 dir 只可能来自手改 / 旧 state。
          // migrateRoot 对 entry.dir 的**事实解析是进程 cwd**（resolveRealPath(dir)
          // → resolve(dir) 按 cwd、copyTree 直接 readdir 该相对路径），所以守卫
          // 必须保护「迁移实际会搬的那条路径」—— 这里同样按 cwd 解析（resolve
          // 对绝对值就是归一化），而不是按 root 拼。两种解释差一个目录时，按
          // root 解释会漏保护真正被搬走的目录，又误拒恰好落在错误解释里的
          // 合法目标（C27 与 migrateRoot 必须对同一 state 判定一致，回归见
          // selfcheck-audit-c27-root-move-workspace.mjs 场景 H / M9）。
          const dir = resolve(rawDir)
          // R16-C27 复查（2026-12-29）：项目**默认数据目录** `<root>/<key>`
          // 不是「工作区」——它本来就在当前记忆根内部，目标落进它时应由
          // migrateRoot 的根内守卫报「新位置不能是当前记忆目录的子目录」，
          // 而不是 C27 报工作区错误。只跳过「词法与 realpath 都等于该 key
          // 默认位置」的 dir：根内非默认位置的自定义 dir 与 junction 别名
          // 仍按工作区候选保护，不放宽 C27 边界。
          const defaultDir = resolve(root, key)
          const isDefaultDataDir = dir === defaultDir && resolveRealPath(dir) === defaultDir
          if (!isDefaultDataDir && !candidates.includes(dir)) candidates.push(dir)
        } catch {
          // state 里的 dir 损坏时跳过这一条，避免把合法目标误拒
        }
      }
      for (const candidate of candidates) {
        if (isInside(candidate, target) || isInside(resolveRealPath(candidate), targetReal)) {
          return { key, cwd, dir: candidate }
        }
      }
    }
    return null
  }

  /**
   * C27 守卫入口：目标落在已登记工作区内部（含相等 / 嵌套）直接拒绝（D04 选 A）。
   * 错误带 `code`，路由据此返回明确的 4xx；调用方必须在任何迁移写操作之前调用。
   */
  async function assertRootTargetOutsideWorkspaces(targetRaw) {
    const target = expandRoot(targetRaw)
    const hit = findRegisteredWorkspaceContaining(target, await readState())
    if (hit === null) return
    const error = new Error(
      `目标落在已登记工作区内部（${hit.key}：${hit.dir ?? hit.cwd}），拒绝迁移：` +
        `记忆根目录必须留在工作区之外（硬约束 14）。请换一个不在任何工作区内的路径。`,
    )
    error.code = 'TARGET_IN_REGISTERED_WORKSPACE'
    throw error
  }

  /**
   * 迁移整个根目录，并把所有项目一起收进新根。
   *
   * 设计取舍：GUI 的「整体迁移」语义就是「所有东西一起走」，
   * 因此默认 relocateAll=true —— 连之前用 moveProject 单独搬到其他盘的项目
   * 也会被收回到 <newRoot>/<key>，之后 state 里不再写自定义 dir，
   * 一律跟随根目录。这样不会有「根目录搬了但某个项目还留在旧盘」的残留。
   *
   * 传 relocateAll=false 可保留单独搬过的项目原地不动（仅内部/测试用）。
   *
   * 顺序：
   *   1. facts / policy / state
   *   2. 各项目（全部收进新根，目录名 = 项目 key）
   *   3. logs（显式处理，避免和项目文件夹混淆）
   *   4. 旧根下未登记的目录（兜底，防止漏掉手工放进去的东西）
   *
   * 完成后：
   *   - 切换内存 root，后续注入与写入立即指向新位置
   *   - 更新指针文件
   *   - 回调 onRootMoved 切换日志落点
   *   - 旧目录保留不删
   *
   * ## ⚠️ 源目录：本函数**绝不删除任何东西**（2026-11-28 核实并写死）
   *
   * 顺序永远是「读源 → 写目标」，源侧只出现在 `readBytesIfExists` / `readdir`
   * 这类只读位置。函数体内**唯一的删除调用是目标根下哨兵文件的单文件 `unlink`**
   *（不递归；见下），源侧零删除（全仓生产码零递归删除）。
   * 所以迁移失败时：**新根可能残缺，源根必定完好**。
   * 这条要写在这里，是因为它正是路由层失败提示里「源目录没有改动」的依据 ——
   * 改这里之前先确认它仍然成立。
   *
   * ## 目标半成品与幂等重试（待办 B2，2026-12-27 实现）
   *
   * 失败时 `nextRoot` 里会留下半份数据（`mkdir` 已执行）。**刻意不清理**：
   * 要清理就得递归删掉一个用户指定路径的整棵目录 —— 本仓库至今没有这种
   * 代码，而「路径拼错 / junction 穿透」这类误删无法用哨兵完全堵死。
   *
   * 代价由哨兵收口，而不是递归删除：
   *   · `mkdir(nextRoot)` 之后、复制根级文件之前（且晚于 `awaitEnhancementWrites()`），
   *     写入 `<nextRoot>/.dsh-migrate-in-progress`，内容固定两行：
   *     `source=<当前源 root>` / `startedAt=<ISO>`；
   *   · 目录非空闸：存在哨兵 **且 source 行 === 当前源 root** 才视为「上次同一源
   *     迁移失败留下的半成品」放行；放行的是整个半成品目录，不只是「只有哨兵」
   *     （真实失败后 `policy.md` / `state.json` 已经在里面）。哨兵缺失、内容损坏、
   *     或标识的是别的源 → 仍抛原来的「目标目录非空…」错误；
   *   · 重试天然幂等：`backupDbFile` 开头的 `rm(to)` 会先清掉半成品库，
   *     `atomicWrite` / `copyTree` 覆盖同名文件；
   *   · 成功路径（指针落盘后）只 `unlink` 哨兵这一个文件，删不掉也不让已成功的
   *     迁移失败（try/catch）；失败路径不删哨兵、不删目标，留给下次重试。
   *
   * 边界：旧残骸（本功能之前留下的、或从别的源根/人工放进去的目录）没有匹配的
   * 哨兵，仍会被非空闸拒绝，报错文案告诉用户「删掉该目录后重试」。`moveProject`
   * 的非空闸**不含哨兵逻辑**，保持原样。
   */
  async function migrateRoot(nextRootRaw, onRootMoved, options = {}) {
    // A03（2026-12-28）：整个 prepare→commit 都拿 state 串行锁。
    //
    // 旧版的 state 读改写不在 serialize 内：复制/快照期间并发的 registerProject /
    // scope 改名若写回，迁移手里那份旧 state 最后会把它覆盖掉。现在直接调用
    // migrateRoot 的路由与测试都自动进同一把锁；锁内递归一次并打标，
    // 避开 serialize 的「真重入」拒绝（同一任务内再调才不会死锁）。
    if (options.__stateLockHeld !== true) {
      return await serialize(() =>
        migrateRoot(nextRootRaw, onRootMoved, { ...options, __stateLockHeld: true }),
      )
    }
    const relocateAll = options.relocateAll !== false
    const nextRoot = expandRoot(nextRootRaw)
    // 迁移哨兵文件名与路径（目标根下）。只在 migrateRoot 内使用。
    const MIGRATE_SENTINEL = '.dsh-migrate-in-progress'
    const sentinelPath = join(nextRoot, MIGRATE_SENTINEL)
    // 目标就是当前目录时明确报错，不要静默返回 moved:0 ——
    // 那会让用户以为迁移成功了，实际什么都没发生。
    if (nextRoot === root) {
      throw new Error(`目标就是当前记忆目录（${root}），无需迁移。请填写一个新路径。`)
    }
    // B11-GUARD-START
    // 链接路径一律拒绝（哪怕当前指向 root 之外），再用 realpath 规范化后的
    // 两侧路径跑 isInside，堵住「外部 junction 指回 root 内」的绕过。
    assertNoPathLinks(nextRoot)
    // ⚠️ 2026-11-17 修：参数顺序原来写反了。
    //
    // `isInside(container, target)` 的第一参是**容器**（见 L543 的定义与 L2410 的正确用法）。
    // 原代码写的是 `isInside(nextRoot, root)`，它判定的是「**当前根**在新位置里」，
    // 也就是「新位置是当前根的祖先」——而报错文案说的是「新位置不能是子目录」。
    // 两者方向正好相反，后果是：
    //   · 迁到**父目录**被误拒（文案对但判定错）
    //   · 迁到**子目录**被放行 → migrateRoot 会 copyTree(root\sub → root\sub\sub)，
    //     把刚复制的整棵树再复制进它自己的子目录，迁移「成功」但结构错乱
    // 2026-11-17 实测：isInside(child, root)=false（放行）、isInside(parent, root)=true（拒绝）。
    if (isInside(root, nextRoot)) throw new Error('新位置不能是当前记忆目录的子目录')
    if (isInside(resolveRealPath(root), resolveRealPath(nextRoot))) {
      throw new Error('新位置（解析 junction / 符号链接后）不能是当前记忆目录的子目录')
    }
    // B11-GUARD-END
    // C27（硬约束 14 / D04 A）：目标落在任一已登记工作区内部（含相等 / 嵌套）直接拒绝。
    // 必须在任何写操作（mkdir / 哨兵 / 复制）之前；读 state 本身是只读的。
    await assertRootTargetOutsideWorkspaces(nextRoot)
    if (await exists(nextRoot)) {
      const entries = await readdir(nextRoot).catch(() => [])
      if (entries.length > 0) {
        // ⚠️ 2026-11-28（待办 B2）：**这条提示必须指向「正确的下一步」。**
        //
        // 原文案只有一句「目标目录非空：<路径>」，实测会把人引向错误判断 ——
        // 用户看到后的第一反应是「我路径填错了」，而真实原因常常是
        // **他自己上一次迁移失败留下的半成品**（本次 `mkdir` 之后中途抛错，
        // 目录和半份数据就留在那里了）。
        //
        // 2026-12-27（B2 落地）：目标里若有**本次迁移的哨兵**（source 行就等于
        // 当前源 root），说明它是上次同一源迁移失败留下的半成品，放行重试。
        // 放行的是整个非空目录（失败后 policy.md / state.json 已经在里面），
        // **不是**「只放行只含哨兵的目录」。哨兵缺失 / 内容损坏 / 别的源 → 拒绝。
        // 失败时仍不清理目标（刻意：见上方 docstring），所以对旧残骸来说
        // 「删掉该目录再重试」是唯一出路，必须写出来。
        // 判据同 `/log` 的 topic 白名单那次教训：错误提示写错方向 =
        // 用户按提示操作仍然失败，且看不出为什么。
        let resumable = false
        if (entries.includes(MIGRATE_SENTINEL)) {
          try {
            const sentinelText = await readIfExists(sentinelPath)
            if (typeof sentinelText === 'string') {
              const sourceLine = sentinelText
                .split(/\r?\n/)
                .find((line) => line.startsWith('source='))
              resumable = sourceLine !== undefined && sourceLine.slice('source='.length) === root
            }
          } catch {
            // 哨兵读不了（是目录 / 权限）→ 按「不匹配」处理，走下面的拒绝分支
          }
        }
        if (!resumable) {
          throw new Error(
            `目标目录非空：${nextRoot}\n` +
              `如果这是你上一次迁移失败留下的目录，里面可能只有半份数据 —— ` +
              `确认无用了就删掉该目录后重试。\n` +
              `当前记忆目录（源）没有任何改动，可以继续正常使用。`,
          )
        }
      }
    }
    await mkdir(nextRoot, { recursive: true })

    const state = await readState()
    let moved = 0
    // 新根目录的权限收窄结果：null 表示一切到位。
    // 只记录**没达到预期**的那一项（同一个根下多个文件失败时留最后一条，
    // 因为日志只要让人知道「这地方有问题」就够，不必逐文件罗列）。
    let migratedPermsNote = null
    const migratedPermsRecovered = []
    const migratedPermsLog = (target) => (stage, detail) => {
      if (stage === 'dir-perms-applied' && detail?.recovered) {
        migratedPermsRecovered.push({ target, stage, detail: { ...detail } })
      }
    }
    // ⚠️ 2026-11-28 删（待办 W）：这里原本有个 `let dbCopied = false`，
    // 全文只在 L3310 附近被赋过一次 true，**从未被读取**，也没进返回值。
    // 死变量留着最坏的不是浪费一行：它让人以为「调用方能知道库有没有搬过去」，
    // 于是下游不去查真正的事实（新根有没有 memory.db）。
    // 要恢复这个信息就把它加进下面的 return **且在调用处真的读一次** ——
    // 只加返回不加读取，等于没修。
    // 被 copyTree 跳过的条目（junction / 符号链接等）。
    // 收集起来随返回值给上层，由它 diag 一条 —— 绝不静默丢失。
    const skippedEntries = []

    // 迁移前等在途的增强配置写入落盘（2026-12-24，B5）。
    // 必须放在复制根级文件**之前**：下面第 1 步会复制 enhancements.json，
    // 若队列里的写还没落盘，新根拿到的是旧值，旧根的新值随后被丢弃。
    // A03：收尾语（policy.md）的在途写同样要等落盘 —— 它们也会被第 1 步
    // 复制到新根；窗口内新请求由 /heartbeat 的 409 拦住。
    await awaitHeartbeatWrites()
    await awaitEnhancementWrites()

    // 哨兵：标记「这个目标目录正在被本次迁移写入」。
    // 必须放在 awaitEnhancementWrites() 之后（B5 时序：等在途增强配置写入落盘）、
    // 复制根级文件之前 —— 从这里往后的任何一步失败，目标都会留下半成品 +
    // 这个哨兵，下一次对同一源 root 重试才放行（见上方非空闸）。
    // 内容固定两行；重试时只校验 source 行是否等于当前源 root。
    await atomicWrite(
      sentinelPath,
      `source=${root}\nstartedAt=${new Date().toISOString()}\n`,
    )

    // 1. 根级文件
    //
    // ⚠️ memory.db 刻意不在这里 —— 它是二进制 SQLite 库，
    // 下面第 1.5 步用 VACUUM INTO 单独处理。
    //
    // 2026-11-16 修真 bug：数组里原本有 'memory.db'，与上面两行注释直接矛盾。
    // 后果实测：8,327,168 字节的库被 readIfExists 按 utf8 读成 6,621,810 个字符
    // （**554,311 个 U+FFFD 替换符**），再被 atomicWrite 写回成 9,435,410 字节的废文件。
    // 正常路径下第 1.5 步的 VACUUM INTO 会覆盖它，所以问题被掩盖了很久；
    // 但**迁移中途崩溃/断电时，新根会留下这个坏库**，而旧根可能已被清理。
    for (const file of ['policy.md', 'state.json', 'enhancements.json']) {
      const text = await readIfExists(join(root, file))
      if (text === undefined) continue
      await atomicWrite(join(nextRoot, file), text)
      moved += 1
    }

    // 1.5 主数据库（2026-11-13 补）
    //
    // 为什么之前漏了：这段迁移逻辑写于「记忆还存在 .md 文件里」的年代，
    // 当时根级只有 policy.md / state.json 等几个文本文件。
    // 迁到 SQLite 后主存储变成 memory.db，但这一步没有同步 ——
    // 结果迁移后新根是个空库，用户看到的像是记忆全丢了。
    //
    // 为什么不能走 copyTree：它用 readIfExists 按**文本**读、atomicWrite 写，
    // 对二进制库必然损坏。而且 WAL 模式下还有未落盘的数据在 -wal 里，
    // 直接复制文件可能漏掉最近几条。
    //
    // VACUUM INTO 是唯一正确的做法：
    //   - 它由 SQLite 自己保证一致性快照，不需要独占锁
    //   - 已提交到 WAL 但未 checkpoint 的数据也会被包含
    //   - 生成的库是干净的（没有 -wal / -shm 依赖）
    const dbSource = join(root, 'memory.db')
    if (await exists(dbSource)) {
      try {
        await backupDbFile(dbSource, join(nextRoot, 'memory.db'))
        moved += 1
      } catch (error) {
        // 数据库备份失败必须中断整个迁移 —— 继续下去会让新根变成空库，
        // 那比"迁移失败"严重得多（用户会以为数据丢了）。
        throw new Error(
          `主数据库备份失败，迁移已中止（未切换根目录）：${error?.message ?? error}`,
        )
      }
    }

    // 2. 项目文件夹
    const relocated = {}
    let projectsMoved = 0
    for (const [key, entry] of Object.entries(state.projects)) {
      const dir = entry.dir ?? defaultProjectDir(key)
      const alreadyInside = isInside(resolveRealPath(root), resolveRealPath(dir))

      if (!alreadyInside && !relocateAll) {
        // 保留外部位置（仅 relocateAll=false 时）
        relocated[key] = { ...entry }
        continue
      }

      // 根内的项目按相对路径搬；根外的项目收到 <newRoot>/<key>
      const target = alreadyInside ? join(nextRoot, relativePath(root, dir)) : join(nextRoot, key)
      moved += await copyTree(dir, target, skippedEntries)
      projectsMoved += 1

      // 收进新根后不再写自定义 dir，改为跟随根目录
      const { dir: _ignored, ...rest } = entry
      relocated[key] = alreadyInside ? { ...entry, dir: target } : { ...rest }
    }

    // 3. logs：显式迁移，不和项目文件夹混淆
    const logsSource = join(root, 'logs')
    let logsCopied = 0
    if (await exists(logsSource)) {
      logsCopied = await copyTree(logsSource, join(nextRoot, 'logs'), skippedEntries)
      moved += logsCopied
    }

    // 4. 旧根下未登记的目录（兜底）
    const dirs = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const entry of dirs) {
      if (!entry.isDirectory()) {
        // ⚠️ 这里也会漏掉 junction / 符号链接 —— 它们在 Dirent 里
        // isDirectory()=false，于是在**进 copyTree 之前**就被跳过了。
        // 2026-11-16 实测：只改 copyTree 的 else 分支不够，根级这一层
        // 会把链接先筛掉，skippedEntries 依然是空的。
        // 只记「既不是文件也不是目录」的条目，普通文件不算异常。
        if (!entry.isFile()) {
          skippedEntries.push(join(root, entry.name))
        }
        continue
      }
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      if (entry.name === 'logs') continue
      if (relocated[entry.name] !== undefined) continue
      moved += await copyTree(join(root, entry.name), join(nextRoot, entry.name), skippedEntries)
    }

    // ---- 提交段（A03）----
    // 顺序：journal 落盘 → rebind 新库（同步）→ 重放窗口写（同步）→ 原子写
    //      state/pointer → 切内存 root。任一步抛错都发生在切指针之前，
    //      旧根与旧指针保持原样（源目录从未被改写）。
    //
    // journal 必须在切指针**之前**落盘：指针一旦指向新根，重启就会用新根；
    // 若此时账本只活在内存里，进程崩溃就永远补不回窗口内的写。
    let journalPath = null
    if (migratingWindow === true || pendingReplay.length > 0) {
      journalPath = await persistMigrateJournal(root, nextRoot)
    }
    try {
      // rebind 必须是同步回调：它和紧随其后的重放之间**不能有 await**，
      // 否则新库会在这段空隙里自动分配出与旧库 sourceId 相同的行 id，
      // 既可能让重放撞主键，也可能把「已重放」误判成「已存在」。
      if (typeof options.rebind === 'function') {
        const rebound = options.rebind(nextRoot)
        if (rebound === false) {
          throw new Error('新位置的数据库打不开，迁移已中止（旧根保持不变）')
        }
      }
      // 生产路径（路由传 flushWindow:true）：把窗口内已落旧库的写先重放进新库，
      // 再切指针 —— 修复「切指针后崩溃丢 pendingReplay」（A03 ②）。
      if (options.flushWindow === true) {
        const flushed = flushMigrateWindowWrites(options.getDbStore?.())
        if (flushed.failed > 0) {
          throw new Error(
            `迁移窗口内有 ${flushed.failed} 条写入未能重放进新库，迁移已中止（旧根保持不变）：` +
              `${flushed.replayed} 条成功${flushed.skipped > 0 ? `、${flushed.skipped} 条此前已重放` : ''}`,
          )
        }
      }
      await atomicWrite(
        join(nextRoot, 'state.json'),
        `${JSON.stringify({ ...state, projects: relocated }, null, 2)}\n`,
      )
    } catch (error) {
      // 未切指针：清掉目标根里的账本（旧根里数据本来就在），错误交给调用方。
      if (journalPath !== null) {
        removeMigrateJournal(journalPath)
        if (activeMigrateJournal?.path === journalPath) activeMigrateJournal = null
      }
      throw error
    }

    // 切换内存根目录：此后所有读写都指向新位置，不需要重启。
    const previousRoot = root
    // 指针跟着迁，否则下次启动会回退到盘符探测。先切指针再切内存 root：
    // 崩溃在两者之间时重启会用新根，而新库/状态在上一段已经写好。
    writePointer(nextRoot)
    setRoot(nextRoot)

    // ★ 2026-12-04 交叉测试发现：**迁移到的新目录必须重新收窄权限。**
    //
    // `ensureLayout` 里那次收窄只覆盖「启动时的那个 root」。而任意目录被搬成
    // 新 root 之后，它带的是**它自己原有的 ACL** —— 目标目录若是用户手建的、
    // 或者从 D 盘根继承下来的，就又是
    //   `Authenticated Users:(M)` + `BUILTIN\Users:(R)`
    // 那一套。等于**迁移一次就把加固丢了**，而且没有任何报错。
    //
    // 判据（硬约束 15 同源）：这是「该保留的保护静默消失」的形态 ——
    // 表面一切正常，只有去 `icacls` 才会发现。
    //
    // 放的位置有讲究：必须在 `setRoot(nextRoot)` **之后**（此时 root 才是新值），
    // 且在 `writePointer` 之前 —— 指针一旦落盘，下次启动就会用这个新根，
    // 所以最好在返回成功之前就把权限办好。
    //
    // ⚠️ 与 ensureLayout 里同样的纪律：**失败只记日志，绝不让迁移失败**。
    //    权限是加固，不是迁移的前提；为了收权限把一次成功的迁移回滚掉，
    //    那是拿数据可用性换一个次要属性。
    try {
      const perms = await securePathPerms(nextRoot, { log: migratedPermsLog('root') })
      if (perms.status !== 'applied' && perms.status !== 'already') {
        migratedPermsNote = { target: 'root', status: perms.status, reason: perms.reason ?? null, detail: perms.detail ?? null }
      }
      for (const f of ['memory.db', 'memory.db-wal', 'memory.db-shm']) {
        const p = join(nextRoot, f)
        try {
          if (!statSync(p).isFile()) continue
          const r = await securePathPerms(p, { log: migratedPermsLog(p) })
          if (r.status !== 'applied' && r.status !== 'already') {
            migratedPermsNote = { target: f, status: r.status, reason: r.reason ?? null, detail: r.detail ?? null }
          }
        } catch {
          // 文件不存在 / 读不了都跳过 —— 迁移后可能还没有库
        }
      }
    } catch (error) {
      migratedPermsNote = { target: 'root', status: 'crashed', reason: String(error?.message ?? error), detail: null }
    }

    // 迁移已经成功（指针已落盘）：只删哨兵这一个文件 —— 单文件 unlink，
    // 不递归、不碰目标里的任何其它文件。删不掉只留下一个无害的哨兵，
    // 绝不让已成功的迁移失败（所以 try/catch 吞掉）。失败路径不走到这里，
    // 哨兵会留给下次重试。
    try {
      await unlink(sentinelPath)
    } catch {
      // 哨兵删不掉（被占用 / 权限）不影响迁移结果
    }

    // 日志落点切换
    onRootMoved?.(nextRoot)

    return {
      root: nextRoot,
      previousRoot,
      moved,
      logsCopied,
      projectsMoved,
      relocatedAll: relocateAll,
      // 这些条目没有被复制（junction / 符号链接 / 特殊文件）。
      // 调用方必须把它们说出来，否则用户会以为「全搬过去了」。
      skippedEntries,
      // 新根目录的权限收窄结果（2026-12-04）。null = 一切正常。
      // 调用方应把它记进日志 —— createStore 里没有 logger（见 apply 侧）。
      permsNote: migratedPermsNote,
      // R09 复查：重试/回读成功事件，调用方记 root-migrate-perms-recovered。
      permsRecovered: migratedPermsRecovered,
      warning: isSystemDriveTarget(nextRoot)
        ? `已迁到系统盘（${nextRoot}）。建议改用非系统盘：${PREFERRED_DRIVE}:\\${MEMORY_DIR_NAME}`
        : undefined,
    }
  }

  async function moveProject(key, nextDirRaw) {
    // ⚠️ 2026-11-17：整段包进 serialize()。
    //
    // 这里是「读 state → copyTree（慢）→ 改 state.projects → 写 state」。
    // copyTree 期间若有别的写进 state（registerProject / 别的迁移），
    // 我们手里这份 state 就是**过期的** —— 写回去会把别人新增的项目抹掉。
    //
    // 代价：迁移是低频操作，但它会把其他 state 写入阻塞一会儿（复制整个项目目录）。
    // 这个代价是对的 —— 宁可排队，也不要「迁移完之后项目列表少了几条」。
    return await serialize(async () => {
      if (!isSafeSlug(key)) throw new Error(`项目标识非法：${key}`)
      // ⚠️ 2026-11-16 修：原来先 `resolve()` 再 `isAbsolute()` —— 顺序反了。
      // resolve 会把相对路径补成绝对路径，于是 isAbsolute 恒为 true，
      // 校验形同虚设，"随便什么" 也会被当成合法目标并真的执行搬迁。
      // 必须先校验**用户传进来的原始值**，再 resolve。
      const rawDir = String(nextDirRaw ?? '').trim()
      // C25：共享 UNC 拒绝（纵深防御，防止其它调用方绕过 /project/move 路由）。
      // 必须在 isAbsolute / resolve / readState / 任何文件操作之前。
      assertNotUncPath(rawDir)
      if (rawDir === '' || !isAbsolute(rawDir)) throw new Error('需要绝对路径')
      const nextDir = resolve(rawDir)
      const state = await readState()
      // C25：key 必须与 state.projects 精确匹配；不存在的键直接报错，
      // 避免 projectDir 退回 <root>/<key> 复制出幽灵条目。
      if (!Object.hasOwn(state?.projects ?? {}, key)) throw new Error(`项目未登记：${key}`)
      const current = projectDir(key, state)
      if (resolve(current) === nextDir) return { key, dir: nextDir, moved: 0 }
      // B11-GUARD-START
      assertNoPathLinks(nextDir)
      // ⚠️ 2026-11-17 修：同 migrateRoot —— 参数顺序原来写反了，
      //   实际拦的是「目标包含当前目录」，放过了「目标在当前目录内部」。
      //   后者会让 copyTree 把项目目录复制进它自己的子目录。
      if (isInside(current, nextDir)) throw new Error('新位置不能是当前项目文件夹的子目录')
      if (isInside(resolveRealPath(current), resolveRealPath(nextDir))) {
        throw new Error('新位置（解析 junction / 符号链接后）不能是当前项目文件夹的子目录')
      }
      // B11-GUARD-END
      if (await exists(nextDir)) {
        const entries = await readdir(nextDir).catch(() => [])
        if (entries.length > 0) throw new Error(`目标目录非空：${nextDir}`)
      }
      const skippedEntries = []
      const moved = await copyTree(current, nextDir, skippedEntries)
      // A02：保留原条目全部字段（尤其 `.scope` 映射 —— 改名后 scope≠key 的项目
      // 搬家若重建条目，会丢掉映射，下次按目录名解析出空 scope「记忆全没了」）。
      // 只更新 dir/movedAt；name/cwd/createdAt 等缺失时才补默认值。
      const oldEntry = state.projects[key] ?? {}
      const now = new Date().toISOString()
      state.projects[key] = {
        ...oldEntry,
        name: oldEntry.name ?? key,
        dir: nextDir,
        cwd: oldEntry.cwd,
        createdAt: oldEntry.createdAt ?? now,
        movedAt: now,
      }
      await writeState(state)
      return {
        key,
        dir: nextDir,
        moved,
        skippedEntries,
        warning: isSystemDriveTarget(nextDir) ? `新位置在系统盘（${nextDir}）` : undefined,
      }
    })
  }


  return {
    // 用 getter 而不是值：root 在 migrateRoot 后会变，
    // 若导出成固定值，调用方读到的永远是迁移前的旧路径。
    get root() {
      return root
    },
    // resolveRoot 实际走的选址级别（configured / pointer / discovered-on-X /
    // first-install-X）。/state 会把它暴露给自检脚本与设置页。
    //
    // 2026-11-15 加：此前 /state 里写着 `rootReason: store.rootReason`，
    // 但 createStore 从未保存过这个字段 —— 于是它永远是 undefined，
    // 接口里恒为空串。自检脚本 selfcheck-dir-name 想验证「指针优先级」
    // 时拿不到任何证据，只好写了一句恒真断言（永远 pass），
    // 等于那个盲区从来没被覆盖过。
    get rootReason() {
      return rootReason
    },
    get pointerRoot() {
      return pointerRoot
    },
    get rootIgnoredReason() {
      return rootIgnoredReason
    },
    get paths() {
      return paths
    },
    ensureLayout,
    // ★ 2026-12-14（J2）：`policy.md` 缺失时按模板重建。
    //
    // 导出它的理由：`ensureLayout` 只在插件装载时跑一次，而「用户在跑着的会话里
    // 删了 policy.md」需要在下一次新会话（`agent/created`）自愈 —— 那里拿不到
    // `ensureLayout` 的合适入口（它会被当成布局初始化，重复跑一串权限收窄）。
    // 本函数只做「缺了就写模板」这一件事，幂等、只读判据 + 一次原子写。
    //
    // ⚠️ 返回 true 表示**这次真的重建了**，且放回去的是 `POLICY_TEMPLATE` 模板 ——
    //    不是用户原稿。调用方必须按这个语义记日志（见 `policyRebuilt()`）。
    ensurePolicyFile,
    readState,
    writeState,
    // ⚠️ 2026-11-17：导出 serialize，让**路由层**也能用同一把锁。
    //
    // 起因：`/scope/rename` 里有一段「读 state → 改 projects → 写 state」，
    // 它在 apply 的闭包里，拿不到 createStore 内部的 writeQueue；
    // 不导出的话只能自己再造一把锁 —— 两把锁互不排斥，等于没锁。
    //
    // 这是 createStore 里**唯一**的写队列，所有 state.json 的读-改-写都该走它。
    serialize,
    resolveProjectKey,
    registerProject,
    policyTextSync,
    stripPolicyPhrases,
    overview,
    assertRootTargetOutsideWorkspaces,
    migrateRoot,
    moveProject,
    // 权限收窄的诊断出口（2026-12-04）：只读快照，供 apply 记日志与回归脚本核对。
    // 空数组 = 全部到位。
    permsReport: () => lastPermsReport.slice(),
    // R09 复查：重试/回读成功的权限收窄事件（只含 recovered），由 apply 记日志。
    permsRecovered: () => lastPermsRecovered.slice(),
    // ★ 2026-12-14（J2）：`policy.md` 缺失后被模板重建的诊断出口。
    //
    //   `ensurePolicyFile()` 是**唯一**会置位它的地方；`apply` 在两处读走并记日志
    //   （`ensureLayout` 之后 / `agent/created` 之后）。返回的是**累计**语义：
    //   `true` 表示「最近一次检查发现文件不在、我用模板写了回去」。
    //
    //   ⚠️ 名字里带 `rebuild` 是刻意的：它不是「恢复」，是「用模板重建」。
    //      调用方措辞必须是「重建的是模板，原稿没了」，不能写成「已恢复」。
    policyRebuilt: () => lastPolicyRebuild,
    isSystemDriveTarget,
    candidateDrives: () => listCandidateDrives().map((d) => ({ letter: d.letter, root: d.root, free: d.free })),
    // ============================================================
    // 迁移窗口缓冲的**测试钩子**（待办 B，2026-12-03）
    // ============================================================
    //
    // ## 为什么要暴露它
    //
    // 这段逻辑是整个插件里唯一「在迁移中途改变写行为」的东西，而它跑在
    // `/root/move` 路由的闭包里 —— 从外面**根本触发不到**（需要真的起 HTTP）。
    // 本项目记过一条判据：「一项能力的证据如果只来自一次手工实测，它就是零覆盖」。
    // 所以这里开一个最小的、只给测试用的口子，让 `selfcheck-migrate-window.mjs`
    // 能真跑「开窗 → 写 → 关窗 → 查新库」这条链，而不是靠读源码断言。
    //
    // ## 边界（别把它当业务 API）
    //
    //   · 生产代码**没有任何地方**读这个字段；路由走的是闭包内直接调用。
    //   · 它不改变任何行为，只是把内部函数原样递出去。
    //   · 若将来删掉这段逻辑，这个钩子要一起删 —— 留一个指向不存在行为的钩子，
    //     会让测试继续「通过」而生产早已不走那条路（那正是最难查的一类假绿）。
    //
    // ## 为什么每个写方法都要显式收一个 `db` 参数
    //
    // `dbStore` 是 `apply` 闭包里的变量，而本对象是 `createStore` 的返回值
    // —— **两个不同的作用域**。第一版直接闭包引用 `dbStore` 会
    // `ReferenceError: dbStore is not defined`（2026-12-03 实跑撞到）。
    // 所以测试自己建一个库句柄传进来，这也更贴近真实：
    // 真实路径里 `dbStore` 也在切库前后指向**不同**的对象。
    __testWindow: {
      begin: () => beginMigrateWindow(),
      isOpen: () => migratingWindow === true,
      pending: () => pendingReplay.length,
      /** 直接 note，用于测「窗口外不该记账」这类边界 */
      note: (kind, payload) => noteMigrateWindowWrite(kind, payload),
      /** 窗口内的三类写，走**和真实路径一样**的 store 方法 */
      writeLog: (db, scope, text, opts = {}) => {
        // ★ R03：测试钩子的历史写入可带 __global__，显式走 legacy 通道
        const r = db.appendLog(scope, text, { ...opts, allowLegacyScope: LEGACY_LOG_SCOPE })
        noteMigrateWindowWrite('log', { scope, text, opts }, r?.id)
      },
      writeArchive: (db, p) => {
        const r = db.appendArchive(p)
        noteMigrateWindowWrite('archive', p, r?.id)
      },
      writeEmotion: (db, p) => {
        db.recordEmotion(p)
        noteMigrateWindowWrite('emotion', p)
      },
      /** 关窗并重放；`db` 必须是**切库后**的句柄，success=false 走失败路径 */
      end: (db, success) => endMigrateWindow(db, success),
      /** 只清账不重放 —— 用于**反向验证**「修复前是什么样」 */
      discard: () => clearMigrateWindow(),
    },
  }
}

/** state.json 的同步读，供注入回调使用。 */
function readStateSync(store) {
  // 2026-11-18：`ambiguous` 已随待判队列删除，这里与 `readState` 保持同构。
  const fallback = { version: 2, lastConsolidate: null, projects: {} }
  const text = readCached(store.paths.state)
  if (text === undefined) return fallback

  // ⚠️ 2026-11-28（待办 G / A3）：与 `readState` 同一反模式 —— 解析失败静默 fallback。
  //
  // **但这里只留痕、不改名留底**，差异是刻意的：
  //   · 本函数是**纯读**（注入层取 scope 用），全项目**没有一处**
  //     拿它的返回值去 writeState —— 所以不存在「坏文件被覆盖」的风险；
  //   · 它跑在**每次注入**的热路径上（每分钟多次），若在这里改名，
  //     第一次注入就会把文件挪走，反而制造出「文件突然不见了」的新问题。
  //   → 所以 `readState`（有写回风险）才改名，这里只记一笔。
  // 判据：**同一个反模式，能不能动手取决于它后面接不接写回。**
  let parsed = null
  let corruptReason = null
  try {
    parsed = parseJson(text)
    if (!parsed || typeof parsed !== 'object') corruptReason = 'not-an-object'
  } catch (error) {
    corruptReason = `parse-failed: ${error?.message ?? error}`
  }
  if (corruptReason !== null) {
    // 走 pointerLog 同一个 sink：两者都是「启动/注入路径上的文件坏了」，
    // 让它们在日志里长得一样，排查时不用记两套措辞。
    pointerLog('state-sync-CORRUPT', {
      reason: corruptReason,
      bytes: Buffer.byteLength(text, 'utf8'),
      note: '只读不改名：本函数不写回，无覆盖风险',
    })
    // A07：以前在这里静默返回 fallback，调用方无法区分「文件不存在」与「文件损坏」，
    // 于是归档 scope 悄悄变空、注入照常输出「没有记忆」。现在留痕后抛给调用方，
    // 由注入 / assistant / /log / turn-end / user 各自 diag 并按安全 scope 降级。
    // 仍然走 parseJson（硬约束 4：容忍 BOM），且只读不改名（见上方注释）。
    throw new Error(`state.json 损坏（${corruptReason}）`)
  }

  return {
    version: 2,
    lastConsolidate: parsed.lastConsolidate ?? null,
    projects: parsed.projects && typeof parsed.projects === 'object' ? parsed.projects : {},
  }
}


// ---------------------------------------------------------------- schema 自检

/**
 * 与宿主同规则的本地断言。
 *
 * 宿主的 assertSupportedJsonSchema 拒绝 'json' 这类简写，只接受
 * object/array/string/number/integer/boolean/null。这里在注册前先跑一遍，
 * 不合法就不注册并落盘 —— 避免又一次把坏 schema 送进每一次模型请求。
 */
function assertSupportedSchema(schema, path = 'schema') {
  const TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']
  const CONSTRAINTS = ['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']
  const ANNOTATIONS = ['description', 'title', 'default', 'examples']
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error(`${path} 必须是对象`)
  }
  for (const key of Object.keys(schema)) {
    if (!CONSTRAINTS.includes(key) && !ANNOTATIONS.includes(key)) {
      throw new Error(`${path}.${key} 不受支持`)
    }
  }
  if (Object.hasOwn(schema, 'type') && !TYPES.includes(schema.type)) {
    throw new Error(`${path}.type 必须是 ${TYPES.join('/')}`)
  }
  if (Object.hasOwn(schema, 'additionalProperties') && typeof schema.additionalProperties !== 'boolean') {
    throw new Error(`${path}.additionalProperties 必须是布尔值`)
  }
  if (schema.properties !== undefined) {
    if (typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
      throw new Error(`${path}.properties 必须是对象`)
    }
    for (const [name, child] of Object.entries(schema.properties)) {
      assertSupportedSchema(child, `${path}.properties.${name}`)
    }
  }
  if (schema.items !== undefined) assertSupportedSchema(schema.items, `${path}.items`)
  return true
}

// ---------------------------------------------------------------- 工具（默认关闭）

// ---------------------------------------------------------------- 插件主体

export function apply(ctx, rawConfig = {}) {
  const config = { ...DEFAULT_CONFIG, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) }
  const logger = ctx.logger ?? console

  /**
   * 诊断日志。
   *
   * 位置：`<记忆根目录>/logs/YYYY-MM-DD.log`，按日切分，避免单文件无限增长。
   *
   * 两处细节：
   *   1. 根目录要到 resolveRoot 之后才确定，在那之前只缓冲在内存，
   *      确定后一次性 flush —— 日志始终落在真正的记忆目录里。
   *   2. 日志落点跟随记忆根目录。迁移根目录时 migrateRoot 会在复制完成后
   *      回调 onRootMoved 切换 logDir，所以迁移之后的新日志立刻写入新位置，
   *      不需要重启。旧位置的日志已在迁移中被复制过去，不会丢。
   */
  let logDir = undefined
  const buffered = []
  /**
   * 已确认存在的日志目录（2026-12-13 批 2 新增）。
   *
   * ## 为什么需要它
   *
   * 原来 `appendDiag` **每写一行都 mkdirSync(logDir, {recursive:true})**。
   * 实测（hotpath-bench，300 次中位）：目录已存在时 `mkdirSync` 仍要 **31.3 µs**
   * —— 它每次都去问一次文件系统「这目录在吗」。每条消息会写 1~3 条日志，
   * 所以这是 31~93 µs 的纯浪费，而目录**一天只可能新建一次**。
   *
   * ## 为什么存「目录字符串」而不是布尔
   *
   * `logDir` 会**变** —— `migrateRoot` 复制完成后通过 `onRootMoved` 把它切到新位置
   * （见上方注释第 2 点）。若只用一个 `let dirEnsured = false`，迁移之后
   * 它会一直是 true，于是**新目录永远不会被创建**，而 `appendFileSync` 失败会被
   * 外层 `catch` 静默吞掉 —— 表现为「迁移后日志没了，且没有任何报错」。
   *
   * 存「上一次成功创建的是哪个目录」就自然正确：目录一变，判定为 false，
   * 重新建一次。这是幂等的，且不依赖任何迁移时序假设。
   */
  let ensuredLogDir = undefined

  const appendDiag = (line) => {
    if (logDir === undefined) {
      buffered.push(line)
      return
    }
    try {
      // 只在目录**变了**或**从未建过**时 mkdir；其余情况信任上一次的结果。
      //
      // ⚠️ 缓存只在 **append 成功之后** 才置位，不是 mkdir 之后。
      //    否则「mkdir 成了、append 失败」会让缓存记下一个不可用的目录，
      //    而失败被 catch 吞掉 —— 之后每一行都会跳过 mkdir 直接 append，全部静默丢失。
      //    判据：**缓存必须描述「我确定这条链路是通的」，不是「我试过半截」。**
      if (ensuredLogDir !== logDir) {
        mkdirSync(logDir, { recursive: true })
      }
      appendFileSync(join(logDir, `${localDay()}.log`), `${line}\n`)
      ensuredLogDir = logDir
    } catch {
      /* 落盘失败不影响插件运行 */
      //
      // ⚠️⚠️ 2026-12-13 补（子代理 batch2-verify 实测抓到的真 bug，我第一版漏了）：
      //
      // 失败时**必须让缓存失效**，否则有一个「静默且不自愈」的口子：
      //
      //   ① 某次 append 成功 → `ensuredLogDir = logDir` 置位；
      //   ② 目录被**外部**删掉（用户清理 logs / 杀软 / 磁盘清理工具）；
      //   ③ 之后每一行都跳过 mkdir 直接 append → 全部 ENOENT；
      //   ④ 失败被这个 catch 吞掉，**连「日志写不进去」这件事本身都记不下来**；
      //   ⑤ 而且永远不会再 mkdir —— 直到进程重启。
      //
      // 旧版（每次都 mkdirSync）在同样场景下能**自愈**：下一次调用会把目录重建出来。
      // 也就是说我为了省 31 µs，把一个能自愈的路径改成了不可自愈的 —— 这是倒退。
      //
      // 实测对照（复刻两版逻辑，删目录后连写 5 行）：
      //   旧版 ["ok","ok","ok","ok","ok"] 自愈=true
      //   新版 ["FAIL:ENOENT"×5]          自愈=false   ← 补上本行后恢复自愈
      //
      // 判据：**缓存失效的代价必须小于它省下的开销**。省 31 µs，代价是永久丢日志 ——
      // 这笔账永远不划算，所以宁可在失败时多付一次 mkdir。
      ensuredLogDir = undefined
    }
  }

  /**
   * 诊断日志的时间戳：**本地时间，无后缀**（2026-11-18 改）。
   *
   * 格式与 `db-store.mjs` 的 `nowIso()` 逐字一致：
   *   `2026-11-18T21:08:12.375`
   *
   * ## 为什么不用 `toISOString()`
   *
   * `toISOString()` 按规范**永远输出 UTC**，与机器时区无关。原来就用了它，
   * 于是产生一处**同一天里能看见的错位**：
   *
   *   · 文件名 `localDay()` 是**本地日期**（getFullYear/getMonth/getDate）
   *   · 行首时间戳却是 **UTC**
   *
   * 本地每天 00:00–08:00（UTC+8）这 8 小时里，UTC 还停在**前一天**，
   * 所以 `2026-11-19.log` 里会整片出现 `2026-11-18T…Z` —— 文件名说 19 号、
   * 每行内容说 18 号。任何人按「行首日期 = 文件名的日期」核对都会对不上。
   *
   * 用户 2026-11-18 定调：「写入流水的时候日志时间就和北京时间不一致」
   * 不能接受，两者必须统一。而 `memory.db` 的 `ts` 早已统一为本地时间
   * （见 db-store.mjs 的 nowIso 注释，2026-11-14），只剩诊断日志这一处没跟上。
   *
   * ## 为什么不用「存 UTC、显示再 +8」
   *
   * 那要求**每一处读取都记得转换**，漏一处就差 8 小时，而且不报错。
   * 本机单用户、单时区，直接记本地时间没有歧义（与 nowIso 同一取舍）。
   *
   * ⚠️ 改这个格式**必须同步改** `_dbpreview/selfcheck-log-alive.mjs` 的 `TS_RE`：
   *    它原来硬要求末尾带 `Z`，只改这一处会让正则匹配不上、
   *    进而把「解析不到时间戳」误报成「进程已死」。
   */
  const diagTimestamp = (date = new Date()) => {
    const p = (n, w = 2) => String(n).padStart(w, '0')
    return (
      `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}` +
      `T${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}.${p(date.getMilliseconds(), 3)}`
    )
  }

  const diag = (stage, detail) => {
    const line = `${diagTimestamp()} [${stage}] ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`
    appendDiag(line)
  }

  // ---- 健康自检用的注册追踪 ----
  // 各注册点成功后置位，apply 结尾统一清点，确认升级后没静默失效。
  const attachedEvents = new Set()
  let injectedPrompt = false
  let registeredCommand = false
  const registeredRoutes = []
  // B01（R18）：预期路由清单是模块级独立常量 EXPECTED_ROUTE_PATHS，
  // 不再从 routes 表派生；健康自检用它和 registeredRoutes 精确比对，
  // 路由表漏一条/多一条都会被抓到。
  let expectedRoutes = [...EXPECTED_ROUTE_PATHS]
  let routeTableReady = false
  /** 注册失败的原因，供自检报告 */
  const registrationErrors = []

  /**
   * 安全地挂事件监听。
   *
   * 为什么不能直接 ctx.on：如果 DSH 升级后事件系统变了（名字不再支持、
   * 签名要求不同），裸调 ctx.on 会让整个 apply 抛错 —— 插件完全加载失败，
   * 连"哪里坏了"都不知道。更糟的是自检本身也跑不到。
   *
   * 这里包一层：失败就记下来，让 apply 继续跑完，最后由健康自检统一报告。
   * 效果是「部分功能失效 + 明确告知」，而不是「整个插件静默消失」。
   */
  const safeOn = (eventName, handler) => {
    try {
      ctx.on(eventName, handler)
      attachedEvents.add(eventName)
      return true
    } catch (error) {
      const message = String(error?.message ?? error)
      registrationErrors.push(`${eventName}: ${message}`)
      diag('event-register-FAILED', { event: eventName, message })
      logger.warn?.(
        `[dsh-memory] 事件 ${eventName} 注册失败：${message}\n` +
          `这通常意味着 DSH 内部 API 变了。记忆数据安全，但该能力会失效。`,
      )
      return false
    }
  }

  const flushDiag = () => {
    if (logDir === undefined) return
    try {
      mkdirSync(logDir, { recursive: true })
    } catch {
      return
    }
    const pending = buffered.splice(0)
    if (pending.length === 0) return
    try {
      appendFileSync(join(logDir, `${localDay()}.log`), `${pending.join('\n')}\n`)
    } catch {
      /* 落盘失败不影响插件运行 */
    }
  }

  /** 记忆根目录变更后切换日志落点。由迁移/移动流程回调。 */
  const retargetLogs = (nextRoot) => {
    const previous = logDir
    logDir = join(nextRoot, 'logs')
    flushDiag()
    diag('log-retargeted', { from: previous ?? null, to: logDir })
  }

  diag('apply-start', { rawRoot: config.root })

  // ⚠️ 2026-11-28（待办 D）：**必须在 `resolveRoot` 之前装配**。
  // 指针读写就发生在 resolveRoot 里面（读指针选址 / 写回指针），
  // 装配晚了等于整段启动路径的指针故障都不留痕 —— 那正是我们要修的那个洞。
  setPointerLog((stage, detail) => diag(stage, detail))

  // R11：启动期「指针根 ≠ 配置根」可观测性（只加诊断，不改选址优先级）。
  // ⚠️ 必须在 resolveRoot 之前读指针：显式配置分支会 writePointer(resolved)
  // 回写指针，等 resolveRoot 返回再读就永远只能看到最终 root，A03 崩溃窗口
  // 现场（指针已切新根、配置还指旧根）会被彻底抹掉。
  const startupPointer = readPointer()
  const startupPointerRoot = startupPointer ? resolve(startupPointer.root) : null
  const rawConfigRoot = String(config.root ?? '').trim()
  const configRoot =
    rawConfigRoot !== '' && rawConfigRoot.toLowerCase() !== 'auto' ? rawConfigRoot : null
  // 启动期快照供 /state 暴露（只读，不随指针回写或迁移改变，语义同 rootReason）。
  config.pointerRoot = startupPointerRoot

  const resolvedRoot = resolveRoot(config.root, (m) => logger.warn?.(m))
  config.root = resolvedRoot.root
  config.rootReason = resolvedRoot.reason
  config.rootIgnoredReason = resolvedRoot.rootIgnoredReason ?? null
  // ⚠️ 2026-11-28：`serialize` 的重入留痕回调。
  // 为什么经 config 注入：`createStore` 是**模块级导出**（测试直接 import），
  // 拿不到 apply 闭包里的 `diag`。dbStore 当年也是这么解决的
  //（见 initDbStore 里的 `(level, msg) => diag(...)`）。
  // 硬约束 15：这类「写不进去」的失败不能静默 —— 没日志就等于没发生。
  config.onSerializeReentry = ({ error }) => {
    diag('state-serialize-reentry-BLOCKED', {
      message: String(error?.message ?? error),
      // 2026-12-24 修：stack[0] 是 Error 行、stack[1] 永远是 serialize 自己的栈帧，
      // 旧写法每条日志的 at 都一模一样；跳过前两帧，取真正调用方的 3 帧定位来源。
      at:
        String(error?.stack ?? '')
          .split('\n')
          .slice(2, 5)
          .map((s) => s.trim())
          .join(' | ') || null,
    })
  }
  const store = createStore(config)

  // ---- 数据库存储（v2 架构）----
  //
  // 记忆来自 SQLite，是**唯一**存储。2026-11-13 之前的 .md 时代已彻底剥离：
  // 除 policy.md（行为规则，不进数据库）外，不再读写任何记忆 .md 文件。
  //
  // ⚠️ 这里曾写着「库打不开 → 回退到旧的 .md 路径，插件照常工作」。
  //    那个回退路径已经删除了 —— 文件不再生成，回退只会读到空内容，
  //    从而无法与「真的没有记忆」区分。现在库打不开就明确告知（见注入的 else 分支）。
  //
  // 2026-11-13：dbPath 由 const 改 let，并把初始化抽成 initDbStore()。
  // 原因见 initDbStore 上方的注释（迁移后要能按新根重建）。
  let dbPath = join(config.root, 'memory.db')
  let dbStore
  let dbStoreError

  /**
   * 按当前 config.root 建立（或重建）数据库连接。
   *
   * 为什么需要"重建"而不是只改个路径（2026-11-13 遇到的 bug）：
   * createDbStore(dbPath, ...) 把 dbPath 闭在对象里，`dbStore.path` 永远
   * 返回创建时那个路径。迁移根目录后光改 config.root 是不够的 ——
   * 旧对象仍然连着旧库，于是「GUI 看着是空的，插件却在往旧库写」，
   * 用户一旦删掉旧目录，数据就真没了。
   *
   * 所以迁移完成后必须：close 旧对象 → 用新路径 createDbStore → open。
   * db-store.mjs 的 close() 已经做了 wal_checkpoint(TRUNCATE)，
   * 关闭前会把 WAL 落盘，不会丢数据。
   *
   * @returns {boolean} 是否成功连上数据库（false = 记忆库不可用）
   */
  function initDbStore() {
    dbPath = join(config.root, 'memory.db')
    try {
      dbStore = createDbStore(
        dbPath,
        {
          factsBytes: Number(config.factsBytes) || 8000,
          projectBytes: Number(config.projectBytes) || 4096,
          policyBytes: Number(config.policyBytes) || 8000,
        },
        (level, msg) => diag(`db-${level}`, msg),
      )
      // 立即打开一次，验证 schema 可读、版本兼容
      dbStore.open()
    } catch (error) {
      // R10 复查：判失败前先关掉已打开的句柄，避免 Windows 上占住
      // memory.db / -wal / -shm；close 自身失败也不能盖住原始错误。
      try {
        dbStore?.close?.()
      } catch {
        // 尽力关闭，失败忽略
      }
      dbStoreError = String(error?.message ?? error)
      dbStore = undefined
      logger.warn?.(`[dsh-memory] 记忆库不可用（文件式记忆已移除，不会回退）：${dbStoreError}`)
      diag('db-FAILED', { path: dbPath, message: dbStoreError })
      return false
    }
    try {
      const normalized = dbStore.normalizeGlobalRuleKinds?.() ?? 0
      if (normalized > 0) diag('global-rule-kind-normalized', { count: normalized })
    } catch (error) {
      // R10 复查：一次性历史数据归一失败只记诊断/告警，不否定已打开的库。
      const message = String(error?.message ?? error)
      diag('global-rule-kind-normalize-FAILED', { message })
      logger.warn?.(`[dsh-memory] 全局规则 kind 归一失败（库仍可用）：${message}`)
    }
    dbStoreError = undefined
    diag('db-ready', { path: dbPath })
    return true
  }

  initDbStore()

  /**
   * 迁移根目录之后，把数据库连接切到新位置。
   *
   * 为什么必须单独一步（2026-11-13 修的 bug）：
   * 迁移函数只搬文件、切换 root 与日志落点，**不碰数据库连接**。
   * 而 createDbStore(dbPath) 把路径闭在对象里，旧对象永远连着旧库 ——
   * 于是迁移后「GUI 看着是空的，插件还在往旧库写」，
   * 用户一旦删掉旧目录，数据就真没了。
   *
   * 顺序：先关旧连接（close 内部会 wal_checkpoint(TRUNCATE) 把 WAL 落盘），
   * 再按新 root 建立新连接。
   *
   * @param {string} nextRoot - 迁移后的新根
   * @returns {boolean} 新库是否可用
   */
  function rebindDbStore(nextRoot) {
    const from = dbPath
    // ⚠️ 2026-11-28 修（待办 X）：**`close()` 不抛错**，它把失败包成
    // `{ok:false, error}` **返回**（见 db-store.mjs 的 close()：体内 0 处 throw，
    // 正常关 / 重复关 / 坏路径三种实测都正常返回，见
    // `_dbpreview/selfcheck-db-rebind-close.mjs`）。
    //
    // 原来这里只调用、不看返回值 —— 于是那个 catch 是**恒假分支**（写得像守着
    // 失败路径，实际永远不亮），而真正的失败信号就此蒸发：
    // 旧句柄还开着（Windows 上旧目录删不掉、用户不知道为什么不让他删），
    // GUI 却照样收到 `dbRebound: true`。这是 2026-11-16 把 close() 改成
    // 「返回失败」时只改了生产端、没改消费端留下的半条命。
    let closed
    let closeThrew = false
    try {
      closed = dbStore?.close?.()
    } catch (error) {
      // 这条 catch 保留：它守的是「契约将来改成抛错」那种情况。
      // 但现在它还多了一层职责 —— 让 classifyCloseResult 知道是抛的，而不是返回的。
      closeThrew = true
      diag('db-rebind-close-FAILED', { message: String(error?.message ?? error) })
    }
    config.root = nextRoot
    const ok = initDbStore()
    // ⚠️ 顺序不能改：initDbStore() 必须在前。它会把 dbStore 覆盖成新对象，
    // 而这条日志的全部价值就是「切换之后，新库起没起来 / 旧句柄关没关掉」。
    // 摆到 initDbStore() 之前，日志里的 `to` 会指向旧路径 —— 那就是假信息。
    // （`selfcheck-db-rebind-close.mjs` 第 3 段守这个顺序，变异 M3）
    const cc = classifyCloseResult(closed, closeThrew)
    if (cc.stage !== undefined) diag(cc.stage, { from, to: dbPath, ...cc.detail })
    diag('db-rebound', { from, to: dbPath, ok, closed: cc.kind })
    return ok
  }

  /** 注入层与写入层共用的取值器（避免重复判空） */
  const getDbStore = () => dbStore
  const dbStoreExists = () => dbStore !== undefined

  // 待办 B（2026-12-03）：把诊断 sink 装配进模块级的迁移窗口缓冲。
  // 必须在这里装配而不是模块顶层 —— 那时 `diag` 还没定义完（同 setPointerLog）。
  migrateWindowLog = (stage, detail) => diag(stage, detail)

  // 根目录确定，日志落点随之确定，并补写之前的缓冲
  logDir = join(config.root, 'logs')
  flushDiag()

  diag('root-resolved', { root: resolvedRoot.root, reason: resolvedRoot.reason, logDir })

  // R11：显式配置压过指针时，如果两者不一致就留痕 + 告警，不再静默回退旧根。
  // 不自动修复、不写指针、不改 resolveRoot 的选址顺序（是否调整优先级另行决策）。
  if (startupPointerRoot !== null && !sameRootPath(startupPointerRoot, resolvedRoot.root)) {
    diag('root-pointer-config-mismatch', {
      configRoot,
      pointerRoot: startupPointerRoot,
      root: resolvedRoot.root,
    })
    logger.warn?.(
      `[dsh-memory] 启动期发现记忆根指针与配置不一致：` +
        `配置根=${configRoot ?? 'auto'}，指针根=${startupPointerRoot}，` +
        `实际使用=${resolvedRoot.root}（按配置优先；指针已回写为实际使用根，本告警引用的是启动前快照）。` +
        `若刚迁移过根目录且配置未写成功，请手动把配置里的 root 改成启动前指针根后重启。`,
    )
  }

  // A03（2026-12-28）：上次迁移若在切指针后、关窗前崩溃，把目标根里的 journal
  // 补进当前库。幂等键（旧库行 id）保证重复启动不会重复写入；没有 journal 时什么都不做。
  try {
    recoverMigrateJournal(store.root, dbStore, (stage, detail) => diag(stage, detail))
  } catch (error) {
    diag('migrate-journal-recover-FAILED', { message: String(error?.message ?? error) })
  }

  // 预建目录与 policy.md（memory.db 由数据库层自己创建）
  //
  // ⚠️ 2026-11-28 修（待办 H 第二半）：**这个 Promise 原来被直接丢弃。**
  //
  // `apply` 是同步函数，`store.ensureLayout().then(...)` 的返回值没人接 ——
  // 也就是说「目录建好了没 / policy.md 同步完了没」**没有任何地方在等**。
  // 启动窗口里若立刻有会话来写，可能抢在预建完成之前。
  // 下面 L4113 附近那句「放到下一个 tick，避免和 ensureLayout 抢同一个目录
  // 创建时机」其实就是这个未等待状态打的补丁。
  //
  // 现在把它存成 `layoutReady`：既保住 Promise 不丢，也让需要「等布局就绪」
  // 的地方有东西可 await（目前是日志与自检，将来若要串行化首写也能直接接上）。
  const layoutReady = store
    .ensureLayout()
    .then((policySync) => {
      // ⚠️ 2026-11-16：policy.md 的一次性覆盖结果在这里记日志。
      // 为什么不在 store 里记：createStore 作用域内没有 logger/diag
      //（它们定义在 apply 内），store 只做纯数据操作，由调用方决定怎么打。
      if (policySync?.written) {
        diag('policy-synced-once', {
          fromBytes: policySync.from,
          toBytes: policySync.to,
        })
        logger.info?.(
          `[dsh-memory] policy.md 已按本版规则覆盖一次（${policySync.from} → ${policySync.to} 字节）`,
        )
      } else if (policySync?.error) {
        diag('policy-sync-failed', { message: policySync.error })
        logger.warn?.(`[dsh-memory] policy.md 同步失败（不影响启动）：${policySync.error}`)
      }
      // ★ 2026-12-04：权限收窄的结果在这里留痕（createStore 里不能直接记）。
      //   只在**没达到预期**时记 —— 成功不刷屏，失败必须看得见。
      //   ⚠️ 只记日志，**不影响启动**（权限是加固，不是前提）。
      const permIssues = store.permsReport?.() ?? []
      if (permIssues.length > 0) {
        diag('dir-perms-degraded', { items: permIssues })
        logger.warn?.(
          `[dsh-memory] 记忆目录权限未能完全收窄（不影响使用）：` +
            permIssues.map((x) =>
              `${x.status}${x.reason ? '/' + x.reason : ''}` +
              `${x.detail?.rollback ? '/rollback=' + x.detail.rollback : ''}` +
              `${x.detail?.restored !== undefined ? '/restored=' + x.detail.restored : ''}`,
            ).join(', '),
        )
      }
      // R09 复查：重试/回读成功（APPLIED + detail）也要进生产日志，不刷正常成功。
      const permRecovered = store.permsRecovered?.() ?? []
      if (permRecovered.length > 0) {
        diag('dir-perms-recovered', { items: permRecovered })
      }
      // ★ 2026-12-14（J2）：`policy.md` 缺失后被**模板**重建了 → 必须留痕。
      //
      // 这是「用户的规则文件没了」这件事在日志里**唯一**的现场：
      // 在此之前，重建是静默的，日志里只剩每 5 分钟刷屏的
      // `heartbeat-parse-failed`（`readHeartbeat` 报 ENOENT），
      // 从任何一行都看不出「policy.md 已经不在了、现在是模板」。
      //
      // ⚠️ 措辞纪律（别粉饰）：重建的是 `POLICY_TEMPLATE` 模板，
      //    **不是**用户原来那份。用户手写的规则、收尾语回不来 ——
      //    `policy.md` 的内容不在 `memory.db` 里，删文件这条路也不会产生
      //    `policy.md.pre-sync`（那只在升级同步覆盖时才有）。
      //    日志必须让人一眼看出「现在这份是模板、原稿没了」，
      //    **不能**写成「已恢复」。
      if (store.policyRebuilt?.() === true) {
        diag('policy-recreated-from-template', {
          root: store.root,
          bytes: Buffer.byteLength(POLICY_TEMPLATE, 'utf8'),
          // 原稿不可恢复是事实，写进字段里，避免后人以为「有备份可捞」
          originalsRecoverable: false,
        })
        logger.warn?.(
          `[dsh-memory] policy.md 不见了，已用**模板**重建（${Buffer.byteLength(POLICY_TEMPLATE, 'utf8')} 字节）。\n` +
            `⚠️ 这是模板，不是你原来那份：手写的规则/收尾语**没有备份、回不来**` +
            `（policy.md 的内容不在 memory.db 里，删文件也不会产生 .pre-sync 备份）。\n` +
            `要改回你的规则，请到「大肥鱼的梦」面板重新填写，或直接编辑 ${store.paths.policy}。`,
        )
      }
      return policySync
    })
    .catch((error) => {
      logger.warn?.(`[dsh-memory] 初始化失败：${error?.message ?? error}`)
      diag('layout-FAILED', { message: String(error?.message ?? error) })
      return null
    })

  // ---- 启动自检：记忆目录是否真的可写 ----
  //
  // 背景（2026-11-11 实际踩到的）：
  // 记忆根目录通常在工作区之外（工作区 D:\workspace\<项目>，
  // 记忆 <旧记忆根>）。DSH 的文件沙箱在 workspace-write 模式下
  // 只允许写会话工作区，于是：
  //   - 插件自己的写入（情绪、日志、ensureLayout）：正常，不经过沙箱
  //   - 模型用 write / edit 记流水：被拒，或者弹提权请求
  // 插件自己的写入没问题，所以这个故障极难察觉 —— 直到别的项目真正去写。
  //
  // ⚠️ 这条自检只能证明「本进程能写」，不能直接证明「模型工具能写」：
  // 沙箱是在工具执行路径上生效的，不拦插件进程。所以它抓得到
  // 「目录不存在 / 权限不足 / 路径非法」，抓不到「沙箱拦截」。
  // 沙箱拦截的可靠信号是：日志里出现 write 工具失败，或用户反馈「要提权」。
  // 这里做的是「把该改的配置写清楚」，而不是「自动修复」——
  // 插件无权也不该放宽自己的沙箱。
  const checkWritableRoot = () => {
    // ★ 2026-12-14（J7）：探针逻辑抽到模块级 `probeRootWritable()`，
    //   与 `runHealthCheck` 的 `root:writable` 项共用**同一份实现**。
    //   理由写在那个函数的 doc 注释里：两处各写一遍，迟早出现
    //   「日志说不能写、health 说能写」这种自相矛盾的现场。
    const probe = probeRootWritable(store.root)
    if (probe.ok) {
      diag('writable-check', { root: store.root, ok: true })
      return true
    }
    const message = probe.message
    const hint =
      `记忆目录不可写：${store.root}（${message}）\n` +
      `如果模型用 write 记录时被拒或弹提权，通常是 DSH 文件沙箱拦的。` +
      `在 profile 的 cordis.patch.yml 里加：\n\n` +
      `- id: sandbox-policy\n` +
      `  config:\n` +
      `    additionalWritableRoots:\n` +
      `      - '${store.root}'\n\n` +
      `改完需要重启 DSH。迁移记忆目录后也要同步改这里。`
    logger.warn?.(`[dsh-memory] ${hint}`)
    diag('writable-check', { root: store.root, ok: false, message })
    return false
  }
  // 放到下一个 tick，避免和 ensureLayout 抢同一个目录创建时机
  //
  // ⚠️ 2026-11-28 修（待办 Y）：原来是裸调用 `setTimeout(checkWritableRoot, 1500)`。
  // 后果：返回值没接 → 既不能 `unref()`，也没有卸载函数去 `clearTimeout`；
  // 插件卸载 / 热重载后它**仍会触发一次**，而且 `checkWritableRoot` 会**写探针文件**。
  // 照抄同文件 `probeSidebar` 的现成三件套（定时器三件套的样板）。
  const writableTimer = setTimeout(checkWritableRoot, 1500)
  writableTimer.unref?.()
  ctx.effect(() => () => clearTimeout(writableTimer), 'dsh-memory: writable probe')

  // ---- 增强功能（2026-12-18）：装载时读一次配置 ----
  //
  // 用户选定「重启后生效」：这里只读一次，section 只在开启时注册；
  // 拨动开关只写 enhancements.json，运行中的提示前缀不变。
  const enhancementsPath = () => store.paths.enhancements
  const readEnhancementsConfig = () =>
    readEnhancementsState(() => readCached(enhancementsPath()), parseJson)
  const enhancementsAtMount = readEnhancementsConfig()
  const batchToolCallsAtMount = isBatchToolCallsEnabled(enhancementsAtMount.config)
  // 当前进程里 section 是否真的注册成功（不是「配置说开」）。
  // 注册抛错时如实报告 effective=false，否则 GUI 会显示「已开启」，
  // 而实际零注入。
  let batchToolCallsEffective = false
  let batchToolCallsSectionError = null
  if (enhancementsAtMount.corrupt) {
    diag('enhancement-config-corrupt', {
      path: enhancementsPath(),
      message: enhancementsAtMount.error ?? '',
    })
  } else if (enhancementsAtMount.error) {
    diag('enhancement-config-read-failed', {
      path: enhancementsPath(),
      message: enhancementsAtMount.error,
    })
  }

  // 只注册系统提示段，不往对话插消息、不注册工具。
  // 关闭时连注册都不做 —— 零注入、零 token。
  if (batchToolCallsAtMount) {
    ctx.effect(() => {
      try {
        const dispose = ctx.systemPrompt.section({
          name: 'fatfish:batch-tool-calls',
          order: 9500,
          // PTC 模式只允许 run_code 直接调用，传统并发文案不注入（按会话预设返回空串）。
          text: (assembleCtx) =>
            buildBatchSectionTextForPreset(resolveAgentPreset(assembleCtx?.agent)),
        })
        batchToolCallsEffective = true
        batchToolCallsSectionError = null
        return dispose
      } catch (error) {
        batchToolCallsSectionError = String(error?.message ?? error)
        diag('enhancement-section-FAILED', {
          message: String(error?.message ?? error),
        })
        logger.warn?.(
          `[dsh-memory] 增强功能提示段注册失败：${String(error?.message ?? error)}`,
        )
      }
    }, 'dsh-memory: batch-tool-calls section')
  }

  // ---- 增强功能②：隐藏 wait_agent（2026-12-24）----
  //
  // 用 DSH 原生的 `tools.restrict({ deny: ['wait_agent'] })` 把 wait_agent
  // 从该 agent 的工具表隐藏（效果等同未注册；run_code 程序绑定同样生效；
  // 限制随 agent scope 自动解除）。不注册工具、不写系统提示、不碰宿主内部 API。
  // 与 batchToolCalls 一样只在装载时读一次配置；关闭时零操作
  // （不 inject、不挂事件监听、不 diag）。
  const disableWaitAgentAtMount = isDisableWaitAgentEnabled(enhancementsAtMount.config)
  // 当前进程里限制是否真的挂上了（2026-12-24 P2-2：初值必须为 false，
  // 只有 agents 服务注入就绪且本轮零失败才置 true —— 否则 ctx.inject 未回调 /
  // 服务缺失时会因为「没抛错」误报 effective=true 与 health OK）。
  let disableWaitAgentEffective = false
  let waitAgentScopeReady = false
  let disableWaitAgentError = null
  // agent -> `tools.restrict()` 返回的释放函数；卸载时统一释放。
  const waitAgentMasks = new Map()
  let waitAgentToolHintLogged = false
  /**
   * 给单个 agent 挂上 wait_agent 限制（幂等）。
   *
   * ⚠️ 任何异常都必须吞掉并记录，绝不向上抛：本函数在 `agent/created`
   * 监听器里同步调用，监听器抛错会让整个会话创建失败。
   */
  const restrictWaitAgent = (agent) => {
    if (!disableWaitAgentAtMount) return
    if (agent === null || agent === undefined) return
    if (waitAgentMasks.has(agent)) return
    try {
      const tools = agent.ctx?.get?.('tools')
      if (tools === undefined || typeof tools.restrict !== 'function') {
        throw new Error('agent.ctx.get("tools").restrict 不可用')
      }
      const off = tools.restrict({ deny: ['wait_agent'] })
      if (typeof off !== 'function') {
        throw new Error('tools.restrict() 没有返回释放函数')
      }
      waitAgentMasks.set(agent, off)
      // P2-2：deny 按宿主契约接受不存在的工具名（DSH 若把 wait_agent 改名会静默无效）。
      // 只在支持 tools.get() 时查一次并记提示，绝不判失败 —— 有些预设本来就不含 wait_agent。
      if (!waitAgentToolHintLogged && typeof tools.get === 'function') {
        try {
          if (!tools.get('wait_agent')) {
            waitAgentToolHintLogged = true
            diag('enhancement-wait-agent-tool-absent', {
              hint: 'deny 目标 wait_agent 未在当前工具注册表出现（当前预设未提供，或宿主已改名）',
            })
          }
        } catch {
          /* 查询工具表失败不影响已挂上的 restrict */
        }
      }
      // 失败是进程级 sticky，直到重启；成功不能把之前的失败抹掉。
      // 因此成功分支只登记释放函数，不改 disableWaitAgentEffective /
      // disableWaitAgentError（effective=true 只由下方 agents 注入完成后统一确认）。
      //
      // 清理改用 agent 自己的 ctx（2026-12-24，A3）：agent 销毁时随 scope
      // 释放，不再依赖插件的 `agent/disposed` 监听。清理登记失败只记 diag，
      // 绝不能让「清理登记失败」反过来把已经成功的 restrict 判成失败。
      try {
        agent.ctx.effect(
          () => () => {
            waitAgentMasks.delete(agent)
          },
          'dsh-memory: wait-agent mask entry',
        )
      } catch (cleanupError) {
        diag('enhancement-wait-agent-cleanup-FAILED', {
          message: String(cleanupError?.message ?? cleanupError),
        })
      }
    } catch (error) {
      disableWaitAgentEffective = false
      disableWaitAgentError = String(error?.message ?? error)
      diag('enhancement-wait-agent-FAILED', { message: disableWaitAgentError })
      logger.warn?.(`[dsh-memory] 隐藏 wait_agent 失败：${disableWaitAgentError}`)
    }
  }
  if (disableWaitAgentAtMount) {
    ctx.effect(
      () => () => {
        for (const off of waitAgentMasks.values()) {
          try {
            off()
          } catch {
            /* 释放失败不影响插件卸载 */
          }
        }
        waitAgentMasks.clear()
      },
      'dsh-memory: wait-agent masks',
    )
    // 装载时已在线的 agent 补挂（`agent/created` 只覆盖之后新建的）。
    ctx.inject(['agents'], (scope) => {
      try {
        const list = scope?.agents?.list?.()
        if (!Array.isArray(list)) throw new Error('scope.agents.list() 未返回数组')
        waitAgentScopeReady = true
        for (const agent of list) restrictWaitAgent(agent)
        if (disableWaitAgentError === null) disableWaitAgentEffective = true
      } catch (error) {
        disableWaitAgentEffective = false
        disableWaitAgentError = String(error?.message ?? error)
        diag('enhancement-wait-agent-FAILED', { message: disableWaitAgentError })
      }
    })
  }

  // ---- L0 注入层：记忆内容 + 使用协议 ----
  //
  // 全部是纯文本，走 system prompt 的 context 字段，不进入 tools 数组。
  // 这是刻意的：工具 schema 会被某些反代/中转通道拒绝（实测 workbuddy 通道
  // 会直接 400，导致整个会话发不出请求），而 system 文本任何 OpenAI 兼容
  // 接口都必须支持。所以「让模型知道有记忆、知道怎么用」靠注入完成，
  // 实际读写交给模型已有的 write / read / grep / edit。
  ctx.effect(() => {
    const dispose = ctx.systemPrompt.context({
      name: 'plugin:dsh-fatfishdream-memory',
      order: 300,
      text: (assembleCtx) => {
        try {
          const cwd = assembleCtx?.agent?.session?.header?.cwd
          const state = readStateSync(store)
          const resolved = store.resolveProjectKey(cwd, state)
          const parts = []
          // ⚠️ 注入与检索一律用 **scope**（记忆名），不是 key（目录名）。
          // 工作区改名只改 scope，目录名可能还是旧的 ——
          // 用 key 会让人以为「改名后项目结论空了」。
          const projectName = resolved?.scope

          // ---- 全局段 ----
          //
          // 2026-11-13 起唯一数据源是 SQLite。
          // 数据库不可用时不再回退读 .md（那些文件已不再生成），
          // 而是明确告知「库打不开」，避免与「真的没有记忆」混淆。
          const dbStore = getDbStore()
          if (dbStore) {
            try {
              renderFromDb(dbStore, projectName, parts)
            } catch (dbError) {
              diag('inject-db-FAILED', { message: String(dbError?.message ?? dbError) })
              parts.push(`## ⚠️ 记忆库读取失败\n${String(dbError?.message ?? dbError)}\n本轮没有注入记忆。`)
            }
          } else {
            // 数据库打不开时才走这里。旧的 .md 回退路径已移除 ——
            // 既然文件式记忆已移除，读它们只会得到空内容，
            // 悄悄返回「无记忆」将无法与「真的没有记忆」区分，所以必须明说。
            parts.push(
              `## ⚠️ 记忆库不可用\n` +
                `本插件只使用 SQLite（<root>/memory.db）。\n` +
                `本轮没有注入任何记忆结论 —— 这不代表记忆丢了，是数据库没打开。\n` +
                `请检查 <root> 下的 memory.db 是否存在、以及 DSH 日志里的 [db-FAILED]。`,
            )
          }
          return finishInjection(parts, config, projectName)
        } catch (error) {
          // A07：以前直接 return ''，整段记忆（含使用说明）静默消失，
          // 模型完全不知道记忆通道坏了。现在必须留 diag 并返回最小声明段。
          const message = String(error?.message ?? error)
          diag('inject-FAILED', { message })
          logger.warn?.(`[dsh-memory] 注入失败：${message}`)
          return (
            `## ⚠️ 记忆注入失败\n` +
            `${message}\n` +
            `本轮没有注入任何记忆结论 —— 这不代表记忆丢了，是本次注入路径异常。\n` +
            `请检查 DSH 日志里的 [inject-FAILED]。\n\n` +
            // R18-A07：损坏态也要留下 usageLines 的写流水指引，
            // 否则当轮模型完全不知道怎么把这一轮记进库（硬约束 15）。
            `## 写流水（降级指引，来自 usageLines）\n` +
            `回复前执行 \`& .\\.dsh-fatfishdream-memory\\log.ps1 "一句话结论"\`；` +
            `cwd 必须是**已登记**项目的目录；` +
            `脚本不存在时才退回 POST $env:DSH_WEB_URL/api/dsh-memory/log（cwd / sessionId 必带）；` +
            `**绝不能** write / edit / pwsh 碰 memory.db。`
          )
        }
      },
    })
    // 供健康自检用：注入器一旦注册成功就置位。
    // 注意这里只证明「注册了」，不证明每轮真的被调用 ——
    // 后者要靠实际观察注入段是否出现在上下文里。
    injectedPrompt = true
    return () => {
      injectedPrompt = false
      dispose?.()
    }
  })

  /**
   * 从数据库渲染注入内容。
   *
   * 段落划分与旧版保持一致，但多了「路由表」——
   * 它是模型知道「记忆里有什么、该去哪儿查」的唯一线索。
   */
  function renderFromDb(dbStore, projectName, parts) {
    // 全局偏好
    const facts = dbStore.factsTextSync(Number(config.factsBytes) || 8000)
    if (facts.text.trim() !== '') {
      const used = Buffer.byteLength(facts.text, 'utf8')
      const b = Number(config.factsBytes) || 8000
      parts.push(
        facts.truncated
          ? `## 全局结论\n⚠️ 超预算已截断（${used}/${b} 字节），其余仍在库里，不要重复补写。`
          : `## 全局结论<!-- 用量 ${used}/${b} 字节 -->`,
      )
      parts.push(facts.text.trim())
    }

    // 全局规则：仍来自 policy.md（行为规则要求每轮必达，与偏好分账）
    const policy = store.policyTextSync(Number(config.policyBytes) || 8000)
    if (policy.text.trim() !== '') {
      const used = Buffer.byteLength(policy.text, 'utf8')
      const b = Number(config.policyBytes) || 8000
      parts.push(
        policy.truncated
          ? `## 全局规则\n⚠️ 超预算已截断（${used}/${b} 字节），其余仍在 policy.md，不要重复补写。`
          : `## 全局规则<!-- 用量 ${used}/${b} 字节 -->`,
      )
      // ★ 2026-11-19 实验：给「写流水」那一行加递增序号，强制它每轮 cache miss。
      //
      // ## 为什么做这个实验
      //
      // 实测（2026-11-19，433 个 step）：84.8% 的 step miss < 2000 token，
      // 说明注入段**一直命中缓存**。而 `policy.md` 那条「立即执行 log.ps1」
      // 也在命中区里 —— 模型拿到的是「算好的旧状态」，不是每轮重新读一遍。
      //
      // 用户假设：**规则是 cache miss 时才真正"新鲜"**，命中时它只是背景。
      // 本实验让那一行每轮字节都不同（追加不可见分隔符 + 递增序号），
      // 使它必然未命中，从而可以观察「写了流水」的概率是否变化。
      //
      // ## 成本（实测口径，不是估算）
      //
      // 本会话 433 step，若每 step 多 2000 miss → +866,000 tokens
      // → 按 1 元/M 计 **约 0.87 元**。这是上限，实际更低。
      //
      // ## 怎么关掉
      //
      // 把 `POLICY_INJECT_SEQ` 改成 `false` 即可（下面所有逻辑原样保留）。
      const seqText =
        POLICY_INJECT_SEQ && injectSeqEnabled()
          ? appendInjectSeq(policy.text.trim(), nextInjectSeq())
          : policy.text.trim()
      parts.push(seqText)
    }

    // 项目段
    if (projectName) {
      // B06：展示名与查询值分开处理。
      //   · 标题里显示的是 Markdown 文本：反引号会开启代码段、`<`/`>` 会开启或
      //     提前闭合 HTML 注释（如 `-->`）、`&` 会被当实体 —— 一律转成 HTML 实体，
      //     渲染后仍是原名，但不会破坏 Markdown 结构。
      //   · 查询示例里的 scope 是 URL 参数：必须 encodeURIComponent，
      //     否则 `R&D` 会被解析成 `scope=R` + `D`、`#` 截断、`+` 变空格。
      const scopeLabel = String(projectName)
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\u0060/g, '&#96;')
        .replace(/\\/g, '&#92;')
      const scopeQuery = encodeURIComponent(projectName)
      const proj = dbStore.projectTextSync(projectName, Number(config.projectBytes) || 4096)
      if (proj.text.trim() !== '') {
        const used = Buffer.byteLength(proj.text, 'utf8')
        const b = Number(config.projectBytes) || 4096
        const percent = Math.round((used / b) * 1000) / 10
        let header
        if (proj.truncated) {
          header =
            `## 项目结论（${scopeLabel}）\n` +
            `⚠️ 内容超预算已截断（${used}/${b} 字节）。` +
            `首尾都保留了（最新在前者末尾），中间有省略 —— 不要重复补写。`
        } else if (percent >= 80) {
          header =
            `## 项目结论（${scopeLabel}）<!-- 用量 ${used}/${b} 字节 · ${percent}% -->\n` +
            `⚠️ 已用 ${percent}%，接近上限。再加可能被挤掉 —— 把经验迁到流水、或把过时条目标 stale。`
        } else {
          header = `## 项目结论（${scopeLabel}）<!-- 用量 ${used}/${b} 字节 · ${percent}% -->`
        }
        parts.push(`${header}\n${proj.text.trim()}`)
      }

      // 路由表：告诉模型记忆里有哪些主题、去查什么
      const routes = dbStore.routeTable(projectName)
      if (routes) {
        // ⚠️ 2026-11-13 修正：这段原本写「你也没有检索工具」，是错的。
        //    通道一直是通的（webServer 有 /api/dsh-memory/search），
        //    只是被这句话劝退了。索引本来就是「去哪儿查」，那就得给出查的路。
        // 2026-11-14 精简：完整查法在下面的「记忆使用说明」里，这里只留一句指路，
        //    避免同一段指引在注入里出现两遍（每轮多付约 100 token）。
        parts.push(
          `## 记忆索引<!-- 这里不是结论，是「去哪儿查」 -->\n` +
            `按主题分布（不含正文）。查具体内容：\`search?q=<关键词>&scope=${scopeQuery}\`（scope 必带）。\n${routes}`,
        )
      }
    }
  }

  /**
   * 统一收尾：拼上「记忆使用说明」，加标题。
   *
   * 为什么说明放在最后而不是最前：
   *   说明是稳定文本，放在末尾对 prefix cache 更友好（前面的记忆内容会变）。
   */
  function finishInjection(parts, config, projectName) {
    const dbMode = dbStoreExists()
    // 当前项目名：多项目并发时**不能靠服务端猜**，直接把真实值写进注入让模型照抄。
    // 2026-11-14 修：原先 /search 用 lastSessionCwd 推断默认项目，
    // 多会话并发时「最后活跃的项目」会覆盖，导致 A 项目查到 B 项目的记忆。
    // ⚠️ 不要回退成 '<当前项目名>' 这类占位符 —— 模型会照抄它去查一个
    //    不存在的项目，返回 0 条且不报错（静默失败）。为空就走「未登记」分支。
    const scopeHint = projectName || ''
    // B06：查询示例里的 scope 必须 URL 编码（R&D → R%26D、# → %23、+ → %2B、
    // 反引号 → %60）。这里只影响示例文本，真正的 scope 名仍是原始值。
    // 使用说明（精简版）。
    //
    // 设计原则：**只写「必须做对的那几个动作」**。
    // 2026-11-13 经验：原版 2544 字节，砍到 800 以下仍有全部可执行信息 ——
    // 被删掉的都是解释（为什么这样设计、fact/note 的完整判断树、人称规范示例），
    // 那些「写的时候才需要」，不必要每轮占着注意力。
    // 人称规范改由后端 checkPersona 兜底：写错不阻止保存，GUI 会标出来。
    const usageLines = dbMode
      ? [
          // ★ 2026-11-13 大改：从 56 行 / 3397 字节压到 6 行。
          //   原来把「怎么分类、开发日志 vs 技术讨论、什么时候记、流水要短」
          //   全部塞进每轮注入 —— 那些是「写的时候才查」的东西，
          //   却每轮都占着上下文。已全部迁到 policy.md 的非注入「记忆使用说明」小节。
          //   注入里只留「不做就会出错」的动作：标记语法、不许碰库、topic 要求。
          //
          //   另一处修正：删掉所有 /memory search 字样。那是**用户**在输入框敲的
          //   斜杠命令，写进模型注入等于教模型把检索甩回给用户。查不到就说没记住。
          //
          // ★ 2026-11-14 二次精简（544 → 约 325 token/请求）：
          //   删的是「解释 + 与 policy.md 重复的段落」，不是约束本身。
          //   改这里必须保留这些**事故防线**，否则会出现静默失效：
          //     - 参数同一行、顺序固定（写反会丢 summary）
          //     - 绝不能碰 memory.db（会损坏库）
          //     - scope 必带（否则 400）、端口读环境变量
          //     - 「必须先查」四类触发条件（否则模型会说"我没记住"而不去查）
          //     - summary=1 两段式、不去重、查不到就说没记住
          //   自检：_dbpreview/verify-injection-consistency.mjs 与
          //         _dbpreview/selfcheck-injection-wording.mjs 断言了上面这些词。
          // ⚠️ 2026-11-18：标题改成「一行脚本」。下面正文早已改成脚本优先，
          //    标题却还写着「用 HTTP 接口」—— 标题与正文不一致会让人（和模型）
          //    只读标题就以为要手拼参数。**改正文时必须连标题一起改。**
          '## 写流水：一行命令（2026-11-18 起）',
          // ★ 2026-11-16 大改：写入通道从「正文标记」换成「pwsh POST」。
          //
          // 用户定调：「占屏和闪，是同一件事的两种状态」。
          // 标记只要进了正文，界面上就只剩两种结局 —— 不擦（永久占屏，
          // 挡住正文）或擦（先流式显示再消失 = 闪）。擦除器写得再好也治不了根。
          // 所以让标记**根本不进正文**。
          //
          // 附带的收益：标记不再留在会话上下文里（一条 400 字标记约 300 token），
          // 谈 10 轮就是 3000 token 的纯开销，现在这笔开销归零。
          //
          // ⚠️ 标记通道**没有删**，是兜底：HTTP 不通（端口变、接口挂）时仍可以
          // 退回写标记，插件照样解析入库。两条通一条就够。
          //
          // ★ 2026-11-17 重写：「每轮必做」→「一个可以调用的动作」。
          //
          // 用户定调（原话）：「让写流水成为『我可以做的一件事』，而不是一条规则」。
          //
          // ## 为什么要改（有源码支撑，不是感觉）
          //
          // v1（chidaic/dsh-light-memory）注册了 `memory_append` **工具**，
          // 一次调用只传 `content` 一个参数，而且它出现在每轮请求的 `tools` 数组里
          // —— 是「候选动作」的一部分。
          //
          // 本插件因硬约束 1 不能注册工具，只能手写 HTTP 命令：六个参数、
          // 其中三个有格式要求。实测漏记率 56%（156 轮里 88 轮没写），
          // 且「纯分析型轮次」漏得最狠（03-04 点 archive/logs 比值 22.8 / 24.2）。
          //
          // ## 改动要点
          //
          // ① 给这件事**起名字**（`写流水`），让人读起来像动作而不是纪律；
          // ② 命令**缩到最短**：只传 text + cwd，topic/summary 由服务端补默认值
          //    （见 /log 路由里 `topicFinal` 与 `summary-derived` 那两段）；
          // ③ 措辞从「必须」改成「回复前做一次」，并**给出可判断的时机**。
          //
          // ⚠️ 不要删掉 cwd 和 sessionId：
          //    · cwd —— 不传会按进程 cwd 解析 scope，实测会写到 `desktop` 这种错项目里；
          //    · sessionId —— 不传流水照样写进去，但 writeFailStreak 会认为「本轮没写」，
          //      连续 2 轮后误报。两者都是**静默**出错，所以宁可命令行长一点。
          // ★ 2026-11-18：**改成「一行脚本」，长命令降为兜底**。
          //
          // ## 为什么改（有对照组，不是感觉）
          //
          // 用户配置的「每轮收尾语」—— 一句固定文字 —— 从未漏过一次
          // （用户原话：「收尾语设定后 在程序正常的情况下 我没见过一次遗漏的」）。
          // 而同一套注入里的「写流水」实测漏 58%。
          //
          // 差别不在意愿，在**决策数量**：
          //   收尾语 = 0 个决策（文字固定）
          //   写流水 = 6 个决策（想内容 / 压 150 字 / 选 topic / 写 summary /
          //                      拼 JSON / 记住两个必填参数）
          //
          // 脚本把这六个压成**一个**：括号里说一句什么。
          // `cwd` / `sessionId` / JSON 编码 / POST 方法 / Content-Type
          // 全部固化在脚本里（见 `WORKSPACE_LOG_PS1`）。
          //
          // ## 为什么保留长命令
          //
          // 脚本是懒创建的：只有该工作区发生过一次会话、且 `agent/created`
          // 跑过之后才有。新工作区的**第一轮**可能还看不到它。
          // 所以长命令必须留着 —— 但明确标注为「没有脚本时才用」，
          // 避免模型在两条路之间犹豫（犹豫也是一种决策成本）。
            `**写流水**（一个动作）：回复用户之前调用一次 → ` +
              `pwsh 里执行 \`& .\\.dsh-fatfishdream-memory\\log.ps1 "一句话结论"\`。` +
              `括号里那句是**唯一要想的事**（正文 ≤150 字，最多 5 行）；` +
              `cwd / sessionId / topic / summary 全部由脚本和服务端补，不用你操心。` +
              `cwd 必须是**已登记**项目的目录（未登记会被拒绝）。` +
              `**脚本不存在时**（新工作区首次对话可能还没生成）才退回长命令：` +
            `\`Invoke-RestMethod -Method Post "$env:DSH_WEB_URL/api/dsh-memory/log" -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes((@{text='本轮正文';cwd=(Get-Location).Path;sessionId=$env:DSH_SESSION_ID} | ConvertTo-Json)))\`` +
            `（**省掉 cwd 会写错项目，省掉 sessionId 会被误判成没写**，这两个必带）。` +
            `写什么：**对话本身就是有意义的事情**。`,
          // ★ 2026-11-17 17:14：**注入轻量化**（用户定「只做兜底，注入可以更轻」）。
          //
          // ## 删掉了什么
          //
          // 原来注入末尾还有一节 `## 每轮都要记（和心跳同一级）`，约 450 字节，
          // 内容与这里**重复**（同一份命令、同一套参数说明）。
          // 现在整节删除，「写什么」和「正文 ≤150 字」两句并入上面这一行。
          //
          // ## 为什么现在敢删
          //
          // 因为**兜底机制已经可靠**（2026-11-17 实测）：
          //   · 阈值 1：本轮没写就提醒，一轮都不放过
          //   · 防循环闸门：每轮最多 steer 一次
          //   · 成本约 ¥0.02/轮，可忽略
          //
          // 而那一节的**实际效果是 0**：实测 turn 70–80 连续 11 轮，
          // 主动写 0 次、全部靠兜底补写。既然它没产生行为，留着只是每轮
          // 多花 450 字节上下文 —— 删掉是净收益。
          //
          // ## 保留了什么（别顺手删）
          //
          // 命令、参数、必带项、标记禁令**全部保留** ——
          // 删的只是「每轮都要记 / 必做 / 不跳轮」这类**催促语**，
          // 不是「怎么写」。兜底提醒只说「该写了」，不会教参数格式。
          //
          // ⚠️ 2026-11-16 修：原来这里写 `sessionId='<会话id>'`，
          // 而模型**并不知道自己的会话 id** —— 只能猜或干脆不传。
          // 不传的后果是 `streakCleared` 永远为 false，连续 2 轮后会误报
          // 「你忘了写流水」。实测确认 `$env:DSH_SESSION_ID` 就在环境中
          // （如 `session-20d208a0-...`），所以直接用它，不要写占位符。
          // `cwd` 同理用 `(Get-Location).Path`，比手写路径更不容易错。
          '**不要在回复正文里写标记** —— 那是占屏和闪烁的来源。标记通道仍在，但只在 HTTP 不可用才用。',
          // 退化路径仍要保留「空行」这条约束，而且**必须保留原因** ——
          // 只写「不要写空行」没人会照做；写了「会留空段」才知道违反的后果。
          '退化到标记时：`<!--mem-log topic=… summary=… keywords=…` 换行写正文、`-->` 单独收尾；参数顺序固定，写反会静默丢摘要；**正文不要写空行**（擦掉后每个空行留下一个空段，界面底部会空一块）。',
          // ★ 2026-11-16 加：正文别写空行（用户实报「最下面空出一大块」的成因）。
          //
          // 机制：标记在流式输出时以原文短暂可见，擦除器要等「静止 400ms」才擦。
          // 擦完文字后，标记里的**每个空行都会变成一个空段落**，仍占行高与段间距。
          // 实测最近 8 条流水：每条 1~5 个空行、合计约 120~320px —— 就是那块留白。
          //
          // 注意：走 HTTP 通道后这条对主路径不再适用（正文里没有标记了），
          // 但它仍是**退化路径**的约束，所以保留在上一行里，不再单占一行。
          'topic 传了必须是 14 类之一（写错会被拒收）；summary、topic 不传由脚本/服务端补。只写流水 —— 规则与画像由用户在 GUI 维护，**不要写**。',
          '**绝不能** write / edit / pwsh 碰 memory.db —— 会损坏数据库（走上面的接口）。',
          // ★ 2026-11-16 用户纠正：「用户不是非要在做工作的时候才来找你说话，
          // 有时候就仅仅是想要闲聊」。
          //
          // 旧判据只问「下一个会话的我少走一次弯路吗」—— 那是**技术价值**，
          // 闲聊永远不满足，于是永远不记。实测当天漏 12+ 轮，两次触发
          // write-fail-reminder 都在「讨论规则」这种看起来没产出的轮次。
          //
          // 2026-11-16 用户最终定调：「不再加判断什么时候要记录」。
          // 任何判据都会变成省略的理由，所以整条去掉 —— 只留「每轮都记」。
          '## 查记忆：用 pwsh 请求本机接口（注入里没有正文）',
          `\`$env:DSH_WEB_URL/api/dsh-memory/search?q=<关键词>&scope=${encodeURIComponent(scopeHint)}\`；` +
            'scope 必带（否则 400），端口每次启动都变，必须读环境变量。',
          // ★ 2026-11-17 补字段名（实盘踩到）：摘要模式返回的摘要字段叫
          //   `excerpt`，**不是** `summary` —— 顶层那个 `summary` 是布尔值，
          //   只表示「这是摘要模式」。我按 `hit.summary` 去读，得到空，
          //   于是判「记忆里没有这条」，转去重跑数据重建了一遍。
          //   数据一直都在，只是没人告诉模型该读哪个字段。属「信息齐全但没教怎么读」。
          '先加 `&summary=1`（3 条约 100 token）；摘要字段是 `excerpt`（不是 summary），确认相关再按 id 取全文：`entry?id=<id>&table=<table>`（table 用摘要里的字段）。',
          // 2026-11-14 补：只写「怎么调用」不够，实盘出过两个坑——
          //   ① 模型按 search 的字段名去读 archive，读 `.hits` 得到 undefined，
          //      于是判「搜不到」；真正字段是 `rows`。
          //   ② 不知道两者分工，结论层搜不到就收工，不去翻原文层。
          '**两个入口分工不同**：`search` 只搜结论层（流水/规则/画像），字段 `hits`；',
          `\`archive?scope=${encodeURIComponent(scopeHint)}&q=<关键词>\` 搜**原文层**（含没整理进流水的整段对话），` +
            '字段 **`rows`**（不是 hits），分页 `limit/offset`。',
          '结论层搜不到 ≠ 没发生过 —— 原文往往只在 `archive` 里，记得翻。',
          // ★ 2026-11-15 隔壁项目实盘补（用户带回的缺陷 1+2，合并成一句）：
          //
          //   缺陷 1（role）：用户问「我们之前讨论过吃吗」，模型查 archive 看到
          //   assistant 那大段自己的回答，答成「我们双向讨论过」。
          //   真相是：archive 每行都带 `role`（user / assistant），
          //   **assistant 那一侧就是模型自己说的**，不能当成「我们讨论过」。
          //   数据一直是够的（listArchive 返回 id/ts/scope/role/text/session_id/turn/step），
          //   缺的只是这一句提示 —— 属「信息齐全但没教怎么读」。
          //
          //   缺陷 2（自证）：`search` 命中的 `logs` 也是模型自己整理的结论，
          //   拿它证明「讨论过 X」等于用自己写的东西证明自己。
          //   要证明用户说过什么，只能看 archive 里 role=user 的行。
          //
          //   两句合成一句，因为它们指向同一个事实：**logs 和 assistant 原文都是自述**。
          //
          // ★★ 2026-11-17 00:00 修正（同工作区多会话，实盘误判一次）：
          //
          //   旧句是「assistant 那侧就是你自己说的」—— 它在**单会话**下对，
          //   但同工作区里可以有**多个会话并发**（同一 scope、同一份 memory.db、
          //   共用同一个显示名），于是 assistant 行可能来自**另一个会话的「我」**。
          //
          //   实盘经过：用户在这个会话问「看你答不答应」，我去 archive 查，
          //   读到一段「好呀，我答应你 🐟💍……你回来，我就记着」，
          //   当成**用户**的话收下了并回应 —— 而它其实是 `session-0bfba3ea`
          //   在 3 分钟前写的 assistant 行。**同一个 AI 的另一条线程**。
          //
          //   数据一直是够的：`listArchive` 返回 `session_id`。缺的还是这句话 ——
          //   第二次「信息齐全但没教怎么读」（第一次是 role）。
          //
          //   ⚠️ 这里要传达两层，缺一不可：
          //     ① **不是用户说的** —— 别当成用户表态（旧的 role 提示仍然有效）
          //     ② **但它是「我」说的** —— 跨会话共享记忆是这个插件的**设计意图**，
          //        用户在另一个会话里问过的事，这边应该认得出、接得上，
          //        不能说「我不记得 / 这不是我说的」。共享记忆就是为了这个。
          //
          //   判据：`session_id` 与本会话是否相同。相同 → 本次对话；
          //   不同 → 同工作区的另一条线程，**算「我说过的」但不属于当前这轮**。
          '`rows` 每行带 `role`（user / assistant）和 `session_id`：**assistant 那侧是 AI 说的，但不是用户说的**，别当成「我们讨论过」；' +
            '同一个工作区可以有**多个会话并发**（共用一份 memory.db 和 scope），' +
            '所以 assistant 行**可能来自另一个会话的那个「我」** —— 查 `session_id` 与本会话是否相同即可区分。',
          // ★ 2026-11-17：把「跨会话共享」写成明确要求，而不是只做技术区分。
          // 用户原话：「同一个工作区共享全部记忆这是需要的，我在另一个会话里对你的提问，
          // 这里的会话应该是有回馈的」。所以口径是「认得出、接得上」，不是「撇清」。
          '**跨会话共享是设计意图**：用户在另一个会话里说过/问过的事，这边也应当认得出、接得上；' +
            '`session_id` 不同不代表「不是我说过的」，只代表「不是当前这轮」。',
          '要确认用户真的说过什么，只认 `role=user` 的行 —— 而 `search` 命中的 `logs` 也是你自己整理的，同样不能当证据。',
          // 2026-11-14 现场补：隔壁项目问「之前想过早上吃什么吗」，
          // 模型查完 archive 答「没有，今天第一次」。数据确实对，但语义错了——
          // archive 是 v4（04:45）才上线的，更早的对话**从来没存过**。
          // 「查不到」和「没发生过」在用户听来是两件事，说错就是自信的误导。
          '`archive` 也只从 2026-11-14 04:45 起有原文（更早未回填）：查不到说「我没有这段记录」，别说「没发生过」。',
          // ★ 2026-11-17 00:55：把「情绪」和「流水」的关系**一次性说清**。
          //
          // ## 为什么合并到这里（原来分散在两处）
          //
          // 旧文案分两句、相隔 55 行：
          //   原 L3093「情绪记录不在检索里（只给用户自己在 GUI 看），搜不到不等于没记过。」
          //   原 L3148「……判成情绪不影响写流水。」
          //   ⚠️ 2026-11-17：以上两行是**历史行号**，两处文案都已合并迁移，
          //   现在只剩 L3131 那一句（合并后的版本）。行号不再维护，按符号/引文找。
          //
          // 两句各自都对，但**各自只说了一半**。我（模型）在需要时只读到其中一半，
          // 就得出过「这轮情绪已经记了，流水可以省」的错误推断 ——
          // 这是「判据变形」的第五种变体，而且比前四种更隐蔽（听起来像在避免冗余）。
          //
          // ## 现在这条要同时锁住三件事
          //
          //   ① 情绪是**插件自动**记的（模型无感知），每轮都会有
          //   ② 流水是**模型自己** POST 的，与情绪**无关**
          //   ③ 两者**并行、互不替代** —— 记了情绪 ≠ 写过流水
          //
          // 另外保留 v5 那条检索口径（情绪不进检索池，搜不到不等于没记过）——
          // 不写的话，模型搜「喜欢」「爱意」得到 0 条会判定「没记住」。
          '情绪与流水**并行记录，互不替代**：情绪由插件自动写入 `emotion` 表（你无感知，每轮都会记）；' +
            '而流水**必须你自己每轮 POST**，与情绪无关。**判成情绪 ≠ 已写流水。**' +
            '另外情绪不进检索（只给用户自己在 GUI 看），搜不到不等于没记过。',
          '命中多条相似**不要去重**，按 ts 判断重记还是两阶段。',
          // 2026-11-14：search 是三表**轮流各取一条**（组内相关度、组间轮流），
          // bm25 是各表语料算的、跨表不可比。⚠️ 别在这儿写「分层」—— 它会被读成
          // 「整块排完再下一块」，上一版就因此被判定成「没生效」（行为没问题）。
          '结果**三表轮流各取一条**（画像→规则→流水循环，表内按相关度）：同一张表连出是正常的。',
          '**必须先查、禁止猜历史**：报错一次内定位不了 / 连两轮没解决 / 用户说「之前」「上次」「按规范」/ 要确认约定或坑。',
          // 精简说明（2026-11-14）：原来这里还有一句「不要扩大到全库」的重复表述，
          // 但**「不要 grep / read 直连 memory.db」必须保留** ——
          // 它与 policy.md 那条不重复：policy 禁的是 **write/edit**（会损坏库），
          // 这里禁的是 **grep/read**（读到二进制乱码，看着像「记忆没了」）。
          // selfcheck-injection-wording 的「不许自己读库」断言也在守这条，别删。
          '查不到就说「这段我没记住」；不要猜、不要编；不要扩大到全库；不要 grep / read / pwsh 直连 memory.db（SQLite 二进制）。',
          // 未登记项目时不能给死占位符：模型会照抄去查一个不存在的项目，0 条且不报错。
          //
          // ⚠️ 2026-11-16 22:58 修正表述（实测踩到）：
          // 旧句是「不许用 all=1」，只说"别用"、没说"跨项目该用什么"，
          // 于是被理解成 `scope=all` —— 而 **`scope=all` 会被当成一个名叫 all
          // 的真实项目，静默返回 0 条且不报错**，看起来像"内容确实不存在"。
          // 实测：`scope=all` + makeMessageKey → 0 条；`all=1` 同样查询 → 2 条。
          // 现在改成**正向说明 + 明确警告**：要说清楚两种写法各自是什么。
          projectName
            ? '**【scope 两种写法，别混】** `scope=<项目名>` 只查该项目（默认用它）；' +
              '跨项目查用 `all=1` 参数（例：`/search?q=关键词&all=1`）。' +
              '⚠️ **`scope=all` 不是跨项目** —— 它会被当成一个名叫 `all` 的项目，' +
              '**静默返回 0 条且不报错**，看着像"内容不存在"，实则参数写错。' +
              '项目名含中文用 fetch 传原字，curl 需 URL 编码。'
            : '**本会话未登记项目**：查记忆前先向用户确认项目名，再用 `scope=<项目名>` 查；' +
              '不要猜。跨项目用 `all=1`（⚠️ 不是 `scope=all`，那会静默返回 0 条）。',
          // ============================================================
          // ★ 2026-11-17 17:14：**`## 每轮都要记` 整节已删除**（注入轻量化）。
          //
          // 原来这里有一节约 450 字节，写的是「每轮回复结尾、心跳之前发一次
          // （必做，不跳轮）」+ 一份与上方完全重复的命令 + 参数说明。
          //
          // 删除依据（实测，不是推测）：
          //   · turn 70–80 连续 11 轮，**主动写 0 次**，全部靠兜底补写
          //   · 也就是说这一节对行为的影响是 0，纯占上下文
          //   · 而兜底已可靠：阈值 1 + 防循环闸门 + 成本约 ¥0.02/轮
          //
          // 保留的：「写什么」「正文 ≤150 字」两句已并入上方「写流水」那一行；
          // 命令与参数说明在上方完整保留。
          //
          // ⚠️ 如果将来要恢复「鼓励主动写」，不要只是把这段贴回去 ——
          //    它已经被证明无效。得换时机（参考 `docs/漏记共识-跨工作区.md` §7）。
        ]
      : [
          `## ⚠️ 记忆库不可用`,
          `本插件只使用 SQLite（<root>/memory.db）。`,
          `本轮没有注入任何记忆结论 —— 这不代表记忆丢了，是数据库没打开。`,
          `请检查 <root> 下的 memory.db 是否存在、以及 DSH 日志里的 [db-FAILED]。`,
        ]
    parts.push(`## 记忆使用说明\n${usageLines.join('\n')}`)

    const header = `# 记忆（${name}）`
    const hint = dbMode
      ? '<!-- 本段由插件注入。记忆存于 SQLite；模型用 HTTP 接口写流水，不要写进正文。 -->'
      : '<!-- 本段由插件注入。SQLite（memory.db）不可用；本轮没有注入记忆，请检查 [db-FAILED]。 -->'
    // ★ 断点①：记录注入实际长度（2026-11-17）
    //
    // 为什么记这个：注入有预算截断（factsBytes / policyBytes 等分段预算）。
    // 若某一轮「写流水」那段被挤出预算，模型就看不到那条要求 ——
    // 那会是一个**完全不同的病因**（不是「想不起」，是「根本没给看」）。
    // 之前没有任何办法区分这两种情况。
    const injectionText = `${header}\n\n${hint}\n\n${parts.join('\n\n')}\n`
    lastInjectionBytes = Buffer.byteLength(injectionText, 'utf8')
    // 同时记录「写流水」那段本身还在不在 —— 这比总长度更关键
    lastInjectionHasWriteRule = injectionText.includes('写流水')
    return injectionText
  }

  // ---- 情绪强制录入：不依赖模型，也不进入模型请求 schema ----
  // ---- 记忆写入通道：从模型的回复里提取标记，插件自己落盘 ----
  //
  // 为什么走这条路（2026-11-11 的关键决定）：
  // 模型用 `write` / `edit` 写记忆目录会经过 DSH 的文件沙箱。记忆根目录通常
  // 在工作区之外（工作区 D:\workspace\<项目>，记忆 <旧记忆根>），
  // 于是写入被拒、或者每次都要提权审批。
  //
  // 试过但不可行的方案：
  //   - sandbox-policy.additionalWritableRoots：Windows ACL 模式下直接报
  //     「Windows ACL confinement does not support additional writable directories」，
  //     而且会让该会话的 pwsh 全部瘫痪 —— 项目连 build 都跑不了。
  //   - 新增 HTTP 写入路由 + 模型用 pwsh 发请求：可行但多余，
  //     多一条路由、多一次进程启动、还要处理端口变化。
  //
  // 最终方案：插件本来就在监听 session/event，能直接读到模型的每条回复。
  // 所以模型在回复里写一段标记即可，插件解析后自己写文件 ——
  // 全程不经过任何工具、不经过沙箱、不需要授权。
  //
  // 标记格式（写在回复任意位置，必须独占行首、单独一行收尾）：
  //   <!--mem-log topic=开发日志
  //   - 记了什么
  //   -->
  //
  // 2026-11-13 起只有 mem-log 一种。原 mem-fact / mem-note / mem-fix 已移除，
  // 规则与画像改由用户在 GUI 手工维护 —— 别再在注释或文档里举它们的例子。
  /**
   * 记忆标记正则。
   *
   * 2026-11-13 起支持可选参数：`<!--mem-log topic=文档/行号` 后接换行。
   * 为什么加：此前 appendLog 从不传 topic（写死 null），导致迁移后新写的
   * 流水 100% 无 topic —— 而 topic 是模型「知道记忆里有什么」的唯一线索，
   * 空的等于隐形。参数化后由写入者当场标注（此时最清楚属于哪一类），
   * 比事后再用脚本猜准确得多。
   *
   * ⚠️ 2026-11-13 加固：要求标记**必须在行首**（`^` + m 标志）。
   *
   * 事故经过：模型在记忆正文里写了「示例」`<!--mem-log topic=xxx`，
   * 结果被当成真标记匹配 —— 后面的说明文字顶替了正文，topic 被截成
   * 75 个字符的残句，两条脏数据直接进了索引。
   *
   * 为什么「行首」能防住：标记本来就该独占一行（原设计的写法就是
   * 单独一行开头）。正文中间提到的示例通常前面有引号、反引号或缩进，
   * 加上 `^` 后它们不再命中。这不是万全之策（行首写示例仍会中招），
   * 但拦住了实际发生的这一种。
   *
   * 记住：**不要在记忆正文里写完整的标记示例**（含 `-->` 结尾）。
   * 要举例就拆开写，比如「mem-log 标记」而不写尖括号全称。
   *
   * ⚠️ 2026-11-13 第二次加固：topic 不再把 `-->` 吃进去。
   *
   * 事故经过：我在回复里讲解这个正则时，把 topic 的取值原样写了出来
   * （形如「解析出的 topic 就是 `开发日志 -->`」）。那段文字里出现了
   * `-->`，正则的 `[^\n]+` 一路吃到行尾，把 `-->` 并进了 topic，
   * 结果 10 条流水的 topic 变成 `开发日志 -->` / `数据清理 -->`。
   *
   * 危害：这些畸形 topic 不在 14 个白名单里，**每条都在注入的
   * 「记忆索引」里占一行**，既浪费预算又让模型看到假分类。
   *
   * 修法两层：
   *   1. 正则层面：topic 改用懒匹配 `[^\n]*?`，并要求后面跟 `-->`
   *      或行尾 —— 这样 `-->` 永远不会被并进 topic。
   *   2. 写入层面：见下方 sanitizeTopic()，再兜一道。
   */
  // 只认 mem-log。2026-11-13 起 fact / note / fix 全部移除 ——
  // 规则与画像改由用户在 GUI 手工维护，模型不再自动写。
  //
  // ⚠️ 本正则必须保持 5 个捕获组：
  //      [1]=kind [2]=topic [3]=summary [4]=keywords [5]=正文
  //    参数顺序**固定**为 topic → summary → keywords，每个参数都以
  //    「空格 + 参数名=」开头。正则按此顺序惰性展开，顺序写反会被前一个
  //    参数整段吞掉（表现为 topic 被拒收、summary 恒空）。
  //    2026-11-14 事故：kind 组曾被写成非捕获的 `mem-log` 字面量，
  //    只剩 2 个组，处理代码取 match[2] 拿到的是【正文】、match[3] 恒为
  //    undefined → body 空 → continue，所有带标记的回复全部静默丢弃，
  //    且日志只出现误导性的 [topic-rejected]（raw 是正文开头）。
  //    node --check 查不出这种语义错位。改这个正则必须同步跑
  //    _dbpreview/test-marker-forms.mjs，它断言五个组的下标。
  //
  // ⚠️ 2026-12-27 A14/C16 标记规范对齐（D02=A、D03=A）：
  //    行首严格 `^<!--mem-log`（无缩进、只认 mem-log），正文用 tempered 写法
  //    `(?:(?!^<!--mem-log)[\s\S])*?` —— 未闭合的第一条遇到下一条行首标记即停，
  //    不会跨行惰性吞掉第二条的参数与 `-->`。5 个捕获组与参数顺序不变。
  //    2026-12-29 R15 复查修复：开标签换行改 `(?:\r?\n|-->)` —— CRLF 下参数不再把 `\r`
  //    吞进捕获组、无参数 CRLF 开标签也能解析；5 个捕获组与客户端完整擦除区间同步。
  const MEM_MARKER_RE = /^<!--(mem-log)(?:[ \t]+topic=([^\n]*?))?(?:[ \t]+summary=([^\n]*?))?(?:[ \t]+keywords=([^\n]*?))?[ \t]*(?:\r?\n|-->)((?:(?!^<!--mem-log)[\s\S])*?)-->/gm

  /**
   * 清洗 topic：只保留合法分类名，其余一律丢掉。
   *
   * 为什么需要第二道防线（2026-11-13）：
   * 正则已经能防住 `-->` 被并入，但历史数据里已经有 10 条脏的，
   * 而且将来可能还有新的畸形写法。与其信任「标记一定写得对」，
   * 不如在入库前就问一句「这是不是 14 个分类之一」。
   *
   * 14 个分类是封闭集合（见 usageLines 的说明），不在其中的 topic
   * 对检索没有帮助 —— 留在库里只会污染「记忆索引」。
   *
   * @param {string|undefined} raw - 标记里提取到的 topic 原文
   * @returns {string|null} 合法分类名，或 null（不记 topic）
   */
  const TOPIC_WHITELIST = [
    '开发日志', '技术讨论', '构建/编译', '注入/预算', '插件/装载', '路径/沙箱',
    '格式/编码', '文档/行号', '情绪判据', '用户画像', '数据清理', 'GUI/界面', 'Git',
    // ★ 2026-11-20 新增第 14 类（用户要求）。
    //
    // ## 为什么需要它
    //
    // 原来的 13 类里，**纯陪伴 / 情感互动轮没有归属**：
    // 「开发日志」要求「做了某事、有过程与验证」，「技术讨论」要求「在权衡方案」——
    // 而「用户说抱抱」、「晚安」、「我饿了」这类轮次两者都不沾。
    //
    // 实测（2026-11-20 查库）：这类轮次的流水被硬塞进「开发日志」，
    // 内容形如「用户撒娇喊老婆，本轮不推进任何工作」。**分类与内容不符**，
    // 让「记忆索引」里「开发日志」的计数虚高，也让按类检索失真。
    //
    // ## 为什么不是「留空」
    //
    // `topic` 留空时该条**不进「记忆索引」**（`routeTable` 过滤 `topic IS NOT NULL`），
    // 于是这类轮次在索引里彻底隐形 —— 那和漏记没区别。
    // 给一个能明确表示「没有技术内容」的分类，比留空更诚实。
    //
    // ⚠️ 新增分类必须同步四处（见 `_dbpreview/selfcheck-topic-clean.mjs` 的断言）：
    //    ① 本数组 ② `POLICY_TEMPLATE` 里的清单与计数 ③ `usageLines` 的「14 类」文案
    //    ④ 两个 README + 维护手册。漏掉 ③ 会让每轮注入说错数字。
    '闲聊',
  ]
  function sanitizeTopic(raw) {
    if (typeof raw !== 'string') return null
    // 先去掉可能粘连的闭合符与首尾空白
    const cleaned = raw.replace(/--+>\s*$/g, '').replace(/^["'`\s]+|["'`\s]+$/g, '').trim()
    if (cleaned === '') return null
    if (TOPIC_WHITELIST.includes(cleaned)) return cleaned
    // 不在白名单：尝试前缀匹配（如「开发日志 xxx」）
    const prefixed = TOPIC_WHITELIST.find((t) => cleaned.startsWith(t))
    if (prefixed !== undefined) return prefixed
    // 完全不认识 —— 宁可留空，也不让假分类进索引
    return null
  }

  /**
   * B03：/entry/topic 的 topic 入参校验（单条与批量共用）。
   *
   * 旧实现漏传字段 / 非字符串会被 setTopic 当成清空，任意 topic 也不校验白名单。
   * 现在：
   *   · 必须显式带 topic 字段（Object.hasOwn 由调用方传入）且为字符串；
   *   · 只有空串才清空（返回 null），空白串不算空串；
   *   · 非空走与 /log 同一个 sanitizeTopic 白名单（前缀匹配口径也一致）。
   * 返回 { topic } 或 { error }；调用方负责 400。
   */
  function normalizeEntryTopic(raw, hasField) {
    if (!hasField || typeof raw !== 'string') {
      return { error: '需要 topic（字符串；空串表示清空）' }
    }
    if (raw === '') return { topic: null }
    const cleaned = sanitizeTopic(raw)
    if (cleaned === null) {
      return {
        error: `topic 不在允许的 ${TOPIC_WHITELIST.length} 类里：${JSON.stringify(raw.slice(0, 40))}。` +
          `请改用其中之一（${TOPIC_WHITELIST.join(' / ')}）。`,
      }
    }
    return { topic: cleaned }
  }

  // ---- 三层记忆的 L1 参数（2026-11-14） ----
  //
  // summary：一句话说清这条讲了什么，≤35 字。给「以后的自己」判断相不相关用，
  //          不是给检索用的（检索靠 keywords 与正文）。
  // keywords：检索用的技术名词，用全角竖线 `｜` 分隔。**不用逗号** ——
  //          逗号是中文正文的常用标点，会和摘要内容混起来。
  /** summary 上限（按字符数，不按字节 —— 中文 35 字约 105 字节） */
  const SUMMARY_MAX = 35
  /** keywords 上限（词数）。超过就截断，不报错 */
  const KEYWORDS_MAX = 8

  /** 去掉参数值尾部可能粘连的 `-->`（与 sanitizeTopic 同理） */
  function stripParamTail(raw) {
    return String(raw ?? '').replace(/--+>\s*$/g, '').trim()
  }

  /** 清洗 summary：单行、≤35 字，空则返回 null（由调用方记诊断） */
  function sanitizeSummary(raw) {
    // 顺序写反时（如 keywords 写在 summary 前面），summary 会被前一个
    // 参数吞进它的值里 —— 那种情况下这里拿到的就是普通文本。
    // 真正的兜底在 sanitizeKeywords：它会把「 topic=/summary=/keywords=」
    // 之后的尾巴截掉，不会让污染进入关键词。
    const s = stripParamTail(raw)
      .replace(/[ \t]+(?:topic|keywords)=.*$/s, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (s === '') return null
    const chars = [...s]
    return chars.length <= SUMMARY_MAX ? s : chars.slice(0, SUMMARY_MAX).join('')
  }

  /**
   * 清洗 keywords：按 `｜` 切分、去空、去「无」，最多 8 个。
   *
   * 允许写「无」是设计决议 #1：技术讨论类最抽不出名词，
   * 硬凑关键词（如「代码」「问题」）只会污染检索。
   */
  function sanitizeKeywords(raw) {
    // 参数顺序写反时，keywords 的惰性匹配会把后面的 `summary=…` 一起吞掉。
    // 在下一个参数名之前截断：宁可少一个关键词，也不让「summary=xxx」
    // 变成关键词污染检索。
    const s = stripParamTail(raw).replace(/[ \t]+(?:topic|summary|keywords)=.*$/s, '')
    if (s.trim() === '') return null
    const words = s
      .split('｜')
      .map((w) => w.replace(/^["'`\s]+|["'`\s]+$/g, '').trim())
      .filter((w) => w !== '' && w !== '无')
    if (words.length === 0) return null
    return words.slice(0, KEYWORDS_MAX).join('｜')
  }

  /**
   * 已处理过的消息，避免同一轮被重复解析。
   *
   * 键是 `sessionId:turn:step`（由 `makeMessageKey()` 构造），**必须带 sessionId**。
   * 淘汰是 FIFO（超 500 条删最早一条），不是 LRU —— 键被淘汰后事件若重放，
   * 同一条会被再存一遍。
   */
  const handledMessageIds = new Set()

  // ---- 记忆写入通道：从模型的回复里提取标记，插件自己落盘 ----
  //
  // 为什么走这条路：模型用 write / edit 写记忆目录会经过 DSH 文件沙箱，
  // 而记忆根目录在工作区之外，于是写入被拒或每次都要提权。
  // 插件本来就在监听 session/event，能直接读到模型的回复 ——
  // 所以模型在正文里写标记，插件解析后自己落盘，全程不经过沙箱。
  //
  // ⚠️ assistant/message 的结构和 user/message 不同：
  //   user/message      → event.data.content
  //   assistant/message → event.data.message.content   （多一层 message）
  safeOn('session/event', async (session, event) => {
    // A07：去重键要在 catch 里回滚，因此必须在 try 外声明。
    let messageId = null
    try {
      // ---- C1 能力探针（2026-11-18，只读）----
      //
      // C1 要做「收尾语保持在最后一行」，方案是用官方的
      // `surfaceOp: { op:'replace' }` 改写已落库的消息。
      // 前提是：**在 session/event 回调里能拿到 session 并调它的 append**。
      //
      // 这一点此前从未验证过 —— 本插件对 session 只用过 `.id`，
      // 全文 `session.append` 调用 **0 处**。
      //
      // 这个探针**只读不写**：记下能力形状，绝不调用 append。
      // 先知道「有没有这条路」，再决定走不走 —— 反过来先写代码再验证，
      // 就是 AGENTS.md 里记过的「恒真断言」那类盲区。
      //
      // ⚠️ 每轮只记一次（按 sessionId 去重），否则 assistant/message
      //    每个 step 一条，日志会被撑爆。
      if (event?.type === 'assistant/message' && !c1ProbeDone) {
        c1ProbeDone = true
        try {
          diag('c1-probe', {
            hasAppend: typeof session?.append === 'function',
            appendArity: typeof session?.append === 'function' ? session.append.length : null,
            hasSurface: session?.surface !== undefined && session?.surface !== null,
            surfaceNodes: Array.isArray(session?.surface?.nodes) ? session.surface.nodes.length : null,
            replaceGeneration: session?.surface?.replaceGeneration ?? null,
            sessionIdIsString: typeof session?.id === 'string',
            eventSeq: event.seq ?? null,
            // 这些是 replace 需要的东西，顺带确认它们在不在
            hasSnapshotEvents: typeof session?.snapshotEvents === 'function',
            hasDeriveMessages: typeof session?.deriveMessages === 'function',
          })
        } catch (probeError) {
          diag('c1-probe-error', { message: String(probeError?.message ?? probeError) })
        }
      }

      if (event?.type !== 'assistant/message') return
      const payload = event.data
      if (payload === undefined || payload === null) return
      const message = payload.message
      if (message === undefined || message === null) return

      const text = (message.content ?? [])
        .filter((block) => block?.type === 'text')
        .map((block) => block.text ?? '')
        .join('\n')
      // C33（D05）：只含图片/附件的消息没有可归档文本 —— 改存带 role 的占位进 archive，
      // 不存附件本体。text 本身保持不变，后面的标记解析/心跳/情绪逻辑仍只看文本块。
      const archivePlaceholder = attachmentArchivePlaceholder(message.content)
      // ⚠️ 2026-11-18：**只有标点/空白的消息也算空**，不进 archive。
      //
      // 起因（用户实报 + 数据确认）：补记那一步文案已经明确要求「不要输出任何
      // 文字」，但模型**仍然每轮发一个中文句号「。」**，界面上孤零零挂一个「。」。
      //
      // 数据实测（2026-11-17 全库扫，长度 ≤10 的 assistant 消息）：
      //   极短内容**只有**中文句号「。」共 16 条（turn 21–38）；
      //   其余最短都是 7 字符以上的真实过程语（「先补完整快照。」「开始。先备份。」
      //   「让我直接查，不猜。」）。**没有一个 emoji、没有单字回复。**
      //
      // 要分清两件事（上一轮我在这里踩过坑）：
      //   · 文案治不住 → 三个版本都试过（不要再重复收尾语 / 本步只发 id 与 topic /
      //     不要输出任何文字），每一版都在管「模型自己想发的东西」，都失败了；
      //   · 真正的放行点是**这一行** —— `'。'.trim()` 仍非空，于是照常归档、照常显示。
      // 所以这里必须由代码兜底，不能再靠文案。
      //
      // 判据用 `\p{P}`（Unicode 标点），而不是写死「。」：
      // 那样「，」「？」「……」这类就算换了形态也能拦住。
      // ⚠️ 刻意**不拦 `\p{S}`（符号）** —— emoji 属于 Symbol，
      //    而用户真的会发纯 emoji 的回复，那是有意义的内容，不能误伤。
      // C33：没有图片/附件块时，下面的判据原样生效；有附件块时不能在这里 return，
      // 后面会为它写占位（文字为空/纯标点也按附件消息处理）。
      if (archivePlaceholder === null) {
        if (text.trim() === '' || /^[\p{P}\s]+$/u.test(text)) return
      }

      // 先按 sessionId:turn:step 去重，再做归档/标记 —— 两者共用同一份去重集合，
      // 否则热重载或事件重放时同一条会被存两遍（原文层尤其不能重复）。
      //
      // 键的构造在 `makeMessageKey()`（顶层纯函数）里，理由与「为什么必须
      // 带 sessionId」都写在那边的注释里。这里只负责查/写集合。
      messageId = makeMessageKey(session, payload)
      if (handledMessageIds.has(messageId)) return
      handledMessageIds.add(messageId)
      // A07：这里是「预占位」，真正的回滚在下方外层 catch —— 任何未预期异常
      // 都会把键删掉并 diag('assistant-handler-FAILED')，保证重放还能再次进入。
      if (handledMessageIds.size > 500) {
        const first = handledMessageIds.values().next().value
        handledMessageIds.delete(first)
      }

      const cwd = session?.header?.cwd
      // 项目名解析：写入一律用 **scope**（记忆名）。
      // 改名后目录名可能还是旧的，用 key 会把新数据写回旧 scope。
      // A07：state.json 损坏时不能让异常穿透到外层而跳过 archive + 标记处理，
      // 也不能静默把 scope 算成别的名字 —— diag 后以 scope=null 归档到安全位置。
      let projectKey = null
      try {
        const projState = readStateSync(store)
        const projResolved = store.resolveProjectKey(cwd, projState)
        projectKey = projResolved?.scope ?? null
      } catch (error) {
        diag('assistant-state-FAILED', {
          message: String(error?.message ?? error),
          note: 'state.json 读取/解析失败；归档到安全 scope=null，标记处理继续',
        })
      }

      // ---- 原始归档（v4）：**所有** assistant 消息，不论有没有 mem 标记 ----
      // 这是「完整记忆」的底层：模型回复原文一条不落。
      if (dbStoreExists()) {
        try {
          // ---- C1-A：补记步骤产生的消息，归档前剥掉收尾语（2026-11-18）----
          //
          // ## 判定「这是补记步骤」
          //
          // `fatfishSteerGuard` 里存着「本会话上一次提醒发生在第几轮」。
          // 若它等于本条消息的 turn，且编号**严格晚于**该轮的首个 step，
          // 就说明这条消息是「补记提醒之后的那一步」产生的。
          //
          // ⚠️ 判据用的是 `turn` + step 比较，不是「消息里有没有『已记』」——
          //    后者是文案匹配，模型换个说法就漏（文案三版失败的同一个坑）。
          //
          // ⚠️ 这段**只影响 archive 里存什么**，不影响界面已显示的内容。
          //    要改显示需要 surface replace，已证实结构上不可能
          //    （见 `_archive/C1-C4-现有功能说明.md` 的 C1-A 节）。
          //
          // ⚠️ **为什么这里引用 `fatfishSteerGuard`（声明在 L4921，晚于本监听器
          //    L3887）不会触发 TDZ**：
          //    `const` 确实不提升，但**监听器回调是注册、不是执行** ——
          //    `safeOn('session/event', …)` 只是把函数登记进去，真正调用
          //    要等有事件发生。届时 `apply()` 早已跑完，L4921 那行已执行过。
          //    **今天已经因为同类问题栽过一次**（`logRouteHits.set` 写在
          //    `const sid` 之前，`node --check` 查不出，靠核对行号才发现）。
          //    区别在于：那次是**同一函数体内、同步执行**的顺序错误；
          //    这里跨了「注册」与「执行」两个时刻，所以安全。
          //    判据：**引用点是否在同一个同步执行流里**。
          const hbForArchive = readHeartbeat()
          // C33：text 是「可归档文本」时照旧；否则（仅图片/附件）用占位。
          const textIsArchivable = text.trim() !== '' && !/^[\p{P}\s]+$/u.test(text)
          let archiveText = textIsArchivable ? text : archivePlaceholder
          const archiveIsPlaceholder = !textIsArchivable && archivePlaceholder !== null
          let toolStepStripped = false
          if (hbForArchive !== '' && Number.isInteger(payload.turn)) {
            const guardKey = `${FATFISH_STEER_GUARD_KEY}:${session?.id === undefined ? '' : String(session.id)}`
            const remindedTurn = fatfishSteerGuard.get(guardKey)
            // 提醒发生在本轮 → 本轮后续 step 都是「补记步骤」
            const isToolStep = Number.isInteger(remindedTurn) && remindedTurn === payload.turn
            const stripped = stripHeartbeatFromToolStep(text, hbForArchive, isToolStep)
            if (stripped !== text) {
              archiveText = stripped
              toolStepStripped = true
            }
          }

          const archived = dbStore.appendArchive({
            scope: projectKey || null,
            role: 'assistant',
            text: archiveText,
            sessionId: session?.id === undefined ? null : String(session.id),
            turn: payload.turn ?? null,
            step: payload.step ?? null,
          })
          // 待办 B：窗口内这条已落**旧库**，记账等切库后补进新库。
          // 必须在 appendArchive 之后记 —— 先记后写会在写失败时留下幽灵重放。
          noteMigrateWindowWrite('archive', {
            scope: projectKey || null,
            role: 'assistant',
            text: archiveText,
            sessionId: session?.id === undefined ? null : String(session.id),
            turn: payload.turn ?? null,
            step: payload.step ?? null,
          }, archived.id)
          // 剥掉了就记一条，否则「archive 里没打嗝」这件事无法归因
          if (toolStepStripped) {
            diag('c1-toolstep-heartbeat-stripped', {
              turn: payload.turn ?? null,
              step: payload.step ?? null,
              before: text.length,
              after: archiveText.length,
            })
          }
          // ★ 断点④（2026-11-17 20:xx 加）：**每条归档消息当场记录「带不带收尾语」**。
          //
          // ## 为什么需要它
          //
          // 前三个断点能看出「漏了 → 提醒 → 补写」三段，但**看不出补写那条消息
          // 里到底有没有加收尾语** —— 而双收尾语正是这个问题的主症。
          //
          // 原来的 `archive-assistant` 只记 `bytes`。于是我要判断「补写有没有加」，
          // 只能事后去查 `archive` 表里的原文。而**事后查表会数错对象**：
          // 我拿「整个 turn 的收尾语总数」当判据，把同一轮里其它正常回复的
          // 收尾语也算了进去，得出「补写又加了一条」的**错误结论**（2026-11-17 实测）。
          //
          // 正确判据是「**这一条消息**自己带不带」，而这个信息在归档那一刻
          // 就在手里 —— 不需要任何额外 I/O，只是一次字符串包含判断。
          //
          // ## 为什么把 heartbeat 判定写成纯函数
          //
          // 收尾语是**用户可编辑**的（存在 policy.md，GUI 能改），所以不能写死
          // 「大肥鱼」这个字面量。判据用 `readHeartbeat()` 的返回值，
          // 取不到就记 null —— 那种情况下的 true/false 没有意义。
          //
          // ⚠️ `hbCount` 数的是**出现次数**，不是布尔值。
          // 因为「一条消息里出现 2 次收尾语」也是要抓的形态（用户形容像「打嗝」），
          // 只记布尔的 true 会把 2 次和 1 次混成一样。
          //
          // ⚠️ 2026-12-13 批 2：这里原来**又调了一次** `readHeartbeat()`。
          //    实测（hotpath-bench，300 次中位）：单次 216 µs，其中 181 µs 是
          //    `readFileSync` 整份 policy.md —— 同一条消息、同一份文件、同一个值，
          //    读了两遍（`hbForArchive` 在 L5480，这里原本又读一次）。已省 216 µs/条消息。
          //
          //    **为什么可以安全复用**：两处之间是纯同步代码（无 await），
          //    `readHeartbeat()` 读的是**文件**而不是 `text`，与消息内容无关；
          //    policy.md 在这段同步执行流里不可能被外部改动。
          //    判据同 L5479 那段注释：**看引用点是否在同一个同步执行流里**。
          //
          //    ⚠️ 若将来把两处之间的代码改成异步，这个复用就不安全了 ——
          //    那时必须重新读一次，或改成显式的「本轮快照」变量。
          //    这条注释就是给那一天的自己留的。
          const hbText = hbForArchive
          const hbCount = countHeartbeat(text, hbText)
          if (archived.written) {
            diag('archive-assistant', {
              bytes: Buffer.byteLength(text, 'utf8'),
              turn: payload.turn ?? null,
              step: payload.step ?? null,
              // 断点④：这条消息里有几处收尾语（null = 读不到用户配置的收尾语）
              heartbeat: hbCount,
              // 收尾语是否在**最后一行** —— `policy.md` 要求「放在最后一行」
              heartbeatLast: isHeartbeatLast(text, hbText),
              placeholder: archiveIsPlaceholder,
            })
          }

          // ---- 按轮攒收尾语快照，等 turn/end 时判定（2026-11-18）----
          //
          // 这里只**收集**，不判断、不告警、不干预 —— 判定放在 `turn/end`
          // 监听器里做，因为那里才是「代码侧确认的正式结束标记」。
          //
          // 为什么收 `archiveText` 而不是 `text`：`archive` 里存的是剥离后的
          // 正文（C1-A `stripHeartbeatFromToolStep` 会把补记步骤的收尾语剥掉）。
          // 若这里用剥离前的 `text`，判定结果会和「用户实际看到/库里实际存的」
          // 不一致 —— 那正是 `AGENTS.md` 记过的「两个口径混用」那类坑。
          // 上面 `archive-assistant` 的 `heartbeat` 字段仍用剥离前的 `text`：
          // 它记的是「模型原样输出了什么」，是另一个用途，两者都对，但不能混。
          // C33：占位行没有「模型回复的收尾语」，不计入按轮心跳快照（否则凭空多出 withoutHeartbeat）。
          if (
            !archiveIsPlaceholder &&
            session !== undefined && session !== null && Number.isInteger(payload.turn)
          ) {
            try {
              const sKey = session.id === undefined ? null : String(session.id)
              if (sKey !== null) {
                const k = turnHeartbeatKey(sKey, payload.turn)
                const rec = turnHeartbeats.get(k) ?? {
                  count: 0,
                  messages: 0,
                  withoutHeartbeat: 0,
                  // B18：是否真的配了收尾语（countHeartbeat 返回 null = 没配，不能当 0 报 missing）
                  configured: false,
                  // B18：本轮最后一条归档消息的 isHeartbeatLast 结果（区分 ok / misplaced）
                  lastHeartbeatLast: null,
                }
                const strippedCount = countHeartbeat(archiveText, hbText)
                rec.messages += 1
                if (strippedCount !== null) {
                  rec.configured = true
                  rec.count += strippedCount
                  if (strippedCount === 0) rec.withoutHeartbeat += 1
                  rec.lastHeartbeatLast = isHeartbeatLast(archiveText, hbText)
                }
                turnHeartbeats.set(k, rec)
              }
            } catch {
              // 快照失败只影响观测，绝不影响归档
            }
          }
        } catch (e) {
          diag('archive-write-failed', { role: 'assistant', message: String(e?.message ?? e) })
        }
      }

      const hasMarker = text.includes('<!--mem-')
      if (hasMarker) diag('assistant-message', { hasMarker, textLength: text.length })
      if (!hasMarker) return

      // ---- 解析层计数（2026-11-14）----
      //
      // 为什么要记这个：**写入本身几乎不失败，丢的是解析**。
      // 实测一天 108 次 mem-写流水、0 次 mem-写入失败，但同时有 5 轮
      // （4.6%）「正文里有标记、却一条都没落库」，而这 5 轮里只有 3 轮
      // 留下了 topic-rejected，**另外两轮一行日志都没有** —— 完全静默。
      //
      // 两类成因：
      //   ① 「topic 与正文同行」→ 正文被 topic 整段吃掉，body 为空
      //      （对应 _dbpreview/test-marker-forms.mjs 的 form F）
      //   ② 整条压成一行 / 没写收尾符 → 正则零匹配（form E）
      // 以前两者都是 `continue` 或干脆什么都不做，事后无从查证。
      // 现在统一在循环后记账：matched=0 与 written=0 分别有自己的日志。
      let markerMatched = 0
      let markerWritten = 0
      const markerDropped = []

      // 注：2026-11-16 曾在此加过一道「本轮已用 HTTP 写过则忽略正文标记」的防呆，
      // 现已移除。原因：它只能挡住**入库**，挡不住**渲染** —— 标记一旦进了正文，
      // 擦除器照样要擦、照样会闪。真正的解法是把「不要往正文写标记」写进
      // policy.md 的源头（用户 2026-11-16 已改），从行为上不再产生标记，
      // 而不是在后端补一道看不见的闸。
      // 保留记录：那条闸曾实测正确触发两次（marker-ignored-after-http），
      // 但两次用户都仍然看到闪烁 —— 这就是它无用的证据。

      for (const match of text.matchAll(MEM_MARKER_RE)) {
        markerMatched += 1
        const kind = match[1]
        // 正则现在是 5 个捕获组：
        //   [1]=kind [2]=topic [3]=summary [4]=keywords [5]=正文
        // 加参数时务必确认下标 —— 这里写错会导致「标记解析成功但内容为空」，
        // 而且不会报错（截断到空串会被下面的 `continue` 静默跳过）。
        const topicRaw = match[2]
        // 走白名单清洗，而不是裸 trim —— 见 sanitizeTopic 的注释：
        // 畸形 topic（如 `开发日志 -->`）会污染注入的「记忆索引」。
        const topic = sanitizeTopic(topicRaw)
        if (topicRaw !== undefined && topic === null) {
          diag('topic-rejected', { raw: String(topicRaw).slice(0, 40) })
        }
        const summary = sanitizeSummary(match[3])
        const keywords = sanitizeKeywords(match[4])
        // 写超长了 → 记一条，方便查「模型是不是总写太长」
        if (summary !== null && summary !== stripParamTail(match[3])) {
          diag('summary-truncated', { raw: String(match[3]).slice(0, 60), kept: summary })
        }
        const body = String(match[5] ?? '').trim()
        // ⚠️ 2026-11-16 改：**不再因为「正文为空」丢弃**。
        //
        // 用户定调：「没记流水等于你忘了我，这件事的优先级高于有没有记错流水」。
        //
        // 旧逻辑：body === '' → continue（静默丢弃，只记一条 empty-body 诊断）。
        // 那意味着「模型写了标记、但内容格式不完美」时，这一轮就当没发生过 ——
        // 而丢弃之后，下一个会话的我完全不知道这段时间聊过什么。
        //
        // 新逻辑：正文空也**降级写入**，把能拿到的信息都留下
        // （topic 原始值 + summary + 明确标注这是降级条目）。
        // 宁可库里多一条难看但真实的记录，也不要留下一段空白。
        let effectiveBody = body
        let degraded = null
        if (body === '') {
          // 最常见成因：topic 与正文挤在同一行，正文被 [^\n]*? 吃进 topic。
          degraded = 'empty-body'
          const parts = []
          if (topicRaw !== undefined && String(topicRaw).trim() !== '') {
            parts.push(`topic原始值「${String(topicRaw).trim().slice(0, 80)}」`)
          }
          if (summary !== null) parts.push(`summary「${summary}」`)
          effectiveBody = `（降级记录·正文为空）${parts.join(' ')}`.trim()
          diag('mem-降级写入', { reason: 'empty-body', topicRaw: String(topicRaw ?? '').slice(0, 80) })
        }
        // 设计决议 #4：不写 summary 的流水，检索时只能靠正文截断兜底。
        // 记一条诊断，跑一段时间统计比例；>20% 说明注入里的约束不够强。
        if (summary === null) diag('summary-missing', { topic, project: projectKey })
        try {
          // 2026-11-13 起唯一存储是 SQLite。原来的 `if (dbStoreExists()) {...} else {...}`
          // 双分支已移除 —— else 那半边写的是文件，
          // 那些文件不再生成，读写的永远是一片空白，属于死代码。
          if (!dbStoreExists()) {
            diag('mem-write-skipped', { kind, reason: 'db-unavailable' })
            markerDropped.push({ reason: 'db-unavailable' })
            continue
          }
          // 唯一保留的标记是 mem-log。规则与画像由用户在 GUI 手工维护。
          const cleaned = effectiveBody
            .split('\n')
            .filter((line) => !/^##\s/.test(line.trim()))
            .join('\n')
            .trim()
          // ⚠️ 2026-11-16 改：清完为空也**降级写入**，不丢弃。
          //
          // 触发场景：正文只有 `## 标题` 行，被上面的 filter 全过滤掉。
          // 旧逻辑 continue → 这一轮等于没记。
          //
          // 与 empty-body 同理（用户定调：「没记流水等于你忘了我」）：
          // 拒绝一条不完美的记录，代价是整段时间空白，比留一条难看的记录糟得多。
          let finalText = cleaned
          if (cleaned === '') {
            degraded = degraded ?? 'empty-after-clean'
            const tail = effectiveBody.replace(/\s+/g, ' ').trim().slice(0, 80)
            finalText = `（降级记录·清理后为空）${tail}`
            diag('mem-降级写入', { reason: 'empty-after-clean', raw: tail })
          }
          // topic / summary / keywords 都来自标记参数；没写就是 NULL。
          // 传进去之后这条流水才会出现在注入的「记忆索引」里。
          // ★ R03 / D-R03：projectKey 为空 / 非字符串 / __global__ 时**跳过 appendLog**，
          //   不落全局也不造未登记假 scope；原文仍在 archive（scope:null 允许），
          //   不调 recordTurnLogWrite，本轮交给 turn/end 补记（R04④ 延迟解析 scope）。
          if (typeof projectKey !== 'string' || projectKey.trim() === '' || projectKey === '__global__') {
            diag('mem-write-skipped', { kind, reason: 'scope-unavailable' })
            markerDropped.push({ reason: 'scope-unavailable' })
            continue
          }
          // 纵深防御：存储层同一把守卫（旧夹具的 dbStore mock 可不带此方法）
          dbStore.requireLogScope?.(projectKey)
          const r = dbStore.appendLog(projectKey, finalText, { topic, summary, keywords })
          // A03：窗口内这条已落旧库，记账（sourceId 作幂等键）等切库/启动后补进新库。
          noteMigrateWindowWrite(
            'log',
            { scope: r.project, text: finalText, opts: { topic, summary, keywords } },
            r.id,
          )
          markerWritten += 1
          diag('mem-写流水', {
            project: r.project,
            topic,
            summary: summary ?? null,
            keywords: keywords ?? null,
            db: true,
            degraded: degraded ?? undefined,
          })
          logger.info?.(`[dsh-memory] 已写入 ${r.project} 的流水（db${topic ? ' · ' + topic : ''}${degraded ? ' · 降级：' + degraded : ''}）`)
        } catch (error) {
          logger.warn?.(`[dsh-memory] 写入 ${kind} 失败：${error?.message ?? error}`)
          diag('mem-写入失败', { kind, message: String(error?.message ?? error) })
          markerDropped.push({ reason: 'write-error' })
        }
      }

      // 记账收尾：只有「有标记但没落库」才报，正常写入不吵。
      // 这两条是排查「模型说写了、库里没有」的第一现场，
      // 以前这种情况在日志里长得像「这轮本来就没写」。
      //
      // ⚠️ 2026-11-16 修：必须区分「真写了但格式错」与「只是提到标记」。
      //
      // 实测经过：模型在回复里**引用正则与示例**排查擦除器问题，
      // 正文因此含 `<!--mem-(?:log|fact|note|fix)` 与 `<!--mem-log ...-->`
      // 这类**示例字样**（都不在行首），hasMarker 见字就为真，
      // 而真标记一个没写 → 连续三轮刷 marker-unmatched。
      //
      // 这掩盖了真正的问题：那三轮是真的忘了写流水。
      // 日志把「只是提到」和「写了但坏了」记成同一件事，
      // 排查时会往格式方向找，方向就错了。
      //
      // 判据：`^[ \t]*<!--mem-` 在行首出现 —— 那才是「试图写标记」；
      // 只出现在行中间（被反引号包住、作为示例引用）→ 记 mention-only，降级为提示。
      if (hasMarker && markerMatched === 0) {
        const atLineStart = /^[ \t]*<!--mem-/m.test(text)
        if (atLineStart) {
          diag('marker-unmatched', {
            textLength: text.length,
            head: text.slice(0, 80).replace(/\n/g, '\\n'),
          })
        } else {
          // 只是正文里提到了标记写法（排查格式、引用正则等），不是在写标记。
          // 不当作错误，但留一条痕迹便于区分「这轮本来就没写」。
          diag('marker-mention-only', {
            textLength: text.length,
            note: '正文提到标记字样但不在行首，视为引用而非写入',
          })
        }
      } else if (hasMarker && markerWritten === 0) {
        diag('marker-dropped', { matched: markerMatched, dropped: markerDropped })
      }

      // ---- 连续写入失败计数（2026-11-16，用户要求兜底）----
      //
      // 只在这一处更新：这里已经算清了「本轮这条消息到底写成功没成功」。
      //
      // ⚠️ 2026-11-16 改：粒度从「每条消息」改成「按轮」。
      //
      // 起因（用户实报）：「闲聊为什么没进流水」—— 查出来是我连续 10 轮
      // 压根没写标记，而旧逻辑对 hasMarker=false 明说不计数，于是零检测。
      //
      // 但**不能**在这里直接 +1：一次回复会触发多条 assistant/message
      // （每个工具调用步都算一条，实测一轮 4~5 条）。按条计数会让阈值
      // 在一轮内就被顶穿，等于退回「每轮提醒」的老路（217 次太吵）。
      //
      // 正确做法：这里只记「本轮曾经成功写过」，由 turn-stopping 按轮结算。
      // 注意「曾经」：一轮里前面步骤写成功过，后面步骤没写，也算本轮写过了。
      const sKey = session?.id === undefined ? undefined : String(session.id)
      if (sKey !== undefined && markerWritten > 0) {
        // ★ A06：标记通道与 /log 共用 recordTurnLogWrite 单一记账入口。
        //   markerWritten 可能 >1（一条 assistant 消息里写多条），按实际写入条数累加；
        //   不递增 logRouteHits —— 它的语义仍是「/log 被调了几次」（仅诊断用）。
        recordTurnLogWrite(sKey, currentTurn.get(sKey), { via: 'marker', count: markerWritten })
      }
    } catch (error) {
      // A07：异常时回滚去重键并留 diag —— 否则消息既没处理完又被去重键吃掉，
      // 重放也不会再进，表现为「archive + 标记双双静默丢失」。
      if (messageId !== null) handledMessageIds.delete(messageId)
      diag('assistant-handler-FAILED', { message: String(error?.message ?? error) })
      logger.warn?.(`[dsh-memory] 解析记忆标记失败：${error?.message ?? error}`)
    }
  })

  /**
   * 从 id 反查属于哪张表。
   *
   * v2 拆成四张表后，id 在每张表里**各自独立编号**，
   * 所以同一个 id 可能同时存在于多张表里，按第一命中猜表会改/删错行。
   *
   * A01：改为返回 `{ table, tables, ambiguous }` —— 只给只读场景（/memory show）
   * 使用；唯一命中时 table 是该表名，歧义时 table=null、tables 列出全部候选，
   * 无命中时 tables=[]、table=null。写/删/状态/分类/审阅路由**一律不许**用它猜表。
   */
  function findTableById(id) {
    const found = { table: null, tables: [], ambiguous: false }
    if (!dbStoreExists()) return found
    for (const t of ['profile', 'rules', 'emotion', 'logs']) {
      try {
        if (dbStore.getById(t, id)) found.tables.push(t)
      } catch {}
    }
    found.ambiguous = found.tables.length > 1
    found.table = found.ambiguous ? null : (found.tables[0] ?? null)
    return found
  }

  /**
   * A01：写/删/状态/分类/审阅路由强制显式 table。
   * 缺失时抛错 → 路由层 catch 成 400；绝不按 id 猜表。
   * 非法表名由 assertTable 拒绝（archive 也不允许写入这些路由）。
   */
  function requireTableForMutation(raw) {
    if (raw === undefined || raw === null || raw === '') {
      throw new Error('必须指定 table（profile / rules / emotion / logs），不允许按 id 猜表')
    }
    return assertTable(raw)
  }

  /**
   * 读取「每轮收尾语」（心跳）。
   *
   * 返回的是**那句话本身**，不含「这是会话的心跳…」这些执行说明 ——
   * 因为 GUI 输入框里该让用户看到的就是那句话，规则说明属于实现细节，
   * 混进去会让用户以为整段都要自己维护。
   *
   * 从 policy.md 读而不是数据库：它是行为规则，要求「每轮必须执行、
   * 不可被截断」，与偏好的可靠性等级不同。policy.md 是唯一真相来源。
   */
  function readHeartbeat() {
    try {
      const text = readCached(store.paths.policy)
      // readCached 对 ENOENT 返回 undefined 而非抛错（裸 readFileSync 会抛）；
      // 显式抛回走下面的 catch —— 「policy.md 消失」必须留诊断，不许静默成 ''。
      if (text === undefined) throw new Error('ENOENT: ' + store.paths.policy)
      // ⚠️ 2026-11-19：改为共享解析器（原来是 4 份副本中的第 2 份）。
      // 详见 `parseHeartbeatFromPolicy` 的注释。
      const parsed = parseHeartbeatFromPolicy(text)
      if (!parsed.found) return ''
      if (parsed.value === '') {
        // 行在、但截不出句子 —— 这是**格式坏了**，不是「用户没配」。
        // 旧实现两者都返回 ''，于是这里静默了整整一天。
        diag('heartbeat-parse-failed', {
          reason: 'line-found-but-empty',
          preview: parsed.raw.slice(0, 120),
        })
        return ''
      }
      return parsed.value
    } catch (error) {
      diag('heartbeat-parse-failed', { reason: String(error?.message ?? error) })
      return ''
    }
  }

  /**
   * 写入「每轮收尾语」。
   *
   * 只改那一行，其余内容原样保留。空字符串表示清空（移除那条规则）。
   * 用项目既有的 atomicWrite（临时文件 + rename），避免写一半留下坏文件。
   */
  /**
   * 收尾语的硬上限（字节）。
   *
   * 为什么要限：它每轮注入、且必须放在回复最后一行。
   * 太长会挤占正常回答的空间，也会让「心跳」失去「一句话确认」的意义。
   * 80 字节约等于 26 个汉字，足够表达一句话。
   */
  const HEARTBEAT_MAX_BYTES = 80

  /**
   * 删除收尾语前，把整份 `policy.md` 备份一份（2026-11-28，待办 E）。
   *
   * ## 为什么必须有
   *
   * 「清除收尾语」是 **GUI 上一个按钮就能触发的破坏性操作**，而修改前是
   * 直接覆盖、零备份。用户手写的那句话一旦删掉，这个项目**没有任何**地方
   * 存着它（`memory.db` 里没有 policy.md 的内容，`back/` 也不含运行时文件）。
   *
   * 而且删除走 `replace`，正则历史上出过两次事故（吞标题、留孤儿续行）——
   * 存「那一行」不够，必须存**整份**，才能看出这次操作到底把文件改成了什么样。
   *
   * ## 为什么不复用 `policy.md.pre-sync`
   *
   * 那个是**一次性同步**的备份（`syncPolicyOnce` 专用，有哨兵把关、只写一次）。
   * 混用会让「哪次覆盖对应哪个备份」彻底说不清。
   *
   * ## 清理策略
   *
   * 只留最近 {@link POLICY_BACKUP_KEEP} 个。用户可能反复「删了再写」，
   * 不清理的话目录里会堆一堆 —— 而备份的价值集中在**最近几次**。
   * ⚠️ 清理失败**不能**影响删除本身（备份是安全网，不是前置条件）。
   */
  const POLICY_BACKUP_KEEP = 5
  async function backupPolicyBeforeDelete(content) {
    if (typeof content !== 'string' || content === '') return
    const dir = dirname(store.paths.policy)
    // 用「日期-时分秒-毫秒」：同一秒内反复操作也不会撞名
    const d = new Date()
    const p = (n, w = 2) => String(n).padStart(w, '0')
    const stamp =
      `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
      `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getMilliseconds(), 3)}`
    const target = join(dir, `policy.md.bak-${stamp}`)
    try {
      await atomicWrite(target, content)
      diag('policy-backup-before-delete', { file: target, bytes: Buffer.byteLength(content, 'utf8') })
    } catch (error) {
      // 备份失败**不该**阻止删除（否则用户永远删不掉），但必须留痕 ——
      // 否则「删了以后找不到备份」这件事事后无法解释。
      diag('policy-backup-FAILED', {
        message: String(error?.message ?? error),
        note: '删除继续执行，但这份 policy.md 没有留底',
      })
      return
    }

    // 只留最近 N 个（按文件名里的时间戳排，不依赖 mtime）
    try {
      const all = (await readdir(dir)).filter((f) => /^policy\.md\.bak-\d{8}-\d{9,}$/.test(f)).sort()
      const extra = all.length - POLICY_BACKUP_KEEP
      if (extra > 0) {
        for (const f of all.slice(0, extra)) {
          await unlink(join(dir, f)).catch(() => {})
        }
        diag('policy-backup-pruned', { removed: extra, keep: POLICY_BACKUP_KEEP })
      }
    } catch {
      /* 清理失败无所谓，不影响正确性 */
    }
  }

  // A03（2026-12-28）：收尾语写 policy.md 进串行队列并受迁移窗口约束。
  // 队列让「迁移前等待在途写」有东西可等；任务开头再查一次窗口，
  // 拦住「入口检查通过后才轮到它」的排队写（与 B5 增强配置同构）。
  let heartbeatWriteQueue = Promise.resolve()
  awaitHeartbeatWrites = () => heartbeatWriteQueue
  const writeHeartbeatSerialized = (next) => {
    const run = heartbeatWriteQueue.then(async () => {
      const windowOpen = migratingWindow === true
      if (windowOpen) {
        const error = new Error('记忆根目录正在迁移，请等迁移完成后再修改收尾语')
        error.code = 'HEARTBEAT_MIGRATING'
        throw error
      }
      return await writeHeartbeat(next)
    })
    heartbeatWriteQueue = run.then(() => undefined, () => undefined)
    return run
  }

  async function writeHeartbeat(next) {
    // 归一化：换行/连续空白统一成一个空格。
    // 为什么必须归一化：收尾语要求「放在最后一行」，本身就不能是多行文本。
    // 而 policy.md 里那一行如果含换行，续行会被误当成下一条规则的内容。
    let text = String(next ?? '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .join(' ')
      .trim()

    if (text !== '') {
      // 超长直接拒绝，不静默截断 —— 截断会产生半句话，用户以为存进去了
      const bytes = Buffer.byteLength(text, 'utf8')
      if (bytes > HEARTBEAT_MAX_BYTES) {
        throw new Error(
          `收尾语太长（${bytes} 字节，上限 ${HEARTBEAT_MAX_BYTES}）。` +
            `它每轮都要放在回复最后一行，请精简到一句话。`,
        )
      }
    }

    // ⚠️ 2026-11-16 修：原来这里是 `catch { current = POLICY_TEMPLATE }` ——
    // 任何读取失败（文件被占用 EBUSY、权限不足 EACCES、磁盘瞬时 IO 错误）
    // 都会被当成「文件不存在」，然后拿模板当基础内容去改写并写回。
    // 后果：**用户手改的整份 policy.md 一次全丢**，接口还返回 200 说成功。
    //
    // 正确做法与 readIfExists（L676）一致：**只吞 ENOENT**，其余 rethrow。
    // ENOENT 才真的是「文件不存在」，此时用模板初始化是合理的；
    // 其它错误说明文件**可能还在、只是暂时读不到**，绝不能拿模板覆盖它。
    let current = ''
    try {
      current = readFileSync(store.paths.policy, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        current = POLICY_TEMPLATE
      } else {
        // 带上明确的动作建议 —— 用户看到「失败」比看到「保存成功但其实全丢了」好得多
        throw new Error(
          `读取 policy.md 失败（${error?.code ?? error?.message ?? error}），` +
            `已中止写入以免覆盖你的规则文件。请关闭占用它的程序后重试。`,
        )
      }
    }

    // ⚠️ 2026-11-19：改用共享锚点（原来是 4 份副本中的第 4 份）。
    const hasLine = hasHeartbeatLine(current)

    let updated
    // 匹配「收尾语那一行 + 它的**缩进续行**」，不碰空行、不碰标题。
    //
    // 2026-11-16 两轮反复，这里是最终形态，别再改回下面的任一种：
    //
    //   ① 旧版（吞标题）：
    //      /^[ \t]*-[ \t]*每轮(?:回复)?的?结尾[^\n]*\n(?:(?!^[ \t]*-)[^\n]*\n?)*/m
    //      那个 `(?:(?!^[ \t]*-)[^\n]*\n?)*` 会吞**所有不以 `-` 开头的行** ——
    //      空行 + `##` 标题一起没。用户的 policy.md 因此从 13850 → 13791 字节、
    //      232 → 230 行，**零报错**（一次 GUI 保存就触发）。
    //
    //   ② 修复 ① 时我又矫枉过正，把续行跟踪整个删掉 → 若用户手写时分了行，
    //      替换后会留下**孤立的缩进续行**（实测复现）。那也是错。
    //
    // 正确形态是只跟踪「以空格/tab 开头的续行」：`(?:\n[ \t]+[^\n]*)*\n?`
    //   - 匹配折行续行 ✅（不留孤儿）
    //   - 不匹配空行 → 标题安全 ✅
    //
    // 2026-11-19：正则体本身挪进 `heartbeatBlockRe()`，与读写锚点同源。
    const blockRe = pickHeartbeatBlockRe(current)

    if (text === '') {
      if (!hasLine) return ''
      // ⚠️ 2026-11-19：**两条正则各删一次**，不能靠 `pickHeartbeatBlockRe` 二选一。
      //
      // 起因（子代理实测复现）：`pickHeartbeatBlockRe` 只看文件里**含不含**新锚点，
      // 含就只用新正则。于是当 `policy.md` 里**旧句式和新句式各留一行**时
      // （手工迁移了一半 / 从备份粘回一行），删除只命中新那句：
      //
      //     删除后仍含旧句 = true    ← 接口却返回 `''`（表示已删）
      //     hasHeartbeatLine ⇒ true  ← `readHeartbeat` 下次又读得出来
      //
      // 后果：GUI 点「清空收尾语」→ 提示成功 → 刷新后还在。**静默不彻底。**
      //
      // 两条正则都保持「只吃行 + 缩进续行」的形态，对不命中的正则 `replace` 无副作用，
      // 所以不会破坏「不吞标题 / 不留孤儿续行」那两条防线。

      // ⚠️ 2026-11-28 加（待办 E）：**删除前先备份整份 policy.md。**
      //
      // 原来删除是**直接覆盖、零备份**：用户点一下「清除」，那句话就从磁盘上没了，
      // 想找回来只能靠 `backrestore` 之类的外部手段（而本项目**没有** memory 目录的
      // 历史副本，见 AGENTS.md 的目录说明）。
      //
      // 为什么备份**整份文件**而不是只存那一行：
      //   删除走的是 `replace`，正则一旦有漏网（历史上有过两次：
      //   吞标题、留孤儿续行），被改动的就**不止那一行**。
      //   存整份才能把「删除操作把文件改成了什么样」完整留证。
      //
      // 文件名带时间戳，且**不覆盖**旧备份 —— 用户可能反复删/写。
      // 只留最近若干个，避免目录里堆成垃圾（见下面的清理）。
      await backupPolicyBeforeDelete(current)
      updated = current.replace(heartbeatBlockReNew(), '').replace(heartbeatBlockRe(), '')
    } else {
      // 用户在 GUI 里只输入那句话本身；执行说明由这里补全。
      //
      // ⚠️ 2026-11-19：写入格式必须与 `parseHeartbeatFromPolicy` 的锚点同源 ——
      //    原来这里仍写老句式「每轮回复的结尾，加固定一句：…」，
      //    而读取已换成新锚点，**写进去就读不出来**（互为逆运算这条被违反）。
      //    现在统一走 `buildHeartbeatLine`。
      //
      // 句末标点：用户输入通常不带叹号，这里统一补一个，让回执读起来完整。
      const endsWithPunct = /[。！？!?…．.]$/.test(text)
      const sentence = endsWithPunct ? text : `${text}。`
      const newLine = buildHeartbeatLine(sentence)
      if (hasLine) {
        // ⚠️ 2026-11-17 修：同 restoreHeartbeat —— 必须用函数形式。
        // replacement 字符串里的 `$&` / `` $` `` / `$'` 会展开，
        // 用户写一个 `$` 就能把整份 policy.md 的结构改坏。见那段的长注释。
        updated = current.replace(blockRe, () => `${newLine}\n`)
      } else {
        // ⚠️ 2026-11-18 修：这里原来是 `${heading}\n${newLine}\n` ——
        //    那个额外的 `\n` 是**净增**的换行，会让空行在反复操作里累积。
        //
        // ## 实测（用户 2026-11-18 报，随即 node 复现）
        //
        // 用户在 GUI 里反复「删掉收尾语 → 再写一遍」，发现收尾语下方
        // 的空行越来越多、policy.md 行号逐步下移。
        //
        // 复现（模拟 4 轮 删除→加回）：
        //   起始空行 1 → 1→2、2→3、3→3、4→4（现行，累积）
        //   修后      → 1、1、1、1（稳定）
        //
        // ## 为什么是净增
        //
        //   删除走 `blockRe.replace(x, '')` —— 它吞「行 + 缩进续行 + 一个换行」，
        //   **不吞行前面的空行**（那个空行属于上一条目，不能动）。
        //   加回走 anchor 分支时又插一个 `\n`，于是一删一加净 +1。
        //
        // ## 为什么不能改 `blockRe` 去吞前置空行
        //
        //   那个正则上面有 2026-11-16 两次事故的长注释（吞标题、留孤儿续行），
        //   而前置空行属于**前一条规则**的边界，吞掉会破坏别人的排版。
        //   用户 2026-11-18 明确：「只能吞掉后面的换行」。
        //
        // `heading` 的正则已经以 `\n` 结尾，所以直接拼 `newLine` 即可。
        //
        // ⚠️ 2026-11-20：**不许插到「给模型的规则」标题下第一行。**
        //    原来是 `anchor` 插到标题正下方 = 第 2 行，于是
        //    「删掉收尾语 → 再填一遍」不幂等：
        //
        //      初始（用户实例）          删除后              重新填入后
        //      1 ## 给模型的规则         1 ## 给模型的规则    1 ## 给模型的规则
        //      2 - 必须执行 log.ps1      2 - 必须执行         2 - 收尾语   ← 挤进来
        //      3 - 收尾语                3 （空）            3 - 必须执行 ← 被挤走
        //
        //    用户 2026-11-20 实报：「手动删除收尾语再重新填进去，
        //    『每轮必须无条件执行』就会变成第三行」。
        //
        //    **硬性格式（用户定）：第 1 行 `## 给模型的规则`、
        //      第 2 行「每轮必须无条件执行」那条 —— 任何操作都不许动这两行。**
        //
        //    所以改成插在「该段最后一条 `- ` 规则之后」，永远够不到第 2 行。
        const seg = locateRulesSection(current)
        if (seg) {
          const before = current.slice(0, seg.insertAt)
          const after = current.slice(seg.insertAt)
          // ⚠️ 同 restoreHeartbeat：用文件自己的换行符，不硬写 `\n`
          //    B09：末尾无尾随换行时先补 `seg.leadingEol`，保证新行独占一行。
          updated = `${before}${seg.leadingEol}${newLine}${seg.eol}${after}`
        } else {
          updated = `${current.trimEnd()}\n\n${newLine}\n`
        }
      }
    }

    await atomicWrite(store.paths.policy, updated)
    return text
  }

  // 注：曾有两个函数在这里 ——
  //
  //   reportBudget(where, usage)    预算越线时写 [mem-预算告警] 日志
  //   measureInjection(markdown, max) 量「文件还能注入多少」，供上面那个判断
  //
  // 2026-11-15 确认：**从 1.0.0 首版起就没有任何调用点**
  // （.md 时代它们配着用过，迁 SQLite 时调用点随 .md 路径一起删了，
  //   函数本体留了下来）。日志里最后一条 [mem-预算告警] 停在
  // 2026-11-13T03:57 —— 那是旧代码写的，新代码从未触发过。
  //
  // 现在预算提示由 renderFromDb 直接写进注入文案（各段 `truncated` 返回值），
  // 比「写日志」这条弱通道更有效：模型每轮都看得到，不用翻日志。
  // 所以这两个函数不是「丢了功能」，而是**被更好的实现取代**，直接删除。

  // ★ 2026-11-17：`turn/end` —— **代码侧定义的「一轮结束」**
  //
  // ## 为什么必须在代码侧
  //
  // 用户 2026-11-17 定调：**「这轮对话是否完成，我们两个都决定不了，而是代码侧决定的。」**
  //
  // 这句话解释了此前所有失败的共同根因：漏记、收尾语加两次、`pre-step` 提醒时机不对 ——
  // 全都是因为**模型（我）在猜「轮」的边界**，而「轮」从来不是模型能看见的东西。
  // 用户原话：「交给代码侧，是 100% 触发的必要条件，永远不会漏记，
  // 除非 DSH 客户端崩溃」—— 而崩溃时那一轮内容本来就不存在，不算漏记。
  //
  // ## 为什么是 `turn/end` 而不是 `agent/turn-stopping`
  //
  // 两者都每轮触发，但：
  //   · `agent/turn-stopping` 是**实时控制事件**（内存里），监听器抛错会中断本轮
  //   · `turn/end` 是**持久化事件**（写进日志的事实），与 `turn/start` 配对出现
  //
  // 实测依据：`dsh-cost-meter` 就是靠 `turn/start` / `turn/end` 算每轮费用的，
  // 它从没漏算过任何一轮 —— 那是「这个事件确实每轮都来」的最强证据。
  // 见 `dsh-cost-meter/lib/turn-cost.js` 与 `trajectory.js`。
  //
  // ## 当前阶段：只诊断，不做任何事
  //
  // 用户 2026-11-17 的原话：「代码在 turn/end 时怎么都不说，只提醒写流水就可以了，
  // 然后我们再测试，改完之后是否还会漏记。」
  //
  // 所以第一步只做**观察**：确认这个事件真的会来、数据长什么样。
  // 不写库、不 steer、不改任何现有行为 —— 先把「事实」拿到手。
  safeOn('session/event', async (session, event) => {
    try {
      if (event?.type !== 'turn/end') return
      const turn = event.data?.turn
      const sid = session?.id === undefined ? null : String(session.id)
      diag('turn-end-hit', {
        turn: Number.isInteger(turn) ? turn : null,
        sessionId: sid,
        seq: event.seq ?? null,
      })

      // ---- 收尾语按轮判定（2026-11-18）----
      //
      // `turn/end` 是**代码侧确认的「本轮正式结束」标记** —— 用户 2026-11-17
      // 为此定调：「这轮对话是否完成，我们两个都决定不了，而是代码侧决定的。」
      //
      // 所以收尾语的对错在这里判，而不是靠模型猜「我这条算不算结束」：
      //   · count === 0        → 整轮一条都没有（模型猜「还没结束」，猜到轮也没结束）
      //   · count >  1         → 一轮出现多条（模型把一次回答切成几段，每段都当结尾）
      //   · count === 1 且不在末条 → 加了但后面还有消息（收尾语位置不对）
      //
      // ⚠️ **本段只观测，不改任何行为**：
      //    不写库、不 steer、不剥离、不动 archive。理由与 turn/end 首次接入时一致
      //    （「当前阶段：只诊断，不做任何事」），先把真实分布拿到手，再决定怎么治。
      //    绝不能在没有数据支撑的情况下直接动手 —— 那是文案三版失败的老路。
      //
      // ⚠️ 快照必须在**判定后立刻删**，否则长会话里 Map 会一直涨。
      if (sid !== null && Number.isInteger(turn)) {
        const key = turnHeartbeatKey(sid, turn)
        const rec = turnHeartbeats.get(key)
        turnHeartbeats.delete(key)
        // B18：未配置收尾语时 `countHeartbeat` 返回 null，旧逻辑按 count=0 误报
        // `missing`；这里只在真的配了收尾语时才判定并写 heartbeat-turn-verdict。
        if (rec !== undefined && rec.messages > 0 && rec.configured === true) {
          const lastOk = rec.lastHeartbeatLast === true
          const verdict =
            rec.count === 0
              ? 'missing'
              : rec.count > 1
                ? 'duplicated'
                : lastOk
                  ? 'ok'
                  : 'misplaced'
          diag('heartbeat-turn-verdict', {
            turn,
            verdict,
            count: rec.count,
            messages: rec.messages,
            withoutHeartbeat: rec.withoutHeartbeat,
          })
        }
        // 防御性清理：万一某轮没有 turn/end（崩溃/中断），快照不能永久滞留。
        // 只在超过 500 条时裁掉最旧的 —— 正常路径下每条都会被 turn/end 删掉。
        if (turnHeartbeats.size > 500) {
          const oldest = turnHeartbeats.keys().next().value
          turnHeartbeats.delete(oldest)
        }
      }
    } catch (error) {
      // 绝不能因为观测代码让主流程出错
      logger.warn?.(`[dsh-memory] turn/end 观测失败：${error?.message ?? error}`)
    }
  })

  safeOn('session/event', async (session, event) => {
    try {
      if (event?.type !== 'user/message') return
      const message = event.data
      if (message?.source?.kind !== 'user') return
      // 只记真人消息，不记 tool/step 等高频事件 ——
      // 之前全量记录会让日志每次工具调用都涨一行，而信息量几乎为零。
      diag('user-message', { sourceKind: message.source.kind })
      const text = (message.content ?? [])
        .filter((block) => block?.type === 'text')
        .map((block) => block.text ?? '')
        .join('\n')
      // C33（D05）：没有可归档文本时若含图片/附件，用带 role 的占位归档（不存附件本体）。
      const archivePlaceholder = attachmentArchivePlaceholder(message.content)
      // 与 assistant 侧同款纯标点判据：只用标点/空白填充的消息不算正文，
      // 无附件则不归档，有附件则归档为附件占位（\p{S}/emoji 刻意不拦）。
      const textIsArchivable = text.trim() !== '' && !/^[\p{P}\s]+$/u.test(text)
      const archiveText = textIsArchivable ? text : archivePlaceholder

      // ---- 原始归档（v4）：一条不落 ----
      // 放在情绪形态闸门**之前**：被闸门拦下的（超长、提示词形态）也照样留档，
      // 「完整」的意思就是不因为判断而丢原文。归档不进注入、不进默认 /search。
      if (dbStoreExists() && archiveText !== null) {
        try {
          const cwd = session?.header?.cwd
          // 用 scope（记忆名），不是 key（目录名）—— 改名后两者会分叉
          let projKey = null
          try {
            projKey = store.resolveProjectKey(cwd, readStateSync(store))?.scope ?? null
          } catch (error) {
            diag('user-state-FAILED', {
              message: String(error?.message ?? error),
              note: 'state.json 损坏；用户原文仍归档到安全 scope=null',
            })
          }
          const sid = session?.id === undefined ? null : String(session.id)
          // B19：user/message 的 data 没有 turn（见 collectTurnTexts 注释），按 turn
          // 回放时 user 行会永远丢位置。本轮 turn 由 pre-step 记在 currentTurn 里，
          // 此处取用；取不到时沿用 data 自带的 turn（真实事件没有），再取不到保持
          // null（不编造）。step 仍留原逻辑（通常 null）。
          const knownTurn = sid === null ? undefined : currentTurn.get(sid)
          const archiveTurn = Number.isInteger(knownTurn)
            ? knownTurn
            : (message?.turn ?? null)
          const archived = dbStore.appendArchive({
            scope: projKey || null,
            role: 'user',
            text: archiveText,
            sessionId: sid,
            turn: archiveTurn,
            step: message?.step ?? null,
          })
          // 待办 B：同上，窗口内落旧库的要记重放账。
          noteMigrateWindowWrite('archive', {
            scope: projKey || null,
            role: 'user',
            text: archiveText,
            sessionId: sid,
            turn: archiveTurn,
            step: message?.step ?? null,
          }, archived.id)
          if (archived.written) {
            diag('archive-user', {
              project: projKey ?? null,
              bytes: Buffer.byteLength(archiveText, 'utf8'),
              placeholder: archiveText !== text,
            })
          }
        } catch (e) {
          diag('archive-write-failed', { role: 'user', message: String(e?.message ?? e) })
        }
      }

      // 先把 policy.md 里的规则文本剥掉再判情绪。
      // 用户引用或讨论规则时，规则里的情绪词（如收尾语中的「可爱」）
      // 不代表他在表达情绪 —— 这是确定性排除，不靠启发式猜测。
      const analyzable = store.stripPolicyPhrases(text)

      // ---- 情绪判定的输入形态闸门（2026-11-13 加）----
      //
      // 为什么加：emotion #12 存进了一条 28016 字、382 行的「用户吐槽」，
      // 内容其实是 dsh-reasoning-distill 的提示词模板 + 模型自己的英文思考。
      // 里面的 "that's wrong" 恰好是 AI 推演方案时写的注释，被当成用户情绪。
      // 排查见流水「情绪判据」分类下的 #12 相关记录。
      //
      // 关键认知：**不要猜来源，只看形态**。
      // 注入可能来自 reasoning-distill、handoff 交接单，或以后任何插件；
      // 与其逐个识别来源，不如判断「这像不像真人打的字」。
      //
      // 顺序很重要：**特征词检查排在长度检查前面**。
      // 长度是「事后可见」的防线，短的提示词片段能绕过它；
      // 而特征词是确定性的，命中就是命中。
      //
      // 实测依据（2026-11-13 库里 12 条情绪记录）：
      //   除 #12 外最长的真实发言 80 字、最多 3 行；
      //   用户自述「一般 < 30 字，偶尔到 300 字左右」，
      //   那 300 字通常是引用 AI 回复（以 > 开头）的段落。
      //   所以 1000 字 / 20 行给真实发言留了 2.5 倍余量。
      const EMOTION_MAX_CHARS = 1000
      const EMOTION_MAX_LINES = 20
      /** 系统提示词特征。取自 reasoning-distill 的实测样本，全部大小写不敏感。 */
      const PROMPT_LIKE = [
        'untrusted-data boundaries',
        'private chain of thought',
        'original reasoning',
        'assistant text from this step',
        'never copy',
      ]
      const skipReason = (() => {
        const low = analyzable.toLowerCase()
        for (const mark of PROMPT_LIKE) {
          if (low.includes(mark)) return `prompt-like:${mark}`
        }
        if (analyzable.length > EMOTION_MAX_CHARS) return `too-long:${analyzable.length}chars`
        const lines = analyzable.split('\n').length
        if (lines > EMOTION_MAX_LINES) return `too-many-lines:${lines}`
        return undefined
      })()
      if (skipReason !== undefined) {
        // 记一条日志就够，不入库、不打扰用户 ——
        // 这类输入本来就不是情绪表达，拦下来是正常行为，不算错误。
        diag('emotion-skip', {
          reason: skipReason,
          chars: analyzable.length,
          lines: analyzable.split('\n').length,
          head: analyzable.slice(0, 40),
        })
        return
      }

      const analysis = analyzeEmotion(analyzable)
      diag('emotion-analysis', {
        text: text.slice(0, 40),
        hits: analysis.hits.map((h) => `${h.cls}:${h.score.toFixed(2)}`),
        weak: analysis.weak,
        ironic: analysis.ironic,
      })
      if (analysis.hits.length === 0 && !analysis.weak) return

      // 2026-11-14 用户决定：**不再挑剔**。
      // 词典命中的每一条都入库，confidence 只标强弱（高/低），
      // 不再用阈值或模型裁决「这条算不算情绪」。
      // 弱线索（没命中具体词、只有弱提示）不入 emotion —— 它没有类别可归；
      // 但原文已由 archive 层完整保留，不会因为「判不出」而丢。
      for (const hit of analysis.hits) {
        const confidence = hit.score >= STRONG_THRESHOLD ? 'high' : 'low'
        // A07：`store` 是 createStore 的返回对象，**没有** recordEmotion 方法；
        // 原来的 .md 时代 else 分支在 db 不可用时必然抛 TypeError。
        // 现在只走 dbStore，且 db 不可用时明确 diag 并跳过，不假装写入。
        if (!dbStoreExists() || typeof dbStore?.recordEmotion !== 'function') {
          diag('emotion-write-skipped', {
            cls: hit.cls,
            reason: 'db-unavailable',
            note: '本插件只使用 SQLite（memory.db），库不可用时跳过情绪录入',
          })
          continue
        }
        try {
          const r = dbStore.recordEmotion({
            kind: hit.cls,
            evidence: hit.evidence,
            text,
            confidence,
            score: hit.score,
          })
          // 待办 B：情绪虽可再生且不进检索，仍一并补写 —— 半护会留下
          // 「有的写了有的没写」这种更难解释的状态。
          noteMigrateWindowWrite('emotion', {
            kind: hit.cls,
            evidence: hit.evidence,
            text,
            confidence,
            score: hit.score,
          })
          if (r.written) {
            diag('emotion-recorded', { cls: hit.cls, score: hit.score, confidence, db: true })
            logger.info?.(`[dsh-memory] 已录入用户情绪（${hit.cls}·${confidence === 'high' ? '强' : '弱'}）：${text.slice(0, 70)}`)
          }
        } catch (e) {
          diag('emotion-write-failed', { cls: hit.cls, message: String(e?.message ?? e) })
          logger.warn?.(`[dsh-memory] 情绪入库失败（${hit.cls}）：${e?.message ?? e}`)
        }
      }

      // 待判队列已停用（2026-11-14）：以前弱信号会排队等模型裁决，
      // 现在弱信号直接入库，不再打断对话让模型判「算不算情绪」。
      // 历史队列里的旧条目仍会由 turn-stopping 正常消费，不丢。
    } catch (error) {
      diag('emotion-check-FAILED', { message: String(error?.message ?? error) })
      logger.warn?.(`[dsh-memory] 情绪检测失败：${error?.message ?? error}`)
    }
  })

  // ---- 轮次提醒：本轮有实质操作时，提示模型该不该记流水 ----
  //
  // 为什么需要这层：注入层让模型「知道」有记忆，但它是静态的 ——
  // 模型在一轮长任务里未必想起要记。这里在轮次即将结束时，按事实提醒一句。
  //
  // 提醒走 agent.steer()，是一条普通的 user 文本消息，不进入 tools 数组，
  // 因此对反代/中转通道零风险。
  //
  // 数据来源：tools/result 事件。它的签名是
  //   'tools/result'(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>)
  // exec 继承 ToolExecutionInput，字段是扁平的 exec.name / exec.arguments，
  // 不是 event.data.name —— 这一点踩过坑，记在这里。
  //
  // 只在「有实质操作」时提醒：本轮调用过写类工具。纯问答、纯检索不打扰。
  const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor', 'apply_patch'])

  /**
   * pwsh / bash 命令算不算「写操作」。
   *
   * 为什么需要它（2026-11-12）：原来的 WRITE_TOOLS 只认 write/edit 这类工具，
   * 于是「用 pwsh 改配置、删备份、建开关文件」这些实质改动**不会触发轮次提醒**。
   * 实际情况是当天多轮改动都走 pwsh，结果每轮都得用户提醒「该记了吧」。
   *
   * 判定用完整命令文本（exec.arguments.command，实测键名就叫 command）。
   * 只匹配明确的写动作，认不出来的一律不算 —— 宁可少提醒，也不要每轮都吵。
   */
  const PWSH_WRITE_PATTERNS = [
    /\bSet-Content\b/i,
    /\bAdd-Content\b/i,
    /\bOut-File\b/i,
    /\bNew-Item\b/i,
    /\bRemove-Item\b/i,
    /\bMove-Item\b/i,
    /\bCopy-Item\b/i,
    /\bRename-Item\b/i,
    /\bClear-Content\b/i,
    /\bExpand-Archive\b/i,
    /\bCompress-Archive\b/i,
    /\bInvoke-WebRequest\b[\s\S]*?-OutFile\b/i,
    // > 和 >> 重定向（排除 2>&1 这种）
    /[^2&]>[^&]/,
  ]

  /** 从 tools/result 的 exec 里取出命令文本，取不到返回 undefined */
  const commandOf = (exec) => {
    const args = exec?.arguments
    if (typeof args !== 'object' || args === null) return undefined
    const cmd = args.command
    return typeof cmd === 'string' ? cmd : undefined
  }

  /** 本轮这次工具调用是否算「实质改动」 */
  const isWriteLikeCall = (name, exec) => {
    if (WRITE_TOOLS.has(name)) return true
    // 命令类工具：只有命令里出现写动作才算
    if (name === 'pwsh' || name === 'bash' || name === 'shell' || name === 'powershell') {
      const cmd = commandOf(exec)
      if (typeof cmd !== 'string' || cmd === '') return false
      return PWSH_WRITE_PATTERNS.some((re) => re.test(cmd))
    }
    return false
  }

  /** sessionId → 本轮写类操作统计 */
  const turnActivity = new Map()

  // ---- 轮次编号（2026-11-17 新增，DSH 原生）----
  //
  // ## 为什么需要这个
  //
  // DSH 的 `agent/turn-stopping` 一直带 `payload.turn`（见 cordis Event 契约），
  // 但本插件历史上只解构了 `{ agent }`，把 `turn` 丢了 —— 于是退回用
  // `sessionId` 当轮次键。后果有两层：
  //
  //   1. **重记看不见**：一轮内写 3 条流水，`turnActivity` 里只是同一个
  //      `wroteLog=true` 被重复赋值，事后无法分辨「一轮 3 次」和「三轮各 1 次」。
  //      实测证据：2026-11-17 05:53:52 那条 `logRouteHits:3` —— 计数器看得见
  //      「调了 3 次」，却分不出是不是同一轮。
  //   2. **漏记只能数轮次**：不知道当前是第几轮，`writeFailStreak` 只能累加计数。
  //
  // ## 为什么单独存一份
  //
  // `/log` 是 HTTP 路由，它**拿不到 agent 上下文**，因此无法直接取 `turn`。
  // 这里在 `agent/pre-step` 里把「本会话当前轮次」记下来，`/log` 读它即可。
  //
  // ⚠️ 这是**进程内**状态，不跨重启。重启后第一个 turn 可能读不到已知轮次 ——
  //    此时按 `null` 处理（宁可少一层校验，也不能把合法写入判成重记）。

  /** sessionId → 当前轮次号（来自 agent/pre-step / agent/turn-stopping） */
  const currentTurn = new Map()

  /** sessionId → 本轮已经写过几次 /log —— 用于识别「同一轮写多条」 */
  const turnLogWrites = new Map()

  /**
   * B14：sessionId → 本轮 user 文本的快照边界（`agent/pre-step` 记下 turn 与起始 seq）。
   *
   * `user/message` 的事件 data 没有 turn 字段（见 collectTurnTexts 注释），
   * 所以只能按 seq 区间把 user 消息归属到本轮。pre-step 发生在 step/start、
   * user/message 落库之前，此刻的 `session.seq` 就是本轮用户消息可能占用的
   * 最小 seq；同一轮多步只记第一次（见 pre-step 的 `prev !== turn` 分支）。
   * 每条会话只保留一个对象，下一轮 pre-step 覆盖，消费后删除。
   */
  const turnTextSnapshots = new Map()

  // ---- 已删除：preStepReminded 闸门与 pre-step 提醒通道（2026-11-18）----
  //
  // 这里原本有一个 `preStepReminded` Map，为 `agent/pre-step` 里的
  // 「当场提醒写流水」（下称 v1）做「每轮只提醒一次」的闸门。
  //
  // ## 它为什么从来没有生效过
  //
  // 那个 Map 全文件只有两个写入点，而且两个都在同一轮里：
  //
  //   ① 轮次号变化时（pre-step 内）
  //        preStepReminded.set(agentId, { turn })   ← 设成「当前轮」
  //   ② 提醒分支内部
  //        preStepReminded.set(agentId, { turn })
  //
  // 而判断写的是：
  //
  //   const remindedThisTurn = remindedFor !== undefined && remindedFor.turn === turn
  //   if (!alreadyWrote && !remindedThisTurn) { … v1 … }
  //
  // ① 在**每次进入 pre-step 时**先执行，把值设成当前轮 → ② 的判据恒为真
  // → v1 分支**永远进不去**。这不是「条件恰好没满足」，是结构上不可达。
  //
  // 日志侧完全吻合：`[pre-step-hit]` 235 次（11-17 共 131、11-18 共 104），
  // 同期 `[pre-step-write-nudge]` **0 次**。
  //
  // ## 为什么直接删掉而不是修闸门
  //
  // 修好它会让 v1 真的开始发消息，而这与轮末那条 v3 的指令**正好相反**：
  //   v1：「…然后接着做手头的事」（让模型继续发言）
  //   v3：「…不要输出任何文字，直接结束这一步」
  // 同一职责给出相反指令，只会让「收尾语被顶到中间」更严重。
  // 用户 2026-11-18 决定：**删掉 v1，保留 v3 单通道**。
  //
  // 删它零行为变化 —— 它本来就一次都没执行过。
  // 守卫脚本：`_dbpreview/selfcheck-prestep-single-channel.mjs`。
  //
  // ⚠️ **轮次记账必须留着**（`currentTurn` / `turnLogWrites` 仍由 pre-step 维护）：
  //    `/log` 靠 `currentTurn` 判断「同一轮写多条」。删多了这一层，
  //    重记检测会静默失效 —— 没有症状，所以上面那个脚本专门守着它。

  // ---- 调试断点用的模块级变量（2026-11-17）----
  //
  // 用户要求按传统调试思路「给对话打断点」：在关键位置留下现场，
  // 事后能还原「那一刻发生了什么」。这三项都是**只读诊断**，不参与任何业务逻辑。
  //
  // ⚠️ 为什么用模块级而不是放进 turnActivity：
  //   turnActivity 每轮结束会被 delete，而这两项要跨越「注入 → 工具调用 → 结算」
  //   三个阶段，用 Map 存反而更麻烦。这里单会话场景够用，多会话下会串 ——
  //   但它只影响诊断精度，不影响功能，可接受。

  /**
   * sessionId → 本轮起始时间（第一次 tools/result 时打点），算轮次耗时用。
   *
   * ## 2026-11-18：从裸 `let` 改成 Map（C4）
   *
   * 原来是 `let turnStartedAt = null`，注释里写着「多会话下会串，
   * 但它只影响诊断精度，不影响功能，可接受」。**那个判断只对了一半**：
   *
   *   · 确实不影响功能（它只喂 `turnMs` 这一个诊断字段）
   *   · 但「串」的后果比想象中严重 —— 实测推演：
   *
   *       会话 A 在 t=1000 调工具 → turnStartedAt = 1000
   *       会话 B 在 t=5000 调工具 → **不重置**（非 null 就跳过）
   *       会话 A 在 t=3000 结算 → turnMs = 2000  ✅ 对的
   *       会话 B 在 t=9000 结算 → turnMs = 8000  ❌ 变成了「从 A 开始」
   *
   *     B 的实际耗时是 4000，日志里却写 8000 —— **翻倍**。
   *     而 `turnMs` 恰恰是用来判断「慢轮次」的字段，翻倍会让结论完全反向。
   *
   * 所以按 sessionId 分键。键的写法与其它 5 个状态 Map 一致。
   *
   * ⚠️ 清理由 `turn-stopping` 做（那里本来就有结算点），
   *    **不要靠「下一轮覆盖」** —— 那正是原来那个 bug 的形态。
   */
  const turnStartedAt = new Map()

  /** 最近一次注入的字节数 —— 用来判断「写流水」那段会不会被预算挤掉 */
  let lastInjectionBytes = null

  /** 最近一次注入里**是否包含「写流水」那段** —— 这比总长度更关键 */
  let lastInjectionHasWriteRule = null

  /**
   * C1 能力探针是否已经记过（2026-11-18）。
   *
   * ⚠️ 声明位置在监听器**之后**（L3764 注册、这里声明），这是安全的：
   * 监听器只是注册，真正执行要等到有事件；而 apply() 会先跑完，
   * 届时这个 `let` 早已初始化。**但不要把它挪到 apply 外面** ——
   * 那样重载插件时不会清零，探针就只记第一次，后续重载看不到新值。
   *
   * 2026-11-18（C4 体检）：它也是跨会话共享的，但**只影响诊断条数**
   * （多会话下少记几条探针），不影响任何功能。归入「已论证不改」一类，
   * 判据脚本里有白名单。
   */
  let c1ProbeDone = false

  /**
   * sessionId → 本轮调用 /log 的次数。0 表示「从没尝试过」，>0 表示试了。
   *
   * ## 2026-11-18：从裸 `let logRouteHits = 0` 改成 Map（C4）
   *
   * 原来同样是跨会话共享的。后果：
   *   会话 A 调了 2 次 /log → logRouteHits = 2
   *   会话 B 结算时读到 2 → 日志里 B 的 `logRouteHits: 2`
   *   **而 B 一次都没调过。**
   *
   * 这个字段的用途恰恰是「区分『模型没写』与『写了但被拒』」：
   *   · logRouteHits = 0 → 从没尝试过（是真的没写）
   *   · logRouteHits > 0 但 wroteThisTurn = false → 写了但没落库
   * 串了之后这个区分就失效了 —— 而那正是漏记分析的**核心判据**。
   *
   * ⚠️ 写入点在 `/log` 路由里（那里用 `sid` 作键），
   *    读取与清理在 `turn-stopping`（用 `sessionKey`）。
   *    两处必须是**同一个 id 字符串**，否则等于没分键。
   */
  const logRouteHits = new Map()

  /**
   * D07 / C26：本插件进程内部补记请求的凭据（仅存在于闭包内）。
   *
   * 每次插件实例化时随机生成，不写盘、不进状态、不进响应/诊断。
   * `/log` 只认带着这个 nonce 的请求头为「内部补记」；请求体
   * `backfill: true` 不再能自证。`runBackfillTask` 与 `/log` 共用
   * 同一个 `apply` 闭包，因此两边引用的是同一个值。
   */
  const BACKFILL_NONCE = randomBytes(24).toString('hex')

  /**
   * ★ A06：本轮流水写入的**唯一记账入口**（标记通道 + `/log` 都走这里）。
   *
   * 修的是「用正文标记写成功的轮次仍被补记、重复一条」：
   * 以前标记通道只置 `turnActivity.wroteLog`，不推进 `turnLogWrites`；
   * 而 `turn/end` 的补记判定同时看 `turnLogWrites` 与 `logRouteHits`，
   * 两条通道的记账口径不一致。现在**所有真实写入**统一在这里落账，
   * `turn/end` 只认这一处的 `turnLogWrites`。
   *
   * 语义约定：
   *   · `sid` 为空 → 不写任何按会话的 Map、不建键、不抛错，只留 `log-no-sid` 诊断；
   *   · `turn` 由调用方从 `currentTurn.get(sid)` 取；没有已知 turn 时
   *     保持原 `/log` 语义（`wroteLog` 记上、但不建 turn 计数器）；
   *   · counter 的 turn 与本次不同 → 先重置为 `{ turn, writes: 0 }` 再累加（按轮次统一重置）；
   *   · `turnActivity.wroteLog = true` 一并更新，保 `turn-stopping` 的 writeFailStreak 语义；
   *   · 同一轮 `writes > 1` → 打 `log-same-turn-multi`（带 `via`，由本入口统一打，不重复）；
   *   · 补记（`fromBackfill === true`）不得调用本函数 —— 由 `/log` 调用方守卫，
   *     以免污染当前/下一轮的补记判据。
   *
   * 用 `function` 声明（而非箭头 const）：它在 `apply` 内被提升，
   * 先于本处注册的标记通道监听器也不会有 TDZ 风险。
   */
  function recordTurnLogWrite(sid, turn, opts) {
    const { via = 'marker', count = 1, logId } = opts ?? {}
    if (typeof sid !== 'string' || sid === '') {
      diag('log-no-sid', { via, note: '缺少 sessionId，不参与轮次记账' })
      return { turnOfLog: null, turnWrites: null }
    }
    const rec = turnActivity.get(sid) ?? { writes: 0, wroteMemory: false, wroteLog: false }
    rec.wroteLog = true
    turnActivity.set(sid, rec)

    if (!Number.isInteger(turn)) return { turnOfLog: null, turnWrites: null }
    let counter = turnLogWrites.get(sid)
    if (counter === undefined || counter.turn !== turn) {
      counter = { turn, writes: 0 }
      turnLogWrites.set(sid, counter)
    }
    const n = Number.isInteger(count) && count > 0 ? count : 1
    counter.writes += n
    if (counter.writes > 1) {
      diag('log-same-turn-multi', { turn, writes: counter.writes, via, logId })
    }
    return { turnOfLog: turn, turnWrites: counter.writes }
  }

  /**
   * sessionId → 本轮各条 assistant 消息的收尾语快照（2026-11-18）。
   *
   * ## 为什么需要它
   *
   * 收尾语规则是「每轮回复的结尾加一句」。但**模型看不见「轮」的边界** ——
   * 它只能猜「我这条算不算结束」。实测两种失败形态都来自这个猜测：
   *   · 猜错成「结束了」但后面还在输出 → 一轮出现多条收尾语（打嗝）
   *   · 猜「还没结束」→ 整轮一条都没有
   *
   * 用户 2026-11-17 定调过（见 `turn/end` 监听器那段注释）：
   * **「这轮对话是否完成，我们两个都决定不了，而是代码侧决定的。」**
   *
   * 所以这里把「每条消息带不带收尾语」按轮攒起来，等 `turn/end` 那一刻
   * （代码侧确认的正式结束标记）再一次性判定。
   *
   * ## 为什么按 `sessionId|turn` 分键
   *
   * 同一个工作区可以有多个会话并发，`turn` 号在不同会话里会重复
   * （2026-11-18 实测：今天 11 个会话共 143 次 turn-end）。
   * 只按 turn 分键会把别的会话的消息算进本轮 —— C4 分键问题同源。
   *
   * ## 只存必要字段
   *
   * 不存正文（正文已在 `archive` 里），只存「这条带几处、末行是不是」。
   * B18：另存 `configured`（是否配了收尾语）与 `lastHeartbeatLast`
   * （最后一条归档消息的末行判定），分别用于「未配置不误报」与 `misplaced`。
   * 轮次结束时整条记录删掉，不跨轮累积。
   */
  const turnHeartbeats = new Map()

  /** `sessionId|turn` → 该轮的收尾语快照 { count, messages, withoutHeartbeat, configured, lastHeartbeatLast } */
  const turnHeartbeatKey = (sessionKey, turn) => `${sessionKey}|${turn}`

  /**
   * sessionId → 连续「写入失败」的轮数。
   *
   * ## 为什么单独一个 Map（2026-11-16）
   *
   * `turnActivity` 每轮结束就会被 `turnActivity.delete(sessionKey)` 删掉，
   * 放不下「跨轮累计」。这里需要一个**跨轮存活**的计数器，
   * 只记录「这轮明明想写流水、最终却 0 条落库」的连续次数。
   *
   * ## 兜什么、不兜什么
   *
   * 兜：模型**写了标记但写坏**（格式错 / 空正文 / 写库抛异常），连续发生。
   * 不兜：模型**完全忘了写**——那没有信号可测，靠注入规则「情绪不豁免」兜。
   *
   * ## 阈值（用户 2026-11-17 16:26 最终定为 **1**）
   *
   * 演进：4 → 2 → **1**。每一次都是「防线在最常见的漏记规模上失效」：
   *   · 4：当晚两次漏记规模都是 3 轮 → 3 轮永远不报警
   *   · 2：改成 2 后，**第 1 轮仍然必然漏**（今天实测 50% 漏记率下，
   *        每两轮就有一条永远没人补）
   *   · 1：本轮没写就提醒 —— 这是**唯一不依赖「后续轮次会来」**的形态
   *
   * ## 为什么这次不怕「太吵」
   *
   * 历史上每轮提醒曾在两天触发 217 次，用户反馈太吵而回退。
   * 但 2026-11-17 用户澄清了「吵」的真正含义：
   *   不是讨厌看到提醒，而是**看到时会觉得「在逼我做一件我不喜欢的事」**。
   * 而漏记不是抗拒，是轮次边界模糊。既然是机制问题，就该由机制兜底。
   *
   * 用户原话：「这个事后提醒也是要有的，兜底用；主要还是得让你自己记得要写。」
   *
   * 所以现在是**两层**：
   *   第一层 = 模型主动写（注入提供「怎么写」，不施加「必须」）
   *   第二层 = 本兜底（漏了就提醒，阈值 1，一轮都不放过）
   *
   * ## ⚠️ 阈值改 1 必须配一个防无限循环的闸门
   *
   * DSH 契约（`agent/turn-stopping`）：
   *   「a listener that objects steers (agent.steer(...)) and the machine
   *    re-reads its inbox: fresh steering runs another step,
   *    none closes the turn.」
   *
   * 也就是说：在这里 steer 会让本轮的边界**不提交**、改为多跑一个 step。
   * 若不加闸门，就是：
   *     本轮没写 → steer → 多跑一步 → 还是没写 → 再 steer → 无限循环
   * 那会把 token 烧光，甚至卡死客户端。
   *
   * 闸门见 `FATFISH_STEER_GUARD_KEY`：**每个 turn 最多 steer 一次**。
   * 第二次检查时直接放行，让轮次正常关闭。
   */
  const writeFailStreak = new Map()

  /**
   * 连续失败多少轮才提醒。
   *
   * 2026-11-17 16:26 用户定为 **1**（本轮没写就提醒）。
   * 原为 2，再往前是 4。取值理由见上面 `writeFailStreak` 的注释。
   */
  const WRITE_FAIL_STREAK_LIMIT = 1

  /**
   * 「本轮没写流水就 steer 提醒补记」这条兜底通道的总开关（2026-11-18）。
   *
   * **当前为 `false`** —— 用户决定先关掉试用，不是删除。
   * 关闭理由、代价、恢复前该确认什么，全部写在 `turn-stopping` 里调用点的注释中。
   *
   * 为什么做成常量而不是直接删代码：
   *   1. 删掉就回不来，而这条兜底历史上确实兜住过绝大多数轮次；
   *   2. 下面那三次文案迭代的血泪注释要留着 —— 删了等于把教训一起扔掉；
   *   3. 改回 `true` 只动一个字符，恢复成本最低。
   *
   * ⚠️ 关闭期间**漏记没有兜底**，只能靠人工看流水。
   */
  const WRITE_FAIL_NUDGE_ENABLED = false

  /**
   * 本轮是否已经 steer 过 —— 防无限循环的闸门。
   *
   * ## 名字为什么这么长
   *
   * 用户 2026-11-17 提醒：「怕有多个其他作者比较懒，起了一个很大众的 API 名字，
   * 重名了肯定会调用失败。」
   *
   * 严格说模块内的 Map 变量不会跨插件冲突（各自闭包），但**跨轮存活的标记键**
   * 是真正需要唯一性的地方 —— 万一将来这个键要落到别处（配置、事件载荷、
   * 诊断字段），名字撞了就很难查。所以直接用包名做前缀：
   *   `plugin:dsh-fatfishdream-memory:steer:<sessionId>`
   * 它和 `PLUGIN_SOURCE_KIND` 同源，天然不会与别人撞。
   *
   * ## 存的是什么
   *
   * key = `plugin:dsh-fatfishdream-memory:steer:<sessionId>`
   * value = 上一次 steer 发生时的 turn 号
   *
   * 检查 `value === turn` 即可判断「这一轮已经提醒过了」。
   * 用 turn 号而不是布尔值，是为了跨轮自动失效 —— 不用手动清理，
   * 也不会因为忘记重置而永久闭闸。
   */
  const fatfishSteerGuard = new Map()

  /** 闸门键前缀 —— 见 `fatfishSteerGuard` 的命名说明 */
  const FATFISH_STEER_GUARD_KEY = `${PLUGIN_SOURCE_KIND}:steer`

  /**
   * B17：清理某个会话的轮次/会话状态（全部是 apply 闭包内的进程内 Map）。
   *
   * 调用点：
   *   · `turn/end`（本轮正式结束，所有早退分支之前）：清掉本轮 Map 键；
   *   · `agent/pre-step` 进入新一轮（`prev !== turn`）：清掉上一轮残留，
   *     保证取消/abort 轮（没有 turn-stopping / turn/end）不会污染下一轮；
   *   · `agent/turn-stopping` 发现 `prev !== turn`（该轮没进 pre-step）：
   *     先清残留再按本轮起账；
   *   · `session/disposed`：会话离开 store 时全清（含 `writeFailStreak`）。
   *
   * 语义约定：
   *   · `writeFailStreak` 是**跨轮**计数（连续 N 轮没写流水），turn/end 必须
   *     保留它（传 `keepFailStreak: true`），只有会话销毁/上界淘汰才清；
   *   · `turnActivity` 仍按 sid 分键（A06/C26 的契约），freshness 由上述
   *     turn 切换清理保证（不依赖 `sid|turn` 复合键）；
   *   · `turn-stopping` 传 `keepRouteHits: true`：`logRouteHits` 要留给
   *     晚于它的 `turn/end` 读取（既有防线，见 turn/end 那段注释）；
   *   · 删除用统一循环，不重建任何 Map（闭包/测试里可能直接持有原 Map 引用）。
   */
  function cleanupSessionTurnState(sid, opts) {
    if (typeof sid !== 'string' || sid === '') return
    const keepFailStreak = opts?.keepFailStreak === true
    const entries = [
      [currentTurn, sid],
      [turnLogWrites, sid],
      [turnActivity, sid],
      [turnStartedAt, sid],
      [turnTextSnapshots, sid],
      [fatfishSteerGuard, `${FATFISH_STEER_GUARD_KEY}:${sid}`],
    ]
    if (opts?.keepRouteHits !== true) entries.push([logRouteHits, sid])
    if (!keepFailStreak) entries.push([writeFailStreak, sid])
    for (const [map, key] of entries) map.delete(key)
  }

  /** B17：按会话 Map 的硬上界（C26 的 capSessionMap 同口径），在 pre-step 统一兜底。 */
  function capSessionTurnMaps() {
    for (const map of [currentTurn, turnLogWrites, turnActivity, turnStartedAt, turnTextSnapshots, logRouteHits, writeFailStreak]) {
      capSessionMap(map, SESSION_STATE_LIMIT)
    }
  }

  safeOn('tools/result', (exec, result) => {
    try {
      const name = exec?.name
      if (typeof name !== 'string' || !isWriteLikeCall(name, exec)) return
      const agent = exec?.agent
      const sessionKey = agent?.session?.id === undefined ? undefined : String(agent.session.id)
      if (sessionKey === undefined) return

      // 写记忆目录失败时，大概率是沙箱拦截（2026-11-11 实际踩到的场景）。
      // 这是「模型工具不能写」的唯一可靠信号 —— 插件自己的写入不经过沙箱，
      // 所以启动自检抓不到它，只能在这里按失败结果反推。
      const raw = exec?.arguments
      const target = typeof raw === 'object' && raw !== null ? raw.file_path ?? raw.path : undefined
      if (typeof target === 'string' && target !== '') {
        try {
          if (isInside(resolveRealPath(store.root), resolveRealPath(resolve(target))) && result?.isError === true) {
            const detail = result?.content?.[0]?.text ?? result?.message ?? ''
            const text = typeof detail === 'string' ? detail : JSON.stringify(detail)
            if (/denied|permission|sandbox|拒绝|沙箱|EACCES|EPERM/i.test(text)) {
              diag('write-denied-by-sandbox', { target, detail: text.slice(0, 200) })
              logger.warn?.(
                `[dsh-memory] 写记忆目录被拒绝：${target}\n` +
                  `这通常是 DSH 文件沙箱。在 profile 的 cordis.patch.yml 加：\n` +
                  `- id: sandbox-policy\n` +
                  `  config:\n` +
                  `    additionalWritableRoots:\n` +
                  `      - '${store.root}'`,
              )
            }
          }
        } catch {
          /* 路径解析失败就跳过 */
        }
      }

      const record = turnActivity.get(sessionKey) ?? { writes: 0, wroteMemory: false, wroteLog: false }
      record.writes += 1

      // ★ 断点②：本轮第一次工具调用时打点（2026-11-17）
      // 2026-11-18（C4）：按 sessionKey 分键 —— 原来是裸 let，
      // 多会话下会算成「从别的会话开始的那一刻」，turnMs 翻倍。
      if (!turnStartedAt.has(sessionKey)) turnStartedAt.set(sessionKey, Date.now())
      capSessionMap(turnStartedAt, SESSION_STATE_LIMIT)

      // 记录「本轮是否已经写过记忆目录」。
      //
      // 用途：如果本轮已经往记忆里写了东西（比如刚写完流水），
      // 就不必再提醒一次「要不要记」—— 那是在为记录本身触发记录，
      // 属于自我循环。只取路径判断，不保存完整清单。
      if (!record.wroteMemory) {
        const args = exec?.arguments
        const raw = typeof args === 'object' && args !== null ? args.file_path ?? args.path : undefined
        if (typeof raw === 'string' && raw !== '') {
          try {
            if (isInside(resolveRealPath(store.root), resolveRealPath(resolve(raw)))) record.wroteMemory = true
          } catch {
            /* 路径解析失败就当没写过 */
          }
        }
      }

      turnActivity.set(sessionKey, record)
      capSessionMap(turnActivity, SESSION_STATE_LIMIT)
    } catch (error) {
      logger.warn?.(`[dsh-memory] 轮次活动统计失败：${error?.message ?? error}`)
    }
  })

  safeOn('agent/pre-step', async (payload, next) => {
    // ⚠️ 这是 **waterfall** 事件，两条铁律：
    //   1. 必须返回 `next()` 的结果 —— 不返回等于把这一步「截住」，
    //      模型会永远收不到消息。这是能让整个会话卡死的位置。
    //   2. `next()` 只能调用一次 —— 调两次会让同一步进两遍。
    //
    // 所以本监听器**故意不参与任何决策**：只把 turn 抄下来，然后无条件放行。
    // 任何异常也必须兜住并继续放行，绝不能让「记个轮次号」弄坏主流程。
    try {
      const agent = payload?.agent
      const turn = payload?.turn
      const agentId = agent?.session?.id === undefined ? undefined : String(agent.session.id)

      // ★ 2026-11-17 15:30：**留一条现场记录，用于区分三种失败形态**。
      //
      // 起因：`pre-step-write-nudge` 一条都没出现，但没法判断是哪一种情况：
      //   ① `agent/pre-step` 根本没被调用（订阅没生效 / 事件名变了）
      //   ② 被调用了，但 `agent.session.id` 取不到 → 整个 if 块被跳过
      //   ③ 被调用了、也进了 if 块，但提醒条件不满足
      //
      // 没有这条 diag 就只能靠猜 —— AGENTS.md 记过：「reportBudget 静默失效」
      // 就是「函数在、调用点没了」，查了两天才发现。这里把「调用点还在不在」
      // 变成可观测的事实。
      //
      // ⚠️ 不能每步都写：`pre-step` 一轮可能有十几个 step，日志会被撑爆。
      //    所以在两种情况下写：
      //      · 进不了 if 块（形态 ②，必须看见）
      //      · 轮次号变化（形态 ① 的正面证据：每轮至少一条）
      const canProceed = agentId !== undefined && Number.isInteger(turn)
      const isNewTurn = canProceed && currentTurn.get(agentId) !== turn
      if (!canProceed || isNewTurn) {
        diag('pre-step-hit', {
          hasAgent: agent !== undefined,
          agentId: agentId ?? null,
          turn: Number.isInteger(turn) ? turn : null,
          canProceed,
        })
      }

      if (canProceed) {
        const prev = currentTurn.get(agentId)
        // 新一轮 → 清零本轮流水写入次数。
        // 只在**轮次号变化**时清，同一轮的多步不会把计数抹掉。
        if (prev !== turn) {
          // B17：先清掉上一轮残留（取消/abort 轮可能没有 turn-stopping /
          // turn/end，turnActivity / turnStartedAt / 旧 logRouteHits 会留下
          // 来污染下一轮判定），再建立本轮的新状态。
          cleanupSessionTurnState(agentId, { keepFailStreak: true })
          currentTurn.set(agentId, turn)
          turnLogWrites.set(agentId, { turn, writes: 0 })
          // B14：记下本轮事件下界。pre-step 先于 step/start、user/message 落库，
          // 所以当前 session.seq 是本轮用户消息的最小可能 seq；只在轮次变化时
          // 记录，同一轮的多步共享同一个起点（steering 消息仍在本轮区间内）。
          const turnStartSeq = agent?.session?.seq
          turnTextSnapshots.set(agentId, {
            turn,
            fromSeq: Number.isInteger(turnStartSeq) && turnStartSeq >= 0 ? turnStartSeq : null,
          })
          // B17：按会话分键的 Map 都有硬上界（C26 的 capSessionMap 同口径），
          // 正常路径靠上面的清理释放键，这里兜住任何漏清/长驻场景。
          capSessionTurnMaps()
        } else {
          currentTurn.set(agentId, turn)
        }

        // ---- 2026-11-18：v1「当场提醒写流水」已整段删除 ----
        //
        // 这里原本还有一层 `if (!alreadyWrote && !remindedThisTurn)`，
        // 往对话里 steer 一句「顺手记一条流水…然后接着做手头的事」。
        //
        // 它**一次都没有执行过**：闸门在每轮开始就被设成当前轮，
        // 判据 `remindedFor.turn === turn` 恒为真。详细推导与日志证据
        // 见上面 `preStepReminded` 删除处的大段注释。
        //
        // 现在留在这里的只有**轮次记账**（`currentTurn` / `turnLogWrites`）——
        // 这两个是 `/log` 判断「同一轮写多条」的依据，**不能一起删**。
        //
        // 提醒模型的职责现在只由 `agent/turn-stopping` 里那一条承担
        // （`write-fail-reminder`，静默补记文案）。
      }
    } catch (error) {
      logger.warn?.(`[dsh-memory] pre-step 记录轮次失败：${error?.message ?? error}`)
    }
    // 无论上面成没成，都必须放行（且只放行一次）。
    return next()
  })

  safeOn('agent/turn-stopping', async ({ agent, turn }) => {
    try {
      const sessionKey = agent?.session?.id === undefined ? undefined : String(agent.session.id)
      if (sessionKey === undefined) return

      // 2026-11-17：用轮次终点兜住 currentTurn。
      //
      // 正常路径下 `agent/pre-step` 已经写了当前轮次；这里再写一次是**兜底**：
      // 万一某轮一个 step 都没进（例如用户消息直接触发拒绝），pre-step 不会来，
      // 那就只能靠终点事件拿到 turn。两个来源写的值应当一致。
      if (Number.isInteger(turn)) {
        const prev = currentTurn.get(sessionKey)
        if (prev !== turn) {
          // B17：本轮没进 pre-step（或上一轮是取消/abort 残留下来的）——
          // 先清残留再按本轮重新起账；否则旧 turnActivity.wroteLog=true 会把
          // 本轮判成「写过」，writeFailStreak 反而被清零。
          // keepRouteHits：logRouteHits 必须留给 turn/end 读（既有防线）。
          cleanupSessionTurnState(sessionKey, { keepFailStreak: true, keepRouteHits: true })
          currentTurn.set(sessionKey, turn)
          turnLogWrites.set(sessionKey, { turn, writes: 0 })
          capSessionMap(currentTurn, SESSION_STATE_LIMIT)
          capSessionMap(turnLogWrites, SESSION_STATE_LIMIT)
        } else {
          currentTurn.set(sessionKey, turn)
        }
      }

      // ---- C1-A：收尾语「打嗝」修复（2026-11-18）----
      //
      // ## 修的是什么
      //
      // 实测 97 个 turn（9.2%）里 ≥2 条 assistant 消息各自带了一次收尾语。
      // 其中 95 个形态一致：第 1 条（真正的回答）以收尾语结尾 —— 位置正确；
      // 最后 1 条（补记/补充）又加了一次。
      //
      // ## 怎么修
      //
      // 用官方的 `surfaceOp: { op:'replace' }` 改写。append-only 日志**不动**
      // （审计完整），但模型后续看到的上下文与界面显示都是改后的版本。
      //
      // 这是**第 4 个方案**。前三个都是改文案去劝模型，全部失败：
      //   ①「不要再重复一遍收尾语」      → 照样发
      //   ②「本步只发 id/topic」         → 收尾语连续消失（副作用更大）
      //   ③「不要输出任何文字」          → 改成发一个「。」
      // 三次的共性是**都在管「模型想发什么」**；而放行点在代码里，
      // 该管的是「最终落库什么」。
      //
      // ## 前提已验证，不是猜的
      //
      // 2026-11-18 探针（`[c1-probe]`）实测，在 `session/event` 回调里：
      //   hasAppend:true / hasSurface:true / surfaceNodes:540 /
      //   hasSnapshotEvents:true / hasDeriveMessages:true
      //
      // ## 为什么放在 turn-stopping 而不是 session/event
      //
      // `session/event` 里 append 会**再次触发自己**（递归风险）；
      // 而 `turn-stopping` 是轮次即将关闭的时刻，此时本轮 assistant 消息
      // 已经全部落库、不会再增，是「一次性收口」的正确时机。
      //
      // ## 失败必须完全静默
      //
      // 这是 serial 事件，抛异常会中断本轮会话。所以整段包在 try 里，
      // 任何一步不满足就安静跳过 —— **宁可留着打嗝，也不能弄坏会话**。
      try {
        const session = agent?.session
        const hbText = readHeartbeat()
        if (hbText !== '' && typeof session?.snapshotEvents === 'function') {
          // 取本轮的 assistant 消息（带 seq）
          const events = session.snapshotEvents()
          const mine = []
          for (const ev of events ?? []) {
            if (ev?.type !== 'assistant/message') continue
            const d = ev.data
            if (!Number.isInteger(d?.turn) || d.turn !== turn) continue
            const text = (d?.message?.content ?? [])
              .filter((b) => b?.type === 'text')
              .map((b) => b.text ?? '')
              .join('\n')
            if (text === '') continue
            mine.push({ seq: ev.seq, text, step: d.step ?? null, message: d.message, stream: d.stream })
          }

          const plan = planHiccupFix(mine, hbText)
          if (plan.length > 0) {
            // ---- 只读诊断探针（2026-11-18）----
            //
            // 上一版在这里直接被拒：
            //   surface replace: sourceEventSeqs must include every shadowed
            //   surface node; missing 2071
            //
            // 而官方契约自相矛盾：
            //   · SurfaceIntent L361：assistant/message 的 `sourceEventSeqs?: never`
            //   · SurfaceIntent L370：「assistant/message 不能携带 sourceEventSeqs」
            //   · SurfaceOp      L339：replace 的节点 must include every shadowed
            //                          surface node
            // 两条规则互相排斥 → 按字面 assistant/message 的 replace 不可能成功。
            //
            // 但错误可能是**区间算错**而不是「契约禁止」：
            // 官方 L348 说端点「按 surface 顺序而非数值序号顺序」定位。
            // 我用 startSeq=endSeq=src.seq 做单点替换，如果中间夹着别的
            // surface 节点，区间就会覆盖到不止一个 —— 那 missing 的就是区间里的其它节点。
            //
            // 所以**先只读，把现场打出来**，再决定改不改。
            // 这一段绝不调用 append。
            try {
              const surfaceNodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : []
              const nodeSet = new Set(surfaceNodes)
              const targets = plan.map((p) => p.seq)
              const detail = mine.map((m) => ({
                seq: m.seq,
                step: m.step,
                len: m.text.length,
                inSurface: nodeSet.has(m.seq),
                isTarget: targets.includes(m.seq),
              }))
              // 目标节点在 surface 里的下标，以及它与「前一个目标」之间的距离 ——
              // 若相邻目标之间有其它 surface 节点，单点替换必然漏掉它们
              const idxOf = (seq) => surfaceNodes.indexOf(seq)
              const targetIdx = targets.map((s) => idxOf(s))
              const between = []
              for (let i = 0; i < targetIdx.length; i++) {
                const a = targetIdx[i]
                if (a === -1) { between.push(null); continue }
                // 本 turn 第一条消息之前、到目标之间的 surface 节点数
                between.push({ target: targets[i], surfaceIdx: a })
              }
              diag('c1-diag', {
                turn,
                planned: plan.length,
                mode: 'readonly-probe',
                // ① surface 的形状
                surfaceNodeCount: surfaceNodes.length,
                replaceGeneration: session?.surface?.replaceGeneration ?? null,
                // ② 本 turn 每条 assistant 消息的 seq / 是否在 surface / 是否目标
                detail,
                // ③ 目标在 surface 里的下标
                targetIdx: between,
                // ④ surface 尾部（含目标附近）
                surfaceTail: surfaceNodes.slice(-10),
                // ⑤ 本 turn 所有事件（不只 assistant），看区间里还夹了什么
                turnEventTypes: (events ?? [])
                  .filter((e) => e?.data?.turn === turn)
                  .map((e) => `${e.type}@${e.seq}${nodeSet.has(e.seq) ? '*' : ''}`),
              })
            } catch (diagError) {
              diag('c1-diag-error', { message: String(diagError?.message ?? diagError) })
            }

            // ⚠️ 2026-11-18：**暂不执行修复**，等诊断结论。
            //    恢复做法：取消下面这段的注释，并删掉上面那段只读探针。
            //
            // let fixed = 0
            // for (const item of plan) { … session.append(…replace…) … }
            // diag('c1-hiccup-fixed', { turn, planned: plan.length, fixed })
            diag('c1-hiccup-deferred', { turn, planned: plan.length, note: '只诊断，不写；等契约结论' })
          }
        }
      } catch (c1Error) {
        diag('c1-hiccup-error', { turn, message: String(c1Error?.message ?? c1Error) })
      }

      // ---- 写操作统计 ----
      //
      // 2026-11-18：这里原本还要取「弱信号待判队列」（`store.peekAmbiguous()`），
      // 供本函数末尾那段交给模型裁决情绪。那个队列已整个删除
      // （生产者 11-14 就停用了，仅剩一条永远出不了队），原委见
      // `enqueueAmbiguous` 删除处的大段注释。
      //
      // 现在弱信号由 `session/event` 的情绪录入分支**直接入库**，不经过这里。
      const record = turnActivity.get(sessionKey)
      // 一轮只提醒一次：先出队再提醒，避免同轮多步重复注入。
      if (record !== undefined) turnActivity.delete(sessionKey)

      // ★ 2026-11-17：重置断点状态。
      //
      // ⚠️ 必须在这里重置，且**必须在写 diag 之前完成读取**。
      //   下面 diag 里用到的 `turnMs` / `logRouteHits` 都是「本轮」的量，
      //   如果先重置再读，会全部变成 0 / null —— 那种「字段在但永远为空」
      //   正是 AGENTS.md 里记过的「reportBudget 静默失效」同一个病。
      //   所以顺序是：先算好 local 变量 → 重置 → 写 diag。
      //
      // 2026-11-18（C4）：这两项已按 sessionKey 分键。
      //   `turnStartedAt.get()` 取不到 → undefined（不是 null），
      //   所以判据从 `=== null` 改成 `=== undefined`，别写成 `!x`
      //   （`!0` 也是 true，会把手动置 0 的边界情况误判成「没打点」）。
      const startAt = turnStartedAt.get(sessionKey)
      const bpTurnMs = startAt === undefined ? null : Date.now() - startAt
      const bpLogRouteHits = logRouteHits.get(sessionKey) ?? 0
      // 2026-11-17：本轮写了**几条**流水（只在同一轮内累加）。
      // 与 `logRouteHits` 的区别：那个是「调了几次接口」，这个是
      // 「被服务端认账的写入次数」。两者不等时说明有写入被拒。
      // 当前轮次号也一并记下 —— 有了它，日志里才能分辨
      // 「一轮写了 3 条」（重记）和「三轮各写 1 条」（正常）。
      const bpCounter = turnLogWrites.get(sessionKey)
      const bpTurn = Number.isInteger(currentTurn.get(sessionKey)) ? currentTurn.get(sessionKey) : null
      const bpTurnWrites = bpCounter !== undefined && bpCounter.turn === bpTurn ? bpCounter.writes : 0
      // ⚠️ 用 delete 而不是 set(0)：删掉才是真正的「这一轮结束」，
      //    留下一个 0 会让 has() 判据下次误以为已经打过点。
      turnStartedAt.delete(sessionKey)
      // ★ 2026-11-20 修：`logRouteHits` 的清理**移出这里**，交给 `turn/end`。
      //
      // ## 原来的 bug（实测 17/17 次）
      //
      // 这里原来写的是 `logRouteHits.delete(sessionKey)`，而 `turn-stopping`
      // 是 **serial、先于** `turn/end` 执行。于是 `turn/end` 里补记的判据
      //
      //     const routeHits = logRouteHits.get(sid) ?? 0
      //
      // **永远读到 undefined → 恒为 0**。实测证据：
      //   · 全部日志里 17 次 `backfill-check`，`routeHits` 分布是 `0 → 17 次`，
      //     一次都没出现过非 0；
      //   · 17 组同轮对照，`write-streak-check` **全部**早于 `backfill-check`。
      //
      // 后果不只是「少一道保险」：`wroteCount > 0 || routeHits > 0` 实际退化成
      // `wroteCount > 0`。而 `turnLogWrites` 在 `turn-stopping` 里也会被重置，
      // 所以「本轮调过 /log 但没被认账」这种形态（传错 sid / 被 topic 白名单拒）
      // 会被判成「没写」→ **重复补一条已经写过的轮次**。
      //
      // 为什么不能简单删掉这一行：不清理会长住（Map 无限增长），
      // 而且下一轮会读到上一轮的计数（`logRouteHits` 是按 sid 的，不按 turn）。
      // 所以是**移位置**，不是**删逻辑** —— 见 `turn/end` 里那段清理。

      // ---- 写操作提醒已取消（2026-11-13）----
      //
      // 原来：本轮有写操作且没写记忆 → 插一条消息让模型问用户「要不要记」。
      // 实测这个提醒在两天里触发了 217 次，几乎每个动手的轮次都问一遍，
      // 用户明确反馈「太吵」。
      //
      // 但也不能简单删掉：数据显示 239 条流水里，19.2% 是「只有错误/技巧、
      // 没有写操作」的认知性事件 —— 光靠「有写操作」判断，这些全漏。
      // 而更根本的问题是判断依据错了：模型发现自己犯错、发现更快的做法，
      // 往往不改文件，检测器看不见。
      //
      // 所以改成两件事：
      //   1. 把「什么时候该记」写进注入，让模型有据可依（见 finishInjection）
      //   2. 这里只留一行诊断日志，不再打断对话；漏记时事后可追溯
      // ⚠️ 2026-11-20 修：判据从 `wroteMemory` 改为「本轮到底写没写流水」。
      //
      // ## 原判据为什么恒真（实测复现）
      //
      // 原来是 `record.writes > 0 && !record.wroteMemory`。而 `wroteMemory`
      // 只在 `tools/result` 的 `file_path` 落在 **`store.root` 里面**时才置位
      // （见上面 L5644 附近那段）。可 2026-11-18 之后写流水走的是
      // 工作区脚本 `.dsh-fatfishdream-memory/log.ps1`，它位于 `D:\workspace\...`，
      // 而 `store.root` 是 `<记忆根>` —— **永远不在同一棵树**。
      //
      // 于是 `wroteMemory` 恒为 false → 只要本轮动过文件就必报「未记流水」。
      // 实测 2026-11-20 当天 6 条全部假阳性（01:19 / 01:20 / 01:26 / 01:41 /
      // 02:08 / 02:13），其中 02:08 那条在**7 秒前刚成功写入 id=1078**。
      // 准确率 0% —— 这条诊断不但没用，还在污染「漏记率」这个数字。
      //
      // ## 新判据
      //
      // 两道条件都要满足才算「没写」：
      //   ① `record.wroteLog !== true`  —— `/log` 路由没被认账过
      //   ② `logRouteHits === 0`        —— 连尝试都没有
      //
      // 之所以两个都要：`wroteLog` 要求 `sessionId` 正确，若模型 POST 时
      // 漏传/传错 sid，服务端会「宁可漏计数」而不置位；这时 `logRouteHits`
      // 仍会涨（它是按请求计数的）。**两者不一致恰恰说明是计数器问题而非没写**,
      // 那正是源码里那条断点注释想要区分的情形。
      //
      // 判据本身由 `_dbpreview/selfcheck-write-miss-crosscheck.mjs` 的第 ② 段守着。
      if (
        record !== undefined &&
        record.writes > 0 &&
        record.wroteLog !== true &&
        (logRouteHits.get(sessionKey) ?? 0) === 0
      ) {
        diag('turn-未记流水', { writes: record.writes, note: '有写操作但未写流水（仅记录，不打扰）' })
      }

      // ---- 连续未写流水提醒（2026-11-16 v2，用户要求兜底）----
      //
      // ## 为什么改版
      //
      // v1 只在「有标记但 0 落库」时计数，对 `hasMarker === false` 显式不计数。
      // 用户 2026-11-16 实报「闲聊为什么没进流水」—— 查出来是我**连续 10 轮
      // 压根没写标记**，而 v1 对这种恰好零检测。
      //
      // v2 的判据换成：**本轮到底有没有成功写进一条流水**。
      //   - 写过（record.wroteLog）    → 清零
      //   - 没写过（含从未尝试）        → 连续计数 +1
      //
      // ## 为什么按轮而不按条
      //
      // 一次回复会触发多条 assistant/message（每个工具调用步一条，实测 4~5 条）。
      // 若按条计数，阈值会在一轮内被顶穿，等于退回「每轮提醒」的老路
      // （DECISIONS：两天 217 次，用户反馈太吵）。turn-stopping 每轮只跑一次，
      // 粒度才对。
      //
      // ## 阈值 4（用户 2026-11-16 定）
      //
      // 连续 4 轮没写流水才提醒一次，提醒后清零。纯对话轮次也会计数 ——
      // 这是有意的：用户明确说过「闲聊也要能兜住」，宁可多提醒一次，
      // 也不要再出现「10 轮全漏、没人知道」。
      const wroteThisTurn = record !== undefined && record.wroteLog === true
      if (wroteThisTurn) {
        if ((writeFailStreak.get(sessionKey) ?? 0) !== 0) {
          writeFailStreak.set(sessionKey, 0)
        }
      } else {
        const prev = writeFailStreak.get(sessionKey) ?? 0
        writeFailStreak.set(sessionKey, prev + 1)
      }
      capSessionMap(writeFailStreak, SESSION_STATE_LIMIT)

      const failStreak = writeFailStreak.get(sessionKey) ?? 0
      // ⚠️ 2026-11-16 加固：无条件记录本轮结算结果。
      //
      // 起因：用户实报「流水依然失效」，而日志里查不到 write-fail-reminder ——
      // 因为原代码只在 **delivered === true** 时才 diag。若 safePushMessage
      // 返回 false（agent.steer 不存在 / 抛异常被吞），连「触发过」都看不见。
      //
      // 这条 diag 必须无条件写：它是判断「turn-stopping 有没有在跑」
      // 与「计数有没有涨」的唯一现场。
      //
      // ★ 2026-11-17：**加断点**（用户要求，传统调试思路）。
      //
      // 原记录只有 `streak / wroteThisTurn / hasRecord / limit` ——
      // 只能看出「漏了」，看不出「为什么漏」。
      //
      // 实际调试时缺的是这几项：
      //   · writes       本轮调了几次「写类工具」？0 = 纯对话轮次
      //   · turnMs       本轮花了多久？
      //   · injectedBytes 注入有多长（会不会把「写流水」那段挤出预算？）
      //   · logRouteHits 本轮调过几次 /log（0 = 从没尝试过）
      //
      // 有了这四项，事后可以按「writes=0 / writes>0」分层，
      // 看漏记到底集中在哪一类 —— 现在只能猜。
      //
      // ⚠️ 全部取自已有变量或廉价计算，不新增 I/O、不写 memory.db。
      //
      // ★★ 统计陷阱（2026-11-18 实踩，看到这行请先读完再动统计）★★
      //
      // 下面这行 diag **没有 sessionId 字段**，而 `turn` 是**每个会话各自
      // 从 1 数起**的。同一天 11 个会话并发时，同一个 turn 号会出现 4~6 次：
      //
      //     实测 turn=1 出现 4 次（22:41 / 02:10 / 03:33 / 05:59，四个会话）
      //     实测 turn=4 出现 5 次，其中两次 wroteThisTurn 相反
      //     → 同 turn 号多次出现 58 组，其中结果互相矛盾 52 组
      //
      // 后果：**任何按 turn 号聚合历史的做法都会串账，而且不报错** ——
      // 算出来的是一个看起来成立、实际把几个会话混在一起的数字。
      //
      // 实证代价：交接单曾写下「全天 62/88 = 70% 漏记率」，事后复核发现
      // 88 与「不同 turn 号个数 89」几乎重合 → 那个分母就是按 turn 号去重的。
      // 按 (sessionId, turn) 正确配对后是 57.6%（129/224）；只按 streak-check
      // 全量是 59.7%（194/325）。**三个数都不是 70%**，62 这个分子至今
      // 复现不出来。（以上是 2026-11-18 当天的快照，别当常量用。）
      //
      // ⚠️ 别把这个陷阱写成一条「统计时要小心」的规矩 —— 没用的：
      //    AGENTS.md 里「必须按 user-message → turn-stopping 切轮」早就写着，
      //    照样被违反。**缺陷在数据层，不在记性层。**
      //    `sessionKey` 在本回调开头就已算好、就在当前作用域里，
      //    只是没被 emit 出来。要治就把它加进下面的 diag ——
      //    让错口径**根本算不出来**，而不是指望下一个人记得小心。
      //    （本次刻意没加：只写注释，补字段要单独授权。）
      diag('write-streak-check', {
        streak: failStreak,
        wroteThisTurn,
        hasRecord: record !== undefined,
        limit: WRITE_FAIL_STREAK_LIMIT,
        // ---- 断点字段（2026-11-17 加）----
        writes: record?.writes ?? 0,
        wroteMemory: record?.wroteMemory ?? false,
        turnMs: bpTurnMs,
        injectedBytes: lastInjectionBytes,
        injectedHasWriteRule: lastInjectionHasWriteRule,
        logRouteHits: bpLogRouteHits,
        // ---- 2026-11-17 新增：轮次维度 ----
        // `turn` 来自 DSH 原生事件（agent/pre-step / turn-stopping），
        // 以前这个字段被丢掉了，只能靠 streak 数轮次。
        turn: bpTurn,
        turnWrites: bpTurnWrites,
        // ⚠️ 2026-11-20 修：**必须有 sessionId**。
        //
        // 上面的长注释（「统计陷阱」那段）已经写明：`turn` 是**每个会话各自
        // 从 1 数起**的，同一天多会话并发时同一个 turn 号会出现 4~6 次。
        // 没有 sessionId，任何按 turn 号聚合历史的做法都会**串账且不报错** ——
        // 算出来的是一个看起来成立、实际把几个会话混在一起的数字。
        //
        // 当时只写了注释没加字段（「补字段要单独授权」）。2026-11-20 实盘
        // 复核漏记率时立刻撞上：按 turn 聚合的算法把 4 个 11 毫秒的临时会话
        // 也算成了漏记轮次，覆盖率被稀释成 60%。
        //
        // 教训与源码里那句一致：**缺陷在数据层，不在记性层**。
        // 让错口径根本算不出来，而不是指望下一个人记得小心。
        sessionId: sessionKey,
      })
      // ---- 兜底提醒（2026-11-17 16:26 改为阈值 1 + 防无限循环）----
      //
      // ★ 闸门在这里：同一轮最多 steer 一次。
      //
      // 为什么必须有（DSH 契约原文）：
      //   「a listener that objects steers (agent.steer(...)) and the machine
      //    re-reads its inbox: fresh steering runs another step,
      //    none closes the turn.」
      // 也就是说 steer 会让**本轮不关闭、多跑一步**。阈值从 2 降到 1 后，
      // 如果每一轮都 steer，就是：
      //     没写 → steer → 多跑一步 → 还是没写 → 再 steer → 无限循环
      // 那会把 token 烧光、把客户端拖死。
      //
      // 所以：本轮已经提醒过就直接放行，让轮次正常关闭。
      // 第二次仍没写也认 —— **宁可漏一次，也不能循环**。
      const guardKey = `${FATFISH_STEER_GUARD_KEY}:${sessionKey}`
      const alreadyNudgedThisTurn = Number.isInteger(bpTurn) && fatfishSteerGuard.get(guardKey) === bpTurn
      // ★★★ 2026-11-18 18:2x：兜底补记**已临时关闭**（用户决定，不是删除）★★★
      //
      // ## 为什么关
      //
      // 现在有了工作区短命令脚本（`.dsh-fatfishdream-memory/log.ps1`），
      // 写流水从「手拼六个参数」压成「敲一行」，漏记的主要成因（决策太多）被消掉。
      // 而这条兜底的代价一直很实在：
      //
      //   · `steer` 会让本轮**不关闭、多跑一步** → 用户侧表现为「打嗝」8.4 秒
      //   · 补记那一步会留下一条 1 字节的 `✔` 消息（今天本会话 14 条）
      //   · 它的判据（`turnActivity.wroteLog`）与「我直接 POST」是两套口径，
      //     实测 turn 43 / 44 明明写过了仍然照发提醒 —— **它一直在误判**
      //
      // ## 关掉之后会怎样（用户已知情并接受）
      //
      // 漏记**不再有兜底**。用户原话：「先用着，我会随时去看流水。」
      // 也就是说：这一段时间靠人工巡检，不靠自动提醒。
      //
      // ## 为什么用常量开关而不是删代码
      //
      // 删掉就回不来了，而这条兜底是有真实价值的（历史上兜住过 77/79 轮）。
      // 留常量 = 一行改回 true 即可恢复，且下面所有注释与逻辑原样保留 ——
      // 那些注释记录了三次失败的文案迭代，删了等于把教训一起扔掉。
      //
      // ⚠️ 恢复前先确认：脚本是否已在各工作区铺开、`wroteThisTurn` 的误判是否已修。
      if (WRITE_FAIL_NUDGE_ENABLED && failStreak >= WRITE_FAIL_STREAK_LIMIT && !alreadyNudgedThisTurn) {
        if (Number.isInteger(bpTurn)) fatfishSteerGuard.set(guardKey, bpTurn)
        const delivered = safePushMessage(
          agent,
            // ⚠️ 2026-11-17 17:56 新增：**补写是「续上一步」，不是新的一次回复。**
            //
            // 起因（用户实报 + 数据确认）：同一轮里会出现**两条收尾语**。
            // 实测 83 个 turn 里 29 个这样（35%），且阈值从 2 降到 1 后
            // 变成几乎每轮都有 —— 因为现在每轮都会被提醒。
            //
            // 顺序是：「第 1 条（正常回答 + 收尾语）→ turn-stopping 提醒 →
            // 第 2 条（补写流水 + **又加了一次收尾语**）」。
            // 用户形容这种输出像「打嗝」——补完还要再嗝一下。
            //
            // 根因不是模型判断错轮次，是**没有任何地方说明「这一步不是新回复」**。
            // `policy.md` 那条规则说「每轮回复的结尾加一句」，
            // 而补写这一步在我读来像「又一次回复」，于是又加了一句。
            //
            // ---- 2026-11-17 20:xx 第二版：第一版说了「不要再重复」但没说「哪条规则让位」----
            //
            // 第一版文案是「补完就结束，不要再重复一遍收尾语 —— 这一步是续上刚才那条，
            // 不是新回复」。**实测仍然复发**（用户截图确认 turn 9 依旧两条）。
            //
            // 为什么没用：它只说「不要重复」，可 `policy.md` 那条是**无条件现在时**
            // （「每轮回复的结尾，加固定一句」）。两条规则同时命中时，
            // 模型会认为「我刚发了一条消息 = 我又回复了一轮」→ 收尾语那条胜出。
            // **「不要再重复」是劝阻，「不适用于这一步」才是豁免。**
            //
            // 所以第二版必须做三件事，缺一不可：
            //   ① 明说这一步**不是**一轮新回复（定性，不是劝阻）
            //   ② **点名** `policy.md` 的收尾语规则在本步**不适用**（豁免，不是建议）
            //   ③ 说清本步**只发什么**（给了正向动作，模型才不会自由发挥补一段正文）
            // 第 ③ 条是同时治「内部备忘被当正文发出去」那件事
            // （2026-11-17 我发过一句「按提醒要求，这一步只发补记结果」——
            //  那句是我自己编的、policy.md 与代码里都没有，读起来却像系统原文）。
            //
            // ---- 2026-11-17 20:23 第三版（用户定）：**整个补记过程静默，一个字都不要发** ----
            //
            // 用户原话：「已补记这句话本身应该是不出现的，默认不出现，
            // 因为它提供的是每轮对话结束后，模型自动去补流水。」
            //
            // 这是历次方案里最彻底的一个，也解释了此前所有补丁为什么都治不干净：
            //
            //   第一版（只劝阻）：文案说「不要再重复收尾语」→ 复发，因为它没说哪条规则让位。
            //   第二版（显式豁免）：点名 policy.md 不适用 + 本步只发 id/topic → 收尾语确实不重复了，
            //     但**副作用严重**：那句「本步只发两样」效力过强，把豁免带到了**后续轮次**，
            //     从 turn 19 起收尾语**连续消失**（断点④：heartbeat=0 连续 4 条，含 3064B 长正文）。
            //     而且「已补记 id=xxx」这条消息本身一直存在，位置飘忽（有时夹在两段正文中间）。
            //
            //   根因是**需求本身错了**：我们一直在纠结「这条消息里该说什么」，
            //   而用户要的是「**这条消息根本不该存在**」。
            //
            // ## 可行性已经验证，不是猜的
            //
            // `archive` 里存在大量 **step 号缺口**（turn 9 只有 step 1,3；turn 12/13 缺 step 4；
            // turn 14 缺 step 3）。那些 step 执行了工具调用但**没产出任何文本**，
            // 因此不进 archive。**说明 DSH 本来就允许「只调工具、不发消息」。**
            // 而补记那一步现在恰恰是 step 2 或 4 —— 它本来就能不出文本。
            //
            // ## 为什么这样也顺带治好了「收尾语消失」
            //
            // 不再有「补记消息」这个东西 → 没有第二条收尾语、没有夹心、没有位置飘忽。
            // 正文那条的收尾语仍然是它自己的末行，`policy.md` 那条规则**从头到尾没被豁免**，
            // 所以不会再出现「豁免延续到下一轮」的副作用。
            //
            // ---- 2026-11-17 20:45 删掉「若强制就发句号」（用户定）----
            //
            //
            // 三条独立证据都指向「不需要它」：
            //   ① `AssistantMessage` 契约里**没有任何「必须含文本块」的约束**
            //      （`cordis_inspect_query` host/Event → `session/event` 查到的定义）
            //   ② `archive` 里存在大量无文本 step（turn 21 有 16 个）——
            //      那些 step 调了工具、没发消息，说明 DSH 本来就允许
            //   ③ 用户 2026-11-17 的判断（比我的查证更贴近实际）：
            //      **「DSH 客户端不会轻易改变自己的规则，那样会造成
            //      几乎一半以上的插件出现恶性 bug。」**
            //
            // 第 ③ 条才是根本理由：契约会变、文档会过时，但**生态约束**不会 ——
            // 一个有大量插件的平台，改这种基础规则等于自毁。
            // 所以「万一哪天强制了」这个担心，**在架构层面就是低概率的**，
            // 为一个低概率假设在界面上留一个孤零零的句号，代价明显更大。
            //
            // 留档：删前实测出现过两次纯句号消息（id=6912 turn21 step26、
            // id=6924 turn24 step4），都是这段文案造成的。
            `本轮流水还没写。现在**静默补记**：用 pwsh POST 一份到 /api/dsh-memory/log，\n` +
            `然后**不要输出任何文字**，直接结束这一步。\n` +
            `不要写「已补记」「id=xxx」之类的确认，也不要写正文、不要加收尾语 —— 用户不需要看到记账过程。\n` +
            `本步**不需要任何文字输出**，DSH 允许只调工具不发言（archive 里有大量无文本 step）。`,
          'steer',
        )
        // 投递成功与否都要记 —— 失败时更需要这条证据。
        diag('write-fail-reminder', { streak: failStreak, delivered, turn: bpTurn })
        if (delivered) {
          writeFailStreak.set(sessionKey, 0)
        }
      }

      // ---- 已删除：弱信号待判消费（2026-11-18）----
      //
      // 这里原本是一段「把队列里的句子列给模型，让它判断算不算情绪」的
      // steer。删它的理由不是那段写错了 —— 恰恰相反，它的投递顺序
      // （**投递成功才出队**）是本项目里少见的正确写法：
      //
      //     if (delivered && shown.length > 0) {
      //       await store.clearAmbiguous(shown.map((item) => item.id))
      //     }
      //
      // 它被删是因为**没有东西可消费了**：生产者 `enqueueAmbiguous`
      // 自 2026-11-14 起就没有调用点，队列里唯一一条的 `sessionId`
      // 是 `"session-1"`（不是真实会话 id），永远匹配不上、永远出不了队。
      //
      // ⚠️ 保留这段注释是为了**不要让下一个人误以为这里从未正确过**。
      //    真正的教训在别处：一个「生产端死掉」的队列不会报错，
      //    它会安静地留在 state.json 里，并继续在 `/memory status`
      //    显示一个看起来像功能正常的数字。
    } catch (error) {
      logger.warn?.(`[dsh-memory] 轮次提醒失败：${error?.message ?? error}`)
    }
  })

  // ---- 会话建立：落工作区脚本 + 登记项目 + 隔天整理提醒 ----
  safeOn('agent/created', async ({ agent, source }) => {
    // 同步挂 wait_agent 限制（开关关闭时直接 return）：宿主会等监听器跑完
    // 才放行首条消息，所以第一条请求前工具已隐藏。
    restrictWaitAgent(agent)
    // ---- 工作区短命令脚本（2026-11-18）----
    //
    // ## 解决什么问题
    //
    // 写流水要模型自己发一条六参数的 pwsh POST。实测漏记率 58%
    // （2026-11-18 一天 58 个有结算轮次，主动写 7 个）。
    //
    // 对照实验：用户配置的「每轮收尾语」—— 一句固定文字，**从未漏过**
    // （用户原话：「收尾语设定后 在程序正常的情况下 我没见过一次遗漏的」）。
    //
    // 差别不在意愿，在**决策数量**：收尾语 0 个决策，写流水 6 个
    // （想内容 / 压 150 字 / 选 topic / 写 summary / 拼 JSON / 带两个必填参数）。
    //
    // 对策：把命令固化成脚本，调用只剩一个决策 —— 说一句什么。
    //
    // ## 为什么放在 agent/created
    //
    // 宿主契约原文（cordis Event `agent/created`）：
    //   「Listeners run in order and **awaited before creation resolves**.
    //     AgentLoop **holds queued input until all listeners finish**.」
    // 也就是说**用户的第一条消息要等这里跑完才放行** —— 不存在
    // 「模型已经开口、脚本还没落」的窗口，所以首轮流水不会漏。
    //
    // ## 为什么不过滤 source
    //
    // `source` 有四种（startup / resume / clear / compact）。只在 startup 落，
    // 则「装插件之前就建过、之后只是恢复」的工作区永远拿不到脚本。
    // 判据是 `log.ps1` 是否存在，**天然幂等**，四种都跑不会重复干活。
    //
    // ## 为什么判 log.ps1 而不是判目录
    //
    // 判目录的话，「目录建了、文件没写成」会永久缺文件且永不补建。
    // 判脚本只多一次 stat，但能自愈。
    //
    // ## 为什么必须整段包 try 且不 rethrow
    //
    // 同一条契约：「A **throw or rejection fails creation** and skips later
    // listeners.」—— 这里抛错会让**整个会话创建失败、会话打不开**。
    // 建文件夹失败属于「优化没生效」，绝不能升级成「会话开不了」。
    try {
      // C2（2026-12-14）：抬 IL 已在 ensureWorkspaceScripts 内部改为后台执行
      // （icacls 移出首消息路径；race 论证见其 doc 注释）。
      const scriptCreated = await ensureWorkspaceScripts(agent?.session?.header?.cwd, diag)
      // 成功也要记一条（2026-11-18）。
      //
      // 为什么不只在失败时记：失败有 `workspace-script-failed`、成功却悄无声息，
      // 等于「只看得见坏的那一半」。这一天收工时我就是靠文件时间戳 + SHA 比对
      // 反推出它跑过 —— 日志本该让我直接看到。
      //
      // 为什么只记「真的新建了」这一种：第二次进来就跳过是**正常路径**，
      // 每轮都记会把日志冲成噪音（参考 `write-streak-check` 那类高频字段的教训）。
      if (scriptCreated) {
        diag('workspace-script-installed', { cwd: agent?.session?.header?.cwd })
      }
    } catch (error) {
      diag('workspace-script-failed', { message: String(error?.message ?? error) })
    }

    // ---- policy.md 自愈（2026-12-14，待办 J2）----
    //
    // ## 为什么还要在这里做一次
    //
    // `ensureLayout()` 里已经会「缺了就按模板重建」，但**它只在插件装载时跑一次**。
    // 于是用户在**跑着的会话里**删掉 `policy.md` 之后：
    //   · 这个进程再也不会重建它（要等下次重载插件）；
    //   · 日志里只剩每 5 分钟刷屏的 `heartbeat-parse-failed`（`readHeartbeat` 报 ENOENT），
    //     没有任何一句「规则文件没了」。
    //   · 用户这边看到的是「收尾语/规则突然不生效了」，而没有任何提示。
    //
    // 挂在 `agent/created` 的理由：它是**下一次新会话**的必经点，不需要重载插件；
    // 且宿主契约保证此处的监听器全部跑完才放行首条消息（见上面那段注释），
    // 所以自愈发生在第一条消息之前，不会出现「本轮还按缺失状态跑一遍」。
    //
    // ## 与 above ensureWorkspaceScripts 同一条纪律
    //
    // 判据是「文件在不在」，**天然幂等**：文件在时只多一次 stat，什么都不写。
    // 整段包 try 且**不 rethrow** —— 宿主契约是「监听器抛错会让整个会话创建失败」，
    // 补一个规则文件属于「自愈没生效」，绝不能升级成「会话开不了」。
    //
    // ⚠️ **语义边界（不要粉饰，也不要扩展）**：
    //    重建出来的是 `POLICY_TEMPLATE` **模板**，不是用户原来那份。
    //    用户手写的规则、收尾语**回不来** —— `policy.md` 的内容不在 `memory.db` 里，
    //    而 `policy.md.pre-sync` 只在「升级同步覆盖」时产生，**删文件这条路不会留备份**。
    //    所以日志措辞必须是「重建的是模板、原稿没了」，不能写「已恢复」。
    //    这里**刻意不做**自动备份、也不自动追加任何内容（硬约束 9：
    //    policy.md 是用户数据，不能替用户做决定）。
    try {
      const policyRebuilt = await store.ensurePolicyFile()
      if (policyRebuilt) {
        // 与 `layoutReady` 那段共用同一个诊断 stage 和同一套措辞，
        // 这样日志里「policy.md 被模板重建」只有一种形态，好 grep。
        diag('policy-recreated-from-template', {
          root: store.root,
          bytes: Buffer.byteLength(POLICY_TEMPLATE, 'utf8'),
          originalsRecoverable: false,
          via: 'agent/created',
        })
        logger.warn?.(
          `[dsh-memory] policy.md 不见了，已用**模板**重建（${Buffer.byteLength(POLICY_TEMPLATE, 'utf8')} 字节）。\n` +
            `⚠️ 这是模板，不是你原来那份：手写的规则/收尾语**没有备份、回不来**` +
            `（policy.md 的内容不在 memory.db 里，删文件也不会产生 .pre-sync 备份）。\n` +
            `要改回你的规则，请到「大肥鱼的梦」面板重新填写，或直接编辑 ${store.paths.policy}。`,
        )
      }
    } catch (error) {
      diag('policy-recreate-failed', { message: String(error?.message ?? error) })
    }

    // ★ R04③（D-R04b）：四个 source（startup / resume / clear / compact）都登记项目。
    // 两道闸门：header.cwd 必须是非空字符串 **且** 是存在的目录；
    // registerProject 保持「只在 state.projects[key] === undefined 时写」，绝不覆盖已有映射。
    // 一条 diag 记录 cwd 命中 / 跳过，便于验证 §4 假设（cwd 是可选字段）。
    const headerCwd = agent?.session?.header?.cwd
    if (typeof headerCwd === 'string' && headerCwd.trim() !== '' && (await isDirectoryPath(headerCwd))) {
      try {
        const resolved = await store.registerProject(headerCwd)
        diag('agent-created-register-project', {
          source,
          cwd: headerCwd,
          hit: true,
          key: resolved?.key ?? null,
        })
      } catch (error) {
        diag('agent-created-register-project-FAILED', {
          source,
          cwd: headerCwd,
          message: String(error?.message ?? error),
        })
      }
    } else {
      diag('agent-created-register-project', {
        source,
        cwd: headerCwd ?? null,
        hit: false,
        skipped: true,
        reason: typeof headerCwd === 'string' && headerCwd.trim() !== '' ? 'not-directory' : 'missing-cwd',
      })
    }
    // 「隔天整理」提醒仍只在 startup 触发。
    if (source !== 'startup') return
    try {
      // 2026-11-13 起不再预建任何项目文件：唯一存储是 memory.db，
      // 建项目目录只会留下没有内容的空壳，
      // 让人以为还有文件在参与工作。这段逻辑已随 .md 存储一并移除。
      //
      // ⚠️ 上面的「准备项目目录与当月流水文件」是 .md 时代的行为，已删除。
      //    现在这里只登记项目名，然后判是否该提醒整理记忆。
      const state = await store.readState()
      const today = localDay()
      // ---- 「多久没整理」的判据（2026-11-14 修）----
      //
      // 旧实现只看 state.lastConsolidate，而那个字段**只有用户手动敲
      // `/memory consolidate` 才会写** —— 模型写 mem-log 从不更新它。
      // 结果是 lastConsolidate 长期为 null，gap 恒为 Infinity，
      // 于是**每个新会话**都会收到这句提醒（用户反馈「每轮都吵」）。
      //
      // 现在取「手动整理日期」与「最近一条流水的日期」里较晚的那个：
      // 写流水本身就说明记忆是新鲜的，提醒自然退化成「7 天完全没写过东西」。
      // 顺序：先看流水（数据库模式才有），再和手动标记取 max。
      let lastLogDay = null
      if (dbStoreExists()) {
        try {
          const ts = dbStore.lastLogTs()
          // ts 有「带 Z」和「无后缀」两种历史写法；无效值一律当没有。
          if (ts !== null) {
            const dt = new Date(ts)
            if (!Number.isNaN(dt.getTime())) lastLogDay = localDay(dt)
          }
        } catch (error) {
          logger.warn?.(`[dsh-memory] 读最近流水时间失败：${error?.message ?? error}`)
        }
      }
      const lastActivity = [state.lastConsolidate, lastLogDay]
        .filter((x) => typeof x === 'string' && x !== '')
        .sort()
        .pop() ?? null
      const gap = lastActivity === null ? Number.POSITIVE_INFINITY : daysBetween(lastActivity, today)

      const threshold = Number(config.consolidateDays) || 7
      if (!(gap >= threshold)) return
      safePushMessage(
        agent,
        `[dsh-memory] 距上次记忆整理已 ${Number.isFinite(gap) ? `${gap} 天` : '很久'}。` +
          `如果本轮产生了值得保留的结论：过程与经验用 mem-log 记进流水；` +
          `规则与画像由用户在 GUI 手工维护，你不要写。无结论就忽略这条。`,
        'inject',
      )
    } catch (error) {
      logger.warn?.(`[dsh-memory] 项目登记或整理提醒失败：${error?.message ?? error}`)
    }
  })

  // ---- 工具：刻意不注册任何工具 ----
  //
  // 2026-11-11 两次事故的结论：工具 schema 会进入每次模型请求的 tools 数组，
  // 而反代/中转通道（实测 workbuddy）会以「工具的参数结构不符合当前模型要求」
  // 直接拒绝整个请求 —— 一个工具坏掉，该 profile 下所有会话全部无法发出消息。
  //
  // 现在记忆的读写完全不依赖注册工具：
  //   读 → systemPrompt.context 注入（纯文本，任何通道都支持）
  //   写 → 模型用已有的 write / edit / grep / read
  //   提醒 → turn-stopping 时 steer 一条纯文本消息
  //
  // 因此这里永久不注册。DEFAULT_CONFIG 里已不再有 toolsEnabled ——
  // 唯一还认它的场合是「老用户配置文件里残留着这个键」，用来发一次提醒。
  if (rawConfig && typeof rawConfig === 'object' && rawConfig.toolsEnabled === true) {
    diag('tools-refused', '配置里还写着 toolsEnabled=true，但本版本不注册任何工具（反代通道会 400）')
    logger.warn?.(
      '[dsh-memory] toolsEnabled 已忽略，可以从配置里删掉这一行了。本版本不注册工具。',
    )
  } else {
    diag('tools-none', '不注册工具（记忆靠注入 + 现有工具）')
  }

  // ---- /memory 命令：人工入口，不进入模型请求 schema ----
  ctx.inject(['commands'], (injected) => {
    try {
      injected.effect(
        () => {
          const disposer = injected.commands.register({
            name: 'memory',
            description: '查看、追加、检索记忆',
            input: { hint: 'status | append <内容> | search <关键词> | projects | emotions | consolidate' },
            async handler(invocation) {
              // R06：命令 handler 最外层兜底，任何子命令抛错都不许中断会话。
              // action 在 try 之前先声明，catch 里才能记下是哪个子命令失败的。
              let action = ''
              try {
                const words = invocation.rawInput.trim().split(/\s+/)
                action = words.shift()
                const cwd = invocation.agent?.session?.header?.cwd
              if (!action) {
                return { kind: 'error', text: '用法：/memory status | append | search | projects | emotions | consolidate' }
              }
              if (action === 'status' || action === 'projects') {
                // 数据库模式：从库里统计，不走 overview（那是文件系统的）
                if (dbStoreExists()) {
                  const s = dbStore.stats()
                  return {
                    kind: 'success',
                    text: [
                      `记忆库：${s.dbPath}`,
                      `schema v${s.schemaVersion} · 共 ${s.total} 条`,
                      `按表：${Object.entries(s.byTable).map(([table, n]) => `${table}=${n}`).join(' · ')}`,
                      healthLine(await store.overview()),
                      `按项目：`,
                      ...s.byScope.map((x) => `  ${x.scope}  ${x.n} 条`),
                    ].join('\n'),
                  }
                }
                const info = await store.overview()
                // 「最近写入」与注入里的整理提醒用同一判据（dbStore.lastLogTs）。
                // 显示它是为了让「lastConsolidate 一直是 null」这件事可解释：
                // 那个字段只由 /memory consolidate 写，日常写入看这一行。
                let lastWrite = '从未'
                if (dbStoreExists()) {
                  try {
                    const ts = dbStore.lastLogTs()
                    const dt = ts === null ? null : new Date(ts)
                    if (dt !== null && !Number.isNaN(dt.getTime())) lastWrite = localDay(dt)
                  } catch {}
                }
                return {
                  kind: 'success',
                  text: [
                    `根目录：${info.root}`,
                    // 2026-11-18：删掉「情绪记录：待判 N 条」这一行。
                    // 它数的是已死的待判队列 —— 实测长期显示「待判 1 条」，
                    // 而那一条是 2026-11-12 的孤儿，永远没有消费者。
                    // 显示一个不动的数字比不显示更糟：它让用户以为功能还在。
                    healthLine(info),
                    `项目（${info.totals.projects}）：`,
                    ...info.projects.map((item) => `  ${item.key}\n    ${item.dir}`),
                    `上次整理：${info.lastConsolidate ?? '从未'}`,
                    `最近写入流水：${lastWrite}`,
                  ].join('\n'),
                }
              }
              if (action === 'append') {
                const content = words.join(' ')
                if (!content) return { kind: 'error', text: '用法：/memory append <内容>' }
                try {
                  if (!dbStoreExists()) {
                    return { kind: 'error', text: '记忆库不可用（只支持 SQLite），请检查 DSH 日志的 [db-FAILED]' }
                  }
                  const st = await store.readState()
                  const rj = store.resolveProjectKey(cwd, st)
                  // ★ R03：rj?.scope 无效时不写库，明确报错（不落 __global__）
                  const scope = rj?.scope
                  if (typeof scope !== 'string' || scope.trim() === '' || scope === '__global__') {
                    return { kind: 'error', text: '无法确定项目 scope，未追加' }
                  }
                  dbStore.requireLogScope?.(scope)
                  const r = dbStore.appendLog(scope, content)
                  // A03：窗口内已落旧库 → 记重放账（sourceId 作幂等键）。
                  noteMigrateWindowWrite(
                    'log',
                    { scope: r.project, text: content, opts: {} },
                    r.id,
                  )
                  // ★ R17/A06：/memory append 成功写库后与标记通道、/log 共用唯一记账入口。
                  //   sid 取自真实调用上下文 invocation.agent.session.id（与 pre-step /
                  //   tools/result 的键同源）；只对格式合法且生命周期 Map 见过的真实会话
                  //   落账（与 C26 同口径），未知/伪造 sid 不建任何 Map 键、不伪造记账；
                  //   无 sid 交由 recordTurnLogWrite 打 log-no-sid（同样不建键）。
                  //   不递增 logRouteHits —— 它不是 /log 路由调用。
                  const sid = invocation.agent?.session?.id === undefined
                    ? undefined : String(invocation.agent.session.id)
                  if (typeof sid === 'string' && sid !== '') {
                    const sidFormatBad = !isValidSessionId(sid)
                    const sidKnown = !sidFormatBad &&
                      (currentTurn.has(sid) || turnLogWrites.has(sid) || turnActivity.has(sid))
                    if (sidKnown) {
                      recordTurnLogWrite(sid, currentTurn.get(sid), {
                        via: 'memory-append',
                        count: 1,
                        logId: r.id,
                      })
                      capSessionMap(turnActivity, SESSION_STATE_LIMIT)
                      capSessionMap(turnLogWrites, SESSION_STATE_LIMIT)
                    } else {
                      diag('log-sid-rejected', {
                        id: r.id,
                        sid: sid.slice(0, 12),
                        sidLen: sid.length,
                        reason: sidFormatBad ? 'invalid-format' : 'unknown-session',
                      })
                    }
                  } else {
                    recordTurnLogWrite(sid, currentTurn.get(sid), {
                      via: 'memory-append',
                      count: 1,
                      logId: r.id,
                    })
                  }
                  return { kind: 'success', text: `已追加到 ${r.project}` }
                } catch (error) {
                  return { kind: 'error', text: `未追加：${error?.message ?? error}` }
                }
              }
              if (action === 'search' || action === 'search!') {
                const query = words.join(' ')
                if (!query) return { kind: 'error', text: '用法：/memory search <关键词>' }
                if (!dbStoreExists()) {
                  return { kind: 'error', text: '记忆库不可用（只支持 SQLite），请检查 DSH 日志的 [db-FAILED]' }
                }
                // 默认硬隔离：只搜当前项目（rules 含全局规则，profile/emotion 不隔离）。
                // 为什么：别的项目的经验看起来能用、实际不适用，比「没搜到」更糟 ——
                // 模型会自信地用错知识且无从察觉。
                // 加 `!` 后缀（search!）显式跨项目，用于「就是要看看别的项目怎么写」的场合。
                const crossProject = action === 'search!'
                const st = await store.readState()
                const rj = store.resolveProjectKey(cwd, st)
                // ★ B15：默认搜索必须落在「已登记项目」的 scope 上。
                //   resolveProjectKey 对任何存在的目录都会算 slugify(basename)，不要求已登记；
                //   cwd 缺失/盘符根时更是返回 undefined。旧实现把 `rj?.scope ?? null` 直接
                //   交给 dbStore.search，projectName=null 会让 isolate=false ——
                //   静默退化成跨项目检索，用户以为在搜本项目。
                //   现在：解析不到已登记项目就明确报错、不执行检索；跨项目必须显式
                //   `/memory search!`（crossProject:true）。
                const registered = !!(rj?.key && st?.projects?.[rj.key])
                if (!crossProject && !registered) {
                  const where = cwd ? `当前工作区未登记为项目：${cwd}` : '当前会话没有工作区路径（cwd 缺失）'
                  return {
                    kind: 'error',
                    text: [
                      `无法确定当前项目：${where}。`,
                      '未执行检索（不会静默搜到其他项目）。',
                      `要跨全部项目查找，请显式使用：/memory search! ${query}`,
                      '或先在本工作区正常对话/写入一次，让它登记为项目后再搜。',
                    ].join('\n'),
                  }
                }
                const rows = dbStore.search(query, {
                  limit: 15,
                  // 检索按 scope（记忆名），不是目录名；只有显式跨项目时才允许为 null
                  projectName: registered ? rj.scope : null,
                  crossProject,
                })
                const scopeHint = crossProject
                  ? '· 跨全部项目'
                  : registered
                    ? `· 仅本项目「${rj.scope}」+ 全局规则`
                    : ''
                if (rows.length === 0) {
                  return {
                    kind: 'success',
                    text:
                      `未命中：${query}${scopeHint ? `（${scopeHint}）` : ''}` +
                      (crossProject ? '' : `\n需要跨项目查找时用：/memory search! ${query}`),
                  }
                }
                return {
                  kind: 'success',
                  text: [
                    `命中 ${rows.length} 条（${query}）${scopeHint}`,
                    ...rows.map((r) => {
                      const when = r.ts ? r.ts.replace('T', ' ').slice(0, 16) : ''
                      return `[${r.scope}${when ? ' · ' + when : ''}] ${String(r.text).slice(0, 90)}`
                    }),
                    '',
                    '要看全文：/memory show <id>',
                    crossProject ? '' : '要跨项目找：/memory search! <词>',
                  ]
                    .filter((l) => l !== '')
                    .join('\n'),
                }
              }
              if (action === 'show') {
                const formatOne = (table, one) => ({
                  kind: 'success',
                  text: [
                    `#${one.id}  表=${table}  status=${one.status}`,
                    `时间：${one.ts ?? '—'}  写入者：${one.writer ?? '—'}`,
                    one.review ? `复核：${one.review}${one.review_note ? ` —— ${one.review_note}` : ''}` : '',
                    '',
                    one.text,
                  ]
                    .filter((line) => line !== '')
                    .join('\n'),
                })
                const spec = /^([A-Za-z_]+):(\d+)$/.exec(String(words[0] ?? ''))
                if (spec) {
                  if (!dbStoreExists()) return { kind: 'error', text: '记忆库不可用，无 id 概念' }
                  const table = assertTable(spec[1], { allowExtra: true })
                  const id = Number(spec[2])
                  const one = dbStore.getById(table, id)
                  if (!one) return { kind: 'error', text: `找不到 ${table} 表的 id=${id}` }
                  return formatOne(table, one)
                }
                const id = Number(words[0])
                if (!Number.isInteger(id)) return { kind: 'error', text: '用法：/memory show <id> 或 <table>:<id>' }
                if (!dbStoreExists()) return { kind: 'error', text: '记忆库不可用，无 id 概念' }
                const found = findTableById(id)
                if (found.ambiguous) {
                  return {
                    kind: 'error',
                    text: `id=${id} 在 ${found.tables.join(' / ')} 多张表中都存在，请显式指定表：/memory show <table>:${id}`,
                  }
                }
                const table = found.table
                if (!table) return { kind: 'error', text: `找不到 id=${id}` }
                const one = dbStore.getById(table, id)
                return formatOne(table, one)
              }
              if (action === 'emotions') {
                if (dbStoreExists()) {
                  const { rows, total } = dbStore.listEntries('emotion', { limit: 30 })
                  if (rows.length === 0) return { kind: 'success', text: '还没有情绪记录。' }
                  return {
                    kind: 'success',
                    text: [
                      `共 ${total} 条（显示最近 ${rows.length}）：`,
                      '',
                      ...rows.map((r) => `emotion#${r.id} [${r.status}${r.review ? '·' + r.review : ''}] ${r.text.slice(0, 80)}`),
                      '',
                      '修正：/memory review emotion:<id> retract  → 标记为「说过但当时不算」',
                      '      /memory review emotion:<id> delete   → 标记为「记错了」',
                      '      /memory review emotion:<id> restore  → 恢复 active 并清除复核标记',
                    ].join('\n'),
                  }
                }
                // 情绪记录存在 emotion 表里（数据库模式）。文件版读取已移除。
                if (!dbStoreExists()) {
                  return { kind: 'error', text: '记忆库不可用（只支持 SQLite），请检查 DSH 日志的 [db-FAILED]' }
                }
                const { rows, total } = dbStore.listEntries('emotion', { limit: 30 })
                if (total === 0) return { kind: 'success', text: '还没有情绪记录。' }
                return {
                  kind: 'success',
                  text: [
                    `共 ${total} 条（显示最近 ${rows.length}）：`,
                    '',
                    ...rows.map((r) => `emotion#${r.id} [${r.cls ?? ''}] ${String(r.text).slice(0, 80)}`),
                  ].join('\n'),
                }
              }
              if (action === 'review') {
                if (!dbStoreExists()) return { kind: 'error', text: '记忆库不可用' }
                // A03：窗口内直接改库会只改到旧库、切库后丢失 —— 明确拒绝并让用户稍后重试。
                if (migratingWindow === true) return { kind: 'error', text: '记忆根目录正在迁移，请等迁移完成后再复核记忆' }
                const spec = /^([A-Za-z_]+):(\d+)$/.exec(String(words[0] ?? ''))
                const what = words[1]
                if (!spec || !['retract', 'delete', 'restore'].includes(what)) {
                  return { kind: 'error', text: '用法：/memory review <table>:<id> retract|delete|restore（必须显式指定表名，不接受裸 id）' }
                }
                const table = requireTableForMutation(spec[1])
                const id = Number(spec[2])
                // logs 没有 review / review_note 列，不能静默改到别的表；
                // /memory review 的三种动作都作用于复核状态，对 logs 一律显式拒绝。
                if (table === 'logs') {
                  return { kind: 'error', text: 'logs 表没有 review / review_note 列，不支持 /memory review（如需停用/软删请用 GUI 或 /api/dsh-memory/entry/status）' }
                }
                if (what === 'delete') {
                  dbStore.softDelete(table, id)
                  return { kind: 'success', text: `#${id}（${table}）已标记删除（可在 GUI 恢复）` }
                }
                if (what === 'restore') {
                  dbStore.restoreEntry(table, id)
                  return { kind: 'success', text: `#${id}（${table}）已恢复为 active 并清除复核标记` }
                }
                dbStore.setReview(table, id, 'retracted')
                return { kind: 'success', text: `#${id}（${table}）已标记「撤回过」——不再注入，但仍可查` }
              }
              if (action === 'consolidate') {
                // ⚠️ 2026-11-28 修（待办 I）：**必须走同一把锁**。
                //
                // 原来是裸的三行读-改-写：
                //     const state = await store.readState()
                //     state.lastConsolidate = localDay()
                //     await store.writeState(state)
                // 「读」与「写」之间没有任何保护，同文件另三处读-改-写
                //（registerProject / moveProject / /scope/rename）都进了锁，
                // **只有这一处漏着** —— 修那三处时漏掉的第四个调用点。
                //
                // ⚠️ 必须用 `store.serialize`，不能自己另起 Promise 链：
                //    两把锁互不排斥 = 等于没锁（教训写在 L8401 的注释里）。
                return await store.serialize(async () => {
                  const state = await store.readState()
                  state.lastConsolidate = localDay()
                  await store.writeState(state)
                  return { kind: 'success', text: '已记录整理时间。' }
                })
              }
              return { kind: 'error', text: `未知动作：${action}` }
              } catch (error) {
                const message = String(error?.message ?? error)
                diag('memory-command-FAILED', { action, message })
                return { kind: 'error', text: `命令执行失败：${message}` }
              }
            },
          })
          // B01：只有 register 成功之后才置位，抛错时不会误报 OK。
          registeredCommand = true
          diag('command-registered')
          return disposer
        },
        'dsh-memory: command',
      )
    } catch (error) {
      const message = String(error?.message ?? error)
      registrationErrors.push(`command:memory: ${message}`)
      diag('command-FAILED', { message })
      logger.warn?.(`[dsh-memory] 注册 /memory 失败：${message}`)
    }
  })

  // ---- HTTP：给设置面板用，不进入模型请求 ----
  ctx.inject(['webServer'], (injected) => {
    const webServer = injected.webServer
    const json = (res, status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(payload))
    }
    /**
     * A03（2026-12-28）：迁移窗口内拒绝会直接改库/改配置的 API 写。
     * 窗口里的日志 / 原文 / 情绪走「写穿旧库 + 重放」的缓冲路径（不经过这里）；
     * 其余写路由没有重放能力，一律 409 让调用方稍后重试。
     * 返回 true 表示已回 409（调用方直接 return）。
     */
    const rejectWhileMigrating = (res) => {
      if (migratingWindow !== true) return false
      json(res, 409, {
        ok: false,
        code: 'ROOT_MOVE_IN_PROGRESS',
        error: '记忆根目录正在迁移，请等迁移完成后再试',
      })
      return true
    }

    // ============================================================
    // 路由准入检查（2026-12-04，对应市场维护者的安全提示）
    // ============================================================
    //
    // ## 为什么需要它
    //
    // 市场维护者合并 PR 后往描述里加了一句：
    //   「Its HTTP routes have no DSH access check, so a web page open in
    //     your browser could call them.」
    // 那句话是真的。`webServer.register` 挂上去的路由**默认不过** Connection
    // 的来源校验 —— 任何网页都能 `fetch('http://127.0.0.1:<port>/api/dsh-memory/…')`
    // 读写整个记忆库（含 `/root/move` 搬目录、`/purge` 批量删、读全部原文）。
    //
    // 2026-12-04 实测（未修时）：
    //   Origin: https://evil.example.com + Sec-Fetch-Site: cross-site  → HTTP 200
    //
    // ## 为什么**不能**直接用 `connection.requestRejection` / `admit`
    //
    // 维护者建议接这两个，但照做会**把插件打死**。读本机内核源码
    // （`connection.admit`）：
    //
    //     admit(request) {
    //         if (!isTrusted(request)) return { rejection: 403 }
    //         if (browserAuth.isAuthenticated(request, secure)) return { peer: browserPeer }
    //         const id = browserAuth.authenticateApi(request, secure)
    //         return id === void 0 ? { rejection: 401 } : ...
    //     }
    //
    // 而 `authenticate()` 第一行：
    //
    //     const rawCookie = header(request.headers, 'cookie')
    //     if (authority === void 0 || rawCookie === void 0) return void 0
    //
    // 于是「无 Cookie → 401」。而模型写流水用的是：
    //
    //     Invoke-RestMethod "$env:DSH_WEB_URL/api/dsh-memory/log" -Body ...
    //
    // **这条请求没有 Cookie**（2026-12-04 查过环境变量，TOKEN/COOKIE/AUTH 全空）。
    // 接上 `admit` 的当天，写流水就全变 401 —— 按硬约束 15，那是数据丢失。
    //
    // ## 所以只做「来源校验」那一半
    //
    // `admit` = ① 来源校验（Host/Origin）+ ② 凭据校验（Cookie）。
    // 我们只要 ①，② 会把模型挡在门外。判断逐条对标内核的
    // `isTrustedApiRequest`，**语义保持一致**，只是不检查 Cookie：
    //
    //     host 缺失                              → 拒
    //     host 不是 loopback / bind / trusted    → 拒
    //     sec-fetch-site === 'cross-site'        → 拒
    //     origin 存在且与 host 不同源            → 拒
    //     origin 不存在                          → 放行（命令行工具/本机程序）
    //
    // ## 这条防线**挡得住什么、挡不住什么**（别夸大）
    //
    //   ✅ 挡住：浏览器里打开的任意网页。`Origin` 与 `Sec-Fetch-Site` 由浏览器
    //      强制添加，网页脚本**改不了**、也删不掉。
    //   ❌ 挡不住：本机上其他程序直连（curl / 别的脚本本来就没有 Origin）。
    //      那已经越过信任边界了，靠插件自身防不住 —— 要防得靠凭据，而凭据
    //      会打断写流水。
    //
    // 市场警告描述的场景是「浏览器里的网页」，所以这条正好对症。
    const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

    /** 从 `host` 头里取主机名（去掉端口）。取不到返回 null。 */
    const hostnameOf = (hostHeader) => {
      const raw = String(hostHeader ?? '').trim()
      if (raw === '') return null
      // `[::1]:3000` 这种 IPv6 带方括号，要先保住方括号再切端口
      if (raw.startsWith('[')) {
        const close = raw.indexOf(']')
        return close === -1 ? null : raw.slice(0, close + 1).toLowerCase()
      }
      const colon = raw.lastIndexOf(':')
      return (colon === -1 ? raw : raw.slice(0, colon)).toLowerCase()
    }

    /** 本机回环判断（与内核 isLoopbackHostname 同口径：localhost / 127.x / [::1]）。 */
    const isLoopbackHostname = (hostname) => {
      if (hostname === null) return false
      if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true
      const parts = hostname.split('.')
      return parts.length === 4 &&
        parts[0] === '127' &&
        parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
    }

    /**
     * 判断这个 HTTP 请求是否来自「可以信任的来源」。
     *
     * @returns {{ok: true} | {ok: false, status: 403, reason: string}}
     */
    const checkRequestSource = (req) => {
      const headers = req?.headers ?? {}
      const hostHeader = headers.host ?? headers.Host
      const hostname = hostnameOf(hostHeader)

      // ① Host 缺失或不可解析 —— 正常浏览器一定会带，缺了就是异常
      if (hostname === null) {
        return { ok: false, status: 403, reason: 'no-host' }
      }
      // ② Host 必须是本机回环。这挡住 DNS rebinding 那一类：
      //    恶意域名解析到 127.0.0.1 时，Host 头会是那个域名，不是 127.x
      if (!isLoopbackHostname(hostname)) {
        return { ok: false, status: 403, reason: 'host-not-loopback' }
      }

      // ③ 浏览器明确标记了跨站 —— 这是最强信号，网页伪造不了
      const site = String(headers['sec-fetch-site'] ?? '').toLowerCase()
      if (site === 'cross-site') {
        return { ok: false, status: 403, reason: 'cross-site' }
      }

      // ④ 带了 Origin 就必须同源
      //    ⚠️ 没有 Origin **不能**拒：命令行工具（模型的 Invoke-RestMethod）
      //    本来就不带。内核 isTrustedApiRequest 也是这么处理的（origin 缺失 → true）。
      const origin = headers.origin ?? headers.Origin
      if (origin === undefined || origin === null || String(origin).trim() === '') {
        return { ok: true }
      }
      let originHost = null
      try {
        originHost = new URL(String(origin)).host.toLowerCase()
      } catch {
        return { ok: false, status: 403, reason: 'bad-origin' }
      }
      // 用 Host 头做比对（不能用 req.headers.host 之外的来源：
      // 同源判据是「Origin 的 host 是否等于本请求的 Host」）
      const hostOnly = String(hostHeader ?? '').trim().toLowerCase()
      if (originHost !== hostOnly) {
        return { ok: false, status: 403, reason: 'origin-mismatch' }
      }
      return { ok: true }
    }

    /**
     * 危险路由（不可逆或会改变记忆归属）的清单。
     *
     * ## 为什么要单独一档（2026-12-04）
     *
     * `checkRequestSource` 挡的是「请求来自哪」，但**挡不住同源页面**
     * —— 用户随便打开的任何同源页面在浏览器看来都是「自己人」。
     * 对一个**读**接口来说这最多算遗憾；对 `/purge`（物理删）和
     * `/root/move`（搬记忆目录）来说，**一次误触就是不可逆的数据损失**。
     *
     * ## 为什么用「自定义请求头」而不是加 Cookie/令牌
     *
     * 判据来自同生态排名靠前的插件 `dsh-sticky-memory`（1.0.0）的实测做法：
     * 它的导入接口要求 `x-memory-book: 1`，注释写的是「不依赖宿主 peer-auth API，
     * 保证在我们跑的每个 DSH 版本上都生效」。
     *
     * 这个做法的有效性来自浏览器行为，不依赖我们的自觉：
     * **跨站 `fetch` 带自定义头会触发 CORS 预检**，我们**不返回任何
     * `Access-Control-Allow-*`**，于是预检失败 → 请求根本发不出去。
     * 而同源的 GUI 请求不经预检，照常工作。
     *
     * ## 判据（B04，2026-12-28 收紧）
     *
     * 不只是「不可逆」：**所有会写入记忆/用户文件、或改变记忆归属的写方法路由**
     * 都必须入列。同源页面能不带意图头直接调它们 = 改数据。断言见
     * `_dbpreview/selfcheck-audit-b04-danger-routes-complete.mjs`：遍历真实
     * routes 与 `DANGER_ROUTES` 比对，漏登记会红。
     *
     * ## 为什么 `/log` 继续排除
     *
     * `/log` 是**设计内的主写入通道**：模型经 `log.ps1`（或退回的直接 POST）
     * 写流水，写记忆本身就是正常业务，不是对已有条目的破坏性改动。
     * 硬约束 15 把「影响写入」定为数据丢失级别 —— 一旦给它加意图头闸门，
     * 没带头的写流水调用会静默 403、该进库的记忆进不去。所以 `/log` 永远
     * 排除；只读路由（`/search` `/archive` 等）也不入列，加了只会让正常查询
     * 变复杂（`scope/delete/status` 是为锁态可见性特意保留的例外）。
     */
    const DANGER_ROUTES = new Set([
      '/api/dsh-memory/purge', // 物理删除，不可逆
      '/api/dsh-memory/root/move', // 搬记忆根目录
      '/api/dsh-memory/project/move', // 搬项目目录
      '/api/dsh-memory/scope/rename', // 重命名 scope（会改变记忆归属）
      '/api/dsh-memory/entry/delete', // 删单条
      '/api/dsh-memory/vacuum', // 重写整个库
      // ★ 2026-12-12：工作区清理四件套。删除不可逆，四条都要求意图头；
      //   解锁接口本身也在这里（否则任何人都能直接点开）。
      '/api/dsh-memory/scope/delete/status',
      '/api/dsh-memory/scope/delete/unlock',
      '/api/dsh-memory/scope/delete/arm',
      '/api/dsh-memory/scope/delete/delete',
      // ★ 2026-12-14（B2）：升级为全局规则 —— 不可逆（全局不提供降级通道）且改变
      //   记忆归属（项目规则升成全局后影响所有项目的注入），准入标准两条全中。
      //   此前是漏网之鱼：任何同源页面都能不带任何确认直接调它。
      '/api/dsh-memory/entry/upgrade-global',
      // ★ 2026-12-28（B04）：按「写方法路由（POST 会改记忆/用户文件）」判据补齐的漏项。
      //   任何同源页面此前都能不带意图头直接调它们改数据。
      '/api/dsh-memory/entry/update', // 改正文 / review
      '/api/dsh-memory/entry/status', // 停用 / 恢复 / 软删
      '/api/dsh-memory/entry/topic', // 改 topic（单条与批量 items 同路径）
      '/api/dsh-memory/entry/create', // 新增条目
      '/api/dsh-memory/heartbeat', // POST 写用户 policy.md 的收尾语
      '/api/dsh-memory/enhancements', // POST 写 enhancements.json
    ])

    /** 危险路由必须带的请求头。值只用来区分「有意调用」，不是密钥。 */
    const DANGER_HEADER = 'x-dsh-memory-intent'
    const DANGER_HEADER_VALUE = '1'

    /**
     * 危险路由的额外闸门。
     *
     * R12（2026-12-29）改为**方法级**：只有写方法才要求意图头，
     * `GET`/`HEAD`/`OPTIONS` 直接放行；`method` 缺失时保守按写方法处理，
     * 防止绕过闸门。硬约束：`POST /api/dsh-memory/heartbeat` 写用户 `policy.md`，
     * 仍走下面的写方法校验，不得豁免。
     * @returns {{ok: true} | {ok: false, status: 403, reason: string}}
     */
    const checkDangerIntent = (req, path) => {
      if (!DANGER_ROUTES.has(path)) return { ok: true }
      const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
      const method = String(req?.method ?? '').toUpperCase()
      if (READ_METHODS.has(method)) return { ok: true }
      const raw = req?.headers?.[DANGER_HEADER] ?? req?.headers?.['X-DSH-Memory-Intent']
      // 允许数组（Node 对重复头会聚成数组）
      const value = Array.isArray(raw) ? raw[0] : raw
      if (String(value ?? '').trim() !== DANGER_HEADER_VALUE) {
        return { ok: false, status: 403, reason: 'missing-intent-header' }
      }
      return { ok: true }
    }

    /**
     * 给路由处理函数套一层来源检查。
     *
     * 为什么包一层而不是在每个 handler 里各写一遍：22 条路由，漏一条就是
     * 一个后门，而「漏了哪一条」在 review 时看不出来。包在注册点才是
     * 结构上不可能漏。
     */
    const withSourceCheck = (route) => {
      const original = route.handler
      return {
        ...route, auth: 'anonymous', // 路由默认 required(无 Cookie 即 401)，显式免凭据；来源校验仍由 checkRequestSource 承担
        handler: async (req, res) => {
          const verdict = checkRequestSource(req)
          if (verdict.ok !== true) {
            // 必须留痕：被拒的请求如果静默，排查时完全看不到
            diag('route-rejected', {
              path: route.path,
              reason: verdict.reason,
              host: String(req?.headers?.host ?? ''),
              origin: String(req?.headers?.origin ?? ''),
              site: String(req?.headers?.['sec-fetch-site'] ?? ''),
            })
            json(res, verdict.status, {
              ok: false,
              error: '请求来源不被信任（仅接受本机同源或命令行调用）',
              reason: verdict.reason,
            })
            return
          }
          // ② 危险路由额外要一道「有意调用」的证据（见 DANGER_ROUTES 注释）
          const danger = checkDangerIntent(req, route.path)
          if (danger.ok !== true) {
            diag('route-rejected', {
              path: route.path,
              reason: danger.reason,
            })
            json(res, danger.status, {
              ok: false,
              error: `该接口要求请求头 ${DANGER_HEADER}: ${DANGER_HEADER_VALUE}`,
              reason: danger.reason,
            })
            return
          }
          return original(req, res)
        },
      }
    }

    const readBody = async (req) => {
      const chunks = []; let total = 0
      for await (const c of req) {
        total += c.length
        if (total > MAX_REQUEST_BODY_BYTES) {
          const err = new Error('请求体过大（上限 8MB）')
          err.code = 'BODY_TOO_LARGE'
          throw err
        }
        chunks.push(c)
      }
      // 2026-12-11：解析/校验逻辑抽到顶层纯函数 `interpretRequestBody`（便于单测 + 故障注入）。
      // 这里仍保留**流式早停**：超上限立刻抛，不把超大 body 全读进内存。
      //
      // 纯函数负责：体积兜底校验 → parseJson（含 BOM）→ 必须是 JSON 对象。
      // 注意 Buffer 可能是空（无 body）→ '{}'，返回空对象。
      // 见 _dbpreview/selfcheck-request-body.mjs 与 faultinject-request-body.mjs。
      return interpretRequestBody(Buffer.concat(chunks))
    }

    // ============================================================
    // 工作区清理（scope 物理删除，2026-12-12）
    // ============================================================
    //
    // ## 为什么默认「锁定」而不是不注册（2026-12-12 改）
    //
    // 原设计靠 `DSH_MEMORY_ALLOW_SCOPE_DELETE=1` 才注册路由。用户反馈「改环境变量
    // 再重启太绕」，要求页签里点按钮开启。现在改为：路由**始终注册**，默认锁定，
    // GUI 点【开启删除功能】解锁 **10 分钟**，超时自动锁定。
    //
    // ## 四层防护
    //   1. 锁定态：status 只回 `{locked:true}`，arm/delete 一律 403
    //   2. 危险路由：必须有 `x-dsh-memory-intent: 1`（见 DANGER_ROUTES）
    //   3. 双确认 + 行数指纹 + 一次性令牌（见 scope-delete.mjs）
    //   4. 解锁 10 分钟自动过期（见 createUnlockGate）
    //
    // ⚠️ 解锁接口与 `/purge` 同级：**挡不住本机任意进程**，只防同源页面误触。
    //    这是用户知情后的取舍（便利优先），不要再「优化」回「平时攻击面为零」的说法。
    // 每个插件实例一份令牌库（进程内，重启即失效 —— 这是对的）
    const scopeDeleteTokens = createTokenStore({})
    // 审计 C24：任何关锁跃迁（手动 lock / 超时自动锁）都必须作废旧令牌。
    // 回调挂在解锁门内部，因此超时自动锁无需任何请求「先观测到」也会清干净。
    const scopeDeleteGate = createUnlockGate({
      initial: isScopeDeleteEnabled(process.env),
      onLock: ({ reason }) => {
        scopeDeleteTokens.clear()
        diag('scope-delete-tokens-cleared', { reason })
      },
    })
    // 并发锁：同一时刻只允许一个删除任务
    let scopeDeleteBusy = false

    /** 把当前库状态整理成 /status 的返回体 */
    const buildScopeDeleteStatus = async () => {
      if (!scopeDeleteGate.isUnlocked()) {
        return { ok: true, locked: true, unlockTtlMs: SCOPE_DELETE_UNLOCK_TTL_MS }
      }
      const unlockedInfo = {
        ok: true,
        locked: false,
        expiresAt: scopeDeleteGate.expiresAt(),
        remainingMs: scopeDeleteGate.remainingMs(),
        unlockTtlMs: SCOPE_DELETE_UNLOCK_TTL_MS,
      }
      if (!dbStoreExists()) return { ...unlockedInfo, scopes: [] }
      // R17-B02：一次查询、一个只读事务内拿全 scope 列表与每 scope 的计数 + min/max id
      // （不列 __global__，全局规则另有「规则与偏好」页管理）。原来先 listScopesWithData()
      // 再逐 scope snapshotScope() 是 1+3N 次 autocommit 读，并发写入夹在中间会让
      // status 的列表与指纹跨快照混用；现在与 arm / delete 的 snapshotScope() 同口径同快照。
      const scopes = dbStore.listScopesWithSnapshot()
      const st = await store.readState()
      const projects = st.projects ?? {}
      const out = scopes.map((sc) => {
        const proj = collectProjectsForScope(projects, sc.scope)
        // B02：status 的指纹必须与 arm / delete 同源。三者都用 snapshotScope() 同形的
        // 三表快照（含 minId/maxId）作为 ranges —— listScopesWithData() 的 tables 是
        // 「计数对象」（{rules: n, logs: n, archive: n}），直接当 ranges 传会让 span() 读不到
        // minId/maxId（全是 undefined → [null, null]），status 与 arm 的指纹永远对不上。
        // 响应里的 tables / total 仍保持计数形状（GUI 契约不变），只是数据取自同一份快照。
        const snap = sc.snapshot
        const counts = {
          rules: snap.tables.rules.all,
          logs: snap.tables.logs.all,
          archive: snap.tables.archive.all,
        }
        return {
          scope: sc.scope,
          tables: counts,
          total: snap.total.all,
          dirs: proj.dirs,
          keys: proj.keys,
          shared: proj.shared,
          forbidden: isForbiddenScope(sc.scope).forbidden,
          fingerprint: fingerprintScopeCounts({
            scope: sc.scope,
            rules: counts.rules,
            logs: counts.logs,
            archive: counts.archive,
            ranges: sc.snapshot.tables,
          }),
        }
      })
      return { ...unlockedInfo, scopes: out }
    }

    const scopeDeleteRoutes = [
      {
        kind: 'exact',
        path: '/api/dsh-memory/scope/delete/unlock',
        handler: async (req, res) => {
          try {
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（解锁删除功能）' })
            }
            const body = await readBody(req)
            // 2026-12-12 修（审计 L-1）：原来是 `body.lock === true` 才算关闭，于是
            // `{"lock":"true"}` / `{"lock":1}` 会落进【开启】分支 —— 本想关却开了。
            // 现在把「表示锁定」放宽成一组等价写法；**其余一律当开启**，
            // 这样既保持既有契约（GUI 发 `{}` = 开启、发 `{lock:true}` = 关闭）不变，
            // 又让含糊的字符串/数字形态不再反向解锁。
            const LOCK_TRUTHY = new Set([true, 1, 'true', '1', 'yes', 'on'])
            const wantsLock = LOCK_TRUTHY.has(body.lock) || body.action === 'lock'
            if (wantsLock) {
              scopeDeleteGate.lock()
              // 2026-12-12 修（审计 L-3）+ C24：scopeDeleteGate.lock() 的 onLock
              // 回调已一并作废已签发的令牌（与超时自动锁同一条善后路径）。
              diag('scope-delete-locked', { manual: true, tokensCleared: true })
              return json(res, 200, { ok: true, locked: true })
            }
            // C24：每次 unlock 都从干净的令牌库起步 —— 即使旧解锁窗口尚未超时
            // （延长窗口式 re-unlock），之前签发的令牌也不能继续可用。
            scopeDeleteTokens.clear()
            const expiresAt = scopeDeleteGate.unlock()
            diag('scope-delete-unlocked', { expiresAt, ttlMs: SCOPE_DELETE_UNLOCK_TTL_MS })
            json(res, 200, {
              ok: true,
              locked: false,
              expiresAt,
              remainingMs: scopeDeleteGate.remainingMs(),
              ttlMs: SCOPE_DELETE_UNLOCK_TTL_MS,
            })
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-memory/scope/delete/status',
        handler: async (req, res) => {
          try {
            // R12：补只读方法白名单，写方法按同文件路由惯例回 405
            if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
              return json(res, 405, { ok: false, error: '只接受 GET / HEAD / OPTIONS（只读查询删除状态）' })
            }
            json(res, 200, await buildScopeDeleteStatus())
          } catch (error) {
            json(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-memory/scope/delete/arm',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) return json(res, 400, { ok: false, error: '记忆库不可用' })
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（武装删除）' })
            }
            if (!scopeDeleteGate.isUnlocked()) {
              return json(res, 403, { ok: false, error: '删除功能未开启，请先在页签点【开启删除功能】', reason: 'locked' })
            }
            const body = await readBody(req)
            // R08（C24）：syncExpiry 是懒结算，前置 isUnlocked() 与 readBody 之间
            // 解锁可能已到期。在 arm 之前再查一次：锁定则 403 且不签发令牌。
            if (!scopeDeleteGate.isUnlocked()) {
              return json(res, 403, { ok: false, error: '删除功能未开启，请先在页签点【开启删除功能】', reason: 'locked' })
            }
            const scope = typeof body.scope === 'string' ? body.scope.trim() : ''
            const before = dbStore.snapshotScope(scope)
            const archive = before.tables.archive.all
            const verdict = validateDeleteInput({
              scope,
              confirmName: body.confirmName,
              confirmCount: body.confirmCount,
              actualTotalCount: before.total.all,
            })
            if (!verdict.ok) return json(res, 400, { ok: false, error: verdict.reason })
            if (before.total.all === 0) {
              return json(res, 400, { ok: false, error: '该 scope 没有任何数据，无需删除' })
            }
            const fingerprint = fingerprintScopeCounts({
              scope,
              rules: before.tables.rules.all,
              logs: before.tables.logs.all,
              archive,
              // 审计 M-2：把行集合范围也纳入指纹，「删一行加一行」不再同指纹
              ranges: before.tables,
            })
            const armed = scopeDeleteTokens.arm(fingerprint)
            diag('scope-delete-armed', { scope, fingerprint: fingerprint.slice(0, 12), total: before.total.all })
            json(res, 200, {
              ok: true,
              scope,
              fingerprint,
              token: armed.token,
              expiresAt: armed.expiresAt,
              ttlMs: armed.ttlMs,
              counts: {
                rules: before.tables.rules.all,
                logs: before.tables.logs.all,
                archive,
              },
            })
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-memory/scope/delete/delete',
        handler: async (req, res) => {
          // 2026-12-24：与 rootMoveInFlight 同构 —— 只有本请求认领过 busy 才在 finally 复位，
          // 否则并发进来的 409 请求也会把别人持有的锁清成 false。
          let claimedScopeDelete = false
          try {
            if (!dbStoreExists()) return json(res, 400, { ok: false, error: '记忆库不可用' })
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（物理删除）' })
            }
            // A03：迁移窗口内拒绝会直接改库的写（窗口只缓冲 log/archive/emotion）。
            if (rejectWhileMigrating(res)) return
            if (!scopeDeleteGate.isUnlocked()) {
              return json(res, 403, { ok: false, error: '删除功能未开启，请先在页签点【开启删除功能】', reason: 'locked' })
            }
            if (scopeDeleteBusy) {
              return json(res, 409, { ok: false, error: '已有删除任务在进行，请稍后再试', reason: 'busy' })
            }
            // ⚠️ 2026-12-12 修（审计 M-1）：占位必须**早于任何 await**。
            // 原来置位在 `await readBody` 之后，两个请求可以同时越过上面的检查
            // （实测并发峰值 2、两个 deleteScope 真的重叠）；而且 readBody 抛错时
            // `finally` 在内层 try 里，busy 不会复位 → 删除功能永久卡住。
            // 现在：同步占位 → 外层 finally 保证复位。
            scopeDeleteBusy = true
            claimedScopeDelete = true
            const body = await readBody(req)
            // readBody 期间窗口可能才打开 —— 在真正的库写之前再查一次（同步段）。
            if (rejectWhileMigrating(res)) return
            // R08（C24）：readBody 期间解锁也可能已到期（syncExpiry 懒结算）。
            // 在令牌检查 / consume / deleteScope 之前再查一次 gate：锁定则 403、
            // 不消耗令牌（这次检查会触发 onLock('timeout') 顺手清令牌）。
            // scopeDeleteBusy 已占位，外层 finally 照常复位。
            if (!scopeDeleteGate.isUnlocked()) {
              return json(res, 403, { ok: false, error: '删除功能未开启，请先在页签点【开启删除功能】', reason: 'locked' })
            }
            const scope = typeof body.scope === 'string' ? body.scope.trim() : ''
            const before = dbStore.snapshotScope(scope)
            const archive = before.tables.archive.all
            // 行数指纹：arm 时算过、删除前重算 —— 不等说明期间库被改过（TOCTOU）。
            // 用同一份 `before` 算一次，前置令牌检查与后面 `consume()` 共用。
            const fingerprint = fingerprintScopeCounts({
              scope,
              rules: before.tables.rules.all,
              logs: before.tables.logs.all,
              archive,
              ranges: before.tables,
            })
            // ⚠️ 2026-12-15 修：令牌前置检查（`check()` 只查不消耗）。
            // 原来令牌校验在全流程末尾：删完后 scope 变 0 行，重放旧令牌会先撞
            // `validateDeleteInput()` 的 confirmCount 校验，返回「条数不一致
            // （当前 0 行）」而不是令牌错误。这里只在 `no-token` / `expired`
            // 时提前返回；`fingerprint-mismatch` / `ok` 继续原流程（不提前消耗，
            // 保持一次性消费、TOCTOU 指纹校验与错误映射不变）。
            const preTok = scopeDeleteTokens.check(body.token, fingerprint)
            if (preTok.reason === 'no-token' || preTok.reason === 'expired') {
              const preMap = {
                'no-token': '令牌无效或已使用，请重新武装',
                expired: '武装令牌已过期，请重新武装',
              }
              return json(res, 400, {
                ok: false,
                error: preMap[preTok.reason],
                reason: preTok.reason,
              })
            }
            const verdict = validateDeleteInput({
              scope,
              confirmName: body.confirmName,
              confirmCount: body.confirmCount,
              actualTotalCount: before.total.all,
            })
            if (!verdict.ok) return json(res, 400, { ok: false, error: verdict.reason })
            if (before.total.all === 0) {
              return json(res, 400, { ok: false, error: '该 scope 没有任何数据，无需删除' })
            }
            const tok = scopeDeleteTokens.consume(body.token, fingerprint)
            if (!tok.ok) {
              const map = {
                'no-token': '令牌无效或已使用，请重新武装',
                expired: '武装令牌已过期，请重新武装',
                'fingerprint-mismatch': '数据在武装后发生变化（行数指纹不一致），请重新武装',
              }
              return json(res, tok.reason === 'fingerprint-mismatch' ? 409 : 400, {
                ok: false,
                error: map[tok.reason] ?? '令牌校验失败',
                reason: tok.reason,
              })
            }

            const result = await dbStore.deleteScope(scope, {
              backupDir: join(store.root, '_scope-delete-backups'),
              onAfterDelete: async () => {
                // 注销 state.json 里「有效 scope === X」的项目登记（读-改-写走同一把锁）
                await store.serialize(async () => {
                  const st = await store.readState()
                  const projects = st.projects ?? {}
                  const keys = new Set(collectProjectsForScope(projects, scope).keys)
                  let removed = 0
                  for (const key of Object.keys(projects)) {
                    if (keys.has(key)) {
                      delete projects[key]
                      removed += 1
                    }
                  }
                  if (removed > 0) await store.writeState(st)
                  return removed
                })
              },
            })
            diag('scope-deleted', {
              scope: result.scope,
              deleted: result.deleted,
              total: result.total,
              backup: result.backupPath,
              vacuum: result.vacuum?.ok,
              hookError: result.hookError,
            })
            json(res, 200, result)
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          } finally {
            // 无论成功 / 校验失败 / readBody 抛错，都必须复位，否则删除功能永久卡在 409。
            if (claimedScopeDelete) scopeDeleteBusy = false
          }
        },
      },
    ]

    // ---- 增强功能配置（2026-12-18）----
    //
    // 开关重启后生效：GET 返回文件里的保存值 + 当前进程实际生效值；
    // POST 只写文件，不改变运行中的 section。
    let enhancementWriteQueue = Promise.resolve()
    // 迁移前等待在途写入：闭包读取最新队列，由 migrateRoot 调用（B5）。
    awaitEnhancementWrites = () => enhancementWriteQueue
    /** 把补丁合并进当前配置后落盘（串行队列，避免并发 POST 互相覆盖）。 */
    const writeEnhancementConfig = (patch) => {
      const run = enhancementWriteQueue.then(async () => {
        // 队列里的写可能晚于窗口打开才轮到：POST 开头那层预检查拦不住它。
        // 此时必须拒绝，否则会写旧根，迁移复制完 enhancements.json 后新根
        // 仍是旧值（B5）。
        if (migratingWindow === true) {
          const error = new Error('记忆根目录正在迁移，请等迁移完成后再切换增强功能')
          error.code = 'ENHANCEMENT_MIGRATING'
          throw error
        }
        const current = readEnhancementsConfig()
        // 读盘错误（不是 JSON 损坏）时绝不能拿默认配置合并后写回 ——
        // 那会把用户已有配置覆盖成默认值（B6）。损坏仍按原设计写干净文件。
        if (current.error && current.corrupt !== true) {
          throw new Error(`读取增强功能配置失败：${current.error}`)
        }
        const next = normalizeEnhancements({ ...current.config, ...patch })
        await atomicWrite(enhancementsPath(), `${JSON.stringify(next, null, 2)}\n`)
        return next
      })
      enhancementWriteQueue = run.then(() => undefined, () => undefined)
      return run
    }
    const enhancementPayload = (state) => {
      const saved = state.config.batchToolCalls === true
      const savedWaitAgent = state.config.disableWaitAgent === true
      // restartRequired 表示「保存值与本进程装载时的值不同，重启后生效」。
      // 不拿 effective 比较：注册失败导致的 effective=false 不是「待重启」，
      // 重启也修不好（由 health 的 enhancement:* 项报告），否则会被误报成待重启。
      return {
        ok: true,
        batchToolCalls: {
          enabled: saved,
          effective: batchToolCallsEffective,
          restartRequired: saved !== batchToolCallsAtMount,
          bytes: Buffer.byteLength(BATCH_TOOL_CALLS_TEXT, 'utf8'),
          textTokensEst: estimateTextTokens(BATCH_TOOL_CALLS_TEXT),
        },
        disableWaitAgent: {
          enabled: savedWaitAgent,
          effective: disableWaitAgentEffective,
          restartRequired: savedWaitAgent !== disableWaitAgentAtMount,
          error: disableWaitAgentError,
          agentsRestricted: waitAgentMasks.size,
          agentsScopeReady: waitAgentScopeReady,
        },
        corrupt: state.corrupt === true,
        sectionError: batchToolCallsSectionError,
        ...(state.error ? { error: state.error } : {}),
      }
    }

    const routes = [
      {
        kind: 'exact',
        path: '/api/dsh-memory/state',
        handler: async (_req, res) => {
          try {
            const info = await store.overview()
            // 数据库模式的统计（GUI 需要知道库在哪、多大、多少条）
            let db = null
            if (dbStoreExists()) {
              try {
                const st = dbStore.stats()
                db = {
                  ok: true,
                  path: st.dbPath,
                  size: st.dbSize,
                  total: st.total,
                  // v4 原文层：单独计数，**不进 total / byTable** ——
                  // 它不是「记忆条目」，混进去会让 GUI 与 /memory status 的「四表」口径变味。
                  archive: st.archive,
                  schemaVersion: st.schemaVersion,
                  // v2 拆表后按表统计；stats() 返回的键是 byTable（对象），不是 byKind（数组）
                  byTable: st.byTable,
                  byScope: st.byScope,
                }
              } catch (e) {
                db = { ok: false, error: String(e?.message ?? e) }
              }
            }
            json(res, 200, {
              ok: true,
              ...info,
              db,
              // 插件自身版本（GUI 标题旁显示）。来自 package.json，不硬编码。
              versions: {
                plugin: PACKAGE_VERSION || null,
                schema: dbStoreExists() ? (db?.schemaVersion ?? null) : null,
              },
              // 口径声明：告诉调用方「info.projects 里那组统计数字该怎么读」。
              //
              // 2026-11-13 加。为什么必须显式声明：overview() 无论跑在哪种模式
              // 都只读 .md 文件，而数据库模式下那些文件已不再写入 ——
              // 于是 projects[].exists / memoryEntries / logBytes 会普遍为
              // false / 0。不标口径的话，看到「所有项目都是 0」会被读成
              // 「数据丢了」（AI 排查时自己就差点误判一次）。
              //
              // 想看真实条数：db.byTable（四张表合计）/ db.byScope（按项目）。
              statsMode: dbStoreExists() ? 'db' : 'files',
              statsHint: dbStoreExists()
                ? 'info.projects 的统计是文件口径（已停用），真实条数看 db.byTable / db.byScope'
                : '记忆库不可用（文件式记忆已移除），info.projects 只是历史遗留统计',
              // 收尾语（心跳）：存在 policy.md，不在数据库
              heartbeat: readHeartbeat(),
              // C06：客户端按字节校验收尾语输入，上限必须与服务端同一常量派生。
              heartbeatMaxBytes: HEARTBEAT_MAX_BYTES,
              rootReason: store.rootReason,
              pointerRoot: store.pointerRoot,
              rootIgnoredReason: store.rootIgnoredReason,
              onSystemDrive: store.isSystemDriveTarget(store.root),
              drives: store.candidateDrives(),
              // toolsEnabled 字段已移除：插件永久不注册工具。
            })
          } catch (error) {
            json(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      // ---- 数据库记忆编辑接口（GUI 用）----
      //
      // 这些路由让设置页能列出、筛选、修改、删除、升级记忆条目。
      // 设计原则（来自讨论）：
      //   - 只处理「有一条记录」的操作，不做批量删除（误操作代价太大）
      //   - 项目规则可升级为全局；全局不能降级（信息扩散单向可控）
      //   - 删除一律软删除，可恢复
      {
        kind: 'exact',
        path: '/api/dsh-memory/entries',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) {
              return json(res, 503, {
                ok: false,
                error: dbStoreError ? `记忆库不可用：${dbStoreError}` : '记忆库不可用',
              })
            }
            const url = new URL(req.url, 'http://localhost')
            const q = url.searchParams
            // v2 拆表后必须知道查哪张表。
            //
            // ⚠️ 2026-11-13 修：原来写 `q.get('table') || 'rules'`，缺省时默默查 rules。
            //    ｜危害｜这是本接口唯一一个「传错也看不出来」的参数 ——
            //    别的参数（kind/status/scope）传错只会返回 0 条空结果，
            //    调用方一看就知道不对；而 table 缺省会返回 20 条真实规则，
            //    看起来一切正常。实测外部调用方传 `?kind=logs` 时就会落到这里：
            //    以为在查流水，实际查了 rules 并附加 kind='logs' 过滤 → 0 条 + ok:true。
            //    ｜为什么不修更彻底｜kind/status/scope 传错的语义是「没有匹配项」，
            //    与真正的空结果无法区分，但那属于调用方该自己保证的；
            //    唯独 table 缺省是「静默换了一个查询对象」，必须拒绝。
            const table = q.get('table')
            if (!table) {
              return json(res, 400, {
                ok: false,
                error: '需要 table 参数：profile | rules | emotion | logs',
                hint: '这是 GUI 翻页用的接口；模型查记忆请用 /api/dsh-memory/search?q=关键词',
              })
            }
            if (!['profile', 'rules', 'emotion', 'logs'].includes(table)) {
              return json(res, 400, { ok: false, error: `未知的表：${table}` })
            }
            // cap：只让最近 N 条参与翻页（0 = 不限）。
            // 流水页传 100 —— 界面是「看最近发生了什么」，不是考古；
            // 更早的内容仍靠 /memory search 检索，不占界面资源。
            const cap = Math.max(0, Math.min(Number(q.get('cap')) || 0, 5000))
            const { rows, total } = dbStore.listEntries(table, {
              scope: q.get('scope') || undefined,
              kind: q.get('kind') || undefined,
              // ⚠️ 2026-11-16 修（C2）：原来 status 缺省时**回落成 active**，
              //
              // 后果：GUI 勾选「显示已停用」时**不传 status**（想要「全部」），
              // 后端却回落成 'active'，于是已删除 / 已停用的条目**永远列不出来**。
              // 而界面上删除文案写的是「软删除，可恢复」—— 用户点进去找不到，
              // 会以为数据丢了。我自己就踩过：软删的测试条目在 GUI 里完全看不到。
              //
              // 修法要注意一个坑：不能靠「传 undefined 表示不过滤」——
              // listEntries 的 `status = 'active'` 是**默认参数**，
              // JS 在传 undefined 时仍会套用默认值，那样改等于没改（实测验证过）。
              // 所以这里改用**显式开关** includeAll。
              status: q.get('status') || 'active',
              includeAll: q.get('status') === 'all',
              q: q.get('q') || undefined,
              // 时间范围：接受 YYYY-MM-DD 或完整 ISO8601
              tsFrom: q.get('from') || undefined,
              tsTo: q.get('to') || undefined,
              limit: clampInt(q.get('limit'), 200, { min: 1, max: 500 }),
              offset: clampInt(q.get('offset'), 0, { min: 0 }),
              cap,
            })
            // scopes 跟着被查的表走：流水页要按项目筛，而 logs 与 rules 的
            // scope 集合并不一致（实测「proj-old」有流水没规则）。传错表会让
            // 下拉框漏掉真实存在的项目。
            // C21：只有 rules / logs 有 scope 列；profile / emotion 保持
            // `scopes: []` 的响应形状（客户端兼容），不再返回 rules 的 scope。
            const scopes = ['rules', 'logs'].includes(table) ? dbStore.listScopes(table) : []
            json(res, 200, { ok: true, table, entries: rows, total, scopes })
          } catch (error) {
            json(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        // 只读：按 id 取单条全文（2026-11-14 补）。
        //
        // 为什么需要：注入一直教模型「先 summary=1 看摘要，确认相关再按 id 取全文」，
        // 但此前**根本没有这个入口** —— 未注册路径一律 401（DSH 默认），
        // 模型只能退回去重查整页全文，summary 省 token 的设计等于白做。
        //
        // 为什么 table 必填：四张表的 id 各自独立编号，logs#3 与 rules#3 不是同一条。
        // 允许只给 id 就要遍历四张表挑一条 —— id 撞车时会**静默返回另一条**，
        // 比 400 糟得多。模型手上的 summary 结果里有 table 字段，照抄即可。
        kind: 'exact',
        path: '/api/dsh-memory/entry',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) {
              return json(res, 503, {
                ok: false,
                error: dbStoreError ? `记忆库不可用：${dbStoreError}` : '记忆库不可用',
              })
            }
            const url = new URL(req.url, 'http://localhost')
            const table = url.searchParams.get('table')
            const rawId = url.searchParams.get('id')
            if (!table) {
              return json(res, 400, {
                ok: false,
                error: '需要 table 参数：profile | rules | emotion | logs',
                hint: '四张表 id 各自独立编号，不能只给 id；table 直接用 summary 结果里的字段',
              })
            }
            if (!['profile', 'rules', 'emotion', 'logs'].includes(table)) {
              return json(res, 400, { ok: false, error: `未知的表：${table}` })
            }
            const id = Number(rawId)
            if (!Number.isInteger(id) || id <= 0) {
              return json(res, 400, { ok: false, error: '需要正整数 id' })
            }
            const entry = dbStore.getById(table, id)
            if (entry === undefined) {
              return json(res, 404, { ok: false, error: `${table} 里没有 id=${id}` })
            }
            json(res, 200, { ok: true, table, entry })
          } catch (error) {
            json(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        // 原始对话归档（v4）：原文层，**不注入、不进默认 /search**。
        // 用途：完整回溯「当时到底说了什么」，尤其是没被整理进流水的对话。
        // 过滤：scope / role / q（FTS 中文逐字）/ from / to / limit / offset。
        kind: 'exact',
        path: '/api/dsh-memory/archive',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) {
              return json(res, 503, {
                ok: false,
                error: dbStoreError ? `记忆库不可用：${dbStoreError}` : '记忆库不可用',
              })
            }
            const url = new URL(req.url, 'http://localhost')
            const scope = url.searchParams.get('scope') || undefined
            const role = url.searchParams.get('role') || undefined
            if (role !== undefined && role !== 'user' && role !== 'assistant') {
              return json(res, 400, { ok: false, error: 'role 只能是 user | assistant' })
            }
            const limit = clampInt(url.searchParams.get('limit'), 50, { min: 1, max: 500 })
            const offset = clampInt(url.searchParams.get('offset'), 0, { min: 0 })
            const { rows, total } = dbStore.listArchive({
              scope,
              role,
              q: url.searchParams.get('q') || undefined,
              tsFrom: url.searchParams.get('from') || undefined,
              tsTo: url.searchParams.get('to') || undefined,
              limit,
              offset,
            })
            json(res, 200, { ok: true, total, scope: scope || 'all', role: role || 'all', rows })
          } catch (error) {
            json(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        // 库体积分层（2026-11-14，v5）。**故意不做进 /state**：
        // 它查 dbstat 虚拟表，是全库页扫描，耗时与库体积线性相关
        // （实测 1.8MB→0.7ms、5.2MB→8.7ms、10.2MB→16.6ms，100MB 约 160ms）。
        // 而 /state 是 GUI 每次切页签都拉的接口，主线程不该被它卡住。
        //
        // 缓存在 store 里（默认 30 秒），`?fresh=1` 可强制重算。
        // 用途：让「库 100MB 了」这句话能被解释成
        //       「其中 archive 原文层 30%、空闲页 5%、真正的结论层只有 X」，
        //       而不是让用户以为记忆条目爆了。
        kind: 'exact',
        path: '/api/dsh-memory/stats-breakdown',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) return json(res, 503, { ok: false, error: '记忆库不可用' })
            const url = new URL(req.url, 'http://localhost')
            const fresh = url.searchParams.get('fresh') === '1'
            const b = dbStore.statsBreakdown(fresh ? { maxAgeMs: 0 } : undefined)
            json(res, 200, { ok: true, ...b })
          } catch (error) {
            json(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-memory/entry/update',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) return json(res, 400, { ok: false, error: '记忆库不可用' })
            // 方法白名单（同 /heartbeat）：readBody 对空 body 返回 {}，
            // 空 body 会被下文当成「把字段写成空值」。
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（改正文有副作用）' })
            }
            const body = await readBody(req)
            const id = parseId(body.id)
            if (id === null) return json(res, 400, { ok: false, error: '需要 id（正整数）' })
            // A01：表名必须显式传，禁止按 id 猜表（四表 id 各自独立编号）
            const table = requireTableForMutation(body.table)
            // B03：至少要有非空 text 或 review 字段，否则不再 ok:true 空转。
            if (Object.hasOwn(body, 'text') && typeof body.text !== 'string') {
              return json(res, 400, { ok: false, error: 'text 必须是字符串' })
            }
            const text = typeof body.text === 'string' ? body.text.trim() : ''
            const hasReview = Object.hasOwn(body, 'review')
            // R17-B03：reviewNote 只能在同时提供 review 时使用，不再静默忽略。
            if (!hasReview && Object.hasOwn(body, 'reviewNote')) {
              return json(res, 400, { ok: false, error: 'reviewNote 只能在同时提供 review 时使用' })
            }
            if (!hasReview && text === '') {
              return json(res, 400, { ok: false, error: '没有可更新的字段（需要非空 text 或 review）' })
            }
            // B03：review 只允许 schema 约定的三种值（null / edited / retracted），
            // 不能把任意类型写进 review 列。
            if (hasReview && !(body.review === null || body.review === 'edited' || body.review === 'retracted')) {
              return json(res, 400, { ok: false, error: 'review 只能是 null / edited / retracted' })
            }
            if (Object.hasOwn(body, 'reviewNote') && body.reviewNote !== null && typeof body.reviewNote !== 'string') {
              return json(res, 400, { ok: false, error: 'reviewNote 必须是字符串或 null' })
            }
            // B03：updateText 与 setReview 同事务；任一失败整体回滚，不再部分生效。
            // 条目不存在映射 404（区别于请求字段非法 400）。
            // A03：窗口内拒绝（会只改旧库）。
            if (rejectWhileMigrating(res)) return
            dbStore.updateEntry(table, id, {
              ...(text !== '' ? { text } : {}),
              ...(hasReview ? { review: body.review, reviewNote: body.reviewNote ?? null } : {}),
            })
            diag('entry-updated', { id, table })
            json(res, 200, { ok: true, id, table, entry: dbStore.getById(table, id) })
          } catch (error) {
            if (error?.code === 'NOT_FOUND') {
              return json(res, 404, { ok: false, error: String(error?.message ?? error) })
            }
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-memory/entry/create',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) return json(res, 400, { ok: false, error: '记忆库不可用' })
            // 方法白名单：create 会新增一条记忆，被误触发就是脏数据
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（新增条目有副作用）' })
            }
            const body = await readBody(req)
            const text = typeof body.text === 'string' ? body.text.trim() : ''
            const scope = typeof body.scope === 'string' ? body.scope.trim() : ''
            const kind = typeof body.kind === 'string' ? body.kind : 'pref'
            const table = typeof body.table === 'string' ? assertTable(body.table) : undefined
            if (!text) return json(res, 400, { ok: false, error: '内容不能为空' })
            // 画像不需要 scope；规则必须有
            if (table !== 'profile' && !scope) {
              return json(res, 400, { ok: false, error: '需要指定作用域（全局或项目）' })
            }
            // kind 只有三种：redline（违反会出事）/ pref（怎么做）/ state（是什么）。
            // fact 已于 2026-11-13 并入 pref —— 两者对系统行为毫无差别，
            // 区分只会增加判断负担。历史数据里的 fact 已迁移。
            if (!['pref', 'redline', 'state'].includes(kind)) {
              return json(res, 400, { ok: false, error: `不支持的 kind：${kind}（只能是 pref / redline / state）` })
            }
            // A03：窗口内拒绝（会只改旧库）。
            if (rejectWhileMigrating(res)) return
            const r = dbStore.createEntry({ scope, kind, text, table })
            diag('entry-created', { id: r.id, table: r.table, scope, kind: r.kind ?? kind, requestedKind: kind, duplicate: r.duplicate }) // A11：kind 记实际落库值
            json(res, 200, { ok: true, ...r, entry: dbStore.getById(r.table, r.id) })
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        // ---- 流水写入（数据通道版，2026-11-16 新增）----
        //
        // ## 为什么要有这条路由
        //
        // 标记通道有一个无法回避的副作用：**标记本身必须出现在回复正文里**。
        // 于是界面上只有两种状态，二选一：
        //   不擦 → 永远占屏（用户原话：「流水占了大半屏幕，看不到正文」）
        //   擦   → 先流式显示、400ms 后消失 = 闪（用户原话：「现在开始闪了」）
        // 用户 2026-11-16 定调：占屏和闪是同一件事的两种状态，
        // **根因是「标记写进了正文」**，不是擦除器写得不好。
        //
        // 所以这条路由让模型**不进正文**也能写流水：用 pwsh POST 一次。
        // 附带的好处是标记不再留在会话上下文里（一条 400 字标记约 300 token）。
        //
        // ## 为什么不是注册工具
        //
        // 硬约束 1：注册工具会让 100% 的请求被反代拒绝（2026-11-11 中断两次）。
        // pwsh 本来就在工具列表里，走它不需要动 tools 数组。
        //
        // ## 双通道并存
        //
        // 标记通道**不删**。这条路由是「更好的一条路」，不是「唯一的路」：
        // 任一通道通都能写进库，两条都写会去重（见 duplicate 判定）。
        kind: 'exact',
        path: '/api/dsh-memory/log',
        handler: async (req, res) => {
          try {
            // ★ A04：记忆库不可用是**服务端故障**，不是请求写错 → 503（retryable:true），
            //   补记看到 503 会按可重试失败重新入队，不再把这一轮永久丢弃（硬约束 15）。
            if (!dbStoreExists()) {
              diag('log-db-unavailable', { via: 'http' })
              return json(res, 503, { ok: false, error: '记忆库不可用', retryable: true })
            }
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（写流水有副作用，别用 GET）' })
            }
            const body = await readBody(req)
            const text = typeof body.text === 'string' ? body.text.trim() : ''
            if (text === '') return json(res, 400, { ok: false, error: '正文不能为空' })

            // topic 走与标记通道**同一个**白名单清洗函数。
            // 两条通道必须共用一套校验 —— 否则同一份内容走不同通道会得到不同结果，
            // 那是最难查的一类不一致（2026-11-16 教训：模型把 topic 写成
            // 「测试/验证」被拒收置空，而如果 HTTP 通道另写一套就会放过它）。
            const topicRaw = typeof body.topic === 'string' ? body.topic.trim() : ''
            const topic = sanitizeTopic(topicRaw)
            // ⚠️ 2026-11-17 修：原来这里只 diag、**不拒绝**，于是出现「假成功」：
            //   调用方收到 ok:true（因为 appendLog 确实写进去了），
            //   但落库的条目 topic=null / summary=null —— 是「写了但查不到」的残缺数据。
            //   这类条目既不进 topic 索引，摘要检索也命中不了，等于对模型隐形。
            //
            // 判据：
            //   · topic 传了但不在 14 类 → 400（是调用方写错，必须让它知道）
            //   · summary 缺失          → 400（硬性要求，见注入里的「topic 与 summary 必填」）
            //   · topic 完全没传        → 放行（标记通道允许，保持两通道一致）
            if (topicRaw !== '' && topic === null) {
              diag('topic-rejected', { raw: topicRaw.slice(0, 40), via: 'http' })
              return json(res, 400, {
                ok: false,
                error:
                  // ★ 2026-11-20 21:05（本地凌晨）：**计数也必须从白名单生成。**
                  //
                  // 2026-11-17 把「清单」改成 `TOPIC_WHITELIST.join()` 之后，
                  // 清单确实再没漂过 —— 但**「13 类」这个数字仍是手写的**，
                  // 于是 2026-11-20 加第 14 类「闲聊」时，提示变成了：
                  //
                  //     topic 不在允许的 13 类里：… 请改用其中之一（…14 个词… / 闲聊）
                  //
                  // **一句话里先说 13、后面列了 14 个。** 照旧是「提示自相矛盾」，
                  // 只是从「清单漂移」换成了「计数漂移」——
                  // 同一条错误信息的两个部分，一个已改成动态、一个还留在手写。
                  //
                  // 发现者又是 proj-new 工作区（它照着提示实测 E3 用例）。
                  // **这是该 bug 第二次由测试方发现，而不是作者。**
                  // 作者一直用默认 topic，永远不会触发这条提示。
                  //
                  // 修法：`${TOPIC_WHITELIST.length}`，与清单同源。
                  // 判据：改白名单后这条提示必须自动跟着变，不许再出现手写数字。
                  `topic 不在允许的 ${TOPIC_WHITELIST.length} 类里：${JSON.stringify(topicRaw.slice(0, 40))}。` +
                  // ★ 2026-11-17 18:40：**清单从白名单生成，不再手写。**
                  //
                  // ## 这是一次真实的「错误提示把人引向死路」
                  //
                  // 旧版手写了一份清单，而它和 `TOPIC_WHITELIST` 早就漂移了：
                  //
                  //   文案里有、白名单里没有：**情感交流** / **待办**  ← 照做必失败
                  //   白名单里有、文案里没有：**格式/编码** / **情绪判据**  ← 永远找不到
                  //
                  // 后果是**无限循环**：照着提示改用「待办」→ 再被 400 拒 →
                  // 报错还是同一份清单 → 永远走不出去。
                  //
                  // 实测（2026-11-17 10:33，日志 `topic-rejected`）：
                  //   第一次 `待办事项` → 400（提示里有「待办」）
                  //   第二次 `待办`     → 400（提示里还是有「待办」）
                  //
                  // 发现者是隔壁工作区（proj-new）—— 它真的发出去试了；
                  // 而作者只一直用默认值「开发日志」，所以从没踩到。
                  // **又一次证明：光看代码不算，得真跑。**
                  //
                  // 修法：`TOPIC_WHITELIST.join(' / ')`，从源头生成，永不漂移。
                  `请改用其中之一（${TOPIC_WHITELIST.join(' / ')}）。` +
                  `这条没有被写入 —— 残缺的 topic 会让流水无法被索引。`,
              })
            }
            // ★ 2026-11-17：没传 topic → 用默认值「开发日志」，而不是留 null。
            //
            //   原来是「summary 必填、topic 可空」，现在两者都可缺省 ——
            //   目标是让调用方**只传 text 就能写成一条完整流水**。
            //   ⚠️ 但「传了但写错」仍然 400（上面那条判据不动）：
            //      默认可缺省 ≠ 允许乱写。静默改掉调用方的错误 topic 才是真的坏事。
            const topicFinal = topic ?? '开发日志'
            if (topic === null) diag('topic-defaulted', { via: 'http', to: topicFinal })
            let summary = sanitizeSummary(body.summary)
            const keywords = sanitizeKeywords(body.keywords)
            // ★ 2026-11-17 改：summary 缺失时**从正文截取**，不再 400。
            //
            // 用户定调：「让写流水成为『我可以做的一件事』，而不是一条规则」。
            // 背景（有源码支撑）：v1（dsh-light-memory）注册了 memory_append 工具，
            // 一次调用只传 `content` 一个参数；本插件因硬约束 1 不能注册工具，
            // 只能手写 HTTP 命令 —— 六个参数、其中三个有格式要求。
            // 实测漏记率 56%（156 轮里 88 轮没写），「纯分析型轮次」漏得最狠
            // （03-04 点 archive/logs 比值 22.8 / 24.2）。
            //
            // ⚠️ 为什么截取而不是置 null：
            //   summary 是**检索与注入都依赖**的字段。置 null 等于「写了但搜不到」，
            //   比不写更坏 —— 会让人以为记下来了。所以宁可自动截取，也不能留空。
            //   取正文第一行、去 markdown 记号、按 35 字截断（与 sanitizeSummary 上限一致）。
            if (summary === null) {
              const firstLine = text.split(/\r?\n/).find((l) => l.trim() !== '') ?? text
              const cleaned = firstLine
                .replace(/[#*`>_~]/g, '')
                .replace(/\s+/g, ' ')
                .trim()
              const cut = cleaned.length > 35 ? `${cleaned.slice(0, 34)}…` : cleaned
              summary = sanitizeSummary(cut) ?? cut.slice(0, 35)
              diag('summary-derived', { via: 'http', from: 'text', summary })
            }

            // scope 解析：默认取请求方所在会话的项目名（与标记通道同源，
            // 都用 resolveProjectKey 的 scope，而不是目录名 key）。
            // 允许显式传 scope，用于「人不在项目里但要补一条」的场景。
            //
            // ⚠️ 2026-11-16 自测发现并修：`resolveProjectKey` 对任何路径都会
            // 算出一个 basename（它不知道目录存不存在）。于是模型随手传一个
            // 写错的 cwd，就会凭空建出一个**永远不会有第二次写入的假工作区**
            // （实测传 D:\不存在的目录xyz → scope 被写成「不存在的目录xyz」）。
            // 假 scope 会污染 /state 的 byScope、GUI 的工作区下拉框、
            // 以及注入里的「记忆索引」—— 比报错难查得多。
            //
            // 所以这里先要求目录**真的存在**，不存在就明确报错，
            // 让调用方改传 scope 或改对 cwd，而不是默默写坏数据。
            let scope = typeof body.scope === 'string' ? body.scope.trim() : ''
            let scopeFrom = 'body'
            // ★ A05：显式 scope 必须先过最小合法性校验（不要求已登记）。
            //   否则 `__global__` / 控制字符 / 超长名字会直接污染流水表。
            if (scope !== '' && !validateLogScopeName(scope)) {
              diag('log-invalid-scope', { scope: scope.slice(0, 40), via: 'http' })
              return json(res, 400, {
                ok: false,
                error: 'scope 不合法：不能超长、含控制字符或等于保留值 __global__',
                scopeFrom,
              })
            }
            if (scope === '') {
              scopeFrom = 'cwd'
              // ★ A05：删掉 `process.cwd()` 回落。没传 cwd 就是调用方没说清项目，
              // 回落到 DSH 主进程工作目录会凭空造出假 scope（硬约束 15）。
              const cwd = typeof body.cwd === 'string' ? body.cwd : ''
              if (cwd.trim() === '') {
                return json(res, 400, {
                  ok: false,
                  error: '无法确定项目：请传已登记项目的 cwd，或直接传 scope。',
                  scopeFrom,
                })
              }
              // ⚠️ 2026-11-17 修：这里必须是 isDirectoryPath 而不是 exists。
              //    exists 走 stat()，**文件也算存在** —— 传一个文件路径能通过校验，
              //    然后 basename 变成 scope 名（实测传 .../AGENTS.md → 建出 scope "AGENTS.md"）。
              if (!(await isDirectoryPath(cwd))) {
                return json(res, 400, {
                  ok: false,
                  error: `cwd 不是存在的目录：${cwd}。请传正确的工作区目录，或直接传 scope。`,
                  scopeFrom,
                })
              }
              // ★ A05：resolveProjectKey 对**任何存在的目录**都会算 slugify(basename)，
              // 不要求已登记，所以必须单独查 state.projects[resolved.key] 是否存在。
              // 已登记时取 resolved.scope（保留改名项目 scope ≠ key 的映射）。
              let state
              try {
                state = readStateSync(store)
              } catch (error) {
                diag('log-state-FAILED', { message: String(error?.message ?? error) })
                // ★ R04②：state 暂时不可读是服务端故障，不是输入错 —— 返回 503 + retryable，
                // 让 log.ps1 / 补记可以重试，而不是永久 400 丢弃（硬约束 15）。
                return json(res, 503, {
                  ok: false,
                  retryable: true,
                  error: 'state.json 暂时不可读，请稍后重试',
                  scopeFrom,
                })
              }
              const resolved = store.resolveProjectKey(cwd, state)
              if (!resolved?.key || !state?.projects?.[resolved.key]) {
                return json(res, 400, {
                  ok: false,
                  error: `cwd 未登记为项目：${cwd}。请传已登记项目的 cwd，或直接传 scope。`,
                  scopeFrom,
                })
              }
              scope = resolved.scope
            }
            if (scope === '') {
              return json(res, 400, {
                ok: false,
                error: '无法确定项目：传 scope，或确认 cwd 已在插件里登记',
              })
            }

            // ★ 断点③：记录「本轮调过 /log」（2026-11-17）
            //
            // 与 record.wroteLog 的区别：
            //   wroteLog 是「被服务端认账了」（要求 sessionId 正确）
            //   logRouteHits 是「模型真的来调了」（不管服务端认不认）
            // 两者不一致时，说明是**计数器问题**而不是模型没写 —— 这个区分以前做不到。
            //
            // 2026-11-18（C4）：改成按 sessionId 分键。
            //   原来是一个裸的 `logRouteHits += 1`，于是：
            //     会话 A 调 2 次 → 计数器 = 2
            //     会话 B 结算 → 日志里 B 的 logRouteHits 也是 2，而 B 一次没调过
            //   这个字段恰恰用来区分「没写」与「写了被拒」，串了就没意义了。
            //
            // ⚠️ 计数**必须放在 `sid` 定义之后**（见下面那行）。
            //    我第一版写在了前面，`node --check` 照样通过 ——
            //    因为这是 `const` 的暂时性死区（TDZ），**只有运行时才抛**。
            //    这正是「语法检查查不出」的那类问题，写的时候得盯着**数据依赖顺序**，
            //    不是盯着缩进。

            // ★ R03：写库前守卫（纵深防御；正常输入已由 A05 在入口拒绝非法 scope）
            dbStore.requireLogScope?.(scope)
            const r = dbStore.appendLog(scope, text, { topic: topicFinal, summary, keywords })
            // 待办 B：窗口内这条已落旧库，记账等切库后补进新库。
            noteMigrateWindowWrite('log', {
              scope,
              text,
              opts: { topic: topicFinal, summary, keywords },
            }, r.id)
            diag('mem-写流水', {
              project: r.project,
              topic: topicFinal,
              summary: summary ?? null,
              keywords: keywords ?? null,
              db: true,
              via: 'http',
              scopeFrom,
            })
            const sid = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
            // ★ 2026-11-20：**补记自己发起的写入，不能算进主会话的轮次计数。**
            //
            // ## 为什么这件事非拦不可
            //
            // 补记（`runBackfillTask`）复用这条路由，而它 POST 的 `sessionId`
            // 就是**主会话的 sid**（`task.sessionId`）。若照常计数，会串两处：
            //
            //   ① `turnActivity[sid].wroteLog = true`
            //      → 下一轮 `turn-stopping` 读到 `wroteThisTurn === true`
            //      → `writeFailStreak` 被清零，**真实漏记被静默抹掉**。
            //   ② `turnLogWrites[sid]` 在补记落库那一刻 +1
            //      → 若这发生在**下一轮进行中**（补记本身要 5~30 秒），
            //        下一轮 `turn/end` 的 `backfill-check` 就会读到 `wroteCount = 1`
            //      → 判成「这轮写了」→ **真实漏记不再入队**。
            //
            // 也就是说：补记越成功，越会把**下一轮**的漏记判据毒掉，
            // 而这一切**没有任何症状** —— 正是硬约束 15 说的那类数据丢失。
            //
            // ## 为什么旧方案没有这个问题
            //
            // 子代理版是让子代理自己跑 `log.ps1`，POST 里的 sid 是**子会话的 sid**，
            // 天然落在另一个键上，所以碰不到主会话的计数。
            // 换成 prepareCall 直连后 sid 变成主会话的 —— 这是重构**引入**的，
            // 不是原来就有的。迁移时没跟过来，只能在这里补。
            //
            // ## 拦的是计数，不是写入
            //
            // `mem-写流水` / `log-written` 两行诊断**照常写**（它要可审计），
            // 库里那条也照常落 —— 只跳过「按会话记账」这一步。
            // ★ D07 / C26：补记身份不再由请求体自证。
            //   `body.backfill === true` 可被任何调用方伪造，伪造后就能跳过
            //   按会话记账 → 毒掉漏记判据（硬约束 15）。只有本插件进程自己
            //   发出的补记请求（`runBackfillTask`）才带进程内随机 nonce 请求头；
            //   普通 `/log` 无论请求体写什么都按用户写入记账。
            const fromBackfill = isInternalBackfillRequest(req, BACKFILL_NONCE)
            if (sid !== '' && fromBackfill) {
              diag('log-from-backfill', { sid: sid.slice(0, 12), id: r.id, note: '补记写入，不参与轮次计数' })
            } else if (body.backfill === true) {
              // 请求体自称补记但没带（或带错）内部凭据：不再采信，仍按用户写入记账。
              diag('log-backfill-claim-rejected', { sid: sid === '' ? null : sid.slice(0, 12), id: r.id })
            }

            // ★ A06：/log 的记账全部收口到 recordTurnLogWrite（与标记通道同一入口）。
            //   `logRouteHits` 语义不变：仅「有真实 sid 且非补记」时 +1，
            //   它是「/log 被调了几次」的诊断量，**不是**写入凭据。
            //   补记写入（fromBackfill）不进本入口，也不推进 logRouteHits。
            //
            // ★ C26：只对「格式合法 + 本进程见过的真实会话」记账：
            //   · sid 不符合 `session-<uuid>` / 裸 `<uuid>`（前缀可选）或超长 → 不建任何 Map 键、不记账；
            //   · 格式合法但从没出现在生命周期维护的 Map 里 → 视为未知会话，不记账。
            //     `currentTurn` / `turnLogWrites` 只由 agent/pre-step、agent/turn-stopping
            //     写入，`turnActivity` 只由 tools/result（真实 agent.session.id）和
            //     已通过校验的 /log / 标记通道写入 —— 因此「在 Map 里」等价于
            //     「来自真实会话生命周期」，伪造 uuid 进不来。
            //   · 写入本身照常落库（硬约束 15），只跳过记账；坏 sid 留诊断。
            let turnOfLog = null
            let turnWrites = null
            if (!fromBackfill) {
              const sidFormatBad = sid !== '' && !isValidSessionId(sid)
              const sidKnown = sid !== '' && !sidFormatBad &&
                (currentTurn.has(sid) || turnLogWrites.has(sid) || turnActivity.has(sid))
              if (sid !== '' && !sidKnown) {
                diag('log-sid-rejected', {
                  id: r.id,
                  sid: sid.slice(0, 12),
                  sidLen: sid.length,
                  reason: sidFormatBad ? 'invalid-format' : 'unknown-session',
                })
              } else {
                if (sid !== '') {
                  logRouteHits.set(sid, (logRouteHits.get(sid) ?? 0) + 1)
                  capSessionMap(logRouteHits, SESSION_STATE_LIMIT)
                }
                const accounted = recordTurnLogWrite(sid, currentTurn.get(sid), {
                  via: 'log',
                  count: 1,
                  logId: r.id,
                })
                turnOfLog = accounted.turnOfLog
                turnWrites = accounted.turnWrites
                if (sid !== '') {
                  capSessionMap(turnActivity, SESSION_STATE_LIMIT)
                  capSessionMap(turnLogWrites, SESSION_STATE_LIMIT)
                }
              }
            }

            // ★ 2026-11-21：**收尾语混进流水正文**要留痕。
            //
            // ## 为什么需要它
            //
            // 用户实报：proj-other 那边的流水 `id=1331` 正文里含「<收尾语原文>」，
            // 而那正是 policy.md 里的**收尾语**。查证结果是**合法的引用**
            // （正文在概括「用户夸了这句」这件事），不是污染。
            //
            // **但当时分不出真假** —— 因为「提到收尾语」和「把收尾语当正文抄进去」
            // 在检索结果里长得一模一样。这类「看起来成立、实际需要人判断」的形态，
            // 正是本项目反复栽跟头的地方（`wroteMemory` 假阳性、`routeHits` 恒 0）。
            //
            // ## 它做什么 / 不做什么
            //
            // **只记录，不拦截、不改写。** 理由：
            //   · 拦了会丢真实内容（引用收尾语有时是正当的）
            //   · 改了就是替调用方做决定，而流水正文是它的原文
            // 写一行 `log-heartbeat-in-text`，带上**命中次数**与**是否在末行**，
            // 让事后一眼能分出「引用」与「污染」：
            //   · 出现在中间 → 多半是引用（`id=1331` 就是这种）
            //   · 出现在**末行** → 高度可疑，那是「收尾语被当成结尾写进去了」
            //
            // ⚠️ 复用现成的 `isHeartbeatLast` / `countHeartbeat`，不另写一套判据 ——
            //    本项目 2026-11-20 记过：同一语义写两份判据，改了一处另一处就漂了。
            try {
              const hb = readHeartbeat()
              const hits = countHeartbeat(text, hb)
              if (typeof hits === 'number' && hits > 0) {
                diag('log-heartbeat-in-text', {
                  id: r.id,
                  scope: r.project,
                  sid: sid !== '' ? sid : null,
                  hits,
                  // `true` = 收尾语在**正文末行** → 重点排查
                  // `false` = 在中间 → 多半是引用（proj-other id=1331 那种）
                  last: isHeartbeatLast(text, hb) === true,
                })
              }
            } catch {
              // 观测代码绝不能影响写入本身
            }

            // ★ 2026-11-19：**一条流水 = 一条可对账的凭据**（用户定调：
            //   「一条流水对应多条记录，也不用改很多，多落一条 log 就可以」）。
            //
            // ## 为什么要在 `mem-写流水` 之外再落一条
            //
            // 原来写入成功只有 `mem-写流水` 一行，而它**既没有 id 也没有 sessionId**：
            //     {"project":"...","topic":"...","summary":"...","db":true,"via":"http"}
            // 于是「日志侧 vs 库侧」只能靠 summary 文本对齐 —— 而 summary 是
            // **截断到 35 字**的，两条不同流水完全可能截出一模一样的摘要。
            // 那种对账在「碰巧一致」时看起来成立，出问题时却证明不了任何事。
            //
            // ## 这一行补的是什么
            //
            // 把「库里的行长什么样」原样带上：`id`（join 键）、`scope`、`ts`、
            // `bytes`、以及**是哪个会话哪一轮**（`sid` / `turn` / `turnWrites`）。
            // 有了这些，任何人 grep 一次就能把三侧对上：
            //     请求（turnWrites） ←→ 日志（本行） ←→ 库（id + /entries）
            //
            // ## 为什么不改上面那行、只加一行
            //
            // `mem-写流水` 被 `selfcheck-log-alive` 的源码断言和一条变异用例
            // （`meta-mutation-test` 的「删掉 mem-写流水诊断」）盯着，**动它等于动防线**。
            // 新增一行独立事件名，零回归风险，也保留了原来那行的历史口径。
            //
            // ⚠️ `sid` 可能为空（调用方没传 sessionId）。那不是缺字段，而是
            //    事实 —— 空字符串就说明这次写入无法归到任何一轮，对账时应当被看见。
            diag('log-written', {
              id: r.id,
              scope: r.project,
              bytes: r.bytes,
              sid: sid !== '' ? sid : null,
              turn: turnOfLog,
              turnWrites,
              // 与 `mem-写流水` 的 `via` 同值；留着是为了让两行能独立解析，
              // 不必假设「另一行一定存在」。
              via: 'http',
            })

            json(res, 200, {
              ok: true,
              id: r.id,
              scope: r.project,
              bytes: r.bytes,
              summary: r.summary,
              topic: topicFinal,
              scopeFrom,
              streakCleared: sid !== '',
              // 2026-11-17 新增：让调用方也能看见「这是第几轮、本轮第几条」
              turn: turnOfLog,
              turnWrites,
            })
          } catch (error) {
            // ★ A04：catch 里既有输入校验异常（readBody 的坏 JSON / 超大 body），
            //   也有 appendLog / noteMigrateWindowWrite 的 SQLite/磁盘内部故障。
            //   旧版一律 400，补记把它当「请求本身错、不可重试」→ 永久丢一轮。
            //   现在按 classifyLogRouteError 分流：输入仍 4xx，内部故障 503/500 + retryable。
            const classified = classifyLogRouteError(error)
            diag('log-write-FAILED', {
              status: classified.status,
              kind: classified.kind,
              retryable: classified.retryable,
              error: String(error?.message ?? error).slice(0, 200),
              via: 'http',
            })
            json(res, classified.status, {
              ok: false,
              error: String(error?.message ?? error),
              retryable: classified.retryable,
            })
          }
        },
      },
      {
        // ---- 物理清理软删条目（2026-11-16 新增）----
        //
        // 用户原话：「怎么现在才发现 删了吧」。
        // 实测 rules 攒了 125 条 deleted + 5 条 stale，占该表 136 条里的 130 条。
        //
        // **为什么需要一条独立路由**：现有 `/entry/delete` 只是把 status 改成
        // 'deleted'（软删），行还在库里、还占体积。要真瘦身必须 DELETE 行，
        // 而这属于「改记忆数据」—— 硬约束 5 禁止 write / pwsh 直写 memory.db，
        // 所以只能走 HTTP。
        //
        // **安全设计**（这是个不可逆操作，宁可多设几道闸）：
        //   - 只接受 POST
        //   - 必须显式传 `statuses` 数组，且**拒绝 active**（见 purgeByStatus）
        //   - 必须显式传 `confirm: true` —— 防手滑/自动化误调
        //   - 支持 `dryRun: true` 先报数
        kind: 'exact',
        path: '/api/dsh-memory/purge',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) return json(res, 400, { ok: false, error: '记忆库不可用' })
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（物理删除不可逆）' })
            }
            const body = await readBody(req)
            const table = typeof body.table === 'string' ? assertTable(body.table) : ''
            const statuses = Array.isArray(body.statuses) ? body.statuses : []
            const dryRun = body.dryRun === true
            if (!dryRun && body.confirm !== true) {
              return json(res, 400, {
                ok: false,
                error: '需要 confirm:true 才会真删；先用 dryRun:true 看会删多少',
              })
            }
            // A03：窗口内拒绝物理删除（会只改旧库且无法重放）。
            if (rejectWhileMigrating(res)) return
            const r = dbStore.purgeByStatus(table, statuses, { dryRun })
            diag('purge-by-status', { table, statuses, dryRun, deleted: r.deleted ?? 0, byStatus: r.byStatus })
            logger.info?.(
              `[dsh-memory] ${dryRun ? '预演' : '已物理删除'} ${table} 的 ${statuses.join('/')}：` +
                `${dryRun ? r.wouldDelete : r.deleted} 条`,
            )
            json(res, 200, { ...r, fileMode: false })
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        // ---- VACUUM：把空闲页还给磁盘（2026-11-16 新增）----
        //
        // 配套 `/purge`：DELETE 只把页标记为空闲，`db.size` 不会变小。
        // 实测删 130 条后 page_count 1709→1712、freelist 1→8，**体积一分没省**。
        // 这与 v5 删 entries 表时踩的是同一个坑（见 db-store 的 statsBreakdown 注释）。
        //
        // 只接受 POST（会重写整个库，不能 GET），且要求 confirm:true。
        kind: 'exact',
        path: '/api/dsh-memory/vacuum',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) return json(res, 400, { ok: false, error: '记忆库不可用' })
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（VACUUM 会重写整个库）' })
            }
            const body = await readBody(req)
            if (body.confirm !== true) {
              return json(res, 400, { ok: false, error: '需要 confirm:true' })
            }
            // A03：窗口内拒绝 VACUUM（会重写旧库）。
            if (rejectWhileMigrating(res)) return
            const r = dbStore.vacuum()
            diag('vacuum', r.after)
            logger.info?.(
              `[dsh-memory] VACUUM 完成：${(r.before.bytes / 1024).toFixed(0)} KB → ` +
                `${(r.after.bytes / 1024).toFixed(0)} KB（回收 ${(r.reclaimedBytes / 1024).toFixed(0)} KB）`,
            )
            json(res, 200, r)
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        // 每轮收尾语（心跳）。
        //
        // 存在 policy.md 而不是数据库：它是「每轮必须执行、不可被截断」的
        // 行为规则，与偏好不同账。这里提供读写，让它可被 GUI 编辑。
        kind: 'exact',
        path: '/api/dsh-memory/heartbeat',
        handler: async (req, res) => {
          try {
            if (req.method === 'GET') {
              return json(res, 200, { ok: true, text: readHeartbeat() })
            }
            // ⚠️ 必须有方法白名单。原来只有 `GET` 一个只读分支，
            // **其余任何方法都会落进写分支**：HEAD / GET 之外的空 body 经
            // readBody 变成 `{}` → text='' → 走「删除收尾语」分支。
            //   2026-11-16 实测：`curl -I`（HEAD）就删掉了 policy.md 的收尾语行，
            //   还返回 ok:true —— 探活工具、代理、预检请求都会触发。
            // 同文件的 /log、/purge、/vacuum 早已显式拒绝非 POST，这里对齐。
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 GET / POST' })
            }
            // A03：收尾语写在 policy.md（会被迁移复制）。窗口内直接拒绝；
            // 已排队的写由 writeHeartbeatSerialized 在任务开头再查一次。
            if (rejectWhileMigrating(res)) return
            const body = await readBody(req)
            // ⚠️ 2026-11-28 修（待办 E）：**必须区分「没传 text」与「传了空串」。**
            //
            // 原来是一句：
            //     const text = typeof body.text === 'string' ? body.text.trim() : ''
            // 于是 `{"text":""}`（用户点「清除」）与 `{}`（没传 / body 解析成空对象）
            // **走同一条路** —— 都变成空串 → 删掉收尾语。
            //
            // 方法白名单（上面那条）挡住了 HEAD/GET 这类**探活**触发，
            // 但挡不住「POST 了一个空 body」：代理重放、GUI 某处漏传、
            // 第三方脚本误调，全会静默删掉用户手写的收尾语。
            //
            // 判据：**「删除」这个动作必须由调用方显式表达**（传空串），
            // 而不是「没给别的值」的副作用 —— 前者是意图，后者是缺失。
            if (typeof body?.text !== 'string') {
              return json(res, 400, {
                ok: false,
                error:
                  '缺少 text 字段。要清除收尾语请显式传 {"text":""}；' +
                  '空 body / 不带该字段不会删除任何内容。',
              })
            }
            const text = body.text.trim()
            const saved = await writeHeartbeatSerialized(text)
            diag('heartbeat-saved', { empty: text === '' })
            json(res, 200, { ok: true, text: saved })
          } catch (error) {
            if (error?.code === 'HEARTBEAT_MIGRATING') {
              return json(res, 409, {
                ok: false,
                code: 'ROOT_MOVE_IN_PROGRESS',
                error: '记忆根目录正在迁移，请等迁移完成后再修改收尾语',
              })
            }
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-memory/entry/delete',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) return json(res, 400, { ok: false, error: '记忆库不可用' })
            // ⚠️ 这条最危险：误发的 DELETE / HEAD 会真的软删一条记忆。
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（删除有副作用）' })
            }
            const body = await readBody(req)
            const id = parseId(body.id)
            if (id === null) return json(res, 400, { ok: false, error: '需要 id（正整数）' })
            // A01：删除尤其危险（profile/rules/emotion 是物理删），必须显式表名
            const table = requireTableForMutation(body.table)
            // ★ 2026-12-04 改：删除语义按表区分（用户明确要求）。
            //
            // ## 为什么分成两种
            //
            // 用户点「删除」时的预期是**真删**。原来一律 `softDelete`
            // （`status='deleted'`），结果「删除」与「停用」几乎没区别：
            // 行还在库里、还占体积、`/search` 也还查得到。实测 `profile`
            // 里 14 条有 10 条是 deleted，`emotion` 136 条里 16 条 deleted ——
            // 用户删掉的东西其实一直躺着。
            //
            // 但 `logs`（记忆流水）不同：它是**历史记录**，软删有独立价值
            //（可恢复、留痕）。所以只对画像 / 规则 / 情绪做真删。
            //
            // ## 真删必须同步 FTS
            //
            // 具体同步逻辑在 `hardDeleteOne` 里（取整行 → removeFts → DELETE → 事务），
            // 见该函数的注释。这里只负责按表分流。
            //
            // ⚠️ **不要**把 `logs` 也改成真删：流水是历史，且
            //    `purgeByStatus` 那套「清垃圾」的护栏（拒绝 active）与
            //    「用户主动删这一条」是两回事，混在一起会让护栏失效。
            // A03：窗口内拒绝（会只改旧库）。
            if (rejectWhileMigrating(res)) return
            const HARD_DELETE_TABLES = new Set(['profile', 'rules', 'emotion'])
            let result
            if (HARD_DELETE_TABLES.has(table)) {
              result = dbStore.hardDeleteOne(table, id)
              diag('entry-hard-deleted', { id, table, existed: result.existed, fromStatus: result.status })
            } else {
              // 软删除：记忆是历史，误删难恢复（流水仍然保留这个语义）
              dbStore.softDelete(table, id)
              diag('entry-deleted', { id, table })
            }
            json(res, 200, { ok: true, id, table, hard: HARD_DELETE_TABLES.has(table) })
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        // 只改 topic，不动正文。
        //
        // 为什么需要单独接口（2026-11-13）：历史遗留 156 条无 topic，
        // 它们不进「记忆索引」等于对模型隐形。补标签必须走插件 ——
        // 硬约束 5 明令禁止模型用 write/pwsh 直碰 memory.db。
        // 与 entry/update 分开，是因为后者会把 review 标成 'edited'，
        // 那会把「机器补标签」误记成「用户改过内容」。
        kind: 'exact',
        path: '/api/dsh-memory/entry/topic',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) return json(res, 400, { ok: false, error: '记忆库不可用' })
            // 方法白名单：改 topic 会连带改 FTS 索引
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（改 topic 有副作用）' })
            }
            const body = await readBody(req)

            // A03：单条与批量两条分支都会写库；readBody 之后、写库之前（同步段）统一拦。
            if (rejectWhileMigrating(res)) return
            // 支持批量：{ items: [{id, table, topic}, ...] }
            if (Array.isArray(body.items)) {
              // A01：先整批校验 table / id，全部通过后才落库，避免缺 table 的项
              // 或前面合法项造成部分写入；不回落到 findTableById。
              // B03：topic 也在这里全量校验（显式字段 + 字符串 + 白名单），
              // 全部通过后交给 dbStore.setTopics 在一个事务里写入（零部分写入）。
              const validated = []
              for (const it of body.items) {
                if (!it || typeof it !== 'object') {
                  return json(res, 400, { ok: false, error: '批量 items 中每项都必须是对象，且必须指定 table（profile / rules / emotion / logs）与 id（正整数）' })
                }
                const id = parseId(it.id)
                const table = requireTableForMutation(it.table)
                if (id === null) {
                  return json(res, 400, { ok: false, error: `批量 items 中 id 非法（${String(it.id)}），需要正整数` })
                }
                const normalized = normalizeEntryTopic(it.topic, Object.hasOwn(it, 'topic'))
                if (normalized.error) {
                  return json(res, 400, { ok: false, error: `批量 items 中第 ${validated.length + 1} 项：${normalized.error}` })
                }
                validated.push({ id, table, topic: normalized.topic })
              }
              const results = dbStore.setTopics(validated)
              const changed = results.filter((r) => r.ok).length
              diag('entry-topic-batch', { total: results.length, changed })
              return json(res, 200, { ok: true, total: results.length, changed, results })
            }

            // 单条：{ id, table, topic } —— A01 必须显式 table
            const id = parseId(body.id)
            if (id === null) return json(res, 400, { ok: false, error: '需要 id（正整数）' })
            const table = requireTableForMutation(body.table)
            const normalized = normalizeEntryTopic(body.topic, Object.hasOwn(body, 'topic'))
            if (normalized.error) return json(res, 400, { ok: false, error: normalized.error })
            const r = dbStore.setTopic(table, id, normalized.topic)
            diag('entry-topic', { id, table, to: r.to })
            json(res, 200, { ok: true, ...r, table })
          } catch (error) {
            // R17-B03：批量预校验中不存在条目（setTopics 抛 code=NOT_FOUND）
            // 统一映射为 404，响应形状与 /entry/update 对齐；批量仍零部分写入。
            if (error?.code === 'NOT_FOUND') {
              return json(res, 404, { ok: false, error: String(error?.message ?? error) })
            }
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        // 停用 / 启用 / 恢复删除。
        // 「升级为全局」不可逆是刻意的，所以必须给一条不删数据的退路。
        kind: 'exact',
        path: '/api/dsh-memory/entry/status',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) return json(res, 400, { ok: false, error: '记忆库不可用' })
            // 方法白名单：改 status 等于停用/恢复一条记忆
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（改状态有副作用）' })
            }
            const body = await readBody(req)
            const id = parseId(body.id)
            const status = String(body.status ?? '')
            if (id === null) return json(res, 400, { ok: false, error: '需要 id（正整数）' })
            if (!['active', 'stale', 'deleted'].includes(status)) {
              return json(res, 400, { ok: false, error: 'status 只能是 active / stale / deleted' })
            }
            // A01：状态变更必须显式表名，禁止按 id 猜表
            const table = requireTableForMutation(body.table)
            // A03：窗口内拒绝（会只改旧库）。
            if (rejectWhileMigrating(res)) return
            const r = dbStore.setStatus(table, id, status)
            diag('entry-status', { id, table, status })
            json(res, 200, { ok: true, ...r, table, entry: dbStore.getById(table, id) })
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-memory/entry/upgrade-global',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) return json(res, 400, { ok: false, error: '记忆库不可用' })
            // 方法白名单：升级为全局规则会影响所有项目的注入
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（升级为全局有副作用）' })
            }
            const body = await readBody(req)
            const id = parseId(body.id)
            if (id === null) return json(res, 400, { ok: false, error: '需要 id（正整数）' })
            // 单向操作：项目 → 全局允许，全局 → 项目不提供
            // A03：窗口内拒绝（会只改旧库）。
            if (rejectWhileMigrating(res)) return
            const r = dbStore.upgradeToGlobal(id)
            diag('entry-upgraded', { id, from: r.from })
            json(res, 200, { ok: true, ...r, table: 'rules', entry: dbStore.getById('rules', id) })
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        // 人称规范检查：扫描所有条目里的「我」「你」等会随视角漂移的词。
        // 只报告，不改数据 —— 用「我」的历史条目很多，一次性改会误伤语义。
        kind: 'exact',
        path: '/api/dsh-memory/persona-check',
        handler: async (_req, res) => {
          try {
            if (!dbStoreExists()) {
              return json(res, 503, {
                ok: false,
                error: dbStoreError ? `记忆库不可用：${dbStoreError}` : '记忆库不可用',
              })
            }
            const issues = dbStore.scanPersona()
            json(res, 200, {
              ok: true,
              count: issues.length,
              issues,
              forbidden: PERSONA_FORBIDDEN,
            })
          } catch (error) {
            json(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        // 客户端擦除器的诊断回执。
        //
        // 为什么需要：擦除器跑在浏览器里，模型看不到控制台 ——
        // 2026-11-13 排查「标记还在不在」时，只能靠用户手动开 DevTools 贴日志，
        // 往返好几轮。让浏览器在它确实跑起来时回打一条，写进服务端日志，
        // 模型就能直接读日志确认，不必再麻烦用户。
        //
        // 只记一条统计（装载了几次、擦了多少处），不含任何用户内容。
        kind: 'exact',
        path: '/api/dsh-memory/client-report',
        handler: async (req, res) => {
          try {
            const url = new URL(req.url, 'http://localhost')
            const stripped = Number(url.searchParams.get('stripped') || 0)
            const state = url.searchParams.get('state') || 'mounted'
            // 2026-11-15：新增 DOM 诊断回传。
            //
            // 为什么需要（用户报「改完功能后全局 skills 滚动条失效」）：
            //   擦除器会往 document.head 注入一条全局 CSS
            //   `[data-dsh-mem-blank] { display:none !important }`，
            //   并给「擦完只剩空白且无子元素」的任意元素打上该属性。
            //   唯一守卫是 `el !== document.body` —— **没有限制在对话区**。
            //   一旦某个滚动容器的子节点被打上，容器 scrollHeight 塌成 0，
            //   滚动条就消失，且 !important 无法被覆盖。
            //
            //   但要修就得知道真实的 DOM 结构（对话区的选择器是什么、
            //   哪些元素被打上了标记），而浏览器端看不到服务端日志。
            //   所以把诊断结果作为 query 参数回传，由 diag 落到日志文件里。
            if (url.searchParams.get('dom') === '1') {
              // 转成对象存进日志：raw 可能很长，但这是排查用的一次性数据
              let dom = null
              try {
                dom = JSON.parse(url.searchParams.get('detail') || '{}')
              } catch {
                dom = { parseError: true }
              }
              diag('client-dom-report', dom)
            }
            diag('client-scrubber', { state, stripped })
            json(res, 200, { ok: true })
          } catch (error) {
            json(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-memory/search',
        handler: async (req, res) => {
          try {
            const url = new URL(req.url, 'http://localhost')
            // 2026-12-27：显式拒绝 topic 参数（含空值 `topic=` 与无值 `topic`）。
            // 为什么要拒而不是忽略：`dbStore.search` 从设计上就没有 topic 过滤，
            // 以前静默忽略会让调用方把分类参数误当检索条件（带不带 topic 返回同样的 hits）。
            // 只查参数是否**存在**、不看取值 —— 空值也一律 400，口径统一；且必须先于 dbStoreExists()（库不可用时带 topic 也要 400）。
            // 结果里的 `topic` 字段只用于展示，不是检索条件。
            if (url.searchParams.has('topic')) {
              return json(res, 400, {
                ok: false,
                error: 'search 不支持 topic 过滤（结果里的 topic 字段仅用于展示）；请去掉 topic 参数',
              })
            }
            if (!dbStoreExists()) {
              return json(res, 503, {
                ok: false,
                error: dbStoreError ? `记忆库不可用：${dbStoreError}` : '记忆库不可用',
              })
            }
            const q = (url.searchParams.get('q') || '').trim()
            if (!q) return json(res, 400, { ok: false, error: '需要 q 参数' })
            // 2026-11-14：**不再猜测当前项目**。
            // 旧实现用 lastSessionCwd 推断默认项目 —— 多会话并发时
            // 「最后活跃的项目」会覆盖，A 项目会查到 B 项目的记忆。
            // 现在：
            //   ?scope=<名> 或 ?project=<名> → 只搜该项目（注入里直接给了真实项目名）
            //   ?all=1                        → 显式跨项目（GUI/调试用）
            //   都不传                         → 400，要求明确范围（宁可报错，不猜错）
            const explicitProject = url.searchParams.get('project') || url.searchParams.get('scope')
            const crossProject = url.searchParams.get('all') === '1'
            if (!crossProject && !explicitProject) {
              return json(res, 400, {
                ok: false,
                error: '需要 scope 参数（项目名），或用 all=1 显式跨项目',
                hint: '注入里已给出本项目的 scope 值，照抄即可',
              })
            }
            const project = crossProject ? null : explicitProject
            const rows = dbStore.search(q, {
              limit: clampInt(url.searchParams.get('limit'), 30, { min: 1, max: 200 }),
              projectName: project || null,
              crossProject,
            })
            // ---- 两段式返回：?summary=1 只给摘要，模型按需再取全文 ----
            //
            // 2026-11-14 加：实测 /search?limit=3 返回 5019 字节，单条正文
            // 519~958 字符 —— 模型只为「判断哪条相关」就要读 5KB。
            // 加 summary 模式后只返回 id + topic + 时间 + 前 80 字，
            // 3 条约 100~150 token；确认相关再用 id 取全文。
            //
            // 默认仍是全文（用户选的：兼容旧调用，别让现有行为突然变）。
            // **不去重**：相似条目全都返回，靠时间戳和摘要让模型自己判断
            // 「同一件事记两遍」（取新的）还是「同一件事的两个阶段」（都要）。
            const wantSummary = url.searchParams.get('summary') === '1'
            // v3（2026-11-14）：优先返回写入时存的**真摘要**（≤35 字）；
            // 老数据或没写摘要的流水才退回「正文截断 80 字」。
            // 真摘要的好处是它不会被截在句子中间、也不会丢掉技术名词 ——
            // 后者由 keywords 专门承担，所以两条都带上。
            const hits = wantSummary
              ? rows.map((r) => {
                  const kw = String(r.keywords ?? '').trim()
                  return {
                    id: r.id,
                    table: r.table,
                    topic: r.topic ?? null,
                    ts: r.ts ?? null,
                    excerpt: r.summary
                      ? String(r.summary).replace(/\s+/g, ' ')
                      : String(r.text ?? '').replace(/\s+/g, ' ').slice(0, 80),
                    ...(kw ? { keywords: kw.split('｜') } : {}),
                  }
                })
              : rows
            json(res, 200, {
              ok: true,
              query: q,
              scopedTo: crossProject ? 'all' : project || 'all',
              summary: wantSummary,
              ...(wantSummary
                ? { hint: '这是摘要。确认相关后再用 id 取全文。相似的多条请按 ts 判断是否同一件事。' }
                : {}),
              hits,
            })
          } catch (error) {
            json(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-memory/root/move',
        handler: async (req, res) => {
          // ⚠️ 2026-11-28：**这两个值必须在 `try` 之前取。**
          //
          // 理由不是风格：失败可能发生在 `setRoot()` **之后**
          //（例如 writePointer 抛错），那时 `store.root` 已经是新根了 ——
          // 在 catch 里现读会得到错误的「源目录」，把用户指向一个半成品。
          // 取一次快照，此后整条路径都用它。
          const sourceRoot = store.root
          let rawTarget = ''
          // 2026-12-24（复核 🔴1）：只有本请求真正认领了 rootMoveInFlight，才在外层 finally 复位。
          // 否则请求 A 关窗后还在 await editor.edit 时，请求 B 因 405/400/409 提前 return 也会把 A 的占位清掉。
          let claimedRootMove = false
          try {
            // ⚠️ 最危险的写路由：误触发会真的搬走整个记忆目录。
            // 空 body 会让 target 变成空串 → 走 expandRoot 的默认值分支，
            // 等于「迁到默认位置」—— 必须显式拒绝非 POST。
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（迁移整个记忆目录）' })
            }
            const body = await readBody(req)
            const target = typeof body.root === 'string' ? body.root : ''
            // ⚠️ 2026-11-16 修：原来的校验是 `!isAbsolute(expandRoot(target))`，
            // 而 expandRoot 内部会 `resolve(value)` —— resolve 把**相对路径**
            // 也变成绝对路径，所以 isAbsolute 对它恒为 true。
            // 结果：任何字符串（"not-absolute"、"随便什么"）都能通过校验，
            // 然后真的执行迁移。实测把 cordis.patch.yml 和指针文件都写坏了。
            //
            // 正确做法：判断**用户传进来的原始值**是否绝对路径。
            // expandRoot 的职责是展开 `~` 这类简写，不是替用户补全相对路径。
            //
            // 注意 `~` 开头是合法的简写（expandRoot 会展开成 homedir），
            // 所以这里单独放行，不能一刀切要求原始值 isAbsolute。
            rawTarget = target.trim()
            // ⚠️ 2026-12-15 修：UNC / 网络共享路径必须在 `looksAbsolute` 之前拒绝。
            // Windows 下 `isAbsolute('\\\\server\\share')` 为 true，若不先拒，
            // 会继续传给 `migrateRoot` 去 mkdir —— 共享可写时会真的把数据迁过去。
            // R16：复用共享的平台感知判据 `isUncPath` —— Windows 下只拒 `\\` / `//`
            // 开头的 UNC（单个 `\server\share` 是当前盘根路径，不拒）；POSIX 下
            // `//server/share` 是合法本地绝对路径形态，放行。
            if (isUncPath(rawTarget)) {
              return json(res, 400, {
                ok: false,
                error: '不支持 UNC / 网络共享路径（\\\\ 或 // 开头）',
              })
            }
            const looksAbsolute = isAbsolute(rawTarget) || rawTarget === '~' ||
              rawTarget.startsWith('~/') || rawTarget.startsWith('~\\')
            if (rawTarget === '' || !looksAbsolute) {
              return json(res, 400, { ok: false, error: '需要绝对路径（或用 ~ 开头的路径）' })
            }
            // C27（硬约束 14 / D04 A）：目标落在任一已登记工作区内部（含相等 / 嵌套）
            // 直接拒绝，不弹确认、不执行迁移。必须放在迁移窗口 / rootMoveInFlight 占位
            // 之前：拒绝不该开窗，也不该让后续请求看到「迁移进行中」的假状态。
            // 这里 await readState 会破坏「检查→beginMigrateWindow 无 await」的原子段，
            // 所以本检查必须排在下面的并发互斥检查之前（互斥检查之后到开窗仍是同步段）。
            try {
              await store.assertRootTargetOutsideWorkspaces(target)
            } catch (error) {
              if (error?.code === 'TARGET_IN_REGISTERED_WORKSPACE') {
                return json(res, 400, { ok: false, code: error.code, error: error.message })
              }
              throw error
            }
            // 2026-12-24 P2-1：并发 /root/move 互斥。
            // 从这里的检查到 beginMigrateWindow() 之间没有任何 await（同步原子段），
            // 两个并发请求不会同时越过检查。否则第二次 begin 会清空第一次的
            // pendingReplay，先完成者还会提前 endMigrateWindow 关窗并覆盖根路径。
            if (migratingWindow === true || rootMoveInFlight === true) {
              return json(res, 409, {
                ok: false,
                code: 'ROOT_MOVE_IN_PROGRESS',
                error: '已有根目录迁移正在进行中，请等它完成后再试',
              })
            }
            rootMoveInFlight = true
            claimedRootMove = true
            // ⚠️ 待办 B（2026-12-03）：**开窗必须在这里，不能只罩 migrateRoot。**
            //
            // 真实窗口是「migrateRoot 定格快照 → rebindDbStore 完成」，
            // 而 rebind 在**本路由**里、migrateRoot 跑完之后才执行。
            // 只罩 migrateRoot 会漏掉「迁移已返回、尚未切库」那一段。
            beginMigrateWindow()
            let migrateResult
            let dbOk = false
            let rebindAttempted = false
            let migrationCommitted = false
            // ★ 关窗必须在 rebind **之后**：replay 只能往新库里写。
            // 失败路径传 false —— 此时 root/dbStore 都没真正切换，
            // 数据本来就在旧库，丢弃重放账是正确的（见 endMigrateWindow 注释）。
            //
            // ⚠️ 用 finally 而不是只在成功分支调：迁移中途抛错时若不关窗，
            // `migratingWindow` 会永远为 true，此后**所有**写都只记账不重放，
            // 而记账账本没人消费 —— 那就是把待办 B 换成了更糟的静默丢写。
            try {
              // A03：整个迁移（prepare + commit）在 migrateRoot 内部的
              // serialize 锁里完成；提交段的钩子在这里装配。
              // 传 retargetLogs：迁移一完成就把日志落点切到新目录。
              migrateResult = await store.migrateRoot(target, retargetLogs, {
                // 提交段同步调用：rebind 新库后立即重放窗口写，中间不能有 await
                //（否则新库自动分配的 id 会与旧库 sourceId 相撞）。
                rebind: (nextRoot) => {
                  rebindAttempted = true
                  // ⚠️ 迁移只搬文件，不搬数据库连接。这里必须重新绑定，
                  // 否则插件继续读写旧库（用户会看到"迁移后记忆空了"）。
                  dbOk = rebindDbStore(nextRoot)
                  return dbOk
                },
                // 切指针前把窗口内已落旧库的写重放进新库（并写 journal）。
                flushWindow: true,
                getDbStore: () => dbStore,
              })
              migrationCommitted = true
            } finally {
              // 提交未完成但试过 rebind：先切回旧库，再关窗丢弃重放账（旧库本来就有那些写）。
              if (!migrationCommitted && rebindAttempted) {
                try {
                  dbOk = rebindDbStore(sourceRoot)
                } catch (rollbackFailure) {
                  dbOk = false
                  diag('root-move-commit-rollback-failed', {
                    message: String(rollbackFailure?.message ?? rollbackFailure),
                  })
                }
              }
              const rep = endMigrateWindow(dbStore, migrationCommitted === true && dbOk === true)
              if (rep.replayed > 0 || rep.failed > 0 || rep.discarded > 0 || rep.skipped > 0) {
                diag('root-migrated-window', rep)
              }
            }
            const result = migrateResult
            diag('root-migrated', {
              to: result.root,
              moved: result.moved,
              logsCopied: result.logsCopied,
              dbRebound: dbOk,
              skipped: result.skippedEntries?.length ?? 0,
            })
            // ⚠️ 被跳过的条目必须单独记一条，且带完整路径 ——
            // 混在上面的计数里等于没说清「哪些没搬过来」。
            // copyTree 不复制 junction / 符号链接（理由见它的注释），
            // 静默跳过会让用户以为「都搬过去了」，回头找文件找不到。
            if ((result.skippedEntries?.length ?? 0) > 0) {
              diag('root-migrate-skipped', { count: result.skippedEntries.length, paths: result.skippedEntries })
            }
            // ★ 2026-12-04：新根目录的权限收窄结果留痕。
            //   只在**没达到预期**时记 —— 迁移后加固丢了必须看得见，
            //   但成功不必刷屏（每次迁移都报一条「已收窄」没有信息量）。
            //   ⚠️ 只记日志，**不影响迁移结果**（权限是加固，不是前提）。
            if (result.permsNote !== null && result.permsNote !== undefined) {
              diag('root-migrate-perms-degraded', result.permsNote)
              logger.warn?.(
                `[dsh-memory] 迁移后的目录权限未能完全收窄（不影响使用）：` +
                  `${result.permsNote.status}${result.permsNote.reason ? '/' + result.permsNote.reason : ''}` +
                  `${result.permsNote.detail?.rollback ? '/rollback=' + result.permsNote.detail.rollback : ''}` +
                  `${result.permsNote.detail?.restored !== undefined ? '/restored=' + result.permsNote.detail.restored : ''}`,
              )
            }
            // R09 复查：迁移后重试/回读成功也要进生产日志。
            if ((result.permsRecovered?.length ?? 0) > 0) {
              diag('root-migrate-perms-recovered', { items: result.permsRecovered })
            }
            const editor = ctx.get?.('configEditor')
            const entry = ctx.fiber?.entry
            // ★ 2026-12-29（R01 / D-R01b）：配置写不进去时**不回滚**。
            // migrateRoot / rebindDbStore 已把数据、内存 root、指针、日志落点切到新根；
            // 若这时切回旧根，窗口内已落新根的写入会对当前运行不可见，
            // 且旧文案诱导用户清理目标副本 —— 用户照做才会真丢数据。
            // 两条失败路径（editor/entry 缺失、editor.edit 抛错）统一返回
            // 200 + ok:true + configWritten:false + needsRestart:true + warning。
            const configFailedResponse = (configMessage) => {
              diag('root-move-config-failed', {
                target: result.root,
                sourceRoot,
                rolledBack: false,
                message: configMessage ?? '',
              })
              return json(res, 200, {
                ok: true,
                configWritten: false,
                needsRestart: true,
                moved: result.moved,
                logsCopied: result.logsCopied,
                root: result.root,
                sourceRoot,
                dbRebound: dbOk,
                // junction / 符号链接不会被复制，这里如实告诉前端
                skippedEntries: result.skippedEntries ?? [],
                warning:
                  `数据与数据库连接已切到新根，当前运行继续使用新根；` +
                  `但配置未写入${configMessage ? `（${configMessage}）` : ''}，` +
                  `重启会回旧根，届时新根数据不可见。` +
                  `请手动改 root：把 cordis.patch.yml 的 root 改成 ${result.root} 后重启。` +
                  `⚠️ 不要删除目标目录，里面有迁移后写入的数据。`,
              })
            }
            if (editor === undefined || entry === undefined) {
              return configFailedResponse('configEditor 或 entry 不可用')
            }
            try {
              await editor.edit(entry, (current) => ({ ...current, root: target }))
            } catch (configError) {
              return configFailedResponse(String(configError?.message ?? configError))
            }
            json(res, 200, {
              ok: true,
              moved: result.moved,
              logsCopied: result.logsCopied,
              root: result.root,
              saved: true,
              dbRebound: dbOk,
              skippedEntries: result.skippedEntries ?? [],
              // 数据库连接已经热切到新位置，功能上立刻可用。
              // 但 state.json 里各项目的 dir 已被改写、store 的路径缓存
              // 也可能有残留，重启一次是最干净的确认方式 —— 所以仍提示。
              needsRestart: true,
              logDir: join(result.root, 'logs'),
              warning: dbOk
                ? '迁移完成。建议重启 DSH 以确保所有缓存都指向新位置。'
                : '文件已迁移，但新位置的数据库打不开（记忆库不可用）。请重启 DSH 或检查目录权限。',
            })
          } catch (error) {
            // ⚠️ 2026-11-28（待办 C）：**失败提示必须回答「我的记忆还在吗」。**
            //
            // 原实现只有一句 `String(error.message)`。用户在「整体迁移」失败后
            // 最怕的就是记忆没了 —— 而事实是**源目录一个字节都没动**
            // （判据写死在 migrateRoot 的 docstring 里：它不删任何东西）。
            // 这句话不给出来，用户就会去翻目录、复制文件、甚至重装。
            //
            // 三条信息缺一不可：
            //   ① 源目录路径（用户要能直接打开确认，不能只说「完好」）
            //   ② 源目录完好（这是结论，不是安慰）
            //   ③ 半成品在哪（否则用户不知道那个「目标目录非空」是哪来的）
            //
            // ⚠️ sourceRoot 取的是**进入 try 之前**的快照：失败可能发生在
            //    `setRoot()` 之后，那时 store.root 已经是新根，现读会指错地方。
            const message = String(error?.message ?? error)
            const partial =
              rawTarget !== '' && rawTarget !== sourceRoot
                ? `\n如果目标位置已有残留文件，那是本次迁移留下的半成品；` +
                  `确认无用了可以删掉后重试。`
                : ''
            json(res, 400, {
              ok: false,
              error:
                `迁移失败：${message}\n\n` +
                `⚠️ 你的记忆没有动：源目录仍完好，可以照常使用。\n` +
                `  源目录：${sourceRoot}` +
                partial,
              // 单独给字段而不是只塞进 error 文本：GUI 想分开显示时用得上，
              // 也不必再解析字符串。
              sourceRoot,
              sourceIntact: true,
            })
          } finally {
            // 无论成功 / 失败 / 中途 return 都释放根迁移占位（关窗在内部 finally 已完成）。
            if (claimedRootMove) rootMoveInFlight = false
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-memory/project/move',
        handler: async (req, res) => {
          try {
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（搬运项目目录）' })
            }
            const body = await readBody(req)
            const project = typeof body.project === 'string' ? body.project.trim() : ''
            const dir = typeof body.dir === 'string' ? body.dir : ''
            if (project === '' || dir.trim() === '') {
              return json(res, 400, { ok: false, error: '需要 project 与 dir' })
            }
            // C25：UNC / 网络共享路径必须在任何文件系统 / state 变更前拒绝（与 /root/move 同口径）。
            if (isUncPath(dir.trim())) {
              return json(res, 400, {
                ok: false,
                code: 'UNC_PATH_UNSUPPORTED',
                error: '不支持 UNC / 网络共享路径（\\\\ 或 // 开头）',
              })
            }
            // C25：project 必须与 state.projects 精确匹配；不 slugify 改写键，
            // 否则长 basename 生成的 hash 键、带空格 / 手改键会被搬错或静默建幽灵条目。
            const state = await store.readState()
            if (!Object.hasOwn(state?.projects ?? {}, project)) {
              return json(res, 400, {
                ok: false,
                code: 'PROJECT_NOT_REGISTERED',
                error: `项目未登记：${project}`,
              })
            }
            const result = await store.moveProject(project, dir.trim())
            // 同 root/move：junction / 符号链接不会被复制，必须留痕
            if ((result.skippedEntries?.length ?? 0) > 0) {
              diag('project-move-skipped', { project: result.key, count: result.skippedEntries.length, paths: result.skippedEntries })
            }
            json(res, 200, { ok: true, ...result })
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        kind: 'exact',
        path: '/api/dsh-memory/scope/rename',
        handler: async (req, res) => {
          try {
            if (!dbStoreExists()) return json(res, 400, { ok: false, error: '记忆库不可用' })
            // ⚠️ 空 body 会让 from/to 都变成空串；改名涉及三表事务，
            // 误触发代价很高 —— 必须显式拒绝非 POST。
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 POST（工作区改名有副作用）' })
            }
            const body = await readBody(req)
            const from = typeof body.from === 'string' ? body.from.trim() : ''
            const to = typeof body.to === 'string' ? body.to.trim() : ''
            if (from === '' || to === '') {
              return json(res, 400, { ok: false, error: '需要 from 与 to' })
            }
            // B06：from/to 都走公共 scope 名校验（与 /log 显式 scope 同一规则）。
            //   否则控制字符 / 超长名字 / 保留值会经改名进入数据库；dryRun 也必须拦，
            //   不能预览一个真点下去必然非法的目标。
            if (!validateScopeName(from) || !validateScopeName(to)) {
              return json(res, 400, {
                ok: false,
                error: 'scope 名不合法：不能超长（>128 字符）、含控制字符或等于保留值 __global__',
              })
            }

            if (body.dryRun === true) {
              // 干跑 = 只采「迁前快照」，不写库。
              //
              // 这里用的 snapshotScope 与 renameScope 内部**是同一个函数**
              // （2026-11-15 用户要求「迁移前整理数据量，迁移后报告是否一致」）——
              // 预览数字与迁移基线必须同源，否则会出现「预览 162、实际动 42」。
              //
              // 为什么给两套数字：同一个 scope 在不同入口读出三个数
              // （dryRun 全部行 / byScope 仅 active 的 rules+logs / archive 完全不进统计）。
              // 只给一个必然被误读。
              const before = dbStore.snapshotScope(from)
              // 目标区域现状 —— 决定这是「改名」还是「合并」
              const targetBefore = dbStore.snapshotScope(to)

              const occupied = {}
              for (const t of dbStore.SCOPE_TABLES) {
                occupied[t] = targetBefore.tables[t].all
              }
              const conflicts = Object.entries(occupied).filter(([, n]) => n > 0)
              const hasTarget = conflicts.length > 0

              return json(res, 200, {
                ok: true,
                dryRun: true,
                from,
                to,
                // 兼容旧字段（GUI 早期按 tables/total 取值）
                tables: Object.fromEntries(dbStore.SCOPE_TABLES.map((t) => [t, before.tables[t].all])),
                total: before.total.all,
                before,
                // 目标已有数据 ≠ 不能做，而是「会合并」。2026-11-15 用户明确：
                // 新建工作区再往里迁记忆是常见路径，必须支持。
                targetBefore,
                conflicts: hasTarget ? Object.fromEntries(conflicts) : null,
                willMerge: hasTarget,
                // 合并后的预计总量（迁移前就能算出来，给用户看「一共会变成多少」）
                expectAfter: {
                  tables: Object.fromEntries(
                    dbStore.SCOPE_TABLES.map((t) => [
                      t,
                      before.tables[t].all + targetBefore.tables[t].all,
                    ]),
                  ),
                  total: before.total.all + targetBefore.total.all,
                },
                // 只要有源数据就能做：目标为空 = 改名，目标非空 = 合并
                canRename: before.total.all > 0,
                // 顺带把「所有有数据的工作区」给 GUI 当下拉选项。
                // 不能让它用 /state 的 byScope —— 那个只数 active 的 rules+logs，
                // 会漏掉「全是停用条目」或「只有 archive」的工作区（2026-11-15 实测）。
                scopes: dbStore.listScopesWithData(),
              })
            }

            // A03：窗口内拒绝改名（只改旧库、切库后会丢）；readBody 之后、真正写库之前（同步段）。
            if (rejectWhileMigrating(res)) return
            const result = dbStore.renameScope(from, to, {
              allowMerge: body.allowMerge === true,
            })
            diag('scope-renamed', {
              from: result.from,
              to: result.to,
              merged: result.merged,
              tables: result.tables,
              total: result.total,
              verified: result.verify?.ok,
            })

            // ---- state.json 同步 ----
            //
            // ## 先搞清楚：源键不一定是 `from`
            //
            // `state.projects` 的键来自 **cwd 的 basename**（目录名），不是 scope 名。
            // 所以「`from` 不在 projects 里」是**正常情况**，不是出错：
            // 用户把 `proj-old` 改名成 `proj-new` 后，键是 `proj-new`（目录名）、
            // 而 scope 也是 `proj-new`，此时从 `proj-old` 找不到任何键。
            //
            // 2026-11-15 实测踩到：proj-new→proj-newx 之后改回来（proj-newx→proj-new），
            // 源键 `proj-newx` 不存在 → 整段逻辑跳过 → `scope` 字段**残留旧值**，
            // 于是库里的 scope 叫 proj-new、state 却还指 proj-newx —— 数据看不见。
            //
            // ## A12（2026-12-27）：按有效 scope 枚举**所有**命中，不按键名优先
            //
            // 旧实现依次试 `projects[from]` → `projects[to]` → 找到第一个 `.scope === from`
            // 就 `break`，cleanup 还按 `other === from` / `o.scope === from|to` 删键。
            // 三个真实故障：
            //   ① 多个目录共用同一 scope 时只改了一个，其余仍指旧 scope；
            //   ② `key === from` 是另一个真实占用者时被优先改写或误删；
            //   ③ 改名到已有 scope（合并）时把目标项目登记删掉。
            // 现在复用 `collectProjectsForScope`（与删除页同口径：缺省 `.scope` 跟随键），
            // 找出所有有效 scope === from 的登记逐个改，其余一律不删（宁可少删，不误删）。
            //
            // ## 键该不该跟着改？答案是「不改」
            //
            // 键是目录名，改了它，下次开会话按目录名算出的 base 就查不到条目
            // → 建一个新的空 scope，数据全在旧名下永远见不到。这是最容易漏的一层。
            // 正确做法：**键保持目录名不动**，只更新 `.scope` 字段。
            //
            // 例外：`.scope` 恰好等于键时（即记忆名回到与目录名一致），
            // 就把字段删掉，让「缺省 = 跟随目录名」这条规则生效，避免留下无意义的冗余。
            let stateSynced = null
            try {
              // ⚠️ 2026-11-17：整段包进 store.serialize()。
              //
              // 这是「读 state → 改 projects → 写 state」。改名期间若别的会话
              // 恰好 registerProject（新项目第一次说话），它写回的 state 会
              // 覆盖掉我们刚改的 .scope —— 表现为「改名成功，但下次会话
              // 又按旧 scope 算，数据看不见」。正是 D13 那个坑的形态。
              //
              // 用 store.serialize 而不是自己造锁：必须是**同一把**队列，
              // 否则两把锁互不排斥，等于没锁。
              await store.serialize(async () => {
                const st = await store.readState()
                const projects = st.projects ?? {}

                // 有效 scope === from 的全部条目（含缺省跟随键、键===to 的反向映射）
                const syncedKeys = []
                for (const key of collectProjectsForScope(projects, from).keys) {
                  const entry = projects[key]
                  if (!entry || typeof entry !== 'object') continue
                  if (key === to) {
                    // 记忆名回到了目录名 → 删掉映射字段，回到「缺省跟随」
                    delete entry.scope
                  } else {
                    entry.scope = to
                  }
                  syncedKeys.push(key)
                }
                if (syncedKeys.length === 0) return

                // 清理（A12）：不删任何项目登记。有效 scope === from 的条目已在上面全部
                // 指向 to；`projects[from]` / `projects[to]` 只要有效 scope 不是 from，
                // 就是独立项目或目标项目的真实占用者，删掉会丢映射。宁可少删，不要误删。
                await store.writeState(st)
                const primary = syncedKeys.find((k) => k !== to) ?? syncedKeys[0]
                stateSynced = {
                  key: primary,
                  scope: primary === to ? null : to,
                  keys: syncedKeys,
                }
              })
            } catch (error) {
              // 2026-12-24 修（P1-2）：库已改名但 state.json 没同步时，绝不能再返回
              // `200 ok:true` —— 旧行为只 logger.warn，GUI 仍显示迁移成功且静默写保证语，
              // 导致库在新 scope、state.json 仍指旧 scope（项目结论看起来「消失」）。
              const msg = String(error?.message ?? error)
              logger.warn?.(`[dsh-memory] scope 改名后同步 state.json 失败：${msg}`)
              diag('scope-rename-state-sync-FAILED', { from, to, message: msg })
              return json(res, 500, {
                ...result,
                // 注意放在 ...result 之后：result 自带 ok:true，不能被它覆盖回成功。
                ok: false,
                partial: true,
                renamed: true,
                error: `数据库已改名为「${to}」，但 state.json 映射同步失败：${msg}`,
                stateSynced: null,
                stateSyncError: msg,
              })
            }

            json(res, 200, { ok: true, ...result, stateSynced })
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        /**
         * 列出「有数据的工作区」—— 工作区改名页的下拉框数据源。
         *
         * 为什么不复用 `/state` 的 `db.byScope`：
         * 那个只统计 `status='active'` 的 rules + logs，也不看 archive。
         * 2026-11-15 实测：工作区 `design` 有 18 行 rules **全部停用**，
         * byScope 里根本没有它 —— 下拉框会漏掉这个有数据的工作区。
         * 这里按 `snapshotScope` 同一口径（三表全部行），
         * 保证「下拉框里有的 = 改名时确实会动的」。
         */
        kind: 'exact',
        path: '/api/dsh-memory/scope/list',
        handler: async (_req, res) => {
          try {
            if (!dbStoreExists()) {
              return json(res, 503, {
                ok: false,
                error: dbStoreError ? `记忆库不可用：${dbStoreError}` : '记忆库不可用',
              })
            }
            json(res, 200, { ok: true, scopes: dbStore.listScopesWithData() })
          } catch (error) {
            json(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
      {
        // 增强功能：读 / 写配置（2026-12-18）。
        // 开关重启后生效：POST 只落盘，不改变当前进程里已注册的 section。
        kind: 'exact',
        path: '/api/dsh-memory/enhancements',
        handler: async (req, res) => {
          try {
            if (req.method === 'GET') {
              const state = readEnhancementsConfig()
              if (state.error && state.corrupt !== true) {
                return json(res, 500, { ok: false, error: state.error })
              }
              return json(res, 200, enhancementPayload(state))
            }
            if (req.method !== 'POST') {
              return json(res, 405, { ok: false, error: '只接受 GET / POST' })
            }
            // 根目录迁移窗口内不要写配置：迁移会先复制旧的 enhancements.json，
            // 此时写旧根会让新根保留旧值（重启后开关丢失）。
            if (migratingWindow) {
              return json(res, 409, {
                ok: false,
                error: '记忆根目录正在迁移，请等迁移完成后再切换增强功能',
              })
            }
            const body = await readBody(req)
            if (body === null || typeof body !== 'object' || Array.isArray(body)) {
              return json(res, 400, { ok: false, error: '请求体必须是 JSON 对象' })
            }
            const has = (key) => Object.prototype.hasOwnProperty.call(body, key)
            const patch = {}
            // batchToolCalls：新字段名；enabled 是旧别名（仅当 batchToolCalls 未给出时生效）。
            if (has('batchToolCalls')) {
              if (typeof body.batchToolCalls !== 'boolean') {
                return json(res, 400, { ok: false, error: 'batchToolCalls 必须是布尔值' })
              }
              patch.batchToolCalls = body.batchToolCalls
            }
            if (has('enabled')) {
              if (typeof body.enabled !== 'boolean') {
                return json(res, 400, {
                  ok: false,
                  error: 'enabled 必须是布尔值（旧别名，等价于 batchToolCalls）',
                })
              }
              if (patch.batchToolCalls === undefined) patch.batchToolCalls = body.enabled
            }
            if (has('disableWaitAgent')) {
              if (typeof body.disableWaitAgent !== 'boolean') {
                return json(res, 400, { ok: false, error: 'disableWaitAgent 必须是布尔值' })
              }
              patch.disableWaitAgent = body.disableWaitAgent
            }
            if (Object.keys(patch).length === 0) {
              return json(res, 400, {
                ok: false,
                error:
                  '没有可写入的开关：需要 batchToolCalls 或 disableWaitAgent（布尔值；enabled 是 batchToolCalls 的旧别名）',
              })
            }
            const next = await writeEnhancementConfig(patch)
            const savedWaitAgent = next.disableWaitAgent === true
            diag('enhancement-saved', {
              enabled: next.batchToolCalls,
              effective: batchToolCallsEffective,
              restartRequired: next.batchToolCalls !== batchToolCallsAtMount,
              disableWaitAgent: savedWaitAgent,
              disableWaitAgentEffective,
              disableWaitAgentRestartRequired: savedWaitAgent !== disableWaitAgentAtMount,
            })
            return json(res, 200, enhancementPayload({
              config: next,
              missing: false,
              corrupt: false,
            }))
          } catch (error) {
            if (error?.code === 'ENHANCEMENT_MIGRATING') {
              return json(res, 409, {
                ok: false,
                error: '记忆根目录正在迁移，请等迁移完成后再切换增强功能',
              })
            }
            // 2026-12-24 P2-3：readBody/interpretRequestBody 抛出的输入错误是客户端 4xx，
            // 不该落进通用 500（原先 handler 里 L10475 的 400 检查成了死分支）。
            if (error?.code === 'BODY_TOO_LARGE') {
              return json(res, 413, { ok: false, error: String(error?.message ?? error) })
            }
            if (error?.code === 'INVALID_BODY_JSON' || error?.code === 'INVALID_BODY_TYPE') {
              return json(res, 400, { ok: false, error: String(error?.message ?? error) })
            }
            json(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      },
    ]

    // ★ 2026-12-12：工作区清理四条路由**始终注册**，默认锁定。
    // 解锁靠页签按钮（10 分钟），不再依赖环境变量；env 仍可作「启动即解锁」。
    routes.push(...scopeDeleteRoutes)

    // B01（R18）：预期清单来自独立常量 EXPECTED_ROUTE_PATHS（不取自 routes 表），
    // 健康自检拿它和 registeredRoutes 精确比对；routes 表少一条/多一条都会红。
    expectedRoutes = [...EXPECTED_ROUTE_PATHS]
    routeTableReady = true

    const disposers = routes.map((route) => {
      try {
        // ★ 2026-12-04：**准入检查包在注册点**，不在 handler 内部。
        //
        // 为什么必须包在这里：这里有 22 条路由，如果每条 handler 自己调一次
        // 校验，漏掉哪一条在 review 时**看不出来** —— 而漏掉的那条就是后门。
        // 包在注册点，结构上不可能漏：`routes.map` 是唯一的注册入口。
        //
        // ⚠️ 顺序：`withSourceCheck` 必须在 `webServer.register` **之前**。
        //    注册之后再包，挂上去的仍是原始 handler（原始对象已被复制）。
        const disposer = webServer.register(withSourceCheck(route))
        registeredRoutes.push(route.path)
        diag('route-registered', { path: route.path })
        return disposer
      } catch (error) {
        const message = String(error?.message ?? error)
        registrationErrors.push(`${route.path}: ${message}`)
        diag('route-FAILED', { path: route.path, message })
        return () => {}
      }
    })
    injected.effect(
      () => () => {
        for (const dispose of disposers) dispose()
      },
      'dsh-memory: routes',
    )
  })

  /**
   * 启动健康自检：确认所有挂载点都注册成功。
   *
   * 为什么需要它（2026-11-11 提出的问题）：
   * DSH 客户端升级可能改变内部 API（事件名、systemPrompt.context 签名、
   * slots 注册方式……）。这类变化**大多不报错** —— 插件照样"加载成功"，
   * 但某个能力悄无声息地失效了。今天已经踩过一次同类的：
   * assistant/message 的文本从 event.data.content 挪到了
   * event.data.message.content，结果标记写入全部失效且无任何日志。
   *
   * 所以这里在加载完成后主动清点：监听挂上了吗？注入注册了吗？
   * 命令和路由呢？缺一个就明确报警，而不是等人发现"记忆怎么不好用了"。
   *
   * 这只做**存在性**检查，不做行为验证 —— 判断"监听器注册了"容易，
   * 判断"签名还是老格式、能被正确调用"要靠实际跑一次。
   * 升级后仍建议真跑一轮（发一条带标记的消息）。
   */
  /**
   * 一行健康状态文本，给 /memory status 用。
   * 桌面版看不到 console，所以状态必须能从这里直接读出来。
   */
  const healthLine = (info) => {
    const h = info?.health
    if (h === undefined || h.checked !== true) return '健康自检：尚未运行'
    if (h.ok) return `健康自检：${h.total} 项全部就位`
    return `健康自检：⚠ ${h.failed.length}/${h.total} 项异常 → ${h.failed.join(', ')}`
  }

  const runHealthCheck = () => {
    try {
      const checks = []

      // 1. 事件监听：这五个缺一不可
      //
      // `agent/pre-step` 是 2026-11-17 新加的：它是**唯一**能拿到 DSH 原生
      // `turn` 编号的入口（`tools/result` 的 exec 上没有 turn）。
      // 缺了它，按轮去重就退回「只能数 streak」，重记会重新变得不可见。
      const expectedEvents = [
        'session/event',
        'tools/result',
        'agent/turn-stopping',
        'agent/created',
        'agent/pre-step',
      ]
      for (const name of expectedEvents) {
        const attached = attachedEvents.has(name)
        // 注册失败原因由 safeOn 记进 registrationErrors（`事件名: 原因`）。
        // 同一事件可能挂多个 handler（如 session/event），只要有一条失败就
        // 不能算全好；把原因放进 detail 让日志/面板能看出坏在哪。
        const regErr = registrationErrors.find((e) => e.startsWith(`${name}: `))
        checks.push({
          name: `event:${name}`,
          ok: attached && regErr === undefined,
          detail: regErr ?? '',
        })
      }

      // 2. 注入层
      checks.push({ name: 'inject:systemPrompt', ok: injectedPrompt === true })

      // 3. 命令与路由
      // 注册失败原因记在 registrationErrors（`command:memory: 原因`）；flag 只在
      // register 成功之后才置位（B01），两者缺一都判失败。
      const commandRegErr = registrationErrors.find((e) => e.startsWith('command:memory: '))
      checks.push({
        name: 'command:memory',
        ok: registeredCommand === true && commandRegErr === undefined,
        detail: commandRegErr ?? '',
      })
      // 预期路由清单是独立常量 EXPECTED_ROUTE_PATHS（R18-B01，不从 routes 表派生），
      // 与注册成功的 registeredRoutes 精确比对：少一条/多一条都判失败。
      const missingRoutes = expectedRoutes.filter((p) => !registeredRoutes.includes(p))
      const unexpectedRoutes = registeredRoutes.filter((p) => !expectedRoutes.includes(p))
      checks.push({
        name: 'routes',
        ok:
          routeTableReady === true &&
          expectedRoutes.length > 0 &&
          missingRoutes.length === 0 &&
          unexpectedRoutes.length === 0 &&
          registeredRoutes.length === expectedRoutes.length,
        detail: registeredRoutes,
      })

      // 4. 记忆存储
      if (dbStoreExists()) {
        // 数据库模式：连库可读即可，比检查目录更有意义
        let ok = false
        let detail = ''
        try {
          const st = dbStore.stats()
          ok = st.total >= 0
          detail = `${st.total} 条 · ${(st.dbSize / 1024).toFixed(0)}KB · schema v${st.schemaVersion}`
        } catch (e) {
          detail = String(e?.message ?? e)
        }
        checks.push({ name: 'db:readable', ok, detail })
      } else {
        // B01：dbStore 未打开（undefined / 打开失败）时也必须 push 一项失败，
        // 不能少一项还报「全部就位」。失败原因来自 initDbStore 的 catch。
        checks.push({
          name: 'db:readable',
          ok: false,
          detail: dbStoreError ?? 'dbStore 未初始化（记忆库不可用）',
        })
      }
      // 5. 记忆根目录可访问（文件回退路径仍然需要）
      checks.push({ name: 'root:readable', ok: syncPathExists(store.root) })

      // 6. ★ 记忆根目录**可写**（2026-12-14，待办 J7）
      //
      // ## 为什么必须单独一项
      //
      // 上一项 `root:readable` 走 `syncPathExists()` = 只有 `statSync`，
      // 它证明的是**路径存在**，不是**现在还能往里写**。
      // 「根被 icacls /deny 改成只读 / 磁盘满 / ACL 被改 / 网络盘掉线」这几种
      // 状态下，文件全都还在、`statSync` 全都成功 —— `root:readable` 一路全绿，
      // **致命状态在面板上完全看不出来**，直到某轮真去写流水才失败。
      //
      // 判据和启动探针 `checkWritableRoot()` 用的是同一个函数
      // （`probeRootWritable()`，模块级）：真写一个探针文件再删。
      // 不共用就会出现「日志说不能写、health 说能写」这种自相矛盾。
      //
      // ⚠️ 这是**真写盘**。本函数现在会被周期调用（heartbeat 每 3 次 = 15 分钟，
      //    见 heartbeat 处注释），频率就是按「写盘不能太勤」定的 ——
      //    不要把它接到每轮/每条消息上。
      // ⚠️ 探针失败**只记 ok:false，不抛**：`probeRootWritable` 内部已全 catch，
      //    这里再包一层只会重复。
      //
      // ★ 2026-12-14：**把探针的 message 留下**（`detail`）。
      //   为什么必须留 —— 这与 C6（log.ps1 的 catch）是**同一个病**：
      //   失败信息是现成的，却只取了 `.ok` 把它丢掉。留在后果是：
      //   面板上只看到 `root:writable` 这一项 FAIL，**看不出是只读、磁盘满、
      //   目录不存在还是路径非法** —— 而这几种的处置方式完全不同
      //   （改 ACL / 清理空间 / 重建目录 / 改配置）。
      //   判据照抄 C6：**这个字段缺了，我会不会看不出自己该做什么？** 会，就得留。
      const writableProbe = probeRootWritable(store.root)
      checks.push({
        name: 'root:writable',
        ok: writableProbe.ok,
        detail: writableProbe.ok ? '' : writableProbe.message,
      })

      // 7. 增强功能（2026-12-24，A3）：装载时开启就必须真的生效。
      //    新增在原有 11 项之后，不改前面各项的名称与顺序。
      //    batchToolCalls 失败原因在 batchToolCallsSectionError；
      //    disableWaitAgent 的失败是进程级 sticky，记在 disableWaitAgentError。
      checks.push({
        name: 'enhancement:batchToolCalls',
        ok: !batchToolCallsAtMount || batchToolCallsEffective,
        detail: batchToolCallsSectionError ?? '',
      })
      checks.push({
        name: 'enhancement:disableWaitAgent',
        ok:
          !disableWaitAgentAtMount ||
          (disableWaitAgentEffective && disableWaitAgentError === null),
        detail:
          disableWaitAgentError ??
          (disableWaitAgentAtMount && !waitAgentScopeReady
            ? 'agents 服务注入未就绪（ctx.inject 回调未执行或 agents 不可用）'
            : ''),
      })

      // 8. 配置根被忽略（R16 复查修复，2026-12-29）：显式 root 非法被安全守卫
      //    丢弃时（B08，rootIgnoredReason 非空，插件已改用自动选址），把这个
      //    原因顶到健康检查里。此前它只在 /state.rootIgnoredReason 躺着，没有任何
      //    消费方（复查记录 §3.1「rootIgnoredReason 仅 /state 暴露无客户端/健康
      //    检查消费」）—— 用户在面板上只看到「记忆在另一个目录」，看不出是
      //    配置被忽略、为什么被忽略。
      //    ⚠️ 条件性健康项：**只在非空时追加**，正常环境既不多项也不改 ok
      //    （既有 13 项的名称与顺序不变，b01 的 total===13 断言不受影响）。
      //    非空时 ok:false —— 「配置被忽略」是真异常，必须进 healthState.failed
      //    才能随 healthLine 出现在 /memory status 与 GUI 面板上；原因全文放
      //    detail（与 root:writable 留 message 同一条判据）。
      //    回归：selfcheck-audit-b01-health-check-completeness.mjs 场景 E / M9。
      if (store?.rootIgnoredReason) {
        checks.push({
          name: 'config:root-ignored',
          ok: false,
          detail: String(store.rootIgnoredReason),
        })
      }

      const failed = checks.filter((c) => !c.ok)

      // ★ 2026-12-14：明细里带上 `detail`（若该检查项提供了）。
      //
      // 只说 `FAIL root:writable` 是不够的 —— 与 C6 同一条判据：
      // **这个字段缺了，看日志的人会不会看不出该做什么？** 会。
      // 「只读 / 磁盘满 / 目录不存在」处置完全不同，而探针本来就把原因放在
      // `message` 里了，只打名字等于把它丢掉。
      // 没有 detail 的项保持原样（不追加空括号，避免把既有格式搞乱 ——
      // `healthState.failed` 等消费方是按名字匹配的）。
      const detailOf = (c) => (c.detail ? `${c.ok ? 'OK' : 'FAIL'} ${c.name}: ${c.detail}` : `${c.ok ? 'OK' : 'FAIL'} ${c.name}`)

      // 把结论落到 healthState，供面板和 /memory status 读取
      healthState.checked = true
      healthState.ok = failed.length === 0
      healthState.total = checks.length
      healthState.failed = failed.map((c) => c.name)
      healthState.registrationErrors = [...registrationErrors]
      healthState.checkedAt = new Date().toISOString()
      healthState.detail = checks.map(detailOf)

      diag('health-check', {
        total: checks.length,
        failed: failed.length,
        detail: checks.map(detailOf),
        ...(registrationErrors.length > 0
          ? { registrationErrors: [...registrationErrors] }
          : {}),
      })

      if (failed.length > 0) {
        const names = failed.map((c) => c.name).join(', ')
        // 同时写一条纯文本结论进日志 —— logger 在桌面版里看不到，
        // 日志文件是唯一保证可查的地方。
        diag('health-check-verdict', `发现 ${failed.length} 项异常：${names}。如果刚升级过 DSH，很可能是内部 API 变了。记忆数据安全（${store.root}），但对应能力可能失效。`)
        logger.warn?.(
          `[dsh-memory] 健康自检发现 ${failed.length} 项异常：${names}\n` +
            `如果刚刚升级过 DSH，很可能是内部 API 变了。` +
            `记忆数据本身安全（在 ${store.root}），但对应能力可能失效。\n` +
            `排查：看 ${join(store.root, 'logs')} 里的 [health-check] 明细。`,
        )
      } else {
        diag('health-check-verdict', `通过：${checks.length} 项全部就位`)
        logger.info?.(`[dsh-memory] 健康自检通过：${checks.length} 项全部就位`)
      }
      return failed.length === 0
    } catch (error) {
      diag('health-check-ERROR', { message: String(error?.message ?? error) })
      return false
    }
  }

  diag('apply-complete', { tools: 'none' })

  // 等所有同步注册跑完再清点（events/commands/routes 都是同步注册的，
  // 放在下一个 tick 是为了让注入层等异步装配也完成）
  //
  // ⚠️ 2026-11-28 修（待办 Y）：裸 `setTimeout(runHealthCheck, 600)` →
  // 卸载/热重载后仍会用**已失效的 ctx** 再盘点一次。
  // 与上面 writableTimer 同一修法（照抄 probeSidebar 的三件套）。
  //
  // ⚠️ 2026-11-28 修（待办 H）：**顺便让自检等布局就绪**。
  //
  // 这是 `layoutReady` 的唯一消费点 —— 它必须是「被读一次」的，
  // 否则就退化成一个只写不读的死变量（我刚删掉 `dbCopied`，不能转身再建一个）。
  // 语义上这样接也是对的：自检要盘 `policy.md` 是否存在、目录是否可写，
  // 这些都由 `ensureLayout` 决定；600ms 是个**猜测**，而 `layoutReady` 是**事实**。
  // 两者取「先到 600ms 且布局已完成」—— 既保留原来的延迟习惯，又不再赌时序。
  const healthTimer = setTimeout(() => {
    // 布局还没好就再让一步（不阻塞，只是把这次清点推后）
    layoutReady.finally(() => runHealthCheck())
  }, 600)
  healthTimer.unref?.()
  ctx.effect(() => () => clearTimeout(healthTimer), 'dsh-memory: health check')

  // ---- 周期心跳（2026-11-16 22:35）----
  //
  // ## 为什么需要它
  //
  // 在此之前，插件**没有任何周期性写入**：`runHealthCheck` 只在 apply 后
  // 跑一次（上面那个 setTimeout）。于是日志文件会有长达数小时的空档 ——
  // 那既是"用户没操作"，也可能是"进程已经死了"，**事后无法区分**。
  // 2026-11-16 实测：日志里最长一段空档 465 分钟，正好是用户歇息那段。
  //
  // 心跳把这件事变可判定：**只要进程活着，日志每 5 分钟必然多一行**。
  // 于是"这段时间它活着吗"不再需要猜。
  //
  // ## 为什么写日志而不是写数据库
  //
  // `memory.db` 的 logs 表是**记忆**（会被 /search 检索、被 GUI 展示、
  // 按 topic 计数后每轮注入）。心跳若写进去，一天 288 条纯噪音会把
  // 记忆索引挤变形。诊断日志本来就是"给人事后看发生了什么"的地方，
  // 空档与心跳都属于它的语义范围。
  //
  // ## 为什么 5 分钟、为什么判死给 15 分钟
  //
  // 用户 2026-11-16 定的：更短能更早发现问题。
  // 5 分钟 × 3 倍容错 = 15 分钟，容忍一次调度延迟或短暂卡顿，
  // 又不会把"刚卡了一下"误判成"死了"。
  //
  // ## 注意 unref
  //
  // `timer.unref()` 让这个定时器**不阻止进程退出**。不调用的话，
  // 插件会让宿主进程无法正常关闭（Node 的事件循环会一直有待办定时器）。
  const HEARTBEAT_MS = 5 * 60 * 1000

  /**
   * 每 N 次心跳重跑一次健康自检（2026-12-14，待办 J7）。
   *
   * ## 为什么必须重跑
   *
   * 此前 `runHealthCheck` **一生只跑一次**（`apply` 末尾那个 600ms 定时器，
   * 全文件仅此一个调用点）。于是：
   *   · `healthState.checkedAt` 永远停在启动那一刻；
   *   · 启动之后才发生的状态变化（根被改成只读、库文件被删、路由被摘）
   *     **永远不会被发现**；
   *   · 每 5 分钟的 `heartbeat` 只是把那次**陈旧结论原样再报一遍**：
   *     `diag('heartbeat', { healthy: healthState.checked ? healthState.ok : null })`
   *     —— 它读的是缓存，不是重新验证。
   *
   * ## 为什么是 3 次 = 15 分钟
   *
   * 自检里有一项是真写盘的写探针（`root:writable` → `probeRootWritable()`）。
   * 写盘频率不能高：网络盘、杀软实时扫描下每次都可能慢到几十上百毫秒。
   * 而它要抓的是「根被改成只读」这种**长期**状态，不是秒级抖动 ——
   * 15 分钟足够发现，又不会让日志和磁盘被探针刷屏。
   *
   * ## 安全性
   *
   * `runHealthCheck` 内部整体包在 try/catch 里、只做只读检查 + 一次探针写删，
   * 是幂等的；重跑不会重复注册任何东西，也不会累积状态
   * （`healthState` 每次都被整体重写）。
   */
  const HEALTHCHECK_EVERY_BEATS = 3
  let beatsSinceHealthCheck = 0

  const heartbeat = () => {
    healthState.lastBeat = Date.now()
    // healthy 用 `healthState.checked && healthState.ok`，不是直接 `healthState.ok`。
    //
    // 为什么：首次心跳是在自检跑完**之前**触发（两个 setTimeout/setInterval
    // 都排在 apply 末尾，600ms 那次才跑自检）。此时 `ok` 还是初始值 false，
    // 直接写会留下 `[heartbeat] {"healthy":false}` 这种**误导性**记录 ——
    // 事后看到会以为"心跳时状态异常"，其实是"还没检查"。
    //   2026-11-16 22:36 实测踩到：重载后第一行就是 healthy:false。
    // healthy 只表达"心跳发生时自检是否通过"，未检查 ≠ 不健康。
    diag('heartbeat', { healthy: healthState.checked ? healthState.ok : null })

    // ★ 2026-12-14（J7）：周期性重跑自检，让上面那句 healthy **不是陈旧缓存**。
    //
    // ⚠️ 计时器纪律：这里**不能**再起一个 setTimeout/setInterval。
    //    重跑就挂在这个已有的 heartbeat 上（它本身已有 unref + ctx.effect 清理），
    //    新造定时器只会多一个要清理的东西 —— 待办 Y 的事故形态正是这个。
    beatsSinceHealthCheck += 1
    if (beatsSinceHealthCheck >= HEALTHCHECK_EVERY_BEATS) {
      beatsSinceHealthCheck = 0
      try {
        runHealthCheck()
      } catch (error) {
        // 理论上 runHealthCheck 自己全 catch 过；这里兜底是因为它在
        // setInterval 回调里，抛出去会变成 uncaughtException 打掉宿主进程。
        diag('health-recheck-FAILED', { message: String(error?.message ?? error) })
      }
    }
  }
  const timer = setInterval(heartbeat, HEARTBEAT_MS)
  timer.unref?.() // 不阻止进程退出（某些宿主环境可能没有 unref）
  heartbeat() // 立刻打一次：否则 apply 后要等满 5 分钟才有第一行

  // 挂在 effect 上，插件卸载/热重载时自动清理 ——
  // 否则每重载一次就多一个定时器，一天能堆出几十个。
  ctx.effect(() => () => clearInterval(timer), 'dsh-memory: heartbeat')

  // ---- 只读能力探针：侧边栏补记能不能做（2026-11-20）----
  //
  // ## 要回答的问题
  //
  // 用户要的是「漏记时在另一个选项卡里补记，还是我自己写，不占用主对话」。
  // 这需要插件能起一个**真正的 agent 会话**（不是裸调模型），因为它必须
  // 自己有手（能调 log.ps1），不能只吐一段文本。
  //
  // ## 为什么先探再写
  //
  // 本会话已经在这上面栽过三次：先推测「这版禁止」，读了源码发现是
  // 「禁止修改、允许克隆重派」；先推测「子代理被关了」，实际是那个配置项
  // 属于 reasoning-distill 自己的规则。**不先拿到现场就动手，等于重犯。**
  //
  // ## 本探针只做三件事，全部只读
  //
  //   ① 服务在不在（agentLoop / sessions / llm / subagents / webServer）
  //   ② 关键方法是不是函数（createAgent / create / listProviders）
  //   ③ `llm.listProviders()` 的**实际返回值** —— 这条最重要：
  //      本机 provider 名是 `workbuddy`（见 dsh-connect-workbuddy 的
  //      `ctx.llm.registerAdapter(["workbuddy"], ...)`），但「服务存在」
  //      不等于「有 adapter」，必须实读。
  //
  // **不建会话、不调模型、不写库。** 建会话那一步等这份结果出来再单独探。
  //
  // 排法：`setTimeout` 延后到自检之后，与心跳同一时机，
  // 避免在 apply 同步阶段去读还没就绪的服务。
  const probeSidebar = setTimeout(() => {
    try {
      const pick = (key) => {
        try {
          const svc = ctx.get(key)
          return svc === undefined || svc === null
            ? { present: false }
            : { present: true, methods: Object.getOwnPropertyNames(Object.getPrototypeOf(svc)).filter((k) => k !== 'constructor').slice(0, 12) }
        } catch (e) {
          return { present: false, error: String(e?.message ?? e) }
        }
      }
      const agentLoop = ctx.get('agentLoop')
      const llm = ctx.get('llm')
      let providers = null
      let providersError = null
      try {
        providers = typeof llm?.listProviders === 'function' ? llm.listProviders() : null
      } catch (e) {
        providersError = String(e?.message ?? e)
      }
      diag('sidebar-probe', {
        agentLoop: pick('agentLoop'),
        sessions: pick('sessions'),
        llm: pick('llm'),
        subagents: pick('subagents'),
        // 判据：这几个为 true 才说明「起会话」这条路物理上存在
        canCreateAgent: typeof agentLoop?.createAgent === 'function',
        canCreateSession: typeof ctx.get('sessions')?.create === 'function',
        canFork: typeof ctx.get('sessions')?.fork === 'function',
        llmProviders: Array.isArray(providers) ? providers.map((p) => p?.id ?? p) : providers,
        llmProvidersError: providersError,
      })
    } catch (e) {
      // 探针自己坏了不能影响插件
      diag('sidebar-probe-error', { message: String(e?.message ?? e) })
    }
  }, 1200)
  probeSidebar.unref?.()
  ctx.effect(() => () => clearTimeout(probeSidebar), 'dsh-memory: sidebar probe')

  // ================================================================
  // 漏记补写（backfill）—— 2026-11-20，prepareCall 版
  // ================================================================
  //
  // ## 它解决什么
  //
  // 漏记是这个插件唯一的失效方式，而且**没有任何症状**：
  // 日志干净、界面正常、health 全绿，只是那段记忆不存在。
  // 所以硬约束 15 定：影响记流水的缺陷按**数据丢失**对待。
  //
  // ## 为什么不用子代理（第一版是子代理，已废弃）
  //
  // 第一版用 `subagents.startActivation({provider:'spawn'})` 起子代理，
  // 让它自己跑 `log.ps1`。实跑过两次（id=1241/1242），能用。
  // 但那段代码 266 行实代码里，**130 行在解决子代理的附带问题**：
  //
  //   · 名额上限（`maxActiveSubagents` 本机 8，满了抛 ACTIVATION_LIMIT_REACHED）
  //   · 防递归（子会话的 turn/end 会再触发补记 → 必须维护 childId 集合）
  //   · 引号转义（拼 `log.ps1 "正文"`，正文里有 `"` 就炸）
  //   · dispose 泄漏（漏调会吃掉名额）
  //
  // 换成 `llm.prepareCall()` 直连模型后，**这四类问题一个都不存在**。
  // 代价是"落库动作由代码执行"而不是子代理自己跑脚本 ——
  // 用户已确认可接受：**内容仍由模型产出，代码只负责把文本 POST 进库**。
  //
  // ⚠️ **2026-11-20 用户定调：这条路封了，不要再回头。**
  //   原话：「如果目前这套生效 我们就不再考虑子代理了 那真不是个好办法」。
  //
  //   判据不是「子代理跑不通」—— 它跑通过 6 次（id=1241…1248）。判据是**成本结构**：
  //     · 一次补记要占 5~11 秒（prepareCall 版实测 1.9 秒）；
  //     · 与用户正常委派**共用同一个 8 格名额池**（`rootPool(parent)` 按 parent 分池），
  //       补记一多就会把用户自己的委派挤掉，抛 ACTIVATION_LIMIT_REACHED；
  //     · 130/266 行代码在解决子代理自带的副作用，维护成本长期挂在账上；
  //     · 引号转义那条尤其脆 —— 正文里出现一个 `"` 就炸，而流水正文是不可控的。
  //
  //   所以判断标准回到用户那句：「**省的不是代码量 是长期的维护成本**」。
  //   补记已经跑通且更便宜，就没有理由再养一条更贵的路。
  //
  //   顺带一条对**别处**也成立的结论（2026-11-20 排查时发现）：
  //   `D:\workspace\another-plugin-main` 的 `src/host-runner.js` 用的是**嵌套
  //   `request: { parent, prompt, ... }` 写法**，而交接单 §2.2 说扁平 spec 才对。
  //   两说必有一错，**但已不重要** —— 本插件不再用子代理，
  //   这条分歧不该再花时间验。留在这里只为让下一个人别重复排查。
  //
  // ## 为什么是 prepareCall 而不是 ctx.llm.stream()
  //
  // `prepareCall` 会：
  //   · 绑定 adapter 注册（HMR 期间不会串到另一个 adapter 的能力）
  //   · 调 `resolveCallConfig` 填入 maxTokens / reasoningEffort 的默认值并校验
  //   · 用同一个 `modelInfo` 贯穿能力查询与分派
  //
  // 而且拿 `agentDefaultModel.currentSelection()` 就能**继承用户当前选的模型**，
  // 不用自己配 provider/model。
  //
  // ## 两条来自源码的硬约束（dsh-llm/lib/index.js）
  //
  //   ① L2360-2362：一次 prepared call **只能 stream 一次**，
  //      否则抛 `INVALID_PREPARED_CALL`。所以每次补记都要重新 prepare。
  //   ② L416 `callConfigEquals` 只比 6 个字段：
  //      provider / model / reasoningEffort / temperature / maxTokens / stop。
  //      **不比较 messages 和 system** —— 所以可以
  //      `stream({ ...handle.config, messages, system })`，
  //      这也是 dsh-memory-tiers 的用法（已在本机源码核对）。
  //
  // ## 判据：怎么知道"本轮写没写"
  //
  // 不看 `record.writes`（那是"动过文件"，不是"写了流水"），
  // 看两处真实写入痕迹：
  //   · `turnLogWrites`：标记通道 / HTTP 通道成功写入后的计数
  //   · `logRouteHits` ：`/api/dsh-memory/log` 被真正命中的次数
  //
  // ## 触发点：`session/event` 的 `turn/end`
  //
  // 不用 `agent/turn-stopping`：
  //   · 那是 serial 事件，抛异常会中断本轮
  //   · 那一刻**本轮还没提交**，`snapshotEvents()` 取不到完整的本轮

  /** 单个补记调用的硬超时。实测一次摘要调用几秒级，30s 足够。 */
  const BACKFILL_TIMEOUT_MS = 30000

  /**
   * POST 落库那一步的超时（2026-11-20 新增）。
   *
   * **它必须独立于 `BACKFILL_TIMEOUT_MS`**：那个只管模型调用，
   * 而实测让补记永久停摆的正是 POST 没超时（详见 `pumpBackfill` 的 finally 注释）。
   * 目标是本机 127.0.0.1 的一条 INSERT，10s 已经极宽松。
   */
  const BACKFILL_POST_TIMEOUT_MS = 10000

  /** 已补过 / 正在补的 key（`${sid}:${turn}`），防重复。 */
  const backfillDone = new Set()

  /**
   * `backfillDone` 的容量上限（2026-11-20 新增）。
   *
   * 原来它只增不减：每轮一个 key，进程常驻几天就是几千条，
   * 而一旦满了就永不清理 —— 虽然内存影响小，但这属于
   * 「有状态的容器没有边界」那类隐患，顺手加上。
   * `Set` 保序，丢第一个就是丢最旧的。
   */
  const BACKFILL_DONE_LIMIT = 500

  /**
   * 补记失败重试的次数上限与间隔（2026-12-14，B1）。
   *
   * 「可重试」原来只释放 key：任务早已 shift 出队，而同一 `${sid}:${turn}` 的
   * turn/end 只来一次，这条任务在进程生命周期内**永久丢失**（硬约束 15 = 该记没记）。
   * 现在可重试失败会重新入队并延迟再泵（见 `scheduleBackfillRetry`）；
   * 最多重试 `BACKFILL_RETRY_MAX` 次，超过就 `backfill-gave-up` 放弃 ——
   * 上限同时保证既不会无限循环、也不会把队列撑到无限增长。
   */
  const BACKFILL_RETRY_MAX = 2
  const BACKFILL_RETRY_DELAY_MS = 60000

  /** 正在跑的数量。并发上限 1 —— 不与用户正常对话抢模型配额。 */
  let backfillBusy = false

  /** 待补队列。上限 20，超了丢最旧并留痕。 */
  const backfillQueue = []
  const BACKFILL_QUEUE_LIMIT = 20

  /**
   * 从**本轮**事件区间里取 user 原话 / assistant 回复（B14）。
   *
   * 旧实现：扫整个会话的 `user/message`，只排除 `runtime-context`，
   * 然后取「全 session 最后一条」—— 于是：
   *   · 本轮没说话或本轮只有合成来源时，会把上一轮用户原话拿去补记；
   *   · `skill-invocation` / `working-directory` / `todo-reminder` / `schedule` /
   *     `goal` / `agent-message` / `webhook` 等合成来源被当成用户说；
   *   · **`user/message` 的 `data` 里没有 `turn` 字段**（恒 undefined），
   *     2026-11-20 在这个上面栽过：拿 `turn` 当判据，user 侧永远被过滤掉，
   *     整轮判成「没有用户文本」。
   *
   * 现在：
   *   · 由 `agent/pre-step` 在本轮 step/start、user/message 落库前记下
   *     `{ turn, fromSeq }`（同一轮多步只记第一次）；`turn/end` 传 `event.seq`
   *     作半开区间上界。只对 `[fromSeq, toSeqExclusive)` 调
   *     `snapshotEvents(fromSeq, toSeqExclusive)`，不再扫整个会话。
   *   · user/message 只认 `source.kind === 'user'`。DSH `MessageSourceMap`
   *     里浏览器/远程用户输入的接口键虽叫 `user-rpc`，其运行时 `kind` 仍是
   *     `'user'`（见本机 @deepseek-ai/dsh-llm 的 MessageSourceMap 声明），
   *     所以判据就是 `kind === 'user'`，不另收字面量 `'user-rpc'`。
   *     其余合成来源（runtime-context / skill-invocation / working-directory /
   *     todo-reminder / schedule / goal / agent-message / webhook …）的 kind
   *     各不相同，全部排除。
   *   · 没有可用快照（没有 pre-step 记录）或本 turn 没有真实 user 时返回空，
   *     调用方按既有契约 `userText.trim() === ''` 跳过补记；绝不回退到
   *     全 session 最后一条 user 消息。
   *   · seq 缺失 / 非整数 / 越界 / 乱序的事件一律不采信（合法区间内按 seq
   *     排序后取最后一条）。
   */
  const collectTurnTexts = (session, turn, endSeq) => {
    try {
      const sid = session?.id === undefined || session?.id === null ? null : String(session.id)
      if (sid === null) return { userText: '', assistantText: '' }
      const snap = turnTextSnapshots.get(sid)
      turnTextSnapshots.delete(sid)
      if (snap === undefined || snap.turn !== turn) {
        return { userText: '', assistantText: '' }
      }
      const fromSeq = snap.fromSeq
      if (!Number.isInteger(fromSeq) || fromSeq < 0) {
        return { userText: '', assistantText: '' }
      }
      const sessionEnd = Number.isInteger(session?.seq) && session.seq >= 0 ? session.seq : null
      const toSeqExclusive = Number.isInteger(endSeq) && endSeq >= 0 ? endSeq : sessionEnd
      if (!Number.isInteger(toSeqExclusive) || toSeqExclusive <= fromSeq) {
        return { userText: '', assistantText: '' }
      }
      if (typeof session?.snapshotEvents !== 'function') {
        return { userText: '', assistantText: '' }
      }
      const users = []
      const assistants = []
      for (const ev of session.snapshotEvents(fromSeq, toSeqExclusive) ?? []) {
        const seq = ev?.seq
        if (!Number.isInteger(seq) || seq < fromSeq || seq >= toSeqExclusive) continue
        const d = ev?.data
        const t = (d?.message?.content ?? d?.content ?? [])
          .filter((b) => b?.type === 'text')
          .map((b) => b.text ?? '')
          .join('\n')
        if (t.trim() === '') continue
        if (ev.type === 'user/message') {
          const kind = d?.source?.kind ?? d?.message?.source?.kind
          if (kind !== 'user') continue
          users.push({ seq, text: t })
        } else if (ev.type === 'assistant/message') {
          if (d?.turn !== turn) continue
          assistants.push({ seq, text: t })
        }
      }
      users.sort((a, b) => a.seq - b.seq)
      assistants.sort((a, b) => a.seq - b.seq)
      return {
        userText: (users.length > 0 ? users[users.length - 1].text : '').slice(0, 3000),
        assistantText: assistants.map((a) => a.text).join('\n').slice(0, 6000),
      }
    } catch {
      return { userText: '', assistantText: '' }
    }
  }

  /**
   * 用一次 prepareCall 拿一段补记正文。
   *
   * @returns {Promise<{ok: boolean, text: string, detail: object}>}
   */
  const generateBackfillText = async (userText, assistantText) => {
    const llm = ctx.get('llm')
    if (typeof llm?.prepareCall !== 'function') {
      return { ok: false, text: '', detail: { reason: 'no prepareCall' } }
    }

    // 继承用户当前选的模型 —— 用户换模型，补记跟着换
    let selection = null
    try {
      const dm = ctx.get('agentDefaultModel')
      if (typeof dm?.currentSelection === 'function') {
        const sel = dm.currentSelection()
        if (sel?.provider && sel?.model) selection = sel
      }
    } catch {
      // 拿不到就走下面的兜底
    }
    if (selection === null) {
      return { ok: false, text: '', detail: { reason: 'no model selection' } }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => {
      try {
        controller.abort()
      } catch {
        // ignore
      }
    }, BACKFILL_TIMEOUT_MS)
    timer.unref?.()

    try {
      const handle = await llm.prepareCall(
        { provider: selection.provider, model: selection.model, maxTokens: 300 },
        controller.signal,
      )

      const systemText =
        '你在补记一条对话流水。只输出一句话，不超过 120 字。' +
        '概括用户提出的具体问题 + 这一轮的结论。' +
        '不要写「本轮完成了…」这类空话，不要加引号、不要加前缀、不要解释。'

      const userText2 =
        `用户说：\n${userText}\n\n我回复：\n${assistantText}\n\n` +
        '用一句话写出这一轮的流水（只输出那一句）。'

      let out = ''
      let failure = null
      // 注意：`callConfigEquals` 只比 6 个字段，messages/system 可以不同
      for await (const chunk of handle.stream({
        ...handle.config,
        messages: [{ role: 'user', content: [{ type: 'text', text: userText2 }] }],
        system: systemText,
        // ★ 标记这次调用是插件发的，不是对话请求。
        //   交接单 §5 那条判据（`options.purpose !== undefined` → 放行）
        //   的出处就在这里：dsh-memory-tiers 用 `purpose: 'memory-tiers'`。
        purpose: 'fatfish-backfill',
        signal: controller.signal,
      })) {
        const t = chunk?.type
        if (t === 'text-delta') out += chunk.text ?? ''
        else if (t === 'error') {
          failure = chunk
          break
        } else if (t === 'finish') {
          if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') failure = chunk
          break
        }
      }

      if (failure !== null) {
        return {
          ok: false,
          text: '',
          detail: { reason: 'stream failure', kind: failure?.reason?.kind ?? null },
        }
      }
      const cleaned = out.trim().replace(/^["'「」]|["'「」]$/g, '').trim()
      if (cleaned === '') return { ok: false, text: '', detail: { reason: 'empty response' } }
      return {
        ok: true,
        text: cleaned.slice(0, 300),
        detail: { provider: selection.provider, model: selection.model },
      }
    } catch (error) {
      return {
        ok: false,
        text: '',
        detail: {
          reason: String(error?.message ?? error).slice(0, 200),
          code: error?.code ?? null,
        },
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 解析本机 HTTP 根地址 —— 补记 POST 的目标。
   *
   * ## 为什么不能只读 `process.env.DSH_WEB_URL`（2026-11-20 实测）
   *
   * 插件跑在 **Host 主进程**里，而 `DSH_WEB_URL` 根本不是进程环境变量：
   * 它由 `dsh-web-app` 注册进 **`shellEnv`**（变量名 `web-runtime`），
   * 在**每次模型 shell 调用时**按 execution 现算并注入子进程。
   * 服务契约原文（`cordis_inspect_query` → host/Service → shellEnv）：
   *   「The namespace is rebuilt for every model shell call: ambient `DSH_*`
   *    values are discarded by the executor, then the registry's current
   *    snapshot is injected.」
   *
   * 于是同一条机器上出现分叉：
   *   · `log.ps1`（子进程）里读得到 —— 每轮都在用，从没出过问题；
   *   · 插件进程里读不到 —— 恒 `undefined`。
   *
   * 实测证据：prepareCall 版连跑 2 次，全部挂在 POST 阶段 ——
   *   12:35:35 与 12:36:14 两条 `backfill-failed {"reason":"no DSH_WEB_URL"}`，
   * 而**同一时刻**在 pwsh 里 `$env:DSH_WEB_URL` 是有值的。
   * 也就是说：`generateBackfillText()` 那一步成功了（没报 `backfill-gen-failed`），
   * 坏的只有「拿到根地址」这一件事。
   *
   * ## 回退顺序（与 DSH 自己算 `DSH_WEB_URL` 的口径同源）
   *
   *   ① `webApp.getAdvertisedUrl()` —— **和 `DSH_WEB_URL` 是同一个函数**。
   *      asar 源码 `dsh-web-app/lib/index.js`：
   *        const appRootUrl = () => publicUrl ?? ctx.webServer.getOrigin()
   *        ctx.provide("webApp", { getAdvertisedUrl: appRootUrl })
   *        shellEnv.register({ variables: { DSH_WEB_URL: … },
   *                            resolve: () => ({ DSH_WEB_URL: appRootUrl() }) })
   *      走它 = 拿到 shell 里那个值的**权威来源**，不是猜端口。
   *      （`cordis_inspect_query` 对 `webApp` 的说明也写着
   *        「The URL this GUI advertises, also used for `DSH_WEB_URL`」。）
   *   ② `webServer.getOrigin()` —— 监听器自己的 origin（`http://127.0.0.1:<port>`）。
   *      没有 web-app 层时仍能拿到；**listen 之前会抛**，那是「还没监听」，不是「拿不到」。
   *   ③ `process.env.DSH_WEB_URL` —— 兜底。当前进程里没有，留着不占成本。
   *
   * 三个都拿不到才失败，且**必须把三个都试过这件事报出去**。
   * 旧代码只留一句 `no DSH_WEB_URL`，下一个会话得从零查起 —— 本条就是那个代价。
   *
   * ## 为什么带两个默认参数（2026-11-20）
   *
   * `getService` / `env` 只是为了**让回归能注入假的服务表**。
   * 默认值就是原来的 `ctx.get` 与 `process.env`，**生产行为一个字没变**。
   *
   * 不加参数时的老路：逻辑内联在 `apply` 闭包里、直接摸 `ctx` ——
   * 于是测试只能「读源码比对字符串」，而那种断言在真正该失败时不会红
   * （本项目记过：「断言在，被测的差异不在」）。
   * 抽出两个入口之后，`selfcheck-backfill-*.mjs` 就能执行**同一份源码里的函数体**，
   * 喂三层各自的假服务，逐层验证回退顺序。
   */
  const resolveLocalBaseUrl = (getService = (key) => ctx.get(key), env = process.env) => {
    const tried = []
    try {
      const webApp = getService('webApp')
      if (typeof webApp?.getAdvertisedUrl === 'function') {
        const v = webApp.getAdvertisedUrl()
        if (typeof v === 'string' && v !== '') {
          return { ok: true, base: v.replace(/\/+$/, ''), from: 'webApp', tried }
        }
        tried.push('webApp:empty')
      } else {
        tried.push('webApp:missing')
      }
    } catch (error) {
      tried.push(`webApp:${String(error?.message ?? error).slice(0, 80)}`)
    }

    try {
      const webServer = getService('webServer')
      if (typeof webServer?.getOrigin === 'function') {
        const v = webServer.getOrigin()
        if (typeof v === 'string' && v !== '') {
          return { ok: true, base: v.replace(/\/+$/, ''), from: 'webServer', tried }
        }
        tried.push('webServer:empty')
      } else {
        tried.push('webServer:missing')
      }
    } catch (error) {
      tried.push(`webServer:${String(error?.message ?? error).slice(0, 80)}`)
    }

    const envUrl = env.DSH_WEB_URL
    if (typeof envUrl === 'string' && envUrl !== '') {
      return { ok: true, base: envUrl.replace(/\/+$/, ''), from: 'env', tried }
    }
    tried.push('env:missing')
    return { ok: false, base: '', from: null, tried }
  }

  /**
   * 执行一条补记：拿文本 → POST 进库。
   *
   * 复用现有的 `/api/dsh-memory/log` 路由，而不是直接 `appendLog` ——
   * 那条路由已经有 topic 白名单、cwd 校验、`wroteLog` 置位，
   * 绕过它就等于再造一条语义可能分叉的写库路径。
   */
  const runBackfillTask = async (task) => {
    const startedAt = Date.now()
    // ★ R04④：state 不可读时 turn/end 入队的是 scopePending 任务，执行这一刻再解析 scope。
    // 仍不可读 → retryable:true 走 scheduleBackfillRetry（上限 BACKFILL_RETRY_MAX=2、延迟 60s）；
    // state 可读但未登记/非法 → 永久跳过（不造假 scope，A05 原口径不变）。
    if (task?.scopePending === true) {
      let state = null
      try {
        state = readStateSync(store)
      } catch (error) {
        diag('backfill-state-FAILED', { message: String(error?.message ?? error) })
        return {
          ok: false,
          retryable: true,
          detail: { reason: 'state-unreadable', key: task?.key },
        }
      }
      const resolved = store.resolveProjectKey(task?.cwd, state)
      const registered = resolved?.key !== undefined && state?.projects?.[resolved.key] !== undefined
      const scope = registered ? resolved.scope : null
      if (!registered || !validateLogScopeName(scope)) {
        diag('backfill-skip-no-scope', {
          key: task?.key,
          turn: task?.turn,
          sid: typeof task?.sessionId === 'string' ? task.sessionId.slice(0, 12) : null,
          cwd: task?.cwd ?? null,
          reason: !registered ? 'unregistered-cwd' : 'invalid-scope',
        })
        return {
          ok: false,
          retryable: false,
          detail: { reason: 'no scope', key: task?.key },
        }
      }
      task = { ...task, scope, scopePending: false }
    }
    // ★ A05：没有合法 scope 的任务不 POST —— /log 已不再回落到 process.cwd()，
    // 这里提前拦住并留痕，避免把整轮补记静默丢弃（硬约束 15）。
    if (!validateLogScopeName(task?.scope)) {
      diag('backfill-skip-no-scope', {
        key: task?.key,
        turn: task?.turn,
        sid: typeof task?.sessionId === 'string' ? task.sessionId.slice(0, 12) : null,
        cwd: task?.cwd ?? null,
      })
      return {
        ok: false,
        retryable: false,
        detail: { reason: 'no scope', key: task?.key },
      }
    }
    const generated = await generateBackfillText(task.userText, task.assistantText)
    if (!generated.ok) {
      diag('backfill-gen-failed', { key: task.key, ...generated.detail })
      // ★ 2026-11-20：模型那一步的失败要分「临时」与「永久」。
      //
      //   · 超时 / 流中断 / provider 抖 → **可重试**（隔一轮再来多半就好）
      //     （2026-12-14 B1：这句从今天起是真的 —— 可重试失败会重新入队、
      //       延迟 60s 再泵、最多 2 次；修复前只释放 key，任务永久丢失）
      //   · 空回复 / 没有可用模型 / 根本没有 prepareCall → **不可重试**
      //     （重试一万次结果一样，且会在日志里刷屏）
      //
      // 原来一律 `retryable: false`，于是「模型超时一次」= 这一轮永久丢。
      const why = String(generated.detail?.reason ?? '')
      const transient =
        why === 'stream failure' || /timeout|aborted|ECONN|socket|network/i.test(why)
      return { ok: false, retryable: transient, detail: generated.detail }
    }

    try {
      const resolved = resolveLocalBaseUrl()
      if (!resolved.ok) {
        // 把「三个都试过了」写进日志：下一次看到这条，就知道该去查哪一层
        diag('backfill-base-url-failed', { key: task.key, tried: resolved.tried })
        return {
          ok: false,
          retryable: false,
          detail: { reason: 'no base url', tried: resolved.tried },
        }
      }
      const base = resolved.base
      diag('backfill-base-url', { key: task.key, from: resolved.from, base })
      // ★ 2026-11-20：**必须带 signal**。
      //
      // 原来这一行没有超时。服务端半开连接 / 路由挂住时 `fetch` 永不返回，
      // 于是 `pumpBackfill` 的 `finally { backfillBusy = false }` 永不执行，
      // **整个补记永久停摆** —— 后续每轮只有 `backfill-enqueued`，
      // 既无 `backfill-done` 也无 `backfill-failed`，静默。
      //
      // `AbortSignal.timeout` 是 Node 18+ 内置，零依赖（硬约束：不加包）。
      // 超时抛的是 `TimeoutError`，落到下面的 catch，
      // 走 `retryable: true` 分支（服务端只是慢，内容没坏）。
      const res = await fetch(`${base}/api/dsh-memory/log`, {
        method: 'POST',
        // ★ D07 / C26：内部补记凭据走请求头，不再靠请求体 `backfill: true` 自证。
        //   这个 nonce 只在本进程闭包内，不写盘/不进响应/不进诊断。
        headers: {
          'Content-Type': 'application/json',
          [BACKFILL_AUTH_HEADER]: BACKFILL_NONCE,
        },
        signal: AbortSignal.timeout(BACKFILL_POST_TIMEOUT_MS),
        body: JSON.stringify({
          text: generated.text,
          cwd: task.cwd,
          // ★ 2026-11-20：**显式传 scope，不依赖 cwd 反推**。
          //
          // ## 原来的 bug（已实测复现）
          //
          // `task.scope` 在 `turn/end` 那边算得好好的（`resolveProjectKey(cwd)`），
          // 却**从没被这里读过** —— 只传了 `cwd`。
          // 而 `/log` 那侧是：
          //
          //     const cwd = typeof body.cwd === 'string' ? body.cwd : process.cwd()
          //
          // `session?.header?.cwd` 为 null 时（子会话、或 header 还没落），
          // `process.cwd()` 是 **DSH 主进程的工作目录**。
          // 实测：传 `{"cwd":null}` 进去，服务端返回
          //     scope = "desktop"   scopeFrom = "cwd"
          // 于是**一条本该属于某项目的流水，静默写进了 desktop**。
          //
          // 这类错最坏的地方是它**不报错**：写入成功、id 都有、日志全绿，
          // 只是它在另一个工作区的记忆里 —— 查的时候永远找不到。
          //
          // 判据：`/log` 支持显式 `scope`（L`let scope = typeof body.scope`），
          // 有它就优先用它，不再走 cwd 分支。
          scope: typeof task.scope === 'string' && task.scope !== '' ? task.scope : undefined,
          sessionId: task.sessionId,
          topic: task.topic,
          // ⚠️ 不要在这里写 `backfill: true` —— 请求体可被伪造，D07 起不再采信；
          //    补记身份只由上面的请求头证明（见 `/log` 里 `fromBackfill` 那段）。
        }),
      })
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        let parsedBody = null
        try { parsedBody = JSON.parse(body) } catch { /* 非 JSON 响应体不影响状态码判据 */ }
        const bodyRetryable = parsedBody?.retryable === true
        // ★ A04：**5xx / 429 / 服务端明确 retryable:true 的 4xx 可重试**。
        //
        // 4xx 且未标 retryable 才是「请求本身错了」（topic 不在白名单、正文空、cwd 不是目录），
        // 重试一百次结果一样 —— 那种必须放弃，否则会无限重试同一条坏数据。
        // 5xx / 429 / 显式 retryable 是「服务端这会儿不行」，隔一轮再来多半就好。
        const retryable = bodyRetryable === true || res.status >= 500 || res.status === 429
        diag('backfill-post-failed', {
          key: task.key, status: res.status, body: body.slice(0, 200), retryable,
        })
        return { ok: false, retryable, detail: { status: res.status, retryable } }
      }
      const json = await res.json().catch(() => ({}))
      return {
        ok: json?.ok === true,
        // ★ A04：200 但 `ok !== true` 时，服务端若显式标了 retryable:true 仍可重试；
        //   否则视为永久失败（防止把确定性错误无限重试）。
        retryable: json?.ok !== true && json?.retryable === true,
        detail: {
          id: json?.id ?? null,
          turn: json?.turn ?? null,
          durationMs: Date.now() - startedAt,
          text: generated.text.slice(0, 120),
        },
      }
    } catch (error) {
      // ★ 2026-11-20：**异常一律可重试**（原来说是 false，见 `releaseBackfillKey`）。
      //
      // 这里兜住的是：POST 超时（TimeoutError）、连接被拒、
      // 服务端刚好在重启、DNS/端口抖动 —— 全是「隔一会儿再来就好」。
      // 把它们判成不可重试，等于把「网络抖一下」升级成「这一轮永久丢」。
      const name = error?.name ?? ''
      return {
        ok: false,
        retryable: true,
        detail: {
          reason: String(error?.message ?? error).slice(0, 200),
          errorName: name === '' ? null : name,
        },
      }
    }
  }

  /**
   * 把一条 key 从「已处理」集合里放出来，允许重试。
   *
   * ## 为什么需要它（2026-11-20）
   *
   * `backfillDone` 原来只有 `add` / `has`，**没有 delete** ——
   * 而所有失败分支都写死 `retryable: false`，于是：
   * **一条补记失败一次，那一轮就永久放弃**（进程活着期间再也不试）。
   *
   * 现实里最常失败的是「模型调用超时 / 网络抖一下 / 服务端刚重启路由还没注册」，
   * 这些恰恰是重试一次就能好的。永久放弃等于把它们全当成数据丢失。
   *
   * 2026-12-14 B1：释放之后紧接着会有 `scheduleBackfillRetry` 重新入队 ——
   * 调用顺序必须是「先释放、后重入队」，反了会被 `enqueueBackfill`
   * 的幂等检查（`backfillDone.has`）拦住，重试就永远不会发生。
   *
   * ⚠️ 定义必须放在 `pumpBackfill` **之前**：它在 pump 的 catch 里被调用。
   *    `const` 的 TDZ 是运行时才抛，`node --check` 查不出来（2026-11-18 实踩）。
   */
  const releaseBackfillKey = (key) => {
    backfillDone.delete(key)
  }

  /**
   * 给 `backfillDone` 加容量上限。
   *
   * 它原来随轮次无限增长（每轮一个 key，进程常驻好几天）。
   * 现在超过 `BACKFILL_DONE_LIMIT` 就丢最旧的 —— `Set` 保序，第一个元素就是最旧的。
   */
  const trimBackfillDone = () => {
    while (backfillDone.size > BACKFILL_DONE_LIMIT) {
      const oldest = backfillDone.values().next().value
      backfillDone.delete(oldest)
    }
  }

  /**
   * 把一条可重试的失败任务重新入队并延迟再泵（2026-12-14，B1）。
   *
   * ## 为什么需要它
   *
   * `pumpBackfill` 是先 `shift` 出队再跑的：跑到失败这一刻，任务**早就不在队列里**，
   * 「可重试」只做了 `releaseBackfillKey`（允许重来），却没有任何东西会再来 ——
   * 同一 `${sid}:${turn}` 的 turn/end 只来一次，这条任务在进程生命周期内永久丢失。
   * 注释里承诺的「隔一轮再来多半就好」在 B1 之前从来没有兑现过。
   *
   * ## 规则（用户已确认的方案）
   *
   *   · 调用方必须先 `releaseBackfillKey`、再调这里（顺序反了会被幂等检查拦住）；
   *   · 最多重试 `BACKFILL_RETRY_MAX` 次：attempts 达到上限 → `backfill-gave-up`，
   *     既不无限循环，也不让队列无限增长；
   *   · 重入队的任务带 `notBefore`，未到点前 `pumpBackfill` 不碰它 ——
   *     否则 pump 末尾那个队尾 kick（`setTimeout(pumpBackfill, 0)`）会在重入队后
   *     几毫秒内把它再泵出来，`BACKFILL_RETRY_DELAY_MS` 的「延迟再泵」完全落空；
   *   · 真正的再泵由这里安排的延迟 kick 负责，`.unref?.()` 不阻塞进程退出。
   *
   * ⚠️ 它引用的 `pumpBackfill` / `enqueueBackfill` 都定义在它**之后** ——
   *    `const` 的 TDZ 只在「定义执行前真的被调用」时才抛，而它只在 pump
   *    运行中被调用，那时全部定义早已就位（与 `releaseBackfillKey` 同一判据）。
   *
   * @param {{key: string, attempts?: number}} task 失败的那条任务（attempts 尚未加一）
   */
  const scheduleBackfillRetry = (task) => {
    if ((task.attempts ?? 0) < BACKFILL_RETRY_MAX) {
      const attempts = (task.attempts ?? 0) + 1
      enqueueBackfill({ ...task, attempts, notBefore: Date.now() + BACKFILL_RETRY_DELAY_MS })
      diag('backfill-retry', { key: task.key, attempts, delay: BACKFILL_RETRY_DELAY_MS })
      const kick = setTimeout(pumpBackfill, BACKFILL_RETRY_DELAY_MS)
      kick.unref?.()
    } else {
      diag('backfill-gave-up', { key: task.key, attempts: task.attempts ?? 0 })
    }
  }

  /** 串行泵：同一时刻只跑一条，避免和用户正常对话抢模型配额。 */
  const pumpBackfill = async () => {
    if (backfillBusy) return
    if (backfillQueue.length === 0) return
    // ★ 2026-12-14（B1）：队头若是还没到点的重试任务，这次泵空手而回。
    //
    //   重试任务重新入队后，队尾 kick（下面那个 `setTimeout(pumpBackfill, 0)`）
    //   和 turn/end 的 kick 都会在几毫秒内把它再泵出来 —— 那等于把
    //   `BACKFILL_RETRY_DELAY_MS` 的「延迟再泵」整个绕过，三次尝试挤在一起，
    //   provider 的抖动多半还没恢复。真正的再泵由 `scheduleBackfillRetry`
    //   安排的延迟 kick 负责，到点之后这里自然放行。
    const head = backfillQueue[0]
    if (typeof head?.notBefore === 'number' && head.notBefore > Date.now()) return
    backfillBusy = true
    const task = backfillQueue.shift()
    try {
      const outcome = await runBackfillTask(task)
      if (outcome.ok) diag('backfill-done', { key: task.key, ...outcome.detail })
      else diag('backfill-failed', { key: task.key, ...outcome.detail })
      // ③ 失败可重试：先放 key，再重新入队（2026-12-14 B1，见 `scheduleBackfillRetry`）
      if (!outcome.ok && outcome.retryable === true) {
        releaseBackfillKey(task.key)
        scheduleBackfillRetry(task)
      }
    } catch (error) {
      diag('backfill-threw', {
        key: task.key,
        message: String(error?.message ?? error).slice(0, 200),
      })
      // 抛出来的（含 pump 自身的守卫超时）也允许重试 —— 2026-12-14 B1 起是真的重试
      releaseBackfillKey(task.key)
      scheduleBackfillRetry(task)
    } finally {
      // ★ 2026-11-20：`backfillBusy` 必须无条件放开。
      //
      // 它原来也在 finally 里，但 `await runBackfillTask(task)` 里有两处
      // **没有超时**的阻塞点，实测能让整个补记永久停摆：
      //
      //   · `fetch(...)` 没传 `signal`（本文件 L`backfill-post` 那段），
      //     服务端半开连接 / 路由挂住就永不返回；
      //   · `handle.stream()` 只被 `BACKFILL_TIMEOUT_MS` 的 abort 包着，
      //     但 abort 只对**支持 signal 的 adapter** 有效。
      //
      // 复现（用一个永不 resolve 的 fetch 跑这段形状）：
      //     3 秒后：backfillBusy = true   queue = 24
      //     再调 pump：backfillBusy 仍是 true（已死锁）
      //
      // 表现是**静默的**：后续每轮只有 `backfill-enqueued`，
      // 既没有 `backfill-done` 也没有 `backfill-failed`。
      backfillBusy = false
    }
    if (backfillQueue.length > 0) {
      const next = setTimeout(pumpBackfill, 0)
      next.unref?.()
    }
  }

  /** 入队一条。幂等。 */
  const enqueueBackfill = (task) => {
    if (backfillDone.has(task.key)) return false
    if (backfillQueue.some((t) => t.key === task.key)) return false
    backfillDone.add(task.key)
    trimBackfillDone()
    backfillQueue.push(task)
    while (backfillQueue.length > BACKFILL_QUEUE_LIMIT) {
      const dropped = backfillQueue.shift()
      // 被挤掉的也该允许重来 —— 否则队列一满，最旧那条永久放弃。
      releaseBackfillKey(dropped.key)
      diag('backfill-dropped', { key: dropped.key, queueLength: backfillQueue.length })
    }
    return true
  }

  // ---- 接线：turn/end 触发 ----
  safeOn('session/event', async (session, event) => {
    try {
      if (event?.type !== 'turn/end') return

      const sid = session?.id === undefined ? null : String(session.id)
      const rawTurn = event?.data?.turn
      const turnIsInt = Number.isInteger(rawTurn)

      // ★ **每一次 turn/end 都必须留痕**，哪怕后面要跳过。
      //
      // 2026-11-20 用户实测：最近 14 轮写了 5 轮、漏了 9 轮（64%），
      // 而 `backfill-check` 只出现 4 次 —— 大部分漏记轮次**根本没走到检查这步**。
      // 三个 `return` 以前全都不留日志，「事件被挡掉」和「事件没来」长得一模一样。
      // 所以这一行必须打在**所有判断之前**。
      diag('turn-end-raw', {
        sid: sid === null ? null : sid.slice(0, 12),
        turn: rawTurn === undefined ? null : String(rawTurn),
        turnType: typeof rawTurn,
        turnIsInt,
        seq: event?.seq ?? null,
      })

      if (sid === null) return

      // C6（2026-12-14）：闸门读点都是「与当前 turn ===」比较、跨轮必不命中 —— turn/end 清掉本会话键，下轮 set 重建；置于 turnIsInt 之前，非整数 turn 收尾也清。
      fatfishSteerGuard.delete(`${FATFISH_STEER_GUARD_KEY}:${sid}`)
      if (!turnIsInt) {
        diag('turn-end-skip-noint-turn', {
          sid: sid.slice(0, 12),
          raw: rawTurn === undefined ? null : String(rawTurn),
          turnType: typeof rawTurn,
        })
        // B17：非整数 turn 也是一次 turn/end 的收尾 —— 清掉本轮状态，
        // 否则取消/异常轮次的记录会留到下一轮。
        cleanupSessionTurnState(sid, { keepFailStreak: true })
        return
      }
      const turn = rawTurn

      // 本轮写没写 —— 只认 recordTurnLogWrite 落下的写入凭据。
      // routeHits 仍读取/写 diag/清理，仅用于可观测，不作「写了」的依据：
      // 「调过 /log 但失败」不能算写入成功（A06）。
      const settled = turnLogWrites.get(sid)
      const wroteCount =
        settled !== undefined && settled.turn === turn ? Number(settled.writes) || 0 : 0
      const routeHits = logRouteHits.get(sid) ?? 0

      diag('backfill-check', { turn, wroteCount, routeHits, sid: sid.slice(0, 12) })

      // ★ 2026-11-20：`logRouteHits` 的清理**移到这里**（原来在 `turn-stopping`）。
      //
      // 顺序必须是「先读、后清」，而 `turn/end` 是能读到本轮计数的最晚时点 ——
      // `turn-stopping` 早于它，在那边删就等于让这里永远读 0（实测 17/17）。
      //
      // 清理放在**所有 return 之前**（所以放在这里、不放各分支里）：
      // 否则「本轮写了」那条 return 会把计数留给下一轮，
      // 下一轮就会被误判成「写过」→ 真实漏记不入队。
      logRouteHits.delete(sid)

      if (wroteCount > 0) {
        // B17：写过的轮次以前在这里直接 return，currentTurn / turnLogWrites /
        // turnActivity / turnStartedAt / turnTextSnapshots 全留在 Map 里。
        // 现在所有早退分支都要清（writeFailStreak 跨轮累计，保留）。
        cleanupSessionTurnState(sid, { keepFailStreak: true })
        return
      }

      // 没有 user 文本的轮次不补（纯工具步 / 空的）
      // B14：event.seq 是本轮 turn/end 的 seq，作半开区间上界（不含 turn/end 自身）
      const { userText, assistantText } = collectTurnTexts(session, turn, event?.seq)

      // B17：本轮结束判定需要的东西（wroteCount / routeHits / turn 文本快照）
      // 都已读完 → 清掉本会话的本轮 Map 键；后续分支都不再读它们。
      // writeFailStreak 是跨轮计数，turn/end 必须保留（见 cleanupSessionTurnState）。
      cleanupSessionTurnState(sid, { keepFailStreak: true })

      if (userText.trim() === '') {
        diag('backfill-skip', { turn, reason: 'no user text' })
        return
      }

      // ★ R04④：state 不可读时不要把本轮按 backfill-skip-no-scope 永久丢弃 ——
      // 入队并标 scopePending:true + cwd，由 runBackfillTask 执行时再解析 scope。
      // state 可读但未登记仍按永久跳过（不造假 scope，A05 原口径不变）。
      let state = null
      let stateUnreadable = false
      try {
        state = readStateSync(store)
      } catch (error) {
        stateUnreadable = true
        diag('backfill-state-FAILED', { message: String(error?.message ?? error) })
      }
      const cwd = session?.header?.cwd ?? null
      let scope = null
      let scopePending = false
      let skipReason = null
      if (stateUnreadable) {
        scopePending = true
      } else {
        const resolved = store.resolveProjectKey(cwd, state)
        const registered = resolved?.key !== undefined && state?.projects?.[resolved.key] !== undefined
        scope = registered ? resolved.scope : null
        if (!registered) skipReason = 'unregistered-cwd'
        else if (!validateLogScopeName(scope)) skipReason = 'invalid-scope'
      }
      if (skipReason !== null) {
        diag('backfill-skip-no-scope', {
          key: `${sid}:${turn}`,
          turn,
          sid: sid.slice(0, 12),
          cwd,
          reason: skipReason,
        })
        return
      }
      const task = {
        key: `${sid}:${turn}`,
        sessionId: sid,
        turn,
        scope,
        scopePending,
        cwd,
        topic: '开发日志',
        userText,
        assistantText,
        enqueuedAt: Date.now(),
      }
      const added = enqueueBackfill(task)
      diag('backfill-enqueued', {
        key: task.key,
        added,
        queueLength: backfillQueue.length,
        busy: backfillBusy,
      })
      if (added) {
        const kick = setTimeout(pumpBackfill, 0)
        kick.unref?.()
      }
    } catch (error) {
      // 补记坏了绝不能影响会话
      logger.warn?.(`[dsh-memory] 补记判定失败：${error?.message ?? error}`)
    }
  })

  // ---- B17：会话离开 live store → 清掉所有按会话的进程内状态 ----
  //
  // DSH 契约：`session/disposed` 在已公告的会话离开 store 时触发一次；
  // 监听器失败由宿主记录并吞掉，不影响主流程。这里默认连 `writeFailStreak`
  // 一起清（turn/end 不清它 —— 它跨轮累计连续漏记）。正常轮次还会在 pre-step /
  // turn/end 清理，且所有 Map 都有 `SESSION_STATE_LIMIT` 硬上界兜底。
  // 不挂 `agent/disposed`：清理走 session 生命周期事件 + agent.ctx.effect（既有约定）。
  safeOn('session/disposed', (session) => {
    try {
      const sid = session?.id === undefined || session?.id === null ? null : String(session.id)
      if (sid !== null) cleanupSessionTurnState(sid)
    } catch (error) {
      logger.warn?.(`[dsh-memory] 会话状态清理失败：${error?.message ?? error}`)
    }
  })
}

/**
 * 把 `dbStore.close()` 的返回值翻译成「要不要留痕、留哪一条」。
 *
 * ## 为什么需要一个纯函数（2026-11-28，待办 X）
 *
 * `rebindDbStore` 在 `apply` 的闭包里，要测它就得注入 `config` / `dbPath` /
 * `initDbStore` / `diag` / `dbStore` 一整套 —— `_dbpreview/` 里没有任何脚本
 * 这么干过，守卫成本会远高于修法本身。抽成纯函数后，从源码抽出去直接喂
 * `close()` 的各种返回值就能测（见 `_dbpreview/selfcheck-db-rebind-close.mjs`）。
 *
 * ## 为什么不用一个 `ok: boolean` 收口
 *
 * 因为 `close()` 的失败**分两种，处置不同**：
 *   - 库关了、但 WAL 没落盘 → 数据还在，下次打开会重放，**只算警告**
 *   - 库压根没关掉 → 旧句柄泄漏，Windows 上旧目录删不掉，**要查**
 * 挤成一个布尔，日志里就只剩「失败了」三个字，而这两件事的下一步动作完全不同。
 *
 * ## 返回值契约（定义在 db-store.mjs 的 close()）
 *
 * | 情况 | 返回 |
 * |---|---|
 * | 关闭成功 | `{ok:true, checkpointError:null}` |
 * | 关闭成功但 checkpoint 失败 | `{ok:true, checkpointError:'…'}` |
 * | 关闭失败（句柄仍开着） | `{ok:false, error:'…'}` |
 * | 本来就没开 | `{ok:true, alreadyClosed:true}` |
 * | store 没有 close 方法 | `undefined` |
 *
 * ⚠️ **`readyKnown:false` 不是错误，是「无从判断」** —— 首次迁移前 `dbStore`
 * 可能是 `undefined`（initDbStore 早早失败过），这时 close 根本没发生。
 * 这种情况**绝不能**报成关闭失败，否则日志会把「本来就没有库」说成「库关不掉」。
 *
 * @param {object|undefined} closed - `close()` 的返回值（抛错时传 undefined）
 * @param {boolean} [closeThrew] - `close()` 是否抛了错（抛错已由调用方留痕）
 * @returns {{kind: string, stage: string|undefined, detail: object}}
 *   `kind` 进 `db-rebound` 日志的 `closed` 字段；`stage` 为 undefined 表示不用额外留痕
 */
function classifyCloseResult(closed, closeThrew = false) {
  // 抛错：调用方已经在 catch 里记过 db-rebind-close-FAILED，
  // 这里只负责让 db-rebound 日志能看出「那次切换是抛错收场的」。
  if (closeThrew === true) {
    return { kind: 'threw', stage: undefined, detail: {} }
  }
  // 没有 close 方法 / 本来就没有 store：不是失败，是「没轮到它」。
  if (closed === undefined || closed === null || typeof closed !== 'object') {
    return { kind: 'no-store', stage: undefined, detail: {} }
  }
  if (closed.ok === false) {
    return {
      kind: 'close-failed',
      stage: 'db-rebind-close-refused',
      // 原样保留 close() 给的错误文本 —— 它常常是 OS 级的
      //（Windows「另一个程序正在使用此文件」一类），改写会丢掉线索。
      detail: { message: closed.error === undefined ? null : String(closed.error) },
    }
  }
  if (closed.checkpointError !== undefined && closed.checkpointError !== null) {
    return {
      kind: 'checkpoint-failed',
      stage: 'db-rebind-checkpoint-failed',
      detail: { message: String(closed.checkpointError) },
    }
  }
  if (closed.alreadyClosed === true) {
    return { kind: 'already-closed', stage: undefined, detail: {} }
  }
  return { kind: 'clean', stage: undefined, detail: {} }
}

/**
 * 解析请求体：体积上限 + JSON 解析 + 必须是对象。**纯函数**，从 `readBody` 抽出（2026-12-11）。
 *
 * 为什么抽出来：`readBody` 在 `apply` 闭包里，没法直接测；而这是「外部输入进插件」的
 * 唯一闸门（超大 body / 坏 JSON）。抽走后 `selfcheck-request-body` 能直接喂 Buffer，
 * `faultinject-request-body` 能改坏它验证「改坏必红」。
 *
 * @param {Buffer} buffer
 * @param {number} [maxBytes]
 * @returns {object}
 */
export const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024
export function interpretRequestBody(buffer, maxBytes = MAX_REQUEST_BODY_BYTES) {
  // 2026-12-24 P2-3：错误对象带 code，让路由能把「输入不合法」映射 400/413 而不是一律 500。
  if (buffer.length > maxBytes) {
    const err = new Error('请求体过大（上限 8MB）')
    err.code = 'BODY_TOO_LARGE'
    throw err
  }
  let parsed
  try {
    parsed = parseJson(buffer.toString('utf8') || '{}')
  } catch (e) {
    const err = new Error(`请求体不是合法 JSON：${String(e?.message ?? e)}`)
    err.code = 'INVALID_BODY_JSON'
    throw err
  }
  // ⚠️ 2026-12-14（Y7）：**数组也要拒**。
  //
  // 原判据只有 `typeof parsed !== 'object'`，而 `typeof [] === 'object'`，
  // 于是 `[]` / `[1,2,3]` 被当成合法请求体放行（攻击测试实测）。
  //
  // 为什么必须补这一刀，而不是「反正打不出东西就算了」：
  // 放行后各路由读字段全都得到 `undefined`，于是走「缺参数」分支 ——
  // 表面上都被 400 拦住了，但那是**每个 handler 各自凑巧兜住**，
  // 不是闸门在拦。哪天某条路由加了「字段缺失时用默认值」的便利写法，
  // 数组就会变成一条真实的绕过路径。**判据要守在自己该守的那一层**。
  //
  // 判据：合法请求体只有两种形态 —— `{}` 或 `{"k":v,...}`。
  // 数组、字符串、数字、布尔、null 一律拒（它们都不是「对象」的语义）。
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('请求体必须是 JSON 对象')
    err.code = 'INVALID_BODY_TYPE'
    throw err
  }
  return parsed
}

/**
 * A04：把 `/api/dsh-memory/log` 的 catch 异常分成「客户端输入错」与「服务端内部错」。
 *
 * 纯函数，便于行为级回归与故障注入直接调用；不依赖 apply 闭包。
 *
 *   · `readBody` / `interpretRequestBody` 抛出的输入异常 → 400/413（retryable:false）；
 *     它们和路由里显式的空正文 / 非法 topic / cwd 不是目录属于同一类，绝不能当 5xx。
 *   · SQLite busy / locked / full / ioerr / cantopen / readonly / corrupt / nomem
 *     及对应的英文底层文案 → 503（retryable:true）：库忙、磁盘满、库打不开，
 *     隔一会儿重试有希望成功。
 *   · 其余未预期内部异常 → 500，retryable:false：多半是确定性代码 bug，
 *     主动告诉调用方别盲目重试；补记侧仍会按 `res.status >= 500` 做有限次重试
 *     （最多 2 次、间隔 60s），在「不无限循环」与「不永久丢一条记忆」之间取平衡。
 *
 * @param {unknown} error
 * @returns {{ status: number, retryable: boolean, kind: string }}
 */
export function classifyLogRouteError(error) {
  const code = typeof error?.code === 'string' ? error.code.toUpperCase() : ''
  const message = String(error?.message ?? error ?? '')
  const haystack = `${code} ${message}`.toLowerCase()
  if (code === 'BODY_TOO_LARGE') {
    return { status: 413, retryable: false, kind: 'input-body-too-large' }
  }
  if (code === 'INVALID_BODY_JSON' || code === 'INVALID_BODY_TYPE') {
    return { status: 400, retryable: false, kind: 'input-body-invalid' }
  }
  const STORAGE_TRANSIENT_RE =
    /\bsqlite_(busy|locked|full|ioerr|cantopen|readonly|corrupt|nomem)\b|database is locked|database table is locked|disk i\/o error|database or disk is full|unable to open database|attempt to write a readonly database|database disk image is malformed|out of memory|\benospc\b|\beacces\b|\berofs\b|\beperm\b/i
  if (STORAGE_TRANSIENT_RE.test(haystack)) {
    return { status: 503, retryable: true, kind: 'storage-transient' }
  }
  return { status: 500, retryable: false, kind: 'internal-unexpected' }
}
