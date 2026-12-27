#!/usr/bin/env node
/**
 * Record - and hold to - the symbols each published entry point exports, and
 * the shape of each one.
 *
 * Reads the BUILT declaration files, because those are what npm puts in the
 * tarball and what a consumer's compiler reads. Source is not consulted: a
 * symbol that source exports but the build drops is not on the surface, and the
 * defect being closed is about what a consumer can actually resolve.
 *
 * The shape is a digest over the declaration a consumer compiles against, taken
 * so that only a consumer-visible edit moves it:
 *
 *   - comments are removed, so a doc edit moves nothing;
 *   - whitespace outside literals is collapsed, so a formatting change moves nothing;
 *   - the declaration's own local name is blanked and every type reference is
 *     rewritten to a stable token, so the private names a bundler invents when
 *     two modules declare the same identifier move nothing;
 *   - a reference to a symbol this package exports contributes that symbol's
 *     PUBLIC NAME, so an edit is reported once, on the record line of the
 *     symbol that actually changed, and not on every symbol reaching it;
 *   - a reference to a symbol re-exported from a dependency contributes the
 *     dependency and the name, never that dependency's structure: it moves with
 *     the dependency range, which the manifest half of the check already gates;
 *   - a reference to a symbol this package declares but does not export
 *     contributes that declaration's own digest, because no record line would
 *     otherwise state that it moved.
 *
 * Each shape that can be split also records its parts (`partsOfOrigin`), from
 * which `classifyShapeChange` in `lib/api-surface.mjs` tells an additive shape
 * change from a breaking one.
 *
 * The parser is `oxc-parser`, not the TypeScript compiler API, and that is a
 * requirement rather than a preference. This repository set spans TypeScript 6
 * and TypeScript 7, and TypeScript 7 ships no JavaScript compiler API at all —
 * `ts.createProgram` is undefined there. A checker-based extractor would work
 * in one repository and have to be rewritten in the others, which is how copies
 * of one rule end up with a different bug each. `oxc-parser` presents
 * the same API on every repository and parses the declaration dialect the
 * build already emits through the same parser family.
 *
 * Usage:
 *   node scripts/check-api-surface.mjs [--write] [packageDirectory...]
 *   API_SURFACE_ROOT          repository to inspect (default: this repo)
 *   API_SURFACE_DEPENDENCIES  directory where a dependency not installed beside the package is
 *                             fetched, so heritage from it can be read (release admission sets it)
 *
 * Default package directory is the repository root. `--write` regenerates the
 * records; without it the command compares and fails on any difference.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSync } from 'oxc-parser'
import {
  compareSurfaces,
  formatSurface,
  relativeToRoot,
  resolveExportEntries,
  surfaceRecordPath,
} from './lib/api-surface.mjs'

const repoRoot = resolve(
  process.env.API_SURFACE_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), '..'),
)

const args = process.argv.slice(2)
const write = args.includes('--write')
const requireRecord = args.includes('--record')
const packageDirectories = args.filter((argument) => !argument.startsWith('--'))
if (packageDirectories.length === 0) packageDirectories.push('.')

/** One declaration inventory owns both recognition and its exported kind. */
const DECLARATION_KINDS = {
  TSInterfaceDeclaration: 'type', TSTypeAliasDeclaration: 'type', ClassDeclaration: 'value',
  FunctionDeclaration: 'value', TSDeclareFunction: 'value', TSEnumDeclaration: 'value',
  TSModuleDeclaration: 'value', VariableDeclaration: 'value',
}

const declaredNames = (node) => {
  const variable = node.type === 'VariableDeclaration'
  const identifiers = variable ? node.declarations.map((declarator) => declarator.id) : [node.id]
  // A destructuring pattern carries no single name. It cannot appear in a
  // declaration file, so reaching here means the parse is not what this
  // reader assumes — refuse it rather than record a key of `undefined`.
  return identifiers.map((identifier) => {
    if (identifier?.type === 'Identifier' || identifier?.type === 'Literal') return nameOf(identifier)
    throw new Error(`cannot read the exported name of a ${variable ? 'variable declarator' : node.type} (${identifier?.type})`)
  })
}

/** The name a specifier or module-export node states, written bare or quoted. */
const nameOf = (node) => (node.type === 'Identifier' ? node.name : node.value)

/**
 * Resolve a relative specifier written with the runtime extension back to the
 * declaration file that states its types, the way a bundler-mode compiler does.
 */
const resolveRelativeDeclaration = (fromFile, specifier) => {
  const base = resolve(dirname(fromFile), specifier)
  const candidates = [
    base.replace(/\.m?js$/, '.d.ts'),
    base.replace(/\.m?js$/, '.d.mts'),
    `${base}.d.ts`,
    base,
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`cannot resolve "${specifier}" from ${fromFile} to a declaration file`)
}

/**
 * One declaration file, read once: the bindings it imports, the declarations it
 * states, and the names it exports. A name is followed through these three maps
 * until it reaches the declaration a consumer's compiler would land on.
 *
 * `declarations` holds a LIST per name, because an overloaded function is
 * several declarations under one name and all of them are the shape.
 */
const readModule = (file, modules) => {
  const memoized = modules.get(file)
  if (memoized !== undefined) return memoized
  const source = readFileSync(file, 'utf8')
  const parsed = parseSync(file, source, { lang: 'dts' })
  if (parsed.errors.length > 0) {
    throw new Error(`${file} failed to parse: ${parsed.errors[0].message}`)
  }
  const imports = new Map()
  const declarations = new Map()
  const exported = new Map()
  const starSources = []
  const declare = (node) => {
    for (const name of declaredNames(node)) {
      declarations.set(name, [...(declarations.get(name) ?? []), node])
    }
  }
  for (const node of parsed.program.body) {
    const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : node
    if (declaration && Object.hasOwn(DECLARATION_KINDS, declaration.type)) {
      declare(declaration)
      if (node.type === 'ExportNamedDeclaration')
        for (const name of declaredNames(declaration))
          exported.set(name, { local: name, kind: DECLARATION_KINDS[declaration.type], source: null })
      continue
    }
    switch (node.type) {
      case 'ImportDeclaration':
        for (const specifier of node.specifiers) {
          // A default or namespace import binds no single exported name, so it
          // cannot be followed to one declaration.
          if (specifier.type !== 'ImportSpecifier') continue
          imports.set(specifier.local.name, {
            source: node.source.value,
            name: nameOf(specifier.imported),
          })
        }
        break
      case 'ExportNamedDeclaration': {
        if (node.declaration) throw new Error(`unhandled exported declaration node ${node.declaration.type}`)
        for (const specifier of node.specifiers) {
          // `export type { A }` marks the statement; `export { type A }` marks
          // the specifier. Either one makes the name type-only.
          const typeOnly = node.exportKind === 'type' || specifier.exportKind === 'type'
          exported.set(nameOf(specifier.exported), {
            local: nameOf(specifier.local),
            kind: typeOnly ? 'type' : 'value',
            source: node.source?.value ?? null,
          })
        }
        break
      }
      case 'ExportAllDeclaration': {
        const specifier = node.source.value
        if (!specifier.startsWith('.')) {
          throw new Error(
            `${file} re-exports all of "${specifier}", which is outside this package. ` +
              'The surface record cannot state symbols it cannot read; ' +
              'name the re-exported symbols explicitly instead.',
          )
        }
        if (node.exported) {
          exported.set(nameOf(node.exported), {
            local: null,
            kind: 'value',
            source: specifier,
            namespace: true,
          })
          break
        }
        starSources.push({ source: specifier, typeOnly: node.exportKind === 'type' })
        break
      }
      case 'ExportDefaultDeclaration':
        exported.set('default', {
          local: node.declaration?.type === 'Identifier' ? node.declaration.name : null,
          kind: 'value',
          source: null,
          node: node.declaration,
        })
        break
      default:
        throw new Error(`${file} uses unhandled export form ${node.type}`)
    }
  }
  const module = {
    file,
    source,
    comments: parsed.comments,
    imports,
    declarations,
    exported,
    starSources,
    importsReturnType: parsed.program.body.some((node) => node.type === 'ImportDeclaration' &&
      node.specifiers.some((specifier) => specifier.local.name === 'ReturnType')),
  }
  modules.set(file, module)
  return module
}

/** Where a name in `file`'s scope was declared, or `null` when nothing states it. */
const resolveBinding = (file, name, ctx) => {
  const module = readModule(file, ctx.modules)
  if (module.declarations.has(name)) return { file, name }
  const imported = module.imports.get(name)
  if (imported === undefined) return null
  if (!imported.source.startsWith('.')) {
    return { external: imported.source, name: imported.name }
  }
  return resolveExport(resolveRelativeDeclaration(file, imported.source), imported.name, ctx)
}

/** Where the symbol `file` exports under `name` was declared. */
const resolveExport = (file, name, ctx, visiting = new Set()) => {
  const key = `${file} ${name}`
  if (visiting.has(key)) return null
  visiting.add(key)
  const module = readModule(file, ctx.modules)
  const record = module.exported.get(name)
  if (record !== undefined) {
    if (record.namespace) return { namespace: resolveRelativeDeclaration(file, record.source) }
    if (record.source !== null) {
      if (!record.source.startsWith('.')) return { external: record.source, name: record.local }
      const target = resolveRelativeDeclaration(file, record.source)
      return resolveExport(target, record.local, ctx, visiting)
    }
    if (record.local === null) return record.node ? { file, node: record.node } : null
    return resolveBinding(file, record.local, ctx)
  }
  for (const star of module.starSources) {
    const found = resolveExport(resolveRelativeDeclaration(file, star.source), name, ctx, visiting)
    if (found !== null) return found
  }
  return null
}

/**
 * Every symbol `file` exports, name to kind and to the declaration behind it.
 * Follows `export * from` into the chunk files the build splits declarations
 * across, because those re-exports are what a consumer's entry point actually
 * resolves through.
 */
const exportsOfFile = (file, ctx, visiting = new Set()) => {
  const memoized = ctx.exports.get(file)
  if (memoized !== undefined) return memoized
  if (visiting.has(file)) return new Map()
  visiting.add(file)
  const module = readModule(file, ctx.modules)
  const names = new Map()
  for (const star of module.starSources) {
    const target = resolveRelativeDeclaration(file, star.source)
    for (const [name, record] of exportsOfFile(target, ctx, visiting)) {
      names.set(name, { kind: star.typeOnly ? 'type' : record.kind, origin: record.origin })
    }
  }
  for (const [name, record] of module.exported) {
    names.set(name, { kind: record.kind, origin: resolveExport(file, name, ctx) })
  }
  visiting.delete(file)
  ctx.exports.set(file, names)
  return names
}

/** A dependency that could not be read from the registry: admission stops rather than guess. */
class DependencyUnavailable extends Error {}

const npmJson = (args) => {
  try {
    const output = execFileSync('npm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }).trim()
    return output === '' ? null : JSON.parse(output)
  } catch (error) {
    if (/E404/.test(String(error.stderr))) return null
    throw new DependencyUnavailable(`npm ${args.join(' ')} failed: ${String(error.stderr || error.message).trim()}`)
  }
}

/**
 * The newest version of `name` that the manifest's one stated range admits, fetched with
 * `npm pack` (which runs no package code) into `cache`. Within one release line a member is only
 * ever added, so that version names every member any admitted version names. A range spanning
 * lines, stated differently in two fields, or not resolving through the registry gives `null`.
 */
const fetchDependency = (name, manifest, cache) => {
  const ranges = new Set(['dependencies', 'peerDependencies', 'optionalDependencies']
    .map((field) => manifest[field]?.[name]).filter((range) => range !== undefined))
  if (ranges.size !== 1) return null
  const [range] = ranges
  if (typeof range !== 'string' || /^[a-z]+:/i.test(range) || range.includes('/')) return null
  const matches = [npmJson(['view', `${name}@${range}`, 'version', '--json'])].flat()
    .map((version) => /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version))?.slice(1).map(Number)).filter(Boolean)
  if (matches.length === 0) return null
  const cutoff = process.env.API_SURFACE_DEPENDENCY_CUTOFF
  // npm view lists every match even with --before. Intersect npm's matches with its publish times.
  const times = cutoff ? npmJson(['view', name, 'time', '--json']) : undefined
  const versions = cutoff ? matches.filter((parts) => Date.parse(times?.[parts.join('.')]) <= Date.parse(cutoff)) : matches
  if (versions.length === 0) throw new DependencyUnavailable(`no ${name}@${range} published by ${cutoff}`)
  if (new Set(versions.map(([major, minor]) => (major >= 1 ? `${major}` : `0.${minor}`))).size !== 1) return null
  const version = versions.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]).at(-1).join('.')
  const directory = join(cache, `${name.replace('/', '+')}@${version}`)
  if (!existsSync(join(directory, 'package', 'package.json'))) {
    mkdirSync(directory, { recursive: true })
    let tarball
    try {
      tarball = execFileSync('npm', ['pack', `${name}@${version}`, '--pack-destination', directory, '--silent'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }).trim().split('\n').at(-1)
    } catch (error) {
      throw new DependencyUnavailable(`npm pack ${name}@${version} failed: ${String(error.stderr || error.message).trim()}`)
    }
    execFileSync('tar', ['-xzf', join(directory, tarball), '-C', directory])
  }
  return join(directory, 'package')
}

/**
 * Where a dependency's declarations are read: a copy installed under the inspected package, else,
 * when `API_SURFACE_DEPENDENCIES` names a directory, a fetched one. `null` leaves it unread.
 */
const dependencyRoot = (name, ctx) => {
  if (ctx.dependencies.has(name)) return ctx.dependencies.get(name)
  let root = null
  for (let directory = ctx.packageDir; ; directory = dirname(directory)) {
    const installed = join(directory, 'node_modules', name)
    if (existsSync(join(installed, 'package.json'))) {
      root = installed
      break
    }
    if (directory === repoRoot || dirname(directory) === directory) break
  }
  const cache = process.env.API_SURFACE_DEPENDENCIES
  if (root === null && cache) root = fetchDependency(name, ctx.manifest, resolve(cache))
  ctx.dependencies.set(name, root)
  return root
}

/** The declaration a dependency's entry point `specifier` exports as `name`, or `null`. */
const dependencyOrigin = (specifier, name, ctx) => {
  const segments = specifier.split('/')
  const packageName = segments.slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
  const subpath = ['.', ...segments.slice(packageName.split('/').length)].join('/')
  const root = dependencyRoot(packageName, ctx)
  if (root === null) return null
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const types = manifest.types ?? manifest.typings
  const entries = manifest.exports !== undefined ? resolveExportEntries(manifest, root).entries
    : subpath === '.' && types ? [{ subpath, file: resolve(root, types) }] : []
  const entry = entries.find((item) => item.subpath === subpath)
  if (entry === undefined || !existsSync(entry.file)) return null
  const origin = resolveExport(entry.file, name, ctx)
  return origin?.file !== undefined && origin.name !== undefined ? origin : null
}

const REFERENCE_FIELDS = {
  ClassDeclaration: 'superClass', TSTypeReference: 'typeName', TSTypeQuery: 'exprName',
  TSInterfaceHeritage: 'expression', TSClassImplements: 'expression',
}

/** References to resolve, and literal spans whose whitespace is part of the type. */
const declarationParts = (node) => {
  const references = []
  const literals = []
  const leftmost = (name) => {
    let current = name
    while (current?.type === 'TSQualifiedName' || current?.type === 'MemberExpression') {
      current = current.type === 'TSQualifiedName' ? current.left : current.object
    }
    return current?.type === 'Identifier' ? current : null
  }
  const take = (identifier) => {
    if (identifier !== null) references.push(identifier)
  }
  const visit = (value) => {
    if (value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const element of value) visit(element)
      return
    }
    if (value.type === 'Literal' || value.type === 'TemplateElement') literals.push(value)
    const field = REFERENCE_FIELDS[value.type]
    if (field !== undefined) take(leftmost(value[field]))
    for (const key of Object.keys(value)) {
      if (key === 'type' || key === 'start' || key === 'end') continue
      visit(value[key])
    }
  }
  visit(node)
  return { references, literals }
}

const originKey = (origin) => {
  if (origin === null) return null
  if (origin.external !== undefined) return `external ${origin.external} ${origin.name}`
  if (origin.namespace !== undefined) return `namespace ${origin.namespace}`
  return `${origin.file} ${origin.name ?? 'default'}`
}

const digestOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12)

/**
 * The declaration as the shape comparison reads it: no comments, no private
 * naming, non-literal whitespace collapsed, and every reference replaced by a token
 * that does not move when the bundler renames what it emits.
 */
const normalizedDeclaration = (module, node, selfName, ctx, inlining) => {
  const edits = []
  const blankSelf = (identifier) => {
    if (identifier?.type === 'Identifier' && identifier.name === selfName) {
      edits.push({ start: identifier.start, end: identifier.end, text: '#self' })
    }
  }
  if (node.type === 'VariableDeclaration') {
    for (const declarator of node.declarations) blankSelf(declarator.id)
  } else blankSelf(node.id)
  for (const comment of module.comments) {
    if (comment.start >= node.start && comment.end <= node.end) {
      edits.push({ start: comment.start, end: comment.end, text: ' ' })
    }
  }
  const { references, literals } = declarationParts(node)
  for (const literal of literals) {
    edits.push({
      start: literal.start,
      end: literal.end,
      text: module.source.slice(literal.start, literal.end),
      literal: true,
    })
  }
  for (const reference of references) {
    const token = referenceToken(module, reference.name, selfName, ctx, inlining)
    if (token === null) continue
    edits.push({ start: reference.start, end: reference.end, text: token })
  }
  edits.sort((left, right) => left.start - right.start)
  const parts = []
  let text = ''
  let cursor = node.start
  for (const edit of edits) {
    if (edit.start < cursor) continue
    text += module.source.slice(cursor, edit.start)
    if (edit.literal) {
      parts.push(text.replace(/\s+/g, ' '), edit.text)
      text = ''
    } else text += edit.text
    cursor = edit.end
  }
  text += module.source.slice(cursor, node.end)
  parts.push(text.replace(/\s+/g, ' '))
  return parts.join('').trim()
}

/**
 * What one type reference contributes to the shape.
 *
 * A symbol the package exports contributes its PUBLIC NAME, so a change to it
 * is reported once, on its own record line, instead of on every symbol that can
 * reach it. A symbol re-exported from a dependency contributes that dependency
 * and name: its structure is owned there and moves with the dependency range,
 * which the manifest half of the check already gates. A symbol the package
 * declares without exporting contributes its own digest, because nothing else
 * would ever state that it moved. Anything else — a global, a lib type, a type
 * parameter — keeps the text it is written with.
 */
const referenceToken = (module, name, selfName, ctx, inlining) => {
  if (name === selfName) return '#self'
  const origin = resolveBinding(module.file, name, ctx)
  if (origin === null) return null
  if (origin.external !== undefined) return `#${origin.external}:${origin.name}`
  const published = ctx.publicNames.get(originKey(origin))
  if (published !== undefined) return `#${published}`
  const key = originKey(origin)
  if (inlining.has(key)) return '#recursive'
  return `#${shapeOfOrigin(origin, ctx, new Set([...inlining, key]))}`
}

/** The digest a surface record states for one exported symbol. */
const shapeOfOrigin = (origin, ctx, inlining = new Set()) => {
  if (origin === null) {
    throw new Error('an export resolved to no declaration, so its shape cannot be stated')
  }
  if (origin.external !== undefined) return digestOf(`${origin.external}:${origin.name}`)
  if (origin.namespace !== undefined) {
    const members = exportsOfFile(origin.namespace, ctx)
    const lines = [...members]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, record]) => `${name} ${record.kind} ${shapeOfOrigin(record.origin, ctx)}`)
    return digestOf(lines.join('\n'))
  }
  const key = originKey(origin)
  const cached = inlining.size === 0 ? ctx.shapes.get(key) : undefined
  if (cached !== undefined) return cached
  const module = readModule(origin.file, ctx.modules)
  const nodes = origin.node ? [origin.node] : module.declarations.get(origin.name)
  if (nodes === undefined) {
    throw new Error(`${origin.file} states no declaration for "${origin.name}"`)
  }
  const digest = digestOf(
    nodes.map((node) => normalizedDeclaration(module, node, origin.name ?? null, ctx, inlining)).join('\n'),
  )
  if (inlining.size === 0) ctx.shapes.set(key, digest)
  return digest
}

const unwrap = (type) => (type?.type === 'TSParenthesizedType' ? unwrap(type.typeAnnotation) : type)

// Pick's exact key set lets own members be compared without expanding the generic parent.
const literalKeys = (type, file, ctx, names = new Set()) => {
  type = unwrap(type)
  if (type?.type === 'TSLiteralType' && typeof type.literal.value === 'string') return [type.literal.value]
  const list = type?.type === 'TSUnionType' ? type.types
    : type?.type === 'TSTupleType' ? type.elementTypes : null
  if (list) {
    const keys = list.map((item) => literalKeys(item, file, ctx, names))
    return keys.every((item) => item !== null) ? keys.flat() : null
  }
  if (type?.type === 'TSTypeOperator' && type.operator === 'readonly') return literalKeys(type.typeAnnotation, file, ctx, names)
  if (type?.type === 'TSTypeReference' && type.typeName.type === 'Identifier' &&
      type.typeName.name === 'Exclude' && resolveBinding(file, 'Exclude', ctx) === null &&
      type.typeArguments?.params.length === 2) {
    const all = literalKeys(type.typeArguments.params[0], file, ctx, names)
    const removed = literalKeys(type.typeArguments.params[1], file, ctx, names)
    return all && removed ? all.filter((key) => !removed.includes(key)) : null
  }
  const query = type?.type === 'TSIndexedAccessType' && type.indexType.type === 'TSNumberKeyword'
    ? unwrap(type.objectType) : null
  const name = query?.type === 'TSTypeQuery' ? query.exprName
    : type?.type === 'TSTypeReference' && !type.typeArguments ? type.typeName : null
  if (name?.type !== 'Identifier' || names.size >= 64) return null
  const target = resolveBinding(file, name.name, ctx)
  if (!target?.file || names.has(originKey(target))) return null
  const nodes = readModule(target.file, ctx.modules).declarations.get(target.name)
  if (nodes?.length !== 1) return null
  const node = nodes[0]
  const annotation = query ? node.type === 'VariableDeclaration' && node.kind === 'const' && node.declarations.length === 1 && node.declarations[0].id.typeAnnotation?.typeAnnotation
    : node.type === 'TSTypeAliasDeclaration' && node.typeAnnotation
  return annotation ? literalKeys(annotation, target.file, ctx, new Set([...names, originKey(target)])) : null
}

// The member names a heritage clause makes an interface inherit, read through `Omit`, `Pick`,
// plain aliases, intersections and interfaces, local or in a dependency; each dependency
// declaration read is pushed onto `reached`. An index signature, a computed key, a generic alias
// or anything else whose names are not stated gives `null`.
const statedNames = (members) => members.every((member) =>
  (member.type === 'TSPropertySignature' || (member.type === 'TSMethodSignature' && member.kind === 'method')) &&
  !member.computed && (member.key.type === 'Identifier' || typeof member.key.value === 'string'))
  ? members.map((member) => (member.key.type === 'Identifier' ? member.key.name : member.key.value)) : null

// ReturnType<typeof factory>['key'] exposes just one value. Read it only when
// every constituent states its keys and exactly one supplies a single callable.
const projectedCallable = (type, module, ctx) => {
  if (type?.type !== 'TSIndexedAccessType' || type.indexType.type !== 'TSLiteralType') return null
  const key = type.indexType.literal.value
  const result = type.objectType
  if (typeof key !== 'string' || result.type !== 'TSTypeReference' ||
      result.typeName.type !== 'Identifier' || result.typeName.name !== 'ReturnType' ||
      result.typeArguments?.params.length !== 1 || module.importsReturnType ||
      module.declarations.has('ReturnType')) return null
  const [query] = result.typeArguments.params
  if (query.type !== 'TSTypeQuery' || query.typeArguments || query.exprName.type !== 'Identifier') return null
  const factories = module.declarations.get(query.exprName.name)
  if (factories?.length !== 1) return null
  const [factory] = factories
  if (factory.type !== 'TSDeclareFunction' || factory.typeParameters || !factory.returnType) return null
  const returned = unwrap(factory.returnType.typeAnnotation)
  let signature = null
  const seen = new Set()
  for (const part of returned.type === 'TSIntersectionType' ? returned.types : [returned]) {
    const item = unwrap(part)
    let owner = module
    let members
    if (item.type === 'TSTypeLiteral') members = item.members
    else {
      if (item.type !== 'TSTypeReference' || item.typeArguments || item.typeName.type !== 'Identifier') return null
      const target = resolveBinding(module.file, item.typeName.name, ctx)
      if (!target?.file) return null
      owner = readModule(target.file, ctx.modules)
      const nodes = owner.declarations.get(target.name)
      if (nodes?.length !== 1) return null
      const [node] = nodes
      if (node.type !== 'TSInterfaceDeclaration' || node.typeParameters || node.extends?.length) return null
      members = node.body.body
    }
    const names = statedNames(members)
    if (!names) return null
    for (const [index, name] of names.entries()) {
      // Conflicting discriminants elsewhere can reduce the entire intersection to never.
      if (seen.has(name)) return null
      seen.add(name)
      if (name !== key) continue
      const member = members[index]
      if (member.optional ||
          (member.type !== 'TSMethodSignature' && unwrap(member.typeAnnotation?.typeAnnotation)?.type !== 'TSFunctionType')) return null
      // A polymorphic this can depend on the unselected members.
      if (/\bthis\b/.test(owner.source.slice(member.start, member.end))) return null
      signature = normalizedDeclaration(owner, member, null, ctx, new Set())
    }
  }
  if (signature === null) return null
  // A result signature can query a factory parameter with typeof.
  const params = factory.params.map((param) => normalizedDeclaration(module, param, null, ctx, new Set()))
  return digestOf(JSON.stringify(['projected callable', ...params, signature]))
}

const typeNames = (type, file, ctx, reached, depth) => {
  type = unwrap(type)
  if (type?.type === 'TSTypeLiteral') return statedNames(type.members)
  if (type?.type === 'TSIntersectionType') {
    const names = type.types.map((member) => typeNames(member, file, ctx, reached, depth + 1))
    return names.every((item) => item !== null) ? [...new Set(names.flat())] : null
  }
  return type?.type === 'TSTypeReference' && type.typeName.type === 'Identifier'
    ? heritageNames(type.typeName.name, type.typeArguments, file, ctx, reached, depth + 1) : null
}
const heritageNames = (name, typeArguments, file, ctx, reached, depth) => {
  if (depth > 16) return null
  const params = typeArguments?.params ?? []
  let target = resolveBinding(file, name, ctx)
  if (target === null && name === 'Omit' && params.length === 2) {
    const names = typeNames(params[0], file, ctx, reached, depth + 1)
    const removed = literalKeys(params[1], file, ctx)
    return names && removed ? names.filter((key) => !removed.includes(key)) : null
  }
  if (target === null && name === 'Pick' && params.length === 2) return literalKeys(params[1], file, ctx)
  if (target?.external !== undefined) {
    target = dependencyOrigin(target.external, target.name, ctx)
    if (target !== null) reached.push(target)
  }
  if (target?.file === undefined || target.name === undefined) return null
  const nodes = readModule(target.file, ctx.modules).declarations.get(target.name)
  if (nodes?.length !== 1) return null
  const [base] = nodes
  if (base.type === 'TSInterfaceDeclaration') {
    const inherited = (base.extends ?? []).map((parent) => parent.expression.type === 'Identifier'
      ? heritageNames(parent.expression.name, parent.typeArguments, target.file, ctx, reached, depth + 1) : null)
    const own = statedNames(base.body.body)
    return own && inherited.every((item) => item !== null) ? [...new Set([...own, ...inherited.flat()])] : null
  }
  // A generic alias can compute its keys from its arguments, so only a plain one is read.
  return base.type === 'TSTypeAliasDeclaration' && !base.typeParameters && params.length === 0
    ? typeNames(base.typeAnnotation, target.file, ctx, reached, depth + 1) : null
}

/**
 * What a heritage clause makes an interface inherit: its member names (`keys`) and the digests of
 * the dependency declarations they were read from (`reached`), or `null` when they cannot be read.
 */
const heritageOf = (parent, file, ctx) => {
  if (parent.expression.type !== 'Identifier') return null
  const reached = []
  try {
    const keys = heritageNames(parent.expression.name, parent.typeArguments, file, ctx, reached, 0)
    return keys === null ? null : { keys, reached: reached.map((origin) => shapeOfOrigin(origin, ctx)) }
  } catch (error) {
    if (error instanceof DependencyUnavailable) throw error
    return null
  }
}

/**
 * The parts of one exported declaration a consumer depends on separately, so
 * the comparison can tell an added optional member from a removed one. A part
 * is its digest, `[digest, parts]` when it has parts of its own, or `1` when
 * its key already carries its digest. Keys:
 *
 *   `name` `name?` `readonly name`  a property     `name()` `name?()`  a method
 *   `(0)` `(1?)` `(...2)` `this`    a parameter    `=>`  the return type
 *   `|<digest>` or `|tag:...` a union variant, an untagged one with its parts when it has them;
 *   `&<digest>` an opaque intersection member or `Pick` projection
 *   `@0` `@1`    a signature of a function value         `<>` type parameters
 *   `Promise<>`  the value of a `Promise`; `~readonly-array` the element of a readonly array
 *   `~readonly` the fields of a Readonly object literal
 *   `~form`     completely accounted declaration kind; private heritage is flattened
 *   `~call` an interface's call signature; `~<digest>` any other member (index, construct, accessor)
 *
 * Unsupported, cyclic or ambiguous declarations stay opaque. Only bounded local
 * non-generic aliases, private heritage and intersection members, and exact mutable const maps expand.
 * An interface keeps its own members beside a heritage clause whose inherited member names can be
 * read, from a dependency's declarations too; `extends <n>` binds the clause and what it reached.
 */
const partsOfOrigin = (origin, ctx, visiting = new Set(), mutable = false) => {
  if (origin?.file === undefined || origin.name === undefined) return null
  const key = originKey(origin)
  if (visiting.has(key) || visiting.size >= 64) return null
  const seen = new Set([...visiting, key])
  const module = readModule(origin.file, ctx.modules)
  const nodes = module.declarations.get(origin.name)
  // A part is only ever compared with the same part of one other version, so a
  // shorter digest keeps the record small without a meaningful collision risk.
  const digest = (node) => digestOf(
    node.type === 'TSLiteralType' && typeof node.literal.value === 'string'
      ? JSON.stringify(node.literal.value) : normalizedDeclaration(module, node, origin.name, ctx, new Set()),
  ).slice(0, 8)
  const localParts = (name, projection = false) => {
    if (name?.type !== 'Identifier') return null
    const target = resolveBinding(module.file, name.name, ctx)
    if (!projection && ctx.publicNames.has(originKey(target))) return null
    const parts = partsOfOrigin(target, ctx, seen, projection)
    if (parts === null || '<>' in parts) return null
    const { '~form': _form, ...body } = parts
    return body
  }
  // A shadowing member stays opaque: an optional redeclaration could narrow an inherited value.
  const typePart = (type) => {
    const parts = typeParts(unwrap(type))
    return parts === null ? digest(unwrap(type)) : [digest(unwrap(type)), parts]
  }
  const functionParts = (node) => {
    if (node.params.some((param) => param.decorators?.length)) return null
    const parts = {}
    if (node.typeParameters) parts['<>'] = digest(node.typeParameters)
    let position = 0
    for (const param of node.params) {
      const annotation = param.typeAnnotation?.typeAnnotation
      const key =
        param.type === 'TSThisParameter' || param.name === 'this'
          ? 'this'
          : param.type === 'RestElement'
            ? `(...${position++})`
            : `(${position++}${param.optional ? '?' : ''})`
      parts[key] = annotation ? typePart(annotation) : digest(param)
    }
    if (node.returnType) parts['=>'] = typePart(node.returnType.typeAnnotation)
    return parts
  }
  const memberName = (member) => member.computed || !member.key ? undefined
    : member.key.type === 'Identifier' ? member.key.name : JSON.stringify(String(member.key.value))
  const isPick = (type) => type.type === 'TSTypeReference' && type.typeName.type === 'Identifier' &&
    type.typeName.name === 'Pick' && resolveBinding(module.file, 'Pick', ctx) === null &&
    type.typeArguments?.params.length === 2
  // An optional redeclaration can narrow a field the projection already supplies.
  const disjointPickMembers = (members, projection) => {
    const names = literalKeys(projection.typeArguments.params[1], module.file, ctx)
    if (names === null) return false
    const used = new Set(names)
    for (const member of members) {
      if (member === projection) continue
      if (member.type !== 'TSTypeLiteral') return false
      for (const field of member.members) {
        if (field.type !== 'TSPropertySignature' || field.computed) return false
        const name = field.key.type === 'Identifier' ? field.key.name : String(field.key.value)
        if (used.has(name)) return false
        used.add(name)
      }
    }
    return true
  }
  const memberParts = (members, parts, projectCallables = false) => {
    for (const member of members) {
      // A quoted key (`'@id'`) is written as JSON so it never reads as a structural key.
      const name = memberName(member)
      let key = null
      if (name !== undefined && member.type === 'TSPropertySignature') {
        key = `${member.readonly ? 'readonly ' : ''}${name}${member.optional ? '?' : ''}`
      } else if (name !== undefined && member.type === 'TSMethodSignature' && member.kind === 'method') {
        key = `${name}${member.optional ? '?' : ''}()`
      } else if (member.type === 'TSCallSignatureDeclaration') key = '~call'
      if (key === null || key in parts) {
        parts[`~${digest(member)}`] = 1
      } else if (member.type !== 'TSPropertySignature') {
        parts[key] = [digest(member), functionParts(member)]
      } else {
        const annotation = member.typeAnnotation?.typeAnnotation
        const projected = projectCallables ? projectedCallable(annotation, module, ctx) : null
        parts[key] = projected ?? (annotation ? typePart(annotation) : digest(member))
      }
    }
    return parts
  }
  const unionParts = (types) => {
    const variants = types.map(unwrap)
    const literalValue = (member) => member.typeAnnotation.typeAnnotation.literal.value
    const tags = (variant) => variant.type === 'TSTypeLiteral'
      ? variant.members.filter((member) => member.type === 'TSPropertySignature' &&
        !member.optional && memberName(member) !== undefined &&
        member.typeAnnotation?.typeAnnotation.type === 'TSLiteralType' &&
        ['string', 'number', 'boolean'].includes(typeof literalValue(member)))
      : []
    const candidates = tags(variants[0]).map(memberName).filter((name) => {
      const values = variants.map((variant) => tags(variant).filter((tag) => memberName(tag) === name))
      if (values.some((matches) => matches.length !== 1)) return false
      return new Set(values.map(([tag]) => JSON.stringify(literalValue(tag)))).size === variants.length
    })
    return Object.fromEntries(variants.map((variant) => {
      if (candidates.length !== 1) {
        // An untagged variant keeps its parts, so the comparison can pair it with its successor.
        const part = typePart(variant)
        return [`|${digest(variant)}`, Array.isArray(part) ? part : 1]
      }
      const tag = tags(variant).find((member) => memberName(member) === candidates[0])
      return [`|tag:${JSON.stringify([candidates[0], literalValue(tag)])}`, typePart(variant)]
    }))
  }
  const typeParts = (type) => {
    switch (type?.type) {
      case 'TSTypeLiteral':
        return memberParts(type.members, {})
      case 'TSFunctionType':
        return functionParts(type)
      case 'TSUnionType':
        return unionParts(type.types)
      case 'TSTypeOperator': {
        const array = unwrap(type.typeAnnotation)
        return type.operator === 'readonly' && array?.type === 'TSArrayType'
          ? { '~readonly-array': typePart(array.elementType) } : null
      }
      case 'TSTypeReference':
        // A promise only hands its value out, so its value compares part by part (an inferred
        // `Promise<{...} | ...>` return); a Pick retains its exact projection as one opaque part.
        if (type.typeName.type === 'Identifier' && type.typeName.name === 'Promise' &&
          type.typeArguments?.params.length === 1)
          return { 'Promise<>': typePart(type.typeArguments.params[0]) }
        if (type.typeName.type === 'Identifier' && type.typeName.name === 'ReadonlyArray' &&
          type.typeArguments?.params.length === 1 && resolveBinding(module.file, 'ReadonlyArray', ctx) === null)
          return { '~readonly-array': typePart(type.typeArguments.params[0]) }
        if (isPick(type)) return { [`&${digest(type)}`]: 1 }
        return type.typeArguments ? null : localParts(type.typeName)
      case 'TSMappedType': {
        const constraint = type.constraint
        const indexed = unwrap(type.typeAnnotation)
        const query = constraint?.type === 'TSTypeOperator' && constraint.operator === 'keyof'
          ? unwrap(constraint.typeAnnotation) : null
        const object = unwrap(indexed?.objectType)
        return type.readonly === '-' && !type.optional && !type.nameType &&
          query?.type === 'TSTypeQuery' && !query.typeArguments &&
          object?.type === 'TSTypeQuery' && !object.typeArguments &&
          query.exprName.type === 'Identifier' && object.exprName.type === 'Identifier' &&
          query.exprName.name === object.exprName.name && indexed?.type === 'TSIndexedAccessType' &&
          indexed.indexType.type === 'TSTypeReference' && !indexed.indexType.typeArguments &&
          indexed.indexType.typeName.name === type.key.name
          ? localParts(query.exprName, true) : null
      }
      case 'TSIntersectionType': {
        const parts = {}
        const members = type.types.map(unwrap)
        const projection = members.find(isPick)
        if (projection && !disjointPickMembers(members, projection)) return null
        for (const member of members) {
          if (member.type === 'TSTypeLiteral') {
            memberParts(member.members, parts)
            continue
          }
          const inherited = member.type === 'TSTypeReference' && !member.typeArguments ? localParts(member.typeName) : null
          if (inherited === null) {
            parts[`&${digest(member)}`] = 1
            continue
          }
          // An opaque private intersection can project the same names as this one.
          if (Object.keys(inherited).some((key) => key.startsWith('&') || key in parts)) return null
          Object.assign(parts, inherited)
        }
        return parts
      }
      default:
        return null
    }
  }
  if (mutable && (nodes.length !== 1 || nodes[0].type !== 'VariableDeclaration')) return null
  if (nodes.every((node) => node.type === 'TSDeclareFunction' || node.type === 'FunctionDeclaration')) {
    if (nodes.some((node) => node.body || node.async || node.generator)) return null
    return { '~form': 'function', ...Object.fromEntries(nodes.map((node, index) => [`@${index}`, [digest(node), functionParts(node)]])) }
  }
  if (nodes.length !== 1) return null
  const [node] = nodes
  let parts = null
  if (node.type === 'TSInterfaceDeclaration') {
    parts = {}
    const inheritedNames = new Set()
    for (const [index, parent] of (node.extends ?? []).entries()) {
      const inherited = parent.typeArguments ? null : localParts(parent.expression)
      if (inherited === null) {
        let keys = null
        if (parent.expression.type === 'Identifier' && parent.expression.name === 'Pick' &&
            resolveBinding(module.file, 'Pick', ctx) === null && parent.typeArguments?.params.length === 2)
          keys = literalKeys(parent.typeArguments.params[1], module.file, ctx)
        else if (parent.expression.type === 'Identifier') {
          const target = resolveBinding(module.file, parent.expression.name, ctx)
          if (parent.typeArguments && target?.file) {
            // Named properties on a local generic interface keep their names under substitution.
            // The heritage digest binds the entire base and its concrete type arguments.
            const declarations = readModule(target.file, ctx.modules).declarations.get(target.name)
            const base = declarations?.length === 1 ? declarations[0] : null
            if (base?.type === 'TSInterfaceDeclaration' && !base.extends?.length &&
                base.body.body.every((member) => ['TSPropertySignature', 'TSMethodSignature'].includes(member.type) &&
                  !member.computed && member.key.type === 'Identifier'))
              keys = base.body.body.map((member) => member.key.name)
          } else if (!parent.typeArguments) {
            const stated = partsOfOrigin(target, ctx, seen)
            if (stated && Object.keys(stated).every((key) => key === '~form' || /^(readonly )?[A-Za-z_$][\w$]*\??$/.test(key)))
              keys = Object.keys(stated).filter((key) => key !== '~form').map((key) => key.replace(/^readonly /, '').replace(/\?$/, ''))
          }
        }
        // Any other clause, such as `Omit` over a dependency's props, is read for its member names,
        // so an own member compares by itself and one redeclaring an inherited name stays an
        // override. The part binds each dependency declaration read, so a base that changes under
        // the same clause text still moves it.
        const read = keys === null ? heritageOf(parent, module.file, ctx) : null
        if (read !== null) keys = read.keys
        if (keys === null || keys.some((key) => inheritedNames.has(key))) return null
        for (const name of keys) inheritedNames.add(name)
        parts[`extends ${index}`] = read?.reached.length
          ? digestOf([digest(parent), ...read.reached].join(' ')).slice(0, 8) : digest(parent)
        continue
      }
      if (Object.keys(inherited).some((key) =>
        !/^(readonly )?[A-Za-z_$][\w$]*\??$/.test(key) || key in parts)) return null
      Object.assign(parts, inherited)
      for (const key of Object.keys(inherited)) inheritedNames.add(key.replace(/^readonly /, '').replace(/\?$/, ''))
    }
    if (node.extends?.length && node.body.body.some((member) =>
      member.type !== 'TSPropertySignature' || member.computed || member.key.type !== 'Identifier')) return null
    // A new override can narrow a value the base already exposes, even when marked optional.
    // An unchanged override must not obscure an unrelated optional property on this interface.
    const own = node.body.body.filter((member) => {
      if (!inheritedNames.has(member.key?.name)) return true
      parts[`~override ${member.key.name}`] = digest(member)
      return false
    })
    memberParts(own, parts, !node.typeParameters)
  } else if (node.type === 'TSTypeAliasDeclaration') {
    const type = unwrap(node.typeAnnotation)
    // Readonly keeps the keys and optionality of a record. Keep the wrapper in the comparison
    // too, so removing it or replacing it with a local utility still changes the contract.
    // A private alias in an intersection must stay opaque. A nested wrapper would hide
    // its keys from the intersection's check for overlapping fields.
    const record = visiting.size === 0 && type.type === 'TSTypeReference' &&
      type.typeName.type === 'Identifier' &&
      type.typeName.name === 'Readonly' && type.typeArguments?.params.length === 1 &&
      resolveBinding(module.file, 'Readonly', ctx) === null && unwrap(type.typeArguments.params[0])
    parts = record?.type === 'TSTypeLiteral' && record.members.every((m) => m.type === 'TSPropertySignature' && !m.computed)
      ? { '~readonly': typePart(record) }
      : type.type === 'TSTypeLiteral' ? memberParts(type.members, {}, !node.typeParameters) : typeParts(type)
  } else if (node.type === 'VariableDeclaration' && node.declarations.length === 1) {
    // A function-typed binding is called like a declared function; its kind still matters.
    if (node.declarations[0].init || node.declarations[0].definite || node.declarations[0].id.optional) return null
    const type = unwrap(node.declarations[0].id.typeAnnotation?.typeAnnotation)
    if (mutable) {
      if (node.kind !== 'const' || type?.type !== 'TSTypeLiteral' || type.members.some(
        (member) => member.type !== 'TSPropertySignature' || member.computed || member.optional || !member.typeAnnotation,
      )) return null
      parts = memberParts(type.members.map((member) => ({ ...member, readonly: false })), {})
    } else if (type?.type === 'TSFunctionType') parts = { '@0': [digest(node), functionParts(type)] }
  }
  if (parts !== null) {
    parts['~form'] = node.type === 'VariableDeclaration' ? `${node.type}:${node.kind}` : node.type
    if (node.typeParameters) parts['<>'] = digest(node.typeParameters)
  }
  return parts
}

const surfaceOfPackage = (packageDirectory) => {
  const packageDir = resolve(repoRoot, packageDirectory)
  const manifestPath = resolve(packageDir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const { entries, assets } = resolveExportEntries(manifest, packageDir)
  const missing = entries.filter((entry) => !existsSync(entry.file))
  if (missing.length > 0) {
    throw new Error(
      `${relativeToRoot(repoRoot, manifestPath)} declares entry points whose declarations are ` +
        `not built: ${missing.map((entry) => entry.subpath).join(', ')}. Build the package first.`,
    )
  }
  const ctx = {
    modules: new Map(), exports: new Map(), publicNames: new Map(), shapes: new Map(),
    packageDir, manifest, dependencies: new Map(),
  }
  // Every public name is read first, because a reference contributes the name a
  // consumer knows the symbol by, and that is only settled once every entry
  // point has been read.
  const perEntry = entries.map((entry) => [entry.subpath, exportsOfFile(entry.file, ctx)])
  for (const [, names] of perEntry) {
    for (const [name, record] of names) {
      const key = originKey(record.origin)
      if (key === null) continue
      const held = ctx.publicNames.get(key)
      // A symbol exported under several names is known by the first in sorted
      // order, so a token never depends on which entry point was read first.
      if (held === undefined || name < held) ctx.publicNames.set(key, name)
    }
  }
  const recorded = {}
  const structure = {}
  for (const [subpath, names] of perEntry) {
    const stated = {}
    for (const [name, record] of names) {
      const shape = shapeOfOrigin(record.origin, ctx)
      stated[name] = `${record.kind} ${shape}`
      const parts = partsOfOrigin(record.origin, ctx)
      if (parts !== null) structure[shape] = parts
    }
    recorded[subpath] = stated
  }
  return { package: manifest.name, entries: recorded, assets, structure }
}

const failures = []
const reports = []

for (const packageDirectory of packageDirectories) {
  const recordPath = resolve(repoRoot, surfaceRecordPath(packageDirectory.replace(/^\.\/?/, '')))
  const surface = surfaceOfPackage(packageDirectory)
  const generated = formatSurface(surface)
  const total = Object.values(surface.entries).reduce(
    (sum, names) => sum + Object.keys(names).length,
    0,
  )
  const displayPath = relativeToRoot(repoRoot, recordPath)
  if (write) {
    writeFileSync(recordPath, generated)
    reports.push(`${displayPath}: wrote ${total} exports across ${Object.keys(surface.entries).length} entry points`)
    continue
  }
  const committed = existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : null
  if (committed === null) {
    if (requireRecord) failures.push(`${displayPath} does not exist`)
    else reports.push(`${displayPath}: generated ${total} exports; no committed release record`)
    continue
  }
  if (committed !== generated) {
    const changes = compareSurfaces(JSON.parse(committed), surface)
    const lines = [`${displayPath} does not match the built declarations.`]
    for (const [label, list] of [
      ['not recorded (present in the build)', changes.added],
      ['recorded but gone from the build', changes.removed],
      ['kind narrowed', changes.narrowed],
      ['kind changed', changes.widened],
      ['shape changed', changes.changed],
      ['shape extended', changes.extended],
    ]) {
      for (const change of list.slice(0, 20)) lines.push(`  ${label}: ${change}`)
      if (list.length > 20) lines.push(`  ${label}: ...and ${list.length - 20} more`)
    }
    if (requireRecord) failures.push(lines.join('\n'))
    else reports.push(`${displayPath}: generated ${total} exports; release record differs and will be regenerated by release:prepare`)
    continue
  }
  reports.push(`${displayPath}: ${total} exports across ${Object.keys(surface.entries).length} entry points, record current`)
}

if (failures.length > 0) {
  process.stderr.write(
    `${[
      'The export surface record is out of date.',
      '',
      ...failures,
      '',
      'This strict record check is for a release candidate.',
      'Run pnpm run release:prepare to regenerate the release record.',
    ].join('\n')}\n`,
  )
  process.exit(1)
}

process.stdout.write(`${reports.join('\n')}\n`)
