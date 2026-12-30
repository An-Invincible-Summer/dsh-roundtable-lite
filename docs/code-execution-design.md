# 第二期「受控跑代码」审批桥接设计说明

> **状态（v0.4.0）**：已按本文审批桥设计实现，并按作者决定调整：跑代码为全局开关（非按席位）、新增独立联网开关（默认关、静态软拦截）、执行用 Node/Python 子进程而非 DSH `ctx.shell` 沙箱（见 README「已知限制」）。下文为原始设计记录。


> 状态：**仅设计，尚未实现代码**。按作者要求先评审本设计，确认后再实现与验收。
> 适用范围：`dsh-roundtable-lite` v0.3.1（宿主端 `roundtable/chat` 工具循环，不改走 `ctx.agents` / 子 agent 路线）。
> 目标：复用 DeepSeek Harness（DSH）0.4 的现成 shell / 沙箱能力，不自己起子进程、不 `eval`、不自己写沙箱；
> 每次执行前必须经用户在圆桌面板内逐次确认；多席位请求串行排队；结果进入共享证据池。

## 1. 前提与现状核对

在 DSH 0.4.0-rc.2 web profile 实测到：

- host 根 `ctx.tools.schemas()` 返回 0 个工具：`tool-bash` / `tool-pwsh` 在 `dsh-web-app/cordis.patch.yml`
  中被 `disabled: true`，工具定义只在 agent preset 作用域里。
- 但 host 平面仍挂载了底层执行服务：`bash-sandbox` / `pwsh-sandbox`（按平台启用其一，注册为 `ctx.shell`）、
  `sandbox-policy`（`ctx.sandboxPolicy`）和 `approval`（`ctx.approval`）。其中 `ctx.approval` 的
  `ApprovalRequest` 要求传 `agent: Agent`（还要把审批事件写进 agent session），在「不新建 Agent、不改走
  `ctx.agents`」的前提下不能直接调用它。
- 因此第二期**不能**直接调用根 `ctx.tools.execute('bash', ...)`；实现前必须在目标 DSH 版本再次探测
  `ctx.get('shell')`、`ctx.get('sandboxPolicy')`、`ctx.get('sandbox')` 是否可用。缺失时工具返回
  `code_unavailable` 并 fail closed（不执行、不降级成自己 `child_process.spawn`）。

## 2. 开关与席位权限（默认全部关闭）

新增配置（均持久化在客户端 localStorage，宿主每次 `roundtable/chat` 请求携带并再次校验）：

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `codeExecutionEnabled` | `false` | 全局代码执行总开关；关闭时宿主直接把 `run_code` 从工具 schema 里剔除，模型要求也只会收到白名单拒绝 |
| `seatTools[seat].code_exec` | `false` | 逐席位权限；只有显式勾选的席位才允许请求 `run_code`（或只允许主持席位提议） |
| `codeApprovalTimeoutMs` | `60000` | 单次确认等待上限（建议 15–120s） |
| `codeTimeoutMs` | `10000` | 单次代码执行超时（上限 30000ms） |
| `codeMaxOutputBytes` | `16384` | 输出截断上限 |
| `codeMaxCallsPerSeat` | `1` | 每席位每轮 `run_code` 次数上限（受现有工具预算约束之外再加一道） |
| `codeMaxQueueWaitMs` | `120000` | 排队等待上限 |

主持人调度 `chooseNext` 永远无工具；主持人总结默认无工具（`summaryTools` 独立开关保持默认关）。即使主持人
总结开了 `summaryTools`，也只有在上述 `codeExecutionEnabled` 和该席位 `code_exec` 都开启时才允许 `run_code`。

## 3. 逐次用户确认：确认界面在哪、流程与超时/拒绝语义

宿主端不依赖 `ctx.approval`，在圆桌插件内部加一条「审批桥」：

```
浏览器 RoundtablePage                        宿主 roundtable/chat 工具循环
  │ 开始会议/发言前启动 approvalPoller           │
  │ (每 800ms GET/POST roundtable/code/poll)     │
  │ ────────────────────────────────────────────► │ 返回当前会议待确认的 run_code 请求
  │                                               │
  │ ◄── { requestId, seatName, language, code,    │
  │       purpose, workdir, timeoutMs, queuePos } │
  │ 弹出模态确认框（代码全文、席位、cwd、超时）     │
  │ 用户点 [允许一次] / [拒绝] / [取消]            │
  │ ── roundtable/code/decide {requestId, choice}─► │ resolve pending promise
  │                                               │ 允许 → 进入执行队列并运行
  │                                               │ 拒绝 → 返回 tool_result(isError)
  │ 轮询继续，直到 chat 请求结束                   │
```

- **确认界面位置**：圆桌面板内的阻塞式模态框（不是 DSH 原生审批卡片，因为本插件不创建 Agent 会话），显示：
  哪个席位请求、`language`、`purpose`、完整代码（可折叠/滚动）、将使用的工作目录、超时、排队位置；
  按钮只有「**允许这一次**」（不提供“以后都允许/记住该命令”）、「**拒绝**」、「**取消本次发言**」。
  确认框出现时，聊天输入仍可停止（停止按钮 = abort）。
- **一次一确认**：每个 `run_code` tool-call 一个独立 `requestId`，授权只对本次请求有效，执行完立即失效；
  同一席位连续请求也必须再次确认。宿主只接受当前会议、当前 `pending` 请求的 `decide`，其他请求/已处理
  请求拒绝（防重放）。
- **超时**：等待超过 `codeApprovalTimeoutMs`（默认 60s）宿主自动把请求置为 `expired`，**不执行**；
  返回给模型的 tool result 为 `isError:true`，内容明确写
  `approval_timeout: 用户未在 60s 内确认，本次代码未运行`；客户端模态框关闭并在记录里追加一条 info
  「代码执行确认超时，未运行」。同一请求不会因模型再次要求而自动放行，必须重新弹确认。
- **用户拒绝**：立即 resolve，**不执行任何命令**；返回给模型的 tool result 为
  `isError:true, status:'denied', reason:'user_rejected', message:'用户拒绝了本次代码执行，未运行。'`，
  工具循环继续（模型可基于已有证据解释或改用只读工具，不能把被拒的代码当成已执行的结果）。
  被拒绝的调用计入 `codeMaxCallsPerSeat` 和总工具预算（防止反复弹窗骚扰）；超过上限返回 `budget`。
- **用户点停止/abort**：`roundtable/chat` 的 `AbortSignal` 传入审批等待与执行句柄；等待中的确认立即变为
  `cancelled`（不执行），正在运行的进程调用 `execution.kill()`，返回 `aborted`，客户端关闭模态框并退出讨论。
- **页面断开/刷新**：服务端等待确认期间检测到连接 abort 或客户端显式取消，同样按 `cancelled` 处理并清理
  pending 请求；不会遗留后台进程。

## 4. 多席位同时请求：串行排队

- 每条 `run_code` 请求先进入**会议级 FIFO 队列**（`meetingId` 维度）；同时只允许 **1 个** `run_code`
  处于 `运行中`，另设一个插件进程级 `codeSemaphore = 1`，避免同一浏览器开两场会议互相抢 CPU/磁盘。
- 队列项状态：`queued` → `awaiting_approval` → `running` → `done` / `denied` / `expired` / `timed_out` /
  `aborted` / `error`。只有排到队首的请求才触发用户确认（一次只弹一个框），确认允许后才真正执行；
  执行结束（含超时/abort）才释放槽位并让下一项进入确认。
- 多个席位同时调用时，`roundtable/chat` 各自在宿主等待自己的队列项完成；不并发起进程。每个请求有
  `codeMaxQueueWaitMs` 排队超时，超时返回 `queue_timeout`（不执行），客户端显示「排队超时」。
- 返回给客户端的 `toolCalls` 记录包含 `queueWaitMs`、`approvalWaitMs`、`durationMs`、`status`，界面上能看到
  每个席位本轮调了几次代码、排了多久、跑了多久。

## 5. 执行环境限制

实际执行只通过 DSH host 的 `ctx.shell`：

1. `const shell = ctx.get('shell')`、`const sandboxPolicy = ctx.get('sandboxPolicy')`；任一缺失即
   `code_unavailable`，不执行。
2. 工具 schema（仅在开关打开时随 `ctx.llm.stream` 下发）：

   ```json
   {
     "name": "run_code",
     "description": "在 DSH 工作区沙箱内运行一段代码并返回 stdout/stderr。每次执行都必须经用户确认。",
     "parameters": {
       "type": "object",
       "properties": {
         "language": { "type": "string", "enum": ["bash", "pwsh"] },
         "code": { "type": "string" },
         "purpose": { "type": "string", "description": "一句话说明这段代码要算什么" },
         "timeoutMs": { "type": "number" }
       },
       "required": ["code", "purpose"]
     }
   }
   ```

3. 语言与 shell 协商：读取 `ctx.shell.program?.dialect`（bash / pwsh）；未指定 `language` 时使用当前平台
   executor 的 dialect，指定了不匹配的 language 直接参数错误（不换 shell、不临时 spawn）。
4. 工作目录：只允许 `process.cwd()`（与 `read_file` 共用同一个 workspace root 概念）；`workdir` 固定为
   解析后的绝对 workspace root，不接受模型指定盘符/绝对路径/`..` 越界路径；符号链接解析后再校验仍在 root 内。
5. 超时：`timeoutMs` 被 clamp 到 `[1000, codeTimeoutMs]`（默认上限 10s，可配置到 30s），传给
   `ctx.shell.resolve({ timeoutMs, onExpiry: 'kill', signal })`；到期由 DSH executor 杀进程，结果标
   `timed_out`（死循环必须在超时后终止并通过验收）。`ctx.shell.execute(spec)` → `await execution.result()`。
6. 沙箱模式：通过 `ctx.sandboxPolicy.resolve({ mode: 'workspace-write' })` 得到 per-call 策略并放入
   `spec.sandboxPolicy`；禁止 `danger-full-access`（宿主配置无论是什么都不继承，固定用 `workspace-write`）。
   只允许写 workspace root 内的文件；`read-only` 等价物不需要，因为写临时文件是跑代码的常见需求，但
   不允许写到 root 外。`ctx.shell` 的 `result.sandbox.denied/runnerFailed` 要原样记录并作为失败返回。
7. 输出截断：`stdoutMaxBytes: codeMaxOutputBytes`（默认 16KB），对 `result.stdout.text` / `stderr.text`
   再按字符上限截断（建议每路 8KB）并标注 `[输出已截断]`；返回给模型的总 tool result 不超过 6000 字符；
   `stdoutSpillPath` 不自动发给模型（路径只留在宿主内部日志，避免把宿主临时文件暴露给模型）。
8. 网络：**DSH 0.4 的 sandbox 目前只约束文件效果，不提供网络隔离**。本设计不假装能禁止联网：
   - v0.4 第二期首版默认在确认框和工具说明里明确标注「这段代码可访问网络」；
   - 若作者要求硬性禁止联网，必须在实现前增加平台级隔离（Linux 用独立 network namespace；Windows 用
     AppContainer/防火墙规则或限制用户 token），这超出 DSH `ctx.shell` 现有 `SandboxExecutionPolicy` 能力，
     在未实现并验证前不宣称“禁止联网”，也不允许用 `danger-full-access` 绕过；
   - 环境变量沿用 DSH shell executor 的凭证清理机制，插件不向子进程注入任何 API Key/token/密码。
9. 环境与清理：不常驻后台进程，不使用 `run_in_background`；一次只跑一个前台进程，结束/拒绝/超时/abort
   都确保 `kill()` 已调用。执行前后的 stdout/stderr 全文只保留在宿主内存（按调用上限），不写进全局
   transcript。

## 6. 结果进入共享证据池与来源标注

执行完成（或确定失败）后，宿主调用现有 `addEvidence` 逻辑写入会议级证据池，格式与第一期的 `S#` 连续：

```json
{
  "id": "S3",
  "kind": "code",
  "title": "代码执行：计算 1 到 100 的和（pwsh）",
  "url": null,
  "path": null,
  "ref": "code:call_xxx",
  "summary": "exit=0 · 42ms · stdout: 5050",
  "by": "模型A",
  "at": "2026-12-30T...",
  "status": "ok"
}
```

- 只有**真正执行过**的调用才产生证据；`denied`/`expired`/`aborted`/`queue_timeout` 不产生证据（不把未运行的
  代码结果写进证据池），但在 `toolCalls` 中记录状态和原因，模型与用户都能看到「未运行」。
- `summary` 只放结果摘要（exit code、耗时、截断后的关键输出，≤320 字），完整输出不塞进其他席位的 prompt；
  其他模型只看到 `[S#] 代码执行：… — 摘要` 并知道 `by`（哪个席位）和 `at`，不能把别人跑的代码说成自己跑的；
- 调用者的 `toolCalls[]` 中带 `evidenceId: 'S3'`、`argsSummary`（代码首行+长度，不重复整段代码）、
  `language`、`status`、`durationMs`、`queueWaitMs`、`approvalWaitMs`；客户端气泡的「查了什么」折叠区可查看
  摘要和完整 stdout（仅本地这次发言的记录内，受现有 localStorage 压缩规则限制），导出 Markdown 只带编号、
  `by`、时间与摘要，不带代码全文/大段输出；
- 后续发言与主持人总结引用代码结果时同样标 `[S3]`; 主持人总结仍需区分「共识 / 分歧 / 尚未核实」，没有证据
  支撑的推断写「未核实」。

## 7. 客户端改动清单（实现时）

- 设置页增加「允许模型跑代码（默认关闭）」总开关、席位工具列表里增加 `运行代码` 勾选项（默认不勾）、
  确认超时/执行超时/队列等待设置；`summaryTools` 默认关闭保持不变。
- 会议运行期间启动 `code/poll` 轻量轮询（只在 `codeExecutionEnabled` 或有待确认请求时，避免无谓请求）；
  注册 `roundtable/code/poll`、`roundtable/code/decide` 两条 RPC 路由。
- 新增 `CodeApprovalModal` 组件：展示席位、语言、purpose、代码、cwd、超时、排队位置；按钮允许一次/拒绝/取消；
  超时或停止时自动关闭；样式与现有圆桌面板一致（深浅色可读）。
- 气泡「查了什么」新增 `run_code` 标签、`运行中/已拒绝/已超时/排队中/已取消` 状态、`queueWaitMs` /
  `approvalWaitMs` / `durationMs` 与证据编号；`toolsDegraded` / `toolLimitReached` 逻辑保持。
- 导出 Markdown 与 localStorage 压缩规则沿用：证据只存摘要与来源；`run_code` 的代码全文不进入导出/持久化
  摘要（只存首行摘要），避免体积膨胀。

## 8. 宿主端改动清单（实现时）

- `lib/index.js`：
  - `TOOL_SCHEMAS` 增加 `run_code`（仅当请求的 `tools` 白名单包含它且 `codeExecutionEnabled` 为 true 时才
    下发给模型）；`TOOL_WHITELIST` 加入 `run_code` 但默认不被 `resolveSeatTools` 返回。
  - `meetingStore` 增加 `codeQueue`、`pendingApproval`、`activeCodeRun`、`codeCallsBySeat`、`processWideCodeLock`。
  - `roundtable/chat` 工具循环里识别 `run_code` → 入队 → 等待确认 → 用户允许后调 `ctx.shell` → 结果进证据池；
    任何等待点检查 `signal.aborted`，并在 `finally` 里清理队列/释放锁。
  - 新增路由 `roundtable/code/poll`（返回当前 pending 请求或空）、`roundtable/code/decide`（校验 requestId/
    meetingId/choice，防重放）；`tools/reset` 清理该会议待确认与队列（正在运行的进程 kill）。
- `lib/client.js`：开关/席位配置、approval 轮询、模态框、工具调用展示与导出/压缩逻辑。
- 日志：只记录 `meetingId`、`seatName`、工具名、状态、耗时、错误码；禁止打印代码全文、stdout 全文或任何
  key/token/密码。

## 9. 验收对照（沿用原第 3、8 条）

- **第 3 条**：让模型跑一段计算代码 → 确认框出现 → 用户点击「允许一次」→ 进程跑完 → 结果正确并生成
  代码证据 `S#`；另一段死循环代码在 `codeTimeoutMs` 后被 kill，状态 `timed_out`，无残留进程；用户点「拒绝」
  时命令未运行，模型收到 `denied` 并继续回答。
- **第 8 条**：两个席位同时请求 `run_code` → 队列中只有 1 个运行、另一个 `queued`；每次执行都各自弹确认；
  用户拒绝的那段没有运行；两次（或一次成功+一次拒绝）状态都写入 `toolCalls`，成功结果进入共享证据池，
  其他席位能看到 `[S#]` 摘要但不能把别人的执行说成自己执行。
- **回归**：`codeExecutionEnabled=false`（默认）时工具 schema 中没有 `run_code`，模型请求 `run_code` 只得到
  「不在白名单内」，会议流程与第一期完全一致；`summaryTools=true` 时仍保持总结区分共识/分歧/尚未核实。
- **待作者确认事项**：是否接受“DSH 0.4 暂不提供硬性禁网能力，首版明确标注可联网，禁网后续单独做”；是否
  接受每席位默认关闭但允许逐席位勾选 `code_exec`；确认后再按本设计实现并跑通上面的自动化/真实浏览器验收。