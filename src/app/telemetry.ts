/**
 * Persistent trace of the tool calls that show whether rigorous-mode practice is used: pstack loads, pstack playbook
 * reads, and subagent use. Reviews, delegation and red-team work happen inside arbitrary tool calls, so these traces are
 * proxies, not proof: rates are computed over observed ticket Sessions and their definitions say so.
 */
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import { PSTACK_ENTRY } from './pstack-skills.ts'

/** Which Session of a ticket produced a trace: the Router (no ticket), a Worker, or a Worker's subagent. */
export type TelemetryRole = 'router' | 'worker' | 'subagent'
/** Kinds of calls kept in the trace: a `skill` call, a `subagent` call, or a `read` of a pstack skill file. */
export type TelemetryKind = 'skill' | 'subagent' | 'read'

/** One completed tracked tool call. `at` is when the call started; `durationMs` is how long it took to produce its result. */
export interface TelemetryRecord {
  at: string
  ticketId?: string
  sessionId: string
  role: TelemetryRole
  kind: TelemetryKind
  /** The invoked skill's name for `skill`; the tool name (`subagent` / `read`) otherwise. */
  name: string
  /** The `read` path, for `read` calls only. */
  path?: string
  turn: number
  durationMs: number
  /** `true` when the tool result was not an error. */
  ok: boolean
}

/** Summary of the stored trace and of rework among the observed tickets. */
export interface TelemetryMetrics {
  ticketsObserved: number
  pstackLoadRate: number
  playbookHitRate: number
  subagentUseRate: number
  verificationLoadRate: number
  reworkRate: number
  raw: {
    calls: number
    totalCalls: number
    ticketsObserved: number
    ticketsWithPstackLoad: number
    ticketsWithPlaybookRead: number
    ticketsWithSubagent: number
    ticketsWithVerification: number
    ticketsWithRework: number
    bySkill: Record<string, number>
    byKind: Record<TelemetryKind, number>
    byRole: Record<TelemetryRole, number>
    recent: TelemetryRecord[]
  }
}

/** The read-only metrics view: the rates plus the definitions an operator needs to read them honestly. */
export interface TelemetrySummary extends TelemetryMetrics {
  definitions: Record<string, string>
}

/** How `observe` receives a Session event: structurally what `session/event` carries, so tests can pass small fixtures. */
export interface ObservedEvent { type: string; data: unknown }

/** The store services the trace reads and writes. */
export interface TelemetryHost {
  readonly store: Pick<Store, 'get' | 'set' | 'tickets'>
  /** Current time in epoch milliseconds; injectable for deterministic tests. */
  readonly now?: () => number
}

interface PendingCall {
  sessionId: string
  ticketId?: string
  role: TelemetryRole
  kind: TelemetryKind
  name: string
  path?: string
  at: string
  startedAt: number
  turn: number
}

/** Skill whose load marks a ticket as using the rigorous playbook; other pstack skills are read as files. */
const VERIFICATION_SKILL = 'dsh-superagent-verification'
const PENDING_PREFIX = '\u0000'
/** A read of a poteto-mode playbook, after normalizing Windows separators. */
const PLAYBOOK_READ = /poteto-mode\/playbooks\//
/** Tool names whose calls are traced; `read` is traced only for pstack files. */
function tracked(toolName: unknown, rawArguments: unknown): Pick<PendingCall, 'kind' | 'name' | 'path'> | undefined {
  const args = parseArguments(rawArguments)
  if (toolName === 'skill') {
    const name = args.name
    return typeof name === 'string' && name.length > 0 ? { kind: 'skill', name } : undefined
  }
  if (toolName === 'subagent') return { kind: 'subagent', name: 'subagent' }
  if (toolName === 'read') {
    // The DSH `read` tool names its argument `file_path`; `path` is accepted for older/custom callers.
    const path = args.file_path ?? args.path
    return typeof path === 'string' && path.replaceAll('\\', '/').includes('skills/pstack')
      ? { kind: 'read', name: 'read', path } : undefined
  }
  return undefined
}
function parseArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
    } catch { return {} }
  }
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
}

/**
 * Observes `tool/call` and `tool/result` events for decorated Sessions, pairs them by `callId` in memory, and appends one
 * persisted record per completed tracked call. Pending calls live in memory only and are dropped when their Session is
 * disposed or the result arrives.
 */
export class Telemetry {
  private readonly pending = new Map<string, PendingCall>()
  private readonly now: () => number
  private readonly limit: number

  constructor(private readonly host: TelemetryHost, options: { limit?: number } = {}) {
    this.now = host.now ?? Date.now
    this.limit = options.limit ?? 2000
  }

  /** Feed a Session event for `sessionId`, attributed to `meta`'s role and optional ticket. */
  observe(sessionId: string, meta: { role: TelemetryRole; ticketId?: string }, event: ObservedEvent): void {
    if (event.type === 'tool/call') {
      const data = event.data as { turn?: unknown; callId?: unknown; name?: unknown; arguments?: unknown }
      if (typeof data.callId !== 'string') return
      const call = tracked(data.name, data.arguments)
      if (!call) return
      const startedAt = this.now()
      this.pending.set(sessionId + PENDING_PREFIX + data.callId, {
        sessionId, ...(meta.ticketId === undefined ? {} : { ticketId: meta.ticketId }), role: meta.role,
        ...call, at: new Date(startedAt).toISOString(), startedAt, turn: typeof data.turn === 'number' ? data.turn : 0,
      })
      return
    }
    if (event.type !== 'tool/result') return
    const data = event.data as { message?: { toolCallId?: unknown; isError?: unknown } }
    const callId = data.message?.toolCallId
    if (typeof callId !== 'string') return
    const pendingKey = sessionId + PENDING_PREFIX + callId
    const pending = this.pending.get(pendingKey)
    if (!pending) return
    this.pending.delete(pendingKey)
    const record: TelemetryRecord = {
      at: pending.at, sessionId: pending.sessionId, role: pending.role, kind: pending.kind, name: pending.name,
      ...(pending.ticketId === undefined ? {} : { ticketId: pending.ticketId }),
      ...(pending.path === undefined ? {} : { path: pending.path }),
      turn: pending.turn,
      durationMs: Math.max(0, this.now() - pending.startedAt),
      ok: data.message?.isError !== true,
    }
    this.append(record)
  }

  /** Drop calls of `sessionId` still waiting for a result, so a disposed Session keeps no pending entries. */
  clearSession(sessionId: string): void {
    for (const [key, pending] of [...this.pending]) {
      if (pending.sessionId === sessionId) this.pending.delete(key)
    }
  }

  /** Drop every pending call; call when the Sessions owner disposes. */
  clear(): void { this.pending.clear() }

  /** Rates over the stored trace plus raw counts, the newest records, and the definitions of every rate. */
  summary(): TelemetrySummary {
    const metrics = this.metrics()
    return {
      ...metrics,
      definitions: {
        scope: 'All rates are over ticket Sessions observed in the persisted trace (distinct ticketId values); Router calls without a ticket are counted in raw only.',
        ticketsObserved: 'Distinct ticketId values among stored telemetry records.',
        pstackLoadRate: `Observed tickets with a skill tool call named ${PSTACK_ENTRY} / ticketsObserved.`,
        playbookHitRate: 'Observed tickets that loaded poteto-mode and then read a playbook (a read whose normalized path matches poteto-mode/playbooks/) / tickets with a poteto-mode load.',
        subagentUseRate: 'Observed tickets with any subagent tool call / ticketsObserved. This is a delegation/red-team proxy: the trace cannot distinguish red-team review intent from other subagent use.',
        verificationLoadRate: `Observed tickets with a skill tool call named ${VERIFICATION_SKILL} / ticketsObserved.`,
        reworkRate: 'Observed tickets whose Ticket inputs include kind resumed or reopen, or whose assignments.length > 1 / ticketsObserved.',
        zeroDenominator: 'A rate whose denominator is 0 is reported as 0; raw counts state the denominator.',
        storage: `Stored calls keep the newest ${this.limit} records; totalCalls counts every tracked completed call ever persisted.`,
        ok: 'ok is true when the matching tool result was not marked as an error.',
        recent: 'raw.recent lists at most the 50 newest stored records, newest first.',
      },
    }
  }

  /** Compute the summary from the persisted trace and the current Ticket records. */
  metrics(): TelemetryMetrics {
    const calls = this.host.store.get(KV.telemetry.calls) ?? []
    const totalCalls = this.host.store.get(KV.telemetry.total) ?? calls.length
    const ticketIds = new Set<string>()
    const loaded = new Set<string>()
    const playbookHits = new Set<string>()
    const subagentTickets = new Set<string>()
    const verification = new Set<string>()
    const loadedAt = new Map<string, number>()
    const bySkill: Record<string, number> = {}
    const byKind: Record<TelemetryKind, number> = { skill: 0, subagent: 0, read: 0 }
    const byRole: Record<TelemetryRole, number> = { router: 0, worker: 0, subagent: 0 }
    calls.forEach((record, index) => {
      byKind[record.kind] += 1
      byRole[record.role] += 1
      if (record.kind === 'skill') bySkill[record.name] = (bySkill[record.name] ?? 0) + 1
      if (record.ticketId === undefined) return
      ticketIds.add(record.ticketId)
      if (record.kind === 'skill' && record.name === PSTACK_ENTRY) {
        loaded.add(record.ticketId)
        if (!loadedAt.has(record.ticketId)) loadedAt.set(record.ticketId, index)
      }
      if (record.kind === 'skill' && record.name === VERIFICATION_SKILL) verification.add(record.ticketId)
      if (record.kind === 'subagent') subagentTickets.add(record.ticketId)
      if (record.kind === 'read') {
        const loadedIndex = loadedAt.get(record.ticketId)
        if (loadedIndex !== undefined && index > loadedIndex && PLAYBOOK_READ.test((record.path ?? '').replaceAll('\\', '/'))) {
          playbookHits.add(record.ticketId)
        }
      }
    })
    const tickets = new Map(this.host.store.tickets.list().map(ticket => [ticket.id, ticket]))
    let rework = 0
    for (const ticketId of ticketIds) {
      const ticket = tickets.get(ticketId)
      if (!ticket) continue
      const reopened = ticket.inputs.some(input => input.kind === 'resumed' || input.kind === 'reopen')
      if (reopened || ticket.assignments.length > 1) rework += 1
    }
    const rate = (count: number, total: number) => total > 0 ? count / total : 0
    const observed = ticketIds.size
    return {
      ticketsObserved: observed,
      pstackLoadRate: rate(loaded.size, observed),
      playbookHitRate: rate(playbookHits.size, loaded.size),
      subagentUseRate: rate(subagentTickets.size, observed),
      verificationLoadRate: rate(verification.size, observed),
      reworkRate: rate(rework, observed),
      raw: {
        calls: calls.length, totalCalls, ticketsObserved: observed,
        ticketsWithPstackLoad: loaded.size, ticketsWithPlaybookRead: playbookHits.size,
        ticketsWithSubagent: subagentTickets.size, ticketsWithVerification: verification.size,
        ticketsWithRework: rework,
        bySkill, byKind, byRole,
        recent: calls.slice(-50).reverse(),
      },
    }
  }

  private append(record: TelemetryRecord): void {
    const calls = this.host.store.get(KV.telemetry.calls) ?? []
    calls.push(record)
    if (calls.length > this.limit) calls.splice(0, calls.length - this.limit)
    this.host.store.set(KV.telemetry.calls, calls)
    this.host.store.set(KV.telemetry.total, (this.host.store.get(KV.telemetry.total) ?? 0) + 1)
  }
}
