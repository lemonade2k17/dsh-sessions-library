// Client-side checks for the drag-selection gesture across library rows,
// workspace headers and recycle-bin entries.
//
// The first five checks cover the DOM-free range/selection helpers and the
// wiring that connects them to the selectable items, checkboxes and pointer
// listeners. The remaining checks mount the real page component in a tiny
// React-hook stub with a synthetic DOM and drive its real mouse handlers. No
// browser or real DSH profile is touched.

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
const { dragSelectionRange, dragSelectionUpdate, applySelectionTarget } = plugin.__test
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
  // The id-set helper used by the heterogeneous item runner behaves the same.
  assert.deepEqual(applySelectionTarget({ s1: true, s3: true }, ['s2', 's3'], false), { s1: true })
  assert.deepEqual(applySelectionTarget({}, ['group:g1', 'session:s2'], true), { 'group:g1': true, 'session:s2': true })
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
  assert.equal(applySelectionTarget(both, ['s2', 's3'], true), both)
  assert.equal(applySelectionTarget(one, ['s2'], true), one)
  assert.deepEqual(applySelectionTarget(one, ['s2'], false), {})
})

check('the browser build does not expose the test helpers', async () => {
  // A normal load has no flag at all; a false flag must behave the same way.
  for (const flag of [undefined, false]) {
    const production = await loadPlugin(flag)
    assert.equal(Object.prototype.hasOwnProperty.call(production, '__test'), false)
    assert.equal(typeof production.apply, 'function')
  }
})

check('drag wiring reaches rows, workspace headers, trash cards, listeners and CSS', () => {
  const required = [
    ['session item attrs', "'data-drag-item': 'session:' + session.id,"],
    ['session drag start', "beginDrag('session', session.id, event)"],
    ['group header item attrs', "'data-drag-item': 'group:' + group.id,"],
    ['group header drag start', "beginDrag('group', group.id, event)"],
    ['trash card item attrs', "'data-drag-item': 'trash:' + family.key,"],
    ['trash card drag start', "beginDrag('trash', family.key, event)"],
    ['item DOM query', "root.querySelectorAll('[data-drag-item]')"],
    ['item pointer lookup', "element.closest('[data-drag-item]')"],
    ['row buttons excluded', "target.closest('button, a, input, textarea, select')"],
    ['window mousemove', "window.addEventListener('mousemove', onMouseMove)"],
    ['window mouseup', "window.addEventListener('mouseup', onMouseUp)"],
    ['window mouseout', "window.addEventListener('mouseout', onMouseOut)"],
    ['root dragging attribute', "'data-selection-dragging': selectionDragging ? 'true' : undefined"],
    ['grabbing cursor row', '.sl-root[data-selection-dragging="true"] .sl-row,'],
    ['grabbing cursor header', '.sl-root[data-selection-dragging="true"] .sl-group-head[data-group-id],'],
    ['grabbing cursor trash', '.sl-root[data-selection-dragging="true"] .sl-trash-family { cursor: grabbing; }'],
    ['header/trash text selection off', '.sl-group-head, .sl-trash-family { user-select: none; -webkit-user-select: none; }'],
    ['toolbar hint', "'按住拖动可连续勾选'"],
  ]
  for (const [label, marker] of required) {
    assert.ok(clientSource.includes(marker), 'missing drag wiring: ' + label)
  }
  assert.equal(clientSource.split('requestAnimationFrame(stepDragAutoScroll)').length - 1, 2,
    'auto-scroll must be scheduled by both the edge probe and its own loop')
  assert.equal(clientSource.split("if (dragClickSuppressed()) return").length - 1, 2,
    'the row and workspace-header click handlers both consume the guard')
  assert.equal(clientSource.split("if (event && event.type === 'click' && dragClickSuppressed()) return").length - 1, 3,
    'row, workspace-header and trash-family checkboxes all consume the guard')
  assert.equal(clientSource.split("beginDrag('group', group.id, event)").length - 1, 1)
  assert.equal(clientSource.split("beginDrag('trash', family.key, event)").length - 1, 1)
  assert.ok(clientSource.includes('const [selectionDragging, setSelectionDragging]'), 'dragging state must exist')
  assert.ok(clientSource.includes('const groupsRef = React.useRef([])'), 'latest-groups ref must exist')
  // The dialog family cards share a style helper but must not gain drag wiring;
  // only the trash card markup carries the item attributes.
  assert.equal(clientSource.split("className: 'sl-trash-family'").length - 1, 1,
    'only the trash list card may carry the drag-item class')
  assert.equal(clientSource.split("'data-family-key': family.key").length - 1, 1,
    'only the trash list card may carry a drag key')
  assert.equal(clientSource.split('data-group-id').length - 1, 2,
    'workspace ids belong to the library header attribute and its grabbing selector only')
  assert.equal(clientSource.split("if (element.getAttribute('data-removing') === 'true') continue").length - 1, 1,
    'fading trash cards must be skipped by the drag range')
})

// ---------------------------------------------------------------------------
// Behavioural harness: mount the real page with stub React hooks + DOM.
// ---------------------------------------------------------------------------

const HARNESS_ROW_HEIGHT = 40
const HARNESS_VIEW_TOP = 100
const HARNESS_VIEW_HEIGHT = 240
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

function harnessText(children) {
  if (typeof children === 'string' || typeof children === 'number') return String(children)
  if (Array.isArray(children)) return children.map(harnessText).join('')
  if (children && typeof children === 'object') return harnessText(children.props && children.props.children)
  return ''
}

function harnessCheckboxNode(node) {
  let found = null
  harnessWalk(node.props.children, (child) => {
    if (!found && child.props && child.props.role === 'checkbox') found = child
  })
  return found
}

/**
 * Mount the real client page with a miniature React hook runner and a
 * synthetic DOM, so its actual mouse handlers can be driven without a browser.
 *
 * Drag items (workspace headers, session rows, trash cards) each occupy a
 * 40px slot in DOM order; the viewport defaults to 240px so the edge
 * auto-scroll path runs in a few animation frames. Group-level checks pass a
 * taller viewport so both headers and expanded rows are reachable at once.
 *
 * @param {{ viewHeight?: number }} [options] harness geometry overrides.
 * @returns {Promise<object>} harness controls (items, drag events, settling).
 */
async function createClientHarness(options = {}) {
  const viewHeight = Number(options.viewHeight) > 0 ? Number(options.viewHeight) : HARNESS_VIEW_HEIGHT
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
  const g1Sessions = makeSessions(['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'], '工作区一', 'C:/w1')
  // One archived session lives in g1: it is hidden by the unarchived filter and
  // must stay untouched by a workspace-header drag in that filtered view.
  g1Sessions.push({
    id: 's9',
    title: '工作区一 会话 s9（已归档）',
    updatedAt: 500000,
    archived: true,
    pinned: false,
    running: false,
    cwd: 'C:/w1',
    origin: 'user',
  })
  const snapshot = {
    workspaces: [
      {
        id: 'g1',
        title: '工作区一',
        path: 'C:/w1',
        // Eight active sessions plus the archived s9; the preview shows five.
        sessions: g1Sessions,
      },
      { id: 'g2', title: '工作区二', path: 'C:/w2', sessions: makeSessions(['t1', 't2'], '工作区二', 'C:/w2') },
    ],
    ungrouped: { sessions: [] },
    sources: { workspaces: 2, sessions: 11, summaries: 11, titles: 11 },
    bootAt: 123456,
  }
  const trashBase = (entryName, sessionId, familyRoot, title, role, deletedAt, sizeBytes, workspaceId, workspaceTitle, workspacePath) => ({
    entryName,
    sessionId,
    familyRoot,
    title,
    role,
    deletedAt,
    sizeBytes,
    restoreAvailable: true,
    purge: false,
    pending: false,
    workspacesRecorded: true,
    workspaces: [{ workspaceId, title: workspaceTitle, path: workspacePath }],
  })
  // Seven families (the first also has a subagent member), ordered newest first.
  // Six live in g1 and the last in g2, so the rendered DOM order is ts1..ts7.
  const trashEntries = [
    trashBase('ts1', 'ts1', 'ts1', '回收站会话一', 'root', 7000000, 1048576, 'g1', '工作区一', 'C:/w1'),
    trashBase('ts1-child', 'ts1-child', 'ts1', '回收站子会话', 'subagent', 7000000, 524288, 'g1', '工作区一', 'C:/w1'),
    trashBase('ts2', 'ts2', 'ts2', '回收站会话二', 'root', 6000000, 2048, 'g1', '工作区一', 'C:/w1'),
    trashBase('ts3', 'ts3', 'ts3', '回收站会话三', 'root', 5000000, 4096, 'g1', '工作区一', 'C:/w1'),
    trashBase('ts4', 'ts4', 'ts4', '回收站会话四', 'root', 4000000, 4096, 'g1', '工作区一', 'C:/w1'),
    trashBase('ts5', 'ts5', 'ts5', '回收站会话五', 'root', 3000000, 4096, 'g1', '工作区一', 'C:/w1'),
    trashBase('ts6', 'ts6', 'ts6', '回收站会话六', 'root', 2000000, 4096, 'g1', '工作区一', 'C:/w1'),
    trashBase('ts7', 'ts7', 'ts7', '回收站会话七', 'root', 1000000, 4096, 'g2', '工作区二', 'C:/w2'),
  ]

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
      if (y < HARNESS_VIEW_TOP || y >= HARNESS_VIEW_TOP + viewHeight || x < 0 || x > 600) {
        return { closest() { return null } }
      }
      for (const item of api.items()) {
        const rect = item.element.getBoundingClientRect()
        if (y >= rect.top && y < rect.bottom) return item.element
      }
      return { closest() { return null } }
    },
  }
  globalThis.window = windowStub
  globalThis.document = documentStub
  globalThis.fetch = async (url) => {
    if (String(url).includes('trash-list')) {
      return { ok: true, status: 200, json: async () => ({ entries: trashEntries }) }
    }
    return { ok: true, status: 200, json: async () => snapshot }
  }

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
  const dragItemNodes = () => {
    const nodes = []
    harnessWalk(tree, (node) => {
      if (node.props && typeof node.props['data-drag-item'] === 'string') nodes.push(node)
    })
    return nodes
  }
  const maxScroll = () => Math.max(0, dragItemNodes().length * HARNESS_ROW_HEIGHT - viewHeight)
  const scrollDom = {
    get scrollTop() { return scrollTop },
    set scrollTop(value) {
      const next = Number(value)
      scrollTop = Math.min(maxScroll(), Math.max(0, Number.isFinite(next) ? next : 0))
    },
    getBoundingClientRect() {
      return {
        top: HARNESS_VIEW_TOP,
        bottom: HARNESS_VIEW_TOP + viewHeight,
        left: 0,
        right: 600,
        width: 600,
        height: viewHeight,
      }
    },
  }
  const rootDom = {
    contains(element) {
      return element === rootDom || element === scrollDom || Boolean(element && element.__item)
    },
    querySelectorAll(selector) {
      if (selector !== '[data-drag-item]') return []
      return api.items().map((item) => item.element)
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
    items() {
      return dragItemNodes().map((node, index) => {
        const id = node.props['data-drag-item']
        const kind = node.props['data-drag-kind']
        const key = node.props['data-drag-key']
        const element = {
          __item: true,
          id,
          getAttribute(name) {
            if (name === 'data-drag-item') return id
            if (name === 'data-drag-kind') return kind
            if (name === 'data-drag-key') return key
            if (name === 'data-session-id') return kind === 'session' ? key : null
            return null
          },
          closest(selector) {
            if (selector === '[data-drag-item]') return element
            if (selector === '.sl-row[data-session-id]' && kind === 'session') return element
            return null
          },
          getBoundingClientRect() {
            const top = HARNESS_VIEW_TOP + index * HARNESS_ROW_HEIGHT - scrollTop
            return {
              top,
              bottom: top + HARNESS_ROW_HEIGHT,
              left: 0,
              right: 600,
              width: 600,
              height: HARNESS_ROW_HEIGHT,
            }
          },
        }
        const checkbox = harnessCheckboxNode(node)
        const ariaChecked = checkbox ? checkbox.props['aria-checked'] : undefined
        return {
          id,
          kind,
          key,
          node,
          element,
          ariaChecked,
          checked: ariaChecked === 'true' || ariaChecked === 'mixed',
        }
      })
    },
    item(id) {
      const item = api.items().find((candidate) => candidate.id === id)
      if (!item) throw new Error('item not found: ' + id)
      return item
    },
    resolve(id) {
      const direct = api.items().find((candidate) => candidate.id === id)
      if (direct) return direct
      const session = api.items().find((candidate) => candidate.kind === 'session' && candidate.key === id)
      if (session) return session
      throw new Error('drag item not found: ' + id)
    },
    rows() {
      return api.items().filter((item) => item.kind === 'session')
    },
    row(id) {
      const row = api.rows().find((candidate) => candidate.key === id)
      if (!row) throw new Error('row not found: ' + id)
      return row
    },
    selectedIds() {
      return api.rows().filter((row) => row.ariaChecked === 'true').map((row) => row.key)
    },
    trashSelectedKeys() {
      return api.items().filter((item) => item.kind === 'trash' && item.ariaChecked === 'true').map((item) => item.key)
    },
    rootProp(name) {
      let value
      harnessWalk(tree, (node) => {
        if (node.props && node.props.className === 'sl-root') value = node.props[name]
      })
      return value
    },
    mouseDown(id, options = {}) {
      const item = api.resolve(id)
      const y = options.y === undefined ? item.element.getBoundingClientRect().top + 10 : options.y
      const target = options.buttonTarget === true
        ? { closest(selector) { return selector.includes('button') ? {} : null } }
        : { closest() { return null } }
      item.node.props.onMouseDown({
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
    clickGroupHeader(id) {
      api.item(id).node.props.onClick({})
    },
    clickCheckbox(id) {
      const checkbox = harnessCheckboxNode(api.resolve(id).node)
      if (!checkbox) throw new Error('checkbox not found: ' + id)
      checkbox.props.onClick({ type: 'click', stopPropagation() {} })
    },
    keyboardCheckbox(id) {
      const checkbox = harnessCheckboxNode(api.resolve(id).node)
      if (!checkbox) throw new Error('checkbox not found: ' + id)
      checkbox.props.onKeyDown({ key: ' ', preventDefault() {}, stopPropagation() {} })
    },
    clickButton(text, options = {}) {
      let found = null
      harnessWalk(tree, (node) => {
        if (found || node.type !== 'button' || typeof node.props.onClick !== 'function') return
        const label = harnessText(node.props.children).trim()
        if (options.exact === true ? label === text : label.includes(text)) found = node
      })
      if (!found) throw new Error('button not found: ' + text)
      found.props.onClick({})
    },
    async openTrashView() {
      // Header action "回收站" opens the bin; the bin starts collapsed, then
      // "全部展开" renders its family cards for the sweep.
      api.clickButton('回收站', { exact: true })
      await api.settle()
      api.clickButton('全部展开', { exact: true })
      await api.settle()
      return api.items()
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
 * @param {{ viewHeight?: number }} [options] harness geometry overrides.
 * @returns {Promise<void>} resolution after the harness is unmounted.
 */
async function withHarness(fn, options = {}) {
  const harness = await createClientHarness(options)
  try {
    await harness.mount()
    await fn(harness)
  } finally {
    harness.unmount()
  }
}

const ROW_STEP = HARNESS_ROW_HEIGHT
const BOTTOM_EDGE_Y = HARNESS_VIEW_TOP + HARNESS_VIEW_HEIGHT - 5

check('a drag over row bodies selects the range and swallows the release click', () => withHarness(async (h) => {
  assert.deepEqual(h.rows().map((row) => row.key), ['s1', 's2', 's3', 's4', 's5', 't1', 't2'])
  const startY = h.mouseDown('s2')
  const targetY = h.row('s4').element.getBoundingClientRect().top + 10
  assert.ok(targetY - startY >= 2 * ROW_STEP)
  h.moveMouse(targetY)
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s2', 's3', 's4'])
  assert.equal(h.rootProp('data-selection-dragging'), 'true')
  h.mouseUp()
  await h.settle()
  assert.equal(h.rootProp('data-selection-dragging'), undefined)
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
  h.moveMouse(BOTTOM_EDGE_Y)
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s2', 's3', 's4', 's5'])
  assert.equal(h.rafPending(), 1, 'the edge zone must schedule the auto-scroll loop')
  const frames = h.drainRaf(30)
  await h.settle()
  assert.ok(frames > 3, 'auto-scroll must take several animation frames')
  // Nine drag items (two headers + seven rows) * 40px - 240px viewport.
  assert.equal(h.scrollTop(), 120)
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
  h.moveMouse(BOTTOM_EDGE_Y)
  await h.settle()
  assert.equal(h.rafPending(), 1)
  assert.deepEqual(h.selectedIds(), ['s2', 's3', 's4', 's5'])
  h.leaveWindow()
  assert.equal(h.rafPending(), 0, 'mouseout must cancel the pending animation frame')
  await h.settle()
  assert.equal(h.scrollTop(), 0, 'no further scrolling may happen after leaving')
  assert.equal(h.rootProp('data-selection-dragging'), undefined)
  assert.deepEqual(h.selectedIds(), ['s2', 's3', 's4', 's5'])
  assert.equal(h.drainRaf(), 0)
}))

check('dragging across workspace headers selects every session in the swept workspaces', () => withHarness(async (h) => {
  const g2 = h.item('group:g2')
  h.mouseDown('group:g1')
  h.moveMouse(g2.element.getBoundingClientRect().top + 10)
  await h.settle()
  // Rows of both workspaces, including g1's three hidden preview rows.
  assert.deepEqual(h.selectedIds(), ['s1', 's2', 's3', 's4', 's5', 't1', 't2'])
  assert.equal(h.item('group:g1').ariaChecked, 'true')
  assert.equal(h.item('group:g2').ariaChecked, 'true')
  h.mouseUp()
  await h.settle()
  // A sweep's trailing click on a swept workspace checkbox must not toggle it.
  h.clickCheckbox('group:g2')
  await h.settle()
  assert.equal(h.item('group:g2').ariaChecked, 'true')
  // Expanding the preview proves the hidden rows were selected as a whole group.
  h.clickButton('查看全部')
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 't1', 't2'])
  // Starting from an all-selected workspace header clears its whole group,
  // while the other workspace (not swept) stays selected.
  h.mouseDown('group:g1')
  h.moveMouse(h.row('s3').element.getBoundingClientRect().top + 10)
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['t1', 't2'])
  assert.equal(h.item('group:g1').ariaChecked, 'false')
  assert.equal(h.item('group:g2').ariaChecked, 'true')
  h.mouseUp()
  await h.settle()
  // The click after a header sweep must not fold the group; a real click does.
  assert.equal(h.rows().length, 10)
  h.clickGroupHeader('group:g1')
  await h.settle()
  assert.equal(h.rows().length, 10, 'the sweep click guard must swallow the header click')
  h.clickGroupHeader('group:g1')
  await h.settle()
  assert.deepEqual(h.rows().map((row) => row.key), ['t1', 't2'])
  // A collapsed workspace is still a drag item: its header sweeps every session
  // of the group even though no row is rendered.
  h.mouseDown('group:g1')
  h.moveMouse(h.item('group:g2').element.getBoundingClientRect().top + 10)
  await h.settle()
  assert.equal(h.item('group:g1').ariaChecked, 'true')
  assert.deepEqual(h.selectedIds(), ['t1', 't2'])
  h.mouseUp()
  await h.settle()
  // Expand it with a real header click (mousedown clears the sweep's guard).
  h.mouseDown('group:g1')
  h.mouseUp()
  h.clickGroupHeader('group:g1')
  await h.settle()
  // Folding resets「查看全部」, so the reopened group shows its preview again;
  // the header being "all" proves s6..s8 were selected while collapsed.
  assert.deepEqual(
    h.rows().map((row) => row.key),
    ['s1', 's2', 's3', 's4', 's5', 't1', 't2'],
  )
  assert.equal(h.item('group:g1').ariaChecked, 'true')
  h.clickButton('查看全部')
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 't1', 't2'])
}, { viewHeight: 480 }))

check('a partially selected workspace header drag selects the whole workspace', () => withHarness(async (h) => {
  // One plain checkbox click leaves g1 partially selected.
  h.mouseDown('s2')
  h.mouseUp()
  h.clickCheckbox('s2')
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s2'])
  assert.equal(h.item('group:g1').ariaChecked, 'mixed')
  // A header counts as "select all" while partial, matching its checkbox.
  h.mouseDown('group:g1')
  h.moveMouse(h.row('s1').element.getBoundingClientRect().top + 10)
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s1', 's2', 's3', 's4', 's5'])
  assert.equal(h.item('group:g1').ariaChecked, 'true')
  assert.equal(h.item('group:g2').ariaChecked, 'false')
  h.mouseUp()
  await h.settle()
  // Sweeping up from a checked session row onto its workspace header clears
  // the whole workspace (target = false), not just the visible rows.
  h.mouseDown('s5')
  h.moveMouse(h.item('group:g1').element.getBoundingClientRect().top + 10)
  await h.settle()
  assert.deepEqual(h.selectedIds(), [])
  assert.equal(h.item('group:g1').ariaChecked, 'false')
  assert.equal(h.item('group:g2').ariaChecked, 'false')
  h.mouseUp()
  await h.settle()
}, { viewHeight: 480 }))

check('trash family cards can be swept; checkboxes and buttons keep their clicks', () => withHarness(async (h) => {
  // A collapsed bucket renders no family cards, so nothing in it can be swept.
  h.clickButton('回收站', { exact: true })
  await h.settle()
  assert.deepEqual(h.items(), [])
  h.clickButton('全部展开', { exact: true })
  await h.settle()
  assert.deepEqual(
    h.items().map((item) => item.id),
    ['trash:ts1', 'trash:ts2', 'trash:ts3', 'trash:ts4', 'trash:ts5', 'trash:ts6', 'trash:ts7'],
  )
  // Drag from the first family card to the third: just the swept range is set.
  h.mouseDown('trash:ts1')
  h.moveMouse(h.item('trash:ts3').element.getBoundingClientRect().top + 10)
  await h.settle()
  assert.deepEqual(h.trashSelectedKeys(), ['ts1', 'ts2', 'ts3'])
  assert.equal(h.item('trash:ts1').ariaChecked, 'true')
  h.mouseUp()
  await h.settle()
  // The release click on a swept checkbox is consumed, not toggled twice.
  h.clickCheckbox('trash:ts1')
  await h.settle()
  assert.deepEqual(h.trashSelectedKeys(), ['ts1', 'ts2', 'ts3'])
  // A real click (press, release, click) still toggles exactly one family.
  h.mouseDown('trash:ts2')
  h.mouseUp()
  h.clickCheckbox('trash:ts2')
  await h.settle()
  assert.deepEqual(h.trashSelectedKeys(), ['ts1', 'ts3'])
  // Starting from a checked family clears the swept range.
  h.mouseDown('trash:ts1')
  h.moveMouse(h.item('trash:ts2').element.getBoundingClientRect().top + 10)
  await h.settle()
  assert.deepEqual(h.trashSelectedKeys(), ['ts3'])
  h.mouseUp()
  await h.settle()
  // A family's action button (恢复会话 / 放弃永久删除) must not arm a drag.
  h.mouseDown('trash:ts3', { buttonTarget: true })
  h.moveMouse(h.item('trash:ts2').element.getBoundingClientRect().top + 10)
  await h.settle()
  assert.deepEqual(h.trashSelectedKeys(), ['ts3'])
  h.mouseUp()
  await h.settle()
}, { viewHeight: 480 }))

check('workspace header sweeps respect the active filter and keep hidden selections', () => withHarness(async (h) => {
  // Switch to the all-sessions view and expand the preview so the archived s9
  // is reachable. showAll stays on when switching back to the unarchived view.
  h.clickButton('全部会话')
  await h.settle()
  assert.equal(h.rows().some((row) => row.key === 's9'), false)
  h.clickButton('查看全部')
  await h.settle()
  assert.deepEqual(
    h.rows().map((row) => row.key),
    ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 't1', 't2'],
  )
  // Select the archived row on its own.
  h.mouseDown('s9')
  h.mouseUp()
  h.clickCheckbox('s9')
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s9'])
  // Back in the unarchived view, s9 is hidden and does not make g1 partial.
  h.clickButton('未归档会话')
  await h.settle()
  assert.deepEqual(
    h.rows().map((row) => row.key),
    ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 't1', 't2'],
  )
  assert.equal(h.item('group:g1').ariaChecked, 'false')
  // A header sweep selects the eight visible sessions; the filtered-out s9
  // keeps its own selection (it was already checked).
  h.mouseDown('group:g1')
  h.moveMouse(h.row('s2').element.getBoundingClientRect().top + 10)
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'])
  h.mouseUp()
  await h.settle()
  h.clickButton('全部会话')
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9'])
  assert.equal(h.item('group:g1').ariaChecked, 'true')
  // Back in the unarchived view the group is fully selected, so a header sweep
  // clears only those eight; the filtered-out s9 stays checked.
  h.clickButton('未归档会话')
  await h.settle()
  h.mouseDown('group:g1')
  h.moveMouse(h.row('s1').element.getBoundingClientRect().top + 10)
  await h.settle()
  assert.deepEqual(h.selectedIds(), [])
  h.mouseUp()
  await h.settle()
  h.clickButton('全部会话')
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s9'])
  assert.equal(h.item('group:g1').ariaChecked, 'mixed')
  // A real checkbox click clears s9; a fresh unarchived header sweep then
  // selects only the eight visible rows and leaves s9 alone.
  h.mouseDown('s9')
  h.mouseUp()
  h.clickCheckbox('s9')
  await h.settle()
  assert.deepEqual(h.selectedIds(), [])
  assert.equal(h.item('group:g1').ariaChecked, 'false')
  h.clickButton('未归档会话')
  await h.settle()
  h.mouseDown('group:g1')
  h.moveMouse(h.row('s2').element.getBoundingClientRect().top + 10)
  await h.settle()
  h.mouseUp()
  await h.settle()
  h.clickButton('全部会话')
  await h.settle()
  assert.deepEqual(h.selectedIds(), ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'])
  assert.equal(h.row('s9').ariaChecked, 'false')
  assert.equal(h.item('group:g1').ariaChecked, 'mixed')
}, { viewHeight: 600 }))

check('a trash drag near the list edge auto-scrolls through the remaining families', () => withHarness(async (h) => {
  await h.openTrashView()
  assert.deepEqual(
    h.items().map((item) => item.id),
    ['trash:ts1', 'trash:ts2', 'trash:ts3', 'trash:ts4', 'trash:ts5', 'trash:ts6', 'trash:ts7'],
  )
  h.mouseDown('trash:ts1')
  h.moveMouse(BOTTOM_EDGE_Y)
  await h.settle()
  assert.deepEqual(h.trashSelectedKeys(), ['ts1', 'ts2', 'ts3', 'ts4', 'ts5', 'ts6'])
  assert.equal(h.rafPending(), 1)
  const frames = h.drainRaf(30)
  await h.settle()
  assert.ok(frames > 1, 'auto-scroll must take several animation frames')
  // Seven trash cards * 40px - 240px viewport.
  assert.equal(h.scrollTop(), 40)
  assert.deepEqual(h.trashSelectedKeys(), ['ts1', 'ts2', 'ts3', 'ts4', 'ts5', 'ts6', 'ts7'])
  assert.equal(h.rafPending(), 0)
  h.mouseUp()
  await h.settle()
  // Sweeping from the checked last card back to the top edge clears them all.
  h.mouseDown('trash:ts7')
  h.moveMouse(HARNESS_VIEW_TOP + 5)
  await h.settle()
  assert.ok(h.rafPending() > 0)
  h.drainRaf(30)
  await h.settle()
  assert.equal(h.scrollTop(), 0)
  assert.deepEqual(h.trashSelectedKeys(), [])
  h.mouseUp()
  await h.settle()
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
