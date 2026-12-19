import type { ReactNode } from 'react'
import { Dependencies } from './Dependencies'
import { Flamegraph } from './Flamegraph'

type SystemTab = 'dependencies' | 'profile'

const TABS: Array<{ tab: SystemTab; label: string }> = [
  { tab: 'dependencies', label: 'What each route calls' },
  { tab: 'profile', label: 'Where the CPU goes' }
]

export function SystemView({ tab }: { tab: SystemTab }): ReactNode {
  return (
    <div className="area-stack">
      <nav className="tabs" aria-label="system views">
        {TABS.map((entry) => (
          <a key={entry.tab} href={`#/system/${entry.tab}`} aria-current={entry.tab === tab ? 'page' : undefined} data-active={entry.tab === tab}>
            {entry.label}
          </a>
        ))}
      </nav>
      {tab === 'profile' ? <Flamegraph /> : <Dependencies />}
    </div>
  )
}
