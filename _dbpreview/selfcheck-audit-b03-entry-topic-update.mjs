/**
 * B03 回归：/entry/topic 校验与批量原子性；/entry/update 校验与事务化。
 *
 * ## 守的缺口
 *
 * ① `/entry/topic` 漏传 topic 字段 / 传非字符串会被 setTopic 当成清空；
 *    任意 topic 都不校验白名单；批量逐条写入，中途抛错时前面的条目已生效。
 * ② `/entry/update` 无任何有效字段、条目不存在都返回 ok:true；
 *    review 类型不受限；先 updateText 再 setReview，后者失败时正文已写入。
 * ③ R17-B03 口径统一：`/entry/topic` 批量不存在条目曾返回 400，与
 *    `/entry/update` 的 404 不一致；无 review 时传 `reviewNote` 曾被静默忽略。
 * ④ B03 复查（2026-12-29 代码审计复查 §3.1）：批量 404 修完后，单条
 *    `/entry/topic` 不存在条目仍落 400 —— setTopic 抛的普通 Error 没有
 *    NOT_FOUND code，路由 catch 映射不到。修复：setTopic 带上 code=NOT_FOUND，
 *    路由既有映射统一 404；「表不支持 topic」「坏表名」仍走普通 Error → 400。
 *
 * ## 怎么测（行为级，不碰真实记忆根）
 *
 * 从真实 `index.js` 源码抽取 normalizeEntryTopic / sanitizeTopic /
 * TOPIC_WHITELIST / parseId / requireTableForMutation 与两条路由的真实
 * handler，注入真实 `createDbStore(':memory:')`。全程内存库 + 系统临时目录，
 * 不访问 `D:\dsh-fatfishdream-memory`，不写 memory.db，不动 policy.md。
 *
 * ## 变异自证
 *
 * 在系统临时目录复制源码副本，分别把 9 处防线改回旧行为 / 撤掉，
 * 断言每次至少红 1 条；finally 清理副本，不留 `.mutbak`。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const PLUGIN = path.join(HERE, '..', 'dsh-fatfishdream-memory')
const INDEX_PATH = path.join(PLUGIN, 'index.js')
const STORE_PATH = path.join(PLUGIN, 'db-store.mjs')

const ROUTES = {
  update: '/api/dsh-memory/entry/update',
  topic: '/api/dsh-memory/entry/topic',
}

/** 大括号配对（跳过注释与字符串），避免按行/正则切坏函数体 */
function braceEnd(src, openIdx) {
  let depth = 0
  let state = 'code'
  let quote = ''
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]
    const next = src[i + 1]
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; i++; continue }
      if (ch === '/' && next === '*') { state = 'block'; i++; continue }
      if (ch === "'" || ch === '"' || ch === '`') { state = 'str'; quote = ch; continue }
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) return i
      }
    } else if (state === 'line') {
      if (ch === '\n') state = 'code'
    } else if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; i++ }
    } else if (state === 'str') {
      if (ch === '\\') { i++; continue }
      if (ch === quote) state = 'code'
    }
  }
  throw new Error('未找到闭合大括号')
}

function extractFunctionDecl(src, name) {
  const m = new RegExp(`^\\s*function ${name}\\s*\\(`, 'm').exec(src)
  if (!m) throw new Error(`找不到函数声明：${name}`)
  const open = src.indexOf('{', m.index)
  return src.slice(m.index, braceEnd(src, open) + 1)
}

/** 抽 `const NAME = [ ... ]` 的数组字面量 */
function extractConstArray(src, name) {
  const m = new RegExp(`const ${name} = \\[`, 'm').exec(src)
  if (!m) throw new Error(`找不到常量数组：${name}`)
  const open = src.indexOf('[', m.index)
  let depth = 0
  let state = 'code'
  let quote = ''
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    const next = src[i + 1]
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; i++; continue }
      if (ch === '/' && next === '*') { state = 'block'; i++; continue }
      if (ch === "'" || ch === '"' || ch === '`') { state = 'str'; quote = ch; continue }
      if (ch === '[') depth++
      else if (ch === ']') {
        depth--
        if (depth === 0) return src.slice(open, i + 1)
      }
    } else if (state === 'line') {
      if (ch === '\n') state = 'code'
    } else if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; i++ }
    } else if (state === 'str') {
      if (ch === '\\') { i++; continue }
      if (ch === quote) state = 'code'
    }
  }
  throw new Error(`常量数组未闭合：${name}`)
}

function extractRouteHandlerExpr(src, routePath) {
  const at = src.indexOf(`path: '${routePath}'`)
  if (at < 0) throw new Error(`找不到路由：${routePath}`)
  const handlerAt = src.indexOf('async (req, res) => {', at)
  if (handlerAt < 0) throw new Error(`找不到路由 handler：${routePath}`)
  const open = src.indexOf('{', handlerAt)
  return src.slice(handlerAt, braceEnd(src, open) + 1)
}

/** 用真实 dbStore 实例装载真实源码里的函数与路由 */
function buildRuntime(indexSrc, storeMod, dbStore) {
  const dbStoreExists = () => true
  const parseId = new Function(`${extractFunctionDecl(indexSrc, 'parseId')}\nreturn parseId`)()
  const findTableById = new Function(
    'dbStoreExists', 'dbStore',
    `${extractFunctionDecl(indexSrc, 'findTableById')}\nreturn findTableById`,
  )(dbStoreExists, dbStore)
  const requireTableForMutation = new Function(
    'assertTable',
    `${extractFunctionDecl(indexSrc, 'requireTableForMutation')}\nreturn requireTableForMutation`,
  )(storeMod.assertTable)
  const TOPIC_WHITELIST = new Function(
    `return ${extractConstArray(indexSrc, 'TOPIC_WHITELIST')}`,
  )()
  const sanitizeTopic = new Function(
    'TOPIC_WHITELIST',
    `${extractFunctionDecl(indexSrc, 'sanitizeTopic')}\nreturn sanitizeTopic`,
  )(TOPIC_WHITELIST)
  const normalizeEntryTopic = new Function(
    'sanitizeTopic', 'TOPIC_WHITELIST',
    `${extractFunctionDecl(indexSrc, 'normalizeEntryTopic')}\nreturn normalizeEntryTopic`,
  )(sanitizeTopic, TOPIC_WHITELIST)
  const json = (res, status, payload) => {
    res.status = status
    res.body = payload
    return res
  }
  const diag = () => {}
  const route = (routePath) => {
    const expr = extractRouteHandlerExpr(indexSrc, routePath)
    const handler = new Function(
      'readBody', 'requireTableForMutation', 'assertTable', 'findTableById',
      'parseId', 'diag', 'json', 'dbStore', 'dbStoreExists',
      'sanitizeTopic', 'TOPIC_WHITELIST', 'normalizeEntryTopic', 'rejectWhileMigrating',
      `return (${expr})`,
    )(
      async (req) => req.body,
      requireTableForMutation, storeMod.assertTable, findTableById,
      parseId, diag, json, dbStore, dbStoreExists,
      sanitizeTopic, TOPIC_WHITELIST, normalizeEntryTopic,
      () => false, // A03：窗口闸在沙箱里恒关（不测迁移窗口）
    )
    return async (body, method = 'POST') => {
      const res = { method, body }
      await handler(res, res)
      return res
    }
  }
  return { findTableById, requireTableForMutation, route }
}

/**
 * 故障注入副本：setReview 一开始就抛错（模拟「updateText 成功后 setReview 失败」）。
 * 副本在系统临时目录，不碰生产源码。
 */
async function createFaultStore(storeSrc) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b03-fault-'))
  try {
    for (const name of ['db-schema.mjs', 'scope-delete.mjs']) {
      fs.copyFileSync(path.join(PLUGIN, name), path.join(tmpDir, name))
    }
    const anchor = '  function setReview(table, id, review, note = null) {\n'
    if (storeSrc.split(anchor).length !== 2) throw new Error('注入故障锚点未命中或不唯一：setReview')
    const patched = storeSrc.replace(
      anchor,
      anchor + "    throw new Error('B03 注入故障：setReview 失败')\n",
    )
    fs.writeFileSync(path.join(tmpDir, 'db-store.mjs'), patched, 'utf8')
    const mod = await import(pathToFileURL(path.join(tmpDir, 'db-store.mjs')).href)
    return { mod, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) }
  } catch (error) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    throw error
  }
}

const snapshotLogs = (store, a, b) =>
  JSON.stringify([store.getById('logs', a) ?? null, store.getById('logs', b) ?? null])

/** 跑整套行为断言；返回逐条结果，供基线与变异共用 */
async function runSuite(indexSrc, storeMod, storeSrc) {
  const results = []
  const check = (name, ok, detail = '') => results.push({ name, ok: Boolean(ok), detail })

  const mk = () => {
    const store = storeMod.createDbStore(':memory:', {}, () => {})
    const rule = store.createEntry({ table: 'rules', scope: 'b03-proj', kind: 'pref', text: 'B03-RULES-ORIG' })
    const logA = store.appendLog('b03-proj', 'B03-LOGS-ORIG-A', { topic: '技术讨论' })
    const logB = store.appendLog('b03-proj', 'B03-LOGS-ORIG-B', { topic: '闲聊' })
    const profile = store.createEntry({ table: 'profile', text: 'B03-PROFILE-ORIG' })
    return { store, ruleId: rule.id, logAId: logA.id, logBId: logB.id, profileId: profile.id }
  }

  // ============================================================
  // ① /entry/topic 单条：显式字段 / 字符串 / 白名单 / 空串才清空
  // ============================================================
  {
    const { store, logAId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({ id: logAId, table: 'logs' })
    const row = store.getById('logs', logAId)
    check('/entry/topic 漏传 topic 字段 → 400，且不清空原 topic',
      res.status === 400 && /topic/.test(String(res.body?.error ?? '')) && row.topic === '技术讨论',
      `status=${res.status} err=${res.body?.error} topic=${row.topic}`)
    store.close()
  }
  for (const bad of [123, null, true, { x: 1 }]) {
    const { store, logAId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({ id: logAId, table: 'logs', topic: bad })
    const row = store.getById('logs', logAId)
    check(`/entry/topic topic 非字符串（${JSON.stringify(bad)}）→ 400 且不清空`,
      res.status === 400 && row.topic === '技术讨论',
      `status=${res.status} err=${res.body?.error} topic=${row.topic}`)
    store.close()
  }
  {
    // Object.hasOwn：只在原型上的 topic 不算显式字段
    const { store, logAId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const body = Object.create({ topic: '开发日志' })
    body.id = logAId
    body.table = 'logs'
    const res = await rt.route(ROUTES.topic)(body)
    const row = store.getById('logs', logAId)
    check('/entry/topic 只在原型上的 topic 不算显式字段 → 400 且不清空',
      res.status === 400 && row.topic === '技术讨论',
      `status=${res.status} err=${res.body?.error} topic=${row.topic}`)
    store.close()
  }
  for (const bad of ['不存在的分类', 'B03-TOPIC']) {
    const { store, logAId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({ id: logAId, table: 'logs', topic: bad })
    const row = store.getById('logs', logAId)
    check(`/entry/topic 非法 topic（${bad}）→ 400 且不清空`,
      res.status === 400 && /不在允许的/.test(String(res.body?.error ?? '')) && row.topic === '技术讨论',
      `status=${res.status} err=${res.body?.error} topic=${row.topic}`)
    store.close()
  }
  {
    const { store, ruleId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({ id: ruleId, table: 'rules', topic: '技术讨论' })
    const row = store.getById('rules', ruleId)
    check('/entry/topic 合法 topic → 200，只改 topic（正文/review 不动）',
      res.status === 200 && res.body?.ok === true && res.body?.table === 'rules' &&
      res.body?.id === ruleId && res.body?.to === '技术讨论' &&
      row.topic === '技术讨论' && row.text === 'B03-RULES-ORIG' && row.review == null,
      `status=${res.status} body=${JSON.stringify(res.body)} row=${JSON.stringify(row)}`)
    store.close()
  }
  {
    const { store, ruleId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({ id: ruleId, table: 'rules', topic: '开发日志 B03 补标签' })
    const row = store.getById('rules', ruleId)
    check('/entry/topic 与 /log 同口径：白名单前缀归一为合法分类',
      res.status === 200 && row.topic === '开发日志',
      `status=${res.status} topic=${row.topic}`)
    store.close()
  }
  {
    const { store, logAId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const ws = await rt.route(ROUTES.topic)({ id: logAId, table: 'logs', topic: '   ' })
    const wsRow = store.getById('logs', logAId)
    check('/entry/topic 空白串不算空串 → 400 且原 topic 保留',
      ws.status === 400 && wsRow.topic === '技术讨论',
      `status=${ws.status} topic=${wsRow.topic}`)
    const empty = await rt.route(ROUTES.topic)({ id: logAId, table: 'logs', topic: '' })
    const row = store.getById('logs', logAId)
    check('/entry/topic 空串 → 200 且清空 topic（正文不动）',
      empty.status === 200 && row.topic == null && row.text === 'B03-LOGS-ORIG-A',
      `status=${empty.status} body=${JSON.stringify(empty.body)} row=${JSON.stringify(row)}`)
    store.close()
  }
  // ---- ①a 单条：表不支持 topic → 400（不被 NOT_FOUND→404 映射误伤）----
  {
    const { store, profileId, logAId, logBId } = mk()
    const beforeLogs = snapshotLogs(store, logAId, logBId)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({ id: profileId, table: 'profile', topic: '技术讨论' })
    check('/entry/topic 单条表不支持 topic（profile）→ 400（普通 Error 不映射 404）',
      res.status === 400 && /没有 topic 列/.test(String(res.body?.error ?? '')),
      `status=${res.status} body=${JSON.stringify(res.body)}`)
    check('/entry/topic 单条表不支持 topic → profile 行零改动',
      store.getById('profile', profileId)?.text === 'B03-PROFILE-ORIG' &&
      snapshotLogs(store, logAId, logBId) === beforeLogs,
      `profile=${JSON.stringify(store.getById('profile', profileId))}`)
    store.close()
  }
  // ---- B03 复查（§3.1）：单条不存在条目曾落 400，与批量 404 不一致；----
  // ---- 修复后 setTopic 抛 code=NOT_FOUND，路由既有 catch 统一映射 404。----
  for (const table of ['logs', 'rules']) {
    const { store, logAId, logBId, ruleId } = mk()
    const beforeLogs = snapshotLogs(store, logAId, logBId)
    const beforeRule = store.getById('rules', ruleId)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({ id: 999999, table, topic: '技术讨论' })
    check(`/entry/topic 单条不存在 id（${table}）→ 404、ok:false、文案含「不存在」`,
      res.status === 404 && res.body?.ok === false &&
      Object.keys(res.body ?? {}).sort().join(',') === 'error,ok' &&
      /不存在/.test(String(res.body?.error ?? '')),
      `status=${res.status} body=${JSON.stringify(res.body)}`)
    check(`/entry/topic 单条不存在 id（${table}）→ 库中零改动`,
      snapshotLogs(store, logAId, logBId) === beforeLogs &&
      JSON.stringify(store.getById('rules', ruleId)) === JSON.stringify(beforeRule),
      `logs=${snapshotLogs(store, logAId, logBId)} rules=${JSON.stringify(store.getById('rules', ruleId))}`)
    store.close()
  }
  {
    // 核对批量 setTopics 错误形状不受单条 setTopic 改动影响（code / updated 仍在）。
    const { store } = mk()
    let err = null
    try { store.setTopics([{ id: 999999, table: 'logs', topic: '技术讨论' }]) } catch (e) { err = e }
    check('setTopics 不存在条目错误形状：code=NOT_FOUND、updated=false、文案含「不存在」',
      err !== null && err.code === 'NOT_FOUND' && err.updated === false &&
      /不存在/.test(String(err?.message ?? err)),
      err ? `msg=${err.message} code=${err.code} updated=${err.updated}` : '(未抛)')
    store.close()
  }

  // ============================================================
  // ② /entry/topic 批量：先全量校验，再事务写入（零部分写入）
  // ============================================================
  {
    const { store, logAId, logBId } = mk()
    const before = snapshotLogs(store, logAId, logBId)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({
      items: [
        { id: logAId, table: 'logs', topic: '开发日志' },
        { id: logBId, table: 'logs' },
      ],
    })
    check('/entry/topic 批量中一项漏 topic → 整批 400 且零写入',
      res.status === 400 && snapshotLogs(store, logAId, logBId) === before,
      `status=${res.status} err=${res.body?.error}`)
    store.close()
  }
  {
    const { store, logAId, logBId } = mk()
    const before = snapshotLogs(store, logAId, logBId)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({
      items: [
        { id: logAId, table: 'logs', topic: '开发日志' },
        { id: logBId, table: 'logs', topic: 123 },
      ],
    })
    check('/entry/topic 批量中一项 topic 非字符串 → 整批 400 且零写入',
      res.status === 400 && snapshotLogs(store, logAId, logBId) === before,
      `status=${res.status} err=${res.body?.error}`)
    store.close()
  }
  {
    const { store, logAId, logBId } = mk()
    const before = snapshotLogs(store, logAId, logBId)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({
      items: [
        { id: logAId, table: 'logs', topic: '开发日志' },
        { id: logBId, table: 'logs', topic: '不存在的分类' },
      ],
    })
    check('/entry/topic 批量中一项 topic 非法 → 整批 400 且零写入',
      res.status === 400 && snapshotLogs(store, logAId, logBId) === before,
      `status=${res.status} err=${res.body?.error}`)
    store.close()
  }
  {
    const { store, logAId, logBId } = mk()
    const before = snapshotLogs(store, logAId, logBId)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({
      items: [
        { id: logAId, table: 'logs', topic: '开发日志' },
        { id: 999999, table: 'logs', topic: '闲聊' },
      ],
    })
    check('/entry/topic 批量中一项 id 不存在 → 整批 404（与 /entry/update 同口径）且零写入',
      res.status === 404 && /不存在/.test(String(res.body?.error ?? '')) &&
      Object.keys(res.body ?? {}).sort().join(',') === 'error,ok' &&
      res.body?.ok === false &&
      snapshotLogs(store, logAId, logBId) === before,
      `status=${res.status} body=${JSON.stringify(res.body)}`)
    store.close()
  }
  {
    const { store, logAId, logBId, profileId } = mk()
    const before = snapshotLogs(store, logAId, logBId)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({
      items: [
        { id: logAId, table: 'logs', topic: '开发日志' },
        { id: profileId, table: 'profile', topic: '技术讨论' },
      ],
    })
    check('/entry/topic 批量中一项表不支持 topic → 整批 400 且零写入（事务回滚）',
      res.status === 400 && snapshotLogs(store, logAId, logBId) === before,
      `status=${res.status} err=${res.body?.error} after=${snapshotLogs(store, logAId, logBId)}`)
    store.close()
  }
  {
    const { store, logAId, logBId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({
      items: [
        { id: logAId, table: 'logs', topic: '开发日志' },
        { id: logBId, table: 'logs', topic: '技术讨论' },
      ],
    })
    const a = store.getById('logs', logAId)
    const b = store.getById('logs', logBId)
    check('/entry/topic 批量全部合法 → 200 且全部目标行生效',
      res.status === 200 && res.body?.total === 2 && res.body?.changed === 2 &&
      Array.isArray(res.body?.results) && res.body.results.length === 2 &&
      a?.topic === '开发日志' && b?.topic === '技术讨论' &&
      a?.text === 'B03-LOGS-ORIG-A' && b?.text === 'B03-LOGS-ORIG-B',
      `status=${res.status} body=${JSON.stringify(res.body)}`)
    store.close()
  }
  {
    const { store, logAId, logBId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.topic)({
      items: [
        { id: logAId, table: 'logs', topic: '' },
        { id: logBId, table: 'logs', topic: '技术讨论' },
      ],
    })
    const a = store.getById('logs', logAId)
    const b = store.getById('logs', logBId)
    check('/entry/topic 批量空串照常清空该条、其他条目正常写入',
      res.status === 200 && a?.topic == null && b?.topic === '技术讨论',
      `status=${res.status} a=${a?.topic} b=${b?.topic}`)
    store.close()
  }

  // ============================================================
  // ③ /entry/update：无有效字段 / 404 / review 类型 / 正常路径
  // ============================================================
  {
    const { store, ruleId } = mk()
    const before = JSON.stringify(store.getById('rules', ruleId))
    const rt = buildRuntime(indexSrc, storeMod, store)
    for (const body of [
      { id: ruleId, table: 'rules' },
      { id: ruleId, table: 'rules', text: '' },
      { id: ruleId, table: 'rules', text: '   ' },
    ]) {
      const res = await rt.route(ROUTES.update)(body)
      check(`/entry/update 无有效字段（text=${JSON.stringify(body.text)}）→ 400`,
        res.status === 400 && /没有可更新的字段/.test(String(res.body?.error ?? '')),
        `status=${res.status} err=${res.body?.error}`)
    }
    check('/entry/update 无有效字段 → 条目零改动',
      JSON.stringify(store.getById('rules', ruleId)) === before,
      store.getById('rules', ruleId) && JSON.stringify(store.getById('rules', ruleId)))
    store.close()
  }
  {
    const { store, ruleId } = mk()
    const before = JSON.stringify(store.getById('rules', ruleId))
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.update)({ id: ruleId, table: 'rules', text: 123 })
    check('/entry/update text 非字符串 → 400 且零改动',
      res.status === 400 && /text 必须是字符串/.test(String(res.body?.error ?? '')) &&
      JSON.stringify(store.getById('rules', ruleId)) === before,
      `status=${res.status} err=${res.body?.error}`)
    store.close()
  }
  {
    const { store } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.update)({ id: 999999, table: 'rules', text: 'B03-NEW' })
    check('/entry/update 不存在的 id（text）→ 404',
      res.status === 404 && /不存在/.test(String(res.body?.error ?? '')),
      `status=${res.status} err=${res.body?.error}`)
    const res2 = await rt.route(ROUTES.update)({ id: 999999, table: 'rules', review: 'retracted' })
    check('/entry/update 不存在的 id（仅 review）→ 404',
      res2.status === 404 && /不存在/.test(String(res2.body?.error ?? '')),
      `status=${res2.status} err=${res2.body?.error}`)
    store.close()
  }
  for (const bad of ['bogus', 123, '', true]) {
    const { store, ruleId } = mk()
    const before = JSON.stringify(store.getById('rules', ruleId))
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.update)({ id: ruleId, table: 'rules', review: bad })
    check(`/entry/update review 非法值（${JSON.stringify(bad)}）→ 400 且零改动`,
      res.status === 400 && JSON.stringify(store.getById('rules', ruleId)) === before,
      `status=${res.status} err=${res.body?.error} row=${JSON.stringify(store.getById('rules', ruleId))}`)
    store.close()
  }
  {
    const { store, ruleId } = mk()
    const before = JSON.stringify(store.getById('rules', ruleId))
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.update)({
      id: ruleId, table: 'rules', review: 'retracted', reviewNote: 123,
    })
    check('/entry/update reviewNote 非字符串 → 400 且零改动',
      res.status === 400 && JSON.stringify(store.getById('rules', ruleId)) === before,
      `status=${res.status} err=${res.body?.error}`)
    store.close()
  }
  for (const reviewNote of ['B03 无 review', null]) {
    for (const extra of [{}, { text: 'B03-TEXT-REVIEW-NOTE' }]) {
      const { store, ruleId } = mk()
      const before = JSON.stringify(store.getById('rules', ruleId))
      const rt = buildRuntime(indexSrc, storeMod, store)
      const body = { id: ruleId, table: 'rules', reviewNote, ...extra }
      const res = await rt.route(ROUTES.update)(body)
      check(`/entry/update 无 review 字段传 reviewNote=${JSON.stringify(reviewNote)}` +
        `${extra.text ? '（含 text）' : ''} → 明确 400 且零改动`,
      res.status === 400 && /reviewNote/.test(String(res.body?.error ?? '')) &&
      JSON.stringify(store.getById('rules', ruleId)) === before,
      `status=${res.status} err=${res.body?.error} row=${JSON.stringify(store.getById('rules', ruleId))}`)
      store.close()
    }
  }
  {
    const { store, ruleId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.update)({
      id: ruleId, table: 'rules', review: 'retracted', reviewNote: 'B03 备注',
    })
    const row = store.getById('rules', ruleId)
    check('/entry/update 仅 review → 200，review/note 写入且正文不动',
      res.status === 200 && res.body?.ok === true && res.body?.id === ruleId &&
      res.body?.table === 'rules' && row.review === 'retracted' &&
      row.review_note === 'B03 备注' && row.text === 'B03-RULES-ORIG',
      `status=${res.status} row=${JSON.stringify(row)}`)
    const cleared = await rt.route(ROUTES.update)({ id: ruleId, table: 'rules', review: null })
    const row2 = store.getById('rules', ruleId)
    check('/entry/update review=null 照常清空 review/review_note',
      cleared.status === 200 && row2.review == null && row2.review_note == null,
      `status=${cleared.status} row=${JSON.stringify(row2)}`)
    store.close()
  }
  {
    const { store, ruleId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.update)({
      id: ruleId, table: 'rules', text: '  B03-RULES-NEW  ',
    })
    const row = store.getById('rules', ruleId)
    check('/entry/update 仅 text → 200，trim 后写入并标 review=edited（原契约）',
      res.status === 200 && res.body?.ok === true && res.body?.entry?.text === 'B03-RULES-NEW' &&
      row.text === 'B03-RULES-NEW' && row.review === 'edited',
      `status=${res.status} row=${JSON.stringify(row)}`)
    store.close()
  }
  {
    const { store, ruleId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.update)({
      id: ruleId, table: 'rules', text: 'B03-RULES-BOTH', review: 'retracted', reviewNote: 'B03 同写',
    })
    const row = store.getById('rules', ruleId)
    check('/entry/update text+review 同写 → 200，正文与 review 同时生效',
      res.status === 200 && row.text === 'B03-RULES-BOTH' &&
      row.review === 'retracted' && row.review_note === 'B03 同写',
      `status=${res.status} row=${JSON.stringify(row)}`)
    store.close()
  }

  // ============================================================
  // ④ /entry/update 事务性：updateText 成功后 setReview 失败整体回滚
  // ============================================================
  {
    // 前提自证：logs 单独 updateText 会成功，单独 setReview 会失败
    const pre = storeMod.createDbStore(':memory:', {}, () => {})
    const preId = pre.appendLog('b03-proj', 'B03-PRE-ORIG').id
    const upd = pre.updateText('logs', preId, 'B03-PRE-NEW')
    check('前提：logs 单独 updateText 成功（第一步本会生效）',
      upd.ok === true && pre.getById('logs', preId)?.text === 'B03-PRE-NEW',
      JSON.stringify(pre.getById('logs', preId)))
    let reviewErr = null
    try { pre.setReview('logs', preId, 'retracted') } catch (e) { reviewErr = e }
    check('前提：logs 单独 setReview 失败（第二步会抛错）',
      reviewErr !== null && /不支持 setReview/.test(String(reviewErr?.message ?? reviewErr)),
      reviewErr ? reviewErr.message : '(没抛)')
    pre.close()
  }
  {
    const { store, logAId } = mk()
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.update)({
      id: logAId, table: 'logs', text: 'B03-LOGS-NEW', review: 'retracted',
    })
    const row = store.getById('logs', logAId)
    check('/entry/update updateText 成功而 setReview 失败（logs 无 review 列）→ 400 且正文回滚',
      res.status === 400 && row.text === 'B03-LOGS-ORIG-A' && row.topic === '技术讨论',
      `status=${res.status} err=${res.body?.error} row=${JSON.stringify(row)}`)
    store.close()
  }
  {
    // 真正的注入故障：setReview 第一个语句就抛错
    const fault = await createFaultStore(storeSrc)
    try {
      const fsStore = fault.mod.createDbStore(':memory:', {}, () => {})
      const id = fsStore.createEntry({
        table: 'rules', scope: 'b03-proj', kind: 'pref', text: 'B03-INJECT-ORIG',
      }).id
      let err = null
      try {
        fsStore.updateEntry('rules', id, { text: 'B03-INJECT-NEW', review: 'retracted' })
      } catch (e) { err = e }
      const row = fsStore.getById('rules', id)
      check('注入故障：updateText 成功后 setReview 抛错 → 同事务回滚，正文不部分生效',
        err !== null && /B03 注入故障/.test(String(err?.message ?? err)) &&
        row?.text === 'B03-INJECT-ORIG',
        `err=${err ? err.message : '(未抛)'} row=${JSON.stringify(row)}`)
      fsStore.close()
    } finally {
      fault.cleanup()
    }
  }

  return results
}

// ============================================================
// 基线：真实源码
// ============================================================
const realIndexSrc = fs.readFileSync(INDEX_PATH, 'utf8')
const realStoreSrc = fs.readFileSync(STORE_PATH, 'utf8')
const realStoreMod = await import(pathToFileURL(STORE_PATH).href)

let pass = 0
let fail = 0
const report = (label, results) => {
  for (const r of results) {
    if (r.ok) pass++
    else fail++
    if (!r.ok) console.log(`  ❌ [${label}] ${r.name}${r.detail ? '  ← ' + r.detail : ''}`)
  }
  const reds = results.filter((r) => !r.ok)
  console.log(`  ${label}：PASS=${results.length - reds.length} / FAIL=${reds.length} / TOTAL=${results.length}`)
  return reds
}

console.log('\n=== B03 行为级回归（真实源码 + 内存 SQLite） ===\n')
const baseline = await runSuite(realIndexSrc, realStoreMod, realStoreSrc)
report('基线', baseline)

// ============================================================
// 变异自证：系统临时目录源码副本，finally 清理，无 .mutbak 残留
// ============================================================
function replaceOnce(src, from, to) {
  const n = src.split(from).length - 1
  if (n !== 1) throw new Error(`变异锚点命中 ${n} 处（要求唯一）：${from.slice(0, 80)}`)
  return src.replace(from, to)
}

function mutateFunction(src, name, replacement) {
  const old = extractFunctionDecl(src, name)
  return replaceOnce(src, old, replacement)
}

const MUTATIONS = [
  {
    id: 'M1',
    label: 'normalizeEntryTopic 退回旧行为（漏传/非字符串=清空、不校验白名单）',
    file: 'index',
    apply: (src) => mutateFunction(src, 'normalizeEntryTopic',
      "  function normalizeEntryTopic(raw, hasField) {\n" +
      "    return { topic: typeof raw === 'string' && raw.trim() !== '' ? raw : null }\n" +
      "  }"),
  },
  {
    id: 'M2',
    label: '批量路由退回逐条 setTopic（无事务，部分写入）',
    file: 'index',
    apply: (src) => replaceOnce(src,
      '              const results = dbStore.setTopics(validated)\n',
      '              const results = []\n' +
      '              for (const it of validated) {\n' +
      '                results.push({ ...dbStore.setTopic(it.table, it.id, it.topic), table: it.table })\n' +
      '              }\n'),
  },
  {
    id: 'M3',
    label: 'setTopics 去掉事务（存在性预检后才写，仍可能部分生效）',
    file: 'store',
    apply: (src) => replaceOnce(src,
      '    return withFtsTransaction(applyAll)',
      '    return applyAll(open())'),
  },
  {
    id: 'M4',
    label: '/entry/update 去掉「无有效字段 400」守卫',
    file: 'index',
    apply: (src) => replaceOnce(src,
      '            if (!hasReview && text === \'\') {\n' +
      '              return json(res, 400, { ok: false, error: \'没有可更新的字段（需要非空 text 或 review）\' })\n' +
      '            }\n',
      '            // M4：守卫已撤\n'),
  },
  {
    id: 'M5',
    label: '/entry/update 不把 NOT_FOUND 映射为 404（退回 400）',
    file: 'index',
    apply: (src) => replaceOnce(src,
      "            diag('entry-updated', { id, table })\n" +
      "            json(res, 200, { ok: true, id, table, entry: dbStore.getById(table, id) })\n" +
      "          } catch (error) {\n" +
      '            if (error?.code === \'NOT_FOUND\') {\n' +
      '              return json(res, 404, { ok: false, error: String(error?.message ?? error) })\n' +
      '            }\n',
      "            diag('entry-updated', { id, table })\n" +
      "            json(res, 200, { ok: true, id, table, entry: dbStore.getById(table, id) })\n" +
      "          } catch (error) {\n" +
      '            // M5：404 映射已撤\n'),
  },
  {
    id: 'M6',
    label: '/entry/update 去掉 review 类型限制',
    file: 'index',
    apply: (src) => replaceOnce(src,
      '            if (hasReview && !(body.review === null || body.review === \'edited\' || body.review === \'retracted\')) {\n' +
      '              return json(res, 400, { ok: false, error: \'review 只能是 null / edited / retracted\' })\n' +
      '            }\n',
      '            // M6：review 类型守卫已撤\n'),
  },
  {
    id: 'M7',
    label: 'updateEntry 去掉事务（updateText 先提交，setReview 失败留下部分写）',
    file: 'store',
    apply: (src) => replaceOnce(src,
      '    return withFtsTransaction(writeBoth)',
      '    return writeBoth(open())'),
  },
  {
    id: 'M8',
    label: '/entry/topic 批量不存在条目退回 400（撤掉 NOT_FOUND→404 映射）',
    file: 'index',
    apply: (src) => replaceOnce(src,
      "            if (error?.code === 'NOT_FOUND') {\n" +
      "              return json(res, 404, { ok: false, error: String(error?.message ?? error) })\n" +
      "            }\n" +
      "            json(res, 400, { ok: false, error: String(error?.message ?? error) })\n" +
      "          }\n" +
      "        },\n" +
      "      },\n" +
      "      {\n" +
      "        // 停用 / 启用 / 恢复删除。",
      "            json(res, 400, { ok: false, error: String(error?.message ?? error) })\n" +
      "          }\n" +
      "        },\n" +
      "      },\n" +
      "      {\n" +
      "        // 停用 / 启用 / 恢复删除。"),
  },
  {
    id: 'M9',
    label: '/entry/update 恢复无 review 时 reviewNote 静默忽略',
    file: 'index',
    apply: (src) => replaceOnce(src,
      "            if (!hasReview && Object.hasOwn(body, 'reviewNote')) {\n" +
      "              return json(res, 400, { ok: false, error: 'reviewNote 只能在同时提供 review 时使用' })\n" +
      "            }\n",
      "            // M9：无 review 时 reviewNote 静默忽略\n"),
  },
  {
    id: 'M10',
    label: 'setTopic 不存在条目撤掉 NOT_FOUND code（单条 404 退回 400）',
    file: 'store',
    apply: (src) => replaceOnce(src,
      "      const error = new Error(`条目不存在（${t}#${id}，setTopic 未更新任何行）`)\n" +
      "      error.code = 'NOT_FOUND'\n" +
      "      error.updated = false\n" +
      "      throw error\n",
      "      throw new Error(`条目不存在（${t}#${id}，setTopic 未更新任何行）`)\n"),
  },
]

console.log('\n=== 变异自证（每次红 ≥1 条） ===\n')
let mutationFail = 0
for (const mu of MUTATIONS) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b03-mutation-'))
  try {
    // 复制源码副本（含 db-store 的本地依赖），变异落在副本上，不动生产文件
    for (const name of ['index.js', 'db-store.mjs', 'db-schema.mjs', 'scope-delete.mjs']) {
      fs.copyFileSync(path.join(PLUGIN, name), path.join(tmpDir, name))
    }
    const target = path.join(tmpDir, mu.file === 'index' ? 'index.js' : 'db-store.mjs')
    const mutated = mu.apply(fs.readFileSync(target, 'utf8'))
    fs.writeFileSync(target, mutated, 'utf8')

    let mod = realStoreMod
    let storeSrcForSuite = realStoreSrc
    if (mu.file === 'store') {
      mod = await import(pathToFileURL(path.join(tmpDir, 'db-store.mjs')).href + `?mu=${mu.id}`)
      storeSrcForSuite = mutated
    }
    const results = await runSuite(
      fs.readFileSync(path.join(tmpDir, 'index.js'), 'utf8'),
      mod,
      storeSrcForSuite,
    )
    const reds = results.filter((r) => !r.ok)
    const ok = reds.length >= 1
    if (!ok) mutationFail++
    console.log(`  ${ok ? '✅' : '❌'} ${mu.id} ${mu.label}：红 ${reds.length}/${baseline.length}` +
      (reds.length ? ` —— ${reds.slice(0, 4).map((r) => r.name).join('；')}` : '（全绿 = 断言恒真，变异无效）'))
    if (reds.length) console.log(`      首条红详情：${reds[0].name} ← ${reds[0].detail}`)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

console.log(`\nTOTAL=${pass + fail} PASS=${pass} FAIL=${fail} MUTATION_FAIL=${mutationFail}\n`)
if (fail > 0 || mutationFail > 0 || baseline.length === 0) process.exit(1)
