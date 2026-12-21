import { randomBytes } from 'node:crypto'
import type { FlameNode } from '@apiscope/core'

export interface StoredProfile {
  id: string
  appName: string
  capturedAt: number
  flamegraph: FlameNode
  pprofBase64: string
}

export interface ProfileResultStoreOptions {
  maxStoredBytes?: number
}

interface RetainedProfile {
  profile: StoredProfile
  bytes: number
}

const MAX_STORED_PROFILES = 50
const DEFAULT_MAX_STORED_BYTES = 64 * 1024 * 1024
const FLAME_NODE_BYTES = 120
const BYTES_PER_CHARACTER = 2

export function newProfileId(): string {
  return randomBytes(16).toString('hex')
}

function copyFlamegraph(root: FlameNode): { flamegraph: FlameNode; bytes: number } {
  let bytes = 0
  const copyFields = (node: FlameNode): FlameNode => {
    bytes += FLAME_NODE_BYTES + (node.name.length + node.file.length) * BYTES_PER_CHARACTER
    return { name: node.name, file: node.file, line: node.line, value: node.value, children: [] }
  }
  const flamegraph = copyFields(root)
  const pending: Array<{ source: FlameNode; copy: FlameNode }> = [{ source: root, copy: flamegraph }]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const child of next.source.children) {
      const childCopy = copyFields(child)
      next.copy.children.push(childCopy)
      pending.push({ source: child, copy: childCopy })
    }
  }
  return { flamegraph, bytes }
}

export class ProfileResultStore {
  private readonly retainedById = new Map<string, RetainedProfile>()
  private readonly maxStoredBytes: number
  private storedBytes = 0

  constructor(options: ProfileResultStoreOptions = {}) {
    this.maxStoredBytes = options.maxStoredBytes ?? DEFAULT_MAX_STORED_BYTES
  }

  add(profile: Omit<StoredProfile, 'id'>): StoredProfile {
    return this.put({ ...profile, id: newProfileId() })
  }

  put(profile: StoredProfile): StoredProfile {
    this.remove(profile.id)
    const { flamegraph, bytes: flamegraphBytes } = copyFlamegraph(profile.flamegraph)
    const { id, appName, capturedAt, pprofBase64 } = profile
    const stored: StoredProfile = { id, appName, capturedAt, flamegraph, pprofBase64 }
    const bytes = flamegraphBytes + pprofBase64.length
    this.retainedById.set(id, { profile: stored, bytes })
    this.storedBytes += bytes
    while (this.retainedById.size > 1 && (this.retainedById.size > MAX_STORED_PROFILES || this.storedBytes > this.maxStoredBytes)) {
      this.remove(this.retainedById.keys().next().value)
    }
    return stored
  }

  get(id: string): StoredProfile | null {
    return this.retainedById.get(id)?.profile ?? null
  }

  private remove(id: string | undefined): void {
    if (id === undefined) return
    const retained = this.retainedById.get(id)
    if (retained === undefined) return
    this.retainedById.delete(id)
    this.storedBytes -= retained.bytes
  }
}
