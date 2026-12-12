import { expect, it } from 'vitest'
import { encodeValue } from '../../../packages/kit/src/codec/encode'

it('counts a shared leaf once per encoding and reads it again on refresh', () => {
  let reads = 0
  const target: Record<string, number> = { a: 1 }
  const leaf = new Proxy(target, {
    ownKeys(value) {
      reads++
      return Reflect.ownKeys(value)
    },
  })
  const encode = () => encodeValue([leaf, leaf, leaf], { maxDepth: 1 })
  const first = encode()
  expect(reads).toBe(1)
  if (first.kind !== 'array') throw new Error('expected array')
  expect(first.preview[1]?.value).toEqual(first.preview[0]?.value)
  target.b = 2
  expect(encode()).toMatchObject({
    preview: Array.from({ length: 3 }, () => ({ value: { entries: 2 } })),
  })
  expect(reads).toBe(2)
})

it('does not reuse counts across a getter or suppress a shallower preview', () => {
  const shared: Record<string, number> = { a: 1 }
  const value = {
    first: shared,
    get second() {
      shared.b = 2
      return shared
    },
  }
  expect(encodeValue(value, { maxDepth: 1 })).toMatchObject({
    preview: [{ value: { entries: 1 } }, { value: { entries: 2 } }],
  })
  expect(encodeValue([[shared], shared], { maxDepth: 2 })).toMatchObject({
    preview: [
      { value: { preview: [{ value: { preview: [] } }] } },
      { value: { preview: [{ key: 'a' }, { key: 'b' }] } },
    ],
  })
})
