// An 8×8 opaque AVIF encoded with the same 10-bit 4:4:4 settings as the gallery.
const probe = 'data:image/avif;base64,AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAAA+gABAAAAAAAAACUAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABhdjAxAAAAAA5waXRtAAAAAAABAAAAVmlwcnAAAAA4aXBjbwAAAAxhdjFDgSBCAAAAABRpc3BlAAAAAAAAAAgAAAAIAAAAEHBpeGkAAAAAAwoKCgAAABZpcG1hAAAAAAAAAAEAAQOBAgMAAAAtbWRhdBIACgg4CL9rAQ0GkDIXGUJjBMAANAAAkD+bDGFLLJbWEFSx+uA='

export function needsWebp() {
  return new Promise<boolean>((resolve) => {
    const image = new Image()
    image.onload = () => resolve(false)
    image.onerror = () => resolve(true)
    image.src = probe
  })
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
