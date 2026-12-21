import { REDACTED_VALUE, isSensitiveParameterName, redactUrlQuery } from '@apiscope/core'

const secretLookingNamePattern =
  /pass(word|wd|phrase)?|secret|token|api[-_]?key|auth|credential|private[-_]?key|session|cookie|otp|ssn|card[-_]?number|cvv|iban/i
const secretLookingValuePattern = /\beyJ[\w-]{8}|\bbearer\s+\S|-----BEGIN [A-Z ]*PRIVATE KEY/i
const wordPattern = /[\w.\-[\]]+/g
const assignmentAfterWord = /^\\?["']?\s*[:=>]/
const fieldNameBeforeWord = /name=\\?["']?$/i
const maxVisitedValues = 10_000

function isSecretName(name: string): boolean {
  return secretLookingNamePattern.test(name) || isSensitiveParameterName(name)
}

function decodePercentEscapes(text: string): string {
  return text.replace(/%[0-9a-f]{2}/gi, (escape) => String.fromCharCode(Number.parseInt(escape.slice(1), 16)))
}

function isInNamePosition(text: string, start: number, end: number): boolean {
  return assignmentAfterWord.test(text.slice(end, end + 8)) || fieldNameBeforeWord.test(text.slice(Math.max(0, start - 8), start))
}

function textContainsSecret(rawText: string, words: 'any-word' | 'field-names-only'): boolean {
  const text = decodePercentEscapes(rawText)
  if (secretLookingNamePattern.test(text) || secretLookingValuePattern.test(text)) return true
  for (const match of text.matchAll(wordPattern)) {
    const word = match[0]
    if (!isSecretName(word)) continue
    if (words === 'any-word' || isInNamePosition(text, match.index, match.index + word.length)) return true
  }
  return false
}

function parseJson(text: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(text) }
  } catch {
    return null
  }
}

function structuredValueContainsSecret(root: object): boolean {
  const pending: unknown[] = [root]
  let visited = 0
  while (pending.length > 0) {
    if (visited >= maxVisitedValues) return true
    const current = pending.pop()
    visited += 1
    if (typeof current === 'string') {
      const embedded = parseJson(current)
      if (embedded !== null && typeof embedded.value === 'object') pending.push(embedded.value)
      else if (textContainsSecret(current, 'field-names-only')) return true
    } else if (Array.isArray(current)) {
      for (const nested of current) pending.push(nested)
    } else if (typeof current === 'object' && current !== null) {
      for (const [name, nested] of Object.entries(current)) {
        if (isSecretName(name)) return true
        pending.push(nested)
      }
    }
  }
  return false
}

export function bodyContainsSecret(body: string): boolean {
  let text = body
  let parsed = parseJson(text)
  while (parsed !== null && typeof parsed.value === 'string' && parsed.value !== text) {
    text = parsed.value
    parsed = parseJson(text)
  }
  if (parsed !== null && typeof parsed.value === 'object' && parsed.value !== null) return structuredValueContainsSecret(parsed.value)
  return textContainsSecret(text, 'any-word')
}

function redactSecretValue(rawValue: string): string {
  return secretLookingValuePattern.test(decodePercentEscapes(rawValue)) ? REDACTED_VALUE : rawValue
}

export function redactSecretQueryValues(path: string): string {
  const queryIndex = path.indexOf('?')
  const query = queryIndex === -1 ? null : path.slice(queryIndex + 1)
  const secretNames = query === null ? [] : [...new URLSearchParams(query).keys()].filter((name) => secretLookingNamePattern.test(name))
  const redacted = redactUrlQuery(path, secretNames)
  const redactedQueryIndex = redacted.indexOf('?')
  const pathname = redactedQueryIndex === -1 ? redacted : redacted.slice(0, redactedQueryIndex)
  const safePathname = pathname.split('/').map(redactSecretValue).join('/')
  if (redactedQueryIndex === -1) return safePathname
  const safeQuery = redacted
    .slice(redactedQueryIndex + 1)
    .split('&')
    .map((parameter) => {
      const separatorIndex = parameter.indexOf('=')
      return separatorIndex === -1 ? redactSecretValue(parameter) : `${parameter.slice(0, separatorIndex)}=${redactSecretValue(parameter.slice(separatorIndex + 1))}`
    })
    .join('&')
  return `${safePathname}?${safeQuery}`
}
