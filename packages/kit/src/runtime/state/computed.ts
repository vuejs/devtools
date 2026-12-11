import {
  readObject,
  hasOwn,
  readObjectValue,
  readUnknownProperty,
  asDependencyLink,
  asTraceObject,
} from './shared'
import { createNotAccessedComputedCustomValue, isComputedRef } from '../../codec'
import type { DependencyLink } from './shared'
import type { InstanceRef } from '../types'
import { setupBindingSources, resolveMergedOptions } from './instance'

export function createComputedReader(
  computed: object,
  proxy: object | undefined,
  record: Record<string, unknown>,
): object {
  const reader: Record<string, unknown> = {}
  const ctx = readObject(record, 'ctx')
  const sample = findComputedRefSample(record)

  for (const key of Reflect.ownKeys(computed)) {
    if (typeof key !== 'string') continue
    Object.defineProperty(reader, key, {
      enumerable: true,
      get() {
        return (
          captureOptionsComputedRef(ctx, proxy, key, sample) ??
          createNotAccessedComputedCustomValue()
        )
      },
    })
  }

  return reader
}

function captureOptionsComputedRef(
  ctx: object | undefined,
  proxy: object | undefined,
  key: string,
  sample: object | undefined,
): object | undefined {
  const target = ctx && hasOwn(ctx, key) ? ctx : proxy
  if (!sample || !target) return

  const proto = Object.getPrototypeOf(sample)
  if (!proto) return
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value')
  if (!descriptor?.configurable || typeof descriptor.get !== 'function') return

  // Vue's Options getter returns c.value. Return the ref itself for this lookup.
  let captured: object | undefined
  function capture(ref: object) {
    captured = ref
    return ref
  }
  Object.defineProperty(proto, 'value', {
    ...descriptor,
    get() {
      return capture(this)
    },
  })
  try {
    const value = readObjectValue(target, key)
    if (value === captured && isComputedRef(captured)) return captured
  } finally {
    Object.defineProperty(proto, 'value', descriptor)
  }
}

function findComputedRefSample(record: Record<string, unknown>): object | undefined {
  const rawSetupState = readObject(record, 'devtoolsRawSetupState')
  if (rawSetupState) {
    for (const key of Object.keys(rawSetupState)) {
      const value = readObjectValue(rawSetupState, key)
      if (isComputedRef(value)) return value
    }
  }

  const fromRender = findComputedRefInEffect(readObject(record, 'effect'))
  if (fromRender) return fromRender

  const scope = readObject(record, 'scope')
  if (!scope) return
  // Vue 3.5 stores effects in an array. Vue 3.6 links effects and refs read
  // directly in the active scope through scope.deps.
  const effects = readUnknownProperty(scope, 'effects')
  for (const effect of Array.isArray(effects) ? effects : subscriberDependencies(scope)) {
    const sample = findComputedRefInEffect(effect)
    if (sample) return sample
  }
}

function findComputedRefInEffect(effect: object | undefined): object | undefined {
  if (!effect) return
  if (isComputedRef(effect)) return effect
  for (const dep of subscriberDependencies(effect)) {
    if (isComputedRef(dep)) return dep
    const computed = readObject(asTraceObject(dep), 'computed')
    if (isComputedRef(computed)) return computed
  }
}

function* subscriberDependencies(subscriber: object): Iterable<unknown> {
  const deps = readUnknownProperty(subscriber, 'deps')
  if (Array.isArray(deps)) {
    yield* deps
    return
  }

  const seen = new Set<DependencyLink>()
  for (let link = asDependencyLink(deps); link && !seen.has(link); link = link.nextDep) {
    seen.add(link)
    if (link.dep) yield link.dep
  }
}

export function resolveComputedRef(
  instance: InstanceRef,
  sectionId: string,
  path: string[],
): object | undefined {
  if (path.length !== 1) return
  const key = path[0]
  if (!key) return

  const record = instance as Record<string, unknown>
  if (sectionId === 'setup' || sectionId === 'setup-other') {
    for (const source of setupBindingSources(record)) {
      const value = source ? readObjectValue(source, key) : undefined
      if (isComputedRef(value)) return value
    }
    return
  }

  if (sectionId !== 'computed') return
  const options = readObject(resolveMergedOptions(instance), 'computed')
  if (options && hasOwn(options, key)) {
    return captureOptionsComputedRef(
      readObject(record, 'ctx'),
      readObject(record, 'proxy'),
      key,
      findComputedRefSample(record),
    )
  }
}

// Vue 3.5 EffectFlags.DIRTY and Vue 3.6 ReactiveFlags.Dirty both have the value 16.
// Only the Vue 3.5 recompute path uses EffectFlags.EVALUATED.
const COMPUTED_DIRTY_FLAG = 16

const COMPUTED_EVALUATED_FLAG = 128

// Vue 3.6 ReactiveFlags.Pending prevents nested writes from queuing subscribers again.
const SUBSCRIBER_PENDING_FLAG = 32

export function triggerComputedRef(computedRef: object): void {
  const record = computedRef as Record<string, unknown>
  if (record.dep === record && 'subs' in record) {
    // Vue 3.6 computed refs are their own dep. Recompute on the page's instance.
    record._dirty = true
    readUnknownProperty(record, 'value')

    // Mark the whole graph before notifying effects: a synchronous watcher may
    // read the same value both directly and through another computed.
    const affected = new Set([record])
    for (const dep of affected) {
      if (typeof dep.notify === 'function') continue
      for (let link = asDependencyLink(dep.subs); link; link = link.nextSub) {
        const sub = link.sub
        if (!sub || typeof sub.flags !== 'number') continue
        if (typeof sub.notify !== 'function' && !isComputedRef(sub)) continue
        // Vue 3.6 checks Pending | Recursed | RecursedCheck before propagating.
        const wasPending = (sub.flags & 44) === SUBSCRIBER_PENDING_FLAG
        sub.flags |= SUBSCRIBER_PENDING_FLAG
        if (dep === record) sub.flags |= COMPUTED_DIRTY_FLAG
        if (!wasPending) affected.add(sub)
      }
    }
    const errors: unknown[] = []
    for (const sub of affected) {
      if (typeof sub.notify !== 'function' || sub.active === false) continue
      try {
        sub.notify()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) throw errors[0]
    return
  }

  if (typeof record.flags === 'number') {
    record.flags = (record.flags | COMPUTED_DIRTY_FLAG) & ~COMPUTED_EVALUATED_FLAG
    if (typeof record.globalVersion === 'number') record.globalVersion -= 1
  }

  const effect = record.effect
  if (effect && typeof effect === 'object' && effect !== computedRef)
    (effect as { dirty?: boolean }).dirty = true

  // Vue 3.5 `triggerRef(ref)` is `ref.dep.trigger(...)` on the page's Vue.
  const dep = record.dep
  if (dep && typeof dep === 'object') {
    const trigger = readUnknownProperty(dep, 'trigger')
    if (typeof trigger === 'function') {
      trigger.call(dep, {
        target: computedRef,
        type: 'set',
        key: 'value',
        newValue: record._value,
      })
    }
  }

  readUnknownProperty(record, 'value')
  // Vue only restores EVALUATED when the result changes. A successful forced
  // read still counts as accessed when it returns the same value.
  if (typeof record.flags === 'number') record.flags |= COMPUTED_EVALUATED_FLAG
}

export function readComputedSource(value: unknown): string | undefined {
  if (value == null || typeof value !== 'object') return

  const effect = readObject(value, 'effect')
  const source = effect
    ? (readUnknownProperty(effect, 'raw') ?? readUnknownProperty(effect, 'fn'))
    : readUnknownProperty(value, 'fn')
  return typeof source === 'function' ? source.toString() : undefined
}
