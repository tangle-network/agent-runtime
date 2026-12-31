/**
 * The ONE lint over model-authored source.
 *
 * Authored optimization strategies use this static contract lint. General Runtime code-mode
 * scripts execute in the isolated QuickJS/WASM engine instead of relying on source lint.
 *
 * A LINT, NOT A SANDBOX — it reads text and cannot constrain what running code does, and trivial
 * concatenation defeats any token match. Its only job is refusing the obvious escapes so a typo or
 * a lazy model does not run; it is never the security boundary. Isolation, where required, is the
 * execution boundary's job (a jailed runner, a sandboxed loader), never this check's.
 */
import { ValidationError } from '../errors'

interface AuthoredCodeOptions {
  /** The one import an authored module may have: this name, from this module, and no more. The
   *  default is no import at all. */
  readonly allowedImport?: { readonly name: string; readonly from: string }
  /** Names the refusal, e.g. `code mode (node-1)`. Defaults to `authored code`. */
  readonly context?: string
}

/** White space and comments, which may stand between any two tokens. */
const GAP = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\n\r\u2028\u2029]*(?=[\n\r\u2028\u2029]|$))*`
/** Where a statement can begin. An import or export declaration stands nowhere else. */
const START = String.raw`(?:^|[;}\n\r\u2028\u2029]|\*/)\s*`
const IMPORT = new RegExp(String.raw`${START}(import\b[^\n]{0,120})`)
const RE_EXPORT = new RegExp(
  String.raw`${START}(export\b${GAP}(?:type\b${GAP})?(?:\*|\{[\s\S]*?\}${GAP}from\b${GAP}['"]))`,
)

/** Refuse the obvious escapes in authored source. See the module doc for what this is NOT. */
export function assertAuthoredCode(code: string, options: AuthoredCodeOptions = {}): void {
  const context = options.context ?? 'authored code'
  const allowed = options.allowedImport
  // The allowed import is recognized only as it is written in the contract, without comments: a
  // comment could be read here and be code for the compiler. Every other one is looked for in the
  // whole text, strings and comments included, so none can hide in what looks like one.
  const rest = allowed
    ? code.replace(
        new RegExp(
          String.raw`${START}import\s*\{\s*${allowed.name}\s*,?\s*\}\s*from\s*(['"])${allowed.from}\1`,
        ),
        ';',
      )
    : code
  const foreign = IMPORT.exec(rest) ?? RE_EXPORT.exec(rest)
  if (foreign) {
    throw new ValidationError(
      `${context} rejected: foreign import — ${foreign[1]!.slice(0, 120)} (${
        allowed
          ? `the only import is { ${allowed.name} } from '${allowed.from}'`
          : 'no import is allowed here'
      })`,
    )
  }
  const banned: ReadonlyArray<readonly [RegExp, string]> = [
    [new RegExp(String.raw`\brequire\b${GAP}\(`), 'require()'],
    [new RegExp(String.raw`\bimport\b${GAP}\(`), 'dynamic import()'],
    [new RegExp(String.raw`\bimport\b${GAP}\.${GAP}(?:meta|source|defer)\b`), 'import.meta'],
    [/\beval\s*\(/, 'eval()'],
    [/new\s+Function\s*\(/, 'new Function()'],
    [/\bprocess\s*[.[]/, 'process access'],
    [/\bglobalThis\s*[.[]/, 'globalThis access'],
    [/\bfetch\s*\(/, 'network access'],
    [/child_process|node:fs|node:net|node:http|worker_threads/, 'node builtin access'],
  ]
  for (const [pattern, what] of banned) {
    if (pattern.test(code)) throw new ValidationError(`${context} rejected: ${what}`)
  }
}
