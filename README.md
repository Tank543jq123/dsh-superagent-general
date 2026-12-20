# dsh-superagent-general · v0.3.1 发布说明

**简体中文** | [English](README.en.md)

**版本**：v0.3.1 · **日期**：2026-12-20

> 面向团队的通用 DSH SuperAgent 插件：从 GitHub、微信、飞书、DSH 会话、本地目录或 HTTP 接收受权请求，按 Policy 判断是否接单，在独立的 DSH Worker Session 中执行，并把结果送回原对话。

完整逐版本记录见 [src/CHANGELOG.md](src/CHANGELOG.md)，发布包与说明见 [GitHub Releases](https://github.com/Tank543jq123/dsh-superagent-general/releases)。

---

## v0.3.1 更新要点

- **兼容 DSH 0.3.0-rc.4**：模型目录优先走 `modelController.catalog()`，保留 DSH 0.2 的 `sessionController.modelCatalog()` 与 `agentDefaultModel` + LLM 注册表兜底；修复面板无法加载模型建议与执行器模型选择不可用。
- **Worker 转录兼容**：优先通过 `sessionController.events()` 读取并过滤事件记录，保留 DSH 0.2 的 `inspect()` 回退。
- **子代理生命周期兼容**：使用 `waitForTreeWork / listDescendants / drainDescendants`，保留旧版 `waitForChildren / listChildren / drainChildren` 回退；修复后台停止时的 `AggregateError`。
- **Superagent 模式步骤兼容**：操作者消息进入普通 DSH 步骤，由 DSH 按自身生命周期提交系统头与消息；带 `purpose` 的辅助请求继续走真实模型，模式会话的普通聊天本地作答、不调用模型。
- `engines.dsh` 扩展为 `^0.2.1-alpha.2 || ^0.2.2-alpha.3 || ^0.3.0-rc.4`；安装、配置与升级步骤不变。

## v0.3.0 更新了什么（自 v0.2.7 起）

### 1. 在 DSH 会话里直接发起任务

- **DSH 会话来源**：插件新增 `dsh` 来源，与其他来源走同一套 Policy、评估与工单流程。首次使用前，在面板 **评估 → 来源准入** 的 DSH 会话部分把 `dsh-user` 加入允许名单。
- **`/superagent <任务>`**：在任意 DSH 会话里输入 `/superagent <任务>` 即可把请求交给 Superagent，结果以「Superagent 回复」卡片回到原会话，不唤醒该会话自己的模型。
- **Superagent 模式**：新建 DSH 会话时选择「Superagent 模式」（agent preset id `dsh-superagent-mode`），像平时一样发消息即可交办任务；该会话自身不运行模型，处理结果以普通助手正文显示在原会话。
- **修复**：Superagent 模式与 `/superagent` 的回复此前在会话中不可见；模式会话回复已改为普通助手正文（`/superagent` 仍用可见卡片）。修复 Superagent 模式在一轮后模型选择变空的问题：不再改写请求的 provider/model，只自愈历史遗留的占位请求。修复 Superagent 模式在混合上下文批次（例如刚执行 `/permission` 后立刻发消息）下泄漏一个模型回合、导致模式会话只暴露 `working_directory` 并报「工具没有权限 / approval 策略 never」的问题。

### 2. 执行器 Session 权限可在运行配置里修改

- 面板 **设置 → 运行配置** 新增「执行器 Session 的权限」下拉框（`permissionPreset`：`read-only` / `workspace-write` / `danger-full-access`），与 profile 中的 `dsh-superagent.config.permissionPreset` 是同一字段。
- 作用于插件之后新建的每个 Session（执行器、主 Session 等）；**保存后只对之后新建的 Session 生效，已有 Session 保持原权限**。默认 `workspace-write`。

### 3. Worker 开工前确认，按严谨度分档派工与红队审阅

- **开工前确认（`CONFIRMATION_GATE`）**：Worker 动手前先复述交付物、范围、格式、位置与验收，并核实目录、路径、依赖与权限；有歧义时先用 `human_action` 提问，再开工。
- **严谨度分档（`DELEGATION_GATE` + `SKILL_GATE`）** 取代原先「每个任务都强制红队」的一刀切要求：

  | 档位 | 适用范围 | 派工与审阅要求 |
  | --- | --- | --- |
  | `trivial` | 单文件明确小修、一行命令、简单问答 | 直接执行，不派工、不派红队；报告写 `pstack: 跳过（<理由>）`。改动后需要重新验证的任务不适用 |
  | `standard` | 其他普通任务 | 先切成互不依赖的块；有 2 块或更多时在开工第一批动作里派出对应数量的 subagent；交付前必须对真实产物做 1 次真实验证；红队不是强制项 |
  | `rigorous` | 改动 2 个及以上文件、跨函数签名或架构/方案选择、原因未知的 bug 或性能问题、多步骤研究/写作/评审，或用户/路由备注要求严谨模式 | 开工前先用 skill 工具加载 `dsh-superagent-pstack-poteto-mode`，按它选出的 playbook 执行；交付前至少派 1 个 subagent 做独立红队审阅（打开真实产物与证据，按「阻断 / 建议」分级）；修复所有阻断项并复查后才能报 ready |

- 拿不准档位时取更高一档。Worker 报告第一行为：`档位：<trivial|standard|rigorous> · 派工：N 个（谁做什么；红队：有/无）`。
- **严谨模式口令**：Router 注册了仅用户可调用、对模型隐藏的 `/dsh-superagent-poteto-mode`；调用后，本会话后续工单会带上「按 poteto-mode 严谨档执行」的路由备注。该状态只在本会话内有效，不是持久设置。

### 4. 三个内置方法技能

Worker 会话内置并注册：

- `verification`（`dsh-superagent-verification`）：交付前如何证明事情真的做完了；
- `lessons`（`dsh-superagent-lessons`）：同类错误第二次出现时改结构，而不是改提示词；
- `autonomy`（`dsh-superagent-autonomy`）：长任务的可证伪完成条件与决策留痕。

### 5. 接入 pstack 的 60 个方法技能（单一字典）

- 本仓库引入 [pstack](https://github.com/cursor/plugins/tree/main/pstack) 的 **60 个方法技能**，用于 Worker 在需要严谨执行的任务里按需加载。**pstack 由 poteto（土豆姐，Lauren Tan）创作**；版权与许可归原作者（MIT，见 [upstream/pstack/LICENSE](upstream/pstack/LICENSE)），本仓库只做引入与 DSH 适配，不主张对 pstack 内容的作者身份。
- **打包方式（以源码为准）**：
  - `skills/pstack/`：60 个技能的 DSH 适配正文（605 个文件，入口 `poteto-mode` 含 DSH 适配说明；把 Cursor 专有指令改为 DSH 工具与相对路径读取）；
  - `upstream/pstack/`：上游非技能文件原样保留（38 个文件：插件清单、README、LICENSE、agents、automations、docs、assets 等）；
  - `skills/pstack/UPSTREAM.lock.json`：记录上游仓库 `cursor/plugins` 的 `pstack` 子目录、上游 commit `4d99b0d5c119e2fed3ae9bc64f5430d3653328a1`、上游版本 **0.15.51**，以及逐文件 sha256 与状态（共 643 项：615 项与上游一致，28 项为有意适配）。
- **模型技能目录**：Worker 的模型技能目录只暴露入口 `dsh-superagent-pstack-poteto-mode`；其余 pstack 技能与 24 条 `principle-*` 对模型隐藏，由入口按相对路径 `../<名称>/SKILL.md`、`playbooks/`、`references/` 读取。Worker 的子 agent 继承同一入口与固定提示词段；Router 不注册 pstack 方法技能。
- 插件内只保留这一份 pstack 字典，不需要在用户级 `~/.dsh/skills` 重复安装同名副本。
- 校验工具：[scripts/pstack-sync.mjs](scripts/pstack-sync.mjs) 提供只读的 `verify`（校验锁文件与当前文件）与 `diff --source <上游 pstack 目录>`（对照上游打印差异，不写文件）。

### 6. 工单遥测指标（只读）

- Orchestrator 把工单会话（Worker 与 subagent）的工具轨迹记录到 KV，并通过 `GET /orchestrator/api/metrics` 只读暴露。
- 指标：`ticketsObserved`（观察到的工单数）、`pstackLoadRate`（加载过 poteto-mode 的工单占比）、`playbookHitRate`（加载入口后读过 playbook 的工单占比）、`subagentUseRate`（有 subagent 调用的工单占比）、`verificationLoadRate`（加载过 `verification` 技能的工单占比）、`reworkRate`（有恢复/重开输入或超过 1 次 assignment 的工单占比）。
- **口径限制**：这些比率只表示「会话轨迹中出现过相应工具/技能调用」，不代表任务质量、验证是否真实通过或红队是否合格；`subagentUseRate` 无法区分是否红队审阅。口径与限制详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

### 7. 版本号可见

- 当前运行的插件版本（读取实际运行的包 `package.json`，不是 profile 声明的依赖版本）显示在：SuperAgent 主面板标题旁、DSH 插件管理页的配置页、面板「关于」页；`/orchestrator/api/state` 同步新增 `version` 字段。

---

## 快速开始

### 环境要求

- Node.js `^22.19.0 || >=24.0.0`
- pnpm `11.7`
- DSH 兼容范围（`package.json` 的 `engines.dsh`）：`^0.2.1-alpha.2 || ^0.2.2-alpha.3 || ^0.3.0-rc.4`
- GitHub 来源需要 `gh`；微信与飞书为可选

平台支持：Linux / macOS 为主要支持平台；Windows 为部分验证，详见「已知限制」。

### 安装

```sh
git clone https://github.com/Tank543jq123/dsh-superagent-general.git
cd dsh-superagent-general
pnpm install
pnpm typecheck
pnpm build
pnpm pack --pack-destination dist  # 生成可安装的 .tgz
```

完整测试套件当前有 5 项既知失败（见「已知限制」）；发布验证以 `pnpm typecheck`、`pnpm build`、文档/面板测试与 pstack 校验为准。

在 DSH 插件页安装生成的 `dist/dsh-superagent-0.3.1.tgz`，启用 bundle `dsh-superagent`，然后重启对应的 DSH profile。

### 配置

部署级设置写在 profile 的 patch 中：

```yaml
- id: dsh-superagent
  config:
    stateDir: /absolute/path/to/superagent-data
    # read-only | workspace-write | danger-full-access
    permissionPreset: workspace-write
```

首次打开侧边栏 **SuperAgent**，按顺序配置：

1. **来源**：GitHub（仓库、执行账号）、微信（扫码登录、是否接收私聊/群聊）、飞书（`APP_ID`/`APP_SECRET`，需先启用 `dsh-superagent-feishu`）。
2. **策略**：允许发起工作的人、接收范围准入表、关注/忽略关键词。
3. **评估**：默认 `observe` 只记录研判；确认行为符合预期后再切 `auto`。使用 DSH 会话入口时，在「来源准入」加入 `dsh-user`。
4. **执行**：Worker 模型、并发数、任务目录、prepare 命令与命令限制。
5. **提示词**：团队沟通/范围/交付要求，以及按需加载的团队技能。

微信来源默认只接收账号所有者的私聊；首次登录也可运行：

```sh
node scripts/weixin-login.mjs --state-dir /absolute/path/to/superagent-data
```

### 使用

- 在面板查看 **概览**：待人工、系统问题、执行器负载、24 小时流量；在工单详情打开真实的 `worker-…` Session。
- 在微信给机器人发指令、在 GitHub Issue/PR 里 @ 执行账号，或在 DSH 里新建 Superagent 模式会话/输入 `/superagent <任务>`，都会进入同一套路由、评估与工单流程。
- Worker 开工前先确认需求与环境；按 `trivial / standard / rigorous` 分档执行，交付报告第一行写明档位、派工与红队情况。

### 从 v0.2.7 升级

1. 用 `v0.3.1` 的安装包替换旧插件，重启对应的 DSH profile；`stateDir` 中的状态与历史工单保留。
2. 检查 **设置 → 运行配置 → 执行器 Session 的权限**（`permissionPreset`）；默认 `workspace-write`，修改后只影响之后新建的 Session。
3. 首次使用 DSH 会话入口：在 **评估 → 来源准入** 的 DSH 会话部分加入 `dsh-user`。
4. 若此前装有用户级 `~/.dsh/skills` 的 pstack 副本，无需保留；插件已自带唯一一份。
5. 旧 `settings.json` 不会自动迁移（`legacy-import` 未接入 Runtime）；profile 中已保存的团队三段提示词仍会覆盖默认值，需要时在面板恢复默认并保存。

### 验证安装

1. 源码目录运行 `pnpm typecheck` 与 `pnpm build`，两者应无错误完成；`pnpm test` 当前有 5 项既知失败（见「已知限制」），本次发布未修复这些既有失败。
2. 在源码目录运行 `node scripts/pstack-sync.mjs verify`，核对 pstack 锁文件与当前文件；预期输出以 `pstack lock verify: OK` 结束，`locked: 643`、`missing: 0`、`hash-mismatch: 0`、`unlocked/extra: 0`。
3. 安装 tgz 并重启 profile 后，打开 SuperAgent 面板，标题旁应显示当前运行版本 `v0.3.1`；「关于」页也应显示版本行。
4. 在面板确认各来源 health 正常；配置好来源准入后发一条测试任务，确认回复回到原对话。

---

## 兼容性

- 包名保持 `dsh-superagent`（沿用原插件身份，兼容既有 profile 与包安装路径）。
- Node.js `^22.19.0 || >=24.0.0`，pnpm `11.7`。
- DSH：`^0.2.1-alpha.2 || ^0.2.2-alpha.3 || ^0.3.0-rc.4`（以发布时的 `package.json` 为准）。
- 许可：MIT。

## 已知限制

- **飞书**：完成代码级验证，但真实收发需要 `APP_ID`/`APP_SECRET`、应用权限与自己的飞书应用；插件默认关闭，按需启用后联调。
- **Windows**：为部分验证。插件在真实 Windows 上已跑通 DSH 会话来源、Superagent 模式与正文回复，但 `pnpm test` 仍有一批因 POSIX 假设（`sleep`、`sh` 垫片、权限位）导致的既有失败，暂不承诺全部功能可用。
- **测试基线**：Linux 上 `pnpm test` 当前为 1264 passed / 5 failed（68 个测试文件）；失败是当前基线的既有问题（Worker 提示词长度上限、旧词 “reopen” 检查、`GIT_CONFIG_GLOBAL` 环境恢复 2 项、同 stateDir 二次进程锁 1 项），不是本次文档与版本号改动引入；`pnpm typecheck` 与 `pnpm build` 通过。
- **提示词是混合形态**：通用默认角色与默认段已生效，但 profile 中保存的团队三段仍是自定义文本，可能覆盖默认交付/评审约束。
- **面板界面**：以 API/health 级验证为主，未宣称做过截图级视觉检查；请在自己的 DSH 中打开确认。
- **旧配置**：不会自动迁移；`legacy-import` 未接入 Runtime，需要手工迁移旧 `settings.json`。
- **严谨模式**：`/dsh-superagent-poteto-mode` 只对当前会话生效，不是持久自定义模式。
- **遥测指标**：是轨迹级代理指标，不用于评价任务质量或验证真实性。
- **DSH 0.3 验证口径**：DSH 0.3.0-rc.4 兼容按 0.3 的公开类型/接口契约与 mock 测试核对（模型目录、转录 `events`、子代理三件套与模式步骤）；本次发布检查运行在 DSH 0.2.1 环境，未在 DSH 0.3 宿主上做完整实机冒烟。生产使用前建议先在隔离的 0.3 profile 里验证模型列表、转录、子代理停止与模式会话。
- **DSH 0.3 子代理释放**：`drainDescendants([root])` 会关闭该根会话；同一 Ticket 若在遗留子代理之后进入返工轮次，复用该 Worker 时不能再派新子代理，直到新的宿主会话（不派子代理的 Ticket 不受影响）。
- 本仓库是基于研究原型做产品化适配的社区项目，不是 DeepSeek 官方产品；使用前请按自己的权限、团队和合规要求验证。

## 许可与致谢

本项目采用 MIT License；版权与许可声明见 [LICENSE](LICENSE)。

- **DSH 原型**：[DeepSeek Harness Team / dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（移植基线 `8c32a9d`）
- **通用产品层**：[ZhangJia (comeonzhj) / SuperAgent-General](https://github.com/comeonzhj/SuperAgent-General)
- **pstack 方法技能（60 个）**：[poteto（土豆姐，Lauren Tan）/ cursor/plugins · pstack](https://github.com/cursor/plugins/tree/main/pstack)，上游版本 **0.15.51**。版权与许可归原作者（MIT，见 [upstream/pstack/LICENSE](upstream/pstack/LICENSE)）；上游非技能文件保存在 `upstream/pstack/`，DSH 适配后的技能正文在 `skills/pstack/`，逐文件一致性/适配状态与 sha256 记录在 [skills/pstack/UPSTREAM.lock.json](skills/pstack/UPSTREAM.lock.json)。特别感谢 poteto（土豆姐）开源这套方法技能。
- **微信来源、`permissionPreset` 与移植整合**：本 fork 维护者。

## 更多文档

- 安装与部署步骤：[SETUP.md](SETUP.md)
- 使用指南：[docs/USER-GUIDE.md](docs/USER-GUIDE.md)
- 架构与遥测口径：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 提示词与严谨度分档：[docs/PROMPTS.md](docs/PROMPTS.md)
- 上游来源与适配边界：[docs/UPSTREAM.md](docs/UPSTREAM.md)
- 三方移植记录：[docs/009-general-upgrade.md](docs/009-general-upgrade.md)
- 变更日志：[src/CHANGELOG.md](src/CHANGELOG.md)
