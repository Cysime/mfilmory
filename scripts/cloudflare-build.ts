// Run from the repository root with node --import tsx scripts/cloudflare-build.ts.
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import sharp from 'sharp'
import { z } from 'zod'

import type { S3Config } from '../packages/builder/src/storage/interfaces.js'
import { resolveRetryOptions, StorageHttpError, withRetry } from '../packages/builder/src/storage/providers/retry.js'
import { S3ProviderClient } from '../packages/builder/src/storage/providers/s3-client.js'
import { writeWebpFeed } from './feed-webp.js'
import { prepareStaticPages } from './first-paint.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const web = path.join(root, 'apps/web')
const manifest = 'src/data/photos-manifest.json'
const signatures = 'src/data/.cache/asset-signatures.json'
const format = 'src/data/.cache/media-format-version'
const media = ['thumbnails', 'previews'] as const

const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const photoId = z.string().min(1).regex(/^[^/\\]+$/)
const photos = z.object({ data: z.array(z.object({ id: photoId })) })
const snapshot = z.object({
  manifest: z.string(),
  signatures: z.string(),
  format: z.string(),
  assets: z.array(z.object({ id: photoId, thumbnails: hash, previews: hash })),
})
type Snapshot = z.infer<typeof snapshot>

export function resolveCacheBucket(value: string | undefined, sourceBucket: string) {
  const bucket = value?.trim()
  if (!bucket) {
    throw new Error('Workers 构建需要设置 S3_CACHE_BUCKET_NAME')
  }
  if (bucket === sourceBucket.trim()) {
    throw new Error('S3_CACHE_BUCKET_NAME 必须与原图桶 S3_BUCKET_NAME 不同')
  }
  if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(bucket)) {
    throw new Error('S3_CACHE_BUCKET_NAME 必须是独立的 R2 桶名，不能包含路径或 URL')
  }
  return bucket
}

function cacheStore(config: S3Config, prefix: string) {
  const client = new S3ProviderClient(config)
  async function request(key: string, data?: Buffer) {
    return withRetry(async () => {
      const init = { signal: AbortSignal.timeout(60_000) }
      const response = data
        ? await client.putObject(prefix + key, new Uint8Array(data), undefined, init)
        : await client.getObject(prefix + key, init)
      if (!response.ok) {
        await response.body?.cancel()
        if (!data && response.status === 404) {
          return null
        }
        throw new StorageHttpError(response.status, `R2 ${config.bucket}/${key} HTTP ${response.status}`)
      }
      return Buffer.from(await response.arrayBuffer())
    }, { ...resolveRetryOptions(), label: key, logger: console })
  }
  return {
    get: (key: string) => request(key),
    put: async (key: string, data: Buffer) => { await request(key, data) },
  }
}

interface Store {
  get: (key: string) => Promise<Buffer | null>
  put: (key: string, bytes: Buffer) => Promise<void>
}

// Limit both concurrent requests and the number of AVIF buffers in memory.
async function parallel<T>(items: T[], task: (item: T) => Promise<void>) {
  const queue = items.values()
  const workers = Array.from({ length: Math.min(10, items.length) }, async () => {
    for (const item of queue) {
      await task(item)
    }
  })
  // Do not clean up the build directory while other workers are still writing.
  const failure = (await Promise.allSettled(workers)).find(result => result.status === 'rejected')
  if (failure) {
    throw failure.reason
  }
}

export async function buildWithCache(dir: string, store: Store, build: () => Promise<void>) {
  const { getThumbnailFilename } = await import('../packages/builder/src/image/thumbnail.js')
  const { getPreviewFilename } = await import('../packages/builder/src/image/preview.js')
  const filenames = { thumbnails: getThumbnailFilename, previews: getPreviewFilename }
  const local = (file: string) => path.join(dir, file)
  const asset = (kind: typeof media[number], id: string) => local(`public/${kind}/${filenames[kind](id)}`)
  await mkdir(local('src/data/.cache'), { recursive: true })
  for (const kind of media) {
    await mkdir(local(`public/${kind}`), { recursive: true })
  }

  const previous = await store.get('index.json')
  const restored = new Set<string>()
  if (previous) {
    const cached = snapshot.parse(JSON.parse(previous.toString()))
    await writeFile(local(manifest), cached.manifest)
    await writeFile(local(signatures), cached.signatures)
    await writeFile(local(format), cached.format)
    await parallel(cached.assets, async (entry) => {
      // Builder's second check only looks for a thumbnail. Restore a complete pair or neither.
      const [thumb, preview] = await Promise.all(media.map(kind => store.get(`${entry[kind]}.avif`)))
      const validThumb = thumb && digest(thumb) === entry.thumbnails
      const validPreview = preview && digest(preview) === entry.previews
      if (validThumb) {
        restored.add(entry.thumbnails)
      }
      if (validPreview) {
        restored.add(entry.previews)
      }
      if (!validThumb || !validPreview) {
        return
      }
      await writeFile(asset('thumbnails', entry.id), thumb)
      await writeFile(asset('previews', entry.id), preview)
    })
  }
  console.info(`[R2] 已校验 ${restored.size} 份有效图片缓存`)
  await build()

  const next: Snapshot = {
    manifest: await readFile(local(manifest), 'utf8'),
    format: await readFile(local(format), 'utf8'),
    signatures: await readFile(local(signatures), 'utf8'),
    assets: [],
  }
  const { data } = photos.parse(JSON.parse(next.manifest))
  let uploads = 0
  await parallel(data, async ({ id }) => {
    const entry = { id, thumbnails: '', previews: '' }
    for (const kind of media) {
      const bytes = await readFile(asset(kind, id))
      const key = digest(bytes)
      entry[kind] = key
      if (!restored.has(key)) {
        restored.add(key)
        await store.put(`${key}.avif`, bytes)
        uploads++
      }
    }
    next.assets.push(entry)
  })
  // Publish one complete snapshot last. Interrupted uploads cannot corrupt the previous build.
  next.assets.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const index = Buffer.from(JSON.stringify(next))
  if (!previous?.equals(index)) {
    await store.put('index.json', index)
  }
  console.info(`[R2] ${data.length} 张照片，上传 ${uploads} 份图片缓存`)
}

// Independent of the Builder snapshot. Bump this directory when changing encoder settings.
const webpPrefix = 'webp-v1/'
const webpIndex = z.record(hash, hash)

type WebpSource = { dir: string, assets: { id: string }[] } | { dir?: undefined, assets: Snapshot['assets'] }

export async function prepareWebp(source: WebpSource, store: Store) {
  const indexKey = `${webpPrefix}index.json`
  const previous = await store.get(indexKey)
  const cached = previous ? webpIndex.parse(JSON.parse(previous.toString())) : {}
  const next: Record<string, string> = {}
  let hits = 0
  let generated = 0
  let size = 0
  const items: { id: string, hashes: Snapshot['assets'][number] | null }[] = source.dir === undefined
    ? source.assets.map(entry => ({ id: entry.id, hashes: entry }))
    : source.assets.map(entry => ({ id: entry.id, hashes: null }))
  await parallel(items, async ({ id, hashes }) => {
    for (const kind of media) {
      const base = source.dir && path.join(source.dir, 'public', kind, id)
      const local = base ? await readFile(`${base}.avif`) : null
      const sourceHash = local ? digest(local) : hashes![kind]
      const key = cached[sourceHash]
      let bytes = key ? await store.get(`${webpPrefix}${key}.webp`) : null
      if (bytes && digest(bytes) === key) {
        hits++
      }
      else {
        const avif = local ?? await store.get(`${sourceHash}.avif`)
        if (!avif || digest(avif) !== sourceHash) {
          throw new Error(`AVIF 缓存缺失或损坏，无法预热 ${kind}/${id}`)
        }
        bytes = await sharp(avif).webp({ quality: 90 }).toBuffer()
        await store.put(`${webpPrefix}${digest(bytes)}.webp`, bytes)
        generated++
      }
      next[sourceHash] = digest(bytes)
      size += bytes.length
      if (base) {
        await writeFile(`${base}.webp`, bytes)
      }
    }
  })
  const index = Buffer.from(JSON.stringify(next, Object.keys(next).sort()))
  if (!previous?.equals(index)) {
    await store.put(indexKey, index)
  }
  console.info(`[WebP] 命中 ${hits}，生成并上传 ${generated}，总计 ${size} 字节`)
}

// Vite reads these paths directly. Keep local development data out of the CI build.
async function buildWeb(dir: string, store: Store) {
  // Builder already removes obsolete thumbnails, but leaves deleted photos' previews behind.
  const { getPreviewFilename } = await import('../packages/builder/src/image/preview.js')
  const { data } = photos.parse(JSON.parse(await readFile(path.join(dir, manifest), 'utf8')))
  const active = new Set(data.map(({ id }) => getPreviewFilename(id)))
  const previews = path.join(dir, 'public/previews')
  for (const file of await readdir(previews)) {
    if (!active.has(file)) {
      await rm(path.join(previews, file))
    }
  }
  await prepareWebp({ assets: data, dir }, store)
  const backupDir = await mkdtemp(`${dir}-backup-`)
  const undo: Array<() => Promise<void>> = []
  try {
    for (const file of [manifest, 'public/thumbnails', 'public/previews']) {
      const target = path.join(web, file)
      const backup = path.join(backupDir, path.basename(file))
      try {
        await rename(target, backup)
        undo.unshift(() => rename(backup, target))
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error
        }
      }
      const source = path.join(dir, file)
      await rename(source, target)
      undo.unshift(() => rename(target, source))
    }
    execFileSync('pnpm', ['--filter', '@afilmory/web', 'exec', 'vite', 'build'], {
      cwd: root,
      env: { ...process.env, MFILMORY_WORKDIR: web, VITE_MFILMORY_WEBP: '1' },
      stdio: 'inherit',
    })
    const dist = path.join(web, 'dist')
    await prepareStaticPages(dist)
    await writeWebpFeed(dist)
  }
  finally {
    for (const restore of undo) {
      await restore()
    }
    await rmdir(backupDir)
  }
}

async function main(dir: string) {
  // Builder captures workdir at module initialization.
  process.env.MFILMORY_WORKDIR = dir
  process.env.MFILMORY_NO_ORIGINAL_CACHE = '1'
  const { env } = await import('../env.js')
  const { loadBuilderConfig } = await import('../packages/builder/src/config/index.js')
  const { AfilmoryBuilder } = await import('@afilmory/builder')
  const config = await loadBuilderConfig({ cwd: root })
  const source = z.object({
    provider: z.literal('s3'),
    bucket: z.string().min(1),
    endpoint: z.url(),
    region: z.string().optional(),
    accessKeyId: z.string().min(1),
    secretAccessKey: z.string().min(1),
    prefix: z.string().optional(),
    customDomain: z.string().optional(),
  }).parse(config.user?.storage)
  const bucket = resolveCacheBucket(env.S3_CACHE_BUCKET_NAME, source.bucket)
  const { endpoint, region, accessKeyId, secretAccessKey } = source
  const url = new URL(endpoint)
  if (url.pathname !== '/' || url.protocol !== 'https:' || !url.hostname.endsWith('.r2.cloudflarestorage.com')) {
    throw new Error('S3_ENDPOINT 必须为不带桶名的 R2 账户端点')
  }
  const scope = digest(JSON.stringify([
    url.origin,
    source.bucket,
    source.prefix ?? '',
    source.customDomain ?? '',
    config.system.processing.digestSuffixLength,
  ]))
  const store = cacheStore({
    provider: 's3',
    bucket,
    endpoint: `${url.origin}/{bucket}`,
    region,
    accessKeyId,
    secretAccessKey,
  }, `mfilmory/v1/${scope}/`)
  console.info(`[R2] 构建缓存桶 ${bucket}`)

  if (process.argv.includes('--warm-webp')) {
    const index = await store.get('index.json')
    if (!index) {
      throw new Error('需要已有的 R2 AVIF 缓存才能预热 WebP')
    }
    const { assets } = snapshot.parse(JSON.parse(index.toString()))
    await prepareWebp({ assets }, store)
    return
  }

  // No GitHub sync or source-bucket uploads.
  const excluded = new Set(['afilmory:github-repo-sync', 'afilmory:thumbnail-storage', 'afilmory:og-image'])
  const plugins = config.plugins?.filter(plugin => typeof plugin !== 'object' || !excluded.has(plugin.name ?? ''))
  const builder = new AfilmoryBuilder({ ...config, plugins })
  await buildWithCache(dir, store, async () => {
    let failures = 0
    const result = await builder.buildManifest({
      isForceMode: false,
      isForceManifest: false,
      isForceThumbnails: false,
      progressListener: { onComplete: ({ failedCount }) => { failures = failedCount } },
    })
    if (!result.totalPhotos || failures || result.uploadFailedCount) {
      throw new Error(`照片处理不完整，保留旧缓存（共 ${result.totalPhotos} 张，失败 ${failures} 张）`)
    }
    await buildWeb(dir, store)
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const temp = path.join(root, '.wrangler')
  await mkdir(temp, { recursive: true })
  const dir = await mkdtemp(path.join(temp, 'r2-build-'))
  try {
    await main(dir)
  }
  finally {
    await rm(dir, { recursive: true, force: true })
  }
}
