/**
 * The DSH Session Source, exercised through the plugin entry the way the host
 * mounts it: the /superagent command, the Superagent mode pre-step claim, the
 * Trigger it stores, its error paths, and the visible reply back into the Session.
 */
import { expect, it } from 'vitest'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import {
  apply, DSH_MODE_PRESET, DSH_MODE_PROVIDER, DSH_MODE_REPLY_MODEL, dshKind, dshModeStream, dshReplyText, dshTrigger,
  type DshCommandDefinition, type DshConfig,
} from '../src/sources/dsh.ts'

const CONFIG: DshConfig = { senderId: 'dsh-user' }
const AT = '2026-12-15T00:00:00.000Z'

interface Invocation { commandId: string; agent: { id: string }; rawInput: string }
interface StepEvent { agent: unknown; messages: readonly unknown[]; turn?: number; step?: number }
type PreStepHandler = (event: StepEvent, next: () => Promise<unknown>) => Promise<unknown>
type RequestHandler = (event: { agent: unknown }, next: () => Promise<unknown>) => Promise<unknown>
type StreamHandler = (options: { provider: string; sessionId?: string; messages: readonly unknown[]; purpose?: string }, next: () => unknown) => unknown

/** A live Agent double: a Session that records appended events and an inbox recorder for follow-up notices. */
function liveAgent(preset: string | undefined, id: string) {
  const appended: { type: string; data: unknown; opts: unknown }[] = []
  const followed: unknown[] = []
  const agent = {
    id,
    session: {
      header: preset === undefined ? {} : { agentPreset: preset },
      append: (type: string, data: never, opts: unknown) => { appended.push({ type, data, opts }) },
    },
    followup: (message: unknown) => { followed.push(message) },
  }
  return { agent, appended, followed }
}

/** Mounts the Source the way its plug-in entry does and captures the command, pre-step and request listeners it registered. */
function mount(config: DshConfig | undefined, result: 'stored' | 'duplicate' | 'filtered' = 'stored') {
  const received: Trigger[] = []
  const health: Record<string, { state: string; detail: string }> = {}
  const live = new Map<string, ReturnType<typeof liveAgent>>()
  const standard = liveAgent('standard', 'session-1')
  live.set('session-1', standard)
  let command: DshCommandDefinition | undefined
  let preStep: PreStepHandler | undefined
  let request: RequestHandler | undefined
  let stream: StreamHandler | undefined
  const context = {
    deployment: {}, commands: {}, ready: Promise.resolve(), configured: () => true,
    config: () => config,
    receive: async (trigger: Trigger) => { received.push(trigger); return result },
    atomic: <T>(work: () => T): T => work(),
    state: { get: () => undefined, set: () => {}, keys: () => [] },
    threads: { get: () => undefined, subscribed: () => [], describe: () => {}, patch: () => {} },
    tickets: { get: () => undefined, open: () => [], bindThread: () => {}, threadClosed: () => {} },
    triggers: { get: () => undefined, latest: () => undefined },
    notify: () => {},
    report: (entry: string, value: { state: string; detail: string }) => { health[entry] = value },
  }
  const ctx = {
    orchestrator: {
      machine: { stateDir: '/tmp/dsh-superagent-test' },
      sources: { register: () => () => {} },
      context: () => context,
    },
    agents: { get: (id: string) => live.get(id)?.agent },
    commands: { register: (definition: DshCommandDefinition) => { command = definition; return () => {} } },
    get: (name: string) => name === 'agentDefaultModel'
      ? { currentSelection: () => ({ provider: 'deepseek', model: 'chat' }) } : undefined,
    on: (event: string, handler: unknown) => {
      if (event === 'agent/pre-step') preStep = handler as PreStepHandler
      else if (event === 'agent/request') request = handler as RequestHandler
      else if (event === 'llm/stream') stream = handler as StreamHandler
      return () => {}
    },
    effect: (effect: () => unknown) => effect(),
  }
  apply(ctx as never)
  const invoke = (rawInput: string, sessionId = 'session-1', commandId = 'cmd-1') =>
    command!.handler({ commandId, agent: { id: sessionId }, rawInput })
  return {
    invoke, command, received, health, live,
    appended: standard.appended,
    preStep: () => preStep!, request: () => request!, stream: () => stream!,
  }
}

const userMessage = (id: string, text: string, extra: readonly unknown[] = []) =>
  ({ id, role: 'user', content: [{ type: 'text', text }, ...extra], source: { kind: 'user' } })

const noticeMessage = (id: string, text: string) =>
  ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'dsh-superagent', form: 'notice', summary: 'Superagent 回复' } })

/** A mode Session double whose preset the pre-step / request listeners read. */
const sessionAgent = (preset: string | undefined, id = 'session-m') => liveAgent(preset, id)

const nextEnter = async () => ({ kind: 'enter', messages: [] })

/** The synthetic mode notice a pre-step decision carries for the local stream to print as the assistant reply. */
const lastNoticeText = (decision: unknown): string => {
  const messages = (decision as { messages?: { source?: { kind?: string; form?: string }; content?: { text?: string }[] }[] }).messages ?? []
  const notice = messages.findLast(message => message.source?.kind === 'dsh-superagent' && message.source.form === 'notice')
  return String(notice?.content?.map(part => part.text ?? '').join('\n') ?? '')
}

/** DSH's message shape a Session history uses for a Superagent reply. */
interface NoticeMessage { id?: string; role: string; content: { type: string; text?: string }[]; source?: { kind: string; form: string } }
const notice = (text: string): NoticeMessage => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'dsh-superagent', form: 'notice' } })

it('maps a /superagent invocation to a direct Trigger naming its Session and sender', () => {
  const trigger = dshTrigger('session-1', 'cmd-1', 'fix the bug', CONFIG, AT)
  expect(trigger).toEqual({
    id: 'dsh:cmd-1',
    source: 'dsh',
    threads: [{ source: 'dsh', id: 'session-1' }],
    actor: { source: 'dsh', id: 'dsh-user' },
    human: true,
    addressed: 'direct',
    at: AT,
    text: 'fix the bug',
    channel: { source: 'dsh', thread: 'dsh:session-1', address: { session: 'session-1' } },
    meta: { session: 'session-1', commandId: 'cmd-1', direct: true },
  })
})

it('registers /superagent with an input hint and reports ready health', () => {
  const { command, health } = mount(CONFIG)
  expect(command).toMatchObject({ name: 'superagent', input: { hint: expect.any(String) } })
  expect(health.dsh).toMatchObject({ state: 'ready' })
})

it('stores the trimmed task as one Trigger per invocation id', async () => {
  const { invoke, received } = mount(CONFIG)
  const answer = await invoke('  file the report  ')
  expect(answer).toMatchObject({ kind: 'success', text: expect.stringContaining('Superagent') })
  expect(received).toHaveLength(1)
  expect(received[0]).toMatchObject({ id: 'dsh:cmd-1', source: 'dsh', threads: [{ source: 'dsh', id: 'session-1' }],
    actor: { source: 'dsh', id: 'dsh-user' }, addressed: 'direct', text: 'file the report' })
})

it('refuses an empty task without storing anything', async () => {
  const { invoke, received } = mount(CONFIG)
  expect(await invoke('   ')).toMatchObject({ kind: 'error', text: expect.stringContaining('/superagent') })
  expect(received).toEqual([])
})

it('refuses to store when the Source is disabled or the command service is missing', async () => {
  const disabled = mount(undefined)
  expect(await disabled.invoke('do it')).toMatchObject({ kind: 'error', text: expect.stringContaining('停用') })
  expect(disabled.received).toEqual([])
  expect(disabled.health.dsh).toMatchObject({ state: 'paused' })
})

it('reports duplicate and filtered results without pretending a ticket was created', async () => {
  const duplicate = mount(CONFIG, 'duplicate')
  expect(await duplicate.invoke('do it')).toMatchObject({ kind: 'success', text: expect.stringContaining('已经提交过') })
  const filtered = mount(CONFIG, 'filtered')
  expect(await filtered.invoke('do it')).toMatchObject({ kind: 'success', text: expect.stringContaining('过滤') })
})

it('appends a visible reply card to an ordinary Session without waking it', async () => {
  const { appended, live } = mount(CONFIG)
  const message: OutboundMessage = { id: 'msg-1', channel: { source: 'dsh', thread: 'dsh:session-1', address: { session: 'session-1' } },
    text: 'the report is ready', kind: 'reply' }
  expect(await dshKind.channel!.send({} as never, message)).toBe('sent')
  expect(appended).toEqual([
    { type: 'command/run', data: { commandId: 'dsh-reply:msg-1', name: 'Superagent 回复', source: { kind: 'user' } }, opts: undefined },
    { type: 'command/done', data: { commandId: 'dsh-reply:msg-1', kind: 'success', text: 'the report is ready\n' }, opts: undefined },
  ])
  expect(live.get('session-1')!.followed).toEqual([])
})

it('wakes a Superagent mode Session with a hidden notice instead of appending a card', async () => {
  const { appended, live } = mount(CONFIG)
  live.set('session-m', sessionAgent(DSH_MODE_PRESET, 'session-m'))
  const message: OutboundMessage = { id: 'msg-9', channel: { source: 'dsh', thread: 'dsh:session-m', address: { session: 'session-m' } },
    text: 'the report is ready', kind: 'reply' }
  expect(await dshKind.channel!.send({} as never, message)).toBe('sent')
  expect(appended).toEqual([])
  const followed = live.get('session-m')!.followed as { id: string; role: string; content: unknown; source: unknown }[]
  expect(followed).toHaveLength(1)
  expect(followed[0]).toMatchObject({
    id: 'dsh-superagent:reply:msg-9', role: 'user',
    content: [{ type: 'text', text: 'the report is ready' }],
    source: { kind: 'dsh-superagent', form: 'notice', summary: 'Superagent 回复' },
  })
  expect(live.get('session-m')!.appended).toEqual([])
})

it('returns gone when the target Session is no longer live or the address has no Session', async () => {
  mount(CONFIG)
  const gone = await dshKind.channel!.send({} as never, { id: 'msg-2', channel: { source: 'dsh', thread: 'dsh:dead', address: { session: 'dead-session' } },
    text: 'done', kind: 'reply' })
  expect(gone).toBe('gone')
  const missing = await dshKind.channel!.send({} as never, { id: 'msg-3', channel: { source: 'dsh', thread: 'dsh:', address: {} },
    text: 'done', kind: 'reply' })
  expect(missing).toBe('gone')
})

it('leaves Sessions outside Superagent mode to their own model', async () => {
  const { preStep, received } = mount(CONFIG)
  const { agent, appended } = sessionAgent('standard')
  const message = userMessage('m-1', 'fix it')
  const decision = await preStep()({ agent, messages: [message] }, nextEnter)
  expect(decision).toEqual({ kind: 'enter', messages: [] })
  expect(received).toEqual([])
  expect(appended).toEqual([])
})

it('enters an ordinary step for the operator message and stores the Trigger without writing surface events itself', async () => {
  const { preStep, received, health } = mount(CONFIG)
  const { agent, appended } = sessionAgent(DSH_MODE_PRESET)
  const message = userMessage('m-1', '  fix the bug  ')
  const decision = await preStep()({ agent, messages: [message] }, nextEnter)
  expect(decision).toEqual({ kind: 'enter', messages: [] })
  expect(received).toHaveLength(1)
  expect(received[0]).toMatchObject({ id: 'dsh:m-1', source: 'dsh', threads: [{ source: 'dsh', id: 'session-m' }],
    actor: { source: 'dsh', id: 'dsh-user' }, addressed: 'direct', text: 'fix the bug' })
  // DSH commits the first system head and the user message in lifecycle order; a hand-written append here is the v4 corruption.
  expect(appended).toEqual([])
  expect(health.dsh).toMatchObject({ state: 'ready' })
})

it('enters an ordinary step for a mixed batch with unrelated context messages instead of hand-writing them to the surface', async () => {
  const { preStep, received } = mount(CONFIG)
  const { agent, appended } = sessionAgent(DSH_MODE_PRESET)
  const message = userMessage('m-9', 'do the task')
  const approval = { id: 'a-1', role: 'user', content: [{ type: 'text', text: 'The approval policy changed from "ask" to "never".' }],
    source: { kind: 'user-approval' } }
  let entered = false
  const decision = await preStep()({ agent, messages: [approval, message] }, async () => {
    entered = true
    return { kind: 'enter', messages: [] }
  })
  expect(decision).toEqual({ kind: 'enter', messages: [] })
  expect(entered).toBe(true)
  expect(received).toHaveLength(1)
  expect(received[0]).toMatchObject({ id: 'dsh:m-9', text: 'do the task' })
  expect(appended).toEqual([])
})

it('answers a duplicate, disabled Source or empty message as a mode assistant reply', async () => {
  const duplicate = mount(CONFIG, 'duplicate')
  const { agent: dupAgent, appended: dupAppended } = sessionAgent(DSH_MODE_PRESET)
  const dup = await duplicate.preStep()({ agent: dupAgent, messages: [userMessage('m-2', 'do it')] }, nextEnter)
  expect(dup).toMatchObject({ kind: 'enter' })
  expect(lastNoticeText(dup)).toContain('已经提交过')
  expect(dupAppended).toEqual([])

  const disabled = mount(undefined)
  const { agent: disAgent, appended: disAppended } = sessionAgent(DSH_MODE_PRESET)
  const dis = await disabled.preStep()({ agent: disAgent, messages: [userMessage('m-3', 'do it')] }, nextEnter)
  expect(dis).toMatchObject({ kind: 'enter' })
  expect(disabled.received).toEqual([])
  expect(disabled.health.dsh).toMatchObject({ state: 'paused' })
  expect(lastNoticeText(dis)).toContain('停用')
  expect(disAppended).toEqual([])

  const blank = mount(CONFIG)
  const { agent: blankAgent, appended: blankAppended } = sessionAgent(DSH_MODE_PRESET)
  const empty = await blank.preStep()({ agent: blankAgent, messages: [userMessage('m-4', '   ')] }, nextEnter)
  expect(empty).toMatchObject({ kind: 'enter' })
  expect(blank.received).toEqual([])
  expect(lastNoticeText(empty)).toContain('任务描述')
  expect(blankAppended).toEqual([])
})

it('enters a reply turn for a hidden Superagent notice without storing another Trigger', async () => {
  const { preStep, received } = mount(CONFIG)
  const { agent, appended } = sessionAgent(DSH_MODE_PRESET)
  const decision = await preStep()({ agent, messages: [noticeMessage('k-1', 'the report is ready')] }, nextEnter)
  expect(decision).toEqual({ kind: 'enter', messages: [] })
  expect(received).toEqual([])
  expect(appended).toEqual([])
})

it('mentions non-text blocks in the stored task instead of silently dropping them', async () => {
  const { preStep, received } = mount(CONFIG)
  const { agent } = sessionAgent(DSH_MODE_PRESET)
  const message = userMessage('m-5', 'look at this', [{ type: 'image', attachment: {} }])
  await preStep()({ agent, messages: [message] }, nextEnter)
  expect(received[0]!.text).toContain('look at this')
  expect(received[0]!.text).toContain('1 个非文本块')
})

it('heals a legacy placeholder reply provider to the default model and leaves real requests alone', async () => {
  const { request } = mount(CONFIG)
  const seed = { provider: 'deepseek', model: 'chat', messages: [] }
  const real = await request()({ agent: sessionAgent(DSH_MODE_PRESET).agent }, async () => seed)
  expect(real).toEqual(seed)
  const legacySeed = { provider: DSH_MODE_PROVIDER, model: DSH_MODE_REPLY_MODEL, messages: [] }
  const legacy = await request()({ agent: sessionAgent(DSH_MODE_PRESET).agent }, async () => legacySeed)
  expect(legacy).toEqual({ ...legacySeed, provider: 'deepseek', model: 'chat' })
  const standard = await request()({ agent: sessionAgent('standard').agent }, async () => legacySeed)
  expect(standard).toEqual(legacySeed)
})

it('streams the last hidden notice as one text block only for a Superagent mode Session', async () => {
  const { stream, live } = mount(CONFIG)
  live.set('session-m', sessionAgent(DSH_MODE_PRESET, 'session-m'))
  const messages = [notice('first reply'), userMessage('u-1', 'hi'), notice('the report is ready')]
  const options = { provider: 'deepseek', sessionId: 'session-m', messages }
  const chunks: unknown[] = []
  for await (const chunk of stream()(options, () => { throw new Error('must not delegate') }) as AsyncIterable<unknown>) chunks.push(chunk)
  expect(chunks).toEqual([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'the report is ready' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'the report is ready' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  // A chat request in the mode Session that carries no notice is answered with an empty local reply, never delegated.
  const plain = { provider: 'deepseek', sessionId: 'session-m', messages: [userMessage('u-4', 'hi')] }
  const plainChunks: unknown[] = []
  for await (const chunk of stream()(plain, () => { throw new Error('must not delegate') }) as AsyncIterable<unknown>) plainChunks.push(chunk)
  expect(plainChunks).toEqual([{ type: 'finish', reason: { kind: 'stop' } }])
  // Auxiliary requests (session title, summaries) keep their declared purpose and still reach the real model.
  const title = { provider: 'deepseek', sessionId: 'session-m', purpose: 'session-title', messages }
  expect(stream()(title, () => 'title-model')).toBe('title-model')
  const delegated = { provider: 'deepseek', messages: [] }
  expect(stream()(delegated, () => 'other-provider')).toBe('other-provider')
  const standard = { provider: 'deepseek', sessionId: 'session-1', messages }
  expect(stream()(standard, () => 'standard-session')).toBe('standard-session')
  expect(dshReplyText([notice('a'), userMessage('u-2', 'b')] as never)).toBe('a')
  expect(dshReplyText([userMessage('u-3', 'b')] as never)).toBeUndefined()
  const empty: unknown[] = []
  for await (const chunk of dshModeStream('  ') as AsyncIterable<unknown>) empty.push(chunk)
  expect(empty).toEqual([{ type: 'finish', reason: { kind: 'stop' } }])
})
