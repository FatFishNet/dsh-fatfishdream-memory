/**
 * 脚本索引生成器 / 新鲜度检查（批 5 精简版，2026-12-13）。
 *
 * ## 解决什么
 *
 * `docs/TESTING.md` 的脚本表是**手工精编**（每条带大量历史/取舍说明），而且**会漂移**
 * （实测：有 `SCRIPTS` 里的脚本不在表内，也有表内脚本不在 `SCRIPTS`）。手工表没法保证「表 == 真相」。
 *
 * 本脚本生成一份**机器真值索引** `docs/TESTING-INDEX.md`：
 *   - 脚本清单直接**解析** `run-all.mjs` 的 `SCRIPTS`（唯一真相）；
 *   - 每个脚本的说明取**其源码头部第一行注释**（不另存一份，天然跟着脚本走）。
 *
 * ⚠️ **不 import `run-all.mjs`** —— 它是顶层执行脚本，import 会把全量回归真跑一遍
 *   并 `process.exit`。这里只**文本解析**它的 `SCRIPTS` 段（方案 §4.4 第 2 步的硬约束）。
 *
 * ## 为什么不整表自动生成替换 TESTING.md（vs 方案 §4.4 完整版）
 *
 * 现有 TESTING.md 的每行都带了大量**历史与取舍**（如 `verify-map-forms` 一条几百字，
 * 讲清了它补了哪 10 种形态、为什么某些不判红）。自动生成只能给出「一行说明」，
 * **会把这些资产冲掉**。所以本脚本另起 `TESTING-INDEX.md`，只做「完整、不可漂移」的索引，
 * 保留精编表不动。这也是用户的决定（批 5 选 B 精简版）。
 *
 * ## 两种模式
 *
 *   node scripts-list.mjs            # 检查模式（默认，run-all 里就是它）：文件不存在或过期 → exit 1
 *   node scripts-list.mjs --write    # 生成/更新 docs/TESTING-INDEX.md
 *
 * 把它放进 `SCRIPTS` 后：以后新增脚本必须 `--write` 一次，否则全量回归会红 ——
 * 这正是参考仓库的「生成物 --check」纪律（生成物只能由生成器产出）。
 *
 * 用法：node _dbpreview/scripts-list.mjs [--write]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const RUN_ALL = path.join(HERE, 'run-all.mjs')
const OUT = path.join(REPO, 'docs/TESTING-INDEX.md')
const WRITE = process.argv.includes('--write')

/** 从 run-all.mjs 文本里解析 SCRIPTS 数组（只取「整行就是一个带引号名字」的行，跳过注释）。 */
function parseScripts() {
  const src = fs.readFileSync(RUN_ALL, 'utf8')
  const start = src.indexOf('export const SCRIPTS = [')
  if (start < 0) throw new Error('run-all.mjs 里找不到 `export const SCRIPTS = [`')
  const end = src.indexOf('\n]', start)
  if (end < 0) throw new Error('找不到 SCRIPTS 数组收尾 `]`')
  const body = src.slice(start, end)
  const names = []
  for (const line of body.split('\n')) {
    const m = line.match(/^\s*'([a-z0-9-]+)',?\s*$/)
    if (m) names.push(m[1])
  }
  if (names.length === 0) throw new Error('SCRIPTS 解析出 0 个名字 —— 解析逻辑坏了')
  return names
}

/** 取脚本源码头部第一条有意义的注释作为「守什么」的一行说明。 */
function firstDocLine(file) {
  const src = fs.readFileSync(file, 'utf8')
  for (const raw of src.split('\n').slice(0, 80)) {
    let s = raw.trim()
    if (s.startsWith('/*')) s = s.replace(/^\/\*+/, '').trim()
    else if (s.startsWith('*')) s = s.replace(/^\*+/, '').trim()
    else if (s.startsWith('//')) s = s.replace(/^\/\/+/, '').trim()
    else continue
    s = s.replace(/\*\/\s*$/, '').trim()
    if (s.length >= 6 && !/^(eslint|@ts|@type)/.test(s)) return s.slice(0, 140)
  }
  return '(无首行说明)'
}

function build() {
  const names = parseScripts()
  const rows = []
  const missing = []
  for (const n of names) {
    const f = path.join(HERE, `${n}.mjs`)
    if (!fs.existsSync(f)) { missing.push(n); continue }
    const kind = n.startsWith('faultinject') ? '故障注入' : n.startsWith('audit') ? '完整自检' : '校验/回归'
    const desc = firstDocLine(f).replace(/\|/g, '\\|') // 转义表格竖线
    rows.push(`| \`${n}\` | ${kind} | ${desc} |`)
  }
  const md = [
    '# 脚本索引（机器生成，勿手改）',
    '',
    `> 本文件由 \`_dbpreview/scripts-list.mjs\` 自动生成，**不要手工编辑**（改了下次 \`run-all\` 会判过期）。`,
    `> 脚本清单唯一真相 = \`_dbpreview/run-all.mjs\` 的 \`SCRIPTS\`（本表即由它解析而来）。`,
    `> 说明列取自各脚本**源码头部第一行注释**，跟着脚本走、不会另存漂移。`,
    `> 想要「每条脚本完整讲什么、补过哪些盲区」的手工精编说明 → 见 [\`TESTING.md\`](TESTING.md)。`,
    '',
    `**当前脚本数：${rows.length}**${missing.length ? `（另有 ${missing.length} 个在 SCRIPTS 里但文件缺失：${missing.join(', ')}）` : ''}`,
    '',
    '| 脚本 | 种类 | 首行说明 |',
    '|---|---|---|',
    ...rows,
    '',
  ].join('\n')
  return { md, count: rows.length, missing, names }
}

const { md, count, missing } = build()

if (WRITE) {
  fs.writeFileSync(OUT, md, 'utf8')
  console.log(`✅ 已生成 ${path.relative(REPO, OUT)}（${count} 个脚本${missing.length ? `，${missing.length} 个缺文件` : ''}）`)
  if (missing.length) process.exit(1)
} else {
  if (!fs.existsSync(OUT)) {
    console.log(`❌ ${path.relative(REPO, OUT)} 不存在 —— 运行：node _dbpreview/scripts-list.mjs --write`)
    process.exit(1)
  }
  const cur = fs.readFileSync(OUT, 'utf8')
  if (cur !== md) {
    console.log(`❌ ${path.relative(REPO, OUT)} 已过期（SCRIPTS 或脚本首行注释变了）`)
    console.log('   运行：node _dbpreview/scripts-list.mjs --write')
    process.exit(1)
  }
  console.log(`✅ 脚本索引与 SCRIPTS 一致（${count} 个脚本）`)
  if (missing.length) process.exit(1)
}
