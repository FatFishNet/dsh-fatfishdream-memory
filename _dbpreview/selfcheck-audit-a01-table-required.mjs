/**
 * A01 + R06 回归：四表同号 id 下强制显式 table、消除按 id 猜表、review/restore 修复；
 * `/memory` 命令 handler 最外层 try/catch 兜底（所有异常变 `{kind:'error', text}` 不抛）。
 *
 * ## 守的缺口
 *
 * 四张表 `profile/rules/emotion/logs` 的 id 各自独立编号；旧实现
 * `findTableById` 按 `profile→rules→emotion→logs` 取第一个命中，写/删/状态/
 * 分类/审阅路由可不传 table，可能改/删错表（前三张是物理删除）。
 * `/memory review restore` 只清 `review`，不清 `status='deleted'`；
 * `logs` 没有 review 列却未被显式拒绝。
 *
 * ## 怎么测（行为级，不碰真实记忆根）
 *
 * 从真实 `index.js` 源码抽取 `findTableById` / `requireTableForMutation` /
 * `parseId` / `/memory` 命令 handler / 四条 `/entry/*` 路由 handler，
 * 注入真实 `createDbStore(':memory:')` 调用。全程系统临时目录 + 内存库，
 * 不访问 `D:\dsh-fatfishdream-memory`，不写 memory.db，不动 policy.md。
 *
 * ## 变异自证
 *
 * 在系统临时目录复制源码副本，分别把 5 处 A01 防线 + R06 的 handler try/catch 改回旧行为，
 * 断言每次至少红 1 条；finally 清理副本，不留 `.mutbak`。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createDbStore } from '../dsh-fatfishdream-memory/db-store.mjs'

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const PLUGIN = path.join(HERE, '..', 'dsh-fatfishdream-memory')
const INDEX_PATH = path.join(PLUGIN, 'index.js')
const STORE_PATH = path.join(PLUGIN, 'db-store.mjs')

const TABLES = ['profile', 'rules', 'emotion', 'logs']
const ROUTES = {
  update: '/api/dsh-memory/entry/update',
  delete: '/api/dsh-memory/entry/delete',
  status: '/api/dsh-memory/entry/status',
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

/** 抽 `const NAME = [ ... ]` 的数组字面量（B03 起 /entry/topic 也走白名单） */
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

function extractCommandHandlerExpr(src) {
  const at = src.indexOf("name: 'memory'")
  if (at < 0) throw new Error("找不到 /memory 命令注册")
  const handlerAt = src.indexOf('async handler(invocation) {', at)
  if (handlerAt < 0) throw new Error('找不到 /memory 命令 handler')
  const open = src.indexOf('{', handlerAt)
  const body = src.slice(open, braceEnd(src, open) + 1)
  return `async (invocation) => ${body}`
}

/** 用真实 dbStore 实例装载真实源码里的函数与路由 */
function buildRuntime(indexSrc, storeMod, dbStore, opts = {}) {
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
  // R06：记下真实 handler 的 diag 调用，用来区分「handler 自己兜住」与「测试外壳捕获 THROW」
  const diagCalls = []
  const diag = (tag, detail) => diagCalls.push({ tag, detail })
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
  const cmdExpr = extractCommandHandlerExpr(indexSrc)
  // R17/A06：/memory append 成功写库后走 recordTurnLogWrite；夹具注入真实入口与 Map。
  const SESSION_ID_MAX_LEN = Number(/const SESSION_ID_MAX_LEN = (\d+)/.exec(indexSrc)?.[1] ?? NaN)
  const SESSION_STATE_LIMIT = Number(/const SESSION_STATE_LIMIT = (\d+)/.exec(indexSrc)?.[1] ?? NaN)
  const isValidSessionId = new Function(
    'SESSION_ID_MAX_LEN',
    `${extractFunctionDecl(indexSrc, 'isValidSessionId')}\nreturn isValidSessionId`,
  )(SESSION_ID_MAX_LEN)
  const capSessionMap = new Function(
    `${extractFunctionDecl(indexSrc, 'capSessionMap')}\nreturn capSessionMap`,
  )()
  const recordTurnLogWrite = new Function(
    'diag',
    `${extractFunctionDecl(indexSrc, 'recordTurnLogWrite')}\nreturn recordTurnLogWrite`,
  )(diag)
  const command = new Function(
    'dbStoreExists', 'dbStore', 'findTableById', 'requireTableForMutation',
    'assertTable', 'localDay', 'store', 'healthLine', 'diag', 'parseId',
    'migratingWindow', 'noteMigrateWindowWrite', 'recordTurnLogWrite',
    'currentTurn', 'turnActivity', 'turnLogWrites',
    'isValidSessionId', 'capSessionMap', 'SESSION_STATE_LIMIT',
    `return (${cmdExpr})`,
  )(
    dbStoreExists, dbStore, findTableById, requireTableForMutation,
    storeMod.assertTable, opts.localDay ?? (() => '2026-12-27'),
    opts.store ?? { overview: async () => ({}) },
    opts.healthLine ?? (() => ''), diag, parseId,
    false, () => false, // A03：窗口闸恒关 + 重放账 stub
    recordTurnLogWrite, new Map(), new Map(), new Map(),
    isValidSessionId, capSessionMap, SESSION_STATE_LIMIT,
  )
  return {
    findTableById,
    requireTableForMutation,
    diagCalls,
    route,
    command: async (raw) => {
      try {
        return await command({ rawInput: raw, agent: {} })
      } catch (error) {
        return { kind: 'error', text: 'THROW:' + String(error?.message ?? error) }
      }
    },
  }
}

/** 四表同号 id=1 的夹具 */
function makeFixture(storeMod) {
  const store = storeMod.createDbStore(':memory:', {}, () => {})
  const p = store.createEntry({ table: 'profile', text: 'A01-PROFILE-1' })
  const r = store.createEntry({ table: 'rules', scope: 'a01-proj', text: 'A01-RULES-1' })
  const e = store.recordEmotion({ kind: 'joy', evidence: 'A01', text: 'A01-EMOTION-1' })
  const l = store.appendLog('a01-proj', 'A01-LOGS-1')
  if ([p, r, l].some((x) => x.id !== 1)) {
    throw new Error(`夹具 id 不是 1：${JSON.stringify({ p, r, l })}`)
  }
  return { store, ids: { profile: p.id, rules: r.id, emotion: e.id, logs: l.id } }
}

const snapshot = (store) => JSON.stringify(TABLES.map((t) => [t, store.getById(t, 1) ?? null]))

/** 跑整套行为断言；返回逐条结果，供基线与变异共用 */
async function runSuite(indexSrc, storeMod) {
  const results = []
  const check = (name, ok, detail = '') => results.push({ name, ok: Boolean(ok), detail })
  const callRoute = async (rt) => {
    const res = { method: 'POST' }
    await rt.handler(res, res)
    return res
  }

  // ---------- ① findTableById 歧义 / 唯一 / 无命中 ----------
  {
    const { store } = makeFixture(storeMod)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const found = rt.findTableById(1)
    check('findTableById 歧义返回 ambiguous=true 且列出四表',
      found.ambiguous === true && found.table === null &&
      JSON.stringify(found.tables) === JSON.stringify(TABLES),
      JSON.stringify(found))
    store.close()
  }
  {
    const solo = storeMod.createDbStore(':memory:', {}, () => {})
    solo.createEntry({ table: 'rules', scope: 'a01-proj', text: 'A01-SOLO-RULES' })
    const rt = buildRuntime(indexSrc, storeMod, solo)
    const found = rt.findTableById(1)
    check('findTableById 唯一命中返回单表且 ambiguous=false',
      found.ambiguous === false && found.table === 'rules' &&
      JSON.stringify(found.tables) === JSON.stringify(['rules']),
      JSON.stringify(found))
    check('findTableById 无命中返回 table=null / tables=[] / ambiguous=false',
      JSON.stringify(rt.findTableById(999)) === JSON.stringify({ table: null, tables: [], ambiguous: false }),
      JSON.stringify(rt.findTableById(999)))
    solo.close()
  }

  // ---------- ② /memory show 歧义提示与显式表 ----------
  {
    const { store } = makeFixture(storeMod)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const ambiguous = await rt.command('show 1')
    check('/memory show 裸 id 歧义：报错并列出全部候选表、不误展示',
      ambiguous.kind === 'error' && TABLES.every((t) => ambiguous.text.includes(t)) &&
      !ambiguous.text.includes('表=profile'),
      JSON.stringify(ambiguous))
    const explicit = await rt.command('show rules:1')
    check('/memory show 显式 table:id 正常展示目标表',
      explicit.kind === 'success' && explicit.text.includes('表=rules  status=active') &&
      explicit.text.includes('A01-RULES-1'),
      JSON.stringify(explicit))
    check('/memory show 不存在的显式表+id 报找不到',
      (await rt.command('show rules:999')).kind === 'error')
    store.close()
  }

  // ---------- ③ /memory emotions 输出带 emotion 表名 ----------
  {
    const { store } = makeFixture(storeMod)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const out = await rt.command('emotions')
    const lines = String(out.text ?? '').split('\n')
    const emotionLines = lines.filter((l) => l.includes('A01-EMOTION-1'))
    check('/memory emotions 输出每条带 emotion 表名（emotion#id）',
      out.kind === 'success' && emotionLines.length === 1 && /^emotion#\d+ /.test(emotionLines[0]),
      JSON.stringify(emotionLines))
    check('/memory emotions 修正提示用 table:id 语法',
      out.text.includes('/memory review emotion:<id>'))
    store.close()
  }

  // ---------- ④ 四类写/删/状态/分类路由：缺 table / 非法 table / 显式 table ----------
  for (const key of ['update', 'delete', 'status', 'topic']) {
    const pathKey = ROUTES[key]
    const validBody = key === 'status' ? { id: 1, status: 'stale' }
      : key === 'topic' ? { id: 1, table: 'logs', topic: '技术讨论' }
        : { id: 1, text: 'A01-BODY-CHANGED' }

    // 缺 table
    {
      const { store } = makeFixture(storeMod)
      const before = snapshot(store)
      const rt = buildRuntime(indexSrc, storeMod, store)
      const body = { ...validBody }
      delete body.table
      const res = await rt.route(pathKey)(body)
      check(`${pathKey} 缺 table → 400 且四表零改动`,
        res.status === 400 && /必须指定 table/.test(String(res.body?.error ?? '')) && snapshot(store) === before,
        `status=${res.status} err=${res.body?.error}`)
      store.close()
    }
    // 非法 table（含 archive 与未知表名）
    for (const bad of ['archive', 'bogus', 123]) {
      const { store } = makeFixture(storeMod)
      const before = snapshot(store)
      const rt = buildRuntime(indexSrc, storeMod, store)
      const res = await rt.route(pathKey)({ ...validBody, table: bad })
      check(`${pathKey} 非法 table=${String(bad)} → 400 且四表零改动`,
        res.status === 400 && snapshot(store) === before,
        `status=${res.status} err=${res.body?.error}`)
      store.close()
    }
    // 显式 table + id：只改目标表
    {
      const { store } = makeFixture(storeMod)
      const beforeByTable = Object.fromEntries(TABLES.map((t) => [t, JSON.stringify(store.getById(t, 1))]))
      const rt = buildRuntime(indexSrc, storeMod, store)
      const target = key === 'topic' ? 'logs' : 'rules'
      const res = await rt.route(pathKey)({ ...validBody, table: target })
      const afterByTable = Object.fromEntries(TABLES.map((t) => [t, JSON.stringify(store.getById(t, 1))]))
      const untouched = TABLES.filter((t) => t !== target).every((t) => beforeByTable[t] === afterByTable[t])
      let targetOk = false
      if (key === 'update') targetOk = store.getById('rules', 1)?.text === 'A01-BODY-CHANGED'
      else if (key === 'delete') targetOk = store.getById('rules', 1) === undefined
      else if (key === 'status') targetOk = store.getById('rules', 1)?.status === 'stale'
      else targetOk = store.getById('logs', 1)?.topic === '技术讨论'
      check(`${pathKey} 显式 table=${target} → 只改目标表（其余三表未动）`,
        res.status === 200 && targetOk && untouched,
        `status=${res.status} err=${res.body?.error}`)
      store.close()
    }
  }

  // ---------- ⑤ /entry/delete 按表分流：profile/rules/emotion 物理删，logs 软删 ----------
  for (const t of ['profile', 'rules', 'emotion', 'logs']) {
    const { store } = makeFixture(storeMod)
    const before = Object.fromEntries(TABLES.map((x) => [x, JSON.stringify(store.getById(x, 1))]))
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.route(ROUTES.delete)({ id: 1, table: t })
    const after = Object.fromEntries(TABLES.map((x) => [x, JSON.stringify(store.getById(x, 1))]))
    const expected = t === 'logs' ? 'deleted' : undefined
    const actual = store.getById(t, 1)
    check(`/entry/delete table=${t} 只作用于目标表（${t === 'logs' ? '软删' : '物理删'}）`,
      res.status === 200 && res.body?.hard === (t !== 'logs') &&
      (expected === undefined ? actual === undefined : actual?.status === expected) &&
      TABLES.filter((x) => x !== t).every((x) => before[x] === after[x]),
      `status=${res.status} hard=${res.body?.hard}`)
    store.close()
  }

  // ---------- ⑥ /entry/topic 批量：预校验整批，零部分写入 ----------
  {
    const { store } = makeFixture(storeMod)
    store.appendLog('a01-proj', 'A01-LOGS-2')
    const before = JSON.stringify(['logs', 1, 2].map((x) => x === 'logs' ? TABLES.map((t) => [t, store.getById(t, 1) ?? null]) : store.getById('logs', x) ?? null))
    const rt = buildRuntime(indexSrc, storeMod, store)
      const res = await rt.route(ROUTES.topic)({
        items: [
          { id: 1, table: 'logs', topic: '开发日志' },
          { id: 2, topic: '闲聊' },
        ],
      })
    const after = JSON.stringify(['logs', 1, 2].map((x) => x === 'logs' ? TABLES.map((t) => [t, store.getById(t, 1) ?? null]) : store.getById('logs', x) ?? null))
    check('/entry/topic 批量中任一项缺 table → 整批 400 且零写入',
      res.status === 400 && /必须指定 table/.test(String(res.body?.error ?? '')) && before === after,
      `status=${res.status} err=${res.body?.error}`)
    store.close()
  }
  {
    const { store } = makeFixture(storeMod)
    store.appendLog('a01-proj', 'A01-LOGS-2')
    const rt = buildRuntime(indexSrc, storeMod, store)
      const res = await rt.route(ROUTES.topic)({
        items: [
          { id: 1, table: 'logs', topic: '开发日志' },
          { id: 2, table: 'archive', topic: '闲聊' },
        ],
      })
    check('/entry/topic 批量中任一项非法 table → 整批 400 且零写入',
      res.status === 400 && store.getById('logs', 1)?.topic == null && store.getById('logs', 2)?.topic == null,
      `status=${res.status} err=${res.body?.error}`)
    store.close()
  }
  {
    const { store } = makeFixture(storeMod)
    store.appendLog('a01-proj', 'A01-LOGS-2')
    const rt = buildRuntime(indexSrc, storeMod, store)
      const res = await rt.route(ROUTES.topic)({
        items: [
          { id: 1, table: 'logs', topic: '开发日志' },
          { id: 2, table: 'logs', topic: '技术讨论' },
        ],
      })
      check('/entry/topic 批量显式 table → 全部目标行按预期修改',
        res.status === 200 && res.body?.changed === 2 &&
        store.getById('logs', 1)?.topic === '开发日志' &&
        store.getById('logs', 2)?.topic === '技术讨论' &&
      TABLES.filter((t) => t !== 'logs').every((t) => store.getById(t, 1)?.text.includes('A01-')),
      `status=${res.status} body=${JSON.stringify(res.body)}`)
    store.close()
  }

  // ---------- ⑦ /memory review：裸 id / table:id / logs 拒绝 / restore 原子恢复 ----------
  {
    const { store } = makeFixture(storeMod)
    const before = snapshot(store)
    const rt = buildRuntime(indexSrc, storeMod, store)
    for (const what of ['retract', 'delete', 'restore']) {
      const res = await rt.command(`review 1 ${what}`)
      check(`/memory review 裸 id ${what} 被拒且四表零改动`,
        res.kind === 'error' && /table>:<id>/.test(res.text) && snapshot(store) === before,
        JSON.stringify(res))
    }
    store.close()
  }
  {
    const { store } = makeFixture(storeMod)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.command('review rules:1 retract')
    check('/memory review rules:1 retract 只改 rules（profile 不误伤）',
      res.kind === 'success' && store.getById('rules', 1)?.review === 'retracted' &&
      store.getById('profile', 1)?.review == null &&
      store.getById('emotion', 1)?.review == null,
      JSON.stringify(res))
    store.close()
  }
  {
    const { store } = makeFixture(storeMod)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.command('review profile:1 delete')
    check('/memory review profile:1 delete 只软删 profile（rules 不误伤）',
      res.kind === 'success' && store.getById('profile', 1)?.status === 'deleted' &&
      store.getById('rules', 1)?.status === 'active',
      JSON.stringify(res))
    store.close()
  }
  {
    const { store } = makeFixture(storeMod)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const before = snapshot(store)
    for (const what of ['retract', 'delete', 'restore']) {
      const res = await rt.command(`review logs:1 ${what}`)
      check(`/memory review logs:1 ${what} 显式拒绝（不静默改别的表）`,
        res.kind === 'error' && /logs 表没有 review/.test(res.text) && snapshot(store) === before,
        JSON.stringify(res))
    }
    store.close()
  }
  {
    // deleted + retracted + note 的行，restore 后必须 status=active 且 review=null
    const { store } = makeFixture(storeMod)
    store.setReview('rules', 1, 'retracted', 'A01 备注')
    store.setStatus('rules', 1, 'deleted')
    const beforeOther = TABLES.filter((t) => t !== 'rules').map((t) => JSON.stringify(store.getById(t, 1)))
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.command('review rules:1 restore')
    const row = store.getById('rules', 1)
    check('/memory review restore 原子恢复：status=active 且 review/review_note=null',
      res.kind === 'success' && row?.status === 'active' && row?.review == null && row?.review_note == null &&
      JSON.stringify(TABLES.filter((t) => t !== 'rules').map((t) => JSON.stringify(store.getById(t, 1)))) === JSON.stringify(beforeOther),
      `res=${JSON.stringify(res)} row=${JSON.stringify(row)}`)
    store.close()
  }

  // ---------- ⑧ store 层 restoreEntry 原子性与边界 ----------
  {
    const { store } = makeFixture(storeMod)
    store.setReview('emotion', 1, 'retracted', '备注')
    store.setStatus('emotion', 1, 'deleted')
    const r = store.restoreEntry('emotion', 1)
    const row = store.getById('emotion', 1)
    check('store.restoreEntry 单条 UPDATE 同时置 active 并清 review',
      r.ok === true && row.status === 'active' && row.review == null && row.review_note == null,
      JSON.stringify(row))
    let logsErr = null
    try { store.restoreEntry('logs', 1) } catch (e) { logsErr = e }
    check('store.restoreEntry 对无 review 列的 logs 显式拒绝',
      logsErr !== null && /不支持 restoreEntry/.test(String(logsErr?.message)) &&
      store.getById('logs', 1)?.text === 'A01-LOGS-1')
    let missingErr = null
    try { store.restoreEntry('rules', 999999) } catch (e) { missingErr = e }
    check('store.restoreEntry 对不存在 id 明确报错（不静默成功）',
      missingErr !== null && /条目不存在/.test(String(missingErr?.message)))
    let reviewMissing = null
    try { store.setReview('rules', 999999, null) } catch (e) { reviewMissing = e }
    check('store.setReview 对不存在 id 的行为未退化（B13 守卫保持）',
      reviewMissing !== null && /条目不存在/.test(String(reviewMissing?.message)))
    store.close()
  }

  // ---------- ⑨ R06 /memory handler 最外层 try/catch：异常不抛、diag 记账、不吞真实错误 ----------
  {
    // 非法表名（requireTableForMutation 抛错）
    const { store } = makeFixture(storeMod)
    const before = snapshot(store)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.command('review bogus:1 retract')
    checkHandledError(results, check, '/memory review 非法表名', res, rt.diagCalls, 'review', '未知的表：bogus')
    check('/memory review 非法表名：四表零改动', snapshot(store) === before)
    store.close()
  }
  {
    // restore 不存在 id（restoreEntry 抛 NOT_FOUND）
    const { store } = makeFixture(storeMod)
    const before = snapshot(store)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.command('review rules:999999 restore')
    checkHandledError(results, check, '/memory review restore 不存在 id', res, rt.diagCalls, 'review', '条目不存在（restoreEntry 未更新任何行）')
    check('/memory review restore 不存在 id：四表零改动', snapshot(store) === before)
    store.close()
  }
  {
    // retract 不存在 id（setReview 抛 NOT_FOUND，另一处内部真实错误）
    const { store } = makeFixture(storeMod)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.command('review rules:999999 retract')
    checkHandledError(results, check, '/memory review retract 不存在 id（setReview）', res, rt.diagCalls, 'review', '条目不存在（setReview 未更新任何行）')
    store.close()
  }
  {
    // logs 走 review：A01 显式拒绝（本来就不抛），不得产生 FAILED 诊断
    const { store } = makeFixture(storeMod)
    const before = snapshot(store)
    const rt = buildRuntime(indexSrc, storeMod, store)
    const res = await rt.command('review logs:1 restore')
    check('/memory review logs:1 restore 显式拒绝：error 不抛且零改动',
      res.kind === 'error' && !String(res.text).startsWith('THROW:') &&
      /logs 表没有 review/.test(String(res.text)) &&
      rt.diagCalls.length === 0 && snapshot(store) === before,
      `res=${JSON.stringify(res)} diag=${JSON.stringify(rt.diagCalls)}`)
    store.close()
  }

  // ---------- ⑩ R06 正常子命令行为不变 ----------
  {
    const { store } = makeFixture(storeMod)
    const state = {
      version: 2,
      lastConsolidate: null,
      projects: { 'a01-proj': { name: 'a01-proj', cwd: '/tmp/a01-proj', dir: '/tmp/mem/a01-proj' } },
    }
    const fakeStore = {
      overview: async () => ({
        root: 'MOCK_ROOT',
        totals: { projects: 1 },
        projects: [{ key: 'a01-proj', dir: '/tmp/mem/a01-proj' }],
        lastConsolidate: null,
      }),
      readState: async () => state,
      writeState: async (s) => { Object.assign(state, s) },
      resolveProjectKey: () => ({ key: 'a01-proj', scope: 'a01-proj' }),
      serialize: async (fn) => fn(),
    }
    const rt = buildRuntime(indexSrc, storeMod, store, { store: fakeStore })
    const st = await rt.command('status')
    check('/memory status 行为不变（success + 统计行）',
      st.kind === 'success' && st.text.includes('记忆库：') && st.text.includes('schema v6') &&
      st.text.includes('共 4 条') && st.text.includes('按项目：'),
      JSON.stringify(st))
    const pj = await rt.command('projects')
    check('/memory projects 行为不变（与 status 同统计口径）',
      pj.kind === 'success' && pj.text.includes('记忆库：') && pj.text.includes('按项目：'),
      JSON.stringify(pj))
    const ap = await rt.command('append R06-APPEND-OK')
    check('/memory append 行为不变（入库到本项目且返回已追加）',
      ap.kind === 'success' && ap.text === '已追加到 a01-proj' &&
      store.listEntries('logs', { limit: 10 }).rows.some((r) => r.text === 'R06-APPEND-OK'),
      JSON.stringify(ap))
    const se = await rt.command('search A01-LOGS-1')
    check('/memory search 行为不变（命中本项目日志）',
      se.kind === 'success' && se.text.includes('命中 1 条') && se.text.includes('A01-LOGS-1'),
      JSON.stringify(se))
    const co = await rt.command('consolidate')
    check('/memory consolidate 行为不变（走 serialize 记录整理时间）',
      co.kind === 'success' && co.text === '已记录整理时间。' && state.lastConsolidate === '2026-12-27',
      JSON.stringify({ co, lastConsolidate: state.lastConsolidate }))
    check('正常子命令不产生 memory-command-FAILED 诊断',
      rt.diagCalls.filter((c) => c.tag === 'memory-command-FAILED').length === 0,
      JSON.stringify(rt.diagCalls))
    store.close()
  }

  return results
}

/** R06：断言异常由 handler 自己兜住，而不是测试外壳捕获的 THROW */
function checkHandledError(results, check, label, res, diagCalls, action, expectedMessage) {
  const hit = diagCalls.some((c) =>
    c.tag === 'memory-command-FAILED' &&
    c.detail?.action === action &&
    String(c.detail?.message ?? '').includes(expectedMessage))
  check(`${label}：返回 error 且不抛（handler 内 diag + 真实错误信息）`,
    res.kind === 'error' &&
    !String(res.text).startsWith('THROW:') &&
    String(res.text).startsWith(`命令执行失败：${expectedMessage}`) &&
    hit,
    `res=${JSON.stringify(res)} diag=${JSON.stringify(diagCalls.filter((c) => c.tag === 'memory-command-FAILED'))}`)
}

// ============================================================
// 基线：真实源码
// ============================================================
const realIndexSrc = fs.readFileSync(INDEX_PATH, 'utf8')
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

console.log('\n=== A01 行为级回归（真实源码 + 内存 SQLite，四表同号 id=1） ===\n')
const baseline = await runSuite(realIndexSrc, realStoreMod)
report('基线', baseline)

// ============================================================
// 变异自证：系统临时目录源码副本，finally 清理，无 .mutbak 残留
// ============================================================
const LOGS_REJECT_BLOCK =
  "                if (table === 'logs') {\n" +
  "                  return { kind: 'error', text: 'logs 表没有 review / review_note 列，不支持 /memory review（如需停用/软删请用 GUI 或 /api/dsh-memory/entry/status）' }\n" +
  "                }\n"

const MUTATIONS = [
  {
    id: 'M1',
    label: '缺 table 回落到 findTableById',
    file: 'index',
    apply: (src) => {
      const out = src
        .replaceAll('const table = requireTableForMutation(body.table)',
          'const table = body.table ? requireTableForMutation(body.table) : findTableById(id).table')
        .replaceAll('const table = requireTableForMutation(it.table)',
          'const table = it.table ? requireTableForMutation(it.table) : findTableById(id).table')
      if (out === src) throw new Error('M1 未命中锚点')
      return out
    },
  },
  {
    id: 'M2',
    label: 'restore 只清 review 不清 status',
    file: 'index',
    apply: (src) => {
      if (!src.includes('dbStore.restoreEntry(table, id)')) throw new Error('M2 未命中锚点')
      return src.replace('dbStore.restoreEntry(table, id)', 'dbStore.setReview(table, id, null)')
    },
  },
  {
    id: 'M3',
    label: 'findTableById 不报歧义',
    file: 'index',
    apply: (src) => {
      if (!src.includes('found.ambiguous = found.tables.length > 1')) throw new Error('M3 未命中锚点')
      return src.replace('found.ambiguous = found.tables.length > 1', 'found.ambiguous = false')
    },
  },
  {
    id: 'M4',
    label: 'logs review 不显式拒绝',
    file: 'index',
    apply: (src) => {
      if (!src.includes(LOGS_REJECT_BLOCK)) throw new Error('M4 未命中锚点')
      return src.replace(LOGS_REJECT_BLOCK, '')
    },
  },
  {
    id: 'M5',
    label: 'store.restoreEntry 不清 status（拆成两次写入语义）',
    file: 'store',
    apply: (src) => {
      const from = "SET status='active', review=NULL, review_note=NULL"
      if (!src.includes(from)) throw new Error('M5 未命中锚点')
      return src.replace(from, 'SET review=NULL, review_note=NULL')
    },
  },
  {
    id: 'M6',
    label: '撤掉 /memory handler 最外层 try/catch（R06 修复前形态）',
    file: 'index',
    apply: (src) => {
      const header = "              let action = ''\n              try {\n"
      const catchBlock =
        '              } catch (error) {\n' +
        '                const message = String(error?.message ?? error)\n' +
        "                diag('memory-command-FAILED', { action, message })\n" +
        '                return { kind: \'error\', text: `命令执行失败：${message}` }\n' +
        '              }\n'
      const assign = '                action = words.shift()\n'
      const count = (t) => src.split(t).length - 1
      if (count(header) !== 1 || count(catchBlock) !== 1 || count(assign) !== 1) {
        throw new Error(`M6 锚点不唯一/不命中：header=${count(header)} catch=${count(catchBlock)} assign=${count(assign)}`)
      }
      return src
        .replace(header, '')
        .replace(catchBlock, '')
        .replace(assign, '                const action = words.shift()\n')
    },
  },
]

console.log('\n=== 变异自证（每次红 ≥1 条） ===\n')
let mutationFail = 0
for (const mu of MUTATIONS) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a01-mutation-'))
  try {
    // 复制源码副本（含 db-store 的本地依赖），变异落在副本上，不动生产文件
    for (const name of ['index.js', 'db-store.mjs', 'db-schema.mjs', 'scope-delete.mjs']) {
      fs.copyFileSync(path.join(PLUGIN, name), path.join(tmpDir, name))
    }
    const target = path.join(tmpDir, mu.file === 'index' ? 'index.js' : 'db-store.mjs')
    const mutated = mu.apply(fs.readFileSync(target, 'utf8'))
    fs.writeFileSync(target, mutated, 'utf8')

    let mod = realStoreMod
    if (mu.file === 'store') {
      mod = await import(pathToFileURL(path.join(tmpDir, 'db-store.mjs')).href + `?mu=${mu.id}`)
    }
    const results = await runSuite(fs.readFileSync(path.join(tmpDir, 'index.js'), 'utf8'), mod)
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
