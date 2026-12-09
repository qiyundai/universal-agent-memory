import app from './worker.js'

const vectors = new Map()
const dot = (left, right) => left.reduce((sum, value, index) => sum + value * right[index], 0)

function fixtureVector(text) {
  const vector = Array(1024).fill(0)
  const terms = text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu) ?? []
  for (const term of new Set(terms)) {
    if (['verre', 'vidrio'].includes(term)) {
      vector[0] += 4
      continue
    }
    let hash = 0
    for (const letter of term) hash = (Math.imul(hash, 31) + letter.codePointAt(0)) >>> 0
    vector[1 + hash % 1023]++
  }
  const length = Math.sqrt(dot(vector, vector)) || 1
  return vector.map((value) => value / length)
}

function evaluationBindings(env) {
  return {
    ...env,
    UAM_EMBEDDINGS: {
      async run(_model, { text }) {
        if (!env.EVALUATION_EMBEDDINGS) return { data: text.map(fixtureVector) }
        const response = await env.EVALUATION_EMBEDDINGS.fetch('http://embedding.test', { method: 'POST', body: JSON.stringify(text) })
        if (!response.ok) throw new Error('Local embedding request failed')
        return response.json()
      },
    },
    UAM_VECTORS: {
      async query(vector, { namespace, topK }) {
        const matches = [...vectors.values()].filter((entry) => entry.namespace === namespace)
          .map(({ id, values }) => ({ id, score: dot(vector, values) }))
          .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id)).slice(0, topK)
        return { matches }
      },
      async upsert(entries) { for (const entry of entries) vectors.set(entry.id, entry) },
      async getByIds(ids) { return ids.map((id) => vectors.get(id)).filter(Boolean) },
      async deleteByIds(ids) { for (const id of ids) vectors.delete(id) },
    },
  }
}

export default {
  async fetch(request, env, context) {
    const wrapped = evaluationBindings(env)
    if (new URL(request.url).pathname === '/__evaluation__/index' && request.method === 'POST') {
      await new Promise((resolve) => app.scheduled(null, wrapped, { waitUntil: (task) => resolve(task) }))
      return new Response(null, { status: 204 })
    }
    return app.fetch(request, wrapped, context)
  },
}
