/**
 * Reads the host's model catalog across DSH versions. DSH 0.3 moved it from
 * `sessionController.modelCatalog()` to the `modelController` service's `catalog()`, and the service
 * may be absent from a minimal composition; the live LLM registry is the final fallback.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'

interface ModelControllerLike { catalog?: () => Promise<ModelCatalog> }
interface SessionControllerLike { modelCatalog?: () => Promise<ModelCatalog> }
interface DefaultModelLike { currentSelection?: () => ModelCatalog['default'] }

const service = <T>(ctx: Context, name: string): T | undefined =>
  (ctx as unknown as { get(serviceName: string): unknown }).get(name) as T | undefined

/** Build the catalog from the LLM registry when the host exposes no ready-made catalog. */
async function registryCatalog(ctx: Context): Promise<ModelCatalog> {
  const selection = service<DefaultModelLike>(ctx, 'agentDefaultModel')?.currentSelection?.()
  if (!selection) throw new Error('DSH model catalog is unavailable: no modelController, sessionController.modelCatalog or agentDefaultModel service')
  const groups: { id: string; name: string; models: unknown[] }[] = []
  const failures: { id: string; name: string; message: string }[] = []
  for (const provider of ctx.llm.listProviders()) {
    try {
      const models = await ctx.llm.listModels(provider.id)
      const entries = []
      for (const model of models) {
        const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
        const reasoning = resolved.reasoning === undefined ? undefined : {
          efforts: resolved.reasoning.efforts.map(effort => ({ id: effort.id, name: effort.name,
            ...(effort.description === undefined ? {} : { description: effort.description }) })),
          ...(resolved.reasoning.defaultEffort === undefined ? {} : { defaultEffort: resolved.reasoning.defaultEffort }),
        }
        entries.push({ id: model.id, name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(reasoning === undefined ? {} : { reasoning }) })
      }
      groups.push({ id: provider.id, name: provider.name, models: entries })
    } catch (error) {
      failures.push({ id: provider.id, name: provider.name, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { default: selection, routableProviders: groups.map(group => group.id), groups, failures } as ModelCatalog
}

/** The host's model catalog, newest DSH surface first. */
export async function readModelCatalog(ctx: Context): Promise<ModelCatalog> {
  const controller = service<ModelControllerLike>(ctx, 'modelController')
  if (typeof controller?.catalog === 'function') return controller.catalog()
  const sessions = ctx.sessionController as unknown as SessionControllerLike
  if (typeof sessions?.modelCatalog === 'function') return sessions.modelCatalog()
  return registryCatalog(ctx)
}
