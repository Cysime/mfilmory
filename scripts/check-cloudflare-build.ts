import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

import sharp from 'sharp'

import { applyWebp } from '../apps/web/src/lib/image-format.js'
import { buildWithCache, prepareWebp, resolveCacheBucket } from './cloudflare-build.js'
import { writeWebpFeed } from './feed-webp.js'
import { prepareFirstPaint } from './first-paint.js'

test('the cache bucket must be supplied separately from the source bucket', () => {
  for (const value of [undefined, '', '   ', 'originals', ' originals ', 'originals/cache']) {
    assert.throws(() => resolveCacheBucket(value, 'originals'), /S3_CACHE_BUCKET_NAME/)
  }
  assert.equal(resolveCacheBucket(' my-cache ', 'originals'), 'my-cache')
})

const files = {
  'src/data/photos-manifest.json': JSON.stringify({ data: [{ id: '相册 1' }] }),
  'src/data/.cache/asset-signatures.json': '{"preview:相册 1":"q45"}',
  'src/data/.cache/media-format-version': 'avif-v1',
  'public/thumbnails/相册 1.avif': 'thumb',
  'public/previews/相册 1.avif': 'preview',
}

async function fixture(t: TestContext) {
  const objects = new Map<string, Buffer>()
  const writes: string[] = []
  const store = {
    get: async (key: string) => objects.get(key) ?? null,
    put: async (key: string, bytes: Buffer) => {
      writes.push(key)
      objects.set(key, bytes)
    },
  }
  const run = async (build: (dir: string) => Promise<void>) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'r2-test-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    await buildWithCache(dir, store, () => build(dir))
  }
  const generate = async (dir: string) => {
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content)
    }
  }
  await run(generate)
  assert.equal(writes.length, 3)
  assert.equal(writes.pop(), 'index.json')
  writes.length = 0
  return { run, objects, store, generate, writes }
}

test('a fresh workspace restores both images and all Builder metadata without uploading again', async (t) => {
  const { run, writes } = await fixture(t)
  await run(async (dir) => {
    for (const [file, content] of Object.entries(files)) {
      assert.equal(await readFile(path.join(dir, file), 'utf8'), content)
    }
  })
  assert.equal(writes.length, 0)
  await run(dir => writeFile(path.join(dir, 'public/previews/相册 1.avif'), 'new'))
  assert.equal(writes.length, 2)
  assert.equal(writes[1], 'index.json')
})

test('a missing or corrupt preview also invalidates the thumbnail', async (t) => {
  const { run, objects, generate } = await fixture(t)
  const key = [...objects.keys()].find(k => objects.get(k)?.toString() === 'preview')!
  for (const corrupt of [false, true]) {
    if (corrupt) {
      objects.set(key, Buffer.from('corrupt'))
    }
    else {
      objects.delete(key)
    }
    await run(async (dir) => {
      assert.deepEqual(await readdir(path.join(dir, 'public/thumbnails')), [])
      assert.deepEqual(await readdir(path.join(dir, 'public/previews')), [])
      await generate(dir)
    })
    assert.equal(objects.get(key)?.toString(), 'preview')
  }
})

test('a failed build or upload leaves the previous snapshot readable', async (t) => {
  const { run, objects, store } = await fixture(t)
  const old = objects.get('index.json')
  await assert.rejects(run(async () => {
    throw new Error('build failed')
  }), /build failed/)
  store.put = async () => {
    throw new Error('write failed')
  }
  await assert.rejects(run(dir => writeFile(path.join(dir, 'public/previews/相册 1.avif'), 'new')), /write failed/)
  assert.equal(objects.get('index.json'), old)
  await run(async (dir) => {
    assert.equal(await readFile(path.join(dir, 'public/previews/相册 1.avif'), 'utf8'), 'preview')
  })
})

test('WebP warmup reuses the AVIF snapshot and repairs only corrupt or changed derivatives', async (t) => {
  const { run, objects, writes, store } = await fixture(t)
  const image = (width: number) => sharp({ create: { width, height: 8, channels: 3, background: 'red' } })
    .avif({ bitdepth: 10 })
    .toBuffer()
  await run(async (dir) => {
    await writeFile(path.join(dir, 'public/thumbnails/相册 1.avif'), await image(8))
    await writeFile(path.join(dir, 'public/previews/相册 1.avif'), await image(16))
  })
  const index = objects.get('index.json')!
  const { assets } = JSON.parse(index.toString())
  writes.length = 0
  await prepareWebp({ assets }, store)
  assert.equal(writes.length, 3)
  assert.equal(writes.pop(), 'webp-v1/index.json')
  const first = writes[0]!
  const original = objects.get(first)!
  assert.equal(objects.get('index.json'), index)
  writes.length = 0
  await run(async (dir) => {
    await prepareWebp({ assets, dir }, store)
    for (const [kind, width] of [['thumbnails', 8], ['previews', 16]] as const) {
      const meta = await sharp(path.join(dir, 'public', kind, '相册 1.webp')).metadata()
      assert.equal(meta.format, 'webp')
      assert.equal(meta.width, width)
    }
    assert.deepEqual(writes, [])
    objects.set(first, Buffer.from('corrupt'))
    await prepareWebp({ assets, dir }, store)
    assert.deepEqual(writes, [first])
    assert.deepEqual(objects.get(first), original)
    writes.length = 0
    await writeFile(path.join(dir, 'public/previews/相册 1.avif'), await image(24))
    await prepareWebp({ assets, dir }, store)
    assert.equal(writes.length, 2)
    assert.equal(writes[1], 'webp-v1/index.json')
    assert.equal((await sharp(await readFile(path.join(dir, 'public/previews/相册 1.webp'))).metadata()).width, 24)
  })
})

test('WebP selection updates local SSG images and manifest without rewriting originals', () => {
  let src = '/thumbnails/1.avif?v=1'
  const root = { querySelectorAll: () => [{
    getAttribute: () => src,
    setAttribute: (_name: string, value: string) => { src = value },
  }] } as unknown as Element
  const photos = [
    { thumbnailUrl: src, previewUrl: '/previews/1.avif', originalUrl: '/photos/1.avif' },
    { thumbnailUrl: 'https://other.example/thumbnails/2.avif', previewUrl: null },
  ]
  applyWebp(root, photos)
  assert.equal(src, '/thumbnails/1.webp?v=1')
  assert.deepEqual(photos[0], { thumbnailUrl: src, previewUrl: '/previews/1.webp', originalUrl: '/photos/1.avif' })
  assert.equal(photos[1]?.thumbnailUrl, 'https://other.example/thumbnails/2.avif')
})

test('first paint chooses one format before activating both preload and SSG image', async () => {
  const url = '/thumbnails/photo.avif?v=1'
  const html = prepareFirstPaint(`<html><head><link rel="preload" as="image" href="${url}"></head><body><img src="${url}"><img src="/avatar.webp"></body></html>`)
  assert.ok(!html.includes(`src="${url}"`) && !html.includes(`href="${url}"`))
  assert.ok(html.includes('<img src="/avatar.webp">'))
  assert.ok(html.includes('<noscript data-gallery-static><img src="/thumbnails/photo.webp?v=1">'))
  for (const [userAgent, canDecode, expected] of [
    ['Chrome/144 ArkWeb/7.0.0.117 Mobile', true, 'webp'],
    ['Chrome/144', true, 'avif'],
    ['Unknown', false, 'webp'],
  ] as const) {
    const requests: string[] = []
    let probes = 0
    const context = {
      window: {} as { __MFILMORY_WEBP__: Promise<boolean> },
      navigator: { userAgent },
      Image: class {
        onload!: () => void
        onerror!: () => void
        private url = ''
        get src() {
          return this.url
        }

        set src(value: string) {
          this.url = value
          assert.ok(value.startsWith('data:image/avif'))
          probes++
          queueMicrotask(() => canDecode ? this.onload() : this.onerror())
        }
      },
      document: {
        querySelectorAll: () => [{
          getAttribute: () => url,
          setAttribute: (attr: string, value: string) => requests.push(`${attr}=${value}`),
          removeAttribute: () => {},
        }],
      },
    }
    for (const [, js] of html.matchAll(/<script>(.*?)<\/script>/gs)) {
      runInNewContext(js!, context)
    }
    assert.equal(await context.window.__MFILMORY_WEBP__, expected === 'webp')
    assert.equal(probes, userAgent.includes('ArkWeb/') ? 0 : 1)
    assert.deepEqual(requests, ['href', 'src'].map(attr => `${attr}=/thumbnails/photo.${expected}?v=1`))
  }
})

test('optional WebP RSS only changes local thumbnail enclosures and preserves the default feed', async (t) => {
  const dist = await mkdtemp(path.join(tmpdir(), 'webp-rss-'))
  t.after(() => rm(dist, { recursive: true, force: true }))
  const thumbs = path.join(dist, 'thumbnails')
  await mkdir(thumbs)
  const base = 'https://gallery.example/photos'
  const local = `<enclosure url="${base}/thumbnails/相册%201&amp;2.avif?v=1" type="image/avif" length="0" />`
  const other = local.replace('gallery.example', 'other.example')
  const feed = (enclosure: string) => `<rss><channel><link>${base}/</link>
    <item><guid>photo.avif</guid><description><![CDATA[${local}]]></description>
    <!-- ${local} -->${enclosure}</item>
    <item>${other}</item><item>${local.replace('/thumbnails/', '/originals/')}</item>
    <item><enclosure url="${base}/thumbnails/test.jpg" type="image/jpeg" length="0" /></item>
    </channel></rss>`
  const original = path.join(dist, 'feed.xml')
  const alternate = path.join(dist, 'feed-webp.xml')
  await writeFile(original, feed(local))
  await assert.rejects(writeWebpFeed(dist), /缺少 WebP 缩略图/)
  assert.deepEqual(await readdir(dist), ['feed.xml', 'thumbnails'])
  await writeFile(path.join(thumbs, '相册 1&2.webp'), 'webp')
  await writeWebpFeed(dist)
  assert.equal(await readFile(original, 'utf8'), feed(local))
  assert.equal(await readFile(alternate, 'utf8'), feed(local.replaceAll('avif', 'webp')))
})

test('WebP RSS rejects a missing channel URL or inconsistent AVIF MIME type', async (t) => {
  const dist = await mkdtemp(path.join(tmpdir(), 'webp-rss-'))
  t.after(() => rm(dist, { recursive: true, force: true }))
  const original = path.join(dist, 'feed.xml')
  await writeFile(original, '<rss><channel><item><link>https://example.com/p</link></item></channel></rss>')
  await assert.rejects(writeWebpFeed(dist), /缺少频道地址/)
  await mkdir(path.join(dist, 'thumbnails'))
  await writeFile(path.join(dist, 'thumbnails/a.webp'), 'webp')
  await writeFile(original, '<rss><channel><link>https://example.com</link><item><enclosure type="image/jpeg" url="https://example.com/thumbnails/a.avif" /></item></channel></rss>')
  await assert.rejects(writeWebpFeed(dist), /MIME/)
})
