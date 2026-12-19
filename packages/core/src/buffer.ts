import { BATCH_FLUSH_INTERVAL_MS, BATCH_FLUSH_THRESHOLD } from './constants'
import { RecentIdSet } from './recent-ids'
import type { ChildSpan, RequestSpan } from './types'

export interface SpanBatchPayload {
  spans: RequestSpan[]
  childSpans: ChildSpan[]
  droppedCount: number
}

export interface SpanBufferOptions {
  onFlush(batch: SpanBatchPayload): void
  capacity?: number
  flushIntervalMs?: number
  flushThreshold?: number
  pendingChildMaxAgeMs?: number
}

const DEFAULT_PENDING_CHILD_MAX_AGE_MS = 120_000
const RECENT_PARENT_MEMORY = 4096

interface PendingChildGroup {
  children: ChildSpan[]
  firstSeenAt: number
}

export class SpanBuffer {
  private spans: RequestSpan[] = []
  private childSpans: ChildSpan[] = []
  private droppedCount = 0
  private readonly pendingChildrenByParent = new Map<string, PendingChildGroup>()
  private pendingChildCount = 0
  private readonly recentParentIds = new RecentIdSet(RECENT_PARENT_MEMORY)
  private readonly onFlush: (batch: SpanBatchPayload) => void
  private readonly capacity: number
  private readonly flushThreshold: number
  private readonly pendingChildMaxAgeMs: number
  private readonly timer: ReturnType<typeof setInterval>

  constructor(options: SpanBufferOptions) {
    this.onFlush = options.onFlush
    this.capacity = options.capacity ?? 1000
    this.flushThreshold = options.flushThreshold ?? BATCH_FLUSH_THRESHOLD
    this.pendingChildMaxAgeMs = options.pendingChildMaxAgeMs ?? DEFAULT_PENDING_CHILD_MAX_AGE_MS
    this.timer = setInterval(() => this.tick(), options.flushIntervalMs ?? BATCH_FLUSH_INTERVAL_MS)
    const timerWithUnref = this.timer as unknown as { unref?: () => void }
    timerWithUnref.unref?.()
  }

  pushSpan(span: RequestSpan): void {
    const pending = this.pendingChildrenByParent.get(span.id)
    if (pending !== undefined) {
      this.pendingChildrenByParent.delete(span.id)
      this.pendingChildCount -= pending.children.length
      for (const child of pending.children) this.childSpans.push(child)
    }
    this.spans.push(span)
    this.recentParentIds.add(span.id)
    this.enforceCapacity()
    this.flushIfAtThreshold()
  }

  pushChildSpan(span: ChildSpan): void {
    if (this.recentParentIds.has(span.parentSpanId)) {
      this.childSpans.push(span)
      this.enforceCapacity()
      this.flushIfAtThreshold()
      return
    }
    const pending = this.pendingChildrenByParent.get(span.parentSpanId)
    if (pending === undefined) this.pendingChildrenByParent.set(span.parentSpanId, { children: [span], firstSeenAt: Date.now() })
    else pending.children.push(span)
    this.pendingChildCount += 1
    this.enforceCapacity()
  }

  flush(): void {
    if (this.spans.length === 0 && this.childSpans.length === 0 && this.droppedCount === 0) return
    const batch: SpanBatchPayload = {
      spans: this.spans,
      childSpans: this.childSpans,
      droppedCount: this.droppedCount
    }
    this.spans = []
    this.childSpans = []
    this.droppedCount = 0
    this.onFlush(batch)
  }

  stop(): void {
    clearInterval(this.timer)
    this.droppedCount += this.pendingChildCount
    this.pendingChildrenByParent.clear()
    this.pendingChildCount = 0
    this.flush()
  }

  private tick(): void {
    this.dropExpiredPendingChildren()
    this.flush()
  }

  private dropExpiredPendingChildren(): void {
    if (this.pendingChildCount === 0) return
    const oldestAllowed = Date.now() - this.pendingChildMaxAgeMs
    for (const [parentSpanId, group] of this.pendingChildrenByParent) {
      if (group.firstSeenAt > oldestAllowed) break
      this.pendingChildrenByParent.delete(parentSpanId)
      this.pendingChildCount -= group.children.length
      this.droppedCount += group.children.length
    }
  }

  private get readyCount(): number {
    return this.spans.length + this.childSpans.length
  }

  private enforceCapacity(): void {
    while (this.readyCount + this.pendingChildCount > this.capacity) {
      if (this.pendingChildCount > 0) this.dropOldestPendingChild()
      else if (this.spans.length > 0) this.spans.shift()
      else this.childSpans.shift()
      this.droppedCount += 1
    }
  }

  private dropOldestPendingChild(): void {
    const oldest = this.pendingChildrenByParent.entries().next()
    if (oldest.done === true) return
    const [parentSpanId, group] = oldest.value
    group.children.shift()
    this.pendingChildCount -= 1
    if (group.children.length === 0) this.pendingChildrenByParent.delete(parentSpanId)
  }

  private flushIfAtThreshold(): void {
    if (this.readyCount >= this.flushThreshold) this.flush()
  }
}
