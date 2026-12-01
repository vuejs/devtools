# Vue Vapor support plan

Target: Vue `3.6.0-rc.15` (`@vue/runtime-vapor`; test alias and `playground/vapor`), devtools v9 (`feat/vapor-support`).
Playground: `playground/vapor` (`pnpm play:vapor`) — a pure `createVaporApp` tree and a
`createApp` + `vaporInteropPlugin` mixed tree.

## 1. Where we are

The kit supports Vapor component trees, DOM bounds and picking, state inspection,
update highlights, and the events timeline, including mixed VDOM / Vapor trees.
Vapor paths read blocks and hook-maintained instance relationships instead of VDOM
fields. Remaining gaps are tracked below.

### What Vue 3.6 gives us

| Signal                     | Vapor behaviour                                                            | Source                                               |
| -------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------- |
| `app:init` / `app:unmount` | Fired; `app._instance` = root `VaporComponentInstance`, `app.vapor = true` | runtime-vapor `createVaporApp` → core `createAppAPI` |
| `component:added`          | Mount (core#16027) and VaporKeepAlive activate/deactivate                  | runtime-vapor `mountComponent`, KeepAlive            |
| `component:updated`        | **Never** for Vapor instances                                              | —                                                    |
| `component:removed`        | Unmount of mounted instances (core#16027); not on KeepAlive deactivation   | runtime-vapor `unmountComponent`                     |
| `component:emit`           | Fired, payload instance is the Vapor instance                              | core `baseEmit`                                      |
| `perf:start/end`           | Phases `init`, `mount`, `renderEffect` (new). No `render`/`patch`          | core `startMeasure`                                  |
| DOM → instance             | **None.** No `__vueParentComponent` / `__vnode` on Vapor-rendered nodes    | —                                                    |

### Vapor instance shape (what we can read)

- `instance.vapor === true` identifies it (core types: `GenericComponentInstance.vapor?`).
  Component definitions carry `type.__vapor === true`.
- Same as VDOM: `uid` (shared counter), `type` (`name`/`__name`/`__file`), `parent`,
  `root`, `appContext`, `provides`, `props`, `attrs`, `refs`, `slots`, `emitsOptions`,
  `propsOptions`, `exposed`, `scope`, `isMounted`/`isUnmounted`/`isDeactivated`,
  `suspense`, lifecycle hook arrays.
- `setupState` / `devtoolsRawSetupState`: set only when the component has a separate
  `render`. **Dev server: yes** (plugin-vue disables inline templates in dev).
  Production + `__VUE_PROD_DEVTOOLS__`: no (template is inlined into `setup`).
- `props` is a lazy read-only proxy over `rawProps` getters — writes warn and are ignored.
- Missing: `vnode`, `subTree`, `proxy`, `ctx` (except VaporKeepAlive), `render`, `effect`,
  `update`, `data`, `renderContext`.
- Rendered output is `instance.block`:
  `Block = Node | VaporComponentInstance | VaporFragment | Block[]`.

### Block / fragment model (duck-typed — helpers are not exported)

Fragments have `nodes` and a bit field `__vf`:

| bit     | kind                                                         | walk                                                             |
| ------- | ------------------------------------------------------------ | ---------------------------------------------------------------- |
| 1       | `VaporFragment`                                              | `nodes`, `anchor`                                                |
| 2       | `DynamicFragment` (`v-if`, `<component :is>`, async wrapper) | `nodes`, `anchor` (dev comment label)                            |
| 4 / 128 | slot fragment / slot outlet                                  | `nodes`; owner is `slotOwner` / `renderInstance`                 |
| 8       | `ForFragment`                                                | `nodes[0]` = `ForBlock[]`                                        |
| 16      | `ForBlock`                                                   | `nodes`, `key`                                                   |
| 32      | `TeleportFragment`                                           | `nodes` live in `target`; `placeholder` + `anchor` stay in place |
| 64      | interop fragment (VDOM inside Vapor)                         | `vnode` → `vnode.component` is a normal VDOM instance            |

- KeepAlive: `VaporKeepAlive` instance has `__v_cache: Map<key, VaporComponentInstance | interopFragment>` — same field name as VDOM KeepAlive.
- Teleport: not a component instance, only a `TeleportFragment`.
- Async: wrapper `VaporAsyncComponentWrapper` (`__asyncLoader`) whose block holds the inner instance.
- VDOM parent → Vapor child: `vnode.component` is the `VaporComponentInstance`; `vnode.el` is the single root or an empty text anchor.
- Vapor parent → VDOM child: interop fragment, `frag.vnode.component`. A hidden wrapper `VaporComponentInstance` lives on `vnode.vi` and must be ignored.

## 2. Breakage inventory in v9

| Feature                                                           | Code                                                                  | Vapor result today                                              |
| ----------------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------- |
| Tree children / `childCount` / search / expand / paging           | `kit/src/runtime/registry.ts:585-626`, `:377-416`                     | Vapor nodes are leaves; nothing below them                      |
| Root DOM, bounds, highlight, scroll-to, Inspect DOM, update flash | `kit/src/runtime/component-inspector.ts:398-451`                      | No DOM found; "element not available"                           |
| Sibling ordering                                                  | `registry.ts:551-583` (`readComponentDomOrder`)                       | Always `[-1]`                                                   |
| Element picker                                                    | `component-inspector.ts:260-306` (`__vueParentComponent`)             | Clicking Vapor DOM selects the nearest VDOM ancestor or nothing |
| Fragment flag / render key                                        | `registry.ts:484-511` (`subTree.type`, `vnode.key`)                   | Never shown                                                     |
| Listeners section                                                 | `kit/src/runtime/state/sections.ts:105-110` (`vnode.props`)           | Empty                                                           |
| Data / options computed / inject                                  | `sections.ts`, `state/computed.ts` (`proxy`, `ctx`, `data`, `effect`) | Empty (expected: Vapor is Composition-API-only)                 |
| Props editing                                                     | `state/edit.ts` writes `instance.props`                               | Silently ignored (warns in console)                             |
| Tree liveness                                                     | `runtime/runtime.ts`, `hook/normalize.ts` rely on add/update/remove   | Fixed by core#16027 (Phase 2); no `component:updated`           |
| Update flash / timing                                             | `runtime/update-highlight.ts:51-83` (`patch` phase)                   | No update flashes for Vapor                                     |
| Render code                                                       | `component-inspector.ts:173-183`                                      | Works for dev (`type.render`)                                   |
| Name / file / open-in-editor / emits timeline / perf mount        | —                                                                     | Should already work                                             |

Packages outside `kit` (vite, chrome, client, agent) do not read instances and need no changes.

## 3. Plan

Tick each item when it lands. Phase 0 landed in #1174.

### Phase 0 — Groundwork

- [x] Add `packages/kit/src/runtime/vapor.ts` with duck-typed guards and constants:
      `isVaporInstance(i)` (`i.vapor === true`), `isVaporFragment(b)` (`__vf` number +
      `nodes`), `VF` bit constants, `isInteropFragment`, `isTeleportFragment`, `isForFragment`.
      Do not import `@vue/runtime-vapor` — kit must keep working with Vue 3.5.
- [x] Detect Vapor apps in `addApp` (`app.vapor === true`) and store `record.vapor`
      for UI badges and diagnostics.
- [x] Add the `vue-3.6` test alias for Vue 3.6 integration tests alongside the Vue 3.5 suite.

### Phase 1 — Component tree (core feature)

- [x] Generalise `getInternalInstanceChildren(instance)`:
  - VDOM: unchanged (`subTree`).
  - Vapor: `walkBlockForChildren(instance.block)`:
    - `Node` → skip
    - Vapor instance → child (stop)
    - array → recurse
    - fragment with bit 64 → `getInternalInstanceChildrenFromVNode(frag.vnode)`
    - other fragment → recurse `nodes` (teleport included)
    - pending suspense → `instance.pendingBlock` if present
- [x] In `getInternalInstanceChildrenFromVNode`, a `vnode.component` that is Vapor already
      works (it's returned as the child) — the Vapor walk above then descends from it.
- [x] Skip the interop wrapper on `vnode.vi`; collapse `VaporAsyncComponentWrapper` the same
      way VDOM async wrappers are treated. Nothing needed: `vnode.vi` is a factory function, so
      the wrapper is never reached, and VDOM does not collapse async wrappers either.
- [x] KeepAlive: relax `isKeepAlive` to accept `type.__isKeepAlive` on Vapor instances;
      for cache entries use `entry.vapor ? entry : entry.vnode?.component`.
- [x] Fragment flag for Vapor: `Array.isArray(block)` or a multi-node fragment root.
      Render key: `instance.$key` if present. `v-for` keys live on the `ForBlock`, so the
      walk passes them down as `WalkedComponentChild.renderKey`.
- [x] Tags: add `teleport` tag for children found under a teleport fragment, and
      `v-for`/`v-if` are not shown (same as VDOM).

### Phase 2 — Tree liveness

- [x] Upstream: runtime-vapor `mountComponent` / `unmountComponent` now emit
      `component:added` / `component:removed`
      ([vuejs/core#16027](https://github.com/vuejs/core/pull/16027)). Interop mounts go
      through the same functions, so each instance is reported once. Kept-alive
      deactivation is not reported as removed; an async setup unmounted before it
      resolves is never reported.
- [x] The kit's existing `component:add` / `component:remove` handling covers Vapor; no
      re-walk, polling, or Vapor-specific liveness code.
      Test: `tests/integration/runtime/vapor-tree-hooks.test.ts`.
- [x] Children inserted into an element (`<div><Child /></div>`, the usual SFC shape) are
      not reachable from the parent's `block`, and on first mount their `component:added`
      fires before `app:init`, so they were dropped and missing from the tree. The hook
      records `instance.parent → instance` for every `component:added` / `removed`,
      whether or not the app is registered yet, and `RuntimeRegistry.getInstanceChildren`
      merges those children with the block walk. Tests: `vapor-tree-hooks.test.ts`, `vapor-picker.test.ts`.
- Vapor never emits `component:updated` (no component-level re-render). Child ordering
  after a `v-for` reorder is covered in Phase 3.

### Phase 3 — DOM: bounds, highlight, scroll, ordering

- [x] `getRootNodesFromInstance`: if Vapor, `collectBlockNodes(instance.block)`:
  - `Node` → itself
  - Vapor instance → recurse into its `block`
  - array → flatten
  - teleport fragment → `nodes` (target side), same as VDOM teleported roots
  - fragment → `nodes`, ignore comment anchors for bounds
  - interop fragment → existing `getRootNodesFromVNode(frag.vnode)`
- [x] Reuse the existing `isVisibleRootNode` filter so anchors (`<!--if-->`, empty text)
      are skipped. Empty text is dropped on the Vapor path only.
- [x] `readComponentDomOrder` then works unchanged.
- [x] Regression: `v-for` reorder ordering. Before this phase `readComponentDomOrder` returned
      `[-1]` for every Vapor instance, so siblings sorted by id. Repro: a Vapor `Root` renders
      `createFor(() => items.value, () => createComponent(Item), item => item)`, then
      `items.value` goes `['a', 'b', 'c']` → `['c', 'b', 'a']`:

      | | live (client applies patches) | `components.snapshot()` |
      | --- | --- | --- |
      | VDOM | `a b c` | `c b a` |
      | Vapor | `a b c` | `c b a` (was `a b c` before this phase) |

      - Snapshot order: Vapor-specific, caused by the missing Vapor root nodes above.
        Covered by the reorder case in `vapor-tree-hooks.test.ts`.
      - Live order: not Vapor-specific. `applyComponentTreePatches` ignores `domOrder`,
        and the kit only refreshes the updated parent, not its children's `domOrder`,
        so VDOM is stale too until the next snapshot. Fixed for VDOM in a separate PR
        (`fix/component-tree-live-order`); the Vapor trigger is a Phase 6 item.

### Phase 4 — Element picker

Vapor nodes have no back-reference.

- [x] `VaporNodeOwnerIndex` in `component-inspector.ts`: a `WeakMap<Node, VaporInstance>`
      built by walking every registered app from `rootInstance` with
      `RuntimeRegistry.getInstanceChildren`, so Vapor components under a VDOM root are covered.
      Each Vapor instance maps the nodes its own block renders (not those of child
      instances or interop VNodes); nested elements resolve by walking `parentNode`.
- [x] `findComponentRecordFromTarget`: each ancestor checks `__vueParentComponent`, then
      the index; first hit wins.
- [x] Freshness: Vapor `v-if` / `v-for` swap nodes without any devtools event, so the
      index is rebuilt on hover lookups when older than 250 ms, and always on click so a
      node mounted after the last hover resolves to its own component. Not yet measured
      on a large `v-for`. Test: `tests/integration/runtime/vapor-picker.test.ts`.
- Slot content maps to the component rendering the slot outlet, same as VDOM
  (`__vueParentComponent` is the outlet owner).
- [x] Teleported content inside an element. `VaporNodeOwnerIndex` indexes each fragment's
      rendered nodes through `instance.teleports`, available from Vue `3.6.0-rc.15` in dev
      and production-devtools builds. Older Vue builds use the block index.
      Upstream: [vuejs/core#16142](https://github.com/vuejs/core/pull/16142).
      Test: `tests/integration/runtime/vapor-picker.test.ts`.
- [x] `teleport` tree tag for components inside a teleport nested in an element. The registry
      reads `instance.teleports` (Vue `3.6.0-rc.15`+) for hook-tracked children and live
      `component:add`; older Vue builds tag block-root teleports only.
      Test: `tests/integration/runtime/vapor-tree-hooks.test.ts`.
      Known limitation: each `component:add` under a Vapor parent with teleports walks those
      teleports, so appending N items into a mounted teleport is O(N²). A lazy walker was
      measured 126% slower on full tree walks and was not adopted.
- Not planned: O(1) teleport owner lookup. Vue `3.6.0-rc.15` has no child → `TeleportFragment`
  link: `instance.teleports` only maps owner → fragments, `component:added` carries
  `app`/`uid`/`parentUid`/`instance`, and effect scopes do not reliably match the fragment
  (slot content never matches). Before acting, measure appending 1,000 / 10,000 components
  into a mounted teleport to confirm the cost matters. Upstream idea, prototyped in memory
  against rc.15 but not proposed:
  - `runtime-vapor` `renderContext.ts`: optional devtools-only teleport field, kept when the
    context is derived. `components/Teleport.ts`: set it on the fragment's own context.
    `component.ts`: record the current fragment (or `null`) on each created instance, then
    clear it for the inner context so it stops at the next component boundary. About 20–35
    lines, guarded by `__DEV__ || __FEATURE_PROD_DEVTOOLS__`; production bundle size not
    measured. Base the PR on vuejs/core `minor`.
  - The prototype resolved the right fragment for appended `v-for` rows, `v-if` remounts,
    components inside elements, deferred slot outlets, and the nearest of nested teleports.
    Disabled teleports and `to` changes only move DOM and add no components.
  - Kit: read the field when present and keep the current walk as the fallback for older Vue
    and VDOM interop children. The walk also supplies `v-for` render keys, so it cannot be
    removed outright.
  - Open: a KeepAlive cache hit may need to reassign the field if a cached instance can move to
    another owner; SSR / hydration, Suspense and production-devtools builds are untested.

### Phase 5 — State inspector

- [x] `setup`: works as-is on a dev-mode SFC (`setup` returns bindings, template compiled
      to `render`), so `devtoolsRawSetupState` / `setupState` are set.
- Not planned: Production-devtools builds inline the template into `setup`, so there is no setup
  state. Show an explanatory empty state instead of an empty panel.
- [x] `props`: read-only for Vapor (`editable: false`), and `edit` / `add` / `delete` on
      `props` return `false`, since the props proxy ignores writes. Nested values are
      read-only too; edit them on the owning parent.
- [x] `attrs`, `refs`, `provides`: unchanged. `isComponentInstanceLike` already matches
      Vapor instances (`uid` + `type`), so `refs` encode as components.
- [x] `listeners`: Vapor reads `on[A-Z]` keys from `instance.rawValues` (delivered inputs,
      `v-bind="obj"` merged in), checked against `type.emits`. Before delivery it falls back
      to `rawProps` and `rawProps.$`, reading a function source only through the cached
      `_value` of its `_cache`; devtools never calls user getters.
- [x] `data`, options `computed`, `inject`: empty on Vapor, and empty sections are already
      dropped. No Vapor-specific code.
      Test: `tests/integration/runtime/vapor-state.test.ts`.
- [x] Reactivity graph: classify `RenderEffect` as render and read its owner from `effect.i`,
      retaining VDOM `SetupRenderEffect` / `effect.instance` support in
      `runtime/state/reactivity-graph.ts`. Gated on `>= 3.6.0`.
      Test: `tests/integration/runtime/reactivity-graph.test.ts`.
- [x] Computed recompute: `runtime/state/computed.ts` accepts Vue 3.6's `link.dep` pointing
      directly to a computed, alongside Vue 3.5's `link.dep.computed`.
      Test: `tests/unit/runtime/computed-recompute.test.ts`.
      In rc.14, neither `instance.renderEffects` nor `scope.effects` exists; Vapor render
      effects are reachable through `scope.deps`. Vapor resolves its computed refs directly
      from setup bindings.
- [x] Options API computed snapshots on Vue 3.6 show the cached value when the template, a
      watcher, or a direct read in the component's active scope (such as `created`) accessed it.
      With no other computed sample, a method-only read outside the scope still appears as
      `not accessed`, as does a `created`-only read on Vue 3.5.
      Test: `tests/unit/runtime/computed-not-accessed.test.ts`.
- [x] Manual recompute uses the same computed sample as the snapshot to capture the exact
      ref returned by the requested `ctx[key]` getter. If no sample is available (for example,
      after a method-only read outside the active scope), the command fails without evaluating
      a computed getter.
- [x] Manual recompute on Vue 3.6 refreshes the computed value and marks its subscribers before
      notifying their effects, so both VDOM and Vapor update the rendered DOM.
      Test: `tests/unit/runtime/computed-recompute.test.ts`.

### Phase 6 — Timeline & performance

- [x] `renderEffect` perf phase on a mounted Vapor instance (`isVaporUpdateMeasure` in
      `runtime/vapor.ts`) counts as an update: it sets `lastUpdateMs` and flashes in
      `update-highlight`, same as `patch`. The first render runs before `isMounted` and is
      ignored. Test: `tests/unit/runtime/update-highlight.test.ts`.
- [x] Emits timeline: works as-is. Vapor `emit` goes through core `baseEmit`, which fires
      `component:emit` with the Vapor instance. Test: the emits case in `vapor-tree-hooks.test.ts`.
- [x] Live `v-for` reorder for Vapor. Vapor never emits `component:updated`, so the runtime
      turns the same `perf:end` into a `component:update` for that instance. It goes
      through the VDOM path: debounced with `updateDebounceMs`, skipped unless visible,
      and the child `domOrder` refresh from #1184 runs only when the instance is expanded.
      Test: the live reorder case in `vapor-tree-hooks.test.ts`.
- Perf hooks fire in dev and with `__VUE_PROD_DEVTOOLS__`, regardless of
  `app.config.performance`.

### Phase 7 — Client / UI

- [x] Pure Vapor apps show a `vapor` badge in the app list and app selector (`AppSnapshot.vapor`).
      Only non-Vapor apps show the `vapor` tag on Vapor components in mixed trees.
      Test: `tests/integration/runtime/vapor-component-tree.test.ts`.
- [x] Vapor props have `editable: false`; the client respects it. Empty data/computed/inject
      sections are omitted by the state inspector.
- Not planned: a Vapor docs section listing supported features and limitations.

## 4. Testing

- [x] **Unit fixtures** (`tests/fixtures/runtime.ts`): `createVaporTreeFixture` models the Vue
      `3.6.0-rc.15` block shapes for dynamic and slot fragments, keyed `v-for` rows, block and
      element-nested teleports, KeepAlive cache entries, and VDOM interop.
      `tests/unit/runtime/vapor-tree.test.ts` checks component traversal, render keys, fragment
      flags, teleport tags, and visible root DOM nodes without mounting Vue.
- [x] **Integration** (happy-dom, real `vue@3.6.0-rc.15` via the test alias):
      `createVaporApp` and `createApp + vaporInteropPlugin` with `setDevtoolsHook`;
      assert tree shape, `v-if` toggle / `v-for` add/remove reflected after a refresh,
      DOM elements collected, picker resolves Vapor nodes, setup state readable, props read-only.
      Covered by `tests/integration/runtime/vapor-{component-tree,tree-hooks,dom,picker,state}.test.ts`.
- Not planned: **Manual** `pnpm play:vapor` pass over every scenario in the playground.

## 5. Open questions

1. ~~Is periodic polling acceptable for HMR/unmount detection, or should we push upstream
   for proper `component:added/removed` events first?~~ Resolved upstream in core#16027.
2. Production-devtools Vapor builds have no setup state — acceptable limitation?
3. Should interop wrapper uids / `VaporAsyncComponentWrapper` be hidden by default?
4. Vue 3.6 is still RC: re-verify field names (`__vf` bits, `block`, `pendingBlock`,
   `$key`) at 3.6.0 final.
5. Checked on Vue `3.6.0-rc.15`:
   - `VaporTransition`: the component tree displays it by name. Not planned: picking or
     highlighting leaving content during a leave transition. Vue unmounts the instance before
     the leave animation ends, so the leaving DOM resolves to the nearest mounted ancestor.
     Test: `tests/integration/runtime/vapor-tree-hooks.test.ts`.
   - `VaporTransitionGroup`: live row keys stay in sync with snapshots when rows are added,
     removed, or reordered in a tagless group, including single-row lists. Not planned: row
     keys for a group with `tag`, since Vue keeps the original `v-for` keys out of reach.
     Test: `tests/integration/runtime/vapor-tree-hooks.test.ts`.
   - Custom elements (`defineVaporCustomElement`): each element is its own app. The component
     picker selects the root when the host is clicked and the owning child component for clicks
     inside its open shadow root.
     Test: `tests/integration/runtime/vapor-picker.test.ts`.
   - SSR hydration (`createVaporSSRApp`): verified manually on hydrated markup; tree, state,
     highlight, and picker work with no Vapor-specific code. No automated test. Streaming,
     mismatches, and Suspense are untested.

## 6. Suggested order

Phase 0 → 1 → 3 (visible value: tree + highlight) → 2 (liveness) → 4 (picker) →
5 → 6 → 7. Each phase lands with its tests.
