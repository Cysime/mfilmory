import { readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

// Match the gallery's 10-bit 4:4:4 encoding. The probe never leaves the browser.
const probe = 'data:image/avif;base64,AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAAA+gABAAAAAAAAACUAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABhdjAxAAAAAA5waXRtAAAAAAABAAAAVmlwcnAAAAA4aXBjbwAAAAxhdjFDgSBCAAAAABRpc3BlAAAAAAAAAAgAAAAIAAAAEHBpeGkAAAAAAwoKCgAAABZpcG1hAAAAAAAAAAEAAQOBAgMAAAAtbWRhdBIACgg4CL9rAQ0GkDIXGUJjBMAANAAAkD+bDGFLLJbWEFSx+uA='

// Run before the app bundle. Only the fixed probe is embedded in the script;
// image URLs remain escaped HTML attributes, never JavaScript literals.
const selectFormat = String.raw`<script>
window.__MFILMORY_WEBP__ = new Promise(resolve => {
  if (/\bArkWeb\//i.test(navigator.userAgent)) return resolve(true)
  const image = new Image()
  image.onload = () => resolve(false)
  image.onerror = () => resolve(true)
  image.src = "${probe}"
})
</script>`

function activate(tag: 'img' | 'link', attr: 'src' | 'href') {
  return String.raw`<script>
window.__MFILMORY_WEBP__.then(webp => {
  for (const el of document.querySelectorAll('${tag}[data-gallery-url]')) {
    const url = el.getAttribute('data-gallery-url')
    el.setAttribute('${attr}', webp ? url.replace(/\.avif(?=[?#]|$)/, '.webp') : url)
    el.removeAttribute('data-gallery-url')
    if (el.nextElementSibling?.hasAttribute('data-gallery-static')) el.nextElementSibling.remove()
  }
})
</script>`
}

// A normal src/href would let the speculative scanner start AVIF requests
// before even a synchronous UA check. Only rewrite local gallery assets.
export function prepareFirstPaint(html: string) {
  const deferred = html.replace(/<(?:img|link)\b[^>]*>/gi, (tag) => {
    if (tag.startsWith('<link') && !tag.includes('as="image"')) {
      return tag
    }
    const pending = tag.replace(/ (?:src|href)="(\/(?:thumbnails|previews)\/[^"?#]+\.avif(?:[?#][^"]*)?)"/, ' data-gallery-url="$1"')
    if (pending === tag || !tag.startsWith('<img')) {
      return pending
    }
    const noScript = tag.replace(/( src="[^"?#]+)\.avif(?=["?#])/, '$1.webp')
    return `${pending}<noscript data-gallery-static>${noScript}</noscript>`
  })
  // The map skeleton has no photos, but client navigation still needs a choice.
  const page = deferred.replace('</head>', () => `${selectFormat}</head>`)
  if (!deferred.includes('data-gallery-url=')) {
    return page
  }
  return page
    .replace('</head>', () => `<style>img[data-gallery-url]{visibility:hidden}</style>${activate('link', 'href')}</head>`)
    .replace('</body>', () => `${activate('img', 'src')}</body>`)
}

export async function prepareStaticPages(dist: string) {
  const photos = path.join(dist, 'photos')
  const files = (await readdir(photos)).filter(file => file.endsWith('.html')).map(file => path.join(photos, file))
  for (const file of [path.join(dist, 'index.html'), path.join(dist, 'map.html'), ...files]) {
    const html = await readFile(file, 'utf8')
    const updated = prepareFirstPaint(html)
    if (updated !== html) {
      await writeFile(file, updated)
    }
  }
}
