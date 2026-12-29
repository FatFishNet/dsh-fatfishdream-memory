/**
 * 故障注入：确认 `selfcheck-request-body.mjs` 的断言真的会变红（2026-12-11 新增）。
 *
 * ## 为什么必须有
 *
 * `selfcheck-request-body` 可能坏成全绿而不自知：比如断言写成恒真、喂的样本没进
 * 被测函数、或 anchor 匹配到一个错误位置。所以要让检测器自己被检测。
 *
 * ## 做法：在临时副本里改 `index.js` 的 `interpretRequestBody`，跑副本 selfcheck
 *
 * 每次注入：① 改临时副本（按字节）→ ② 跑副本里的 selfcheck 子进程 → ③ 断言 exit≠0 → ④ 还原副本。
 * 真实仓库文件零改动（统一走 `lib-faultinject-temp.mjs`）；末尾核对真实仓库 sha256。
 *
 * 三个变异（缺一不可）：
 *   M1 删掉体积上限判断         → 超限用例必须红
 *   M2 对象校验改成 `if (false)` → 标量/null 用例必须红
 *   M3 去掉 parseJson 的 try/catch → 坏 JSON 的「不是合法 JSON」用例必须红
 */
import { createSandbox, watchRepo } from './lib-faultinject-temp.mjs'

const INDEX = 'dsh-fatfishdream-memory/index.js'
const SELFCHECK = '_dbpreview/selfcheck-request-body.mjs'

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
  const original = box.read(INDEX)
  const n = original.split(from).length - 1
  if (n !== 1) {
    check(`${label} 锚点唯一`, false, `实际匹配 ${n} 处`)
    return
  }
  box.write(INDEX, original.replace(from, to))
  let r
  try {
    r = box.run(SELFCHECK, 180000)
  } finally {
    box.write(INDEX, original)
  }
  const ran = r.status !== null
  const red = ran && r.status !== 0
  check(`${label} → 期望红，实际 exit=${r.status}`, ran && red, ran ? '' : '子进程没跑起来（环境问题，非测试失败）')
}

const watch = watchRepo()
const box = createSandbox('request-body')
try {
  console.log('=== 改造 interpretRequestBody，selfcheck-request-body 必须变红 ===\n')

  trial(box,
    'M1 删体积上限判断',
    "  if (buffer.length > maxBytes) {\n    const err = new Error('请求体过大（上限 8MB）')\n    err.code = 'BODY_TOO_LARGE'\n    throw err\n  }\n",
    '',
  )

  trial(box,
    'M2 对象校验改 if(false)',
    "  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {\n",
    "  if (false) {\n",
  )

  // ★ 2026-12-14（Y7）：**只去掉数组那一刀**，其余判据保持 —— 必须变红。
  //
  // 为什么要单独一个变异，而不是并进 M2：
  //   M2 是把整个对象校验短路掉（标量/null/数组全放行）；
  //   这一个只放行数组，标量/null 仍然被拦。
  //   两者的失败面不同：若只有 M2，那么「数组校验被单独删掉」这种回退
  //   **照样是绿的** —— 因为标量用例还在红着，掩盖了数组这一路。
  //   这正是本项目反复记的「断言的对象和你以为要守的对象不是同一个」。
  trial(box,
    'M2b 只放行数组（保留标量/null 校验）',
    " || Array.isArray(parsed)) {\n",
    ") {\n",
  )

  trial(box,
    'M3 去掉 parseJson 的 try/catch',
    "  try {\n    parsed = parseJson(buffer.toString('utf8') || '{}')\n  } catch (e) {\n    const err = new Error(`请求体不是合法 JSON：${String(e?.message ?? e)}`)\n    err.code = 'INVALID_BODY_JSON'\n    throw err\n  }\n",
    "  parsed = parseJson(buffer.toString('utf8') || '{}')\n",
  )

  // 还原后再跑一次必须回绿（证明前面变红不是文件损坏造成的）
  {
    const r = box.run(SELFCHECK, 180000)
    check('还原后 selfcheck 回绿（exit=0）', r.status === 0, `exit=${r.status}`)
  }
} finally {
  box.cleanup()
}

const after = watch.check()
check('真实仓库文件零改动（哈希前后一致）', after.ok, after.diffs.join(' | '))

console.log(`\n────────────────\nPASS=${pass} FAIL=${fail}`)
if (fail > 0) console.log('失败项: ' + bad.join(' / '))
process.exit(fail === 0 ? 0 : 1)
