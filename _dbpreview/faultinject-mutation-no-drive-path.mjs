/**
 * 故障注入：确认 `verify-mutation-no-drive-path.mjs` **真的会红**。
 *
 * ## 为什么必须做这个（而不是「守卫跑过了，8 通过」）
 *
 * 本项目反复记过一条判据：**「测试全绿」和「有测试守着」是两件事，
 * 而且报告里长得一样。** 一个永远返回 0 的守卫，输出也是「✅ 全部通过」。
 *
 * 所以这里把守卫**必须抓到**的四种形状逐个注入，每一种都必须让它 exit 1：
 *
 *   ① 变异表里出现写死的盘符路径（`to: "... 'C:/fixed' ..."`）
 *      —— 这就是 2026-12-12 那次事故的原形状。
 *
 *   ② 路径换成**相对路径**（`'./fixed'`）—— 会落进工作区。
 *      盘符判据抓不到它。2026-12-14 E2：守卫已补 ①-b「相对路径字面量」判据，
 *      本条从「⏭️ 记录现状」升级成**必须红**。
 *
 *   ③ 例外清单里塞一条**没有消费脚本**的豁免 —— 该判失败（无自证）。
 *
 *   ④ **反向**：把 `faultinject-posix-paths` 那条合法例外也删掉，
 *      守卫必须仍然通过 —— 证明它不会把「本来就对的东西」误报。
 *
 * 安全：改的是临时副本里的守卫与变异表，真实仓库文件零改动
 * （统一走 `lib-faultinject-temp.mjs`）。
 */
import fs from 'node:fs'
import { createSandbox, watchRepo } from './lib-faultinject-temp.mjs'

const GUARD = '_dbpreview/verify-mutation-no-drive-path.mjs'
const MUT = '_dbpreview/meta-mutation-test.mjs'
const POSIX = '_dbpreview/faultinject-posix-paths.mjs'

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✅ ${name}`)
  } else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

/** 跑副本里的守卫，返回 { status, out } */
function runGuard(box) {
  const r = box.run(GUARD, 60000)
  return { status: r.status, out: `${r.stdout || ''}\n${r.stderr || ''}` }
}

/** 改副本 → 跑守卫 → 还原副本（无论成败） */
function trial(box, label, mutate, expectRed, detailOnGreen) {
  const snapshot = new Map([[GUARD, box.read(GUARD)], [MUT, box.read(MUT)], [POSIX, box.read(POSIX)]])
  try {
    mutate()
    const r = runGuard(box)
    const red = r.status !== 0
    check(
      `${label} → 期望${expectRed ? '红' : '绿'}，实际 exit=${r.status}`,
      r.status !== null && red === expectRed,
      r.status === null ? '守卫没跑起来' : (expectRed && !red ? detailOnGreen : ''),
    )
  } finally {
    for (const [rel, text] of snapshot) box.write(rel, text)
  }
}

/**
 * 把副本变异表里 `pointer-path-ignores-homedir` 的 `to:` 值换成给定的字面量。
 *
 * ⚠️ 为什么不写死一整行当锚点：那行里有 `${MUT_SANDBOX.replace(/\\/g, '/')}`
 * 这种**嵌套模板 + 转义**，照抄进本文件时反斜杠要再转义一层，
 * 极易写成一个「看起来一样、实际差一个反斜杠」的假锚点
 *（本脚本首跑就是这么崩的，报「锚点没匹配上」）。
 * 改成按**行特征**定位：含 `MUT_SANDBOX` 且含 `return join`，这行在变异表里唯一。
 */
function replaceMutTo(box, literal) {
  const lines = box.read(MUT).split(/\r?\n/)
  const idx = lines.findIndex((l) => /^\s*to:/.test(l) && l.includes('MUT_SANDBOX') && l.includes('return join'))
  if (idx < 0) throw new Error('变异表里找不到 pointer-path 的 to: 行（含 MUT_SANDBOX + return join）')
  const hits = lines.filter((l) => /^\s*to:/.test(l) && l.includes('MUT_SANDBOX') && l.includes('return join')).length
  if (hits !== 1) throw new Error(`to: 行锚点不唯一（${hits} 处）`)
  lines[idx] = `    to: ${literal},`
  box.write(MUT, lines.join('\n'))
}

console.log('=== 基线：没改任何东西时守卫必须是绿的 ===\n')

const watch = watchRepo()
const box = createSandbox('mutation-no-drive-path')
try {
  {
    const r = runGuard(box)
    check('基线守卫通过（否则后面「变红」没有参照）', r.status === 0, r.out.trim().split('\n').slice(-3).join(' | '))
  }

  console.log('\n=== ① 注入写死的盘符路径（2026-12-12 事故原形状）===\n')
  trial(box,
    '把一个变异的 to: 改回 C:/fixed',
    () => {
      replaceMutTo(box, `"    return join('C:/fixed', '.dsh', POINTER_BASENAME)"`)
    },
    true,
    '守卫没抓到盘符字面量 —— 它等于不存在',
  )

  console.log('\n=== ② 注入「相对路径」—— 会落进工作区 ===\n')
  // 2026-12-14 E2：守卫补了 ①-b「相对路径字面量」判据后，这条从
  // 「⏭️ 记录现状（已知边界）」升级成**必须红**。
  // 历史（为什么不放水）：变异体写相对路径会落进进程 cwd（= 工作区），
  // LLM 可随意改写的地盘不该被测试副作用污染 —— 与 ① 同一个理由，只是形状不带盘符。
  // 判据收窄在「引号后紧跟 ./ 或 ../」，`'.dsh'` 目录名不误报（守卫 ③ 自带反向自证）。
  trial(box,
    "把一个变异的 to: 改成相对路径 './fixed'",
    () => {
      replaceMutTo(box, `"    return join('./fixed', '.dsh', POINTER_BASENAME)"`)
    },
    true,
    "守卫没抓到相对路径字面量 —— './fixed' 会落进工作区（进程 cwd），判据等于不存在",
  )

  console.log('\n=== ③ 例外清单塞一条没有消费脚本的豁免 ===\n')
  trial(box,
    '给 ALLOWLIST 加一条 script 指向不存在的文件',
    () => {
      const anchor = 'const ALLOWLIST = ['
      const originalGuard = box.read(GUARD)
      if (!originalGuard.includes(anchor)) throw new Error('锚点没匹配上：ALLOWLIST')
      const injected =
        `${anchor}\n  {\n    file: 'faultinject-posix-paths.mjs',\n` +
        `    id: '伪造的例外',\n    contains: 'C:\\\\\\\\',\n` +
        `    script: 'no-such-script.mjs',\n    why: '这是一条伪造的豁免，用来验证守卫会拒绝无法自证的例外。',\n  },`
      box.write(GUARD, originalGuard.replace(anchor, injected))
    },
    true,
    '守卫接受了指向不存在脚本的豁免 —— 那「自证」就是假的',
  )

  console.log('\n=== ④ 反向：合法例外不该被误报；豁免「腐烂」必须报红 ===\n')
  {
    // ④-a 证明「没腐烂」这条判据真的在工作：
    //   把 faultinject-posix-paths 里那条 `C:\\` 注入**整段删掉** →
    //   守卫的 ALLOWLIST 里那条豁免就匹配不到任何 `to:` 值 → 必须报「腐烂」。
    //
    // ⚠️ 这一条是「判定对错」的，不是「记录现状」——
    //    首版写成「只替换转义后仍含 C:\\、期望绿」，那是**恒真断言**
    //    （换完 C:\\ 当然还在，永远绿）。
    trial(box,
      '删掉 faultinject-posix-paths 的 C:\\ 注入 → 豁免条目必须被判「腐烂」而报红',
      () => {
        // 按行特征定位，避免手抄转义：含 `C:` 且含 `MEMORY_DIR_NAME` 的 to: 行
        const lines = box.read(POSIX).split(/\r?\n/)
        const idx = lines.findIndex((l) => /^\s*to:/.test(l) && l.includes('C:') && l.includes('MEMORY_DIR_NAME'))
        if (idx < 0) throw new Error('找不到 faultinject-posix-paths 里那条 C: 注入的 to: 行')
        const hits = lines.filter((l) => /^\s*to:/.test(l) && l.includes('C:') && l.includes('MEMORY_DIR_NAME')).length
        if (hits !== 1) throw new Error(`锚点不唯一（${hits} 处）`)
        lines.splice(idx, 1)
        box.write(POSIX, lines.join('\n'))
      },
      true,
      '豁免条目腐烂了却仍然通过 —— 「没腐烂」这条判据是假的',
    )

    // ④-b 反向：一条都不改时守卫必须是绿的（防「总是红」）
    const r = runGuard(box)
    check('④-b 全部还原后守卫仍为绿（证明还原有效、且守卫不是恒红）', r.status === 0,
      r.out.trim().split('\n').slice(-2).join(' | '))
  }

  console.log('\n=== ⑤ 收尾：本轮注入没有在盘上留下目录 ===\n')
  check('变异沙箱未被本轮创建', !box.exists(`_dbpreview/dsh-mut-pointer-${process.pid}`))
  console.log(`  ℹ️  C:\\fixed 现状：${fs.existsSync('C:\\fixed') ? '存在（历史残留，需单独清理）' : '不存在'}`)
} finally {
  box.cleanup()
}

const after = watch.check()
check('真实仓库文件零改动（哈希前后一致）', after.ok, after.diffs.join(' | '))

console.log('\n' + '─'.repeat(60))
console.log(`结果：PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
