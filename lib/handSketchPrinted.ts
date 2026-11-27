/**
 * Whether a picture is a printed plan: an Encircle, DocuSketch or other floor plan exported or screenshotted, rather than
 * a photo of a drawing on paper (2026-11-27).
 *
 * The reader was left to say so ("kind": "blueprint"), and every printed-plan rule hung on it: traced, not asked about;
 * no windows; a door once. On the owner's own drop of his Encircle plan it said "hand", and the plan came out a
 * disaster: bent walls, rooms over each other, windows, questions. So the page decides, from the picture itself, before
 * anything is read: a plan made on a computer is mostly a few perfectly flat colours (its background, its fills), where
 * a phone photo of paper has light, shadow and grain in every pixel. Measured on his pictures as the page sends them:
 * exports and screenshots 77% to 91% in their three commonest colours, phone photos of sketches 6% to 8%.
 *
 * Pure and browser-free: given RGBA (or RGB) pixels.
 */

/** At or above this share of pixels in the three commonest colours, a picture is computer-made. */
export const PRINTED_FLAT_SHARE = 0.4;

/**
 * The share (0 to 1) of [pixels] in their three commonest colours, colours counted to 6 bits a channel so a JPEG's
 * slight wobble on a flat fill still counts as the one colour. Every [step]th pixel is looked at, which is plenty.
 */
export function flatColourShare(pixels: ArrayLike<number>, channels = 4, step = 3): number {
  const counts = new Map<number, number>();
  let n = 0;
  for (let i = 0; i + 2 < pixels.length; i += channels * step) {
    const key = (((pixels[i] as number) >> 2) << 12) | (((pixels[i + 1] as number) >> 2) << 6) | ((pixels[i + 2] as number) >> 2);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    n++;
  }
  if (n === 0) return 0;
  const top = [...counts.values()].sort((a, b) => b - a);
  return ((top[0] ?? 0) + (top[1] ?? 0) + (top[2] ?? 0)) / n;
}

/** Whether [pixels] look computer-made: a printed plan, to be traced as one. */
export function looksPrinted(pixels: ArrayLike<number>, channels = 4): boolean {
  return flatColourShare(pixels, channels) >= PRINTED_FLAT_SHARE;
}
