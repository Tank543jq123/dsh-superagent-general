/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { mandateInstructions, ticketOfSession } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { pstackInvocation, pstackSkills, PSTACK_ENTRY_SKILL, PSTACK_SKILL_PREFIX } from './pstack-skills.ts'
import { Telemetry, type TelemetrySummary } from './telemetry.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  /** Sandbox preset every Session is created with; read on each creation so a changed machine setting applies to new Sessions. */
  permissionPreset(): string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, its tool limits, pstack
 * skills and prompt section. `ticketId`/`role` attribute its tool telemetry.
 */
interface SessionBinding {
  disposers: (() => void)[]
  scope?: Context
  skills?: { revision: number; dispose: () => void }
  worker?: true
  subagent?: true
  ticketId?: string
  role: 'router' | 'worker' | 'subagent'
}

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
/** Fixed worker-only gate appended before the delegation gate: confirm the requested outcome and the environment first. */
const CONFIRMATION_GATE = '\n## 开工前确认（强制）\n'
  + '动手（写文件、建目录、改动或派工）之前，先确认两点：① 需求：用自己的话说清要交付什么、范围/格式/位置/验收；② 环境：工作目录与读写权限、已有资料、所需工具/依赖/账号是否足够。\n'
  + '任一项不明确、含义开放（如「建个规范/出个方案」未说对象、深度或放哪）或有缺项时，先用 orchestrator_report human_action 向发起人提出一个具体确认问题（需求复述 + 要拍板或提供的点），得到答复后再开工；不得先写草稿再问。\n'
  + '两项都明确且已核实（或用只读工具可直接核实），或只是单文件小修、简单问答时，直接执行，不要反复确认。\n'
/** Fixed worker-only gate appended after the composed prompt: the rigor tier decides delegation, verification and red-team review. */
const DELEGATION_GATE = '\n## 严谨度分档与派工（强制）\n'
  + '开工前先判断任务档位（严谨度分档），在最终报告第一行按此格式写明：`档位：<trivial|standard|rigorous> · 派工：N 个（谁做什么；红队：有/无）`。不确定档位时取更高一档。\n'
  + '- trivial：单文件小改且改动明确、一行命令、简单问答。直接执行，不派工、不派红队 subagent；报告里写一行 `pstack: 跳过（<理由>）`（此时首行为 `档位：trivial · 派工：0 个（无；红队：无）`）。\n'
  + '- standard：其他普通任务（常规资料收集/写作/整理、需要验证的单文件改动、单文件的直接改动）。先切成互不依赖的块；若有 2 块或更多，必须在开工第一批动作里用一条消息派对应数量的 subagent，你自己只做决策、依赖、汇总和最终验证。交付前必须对真实产物做 1 次真实验证（命令+输出、回读、来源核对或截图）；红队 subagent 不是必须。\n'
  + '- rigorous：改动涉及 2 个及以上文件、跨函数签名或架构/方案选择、原因未知的 bug 或性能问题、多步骤研究/写作/评审，或用户/路由备注明确要求「严谨模式」。开工前必须先用 skill 工具加载 `dsh-superagent-pstack-poteto-mode`，按它选出的 playbook 执行；交付前必须至少派 1 个 subagent 做独立红队审阅（专门挑错，自己打开真实产物与证据，报告给出「阻断 / 建议」分级与证据）；主体必须修复所有「阻断」项并复查，否则不得汇报就绪。\n'
  + '改完代码/文件后需要重新验证的改动不适用 trivial。子 Agent 的 approvalPolicy 固定 never，需要审批的操作不要派给子 Agent，留给自己或报告。'
/** Fixed worker-only gate: route rigorous tasks through the bundled pstack entry; other pstack skills are hidden files. */
const SKILL_GATE = '\n## 技能路由（强制）\n'
  + '按上面的严谨度分档执行：rigorous 档开工前先用 skill 工具加载 `dsh-superagent-pstack-poteto-mode`，按它选出的 playbook 执行；trivial 档不加载，并在报告里写 `pstack: 跳过（<理由>）`；standard 档不需要加载。\n'
  + '技能目录里只有 `dsh-superagent-pstack-poteto-mode` 对模型可见；其余 pstack 技能与 24 条原则对模型隐藏，需要时用 read 工具按 poteto-mode 的 base directory 相对路径 `../<名称>/SKILL.md` 读取，不要用 skill 工具调用。'
/** The Router's user-invocable, model-hidden skill: the user's slash command turns on rigorous mode for later tickets. */
const ROUTER_RIGOR_SKILL = `${SKILL_PREFIX}${PSTACK_ENTRY_SKILL}`
const ROUTER_RIGOR_DESCRIPTION = '开启严谨模式：后续工单按 poteto-mode 严谨档执行（本会话有效，直到用户说退出）'
const ROUTER_RIGOR_CONTENT = '# 严谨模式（用户已显式启用）\n'
  + '用户已在本会话通过斜杠命令显式启用严谨模式，对之后的工单持续生效，直到用户明确表示退出严谨模式。\n'
  + '- 受理/路由后续工单时，在给 Worker 的文字里加入一条简短路由备注，包含：`严谨模式：按 poteto-mode 严谨档执行`。\n'
  + '- 你不要自己运行 pstack playbook，也不要自行编造实现计划；按 Router 既定职责受理与路由。\n'
  + '- 用户说退出严谨模式后，不再附加这条路由备注。'
/** Fixed section for a Worker's subagents: the pstack entry is available and hidden skills are read by base-relative path. */
const SUBAGENT_GATE = '\n## 子代理执行约定（强制）\n'
  + '你是一个 Worker 派出的子代理，只负责被派的最小子任务；遵守工单的严谨度分档与路由备注（trivial / standard / rigorous）。\n'
  + '非平凡子任务先加载 `dsh-superagent-pstack-poteto-mode`，按它选出的 playbook 执行；pstack 技能目录里只有它对模型可见，其余 pstack 技能与 24 条原则对模型隐藏，需要时用 read 工具按该技能的 base directory 相对路径 `../<名称>/SKILL.md` 读取，不要用 skill 工具调用。\n'
  + '子 Agent 的 approvalPolicy 固定 never；需要审批的操作不要尝试，直接在结果里说明。'
/** The main Session's tools: skills, readable files, shell jobs, and the shell the profile registers (bash on POSIX, pwsh on Windows). */
const ROUTER_TOOLS = ['skill', 'bash', 'pwsh', 'read', 'read_image', 'job_output', 'job_list', 'job_kill']
const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent',
  // 书阁：Worker 需要真正调用手册（目录注入只是提示，工具被过滤就查不了正文/出处）。
  'manual_toc', 'manual_read', 'manual_recall', 'manual_trace', 'manual_mount', 'manual_unmount', 'manual_distill',
  // computer-use：Worker 需要真正看屏幕/操作桌面时，不能只靠书阁/浏览器工具。
  'computer_screenshot', 'computer_mouse', 'computer_keyboard', 'computer_ocr']
/**
 * MCP 工具按**前缀**放行。MCP 工具名由 server 在运行时提供（`mcp__<serverName>__<tool>`），
 * 不能在 WORK_TOOLS 里静态列举，所以单独维护一份前缀表。
 * 只列明确的 server，不用通配 —— 否则装上任何 MCP 都会自动进 worker 视野。
 */
const WORK_MCP_PREFIXES = ['mcp__memory__']
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  private readonly telemetry: Telemetry
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.telemetry = new Telemetry({ store: host.store })
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding) return
      this.telemetry.observe(agent.id, { role: binding.role, ...(binding.ticketId === undefined ? {} : { ticketId: binding.ticketId }) }, event)
      // A subagent does not wait on the model budget on its own; its worker reports that through its own retry state.
      if (binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /** Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools, sets the configured `permissionPreset`, and renames it to `title`. */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker'): Promise<Agent> {
    const ctx = this.ctx
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    const settings = this.host.store.settings()
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : settings.executor.model)
    await this.decorate(result.agent)
    // The sandbox preset comes from the deployment, not a fixed value: `danger-full-access` only when the operator chose it.
    ctx.permissionPresets.set(result.agent.session, this.host.permissionPreset())
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { await this.limitSubagent(agent); return }
    const binding: SessionBinding = master ? { disposers: [], role: 'router' }
      : { disposers: [], worker: true, ticketId: ticket!.id, role: 'worker' }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}` + (master ? '' : CONFIRMATION_GATE + DELEGATION_GATE + SKILL_GATE)
    }, ...(master ? { complete: true } : {}) }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, ticket)) register(tool.name, tool.description, tool.schema, tool.execute)
    if (master) {
      // Name only tools the profile actually registers: Windows profiles have pwsh and no bash.
      const allow = ROUTER_TOOLS.filter(name => agent.ctx.tools.get(name, scopeParentOf(agent)))
      binding.disposers.push(agent.ctx.tools.restrict({ allow }),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    const store = this.host.store
    const parent = scopeParentOf(agent)
    const allow = WORK_TOOLS.filter(name => agent.ctx.tools.get(name, parent))
    // 追加命中前缀的 MCP 工具；schemas(parent) 取的是继承面（含 preset 工具），只用名字。
    // fail-closed：工具面不可枚举（老版本/测试替身没有 schemas）时就不放行 MCP 工具，
    // 既不让 worker 意外拿不到原有工具，也不让构造失败把整条 workOnly 打断。
    let mcpAllow: string[] = []
    if (WORK_MCP_PREFIXES.length && typeof agent.ctx.tools.schemas === 'function') {
      try {
        mcpAllow = agent.ctx.tools.schemas(parent)
          .map(tool => tool.name)
          .filter(name => WORK_MCP_PREFIXES.some(prefix => name.startsWith(prefix)) && agent.ctx.tools.get(name, parent))
      } catch {
        mcpAllow = []
      }
    }
    allow.push(...mcpAllow)
    return [agent.ctx.tools.restrict({ allow }), agent.ctx.tools.guard(() => {
      const current = store.tickets.get(ticketId)
      return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
    })]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private async limitSubagent(agent: Agent): Promise<void> {
    let parent = agent.session.header.parentSession
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent)?.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) return
    const binding: SessionBinding = { disposers: [], subagent: true, role: 'subagent', ticketId }
    this.bindings.set(agent, binding)
    binding.disposers.push(...this.workOnly(agent, ticketId))
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-subagent-gate', order: 9998, interpolate: false, text: SUBAGENT_GATE }))
    // A subagent gets the same pstack skills as its worker, in its own skill scope, so disposal releases them with the agent.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, this.host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = Object.hasOwn(bundledSkills, name) ? bundledSkills[name as keyof typeof bundledSkills] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    // Workers and their subagents get the bundled pstack method skills. Its `playbooks/`, `references/` and `worker.md`
    // are read from each skill's own folder, so the resource base is that folder. Only poteto-mode is model-invocable;
    // every other pstack skill is read as a hidden file by base-relative path.
    if (binding.worker || binding.subagent) {
      for (const skill of Object.values(pstackSkills())) {
        disposers.push(scope.skills.register({ name: `${PSTACK_SKILL_PREFIX}${skill.name}`, description: skill.description, content: skill.content,
          source: 'runtime', resourceBase: { kind: 'directory' as const, path: dirname(skill.path) },
          invocation: pstackInvocation(skill.name) }))
      }
    }
    // The Router alone gets the user's slash-command entry that turns on rigorous mode. It is hidden from the model.
    if (binding.role === 'router') {
      disposers.push(scope.skills.register({ name: ROUTER_RIGOR_SKILL, description: ROUTER_RIGOR_DESCRIPTION, content: ROUTER_RIGOR_CONTENT,
        source: 'runtime', invocation: { modelInvocable: false, userInvocable: true } }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    this.telemetry.clearSession(agent.id)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Read-only metrics over the persisted tool-call trace and observed tickets, with their definitions. */
  metrics(): TelemetrySummary { return this.telemetry.summary() }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void {
    for (const agent of [...this.bindings.keys()]) this.release(agent)
    this.telemetry.clear()
  }
}
