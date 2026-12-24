# 会话库 / 会话迁移插件 设计文档

- 版本：v0.8.0
- 日期：2026-12-24
- 状态：已实现并作为基线发布（`v0.8.0`）；2026-12-24 按 0.8.0 实现校对
- 工作目录：`C:\Users\ktypc\Desktop\dsh-sessions-migration`

> 本文档描述**当前实现**，不是初始设计草案。早期草案里的 Phase A/B/C 划分、`previewLimit` 等配置项已被实际实现取代。

## 1. 目标

一个 DSH（DeepSeek Harness）插件，围绕"会话"提供四块能力：

1. **会话库页面**（侧边栏入口 + 主面板）：以工作区为主体列出磁盘上的全部会话，按组折叠、默认展示前 N 条、「查看全部」、搜索、`未归档 / 全部` 筛选、勾选后批量操作。
2. **会话包导出**：把选中会话打成 ZIP（`manifest.json` + 原始日志字节），可选附带**工作区目录下的文件**，并用目录浏览器点击挑选要排除的目录/文件。
3. **会话包导入（迁移）**：校验包、预览冲突、为源工作区选择目标工作区、选择工作区文件冲突策略，然后落盘并用官方服务把会话挂回工作区。
4. **回收站与操作日志**：删除先进回收站（可恢复），永久删除需输入确认；所有动作写入操作日志页。回收站工具栏另有**「清理孤立附件」**入口：先只读统计无任何会话或回收站条目引用的附件，确认后只删除校验通过且仍无引用的对象。

### 非目标

- 从 Claude Code / Codex 等第三方工具导入历史
- 云端/远端仓库同步（讨论过方案，尚未实现）
- 包口令加密（讨论过 AES-256-GCM + PBKDF2 方案，尚未实现）
- 重启 DSH 本体（见 §8.3，插件层面不可行）

## 2. 已核实的环境事实

### 2.1 会话日志

- 根目录：`$DSH_HOME/sessions`（本机 `C:\Users\ktypc\.dsh\sessions`）
- 布局：`--<规范化 cwd>--/<session-id>/session.v4.jsonl.zstd`
- 物理格式：多个独立 zstd 帧拼接；第一帧只含 header，之后每批追加一帧。Node 的 zstd 同步 API 只解第一个帧，插件按帧循环解压。
- header 字段：`type="session"`、`version`、`id`、`createdAt`、`cwd`，可选 `parentSession`、`origin="subagent"`、`agentPreset`
- DSH 0.4 起会话事件新增 `environment/change`（记录会话跟随的环境 id）；插件只把它当不透明帧保留 / 搬运，不改写或移除。改写 cwd 时只替换首帧 header，后续所有事件帧字节不变（缺少附件时的降级重写只针对引用附件的事件）。
- **同一会话目录可能同时存在多份格式日志**（`session.jsonl.zstd`、`session.v3.jsonl.zstd`、`session.v4.jsonl.zstd`…）。改写 cwd 时必须按 `v4 > v3 > 原始` 择优定位当前格式文件，并改写**全部**日志——只改第一个文件会让导入会话的 cwd 校验失败（插件 0.4.0 修复）。
- `projectKey(cwd)`：`/`、`\`、`:` 合并成单个 `-`；`[A-Za-z0-9._-]` 原样保留；其它字符写成 `~XXXX`；结果形如 `--C-Users-ktypc-Desktop-Misc--`。

### 2.2 工作区注册表

- 文件：`$DSH_HOME/storages/workspace.json`
- 结构（DSH 0.4 / workspace 存储 v3）：`global.workspaceIds`（顺序）、`global.archivedSessionIds` / `global.pinnedSessionIds`、`tables.workspaces[id] = { title, defaultEnvironmentId, sessionIds[], createdAt, updatedAt }`、`tables.environments[id] = { resources: [{ kind: "dir", path }, ...], ... }`；`tables.workspaces` 不再保存 `path`。
- 主目录解析：DSH 0.4 用 `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)`（同步）取工作区默认环境的主目录；插件在它缺失 / 抛错时退回 `environments.get(id).resources` 中第一个 `kind: "dir"` 资源。旧版 DSH 仍用 `Workspace.path`；是否采用 0.4 的归属规则以 registry 是否提供 `environments.mainDirectory` 判定。
- 归属规则：DSH 0.4 的 `attachSession` 不再按 cwd 校验成员，且**一个会话只能被一个工作区记账**（重复挂到别的工作区抛 `WorkspaceSessionOwnedError`，同一工作区重复挂载幂等）；多个工作区可共享同一主目录，`resolveByPath` 取注册表顺序的首个。旧版 DSH（<0.4）仍是创建时按 cwd 附着、启动时不重扫。
- 插件导入时仍会把日志 header 的 `cwd` 改写为映射目标的主目录；0.4 下它不再是归属条件，但仍是会话起始目录、项目目录键与工作区文件恢复的落点依据。

### 2.3 附件

- 根目录：`$DSH_HOME/attachments/v1`
- 图片：`objects/<sha256 前两位>/<sha256>`，会话里引用为 `sha256:<hash>`
- 通用文件：规范对象 `file-objects/<prefix>/<digest>`，`files/<prefix>/<digest>/<name>` 是指向它的硬链接
- 内容寻址：相同字节只存一份；因此"恢复字节 = 引用自动命中"，导入时**不需要改写日志**
- 附件引用索引缓存：`$DSH_HOME/cache/sessions-library/attachment-index.json`（可重建；按每个会话日志的签名缓存其引用摘要集合），供永久删除与孤立附件清理判断引用。

### 2.4 派生数据（可重建，不迁移）

投影缓存 `$DSH_HOME/storages/session_projcache/`、成本账本 `storages/cost-meter/ledger.json`、SQLite 检索索引。

### 2.5 硬约束

1. **持久化层没有删除 API**，删除/移动/覆盖都是文件级操作，路径校验与安全防护由插件承担。
2. **标题在日志里**（log-backed），随日志迁移；**工作区归属、置顶、归档状态不在日志里**，跨机必然丢失，因此导入包需要自带清单，并在导入后用官方服务重新挂载。DSH 0.4 的 `environment/change` 事件只记录环境 id（Identifier，标识符），环境本身仍属于工作区注册表、不随包迁移；0.4 的「单会话单工作区」约束意味着多目标映射只能把会话归入第一个可用目标（见 §9.6）。
3. **打开中的会话占用会话文件**，删除要等 Host 重启（见 §8.2）。

### 2.6 桌面外壳与 Host 的关系（决定"能不能重启"）

- Electron 外壳用 `spawn` 把 Host 起成**子进程**，并监听 `child.once('close')`：Host 一旦退出就判定为故障，弹出「应用无法启动或已意外停止」。
- 外壳→Host 的控制消息只有 `shutdown`、`quit-inspection`、`update-tasks`；Host→外壳只有 `ready`、`platform-session`、`fatal`、`shutdown-complete` 与控制响应。**没有"请求重启"的消息类型**。
- 因此插件**不能**重启 DSH；详见 §8.3。

## 3. 页面规格

### 3.1 入口与插槽

- `sidebar.panellist` 注册一行：图标 + 「会话库」
- `main` 注册同 key 的页面

### 3.2 布局（插件 0.4.0 起）

```text
┌ 会话库   [状态摘要]                          [刷新] [回收站] [操作日志] ┐
│ [🔍 搜索标题或工作区            ✕]  [未归档|全部]      [展开/收起]      │
├──────────────────────────────────────────────────────────────────────┤
│ ▾ Misc  C:\Users\ktypc\Desktop\Misc                  37 个会话  1 天前 │
│   ☐ 检查 dsh 最新版本                                       1 天前    │
│   ☐ 安装 GitHub Skills 仓库                                 5 天前    │
│   …（默认前 5 条）                                                    │
│   [查看全部 37 条]                                                    │
└──────────────────────────────────────────────────────────────────────┘
      [ 移入回收站 ] [ 导出所选 ] [ 清除选择 ]   ← 毛玻璃浮动 dock
```

- 正文限制在 1200 px 内容列居中
- 分组是卡片（1 px 描边、14 px 圆角、3.5% 表面色）
- 数据来源（`工作区 follow · 会话 persistence · 标题 batch`）固定在面板页脚，滚动区之外；会话库视图给页脚留 62 px 以避开 dock

### 3.3 交互

| 动作 | 行为 |
|---|---|
| 点击分组头 | 展开/收起；**收起时同时清掉该组的「查看全部」状态**，再展开回到前 5 条 |
| 展开/收起（工具栏） | 全部展开；全部收起时清空所有组的查看全部状态 |
| 点击会话行 | `ctx.uiWorkspace.openSession` 打开 |
| 行尾勾选框 | 多选；组头复选框为三态（全选/半选/未选），只作用于当前显示的会话 |
| 进入回收站 / 操作日志 | **清空会话库的勾选**（防止带着旧选中集合批量删除/导出） |
| 搜索 | 本地过滤标题与工作区名 |

### 3.4 筛选与排序

- `未归档`（默认，排除 `archivedSessionIds`）/ `全部`：展开状态按视图分别记忆（localStorage）
- 组内：置顶在前，其余按最后活动时间倒序；工作区按注册表顺序，未分组桶固定最后

### 3.5 边界情况

| 情况 | 处理 |
|---|---|
| 会话 cwd 无对应工作区 | 归入未分组，组名取目录尾段 |
| 工作区无可见会话 | 该组显示 0 条但仍可见（库页面是会话浏览器） |
| cwd 目录已不存在 | 照常显示，行上标注 |
| 会话文件损坏 | 该行标记无法读取，不阻塞整页 |
| 超大工作区 | 只渲染前 5 条，展开后追加 |

## 4. 数据流与 Host 路由

### 4.1 快照聚合

| 数据 | 来源 |
|---|---|
| 会话列表 + header | `ctx.sessionPersistence.list()` |
| 标题 | `ctx.sessionQuery.readTitleSnapshots(ids)` 批量读取 |
| 工作区名/路径/顺序 | `workspaceController.follow()` 基线（0.4 的 `WorkspaceView` 仍带 `path`，缺省时由 `environments[].resources` 回填）；回退 `ctx.workspaceRegistry.list()`（0.4 经默认环境解析主目录） |
| 归档 / 置顶集合 | 基线快照 |
| 最后活动时间 | 控制器摘要，缺失时回退 header.createdAt |

快照步骤各自有超时与降级路径，并写入 `$DSH_HOME/cache/sessions-library/debug.log`；客户端按需轮询 + 「页面之外发生点击/按键后去抖重读」保持同步。

### 4.2 路由（全部为 `POST /api/sessions-library/*`）

| 路由 | 用途 |
|---|---|
| `snapshot` | 会话库快照 |
| `delete-preflight` / `delete` / `delete-progress` | 删除预检、执行、进度轮询 |
| `trash-list` / `trash-restore` / `trash-purge` | 回收站列表、恢复、永久删除 |
| `purge-preflight` | 永久删除前统计将清理/保留的附件（只读） |
| `orphans` / `orphans-cleanup` | 孤立附件只读预检、确认清理 |
| `logs` / `logs-clear` / `logs-delete` | 操作日志查询、清空、删除所选 |
| `export` | 导出会话包 |
| `workspace-preflight` | 统计所选会话所属工作区目录的文件数与体积 |
| `workspace-browse` | 排除项的目录浏览器（单层最多 500 项、目录优先、锁定工作区根） |
| `import-list` / `import-preflight` / `import-run` | 导入向导三步 |

以上共 19 条路由（启动日志：`route registered 19`）。

## 5. 导出设计

### 5.1 包格式

```text
manifest.json
sessions/<sessionId>/<原始日志文件名>       # 逐字节复制
workspaces/<workspaceId>/<相对路径>          # 可选：工作区文件（工作区目录里的项目文件）
attachments/v1/objects|files/…               # 0.5.0 起：会话附件对象，按哈希原样携带
```

`manifest.json`：`format='dsh-sessions-library-export'`、`version=1`、`exportedAt`、`source.dshHome`、`workspaces[]`、`sessions[]`，可选 `workspaceFiles[]`（含每个文件的 `name`/`bytes`/`mtime`）与 `workspaceExcludePaths[]`，可选 `attachments[]`（`attachmentId`/`kind`/`name`/`mediaType`/`bytes`）与 `attachmentsMissing[]`（导出时本机就没有对象的引用）。

### 5.2 工作区文件

- 勾选「包含工作区文件」后，按所选会话所属工作区统计并打包**工作区目录下的全部文件**（早期版本称「工作区附件」）
- **没有内置排除**：`node_modules`、`.git`、`dist` 等一律不自动跳过，排除项完全由用户点选
- 用户通过目录浏览器勾选目录（排除整棵子树）或单个文件；选择**只在本次导出有效**，取消或导出完成后清空
- 上限：单工作区 200 MB / 5000 个文件；整包 512 MB。超出时预检与结果都会提示截断

### 5.3 安全与边界

- 排除路径必须是绝对路径，含 `..` 的条目被丢弃，最多 500 条
- 浏览器不能越过工作区根目录（Host 侧同样拒绝越界与前缀相似的兄弟目录）
- 打包在内存中构建 ZIP，因此整包上限设为 512 MB

## 6. 导入设计

### 6.1 流程

1. `import-list`：扫描目录列出候选 ZIP
2. `import-preflight`：解析清单 → 逐会话判定冲突（`exists` / `archived` / `pending` / `missing`）、父会话完整性、逐工作区的会话数与**文件数与体积**
3. 用户在预览里为每个源工作区选择目标工作区（默认：本机存在同路径则自动选中，否则「未分组」），并选择冲突策略
4. `import-run`：恢复附件（含别名重建与可用性判定）→ 逐会话落盘 → 改写日志头 cwd → 挂到目标工作区并置顶（DSH 0.4：只挂第一个可用目标，其余目标警告）→ 记录操作日志 → 最后恢复工作区文件；收养本地归档副本在同一循环内处理（取消归档、迁移/改写 cwd、挂载、记 `adopt`）

### 6.2 冲突策略（工作区文件）

| 策略 | 行为 |
|---|---|
| `skip`（默认） | 目标已存在的文件保留不动 |
| `overwrite` | 用包内版本替换 |
| `newer` | 按 manifest 记录的 `mtime` 与本地修改时间比较，仅包内更新时替换；旧包无时间记录按跳过 |
| 同名目录 | 三种策略都计入失败，绝不删除目录 |

### 6.3 未映射（未分组）的语义

会话与文件是两条独立路径：

- **会话**照常落盘到 `sessions/<源路径编码>/<id>/`，在库里显示为未分组；
- **工作区文件一个都不写**（结果里该工作区标 `unmapped`，文件计入跳过），因为包里只有源机器的绝对路径，瞎猜落点会污染别的工作区；
- 预览阶段会在「映射为未分组 + 该工作区带文件」时显示橙色提示，选定目标工作区后提示消失；
- 补导技巧：重新导入同一包并选目标工作区——会话因 id 已存在被跳过，文件会正常写入。

### 6.4 会话挂载的可见性竞态与 DSH 0.4 单归属

`workspace.attachSession(id)` 会通过持久化列表校验会话是否存在。导入刚写完文件时该列表可能落后一次刷新，调用抛错且异常曾被静默吞掉，会话永久停在未分组。现在的做法：

1. 轮询持久化列表直到能看到新会话（最多 3 秒）再 attach；
2. 失败后等 1.5 秒重试一次；
3. 仍失败写 `[import] attach-fail` 日志，并作为警告出现在导入结果里。
4. DSH 0.4 的 `attachSession` 不再用 cwd 决定归属，但一个会话只能属于一个工作区。`selectAttachTargets` 先按 `registry.get(id)` 与 `attachSession` 是否存在过滤目标，取第一个可用项；其余可用项（`dropped`）和不可用项（`unavailable`）分别写入结果 `warning`（实际归入 id + 被忽略 id / 不可用 id）。导入、归档副本收养、回收站恢复共用此选择与警告逻辑；0.4 下 `cwd` 改写仍保留，用于起始目录、项目目录键和文件落点。旧版 registry 保留多目标挂载。

### 6.5 安全

- ZIP 条目路径穿越校验；解压体积按**实际输出**计（上限 1.5 GB），条目数上限 20000
- 会话 id 只接受单一路径段；manifest 与回收站清单都做校验
- 改写 cwd 时只改日志头，历史事件帧字节不变
- 导入后不自动唤醒 agent

## 7. 回收站与删除

### 7.1 数据位置

| 路径 | 内容 |
|---|---|
| `$DSH_HOME/sessions-trash/<时间戳>-<会话id>/` | 回收站条目（`session/` + `manifest.json`） |
| `$DSH_HOME/sessions-library/pending-trash.json` | 待重启整理的删除队列 |
| `$DSH_HOME/sessions-library/audit.log` | 永久删除审计（只追加） |
| `$DSH_HOME/sessions-library/operations.log` | 操作日志（JSONL，保留最近 1000 条，页面上限 500 条） |

### 7.2 删除语义

- 运行中的会话：硬阻止，不允许删除
- 已加载但空闲：归档 + 排队（`pending:` 前缀，界面显示「待重启整理」），重启后由 Host 启动流程完成搬移
- 已在队列中：待重启整理的条目可直接「恢复」；带永久删除意图（`purge: true`）的须先「放弃永久删除（留在回收站）」，之后才显示「恢复会话」
- 恢复：仅当删除前未归档时才取消归档（`wasArchived` 幂等记录）
- 批量上限 100 条，超出会明确告知只处理前 100 条

### 7.3 为什么不能由插件重启 DSH

见 §2.6：外壳把 Host 的任何退出都判定为故障，且没有重启消息类型。插件里唯一"能跑通"的办法是从外部助手进程**强杀整个进程树再启动**，代价是可能丢失正在写入的会话内容，因此**未实现**（0.4.0 曾实现过一版，因触发崩溃对话框而回滚，见 §9）。

## 8. 操作日志

每条记录包含时间、动作（删除/恢复/永久删除/导出/导入/收养）、会话 id 与标题；页面支持搜索、排序、勾选删除与整表清空。写入使用临时文件 + `rename` 的原子写法。

## 9. 版本历史

| 日期 | 版本 | 变更 |
|---|---|---|
| 2026-10-22 | v0.1 | 初稿：会话库页面规格、导入范围与安全口径 |
| 2026-10-30 | 0.3.0 | 首个基线：会话库、导入、回收站、操作日志 |
| 2026-11-02 | 0.3.1 | 导出工作区附件 + 排除目录浏览器 + 导入冲突策略；修复导入 attach 竞态 |
| 2026-11-06 | 0.4.0 | 界面整体重做；回收站按工作区分组；导入预览提前警告；一批数据归属与原子写修复；**回滚**"从回收站重启 DSH"功能（会触发外壳崩溃提示） |
| 2026-11-16 | 0.5.0 / 0.5.1 | 导出/导入携带会话附件；文案改为「工作区文件」 |
| 2026-11-16 | 0.6.0 | 永久删除按引用计数清理附件（含预检） |
| 2026-11-19 | 0.6.1 | 修复只读附件删除的 EPERM |
| 2026-11-25 | 0.6.2 | 导入路径穿越、索引完整性、flush 顺序与加载守卫 |
| 2026-11-25 | 0.7.0 | 队列合并写、幻影清扫、索引缓存、导入 SHA-256、客户端预检令牌；测试入库 |
| 2026-11-25 | 0.7.1 | 工作区恢复 link 防护、恢复队列合并写、缓存回退、未知附件布局拒绝 |
| 2026-11-25 | 0.7.2 | 索引完整性回归修复（无日志目录） |
| 2026-11-25 | 0.7.3 | 孤儿附件清理：只读预检 + 重新计数 + 全量校验 + 审计 |
| 2026-11-25 | 0.7.4 | 界面 verifiedCount、确认按钮门槛、审计记录摘要 |
| 2026-11-25 | 0.7.5 | 流式 SHA-256、孤儿预检校验预算 |
| 2026-12-15 | 0.7.6 | 兼容 DSH 0.3.0-rc.2：放宽 engines.dsh 上界并登记 dshReleases（仅声明与文档，无逻辑变更） |
| 2026-12-18 | 0.7.7 | 孤立面板空态可达；队列三态与写失败回报；回收站不可读标不完整；flush 竞态；ZIP 解压上限；导出先预算 / 跳链接；缓存与 JSONL 完整性 |
| 2026-12-21 | 0.7.8 | 导入附件按 SHA-256 判可读与 failedHashes；入口日志不完整纳入清理计划；partial 计数；附件库枚举完整性；孤儿预算防饿死；签名精度；ZIP CRC32；导出预检 pending |
| 2026-12-21 | 0.7.9 | 会话库左键按住拖动连续勾选（可见行区间、锚点取反、边缘自动滚动、拖动后点击抑制、单击语义不变）；新增客户端测试 |
| 2026-12-21 | 0.7.10 | 拖选扩展到工作区标题（整组，当前筛选范围内含折叠/隐藏行）与回收站家族卡片（跨 bucket、按钮排除、折叠 bucket 不参与）；统一选择项 + target 语义与点击守护 |
| 2026-12-24 | 0.8.0 | 兼容 DSH 0.4.0-alpha.1：放宽 engines.dsh；工作区主目录改由 environments 解析并兼容旧 path；v3 存储回退 / follow 基线回填；单归属只挂首个可用目标并补齐警告；`environment/change` 原样保留 |

### 9.1 0.7.0 的行为约定

- **队列合并写**：`pending-trash.json` 的修改按会话 id 应用在最新文件之上（`applyPendingTrashOps`），不再写回请求开始时的快照；损坏的队列文件会先复制成 `.corrupt-<时间戳>`。
- **延迟 flush 顺序**：先写 `manifest.json`，再 `rename` 会话目录；`rename` 失败只清理本次新建的条目并保留队列记录重试。flush 开头清扫“manifest 的 id 仍在队列且没有 `session/`”的条目（审计动作 `trash-phantom`），带 `session/` 的条目不动。
- **加载守卫**：flush 删除前检查 `agents.get(id)`，仍被加载的会话保留在队列里，下次启动再试。
- **附件索引**：解码必须逐帧完整（zstd 魔数开头但无法成帧即判不完整）；`buildAttachmentOwners` 的完整性标记传播到 `planAttachmentCleanup`，不完整时 `deletable` 为空、`keptUnverified` 计数，并写入审计、`debug.log` 与结果弹框。索引按 `名称+精确 mtimeMs+ctimeMs+size` 缓存到 `cache/sessions-library/attachment-index.json`（0.7.8 起），不完整的扫描不缓存。
- **导入校验**：`attachments/…` 成员写入前一律校验 SHA-256 与路径摘要一致；别名重建前校验规范对象本身；不合法名字（分隔符、盘符、控制字符、保留设备名）拒绝。
- **审计形状**：会话级永久删除仍写 `action: "purge"`（含 `entries`）；延迟 flush 的附件汇总单独写 `action: "purge-attachments"`。
- **孤儿附件**：预检只读，清理会重新计算会话与回收站引用、对每个候选路径做完整 SHA-256，索引不完整时整体拒绝；删除记 `action: "orphan-cleanup"`。
- **测试**：`test/host.test.mjs` 在临时 `DSH_HOME` 下覆盖上述 Host 路径，不触碰真实 `~/.dsh`；0.7.9 起 `npm test` 还会运行 `test/client.test.mjs`（见 §9.4）。

### 9.2 0.7.7 的行为约定

- **队列三态**：`pending-trash.json` 缺失 = 合法空队列；读错、坏 JSON 或缺 `items` 视为不可读（损坏文件仍备份为 `.corrupt-<时间戳>`），`applyPendingTrashOps` 拒绝在不可读队列上合并写；队列写失败时取消永久删除 / deferred / queued 的结果改报 failed。
- **回收站不可读**：非 ENOENT 的回收站根读取错误计入 `health.incomplete`，使孤儿清理、永久删除的附件计划保守拒绝。
- **启动整理**：每轮开头与若干 `await` 之后重新读取并比对队列快照，`isLoaded` 在移动前复查；收尾只删除仍与快照一致的记录。await 期间若恰好被恢复，目录不会被移动，但会话可能已被 detach 失去工作区分组（见 §10）。
- **ZIP 与导出**：解压按剩余预算传 `maxOutputLength`（导入解压与 manifest 预览都在分配前设限）；导出在读取之前先 `stat` 判预算，会话目录中的符号链接 / junction 跳过。
- **完整性**：附件索引缓存要求 `version: 1` 且逐条校验 64 位摘要；含 `attachmentId` 的坏 JSONL 行计入扫描不完整与导出的 `attachmentScanIncomplete`。

### 9.3 0.7.8 的行为约定

- **导入附件可读性**：`isAttachmentReadable` 按 SHA-256 校验图片对象或别名文件的内容；`restorePackageAttachments` 返回 `failedHashes`，其摘要与不可读引用一起进入 `missingAttachmentHashes` 并按缺失降级。本地同名但字节不同的损坏对象 / 别名会先清只读位，再被包内已校验字节覆盖。
- **入口日志完整性**：`planAttachmentCleanup(sessions, entryHealth)` 把被删会话自身日志读取的不完整计入 `indexIncomplete`；永久删除预览、回收站永久删除与启动整理均传入 entryHealth，入口日志损坏时整批附件保留。
- **部分删除**：`deleteAttachmentObject` 返回 `partial`（一个摘要已有路径被删、另有路径失败）；汇总与审计带 `partial` / `failedPaths`，界面提示剩余路径可通过「清理孤立附件」再次清理。
- **附件库枚举完整性**：`enumerateAttachmentStore(health)` 的非 ENOENT 失败计入 `inventoryIncomplete` 并并入 `indexIncomplete`；孤儿报告此时不校验候选，清理整批拒绝。
- **孤儿校验预算**：只有本轮已有至少一个通过校验的候选时预算才停止扫描；若已尝试的候选全部失败，会继续扫到发现通过项或扫完（全部失败时实际尝试数可超过 200）。`verifiedBytes` 为已通过校验的字节数，`orphanBytes` 为全部无引用候选的总字节。
- **日志签名**：先探目录，读失败返回 `null`（绝不缓存为空签名）；签名用精确 `mtimeMs:ctimeMs:size`。
- **ZIP CRC32**：导入解压与 manifest 预览都会比对 central 目录的 CRC32 与实际解压字节，不符则拒绝。
- **导出预检**：客户端在预检在途 / 重试期间禁用「开始导出」；`includeWorkspaceFiles` 不采用 `failed:true` 的旧预览；失败后「返回修改位置」保留 `preflightError`，待重新统计成功才解除。

### 9.4 0.7.9 的行为约定

- **拖动连选**：会话库（未归档 / 全部）当前渲染的 `.sl-row[data-session-id]` 支持按住鼠标左键拖动连选。在行内任意非按钮处或复选框上按下左键，移动超过 5px 后成为拖动；目标态 = 按下时起点行勾选状态的取反（未选起拖 → 勾选，已选起拖 → 取消），起点到当前指针行之间的可见行（DOM 顺序，含两端）全部设为目标态；范围外与已扫过的行不被回退。折叠组、未「查看全部」而未渲染的行不参与。
- **单击不变**：未超过阈值的按放仍是普通点击（复选框切换该会话；行打开会话；Enter / Space 键盘行为照旧）。拖动结束后设置一次性 click 护符，行与复选框的 click 处理器消费它（键盘路径不消费），避免误打开会话或重复切换；下一次行内按下会清除护符，另有 600ms 超时兜底。右键、行内 `button / a / input / textarea / select`（如「取消归档」）不启动拖动。
- **自动滚动**：拖动中指针位于 `.sl-scroll` 上下边缘 56px 内时以 requestAnimationFrame 逐帧滚动，步长 1–18px（越靠边越快）；每帧滚动后重新命中指针下的行并应用目标态，滚到尽头自动停止。指针离开窗口（mouseout 且 relatedTarget 为 null）、窗口失焦、visibility 隐藏、按钮丢失（mousemove 的 buttons 无左键）或页面卸载都会结束拖动并取消 rAF。
- **范围边界**：仅会话库支持；回收站、操作日志、触屏、Shift 区间点击与键盘范围选择不在本版范围。拖动中行内文本选择禁用（`.sl-row { user-select: none }`），根节点带 `data-row-dragging="true"`（抓取光标），工具栏提示「按住拖动可连续勾选」（≤760px 视口隐藏）。
- **测试**：`npm test` 依次运行 `test/host.test.mjs`（Host 58 项）与 `test/client.test.mjs`（客户端 10 项：纯函数 / 接线 5 项 + 最小 React hooks 桩与合成 DOM 挂载真实 Page、驱动真实事件处理器 5 项）；`npm run check` 对四个文件做语法检查。客户端测试不启动浏览器、不触碰真实 `~/.dsh`。

### 9.5 0.7.10 的行为约定

- **统一选择项**：会话库把工作区标题 `group:<组 id>` 与当前渲染的可见会话行 `session:<会话 id>` 放进同一 DOM 顺序列表；回收站把当前渲染的 `.sl-trash-family` 卡片记为 `trash:<家族 key>`（`familyRoot || sessionId`）。每项带 `data-drag-item` / `data-drag-kind` / `data-drag-key`，指针命中用 `element.closest('[data-drag-item]')`；正在淡出的回收站家族（`data-removing="true"`）不计入列表。回收站列表的家族卡片带这些属性；永久删除确认弹窗的家族卡片不带这些属性（弹窗不使用 `sl-trash-family` 卡片标记）。回收站 bucket 标题（没有复选框）不参与。
- **单一全局 target**：按下时由锚点项算一次，整个拖动不变：会话行 = `!selected[id]`；工作区标题 = 该组当前筛选 / 搜索后的 `group.sessions` 非全选 → `true`（未选或部分选都整组全选）、已全选 → `false`（整组取消），与点击组复选框同向；回收站家族 = `!trashSelected[key]`。区间内每个项只应用这个 target，不再按自身状态二次翻转；已扫过项不因回退复原。
- **工作区标题的作用对象**：`groupsRef.current` 中经过未归档 / 全部筛选与搜索的 `group.sessions`，与组复选框一致：包含折叠与预览限制隐藏的会话；不含被筛掉的归档会话或搜索未命中的会话（这些 id 的已选状态保持原状）；未分组组同样适用。标题与行混排：支持标题↔标题、标题↔行、行↔标题；折叠组只有标题项，仍可整组选中。
- **点击守护**：拖动结束后一次性 click 护符由五处 click 处理器消费——会话行 onClick、工作区标题 onClick，以及会话 / 工作区 / 回收站三处复选框（复选框经 `onToggle(event)` 只在 `event.type === 'click'` 时检查，键盘 Enter / Space 不走护符）。普通单击工作区标题仍折叠 / 展开；行内「取消归档」、回收站「恢复会话 / 放弃永久删除」等按钮与拖选无关（`closest('button, a, input, textarea, select')` 排除）；「查看全部」不参与；回收站家族卡片本身没有 onClick。
- **自动滚动与边界**：`dragItemsInDom` / `dragItemUnderPointer` / `applyDragRange` 对三类项通用；指针位于 `.sl-scroll` 上下边缘 56px 内时每帧 1–18px 自动滚动并在滚后重新命中；`mouseout(relatedTarget=null)` / blur / visibility / buttons 丢失仍结束并取消 rAF。折叠 bucket 里的家族卡片不渲染，因而不参与拖选；搜索强制展开时可见即可拖。
- **视觉与提示**：根节点 `data-selection-dragging="true"`；抓取光标作用于 `.sl-row`、库组标题 `.sl-group-head[data-group-id]`、`.sl-trash-family`（回收站 bucket 标题不变）；`.sl-group-head, .sl-trash-family` 禁用文本选择；库工具栏提示的 title 说明工作区标题也可拖；回收站复选框 label 为「选择该回收站条目（可按住拖动连续勾选）」。
- **测试**：`npm test` 依次运行 `test/host.test.mjs`（Host 58 项）与 `test/client.test.mjs`（客户端 15 项：纯函数 / 接线 5 项 + 最小 React hooks 桩与合成 DOM 挂载真实 Page、驱动真实事件处理器 10 项）；`npm run check` 对四文件做语法检查。客户端测试不启动浏览器、不触碰真实 `~/.dsh`。

### 9.6 0.8.0 的 DSH 0.4 兼容约定

- **兼容范围**：`engines.dsh = ">=0.2.1-rc.3 <0.5.0-0"`。DSH 0.4 用 `semver.satisfies(runtimeVersion, range, { includePrerelease: true })` 校验，因此 `0.4.0-alpha.1` / `0.4.0-rc.1` / `0.4.0` 均接受，`0.5.0-alpha.1` 起拒绝。`dsh.compatibility.dshReleases` 只是第三方声明，DSH 实际只读 `engines.dsh`。
- **主目录解析优先级**：非空 `workspace.path` → `registry.environments.mainDirectory(defaultEnvironmentId)` → `registry.environments.get(defaultEnvironmentId).resources` 中第一个 `kind === "dir"` 的 `path` → `''`。`listWorkspacesSafe` 返回 `{ id, title, path, sessionIds }`；`normalizeBaseline` 同时用基线的 `environments[].resources` 为缺 `path` 的 `WorkspaceView` 回填。所有导出 / 导入 / 恢复路径都经此解析，不再直接读 `workspace.path`。
- **单归属目标选择**：只有 registry 具有 `environments.mainDirectory` 才启用 0.4 规则。目标按映射 / 清单顺序去重，过滤掉 `registry.get(id)` 不存在或无 `attachSession` 的项；只挂第一个可用项。`dropped` 是其余可用项，`unavailable` 是不可用项；警告文案含实际归入 id、被忽略 id 或不可用 id。导入 / 收养 / 恢复仍按 `imported` / `adopted` / `restored` 计数（不因忽略目标而计入 failed），`workspaceIds` 只列实际挂上的 id。旧 registry 返回全部目标，保留多目标归属。
- **v3 存储与回退**：follow 基线仍是首选（0.4 仍提供 `WorkspaceView.path`）；follow 不可用时 `readWorkspaceBaseline` 经 `listWorkspacesSafe(registry)` 生成 items，并直接读取 `global.archivedSessionIds` / `global.pinnedSessionIds`，v3 结构下仍有效。
- **`environment/change`**：日志中的该事件是 0.4 新增的事件类型，插件不改写、不重新生成、不移除；首帧 cwd 改写只重压缩首帧，其余帧原字节保留（附件缺失降级只替换引用缺失附件的事件内容）。跨机导入或映射后，历史事件里的 environment id 仍指向源环境；环境注册表不随包迁移。0.4 继续该会话时是否跟随旧环境未实机验证，列为已知限制。
- **测试**：`npm test` 运行 Host 68 项 + Client 15 项（共 83 项）。Host 新增 10 项覆盖上述主目录 / v3 回退 / follow 回填 / 导入预检 / 导入 / 收养 / 回收站恢复 / 单归属首目标回退与警告 / `environment/change` 帧保留；Client 15 项未改。`npm run check` 对四个文件做语法检查；CLI Node v24.19.0 与 Electron Node v24.22.3 均通过。客户端测试不启动浏览器、不触碰真实 `~/.dsh`。
- **实机验证**：2026-12-24 在运行中的 DSH 0.4.0-alpha.1 上将 0.8.0 安装到 desktop profile 并触发 profile 重组合（HMR 热加载，未重启 DSH）：`plugin activated`、`route registered 19`；自检 `follow:ok items=17`、`persisted ok items=177`、`summaries controller:ok items=177`、`end ok workspaces=17 sessions=177 archived=48`；`last-snapshot.json` 有 17 个工作区 / 7 个未分组会话 / 总计 177 / 归档 48；Client 的 `sidebar.panellist` 插槽中 `sessions-library` 条目 `active: true`。最终制品装入 desktop profile 后于 2026-12-24 11:00（Asia/Shanghai）再次热加载复核（未重启 DSH；`index.js` 内容哈希与工作树一致，mtime 11:00:34，03:00:38Z 被加载）：`plugin activated`、`route registered 19`，03:00:41Z 自检与上轮相同（`follow:ok items=17`、`persisted ok items=177`、`summaries controller:ok items=177`、`end ok workspaces=17 sessions=177 archived=48`），snapshot 与 Client 侧边栏仍正常。浏览器内交互操作未逐按钮人工点验，旧版 0.2.x / 0.3.x 未重新实机。

## 10. 已知限制与后续

| 限制 | 说明 / 可能的下一步 |
|---|---|
| 云端/远端仓库同步 | Git 仓库方案 (`packages/*.zip` + `index.json`) 设计与工作量评估已完成，未实现 |
| 包口令加密 | AES-256-GCM + PBKDF2 方案已讨论，未实现 |
| 打开中的会话无法立即删除 | 受 §2.5 约束；只能等重启。插件可做的是提示，而不是自动化重启 |
| ZIP 全内存构建 | 支持 GB 级包需要改流式写入（0.7.8 不纳入，留后续） |
| 附件索引首次构建 | 无缓存时同步解码全部会话日志；某会话日志签名变化时只重解码该会话，其余命中缓存；会话/日志很多时首次统计较慢 |
| 孤儿附件校验预算 | 每轮预检默认在前 200 个候选 / 512 MiB 后暂停（首个候选不受字节预算约束），但仅在本轮已有至少一个通过校验的候选时才暂停；若已尝试的全部失败会继续扫到发现通过项或扫完，因此全部失败时实际尝试数可超过 200。暂停的候选标为 `deferred`，清理后可重新打开面板继续校验 |
| 清理审计摘要 | 每批清理的审计最多记录前 200 个请求摘要（`digests`，可能包含因共享、校验失败、已不存在或删除失败而保留的摘要）；请求数超过 200 时置 `digestsTruncated: true` |
| 队列并发 | 单 Host 进程内已避免快照覆盖；多实例共用 `DSH_HOME` 时队列与索引缓存仍无文件锁（0.7.8 不做）。flush 的 await 期间若恰好被恢复，会话不会被移动，但可能已失去工作区分组 |
| 拖拽连选范围 | 会话库的可见会话行与工作区标题（整组按当前筛选的 `group.sessions`，含折叠 / 未「查看全部」隐藏行，不含被筛掉的归档或搜索未命中的会话）+ 回收站当前展开可见的家族卡片（折叠 bucket 内不渲染的不参与）。仍不支持操作日志、回收站 bucket 标题、触屏、Shift 区间点击、键盘范围选择与鼠标框选；折叠组自身的行不渲染但可通过标题整组选中 |
| 大工作区全量打包 | 去掉内置排除后由用户自行勾选；上限 200 MB / 5000 文件 |
| DSH 0.4 多目录环境与共享目录 | 主目录只取默认环境的第一个 `dir` 资源，其他目录不参与工作区文件导出 / 导入 / 恢复；多个工作区共享主目录时，导入预检按注册表首个匹配（与 `resolveByPath` 一致） |
| DSH 0.4 单会话单工作区与 `environment/change` | 一个会话只归入第一个可用目标，其余可用目标被忽略、不可用目标跳过，均在结果 warning 中说明；旧包多目标清单不能全部恢复归属；`environment/change` 事件原样保留，跨机后仍指向源环境 id，0.4 继续会话时是否跟随旧环境尚未实机验证 |
| 旧 DSH 兼容分支 | `<0.4` 的 `workspace.path` 与多目标分支由回归测试覆盖，但 0.8.0 未在 0.2.x / 0.3.x 旧版重新实机；旧标签与旧制品保持不变 |
| DSH 0.4 浏览器交互点验 | 实机确认 Host 启动、19 条路由、快照自检和 Client 侧边栏插槽注册；导入 / 导出 / 回收站等界面流程仅在自动回归与桩测试中验证，未在浏览器里逐项人工点击 |
