import { expect, it } from 'vitest'
import { encodeValue } from '../../../packages/kit/src/codec/encode'

it('counts enumerable strings at the depth limit without reading values', () => {
  let reads = 0
  const value = {
    [Symbol('hidden')]: 1,
    get visible() {
      reads++
      return 2
    },
  }
  Object.defineProperty(value, 'hidden', { value: 3 })
  expect(encodeValue(value, { maxDepth: 0 })).toMatchObject({
    kind: 'object',
    entries: 1,
    preview: [],
  })
  expect(reads).toBe(0)
})

it('keeps accessible siblings in order when a proxy rejects a descriptor', () => {
  const value = new Proxy(
    { a: 1, bad: 2, b: 3 },
    {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'bad') throw new Error('denied')
        return Reflect.getOwnPropertyDescriptor(target, key)
      },
    },
  )
  expect(encodeValue(value, { entryOffset: 1 })).toMatchObject({
    entries: 2,
    preview: [{ key: 'b', value: { kind: 'number', value: 3 } }],
  })
})
