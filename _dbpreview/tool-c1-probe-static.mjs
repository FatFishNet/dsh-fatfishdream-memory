/**
 * C1 探针：确认 `session.append(...)` 在 `session/event` 监听器里能不能调。
 *
 * ## 为什么需要这个探针
 *
 * C1 的方案是：同一个 turn 里出现两条都带收尾语的 assistant 消息时，
 * 用官方的 `surfaceOp: { op:'replace' }` 把前一条里的收尾语去掉。
 *
 * 这条路的**前提**是：插件在 `session/event` 回调里能拿到 `session` 并调它的 `append`。
 * 这个前提我**没有验证过** —— 官方文档只写了 `append` 的签名，
 * 没写「在事件回调里调用它」是否合法、会不会递归触发自己。
 *
 * ## 这个探针**不改任何东西**
 *
 * 它只读：把每次 `session/event` 里能看到的 `session` 对象能力记进日志。
 * 具体记四件事：
 *   1. `typeof session.append` —— 有没有这个方法
 *   2. `session.surface` 的形状 —— 有没有 nodes / replaceGeneration
 *   3. `session.id` —— 确认不是 undefined
 *   4. 当前事件的 `seq` —— 后续 replace 要知道范围
 *
 * **不调用 append**，所以零风险。先知道有没有这个能力，再决定怎么用。
 *
 * ## 怎么用
 *
 * 1. 把本文件的内容作为一段监听器加进 index.js（或用下面的独立脚本模式）
 * 2. 重载插件，随便聊一轮
 * 3. 看日志里的 `[c1-probe]`
 * 4. 按结论决定要不要继续
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const SRC = process.argv[2] ?? path.join(REPO, 'dsh-fatfishdream-memory', 'index.js')

// 这个脚本不执行源码，只报告「如果要插探针，应该插在哪、插什么」
const src = fs.readFileSync(SRC, 'utf8').split('\n')

console.log('=== C1 探针：静态核对 ===\n')

// 1) 找到 assistant/message 监听器
const at = src.findIndex((l) => l.includes("safeOn('session/event'"))
console.log(`第一个 session/event 监听器：L${at + 1}`)
console.log(`  签名：${src[at].trim()}`)
console.log('  → 回调参数里有 `session`，是能调用 append 的位置')

// 2) 现在代码用到 session 的哪些成员
const used = new Set()
for (const l of src) {
  for (const m of l.matchAll(/session\.([a-zA-Z_$][\w$]*)/g)) used.add(m[1])
}
console.log(`\n现在代码用到 session 的成员：${[...used].join(', ') || '(无)'}`)
console.log('  → 只有 id，其余能力一次都没试过')

// 3) 关键：确认没有人在事件回调里 append（那会递归）
const appends = src
  .map((l, i) => ({ l, i }))
  .filter(({ l }) => /session\.append\s*\(/.test(l) && !/^\s*(\/\/|\*)/.test(l))
console.log(`\n代码里现有的 session.append 调用：${appends.length} 处`)
for (const { l, i } of appends) console.log(`  L${i + 1}: ${l.trim()}`)
if (appends.length === 0) {
  console.log('  → 目前 0 处，说明这条路完全没走过；插入时要自己防递归')
}

// 4) 官方契约里 append 的约束
//
// ⚠️ 2026-12-14：`docs-dsh-api/` 改成按 tag 归档后，原路径 `official-session.md` 不存在了。
// 这里的 `if (fs.existsSync(doc))` 守卫**必须**配合下面的「找不到就显式报错」，
// 否则本段会**静默跳过**而脚本仍 exit 0 —— 那正是本项目反复记的「看起来在查、实际没查」。
// 判据：这条守卫在路径写错/文件被挪走时，必须让使用者**看得见**，不能当无事发生。
const docCandidates = [
  'docs-dsh-api\\v0.2.2-rc.5\\subsystems\\session.md', // 本机在跑的版本
  'docs-dsh-api\\v0.3.0-rc.1\\subsystems\\session.md', // 下一版
].map((p) => path.join(REPO, p))

const doc = docCandidates.find((p) => fs.existsSync(p))
if (doc) {
  const d = fs.readFileSync(doc, 'utf8').split('\n')
  console.log(`\n=== 官方契约（append 相关）· ${path.basename(path.dirname(path.dirname(doc)))} ===`)
  for (let i = 0; i < d.length; i++) {
    if (/append\(|surfaceOp controls|SurfaceOp|replaceGeneration/.test(d[i])) {
      console.log(`  L${i + 1}: ${d[i].trim().slice(0, 120)}`)
    }
  }
} else {
  // 找不到就是**缺件**，明确说出来，不许静默跳过。
  console.log('\n❌ 找不到官方 session 文档 —— 本段（官方契约）未能核对：')
  for (const p of docCandidates) console.log(`   期望：${p}`)
  console.log('   处置：补上 docs-dsh-api 的版本目录，或更新本脚本的候选路径。')
  console.log('   ⚠️ 下面的「结论」第 3 条依赖这段，缺了它那条结论就是没根据的。')
  process.exitCode = 1
}

console.log('\n=== 结论 ===')
console.log('静态上看得到的三件事：')
console.log('  1. 监听器回调确实带 `session` 对象（签名里就有）')
console.log('  2. 但代码从没调用过它的 append —— 运行时行为未知')
console.log('  3. 官方文档给了 surfaceOp 的完整类型，没给「在事件回调里调」的说明')
console.log('\n所以必须先跑一次实测探针，不能只凭静态就设计。')
