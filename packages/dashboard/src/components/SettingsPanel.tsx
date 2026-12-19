import { useEffect, useRef, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import { EDITOR_CHOICES, usePreferences, type Glow, type Theme } from '../lib/preferences'
import { editorLabels, type EditorChoice } from '../lib/stack-frames'

interface SegmentOption<T extends string> {
  value: T
  label: string
}

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange
}: {
  label: string
  value: T
  options: Array<SegmentOption<T>>
  onChange: (value: T) => void
}): ReactNode {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.value} type="button" aria-pressed={option.value === value} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  )
}

function ResolvedConfig(): ReactNode {
  const [meta, setMeta] = useState<unknown>(undefined)
  useEffect(() => {
    let cancelled = false
    void api
      .meta()
      .then((response) => {
        if (!cancelled) setMeta(response.meta)
      })
      .catch(() => {
        if (!cancelled) setMeta(null)
      })
    return () => {
      cancelled = true
    }
  }, [])
  if (meta === undefined) return <p className="setting-note">Loading the collector configuration.</p>
  if (meta === null) return <p className="setting-note">The collector was started without an apiscope.config.ts, so it runs on defaults.</p>
  return (
    <pre className="glass code" data-testid="config-json">
      {JSON.stringify(meta, null, 2)}
    </pre>
  )
}

export function SettingsPanel(): ReactNode {
  const open = usePreferences((state) => state.settingsOpen)
  const close = usePreferences((state) => state.closeSettings)
  const theme = usePreferences((state) => state.theme)
  const glow = usePreferences((state) => state.glow)
  const editor = usePreferences((state) => state.editor)
  const setTheme = usePreferences((state) => state.setTheme)
  const setGlow = usePreferences((state) => state.setGlow)
  const setEditor = usePreferences((state) => state.setEditor)
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panelRef.current?.querySelector<HTMLElement>('button')?.focus()
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('keydown', handler)
    return () => {
      window.removeEventListener('keydown', handler)
      previouslyFocused?.focus()
    }
  }, [open, close])

  if (!open) return null

  return (
    <div className="drawer-scrim" onClick={close}>
      <div
        ref={panelRef}
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        data-testid="settings-panel"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="drawer-head">
          <h2 id="settings-title">Settings</h2>
          <button type="button" className="quiet-key" aria-label="close settings" onClick={close}>
            Close <kbd>Esc</kbd>
          </button>
        </header>
        <section className="setting">
          <div>
            <h3>Theme</h3>
            <p className="setting-note">Paper is a light theme for bright rooms and screenshots.</p>
          </div>
          <Segmented<Theme>
            label="theme"
            value={theme}
            options={[
              { value: 'dark', label: 'Dark' },
              { value: 'light', label: 'Paper' }
            ]}
            onChange={setTheme}
          />
        </section>
        <section className="setting">
          <div>
            <h3>Phosphor glow</h3>
            <p className="setting-note">Fresh marks on the scope glow and fade like phosphor. Off draws them flat.</p>
          </div>
          <Segmented<Glow>
            label="glow"
            value={glow}
            options={[
              { value: 'on', label: 'On' },
              { value: 'off', label: 'Off' }
            ]}
            onChange={setGlow}
          />
        </section>
        <section className="setting">
          <div>
            <h3>Open stack frames in</h3>
            <p className="setting-note">Stack frames in error details open in this editor.</p>
          </div>
          <select aria-label="editor" value={editor} onChange={(event) => setEditor(event.target.value as EditorChoice)}>
            {EDITOR_CHOICES.map((choice) => (
              <option key={choice} value={choice}>
                {editorLabels[choice]}
              </option>
            ))}
          </select>
        </section>
        <section className="setting setting-stacked">
          <div>
            <h3>Collector configuration</h3>
            <p className="setting-note">Change it in apiscope.config.ts, then restart the collector.</p>
          </div>
          <ResolvedConfig />
        </section>
      </div>
    </div>
  )
}
