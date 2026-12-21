import type { RequestSpan } from '@apiscope/core'

export interface OwnedSpan {
  appName: string
  span: RequestSpan
}

export function spansGroupedByApp(ownedSpans: OwnedSpan[]): Map<string, RequestSpan[]> {
  const spansByApp = new Map<string, RequestSpan[]>()
  for (const { appName, span } of ownedSpans) {
    const spans = spansByApp.get(appName)
    if (spans === undefined) spansByApp.set(appName, [span])
    else spans.push(span)
  }
  return spansByApp
}
