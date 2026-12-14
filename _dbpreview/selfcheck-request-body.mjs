/**
 * 回归：请求体闸门 `interpretRequestBody`（2026-12-11 新增）
 *
 * ## 守的缺口
 *
 * `readBody` 是「外部输入进插件」的唯一闸门。此前它有两个未覆盖的行为：
 *   ① 请求体**无体积上限** —— 超大 body 会撑内存/写库；
 *   ② 坏 JSON / 非对象 body 由 handler 取字段时抛 TypeError → **500**（应 4xx）。
 *
 * 2026-12-11 修完把「限长 + parseJson + 必须是对象」抽成顶层纯函数
 * `interpretRequestBody`，本脚本直接喂 Buffer 覆盖这些分支。
 *
 * ## 断言清单（8 条）
 *   1. MAX_REQUEST_BODY_BYTES === 8 MB
 *   2. 合法 JSON 对象 → 原样返回
 *   3. 带 BOM 的合法 JSON → parseJson 兜住
 *   4. 空 body（无内容）→ 空对象 {}
 *   5. 坏 JSON → 抛「不是合法 JSON」
 *   6. 标量 JSON（123）→ 抛「必须是 JSON 对象」
 *   7. null JSON → 抛「必须是 JSON 对象」
 *   8. 超 maxBytes（含自定义上限）→ 抛「请求体过大」
 *
 * ⚠️ 「改坏必红」由 `faultinject-request-body.mjs` 验证（删限长 / 删对象校验 → 本脚本变红）。
 */
import assert from 'node:assert'
import { MAX_REQUEST_BODY_BYTES, interpretRequestBody } from '../dsh-fatfishdream-memory/index.js'

let pass = 0
let fail = 0
const check = (name, ok, detail) => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}${ok || !detail ? '' : '  ← ' + detail}`)
}
const throwsWith = (fn, kw) => {
  try {
    fn()
    return { ok: false, detail: '没有抛错' }
  } catch (e) {
    return { ok: String(e?.message ?? e).includes(kw), detail: String(e?.message ?? e) }
  }
}

check('MAX_REQUEST_BODY_BYTES === 8 MB', MAX_REQUEST_BODY_BYTES === 8 * 1024 * 1024, String(MAX_REQUEST_BODY_BYTES))

{
  const r = interpretRequestBody(Buffer.from('{"a":1}', 'utf8'))
  check('合法 JSON 对象 → 原样返回', JSON.stringify(r) === '{"a":1}', JSON.stringify(r))
}
{
  const r = interpretRequestBody(Buffer.from('\uFEFF{"b":2}', 'utf8'))
  check('带 BOM 的合法 JSON → 解析成功', JSON.stringify(r) === '{"b":2}', JSON.stringify(r))
}
{
  const r = interpretRequestBody(Buffer.alloc(0))
  check('空 body → 空对象 {}', r && typeof r === 'object' && Object.keys(r).length === 0, JSON.stringify(r))
}
{
  const t = throwsWith(() => interpretRequestBody(Buffer.from('not json', 'utf8')), '不是合法 JSON')
  check('坏 JSON → 抛「不是合法 JSON」', t.ok, t.detail)
}
{
  const t = throwsWith(() => interpretRequestBody(Buffer.from('123', 'utf8')), '必须是 JSON 对象')
  check('标量 JSON(123) → 抛「必须是 JSON 对象」', t.ok, t.detail)
}
{
  const t = throwsWith(() => interpretRequestBody(Buffer.from('null', 'utf8')), '必须是 JSON 对象')
  check('null JSON → 抛「必须是 JSON 对象」', t.ok, t.detail)
}
{
  // ★ 2026-12-14（Y7，攻击测试发现）：**数组必须被拒**。
  //
  // 补这条之前，判据只有 `typeof parsed !== 'object'`，而 `typeof [] === 'object'`，
  // 所以 `[]` / `[1,2,3]` 被当成合法请求体放行 —— 攻击测试实测确认。
  //
  // ⚠️ 这条断言的判据不能只写「抛错就行」：空数组 `[]` 与对象 `{}` 在
  // JSON 里只差一个符号，若哪天有人把判据写成「长度 > 0 才拒」，
  // 空数组会重新漏过去。所以**两种都要测**。
  for (const raw of ['[]', '[1,2,3]', '[{"k":"v"}]']) {
    const t = throwsWith(() => interpretRequestBody(Buffer.from(raw, 'utf8')), '必须是 JSON 对象')
    check(`数组 JSON ${raw} → 抛「必须是 JSON 对象」`, t.ok, t.detail)
  }
}
{
  const t = throwsWith(() => interpretRequestBody(Buffer.from('{"x":1}', 'utf8'), 5), '请求体过大')
  check('超过 maxBytes（自定义 5）→ 抛「请求体过大」', t.ok, t.detail)
}
{
  // 真实 8MB+1 也拦住（体积上限的正面证据）
  const big = Buffer.alloc(MAX_REQUEST_BODY_BYTES + 1)
  const t = throwsWith(() => interpretRequestBody(big), '请求体过大')
  check('真实 8MB+1 → 抛「请求体过大」', t.ok, t.detail)
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
