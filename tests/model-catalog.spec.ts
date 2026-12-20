/** Reading the model catalog across DSH 0.2/0.3, and a worker transcript from DSH 0.3 `events()`. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { readModelCatalog } from '../src/app/model-catalog.ts'
import { transcript, type ResourceHost } from '../src/app/resources.ts'
import { workerSessionId } from '../src/executor/dsh.ts'

const catalog = (provider: string) => ({ default: { provider, model: 'm1' }, routableProviders: [provider], groups: [{ id: provider, name: provider, models: [{ id: 'm1', name: 'One' }] }], failures: [] })

it('reads the model catalog from the DSH 0.3 modelController service first', async () => {
  const catalogController = { catalog: vi.fn(async () => catalog('new')) }
  const legacy = vi.fn(async () => catalog('old'))
  const ctx = { get: (name: string) => ({ modelController: catalogController })[name], sessionController: { modelCatalog: legacy } } as unknown as Context
  expect(await readModelCatalog(ctx)).toEqual(catalog('new'))
  expect(catalogController.catalog).toHaveBeenCalledTimes(1)
  expect(legacy).not.toHaveBeenCalled()
})

it('falls back to sessionController.modelCatalog on DSH 0.2', async () => {
  const legacy = vi.fn(async () => catalog('old'))
  const ctx = { get: () => undefined, sessionController: { modelCatalog: legacy } } as unknown as Context
  expect(await readModelCatalog(ctx)).toEqual(catalog('old'))
  expect(legacy).toHaveBeenCalledTimes(1)
})

it('builds the catalog from the LLM registry when the host exposes no ready-made catalog', async () => {
  const ctx = {
    get: (name: string) => ({ agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'chat' }) } })[name],
    llm: {
      listProviders: vi.fn(() => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'broken', name: 'Broken' }]),
      listModels: vi.fn(async (provider: string) => { if (provider === 'broken') throw new Error('no key'); return [{ provider: 'deepseek', id: 'chat', name: 'Chat', description: 'Fast' }] }),
      resolveModelInfo: vi.fn(async (provider: string, model: string) => ({ provider, id: model, name: 'Chat',
        reasoning: { efforts: [{ id: 'low', name: 'Low', description: 'Quick' }], defaultEffort: 'low' } })),
    },
    sessionController: {},
  } as unknown as Context
  const built = await readModelCatalog(ctx)
  expect(built.default).toEqual({ provider: 'deepseek', model: 'chat' })
  expect(built.routableProviders).toEqual(['deepseek'])
  expect(built.groups).toEqual([{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat', description: 'Fast',
    reasoning: { efforts: [{ id: 'low', name: 'Low', description: 'Quick' }], defaultEffort: 'low' } }] }])
  expect(built.failures).toEqual([{ id: 'broken', name: 'Broken', message: 'no key' }])
})

it('reports the provider failure instead of hiding it when the registry cannot list its models', async () => {
  const ctx = {
    get: (name: string) => ({ agentDefaultModel: { currentSelection: () => ({ provider: 'a', model: 'x' }) } })[name],
    llm: {
      listProviders: () => [{ id: 'a', name: 'A' }, { id: 'bad', name: 'Bad' }],
      listModels: async (provider: string) => { if (provider === 'bad') throw new Error('no key'); return [{ provider: 'a', id: 'x', name: 'X' }] },
      resolveModelInfo: async (provider: string, model: string) => ({ provider, id: model, name: 'X' }),
    },
    sessionController: {},
  } as unknown as Context
  const built = await readModelCatalog(ctx)
  expect(built.groups.map(group => group.id)).toEqual(['a'])
  expect(built.failures).toEqual([{ id: 'bad', name: 'Bad', message: 'no key' }])
})

it('says plainly when no model catalog source is available', async () => {
  const ctx = { get: () => undefined, sessionController: {} } as unknown as Context
  await expect(readModelCatalog(ctx)).rejects.toThrow('DSH model catalog is unavailable')
})

it('reads a DSH 0.3 worker transcript through events(), dropping non-event and streaming records', async () => {
  const sessionId = workerSessionId('t-1') as SessionId
  const event = { seq: 1, at: new Date(0), type: 'user/message', payload: { text: 'hi' } }
  const events = vi.fn(async () => ({ records: [
    { type: 'event', event },
    { type: 'assistant-chunk', chunk: { text: 'streamed' } },
    { type: 'event' },
  ] }))
  const host = { context: { sessionController: { events } } } as unknown as ResourceHost
  const stop = new AbortController()

  expect(await transcript(host, 't-1', stop.signal)).toEqual([event])
  expect(events).toHaveBeenCalledWith({ address: { kind: 'session', sessionId }, maxMessages: Number.MAX_SAFE_INTEGER }, stop.signal)
})

it('keeps reading a DSH 0.2 worker transcript through inspect()', async () => {
  const event = { seq: 1, at: new Date(0), type: 'user/message', payload: { text: 'hi' } }
  const inspect = vi.fn(async () => ({ events: [event] }))
  const host = { context: { sessionController: { inspect } } } as unknown as ResourceHost
  expect(await transcript(host, 't-1')).toEqual([event])
  expect(inspect).toHaveBeenCalledWith(workerSessionId('t-1'))
})
