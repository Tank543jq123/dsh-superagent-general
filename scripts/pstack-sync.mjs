#!/usr/bin/env node
/**
 * pstack upstream drift checker (Node ESM, no dependencies).
 *
 * Lock file: `skills/pstack/UPSTREAM.lock.json`
 *   `files` maps every packaged file path (package-relative) to:
 *     - `upstream`: path relative to the upstream pstack root (`skills/<name>/...`
 *       for skills, the same relative path for vendored non-skill files);
 *     - `status`: `identical` or `adapted`;
 *     - `upstreamSha256` / `localSha256`: SHA-256 of the upstream source and the
 *       packaged bytes.
 *   An `adapted` entry is the only allowed local difference, and only while the
 *   current upstream hash equals `upstreamSha256` and the packaged hash equals
 *   `localSha256`. Anything else is an unexpected difference.
 *
 * Commands:
 *   node scripts/pstack-sync.mjs verify
 *     Checks every locked file exists and matches its locked hash, and that no
 *     unlocked/missing/extra files exist under `skills/pstack` or `upstream/pstack`.
 *   node scripts/pstack-sync.mjs diff --source <path-to-upstream-pstack-root>
 *     Compares upstream `skills/<name>/...` and non-skill files against the
 *     packaged tree without writing anything. Exits 1 when there is an
 *     unexpected difference, a missing file, or an extra file.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LOCK_PATH = join(ROOT, 'skills', 'pstack', 'UPSTREAM.lock.json')
const PACKAGED_ROOTS = ['skills/pstack', 'upstream/pstack']

const toPosix = path => path.split(sep).join('/')
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex')

function walk(dir, base = dir, out = []) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, base, out)
    else out.push(toPosix(relative(base, path)))
  }
  return out
}

function readLock() {
  if (!existsSync(LOCK_PATH)) throw new Error(`Lock file missing: ${toPosix(relative(ROOT, LOCK_PATH))}`)
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'))
  if (lock === null || typeof lock !== 'object' || lock.files === null || typeof lock.files !== 'object') {
    throw new Error('Lock file has no files map')
  }
  return lock
}

function packagedFiles() {
  const files = []
  for (const root of PACKAGED_ROOTS) {
    for (const path of walk(join(ROOT, root))) {
      const packagePath = `${root}/${path}`
      if (packagePath === 'skills/pstack/UPSTREAM.lock.json') continue
      files.push(packagePath)
    }
  }
  return files.sort()
}

function verify() {
  const lock = readLock()
  const locked = Object.keys(lock.files).sort()
  const missing = []
  const mismatched = []
  for (const path of locked) {
    const file = join(ROOT, path)
    if (!existsSync(file)) {
      missing.push(path)
      continue
    }
    const actual = sha256(file)
    const expected = lock.files[path]?.localSha256
    if (actual !== expected) mismatched.push(`${path}: expected ${expected}, got ${actual}`)
  }
  const onDisk = packagedFiles()
  const lockedSet = new Set(locked)
  const unlocked = onDisk.filter(path => !lockedSet.has(path))
  const wrongRoot = locked.filter(path => !PACKAGED_ROOTS.some(root => path.startsWith(`${root}/`)))
  const ok = missing.length === 0 && mismatched.length === 0 && unlocked.length === 0 && wrongRoot.length === 0
  console.log(`pstack lock verify: ${ok ? 'OK' : 'FAILED'}`)
  console.log(`  locked: ${locked.length}`)
  console.log(`  missing: ${missing.length}`)
  console.log(`  hash-mismatch: ${mismatched.length}`)
  console.log(`  unlocked/extra: ${unlocked.length}`)
  if (missing.length) console.log(`missing:\n${missing.map(path => `  ${path}`).join('\n')}`)
  if (mismatched.length) console.log(`hash-mismatch:\n${mismatched.map(line => `  ${line}`).join('\n')}`)
  if (unlocked.length) console.log(`unlocked/extra:\n${unlocked.map(path => `  ${path}`).join('\n')}`)
  if (wrongRoot.length) console.log(`outside packaged roots:\n${wrongRoot.map(path => `  ${path}`).join('\n')}`)
  return ok
}

function parseSource(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--source') return args[i + 1]
    if (args[i].startsWith('--source=')) return args[i].slice('--source='.length)
  }
  return undefined
}

function diff(args) {
  const sourceArg = parseSource(args)
  if (!sourceArg) throw new Error('diff requires --source <path-to-upstream-pstack-root>')
  const source = resolve(sourceArg)
  if (!existsSync(source) || !statSync(source).isDirectory()) throw new Error(`Upstream source is not a directory: ${source}`)
  const lock = readLock()
  const entries = Object.entries(lock.files).sort(([a], [b]) => a.localeCompare(b))
  const mappedUpstream = new Set(entries.map(([, entry]) => entry.upstream))
  const identical = []
  const adapted = []
  const unexpected = []
  const missing = []

  for (const [packagePath, entry] of entries) {
    const localFile = join(ROOT, packagePath)
    const upstreamFile = join(source, entry.upstream)
    const localMissing = !existsSync(localFile)
    const upstreamMissing = !existsSync(upstreamFile)
    if (localMissing || upstreamMissing) {
      missing.push(`${packagePath}${localMissing ? ' (packaged file missing)' : ''}${upstreamMissing ? ` (upstream ${entry.upstream} missing)` : ''}`)
      continue
    }
    const localSha = sha256(localFile)
    const upstreamSha = sha256(upstreamFile)
    if (localSha === upstreamSha) {
      identical.push(packagePath)
      continue
    }
    if (entry.status === 'adapted' && entry.upstreamSha256 === upstreamSha && entry.localSha256 === localSha) {
      adapted.push(packagePath)
      continue
    }
    const reasons = []
    if (entry.upstreamSha256 !== upstreamSha) reasons.push('upstream changed since lock')
    if (entry.localSha256 !== localSha) reasons.push('packaged file changed since lock')
    if (entry.status !== 'adapted') reasons.push('locked as identical')
    unexpected.push(`${packagePath} <- ${entry.upstream} (${reasons.join('; ') || 'unexpected difference'})`)
  }

  const upstreamFiles = walk(source).sort()
  const extraUpstream = upstreamFiles.filter(path => !mappedUpstream.has(path))
  const lockedPaths = new Set(entries.map(([packagePath]) => packagePath))
  const extraLocal = packagedFiles().filter(path => !lockedPaths.has(path))

  const ok = unexpected.length === 0 && missing.length === 0 && extraUpstream.length === 0 && extraLocal.length === 0
  console.log(`pstack diff against ${source}: ${ok ? 'OK' : 'DIFFERENCES'}`)
  console.log(`  identical: ${identical.length}`)
  console.log(`  adapted: ${adapted.length}`)
  console.log(`  unexpected-diff: ${unexpected.length}`)
  console.log(`  missing: ${missing.length}`)
  console.log(`  extra: ${extraUpstream.length + extraLocal.length}`)
  if (adapted.length) console.log(`adapted:\n${adapted.map(path => `  ${path}`).join('\n')}`)
  if (unexpected.length) console.log(`unexpected-diff:\n${unexpected.map(line => `  ${line}`).join('\n')}`)
  if (missing.length) console.log(`missing:\n${missing.map(line => `  ${line}`).join('\n')}`)
  const extras = [...extraUpstream.map(path => `upstream: ${path}`), ...extraLocal.map(path => `packaged: ${path}`)]
  if (extras.length) console.log(`extra:\n${extras.map(line => `  ${line}`).join('\n')}`)
  return ok
}

const [command, ...args] = process.argv.slice(2)
try {
  if (command === 'verify') process.exit(verify() ? 0 : 1)
  if (command === 'diff') process.exit(diff(args) ? 0 : 1)
  console.error('Usage: node scripts/pstack-sync.mjs verify | diff --source <path-to-upstream-pstack-root>')
  process.exit(1)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
