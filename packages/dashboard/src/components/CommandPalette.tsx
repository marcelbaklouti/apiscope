import { useEffect, useMemo, useState } from 'react'
import { routeDetailPath, useHashRoute } from '../lib/router'
import { useDashboardStore } from '../lib/store'
import { usePreferences } from '../lib/preferences'

interface Command {
  label: string
  detail: string
  run: () => void
}

export function CommandPalette() {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const routes = useDashboardStore((state) => state.routes)
  const openSettings = usePreferences((state) => state.openSettings)
  const { navigate } = useHashRoute()

  const commands = useMemo((): Command[] => {
    const go = (label: string, detail: string, target: string): Command => ({ label, detail, run: () => navigate(target) })
    const areas: Command[] = [
      go('Now', 'live traffic and what to fix', '/now'),
      go('Requests', 'search captured requests', '/requests'),
      go('Routes', 'endpoints and latency', '/routes'),
      go('Load', 'build and run a load test', '/load'),
      go('System dependencies', 'what each route calls', '/system/dependencies'),
      go('System CPU profile', 'capture a flame graph', '/system/profile'),
      { label: 'Settings', detail: 'theme, glow, editor, config', run: openSettings }
    ]
    const routeCommands = routes.map((route) => go(`${route.method} ${route.pattern}`, route.appName, routeDetailPath(route.method, route.pattern, route.appName)))
    const lowered = query.toLowerCase()
    return [...areas, ...routeCommands].filter((command) => `${command.label} ${command.detail}`.toLowerCase().includes(lowered))
  }, [routes, query, navigate, openSettings])

  useEffect(() => {
    const toggle = () => {
      setOpen((current) => !current)
      setQuery('')
      setSelectedIndex(0)
    }
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'k') {
        event.preventDefault()
        toggle()
      }
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', handler)
    window.addEventListener('apiscope:palette', toggle)
    return () => {
      window.removeEventListener('keydown', handler)
      window.removeEventListener('apiscope:palette', toggle)
    }
  }, [])

  if (!open) return null

  const run = (command: Command | undefined) => {
    if (command === undefined) return
    command.run()
    setOpen(false)
  }

  return (
    <div className="palette-scrim" onClick={() => setOpen(false)}>
      <div className="palette" role="dialog" aria-label="command palette" onClick={(event) => event.stopPropagation()}>
        <input
          autoFocus
          data-testid="palette-input"
          value={query}
          placeholder="Jump to an area or a route"
          aria-label="search areas and routes"
          onChange={(event) => {
            setQuery(event.target.value)
            setSelectedIndex(0)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') setSelectedIndex((index) => Math.min(index + 1, commands.length - 1))
            if (event.key === 'ArrowUp') setSelectedIndex((index) => Math.max(index - 1, 0))
            if (event.key === 'Enter') run(commands[selectedIndex])
          }}
        />
        <ul role="listbox" aria-label="results">
          {commands.slice(0, 12).map((command, index) => (
            <li
              key={`${command.label}-${command.detail}`}
              role="option"
              aria-selected={index === selectedIndex}
              data-selected={index === selectedIndex}
              onClick={() => run(command)}
              onMouseEnter={() => setSelectedIndex(index)}
            >
              <span>{command.label}</span>
              <span className="palette-detail">{command.detail}</span>
            </li>
          ))}
          {commands.length === 0 && <li className="palette-detail">Nothing matches “{query}”.</li>}
        </ul>
      </div>
    </div>
  )
}
