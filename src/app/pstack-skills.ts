/** Loads the bundled pstack method skills (poteto's agent workflow, imported whole from `pstack`) from `skills/pstack/`. */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { packagePath } from '../infra/paths.ts'

/** One packaged pstack skill: the folder `skills/pstack/<name>/` and its `SKILL.md` body. */
export interface PstackSkill { readonly name: string; readonly description: string; readonly content: string; readonly path: string }

/** `pstack` skills register under this prefix so they never shadow a team or profile skill of the same bare name. */
export const PSTACK_SKILL_PREFIX = 'dsh-superagent-pstack-'

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/
function frontmatter(text: string, path: string): { block: string; body: string } {
  const match = FRONTMATTER.exec(text)
  if (!match) throw new Error(`Invalid packaged pstack skill: ${path}`)
  return { block: match[1]!, body: match[2]! }
}
/**
 * Reads one plain single-line YAML value from the frontmatter block. Only `name` and `description` are read: pstack's other
 * fields (`disable-model-invocation`, `icon`, `color`, ...) are Cursor slash-command presentation that a runtime skill does not use.
 */
function field(block: string, key: string, path: string): string {
  const value = new RegExp(`^${key}:[ \\t]*(.+)$`, 'm').exec(block)?.[1]?.trim()
  if (!value) throw new Error(`Invalid packaged pstack skill (${key}): ${path}`)
  return value
}
let cached: Readonly<Record<string, PstackSkill>> | undefined
/** Reads every folder under `skills/pstack/` once per process; a folder whose name differs from its frontmatter `name` is a packaging error. */
export function pstackSkills(): Readonly<Record<string, PstackSkill>> {
  if (cached) return cached
  const root = packagePath('skills', 'pstack')
  const skills: Record<string, PstackSkill> = {}
  for (const folder of readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
    const path = join(root, folder, 'SKILL.md')
    const text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n')
    const { block, body } = frontmatter(text, path)
    const name = field(block, 'name', path)
    if (name !== folder) throw new Error(`Packaged pstack skill folder does not match its name: ${path}`)
    skills[name] = { name, description: field(block, 'description', path), content: body.trim(), path }
  }
  cached = skills
  return cached
}
