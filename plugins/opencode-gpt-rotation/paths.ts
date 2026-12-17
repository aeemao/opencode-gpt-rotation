/**
 * Per-platform location of the private rotation directory and the capability
 * check that guards real private-storage I/O.
 *
 * The log writer and the usage observer share this directory, so both find
 * their files in one place. Every value is validated as an absolute, NUL-free
 * root; relative values are rejected instead of being resolved against cwd.
 * Windows never persists private state unless the opt-in
 * `OPENAI_OAUTH_WIN32_STORAGE` flag is set.
 */
import { constants as fsConstants } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { win32PrivateStorageEnabled } from './flags.ts'

const DIRECTORY_NAME = 'OpenCodeRotation'
const DIRECTORY_MODE = 0o700
const FILE_MODE = 0o600
const POSIX_PLATFORMS: ReadonlySet<string> = new Set([
  'aix',
  'android',
  'darwin',
  'freebsd',
  'haiku',
  'linux',
  'netbsd',
  'openbsd',
  'sunos',
])

/** Read one non-empty, NUL-free string value. */
function safeValue(read: () => string | undefined): string | undefined {
  try {
    const value = read()
    if (typeof value !== 'string') return undefined
    if (value.length === 0 || value.includes('\0')) return undefined
    return value
  } catch {
    return undefined
  }
}

function safeEnv(name: string): string | undefined {
  return safeValue(() => process.env[name])
}

function safeHome(): string | undefined {
  return safeValue(() => homedir())
}

function availableUid(): boolean {
  try {
    if (typeof process.geteuid === 'function') {
      const uid = process.geteuid()
      if (typeof uid === 'number' && Number.isInteger(uid) && uid >= 0) {
        return true
      }
    }
    if (typeof process.getuid === 'function') {
      const uid = process.getuid()
      if (typeof uid === 'number' && Number.isInteger(uid) && uid >= 0) {
        return true
      }
    }
  } catch {
    return false
  }
  return false
}

function positiveConstant(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * Private persistence needs a POSIX platform, an available uid and the
 * protection primitives used by the descriptor checks (no-follow, non-block,
 * directory descriptor flags and owner-only modes). On win32 it is supported
 * only when the opt-in `OPENAI_OAUTH_WIN32_STORAGE` flag is set, and stays
 * false for every other non-POSIX platform.
 */
export function privateStorageSupported(
  platform: string = process.platform,
): boolean {
  try {
    if (typeof platform !== 'string') return false
    if (platform === 'win32') return win32PrivateStorageEnabled()
    if (!POSIX_PLATFORMS.has(platform)) {
      return false
    }
    if (!availableUid()) return false
    if (
      !positiveConstant(fsConstants.O_NOFOLLOW) ||
      !positiveConstant(fsConstants.O_NONBLOCK) ||
      !positiveConstant(fsConstants.O_DIRECTORY)
    ) {
      return false
    }
    return DIRECTORY_MODE > 0 && FILE_MODE > 0
  } catch {
    return false
  }
}

function absolutePosixRoot(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  try {
    return posix.isAbsolute(value) ? value : undefined
  } catch {
    return undefined
  }
}

function fullyQualifiedWindowsRoot(
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined
  try {
    if (!win32.isAbsolute(value)) return undefined
    const root = win32.parse(value).root
    if (root.length === 0 || root === '\\' || root === '/') return undefined
    return value
  } catch {
    return undefined
  }
}

function posixDirectory(
  base: string | undefined,
  ...segments: readonly string[]
): string {
  const root = absolutePosixRoot(base)
  if (root === undefined) return ''
  try {
    return posix.join(root, ...segments, DIRECTORY_NAME)
  } catch {
    return ''
  }
}

function windowsDirectory(
  base: string | undefined,
  ...segments: readonly string[]
): string {
  const root = fullyQualifiedWindowsRoot(base)
  if (root === undefined) return ''
  try {
    return win32.join(root, ...segments, DIRECTORY_NAME)
  } catch {
    return ''
  }
}

/**
 * Absolute directory for logs and usage state, or `''` when no safe location
 * exists.
 */
export function dataDirectory(platform?: string): string {
  try {
    const selected =
      typeof platform === 'string' ? platform : process.platform
    if (selected === 'darwin') {
      return posixDirectory(safeHome(), 'Library', 'Logs')
    }
    if (selected === 'win32') {
      const local = safeEnv('LOCALAPPDATA')
      if (fullyQualifiedWindowsRoot(local) !== undefined) {
        return windowsDirectory(local)
      }
      return windowsDirectory(safeHome(), 'AppData', 'Local')
    }
    const stateHome = safeEnv('XDG_STATE_HOME')
    if (absolutePosixRoot(stateHome) !== undefined) {
      return posixDirectory(stateHome)
    }
    return posixDirectory(safeHome(), '.local', 'state')
  } catch {
    return ''
  }
}
