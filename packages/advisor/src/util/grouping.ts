export function appendToGroup<Key, Value>(groups: Map<Key, Value[]>, key: Key, value: Value): void {
  const existing = groups.get(key)
  if (existing === undefined) groups.set(key, [value])
  else existing.push(value)
}
