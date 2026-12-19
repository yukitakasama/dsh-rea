# dsh-rea 1.7.0（按需加载 fork）

> 基于 [Fanqi89/dsh-rea](https://github.com/Fanqi89/dsh-rea) v1.6.1 的 MIT 衍生版。
> 本仓库：[yukitakasama/dsh-rea](https://github.com/yukitakasama/dsh-rea)。

上游把 REA 的 255 个 MCP 工具一次性注册进 DSH。在 PTC（`run_code`）模式下，这会把每个工具完整的描述、参数和返回值 schema 都注入系统提示词。1.7.0 将桥改为**真正的懒加载宿主插件**：平时只有一个很小的 `rea_tools` 元工具，需要逆向分析时再按关键词发现和加载定义。

## 行为

- **启动零成本**：加载插件只注册 `rea_tools`，不启动 REA、不拉取目录，也不注入目录提示。
- **按需发现**：`rea_tools({action:"search", query, limit?})` 在首次调用时才启动 REA 并读取 `tools/list`。返回少量匹配的**原始名称和截短的描述**（默认 8 条，最多 20 条，每条描述最多 240 字符），不返回输入/输出 schema。
- **按需加载**：`rea_tools({action:"load", names:[...]})` 接受 1–20 个精确原始名称，只为**当前 agent** 注册对应的 `mcp__rea__<raw>` 定义；模型在下一步才能看到并调用这些定义。名称不合法时整个批次不生效。
- **可卸载、可查看**：`unload` 移除本 agent 已加载的定义并在最后一个工具移除后销毁其 scope；`loaded` 只列本 agent 已加载的名称。
- **隔离与清理**：不同 agent 的加载集合独立。agent 销毁、插件卸载时释放工具、scope、子进程及其进程树。
- **失效校正**：REA 发送 `notifications/tools/list_changed` 或进程异常退出后，目录标记为脏；下一次 search/load 重建目录，并对已加载定义按描述与输入 schema 指纹做增删/重新注册。
- **恢复与较长的原生调用**：崩溃后下一次调用自动起新进程；默认单次工具调用超时 20 分钟，支持取消信号向 REA 传递 `notifications/cancelled`。
- **schema 投影与结果渲染**：加载时把 REA 的原始 `inputSchema` 投影到 DSH 支持的 JSON Schema 子集（单值 `type`、对象属性、数组元素、标量 `enum`/`const`、`oneOf` 及描述）。`anyOf` 和可空类型数组转为 `oneOf`，`oneOf` 节点保留分支并去掉不兼容的同级约束，嵌套对象的 `allOf`/格式/数值范围/正则/元组长度等不受支持的约束被丢弃。这样 DSH 能生成具体参数类型并校验支持的约束，而不是退化成 `unknown`；投影仅影响宿主侧类型提示/预校验，REA 仍按原始 schema 做最终校验。无效的 `enum`/`const` 会略去。文本、嵌入资源文本、二进制摘要、仅结构化结果统一成 DSH 可渲染的文本块；工具返回 `isError` 时抛错。

## 要求的模型行为

1. 处理与逆向工程无关的任务时，不要调用 `rea_tools`。
2. 需要能力时先 `search`，再用返回的精确原始名称 `load`。
3. `load` 成功后的下一步，工具以 `tools.mcp__rea__<raw>` 出现在程序化工具 SDK 中；按它真正的参数定义调用。不要猜测工具名或参数。
4. 不再需要这些大定义时用 `unload` 释放本会话的上下文。

示意（不是某个具体工具的调用示例）：

```js
// 只发现名称，不注册定义
const hits = await tools.rea_tools({ action: 'search', query: 'ELF symbols' })
// 从命中结果选精确原始名；只注册到当前 agent
await tools.rea_tools({ action: 'load', names: ['…原始名称…'] })
// 下一步：SDK 已包含 tools.mcp__rea__… 的类型与调用签名
```

## 安装与卸载

要求：DSH ≥ 0.2.1-rc.2（实际在 0.3.0-rc.4 上验证），运行时为较新的 Node。REA 6.8+ 要求 Node `^22.23.4 || ^24.22.1 || >=26.12.1`；启动器会优先选择 `~/.rea/dsh/node` 中由上游安装脚本准备的 Node。

```powershell
dsh plugin --profile web add github:yukitakasama/dsh-rea#<提交 SHA 或标签>
```

本 fork 的包名仍是 `dsh-rea`，会替换同名的上游依赖。补丁只插入一条 `rea-lazy` 插件行，不再依赖 `@deepseek-ai/dsh-mcp-client` 配置。回退时重新安装上游锁定版本并检查 profile 的依赖/锁文件；本插件不读写 profile 的其他配置。

## 启动机制与环境变量

- 首选 `REA_MCP_ENTRY` 指向的 `rea.mjs` 入口。
- 其次 `REA_MCP_HOME/agents/<版本>/node_modules/rea-agents/scripts/rea.mjs`；`REA_MCP_HOME` 默认 `~/.rea/dsh`，版本由 `REA_MCP_VERSION` 指定，默认 6.9.0。
- 找不到本地安装时通过 `npx -y rea-agents@<版本> mcp` 启动；Windows 走 `cmd.exe /d /s /c`。
- `REA_MCP_NODE` 可指定 Node 可执行文件；否则优先 `~/.rea/dsh/node` 的预置 Node，最后用宿主 runtime。较旧的宿主 runtime 在未锁版本且存在 6.7.0 本地安装时回退 6.7.0。
- 子进程以 `REA_MCP_INPUT_SCHEMA_PROFILE=compact` 启动，并记录启动/断线信息到 `~/.rea/dsh/launcher.log`。

## 验证

```powershell
node --test test/*.test.js
```

测试不依赖真实 REA 安装（共 22 项）：`test/fixtures/fake-rea.mjs` 是确定性的本地 MCP stdio 服务器，覆盖分页、延迟启动、调用、协议错误、超时、取消、崩溃重启、`list_changed` 刷新和清理；管理器测试覆盖作用域隔离、批量校验、卸载与目录校正；schema 测试覆盖 DSH 子集投影、联合/可空/元组/交集处理、原始 schema 不可变及结果渲染。另用真实 REA 6.9.0 的 255 个 schema 对官方 DSH 校验器与 PTC TypeScript 渲染器做了实测（见提交说明）；它们不是运行单测所需的依赖。

## 目录与上游资料

- `src/index.js`：Cordis 插件入口，仅做宿主范围/清理接线。
- `src/runtime.js`：启动命令与 Node 策略。
- `src/mcp-stdio.js`：最小 JSON-RPC/MCP stdio 客户端。
- `src/manager.js`：唯一元工具、按 agent 注册与校正。
- `src/schema.js`：面向 DSH 的 schema 子集投影与结果渲染。
- `cordis.patch.yml`、`dsh.plugin.json`、`locale/`：包元数据和补丁。
- `docs/`、`scripts/`：上游 1.6.x 的兼容/安装资料，保留供参考；其中的脚本和说明针对旧的急加载行 `rea-mcp`，不是 1.7 懒加载所必需。

## 许可与致谢

MIT。原始工作与 REA 集成的设计归 Fanqi89/dsh-rea 及 [morluto/rea](https://github.com/morluto/rea) 作者所有；见 `LICENSE` 与上游历史。
