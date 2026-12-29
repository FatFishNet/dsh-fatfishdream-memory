/**
 * 故障注入：确认新增的第 3 段（H1/H2 修复守卫）真的会红（2026-12-12）。
 *
 * ## 为什么必须有这一段
 *
 * 数据安全审计实测过：把「备份校验整段」删掉、`VACUUM` 换成 `SELECT 1`、
 * 不调 `onAfterDelete` 这三条真防线后，`selfcheck-scope-delete` **仍然 62/62 全绿**。
 * 也就是说那 62 条对这个功能的失败分支几乎零覆盖。
 *
 * 本次补了第 3 段（H1 窗口取消 / H2 脏行 / hookError / vacuum 字段），
 * 本脚本负责证明**新补的断言也会红**，不要再出现「补了但测不到」。
 *
 * ## 变异（每个都必须让 selfcheck 变红）
 *   M7 去掉事务内的行数再校验（H1 的修复）→ H1 两条必须红
 *   M8 `removeFtsRowSafe` 直接调 removeFts（H2 的修复）→ H2 必须红
 *   M9 `hookError` 恒为 null（吞掉 onAfterDelete 错误）→ hookError 必须红
 *   M10 `vacuum` 恒为 null（不执行也不上报）→ vacuum 必须红
 *
 * 安全：变异只落在临时副本，真实仓库文件零改动（统一走 `lib-faultinject-temp.mjs`）。
 */
import { createSandbox, watchRepo } from './lib-faultinject-temp.mjs'

const DB_STORE = 'dsh-fatfishdream-memory/db-store.mjs'
const SELFCHECK = '_dbpreview/selfcheck-scope-delete.mjs'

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

function trial(box, label, from, to) {
  const original = box.read(DB_STORE)
  const n = original.split(from).length - 1
  if (n !== 1) {
    check(`${label} 锚点唯一`, false, `实际匹配 ${n} 处`)
    return
  }
  box.write(DB_STORE, original.replace(from, to))
  let r
  try {
    r = box.run(SELFCHECK, 180000)
  } finally {
    box.write(DB_STORE, original)
  }
  const ran = r.status !== null
  check(`${label} → 期望红，实际 exit=${r.status}`, ran && r.status !== 0, ran ? '' : '子进程没跑起来')
}

console.log('=== 改造 H1/H2 修复点，selfcheck 第 3 段必须变红 ===\n')

const watch = watchRepo()
const box = createSandbox('scope-delete-guards')
try {
  // M7：去掉事务内的行数再校验（保留备份校验，只拆 H1 的修复）
  trial(box,
    'M7 去掉事务内行数再校验（H1）',
    `      for (const t of SCOPE_TABLES) {
        if (actual[t] !== backupCounts[t]) {
          throw new Error(
            \`删除期间该工作区有新数据写入（\${t}：备份 \${backupCounts[t]} 行，\` +
              \`现在 \${actual[t]} 行）。为免这些新行无备份地丢失，本次未删除任何数据。\` +
              \`请确认没有会话正在该工作区写入后重试。\`,
          )
        }
      }
`,
    '',
  )

  // M8：H2 的修复失效 —— 让「FTS 里没有该 rowid」时**也照常调 removeFts**
  //     （回到修复前：脏行会让整个 scope 删不掉）
  //     ⚠️ 变异体里**不能保留 return** —— 第一版写了 `removeFts(...); return`，
  //     结果 removeFts 之后立刻 return，与「修复前的行为」不等价，
  //     测试自然绿，差点被误读成「断言没测到」。
  trial(box,
    'M8 脏行保护失效（H2）',
    // ⚠️ 2026-12-29 fix-a09-log 把 log 调用包进了 try/catch（前面还隔着注释行），
    //    旧锚点 `if (!exists) { log(...)` 已匹配不到。改从 try+log 行起锚 ——
    //    `log('fts-orphan-skipped'` 在 db-store 里全文件唯一。
    `      try {
        log('fts-orphan-skipped', { table, id, scope: row?.scope ?? null })
      } catch {
        /* 诊断回调异常绝不中断删除/自愈路径 */
      }
      return`,
    `      removeFts(d, table, id, row)`,
  )

  // M9：吞掉 onAfterDelete 的错误
  trial(box,
    'M9 hookError 恒为 null',
    `        hookError = String(error?.message ?? error)`,
    `        hookError = null`,
  )

  // M10：vacuum 恒为 null（不执行也不上报）
  //     ⚠️ 锚点必须带上行首缩进：`vacuumResult = {` 在文件里出现 2 次
  //     （成功分支 6 空格缩进、失败分支也是），只写不带缩进的片段会「锚点不唯一」。
  trial(box,
    'M10 vacuum 恒为 null',
    `      vacuumResult = { ok: true, before: sizeBefore, after: statSync(dbPath).size }\n`,
    `      vacuumResult = null\n`,
  )

  // 还原后必须回绿
  {
    const r = box.run(SELFCHECK, 180000)
    check('全部还原后 selfcheck 回绿（exit=0）', r.status === 0, `exit=${r.status}`)
  }
} finally {
  box.cleanup()
}

const after = watch.check()
check('真实仓库文件零改动（哈希前后一致）', after.ok, after.diffs.join(' | '))

console.log(`\n────────────────\nPASS=${pass} FAIL=${fail}`)
if (fail > 0) console.log('失败项: ' + bad.join(' / '))
process.exit(fail === 0 ? 0 : 1)
