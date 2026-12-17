/**
 * Persistent memory of credentials whose OpenAI sign-in was revoked.
 *
 * Only credential ids are kept: never an email, a token or any other secret.
 * The state lives in the shared plugin data directory as
 * `{ version: 1, blocked: { [id]: { at, reason: 'auth-revoked' } } }` and every
 * failure is swallowed, so an unusable directory or a corrupt file can neither
 * break the plugin nor block a rotation by accident.
 *
 * Persistence is gated by `privateStorageSupported()`: where private storage is
 * unavailable the module neither reads nor writes anything and only remembers
 * the ids for the current process.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dataDirectory, privateStorageSupported } from './paths.ts'

const FILE_NAME = 'guard.json'
const VERSION = 1
const FILE_MODE = 0o600
const DIRECTORY_MODE = 0o700

type BlockedReason = 'auth-revoked'

type BlockedEntry = Readonly<{ at: number; reason: BlockedReason }>

type State = Readonly<{
  version: 1
  blocked: Record<string, BlockedEntry>
}>

/**
 * In-memory set of blocked credential ids, mapped to the instant they were
 * blocked so a rewrite keeps the original time instead of the write time.
 */
const blocked = new Map<string, number>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A usable credential id: a non-empty string. */
function usableID(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Absolute state file path, or `''` when no safe location exists. */
function statePath(): string {
  try {
    // Without private storage the guard stays in memory for this process only.
    if (!privateStorageSupported()) return ''
    const directory = dataDirectory(process.platform)
    if (directory.length === 0) return ''
    return join(directory, FILE_NAME)
  } catch {
    return ''
  }
}

/**
 * Validate a parsed state file, keeping only well-formed revoked entries.
 * Anything else yields `undefined`, which callers treat as "nothing stored".
 */
function readState(value: unknown): Map<string, number> | undefined {
  if (!isRecord(value)) return undefined
  if (value.version !== VERSION) return undefined
  if (!isRecord(value.blocked)) return undefined
  const parsed = new Map<string, number>()
  for (const [id, entry] of Object.entries(value.blocked)) {
    if (!usableID(id)) continue
    if (!isRecord(entry)) continue
    if (entry.reason !== 'auth-revoked') continue
    const at =
      typeof entry.at === 'number' && Number.isFinite(entry.at)
        ? entry.at
        : Date.now()
    parsed.set(id, at)
  }
  return parsed
}

/** Write the whole in-memory set through a temporary file, silently. */
async function persist(): Promise<void> {
  const file = statePath()
  // No safe directory: the in-memory set still guards this process, only the
  // persistence is skipped.
  if (file.length === 0) return
  try {
    const entries: Record<string, BlockedEntry> = {}
    for (const [id, at] of blocked) {
      entries[id] = { at, reason: 'auth-revoked' }
    }
    const state: State = { version: VERSION, blocked: entries }
    await mkdir(dirname(file), { recursive: true, mode: DIRECTORY_MODE })
    const temp = `${file}.${process.pid}.tmp`
    await writeFile(temp, `${JSON.stringify(state)}\n`, { mode: FILE_MODE })
    await rename(temp, file)
  } catch {
    // Guard state is best-effort: an unwritable path never reaches the plugin.
  }
}

/**
 * Load the persisted ids into the in-memory set and return a snapshot of every
 * blocked id. A missing, unreadable or corrupt file simply leaves the set as it
 * is.
 */
export async function loadBlockedAuth(): Promise<Set<string>> {
  const file = statePath()
  if (file.length > 0) {
    try {
      const restored = readState(JSON.parse(await readFile(file, 'utf8')))
      if (restored !== undefined) {
        for (const [id, at] of restored) blocked.set(id, at)
      }
    } catch {
      // Missing or invalid state keeps the in-memory set unchanged.
    }
  }
  return new Set(blocked.keys())
}

/** Remember `id` as revoked and persist the set. */
export async function blockAuthCredential(id: string): Promise<void> {
  if (!usableID(id)) return
  blocked.set(id, Date.now())
  await persist()
}

/** Forget `id` again, e.g. after the host reported a fresh sign-in. */
export async function unblockAuthCredential(id: string): Promise<void> {
  if (!usableID(id)) return
  blocked.delete(id)
  await persist()
}