# 架构与开发入口

本插件以官方 SuperAgent 原型为基线。来源和适配范围统一记录在 [UPSTREAM.md](UPSTREAM.md)，安装配置见 [USER-GUIDE.md](USER-GUIDE.md)。

## 一条请求的处理路径

飞书 Source 接收事件并归一化为 Trigger。原型的程序准入和关键词过滤决定哪些新候选进入 Router 的语义评估。Router 创建或关联 Ticket，由 Executor 创建工作区并启动独立 Worker Session。Worker 报告结果，Router 通过持久发件箱交付到来源对话。

同一 Thread 的后续消息沿原型订阅直通 Worker；Worker 判断继续处理、取消无关订阅或将范围外请求交回 Router。Thread 与 Ticket 的订阅关系为多对多。

## 代码职责

| 入口 | 职责 |
|---|---|
| [src/index.ts](../src/index.ts) / [cordis.patch.yml](../cordis.patch.yml) | 插件生命周期、组合包与角色预设 |
| [src/core/](../src/core/) | Trigger、Thread、Eval、Ticket、Assignment、Subscription 的领域状态与命令 |
| [src/app/runtime.ts](../src/app/runtime.ts) | 服务装配、启动与停止 |
| [src/app/sessions.ts](../src/app/sessions.ts) / [src/executor/](../src/executor/) | Router/Worker Session、持久输入、派工与报告 |
| [src/app/store.ts](../src/app/store.ts) / [src/app/effects.ts](../src/app/effects.ts) / [src/app/outbox.ts](../src/app/outbox.ts) | SQLite、提交后效果与发件箱 |
| [src/sources/](../src/sources/) | 来源接口及飞书/GitHub 适配；SDK 适配集中在 `feishu-sdk.ts` |
| [src/policy.ts](../src/policy.ts) | 原型准入、策略版本与关键词扩展 |
| [src/client/](../src/client/) | DSH 原生 React 面板、列表/详情、自动轮询和打开会话 |
| [prompts/](../prompts/) / [skills/](../skills/) | 通用要求、角色协议和可选场景技能；`skills/pstack/` 是 DSH 适配后的 pstack 方法技能，入口与相对路径读取见 [PROMPTS.md](PROMPTS.md) |
| `upstream/pstack/`、`scripts/pstack-sync.mjs` | 上游 pstack 非技能文件原件、`skills/pstack/UPSTREAM.lock.json`（提交/版本 0.15.51 与逐文件 sha256）以及 `verify` / `diff --source` 只读校验与差异对照脚本 |
| [tests/](../tests/) | 沿用的原型测试与通用适配回归测试 |

## 严谨度分档与固定门

Worker 的系统提示末尾固定追加三个门：`CONFIRMATION_GATE`、`DELEGATION_GATE`、`SKILL_GATE`（`src/app/sessions.ts`）。Router 只有自己的路由协议，不包含这三门。确认门保持原语义：需求或环境不明确时先通过 `human_action` 问一次，不先写草稿再问。另外两门按严谨度档位生效：

- `trivial`：单文件明确小修、一行命令、简单问答；直接做，不派工、不做红队审阅，报告写 `pstack: 跳过（<理由>）`。需要改动后复验的不算 trivial。
- `standard`：其他普通任务（常规调研/写作/整理、需验证的单文件改动、单文件直接编辑）；先切块，可切块就在第一批动作里派 subagent；交付前必须对真实产物做 1 次真实验证（命令与输出、写入后回读、来源核对、截图）；不强制红队 subagent。
- `rigorous`：2 个及以上文件、跨函数签名/架构或方案选择、未知原因 bug 或性能问题、多步骤研究/写作/评审，或用户/路由备注要求严谨模式；开工前用 skill 工具加载 `dsh-superagent-pstack-poteto-mode` 并按它选出的 playbook 执行，交付前至少派 1 个 subagent 做独立红队审阅（打开真实产物与证据，按「阻断 / 建议」分级，处理完阻断项并复查）后才能报 ready。
- 拿不准档位时取更高档。Worker 报告第一行写 `档位：<trivial|standard|rigorous> · 派工：N 个（谁做什么；红队：有/无）`；Router 不写这一行。

pstack 的模型技能目录只保留入口 `dsh-superagent-pstack-poteto-mode`，其余 pstack 技能与 24 条 `principle-*` 都隐藏，按 `../<名称>/SKILL.md`、`playbooks/`、`references/` 相对路径读取；Worker 的子 agent 继承同一入口与固定提示词段。Router 的用户技能 `/dsh-superagent-poteto-mode`（模型不可调用）在后续派工中带上备注 `严谨模式：按 poteto-mode 严谨档执行`。DSH 插件 API 没有把斜杠命令写成持久设置的钩子，因此没有超出该会话技能的持久自定义模式。

## 遥测与指标

Orchestrator 为工单会话（worker 与 subagent）把工具轨迹记录到 KV 存储，并在 `GET /orchestrator/api/metrics` 只读暴露。记录的轨迹包括：skill 调用（ticket / skill / turn / duration）、subagent 工具调用、pstack playbook 的读取。指标与口径：

- `ticketsObserved`：被观察到的工单总数。
- `pstackLoadRate` = 加载过 `dsh-superagent-pstack-poteto-mode` 的工单数 / `ticketsObserved`。
- `playbookHitRate` = 加载 poteto-mode 后读取过 poteto-mode playbook 的工单数 / 加载过 poteto-mode 的工单数。
- `subagentUseRate` = 有 subagent 调用的工单数 / `ticketsObserved`。这只是派工代理指标，**无法区分是否红队审阅**。
- `verificationLoadRate` = 加载过 `dsh-superagent-verification` 的工单数 / `ticketsObserved`。加载技能不等于实际做了验证。
- `reworkRate` = 有恢复/重开输入或超过 1 次 assignment 的工单数 / `ticketsObserved`。

这些比率只反映「该工单会话出现过相应工具/技能轨迹」，不是对任务是否严谨、验证是否真实通过或红队是否合格的直接测量；只读接口不写入任何状态。

## 扩展约定

沿用现有 Engine、Source 扩展接口和团队技能机制。场景要求作为 Worker 上下文配置；新增来源通过 SourceKind 接口接入。模块公开接口与协作约定见 [src/README.md](../src/README.md) 和 [AGENTS.md](../AGENTS.md)。

源码注释中保留的 `docs/001`、`docs/002` 等编号对应上游原型文档，链接集中在 UPSTREAM.md。它们提供设计背景，运行和构建从本仓库文件与声明的包依赖完成。

## 构建和分发

Host、客户端和守护入口由 `tsdown.config.ts` 构建到 `lib/`。客户端使用 DSH 的模块加载器及 React 服务。提示词和内置技能通过包内路径读取，打包时必须同时携带 `prompts/`、`skills/`（含 `skills/pstack/UPSTREAM.lock.json`）、`upstream/pstack/`、`locale/` 和 `cordis.patch.yml`。

pstack 只有插件内这一份字典：用户级 `~/.dsh/skills` 的 pstack 副本已退役，知识库同步脚本 `sync-skills.ps1` 排除 pstack 类别。上游非技能文件保存在 `upstream/pstack/`，技能正文是 DSH 适配版；`scripts/pstack-sync.mjs verify` 校验锁文件与当前文件，`scripts/pstack-sync.mjs diff --source <目录>` 对照上游打印明确差异（只读，不写文件）。

DSH 包作为宿主 peer 依赖，飞书 SDK 等作为插件直接依赖。开发时安装声明的依赖；运行时由 DSH 装配宿主服务。
