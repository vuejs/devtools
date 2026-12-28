// @vitest-environment happy-dom

import { describe, expect, it } from 'vitest'
import { isLetterKey } from '../../../packages/client/src/utils/shortcuts'

describe('isLetterKey', () => {
  it.each([
    ['US', { key: 'k', code: 'KeyK' }, true],
    ['US with Caps Lock', { key: 'K', code: 'KeyK' }, true],
    ['Russian', { key: 'л', code: 'KeyK' }, true],
    ['Greek', { key: 'κ', code: 'KeyK' }, true],
    ['Dvorak, K on another key', { key: 'k', code: 'KeyV' }, true],
    ['Dvorak, T on the physical K key', { key: 't', code: 'KeyK' }, false],
    ['Latvian, AltGr+K types a letter', { key: 'ķ', code: 'KeyK', altKey: true }, false],
    ['Russian, another key', { key: 'д', code: 'KeyL' }, false],
  ])('%s', (_, init, expected) => {
    expect(isLetterKey(new KeyboardEvent('keydown', { ctrlKey: true, ...init }), 'k')).toBe(
      expected,
    )
  })
})
