import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  pstackInvocation,
  pstackSkills,
  PSTACK_ENTRY,
  PSTACK_ENTRY_SKILL,
  PSTACK_SKILL_PREFIX,
} from '../src/app/pstack-skills.ts'
import { packagePath, packageRoot } from '../src/infra/paths.ts'

const PSTACK_ROOT = packagePath('skills', 'pstack')
const UPSTREAM_ROOT = packagePath('upstream', 'pstack')
const LOCK_PATH = join(PSTACK_ROOT, 'UPSTREAM.lock.json')

const TO_POSIX = (path: string): string => path.split(sep).join('/')
const SHA256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

function walk(dir: string, base: string = dir, out: string[] = []): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, base, out)
    else out.push(path)
  }
  return out
}

interface LockEntry {
  readonly upstream: string
  readonly status: 'identical' | 'adapted'
  readonly upstreamSha256: string
  readonly localSha256: string
}

interface LockFile {
  readonly schemaVersion: number
  readonly upstreamRepo: string
  readonly upstreamCommit: string
  readonly upstreamVersion: string
  readonly generatedAt: string
  readonly files: Record<string, LockEntry>
}

function readLock(): LockFile {
  return JSON.parse(readFileSync(LOCK_PATH, 'utf8')) as LockFile
}

describe('bundled pstack skills', () => {
  it('loads every packaged skill folder with parsed frontmatter, a one-line real description and a non-empty body', () => {
    const skills = pstackSkills()
    expect(Object.keys(skills)).toHaveLength(60)
    expect(skills['poteto-mode']).toMatchObject({ name: 'poteto-mode' })
    for (const skill of Object.values(skills)) {
      expect(skill.description).not.toMatch(/[\r\n]/)
      expect(skill.description).not.toMatch(/^[>|][+-]?$/)
      expect(skill.description.length).toBeGreaterThan(0)
      expect(skill.content.length).toBeGreaterThan(0)
      expect(skill.path).toBe(packagePath('skills', 'pstack', skill.name, 'SKILL.md'))
    }
    const makeBotUi = skills['make-bot-ui']
    expect(makeBotUi?.description.startsWith('>-')).toBe(false)
    expect(makeBotUi?.description.length).toBeGreaterThan(20)
    expect(skills['setup-pstack']?.description.length).toBeGreaterThan(20)
  })

  it('parses disable-model-invocation for every skill', () => {
    const skills = pstackSkills()
    const disabled = Object.values(skills).filter(skill => skill.disableModelInvocation)
    expect(disabled).toHaveLength(59)
    expect(skills['setup-pstack']?.disableModelInvocation).toBe(false)
    expect(skills['poteto-mode']?.disableModelInvocation).toBe(true)
  })

  it('registers under a prefix that does not shadow bare team skill names', () => {
    expect(PSTACK_SKILL_PREFIX).toBe('dsh-superagent-pstack-')
    expect(Object.keys(pstackSkills())).toContain('setup-pstack')
  })

  it('exposes only the poteto-mode entry to the model skill catalog while keeping every skill user-invocable', () => {
    expect(PSTACK_ENTRY_SKILL).toBe('poteto-mode')
    expect(PSTACK_ENTRY).toBe('dsh-superagent-pstack-poteto-mode')
    let modelInvocable = 0
    for (const name of Object.keys(pstackSkills())) {
      const invocation = pstackInvocation(name)
      expect(invocation.userInvocable).toBe(true)
      expect(invocation.modelInvocable).toBe(name === PSTACK_ENTRY_SKILL)
      if (invocation.modelInvocable) modelInvocable++
    }
    expect(modelInvocable).toBe(1)
  })
})

describe('pstack upstream lock and adaptation', () => {
  it('records the upstream repo, commit, version, date and every packaged file hash', () => {
    const lock = readLock()
    expect(lock.schemaVersion).toBe(1)
    expect(lock.upstreamRepo).toBe('cursor/plugins')
    expect(lock.upstreamCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(lock.upstreamVersion).toBe('0.15.51')
    expect(lock.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    const plugin = JSON.parse(readFileSync(packagePath('upstream', 'pstack', 'plugin.json'), 'utf8')) as { version?: string }
    expect(lock.upstreamVersion).toBe(plugin.version)

    const expectedFiles = [
      ...walk(PSTACK_ROOT).filter(path => path !== LOCK_PATH).map(path => TO_POSIX(relative(packageRoot(), path))),
      ...walk(UPSTREAM_ROOT).map(path => TO_POSIX(relative(packageRoot(), path))),
    ].sort()
    expect(Object.keys(lock.files).sort()).toEqual(expectedFiles)

    const violations: string[] = []
    for (const [path, entry] of Object.entries(lock.files)) {
      const file = join(packageRoot(), path)
      if (!existsSync(file)) {
        violations.push(`missing file: ${path}`)
        continue
      }
      const actual = SHA256(file)
      if (actual !== entry.localSha256) violations.push(`hash mismatch: ${path}`)
      if (entry.status === 'identical' && entry.upstreamSha256 !== entry.localSha256) {
        violations.push(`identical entry has differing hashes: ${path}`)
      }
      if (entry.status === 'adapted' && entry.upstreamSha256 === entry.localSha256) {
        violations.push(`adapted entry has identical hashes: ${path}`)
      }
      if (!/^[0-9a-f]{64}$/.test(entry.localSha256) || !/^[0-9a-f]{64}$/.test(entry.upstreamSha256)) {
        violations.push(`invalid hash format: ${path}`)
      }
      if (typeof entry.upstream !== 'string' || entry.upstream.length === 0) {
        violations.push(`missing upstream path: ${path}`)
      }
    }
    expect(violations).toEqual([])
  })

  it('contains zero banned Cursor runtime tokens anywhere under skills/pstack', () => {
    const banned = ['~/.cursor', 'cursor-team-kit', '/loop', 'subagent_type', 'poteto-agent']
    const violations: string[] = []
    for (const file of walk(PSTACK_ROOT)) {
      const label = TO_POSIX(relative(packageRoot(), file))
      for (const token of banned) {
        if (label.includes(token)) violations.push(`${label}: banned token in path: ${token}`)
      }
      const text = readFileSync(file, 'utf8')
      for (const token of banned) {
        if (text.includes(token)) violations.push(`${label}: banned token: ${token}`)
      }
    }
    expect(violations).toEqual([])
  })

  it('has no dangling relative markdown links under skills/pstack', () => {
    const violations: string[] = []
    let links = 0
    for (const file of walk(PSTACK_ROOT).filter(path => path.endsWith('.md'))) {
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const raw = match[1] ?? ''
        if (/^(https?:|mailto:|#)/i.test(raw)) continue
        const target = raw.split('#')[0] ?? ''
        if (!target) continue
        links++
        if (!existsSync(resolve(dirname(file), target))) {
          violations.push(`${TO_POSIX(relative(packageRoot(), file))} -> ${target}`)
        }
      }
    }
    expect(links).toBeGreaterThan(0)
    expect(violations).toEqual([])
  })

  it('vendors the upstream non-skill files under upstream/pstack and packages them', () => {
    const required = [
      'README.md',
      'LICENSE',
      'plugin.json',
      '.cursor-plugin/plugin.json',
      'agents/comment-sicko.md',
      'agents/poteto-agent.md',
      'docs/harness/claude-code.md',
      'automations/benny/README.md',
      'assets/logo.png',
    ]
    for (const path of required) {
      expect(existsSync(join(UPSTREAM_ROOT, path)), path).toBe(true)
    }
    expect(walk(UPSTREAM_ROOT).length).toBe(38)
    const manifest = JSON.parse(readFileSync(packagePath('package.json'), 'utf8')) as { files?: string[] }
    expect(manifest.files).toContain('upstream')
  })
})
