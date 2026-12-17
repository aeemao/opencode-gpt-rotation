/**
 * Pure preference contract for the plugin control surface.
 *
 * No I/O, clock, environment or network access: every result is deterministic
 * over the supplied value. Parsers are strict by design — they accept only a
 * plain object carrying the exact expected own data keys and reject arrays,
 * foreign prototypes, inherited keys, symbol keys, accessors, extra keys and
 * any coerced value. A rejected value yields `undefined`; an accepted value is
 * a frozen canonical object. Nothing here throws.
 */

export type Language = 'en' | 'ru'

export type Localized<T> = Readonly<Record<Language, T>>

export type Preferences = Readonly<{
  language: Language
  automaticTraversal: boolean
}>

/**
 * A patch names exactly one preference. The other field stays `never` so a
 * patch cannot silently carry a second value, and an omitted field keeps the
 * current preference in `applyPreferencePatch`.
 */
export type PreferencePatch =
  | Readonly<{ language: Language; automaticTraversal?: never }>
  | Readonly<{ language?: never; automaticTraversal: boolean }>

export const DEFAULT_LANGUAGE: Language = 'en'

export const DEFAULT_PREFERENCES: Preferences = Object.freeze({
  language: DEFAULT_LANGUAGE,
  automaticTraversal: true,
})

const PREFERENCE_KEYS = ['language', 'automaticTraversal'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Own string keys only; any own symbol key makes the value non-canonical. */
function ownStringKeys(
  value: Record<string, unknown>,
): string[] | undefined {
  if (Object.getOwnPropertySymbols(value).length > 0) return undefined
  return Object.getOwnPropertyNames(value)
}

function hasExactKeys(
  keys: readonly string[],
  expected: readonly string[],
): boolean {
  if (keys.length !== expected.length) return false
  for (const key of expected) {
    if (!keys.includes(key)) return false
  }
  return true
}

type OwnDataProperty = { ok: true; value: unknown } | { ok: false }

/** Reads an own enumerable data property; accessors are refused. */
function readOwnDataProperty(
  value: Record<string, unknown>,
  key: string,
): OwnDataProperty {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (descriptor === undefined) return { ok: false }
  if (!descriptor.enumerable) return { ok: false }
  if (!('value' in descriptor)) return { ok: false }
  return { ok: true, value: descriptor.value }
}

export function isLanguage(value: unknown): value is Language {
  return value === 'en' || value === 'ru'
}

/** Canonical language for any input: unknown values fall back to English. */
export function languageOrDefault(value: unknown): Language {
  return isLanguage(value) ? value : DEFAULT_LANGUAGE
}

/**
 * Parse a complete preference object. The value must be a plain object with
 * exactly `language` and `automaticTraversal` as own enumerable data keys; the
 * language must be `'en'` or `'ru'` and the toggle a real boolean — no numeric
 * or string coercion.
 */
export function parsePreferences(input: unknown): Preferences | undefined {
  if (!isPlainObject(input)) return undefined
  const keys = ownStringKeys(input)
  if (keys === undefined) return undefined
  if (!hasExactKeys(keys, PREFERENCE_KEYS)) return undefined

  const language = readOwnDataProperty(input, 'language')
  if (!language.ok || !isLanguage(language.value)) return undefined

  const automaticTraversal = readOwnDataProperty(input, 'automaticTraversal')
  if (!automaticTraversal.ok) return undefined
  if (typeof automaticTraversal.value !== 'boolean') return undefined

  if (
    language.value === DEFAULT_PREFERENCES.language &&
    automaticTraversal.value === DEFAULT_PREFERENCES.automaticTraversal
  ) {
    return DEFAULT_PREFERENCES
  }
  return Object.freeze({
    language: language.value,
    automaticTraversal: automaticTraversal.value,
  })
}

/**
 * Parse a single-field patch. Exactly one own enumerable data key is allowed
 * and its value must match the field type; two keys, zero keys, extra keys and
 * coerced values are rejected.
 */
export function parsePreferencePatch(
  input: unknown,
): PreferencePatch | undefined {
  if (!isPlainObject(input)) return undefined
  const keys = ownStringKeys(input)
  if (keys === undefined) return undefined
  if (keys.length !== 1) return undefined

  const key = keys[0]
  if (key === undefined) return undefined
  if (key !== 'language' && key !== 'automaticTraversal') return undefined

  const property = readOwnDataProperty(input, key)
  if (!property.ok) return undefined

  if (key === 'language') {
    if (!isLanguage(property.value)) return undefined
    return Object.freeze({ language: property.value })
  }
  if (typeof property.value !== 'boolean') return undefined
  return Object.freeze({ automaticTraversal: property.value })
}

/**
 * Merge one patch into the current preferences without mutating either
 * argument: the result is always a frozen canonical object, and an unchanged
 * input returns the canonical value itself.
 */
export function applyPreferencePatch(
  current: Preferences,
  patch: PreferencePatch,
): Preferences {
  const base = parsePreferences(current)
  if (base === undefined) throw new TypeError('Invalid preferences')
  const parsed = parsePreferencePatch(patch)
  if (parsed === undefined) throw new TypeError('Invalid preference patch')

  const language = parsed.language ?? base.language
  const automaticTraversal =
    parsed.automaticTraversal ?? base.automaticTraversal

  if (
    language === base.language &&
    automaticTraversal === base.automaticTraversal
  ) {
    return base
  }
  return Object.freeze({ language, automaticTraversal })
}