// @vitest-environment happy-dom

import { describe, expect, it } from 'vitest'
import { createDevtoolsTimeline } from '../../../packages/client/src/composables/devtools-timeline'

describe('timeline flush allocations', () => {
  it('avoids clobbering layer labels or reallocating timelineLayers for existing layers during flush', () => {
    const callbacks: Array<() => void> = []
    const origRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      callbacks.push(() => cb(0))
      return callbacks.length
    }) as typeof requestAnimationFrame

    try {
      const tl = createDevtoolsTimeline(() => undefined)
      tl.handleTimelineEvent({
        type: 'timeline:layerAdded',
        time: 1,
        layerId: 'custom-layer',
        label: 'My Custom Label',
        color: 0x123456,
      })
      const initialLayersRef = tl.timelineLayers.value

      for (let i = 0; i < 10; i++) {
        tl.handleTimelineEvent({
          type: 'timeline:eventAdded',
          time: 100 + i,
          layerId: 'custom-layer',
          title: `event-${i}`,
        })
      }
      while (callbacks.length) callbacks.shift()!()

      expect(tl.timelineLayers.value).toBe(initialLayersRef)
      expect(tl.timelineLayers.value[0]?.label).toBe('My Custom Label')
      expect(tl.timeline.value).toHaveLength(10)
    } finally {
      globalThis.requestAnimationFrame = origRaf
    }
  })
})
