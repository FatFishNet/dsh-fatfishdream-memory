/**
 * 故障注入：确认 selfcheck-archive-collision 的断言真的会变红。
 *
 * 判据：把 makeMessageKey 的 sid 去掉（= 修复前的写法），
 *       「两个会话的原文都在」那条必须变红。
 *
 * 这不是重复劳动 —— 上面那个脚本里的「反向验证」是**在同一进程里**
 * 换一个函数实现来对比；这里是把**源码副本**改坏，跑**副本里的真实脚本**，
 * 走的是完整链路。后者才能证明「回归真的会拦住回归」。
 *
 * 安全：变异只落在 `os.tmpdir()` 临时副本，真实仓库文件零改动
 * （统一走 `lib-faultinject-temp.mjs`）。
 */
import { createSandbox, watchRepo } from './lib-faultinject-temp.mjs'

const INDEX = 'dsh-fatfishdream-memory/index.js'
const SELFCHECK = '_dbpreview/selfcheck-archive-collision.mjs'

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

function trial(box, label, from, to, expectRed) {
  const original = box.read(INDEX)
  const n = original.split(from).length - 1
  if (n !== 1) {
    check(`${label} 锚点唯一`, false, `实际匹配 ${n} 处`)
    return
  }
  box.write(INDEX, original.replace(from, to))
  let r
  try {
    r = box.run(SELFCHECK, 120000)
  } finally {
    // 还原的是临时副本，不是仓库文件 —— 保证下一轮 trial 从干净基线开始
    box.write(INDEX, original)
  }
  {
    const red = r.status !== 0 && r.status !== null
    check(
      `${label} → 期望${expectRed ? '红' : '绿'}，实际 exit=${r.status}`,
      r.status !== null && red === expectRed,
      r.status === null ? '子进程没跑起来' : '',
    )
  }
}

console.log('=== 破坏 makeMessageKey，撞键测试必须变红 ===\n')

const watch = watchRepo()
const box = createSandbox('archive-collision')
try {
  // ① 去掉 sid —— 这正是 2026-11-16 修复前的写法
  trial(box,
    '键里去掉 sessionId（回到修复前）',
    "return `${sid}:${turn ?? '?'}:${step ?? '?'}`",
    "return `${turn ?? '?'}:${step ?? '?'}`",
    true,
  )

  // ② sid 恒为 '?'（等于没加前缀）
  trial(box,
    "sid 恒为 '?'（等于没区分会话）",
    "const sid = id === undefined || id === null ? '?' : String(id)",
    "const sid = '?'",
    true,
  )

  // ③ 对照组：只改一个字符（不影响逻辑），必须仍然绿
  trial(box,
    '对照组：键格式加一个分隔符但仍含 sid',
    "return `${sid}:${turn ?? '?'}:${step ?? '?'}`",
    "return `${sid}:${turn ?? '?'}:${step ?? '?'}` ",
    false,
  )
} finally {
  box.cleanup()
}

const after = watch.check()
check('真实仓库文件零改动（哈希前后一致）', after.ok, after.diffs.join(' | '))

console.log(`\n结果：PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
