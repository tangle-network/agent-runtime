/**
 * A list of JSON values whose items live in a file.
 *
 * A turn can stream for days. Held in memory, everything it streamed fills the supervisor: one
 * Claude lead's turn of six hours held 51,190 events and every tool call in it a second time
 * (steam-locomotive-20261224a). So the items go to a file as they arrive, and memory keeps where
 * each one is: 12 bytes an item.
 *
 * The list reads as a plain read-only array. Each read parses the item from the file again, so a
 * walk over a list of any length holds one item at a time, and changing an item changes nothing.
 */

import { randomUUID } from 'node:crypto'
import { closeSync, constants, mkdirSync, openSync, readSync, unlinkSync, write } from 'node:fs'
import { join } from 'node:path'

/** Items arriving one at a time. Until a store keeps them they are in a file without a name, which
 *  the system frees with the process. */
export interface StoredListWriter<T> {
  /** Items and places so far. */
  readonly length: number
  push(item: T): void
  /** Take the next place without an item, and return its index. */
  reserve(): number
  /** Put an item in a place that was reserved or already holds one. */
  fill(index: number, item: T): void
  item(index: number): T | undefined
  /** The items so far, without empty places. Later items do not join it. */
  list(): readonly T[]
}

/** The same list held in memory, for a store that keeps none. */
export function createHeldListWriter<T>(): StoredListWriter<T> {
  const items: Array<T | undefined> = []
  return {
    get length() {
      return items.length
    },
    push: (item) => void items.push(item),
    reserve: () => items.push(undefined) - 1,
    fill(index, item) {
      items[index] = item
    },
    item: (index) => items[index],
    list: () => items.filter((item): item is T => item !== undefined),
  }
}

/** Bytes gathered before one write, and read at once. */
const BLOCK_BYTES = 256 * 1024
/** A list with less text than this costs less in memory than as a file. */
const MIN_LIST_BYTES = 64 * 1024

/** Where items are read from: a writer's own file, or the blob that now holds them. */
interface Source {
  readonly path?: string
  read(at: number, bytes: number): Buffer
}

interface Items {
  source: Source
  at: Float64Array
  readonly bytes: Uint32Array
  /** Tells the writer that a blob now holds these items. */
  moved?: () => void
}

const lists = new WeakMap<object, Items>()

/** True for a list whose items live in a file. It never changes, so a snapshot shares it. */
export function isStoredList(value: unknown): boolean {
  return typeof value === 'object' && value !== null && lists.has(value)
}

/** The JSON text of each item of a stored list, in order, without parsing it. */
export function* storedListTexts(list: unknown): Generator<string> {
  const items = lists.get(list as object)!
  for (let i = 0; i < items.bytes.length; i++) yield itemText(items, i)
}

/** The text of `JSON.stringify(value)` in pieces, one for each item of a list in its own fields. */
export function* jsonTexts(value: object): Generator<string> {
  let separator = '{'
  for (const [key, field] of Object.entries(value)) {
    const text = isStoredList(field) ? '' : JSON.stringify(field)
    if (text === undefined) continue
    yield `${separator}${JSON.stringify(key)}:${text}`
    separator = ','
    if (!isStoredList(field)) continue
    let before = '['
    for (const item of storedListTexts(field)) {
      yield before + item
      before = ','
    }
    yield ']'
  }
  yield '}'
}

/** True when one of the artifact's own fields is a stored list. */
export function holdsStoredList(artifact: unknown): artifact is object {
  return (
    artifact !== null &&
    typeof artifact === 'object' &&
    !Array.isArray(artifact) &&
    Object.values(artifact).some(isStoredList)
  )
}

export function createStoredListWriter<T>(directory: string): StoredListWriter<T> {
  let file: UnnamedFile | undefined = new UnnamedFile(directory)
  let at = new Float64Array(256)
  // The length of each item's text. Zero is an empty place: no JSON text is empty.
  let bytes = new Uint32Array(256)
  let length = 0
  // Set once a blob holds every item: the writer's own file is then freed.
  let stored: Items | undefined
  const reserve = (): number => {
    if (length === bytes.length) {
      at = grown(at, new Float64Array(length * 2))
      bytes = grown(bytes, new Uint32Array(length * 2))
    }
    return length++
  }
  const write = (index: number, text: Buffer) => {
    if (stored !== undefined) {
      // More arrived after the list was stored, so the writer needs a file of its own again.
      const earlier = stored
      stored = undefined
      file = new UnnamedFile(directory)
      for (let i = 0; i < earlier.bytes.length; i++)
        if (earlier.bytes[i] !== 0) at[i] = file.append(Buffer.from(itemText(earlier, i)))
    }
    at[index] = file!.append(text)
    bytes[index] = text.length
  }
  const textOf = (item: T) => Buffer.from(JSON.stringify(item) ?? 'null')
  const items = (): Items => stored ?? { source: file!, at, bytes: bytes.subarray(0, length) }
  return {
    get length() {
      return length
    },
    push: (item) => write(reserve(), textOf(item)),
    reserve,
    fill: (index, item) => write(index, textOf(item)),
    item: (index) =>
      index < length && bytes[index] !== 0
        ? (JSON.parse(itemText(items(), index)) as T)
        : undefined,
    list() {
      const from = items()
      const kept = Array.from({ length }, (_, i) => i).filter((i) => from.bytes[i])
      const listed: Items = {
        source: from.source,
        at: Float64Array.from(kept, (i) => from.at[i]!),
        bytes: Uint32Array.from(kept, (i) => from.bytes[i]!),
      }
      if (textBytes(listed) < MIN_LIST_BYTES)
        return kept.map((_, i) => JSON.parse(itemText(listed, i)) as T)
      if (kept.length === length)
        listed.moved = () => {
          if (listed.bytes.length !== length) return
          stored = { source: listed.source, at: listed.at, bytes: listed.bytes }
          file = undefined
        }
      return readOnlyArray(listed) as readonly T[]
    },
  }
}

/**
 * The lists in `artifact`'s own fields, read from now on from `path`, the file that holds the
 * artifact's JSON text. A list whose text is not where that text puts it stays where it is.
 */
export function readListsFrom(path: string, artifact: unknown): void {
  const source = namedFile(path)
  for (const { items, start } of listsIn(artifact)) {
    if (!enclosed(source, start, items)) continue
    items.source = source
    items.at = positions(items.bytes, start)
    items.moved?.()
    items.moved = undefined
  }
}

/** True when every list in `artifact`'s own fields is read from `path`, and there is one. */
export function listsAreReadFrom(path: string, artifact: unknown): boolean {
  const found = [...listsIn(artifact)]
  return found.length > 0 && found.every(({ items }) => items.source.path === path)
}

/** Gathers the items of one array while a file's JSON text is parsed, keeping their lengths only. */
export class ParsedItems {
  private bytes: number[] = []

  push(item: unknown): void {
    this.bytes.push(Buffer.byteLength(JSON.stringify(item)))
  }

  /** The list, its places not known until {@link readListsFrom} has the whole artifact. */
  list(): readonly unknown[] {
    return readOnlyArray({
      source: unplaced,
      at: new Float64Array(0),
      bytes: Uint32Array.from(this.bytes),
    })
  }
}

/** True while a parsed list has no file to read its items from. */
export function hasUnplacedList(artifact: unknown): boolean {
  return [...listsIn(artifact)].some(({ items }) => items.source === unplaced)
}

const unplaced: Source = {
  read() {
    throw new Error('stored list: its items have no file yet')
  },
}

/** Each stored list among the artifact's own fields, and where its first item starts in the text. */
function* listsIn(artifact: unknown): Generator<{ items: Items; start: number }> {
  if (!holdsStoredList(artifact)) return
  let position = 1
  for (const [key, value] of Object.entries(artifact)) {
    const items = isStoredList(value) ? lists.get(value as object) : undefined
    const text = items === undefined ? JSON.stringify(value) : ''
    if (text === undefined) continue
    if (position > 1) position += 1
    position += Buffer.byteLength(JSON.stringify(key)) + 1
    if (items !== undefined) {
      yield { items, start: position + 1 }
      position += textBytes(items) + Math.max(0, items.bytes.length - 1) + 2
    } else position += Buffer.byteLength(text)
  }
}

function positions(bytes: Uint32Array, start: number): Float64Array {
  const at = new Float64Array(bytes.length)
  for (let i = 0, next = start; i < bytes.length; i++) {
    at[i] = next
    next += bytes[i]! + 1
  }
  return at
}

/** The brackets of the array stand where the lengths of its items put them. */
function enclosed(file: Source, start: number, items: Items): boolean {
  const end = start + textBytes(items) + Math.max(0, items.bytes.length - 1)
  return file.read(start - 1, 1).toString() === '[' && file.read(end, 1).toString() === ']'
}

const textBytes = ({ bytes }: Items) => bytes.reduce((sum, item) => sum + item, 0)

// One block is kept for all lists: a walk reads its file once, and an idle list holds nothing.
let block: { source: Source; at: number; bytes: Buffer } | undefined

function itemText({ source, at, bytes }: Items, index: number): string {
  const start = at[index]!
  const size = bytes[index]!
  if (
    block === undefined ||
    block.source !== source ||
    start < block.at ||
    start + size > block.at + block.bytes.length
  )
    block = { source, at: start, bytes: source.read(start, Math.max(size, BLOCK_BYTES)) }
  const from = start - block.at
  if (from + size > block.bytes.length) throw new Error('stored list: its file ends too early')
  return block.bytes.toString('utf8', from, from + size)
}

/** Bytes that go to a file which has no name, so no crash leaves it behind. They stay in memory until
 *  the disk has them: what it refuses is offered again with the next block, and a slow disk never
 *  holds up the thread that reads the agents' streams. */
class UnnamedFile implements Source {
  private fd: number | undefined
  private written = 0
  private writing: Buffer | undefined
  private waiting: Buffer[] = []
  private waitingBytes = 0
  private offerAt = BLOCK_BYTES

  constructor(private readonly directory: string) {}

  append(bytes: Buffer): number {
    const at = this.written + (this.writing?.length ?? 0) + this.waitingBytes
    this.waiting.push(bytes)
    this.waitingBytes += bytes.length
    if (this.writing === undefined && this.waitingBytes >= this.offerAt) this.write()
    return at
  }

  read(at: number, bytes: number): Buffer {
    const places: Array<[length: number, take: (from: number, to: number) => Buffer]> = [
      [this.written, (from, to) => readFully(this.fd!, from, to - from)],
      [this.writing?.length ?? 0, (from, to) => this.writing!.subarray(from, to)],
      [this.waitingBytes, (from, to) => this.held().subarray(from, to)],
    ]
    const parts: Buffer[] = []
    let start = 0
    for (const [length, take] of places) {
      const from = Math.max(at - start, 0)
      const to = Math.min(at + bytes - start, length)
      if (from < to) parts.push(take(from, to))
      start += length
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts)
  }

  private held(): Buffer {
    if (this.waiting.length > 1) this.waiting = [Buffer.concat(this.waiting)]
    return this.waiting[0]!
  }

  private write(): void {
    const bytes = this.held()
    this.writing = bytes
    this.waiting = []
    this.waitingBytes = 0
    const settle = (error?: unknown) => {
      this.writing = undefined
      if (error) {
        this.waiting.unshift(bytes)
        this.waitingBytes += bytes.length
        this.offerAt = this.waitingBytes + BLOCK_BYTES
        return
      }
      this.written += bytes.length
      this.offerAt = BLOCK_BYTES
      if (this.waitingBytes >= this.offerAt) this.write()
    }
    try {
      this.fd ??= openUnnamed(this, this.directory)
    } catch (error) {
      settle(error)
      return
    }
    writeWhole(this.fd, bytes, 0, this.written, settle)
  }
}

/** `write` may take part of a buffer; go on until the file has all of it. */
function writeWhole(
  fd: number,
  bytes: Buffer,
  done: number,
  position: number,
  settle: (error?: unknown) => void,
): void {
  write(fd, bytes, done, bytes.length - done, position + done, (error, count) => {
    if (error !== null) settle(error)
    else if (done + count === bytes.length) settle()
    else if (count === 0) settle(new Error('stored list: the disk took no bytes'))
    else writeWhole(fd, bytes, done + count, position, settle)
  })
}

const unreachable = new FinalizationRegistry<number>((fd) => closeSync(fd))

/** The file closes, and its space is freed, once no list reads from it. */
function openUnnamed(owner: object, directory: string): number {
  mkdirSync(directory, { recursive: true })
  const path = join(directory, `.list-${randomUUID()}.tmp`)
  const { O_CREAT, O_EXCL, O_RDWR, O_NOFOLLOW } = constants
  const fd = openSync(path, O_CREAT | O_EXCL | O_RDWR | O_NOFOLLOW, 0o600)
  unlinkSync(path)
  unreachable.register(owner, fd)
  return fd
}

function namedFile(path: string): Source {
  return {
    path,
    read(at, bytes) {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        return readFully(fd, at, bytes)
      } finally {
        closeSync(fd)
      }
    },
  }
}

function readFully(fd: number, at: number, bytes: number): Buffer {
  const buffer = Buffer.allocUnsafeSlow(bytes)
  let done = 0
  while (done < bytes) {
    const read = readSync(fd, buffer, done, bytes - done, at + done)
    if (read === 0) break
    done += read
  }
  return buffer.subarray(0, done)
}

function grown<A extends Float64Array | Uint32Array>(from: A, to: A): A {
  to.set(from)
  return to
}

const readOnly = () => {
  throw new TypeError('a stored list is read-only')
}

function readOnlyArray(first: Items): readonly unknown[] {
  const length = first.bytes.length
  const indexOf = (key: PropertyKey): number | undefined => {
    if (typeof key !== 'string') return undefined
    const index = Number(key)
    return Number.isInteger(index) && index >= 0 && index < length && String(index) === key
      ? index
      : undefined
  }
  const item = (index: number): unknown => JSON.parse(itemText(lists.get(list)!, index))
  const list: unknown[] = new Proxy([] as unknown[], {
    get(target, key, receiver) {
      if (key === 'length') return length
      const index = indexOf(key)
      return index === undefined ? Reflect.get(target, key, receiver) : item(index)
    },
    has: (target, key) => indexOf(key) !== undefined || Reflect.has(target, key),
    ownKeys: () => [...Array.from({ length }, (_, index) => String(index)), 'length'],
    getOwnPropertyDescriptor(target, key) {
      if (key === 'length')
        return { value: length, writable: true, enumerable: false, configurable: false }
      const index = indexOf(key)
      return index === undefined
        ? Reflect.getOwnPropertyDescriptor(target, key)
        : { value: item(index), writable: true, enumerable: true, configurable: true }
    },
    set: readOnly,
    defineProperty: readOnly,
    deleteProperty: readOnly,
  })
  lists.set(list, first)
  return list
}
