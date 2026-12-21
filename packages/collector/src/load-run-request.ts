import type { ExpectedStatus, LoadAssertions, LoadModel, LoadScenario, LoadTarget, TargetAssertions } from '@apiscope/load'
import type { LoadRunPolicyInput } from './server'

export interface LoadRunPolicy {
  allowRemoteHosts: string[]
  maxWorkers: number
  maxRps: number
  maxConcurrency: number
  maxDurationMs: number
  maxTargets: number
}

export interface ValidatedLoadRunRequest {
  scenario: LoadScenario
  assertions?: LoadAssertions
}

export class LoadRunRejectedError extends Error {}

const MAX_PHASES = 50
const MAX_HEADERS_PER_TARGET = 50
const MAX_HEADER_VALUE_LENGTH = 8192
const MAX_BODY_LENGTH = 64 * 1024
const MAX_PATH_LENGTH = 2048
const MAX_LABEL_LENGTH = 200
const methodTokenPattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const headerNamePattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const serverOnlyScenarioKeys = new Set(['hooksModule', 'allowRemoteHosts'])
const scenarioKeys = new Set(['name', 'baseUrl', 'targets', 'model', 'warmupMs', 'workers'])
const targetKeys = new Set(['method', 'path', 'headers', 'body', 'weight', 'label', 'expectStatus'])
const statusClasses = new Set(['1xx', '2xx', '3xx', '4xx', '5xx'])
const MAX_EXPECTED_STATUSES = 50
const numericAssertionKeys = new Set(['p50MaxMs', 'p95MaxMs', 'p99MaxMs', 'errorRateMax', 'achievedRpsMin', 'droppedRequestsMax'])
const assertionKeys = new Set([...numericAssertionKeys, 'targets'])
const targetAssertionKeys = new Set(['p50MaxMs', 'p95MaxMs', 'p99MaxMs', 'errorRateMax'])

export function resolveLoadRunPolicy(input: LoadRunPolicyInput | undefined): LoadRunPolicy {
  return {
    allowRemoteHosts: input?.allowRemoteHosts ?? [],
    maxWorkers: input?.maxWorkers ?? 8,
    maxRps: input?.maxRps ?? 10000,
    maxConcurrency: input?.maxConcurrency ?? 1000,
    maxDurationMs: input?.maxDurationMs ?? 10 * 60 * 1000,
    maxTargets: input?.maxTargets ?? 100
  }
}

function reject(path: string, message: string): never {
  throw new LoadRunRejectedError(`${path}: ${message}`)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) reject(path, 'must be an object')
  return value
}

function rejectUnknownKeys(value: Record<string, unknown>, allowedKeys: Set<string>, path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) reject(`${path}.${key}`, 'is not a recognised field')
  }
}

function requireString(value: unknown, path: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0) reject(path, 'must be a non-empty string')
  if (value.length > maxLength) reject(path, `must be at most ${maxLength} characters`)
  return value
}

function requirePositiveNumber(value: unknown, path: string, maximum: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) reject(path, 'must be a positive number')
  if (value > maximum) reject(path, `must be at most ${maximum}`)
  return value
}

function requirePositiveInteger(value: unknown, path: string, maximum: number): number {
  const parsed = requirePositiveNumber(value, path, maximum)
  if (!Number.isInteger(parsed)) reject(path, 'must be an integer')
  return parsed
}

export function validateTargetBaseUrl(value: unknown, policy: LoadRunPolicy, path = 'scenario.baseUrl'): string {
  const baseUrl = requireString(value, path, MAX_PATH_LENGTH)
  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch {
    reject(path, 'must be an absolute URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') reject(path, 'must use http or https')
  if (parsed.username !== '' || parsed.password !== '') reject(path, 'must not contain credentials')
  const localHostnames = new Set(['localhost', '127.0.0.1', '[::1]'])
  if (!localHostnames.has(parsed.hostname) && !policy.allowRemoteHosts.includes(parsed.hostname)) {
    reject(
      path,
      `host "${parsed.hostname}" is not localhost; allow it in apiscope.config.ts under collector.load.allowRemoteHosts`
    )
  }
  return baseUrl
}

function validateHeaders(value: unknown, path: string): Record<string, string> {
  const headers = requireObject(value, path)
  const entries = Object.entries(headers)
  if (entries.length > MAX_HEADERS_PER_TARGET) reject(path, `must have at most ${MAX_HEADERS_PER_TARGET} entries`)
  const validated: Record<string, string> = {}
  for (const [name, headerValue] of entries) {
    if (!headerNamePattern.test(name)) reject(`${path}.${name}`, 'is not a valid header name')
    if (typeof headerValue !== 'string') reject(`${path}.${name}`, 'must be a string')
    if (headerValue.length > MAX_HEADER_VALUE_LENGTH) reject(`${path}.${name}`, `must be at most ${MAX_HEADER_VALUE_LENGTH} characters`)
    if (/[\r\n\0]/.test(headerValue)) reject(`${path}.${name}`, 'must not contain control characters')
    validated[name] = headerValue
  }
  return validated
}

function validateExpectedStatuses(value: unknown, path: string): ExpectedStatus[] {
  if (!Array.isArray(value) || value.length === 0) reject(path, 'must be a non-empty array')
  if (value.length > MAX_EXPECTED_STATUSES) reject(path, `must have at most ${MAX_EXPECTED_STATUSES} entries`)
  return value.map((entry: unknown, index: number) => {
    if (typeof entry === 'number' && Number.isInteger(entry) && entry >= 100 && entry <= 599) return entry
    if (typeof entry === 'string' && statusClasses.has(entry)) return entry as ExpectedStatus
    return reject(`${path}[${index}]`, 'must be a status code between 100 and 599 or one of 1xx, 2xx, 3xx, 4xx, 5xx')
  })
}

function validateTarget(value: unknown, path: string): LoadTarget {
  const target = requireObject(value, path)
  rejectUnknownKeys(target, targetKeys, path)
  const method = requireString(target.method, `${path}.method`, 64)
  if (!methodTokenPattern.test(method)) reject(`${path}.method`, 'must be an HTTP method token')
  const targetPath = requireString(target.path, `${path}.path`, MAX_PATH_LENGTH)
  if (!targetPath.startsWith('/') || targetPath.startsWith('//')) reject(`${path}.path`, 'must start with a single "/"')
  const validated: LoadTarget = { method, path: targetPath }
  if (target.headers !== undefined) validated.headers = validateHeaders(target.headers, `${path}.headers`)
  if (target.body !== undefined) {
    if (typeof target.body !== 'string') reject(`${path}.body`, 'must be a string')
    if (target.body.length > MAX_BODY_LENGTH) reject(`${path}.body`, `must be at most ${MAX_BODY_LENGTH} characters`)
    validated.body = target.body
  }
  if (target.weight !== undefined) validated.weight = requirePositiveNumber(target.weight, `${path}.weight`, 1_000_000)
  if (target.label !== undefined) validated.label = requireString(target.label, `${path}.label`, MAX_LABEL_LENGTH)
  if (target.expectStatus !== undefined) validated.expectStatus = validateExpectedStatuses(target.expectStatus, `${path}.expectStatus`)
  return validated
}

function validateModel(value: unknown, policy: LoadRunPolicy): { model: LoadModel; durationMs: number } {
  const model = requireObject(value, 'scenario.model')
  if (model.kind === 'open') {
    rejectUnknownKeys(model, new Set(['kind', 'phases']), 'scenario.model')
    if (!Array.isArray(model.phases) || model.phases.length === 0) reject('scenario.model.phases', 'must be a non-empty array')
    if (model.phases.length > MAX_PHASES) reject('scenario.model.phases', `must have at most ${MAX_PHASES} phases`)
    let durationMs = 0
    const phases = model.phases.map((phaseValue: unknown, index: number) => {
      const phasePath = `scenario.model.phases[${index}]`
      const phase = requireObject(phaseValue, phasePath)
      rejectUnknownKeys(phase, new Set(['durationMs', 'rps']), phasePath)
      const phaseDurationMs = requirePositiveNumber(phase.durationMs, `${phasePath}.durationMs`, policy.maxDurationMs)
      const rps = requirePositiveNumber(phase.rps, `${phasePath}.rps`, policy.maxRps)
      if (rps < 1 && (rps * phaseDurationMs) / 1000 < 1) {
        reject(`${phasePath}.rps`, `must be at least ${Math.min(1, 1000 / phaseDurationMs)} to send one request in ${phaseDurationMs} ms`)
      }
      durationMs += phaseDurationMs
      return { durationMs: phaseDurationMs, rps }
    })
    return { model: { kind: 'open', phases }, durationMs }
  }
  if (model.kind === 'closed') {
    rejectUnknownKeys(model, new Set(['kind', 'concurrency', 'durationMs']), 'scenario.model')
    const concurrency = requirePositiveInteger(model.concurrency, 'scenario.model.concurrency', policy.maxConcurrency)
    const durationMs = requirePositiveNumber(model.durationMs, 'scenario.model.durationMs', policy.maxDurationMs)
    return { model: { kind: 'closed', concurrency, durationMs }, durationMs }
  }
  return reject('scenario.model.kind', 'must be "open" or "closed"')
}

function validateLimits(source: Record<string, unknown>, keys: Set<string>, path: string): Record<string, number> {
  const limits: Record<string, number> = {}
  for (const key of keys) {
    const limit = source[key]
    if (limit === undefined) continue
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) reject(`${path}.${key}`, 'must be a non-negative number')
    limits[key] = limit
  }
  return limits
}

function validateAssertions(value: unknown, maxTargets: number): LoadAssertions {
  const assertions = requireObject(value, 'assertions')
  rejectUnknownKeys(assertions, assertionKeys, 'assertions')
  const validated: LoadAssertions = validateLimits(assertions, numericAssertionKeys, 'assertions')
  if (assertions.targets !== undefined) {
    const targets = requireObject(assertions.targets, 'assertions.targets')
    const entries = Object.entries(targets)
    if (entries.length > maxTargets) reject('assertions.targets', `must have at most ${maxTargets} entries`)
    const validatedTargets: Record<string, TargetAssertions> = {}
    for (const [label, targetValue] of entries) {
      const targetPath = `assertions.targets[${JSON.stringify(label)}]`
      if (label.length === 0 || label.length > MAX_LABEL_LENGTH) reject(targetPath, `label must be 1-${MAX_LABEL_LENGTH} characters`)
      const targetAssertions = requireObject(targetValue, targetPath)
      rejectUnknownKeys(targetAssertions, targetAssertionKeys, targetPath)
      validatedTargets[label] = validateLimits(targetAssertions, targetAssertionKeys, targetPath)
    }
    validated.targets = validatedTargets
  }
  return validated
}

export function validateLoadRunRequest(input: unknown, policy: LoadRunPolicy): ValidatedLoadRunRequest {
  const request = requireObject(input, 'request')
  rejectUnknownKeys(request, new Set(['scenario', 'assertions']), 'request')
  const scenario = requireObject(request.scenario, 'scenario')
  for (const key of serverOnlyScenarioKeys) {
    if (key in scenario) {
      reject(`scenario.${key}`, 'can only be set in apiscope.config.ts, never through the HTTP API or MCP')
    }
  }
  rejectUnknownKeys(scenario, scenarioKeys, 'scenario')
  const name = requireString(scenario.name, 'scenario.name', MAX_LABEL_LENGTH)
  const baseUrl = validateTargetBaseUrl(scenario.baseUrl, policy)
  if (!Array.isArray(scenario.targets) || scenario.targets.length === 0) reject('scenario.targets', 'must be a non-empty array')
  if (scenario.targets.length > policy.maxTargets) reject('scenario.targets', `must have at most ${policy.maxTargets} entries`)
  const targets = scenario.targets.map((target: unknown, index: number) => validateTarget(target, `scenario.targets[${index}]`))
  const { model, durationMs } = validateModel(scenario.model, policy)
  let warmupMs = 0
  if (scenario.warmupMs !== undefined) {
    if (typeof scenario.warmupMs !== 'number' || !Number.isFinite(scenario.warmupMs) || scenario.warmupMs < 0) {
      reject('scenario.warmupMs', 'must be a non-negative number')
    }
    warmupMs = scenario.warmupMs
  }
  if (durationMs + warmupMs > policy.maxDurationMs) {
    reject('scenario.model', `total duration must be at most ${policy.maxDurationMs} ms`)
  }
  const validatedScenario: LoadScenario = { name, baseUrl, targets, model, allowRemoteHosts: policy.allowRemoteHosts }
  if (scenario.warmupMs !== undefined) validatedScenario.warmupMs = warmupMs
  if (scenario.workers !== undefined) validatedScenario.workers = requirePositiveInteger(scenario.workers, 'scenario.workers', policy.maxWorkers)
  return request.assertions === undefined || request.assertions === null
    ? { scenario: validatedScenario }
    : { scenario: validatedScenario, assertions: validateAssertions(request.assertions, policy.maxTargets) }
}
