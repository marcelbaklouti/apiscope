import { MAX_CHILD_SPANS_PER_PARENT } from './store-limits'

const EVICTION_SLACK = 0.1

export interface KeptSpanLedgerOptions {
  maxSpansPerApp?: number
  maxSpans?: number
  maxChildrenPerSpan?: number
}

export class KeptSpanLedger {
  private readonly childCountsByApp = new Map<string, Map<string, number>>()
  private readonly maxSpansPerApp: number
  private readonly maxSpans: number
  private readonly maxChildrenPerSpan: number
  private trackedSpanCount = 0

  constructor(options: KeptSpanLedgerOptions = {}) {
    this.maxSpansPerApp = options.maxSpansPerApp ?? 20_000
    this.maxSpans = options.maxSpans ?? 200_000
    this.maxChildrenPerSpan = options.maxChildrenPerSpan ?? MAX_CHILD_SPANS_PER_PARENT
  }

  get size(): number {
    return this.trackedSpanCount
  }

  remember(appName: string, spanId: string): void {
    const childCounts = this.childCountsByApp.get(appName) ?? new Map<string, number>()
    this.childCountsByApp.delete(appName)
    this.childCountsByApp.set(appName, childCounts)
    if (childCounts.has(spanId)) return
    childCounts.set(spanId, 0)
    this.trackedSpanCount += 1
  }

  forget(appName: string, spanId: string): void {
    if (this.childCountsByApp.get(appName)?.delete(spanId) === true) this.trackedSpanCount -= 1
  }

  trim(appName: string): void {
    const childCounts = this.childCountsByApp.get(appName)
    if (childCounts !== undefined && childCounts.size > this.maxSpansPerApp * (1 + EVICTION_SLACK)) {
      this.forgetOldestSpans(childCounts, childCounts.size - this.maxSpansPerApp)
    }
    if (this.trackedSpanCount > this.maxSpans * (1 + EVICTION_SLACK)) this.forgetLeastRecentApps(this.trackedSpanCount - this.maxSpans)
  }

  has(appName: string, spanId: string): boolean {
    return this.childCountsByApp.get(appName)?.has(spanId) === true
  }

  claimChild(appName: string, spanId: string): boolean {
    const childCounts = this.childCountsByApp.get(appName)
    const childCount = childCounts?.get(spanId)
    if (childCounts === undefined || childCount === undefined || childCount >= this.maxChildrenPerSpan) return false
    childCounts.set(spanId, childCount + 1)
    return true
  }

  private forgetOldestSpans(childCounts: Map<string, number>, count: number): void {
    let remaining = count
    for (const spanId of childCounts.keys()) {
      if (remaining === 0) return
      childCounts.delete(spanId)
      this.trackedSpanCount -= 1
      remaining -= 1
    }
  }

  private forgetLeastRecentApps(count: number): void {
    let remaining = count
    for (const [appName, childCounts] of this.childCountsByApp) {
      if (remaining === 0) return
      const forgotten = Math.min(remaining, childCounts.size)
      this.forgetOldestSpans(childCounts, forgotten)
      if (childCounts.size === 0) this.childCountsByApp.delete(appName)
      remaining -= forgotten
    }
  }
}
