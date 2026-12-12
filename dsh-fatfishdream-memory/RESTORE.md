# 从备份恢复一个工作区

这份文档讲**误删一个工作区（scope）之后怎么把它捞回来**。
备份长什么样、怎么整体备份、怎么换电脑 —— 见 [STORAGE.md](STORAGE.md)。

> **一句话版本**：删除时会留一份完整库快照，
> 恢复用 `_dbpreview/tool-restore-scope.mjs` **只把那一个 scope 的行搬回去**。
> **不要**拿备份整库覆盖 —— 那会把你备份之后所有工作区的新数据一起退回。

---

## 1. 备份在哪

删工作区（GUI「工作区清理」页）时，插件会先做一份 `VACUUM INTO` 全量快照，
再删数据。备份都在**记忆根目录**下的同一个文件夹里：

```
<记忆根目录>/_scope-delete-backups/
├── 20261212-032157-FH6RareCarShop-main-4c89.db   ← 一次删除对应一个 .db
├── 20261212-035631-desktop-02d3.db
└── manifest.jsonl                                ← 台账：哪次删了什么
```

文件名是 `<YYYYMMDD-HHMMSS>-<scope>-<4位随机>.db`，
时间戳是**删除发生那一刻**，中间那段就是被删的 scope 名。

> ⚠️ **备份是整库快照，不只是被删的那个 scope。**
> 里面有当时所有工作区的数据。这是「整库覆盖很危险」的根源（见 §4）。

### `manifest.jsonl` 怎么看

一行一条 JSON，每条对应一次删除：

```json
{"ts":"2026-12-11T19:56:32.418Z","scope":"desktop",
 "deleted":{"rules":0,"logs":4,"archive":0},"total":4,
 "backup":"D:\\dsh-fatfishdream-memory\\_scope-delete-backups\\20261212-035631-desktop-02d3.db",
 "vacuum":{"ok":true,"before":40755200,"after":40763392},"hookError":null}
```

| 字段 | 含义 |
|---|---|
| `ts` | 删除时刻（UTC，`Z` 结尾；本地时间 = +8 小时） |
| `scope` | 被删的工作区名 |
| `deleted` | 三张表各删了多少行（**恢复时的预期行数**） |
| `total` | 合计行数 |
| `backup` | 对应的备份文件路径 |
| `hookError` | 删完后注销 `state.json` 登记时如果出错，会记在这（`null` = 没问题） |

只用一条命令就能挑出想要的那次：

```powershell
Get-Content <记忆根目录>\_scope-delete-backups\manifest.jsonl |
  Select-String '你要找的scope名'
```

---

## 2. 怎么恢复单个 scope

有两条路，任选一条。

### 路一：找 AI 代劳（推荐，尤其是你不熟悉命令行）

在 DSH 里跟 AI 说：

> 我误删了工作区 `<名字>`，请用 `_dbpreview/tool-restore-scope.mjs`
> 从 `_scope-delete-backups/` 里的备份恢复它。先给我 dry-run 结果，我确认了再 apply。

AI 会先跑一遍**只读预览**（dry-run）报数字给你看，你点头之后才真写。

### 路二：自己跑命令

在**仓库根目录**（有 `_dbpreview/` 的那一层）执行：

```bash
# ① 先预览：只报数字，不写任何东西
node _dbpreview/tool-restore-scope.mjs \
  --backup <备份文件.db> --scope <名字> --db <目标 memory.db>

# ② 确认数字无误后再真写
node _dbpreview/tool-restore-scope.mjs \
  --backup <备份文件.db> --scope <名字> --db <目标 memory.db> --apply
```

Windows 路径示例：

```powershell
node _dbpreview/tool-restore-scope.mjs `
  --backup "D:\dsh-fatfishdream-memory\_scope-delete-backups\20261212-035631-desktop-02d3.db" `
  --scope desktop `
  --db "D:\dsh-fatfishdream-memory\memory.db"
```

**参数**：

| 参数 | 必填 | 说明 |
|---|---|---|
| `--backup <路径>` | ✅ | `_scope-delete-backups/` 里挑一个 `.db` |
| `--scope <名字>` | ✅ | 要恢复的工作区名（**区分大小写**） |
| `--db <路径>` | ❌ | 目标库，默认 `D:\dsh-fatfishdream-memory\memory.db` |
| `--apply` | ❌ | **不加就是 dry-run**，只报数字不写 |
| `--json` | ❌ | 输出机器可读的 JSON（给脚本/自动化用） |

**dry-run 会告诉你**：备份里该 scope 有多少行、目标库里现在有多少行、
将插入多少、会跳过多少。

**`--apply` 的保证**：

- 写之前**再走一遍 dry-run** 并把摘要打印出来
- 整段写入包在**一个事务**里，任何一步失败就整体回滚 ——
  不会留下「恢复了一半」的库
- 提交前会自检行数（原有 + 新增 = 实际），对不上就回滚
- 每写一行都**同步 FTS 索引**（用的是生产模块的 `syncFts`，不是裸 SQL）
- **幂等**：重复跑不会翻倍

> **本机 `node` 不在 PATH 时**（实测常见），用 DSH 自带的运行时：
> ```powershell
> $env:ELECTRON_RUN_AS_NODE = 1
> & $env:DSH_NODE_EXECUTABLE _dbpreview\tool-restore-scope.mjs --backup ... --scope ... --db ...
> ```

---

## 3. 恢复的三个必须知道的限制

这三条都是审计**实测**出来的，不是理论风险。

### ① 重新插入之后，`id` 会变

目标库的 `id` 是自增主键，备份里那批老 id 早被别的数据占了（删行不会重置计数器），
所以工具**故意不复制 id**，让目标库自己分配。

- ✅ **功能无影响**：本仓库靠 `scope + ts` 关联，不靠 id
- ⚠️ **但以前日志/聊天里记过的具体 id 会指向别的行**
  —— 如果你曾经把某条记忆的 id 写进笔记（比如「看 `logs` 的 #2647」），
  恢复后那个 id 已经不是原来那条了。按正文或时间重新找。

### ② 必须重建 FTS 索引

五张业务表各挂一个 **contentless** FTS5 虚表，主表和索引是**两份独立数据**。
只 INSERT 主表不写索引的后果是：

- 按 id 查得到，但**永远搜不到**（而且是静默的，不报错）
- 反过来手工往索引里塞，会留下「搜得到但主表没有」的鬼行

**工具已经自动处理**（每插一行就调一次 `syncFts`）。
但**如果你自己写 SQL 往主表灌数据，这一步一定会漏** —— 那是本项目的硬约束 5：
不要用任何脚本/编辑器直写 `memory.db`。

> 顺带一提：硬约束 5 说的「直写会损坏数据库」不是格式洁癖。
> contentless FTS 的 `'delete'` 指令要靠**原值反查**索引项，
> 值对不上时不是删不掉，就是抛 `database disk image is malformed` ——
> 那个错误名会把人引向「库坏了」这条死路，而真正的根因只是「索引里没这一行」。

### ③ `state.json` 的项目登记不会自动补回

`state.json` 里记着「工作区目录 ↔ scope 名」的映射，它**不在** `memory.db` 里，
所以恢复数据库不会顺带把它补回来。

- 表现在 GUI 上：那个工作区可能暂时**不出现在工作区列表里**
- **但目录还在的话，重开一次会话就会自动重新登记** —— 通常不用管
- 如果目录已经被你删了/搬走了：登记不回来是正常的，记忆本身还在库里，
  等目录回来再开会话即可

---

## 4. ⚠️ 不要整库覆盖

[STORAGE.md](STORAGE.md) 里那条「用备份文件覆盖 `memory.db`」的恢复方式
**只适合整库回退**，绝不适合「只想恢复一个工作区」。

**为什么**：备份是**删除那一刻的整库快照**。整库覆盖 = 把整个数据库的时钟
拨回那一刻 —— 备份之后**所有**工作区写入的新数据（别的项目的流水、规则、
原文归档、情绪记录）会一起**退回**。你以为只还原了一个工作区，
实际把其他所有项目最近的工作也抹掉了。

**判据**：只要你想恢复的**不是整库**，就走 `tool-restore-scope.mjs`。

真要做「整库回退」也不是不行 —— 但那是最后手段，必须清楚代价：
**备份之后的一切写入都会消失**。做之前先按
[STORAGE.md](STORAGE.md) §6 的 `VACUUM INTO` 方式把**当前库**再备份一份，
否则连后悔的机会都没有。

---

## 5. 恢复完该验证什么

工具会自己报数字（`inserted` / `skipped` / `verified.before` / `verified.after`），
你也可以自己复核这几条：

1. **行数对得上**：目标库里该 scope 的行数 = 原有 + 新增
   （对照 `manifest.jsonl` 里那次删除的 `deleted` 字段）
2. **搜得到**：在 GUI 里搜一句恢复内容里的词，能命中
3. **别的 scope 没被动**：其他工作区的数据量应该和恢复前一模一样

如果第 1 条对不上，看工具的输出 —— 它会在提交前自检并**回滚**，
失败信息里会写明「原有 X + 新增 Y = Z，实际 W」。

---

## 6. 备份会一直留着吗

**会。插件永不自动删 `_scope-delete-backups/` 里的备份** —— 那是删除唯一退路。

代价是它会长大：每个备份都是一份完整库快照（本机实测约 40 MB/份）。
删过很多工作区之后，这个目录可能比 `memory.db` 本身大得多。
要清理就**自己手动**挑旧的删，别写自动清理 —— 自动删备份是这个项目里
最不该有的「优化」。
