import { useCallback, useState } from 'react'

function readStoredValue(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function useStoredState<T extends string>(key: string, initialValue: T, isValid: (value: string) => value is T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    const stored = readStoredValue(key)
    return stored !== null && isValid(stored) ? stored : initialValue
  })
  const update = useCallback(
    (nextValue: T) => {
      setValue(nextValue)
      try {
        localStorage.setItem(key, nextValue)
      } catch {}
    },
    [key]
  )
  return [value, update]
}

export function isAnyString(value: string): value is string {
  return true
}

export const TARGET_BASE_URL_KEY = 'apiscope-target-base-url'
export const DEFAULT_TARGET_BASE_URL = 'http://localhost:3000'
