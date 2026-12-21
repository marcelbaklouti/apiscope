import type { ChildSpan, RequestSpan } from '@apiscope/core'
import type { AdvisorContext } from './types'
import { appendToGroup } from './util/grouping'

interface ContextIndex {
  spansByRoute: Map<string, Map<string | null, RequestSpan[]>>
  spansById: Map<string, RequestSpan>
  childrenByParent: Map<string, ChildSpan[]>
}

const indexes = new WeakMap<AdvisorContext, ContextIndex>()

function buildIndex(context: AdvisorContext): ContextIndex {
  const spansByRoute: ContextIndex['spansByRoute'] = new Map()
  const spansById: ContextIndex['spansById'] = new Map()
  const childrenByParent: ContextIndex['childrenByParent'] = new Map()
  for (const span of context.spans) {
    spansById.set(span.id, span)
    let spansByPattern = spansByRoute.get(span.method)
    if (spansByPattern === undefined) {
      spansByPattern = new Map()
      spansByRoute.set(span.method, spansByPattern)
    }
    appendToGroup(spansByPattern, span.routePattern, span)
  }
  for (const child of context.childSpans) appendToGroup(childrenByParent, child.parentSpanId, child)
  return { spansByRoute, spansById, childrenByParent }
}

function indexOf(context: AdvisorContext): ContextIndex {
  const existing = indexes.get(context)
  if (existing !== undefined) return existing
  const built = buildIndex(context)
  indexes.set(context, built)
  return built
}

export function spansForRoute(context: AdvisorContext, routePattern: string | null, method: string): readonly RequestSpan[] {
  return indexOf(context).spansByRoute.get(method)?.get(routePattern) ?? []
}

export function childrenByParent(context: AdvisorContext): ReadonlyMap<string, ChildSpan[]> {
  return indexOf(context).childrenByParent
}

export function spansById(context: AdvisorContext): ReadonlyMap<string, RequestSpan> {
  return indexOf(context).spansById
}
