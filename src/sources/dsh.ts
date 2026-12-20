/**
 * DSH Session Source kind: typing a message in Superagent mode, or running the
 * /superagent command, submits the task as a Trigger; replies are appended to
 * the same Session as visible reply cards.
 *
 * Design intent: the DSH Web GUI is the operator's own surface, so the entry that
 * needs no account anywhere is the Session they are already talking in. Superagent
 * mode is an agent preset the DSH mode picker offers. Its pre-step listener claims
 * the operator's message and submits the Trigger, then lets DSH enter an ordinary
 * step. DSH itself commits the mode Session's first system head and every user
 * message in the lifecycle order its log format requires (DSH 0.3.0 rejects a
 * log whose first surface message is a user message written outside a step), so
 * the plugin never writes surface events by hand. The Session's own model still
 * never runs on the task: the `llm/stream` listener answers the mode Session's
 * conversation requests locally, printing the last Superagent notice (or an
 * empty reply) without calling a real model. Auxiliary requests (session title,
 * summaries) keep their declared `purpose` and pass through. The Session's own
 * model selection stays untouched. The /superagent command remains for any other
 * Session.
 *
 * Authorization still goes through the Policy: the operator's identity is the
 * configured `senderId`, which must appear in this Source's allowed list.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, type RequestMessage, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { OutboundMessage, Trigger } from '../core/index.ts'
import { sourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

export const SOURCE = 'dsh'

/** The agent preset the DSH new-session mode picker offers to hand tasks to Superagent by chatting normally. */
export const DSH_MODE_PRESET = 'dsh-superagent-mode'

/** The placeholder provider/model an earlier release wrote into Superagent-mode requests; requests still carrying it are healed to the default model. */
export const DSH_MODE_PROVIDER = 'dsh-superagent-mode'
export const DSH_MODE_REPLY_MODEL = 'reply'

/** The Thread of a DSH Session: one Session id is one Thread. */
export const dshThreadId = (sessionId: string): string => sessionId

/** The command invocation id is the stable Trigger id, so a retried submission cannot open a second ticket. */
export const dshTriggerId = (commandId: string): string => `${SOURCE}:${commandId}`

const DshConfigSchema = z.object({
  /** The sender id the Policy's allowed list matches; a DSH session carries no identity of its own. */
  senderId: z.string().trim().min(1).max(200).default('dsh-user'),
}).strict()
export type DshConfig = z.infer<typeof DshConfigSchema>

/** The DSH command surface this kind consumes; kept structural so the plugin does not depend on the command package's types. */
export interface DshCommandInvocation {
  readonly commandId: string
  readonly agent: { readonly id: string }
  readonly rawInput: string
}
export type DshCommandResult = { readonly kind: 'success'; readonly text?: string } | { readonly kind: 'error'; readonly text: string }
export interface DshCommandDefinition {
  readonly name: string
  readonly description: string
  readonly input?: { readonly hint: string; readonly attachments?: boolean }
  readonly recordInput?: boolean
  readonly handler: (invocation: DshCommandInvocation) => DshCommandResult | Promise<DshCommandResult>
}
export interface DshCommandService {
  register(definition: DshCommandDefinition): () => void
}

/** The plain text of a Session message; non-text blocks are counted so the Worker knows they were not forwarded. */
function messageText(message: UserMessage): string {
  const texts = message.content.filter(part => part.type === 'text').map(part => part.text)
  const others = message.content.length - texts.length
  const text = texts.join('\n').trim()
  if (others === 0) return text
  return `${text}${text ? '\n' : ''}（原消息附带 ${others} 个非文本块，Superagent 暂不转交附件内容。）`
}

/** The command-card label a Superagent reply (or a mode notice) shows in the DSH transcript. */
export const DSH_REPLY_CARD = 'Superagent 回复'

/**
 * Append a reply as a command card in the Session transcript.
 *
 * DSH's chat renders a `user/message` whose source is not the operator as a
 * context node, and context nodes without tool changes stay hidden. A command
 * lifecycle is rendered as a visible row: its title is this label, its summary
 * is the reply text, and a reply with a line break expands to the full text.
 * The card id derives from the reply message id so a retried delivery reuses
 * one card instead of stacking duplicates.
 */
function appendCard(agent: Pick<Agent, 'session'>, key: string, text: string): void {
  const commandId = `dsh-reply:${key}`
  const body = text.endsWith('\n') ? text : `${text}\n`
  // The command lifecycle is log-only: the typed append overload does not list it, so append through its runtime shape.
  const append = agent.session.append.bind(agent.session) as unknown as (type: string, data: unknown) => unknown
  append('command/run', { commandId, name: DSH_REPLY_CARD, source: { kind: 'user' } })
  append('command/done', { commandId, kind: 'success', text: body })
}

/**
 * A hidden notice message carrying Superagent's reply text for the mode Session's local turn.
 *
 * Its source is the plugin's own (`dsh-superagent`, form `notice`), so DSH renders it as
 * a context node without tool changes (hidden) rather than as an operator message.
 */
function replyMessage(id: string, text: string): UserMessage {
  return freezeMessage({
    id: MessageId(id),
    role: 'user' as const,
    content: [{ type: 'text' as const, text }],
    source: { kind: 'dsh-superagent' as const, form: 'notice' as const, summary: DSH_REPLY_CARD },
  })
}

/** The text of the last hidden Superagent notice in a request, or undefined when the request carries none. */
export function dshReplyText(messages: readonly RequestMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.role !== 'user') continue
    const source = message.source as { kind?: string; form?: string } | undefined
    if (source?.kind !== 'dsh-superagent' || source.form !== 'notice') continue
    return message.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
  }
  return undefined
}

/** The chunks the local mode stream yields: one text block with the reply, then a normal stop. */
export async function* dshModeStream(text: string): AsyncIterable<StreamChunk> {
  const body = text.trim()
  if (body) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: body }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
  }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** Whether this Agent was created under Superagent mode; mirrors the app's Session preset lookup without reaching into it. */
function inSuperagentMode(ctx: Context, agent: Pick<Agent, 'session'>): boolean {
  const presets = ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
  const projections = ctx.get('sessionProjections') as
    { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
  const selected = typeof presets?.presetForSession === 'function'
    ? presets.presetForSession(agent.session)
    : projections?.stateOf?.(agent.session, 'agentPreset')
  return (selected ?? agent.session.header.agentPreset) === DSH_MODE_PRESET
}

/** The live Agents the plugin entry looks a reply target up from. */
export interface DshAgents {
  get(id: string): Pick<Agent, 'session' | 'followup'> | undefined
}

/**
 * Reply delivery into the originating Session, captured by the plugin entry.
 *
 * `channel.send` receives only the commands surface, so the entry points this at
 * DSH's live Agent registry. In Superagent mode the reply wakes one local turn
 * whose assistant text is printed by the llm/stream listener; an ordinary Session
 * gets a visible reply card from the `/superagent` command path.
 */
let deliver: ((sessionId: string, messageId: string, text: string) => Promise<'sent' | 'gone'>) | undefined
export const setDshDelivery = (fn: typeof deliver): void => { deliver = fn }

/**
 * The /superagent invocation → Trigger mapping.
 *
 * `id` is the command invocation id: re-running a handler for the same invocation
 * is idempotent, and two submissions in the same Session are distinct threads of
 * the same conversation.
 */
export function dshTrigger(sessionId: string, commandId: string, text: string, config: DshConfig, at: string): Trigger {
  return {
    id: dshTriggerId(commandId),
    source: SOURCE,
    threads: [{ source: SOURCE, id: sessionId }],
    actor: { source: SOURCE, id: config.senderId },
    human: true,
    addressed: 'direct',
    at,
    text,
    channel: { source: SOURCE, thread: `${SOURCE}:${sessionId}`, address: { session: sessionId } },
    meta: { session: sessionId, commandId, direct: true },
  }
}

export const dshKind: SourceKind<DshConfig> = {
  kind: SOURCE,
  title: { zh: 'DSH 会话', en: 'DSH Session' },
  description: {
    zh: '新建 DSH 会话时选择「Superagent 模式」直接发消息（处理结果以普通回复出现在同一会话），或在任意 DSH 会话里输入 /superagent <任务>。不需要任何账号。',
    en: 'Choose Superagent mode when creating a DSH Session and just send a message (the result appears in the same Session as an ordinary reply), or type /superagent <task> in any DSH Session. Needs no account.',
  },
  schema: DshConfigSchema,
  fields: [
    { key: 'senderId', type: 'text', label: { zh: '发信人 ID', en: 'Sender id' },
      hint: { zh: '策略里「能发起工作的账号」必须包含这个值，否则 /superagent 或 Superagent 模式的消息只会成为候选而不被受理。DSH 会话本身不带身份。', en: 'The Policy\'s allowed list must contain this value, or /superagent and Superagent mode messages only become candidates. A DSH Session carries no identity of its own.' } },
  ],
  health: ['dsh'],

  // A /superagent invocation is the whole signal; there is nothing to observe.
  scope() {
    return { listened: true, observed: false, row: 'inbox' }
  },

  channel: {
    async send(_host, message: OutboundMessage): Promise<'sent' | 'gone'> {
      const sessionId = String(message.channel.address.session ?? '')
      if (!sessionId || !deliver) return 'gone'
      return deliver(sessionId, String(message.id), message.text)
    },
    link: (address) => ({ url: '', label: { zh: `DSH 会话 ${address.session ?? ''}`, en: `DSH session ${address.session ?? ''}` } }),
  },

  policy: {
    unnamed: { person: { zh: 'DSH 用户', en: 'DSH user' }, bot: { zh: 'DSH 会话', en: 'DSH session' } },
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().trim().min(1).max(200), name: z.string().trim().max(100).optional() }).strict())
        .refine((users) => new Set(users.map((user) => user.id)).size === users.length, 'Duplicate sender ids').default([]),
    }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 DSH 用户', en: 'DSH users who may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '发信人 ID', en: 'Sender id' } },
        { key: 'name', type: 'text', optional: true, label: { zh: '显示名', en: 'Display name' } }] }],
    explicit: { zh: '名单里的发信人 ID 在 DSH 会话中用 /superagent 或 Superagent 模式发起的任务。', en: 'A /superagent command or Superagent mode message in a DSH Session by a sender id on the list.' },
    rows: () => [{ id: 'inbox', label: { zh: '会话命令', en: 'Session command' }, note: { zh: '全部', en: 'All' },
      cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } }],
  },

  environment: {
    variables: [{ key: 'DSH_SUPERAGENT_DSH_SESSION',
      description: { zh: '这条工单来自哪个 DSH 会话 ID', en: 'The DSH Session id this ticket came from' } }],
    values: ({ trigger }) => ({ DSH_SUPERAGENT_DSH_SESSION: String(trigger?.meta?.session ?? '') }),
  },
}

export const name = 'dsh-superagent-dsh'
export const inject = ['orchestrator', 'commands', 'agents']
export function apply(ctx: Context): void {
  const agents = (ctx as unknown as { agents?: DshAgents }).agents
  ctx.effect(() => ctx.orchestrator.sources.register(dshKind), 'dsh: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, dshKind)
    setDshDelivery(async (sessionId, messageId, text) => {
      // A Session that is no longer live cannot take the reply; Outbox treats it as gone.
      const target = agents?.get(sessionId)
      if (!target) return 'gone'
      try {
        if (inSuperagentMode(ctx, target)) {
          // In Superagent mode the reply becomes an ordinary assistant message: a hidden notice wakes one local turn,
          // and the llm/stream listener below prints the notice text as that turn's assistant reply.
          target.followup(replyMessage(`dsh-superagent:reply:${messageId}`, text))
        } else {
          appendCard(target, messageId, text)
        }
        return 'sent'
      } catch (error) {
        if (!agents?.get(sessionId)) return 'gone'
        throw error
      }
    })
    const commands = (ctx as unknown as { commands?: DshCommandService }).commands
    if (!commands) {
      source.report('dsh', { state: 'error', detail: 'The DSH commands service is unavailable' })
      return () => {}
    }
    const dispose = commands.register({
      name: 'superagent',
      description: '把任务交给 Superagent，处理结果回到本会话',
      input: { hint: '要交给 Superagent 的任务描述' },
      handler: async (invocation) => {
        const text = invocation.rawInput.trim()
        if (!text) return { kind: 'error', text: '用法：/superagent <任务描述>' }
        const config = source.config<DshConfig>(SOURCE)
        if (!config) {
          source.report('dsh', { state: 'paused', detail: 'This DSH Session Source is disabled.' })
          return { kind: 'error', text: 'DSH 会话来源已停用，请在 Superagent 设置中启用。' }
        }
        const trigger = dshTrigger(String(invocation.agent.id), String(invocation.commandId), text, config, new Date().toISOString())
        try {
          const result = await source.receive(trigger)
          source.report('dsh', { state: 'ready', detail: '/superagent' })
          if (result === 'duplicate') return { kind: 'success', text: '这条任务已经提交过，未重复创建。' }
          if (result === 'filtered') return { kind: 'success', text: '这条任务被 Superagent 的过滤规则拦下了，未创建工单。' }
          return { kind: 'success', text: '已交给 Superagent 处理，结果会以「Superagent 回复」出现在本会话。' }
        } catch (error) {
          return { kind: 'error', text: `交给 Superagent 失败：${error instanceof Error ? error.message : String(error)}` }
        }
      },
    })
    source.report('dsh', { state: 'ready', detail: '/superagent' })
    return dispose
  }, 'dsh: command')
  ctx.effect(() => ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    if (!inSuperagentMode(ctx, agent)) return next()
    const source = sourceContext(ctx.orchestrator, dshKind)
    const config = source.config<DshConfig>(SOURCE)
    const notices: string[] = []
    for (const message of messages) {
      if (message.source.kind !== 'user') continue
      const text = messageText(message)
      if (!text) {
        notices.push('还没写下任务内容。请发送要交给 Superagent 处理的任务描述。')
        continue
      }
      if (!config) {
        source.report('dsh', { state: 'paused', detail: 'This DSH Session Source is disabled.' })
        notices.push('DSH 会话来源已停用，请在 Superagent 设置中启用。')
        continue
      }
      try {
        const result = await source.receive(dshTrigger(String(agent.id), String(message.id), text, config, new Date().toISOString()))
        source.report('dsh', { state: 'ready', detail: 'Superagent mode' })
        if (result === 'duplicate') notices.push('这条任务已经提交过，未重复创建。')
        else if (result === 'filtered') notices.push('这条任务被 Superagent 的过滤规则拦下了，未创建工单。')
      } catch (error) {
        notices.push(`交给 Superagent 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // Enter a normal step so DSH commits the claimed messages in its own lifecycle order:
    // the system head, the operator message inside step/start…step/end, then any reply notice.
    // The plugin never appends surface events itself; doing so before DSH wrote the protected
    // system head makes a v4 log that cannot be reloaded.
    const decision = await next()
    if (decision.kind !== 'enter' || notices.length === 0) return decision
    return { ...decision, messages: [...decision.messages, replyMessage(`dsh-superagent:notice:${String(agent.id)}:${String(messages[0]?.id ?? '')}`, notices.join('\n\n'))] }
  }), 'dsh: superagent mode')
  // Sessions that already ran under the old placeholder provider keep the default model in their request header
  // after this upgrade, so the model selector shows a real model again.
  ctx.effect(() => ctx.on('agent/request', async ({ agent }, next) => {
    const seed = await next()
    if (!inSuperagentMode(ctx, agent)) return seed
    if (seed.provider !== DSH_MODE_PROVIDER || seed.model !== DSH_MODE_REPLY_MODEL) return seed
    const defaults = (ctx.get('agentDefaultModel') as
      { currentSelection?: () => { provider: string; model: string; reasoningEffort?: string } } | undefined)
    const fallback = defaults?.currentSelection?.()
    if (!fallback) return seed
    return { ...seed, provider: fallback.provider, model: fallback.model }
  }), 'dsh: mode request')
  ctx.effect(() => ctx.on('llm/stream', (options, next) => {
    if (!options.sessionId) return next()
    const agent = agents?.get(String(options.sessionId))
    if (!agent || !inSuperagentMode(ctx, agent)) return next()
    // Auxiliary calls (session title, compaction summaries, …) carry a declared purpose and must reach the real model.
    if (options.purpose !== undefined) return next()
    // The mode Session's own chat turn never reaches a real model: print the last Superagent notice, or an empty reply.
    const text = dshReplyText(options.messages)
    return dshModeStream(text ?? '')
  }, { global: true, prepend: true }), 'dsh: mode reply stream')
}
