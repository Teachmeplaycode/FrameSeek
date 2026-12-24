import type { OnStep } from './importStep'

const LONG_SIDE = 2400 // px of a page photographed as a whole: small print is still read (the server works at 2200)
const LONG_SHOT_WIDTH = 1440 // px of a screenshot many screens long
const CANVAS = 16_000_000 // px: Safari gives an empty picture beyond about 16.7 million
const WORTH_IT = 700 * 1024 // a smaller file is on its way sooner than it is drawn again
/** What an iPhone's camera writes. Only Safari can open it, and hands a JPEG on. */
export const isHeic = (name: string) => /\.hei[cf]$/i.test(name)

/** A photo straight from a phone is 4 to 12 MB, of which reading its text needs a tenth. Anything that does
 *  not work out (an unknown format, too large for a canvas) is sent as it is. */
export async function shrinkPicture(file: File, onStep?: OnStep): Promise<File> {
  const heic = isHeic(file.name)
  if (!heic && (file.size < WORTH_IT || !/\.(jpe?g|png|webp|bmp)$/i.test(file.name)) || typeof createImageBitmap !== 'function') return file
  let picture: ImageBitmap | undefined
  try {
    onStep?.({ stage: 'shrink' })
    picture = await createImageBitmap(file, { imageOrientation: 'from-image' })
    const { width, height } = picture
    const long = Math.max(width, height) > 2.4 * Math.min(width, height)
    const scale = Math.min(1, long ? LONG_SHOT_WIDTH / Math.min(width, height) : LONG_SIDE / Math.max(width, height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(height * scale)
    const context = canvas.getContext('2d')
    if (!context || canvas.width * canvas.height > CANVAS) return file
    context.fillStyle = '#fff' // behind a transparent PNG
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.imageSmoothingQuality = 'high'
    context.drawImage(picture, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.86))
    canvas.width = canvas.height = 0 // Safari keeps the memory of a canvas until then
    if (!blob || blob.type !== 'image/jpeg' || !heic && blob.size > file.size * 0.8) return file
    return new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' })
  } catch {
    return file
  } finally {
    picture?.close()
  }
}
