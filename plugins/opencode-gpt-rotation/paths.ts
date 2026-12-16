/**
 * Per-platform location of the private rotation directory.
 *
 * The log writer and the usage observer share this directory, so both find
 * their files in one place. Every read is isolated: an unusable environment
 * value or a missing home directory yields `''`, which callers already treat
 * as "reporting disabled".
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

const DIRECTORY_NAME = 'OpenCodeRotation'

/** Read one path-ish value, rejecting empty strings and NUL bytes. */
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

function below(
  path: string,
  ...segments: readonly string[]
): string | undefined {
  try {
    return join(path, ...segments)
  } catch {
    return undefined
  }
}

function homePath(...segments: readonly string[]): string | undefined {
  const home = safeValue(() => homedir())
  if (home === undefined) return undefined
  return below(home, ...segments)
}

/**
 * Environment override when it is usable, the home-relative fallback
 * otherwise. `undefined` when neither exists.
 */
function rootPath(
  variable: string,
  ...fallback: readonly string[]
): string | undefined {
  const override = safeValue(() => process.env[variable])
  if (override !== undefined) return override
  return homePath(...fallback)
}

function directory(base: string | undefined): string {
  if (base === undefined) return ''
  return below(base, DIRECTORY_NAME) ?? ''
}

/**
 * Absolute directory for logs and usage state, or `''` when no safe location
 * exists. macOS keeps its historical `~/Library/Logs` path.
 */
export function dataDirectory(platform?: string): string {
  try {
    const selected =
      typeof platform === 'string' ? platform : process.platform
    if (selected === 'darwin') {
      return directory(homePath('Library', 'Logs'))
    }
    if (selected === 'win32') {
      return directory(rootPath('LOCALAPPDATA', 'AppData', 'Local'))
    }
    return directory(rootPath('XDG_STATE_HOME', '.local', 'state'))
  } catch {
    return ''
  }
}
