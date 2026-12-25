import { describe, expect, it } from 'vitest'
import { createWorkerOutputReader, workerOutputReadOptions } from './worker-output'

describe('retained worker output pages', () => {
  it('selects only own fields and rejects missing paths', async () => {
    const blobs = { put: async () => {}, get: async () => ({ content: ['first', 'second'] }) }
    const read = createWorkerOutputReader(blobs)
    expect(await read('result', workerOutputReadOptions({ outputPath: ['content', '1'] }))).toEqual(
      { output: 'second' },
    )
    for (const outputPath of [['__proto__'], ['constructor'], ['content', '2'], ['missing']]) {
      await expect(read('result', workerOutputReadOptions({ outputPath }))).rejects.toThrow(
        'outputPath',
      )
    }
    for (const outputPath of ['content', [0], null]) {
      expect(() => workerOutputReadOptions({ outputPath })).toThrow('outputPath')
    }
  })

  it('keeps small typed values and distinguishes missing blobs from JSON null', async () => {
    const blobs = {
      put: async () => {},
      get: async (ref: string) => (ref === 'null' ? null : undefined),
    }
    const options = workerOutputReadOptions({})
    const read = createWorkerOutputReader(blobs)
    expect(await read('null', options)).toEqual({ output: null })
    expect(await read('missing', options)).toEqual({
      output: null,
      outputUnavailable: 'result-blob-missing',
    })
    expect(await read(undefined, options)).toEqual({ output: null })
  })

  it('does not retain missing or rejected reads', async () => {
    let getCount = 0
    const output = { content: 'available after the first read' }
    const blobs = {
      put: async () => {},
      get: async () => {
        getCount += 1
        if (getCount === 1) return undefined
        if (getCount === 2) throw new Error('temporary blob failure')
        return output
      },
    }
    const read = createWorkerOutputReader(blobs)
    const options = workerOutputReadOptions({ outputPath: ['content'] })

    await expect(read('result', options)).resolves.toEqual({
      output: null,
      outputUnavailable: 'result-blob-missing',
    })
    await expect(read('result', options)).rejects.toThrow('temporary blob failure')
    await expect(read('result', options)).resolves.toEqual({ output: output.content })
    expect(getCount).toBe(3)
  })
})
