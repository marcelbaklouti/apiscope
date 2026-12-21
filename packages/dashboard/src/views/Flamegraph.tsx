import { useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api'
import { useDashboardStore } from '../lib/store'
import { formatMilliseconds } from '../lib/format'
import type { FlameNode, StoredProfile } from '../lib/types'

interface PositionedFrame {
  node: FlameNode
  depth: number
  start: number
  width: number
}

function layoutFrames(root: FlameNode): PositionedFrame[] {
  const frames: PositionedFrame[] = []
  const rootValue = Math.max(root.value, 1)
  function visit(node: FlameNode, depth: number, start: number): void {
    frames.push({ node, depth, start, width: node.value / rootValue })
    let childStart = start
    for (const child of node.children) {
      visit(child, depth + 1, childStart)
      childStart += child.value / rootValue
    }
  }
  visit(root, 0, 0)
  return frames
}

function findNodeAtPath(root: FlameNode, path: number[]): FlameNode {
  let current = root
  for (const index of path) {
    const next = current.children[index]
    if (next === undefined) return current
    current = next
  }
  return current
}

function pathToNode(root: FlameNode, target: FlameNode): number[] | null {
  if (root === target) return []
  for (let index = 0; index < root.children.length; index += 1) {
    const child = root.children[index]
    if (child === undefined) continue
    const found = pathToNode(child, target)
    if (found !== null) return [index, ...found]
  }
  return null
}

const FRAME_ROW_HEIGHT = 22

function FlameRow({
  frame,
  onZoom,
  onHover
}: {
  frame: PositionedFrame
  onZoom: () => void
  onHover: (frame: PositionedFrame | null) => void
}) {
  const widthPercent = Math.max(frame.width * 100, 0.05)
  const ownValue = frame.node.value - frame.node.children.reduce((sum, child) => sum + child.value, 0)
  const ownShareOfView = (ownValue / Math.max(frame.node.value, 1)) * frame.width
  const heatPercent = Math.round(Math.min(ownShareOfView * 2, 1) * 100)
  return (
    <div
      data-testid="flamegraph-frame"
      role="button"
      tabIndex={0}
      onClick={onZoom}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') onZoom()
      }}
      onMouseEnter={() => onHover(frame)}
      onMouseLeave={() => onHover(null)}
      className="flame-frame"
      data-root={frame.depth === 0}
      title={frame.node.name}
      style={{
        left: `${frame.start * 100}%`,
        width: `${widthPercent}%`,
        top: frame.depth * FRAME_ROW_HEIGHT,
        height: FRAME_ROW_HEIGHT - 2,
        backgroundColor: `color-mix(in oklab, var(--flame-hot) ${heatPercent}%, var(--flame-cool))`
      }}
    >
      {frame.node.name}
    </div>
  )
}

function FrameReadout({ frame, rootValue }: { frame: PositionedFrame; rootValue: number }) {
  const selfMicros = frame.node.value - frame.node.children.reduce((sum, child) => sum + child.value, 0)
  const totalPercent = (frame.node.value / Math.max(rootValue, 1)) * 100
  return (
    <p className="flame-readout" data-testid="flamegraph-readout">
      <span className="path">{frame.node.name}</span> in <span className="path">{frame.node.file === '' ? 'native code' : `${frame.node.file}:${frame.node.line}`}</span> spent{' '}
      <span className="figure">{formatMilliseconds(selfMicros / 1000)}</span> in itself and <span className="figure">{formatMilliseconds(frame.node.value / 1000)}</span> including what it
      called, <span className="figure">{totalPercent.toFixed(1)}%</span> of the view.
    </p>
  )
}

export function Flamegraph() {
  const allApps = useDashboardStore((state) => state.apps)
  const apps = useMemo(() => allApps.filter((app) => app.connected), [allApps])
  const [appName, setAppName] = useState('')
  const [durationMs, setDurationMs] = useState(500)
  const [profileId, setProfileId] = useState<string | null>(null)
  const [profile, setProfile] = useState<StoredProfile | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [capturing, setCapturing] = useState(false)
  const [zoomPath, setZoomPath] = useState<number[]>([])
  const [hovered, setHovered] = useState<PositionedFrame | null>(null)

  useEffect(() => {
    if (appName === '' && apps.length > 0) setAppName(apps[0]?.name ?? '')
  }, [apps, appName])

  useEffect(() => {
    if (profileId === null) return
    let cancelled = false
    const poll = () => {
      void api
        .profileById(profileId)
        .then((result) => {
          if (cancelled) return
          setProfile(result)
          setCapturing(false)
        })
        .catch(() => {
          if (cancelled) return
          setTimeout(poll, 200)
        })
    }
    poll()
    return () => {
      cancelled = true
    }
  }, [profileId])

  const capture = async () => {
    setError(null)
    setProfile(null)
    setZoomPath([])
    setCapturing(true)
    try {
      const { profileId: newProfileId } = await api.startProfile(appName, durationMs)
      setProfileId(newProfileId)
    } catch (captureError) {
      setCapturing(false)
      setError(captureError instanceof Error ? captureError.message : String(captureError))
    }
  }

  const zoomedRoot = useMemo(() => {
    if (profile === null) return null
    return findNodeAtPath(profile.flamegraph, zoomPath)
  }, [profile, zoomPath])

  const frames = useMemo(() => (zoomedRoot === null ? [] : layoutFrames(zoomedRoot)), [zoomedRoot])
  const readoutFrame = hovered ?? frames[0]
  const maxDepth = frames.reduce((max, frame) => Math.max(max, frame.depth), 0)

  const framePath = (frame: PositionedFrame): number[] => {
    if (zoomedRoot === null) return zoomPath
    const relative = pathToNode(zoomedRoot, frame.node)
    return relative === null ? zoomPath : [...zoomPath, ...relative]
  }

  return (
    <div className="area-stack">
      <div className="sentence-form">
        <p>
          Sample the CPU of{' '}
          <select className="blank" aria-label="app" value={appName} onChange={(event) => setAppName(event.target.value)} style={{ width: `${Math.max(12, appName.length + 4)}ch` }}>
            {apps.length === 0 && <option value="">no connected app</option>}
            {apps.map((app) => (
              <option key={app.name} value={app.name}>
                {app.name}
              </option>
            ))}
          </select>{' '}
          for{' '}
          <input
            className="blank"
            aria-label="duration in milliseconds"
            type="number"
            min={100}
            max={5000}
            value={durationMs}
            onChange={(event) => setDurationMs(Number(event.target.value))}
            style={{ width: '7ch' }}
          />{' '}
          ms.
        </p>
      </div>
      <div className="form-actions">
        <button type="button" className="key primary" onClick={() => void capture()} disabled={capturing || appName === ''} data-testid="capture-profile">
          {capturing ? 'Sampling' : 'Take the sample'}
        </button>
        {profile !== null && (
          <a className="key" href={api.profilePprofUrl(profile.id)} download data-testid="download-pprof">
            Download as pprof
          </a>
        )}
        {zoomPath.length > 0 && (
          <button type="button" className="key" onClick={() => setZoomPath([])} data-testid="flamegraph-reset-zoom">
            Show the whole profile
          </button>
        )}
      </div>
      {error !== null && (
        <div className="banner" data-kind="error" role="alert">
          {error}
        </div>
      )}
      {profile === null ? (
        <p className="ledger-note">{capturing ? 'Sampling the running app.' : 'No sample taken yet.'}</p>
      ) : (
        <section aria-label={`cpu profile of ${profile.appName}`}>
          {zoomedRoot !== null && readoutFrame !== undefined && <FrameReadout frame={readoutFrame} rootValue={zoomedRoot.value} />}
          <div className="glass flame-glass">
            <div data-testid="flamegraph-tree" className="flame-tree" style={{ height: (maxDepth + 1) * FRAME_ROW_HEIGHT }}>
              {frames.map((frame, index) => (
                <FlameRow key={index} frame={frame} onHover={setHovered} onZoom={() => setZoomPath(framePath(frame))} />
              ))}
            </div>
          </div>
        </section>
      )}
    </div>
  )
}
