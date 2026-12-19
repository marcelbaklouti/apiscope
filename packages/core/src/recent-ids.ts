export class RecentIdSet {
  private readonly slots: Array<string | undefined>
  private readonly members = new Set<string>()
  private nextSlot = 0

  constructor(private readonly capacity: number) {
    this.slots = new Array<string | undefined>(capacity)
  }

  get size(): number {
    return this.members.size
  }

  add(id: string): void {
    if (this.members.has(id)) return
    const evicted = this.slots[this.nextSlot]
    if (evicted !== undefined) this.members.delete(evicted)
    this.slots[this.nextSlot] = id
    this.members.add(id)
    this.nextSlot = (this.nextSlot + 1) % this.capacity
  }

  has(id: string): boolean {
    return this.members.has(id)
  }
}
