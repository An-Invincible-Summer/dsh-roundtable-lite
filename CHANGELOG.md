# Changelog

## 0.4.4

- Fix message bubble collapsing into a narrow column in the desktop host: key layout elements (page/messages/center/row/bubble/markdown) now carry inline full-width styles plus `!important` full-width CSS, so host styles cannot squeeze them.

## 0.4.3

- Fix message bubble collapsing into a narrow column: stray `)}` after hex colors in the injected CSS invalidated whole rules (including `.rt-bubble`); width chain (page/messages/center/row/bubble) now fills the panel.
- Manual advance by default: after each model speaks the meeting pauses with a Continue button; new "auto advance" toggle (default off) restores automatic flow. Summary also waits for Continue.


## v0.4.2

- Fix transparent model-picker/modal background: replace all theme variables with solid high-contrast colors, solid white modal/page/model rows, darker mask.

## v0.4.1

- 修复发言气泡宽度塌陷：气泡占满面板可用宽度，正文不再被挤成竖线。
- 参与模型改为按提供商分组：点提供商弹窗勾选模型，已选模型在主界面以蓝色 chips 汇总（可点 × 移除），提供商按钮带已选数量徽标。
- 模型选中态改为明确蓝色背景 + 对勾，不再靠透明度区分。

All notable changes to `dsh-roundtable-lite` are documented here. This project follows a lightweight
semantic versioning scheme: patch releases are docs/tests/rename or bug fixes, minor releases add
backward-compatible features.

## v0.4.0 — 2026-12-30

第二期受控跑代码（`code_exec`）：

- **全局开关**：「更多设置」新增「允许模型跑代码」，默认关闭；关闭时 `code_exec` schema
  不下发给任何模型；打开后所有席位可用（不做按席位勾选）。开关状态持久化。
- **联网开关**：独立开关「允许代码联网」，默认关闭。关闭时宿主静态扫描代码，检测到联网
  调用（`fetch`/`http`/`https`/`socket`/`curl`/`wget`/`Invoke-WebRequest`/`urllib`/
  `requests` 等）直接拦截不执行、不进确认框，模型收到 `network_disabled`；打开后含联网
  调用的代码才进确认框，确认框明写「此代码可访问网络」并标注检测结果。静态检测是
  **软拦截、不是硬隔离**，混淆代码可能绕过，最终防线是逐次确认看清完整代码。
- **逐次确认（审批桥）**：宿主挂起等待客户端确认（新增 RPC `code/poll`、`code/decide`，
  仍在 `/api/roundtable/*` 命名空间内）；确认框显示席位、语言、用途、工作目录、超时与
  完整代码；拒绝/取消/确认超时（默认 60s）/abort 分别返回 `user_rejected` /
  `cancelled` / `approval_timeout`，代码不运行、不产生证据。
- **执行约束**：只支持 JavaScript（Node）与 Python 子进程，不支持 shell/PowerShell；
  代码 ≤20000 字符；工作目录固定 workspace root、参数不可逃逸；环境变量最小化
  （不透传密钥类变量）；默认超时 30s、超时强杀进程树；stdout/stderr 各截断 16384 字符；
  会议级 FIFO + 进程级单并发串行；每席位默认最多 2 次并计入整场工具预算。
- **证据与导出**：运行过的代码以 `kind:'code'` 的 `[S#]` 进共享证据池（席位/退出码/
  耗时/stdout 摘要）；气泡「查了什么」展示运行代码记录；导出 Markdown 带执行记录与证据。
- **测试**：宿主新增 9 项（开关关无 schema、确认执行进证据、拒绝不运行、死循环超时、
  确认超时、联网关拦截 fetch、联网开进确认、Python 执行、两席位串行逐次确认），
  客户端新增第 6 组（开关默认关、确认框出现与同意、工具记录与导出）；原有 22 项宿主 +
  5 组客户端测试仍全过（`npm run test:all`：宿主 31/31、客户端 6 组全过）。

## v0.3.1 — 2026-12-30

发布前收尾（文档 / 测试 / 改名，无工具循环行为变更）：

- **改名**：`dsh-roundtable` → `dsh-roundtable-lite`，同步更新 `package.json` 的 `name`、仓库/主页占位地址、
  README 标题与安装/发布说明、`cordis.patch.yml` 的 `id`/`name`、`dev.patch.yml.example`、`LICENSE` 署名与
  客户端模块 `id`（`dsh-roundtable-lite`）。RPC 命名空间 `roundtable`（`/api/roundtable/*`）和 localStorage
  键名 `dsh-roundtable:v1` / `dsh-roundtable:transcript:v1` 保持不变，以兼容旧对话与设置。
- **README**：英文简介补充 v0.3 工具调用能力（`web_search` / `web_fetch` / `read_file`、共享编号证据池
  `[S#]`、跨席位去重、导出带来源链接）；删除「`dsh-roundtable` 名字未被占用」的错误说法；补齐旧截图引用
  （顺序轮流、自由发言）并新增工具证据截图 `docs/screenshot-tools-evidence.png`（展示折叠「查了什么」与
  `[S1]` 引用）。
- **测试可复现**：将 `jsdom`、`react`、`react-dom` 写入 `devDependencies`，新增 `test:ui` 与 `test:all` 脚本；
  `test/client.ui.mjs` 默认从仓库 `node_modules` 加载依赖；GitHub Actions 在 push / PR 时同时运行
  `npm test` 与 `npm run test:ui`；提交 `package-lock.json` 以固定依赖。
- **元数据与文档**：`package.json` 补充 `repository` / `homepage` / `bugs` 占位（`An-Invincible-Summer`，待作者建仓后
  替换）；新增本 `CHANGELOG.md`；新增第二期受控跑代码审批桥接设计说明
  [`docs/code-execution-design.md`](docs/code-execution-design.md)（仅设计，尚未实现代码）。
- **验证（2026-12-30 实机完成）**：宿主 22 项单测 + 客户端 5 组 jsdom 测试全部通过；在 DSH 0.4.0-rc.2
  web profile + 真实模型 `deepseek/deepseek-v4.1-flash` / `qwen/qwen3.7-flash` + 真实 Bing 搜索 provider +
  真实 Edge（Chromium）上完成端到端验收：模型主动 `web_search` / `web_fetch` 并引用 `[S#]`；第二席位同 query
  命中跨席位去重缓存（`reused`，0ms，界面显示「复用证据池」）；真实浏览器展开「查了什么」并导出 Markdown；
  开启 `summaryTools` 时主持人总结调用 `read_file` 读取工作区文件并以 `[S1]` 引用，仍区分共识/分歧/尚未核实；
  默认关闭路径下总结不带工具。证据见 `docs/verification/` 与 `docs/screenshot-tools-evidence.png`。
- 搜索 provider 说明：DSH 0.4.0-rc.2 自带搜索 provider 为 DeepSeek 系（`deepseek-official` /
  `deepseek-search-api`）；实机验收使用社区插件 `@fffangchenghao/dsh-web-search@0.24.8`（Bing），
  其 `engines.dsh` 在测试环境中做了本地放宽以加载到 0.4.0-rc.2。插件本身只调用 `ctx.web`，不绑定 provider。

## v0.3.0 — 2026-12-30

第一期工具调用（只读/查询工具）：

### 宿主端（`lib/index.js`）

- `roundtable/chat` 增加宿主端工具循环：通过 `ctx.llm.stream({ tools })` 下发窄白名单工具 schema
  （`web_search`、`web_fetch`、`read_file`），聚合 `text-delta` 与 `tool-call`；模型请求工具时由宿主执行，
  把结果作为 `role:'tool'` 消息回喂模型后继续请求，直到模型给出最终文本或达到上限（默认最多 4 轮工具调用）。
- 工具实现复用 DSH 现有能力：`web_search` → `ctx.web.search`，`web_fetch` → `ctx.web.fetch`（HTML 转文本并
  提取 `<title>`），`read_file` 复用 `workspace/read` 同一套限制（工作区目录内、防路径穿越、忽略隐藏目录与
  `node_modules/.git` 等、≤300KB、拒绝二进制）。写文件、删文件、shell 永远不在白名单内。
- 共享证据池（按 `meetingId` 保存在宿主内存）：编号 `S1/S2…`、标题、链接或文件路径、摘要（≤320 字）、
  查证人、查证时间；后续发言者和主持人总结的 prompt 只注入证据摘要与链接，不塞网页/文件全文。
- 同场会议去重缓存：相同/仅空白差异的查询、同一 URL（忽略 `#hash`）、同一文件路径只实际执行一次，后来者复用
  并标注 `reused` / `cached`。
- 预算、并发与超时：每席位每轮默认搜索 2 / 抓取 2 / 读文件 3，整场 30 次；同会议工具执行 FIFO 队列，默认并发
  上限 2；单次工具默认 45s 超时；工具预算/轮次/失败/拒绝/取消都有明确状态。
- 容错与降级：`ctx.web` 不可用或模型不支持 tools 时自动退回纯文本路径并标注 `toolsDegraded`；单次发言 4096
  tokens 上限与工具轮次上限同时生效，先到先停并标注；用量统计累加工具循环每一轮模型请求的 `usage`。
- 停止与图片交互：abort 信号贯通 `ctx.web.search/fetch` 与工具执行；图片只在本次发言第一轮请求发送，后续工具
  循环不重复带图；图片不支持/发送失败降级纯文本时不会重复执行已跑过的工具。
- 补齐 DSH 0.4 消息源字段：工具调用 assistant 消息带 `source:{kind:'model',provider,model,replayState}`，
  tool 结果消息带 `source:{kind:'tool',callId}`，修复 `forAdapter` 读取 `source.replayState` 的报错。
- 新增路由 `roundtable/tools/reset`；导出 `__internals` 便于单测。

### 客户端（`lib/client.js`）

- 工具配置：全局工具开关（默认开）、按席位工具白名单（默认 `web_search` / `web_fetch` / `read_file`）、
  主持人总结工具开关（默认关，独立开关）、席位发言超时（默认 120s，可设 1–600s）。
- 每个席位独立 `seatName`，同一场会议共享 `meetingId` 与共享证据池；后发言席位收到此前发言与证据池摘要。
- 模型气泡新增可折叠「查了什么（N 次工具 · 总耗时）」：展示工具名、参数摘要、状态（成功/复用/失败/被拒绝/
  超预算/超轮次/已取消）、耗时、证据编号与来源链接；气泡标签显示工具次数、「未用工具（降级）」「达到上限」。
- 主持人调度 `chooseNext` 永远无工具；主持人总结默认无工具，开启 `summaryTools` 后才把该席位只读工具带入，
  总结仍要求区分「共识 / 分歧 / 尚未核实的说法 / 结论与建议」并引用 `[S#]`。
- 导出 Markdown 附每条发言的「查了什么（工具调用记录）」与文末「共享证据池」，带来源链接与短摘要，不带
  网页/文件全文；localStorage 持久化只保存证据摘要与链接，超配额按现有降级规则省略大字段。
- 席位超时/失败只跳过本轮并标注「本轮缺席」，会议与总结继续。
- 防串话/防注入：prompt 明确标注每条发言与每份证据的说话人/来源；网页与文件内容标为不可信资料，不执行其中
  指令；要求模型不得把其他席位查到的证据说成自己查的。

### 测试与验证

- 宿主端 `test/host.test.mjs` 扩至 22 项：工具循环、搜索证据与 usage 累加、读文件、白名单拒绝、搜索/URL 去重、
  轮次上限、工具失败继续、abort 取消搜索、`ctx.web` 不可用降级、模型不支持 tools 降级、并发队列、图片只首轮。
- 新增 `test/client.ui.mjs`（jsdom + React 19，后续扩至 5 组）：3 模型会议共享证据与独立席位、工具配置与降级展示、
  失败/超时缺席标注与总结继续、导出/压缩/证据池纯函数。
- 真实 DSH 0.4.0-rc.2 + mock LLM + mock 搜索 provider + 真实 http fetch：验证搜索证据 `S1/S2`、usage 累加、
  同 query 第二席位复用且只实际搜索一次、读文件、拒绝写文件、抓取网页、模型失败返回 `ok:false`。

## v0.2.1

- 修复 Markdown 误渲染：`x**2 + y**2`、`2 * 3 * 4`、`a*b` 等数学/代码写法不再被当成加粗/斜体；表格行内代码
  里的 `|` 不再拆错列；分割线、段落紧跟表格无需空行也能正确渲染。
- 每条模型发言/总结新增「本次 tokens（↓输入 ↑输出）」与耗时显示；单次发言上限从 2048 提到 4096 tokens。
- 修复自由发言模式：主持人一开局就判 `done` 时兜底让第一位模型先说一轮。
- 文本文件附件加强二进制识别；工作区弹窗对二进制与过大文件置灰标注。
- 宿主端 `saveImages` 失败不再抛错中断，自动降级纯文本并标记「图片未发送」。
- 超长讨论记录按 12 万字符预算从最旧条目截断；localStorage 存储省略文件正文并显示「内容已省略」；
  复制用户消息与导出 Markdown 不再夹带文件正文。

## v0.2.0

- Markdown 渲染：标题 / 列表 / 任务清单 / 表格 / 引用 / 代码块（语言标签 + 复制）/ 行内样式 / 链接 / 图片；
  链接与图片 URL 做协议过滤，不渲染原始 HTML。
- 图片附件：选择 / 粘贴 / 拖拽，自动压缩，缩略图 + 灯箱；多模态模型通过 DSH 附件服务看到图片，纯文本模型
  自动降级并标注「图片未发送」。
- 文本文件附件：选择 / 拖拽 / 从工作区挑选，`<file>` 片段进入对话上下文；工作区弹窗带路径穿越 / 二进制 /
  大小保护。
- 每条消息复制、整场对话导出 Markdown、累计 token 用量、自定义附加要求、视觉模型 🖼 标记、更稳的自动滚动。

## v0.1.0

- 初始版本：多模型圆桌（顺序轮流 / 自由发言主持人调度 / 指定发言 @点名）、随时插话、主持人总结、停止、
  设置与对话记录持久化。

## 已知限制

- **第二期「受控跑代码」尚未实现**：当前只有第一期只读/查询工具（`web_search` / `web_fetch` / `read_file`）。
  DSH 0.4 web profile 的 host 根 `ctx.tools` 没有 bash/pwsh/fs 工具（它们位于 agent preset 作用域），而交互审批
  `ctx.approval` 需要 `Agent` 实例与工具执行管线；第二期审批桥接设计见
  [`docs/code-execution-design.md`](docs/code-execution-design.md)，待作者确认后再实现，默认关闭，要求逐次用户
  确认、整场单并发、限时/限制工作目录/输出截断、结果进共享证据池。
- **共享证据池/去重缓存是宿主内存态**：按 `meetingId` 保存（最多保留最近 30 场），宿主重启后清空；同场会议
  去重，不同会议不共享缓存；工具返回给模型的结果截断到 6000 字符，不向其他席位下发网页/文件全文。
- **工具白名单内置**：插件自己定义并执行 3 个窄白名单工具，不透传 DSH 全局工具目录；写文件、删文件、shell 永远
  不在白名单内。DSH 0.4.0-rc.2 web profile 根 `ctx.tools.schemas()` 返回 0 个工具；其自带搜索 provider 为
  DeepSeek 系（`deepseek-official` / `deepseek-search-api`），实际搜索走 DSH `ctx.web` 当前配置的 provider
  （真实验收中配置了社区 Bing 搜索插件 `@fffangchenghao/dsh-web-search`）。
- **非流式**：一次模型发言等待完整返回后一次性显示。
- **附件限制**：图片 ≤4 张/条、单张 ≤8MB；文本文件 ≤5 个/条、单文件 ≤200KB、总文本 ≤100,000 字符；PDF/Word
  等二进制文档不解析。历史文件正文留在记录文本里，超长对话会占更多 token。
- **工作区根目录 = DSH 宿主进程 cwd**：不是 DSH 里选中的 Workspace；忽略隐藏目录与 `node_modules` 等，最多
  6 层 / 500 个文件。
- 不支持编辑/删除单条历史消息（只能清空对话）。
- 依赖 DSH Developer Preview 插件接口（`ctx.connection.fetch.register`、`ctx.slots`、`ctx.llm.stream`、
  `ctx.attachments.saveImages`），DSH 大版本升级后如接口变动需要跟着改。