# dsh-superagent-general · v0.3.1 release notes

[简体中文](README.md) | **English**

**Version**: v0.3.1 · **Date**: 2026-12-20

> A general-purpose DSH SuperAgent plugin for teams: it receives authorized requests from GitHub, Weixin, Feishu, DSH Sessions, a local folder or HTTP, decides under a Policy whether to take them, executes each one in its own DSH Worker Session, and delivers the result back to the source conversation.

For the full version-by-version history see [src/CHANGELOG.md](src/CHANGELOG.md); packages and notes are on [GitHub Releases](https://github.com/Tank543jq123/dsh-superagent-general/releases).

---

## What's new in v0.3.1

- **DSH 0.3.0-rc.4 compatibility**: read the model catalog from `modelController.catalog()` first, falling back to DSH 0.2's `sessionController.modelCatalog()` and the `agentDefaultModel` + LLM registry path; fixes the empty model suggestions in the panel and the unusable executor model selector.
- **Worker transcript compatibility**: prefer `sessionController.events()` and filter event records, keeping DSH 0.2's `inspect()` fallback.
- **Subagent lifecycle compatibility**: use `waitForTreeWork / listDescendants / drainDescendants`, with the legacy `waitForChildren / listChildren / drainChildren` fallback; fixes the `AggregateError` while stopping background work.
- **Superagent mode step compatibility**: operator messages enter an ordinary DSH step and DSH commits the system head and messages in its own lifecycle order; auxiliary requests carrying `purpose` still reach the real model, while plain chat turns in mode Sessions are answered locally without calling a model.
- `engines.dsh` is extended to `^0.2.1-alpha.2 || ^0.2.2-alpha.3 || ^0.3.0-rc.4`; install, configuration and upgrade steps are unchanged.

## What's new in v0.3.0 (since v0.2.7)

### 1. Start tasks directly from DSH Sessions

- **DSH Session Source**: a new `dsh` Source that goes through the same Policy, assessment and Ticket pipeline as any other Source. Before first use, add `dsh-user` to the DSH Session part of the allow-list under **Eval → Source admission**.
- **`/superagent <task>`**: type it in any DSH Session to hand a request to Superagent; the result returns to that Session as a "Superagent reply" card, without waking the Session's own model.
- **Superagent mode**: choose **Superagent mode** (agent preset id `dsh-superagent-mode`) when creating a DSH Session, then send messages as usual. The Session itself does not run a model; results are printed into it as normal assistant messages.
- **Fixes**: replies from Superagent mode and `/superagent` were previously invisible in the Session; mode replies are now ordinary assistant messages (`/superagent` still uses its visible card). Fixed the model selector going empty after one turn in a mode Session: requests no longer get their provider/model rewritten, and legacy placeholder requests self-heal. Fixed Superagent mode leaking a model turn on mixed context batches (for example sending a message right after `/permission`), which left the mode Session with only `working_directory` and produced "tools have no permission / approval policy never" errors.

### 2. Executor Session permissions editable in Runtime settings

- **Settings → Runtime configuration** in the panel now has an **Executor Session permissions** dropdown (`permissionPreset`: `read-only` / `workspace-write` / `danger-full-access`), the same field as `dsh-superagent.config.permissionPreset` in the profile.
- It applies to every Session the plugin creates afterwards (Executor, main Session, and so on). **A change applies only to Sessions created later; existing Sessions keep their permissions.** Default: `workspace-write`.

### 3. Worker confirms before starting; rigor tiers govern delegation and red-team review

- **Confirmation gate (`CONFIRMATION_GATE`)**: before starting, the Worker restates the deliverable, scope, format, location and acceptance criteria, and verifies directories, paths, dependencies and permissions. Open questions go through `human_action` before any work starts.
- **Rigor tiers (`DELEGATION_GATE` + `SKILL_GATE`)** replace the previous one-size-fits-all "red team for every task" rule:

  | Tier | When it applies | Delegation and review |
  | --- | --- | --- |
  | `trivial` | Clear single-file small fix, one-line command, simple Q&A | Do it directly, no delegation, no red team; write `pstack: 跳过（<理由>）` in the report. Not applicable when a code/file change needs re-verification afterwards |
  | `standard` | Other ordinary tasks | Split into independent chunks first; with 2 or more chunks, dispatch that many subagents in the first batch of actions; perform one real verification against the real deliverable before delivery; a red team is not mandatory |
  | `rigorous` | Changes touching 2 or more files, cross-function signatures or architecture/plan choices, bugs or performance issues with an unknown cause, multi-step research/writing/review, or an explicit strict-mode request from the user or routing note | Load `dsh-superagent-pstack-poteto-mode` with the skill tool before starting and follow the playbook it selects; before delivery dispatch at least one subagent for independent red-team review (open the real deliverable and evidence, grade findings as "blocking / suggestion"); resolve every blocking finding and recheck before reporting ready |

- When in doubt, take the higher tier. The Worker report's first line is: `档位：<trivial|standard|rigorous> · 派工：N 个（谁做什么；红队：有/无）`.
- **Strict-mode command**: the Router registers `/dsh-superagent-poteto-mode`, invocable by users only and hidden from the model. After you call it, later tickets of this Session carry the routing note "execute at the poteto-mode rigorous tier". The setting is scoped to the Session and is not persistent.

### 4. Three built-in method skills

Registered on Worker Sessions:

- `verification` (`dsh-superagent-verification`): how to prove a deliverable is actually done before delivery;
- `lessons` (`dsh-superagent-lessons`): when the same class of error appears a second time, change the structure rather than the prompt;
- `autonomy` (`dsh-superagent-autonomy`): falsifiable completion criteria and recorded decisions for long tasks.

### 5. pstack's 60 method skills (single dictionary)

- This repository brings in **60 method skills** from [pstack](https://github.com/cursor/plugins/tree/main/pstack) for Workers to load on demand on tasks that need rigorous execution. **pstack is created by poteto（土豆姐, Lauren Tan）**; copyright and license remain with the original author (MIT, see [upstream/pstack/LICENSE](upstream/pstack/LICENSE)). This repository only integrates and adapts it for DSH and does not claim authorship of the pstack content.
- **Packaging (as in the source tree)**:
  - `skills/pstack/`: DSH-adapted texts of the 60 skills (605 files; the `poteto-mode` entry includes a DSH adaptation note; Cursor-specific instructions are adapted to DSH tools and relative-path reads);
  - `upstream/pstack/`: upstream non-skill files kept unchanged (38 files: plugin manifest, README, LICENSE, agents, automations, docs, assets, and so on);
  - `skills/pstack/UPSTREAM.lock.json`: records the upstream repository `cursor/plugins` and its `pstack` subdirectory, upstream commit `4d99b0d5c119e2fed3ae9bc64f5430d3653328a1`, upstream version **0.15.51**, and per-file sha256 plus status (643 entries: 615 identical to upstream, 28 intentionally adapted).
- **Model skill catalog**: the Worker's model-visible skill catalog exposes only the entry `dsh-superagent-pstack-poteto-mode`; the other pstack skills and the 24 `principle-*` entries are hidden from the model and are read from the entry by relative path (`../<name>/SKILL.md`, `playbooks/`, `references/`). Worker subagents inherit the same entry and fixed prompt section; the Router registers no pstack method skills.
- The plugin keeps the only copy of this pstack dictionary; you do not need to install duplicate copies under user-level `~/.dsh/skills`.
- Tooling: [scripts/pstack-sync.mjs](scripts/pstack-sync.mjs) provides a read-only `verify` (checks the lock file against current files) and `diff --source <upstream pstack dir>` (prints differences against upstream without writing files).

### 6. Ticket telemetry (read-only)

- The Orchestrator records tool traces of ticket Sessions (Workers and subagents) in KV and exposes them read-only at `GET /orchestrator/api/metrics`.
- Metrics: `ticketsObserved` (observed tickets), `pstackLoadRate` (tickets that loaded poteto-mode), `playbookHitRate` (tickets that loaded the entry and then read a playbook), `subagentUseRate` (tickets with subagent calls), `verificationLoadRate` (tickets that loaded the `verification` skill), `reworkRate` (tickets with recovery/reopen input or more than one assignment).
- **Interpretation limits**: these rates only say that a tool/skill call appeared in the Session trace; they do not measure task quality, whether verification actually passed, or whether a red-team review was adequate. `subagentUseRate` cannot tell whether a subagent was a red team. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for definitions and limits.

### 7. Running version is visible

- The running plugin version (read from the actually loaded package's `package.json`, not the dependency version declared in the profile) is shown next to the SuperAgent main panel title, on the DSH Plugin Manager configuration page, and on the panel's About page; `/orchestrator/api/state` gains a `version` field.

---

## Quick start

### Requirements

- Node.js `^22.19.0 || >=24.0.0`
- pnpm `11.7`
- DSH compatibility (`engines.dsh` in `package.json`): `^0.2.1-alpha.2 || ^0.2.2-alpha.3 || ^0.3.0-rc.4`
- `gh` for the GitHub Source; Weixin and Feishu are optional

Platform support: Linux and macOS are the primary supported platforms; Windows is partially verified — see "Known limits".

### Install

```sh
git clone https://github.com/Tank543jq123/dsh-superagent-general.git
cd dsh-superagent-general
pnpm install
pnpm typecheck
pnpm build
pnpm pack --pack-destination dist  # produce an installable .tgz
```

The full test suite currently has five known failures (see "Known limits"); release verification is based on `pnpm typecheck`, `pnpm build`, the documentation/panel tests and the pstack lock check.

Install the generated `dist/dsh-superagent-0.3.1.tgz` from the DSH plugin page, enable the `dsh-superagent` bundle, then restart the DSH profile.

### Configure

Deployment-level settings live in the profile patch:

```yaml
- id: dsh-superagent
  config:
    stateDir: /absolute/path/to/superagent-data
    # read-only | workspace-write | danger-full-access
    permissionPreset: workspace-write
```

Open **SuperAgent** in the sidebar and configure, in order:

1. **Sources**: GitHub (repository, execution account), Weixin (QR sign-in, direct/group messages), Feishu (`APP_ID`/`APP_SECRET`; enable `dsh-superagent-feishu` first).
2. **Policy**: allowed senders, admission table per receiving scope, positive/negative keywords.
3. **Eval**: default `observe` records assessments only; switch to `auto` after reviewing the behaviour. For the DSH Session entry, add `dsh-user` under **Source admission**.
4. **Execution**: Worker model, concurrency, ticket directory, prepare command and blocked commands.
5. **Prompts**: team communication/scope/delivery sections and optional team skills.

The Weixin Source accepts only the account owner's direct messages by default; for first sign-in you can also run:

```sh
node scripts/weixin-login.mjs --state-dir /absolute/path/to/superagent-data
```

### Use

- The panel's **Overview** shows what needs a person, system problems, executor load and the last 24 hours; open a Ticket to inspect the real `worker-…` Session.
- Send an instruction to the Weixin bot, mention the agent account in a GitHub Issue/PR, or start a Superagent mode Session / type `/superagent <task>` in DSH. All of them enter the same routing, assessment and Ticket pipeline.
- Before starting, the Worker confirms requirements and environment; it works under the `trivial / standard / rigorous` tiers and its report's first line states the tier, delegation and red-team status.

### Upgrade from v0.2.7

1. Replace the old plugin with the `v0.3.1` package and restart the DSH profile; state and ticket history in `stateDir` are retained.
2. Check **Settings → Runtime configuration → Executor Session permissions** (`permissionPreset`); the default is `workspace-write`, and a change applies only to Sessions created afterwards.
3. For first use of the DSH Session entry, add `dsh-user` to the DSH Session part of **Eval → Source admission**.
4. If you previously installed a user-level pstack copy under `~/.dsh/skills`, you no longer need it; the plugin ships the only copy.
5. An old `settings.json` is not migrated automatically (`legacy-import` is not wired into Runtime). Team prompt sections saved in the profile still override the defaults; restore the defaults in the panel and save if you want the built-in ones.

### Verify the installation

1. In the source directory run `pnpm typecheck` and `pnpm build`; both should complete without errors. `pnpm test` currently has five known failures (see "Known limits"); this release does not fix them.
2. In the source directory, run `node scripts/pstack-sync.mjs verify` to check the pstack lock against current files; it should end with `pstack lock verify: OK`, `locked: 643`, `missing: 0`, `hash-mismatch: 0`, `unlocked/extra: 0`.
3. After installing the tgz and restarting the profile, open the SuperAgent panel: the running version `v0.3.1` should appear next to the title and on the About page.
4. Confirm the Source health entries look right in the panel; after configuring Source admission, send a test task and confirm the reply returns to the original conversation.

---

## Compatibility

- Package name stays `dsh-superagent` (same plugin identity, compatible with existing profiles and package install paths).
- Node.js `^22.19.0 || >=24.0.0`, pnpm `11.7`.
- DSH: `^0.2.1-alpha.2 || ^0.2.2-alpha.3 || ^0.3.0-rc.4` (as declared in `package.json` at release time).
- License: MIT.

## Known limits

- **Feishu**: verified at the code level; real traffic needs `APP_ID`/`APP_SECRET`, app permissions and your own Feishu app. The plugin is disabled by default; enable it as needed and test end to end.
- **Windows**: partially verified. The plugin has run on real Windows for the DSH Session Source, Superagent mode and assistant-style replies, but `pnpm test` still has pre-existing failures caused by POSIX assumptions (`sleep`, `sh` shims, permission bits), so full functionality is not promised.
- **Test baseline**: on Linux, `pnpm test` is currently 1264 passed / 5 failed (68 test files). These are existing baseline failures (worker prompt length threshold, legacy word "reopen" check, `GIT_CONFIG_GLOBAL` environment restoration ×2, second process on the same stateDir ×1), not introduced by this documentation/version change; `pnpm typecheck` and `pnpm build` pass.
- **Prompts are a hybrid**: general default roles and sections are live, but team sections saved in the profile are still custom text and may override default delivery/review constraints.
- **Panel UI**: verification has been API/health-level; no screenshot-level visual review is claimed. Open it in your own DSH and confirm.
- **Old configuration**: not migrated automatically; `legacy-import` is not wired into Runtime, so an old `settings.json` needs manual migration.
- **Strict mode**: `/dsh-superagent-poteto-mode` is scoped to the current Session, not a persistent custom mode.
- **Telemetry**: trajectory-level proxy rates; not a measure of task quality or verification truth.
- **DSH 0.3 verification scope**: compatibility with DSH 0.3.0-rc.4 was checked against its published types/API contracts and mock tests (model catalog, transcript `events()`, the three subagent calls and mode steps). This release's checks ran on DSH 0.2.1; full live smoke testing on a DSH 0.3 host was not performed. Before production use, validate model lists, transcripts, subagent teardown and mode Sessions in an isolated 0.3 profile.
- **DSH 0.3 subagent release**: `drainDescendants([root])` closes that root Session; when one Ticket re-enters a rework round after earlier subagents, that reused Worker cannot start new subagents until a new host Session (Tickets that never use subagents are unaffected).
- This repository is a community productization of a research prototype, not an official DeepSeek product; review permissions, team policy and compliance in your own environment before use.

## License and credits

MIT License; copyright and license notices are in [LICENSE](LICENSE).

- **DSH prototype**: [DeepSeek Harness Team / dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) (port baseline `8c32a9d`)
- **General product layer**: [ZhangJia (comeonzhj) / SuperAgent-General](https://github.com/comeonzhj/SuperAgent-General)
- **pstack method skills (60)**: [poteto（土豆姐, Lauren Tan）/ cursor/plugins · pstack](https://github.com/cursor/plugins/tree/main/pstack), upstream version **0.15.51**. Copyright and license belong to the original author (MIT, see [upstream/pstack/LICENSE](upstream/pstack/LICENSE)); upstream non-skill files are kept in `upstream/pstack/`, the DSH-adapted skill texts are in `skills/pstack/`, and per-file consistency/adaptation status with sha256 is recorded in [skills/pstack/UPSTREAM.lock.json](skills/pstack/UPSTREAM.lock.json). Special thanks to poteto（土豆姐）for open-sourcing these method skills.
- **Weixin Source, `permissionPreset` and this port**: the maintainers of this fork.

## More documentation

- Installation and deployment: [SETUP.md](SETUP.md)
- User guide: [docs/USER-GUIDE.md](docs/USER-GUIDE.md)
- Architecture and telemetry definitions: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Prompts and rigor tiers: [docs/PROMPTS.md](docs/PROMPTS.md)
- Upstream sources and adaptation boundaries: [docs/UPSTREAM.md](docs/UPSTREAM.md)
- Three-way port record: [docs/009-general-upgrade.md](docs/009-general-upgrade.md)
- Changelog: [src/CHANGELOG.md](src/CHANGELOG.md)
