import { useSyncExternalStore, type AnchorHTMLAttributes, type ReactNode, createElement } from 'react'

function currentPath(): string {
  const hash = window.location.hash
  return hash.startsWith('#/') ? hash.slice(1) : '/'
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange)
  return () => window.removeEventListener('hashchange', onChange)
}

export type Area = 'now' | 'requests' | 'routes' | 'load' | 'system'

export const AREAS: readonly Area[] = ['now', 'requests', 'routes', 'load', 'system']

export interface LegacyResolution {
  path: string
  openSettings: boolean
}

export function resolveLegacyPath(path: string): LegacyResolution | null {
  const segments = path.split('/').filter((segment) => segment !== '')
  const [first, ...rest] = segments
  const join = (base: string, remaining: string[]) => [base, ...remaining].join('/')
  if (first === undefined) return { path: '/now', openSettings: false }
  if (first === 'insights' || first === 'overview') return { path: '/now', openSettings: false }
  if (first === 'inspector') return { path: `/${join('requests', rest)}`, openSettings: false }
  if (first === 'runs') return { path: `/${join('load', rest)}`, openSettings: false }
  if (first === 'flamegraph') return { path: '/system/profile', openSettings: false }
  if (first === 'dependencies') return { path: '/system/dependencies', openSettings: false }
  if (first === 'config' || first === 'settings') return { path: '/now', openSettings: true }
  return null
}

export function useHashRoute(): { path: string; segments: string[]; navigate(path: string): void } {
  const path = useSyncExternalStore(subscribe, currentPath)
  return {
    path,
    segments: path.split('/').filter((segment) => segment !== ''),
    navigate(target: string) {
      window.location.hash = `#${target}`
    }
  }
}

export function routeDetailPath(method: string, pattern: string, appName?: string): string {
  const path = `/routes/${encodeURIComponent(method)}/${encodeURIComponent(pattern)}`
  return appName === undefined ? path : `${path}/${encodeURIComponent(appName)}`
}

export function Link(
  props: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string; children: ReactNode }
): ReactNode {
  const { to, children, ...rest } = props
  const { segments } = useHashRoute()
  const firstSegment = `/${segments[0] ?? ''}`
  const active = to === '/' ? segments.length === 0 : firstSegment === to || to.startsWith(`${firstSegment}/`)
  return createElement('a', { href: `#${to}`, 'data-active': active, ...rest }, children)
}
