import { readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

// Preserve the upstream feed byte-for-byte outside local thumbnail enclosures.
// Skip CDATA and comments so literal XML in captions is never treated as markup.
export async function writeWebpFeed(dist: string) {
  const xml = await readFile(path.join(dist, 'feed.xml'), 'utf8')
  const channel = xml.split('<item>', 1)[0]!
  const base = channel.match(/<link>([^<]+)<\/link>/)?.[1]
  if (!base) {
    throw new Error('feed.xml 缺少频道地址，请检查上游 RSS 输出格式')
  }
  const prefix = `${base.replace(/\/$/, '')}/thumbnails/`
  const thumbnails = new Set(await readdir(path.join(dist, 'thumbnails')))
  let converted = 0
  const result = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<enclosure\s[^>]*>/g, (tag) => {
    if (!tag.startsWith('<enclosure')) {
      return tag
    }
    const url = tag.match(/\surl="([^"]+)"/)?.[1]
    if (!url?.startsWith(prefix)) {
      return tag
    }
    const name = url.slice(prefix.length).split(/[?#]/, 1)[0]!
    if (!name.endsWith('.avif')) {
      return tag
    }
    const webp = `${name.slice(0, -5)}.webp`
    const file = webp
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', '\'')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&')
    if (!thumbnails.has(file) && !thumbnails.has(decodeURIComponent(file))) {
      throw new Error(`RSS 缺少 WebP 缩略图：${file}`)
    }
    if (!/\stype="image\/avif"/.test(tag)) {
      throw new Error(`RSS 缩略图 MIME 类型异常：${name}`)
    }
    converted++
    return tag.replace(/(\surl="[^"?#]*)\.avif(?=["?#])/, '$1.webp')
      .replace(/\stype="image\/avif"/, ' type="image/webp"')
  })
  await writeFile(path.join(dist, 'feed-webp.xml'), result)
  console.info(`[RSS] feed-webp.xml 已转换 ${converted} 张 WebP 缩略图`)
}
