/** Loads the bundled pstack method skills (poteto's agent workflow, imported whole from `pstack`) from `skills/pstack/`. */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { packagePath } from '../infra/paths.ts'

/** One packaged pstack skill: the folder `skills/pstack/<name>/` and its `SKILL.md` body. */
export interface PstackSkill {
  readonly name: string
  readonly description: string
  readonly content: string
  readonly path: string
  readonly disableModelInvocation: boolean
}

/** `pstack` skills register under this prefix so they never shadow a team or profile skill of the same bare name. */
export const PSTACK_SKILL_PREFIX = 'dsh-superagent-pstack-'
/** The one pstack skill exposed in the DSH model skill catalog; all others are read by path. */
export const PSTACK_ENTRY_SKILL = 'poteto-mode'
/** The prefixed catalog name of the pstack entry skill. */
export const PSTACK_ENTRY = `${PSTACK_SKILL_PREFIX}${PSTACK_ENTRY_SKILL}`

/**
 * DSH invocation policy: only the entry skill is model-invocable so the fixed gate can load it through the `skill` tool;
 * every other pstack skill stays user-invocable and is read from the skill's resource base instead of the catalog.
 * This function is authoritative for registration; the upstream frontmatter `disable-model-invocation` flag is parsed
 * only for lock/traceability and must not be treated as a second source of invocation policy.
 */
export function pstackInvocation(name: string): { modelInvocable: boolean; userInvocable: boolean } {
  return { modelInvocable: name === PSTACK_ENTRY_SKILL, userInvocable: true }
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/
function frontmatter(text: string, path: string): { block: string; body: string } {
  const match = FRONTMATTER.exec(text)
  if (!match) throw new Error(`Invalid packaged pstack skill: ${path}`)
  return { block: match[1]!, body: match[2]! }
}

/** Unescapes a YAML double-quoted scalar. Unknown escapes keep the escaped character. */
function unescapeDouble(value: string): string {
  return value.replace(/\\(["\\/nrt])/g, (_match, code: string) => {
    switch (code) {
      case 'n': return '\n'
      case 'r': return '\r'
      case 't': return '\t'
      default: return code
    }
  })
}

/**
 * Reads one YAML scalar starting after `key:`. Supports plain single-line values, single- and double-quoted values, and
 * folded (`>`, `>-`, `>+`) or literal (`|`, `|-`, `|+`) block scalars with indentation. Multi-line quoted scalars are
 * folded with spaces, matching YAML's flow-scalar behavior.
 */
function scalar(lines: string[], start: number, rest: string, path: string, key: string): { value: string; next: number } {
  const trimmed = rest.trim()
  if (trimmed === '|' || trimmed === '|-' || trimmed === '|+' || trimmed === '>' || trimmed === '>-' || trimmed === '>+') {
    const collected: string[] = []
    let i = start
    while (i < lines.length) {
      const line = lines[i]!
      if (line.trim() === '') {
        collected.push('')
        i++
        continue
      }
      if (!/^[ \t]/.test(line)) break
      collected.push(line)
      i++
    }
    const indents = collected.filter(line => line.trim() !== '').map(line => /^[ \t]*/.exec(line)![0]!.length)
    const indent = indents.length > 0 ? Math.min(...indents) : 0
    const stripped = collected.map(line => line.slice(indent))
    let value: string
    if (trimmed.startsWith('|')) {
      value = stripped.join('\n')
    } else {
      const parts: string[] = []
      let previousBlank = true
      for (const line of stripped) {
        if (line === '') {
          parts.push('\n')
          previousBlank = true
          continue
        }
        if (!previousBlank) parts.push(' ')
        parts.push(line)
        previousBlank = false
      }
      value = parts.join('')
    }
    value = value.replace(/\n+$/, '').trim()
    if (value === '') throw new Error(`Invalid packaged pstack skill (${key}): ${path}`)
    return { value, next: i }
  }
  if (trimmed.startsWith("'") || trimmed.startsWith('"')) {
    const quote = trimmed[0]!
    let text = trimmed.slice(1)
    let i = start
    const closing = (input: string): number => {
      for (let index = 0; index < input.length; index++) {
        const char = input[index]!
        if (quote === '"' && char === '\\') {
          index++
          continue
        }
        if (char === quote) {
          if (quote === "'" && input[index + 1] === "'") {
            index++
            continue
          }
          return index
        }
      }
      return -1
    }
    let close = closing(text)
    while (close === -1 && i < lines.length) {
      text += `\n${lines[i]!.trim()}`
      i++
      close = closing(text)
    }
    if (close === -1) throw new Error(`Invalid packaged pstack skill (${key}): ${path}`)
    const rawValue = text.slice(0, close)
    const value = quote === "'"
      ? rawValue.replace(/''/g, "'").replace(/\n\s*/g, ' ').trim()
      : unescapeDouble(rawValue).replace(/\n\s*/g, ' ').trim()
    if (value === '') throw new Error(`Invalid packaged pstack skill (${key}): ${path}`)
    return { value, next: i }
  }
  const value = trimmed.trim()
  if (value === '') throw new Error(`Invalid packaged pstack skill (${key}): ${path}`)
  return { value, next: start }
}

/** Parses the top-level YAML keys of one frontmatter block, including folded and literal scalar values. */
function parseFrontmatter(block: string, path: string): Record<string, string> {
  const lines = block.split('\n')
  const fields: Record<string, string> = {}
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (line.trim() === '' || line.trimStart().startsWith('#')) {
      i++
      continue
    }
    const match = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line)
    if (!match) {
      // Indented lines belong to the previous scalar; top-level lines that are not `key: value` are ignored.
      i++
      continue
    }
    const key = match[1]!
    const parsed = scalar(lines, i + 1, match[2]!, path, key)
    fields[key] = parsed.value
    i = parsed.next
  }
  return fields
}

/** Reads a required frontmatter field, normalized to a single line by collapsing whitespace. */
function field(fields: Record<string, string>, key: string, path: string): string {
  const value = fields[key]
  if (!value) throw new Error(`Invalid packaged pstack skill (${key}): ${path}`)
  return value.replace(/\s+/g, ' ').trim()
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
    const fields = parseFrontmatter(block, path)
    const name = field(fields, 'name', path)
    if (name !== folder) throw new Error(`Packaged pstack skill folder does not match its name: ${path}`)
    const disableModelInvocation = /^(true|yes|on)$/i.test(fields['disable-model-invocation'] ?? '')
    skills[name] = {
      name,
      description: field(fields, 'description', path),
      content: body.trim(),
      path,
      disableModelInvocation,
    }
  }
  cached = skills
  return cached
}
