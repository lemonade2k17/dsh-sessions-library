# 会话库（dsh-sessions-library）

DeepSeek Harness 桌面端的会话管理插件：把 `~/.dsh/sessions` 下的会话按**工作区**分组列出来，并提供会话包的**导出 / 导入（迁移）**、**回收站**和**操作日志**。

- 侧边栏入口：**会话库**
- 主区域页面：会话列表、回收站、操作日志三个视图
- 纯本地：所有读写都发生在 `DSH_HOME`（默认 `%USERPROFILE%\.dsh`）内，不联网、不上传

## 功能

| 区域 | 能力 |
| --- | --- |
| 会话库 | 按工作区分组（卡片式，组内默认展开 5 条，可「查看全部」）；「未归档会话 / 全部会话」筛选；按标题或工作区搜索；一键展开/收起全部；分组折叠会重置该组的「查看全部」；**按住鼠标左键上下拖动可连续勾选 / 取消**：会话行、工作区标题都可做起点或被扫过（工作区标题 = 当前筛选下整组会话，含折叠 / 未「查看全部」隐藏的行），以起点状态取反为目标态，扫过区间依次应用；拖到列表上下边缘自动滚动；拖动松手后不误折叠、不误打开会话；单击 / 键盘 / 按钮行为不变 |
| 勾选操作（底部 dock） | 移入回收站、导出所选、清除选择；未勾选时按钮置灰不可点；进入回收站/操作日志会清空会话库的勾选 |
| 回收站 | **按工作区分组**，组可折叠；条目按家族整组勾选，工具栏可全选；恢复回会话库、永久删除（需输入「永久删除」确认）、被应用保留的会话会排队到下次启动整理，删除成功的条目带淡出动画。**永久删除会一并清理该会话带的会话附件，但只清「没有其他会话在用」的那些**：确认框先显示会删多少、会保留多少（被其他会话复用的保留），删除后列出实际结果。回收站工具栏另有**「清理孤立附件」**：第一次点击只读取预检（无引用附件的个数、体积、已校验数量），在面板里确认后才删除校验通过且仍无引用的对象；索引不完整时只提示、不提供清理。**条目卡片也支持按住鼠标左键上下拖动连续勾选 / 取消**（整张卡片任意非按钮处或复选框起拖；只覆盖当前展开可见的条目，折叠的工作区分组需先展开或搜索；恢复 / 放弃永久删除等按钮不启动拖动） |
| 操作日志 | 每条动作记录（含时间、动作、会话），可搜索、排序、勾选删除，也可整表清空 |
| 导出会话包 | 选中会话 → 导出为 ZIP（`manifest.json` + 原始 `session.v4.jsonl.zstd` 字节），可指定目标目录；默认附带**会话附件**（对话历史里引用的图片与文件对象，按哈希从 `attachments/v1` 取字节，对话框显示数量、体积与缺失数，可关闭；与会话日志、工作区文件共用整包 512 MB 上限）；可选附带**工作区文件**（工作区目录里的项目文件），并用目录浏览器点击挑选要排除的目录或文件（仅本次导出有效，锁定在工作区根目录内） |
| 导入会话包 | 预检（会话数、冲突、附件统计：需要 / 包内提供 / 本地已有 / 缺失，逐工作区文件数）→ 选择目标工作区 → 选择工作区文件冲突策略（跳过 / 覆盖 / 保留较新）→ 导入；包内会话附件会写回本地附件库（内容寻址，已存在且校验一致则跳过），包内与本地都拿不到的引用会降级为文字占位（默认开启，可在导入对话框关闭），避免会话之后每一轮失败；跨机器的会话会自动改写日志头里的工作目录（历史事件字节不变）。**若某工作区留在「未分组」且包里带了该工作区的文件，预览阶段就会橙字提示"这些文件不会写入"** |

## 安装

### 方式 A：本地目录（开发 / 单机）

1. 把本仓库复制到目标机器任意目录（例如 `D:\dsh-plugins\dsh-sessions-migration`，不需要 `.git`）。
2. 在目标机器的 profile 目录（默认 `%USERPROFILE%\.dsh\profiles\desktop`）建立目录联接：

   ```powershell
   cmd /c mklink /J "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-sessions-library" "D:\dsh-plugins\dsh-sessions-migration"
   ```

3. 在该 profile 的 `package.json` 里登记依赖与 bundle：

   ```json
   "dependencies": {
     "dsh-sessions-library": "link:D:/dsh-plugins/dsh-sessions-migration"
   },
   "dsh": {
     "profile": {
       "bundles": [ "...", "dsh-sessions-library" ]
     }
   }
   ```

4. **完全退出 DSH**（托盘图标退出，不是关闭窗口）后重新启动。

也可以直接用 DSH 的插件管理安装本地路径，它会替你完成第 2、3 步。

### 方式 B：离线包（tgz）或软件源（registry）

```powershell
npm pack     # 在本仓库生成 dsh-sessions-library-<version>.tgz
```

把生成的 `.tgz` 拷到目标机器，任选其一：

- 用 DSH 插件管理安装该本地文件；
- profile 的 `package.json` 写成 `"dsh-sessions-library": "file:D:/packages/dsh-sessions-library-0.5.0.tgz"`，然后在该 profile 目录执行 `pnpm install`；
- 若已发布到 npm 或私有源，直接按插件名安装。

各基线的现成包在 `release/v<版本>/`（含 `SHA256SUMS`）：当前最新为 `release/v0.7.10/dsh-sessions-library-0.7.10.tgz`。

### 安装完成后的自检

| 检查点 | 期望 |
| --- | --- |
| 侧边栏 | 出现「会话库」入口 |
| 页面 | 能列出本机会话；没有会话时显示空态 |
| 目录 | 自动创建 `~/.dsh/sessions-library/`、`~/.dsh/sessions-trash/` |
| 日志 | `~/.dsh/cache/sessions-library/debug.log` 里有 `plugin activated` 与 `route registered 19` |

## 兼容性

| 项 | 要求 |
| --- | --- |
| DSH | `>=0.2.1-rc.3 <0.4.0-0`（**0.2.1-rc.3** 上验证通过；**0.3.0-rc.2** 上已验证 Host 启动加载、19 条路由、快照自检，以及 0.7.7 的「清理孤立附件」确认流程（57 个对象全部清理）；其余客户端界面未逐项实机验证。兼容声明见 `package.json` 的 `dsh.compatibility`） |
| Node | `^22.19.0 \|\| >=24.0.0`（用到 `zlib` 的 zstd 同步 API） |
| 平台 | 插件本身跨平台；文中 `mklink` 步骤仅适用于 Windows，其他系统用 `ln -s` |
| 运行时依赖 | 无第三方包：Host 只用 `node:fs / node:os / node:path / node:zlib`，Client 只用 ModuleLoader 注入的 `react` |

> ⚠️ 插件调用的是 DSH 的内部服务，不是稳定公开 API。升级 DSH 后请回归验证，重点是这几项：
> Host 侧 `connection.fetch`、`sessionPersistence`、`sessionController`、`sessionQuery`、`workspaceController`、`workspaceRegistry`、`agents`；
> Client 侧 `uiWorkspace`、`sessions`、`slots`、`remote.directoryPicker`。

## 数据存放位置

全部位于 `DSH_HOME`（默认 `~/.dsh`）：

| 路径 | 内容 | 说明 |
| --- | --- | --- |
| `sessions/` | 会话本体（DSH 管理） | 插件只读浏览；删除即移出该目录 |
| `attachments/v1/` | 会话附件对象：`objects/<哈希前两位>/<哈希>`（图片）、`file-objects/<哈希前两位>/<哈希>`（通用文件的规范对象）与 `files/<哈希前两位>/<哈希>/<原文件名>`（带文件名的别名，通常是指向规范对象的硬链接） | DSH 的附件库，内容寻址（相同字节只存一份）；插件导出时读取被引用的对象（通用文件按 `attachments/v1/files/.../<原文件名>` 的包内路径携带），导入时补写并在需要时重建别名；**被引用附件的字节会随包携带** |
| `sessions-trash/<时间戳>-<会话id>/` | 回收站条目（`session/` + `manifest.json`） | 页面恢复或永久删除 |
| `sessions-library/exports/*.zip` | 导出的会话包 | 可自行备份/清理 |
| `sessions-library/operations.log` | 操作日志（JSONL，512 KB 上限，保留最近 1000 条） | 页面可删除所选或清空 |
| `sessions-library/pending-trash.json` | 待重启整理的删除队列 | 建议不要手改 |
| `sessions-library/audit.log` | 永久删除审计（只追加） | 排查用 |
| `cache/sessions-library/debug.log` | 调试日志，每次启动重置 | 反馈问题时附上 |
| `cache/sessions-library/last-snapshot.json` | 最近一次快照 | 排查用 |
| `cache/sessions-library/attachment-index.json` | 附件引用索引缓存（可重建） | 每个完整扫描的会话日志的签名到引用摘要集合；供永久删除与孤立附件清理判断引用，缺失或损坏后下次操作自动重建 |

## 卸载

1. 从 profile 的 `dsh.profile.bundles` 中删除 `dsh-sessions-library`；
2. 从 `dependencies` 中删除该依赖并执行 `pnpm install`（或直接删掉 `node_modules` 里的 junction）；
3. 可选：删除 `~/.dsh/sessions-library/`、`~/.dsh/sessions-trash/`。
   会话本体在 `~/.dsh/sessions/`，卸载插件不会影响它们。

## 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 装完看不到入口 | Host 半在启动时加载：必须**完全退出** DSH 再启动 |
| 点了按钮提示「插件 Host 端尚未加载新版本」 | 同上，Host 还是旧代码；Client 刷新页面即可，Host 必须重启 |
| `cannot get property "xxx" without inject` | DSH 版本与本插件不兼容，按上面的兼容性表处理 |
| 回收站/日志页没有勾选框 | Host 版本过旧（行 id 由 Host 下发），重启后出现 |
| 恢复了会话却仍显示「已归档」 | 删除**之前**它就处于归档状态，回收站会忠实还原该状态（设计如此） |
| 导入时提示「本地已存在」 | 该会话本地已存在：若它处于归档状态，导入会取消归档并归入所选目标工作区；可见的副本则跳过，避免覆盖 |
| 导入后提示「未能归入目标工作区」 | 会话已写入磁盘，但挂到工作区失败（早期版本在存储索引未刷新时会这样）。0.3.1 起会自动等待并重试；若仍失败，删除该会话后重新导入即可 |
| 导入后对话报 `ATTACHMENT_NOT_FOUND` | 会话历史引用了附件，但本机 `~/.dsh/attachments/v1` 里没有对应对象：多半是 0.3.x / 0.4.x 导出的包没带会话附件，或源机器上对象已丢失。用 0.5.0 从源机器重新导出（「包含会话附件」默认开启）再导入；源机器也没有的对象找不回来，导入时保持「缺失附件处理」勾选（默认开启），插件会把对应内容项降级为文字占位，会话即可继续对话 |
| 永久删除后附件还在不在 | 分两种情况：**只被这个会话引用的附件会一并删除**（图片对象、文件对象与带文件名的别名都清）；**还被其他会话引用的会保留**，否则那些会话之后每一轮都会失败。删除前的确认框会给出「将删除 N 个 / 将保留 M 个」，删除后也会列出实际结果；被应用占用、排队到重启后删除的会话同样先查共用再清理 |
| 工作区文件冲突怎么选 | 「跳过」最安全（保留本地已有文件）；「覆盖」用包内版本替换；「保留较新」只在包内文件修改时间更新时才覆盖，旧包没有时间记录时按跳过处理。目标路径若是同名目录，一律计为失败，不会删除目录 |
| 导入后侧边栏没看到 | 确认已重启并刷新页面；或到会话库「全部会话」视图查看（归档会话默认隐藏） |
| 一次能导出多少会话 | 单次 100 个（与删除共用同一批量上限）。勾选更多时导出对话框会提示「只会导出前 100 个」，其余请再导一次 |
| 导出包很大 / 超过上限 | 工作区文件单工作区上限 200 MB、5000 个文件，整包 512 MB。插件不再自动排除 `node_modules`、`.git` 等目录，导出前请用目录浏览器把不需要的目录勾掉 |
| 导入后工作区文件没出现 | 映射选了「未分组」时文件不会落盘（会话仍会导入）。预览阶段会在该行下方橙字提示；重新导入同一个包并选择目标工作区即可补写文件，会话会因已存在而跳过 |
| 打开中的会话删不掉 | 打开中的会话占用会话文件，只能等 Host 重启；回收站会把它排进「重启后删除」队列。插件**不能**代为重启 DSH（外壳会把 Host 退出判定为崩溃），请从托盘退出后重新打开 |

## 开发

| 文件 | 说明 |
| --- | --- |
| `index.js` | Host 半（ESM，Cordis 插件）：19 条 `POST /api/sessions-library/*` 路由、快照聚合、删除/回收站/导入导出等文件操作 |
| `client.js` | Client 半：`window.__ModuleLoader__.load` 注册 `sidebar.panellist` 与 `main` 两个界面 |
| `cordis.patch.yml` | Bundle patch：把本包主入口注册为 Host 插件，`package.json` 的 `dsh.client` 负责加载浏览器半 |
| `locale/*.json` | 侧边栏条目的多语言标题 |
| `docs/design.md` | 设计文档（v0.7.10，与当前实现同步） |
| `release/v<版本>/` | 各基线的离线包（`.tgz`）与 `SHA256SUMS` |

- 改 Host：必须重启 DSH；改 Client：安装 / 升级后请重启 DSH（若只是开发中改了 client.js，可先尝试浏览器强刷 Ctrl+F5，未生效再重启）。
- 静态检查：`npm run check`（对 `index.js`、`client.js`、`test/host.test.mjs`、`test/client.test.mjs` 做语法检查）。
- 回归测试：`npm test` 运行 `test/host.test.mjs`（Host 逻辑 58 项，使用临时 `DSH_HOME`，不触碰真实 `~/.dsh`）与 `test/client.test.mjs`（客户端 15 项：拖拽连选纯函数 / 接线 5 项 + 最小 React hooks 桩挂载真实 Page 并驱动真实事件 10 项）；共 73 项，不启动真实浏览器。
- 反馈问题时请附 `~/.dsh/cache/sessions-library/debug.log`。

## 许可

MIT，见 [LICENSE](LICENSE)。
