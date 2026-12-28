declare global {
  interface Window {
    __MFILMORY_WEBP__?: Promise<boolean>
  }
}

export function needsWebp() {
  return window.__MFILMORY_WEBP__ ?? false
}

function webpUrl(url: string) {
  return url.replace(/^(\/(?:thumbnails|previews)\/[^?#]+)\.avif(?=[?#]|$)/, '$1.webp')
}

export function applyWebp(root: Element, photos: { thumbnailUrl: string, previewUrl?: string | null }[]) {
  for (const photo of photos) {
    photo.thumbnailUrl = webpUrl(photo.thumbnailUrl)
    if (photo.previewUrl) {
      photo.previewUrl = webpUrl(photo.previewUrl)
    }
  }
  // Hydration expects the existing SSG image attributes to match the client manifest.
  for (const image of root.querySelectorAll('img[src]')) {
    const src = image.getAttribute('src')!
    const replacement = webpUrl(src)
    if (src !== replacement) {
      image.setAttribute('src', replacement)
    }
  }
}
