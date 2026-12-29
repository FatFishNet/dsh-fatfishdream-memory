/**
 * 故障注入：确认 `selfcheck-scope-delete.mjs` 的断言真的会变红（2026-12-12 新增）。
 *
 * ## 为什么必须有
 *
 * 工作区清理是**不可逆的物理删除**。如果 selfcheck 其实没测到东西（断言恒真、
 * 样本没进被测函数、锚点找错位置），它会在最危险的场景下给出一片绿。
 * 所以要让检测器自己被检测。
 *
 * ## 做法：在临时副本里改 `scope-delete.mjs` / `db-store.mjs` → 跑副本 selfcheck
 *
 * 七个变异（缺一不可）：
 *   M1 去掉 `__global__` 保护（scope-delete.mjs）      → 禁止 __global__ 断言必须红
 *   M2 指纹漏掉 archive（scope-delete.mjs）             → 指纹变化断言必须红
 *   M3 令牌用后不消耗（scope-delete.mjs）               → 重放断言必须红
 *   M3b 指纹丢掉 id 范围（scope-delete.mjs）            → 指纹断言必须红
 *   M4 删除时不 removeFts（db-store.mjs）              → 孤立索引断言必须红
 *   M5 不生成备份文件（db-store.mjs）                   → 备份存在断言必须红
 *   M6 解锁门永不过期（scope-delete.mjs）               → 解锁门断言必须红
 *
 * 真实仓库文件零改动（统一走 `lib-faultinject-temp.mjs`）。
 */
import { createSandbox, watchRepo } from './lib-faultinject-temp.mjs'

const SCOPE_DELETE = 'dsh-fatfishdream-memory/scope-delete.mjs'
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

function trial(box, label, file, from, to) {
  const original = box.read(file)
  const n = original.split(from).length - 1
  if (n !== 1) {
    check(`${label} 锚点唯一`, false, `实际匹配 ${n} 处`)
    return
  }
  box.write(file, original.replace(from, to))
  let r
  try {
    r = box.run(SELFCHECK, 180000)
  } finally {
    box.write(file, original)
  }
  const ran = r.status !== null
  check(`${label} → 期望红，实际 exit=${r.status}`, ran && r.status !== 0, ran ? '' : '子进程没跑起来（环境问题，非测试失败）')
}

console.log('=== 改造工作区清理逻辑，selfcheck-scope-delete 必须变红 ===\n')

const watch = watchRepo()
const box = createSandbox('scope-delete')
try {
  trial(box,
    'M1 去掉 __global__ 保护',
    SCOPE_DELETE,
    "  if (s === GLOBAL_SCOPE) return { forbidden: true, reason: 'global' }\n",
    '',
  )

  trial(box,
    'M2 指纹漏掉 archive',
    SCOPE_DELETE,
    `    num(archive),
    span('rules'),`,
    `    span('rules'),`,
  )

  trial(box,
    'M3 令牌用后不消耗',
    SCOPE_DELETE,
    "      if (r.ok) tokens.delete(String(token ?? ''))\n",
    '      // mutation: 不消耗令牌\n',
  )

  // M3b：指纹丢掉 id 范围（审计 M-2 的修复）→ 指纹断言必须红
  trial(box,
    'M3b 指纹丢掉 id 范围（M-2）',
    SCOPE_DELETE,
    `    span('rules'),
    span('logs'),
    span('archive'),
`,
    `    null,
    null,
    null,
`)

  trial(box,
    'M4 删除时不 removeFts',
    DB_STORE,
    '          if (ftsTable) removeFtsRowSafe(d, t, row.id, row)\n',
    '          if (false) removeFtsRowSafe(d, t, row.id, row)\n',
  )

  trial(box,
    'M5 不生成备份文件',
    DB_STORE,
    "    d.exec(`VACUUM INTO '${backupPath.replace(/'/g, \"''\")}'`)\n",
    "    d.exec('SELECT 1')\n",
  )

  trial(box,
    'M6 解锁门永不过期',
    SCOPE_DELETE,
    '  const isUnlocked = () => syncExpiry()\n',
    '  const isUnlocked = () => true\n',
  )

  // 还原后再跑一次必须回绿（证明前面变红不是文件损坏造成的）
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
