/** The first `max` units of `text`, less the half character a cut can leave at the end. */
export function firstOf(text: string, max: number): string {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')
}

/** The last `max` units of `text`, less the half character a cut can leave at the start. */
export function lastOf(text: string, max: number): string {
  return text.slice(-max).replace(/^[\uDC00-\uDFFF]/, '')
}

/** The JSON of a request to a model, with every half character replaced by `�`. A strict model API refuses a
 *  request that holds one. `JSON.stringify` writes only a half character as `\ud…`, so a clean request is not walked. */
export function requestJson(body: unknown): string {
  const json = JSON.stringify(body)
  return /\\ud[89a-f]/.test(json)
    ? JSON.stringify(body, (_key, value) =>
        typeof value === 'string' ? value.toWellFormed() : value,
      )
    : json
}
