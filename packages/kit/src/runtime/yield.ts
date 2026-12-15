// Nested zero-delay timers are clamped to 4ms, which would leave half of a sliced batch
// idle. `scheduler.yield()` still lets input and rendering run first.
export function yieldToMain(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler
  if (typeof scheduler?.yield === 'function') return scheduler.yield()
  return new Promise<void>((resolve) => setTimeout(resolve, 0))
}
