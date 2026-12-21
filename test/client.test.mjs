// Client-side checks for the library's press-and-hold drag selection.
//
// The first five checks cover the DOM-free range/selection helpers and the
// wiring that connects them to rows, checkboxes and pointer listeners. The
// last five mount the real page component in a tiny React-hook stub with a
// synthetic DOM and drive its real mouse handlers end-to-end. No browser or
// real DSH profile is touched.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const checks = []
function check(name, fn) {
  checks.push({ name, fn })
}

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Load client.js as a fresh module instance and return the factory result.
 *
 * @param {boolean|undefined} testFlag whether the test-hook global is set.
 * @returns {Promise<object>} plugin definition returned by the factory.
 */
async function loadPlugin(testFlag) {
  let captured = null
  globalThis.window = {
    // undefined leaves the flag absent, like a normal browser load.
    ...(testFlag === undefined ? {} : { __DSH_SESSIONS_LIBRARY_CLIENT_TEST__: testFlag }),
    __ModuleLoader__: { load(spec) { captured = spec } },
    localStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
  }
  await import('../client.js?client-test=' + String(testFlag) + '-' + String(Date.now()))
  assert.ok(captured && captured.id === 'dsh-sessions-library', 'client module must register itself')
  return captured.factory((name) => {
    if (name === 'react') return { createElement() { return null } }
    throw new Error('unexpected require: ' + name)
  })
}

const plugin = await loadPlugin(true)
assert.ok(plugin.__test, 'the test flag must expose the pure helpers')
const { dragSelectionRange, dragSelectionUpdate } = plugin.__test
const rows = ['s1', 's2', 's3', 's4', 's5']

check('a drag range covers both ends in either direction', () => {
  assert.deepEqual(dragSelectionRange(rows, 's2', 's4'), ['s2', 's3', 's4'])
  assert.deepEqual(dragSelectionRange(rows, 's4', 's2'), ['s2', 's3', 's4'])
  assert.deepEqual(dragSelectionRange(rows, 's3', 's3'), ['s3'])
  assert.deepEqual(dragSelectionRange(rows, 's1', 's5'), rows)
  assert.deepEqual(dragSelectionRange(rows, 'missing', 's2'), [])
  assert.deepEqual(dragSelectionRange(rows, 's2', 'missing'), [])
})

check('a drag target applies to the range only and leaves outside rows alone', () => {
  const before = { s1: true, s5: true }
  const selected = dragSelectionUpdate(before, rows, 's2', 's4', true)
  assert.deepEqual(selected, { s1: true, s2: true, s3: true, s4: true, s5: true })
  assert.equal(before.s2, undefined, 'the previous map must not be mutated')
  const cleared = dragSelectionUpdate(selected, rows, 's4', 's2', false)
  assert.deepEqual(cleared, { s1: true, s5: true })
  const upward = dragSelectionUpdate({}, rows, 's5', 's3', true)
  assert.deepEqual(upward, { s3: true, s4: true, s5: true })
})

check('an unchanged or empty sweep returns the same selection object', () => {
  const both = { s2: true, s3: true }
  assert.equal(dragSelectionUpdate(both, rows, 's2', 's3', true), both)
  const one = { s2: true }
  assert.equal(dragSelectionUpdate(one, rows, 's3', 's4', false), one)
  assert.equal(dragSelectionUpdate(both, rows, 'gone', 's2', true), both)
  assert.equal(dragSelectionUpdate(both, rows, 's2', 'gone', false), both)
  const empty = { s2: true }
  assert.equal(dragSelectionUpdate(empty, [], 's2', 's3', true), empty)
})

check('the browser build does not expose the test helpers', async () => {
  // A normal load has no flag at all; a false flag must behave the same way.
  for (const flag of [undefined, false]) {
    const production = await loadPlugin(flag)
    assert.equal(Object.prototype.hasOwnProperty.call(production, '__test'), false)
    assert.equal(typeof production.apply, 'function')
  }
})

check('drag wiring reaches rows, checkboxes, pointer listeners and CSS', () => {
  const required = [
    ['row session id', "'data-session-id': session.id,"],
    ['row begins drag', 'beginSessionDrag(session.id, event)'],
    ['row buttons excluded', "target.closest('button, a, input, textarea, select')"],
    ['row click guard', 'if (dragClickSuppressed()) return'],
    ['checkbox click guard', "if (event && event.type === 'click' && dragClickSuppressed()) return"],
    ['window mousemove', "window.addEventListener('mousemove', onMouseMove)"],
    ['window mouseup', "window.addEventListener('mouseup', onMouseUp)"],
    ['window mouseout', "window.addEventListener('mouseout', onMouseOut)"],
    ['root dragging attribute', "'data-row-dragging': rowDragging ? 'true' : undefined"],
    ['grabbing cursor', '.sl-root[data-row-dragging="true"] .sl-row { cursor: grabbing; }'],
    ['toolbar hint', "'按住拖动可连续勾选'"],
  ]
  for (const [label, marker] of required) {
    assert.ok(clientSource.includes(marker), 'missing drag wiring: ' + label)
  }
  assert.equal(
    clientSource.split('requestAnimationFrame(stepSessionDragAutoScroll)').length - 1,
    2,
    'auto-scroll must be scheduled by both the edge probe and its own loop',
  )
  assert.ok(clientSource.includes('user-select: none; -webkit-user-select: none;'), 'rows must suppress text selection')
  assert.ok(clientSource.includes('const [rowDragging, setRowDragging]'), 'dragging state must exist')
})

// ---------------------------------------------------------------------------
// Behavioural harness: mount the real page with stub React hooks + DOM.
// ---------------------------------------------------------------------------

const HARNESS_ROW_HEIGHT = 40
const HARNESS_VIEW_TOP = 100
const HARNESS_VIEW_HEIGHT = 160
let harnessModuleCounter = 0

function harnessFlatChildren(children) {
  return children
    .flat(Infinity)
    .filter((child) => child !== null && child !== undefined && child !== false && child !== true)
}

function harnessWalk(node, visit) {
  if (Array.isArray(node)) {
    for (const child of node) harnessWalk(child, visit)
    return
  }
  if (!node || typeof node !== 'object') return
  visit(node)
  if (node.props && node.props.children !== undefined) harnessWalk(node.props.children, visit)
}

/**
 * Mount the real client page with a miniature React hook runner and a
 * synthetic DOM, so its actual mouse handlers can be driven without a browser.
 *
 * The viewport geometry is deliberately small (seven visible rows at 40 px,
 * with a 160 px scroll window) so the edge auto-scroll path runs in a few
 * animation frames.
 *
 * @returns {Promise<object>} harness controls (rows, drag events, settling).
 */
async function createClientHarness() {
  const makeSessions = (ids, workTitle, cwd) => ids.map((id, index) => ({
    id,
    title: workTitle + ' 会话 ' + id,
    updatedAt: 2000000 - index * 1000,
    archived: false,
    pinned: false,
    running: false,
    cwd,
    origin: 'user',
  }))
  const snapshot = {
    workspaces: [
      {
        id: 'g1',
        title: '工作区一',
        path: 'C:/w1',
        // Eight sessions, but only the first five render before「查看全部」.
        sessions: makeSessions(['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'], '工作区一', 'C:/w1'),
      },
      { id: 'g2', title: '工作区二', path: 'C:/w2', sessions: makeSessions(['t1', 't2'], '工作区二', 'C:/w2') },
    ],
    ungrouped: { sessions: [] },
    sources: { workspaces: 2, sessions: 10, summaries: 10, titles: 10 },
    bootAt: 123456,
  }

  const windowListeners = new Map()
  const documentListeners = new Map()
  function addListener(map, type, fn) {
    if (!map.has(type)) map.set(type, [])
    map.get(type).push(fn)
  }
  function removeListener(map, type, fn) {
    const list = map.get(type)
    if (!list) return
    const index = list.indexOf(fn)
    if (index >= 0) list.splice(index, 1)
  }
  function emit(map, type, event) {
    for (const fn of [...(map.get(type) || [])]) fn(event)
  }

  const storage = new Map()
  storage.set(
    'dsh-sessions-library:expanded',
    JSON.stringify({ unarchived: { g1: true, g2: true }, all: { g1: true, g2: true } }),
  )
  storage.set('dsh-sessions-library:boot', '123456')
  const localStorageStub = {
    getItem(key) { return storage.has(key) ? storage.get(key) : null },
    setItem(key, value) { storage.set(key, String(value)) },
    removeItem(key) { storage.delete(key) },
  }

  let captured = null
  const windowStub = {
    __ModuleLoader__: { load(spec) { captured = spec } },
    localStorage: localStorageStub,
    addEventListener(type, fn) { addListener(windowListeners, type, fn) },
    removeEventListener(type, fn) { removeListener(windowListeners, type, fn) },
  }
  const documentStub = {
    visibilityState: 'visible',
    addEventListener(type, fn) { addListener(documentListeners, type, fn) },
    removeEventListener(type, fn) { removeListener(documentListeners, type, fn) },
    elementFromPoint(x, y) {
      if (y < HARNESS_VIEW_TOP || y >= HARNESS_VIEW_TOP + HARNESS_VIEW_HEIGHT) {
        return { closest() { return null } }
      }
      for (const row of api.rows()) {
        const rect = row.element.getBoundingClientRect()
        if (y >= rect.top && y < rect.bottom && x >= rect.left && x <= rect.right) return row.element
      }
      return { closest() { return null } }
    },
  }
  globalThis.window = windowStub
  globalThis.document = documentStub
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => snapshot })

  let rafCounter = 0
  const rafQueue = new Map()
  globalThis.requestAnimationFrame = (fn) => {
    rafCounter += 1
    rafQueue.set(rafCounter, fn)
    return rafCounter
  }
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue.delete(id)
  }

  harnessModuleCounter += 1
  await import(new URL('../client.js', import.meta.url).href + '?client-harness=' + String(harnessModuleCounter))

  // --- miniature React hook runner -----------------------------------------
  const hooks = []
  let hookIndex = 0
  let rendering = false
  let scheduled = false
  let renderEffectQueue = null
  let renderFn = null
  let tree = null

  function scheduleRender() {
    if (rendering || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      render()
    })
  }

  function sameDeps(left, right) {
    if (left === undefined || right === undefined) return false
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) if (!Object.is(left[i], right[i])) return false
    return true
  }

  const React = {
    createElement(type, config, ...children) {
      const props = { ...(config || {}) }
      const flat = harnessFlatChildren(children)
      if (flat.length > 0 || !('children' in props)) props.children = flat
      return { type, props }
    },
    useState(initial) {
      const index = hookIndex++
      if (!hooks[index]) hooks[index] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
      const slot = hooks[index]
      const setState = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
        scheduleRender()
      }
      return [slot.value, setState]
    },
    useRef(initial) {
      const index = hookIndex++
      if (!hooks[index]) hooks[index] = { kind: 'ref', current: initial }
      return hooks[index]
    },
    useMemo(factory) {
      hookIndex += 1
      return factory()
    },
    useEffect(fn, deps) {
      renderEffectQueue.push({ index: hookIndex++, fn, deps })
    },
    useLayoutEffect(fn, deps) {
      renderEffectQueue.push({ index: hookIndex++, fn, deps })
    },
  }

  function runEffects(effects) {
    for (const effect of effects) {
      const slot = hooks[effect.index]
      if (slot && slot.kind === 'effect' && sameDeps(slot.deps, effect.deps)) continue
      if (slot && slot.kind === 'effect' && typeof slot.cleanup === 'function') slot.cleanup()
      const nextSlot = { kind: 'effect', fn: effect.fn, deps: effect.deps, cleanup: null }
      hooks[effect.index] = nextSlot
      const result = effect.fn()
      if (typeof result === 'function') nextSlot.cleanup = result
    }
  }

  // --- synthetic DOM refs ----------------------------------------------------
  let scrollTop = 0
  const rowNodes = () => {
    const nodes = []
    harnessWalk(tree, (node) => {
      if (node.props && node.props.className === 'sl-row' && typeof node.props['data-session-id'] === 'string') {
        nodes.push(node)
      }
    })
    return nodes
  }
  const maxScroll = () => Math.max(0, rowNodes().length * HARNESS_ROW_HEIGHT - HARNESS_VIEW_HEIGHT)
  const scrollDom = {
    get scrollTop() { return scrollTop },
    set scrollTop(value) {
      const next = Number(value)
      scrollTop = Math.min(maxScroll(), Math.max(0, Number.isFinite(next) ? next : 0))
    },
    getBoundingClientRect() {
      return {
        top: HARNESS_VIEW_TOP,
        bottom: HARNESS_VIEW_TOP + HARNESS_VIEW_HEIGHT,
        left: 0,
        right: 600,
        width: 600,
        height: HARNESS_VIEW_HEIGHT,
      }
    },
  }
  const rootDom = {
    contains(element) {
      return element === rootDom || element === scrollDom || Boolean(element && element.__row)
    },
    querySelectorAll(selector) {
      if (!selector.includes('.sl-row')) return []
      return api.rows().map((row) => row.element)
    },
  }

  function syncRefs() {
    harnessWalk(tree, (node) => {
      const ref = node.props && node.props.ref
      if (!ref || typeof ref !== 'object' || !('current' in ref)) return
      if (node.props.className === 'sl-root') ref.current = rootDom
      else if (node.props.className === 'sl-scroll') ref.current = scrollDom
    })
  }

  function render() {
    if (typeof renderFn !== 'function') return
    rendering = true
    hookIndex = 0
    renderEffectQueue = []
    try {
      tree = renderFn()
    } finally {
      rendering = false
    }
    syncRefs()
    runEffects(renderEffectQueue)
    renderEffectQueue = null
  }

  const api = {
    opened: [],
    scrollTop: () => scrollTop,
    rafPending: () => rafQueue.size,
    rows() {
      return rowNodes().map((node, index) => {
        const id = node.props['data-session-id']
        const element = {
          __row: true,
          id,
          getAttribute(name) { return name === 'data-session-id' ? id : null },
          closest(selector) { return selector === '.sl-row[data-session-id]' ? element : null },
          getBoundingClientRect() {
            const top = HARNESS_VIEW_TOP + index * HARNESS_ROW_HEIGHT - scrollTop
            return { top, bottom: top + HARNESS_ROW_HEIGHT, left: 0, right: 600, width: 600, height: HARNESS_ROW_HEIGHT }
          },
        }
        return { id, node, element, checked: node.props['data-checked'] === 'true' }
      })
    },
    row(id) {
      const row = api.rows().find((candidate) => candidate.id === id)
      if (!row) throw new Error('row not found: ' + id)
      return row
    },
    checkboxNode(id) {
      let found = null
      harnessWalk(api.row(id).node.props.children, (node) => {
        if (!found && node.props && node.props.role === 'checkbox') found = node
      })
      if (!found) throw new Error('checkbox not found: ' + id)
      return found
    },
    selectedIds() {
      return api.rows().filter((row) => row.checked).map((row) => row.id)
    },
    rootProp(name) {
      let value
      harnessWalk(tree, (node) => {
        if (node.props && node.props.className === 'sl-root') value = node.props[name]
      })
      return value
    },
    mouseDown(id, options = {}) {
      const row = api.row(id)
      const y = options.y === undefined ? row.element.getBoundingClientRect().top + 10 : options.y
      const target = options.buttonTarget === true
        ? { closest(selector) { return selector.includes('button') ? {} : null } }
        : { closest() { return null } }
      row.node.props.onMouseDown({
        button: options.button === undefined ? 0 : options.button,
        clientX: options.x === undefined ? 20 : options.x,
        clientY: y,
        target,
      })
      return y
    },
    moveMouse(y, options = {}) {
      emit(windowListeners, 'mousemove', {
        buttons: options.buttons === undefined ? 1 : options.buttons,
        clientX: options.x === undefined ? 20 : options.x,
        clientY: y,
      })
    },
    mouseUp() {
      emit(windowListeners, 'mouseup', {})
    },
    leaveWindow() {
      emit(windowListeners, 'mouseout', { relatedTarget: null })
    },
    clickRow(id) {
      api.row(id).node.props.onClick({})
    },
    clickCheckbox(id) {
      api.checkboxNode(id).props.onClick({ type: 'click', stopPropagation() {} })
    },
    keyboardCheckbox(id) {
      api.checkboxNode(id).props.onKeyDown({ key: ' ', preventDefault() {}, stopPropagation() {} })
    },
    drainRaf(limit = 40) {
      let count = 0
      while (rafQueue.size > 0 && count < limit) {
        const first = rafQueue.entries().next().value
        rafQueue.delete(first[0])
        first[1](0)
        count += 1
      }
      return count
    },
    async settle() {
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    },
    async mount() {
      let Page = null
      const ctx = {
        get(name) {
          if (name === 'uiWorkspace') return { openSession: (sessionId) => { api.opened.push(sessionId) } }
          if (name === 'sessions') return { refresh: async () => {} }
          return null
        },
        slots: {
          inject(name, callback) { callback() },
          register(spec, component) {
            if (spec && spec.name === 'main') Page = component
            return () => {}
          },
        },
      }
      const loaded = captured.factory((name) => {
        if (name === 'react') return React
        throw new Error('unexpected require: ' + name)
      })
      loaded.apply(ctx)
      renderFn = Page
      render()
      await api.settle()
      return api
    },
    unmount() {
      for (const slot of hooks) {
        if (slot && slot.kind === 'effect' && typeof slot.cleanup === 'function') {
          slot.cleanup()
          slot.cleanup = null
        }
      }
      for (const id of [...rafQueue.keys()]) rafQueue.delete(id)
    },
  }

  return api
}

/**
 * Run one behavioural check inside a freshly mounted harness.
 *
 * @param {Function} fn async body receiving harness controls.
 * @returns {Promise<void>} resolution after the harness is unmounted.
 */
async function withHarness(fn) {
  const harness = await createClientHarness()
  try {
    await harness.mount()
    await fn(harness)
  } finally {
    harness.unmount()
  }
}

// Coordinates use the harness geometry: seven rendered rows at 40 px each,
// starting at y=100 inside a 160 px-high scroll viewport.
const ROW_STEP = HARNESS_ROW_HEIGHT

check('a drag over row bodies selects the range and swallows the release click', () => withHarness(async (h) => {
  assert.deepEqual(h.rows().map((row) => row.id), ['s1', 's2', 's3', 's4', 's5', 't1', 't2'])
  const startY = h.mouseDown('s2')
  const targetY = h.row('s4').element.getBoundingClientRect().top + 10
  assert.ok(targetY - startY >= 2 * ROW_STEP)
  h.moveMouse(targetY)
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s2', 's3', 's4'])
  assert.equal(h.rootProp('data-row-dragging'), 'true')
  h.mouseUp()
  await h.settle()
  assert.equal(h.rootProp('data-row-dragging'), undefined)
  // The release still emits one click; it must not open the session...
  h.clickRow('s2')
  assert.deepEqual(h.opened, [])
  // ...while an ordinary click on another row keeps opening it.
  h.clickRow('s1')
  assert.deepEqual(h.opened, ['s1'])
  // A checkbox click still toggles exactly once.
  h.mouseDown('s1')
  h.mouseUp()
  h.clickCheckbox('s1')
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s1', 's2', 's3', 's4'])
}))

check('a drag from a checked row unselects and a swept checkbox click is not replayed', () => withHarness(async (h) => {
  h.mouseDown('s2')
  h.moveMouse(h.row('s4').element.getBoundingClientRect().top + 10)
  await h.settle()
  h.mouseUp()
  h.clickRow('s2')
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s2', 's3', 's4'])
  // Starting on a checked row flips the target to uncheck for the whole sweep.
  h.mouseDown('s2')
  h.moveMouse(h.row('s3').element.getBoundingClientRect().top + 10)
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s4'])
  h.mouseUp()
  // The sweep's trailing click lands on s2's checkbox; it is consumed.
  h.clickCheckbox('s2')
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s4'])
  // A plain checkbox click toggles once, and keyboard activation is unaffected.
  h.mouseDown('s1')
  h.mouseUp()
  h.clickCheckbox('s1')
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s1', 's4'])
  h.keyboardCheckbox('s1')
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s4'])
}))

check('a drag near the list edge auto-scrolls and keeps selecting revealed rows', () => withHarness(async (h) => {
  h.mouseDown('s2')
  h.moveMouse(HARNESS_VIEW_TOP + HARNESS_VIEW_HEIGHT - 5)
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s2', 's3', 's4'])
  assert.equal(h.rafPending(), 1, 'the edge zone must schedule the auto-scroll loop')
  const frames = h.drainRaf(30)
  await h.settle()
  assert.ok(frames > 3, 'auto-scroll must take several animation frames')
  assert.equal(h.scrollTop(), 120, 'seven rows * 40 px - 160 px viewport')
  assert.deepEqual(h.selectedIds(), ['s2', 's3', 's4', 's5', 't1', 't2'])
  assert.equal(h.rafPending(), 0, 'auto-scroll must stop at the end of the list')
  h.mouseUp()
  await h.settle()
  // Sweeping from the checked bottom row back to the top edge clears the rows
  // again while the list scrolls up.
  h.mouseDown('t2')
  h.moveMouse(HARNESS_VIEW_TOP + 5)
  await h.settle()
  assert.ok(h.rafPending() > 0)
  h.drainRaf(30)
  await h.settle()
  assert.equal(h.scrollTop(), 0)
  assert.deepEqual(h.selectedIds(), [])
  h.mouseUp()
  await h.settle()
}))

check('row buttons, right clicks and tiny movement keep normal click behaviour', () => withHarness(async (h) => {
  // A row's own button (取消归档) must not arm a drag.
  h.mouseDown('s1', { buttonTarget: true })
  h.moveMouse(h.row('s3').element.getBoundingClientRect().top + 10)
  await h.settle()
  assert.deepEqual(h.selectedIds(), [])
  h.mouseUp()
  // Neither does the secondary mouse button.
  h.mouseDown('s1', { button: 2 })
  h.moveMouse(h.row('s3').element.getBoundingClientRect().top + 10)
  await h.settle()
  assert.deepEqual(h.selectedIds(), [])
  h.mouseUp()
  // Under the movement threshold the gesture stays a normal row click.
  const startY = h.mouseDown('s1')
  h.moveMouse(startY + 3)
  await h.settle()
  h.mouseUp()
  h.clickRow('s1')
  assert.deepEqual(h.opened, ['s1'])
  assert.deepEqual(h.selectedIds(), [])
}))

check('leaving the window ends a drag and stops its auto-scroll', () => withHarness(async (h) => {
  h.mouseDown('s2')
  h.moveMouse(HARNESS_VIEW_TOP + HARNESS_VIEW_HEIGHT - 5)
  await h.settle()
  assert.equal(h.rafPending(), 1)
  assert.deepEqual(h.selectedIds(), ['s2', 's3', 's4'])
  h.leaveWindow()
  assert.equal(h.rafPending(), 0, 'mouseout must cancel the pending animation frame')
  await h.settle()
  assert.equal(h.scrollTop(), 0, 'no further scrolling may happen after leaving')
  assert.equal(h.rootProp('data-row-dragging'), undefined)
  assert.deepEqual(h.selectedIds(), ['s2', 's3', 's4'])
  assert.equal(h.drainRaf(), 0)
}))

let passed = 0
for (const { name, fn } of checks) {
  try {
    await fn()
    passed += 1
    console.log('PASS ' + name)
  } catch (failure) {
    console.error('FAIL ' + name + ': ' + (failure && failure.message ? failure.message : String(failure)))
    process.exitCode = 1
  }
}
console.log('\n' + String(passed) + '/' + String(checks.length) + ' client checks passed')
if (passed !== checks.length) process.exitCode = 1
