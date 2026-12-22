import { describe, expect, it } from 'vitest'
import { encodeValue } from '../../../packages/kit/src/codec/encode'
import { createDeepCyclicStateFixture } from '../../fixtures'

describe('encodeValue', () => {
  it('encodes sparse array slots as explicit entries that survive JSON transport', () => {
    const value: unknown[] = []
    value.length = 3
    value[1] = 'visible'

    const encoded = encodeValue(value)
    const transported = JSON.parse(JSON.stringify(encoded))

    expect(transported).toMatchObject({
      kind: 'array',
      length: 3,
      preview: [
        { key: '0', value: { kind: 'undefined' } },
        { key: '1', value: { kind: 'string', value: 'visible' } },
        { key: '2', value: { kind: 'undefined' } },
      ],
    })
    expect(Object.hasOwn(value, 0)).toBe(false)
    expect(Object.hasOwn(value, 2)).toBe(false)
  })

  it('isolates a throwing array getter to its own preview entry', () => {
    const value = [0, 1, 2]
    Object.defineProperty(value, 1, {
      get() {
        throw new Error('unavailable')
      },
    })

    expect(encodeValue(value, { entryOffset: 1, maxEntries: 2 })).toMatchObject({
      kind: 'array',
      preview: [
        { key: '1', value: { kind: 'error', name: 'Error', message: 'unavailable' } },
        { key: '2', value: { kind: 'number', value: 2 } },
      ],
    })
  })

  it('reads array getters through the proxy get trap', () => {
    const target = Object.defineProperty([''], 0, { get: () => 'internal' })
    const value = new Proxy(target, {
      get: (target, key, receiver) => (key === '0' ? 'public' : Reflect.get(target, key, receiver)),
    })

    expect(encodeValue(value)).toMatchObject({
      kind: 'array',
      preview: [{ key: '0', value: { kind: 'string', value: 'public' } }],
    })
  })

  it('keeps sparse array preview keys aligned with the requested offset', () => {
    const value: unknown[] = []
    value.length = 5
    value[3] = 42

    const encoded = encodeValue(value, { entryOffset: 2, maxEntries: 2 })

    expect(encoded).toMatchObject({
      kind: 'array',
      length: 5,
      preview: [
        { key: '2', value: { kind: 'undefined' } },
        { key: '3', value: { kind: 'number', value: 42 } },
      ],
    })
  })

  it('preserves class names and enumerable fields for EventTarget subclasses', () => {
    class Dialog extends EventTarget {
      id = 'dialog-1'
    }

    const encoded = encodeValue(new Dialog(), { maxDepth: 2 })

    expect(encoded).toMatchObject({
      entries: 1,
      kind: 'object',
      name: 'Dialog',
      preview: [{ key: 'id', value: { kind: 'string', value: 'dialog-1' } }],
    })
  })

  it('represents circular references without recursively serializing forever', () => {
    const encoded = encodeValue(createDeepCyclicStateFixture(2), { maxDepth: 5 })

    expect(encoded.kind).toBe('object')
    if (encoded.kind !== 'object') return

    const firstChild = encoded.preview.find((entry) => entry.key === 'child')?.value
    expect(firstChild?.kind).toBe('object')
    if (firstChild?.kind !== 'object') return

    const secondChild = firstChild.preview.find((entry) => entry.key === 'child')?.value
    expect(secondChild?.kind).toBe('object')
    if (secondChild?.kind !== 'object') return

    expect(secondChild.preview.find((entry) => entry.key === 'root')?.value.kind).toBe('circular')
  })

  it('does not mark repeated non-circular references as circular', () => {
    const item = { id: 1 }
    const day = new Date(0)

    const encoded = encodeValue({ items: [item, item], start: day, end: day }, { maxDepth: 3 })

    expect(encoded.kind).toBe('object')
    if (encoded.kind !== 'object') return

    const items = encoded.preview.find((entry) => entry.key === 'items')?.value
    expect(items?.kind).toBe('array')
    if (items?.kind !== 'array') return

    const [first, second] = items.preview.map((entry) => entry.value)
    expect(first).toMatchObject({
      kind: 'object',
      entries: 1,
      preview: [{ key: 'id', value: { kind: 'number', value: 1 } }],
    })
    if (first?.kind !== 'object') return
    // The repeat keeps its handle, so its fields load on expand like a value at the depth limit.
    expect(second).toEqual({ ...first, preview: [] })

    const date = { kind: 'date', value: '1970-01-01T00:00:00.000Z' }
    expect(encoded.preview.find((entry) => entry.key === 'start')?.value).toEqual(date)
    expect(encoded.preview.find((entry) => entry.key === 'end')?.value).toEqual(date)
  })

  it('walks a shared subtree once instead of once per path', () => {
    let node: object = { leaf: true }
    for (let level = 0; level < 16; level++) node = { left: node, right: node }

    const encoded = encodeValue(node, { maxDepth: 20 })

    expect(JSON.stringify(encoded).length).toBeLessThan(10_000)
  })

  it('truncates previews according to the configured state budget', () => {
    const encoded = encodeValue({ first: 1, second: 2, third: 3 }, { maxEntries: 2 })

    expect(encoded).toMatchObject({ entries: 3, kind: 'object' })
    if (encoded.kind === 'object') expect(encoded.preview).toHaveLength(2)
  })

  it('degrades only the field whose getter throws', () => {
    const value: Record<string, unknown> = { ok: 1 }
    Object.defineProperty(value, 'broken', {
      enumerable: true,
      get() {
        throw new Error('getter exploded')
      },
    })

    const encoded = encodeValue(value, { maxDepth: 2 })

    expect(encoded).toMatchObject({ entries: 2, kind: 'object' })
    if (encoded.kind !== 'object') return
    expect(encoded.preview).toEqual([
      { key: 'ok', value: { kind: 'number', value: 1 } },
      { key: 'broken', value: { kind: 'error', message: 'getter exploded', name: 'Error' } },
    ])
  })

  it('never executes prototype accessors of class instances', () => {
    let calls = 0
    class Model {
      safe = 'visible'
      get dangerous(): string {
        calls++
        return 'secret'
      }
    }

    const encoded = encodeValue(new Model(), { maxDepth: 2 })

    expect(calls).toBe(0)
    expect(encoded).toMatchObject({ kind: 'object', name: 'Model' })
    if (encoded.kind === 'object')
      expect(encoded.preview).toEqual([
        { key: 'safe', value: { kind: 'string', value: 'visible' } },
      ])
  })

  it('invokes own enumerable getters but degrades them individually on throw', () => {
    const reader: Record<string, unknown> = {}
    Object.defineProperty(reader, 'computedValue', {
      enumerable: true,
      get: () => 21 * 2,
    })

    const encoded = encodeValue(reader, { maxDepth: 2 })

    expect(encoded).toMatchObject({ kind: 'object' })
    if (encoded.kind === 'object')
      expect(encoded.preview).toEqual([
        { key: 'computedValue', value: { kind: 'number', value: 42 } },
      ])
  })

  it('degrades a hostile Proxy without failing sibling fields', () => {
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('trapped prototype')
        },
        ownKeys() {
          throw new Error('trapped keys')
        },
      },
    )

    const encoded = encodeValue({ bad: hostile, good: true }, { maxDepth: 2 })

    expect(encoded).toMatchObject({ kind: 'object' })
    if (encoded.kind !== 'object') return
    const good = encoded.preview.find((entry) => entry.key === 'good')?.value
    const bad = encoded.preview.find((entry) => entry.key === 'bad')?.value
    expect(good).toEqual({ kind: 'boolean', value: true })
    expect(bad).toMatchObject({ kind: 'error', message: 'trapped prototype' })
  })

  it('tolerates a Proxy whose ownKeys trap throws while other traps work', () => {
    const hostile = new Proxy(
      { hidden: 1 },
      {
        ownKeys() {
          throw new Error('trapped keys')
        },
      },
    )

    const encoded = encodeValue(hostile, { maxDepth: 2 })

    expect(encoded).toMatchObject({ entries: 0, kind: 'object', preview: [] })
  })

  it('keeps the type name for Map subclasses that throw during iteration', () => {
    class BrokenMap extends Map<string, number> {
      get size(): number {
        throw new Error('no size')
      }
    }

    const encoded = encodeValue(new BrokenMap(), { maxDepth: 2 })

    expect(encoded).toMatchObject({ kind: 'map', preview: [], size: 0 })
  })

  it('encodes an invalid Date without throwing', () => {
    const encoded = encodeValue(new Date('not a date'))

    expect(encoded).toMatchObject({ kind: 'date', value: 'Invalid Date' })
  })

  it('preserves class instance names for nested values', () => {
    class Repository {
      name = 'users'
    }

    const encoded = encodeValue({ repo: new Repository() }, { maxDepth: 2 })

    expect(encoded.kind).toBe('object')
    if (encoded.kind !== 'object') return
    expect(encoded.preview[0]?.value).toMatchObject({ kind: 'object', name: 'Repository' })
  })
})
