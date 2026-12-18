import { expect, it } from 'vitest'
import { KV } from '../src/kv.ts'
import { Telemetry, type ObservedEvent, type TelemetryHost, type TelemetryRecord } from '../src/app/telemetry.ts'

const epoch = Date.parse('2026-12-01T08:00:00Z')
const call = (callId: string, name: string, args: unknown, turn = 1): ObservedEvent => ({ type: 'tool/call', data: { turn, callId, name, arguments: args } })
const result = (callId: string, isError = false): ObservedEvent => ({ type: 'tool/result', data: { message: { toolCallId: callId, isError } } })

/** An in-memory store stand-in for the KV reads/writes and the ticket list the metrics use. */
function fakeStore(tickets: Record<string, unknown>[] = []) {
  const values = new Map<string, unknown>()
  const store = {
    get: <V>(key: string): V | undefined => values.get(key) as V | undefined,
    set: <V>(key: string, value: V) => { values.set(key, structuredClone(value)) },
    tickets: { list: () => tickets, get: (id: string) => tickets.find(ticket => ticket.id === id) },
  }
  return { store, telemetryStore: store as unknown as TelemetryHost['store'], values }
}
function ticket(id: string, inputs: { kind: string }[], assignments: unknown[] = [{}]) {
  return { id, inputs, assignments }
}

it('pairs tool call/result per session and records skill, subagent and pstack read durations', () => {
  let clock = epoch
  const { store, telemetryStore } = fakeStore()
  const telemetry = new Telemetry({ store: telemetryStore, now: () => clock }, { limit: 10 })
  const meta = { role: 'worker' as const, ticketId: 't1' }
  telemetry.observe('w1', meta, call('a0', 'skill', JSON.stringify({ name: 'dsh-superagent-verification' }), 1))
  clock += 7
  telemetry.observe('w1', meta, result('a0'))
  telemetry.observe('w1', meta, call('a1', 'skill', { name: 'dsh-superagent-pstack-poteto-mode' }, 2))
  clock += 150
  telemetry.observe('w1', meta, result('a1'))
  telemetry.observe('w1', meta, call('a2', 'read', { file_path: 'C:\\x\\skills\\pstack\\poteto-mode\\playbooks\\bug-fix.md' }, 2))
  clock += 20
  telemetry.observe('w1', meta, result('a2', true))
  telemetry.observe('w1', meta, call('a3', 'subagent', { prompt: 'x' }, 3))
  clock += 5
  telemetry.observe('w1', meta, result('a3'))
  // Untracked calls, unmatched results and unmatched calls are ignored.
  telemetry.observe('w1', meta, call('a4', 'read', { file_path: 'README.md' }))
  telemetry.observe('w1', meta, result('a4'))
  telemetry.observe('w1', meta, call('a5', 'bash', { command: 'x' }))
  telemetry.observe('w1', meta, result('a5'))
  telemetry.observe('w1', meta, result('missing'))
  const records = store.get(KV.telemetry.calls) as TelemetryRecord[]
  expect(records).toHaveLength(4)
  expect(records[0]).toMatchObject({ at: new Date(epoch).toISOString(), ticketId: 't1', sessionId: 'w1', role: 'worker',
    kind: 'skill', name: 'dsh-superagent-verification', turn: 1, durationMs: 7, ok: true })
  expect(records[1]).toMatchObject({ kind: 'skill', name: 'dsh-superagent-pstack-poteto-mode', turn: 2, durationMs: 150, ok: true })
  expect(records[1]).not.toHaveProperty('path')
  expect(records[2]).toMatchObject({ kind: 'read', name: 'read', path: 'C:\\x\\skills\\pstack\\poteto-mode\\playbooks\\bug-fix.md',
    durationMs: 20, ok: false })
  expect(records[3]).toMatchObject({ kind: 'subagent', name: 'subagent', turn: 3, durationMs: 5, ok: true })
  expect(store.get(KV.telemetry.total)).toBe(4)
})

it('keeps the newest records under the cap, counts every persisted call, and drops pending calls on dispose', () => {
  let clock = epoch
  const { store, telemetryStore } = fakeStore()
  const telemetry = new Telemetry({ store: telemetryStore, now: () => clock }, { limit: 2 })
  for (let index = 0; index < 3; index++) {
    telemetry.observe('w1', { role: 'worker', ticketId: 't1' }, call(`c${index}`, 'skill', { name: `s${index}` }))
    clock += 1
    telemetry.observe('w1', { role: 'worker', ticketId: 't1' }, result(`c${index}`))
  }
  const records = store.get(KV.telemetry.calls) as TelemetryRecord[]
  expect(records.map(record => record.name)).toEqual(['s1', 's2'])
  expect(store.get(KV.telemetry.total)).toBe(3)
  // Pending calls live per session in memory; a result after the pending entry was dropped is ignored.
  telemetry.observe('w1', { role: 'worker', ticketId: 't1' }, call('p1', 'subagent', {}))
  telemetry.observe('w2', { role: 'worker', ticketId: 't2' }, call('p2', 'subagent', {}))
  telemetry.clearSession('w1')
  telemetry.observe('w1', { role: 'worker', ticketId: 't1' }, result('p1'))
  expect(store.get(KV.telemetry.total)).toBe(3)
  telemetry.clear()
  telemetry.observe('w2', { role: 'worker', ticketId: 't2' }, result('p2'))
  expect(store.get(KV.telemetry.calls)).toHaveLength(2)
  expect(store.get(KV.telemetry.total)).toBe(3)
})

it('computes rates over observed ticket sessions, counting rework from reopened inputs or multiple assignments', () => {
  let clock = epoch
  const { telemetryStore } = fakeStore([
    ticket('t1', [{ kind: 'trigger' }]),
    ticket('t2', [{ kind: 'resumed' }]),
    ticket('t3', [{ kind: 'trigger' }], [{}, {}]),
    ticket('t4', [{ kind: 'trigger' }]),
    ticket('t6', [{ kind: 'reopen' }]),
  ])
  const telemetry = new Telemetry({ store: telemetryStore, now: () => clock })
  const observe = (ticketId: string | undefined, sessionId: string, event: ObservedEvent) => {
    telemetry.observe(sessionId, { role: 'worker', ...(ticketId === undefined ? {} : { ticketId }) }, event)
  }
  const tracked = (ticketId: string | undefined, sessionId: string, callId: string, name: string, args: unknown, isError = false) => {
    observe(ticketId, sessionId, call(callId, name, args))
    clock += 1
    observe(ticketId, sessionId, result(callId, isError))
  }
  // t1: load, then read a playbook, then a subagent and verification.
  tracked('t1', 'w1', 'a', 'skill', { name: 'dsh-superagent-pstack-poteto-mode' })
  tracked('t1', 'w1', 'b', 'read', { file_path: '/repo/skills/pstack/poteto-mode/playbooks/bug-fix.md' })
  tracked('t1', 'w1', 'c', 'subagent', {})
  tracked('t1', 'w1', 'd', 'skill', { name: 'dsh-superagent-verification' })
  // t2: a resumed ticket with only a subagent call.
  tracked('t2', 'w2', 'e', 'subagent', {})
  // t3: a playbook read BEFORE the poteto-mode load does not count as a hit; one assignment more than one is rework.
  // `path` still works as a fallback for older/custom callers.
  tracked('t3', 'w3', 'f', 'read', { path: '/repo/skills/pstack/poteto-mode/playbooks/feature.md' })
  tracked('t3', 'w3', 'g', 'skill', { name: 'dsh-superagent-pstack-poteto-mode' })
  tracked('t3', 'w3', 'h', 'skill', { name: 'dsh-superagent-verification' })
  // t4: verification only.
  tracked('t4', 'w4', 'i', 'skill', { name: 'dsh-superagent-verification' })
  // t6: reopened, with a subagent call.
  tracked('t6', 'w6', 'j', 'subagent', {})
  // t-missing: traced but no Ticket record, so it is observed yet cannot be counted as rework.
  tracked('t-missing', 'wm', 'k', 'skill', { name: 'dsh-superagent-pstack-poteto-mode' })
  tracked('t-missing', 'wm', 'l', 'read', { file_path: '/repo/skills/pstack/poteto-mode/playbooks/eval.md' })
  tracked('t-missing', 'wm', 'm', 'subagent', {})
  // A call without a ticket is counted in raw only.
  tracked(undefined, 'router-a', 'n', 'skill', { name: 'dsh-superagent-github' })

  const summary = telemetry.summary()
  expect(summary.ticketsObserved).toBe(6)
  expect(summary.pstackLoadRate).toBeCloseTo(3 / 6)
  expect(summary.playbookHitRate).toBeCloseTo(2 / 3)
  expect(summary.subagentUseRate).toBeCloseTo(4 / 6)
  expect(summary.verificationLoadRate).toBeCloseTo(3 / 6)
  expect(summary.reworkRate).toBeCloseTo(3 / 6)
  expect(summary.raw).toMatchObject({
    calls: 14, totalCalls: 14, ticketsObserved: 6, ticketsWithPstackLoad: 3, ticketsWithPlaybookRead: 2,
    ticketsWithSubagent: 4, ticketsWithVerification: 3, ticketsWithRework: 3,
    byKind: { skill: 7, subagent: 4, read: 3 }, byRole: { router: 0, worker: 14, subagent: 0 },
    bySkill: { 'dsh-superagent-pstack-poteto-mode': 3, 'dsh-superagent-verification': 3, 'dsh-superagent-github': 1 },
  })
  expect(summary.raw.recent).toHaveLength(14)
  // `recent` is newest first: the last tracked call is the router-less skill call outside any ticket.
  expect(summary.raw.recent[0]).toMatchObject({ kind: 'skill', name: 'dsh-superagent-github' })
  expect(summary.definitions).toMatchObject({ ticketsObserved: expect.any(String), subagentUseRate: expect.stringContaining('proxy'),
    playbookHitRate: expect.stringContaining('poteto-mode/playbooks/') })
})
