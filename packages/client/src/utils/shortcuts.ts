/**
 * Whether the event is a press of the given Latin letter, whatever the keyboard layout is.
 *
 * Layouts for non-Latin scripts report their own character, e.g. `л` for the `K` key with a
 * Russian layout, so the physical key is used for these. Latin layouts that move letters, such as
 * Dvorak, are matched by character only. With `Alt` the key types text, so there is no fallback.
 */
export function isLetterKey(event: KeyboardEvent, letter: string): boolean {
  if (event.key.toLowerCase() === letter) return true

  const isNonLatin = event.key.length === 1 && event.key.charCodeAt(0) > 127
  return isNonLatin && !event.altKey && event.code === `Key${letter.toUpperCase()}`
}
