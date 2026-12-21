export const MAX_RESOURCE_SPANS = 10_000
export const MAX_SCOPE_SPANS = 10_000
export const MAX_SPANS = 50_000
export const MAX_ATTRIBUTES = 500_000
export const MAX_ATTRIBUTES_PER_LIST = 1024
const MAX_JSON_CONTAINERS = 1_500_000
const openingBrace = 0x7b
const openingBracket = 0x5b

export class OtlpValidationError extends Error {
  constructor(path: string, problem: string) {
    super(`${path} ${problem}`)
    this.name = 'OtlpValidationError'
  }
}

export class ExportRequestTally {
  private resourceSpans = 0
  private scopeSpans = 0
  private spans = 0
  private attributes = 0

  countResourceSpans(count: number): void {
    this.resourceSpans += count
    if (this.resourceSpans > MAX_RESOURCE_SPANS) throw new OtlpValidationError('resourceSpans', `must have at most ${MAX_RESOURCE_SPANS} entries`)
  }

  countScopeSpans(count: number): void {
    this.scopeSpans += count
    if (this.scopeSpans > MAX_SCOPE_SPANS) throw new OtlpValidationError('scopeSpans', `must have at most ${MAX_SCOPE_SPANS} entries per request`)
  }

  countSpans(count: number): void {
    this.spans += count
    if (this.spans > MAX_SPANS) throw new OtlpValidationError('spans', `must have at most ${MAX_SPANS} entries per request`)
  }

  countAttributes(count: number): void {
    this.attributes += count
    if (this.attributes > MAX_ATTRIBUTES) throw new OtlpValidationError('attributes', `must have at most ${MAX_ATTRIBUTES} entries per request`)
  }
}

export function assertDecodableJsonSize(raw: Uint8Array): void {
  let containers = 0
  for (const byte of raw) if (byte === openingBrace || byte === openingBracket) containers += 1
  if (containers > MAX_JSON_CONTAINERS) throw new OtlpValidationError('export request', 'has too many entries')
}
