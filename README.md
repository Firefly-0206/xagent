# XAgent CLI (`xagent`)

在一个终端里调度多个编程助手，拆分任务、并行修改代码、交叉审查，再从中断处继续。基于 **TypeScript + React + Ink** 构建。

[快速开始](#快速开始) · [更新记录](CHANGELOG.md) · [稳定性验证](docs/stability.md) · [发布清单](docs/release.md) · [MIT](LICENSE)

- **Claude Code**（复用本地 Claude Pro / Max 订阅额度）
- **OpenAI Codex**（复用本地 ChatGPT Plus / Pro 订阅额度）
- **Google Antigravity**（复用本地 Antigravity 订阅额度，支持官方 `google-antigravity` Python SDK 与 `agy` CLI）

## v1.7.1 恢复与验收注意事项

- 队列关联的任务只能从队列继续。普通 `/resume` 和 `/retry` 跳过这些任务。若提示写入结果未知，请先查看 `/tasks <任务ID>` 和实际文件，核实后用 `/queue retry` 补做，或用 `/queue skip` 跳过。暂停会阻止新派发，已经发生的写入仍需核查。
- 已验收且没有改动的前置任务可以直接满足依赖。直接写入的结果无法保证出现在隔离工作区中，请先提交结果，再安排新的隔离任务。已通过的隔离提交由 `refs/xagent/verified/<任务ID>` 保留，随安全清理移除。
- 修复验收要求相对核查提交存在净改动，每个问题都有独立的复验说明。旧修复任务若缺少问题清单，请保留已有分支，核对后重新生成计划。多助手修复需至少留一位独立验收者。
- 增量审查发现冲突或隐藏索引标记时会停止，先检查 `git ls-files -u` 和 `git ls-files -v`。审查结果缺少必填复验数组时不会推进基线。旧版已被覆盖的历史无法从现有记录自动还原。

## 持续开发与复验（v1.7.0）

交互命令也能在 Shell 中使用，把开头的 `/` 换成 `xagent ` 即可。下列示例中的 ID 请换成实际输出。

### 让任务依次执行

```text
/queue add 修复导出文件的编码
/queue add --after <前置队列ID> 为导出接口补回归测试
/queue plan <已编辑的计划ID>
/queue budget calls 12
/queue budget tokens 100000
/quota
/queue start
```

- `/queue` 或 `/queue list` 查看状态、队列 ID、关联的团队任务 ID、助手和用量。用 `/queue move <队列ID> 1` 调整待办顺序，`/queue remove <队列ID>` 移除待办或已结束的条目。草案按入队时的版本执行，改过后需要重新入队。
- 前台串行执行，任务内部沿用团队工作流。Esc 或另一终端的 `xagent queue pause` 请求中断。重启后手动 `/queue resume`。失败时核查 `/tasks <任务ID>`，再选择 `/queue retry` 补做或 `/queue skip` 跳过队首。可能已经写入但没有完成记录的步骤须显式重试。不会自动撤销部分写入。
- 每项都检查权限和隔离设置。一次授权仅覆盖一项。隔离任务从当前 HEAD 开始，独立任务之间不会自动共享提交。依赖项用 `--after`，前置隔离任务需先手动 `/merge`，再继续队列。多个独立任务若从同一基线开始，合并首项后其余项可能需要重新集成和验收。
- `/budget` 限制单项，`/queue budget` 限制累计值，0 取消对应上限。移除条目保留累计消耗。每次派发前计调用次数，为验收预留一次。Token 仅统计助手返回的用量，未知的单列，已启动的调用可能超出上限。
- `/quota` 汇总助手状态、客户端提供的剩余额度和队列预算。未提供百分比时显示未知。智能调度降低低额度候选的优先级。额度耗尽后按提示手动恢复，未提供重置时间的限额错误默认等 30 分钟再试。预计重试时间不保证额度已恢复。

### 从增量审查到修复

| 命令 | 范围或行为 |
| --- | --- |
| `/review --changed` | 相对 HEAD 的工作区变更，含未忽略的新文件 |
| `/review --staged` | 暂存区变更 |
| `/review --since v1.6.0` | 指定提交到 HEAD 的已提交变更 |
| `/review --task <任务ID>` | 已验收隔离任务的基线与试合并提交之间的差异 |
| `/review --last` | 与上次成功的 --changed 或 --last 快照相比，提交变化也算。首次按 --changed 处理 |
| `/review --history` | 最近记录及问题状态 |
| `/fix --preview` | 本地列出未关闭的问题 |
| `/fix --high` 或 `/fix --all` | 只读核查严重和高优先级问题或全部未关闭问题 |
| `/fix --report BUG_REPORT.md` | 发送项目内 Markdown 给只读助手核查，限 80,000 字节，请先移除敏感信息 |

增量审查从 Git 根目录启动。范围为空不调用模型。工作区快照保存路径和内容指纹，问题描述可能包含代码。部分审查、无法解析的结果不会推进基线。仅在工作区复查覆盖该文件且所有返回报告都明确确认修复时关闭旧问题。暂存区和隔离分支的验收不会自动关闭工作区问题。超大补丁请拆分后审查。

修复前先提交涉及的源码，核查结果需要能定位到 HEAD 中的文件和行号。外部报告中的命令不会直接派发给写入助手。请检查模型生成的描述，按需用 `/plan edit` 编辑。使用 `/worktree on` 和 `/plan run <计划ID>` 确认执行。多助手修复保留独立验收者，只有一位时明确自审。验收通过后用 `/diff` 和 `/merge <任务ID> --preview` 核对，再确认合并。合并后运行 `/review --last` 复查。队列及审查历史按项目存于本机 `~/.xagent/queues` 与 `~/.xagent/reviews`。

## v1.6.1 安全与兼容性说明

- `/undo` 预览列出所有路径。确认时会复查 Git 索引标记和暂存状态，在工作区外保存即将被覆盖或移除的文件，校验副本后才执行撤销。旧版回退点缺少新索引信息时请通过 `/diff` 核对并手动恢复。
- 撤销成功后会显示恢复目录，位于 `~/.xagent/projects/<项目标识>/undo-<回退点ID>-<随机后缀>/`。按 `manifest.json` 的路径和文件名对照表，将需要的 `.bak` 复制到安全位置再恢复。副本为明文，可能含敏感内容，独立于十轮回退历史，请在确认无需恢复后手动清理。
- 让助手规划一段以管理动作开头的文字时，用 `/plan -- run tests` 或 `xagent plan -- "delete old files"`。分隔符后的文字只用于生成草案。直接输入的管理命令需要完整参数。
- 验收发现截断的修订、重复字段或无效结构化结果时停止交付。启用团队检查后，任一检查命令改写已跟踪文件或暂存区都会阻止验收。关闭智能调度时，原执行者不可用会阻塞对应步骤。
- AGY Python 桥通过标准输入接收长上下文。终端括号粘贴的内容可先编辑再按回车。仅排查问题时可直接指定 `xagent ask --mode readonly`。

## 从计划到交付（v1.6.0）

```text
/plan --agents codex,agy 给登录页增加验证码并补测试
/plan list
/plan show <计划ID>
/plan assign <计划ID> api codex
/plan edit <计划ID> api 保持现有接口兼容
/plan deps <计划ID> tests api
/plan run <计划ID>
/tasks
/merge <任务ID> --preview
/merge <任务ID> --confirm <确认码>
```

- `/plan` 由一个可用助手只读规划，会使用模型额度。只想本地估算可用 `/team --preview`。草案包含实际指令、文件提示和预计调用次数，保存在项目外的 `~/.xagent/plans`。Enter 按当前版本执行，E 编辑，Esc 留待以后。清空依赖用 `/plan deps <计划ID> <步骤ID> none`，多项依赖用逗号分隔。用 `/plan remove <计划ID> <步骤ID>` 移除无后继的步骤。用 `/plan delete <计划ID> confirm` 删除草案。
- 执行时沿用计划里的参与者和隔离模式，仍检查写入权限和预算。助手不可用时沿用团队接手规则。启动后使用任务 ID 和 `/resume`，不会重复规划。计划不会锁定仓库内容，跨分支或隔日执行请先核对指令与文件。
- `/merge` 仅适用于持久信任的项目和新版验收通过的隔离任务。默认只预览，确认还需要 WRITE。原分支、基线、任务分支、工作区或试合并提交无法核实时会停止。若试合并提交已被 Git 回收或基线变化，请重新运行团队任务并验收。成功时快进到验收时的确切提交，原提交保存在 `refs/xagent/backups/` 下，按输出命令可创建恢复分支。不会推送、删除分支或执行强制重置。合并不属于 `/undo` 的直接写入历史。
- 非交互命令用 `xagent plan` 和 `xagent merge` 替换斜杠命令。例如 `xagent plan run <计划ID> --allow-once`。合并需要持久信任。

### 保存与切换会话

```text
/sessions
/session rename 登录系统开发
/session new
/session resume <会话ID>
/session delete <会话ID> --confirm
```

交互模式默认在本机 `~/.xagent/sessions` 按项目保存最近的用户输入、回答摘要与可恢复的原生会话 ID。摘要受上下文长度限制，文件为明文，可能含敏感信息。不会额外保存思考过程或工具调用日志。新窗口从空会话开始，可手动恢复。已禁用的助手不会被启用。AGY Python SDK 重启后使用摘要。原生会话失效时，请在提示后重新发送，避免自动重复写入。

`/session off` 开启新会话并停止本窗口自动保存，`/session on` 重新开启并从空会话开始。持久关闭可在 `~/.xagent/config.json` 中设置 `"sessionHistory": false`，项目配置不能覆盖全局关闭。关闭保存或 `/clear` 不删除旧记录。删除本地记录也不清理官方客户端历史、终端滚动记录、项目记忆、独立计划或团队任务。非交互 `ask` 不写入这份会话历史。

## 预览、预算与用量（v1.5.0）

```sh
xagent team --preview --agents codex,agy "更新前端界面，以及补充后端测试"
xagent budget
xagent review --budget eco --max-calls 2 --parallel 1
xagent usage week
```

交互终端用 `/team --preview 任务` 预览，Enter 执行，E 编辑，Esc 取消。预览在本机按文本分段估算分工和调用次数，不探测客户端，不写入任务，不消耗一次性授权。实际执行仍检查权限、隔离环境和助手状态。命令行预览后直接退出，不能同时传 `--allow-once`。要把选项作为正文发送，请放在 `--` 后。

- `/budget` 查看最近一次任务，`/budget eco` 默认串行、不自动修复，跳过额外模型汇总，仍保留团队验收和本地结构化审查合并。`balanced` 是默认值，`quality` 在自动强度模式下提高推理强度。手动数值优先，`/budget reset` 恢复内置默认。
- `/budget calls 6`、`/budget tokens 50000`、`/budget parallel 2`、`/budget fixes 1` 分别控制助手调用次数、已上报的输入与输出 Token 总数、最大并发和修复轮数。命令行对应 `--max-calls`、`--max-tokens`、`--parallel`、`--fixes`，策略用 `--budget`。调用及 Token 限额为 0 时不限。每个新任务或恢复操作独立计数。恢复时，尚未完成的修复轮会占用一轮预算。设置 `/budget fixes 0` 会阻止这类修复继续写入。
- 计数单位是 XAgent 调用一次助手适配器，客户端内部工具与重试无法单独限制。设置调用或 Token 上限后不主动挂载 XAgent 子代理。Token 在返回后统计，包含缓存输入，未知用量单列。达到上限后停止新调用，在途调用仍可能超额。团队任务可用 `/tasks` 查看进度，调整预算后按提示恢复。
- `/auto` 在单助手任务中按可用性、已知额度、任务类别及历史表现选择。普通对话仍由主控负责。`/model auto` 在当前主控的本地目录已报告支持时优先选择 GPT-6.3 Astra 或 Gemini Helium，否则保留原配置。`/effort auto` 按任务和预算选强度。也可以用 `/model codex auto` 或 `/effort agy auto` 对指定助手启用自动模式，不改动已保存的偏好。手动设置对应项可退出自动模式。交互调整仅当前会话有效，配置文件可设 `autoModel`、`autoEffort`，已有明确配置优先。
- `/usage` 查看当前进程，`/usage today|week|month` 按本地日历统计所有项目（周一开始），`/usage project` 查看本项目累计。默认在 `~/.xagent/usage` 保存时间、项目标识、助手、耗时、成功状态和 Token 数，不含提示词、回答和文件内容。设置 `usageHistory: false` 停止后续记录，已有日志需自行清理。
- 同一原生会话只同步相关记忆的变化，新会话保留完整相关记忆。用 `/memory stats` 查看统计，`/memory compact` 预览完全重复项，追加 `--confirm` 删除重复项。用 `xagent memory export` 向标准输出导出 JSON，注意其中包含项目资料。`contextLimits` 可设为 `{"codex":4000,"agy":3000}`，单独限制交接摘要字符数，上限为 `maxContextHandoffChars`。长回复可用 `/expand` 查看最近一次折叠的原文。

## 选择助手和模型（v1.4.0）

只需要安装和登录想用的助手。输入 `/agents`，用方向键移动、空格勾选、回车保存，至少保留一位。用 `/agent codex` 切换主控。命令行也可管理名单：

```sh
xagent agents only codex agy
xagent agents list
xagent review --agents codex,agy
xagent council --agents agy "分析这个模块"
xagent models refresh
```

名单保存在 `~/.xagent/agents.json`，优先于全局 config.json 同名字段。禁用 Claude Code 后，若还要关闭 AGY 内的 Claude，请在 agents.json 加入 `"disableAgyClaude": true`，这也会关闭 AGY 自动跨组换模。已信任项目可以进一步限制名单。项目配置示例：

```json
{
  "enabledAgents": ["codex", "agy"],
  "defaultAgent": "codex",
  "disableAgyClaude": true,
  "teams": { "daily": ["codex", "agy"] },
  "roles": { "planner": "codex", "reviewer": "auto", "frontend": "agy", "backend": "codex" }
}
```

`/team --preset daily 实现搜索功能` 按预设分工。team、review、council 的交互命令和命令行均支持在正文前使用 `--agents` 或 `--preset`，仅对本次任务生效，不能启用已禁用助手。若检测到账号受限或登录失效，当前会话会暂停该助手，处理后用 `/agents resume codex` 恢复。

用 `/model codex gpt-6.3-astra`、`/model agy helium` 选模型。用 `/models refresh` 或在模型面板按 R 读取 Codex 本机缓存和 AGY 模型列表。刷新失败时保留缓存或内置预设。列表仅展示 XAgent 支持的强度，具体可用性取决于客户端和账号。

### 写入和恢复的安全限制

同一 Git 工作区的根目录和子目录共用写锁，信任和历史仍按启动目录分别保存。若忽略、敏感或超限文件移入可撤销范围，或者原文件变为不可记录的文件而本轮还需覆盖或删除其他文件，XAgent 会保留之前的回退点并提示手动核查。只比对被排除文件的身份信息，不读取其正文。Windows 上只改变目录名大小写时，请手动核对并恢复目录名。旧版回退点如果包含无法核实来源的新增文件，仍可用 `/diff` 查看，但不会自动移除文件。

团队任务会保留带有 `assume-unchanged` 或 `skip-worktree` 标记的检出目录。试合并与验收结束时都会核对提交。分支变化、补丁含非 UTF-8 字节或差异无法完整展示时不自动通过验收。通过后建议的 `git merge` 使用已验收的提交哈希。AGY Python 只读模式仅允许查看和搜索文件，不兼容该限制的 SDK 会停止运行。若 Python SDK 不支持单独设置推理强度，请指定支持分档的模型，或使用 `/effort agy default`。

## 工作方式

XAgent 不直接调用模型 API，而是以子进程方式运行你本机已安装并登录的 `claude`、`codex` 和 `agy` CLI（agy 不可用且配置了 `GEMINI_API_KEY` 时，退回 `google-antigravity` Python SDK），读取它们的流式输出来驱动界面。模型调用、工具执行和登录都由这些 CLI 自己完成，XAgent 不读取或转发它们的登录凭据。

模型用量和费用取决于各端的登录方式与配置，SDK 回退可能产生 API 费用。执行任务前请检查写入权限并备份未提交的修改，项目记忆中请勿保存密钥。

---

## 快速开始

需要 Node.js 20+ 和 npm，团队并行开发还需要 Git。请先安装并登录要使用的助手。

### 通过 npm 安装（推荐）

[npm 包名](https://www.npmjs.com/package/@firefly26/xagent-cli) 为 `@firefly26/xagent-cli`，安装后使用 `xagent` 命令。如果之前全局安装过 GitHub v1.0.0 附件，请先运行 `npm uninstall -g xagent-cli`，避免两个包占用同一个命令。

```bash
npm install -g @firefly26/xagent-cli
xagent --version
xagent doctor
```

进入项目目录，运行 `xagent` 启动交互式终端。运行 `xagent --help` 查看所有命令。

- 更新到 npm 最新版请运行 `npm install -g @firefly26/xagent-cli@latest`。
- 卸载请运行 `npm uninstall -g @firefly26/xagent-cli`。
- `xagent update --check` 查询 [GitHub 正式版](https://github.com/Firefly-0206/xagent/releases)，不会自动安装。

### 从 GitHub 附件安装 v1.7.1（可选）

从 [GitHub Releases](https://github.com/Firefly-0206/xagent/releases/tag/v1.7.1) 下载 `firefly26-xagent-cli-1.7.1.tgz` 和 `SHA256SUMS`，按[发布清单](docs/release.md)核对 SHA-256，再在附件目录执行以下命令。

```bash
npm install -g ./firefly26-xagent-cli-1.7.1.tgz
xagent --version
xagent --help
xagent doctor
```

### 从源码运行（开发用）

```bash
git clone https://github.com/Firefly-0206/xagent.git
cd xagent
npm ci
npm run doctor
```

`doctor` 用于检查本机工具是否可用，登录状态和剩余额度需在各端确认。
- **Claude Code**: `npm install -g @anthropic-ai/claude-code && claude login`
- **Codex**: `npm install -g @openai/codex && codex login`
- **Antigravity（个人订阅额度）**: PowerShell 运行 `irm https://antigravity.google/cli/install.ps1 | iex` 安装官方 `agy` CLI，随后运行一次 `agy` 完成浏览器 Google 账号登录即可绑定订阅额度（注：`google-antigravity` Python SDK 仅用于 `GEMINI_API_KEY` 计费模式）

在源码目录中启动交互式终端（TUI）

```bash
npm start
# 或者编译后通过全局/本地 bin 启动：
npm run build
node bin/xagent.js
```

### 非交互式命令

以下示例适用于全局安装。直接运行源码时，将 `xagent` 替换为 `npx tsx src/cli.tsx`。

```bash
# 单次指定某一个 Agent 提问
xagent ask -a claude "梳理当前目录模块职责"

# 已启用助手并行会诊 + 主架构师汇总共识
xagent council "这个模块应该如何设计缓存失效策略？"

# 异构多模型并行交叉 Code Review
xagent review

# 多 Agent 拆解 -> 编码 -> 异构模型交叉验收流水线
xagent team --allow-once "为配置加载模块补充参数校验和单元测试"
```

---

## 项目信任与权限（v1.1.0）

**首次打开的目录默认只读。** XAgent 检查项目配置格式，但只有信任后才应用其中的设置，包括自定义程序路径。信任以当前目录的真实路径和文件系统身份为准，不向父目录、子目录或其他克隆传播。记录保存在用户目录 `~/.xagent/projects/` 下。

| 目的 | 交互终端 | 命令行 |
| --- | --- | --- |
| 查看授权 | `/permissions` 或 `/trust` | `xagent trust` |
| 授权一次 | `/trust once`，然后发送一条写入任务 | `xagent ask --allow-once "增加一个测试"` |
| 信任此目录 | `/trust allow`，再用 `/mode write` | `xagent trust allow` |
| 撤销信任 | `/trust revoke`，结束当前会话 | `xagent trust revoke` |

持久信任会记录 `.xagent.json`、`.claude/settings.json`、`.claude/settings.local.json`、`.mcp.json`、`.codex/config.toml` 和 `.codex/hooks.json` 的内容摘要。文件新增、修改或删除后需要重新确认。旧版授权下已有配置的项目也要重新确认一次。确认前请检查项目代码、脚本及 `.xagent.json`。交互终端中持久授权后重启才会加载项目配置。写入权限允许助手修改文件和运行命令。只读模式通过各客户端的规划或只读选项实现，不能替代操作系统隔离，也不阻止助手读取项目或向服务商发送上下文。撤销后请停止其他已运行的会话。

未持久信任时，Claude 只加载用户级设置并启用严格 MCP 配置，单次授权也不会开启项目钩子。Windows 支持直接运行可执行文件及可识别的标准 npm 启动脚本。自定义批处理脚本若无法解析，请改用原生可执行文件。

一次授权只用于下一次单助手写入或整个团队任务，含重试和修复步骤。任务失败或取消也消耗授权。非交互式的 `ask`、`team`、`resume`、`retry` 都支持 `--allow-once`。未信任时 `--mode write` 和 Shift+Tab 无法单独开启写入。MCP 需要持久信任，子代理的目录必须在项目内，且不能超出父会话的读写权限。

可在配置中设置 `idleTimeoutMs`。默认值为 0，表示不限制助手空闲时间。正数按毫秒计，每次收到助手事件时重新计时，超时会发出取消信号。已失效的会话在下一轮重新建立，失败的写入不会自动重放。

AGY 的全局 MCP 注册不再写入当前目录。子代理依赖运行时传入的 `XAGENT_AGY_PROJECT`，未传入时会拒绝启动，避免在其他项目中执行。

## 从 v1.2.0 及更早版本升级

v1.3.1 使用系统返回的规范路径。若旧版在同一目录的其他大小写拼法下写入了记录，可从旧拼法启动迁移命令。旧授权不会跨路径自动合并，请重新核实信任状态。

记忆和任务记录现在同时核对真实路径、设备、目录文件 ID 和创建时间。原路径被新项目占用时，旧版仅按路径保存的记录不会自动加载。请先关闭旧版本，在已信任的原项目中、创建新记录之前分别预览。

```sh
xagent migrate memory
xagent migrate tasks
```

记忆在原 Git 根目录迁移，团队任务在当初运行任务的目录迁移。先核对命令列出的旧目录和文件，确认属于当前项目后再执行输出中的 `--confirm` 命令。迁移会移动旧记录目录。已有新记录、存在锁或来源异常时不会覆盖。请勿在复用了旧路径的新项目中导入其他项目的数据。

旧版回退点若包含无法核实来源的新增文件，自动撤销会停止。请用 `/diff` 核对并手动处理。新快照若发现原有文件在忽略与可见之间切换，会保留上一条回退点并提示本轮未记录。非隔离团队任务在游离 HEAD 下只能从原提交恢复，旧记录没有提交信息时会停止。

团队任务预检失败也会结束 `/trust once`。同一 MCP 服务收到的写入会排队，另一个服务同时写入同一项目时会收到锁冲突提示。AGY CLI 已安装但不可用时，健康检查会报告错误，不会自动切换到使用 API Key 的 SDK。

## 管道输入与脚本调用

```sh
git diff | xagent ask --mode readonly --stdin --json "总结这份差异"
echo "解释项目结构" | xagent ask --mode readonly --json
```

省略问题时，`ask` 从非交互标准输入读取问题。有问题正文时，只有显式添加 `--stdin` 或 `-` 才会在正文后附加管道内容。输入需要非空 UTF-8 文本，最多 1 MiB。管道内容作为正文发送给模型，不解析其中的命令行参数。请检查是否含有敏感信息。写入权限沿用当前项目设置，脚本只做分析时建议指定 `--mode readonly`。

`--json` 关闭流式打印，标准输出只写一个 JSON 对象。读取 `ok`、`text` 和 `error` 判断结果。助手返回时还提供 `agent`、`model`、`usage`、`durationMs`、`permissionDenials` 和 `notes`。自动化写入还应检查拒绝记录并验证文件。退出码 0 表示调用成功，1 表示运行失败，2 表示参数或配置错误，130 表示运行中取消。

## 查看与撤销改动

| 交互终端 | 命令行 | 作用 |
| --- | --- | --- |
| `/diff` | `xagent diff` | 最近一次直接写入的前后差异。无记录时，已信任项目显示当前 Git 变化。 |
| `/undo list` | `xagent undo list` | 按时间倒序列出回退点，无需写入授权。 |
| `/diff current` | `xagent diff current` | 查看已信任项目相对 HEAD 的全部变更及未跟踪文件名，包含手动改动。 |
| `/diff 任务ID` | `xagent diff 任务ID` | 查看隔离团队任务保存的分支提交差异。用 `/tasks` 查 ID。 |
| `/undo` | `xagent undo` | 仅预览受影响文件，显示确认 ID。 |
| `/undo --confirm 回退点ID` | `xagent undo --confirm 回退点ID` | 获得写入授权后撤销。成功后此 ID 失效。 |

无需为了撤销而永久信任项目。预览后可先执行 `/trust once` 再确认，或使用 `xagent undo --confirm 回退点ID --allow-once`。

最多保留最近十轮直接写入的回退点，包括单助手写入和关闭 Worktree 隔离的团队任务。旧记录按约 128 MiB 总预算从最早开始淘汰，保留最新一轮。未改文件的对话不占用回退点。每次只能确认最新一轮，撤销成功后再次运行 `/undo` 可预览上一轮。隔离任务不会自动合并，`/undo` 不会删除其分支。撤销会恢复原有未提交内容、恢复本轮删除的文件、移除本轮新增的文件，不重置 HEAD 或暂存区。若分支、提交、暂存区或相关文件再次变化，撤销会停止。

**请避免在任务运行期间同时手动编辑文件。** 快照比较的是一段时间内的文件变化，无法辨别是谁写入的。任务前请备份重要文件。快照要求 Git 仓库已有提交，仅覆盖当前目录下已跟踪及未被忽略的普通文件，不包括空目录、`.env`、`.npmrc`、`.xagent.json`、`.xagent/`、`.pem` 和 `.key` 文件。链接、子模块和超过 4 MiB 的文件会跳过并提示，跳过的文件不会被恢复。超过 1 万个普通文件或编码后超过 64 MiB 时可能无法生成回退点，任务仍会继续并提示。差异预览最多显示 24000 字符。变更文件的前后内容保存在本机项目记录的 `last.json` 中，未加密。

### 命令行错误处理（从 v1.0.1 起）

参数错误会在启动助手前终止。只读提问可用 `xagent ask --mode readonly "解释项目结构"`。正文以短横线开头时，用 `--` 分隔，例如 `xagent ask -m readonly -- "--help 有什么作用？"`。

| 退出码 | 含义 |
| --- | --- |
| 0 | 执行成功。自检只要求至少一个本机助手可用，不验证登录和额度。 |
| 1 | 运行失败。自检无可用助手，或会诊、审查没有可用助手、参与者失败或回复为空时也返回 1。已完成的输出仍保留。 |
| 2 | 无效命令、参数或配置。修正后重试。 |
| 130 | 提问、会诊、审查或团队任务收到取消信号。 |

## 交互式终端核心用法

### 快捷点名路由
- 直接输入文本：发给当前主控 Agent（自动通过 `--resume` / 守护会话保持原生多轮记忆）。
- `@claude <内容>`：本轮交由 Claude Code 处理，并自动按需同步其他模型刚刚产生的增量上下文（共享黑板）。
- `@codex <内容>`：本轮交由 OpenAI Codex 处理。
- `@agy <内容>`：本轮交由 Google Antigravity 处理。
- `@all <内容>`：等同于 `/council <内容>`，所有就绪模型只读并发分析，再由主控模型汇总共识。

### 斜杠命令与快捷键
- `Shift + Tab`：一键切换 `WRITE (读写执行)` 与 `READONLY (只读安全规划)` 模式
- `Tab`：自动补全 `/命令` 或 `@agent`
- `Esc`：随时安全中止正在运行的子进程
- `/doctor`：重新检测已启用助手的官方 CLI / SDK 状态
- `/agent <claude|codex|agy>`：切换默认主控模型
- `/council <问题>`：多模型并行头脑风暴 + 首席架构师综合决策
- `/subagents [on|off|install-agy]`：管理跨模型子代理 MCP 自动挂载。信任项目后，可用 `/subagents install-agy` 或 `xagent mcp-install` 注册到 Antigravity 配置。普通写入不会自动注册。
- `/review [范围]`：多模型从不同侧重点（架构逻辑、并发安全、接口一致性）交叉审查代码并去重分级汇总
- `/team <任务>`：三阶段流水线（主控拆解 JSON 子任务 → Git Worktree 独立分支并发或按序编码 → 异构模型交叉验收）。验收按"必须修复 / 建议修复 / 可选"列出问题；有前两类时，会把问题交回负责该子任务的 Agent，在它原来的分支上修复，再复验一次（轮数见 `teamFixRounds`）
- `/worktree [on|off]`：开关 `/team` 的 Git Worktree 隔离，默认开启，单任务也生效
- `/status` / `/clear` / `/exit`：查看会话状态、重置上下文或退出

---

## 实时团队面板

在交互终端运行 `/team`、`/resume` 或 `/retry` 时，面板自动显示。每个子任务占一行，同一个 Agent 同时负责多项工作时也能分别跟踪。窄屏优先保留负责人、任务名和状态。

- 进度条统计当前已完成或复用的子任务数。返修中的任务会暂时退出已完成计数。全部子任务完成后仍需看集成和验收结果。
- 面板显示当前阶段、执行者、工具名、耗时和修复轮次。启用 npm 检查后可看到当前命令。“试合并通过”仅表示 Git 合并成功，“检查通过”表示本轮运行的检查也已成功。
- 用量在每次调用返回后更新，按输入与输出 Token 之和统计。总量包含规划、开发、接手、修复和验收，子任务行只累计该任务的调用。星号表示部分调用未上报用量，横线表示暂无数据。续跑只统计本次运行。
- 按 Esc 暂停，等待保存进度后再输入新命令。结束后会自动显示本次摘要，输入 `/panel` 可再次查看本次启动以来最近一次运行的摘要。重启后用 `/tasks` 查询任务记录。

非交互式 `xagent team` 继续输出逐条日志，便于重定向和自动化处理。

## 自动选择工作流

`/auto --preview 实现前后端登录并补测试` 在本地展示选择和原因，不调用模型。去掉 `--preview` 才执行。命令行也支持 `xagent auto --preview "审查当前改动"`。

- 根据中英文关键词选择只读问答、交叉审查、方案会诊、单助手修改或团队开发。意图不明默认只读，复杂表述可能误判，可显式指定工作流。
- 写入需要原有项目授权和 write 模式。命令行可显式加 `--allow-once` 临时授权一次。预览不改变授权。

## 团队任务依赖与用量

规划器可为最多五个步骤提供 `dependsOn`，例如前端任务依赖 `["api"]`。没有依赖的步骤在独立分支并行执行。下游等待上游成功后合入对应提交，修复时也同步更新。关闭隔离后按依赖顺序在当前目录串行执行。旧计划默认无依赖。

面板用 ← 标出前置任务。并行步骤的预计文件范围重叠时提前提醒，提示取决于规划器给出的路径，不保证发现全部冲突。依赖合并失败会阻塞下游并保留分支。分支保留上游提交，验收时尽量按继承后的基线展示本步骤差异，最终仍需自行确认合并。

`/tasks 任务ID` 或 `xagent tasks 任务ID` 可查跨恢复累计执行时间、调用次数及已上报的输入和输出 tokens。时间按实际运行时段计算，排除暂停间隔。未上报次数单独列出。

文件和目录互换时，本轮不会覆盖上一条回退记录，请手动核查。旧回退点若包含被跳过的路径和新增的子目录文件，也会拒绝自动删除。项目状态目录所在文件系统需要支持硬链接才能安全获取写锁。写锁归属无法确认时会拒绝写入。

命令行 `xagent tasks` 在列表为空时仍返回成功，`xagent tasks ID` 在指定任务不存在时返回 1。记忆删除不支持 `--dry-run`，请用 `xagent memory list` 先核对 ID。

## /team 智能调度

默认开启。输入 `/scheduler` 或运行 `xagent scheduler` 查看分工偏好与本项目最近的执行记录。`/scheduler off` 在当前会话中使用规划模型的原始分工并关闭自动换人，`/scheduler on` 恢复智能分配。直接点名、会诊和代码审查仍使用原有路由。

调度器根据子任务标题、文件提示和描述识别架构、前端、后端、测试、文档和通用任务。起始偏好为 Claude 负责架构、Codex 负责后端和测试、AGY 负责前端和文档。AGY 明确选择 Claude 或 GPT 时采用对应模型系列的偏好。这些是可调整的经验规则。每次分配都会显示候选分数和选择理由。

在 `.xagent.json` 中设置 `smartScheduling: false` 可长期关闭。也可以按类型指定优先选择的客户端，例如：

```json
{
  "smartScheduling": true,
  "teamPreferences": {
    "architecture": "claude",
    "frontend": "agy",
    "backend": "codex",
    "tests": "codex",
    "docs": "claude",
    "general": "codex"
  }
}
```

- **分配依据**：规划建议、分工偏好、同类执行表现和本轮已分配数量共同影响得分。偏好不强制绑定。恢复任务优先沿用可用的原执行端，已完成的开发步骤仍会跳过。
- **历史记录**：使用当前项目最近 100 条团队任务记录，每个客户端、所选模型和任务类型组合取最多 20 次执行或修复尝试，满 3 次才影响分数。成功表示该次调用正常完成，最终交付仍以集成验证和验收为准。取消、权限拒绝和额度耗尽不计入评分。关闭调度时不新增评分记录。
- **额度**：AGY 支持读取模型组的最低剩余额度，考虑已开启的自动切组。剩余不超过 25% 时降低优先级，用完时跳过。Claude 和 Codex 根据已收到的额度错误临时跳过，未知百分比不扣分。
- **接手边界**：隔离模式下开发或修复遇到明确额度错误或特定连接故障，且没有记录到工具调用、权限拒绝或取消时，最多自动换一个可用端，在同一 Worktree 中接手一次。不会自动合并。未开启隔离时不自动重试失败的写入。

## 项目长期记忆

在交互终端输入 `记住：默认使用中文回复` 可以直接保存笔记，不调用模型。希望经常带入对话的规则建议明确标为偏好。以下命令也可在命令行把 `/memory` 换成 `xagent memory` 使用。

```text
/memory add preference 代码注释用中文，变量名用英文
/memory add decision 配置加载统一使用 Zod 校验
/memory add pitfall Windows 上 Git 长路径可能导致试合并失败
/memory preview 给配置加载补一个测试
```

| 命令 | 用途 |
| --- | --- |
| `/memory` | 查看实时概况、记忆及待确认的经验，行首为 ID |
| `/memory search 关键词` | 查找包含指定文字的条目 |
| `/memory add [类别] 内容` | 保存偏好 preference、决策 decision、经验 pitfall 或普通笔记 note（默认） |
| `/memory edit ID 新内容` | 修正内容，候选仍需确认 |
| `/memory accept ID` | 允许这条候选经验参与后续检索 |
| `/memory forget ID` | 删除单条记忆或拒绝候选 |
| `/memory preview 问题` | 在本地预览与问题相关的上下文 |
| `/memory off`、`/memory on` | 在该项目中停用或启用上下文注入和自动候选，保留已有条目 |
| `/memory clear --confirm` | 清除该项目的有效记忆和候选，不影响任务历史或实时概况 |

默认开启。XAgent 每轮根据已知文件标记、常用目录和 package.json 中已知的依赖与脚本名生成简短概况。普通对话、会诊、审查、团队任务和同目录 MCP 子代理会收到相关记忆。系统以中文相邻字对和英文关键词匹配，优先考虑偏好和相关条目，最多附加 6 条，概况和条目合计限 1650 个字符。未匹配的经验不会进入上下文。

团队任务修复并通过验收后，XAgent 会从验收意见中提取最多 3 条候选，包含文件、问题标题和修复建议。请核对实际改动后再确认。普通对话和模型回复不会自动写入长期记忆。

**存储与隐私**：每个 Git 根目录独立保存，子目录共享。非 Git 项目按启动目录区分。条目以明文 JSON 保存于 `~/.xagent/memory/`，可用 `XAGENT_MEMORY_DIR` 指定其他受信任的本地目录。检索出的内容会随请求交给所选模型，常见凭据过滤无法覆盖所有秘密，请勿保存敏感信息。删除或停用只影响后续注入。用 `/clear` 可重置当前原生会话和共享黑板，长期记忆仍保留。

## 保存与恢复团队任务

用 `/team clean` 或 `xagent team clean` 预览清理范围。核对后执行 `/team clean --confirm 清理码` 或 `xagent team clean --confirm 清理码`，需要写入授权。清理会永久移除列出的已完成任务记录（保留最近 100 项任务的调度统计）和已合入当前 HEAD 的对应分支。仍有工作树、分支已变化或尚未合并时，整项保留。不会清理失败、暂停、运行中的任务或未登记的分支。若要把 clean 用作任务开头，命令行可用 `xagent team -- clean files`。

`/team` 自动保存进度。重启终端后，在**原项目目录**中执行下列命令。省略 ID 时，恢复或重试最近更新且状态符合条件的任务。

| 交互终端 | 命令行 | 用途 |
| --- | --- | --- |
| `/tasks` | `xagent tasks` | 查看任务 ID、状态、阶段和已完成的开发子任务数 |
| `/tasks <ID>` | `xagent tasks <ID>` | 查看分工、分支、修复轮次和可用的停止原因 |
| `/resume [ID]` | `xagent resume [ID]` | 继续已中断或未通过的任务 |
| `/retry [ID]` | `xagent retry [ID]` | 只选择未通过的任务重试 |

例如，按 Esc 暂停后可直接输入 `/resume`。命令行可用 Ctrl+C 取消。若进程意外退出，确认之前的 Agent 已停止写入再恢复。运行中和已完成的任务不能再次恢复。

恢复会复用已保存的计划和成功步骤，继续未完成的开发或修复，重新执行集成检查与验收。中断的模型调用会重新发起，Agent 会先收到检查已有改动的指示。外部操作可能重复，请核查有副作用的步骤。每次重新启动可按 `teamFixRounds` 追加修复轮次。

恢复要求 WRITE 模式和原有的 Worktree 设置。隔离模式会重新挂载原分支，或接管意外退出时留下的工作区。请保留未完成任务的分支。若分支丢失或不再包含已记录的提交，恢复会停止。关闭隔离时，需自行保留原工作目录中的改动，工具不会备份或回滚文件。

任务记录按项目路径分组，以明文 JSON 保存在 `~/.xagent/tasks/` 下，可通过 `XAGENT_TASKS_DIR` 指定其他本地目录。记录包含需求、计划、执行回复摘要、修复意见及分支信息，可能含敏感内容。仅使用可信目录。`/clear` 不会删除任务历史。任务记录与各家 CLI 的原生会话相互独立。

## 团队任务的交付与验证

隔离任务需要从 Git 仓库根目录启动并获得授权。在子目录中可使用 `/worktree off`。仅当前任务管理的工作树可临时继承项目授权，要求原目录仍受信任且上述配置摘要一致。忽略文件缺失也可能导致摘要不同。自动 Git 操作禁用钩子。清理时遇到被 Git 忽略的产物会保留目录并提示路径，例外仅限临时试合并中本次 npm 安装新建且身份匹配的 `node_modules`，以及检查成功时新建且身份匹配、被完整忽略的顶层 `dist/`、`build/`、`coverage/`、`.vitest/`。执行助手的工作树不适用这些例外。

默认情况下，所有子任务从同一个 Git 提交开始，未提交的本地修改不会进入子任务分支。没有初始提交或创建 Worktree 失败时，任务会停止。如需直接在当前目录按序执行，可使用 `/worktree off` 或设置 `useWorktreeForTeam: false`，此时不会试合并或运行下述 npm 检查。

验收提示最多包含每条分支 48000 个字符的补丁。读取失败或补丁超出限制时，任务不会自动通过，请手动核查分支。

每轮验收前，XAgent 都会在临时 Worktree 中按计划顺序试合并有改动的分支，把冲突文件和检查结果交给验收模型。临时集成分支随后清理，子任务的改动保留在各自分支。验证通过后，请在原工作区检查并按提示手动合并。如果原分支已经前进，合并结果可能不同。非交互式 `xagent team` 在任务失败、验收未完成或仍有待修复问题时以状态码 1 退出。

默认只做 Git 试合并。若信任项目及新生成的脚本，可在启动前开启 npm 检查。PowerShell 示例：

```powershell
$env:XAGENT_TEAM_CHECKS = "1"
npm start
Remove-Item Env:XAGENT_TEAM_CHECKS
```

试合并成功后，若仓库根目录的 `package.json` 定义了相关脚本，会依次运行已有的 `typecheck`、`build`、`test`。存在 `package-lock.json` 时先运行 `npm ci --ignore-scripts --no-audit --no-fund`。每条命令限时 5 分钟，失败即停。Worktree 只隔离文件改动，脚本仍可访问本机环境，失败日志末尾会提供给验收模型。

## 本地稳定性验证

安装开发依赖后，运行 `npm run typecheck`、`npm test` 和 `npm run test:stress`。压力脚本会先构建项目，再用本地 Node 子进程和临时 Git 仓库测试长会话、并发输出与工作区隔离，无需模型调用。详细结果和范围见[稳定性与兼容性报告](docs/stability.md)。

## 自定义配置（可选）

可在项目根目录创建 `.xagent.json`（参考 `.xagent.example.json`）或在 `~/.xagent/config.json` 中配置自定义可执行文件路径与默认模型。

两个文件都必须是有效的 JSON 对象。未知字段、错误类型及不支持的枚举值会阻止运行，请按提示修正。已信任项目的本地配置优先，同一组中的模型、推理强度、程序路径和团队偏好按键合并。已信任且未配置 `defaultMode` 时默认使用 `write`，未信任时默认只读。配置出错时仍可用 `xagent --help` 和 `xagent --version`。

- `persistOneOffSessions`（默认 `false`）：`/council`、`/review`、`/team` 和子代理这类一次性运行不会留在各家 CLI 的会话历史里（Claude 用 `--no-session-persistence`，Codex 用 `--ephemeral`，agy 没有对应参数，运行结束后用 `agy conversations clean` 删除这次新建的会话）。需要事后排查时设为 `true`。
- `autoSwitchModelOnQuota`（默认 `true`）：agy 的额度按模型分组计算（Gemini 一组，Claude/GPT 一组）。某组用完时，XAgent 会查 `agy usage` 确认，再改用另一组。写入已报告工具调用或权限拒绝时会停止，避免重复执行。设为 `false` 可关闭自动切换。
- `teamFixRounds`（默认 `1`，最多 `3`）：`/team` 验收发现需要修复的问题时，自动"修复 → 复验"的轮数。设为 `0` 只报告不修复。可选改进不会触发修复。
- 任一 Agent 报额度用完后，`/council`、`/review`、`/team` 会在重置前跳过它并提示；直接和它对话不受影响，成功一次即解除。`/status` 和 `/doctor` 会显示 agy 的剩余额度。
- `/usage`：查看本次启动以来各端的调用轮数与 token 用量（含 `/council`、`/review`、`/team` 内部的每次调用）。每条回答的标题行也会显示该轮用量。Claude Code 的 ≈$ 是按官方标价折算的估算值，订阅用户并不按此扣费。
