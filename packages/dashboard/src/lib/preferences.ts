import { create } from 'zustand'
import { editorLabels, type EditorChoice } from './stack-frames'

export type Theme = 'dark' | 'light'
export type Glow = 'on' | 'off'

const THEME_KEY = 'apiscope-theme'
const GLOW_KEY = 'apiscope-glow'
const EDITOR_KEY = 'apiscope-editor'
export const EDITOR_CHOICES = Object.keys(editorLabels) as EditorChoice[]

function readPreference<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const stored = localStorage.getItem(key)
    return stored !== null && (allowed as readonly string[]).includes(stored) ? (stored as T) : fallback
  } catch {
    return fallback
  }
}

function writePreference(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {}
}

function applyToDocument(theme: Theme, glow: Glow): void {
  document.documentElement.dataset['theme'] = theme
  document.documentElement.dataset['glow'] = glow
}

interface PreferencesState {
  theme: Theme
  glow: Glow
  editor: EditorChoice
  settingsOpen: boolean
  setTheme(theme: Theme): void
  setGlow(glow: Glow): void
  setEditor(editor: EditorChoice): void
  openSettings(): void
  closeSettings(): void
}

const initialTheme = readPreference<Theme>(THEME_KEY, ['dark', 'light'], 'dark')
const initialGlow = readPreference<Glow>(GLOW_KEY, ['on', 'off'], 'on')
applyToDocument(initialTheme, initialGlow)

export const usePreferences = create<PreferencesState>((set, get) => ({
  theme: initialTheme,
  glow: initialGlow,
  editor: readPreference<EditorChoice>(EDITOR_KEY, EDITOR_CHOICES, 'vscode'),
  settingsOpen: false,
  setTheme: (theme) => {
    writePreference(THEME_KEY, theme)
    applyToDocument(theme, get().glow)
    set({ theme })
  },
  setGlow: (glow) => {
    writePreference(GLOW_KEY, glow)
    applyToDocument(get().theme, glow)
    set({ glow })
  },
  setEditor: (editor) => {
    writePreference(EDITOR_KEY, editor)
    set({ editor })
  },
  openSettings: () => set({ settingsOpen: true }),
  closeSettings: () => set({ settingsOpen: false })
}))

export function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}
