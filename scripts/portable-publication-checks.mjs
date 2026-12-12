export const maxPublicationCheckRecords = 64
const collectionWindowMs = 40

export function collectPublicationChecks(signal, read) {
  const waiting = new Map()
  const unsettled = new Set()

  function settleRequest(group, request, result) {
    if (!group.requests.delete(request)) return
    if (!group.requests.size) unsettled.delete(group)
    const digests = group.kind === 'digest'
    const records = result?.rows && request.ids.map((id) => result.rows.get(id) ??
      (digests ? { record_id: id, status: 'unavailable' } : undefined))
    request.resolve(records?.every(Boolean) ? { payload: { records, cursor: result.cursor,
      ...(digests ? { includes_body_digests: true } : {}) } } : undefined)
  }

  function settle(group, result) {
    for (const request of group.requests) settleRequest(group, request, result)
  }

  function flush(key, group) {
    clearTimeout(group.timer)
    waiting.delete(key)
    const readGroup = (ids) => Promise.resolve().then(() => {
      if (!signal.aborted) return read(ids, group.witness, group.kind, signal)
    }).catch(() => undefined)
    void readGroup([...group.ids]).then((result) => {
      if (!result?.payloadTooLarge || group.requests.size <= 1) {
        settle(group, result)
        return
      }
      for (const request of group.requests) {
        if (request.ids.length === group.ids.size) settleRequest(group, request)
        else void readGroup(request.ids).then((result) => settleRequest(group, request, result))
      }
    })
  }

  signal.addEventListener('abort', () => {
    for (const { timer } of waiting.values()) clearTimeout(timer)
    waiting.clear()
    for (const group of unsettled) settle(group)
  }, { once: true })

  return (ids, witness, kind) => {
    if (signal.aborted) return undefined
    const key = JSON.stringify([kind, witness])
    let group = waiting.get(key)
    if (group && new Set([...group.ids, ...ids]).size > maxPublicationCheckRecords) {
      flush(key, group)
      group = undefined
    }
    if (!group) {
      group = { ids: new Set(), requests: new Set(), witness, kind }
      group.timer = setTimeout(flush, collectionWindowMs, key, group)
      waiting.set(key, group)
      unsettled.add(group)
    }
    const { promise, resolve } = Promise.withResolvers()
    group.requests.add({ ids, resolve })
    for (const id of ids) group.ids.add(id)
    if (group.ids.size === maxPublicationCheckRecords) flush(key, group)
    return promise
  }
}
