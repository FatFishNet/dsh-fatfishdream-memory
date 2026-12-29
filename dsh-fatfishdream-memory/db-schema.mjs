/**
 * 记忆系统 schema 定义
 *
 * ============================================================
 * v2（2026-11-13）：单表拆成四张
 * ============================================================
 *
 * 为什么拆：v1 用单表 + kind 字段区分六种数据，取一类要同时写对
 * scope/kind/status 三个条件。用户的原话是「按功能区分的话」——
 * 这问法本身就说明问题：独立表让人直接知道去哪看，单表则把不同
 * 性质的数据混在一个容器里，只能靠「约定」区分，而约定是软的。
 *
 * 四张表的分界按**生命周期与访问方式**，不是按内容主题：
 *
 *   profile  用户画像   量极小(9)、人工维护、每轮注入、几乎不变
 *   rules    规则与偏好  量小(110)、人工维护、按项目注入、偶尔改
 *   emotion  情绪记录   自动录入、需复核、不注入、只增不改（除修正）
 *   logs     记忆流水   量大(257)、只追加、永不注入、只检索
 *
 * 四者的「写频率 / 读频率 / 是否注入 / 是否需复核」全都不同，
 * 放在一张表里只是被迫共用字段，没有真正的共性。
 */

/**
 * 当前 schema 版本
 *
 * v3（2026-11-14）：三层记忆 —— logs 加 summary（≤35 字）与 keywords，
 * 检索先用摘要+关键词命中，再回正文。
 * v4（2026-11-14）：新增 archive —— **原始对话归档**（user/assistant 原文，
 * 一条不丢），供追溯与全文检索；不注入、不进默认 /search。
 * v5（2026-11-14）：三件收尾 ——
 *   ① `emotion.confidence` 归一化为 high / low / legacy（此前中文『高置信』
 *      与 NULL 并存，统计 low 比例会静默算错）；
 *   ② emotion 退出检索池（它是「个人兴趣记录」，模板句会挤占结论层结果位，
 *      见 db-store.mjs 的 search() 注释）；
 *   ③ 删除 v1 的 entries 冷存档（用户在清空过历史后确认不再需要）。
 * v6（2026-12-13）：给 `logs` 加覆盖索引 `(scope, status, topic)`。
 *   背景：`routeTable` 的 logs 分支只用到 `scope/status/topic` 三列，
 *   而现有 `idx_logs_scope(scope,status)` 不含 `topic` → 每行都要**回表**取
 *   `topic`。实测（2026-12-13，真库副本）：`routeTable` 431.9µs → 314.1µs（−27%），
 *   EXPLAIN 从 `SEARCH logs USING INDEX idx_logs_scope` 变为
 *   `SEARCH logs USING **COVERING INDEX** idx_logs_scope_status_topic`。
 *   代价：索引约 192 KB；每次 `appendLog` 多付 ≈7~10µs（约占其 6.5%~9%）。
 *   ⚠️ **不要顺手跑 `ANALYZE`** —— 实测只 ANALYZE 会让 `rules` 段从 SEARCH
 *   翻成 SCAN（计划漂移），收益却来自覆盖索引本身，与统计信息无关。
 *   ⚠️ 不改上方 `CREATE_LOGS`（v2 建表语句是不可变历史），只在此加 v6。
 */
export const SCHEMA_VERSION = 6

/** CJK 分词：按字拆，供 FTS 索引与查询使用 */
export function segmentCjk(text) {
  return String(text ?? '')
    .replace(/[\u4e00-\u9fa5]/g, (c) => ` ${c} `)
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 查询词 → FTS5 MATCH 表达式（中文逐字 AND，英文保留整词）。
 *
 * ## 为什么必须先剔除控制字符（2026-11-19 实测复现）
 *
 * FTS5 的 MATCH 表达式是**它自己的一套小语法**，解析器用 C 字符串，
 * 于是 `\u0000` 被当成**字符串终止符**而不是普通字符：
 *
 *     '"a\u0000b"'            → SQLITE_ERROR: unterminated string
 *     '"正常" AND "\u0000"'    → SQLITE_ERROR: unterminated string
 *     '"词" AND "\u0001"'      → OK（其余 C0 控制符不触发）
 *
 * 后果：`GET /api/dsh-memory/search?q=a%00b` 直接 500，而不是返回 0 条。
 * 实测（本机运行中的实例）：`{"ok":false,"error":"unterminated string"}`。
 *
 * 这不是「用户会手打 NUL」—— 是**任何能构造 URL 的东西**都能把这条路由打成 500，
 * 而这条路由被 `/search`、`entries?q=`、`archive?q=` 三个入口共用，
 * 修在这里一处就等于三个入口一起修好。
 *
 * ## 为什么整段 C0 都清掉，而不是只清 NUL
 *
 * 只清 `\u0000` 能治这一条，但下一个控制符引起的语法错还得再查一遍。
 * C0 控制符（含 DEL）在检索语义里**没有任何价值**，统一换成空格最省心：
 * 它既不会把两个词粘成一个（换空格会被 `segmentCjk` 的 `\s+` 折叠），
 * 也不会让查询词凭空多出一个 token。
 *
 * ## 清完变成空串时返回 `null`
 *
 * 与「查询词本来就为空」走同一条路：调用方 `if (!q) return []` →
 * 返回 0 条，而不是报错。**「查不到」和「查坏了」必须分开** —— 这条修复
 * 之前两者都是 500，用户看到的是「搜索功能坏了」。
 */
export function buildMatchQuery(query) {
  const cleaned = String(query ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ')
  const segs = segmentCjk(cleaned).split(' ').filter(Boolean)
  if (segs.length === 0) return null
  return segs.map((s) => `"${s.replace(/"/g, '')}"`).join(' AND ')
}

/**
 * 四张业务表。
 *
 * 共同的列刻意保持一致（id / status / ts / text / writer / review），
 * 这样 GUI 和检索层可以用同一套代码处理四种数据；差异列只在需要的表里。
 */
const CREATE_PROFILE = `
CREATE TABLE IF NOT EXISTS profile (
  id          INTEGER PRIMARY KEY,
  ts          TEXT,              -- 建立时间
  topic       TEXT,              -- 分类：称呼 / 工作习惯 / 交互偏好 / 取舍
  text        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'active',  -- active | stale | deleted
  writer      TEXT NOT NULL DEFAULT 'model',
  review      TEXT,              -- NULL | edited | retracted
  review_note TEXT,
  updated     TEXT
);
CREATE INDEX IF NOT EXISTS idx_profile_status ON profile(status, topic);
`

const CREATE_RULES = `
CREATE TABLE IF NOT EXISTS rules (
  id          INTEGER PRIMARY KEY,
  scope       TEXT NOT NULL DEFAULT '__global__',  -- '__global__' 或项目名
  kind        TEXT NOT NULL DEFAULT 'pref',        -- redline | pref | state | fact
  ts          TEXT,
  topic       TEXT,
  text        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'active',
  writer      TEXT NOT NULL DEFAULT 'model',
  review      TEXT,
  review_note TEXT,
  updated     TEXT
);
CREATE INDEX IF NOT EXISTS idx_rules_scope ON rules(scope, kind, status);
CREATE INDEX IF NOT EXISTS idx_rules_topic ON rules(topic);
`

/**
 * 情绪记录。
 *
 * 独立成表的核心理由：它由插件**自动**写入、可能误判、需要复核。
 * 与人为确认的画像/规则在信任等级上不同，混在一起容易被当成事实。
 */
const CREATE_EMOTION = `
CREATE TABLE IF NOT EXISTS emotion (
  id          INTEGER PRIMARY KEY,
  ts          TEXT NOT NULL,
  cls         TEXT,              -- 爱意 / 夸赞 / 吐槽 / 低落 ...
  quote       TEXT NOT NULL,     -- 用户原话
  evidence    TEXT,              -- 命中的词 + 得分
  confidence  TEXT,              -- 高置信 / 低置信
  score       REAL,
  text        TEXT NOT NULL,     -- 拼好的整行（便于统一展示）
  status      TEXT NOT NULL DEFAULT 'active',
  review      TEXT,              -- NULL | retracted | edited
  review_note TEXT,
  writer      TEXT NOT NULL DEFAULT 'plugin'
);
CREATE INDEX IF NOT EXISTS idx_emotion_ts ON emotion(ts);
CREATE INDEX IF NOT EXISTS idx_emotion_status ON emotion(status, review);
`

/**
 * 记忆流水。
 *
 * 独立成表最没有争议：257 条占原有数据的 2/3，只追加、永不更新、
 * 永不注入、只按关键词/时间检索。它和另外三张表没有任何共同字段需求。
 *
 * ⚠️ 这里的 v2 建表语句**保持原样不要改**（迁移文件是不可变历史）。
 * v3 新增的两列 summary / keywords 由 MIGRATIONS[2] 用 ALTER 补上 ——
 * 空库也会依次跑 v2、v3，所以两条路径的最终结构完全一致。
 */
const CREATE_LOGS = `
CREATE TABLE IF NOT EXISTS logs (
  id       INTEGER PRIMARY KEY,
  scope    TEXT NOT NULL DEFAULT '__global__',
  ts       TEXT,
  topic    TEXT,
  text     TEXT NOT NULL,
  status   TEXT NOT NULL DEFAULT 'active',
  writer   TEXT NOT NULL DEFAULT 'model'
);
CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts);
CREATE INDEX IF NOT EXISTS idx_logs_scope ON logs(scope, status);
CREATE INDEX IF NOT EXISTS idx_logs_topic ON logs(topic);
`

/**
 * 原始对话归档（v4，2026-11-14）。
 *
 * 为什么加：用户明确要求「记忆就是完整的，而不是取舍」——
 * 模型对「该不该记」的判断本身会丢信息。于是把 user/assistant 的原文
 * **一条不落地**存下来，作为不可变的底层档案：
 *
 *   - 不注入（否则每轮上下文会爆）；
 *   - 不进默认 `/search`（否则检索结果被原文淹没）；
 *   - 只通过 `/api/dsh-memory/archive` 按项目/时间/关键词回溯。
 *
 * `logs` 仍是模型写的「结论层」，`archive` 是「原文层」；
 * 两者互补，不是替代关系。
 */
const CREATE_ARCHIVE = `
CREATE TABLE IF NOT EXISTS archive (
  id          INTEGER PRIMARY KEY,
  ts          TEXT NOT NULL,
  scope       TEXT NOT NULL DEFAULT '__global__',
  role        TEXT NOT NULL,        -- user | assistant
  text        TEXT NOT NULL,
  session_id  TEXT,
  turn        INTEGER,
  step        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_archive_ts ON archive(ts);
CREATE INDEX IF NOT EXISTS idx_archive_scope ON archive(scope, ts);
CREATE INDEX IF NOT EXISTS idx_archive_role ON archive(role, ts);
`

/** 四张表的 FTS 索引（contentless，需手动同步） */
const CREATE_FTS = `
CREATE VIRTUAL TABLE IF NOT EXISTS profile_fts USING fts5(text, topic, seg, content='', tokenize='unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS rules_fts   USING fts5(text, topic, seg, content='', tokenize='unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS emotion_fts USING fts5(text, topic, seg, content='', tokenize='unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS logs_fts    USING fts5(text, topic, seg, content='', tokenize='unicode61');
`

/**
 * v3 的日志 FTS 表（5 列）。
 *
 * 列顺序**同时是 bm25 权重的顺序**，改动时必须同步 db-store 里的
 * `bm25(logs_fts, ...)` 参数 —— 权重个数少于列数会直接报错或错位加权。
 */
const LOGS_FTS_V3 = `
CREATE VIRTUAL TABLE logs_fts USING fts5(
  summary, keywords, text, topic, seg, content='', tokenize='unicode61'
);
`

/**
 * 迁移历史。
 *
 * v1 → v2 不做原地转换：v1 的 entries 表保留（作为可回退的历史），
 * 数据由 `_archive/legacy-migrations/db-migrate-v2.mjs` 复制进四张新表并校验条数
 * （已归档：旧 `syncFts` 位置参数签名，不要再运行）。
 * 这样即使拆表有 bug，旧数据仍在。
 *
 * **v5 起 entries 已被删除**（2026-11-14，用户确认历史流水都已清空过、不再需要）。
 * 备份在 `_dbbackup/memory.db.v3-2026-11-14T03-30` 等文件里仍可找到那 386 条。
 */
export const MIGRATIONS = [
  {
    version: 1,
    describe: 'v1：单表 entries（已废弃，仅保留数据）',
    up() {
      /* v1 由旧版本的 CREATE_TABLES 建立，这里不再创建 */
    },
  },
  {
    version: 2,
    describe: 'v2：拆为 profile / rules / emotion / logs 四张表',
    up(db) {
      db.exec(CREATE_PROFILE)
      db.exec(CREATE_RULES)
      db.exec(CREATE_EMOTION)
      db.exec(CREATE_LOGS)
      db.exec(CREATE_FTS)
    },
  },
  {
    version: 3,
    describe: 'v3：logs 加 summary / keywords，logs_fts 重建为 5 列',
    up(db) {
      // 1) 加列。SQLite 的 ALTER TABLE 只能加列，这里够用。
      db.exec('ALTER TABLE logs ADD COLUMN summary TEXT')
      db.exec('ALTER TABLE logs ADD COLUMN keywords TEXT')
      // 2) 老数据兜底：没有摘要就用正文前 40 字（设计决议 #3）。
      //    一次性写进库，而不是检索时实时截断 —— 实时截断会让
      //    summary 字段的值取决于查询时刻，无法测试也无法稳定排序。
      db.exec('UPDATE logs SET summary = substr(text, 1, 40) WHERE summary IS NULL')
      // 3) FTS5 **不能加列**（官方明确加列属于依赖未文档化行为），
      //    只能 DROP + CREATE + 把全部行重新 INSERT。
      //    漏这步 = 新表里查不到旧索引，表现为「加了字段后检索全空」。
      db.exec('DROP TABLE IF EXISTS logs_fts')
      db.exec(LOGS_FTS_V3)
      const rows = db.prepare('SELECT id, summary, keywords, text, topic FROM logs').all()
      const ins = db.prepare(
        'INSERT INTO logs_fts(rowid, summary, keywords, text, topic, seg) VALUES (?,?,?,?,?,?)',
      )
      for (const r of rows) ins.run(...[r.id, ...ftsValues('logs', r)])
    },
  },
  {
    version: 4,
    describe: 'v4：新增 archive 原始对话归档 + archive_fts',
    up(db) {
      db.exec(CREATE_ARCHIVE)
      db.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(text, seg, content='', tokenize='unicode61')`,
      )
    },
  },
  {
    version: 5,
    describe: 'v5：confidence 归一化 + 移除 emotion 检索 + 删 v1 entries 冷存档',
    // 这个迁移会 DROP 表，需要迁移后 VACUUM 才能把空间还给文件系统
    drops: true,
    up(db) {
      // ---- ① confidence 归一化 ----
      // v4 之前写的是中文『高置信』，v4 起写 'high' / 'low'，远古行是 NULL。
      // 三种值并存会让「统计 low 比例」静默算错（= 'low' 匹配不到『低置信』和 NULL）。
      db.exec(`UPDATE emotion SET confidence='high' WHERE confidence='高置信'`)
      db.exec(`UPDATE emotion SET confidence='low'  WHERE confidence='低置信'`)
      db.exec(`UPDATE emotion SET confidence='legacy' WHERE confidence IS NULL`)

      // ---- ② 删 v1 entries 冷存档 ----
      // v2 拆表时刻意保留它「作为可回退的历史」（见本文件顶部注释）。
      // 2026-11-14 用户确认：那 386 条（含 11-13 的 257 条历史流水）已被主动
      // 清空过一次，不需要再留；_dbbackup 里有 5 份带这些数据的备份可回退。
      //
      // ⚠️ 这是**唯一**一处代码主动 DROP 用户数据的迁移。
      //
      // ⚠️ 顺序不能反（2026-11-14 干跑踩到）：
      //     `DROP TABLE entries_fts_data` 会抛
      //     `table entries_fts_data may not be dropped` ——
      //     `_data` / `_idx` / `_config` / `_docsize` 是 FTS5 虚拟表的**影子表**，
      //     只能通过 DROP 虚拟表本体 `entries_fts` 让 SQLite 自己连带清理。
      //     先删本体，再清理残留影子表（正常情况下已经没了，IF EXISTS 兜底）。
      db.exec('DROP TABLE IF EXISTS entries_fts')
      for (const suffix of ['_data', '_idx', '_config', '_docsize', '_content']) {
        db.exec(`DROP TABLE IF EXISTS "entries_fts${suffix}"`)
      }
      db.exec('DROP TABLE IF EXISTS entries')
    },
  },
  {
    version: 6,
    describe: 'v6：logs 加覆盖索引 (scope, status, topic)，routeTable 免回表',
    // 只加索引、不删表 → **不带 drops**（带了会白跑一次 VACUUM）
    up(db) {
      // 幂等：`IF NOT EXISTS`，重复跑不报错。
      //
      // 为什么三列都要在索引里：`routeTable` 的 logs 分支是
      //   SELECT topic, scope FROM logs WHERE (scope=? OR scope=?)
      //          AND status='active' AND topic IS NOT NULL GROUP BY topic
      // 现有 `idx_logs_scope(scope,status)` 能定位行，但 `topic` 不在索引里，
      // 所以每行都要回表；把 topic 并进去就成了覆盖索引。
      //
      // ⚠️ 别在这之后跑 `ANALYZE`：实测会让 rules 段退化成 SCAN。
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_logs_scope_status_topic ON logs(scope, status, topic)',
      )
    },
  },
]

// ---------------------------------------------------------------- FTS 同步

/** 四张表各自的 FTS 名（v4 起含 archive） */
export const FTS_TABLE = {
  profile: 'profile_fts',
  rules: 'rules_fts',
  emotion: 'emotion_fts',
  logs: 'logs_fts',
  archive: 'archive_fts',
}

/**
 * 每张 FTS 表的列，**顺序必须与建表语句一致**。
 *
 * v3：只有 logs 变了（5 列）。另外三张表保持 3 列不动 ——
 * 它们是规则/画像/情绪，内容短、没有摘要层，加列只会扩大改动面。
 * v4：archive 只有 text + seg（原文层不需要摘要）。
 */
export const FTS_COLUMNS = {
  profile: ['text', 'topic', 'seg'],
  rules: ['text', 'topic', 'seg'],
  emotion: ['text', 'topic', 'seg'],
  logs: ['summary', 'keywords', 'text', 'topic', 'seg'],
  archive: ['text', 'seg'],
}

/**
 * 一行数据 → 按 FTS_COLUMNS 顺序排好的值数组。
 *
 * `seg` 是 CJK 逐字切分列：unicode61 把整段中文当成一个词，
 * 只有把它拆成单字才能按字检索。所以 seg 必须包含**所有**可检索文本 ——
 * 摘要和关键词里的中文（如「行号重算」）不并进来就永远搜不到。
 */
function ftsValues(table, row) {
  const text = String(row?.text ?? '')
  const summary = String(row?.summary ?? '')
  const keywords = String(row?.keywords ?? '')
  const values = {
    summary,
    keywords,
    text,
    topic: String(row?.topic ?? ''),
    seg: segmentCjk([summary, keywords, text].filter(Boolean).join(' ')),
  }
  return FTS_COLUMNS[table].map((c) => values[c])
}

/**
 * 同步 FTS 索引。
 *
 * 参数用**对象**而不是位置参数：v3 起 logs 有 5 列、其余表 3 列，
 * 位置参数很容易把 summary 传成 topic 而无人察觉（FTS 错位不会报错）。
 * 旧脚本若仍传字符串，按「只有 text」处理。
 *
 * contentless 表（content=''）不能 DELETE，必须用 'delete' 命令并带原值。
 * 更新时先按旧值 delete 再插新值；但若该 rowid 本就没索引（历史脏行），
 * 跳过 delete 直接插新值自愈（见函数体注释）。
 *
 * @param {object} db
 * @param {string} table
 * @param {number} id
 * @param {object|string} row
 * @param {object|null} [oldRow] 更新路径的旧行（有它才走 delete / 自愈分支）
 * @param {(level: string, detail: object) => void} [log]
 *   可选诊断回调：db-store.mjs 传入 createDbStore 的 log（index.js 接到 diag）。
 *   自愈跳过 delete 时发 `fts-orphan-skipped`，与 removeFtsRowSafe 同事件同字段口径。
 *   不传时保持静默，不破坏既有调用方签名。
 */
export function syncFts(db, table, id, row, oldRow = null, log = null) {
  const fts = FTS_TABLE[table]
  if (!fts) throw new Error(`未知的记忆表：${table}`)
  const cols = FTS_COLUMNS[table]
  // rowid 也要占一个占位符：漏掉它就是「5 values for 6 columns」，
  // 而且只在真正写入时才炸 —— 建表、迁移、只读查询全都看不出来。
  const ph = new Array(cols.length + 1).fill('?').join(',')
  const asRow = (v) => (v !== null && typeof v === 'object' ? v : { text: v })
  if (oldRow !== null && oldRow !== undefined) {
    // 历史脏行（主表有、FTS 无该 rowid）没有索引项可删；裸发 contentless
    // 'delete' 会抛 database disk image is malformed（FTS 表为空时必现，
    // 非空时静默 no-op）。先确认 rowid 在不在，不在就跳过 delete，
    // 直接插新值自愈（正常行仍是 delete-insert）。
    // 跳过时留 fts-orphan-skipped 诊断，与 db-store 的 removeFtsRowSafe
    // 同事件、同字段口径（table / id / scope）。
    const exists = db.prepare(`SELECT rowid FROM ${fts} WHERE rowid=?`).get(id) !== undefined
    if (exists) {
      db.prepare(
        `INSERT INTO ${fts}(${fts}, rowid, ${cols.join(',')}) VALUES('delete', ${ph})`,
      ).run(id, ...ftsValues(table, asRow(oldRow)))
    } else {
      let scope = asRow(oldRow)?.scope ?? null
      // updateText / setTopic 传给 syncFts 的 oldRow 是列投影（不含 scope），
      // 而 removeFtsRowSafe 的 diag 带主表 scope；补查一次保证同口径。
      // 只在自愈跳过 delete 时发生，且查询失败绝不中断自愈。
      if (scope === null && ['logs', 'rules', 'archive'].includes(table)) {
        try {
          scope = db.prepare(`SELECT scope FROM ${table} WHERE id=?`).get(id)?.scope ?? null
        } catch {
          // 查不到就保持 null
        }
      }
      const detail = { table, id, scope }
      try {
        if (typeof log === 'function') log('fts-orphan-skipped', detail)
      } catch {
        // 诊断回调异常绝不能中断自愈
      }
    }
  }
  db.prepare(
    `INSERT INTO ${fts}(rowid, ${cols.join(',')}) VALUES (${ph})`,
  ).run(id, ...ftsValues(table, asRow(row)))
}

/**
 * 删除时清理 FTS。
 *
 * ⚠️ 2026-11-28 修（待办 N / A4）：**`row` 不再是默认 `null`。**
 *
 * ## 原来的问题
 *
 * 签名是 `removeFts(db, table, id, row = null)`，而 L407 用
 * `ftsValues(table, row ?? {})` —— 漏传 row 时它退化成**全空值**，
 * 于是 FTS5 的 `'delete'` 指令拿不到原值反查，**索引项删不掉**。
 *
 * 而它是 contentless 表（`content=''`），`'delete'` 必须带**完整原值**
 * 才能定位要删的条目 —— 传空值不是「删了个空的」，是「什么都没删掉」。
 *
 * 实测两种表现（待办 N 的子代理结论）：
 *   · 有时**静默不生效**：`COUNT(*)=0` 但 `MATCH` 仍命中；
 *   · 有时抛 `database disk image is malformed`（`rules_fts` 3/3 稳定复现）。
 *     这个错名指向「库坏了」而非「参数不对」——**比静默更误导**。
 *
 * ## 为什么改成抛错而不是「自己查一次」
 *
 * 自己补查一次看起来更省事，但它会把「调用方漏传」变成一个**永远查不到的错误**
 * ——而漏传恰恰说明调用方对「必须给整行」这件事不知情，早晚还会错在别处。
 * 让它在**开发/测试期立刻炸**，比在生产库里留一堆删不掉的索引项好。
 *
 * 判据（硬约束 15 的思路）：这是「删除不报错、实际没生效」的入口。
 * 调用方现在只有 `purgeByStatus`，它**本来就传了整行**（`removeFts(d, table, row.id, row)`），
 * 所以这个改动对现有路径零影响 —— 它守的是**将来**谁再调一次。
 *
 * @param {object} db
 * @param {string} table
 * @param {number} id
 * @param {object} row 必须是被删的**完整那一行**（不能是 null，不能只给 id）
 */
export function removeFts(db, table, id, row) {
  const fts = FTS_TABLE[table]
  if (!fts) return
  if (row === null || row === undefined || typeof row !== 'object') {
    // 用明确的错误信息说清「要什么」，而不是让 FTS5 抛一个看不懂的 malformed
    throw new Error(
      `removeFts(${table}, ${id}) 缺少完整行数据（收到 ${row === null ? 'null' : typeof row}）。` +
        `contentless FTS 的 'delete' 必须带原值才能反查，传空值会导致索引项删不掉` +
        `（静默失效，或抛 database disk image is malformed）。` +
        `请传 \`SELECT * FROM ${table} WHERE id=?\` 的那一整行。`,
    )
  }
  const cols = FTS_COLUMNS[table]
  const ph = new Array(cols.length + 1).fill('?').join(',')
  db.prepare(
    `INSERT INTO ${fts}(${fts}, rowid, ${cols.join(',')}) VALUES('delete', ${ph})`,
  ).run(id, ...ftsValues(table, row))
}

/**
 * 打开数据库并升到最新 schema。
 * 版本比代码新时抛错 —— 让用户升级插件，而不是用旧代码操作新库。
 *
 * ## 统一错误路径：开库后的每一步失败都要 close（B12，2026-12-27）
 *
 * `new DatabaseSync()` 之后的所有步骤（WAL 切换、其余 PRAGMA、版本查询、
 * 迁移的 BEGIN）都包在同一个 try 里：任一步抛错都先 `db.close()` 再重抛。
 * 以前只有「版本过新」和「m.up() 抛错」两条分支记得 close，PRAGMA / BEGIN
 * 失败会让打开的句柄随异常泄漏 —— Windows 上锁住 memory.db / -wal / -shm，
 * 导致记忆目录无法移动、删除或备份（2026-11-17 迁移分支踩过同一个坑）。
 *
 * @param {typeof import('node:sqlite').DatabaseSync} DatabaseSync
 * @param {string} dbPath
 * @param {(level: string, detail: object) => void} [onWarn]
 *   可选诊断回调：db-store.mjs 传入 createDbStore 的 log，由 index.js 接到 diag。
 *   不传时退到 console.warn，保证直接调用者也不会静默。
 *   回调抛错会被 warn() 自身吞掉，绝不影响已打开的健康库（R17-B12）。
 */
export function openMemoryDb(DatabaseSync, dbPath, onWarn = null) {
  const warn = (stage, detail) => {
    // R17-B12：warn() 处于外层 try 内，onWarn 是外部回调，若让它抛错冒泡，
    // 外层 catch 会 close 掉刚打开的健康库并让整个记忆库停摆（硬约束 15）。
    // 因此这里独立兜底，诊断通道故障绝不能影响数据库可用性。
    try {
      if (typeof onWarn === 'function') onWarn(stage, detail)
      else console.warn?.(`[db-schema] ${stage}`, detail)
    } catch {
      /* 吞掉告警回调异常：不依赖回调成功，也不关掉健康库 */
    }
  }

  const db = new DatabaseSync(dbPath)
  try {
    // 用 prepare().get() 读回实际模式，不能 exec 完就当作 WAL 已生效：
    // 只读库、被别的连接占用、或不支持 WAL 的文件系统可能不抛错，
    // 而是返回当前模式（delete / truncate / persist）—— 以前这被静默当成成功。
    const journalMode = db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode
    if (String(journalMode ?? '').toLowerCase() !== 'wal') {
      // 明确警告但不抛错：index.js 的 initDbStore 把任何 openMemoryDb 异常
      // 都当作「记忆库不可用」（dbStore=undefined，整库停摆，硬约束 15）；
      // 降级到 rollback journal 仍可读可写，代价是并发写更容易 BUSY，
      // 所以必须留 diag 让运维看得见，而不是静默当作 WAL。
      warn('journal-mode-NOT-WAL', { dbPath, journalMode: journalMode ?? null })
    }
    // NORMAL：进程崩溃不丢数据（WAL 重放），只有断电可能丢最近几秒
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec('PRAGMA busy_timeout = 5000;')
    // WAL 文件只增不减：autocheckpoint 是 PASSIVE 模式，把页写回主库但**不缩文件**。
    // 而本插件从不在退出时 close（只有 rebindDbStore 会），所以 SQLite 那条
    // 「最后一个连接关闭时 checkpoint 并删 WAL」永远不执行 —— 文件会永久停在
    // 历史峰值。2026-12-11 实测真实库：37,957,592 字节里只有 686 帧有效
    // （2.68 MB），其余 8,527 帧是上一代废弃帧（33.50 MB），纯占磁盘。
    //
    // journal_size_limit 让 SQLite 在**后续 checkpoint 完成后**把文件截到上限内。
    // ⚠️ 两个实测细节（别被表面现象误导）：
    //   ① 它是**延迟回收**，不是提交即缩：大事务提交那一刻仍是峰值，
    //      要等下一次 autocheckpoint 才截回来。
    //   ② 小事务下 WAL 本来就被 autocheckpoint 稳定在 1000 页，设不设都一样；
    //      它的价值在于**大事务把峰值顶高之后**还能收回去。
    // 4 MB ≈ 默认 autocheckpoint 阈值（1000 页 × 4 KB），设成同量级即可。
    // 回归：_dbpreview/selfcheck-wal-size-limit.mjs（含反向验证）。
    db.exec('PRAGMA journal_size_limit = 4194304;')

    const current = db.prepare('PRAGMA user_version').get().user_version ?? 0
    if (current > SCHEMA_VERSION) {
      throw new Error(
        `记忆库版本（${current}）比插件支持的（${SCHEMA_VERSION}）新，请升级插件`,
      )
    }
    // 迁移里若有 DROP TABLE，删掉的是**页**不是文件 —— 不 VACUUM 的话体积一分不省，
    // 只是变成可复用的空页（`dbstat` 里能看出来，`db.size` 看不出来）。
    // 2026-11-14 v5 删 entries 时实测：1312 KB → 1348 KB（反而涨了），
    // 加上这一步后才真正回落。只在**确实删过表**时跑，别让每次启动都付 VACUUM 的代价。
    let dropped = false
    for (const m of MIGRATIONS) {
      if (m.version <= current) continue
      db.exec('BEGIN')
      try {
        m.up(db)
        if (m.drops === true) dropped = true
        db.exec(`PRAGMA user_version = ${m.version}`)
        db.exec('COMMIT')
      } catch (e) {
        // ⚠️ 2026-11-17 修（TODO 待办 A）：**必须先把连接关掉再抛**。
        //
        // 原来这里只 ROLLBACK 不 close，`db` 随异常一起被丢掉 ——
        // 调用方（index.js 的 initDbStore）拿到错误就结束了，那个打开的
        // SQLite 连接还挂在进程里，**没有任何路径能再关闭它**。
        //
        // 后果在 Windows 上尤其明确：泄漏的 DatabaseSync 持有
        // memory.db / -wal / -shm，导致记忆目录**无法移动、无法删除、
        // 无法 VACUUM INTO 备份** —— 而「备份」正是修好库的前提，
        // 于是用户自己走不出这个循环。
        //
        // 现在外层 try/catch 统一 close；这里只负责把事务回滚，
        // 不要用一个 ROLLBACK 的错误顶掉真正的迁移错误。
        try {
          db.exec('ROLLBACK')
        } catch {
          // 回滚失败就保持原样，交由外层 close 收尾。
          // 与 db-store.mjs 的 withFtsTransaction 同款处理。
        }
        throw new Error(`schema 迁移到 v${m.version} 失败：${e.message}`)
      }
    }
    // C18：VACUUM 失败不阻止启动（迁移已提交、数据是对的，只是没回收空间），
    // 但绝不能空 catch 静默吞掉 —— 留一条诊断，便于查「删表后体积没降」。
    if (dropped) {
      try {
        db.exec('VACUUM')
      } catch (e) {
        warn('vacuum-FAILED', {
          dbPath,
          message: String(e?.message ?? e),
          // C18 复查修复（2026-12-29）：/api/dsh-memory/vacuum 在 DANGER_ROUTES，
          // POST 除 body confirm:true 外**还必须带请求头 x-dsh-memory-intent: 1**，
          // 否则 403 —— 提示只写前者，照做的人会被挡在门外（复查记录 §3.1）。
          note: '迁移已提交，仅空间未回收，不阻止启动；可手动调用 /api/dsh-memory/vacuum（POST confirm:true，并带请求头 x-dsh-memory-intent: 1）回收',
        })
      }
    }
    return db
  } catch (e) {
    // close 本身也可能失败，但绝不能用它的错误掩盖原始错误。
    try {
      db.close()
    } catch {
      /* 关不掉只能放弃：原始错误更重要 */
    }
    throw e
  }
}
