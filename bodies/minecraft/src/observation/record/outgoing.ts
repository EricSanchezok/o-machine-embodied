/** Item entity IDs can be reused. Only a matching, newly spawned entity belongs to a toss. */
const outgoing = new WeakSet<object>();

export function recordOutgoing(entity: object) {
  outgoing.add(entity);
}

export function isOutgoing(entity: object) {
  return outgoing.has(entity);
}
