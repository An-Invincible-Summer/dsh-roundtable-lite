# v0.3.1 实机验收证据（2026-12-30）

本次验收在 Windows 本机临时环境完成：DSH `0.4.0-rc.2` web profile + 真实 Qiniu
OpenAI-compatible provider（`deepseek/deepseek-v4.1-flash`、`qwen/qwen3.7-flash`）+
真实搜索 provider `@fffangchenghao/dsh-web-search@0.24.8`（Bing；测试环境本地放宽其
`engines.dsh` 声明以加载到 0.4.0-rc.2）+ 真实 Microsoft Edge（Chromium 内核，Playwright 驱动）。

## 文件

| 文件 | 内容 |
| --- | --- |
| `2026-12-30-real-meeting-export.md` | 真实 Edge 界面完成两模型会议后点击「导出」下载的 Markdown：含 DeepSeek 4 次工具调用（`web_search`×2、`web_fetch`×2 成功 + 2 次预算拒绝）、Qwen 同 query 的 `复用证据池` 工具记录、`[S#]` 引用和文末共享证据池 |
| `2026-12-30-summary-tools-export.md` | 界面打开「允许主持人总结使用工具」后导出的 Markdown：主持人总结调用 `read_file path=e2e-note.txt`（成功 · 2ms），以 `[S1]` 引用并给出项目代号 `ORIENT-2026`，仍分 `共识 / 分歧 / 尚未核实的说法 / 结论与建议` |
| `2026-12-30-summary-tools.png` | 上述总结工具调用界面截图（含「查了什么（1 次工具 · 2ms）」展开区） |
| `url-check.json` | 搜索引用 URL 的可打开性检查记录（PowerShell 请求；其中 `www.weather.com.cn` 对脚本 UA 返回 403，在真实 Edge 中打开为 HTTP 200） |

另外，`docs/screenshot-tools-evidence.png` 是本次真实 Edge 会议中展开「查了什么」
折叠区后的界面截图，展示了工具参数、成功状态、`[S1]`–`[S12]` 真实来源链接与正文
中的 `[S#]` 引用。

## 关键结果

- 第一席位（`deepseek/deepseek-v4.1-flash`）主动调用 `web_search` / `web_fetch`，
  正文引用 `[S1]` 等证据编号；来源 URL 在真实浏览器中可打开。
- 第二席位（`qwen/qwen3.7-flash`）以相同 query「合肥 天气 今天 气温 空气质量」搜索时
  工具记录为 `复用证据池`（`durationMs=0`，`status='reused', cached=true`），未重复实际搜索。
- 默认路径：`summaryTools` 复选框默认未勾选，总结不带工具、无工具记录；勾选后总结
  才获得只读工具并实际调用 `read_file`。
- 本轮未在真实环境重测的仅有：v0.2.1 的历史行为回归（由 22 项宿主单测 + 5 组 jsdom
  客户端测试覆盖）以及真实模型图片/附件链路（本轮验收范围不含）。