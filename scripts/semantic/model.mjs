import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const modelId = 'Xenova/all-MiniLM-L6-v2'
export const modelRevision = 'b93c588d2682bc2c3ced0fae8a50f3f48004185a'

const assets = Object.entries({
  'config.json': '7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7',
  'tokenizer.json': 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0',
  'tokenizer_config.json': '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
  'onnx/model_quantized.onnx': 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1',
})

const modelDirectory = fileURLToPath(new URL(`../../.generated/retrieval-semantic/${modelRevision}`, import.meta.url))

function checksum(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function haveAsset(path, expected) {
  try {
    return checksum(await readFile(path)) === expected
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return false
  }
}

export async function downloadModel() {
  for (const [asset, expected] of assets) {
    const path = join(modelDirectory, asset)
    if (await haveAsset(path, expected)) continue

    const url = `https://huggingface.co/${modelId}/resolve/${modelRevision}/${asset}`
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
    if (!response.ok) throw new Error(`Could not download ${asset} (${response.status}).`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (checksum(bytes) !== expected) throw new Error(`Unexpected checksum for ${asset}.`)

    await mkdir(dirname(path), { recursive: true })
    const staging = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(staging, bytes)
      await rename(staging, path)
    } finally {
      await rm(staging, { force: true })
    }
  }
}

export async function loadModel() {
  for (const [asset, expected] of assets) {
    if (!await haveAsset(join(modelDirectory, asset), expected)) {
      throw new Error(`Missing or invalid model asset ${asset}. Run node scripts/retrieval-semantic.mjs bootstrap.`)
    }
  }

  const { env, pipeline } = await import('@huggingface/transformers')
  env.allowRemoteModels = false
  env.useFSCache = false
  return pipeline('feature-extraction', modelDirectory, {
    device: 'cpu', dtype: 'q8', local_files_only: true,
    session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 },
  })
}
