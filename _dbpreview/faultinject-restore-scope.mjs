/**
 * 故障注入：确认 `selfcheck-restore-scope.mjs` 的断言真的会红（2026-12-12）。
 *
 * ## 为什么必须有
 *
 * 恢复工具是「备份到底能不能用」的唯一证据。如果它的回归其实测不到东西，
 * 那 18 条全绿就只是**假绿** —— 而这正是本仓库被审计抓过的形态
 * （删掉备份校验整段，`selfcheck-scope-delete` 仍 62/62 全绿）。
 *
 * ## 变异（每个都必须让 selfcheck 变红）
 *   M1 去掉 `syncFts`（恢复只写主表）→ 「已进 FTS」必须红
 *   M2 `--apply` 不再真写（写入被跳过）→ 「恢复后行数正确」必须红
 *   M3 幂等判据失效（总是插入）→ 「行数没有翻倍」必须红
 *   M4 去掉「目标库与备份同一文件」的保护 → 对应错误路径断言必须红
 *
 * ⚠️ 与其它 faultinject 一样：跑时不要并行改代码。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const TOOL = path.join(HERE, 'tool-restore-scope.mjs')
const SELFCHECK = path.join(HERE, 'selfcheck-restore-scope.mjs')
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✅ ${name}`)
  } else {
    fail++
    bad.push(name)
    console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

/**
 * 同一轮里做**多处**替换（任一处锚点不唯一就整体放弃并判失败）。
 *
 * 为什么需要：幂等是**两层**保护 —— 计划阶段 `existingKeys()` 去重，
 * 写入前再 `SELECT ... LIMIT 1` 查一次（防计划与写入之间别的进程插进来）。
 * 只拆一层时另一层会兜住，测试照常绿 —— 那不是「断言没测到」，是变异不完整。
 * 第一版 M3 只拆了第二层，就是这种情况（实测 exit=0，我差点误判成假绿）。
 */
function trialMulti(label, pairs) {
  const original = fs.readFileSync(TOOL, 'utf8')
  const originalHash = sha(original)
  let mutated = original
  for (const [from, to] of pairs) {
    const n = mutated.split(from).length - 1
    if (n !== 1) {
      check(`${label} 锚点唯一（${from.slice(0, 40)}…）`, false, `实际匹配 ${n} 处`)
      return
    }
    mutated = mutated.replace(from, to)
  }
  try {
    fs.writeFileSync(TOOL, mutated, 'utf8')
    const r = runCaptured([SELFCHECK], { cwd: REPO, timeout: 300000 })
    const ran = r.status !== null
    check(`${label} → 期望红，实际 exit=${r.status}`, ran && r.status !== 0, ran ? '' : '子进程没跑起来')
  } finally {
    fs.writeFileSync(TOOL, original, 'utf8')
    check(`${label} 还原后 sha256 一致`, sha(fs.readFileSync(TOOL, 'utf8')) === originalHash)
  }
}

function trial(label, from, to) {
  const original = fs.readFileSync(TOOL, 'utf8')
  const originalHash = sha(original)
  const n = original.split(from).length - 1
  if (n !== 1) {
    check(`${label} 锚点唯一`, false, `实际匹配 ${n} 处`)
    return
  }
  try {
    fs.writeFileSync(TOOL, original.replace(from, to), 'utf8')
    const r = runCaptured([SELFCHECK], { cwd: REPO, timeout: 300000 })
    const ran = r.status !== null
    check(`${label} → 期望红，实际 exit=${r.status}`, ran && r.status !== 0, ran ? '' : '子进程没跑起来')
  } finally {
    fs.writeFileSync(TOOL, original, 'utf8')
    check(`${label} 还原后 sha256 一致`, sha(fs.readFileSync(TOOL, 'utf8')) === originalHash)
  }
}

console.log('=== 改造恢复工具，selfcheck-restore-scope 必须变红 ===\n')

// M1：不写 FTS —— 恢复出来的行「按 id 查得到、永远搜不到」
trial('M1 去掉 syncFts', '        if (Object.hasOwn(FTS_TABLE, t)) syncFts(target, t, newId, row)', '        // mutation: 不同步 FTS')

// M2：--apply 不再真写
trial(
  'M2 写入被跳过',
  `        const ph = use.map(() => '?').join(',')
        const r = target
          .prepare(\`INSERT INTO \${t}(\${use.join(',')}) VALUES(\${ph})\`)
          .run(...use.map((c) => row[c]))`,
  `        const ph = use.map(() => '?').join(',')
        const r = target
          .prepare(\`SELECT \${use.map(() => '?').join(',')} \`)
          .run(...use.map((c) => row[c]))`,
)

// M3：幂等行为失效 —— **两层都要拆**，只拆一层另一层会兜住
trialMulti('M3 幂等两层都拆掉', [
  [
    `      if (seen.has(k)) {
        // 已存在完全相同的行（或备份内部自己重复）→ 跳过，保证幂等
        skip += 1
        continue
      }`,
    `      // mutation: 计划阶段不做去重`,
  ],
  [
    `        if (target.prepare(\`SELECT 1 x FROM \${t} WHERE scope=? AND ts IS ? AND text=? LIMIT 1\`).get(scope, row.ts, row.text)) {
          continue
        }`,
    `        // mutation: 写入前不再查重`,
  ],
])

// M4：去掉同文件保护
trial(
  'M4 去掉同文件保护',
  `  if (backupPath === targetPath) throw new Error('目标库与备份是同一个文件：这会删掉唯一的退路，拒绝执行')`,
  `  // mutation: 不再阻止同文件`,
)

{
  const r = runCaptured([SELFCHECK], { cwd: REPO, timeout: 300000 })
  check('全部还原后 selfcheck 回绿（exit=0）', r.status === 0, `exit=${r.status}`)
}

console.log(`\n────────────────\nPASS=${pass} FAIL=${fail}`)
if (fail > 0) console.log('失败项: ' + bad.join(' / '))
process.exit(fail === 0 ? 0 : 1)
