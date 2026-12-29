/**
 * 故障注入：确认 `verify-map-forms` 的**形态 J**（§3.3 带锚点行）真的会变红。
 *
 * ## 为什么必须做这一步
 *
 * 2026-11-17 这个盲区的成因就是「脚本报 0 失败，而文档里有 10 处错」。
 * 所以光加上形态 J 不算完 —— 必须证明「文档写错时它会红」，
 * 否则只是换了个地方继续假绿。
 *
 * ## 做法
 *
 * 不改仓库文档，只**临时篡改临时副本里的 `docs/项目地图.md`**（这才是形态 J 真正守的东西）：
 *
 *   ① 把某一行的行号 +1 / -1 / +500      → 必须红
 *   ② 把某一行的锚点换成不存在的符号      → 必须红
 *   ③ 把某一行的锚点类型换成不匹配的      → 必须红
 *   ④ 把某一行**删掉锚点**退回裸中文描述  → 必须红（这是「盲区护栏」守的）
 *   ⑤ 全部恢复后                          → 必须绿（否则恢复本身有问题）
 *
 * 真实仓库文件零改动（统一走 `lib-faultinject-temp.mjs`）。
 */
import { createSandbox, watchRepo, sha } from './lib-faultinject-temp.mjs'

const MAP = 'docs/项目地图.md'
const SCRIPT = '_dbpreview/verify-map-forms.mjs'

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

/** 跑副本里的校验脚本，取回 exit code 与输出 */
function runVerify(box) {
    const r = box.run(SCRIPT, 180000)
    if (r.status === null) {
        console.error('子进程没跑起来（管道被拒？）—— 这不是测试失败，是环境问题')
        process.exit(2)
    }
    const out = (r.stdout || '') + (r.stderr || '')
    return { code: r.status, out }
}

/**
 * 对地图副本做一次替换 → 跑脚本 → 断言期望的 exit code → 还原副本。
 * @param {ReturnType<typeof createSandbox>} box
 * @param {string} label
 * @param {(text: string) => string} mutate
 * @param {number} wantExit 期望的 exit code（0 或 1）
 */
function trial(box, label, mutate, wantExit) {
    const original = box.read(MAP)
    const changed = mutate(original)
    if (changed === original) {
        // 变异没生效 → 这一条什么也没验证，必须算失败（否则是恒真）
        check(label, false, '变异没匹配上任何内容（锚点失效），这一条等于没测')
        return
    }
    box.write(MAP, changed)
    let res
    try {
        res = runVerify(box)
    } finally {
        box.write(MAP, original)
    }
    const { code, out } = res

    if (code === wantExit) {
        check(label, true)
    } else {
        const tail = out.split('\n').filter((l) => /❌|FAIL=|未带锚点/.test(l)).slice(0, 3).join(' | ')
        check(label, false, `期望 exit=${wantExit}，实际 ${code}${tail ? '  输出: ' + tail : ''}`)
    }
}

console.log('=== 形态 J 故障注入（篡改项目地图副本，不改仓库文档）===\n')

const watch = watchRepo()
const box = createSandbox('form-j')
try {
    const original = box.read(MAP)

    // ── ⑤ 先确认基线是绿的 ──
    console.log('【基线】')
    {
        const { code, out } = runVerify(box)
        check('未篡改时 verify-map-forms 必须 exit 0', code === 0, out.split('\n').slice(-3).join(' | '))
        check('基线必须全部通过（FAIL=0）', /FAIL=0/.test(out), out.split('\n').filter((l) => /FAIL=/.test(l)).join(''))
    }

    // ── ★ 2026-11-17：锚点的行号**从地图动态读**，不再写死 ──
    //
    // 原来这里写死 `L2792` / `L6024` / `L3640` / `L4304`。后果：
    // 每次改 `index.js` 让行号漂移，这个脚本就整片失效 —— 实测一次改了 57 行，
    // 6 条用例全部匹配不上（`trial` 会报「变异没匹配上任何内容」，算失败，这点是对的），
    // 但要**手工改一遍脚本**才能继续用。
    //
    // 现在从地图当前内容里按「类型:锚点」查出它声称的行号，
    // 再针对那个行号做篡改。这样脚本**与行号解耦**，只依赖「地图里存在这一条」。
    function claimedOf(kind, anchor) {
        const re = new RegExp(`^L(\\d{3,5})\\s{2,}${kind}:${escapeRe(anchor)}(?:\\s{2,}|\\r?$)`, 'm')
        const m = original.match(re)
        return m ? { n: m[1], text: m[0] } : null
    }
    const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

    /** 把地图里某条锚点的行号改成指定值。返回新文本（找不到就原样返回）。 */
    function retarget(kind, anchor, newN) {
        const re = new RegExp(`^L(\\d{3,5})(\\s{2,}${escapeRe(kind + ':' + anchor)}(?:\\s{2,}|\\r?$))`, 'm')
        return original.replace(re, `L${newN}$2`)
    }

    const APPLY = claimedOf('fn', 'apply')
    const RHC = claimedOf('decl', 'runHealthCheck')
    const SE = claimedOf('lit', "'session/event'")
    const TR = claimedOf('lit', "'tools/result'")
    const FTB = claimedOf('fn', 'findTableById')

    // 缺任何一条都说明地图格式变了 —— 此时**不能静默跳过**，要显式失败
    for (const [name, got] of [['fn:apply', APPLY], ['decl:runHealthCheck', RHC], ["lit:'session/event'", SE], ["lit:'tools/result'", TR]]) {
        check(`地图里能找到 ${name}（否则本脚本无法工作）`, got !== null, '地图 §3.3 里没有这一条')
    }

    // ── ① 行号篡改 ──
    console.log('\n【① 行号改错 → 必须红】')
    trial(box,
        `L${APPLY?.n}（fn:apply）行号 +1`,
        () => retarget('fn', 'apply', Number(APPLY.n) + 1),
        1,
    )
    trial(box,
        `L${RHC?.n}（decl:runHealthCheck）行号 -1`,
        () => retarget('decl', 'runHealthCheck', Number(RHC.n) - 1),
        1,
    )
    // ⚠️ 2026-11-18 修：这里原本是 `+500`，**会撞上另一处真实注册**。
    //
    // `lit:'session/event'` 在 index.js 里**不唯一** —— 共有 2 处合法注册：
    //   · L3738  标记写入监听（assistant/message）
    //   · L4238  情绪录入监听（user/message）
    // 两者都写着 `safeOn('session/event', …`，所以「行号 +500」这一篡改
    // **恰好命中另一个真实位置**，`verify-map-forms` 判定仍然合法 → 注入幸存。
    //
    // 这不是被测代码的问题，是**故障注入自己的判据有缺陷**：
    // 它假设「改了行号就一定对不上」，而这个锚点全文不唯一。
    //
    // 改法：偏移改成 `+1`（下一行是 `try {`，肯定不含该字面量），
    // 对任何锚点都稳定生效，不依赖「附近没有同名注册」这种巧合。
    // 教训与 AGENTS.md「变异锚点必须唯一」同源 —— 这次是**目标行不唯一**。
    trial(box,
        `L${SE?.n}（lit:session/event）行号 +1`,
        () => retarget('lit', "'session/event'", Number(SE.n) + 1),
        1,
    )

    // ── ② 锚点篡改 ──
    console.log('\n【② 锚点改成不存在的符号 → 必须红】')
    trial(box,
        'fn:apply → fn:noSuchFunction',
        () => original.replace(new RegExp(`^L${APPLY.n}(\\s{2,}fn:apply)`, 'm'), `L${APPLY.n}$1x`).replace('fn:applyx', 'fn:noSuchFunction'),
        1,
    )
    trial(box,
        "lit:'tools/result' → lit:'tools/not-exist'",
        () => retarget('lit', "'tools/result'", TR.n).replace("lit:'tools/result'", "lit:'tools/not-exist'"),
        1,
    )

    // ── ③ 类型篡改：同一行换一个不成立的类型 ──
    console.log('\n【③ 锚点类型换错 → 必须红】')
    // `export function apply(...)` 用 decl: 该行不满足（不是 const/let/var 声明）
    trial(box,
        `L${APPLY?.n} 由 fn:apply 改成 decl:apply（类型不匹配）`,
        () => original.replace(new RegExp(`^(L${APPLY.n})(\\s{2,})fn:apply`, 'm'), `$1$2decl:apply`),
        1,
    )
    // `const runHealthCheck = () => {` 用 fn: 也能过（fn 同时认 const X = (）。
    // ⚠️ 这里**不能**期望 lit: 失败 —— 见下方「lit 天生弱」的说明。
    trial(box,
        `L${RHC?.n} 由 decl:runHealthCheck 改成 fn:runHealthCheck（fn 也认 const X = (，应仍绿）`,
        () => original.replace(new RegExp(`^(L${RHC.n})(\\s{2,})decl:runHealthCheck`, 'm'), `$1$2fn:runHealthCheck`),
        0,
    )

    // ── ③b lit 判据的边界：它只保证「该行出现这个字面量」，不保证「这是定义行」 ──
    //
    // ⚠️ 2026-11-17 实测记录的**已知弱点**，不要假装它更强：
    //   `lit:` 用 includes 判断，所以「把 decl:runHealthCheck 改成 lit:runHealthCheck」
    //   照样能过 —— 因为 `const runHealthCheck = ...` 这行确实包含字符串 runHealthCheck。
    //
    //   这是**刻意接受的取舍**，不是遗漏：
    //     · lit 的唯一用途是**事件名**（`'session/event'`、`'tools/result'`）。
    //       事件名没有「定义行」可言，只能验「该行出现这一串」；
    //     · 而事件名带引号（`'tools/result'`），普通行里不会碰巧出现，
    //       所以 lit 对**它实际服务的场景**是够强的；
    //     · 反例：用 lit 去守一个普通符号名，确实弱 —— 那就该用 fn/decl/call。
    //   → **约定：lit 只用于事件名这类引号字面量。** 这正写进了地图 §3.3 的格式说明。
    console.log('\n【③b lit 只服务事件名（已知取舍，不断言它为强判据）】')
    trial(box,
        'lit 用在事件名上：把 \'tools/result\' 改成 \'tools/other\' → 必须红（上面②已验证）',
        () => original.replace(new RegExp(`^(L${TR.n})(\\s{2,})lit:'tools/result'`, 'm'), `$1$2lit:'tools/other'`),
        1,
    )

    // ── ④ 盲区护栏：删掉锚点退回裸中文描述 ──
    console.log('\n【④ 删锚点退回裸描述 → 必须红（盲区护栏）】')
    trial(box,
        `L${FTB?.n} 删掉 fn:findTableById 锚点`,
        // ⚠️ 2026-11-18：正则里 `fn:findTableById\s*$` 改成 `fn:findTableById\b[\s\S]*?$`。
        //
        // 起因：这一行原来写成 `L4425  findTableById 定义`（没有 `fn:` 锚点，是盲区），
        // 我给它补成 `L4425  fn:findTableById            定义` —— 补对了，
        // 但这条故障注入的正则要求 `fn:findTableById` 后面**直接行尾**，
        // 于是「带中文描述」这种合法写法它匹配不上 → 报「变异没匹配上任何内容」。
        //
        // 也就是说：**修好了文档，反而让守卫自己红了。** 守卫的锚点写得太窄。
        // 现在允许锚点后面跟任意描述，只要 `fn:findTableById` 还在行首那一段里即可。
        () => original.replace(new RegExp(`^(L${FTB.n})\\s{2,}fn:findTableById\\b[\\s\\S]*?$`, 'm'), `$1  findTableById 定义`),
        1,
    )

    // ── ⑤ 收尾：副本还原 ──
    console.log('\n【收尾】')
    box.write(MAP, original)
    check('地图副本已还原', box.sha(MAP) === sha(original))

    {
        const { code, out } = runVerify(box)
        check('还原后再跑必须重新变绿（exit 0）', code === 0, out.split('\n').slice(-2).join(' | '))
    }
} finally {
    box.cleanup()
}

const after = watch.check()
check('真实仓库文件零改动（哈希前后一致）', after.ok, after.diffs.join(' | '))

console.log(`\n${fail === 0 ? '✅' : '❌'} 结果：PASS=${pass} FAIL=${fail}${bad.length ? ` 失败项: ${bad.join(', ')}` : ''}`)
process.exit(fail === 0 ? 0 : 1)
