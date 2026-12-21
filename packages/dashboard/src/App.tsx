import { useEffect, useState, type ReactNode } from 'react'
import { AREAS, resolveLegacyPath, useHashRoute, type Area } from './lib/router'
import { useLiveConnection } from './lib/live'
import { useDashboardStore } from './lib/store'
import { usePreferences } from './lib/preferences'
import { Scope } from './components/Scope'
import { CommandPalette } from './components/CommandPalette'
import { SettingsPanel } from './components/SettingsPanel'
import { Wordmark } from './components/BrandMark'
import { Now } from './views/Now'
import { Routes } from './views/Routes'
import { Inspector } from './views/Inspector'
import { LoadView } from './views/LoadView'
import { Runs } from './views/Runs'
import { Login } from './views/Login'
import { SystemView } from './views/SystemView'

interface SessionState {
  loading: boolean
  authenticated: boolean
  requiresLoginRedirect: boolean
}

function useSession(): [SessionState, () => void] {
  const [state, setState] = useState<SessionState>({ loading: true, authenticated: false, requiresLoginRedirect: false })
  const [refetchToken, setRefetchToken] = useState(0)
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const response = await fetch('/api/session')
        const body = (await response.json()) as { authenticated: boolean; requiresLoginRedirect?: boolean }
        if (!cancelled) {
          setState({ loading: false, authenticated: body.authenticated, requiresLoginRedirect: body.requiresLoginRedirect ?? true })
        }
      } catch {
        if (!cancelled) setState({ loading: false, authenticated: true, requiresLoginRedirect: false })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [refetchToken])
  return [state, () => setRefetchToken((token) => token + 1)]
}

export function App() {
  const [session, refetchSession] = useSession()
  if (session.loading) return null
  if (!session.authenticated && session.requiresLoginRedirect) return <Login onAuthenticated={refetchSession} />
  return <DashboardShell />
}

const DESTINATIONS: Array<{ area: Area; label: string; hint: string }> = [
  { area: 'now', label: 'Now', hint: 'Live traffic and what to fix' },
  { area: 'requests', label: 'Requests', hint: 'Every captured request' },
  { area: 'routes', label: 'Routes', hint: 'Endpoints and their latency' },
  { area: 'load', label: 'Load', hint: 'Load tests and their results' },
  { area: 'system', label: 'System', hint: 'Dependencies and CPU profiles' }
]

function areaOf(segment: string | undefined): Area {
  return (AREAS as readonly string[]).includes(segment ?? '') ? (segment as Area) : 'now'
}

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  )
}

function useAreaShortcuts(navigate: (path: string) => void): void {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return
      const index = Number.parseInt(event.key, 10)
      const destination = Number.isInteger(index) ? DESTINATIONS[index - 1] : undefined
      if (destination !== undefined) navigate(`/${destination.area}`)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [navigate])
}

function SourceLine({ connected }: { connected: boolean }): ReactNode {
  const apps = useDashboardStore((state) => state.apps)
  const droppedTotal = useDashboardStore((state) => state.droppedTotal)
  const connectedApps = apps.filter((app) => app.connected).map((app) => app.name)
  let message: string
  if (!connected) message = 'Collector unreachable, retrying'
  else if (connectedApps.length === 0) message = 'Waiting for an app to connect'
  else if (connectedApps.length === 1) message = `Receiving from ${connectedApps[0]}`
  else message = `Receiving from ${connectedApps.length} apps`
  return (
    <p className="source-line" data-testid="connection" data-connected={connected} role="status">
      {message}
      {connected && droppedTotal > 0 && <>, <span data-tone="warn">{droppedTotal.toLocaleString()} events dropped</span></>}
    </p>
  )
}

function TopBar({ connected }: { connected: boolean }): ReactNode {
  const openSettings = usePreferences((state) => state.openSettings)
  return (
    <header className="topbar">
      <a className="wordmark-link" href="#/now" aria-label="apiscope, go to Now">
        <Wordmark />
      </a>
      <SourceLine connected={connected} />
      <div className="topbar-actions">
        <button type="button" className="quiet-key" onClick={() => window.dispatchEvent(new CustomEvent('apiscope:palette'))}>
          Jump to
          <kbd>⌘K</kbd>
        </button>
        <button type="button" className="quiet-key" data-testid="open-settings" onClick={openSettings}>
          Settings
        </button>
      </div>
    </header>
  )
}

function Softkeys({ area }: { area: Area }): ReactNode {
  return (
    <nav className="softkeys" aria-label="areas" data-testid="mobile-nav">
      {DESTINATIONS.map((destination, index) => (
        <a
          key={destination.area}
          href={`#/${destination.area}`}
          className="softkey"
          data-active={destination.area === area}
          aria-current={destination.area === area ? 'page' : undefined}
          title={`${destination.hint}, press ${index + 1}`}
        >
          <span>{destination.label}</span>
          <kbd aria-hidden="true">{index + 1}</kbd>
        </a>
      ))}
    </nav>
  )
}

function MarkKey(): ReactNode {
  return (
    <p className="mark-key">
      <span>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <circle cx="5" cy="5" r="3" fill="currentColor" />
        </svg>
        ok
      </span>
      <span>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <circle cx="5" cy="5" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
        client error
      </span>
      <span>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M5 1 9 5 5 9 1 5Z" fill="currentColor" />
        </svg>
        server error
      </span>
    </p>
  )
}

function useLegacyRedirect(path: string): boolean {
  const openSettings = usePreferences((state) => state.openSettings)
  const resolution = resolveLegacyPath(path)
  useEffect(() => {
    if (resolution === null) return
    window.location.replace(`#${resolution.path}`)
    if (resolution.openSettings) openSettings()
  }, [resolution?.path, resolution?.openSettings, openSettings])
  return resolution !== null
}

function AreaContent({ area, segments }: { area: Area; segments: string[] }): ReactNode {
  if (area === 'requests') {
    if (segments[1] === 'run') return <Inspector spanId={segments[3] ?? null} loadRunId={segments[2] ?? null} />
    return <Inspector spanId={segments[1] ?? null} />
  }
  if (area === 'routes') {
    const method = segments[1] === undefined ? null : decodeURIComponent(segments[1])
    const pattern = segments[2] === undefined ? null : decodeURIComponent(segments[2])
    const appName = segments[3] === undefined ? null : decodeURIComponent(segments[3])
    return <Routes selectedMethod={method} selectedPattern={pattern} selectedApp={appName} />
  }
  if (area === 'load') return segments[1] === undefined ? <LoadView /> : <Runs runId={segments[1]} />
  if (area === 'system') return <SystemView tab={segments[1] === 'profile' ? 'profile' : 'dependencies'} />
  return <Now />
}

function DashboardShell() {
  const { path, segments, navigate } = useHashRoute()
  const connected = useLiveConnection()
  const redirecting = useLegacyRedirect(path)
  const area = areaOf(segments[0])
  useAreaShortcuts(navigate)

  return (
    <div className="instrument" data-area={area}>
      <TopBar connected={connected} />
      <section className="front" aria-label="live latency">
        <Scope size={area === 'now' ? 'hero' : 'compact'} />
        <div className="front-row">
          <Softkeys area={area} />
          <MarkKey />
        </div>
      </section>
      <main className="area">{!redirecting && <AreaContent area={area} segments={segments} />}</main>
      <SettingsPanel />
      <CommandPalette />
    </div>
  )
}
