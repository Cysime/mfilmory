import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { test } from 'node:test'

import { buildWithCache, resolveCacheBucket } from './cloudflare-build.js'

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
