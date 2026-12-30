/** The first `max` units of `text`, less the half character a cut can leave at the end. */
export function firstOf(text: string, max: number): string {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')
}

/** The last `max` units of `text`, less the half character a cut can leave at the start. */
export function lastOf(text: string, max: number): string {
  return text.slice(-max).replace(/^[\uDC00-\uDFFF]/, '')
}
