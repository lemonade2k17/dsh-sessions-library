/**
 * Host half of the sessions-library bundle.
 *
 * Serves the Client page through POST /api/sessions-library/* routes
 * (snapshot, trash, logs, export/import, orphan cleanup).
 *
 * Data sources (official services; the plugin never re-scans the storage root
 * by hand):
 *   - workspaceController.follow() baseline -> workspaces + archived/pinned sets
 *   - sessionController.list()               -> session summaries + projection hints
 *   - sessionQuery.readTitleSnapshots()      -> batch title fallback
 *
 * Every step is bounded by a timeout and traced to
 * `<DSH_HOME>/cache/sessions-library/debug.log`; a self-test runs shortly after
 * activation so a restart alone proves which layer works. A degraded hop falls
 * back to a cheaper source instead of leaving the request pending.
 */

import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { inflateRawSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

export const name = 'dsh-sessions-library'

export const inject = ['connection']

const SNAPSHOT_PATH = '/api/sessions-library/snapshot'
const FOLLOW_TIMEOUT_MS = 2500
const SUMMARIES_TIMEOUT_MS = 8000
const TITLES_TIMEOUT_MS = 6000
const SELF_TEST_DELAY_MS = 2500
const SELF_TEST_TIMEOUT_MS = 25000

const DSH_HOME = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
  ? process.env.DSH_HOME
  : join(homedir(), '.dsh')
const DEBUG_DIR = join(DSH_HOME, 'cache', 'sessions-library')
const DEBUG_LOG = join(DEBUG_DIR, 'debug.log')
const DEBUG_SNAPSHOT = join(DEBUG_DIR, 'last-snapshot.json')

// Session storage root and the recycle-bin root. The trash lives OUTSIDE the
// sessions root so the persistence backend never scans it.
const SESSIONS_ROOT = join(DSH_HOME, 'sessions')
const TRASH_ROOT = join(DSH_HOME, 'sessions-trash')
// Content-addressed attachment store; session logs reference its objects by hash.
const ATTACHMENTS_ROOT = join(DSH_HOME, 'attachments')
// Attachment layout version 1. Images are stored as a bare object named by the
// digest; files keep a canonical object plus a name-carrying alias that the
// read path resolves, so a package must restore the alias to stay readable.
const ATTACHMENTS_V1 = join(ATTACHMENTS_ROOT, 'v1')
const ATTACHMENT_IMAGE_DIR = join(ATTACHMENTS_V1, 'objects')
const ATTACHMENT_FILE_DIR = join(ATTACHMENTS_V1, 'file-objects')
const ATTACHMENT_ALIAS_DIR = join(ATTACHMENTS_V1, 'files')
// One attachment id is `sha256:<64 hex>`; the digest doubles as the object name.
const ATTACHMENT_ID_PATTERN = /^sha256:([a-f0-9]{64})$/
// zstd frame magic; a log that starts with it is compressed, so a file this
// short or this damaged must not be mistaken for plain JSONL.
const ZSTD_FRAME_MAGIC = 0xfd2fb528
// The owner index decodes every log, which costs seconds on a large library;
// per-session digests are cached against the log signature (name + mtime +
// size) so an append invalidates exactly one entry.
const ATTACHMENT_INDEX_CACHE = join(DSH_HOME, 'cache', 'sessions-library', 'attachment-index.json')
// Windows device names cannot be used as file names, with or without extension.
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
// Workspace registry storage (domain `workspace` v2). Read only as a fallback
// when the controller stream is unavailable: it carries the archived/pinned
// session sets that `workspaceRegistry.list()` does not expose.
const WORKSPACE_STORAGE_FILE = join(DSH_HOME, 'storages', 'workspace.json')

const DELETE_PREFLIGHT_PATH = '/api/sessions-library/delete-preflight'
const DELETE_PATH = '/api/sessions-library/delete'
const TRASH_LIST_PATH = '/api/sessions-library/trash-list'
const TRASH_RESTORE_PATH = '/api/sessions-library/trash-restore'
const TRASH_PURGE_PATH = '/api/sessions-library/trash-purge'
// Read-only preview of what a permanent delete would clean up; the Client shows
// it inside the purge confirmation dialog before anything is destroyed.
const PURGE_PREFLIGHT_PATH = '/api/sessions-library/purge-preflight'
// Orphan attachments: objects no stored session or restorable bin entry
// references any more. The preflight is read-only; the cleanup re-checks.
const ORPHANS_PATH = '/api/sessions-library/orphans'
const ORPHANS_CLEANUP_PATH = '/api/sessions-library/orphans-cleanup'
const LOGS_PATH = '/api/sessions-library/logs'
const LOGS_CLEAR_PATH = '/api/sessions-library/logs-clear'
const LOGS_DELETE_PATH = '/api/sessions-library/logs-delete'
const DELETE_PROGRESS_PATH = '/api/sessions-library/delete-progress'
const EXPORT_PATH = '/api/sessions-library/export'
const WORKSPACE_PREFLIGHT_PATH = '/api/sessions-library/workspace-preflight'
const WORKSPACE_BROWSE_PATH = '/api/sessions-library/workspace-browse'
const IMPORT_LIST_PATH = '/api/sessions-library/import-list'
const IMPORT_PREFLIGHT_PATH = '/api/sessions-library/import-preflight'
const IMPORT_RUN_PATH = '/api/sessions-library/import-run'
const DELETE_BATCH_LIMIT = 100
// Exports apply the same per-request bound today, but the two limits answer
// different questions (how many sessions one delete may move vs how much one
// package may carry), so they are named separately.
const EXPORT_BATCH_LIMIT = DELETE_BATCH_LIMIT
const PURGE_AUDIT_FILE = join(DSH_HOME, 'sessions-library', 'audit.log')
// Sessions deleted while still loaded are queued here and moved on next start.
const PENDING_TRASH_FILE = join(DSH_HOME, 'sessions-library', 'pending-trash.json')
// Exported session packages land here for the user to move between machines.
const EXPORT_DIR = join(DSH_HOME, 'sessions-library', 'exports')
const EXPORT_MAX_BYTES = 512 * 1024 * 1024
// Workspace backup ("附件") limits: the directory copy is optional and must never
// turn one export into an unbounded read. Nothing is excluded implicitly — the
// user picks what to leave out in the exclusion browser.
const WORKSPACE_BACKUP_MAX_BYTES = 200 * 1024 * 1024
const WORKSPACE_BACKUP_MAX_FILES = 5000
const IMPORT_ZIP_BYTES_LIMIT = 768 * 1024 * 1024
const IMPORT_UNPACKED_BYTES_LIMIT = 1536 * 1024 * 1024
const IMPORT_ENTRY_LIMIT = 20000
// A package carries one directory per session and the import writes and attaches
// them one by one. Beyond the warning threshold the dialog says so; beyond the
// hard cap the package is refused instead of running for hours.
const IMPORT_SESSION_WARN = 300
const IMPORT_SESSION_LIMIT = 2000
// Decompressed members are held in memory until the import finishes. This cap is
// about the Host process staying alive, not about the package being "too big":
// exceeding it produces a clear error instead of an out-of-memory crash.
const IMPORT_RESIDENT_BYTES_LIMIT = 384 * 1024 * 1024
// Attaching a freshly written session waits for the store listing. A batch of
// 100 sessions must not spend that wait 100 times, so every attach in one run
// shares a budget that stays well under the Client request timeouts (180 s for
// import, 90 s for trash restore).
const ATTACH_BUDGET_IMPORT_MS = 60000
const ATTACH_BUDGET_RESTORE_MS = 30000

// Identifies one Host process. The Client compares it with the value it stored
// last time: a different value means DSH restarted, so view state resets.
const BOOT_AT = Date.now()

// Titles already resolved by a page snapshot. The delete dialog needs titles for
// the selected families, and re-reading them per open is what made the dialog
// slow; an unknown id still falls back to one bounded batch read.
const TITLE_CACHE_LIMIT = 4000
const titleCache = new Map()

/**
 * Remember one resolved title for later delete preflights.
 *
 * @param {string} id session id.
 * @param {unknown} title resolved title.
 */
function rememberTitle(id, title) {
  if (typeof id !== 'string' || typeof title !== 'string' || title.trim() === '') return
  if (titleCache.size >= TITLE_CACHE_LIMIT) titleCache.clear()
  titleCache.set(id, title)
}

// Operation history shown on the library's log page: one JSONL record per
// action, appended only after the action succeeded.
const OPERATIONS_FILE = join(DSH_HOME, 'sessions-library', 'operations.log')
const OPERATIONS_LIMIT = 500
const OPERATIONS_BYTES_LIMIT = 512 * 1024
const OPERATIONS_KEEP = 1000

/**
 * Append one operation record.
 *
 * @param {{ action: string, sessionId?: string, title?: string | null, role?: string }} record the action.
 */
function appendOperation(record) {
  try {
    mkdirSync(dirname(OPERATIONS_FILE), { recursive: true })
    appendFileSync(OPERATIONS_FILE, `${JSON.stringify({
      at: new Date().toISOString(),
      action: typeof record.action === 'string' ? record.action : 'unknown',
      sessionId: typeof record.sessionId === 'string' ? record.sessionId : '',
      title: typeof record.title === 'string' && record.title.trim() !== '' ? record.title : null,
      role: typeof record.role === 'string' ? record.role : 'root',
    })}\n`)
    trimOperations()
  } catch {
    // History must never block an operation.
  }
}

/** Keep the history file bounded by dropping the oldest records. */
function trimOperations() {
  try {
    if (statSync(OPERATIONS_FILE).size <= OPERATIONS_BYTES_LIMIT) return
    const lines = readFileSync(OPERATIONS_FILE, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
    // Rewrite through a temporary file so an interrupted trim cannot leave the
    // history half-written (this file is the only record of past operations).
    const temporary = `${OPERATIONS_FILE}.trim`
    writeFileSync(temporary, `${lines.slice(-OPERATIONS_KEEP).join('\n')}\n`)
    renameSync(temporary, OPERATIONS_FILE)
  } catch {
    // A failed trim only costs disk space.
  }
}

/**
 * Stable id for one stored history line.
 *
 * A line index cannot identify a record: the file is trimmed from the front, so
 * every remaining index shifts. A content hash plus an occurrence counter stays
 * put — identical records can only appear when the same action lands in the same
 * millisecond, and the counter keeps even those distinguishable.
 *
 * @param {string} line raw JSONL line.
 * @param {number} occurrence 0-based position among identical lines, newest first.
 * @returns {string} the id.
 */
function operationLineId(line, occurrence) {
  return `${crc32(Buffer.from(line, 'utf8')).toString(16)}#${occurrence}`
}

/**
 * Parse the history file into id-tagged rows, newest first.
 *
 * @returns {Array<{ id: string, line: string }>} rows.
 */
function readOperationLines() {
  let lines = []
  try {
    lines = readFileSync(OPERATIONS_FILE, 'utf8').split('\n').filter((line) => line.trim() !== '')
  } catch {
    return []
  }
  const rows = []
  const occurrences = new Map()
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    const seen = occurrences.get(line) ?? 0
    occurrences.set(line, seen + 1)
    rows.push({ id: operationLineId(line, seen), line })
  }
  return rows
}

/**
 * Read the most recent operations, newest first.
 *
 * @param {any} limit requested row count.
 * @returns {Array<object>} operation records, each carrying its stable `id`.
 */
function readOperations(limit) {
  const parsedLimit = Number(limit)
  const wanted = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.min(OPERATIONS_LIMIT, Math.floor(parsedLimit))
    : OPERATIONS_LIMIT
  const entries = []
  for (const row of readOperationLines()) {
    if (entries.length >= wanted) break
    try {
      const value = JSON.parse(row.line)
      if (value && typeof value === 'object') entries.push({ ...value, id: row.id })
    } catch {
      // Skip a corrupt line instead of dropping the whole history.
    }
  }
  return entries
}

/**
 * Delete the selected history rows.
 *
 * Everything else is rewritten through a temporary file and a rename so a crash
 * cannot leave half a history behind. Trimming is unnecessary: the file only
 * shrinks here.
 *
 * @param {any} rawIds requested row ids.
 * @returns {number} how many rows were removed.
 */
function deleteOperations(rawIds) {
  const wanted = new Set(
    (Array.isArray(rawIds) ? rawIds : [])
      .filter((id) => typeof id === 'string' && id !== '')
      .slice(0, OPERATIONS_LIMIT),
  )
  if (wanted.size === 0) return 0
  const rows = readOperationLines()
  if (rows.length === 0) return 0
  const kept = rows.filter((row) => !wanted.has(row.id))
  const removed = rows.length - kept.length
  if (removed === 0) return 0
  const temporary = `${OPERATIONS_FILE}.tmp`
  try {
    mkdirSync(dirname(OPERATIONS_FILE), { recursive: true })
    // Rows are newest first; the file keeps its oldest-first order.
    const body = kept.map((row) => row.line).reverse()
    writeFileSync(temporary, body.length > 0 ? `${body.join('\n')}\n` : '')
    renameSync(temporary, OPERATIONS_FILE)
  } catch {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // A leftover temporary file is harmless; the history is untouched.
    }
    return 0
  }
  return removed
}

/** Remove the operation history. */
function clearOperations() {
  try {
    rmSync(OPERATIONS_FILE, { force: true })
  } catch {
    // A failed clear leaves the old history in place.
  }
}

// Live progress for running delete batches: one entry per Client-supplied
// token, polled by the dialog while the delete request is in flight.
const DELETE_PROGRESS_TTL_MS = 120000
const deleteProgress = new Map()

/** Drop finished or abandoned progress entries. */
function pruneDeleteProgress() {
  const now = Date.now()
  for (const [token, entry] of deleteProgress) {
    if (now - entry.at > DELETE_PROGRESS_TTL_MS) deleteProgress.delete(token)
  }
}

/**
 * Advance one batch's progress.
 *
 * @param {object | null} progress live progress entry.
 * @param {unknown} current title of the session just handled.
 */
function bumpDeleteProgress(progress, current) {
  if (!progress || typeof progress !== 'object') return
  progress.done += 1
  progress.current = typeof current === 'string' ? current : ''
  progress.at = Date.now()
}

/**
 * Describe an unknown error as one line.
 *
 * @param {unknown} error the failure.
 * @returns {string} a short description.
 */
function describeError(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

/**
 * Append one diagnostic line; never throws.
 *
 * @param {string} requestId trace identity.
 * @param {string} step step name.
 * @param {string} detail free-form detail.
 */
function trace(requestId, step, detail) {
  try {
    mkdirSync(DEBUG_DIR, { recursive: true })
    appendFileSync(DEBUG_LOG, `${new Date().toISOString()} [${requestId}] ${step} ${detail}\n`)
  } catch {
    // Diagnostics must never break the request.
  }
}

/**
 * Reset the diagnostic log for one activation.
 *
 * @param {string} detail first line detail.
 */
function resetTrace(detail) {
  try {
    mkdirSync(DEBUG_DIR, { recursive: true })
    writeFileSync(DEBUG_LOG, `${new Date().toISOString()} [boot] ${detail}\n`)
  } catch {
    // Diagnostics must never break activation.
  }
}

/**
 * Persist the last successful snapshot for offline inspection.
 *
 * @param {object} snapshot snapshot payload.
 */
function writeSnapshotFile(snapshot) {
  try {
    mkdirSync(DEBUG_DIR, { recursive: true })
    writeFileSync(DEBUG_SNAPSHOT, JSON.stringify(snapshot, null, 2))
  } catch {
    // Diagnostics must never break the request.
  }
}

/**
 * Resolve a promise with a bounded wait.
 *
 * @param {Promise<any>} promise operation to wait for.
 * @param {number} timeoutMs maximum wait.
 * @returns {Promise<{ timedOut: boolean, value?: any, error?: unknown }>} the outcome.
 */
function withTimeout(promise, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve({ timedOut: true })
    }, timeoutMs)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ timedOut: false, value })
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ timedOut: false, error })
      },
    )
  })
}

/**
 * Build a JSON response with no-store caching.
 *
 * @param {unknown} value JSON-serializable payload.
 * @param {number} [status] HTTP status code.
 * @returns {Response} the response.
 */
function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/**
 * Resolve a workspace's main directory across DSH API generations.
 *
 * DSH 0.4 removed `Workspace.path`: the directory now lives in the workspace's
 * default environment and is read through `registry.environments`. The follow
 * baseline's WorkspaceView still carries `path`, and DSH 0.3 registries only
 * expose `workspace.path`, so both shapes are accepted here.
 *
 * @param {object | undefined} registry workspace registry service.
 * @param {any} workspace workspace entity, WorkspaceView or normalized item.
 * @returns {string} the main directory, or '' when it cannot be resolved.
 */
function workspaceMainDirectoryOf(registry, workspace) {
  if (!workspace || typeof workspace !== 'object') return ''
  if (typeof workspace.path === 'string' && workspace.path !== '') return workspace.path
  const environments = registry && typeof registry === 'object' ? registry.environments : undefined
  const environmentId = typeof workspace.defaultEnvironmentId === 'string' ? workspace.defaultEnvironmentId : ''
  if (environments && environmentId !== '') {
    try {
      if (typeof environments.mainDirectory === 'function') {
        const directory = environments.mainDirectory(environmentId)
        if (typeof directory === 'string' && directory !== '') return directory
      }
    } catch {
      // Unknown environments have no directory; fall through to a resources read.
    }
    try {
      if (typeof environments.get === 'function') {
        const environment = environments.get(environmentId)
        const resources = environment && Array.isArray(environment.resources) ? environment.resources : []
        for (const resource of resources) {
          if (resource && resource.kind === 'dir' && typeof resource.path === 'string' && resource.path !== '') {
            return resource.path
          }
        }
      }
    } catch {
      // Unreadable environments are reported as "no directory", like a missing path.
    }
  }
  return ''
}

/**
 * Whether this workspace registry uses DSH 0.4's environment-backed,
 * exclusive session ownership (one workspace per session).
 *
 * @param {object | undefined} registry workspace registry service.
 * @returns {boolean} true for DSH 0.4+ registries.
 */
function workspaceOwnershipIsExclusive(registry) {
  return Boolean(registry && registry.environments && typeof registry.environments.mainDirectory === 'function')
}

/**
 * Choose the workspace targets to attach for one session.
 *
 * DSH 0.4 rejects attaching a session to a second workspace
 * (`WorkspaceSessionOwnedError`), so only the first *available* mapped target
 * is used there. Unavailable targets (deleted workspace, no attach method) are
 * skipped rather than letting them shadow a later live target. Older
 * registries keep the multi-target behaviour they always had, including
 * trying every mapped id exactly as before.
 *
 * @param {object | undefined} registry workspace registry service.
 * @param {string[]} targetWorkspaceIds mapped target ids in preference order.
 * @returns {{ targets: string[], dropped: string[], unavailable: string[] }} ids to attach,
 *   other live ids ignored because of exclusive ownership, and unavailable ids.
 */
function selectAttachTargets(registry, targetWorkspaceIds) {
  const requested = Array.isArray(targetWorkspaceIds)
    ? [...new Set(targetWorkspaceIds.map((value) => String(value)).filter((value) => value !== ''))]
    : []
  if (!workspaceOwnershipIsExclusive(registry)) return { targets: requested, dropped: [], unavailable: [] }
  const available = []
  const unavailable = []
  for (const workspaceId of requested) {
    let workspace
    try {
      workspace = typeof registry.get === 'function' ? registry.get(workspaceId) : undefined
    } catch {
      workspace = undefined
    }
    if (workspace && typeof workspace.attachSession === 'function') available.push(workspaceId)
    else unavailable.push(workspaceId)
  }
  if (available.length === 0) return { targets: [], dropped: [], unavailable }
  const chosen = available[0]
  return {
    targets: [chosen],
    dropped: available.slice(1),
    unavailable,
  }
}

/**
 * Turn a target selection into user-facing warnings.
 *
 * @param {{ targets?: string[], dropped?: string[], unavailable?: string[] }} selection selection result.
 * @returns {string[]} warning sentences to merge into a result row.
 */
function targetSelectionWarnings(selection) {
  if (!selection || typeof selection !== 'object') return []
  const targets = Array.isArray(selection.targets) ? selection.targets : []
  const dropped = Array.isArray(selection.dropped) ? selection.dropped : []
  const unavailable = Array.isArray(selection.unavailable) ? selection.unavailable : []
  const warnings = []
  if (dropped.length > 0) {
    const chosen = targets.length > 0 ? `已归入 ${targets[0]}，` : ''
    warnings.push(`当前 DSH 一个会话只能归属一个工作区，${chosen}忽略其余目标：${dropped.join('、')}`)
  }
  if (unavailable.length > 0) {
    warnings.push(`目标工作区不可用，未尝试挂载：${unavailable.join('、')}`)
  }
  return warnings
}

/**
 * Normalize one WorkspaceView coming from the follow baseline.
 *
 * DSH 0.4 still puts the main directory in WorkspaceView.path, but if a
 * future view drops the field the baseline's environments table can supply
 * it; the map is built once in normalizeBaseline.
 *
 * @param {any} view baseline item.
 * @param {Map<string, string>} [environmentDirectories] environment id to main directory.
 * @returns {{ workspaceId: string, path: string, title: string, sessionIds: string[] }} normalized view.
 */
function normalizeWorkspaceView(view, environmentDirectories) {
  const item = view && typeof view === 'object' ? view : {}
  let path = typeof item.path === 'string' ? item.path : ''
  if (path === '' && environmentDirectories instanceof Map
    && typeof item.defaultEnvironmentId === 'string') {
    const directory = environmentDirectories.get(item.defaultEnvironmentId)
    if (typeof directory === 'string') path = directory
  }
  return {
    workspaceId: String(item.workspaceId ?? ''),
    path,
    title: typeof item.title === 'string' ? item.title : '',
    sessionIds: Array.isArray(item.sessionIds) ? item.sessionIds.map(String) : [],
  }
}

/**
 * Normalize the complete workspace baseline.
 *
 * @param {any} value baseline payload.
 * @returns {{ items: Array<object>, archivedSessionIds: string[], pinnedSessionIds: string[] }} normalized baseline.
 */
function normalizeBaseline(value) {
  const source = value && typeof value === 'object' ? value : {}
  const environmentDirectories = new Map()
  if (Array.isArray(source.environments)) {
    for (const environment of source.environments) {
      if (!environment || typeof environment !== 'object') continue
      const environmentId = typeof environment.environmentId === 'string' ? environment.environmentId : ''
      if (environmentId === '' || environmentDirectories.has(environmentId)) continue
      const resources = Array.isArray(environment.resources) ? environment.resources : []
      const main = resources.find((resource) => resource && resource.kind === 'dir'
        && typeof resource.path === 'string' && resource.path !== '')
      if (main) environmentDirectories.set(environmentId, main.path)
    }
  }
  const items = Array.isArray(source.items)
    ? source.items.map((view) => normalizeWorkspaceView(view, environmentDirectories))
    : []
  const archived = Array.isArray(source.archivedSessionIds) ? source.archivedSessionIds.map(String) : []
  const pinned = Array.isArray(source.pinnedSessionIds) ? source.pinnedSessionIds.map(String) : []
  return { items, archivedSessionIds: archived, pinnedSessionIds: pinned }
}

/**
 * Read the archived/pinned session sets straight from the workspace storage.
 *
 * `workspaceRegistry.list()` exposes workspaces only, so the fallback baseline
 * used to answer "nothing is archived or pinned". That is not just a display
 * detail: the import conflict policy turns an archived local copy into an
 * adoptable one, and the library filter hides archived sessions. The same
 * storage file that backs the registry keeps both sets, so read them directly
 * and degrade to empty sets only when the file is unreadable.
 *
 * @param {string} requestId trace label.
 * @returns {{ archivedSessionIds: string[], pinnedSessionIds: string[] }} the sets.
 */
function readWorkspaceGlobalSets(requestId) {
  const empty = { archivedSessionIds: [], pinnedSessionIds: [] }
  try {
    const raw = readFileSync(WORKSPACE_STORAGE_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    const global = parsed && typeof parsed === 'object' && parsed.global && typeof parsed.global === 'object'
      ? parsed.global
      : null
    if (global === null) {
      trace(requestId, 'workspaces', 'storage:no-global')
      return empty
    }
    const archived = Array.isArray(global.archivedSessionIds) ? global.archivedSessionIds.map(String) : []
    const pinned = Array.isArray(global.pinnedSessionIds) ? global.pinnedSessionIds.map(String) : []
    trace(requestId, 'workspaces', `storage:ok archived=${archived.length} pinned=${pinned.length}`)
    return { archivedSessionIds: archived, pinnedSessionIds: pinned }
  } catch (error) {
    trace(requestId, 'workspaces', `storage:error ${describeError(error)}`)
    return empty
  }
}

/**
 * Read the workspace baseline: try the follow baseline with a bounded wait,
 * then fall back to the synchronous registry projection (which carries no
 * archive/pin sets).
 *
 * @param {object} ctx Cordis context.
 * @param {string} requestId trace identity.
 * @returns {Promise<{ baseline: object, source: string }>} the baseline and its source tag.
 */
async function readWorkspaceBaseline(ctx, requestId) {
  const controller = ctx.get('workspaceController')
  if (controller && typeof controller.follow === 'function') {
    trace(requestId, 'workspaces', 'follow:start')
    const abort = new AbortController()
    const attempt = (async () => {
      // The stream may open with a frame that is not the baseline (a keepalive,
      // a delta on a warm cache): keep reading until the baseline arrives. The
      // bounded wait below is what stops a stream that never sends one.
      for await (const frame of controller.follow(abort.signal)) {
        if (frame && frame.type === 'baseline' && frame.value) return frame.value
      }
      return undefined
    })()
    attempt.catch(() => {})
    const outcome = await withTimeout(attempt, FOLLOW_TIMEOUT_MS)
    abort.abort()
    if (outcome.timedOut) {
      trace(requestId, 'workspaces', `follow:timeout>${FOLLOW_TIMEOUT_MS}ms`)
    } else if (outcome.error) {
      trace(requestId, 'workspaces', `follow:error ${describeError(outcome.error)}`)
    } else if (outcome.value) {
      trace(requestId, 'workspaces', `follow:ok items=${outcome.value.items?.length ?? 0}`)
      return { baseline: normalizeBaseline(outcome.value), source: 'follow' }
    } else {
      trace(requestId, 'workspaces', 'follow:no-baseline')
    }
  } else {
    trace(requestId, 'workspaces', 'follow:unavailable')
  }

  const registry = ctx.get('workspaceRegistry')
  if (registry && typeof registry.list === 'function') {
    // listWorkspacesSafe resolves DSH 0.4's environment-backed main directory
    // (and falls back to the legacy workspace.path), so the snapshot keeps its
    // path field without treating a missing Workspace.path as "no workspace".
    const items = listWorkspacesSafe(registry).map((workspace) => ({
      workspaceId: String(workspace.id),
      path: workspace.path,
      title: workspace.title,
      sessionIds: [...workspace.sessionIds].map(String),
    }))
    trace(requestId, 'workspaces', `registry:ok items=${items.length}`)
    // The registry lists workspaces only; the archived/pinned sets live in the
    // same storage domain. Reading them here keeps the fallback honest — an
    // empty set would show archived sessions as unarchived and make an import
    // treat a local archived copy as a blocking duplicate instead of an adoptable
    // one.
    const sets = readWorkspaceGlobalSets(requestId)
    return {
      baseline: { items, archivedSessionIds: sets.archivedSessionIds, pinnedSessionIds: sets.pinnedSessionIds },
      source: 'registry',
    }
  }

  trace(requestId, 'workspaces', 'registry:unavailable')
  const sets = readWorkspaceGlobalSets(requestId)
  return {
    baseline: { items: [], archivedSessionIds: sets.archivedSessionIds, pinnedSessionIds: sets.pinnedSessionIds },
    source: 'none',
  }
}

/**
 * Read the title a session summary already carries in its projection hints.
 *
 * @param {any} projections projection hints from a session summary.
 * @returns {string | null} the title when present.
 */
function projectionTitle(projections) {
  try {
    const values = projections && typeof projections === 'object' ? projections.values : undefined
    if (!values || typeof values !== 'object') return null
    const candidate = values.title
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
    if (candidate && typeof candidate === 'object') {
      if (typeof candidate.title === 'string' && candidate.title.trim() !== '') return candidate.title
      if (typeof candidate.text === 'string' && candidate.text.trim() !== '') return candidate.text
    }
  } catch {
    // Projection hints are optional.
  }
  return null
}

/**
 * Normalize one session summary (or a degradation-shaped equivalent).
 *
 * @param {any} item summary payload.
 * @returns {object} normalized summary with its projection title when available.
 */
function normalizeSummary(item) {
  const source = item && typeof item === 'object' ? item : {}
  return {
    id: String(source.sessionId ?? source.id ?? ''),
    title: projectionTitle(source.projections),
    updatedAt: typeof source.updatedAt === 'number' ? source.updatedAt : 0,
    archived: false,
    pinned: false,
    ...(source.origin === 'subagent' ? { origin: 'subagent' } : {}),
    ...(typeof source.cwd === 'string' ? { cwd: source.cwd } : {}),
    blank: source.blank === true,
    running: source.running === true,
    ...(source.formatStatus === undefined ? {} : { formatStatus: source.formatStatus }),
  }
}

/**
 * Normalize one persistence snapshot into a summary-shaped row.
 *
 * A snapshot only carries what the stored header knows: no activity time, no
 * running or blank state, no projection title.
 *
 * @param {any} snapshot persistence snapshot.
 * @returns {object} normalized summary.
 */
function summaryFromSnapshot(snapshot) {
  const source = snapshot && typeof snapshot === 'object' ? snapshot : {}
  const header = source.header && typeof source.header === 'object' ? source.header : {}
  return normalizeSummary({
    sessionId: header.id,
    cwd: header.cwd,
    origin: header.origin,
    updatedAt: header.createdAt,
    blank: false,
    running: false,
    formatStatus: source.formatStatus,
  })
}

/**
 * Read every session summary visible to the Host: the controller projection
 * first (it carries activity time), then the persistence snapshots.
 *
 * @param {object} ctx Cordis context.
 * @param {AbortSignal} signal request cancellation.
 * @param {string} requestId trace identity.
 * @param {Array<object> | null} [hydratedSnapshots] snapshots the caller already read.
 * @returns {Promise<{ items: Array<object>, source: string }>} normalized summaries and the source tag.
 */
async function readSummaries(ctx, signal, requestId, hydratedSnapshots = null) {
  const controller = ctx.get('sessionController')
  if (controller && typeof controller.list === 'function') {
    trace(requestId, 'summaries', 'controller:start')
    const outcome = await withTimeout(Promise.resolve().then(() => controller.list({}, signal)), SUMMARIES_TIMEOUT_MS)
    if (outcome.timedOut) {
      trace(requestId, 'summaries', `controller:timeout>${SUMMARIES_TIMEOUT_MS}ms`)
    } else if (outcome.error) {
      trace(requestId, 'summaries', `controller:error ${describeError(outcome.error)}`)
    } else {
      const items = outcome.value && Array.isArray(outcome.value.items) ? outcome.value.items : []
      trace(requestId, 'summaries', `controller:ok items=${items.length}`)
      if (items.length > 0) return { items: items.map(normalizeSummary), source: 'controller' }
    }
  } else {
    trace(requestId, 'summaries', 'controller:unavailable')
  }

  const persistence = ctx.get('sessionPersistence')
  if (persistence && typeof persistence.list === 'function') {
    if (Array.isArray(hydratedSnapshots)) {
      // `buildSnapshot` already listed the store for the authoritative set; a
      // second full listing per request (every 15 s poll) is pure overhead.
      trace(requestId, 'summaries', `persistence:reused items=${hydratedSnapshots.length}`)
      return { items: hydratedSnapshots.map(summaryFromSnapshot), source: 'persistence' }
    }
    const outcome = await withTimeout(Promise.resolve().then(() => persistence.list({ signal })), SUMMARIES_TIMEOUT_MS)
    if (outcome.timedOut) {
      trace(requestId, 'summaries', `persistence:timeout>${SUMMARIES_TIMEOUT_MS}ms`)
    } else if (outcome.error) {
      trace(requestId, 'summaries', `persistence:error ${describeError(outcome.error)}`)
    } else {
      const snapshots = Array.isArray(outcome.value) ? outcome.value : []
      trace(requestId, 'summaries', `persistence:ok items=${snapshots.length}`)
      return { items: snapshots.map(summaryFromSnapshot), source: 'persistence' }
    }
  } else {
    trace(requestId, 'summaries', 'persistence:unavailable')
  }

  return { items: [], source: 'none' }
}

/**
 * Fill in titles the summaries did not carry, using one bounded batch read.
 *
 * @param {object} ctx Cordis context.
 * @param {string[]} sessionIds sessions still missing a title.
 * @param {AbortSignal} signal request cancellation.
 * @param {string} requestId trace identity.
 * @returns {Promise<{ titles: Map<string, string>, source: string }>} title map and its source tag.
 */
async function readTitles(ctx, sessionIds, signal, requestId) {
  const titles = new Map()
  if (sessionIds.length === 0) return { titles, source: 'projection' }

  const query = ctx.get('sessionQuery')
  if (!query || typeof query.readTitleSnapshots !== 'function') {
    trace(requestId, 'titles', 'unavailable')
    return { titles, source: 'skipped' }
  }

  trace(requestId, 'titles', `batch:start ids=${sessionIds.length}`)
  const outcome = await withTimeout(
    Promise.resolve().then(() => query.readTitleSnapshots(sessionIds, signal)),
    TITLES_TIMEOUT_MS,
  )
  if (outcome.timedOut) {
    trace(requestId, 'titles', `batch:timeout>${TITLES_TIMEOUT_MS}ms`)
    return { titles, source: 'batch-timeout' }
  }
  if (outcome.error) {
    trace(requestId, 'titles', `batch:error ${describeError(outcome.error)}`)
    return { titles, source: 'batch-failed' }
  }

  const results = Array.isArray(outcome.value) ? outcome.value : []
  for (const result of results) {
    if (!result || result.status !== 'fulfilled') continue
    const title = result.value && result.value.title
    if (title && typeof title.title === 'string' && title.title.trim() !== '') {
      titles.set(String(result.sessionId), title.title)
    }
  }
  trace(requestId, 'titles', `batch:ok resolved=${titles.size}`)
  return { titles, source: 'batch' }
}

/**
 * Read the deferred-deletion registry together with its integrity state.
 *
 * A missing file is a valid empty queue. An unreadable file, invalid JSON or a
 * missing `items` object is reported as not ok: callers must not treat such a
 * queue as empty, because writing a merge on top of it would drop records that
 * could not be read.
 *
 * @returns {{ items: Record<string, object>, ok: boolean, error?: string }} queue state.
 */
function readPendingTrashState() {
  let raw = null
  try {
    raw = readFileSync(PENDING_TRASH_FILE, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      // No queue file means nothing is pending; that is the normal empty state.
      return { items: {}, ok: true }
    }
    trace('queue', 'read-fail', describeError(error))
    return { items: {}, ok: false, error: describeError(error) }
  }
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && parsed.items && typeof parsed.items === 'object'
      && !Array.isArray(parsed.items)) {
      return { items: parsed.items, ok: true }
    }
    trace('queue', 'read-shape', 'items field missing')
    return { items: {}, ok: false, error: 'queue-shape' }
  } catch {
    // A corrupt queue read as "nothing pending" would silently cancel a
    // queued deletion, so keep the bytes next to it for diagnosis.
    try {
      const backup = `${PENDING_TRASH_FILE}.corrupt-${Date.now()}`
      writeFileSync(backup, raw)
      trace('queue', 'read-corrupt', `backup=${basename(backup)}`)
    } catch {
      trace('queue', 'read-corrupt', 'backup failed')
    }
    return { items: {}, ok: false, error: 'queue-corrupt' }
  }
}

/**
 * Read the deferred-deletion registry (sessions deleted while still loaded).
 *
 * @returns {Record<string, object>} session id to its pending record; empty when the queue is missing, unreadable or corrupt.
 */
function readPendingTrash() {
  return readPendingTrashState().items
}

/**
 * Persist the deferred-deletion registry.
 *
 * @param {Record<string, object>} items session id to its pending record.
 * @returns {boolean} whether the queue was persisted.
 */
function writePendingTrash(items) {
  // A per-write temporary name means two Host instances cannot rename each
  // other's partially written file over the queue.
  const temporary = `${PENDING_TRASH_FILE}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(dirname(PENDING_TRASH_FILE), { recursive: true })
    // The queue decides whether a session is hidden and what the next start
    // does with it, so it is written atomically: a truncated file would read
    // back as "nothing pending" and resurrect a deleted session in the list.
    writeFileSync(temporary, JSON.stringify({ items }, null, 2))
    renameSync(temporary, PENDING_TRASH_FILE)
    return true
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // The temporary file is harmless.
    }
    // Callers must be able to tell whether the queue really changed: a silent
    // failure would report a deletion that the next start never performs.
    trace('queue', 'write-fail', describeError(error))
    return false
  }
}

/**
 * Apply per-session queue changes without overwriting a concurrent update.
 *
 * A delete batch awaits registry calls between reading and writing the queue;
 * another window may restore or purge in that window, so only the ids this
 * caller touched are applied on top of the latest file.
 *
 * @param {Map<string, object | null>} ops session id to its record, or null to drop it.
 * @returns {boolean} whether the queue was persisted.
 */
function applyPendingTrashOps(ops) {
  if (!(ops instanceof Map) || ops.size === 0) return true
  const state = readPendingTrashState()
  if (state.ok !== true) {
    // Merging into an unreadable or corrupt queue would write a file that only
    // contains this caller's ids and silently drop every record we could not
    // read. Refuse instead of guessing.
    trace('queue', 'write-refused', state.error ?? 'unreadable')
    return false
  }
  const latest = state.items
  for (const [id, record] of ops) {
    if (record === null) delete latest[id]
    else latest[id] = record
  }
  return writePendingTrash(latest)
}

/**
 * Read the durable session list: the authoritative set of stored sessions.
 *
 * @param {object} ctx Cordis context.
 * @param {AbortSignal} signal request cancellation.
 * @param {string} requestId trace identity.
 * @returns {Promise<{ snapshots: Array<object>, source: string }>} persistence snapshots and source tag.
 */
async function readPersistedSessions(ctx, signal, requestId) {
  const persistence = ctx.get('sessionPersistence')
  if (!persistence || typeof persistence.list !== 'function') {
    trace(requestId, 'persisted', 'unavailable')
    return { snapshots: [], source: 'unavailable' }
  }
  const outcome = await withTimeout(Promise.resolve().then(() => persistence.list({ signal })), SUMMARIES_TIMEOUT_MS)
  if (outcome.timedOut) {
    trace(requestId, 'persisted', `timeout>${SUMMARIES_TIMEOUT_MS}ms`)
    return { snapshots: [], source: 'timeout' }
  }
  if (outcome.error) {
    trace(requestId, 'persisted', `error ${describeError(outcome.error)}`)
    return { snapshots: [], source: 'error' }
  }
  const snapshots = Array.isArray(outcome.value) ? outcome.value : []
  trace(requestId, 'persisted', `ok items=${snapshots.length}`)
  return { snapshots, source: 'persistence' }
}

/**
 * Assemble the session-library snapshot.
 *
 * The durable store is authoritative: a session moved to the recycle bin
 * disappears from the page even while the Host still holds it in memory. The
 * live summaries only contribute activity time, running state, blank state and
 * projection titles.
 *
 * @param {object} ctx Cordis context.
 * @param {AbortSignal} signal request cancellation.
 * @param {string} requestId trace identity.
 * @returns {Promise<object>} snapshot payload.
 */
async function buildSnapshot(ctx, signal, requestId) {
  const workspace = await readWorkspaceBaseline(ctx, requestId)
  const persisted = await readPersistedSessions(ctx, signal, requestId)
  const summaryResult = await readSummaries(
    ctx,
    signal,
    requestId,
    persisted.source === 'persistence' ? persisted.snapshots : null,
  )
  const baseline = workspace.baseline
  const archived = new Set(baseline.archivedSessionIds)
  const pinned = new Set(baseline.pinnedSessionIds)
  const summaryById = new Map(summaryResult.items.map((summary) => [summary.id, summary]))

  /** @type {Array<object>} */
  let sessions
  if (persisted.snapshots.length > 0 || persisted.source === 'persistence') {
    sessions = persisted.snapshots.map((snapshot) => {
      const id = String(snapshot.header.id)
      const summary = summaryById.get(id)
      return {
        id,
        title: summary ? summary.title : null,
        updatedAt: summary && summary.updatedAt ? summary.updatedAt : snapshot.header.createdAt,
        blank: summary ? summary.blank : false,
        running: summary ? summary.running : false,
        ...(snapshot.header.origin === 'subagent' ? { origin: 'subagent' } : {}),
        ...(typeof snapshot.header.cwd === 'string' ? { cwd: snapshot.header.cwd } : {}),
        ...(snapshot.formatStatus ? { formatStatus: snapshot.formatStatus } : {}),
      }
    })
  } else {
    // Persistence unavailable: fall back to the live summaries.
    sessions = summaryResult.items.map((summary) => ({ ...summary }))
  }

  // Sessions whose deletion is deferred until the next start stay hidden.
  const pendingIds = new Set(Object.keys(readPendingTrash()))
  if (pendingIds.size > 0) sessions = sessions.filter((session) => !pendingIds.has(session.id))

  // Titles for migration-required sessions would force a format migration per
  // session; the page can show the unnamed label instead of paying that on the
  // first open.
  const missingTitleIds = sessions
    .filter((session) => session.title === null
      && session.blank !== true
      && session.origin !== 'subagent'
      && session.formatStatus !== 'migration-required')
    .map((session) => session.id)
  const titleResult = await readTitles(ctx, missingTitleIds, signal, requestId)
  for (const session of sessions) {
    if (session.title === null) session.title = titleResult.titles.get(session.id) ?? null
  }
  // Feed the delete preflight: a page snapshot already paid for these reads.
  for (const session of sessions) rememberTitle(session.id, session.title)

  /**
   * Decorate one session for the Client.
   *
   * @param {object} session normalized session.
   * @returns {object} decorated session.
   */
  const decorate = (session) => ({
    id: session.id,
    title: session.title,
    updatedAt: session.updatedAt,
    archived: archived.has(session.id),
    pinned: pinned.has(session.id),
    blank: session.blank,
    running: session.running,
    ...(session.origin ? { origin: session.origin } : {}),
    ...(session.cwd ? { cwd: session.cwd } : {}),
    ...(session.formatStatus ? { formatStatus: session.formatStatus } : {}),
  })

  const accounted = new Set()
  const byId = new Map(sessions.map((session) => [session.id, session]))
  const workspaces = []
  for (const workspaceItem of baseline.items) {
    const workspaceSessions = []
    for (const sessionId of workspaceItem.sessionIds) {
      const session = byId.get(sessionId)
      if (!session) continue
      accounted.add(sessionId)
      workspaceSessions.push(decorate(session))
    }
    workspaces.push({
      kind: 'workspace',
      id: workspaceItem.workspaceId,
      title: workspaceItem.title,
      path: workspaceItem.path,
      sessions: workspaceSessions,
    })
  }

  const ungrouped = sessions
    .filter((session) => !accounted.has(session.id) && session.origin !== 'subagent')
    .map(decorate)

  return {
    workspaces,
    ungrouped: { kind: 'ungrouped', id: '__ungrouped__', title: '未分组', sessions: ungrouped },
    counts: {
      total: sessions.length,
      archived: sessions.filter((session) => archived.has(session.id)).length,
      subagent: sessions.filter((session) => session.origin === 'subagent').length,
      blank: sessions.filter((session) => session.blank).length,
    },
    sources: {
      workspaces: workspace.source,
      summaries: summaryResult.source,
      sessions: persisted.source,
      titles: titleResult.source,
    },
    fetchedAt: Date.now(),
    bootAt: BOOT_AT,
  }
}

/**
 * Minimum gap between two diagnostic snapshot writes.
 *
 * The page polls every 15 seconds, and rewriting a full snapshot file on every
 * poll is pure disk churn for an artifact only used when debugging.
 */
const SNAPSHOT_WRITE_INTERVAL_MS = 20000
let lastSnapshotWriteAt = 0

/**
 * Run one snapshot request with tracing.
 *
 * @param {object} ctx Cordis context.
 * @param {AbortSignal} signal request cancellation.
 * @returns {Promise<object>} snapshot payload.
 */
async function runSnapshot(ctx, signal) {
  const requestId = `req-${Date.now().toString(36)}`
  trace(requestId, 'start', '')
  try {
    const snapshot = await buildSnapshot(ctx, signal, requestId)
    trace(
      requestId,
      'end',
      `ok workspaces=${snapshot.workspaces.length} sessions=${snapshot.counts.total} ` +
        `archived=${snapshot.counts.archived} sources=${JSON.stringify(snapshot.sources)}`,
    )
    const now = Date.now()
    if (now - lastSnapshotWriteAt >= SNAPSHOT_WRITE_INTERVAL_MS) {
      lastSnapshotWriteAt = now
      writeSnapshotFile(snapshot)
    }
    return snapshot
  } catch (error) {
    trace(requestId, 'end', `throw ${describeError(error)}`)
    throw error
  }
}

/* ───────────────────────── recycle bin ───────────────────────── */

/**
 * Read a JSON request body without throwing.
 *
 * @param {Request} request inbound request.
 * @returns {Promise<object>} the parsed object or an empty object.
 */
async function readJsonBody(request) {
  try {
    const value = await request.json()
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

/**
 * Decide whether one value is usable as a single directory name.
 *
 * Session ids and project directory names are joined straight into paths, so a
 * value that carries a separator or a parent segment must be rejected before it
 * reaches the filesystem — including ids read back from a package manifest or a
 * recycle-bin manifest, which are plain files a user can edit.
 *
 * @param {any} value candidate.
 * @returns {boolean} whether the value is one safe path segment.
 */
function isSafeSegment(value) {
  if (typeof value !== 'string') return false
  if (value === '' || value === '.' || value === '..') return false
  if (value.includes('/') || value.includes('\\')) return false
  if (value.includes('\0') || value.includes(':')) return false
  return true
}

/**
 * Normalize a session-id list and report how much of it the batch accepts.
 *
 * @param {any} value raw value.
 * @param {number} [limit] accepted-id cap for this batch.
 * @returns {{ ids: string[], requested: number }} accepted ids and requested unique count.
 */
function normalizeIdList(value, limit = DELETE_BATCH_LIMIT) {
  if (!Array.isArray(value)) return { ids: [], requested: 0 }
  const unique = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!isSafeSegment(id) || id.includes('..')) continue
    if (!unique.includes(id)) unique.push(id)
  }
  return { ids: unique.slice(0, limit), requested: unique.length }
}

/**
 * Normalize a session-id list from a request body.
 *
 * @param {any} value raw value.
 * @returns {string[]} unique safe ids.
 */
function normalizeIds(value) {
  return normalizeIdList(value).ids
}

/**
 * Locate one session's on-disk directory without assuming the id escaping
 * rule: the directory name equals the session id for every shipped id shape.
 *
 * @param {string} sessionId session id.
 * @returns {string | undefined} absolute session directory.
 */
function findSessionDir(sessionId) {
  if (!existsSync(SESSIONS_ROOT)) return undefined
  let projects = []
  try {
    projects = readdirSync(SESSIONS_ROOT, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const candidate = join(SESSIONS_ROOT, project.name, sessionId)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Sum the bytes under one directory.
 *
 * @param {string} target absolute directory.
 * @returns {number} total bytes.
 */
function dirSize(target) {
  let total = 0
  const stack = [target]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries = []
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = join(current, entry.name)
      if (entry.isDirectory()) stack.push(child)
      else {
        try {
          total += statSync(child).size
        } catch {
          // A vanished file simply contributes nothing.
        }
      }
    }
  }
  return total
}

// --- Export archive support -------------------------------------------------
// Session logs are already compressed, so a stored (uncompressed) ZIP keeps the
// archive lossless without pulling in a codec.

let crc32Table = null

/**
 * Build the CRC-32 lookup table once.
 *
 * @returns {Uint32Array} the table.
 */
function getCrc32Table() {
  if (crc32Table) return crc32Table
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (0xedb88320 ^ (value >>> 1)) : value >>> 1
    }
    table[index] = value >>> 0
  }
  crc32Table = table
  return table
}

/**
 * Compute one buffer's CRC-32 checksum.
 *
 * @param {Buffer} buffer input bytes.
 * @returns {number} the checksum.
 */
function crc32(buffer) {
  const table = getCrc32Table()
  let value = 0xffffffff
  for (let index = 0; index < buffer.length; index += 1) {
    value = table[(value ^ buffer[index]) & 0xff] ^ (value >>> 8)
  }
  return (value ^ 0xffffffff) >>> 0
}

/**
 * Encode a timestamp as ZIP MS-DOS time and date fields.
 *
 * @param {Date} date timestamp.
 * @returns {{ time: number, date: number }} encoded fields.
 */
function dosDateTime(date) {
  const time = ((date.getHours() & 0x1f) << 11)
    | ((date.getMinutes() & 0x3f) << 5)
    | (Math.floor(date.getSeconds() / 2) & 0x1f)
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9)
    | (((date.getMonth() + 1) & 0xf) << 5)
    | (date.getDate() & 0x1f)
  return { time, date: day }
}

/**
 * Build one stored (uncompressed) ZIP archive.
 *
 * @param {Array<{ name: string, data: Buffer }>} entries archive members.
 * @returns {Buffer} the archive bytes.
 */
function buildStoredZip(entries) {
  if (entries.length > 65535) throw new Error('导出条目过多，请分批导出')
  const locals = []
  const centrals = []
  const { time: dosTime, date: dosDate } = dosDateTime(new Date())
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = entry.data
    const checksum = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)

    offset += local.length + name.length + data.length
  }
  const centralSize = centrals.reduce((sum, buffer) => sum + buffer.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, ...centrals, end])
}

/**
 * Read every file under one directory into archive entries.
 *
 * @param {string} root absolute directory.
 * @param {string} prefix archive path prefix without a trailing slash.
 * @param {Array<{ name: string, data: Buffer }>} entries destination.
 * @param {number} budget remaining byte budget for this session.
 * @returns {number} bytes read.
 */
function collectDirectoryEntries(root, prefix, entries, budget) {
  let used = 0
  const stack = [{ dir: root, rel: '' }]
  while (stack.length > 0) {
    const current = stack.pop()
    let children = []
    try {
      children = readdirSync(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      const absolute = join(current.dir, child.name)
      const relative = current.rel === '' ? child.name : `${current.rel}/${child.name}`
      // A session directory is the user's data, but a link inside it can point
      // outside the tree; never follow one into the package (and never fail the
      // whole export on a link to a directory).
      if (child.isSymbolicLink()) continue
      if (child.isDirectory()) {
        stack.push({ dir: absolute, rel: relative })
        continue
      }
      let size = 0
      try {
        const info = statSync(absolute)
        if (!info.isFile()) continue
        size = info.size
      } catch {
        continue
      }
      // Check the budget before reading: a single oversized file must not be
      // loaded into memory only to be rejected afterwards.
      if (used + size > budget) throw new Error('导出包超过体积上限（512 MB），请分批导出')
      const data = readFileSync(absolute)
      used += data.length
      if (used > budget) throw new Error('导出包超过体积上限（512 MB），请分批导出')
      entries.push({ name: `${prefix}/${relative}`, data })
    }
  }
  return used
}

// --- Workspace backup support -----------------------------------------------

/**
 * Normalize a user-supplied exclusion list.
 *
 * Accepts an array or a newline separated string and keeps only absolute paths
 * (a relative fragment could silently match nothing), drops any entry carrying
 * `..`, de-duplicates after resolving, and caps the list length. Absolute paths
 * are kept as-is because the walk compares resolved path keys: an exclusion is
 * always one concrete file or directory, and clicking a directory in the picker
 * removes that whole subtree.
 *
 * @param {any} raw raw value from the Client (array or newline separated string).
 * @returns {string[]} normalized absolute paths.
 */
function normalizeExcludePaths(raw) {
  const source = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\r\n]+/)
      : []
  const cleaned = []
  for (const item of source) {
    if (typeof item !== 'string') continue
    const value = item.trim()
    if (value === '' || value.includes('..')) continue
    // Only absolute paths: a relative fragment could silently match nothing.
    if (!/^[A-Za-z]:[\\/]/.test(value) && !value.startsWith('/')) continue
    const resolved = resolve(value)
    if (cleaned.includes(resolved)) continue
    cleaned.push(resolved)
    if (cleaned.length >= 500) break
  }
  return cleaned
}

/**
 * Comparison key for one filesystem path (case-insensitive on Windows).
 *
 * @param {string} value absolute path.
 * @returns {string} key.
 */
function pathKey(value) {
  const resolved = resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Decide whether one normalized path key sits inside a root key.
 *
 * The separator must only be appended when the root does not already end with
 * one: a workspace at a drive root keys as `c:\`, and `${rootKey}${sep}` then
 * became `c:\\`, which matched no child at all and made the exclusion browser
 * refuse every subdirectory of such a workspace.
 *
 * @param {string} targetKey {@link pathKey} of the candidate path.
 * @param {string} rootKey {@link pathKey} of the allowed root.
 * @returns {boolean} whether the candidate is the root itself or below it.
 */
function isInsideRoot(targetKey, rootKey) {
  if (targetKey === rootKey) return true
  const prefix = rootKey.endsWith(sep) ? rootKey : `${rootKey}${sep}`
  return targetKey.startsWith(prefix)
}

/**
 * List one directory level for the exclusion picker.
 *
 * The listing never escapes the workspace root the picker was opened for: the
 * exclusion only makes sense inside a workspace, so `root` is enforced here as
 * well as in the Client.
 *
 * @param {string} rawPath absolute directory path.
 * @param {string} [rawRoot] absolute workspace root the browsing is limited to.
 * @returns {{ path: string, root: string, parent: string | null, truncated: boolean, entries: Array<{ name: string, path: string, isDirectory: boolean, bytes: number, hidden: boolean }> }} listing.
 */
function listDirectoryLevel(rawPath, rawRoot) {
  const target = resolve(rawPath)
  const root = typeof rawRoot === 'string' && rawRoot.trim() !== '' ? resolve(rawRoot) : ''
  if (root !== '') {
    if (!isInsideRoot(pathKey(target), pathKey(root))) {
      throw new Error('不能超出工作区目录浏览')
    }
  }
  let stats = null
  try {
    stats = statSync(target)
  } catch {
    stats = null
  }
  if (stats === null) {
    const missing = new Error(`目录不存在：${target}`)
    missing.code = 'browse-missing'
    throw missing
  }
  if (!stats.isDirectory()) throw new Error(`不是目录：${target}`)
  let children = []
  try {
    children = readdirSync(target, { withFileTypes: true })
  } catch (error) {
    throw new Error(`无法读取目录：${describeError(error)}`)
  }
  const entries = []
  let truncated = false
  for (const child of children) {
    if (entries.length >= 500) {
      truncated = true
      break
    }
    const absolute = join(target, child.name)
    let isDirectory = child.isDirectory()
    let bytes = 0
    try {
      const childStats = statSync(absolute)
      isDirectory = childStats.isDirectory()
      bytes = isDirectory ? 0 : childStats.size
    } catch {
      if (!isDirectory) continue
    }
    entries.push({
      name: child.name,
      path: absolute,
      isDirectory,
      bytes,
      hidden: child.name.startsWith('.'),
    })
  }
  entries.sort((left, right) => {
    if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1
    return left.name.localeCompare(right.name)
  })
  const parent = dirname(target)
  // `parent` is only reported while it stays inside the root, so the Client can
  // disable "go up" instead of letting the browse leave the workspace.
  const atRoot = root !== '' && pathKey(target) === pathKey(root)
  return {
    path: target,
    root: root !== '' ? root : target,
    parent: atRoot || parent === target ? null : parent,
    truncated,
    entries,
  }
}

/**
 * Walk one workspace directory, skipping only the paths the user picked in the
 * exclusion browser.
 *
 * @param {string} rootPath workspace directory.
 * @param {Set<string>} [excludePaths] path keys ({@link pathKey}) to skip.
 * @returns {{ files: Array<object>, totalBytes: number, excludedPathsHit: number, truncated: boolean }} collected files.
 */
function walkWorkspaceDirectory(rootPath, excludePaths = new Set()) {
  const files = []
  let totalBytes = 0
  let excludedPathsHit = 0
  let skippedLinks = 0
  let truncated = false
  const stack = [{ dir: rootPath, rel: '' }]
  while (stack.length > 0) {
    const current = stack.pop()
    let children = []
    try {
      children = readdirSync(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      if (files.length >= WORKSPACE_BACKUP_MAX_FILES || totalBytes >= WORKSPACE_BACKUP_MAX_BYTES) {
        truncated = true
        break
      }
      const absolute = join(current.dir, child.name)
      const relative = current.rel === '' ? child.name : `${current.rel}/${child.name}`
      const picked = excludePaths.has(pathKey(absolute))
      // A symbolic link or directory junction is neither a real file nor a real
      // directory here: following it could pack data from outside the workspace,
      // and a link cycle could never finish. Count them so the export can say
      // what it left out instead of dropping them silently.
      if (child.isSymbolicLink()) {
        skippedLinks += 1
        continue
      }
      if (child.isDirectory()) {
        // A picked directory excludes everything inside it, because the walk
        // never descends: one entry removes a whole subtree.
        if (picked) {
          excludedPathsHit += 1
          continue
        }
        stack.push({ dir: absolute, rel: relative })
        continue
      }
      if (picked) {
        excludedPathsHit += 1
        continue
      }
      if (!child.isFile()) {
        skippedLinks += 1
        continue
      }
      let bytes = 0
      let mtime = 0
      try {
        const stats = statSync(absolute)
        bytes = stats.size
        mtime = Math.round(stats.mtimeMs)
      } catch {
        continue
      }
      if (totalBytes + bytes > WORKSPACE_BACKUP_MAX_BYTES) {
        truncated = true
        break
      }
      totalBytes += bytes
      // The modification time travels in the manifest so an import can decide
      // "keep the newer file" without trusting the zip entry timestamp.
      files.push({ relative, bytes, mtime, path: absolute })
    }
    if (truncated) break
  }
  files.sort((left, right) => left.relative.localeCompare(right.relative))
  return {
    files,
    totalBytes,
    excludedPathsHit,
    skippedLinks,
    truncated,
  }
}

/**
 * Resolve the workspace directories the selected sessions belong to.
 *
 * @param {object} ctx Cordis context.
 * @param {string[]} sessionIds selected session ids.
 * @param {any} [rawExcludePaths] paths picked in the exclusion picker.
 * @returns {Promise<{ workspaces: Array<object>, unmatched: number, excludePaths: string[] }>} per-workspace file listings.
 */
async function collectWorkspaceBackup(ctx, sessionIds, rawExcludePaths) {
  const excludePaths = normalizeExcludePaths(rawExcludePaths)
  const excluded = new Set(excludePaths.map((value) => pathKey(value)))
  const wanted = new Set(sessionIds.map(String))
  const baseline = await readWorkspaceBaseline(ctx, 'workspace-backup')
  const matchedSessions = new Set()
  const targets = new Map()
  for (const item of baseline.baseline.items) {
    const members = (item.sessionIds ?? []).map(String)
    const hits = members.filter((id) => wanted.has(id))
    if (hits.length === 0) continue
    for (const id of hits) matchedSessions.add(id)
    const workspaceId = String(item.workspaceId)
    if (targets.has(workspaceId)) continue
    targets.set(workspaceId, {
      workspaceId,
      path: typeof item.path === 'string' ? item.path : '',
      title: typeof item.title === 'string' ? item.title : '',
    })
  }
  const workspaces = []
  for (const target of targets.values()) {
    if (target.path === '') {
      workspaces.push({
        ...target,
        files: [],
        totalBytes: 0,
        excludedPathsHit: 0,
        skippedLinks: 0,
        truncated: false,
        unavailable: true,
      })
      continue
    }
    let exists = false
    try {
      exists = statSync(target.path).isDirectory()
    } catch {
      exists = false
    }
    if (!exists) {
      workspaces.push({
        ...target,
        files: [],
        totalBytes: 0,
        excludedPathsHit: 0,
        skippedLinks: 0,
        truncated: false,
        unavailable: true,
      })
      continue
    }
    workspaces.push({ ...target, ...walkWorkspaceDirectory(target.path, excluded), unavailable: false })
  }
  return {
    workspaces,
    unmatched: Math.max(0, wanted.size - matchedSessions.size),
    // Links the walk refused to follow; the export reports them so a package
    // that silently lacks a junction target is explainable.
    skippedLinks: workspaces.reduce((sum, workspace) => sum + (workspace.skippedLinks ?? 0), 0),
    excludePaths,
  }
}

/**
 * Wait until the session store lists a freshly written session.
 *
 * `workspace.attachSession` validates the session through the persistence
 * listing before it records membership. That listing can lag a few hundred
 * milliseconds behind the files an import just wrote, and attaching too early
 * throws — which used to leave the imported session ungrouped forever.
 *
 * @param {object} ctx Cordis context.
 * @param {string} sessionId session id.
 * @param {number} [timeoutMs] how long to keep polling.
 * @param {number} [batchDeadline] epoch ms shared by one batch; the wait never
 *   outlives it, so a large batch cannot spend a per-session budget N times.
 * @returns {Promise<boolean>} whether the store reported the session.
 */
async function waitForSessionVisibility(ctx, sessionId, timeoutMs = 3000, batchDeadline = Infinity) {
  const persistence = ctx.get('sessionPersistence')
  if (!persistence || typeof persistence.list !== 'function') return false
  const budget = Math.min(timeoutMs, Math.max(0, batchDeadline - Date.now()))
  if (budget <= 0) return false
  const deadline = Date.now() + budget
  for (;;) {
    try {
      const snapshots = await persistence.list({})
      if (Array.isArray(snapshots)
        && snapshots.some((snapshot) => String(snapshot && snapshot.header && snapshot.header.id) === sessionId)) {
        return true
      }
    } catch {
      // A failed listing only means "not yet"; keep polling until the deadline.
    }
    if (Date.now() >= deadline) return false
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 150))
  }
}

/**
 * Attach one session to one workspace, retrying once after a visibility wait.
 *
 * `workspace.attachSession` validates the session through the persistence
 * listing before it records membership, and that listing can lag behind files
 * this plugin just wrote or just moved. Every call site that attaches a session
 * has to survive that lag, so the retry lives here instead of being repeated
 * (or forgotten) per path.
 *
 * @param {object} ctx Cordis context.
 * @param {object | undefined} registry workspace registry service.
 * @param {string} workspaceId target workspace id.
 * @param {string} sessionId session id.
 * @param {number} [batchDeadline] epoch ms shared by one batch.
 * @returns {Promise<{ ok: boolean, error?: string }>} whether membership stuck.
 */
async function attachWorkspaceSession(ctx, registry, workspaceId, sessionId, batchDeadline = Infinity) {
  const workspace = registry && typeof registry.get === 'function' ? registry.get(workspaceId) : undefined
  if (!workspace || typeof workspace.attachSession !== 'function') {
    return { ok: false, error: `工作区 ${workspaceId} 不可用` }
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await workspace.attachSession(sessionId)
      return { ok: true }
    } catch (error) {
      if (attempt === 0) {
        await waitForSessionVisibility(ctx, sessionId, 1500, batchDeadline)
        continue
      }
      return { ok: false, error: describeError(error) }
    }
  }
  return { ok: false, error: `工作区 ${workspaceId} 挂载失败` }
}

/**
 * Attach one freshly written session to its target workspaces.
 *
 * Each workspace is tried twice: the first attempt often lands before the store
 * can see the new session, and the retry runs after another visibility wait.
 *
 * @param {object} ctx Cordis context.
 * @param {object | undefined} registry workspace registry service.
 * @param {string} sessionId session id.
 * @param {string[]} workspaceIds target workspace ids.
 * @param {number} [batchDeadline] epoch ms shared by one batch.
 * @returns {Promise<{ attached: string[], errors: string[] }>} results.
 */
async function attachFreshSession(ctx, registry, sessionId, workspaceIds, batchDeadline = Infinity) {
  const attached = []
  const errors = []
  if (!registry || typeof registry.get !== 'function' || workspaceIds.length === 0) {
    return { attached, errors }
  }
  await waitForSessionVisibility(ctx, sessionId, 3000, batchDeadline)
  for (const workspaceId of workspaceIds) {
    const outcome = await attachWorkspaceSession(ctx, registry, workspaceId, sessionId, batchDeadline)
    if (outcome.ok) attached.push(workspaceId)
    else errors.push(outcome.error || `工作区 ${workspaceId} 不可用`)
  }
  if (errors.length > 0) {
    trace('import', 'attach-fail', `id=${sessionId} ${errors.join(' | ')}`)
  }
  return { attached, errors }
}

/**
 * Whether a write below `root` would pass through a link.
 *
 * The lexical containment check cannot see a junction (a Windows directory
 * reparse point) or a POSIX symlink inside the workspace: the joined path
 * stays "inside" while the bytes land elsewhere. Every existing ancestor of
 * the target is therefore checked with lstat; the target itself may not exist
 * yet.
 *
 * @param {string} root workspace root.
 * @param {string} target resolved target path.
 * @returns {boolean} true when an ancestor is a link.
 */
function crossesLink(root, target) {
  const rootKey = pathKey(resolve(root))
  let current = resolve(target)
  const chain = []
  while (pathKey(current) !== rootKey) {
    chain.push(current)
    const parent = dirname(current)
    if (parent === current) return true
    if (!pathKey(parent).startsWith(rootKey)) return true
    current = parent
  }
  for (const candidate of chain) {
    let stats = null
    try {
      stats = lstatSync(candidate)
    } catch {
      continue
    }
    if (stats.isSymbolicLink()) return true
  }
  return false
}

/**
 * Restore one package's workspace files into the mapped local workspaces.
 *
 * The conflict policy is chosen in the import dialog:
 *   - `skip` (default) leaves every existing file untouched;
 *   - `overwrite` replaces files whose path already exists;
 *   - `newer` only replaces a file when the packaged copy is strictly newer,
 *     using the modification times the exporter recorded in the manifest.
 *
 * Unmapped workspaces are reported instead of guessing a destination.
 *
 * @param {Map<string, Array<{ segments: string[], data: Buffer }>>} byWorkspace members per source workspace id.
 * @param {object} mapping source workspace id to local workspace id.
 * @param {object | undefined} registry workspace registry service.
 * @param {{ mode?: string, mtimes?: Map<string, Map<string, number>> }} [selection] conflict policy and packaged mtimes.
 * @returns {{ restored: number, overwritten: number, skipped: number, failed: number, bytes: number, workspaces: Array<object> }} counters and per-workspace results.
 */
function restoreWorkspaceFiles(byWorkspace, mapping, registry, selection = {}) {
  const counters = { restored: 0, overwritten: 0, skipped: 0, failed: 0, bytes: 0, workspaces: [] }
  if (!(byWorkspace instanceof Map) || byWorkspace.size === 0) return counters
  const mode = selection.mode === 'overwrite' || selection.mode === 'newer' ? selection.mode : 'skip'
  const mtimes = selection.mtimes instanceof Map ? selection.mtimes : new Map()
  for (const [sourceWorkspaceId, members] of byWorkspace) {
    const targetWorkspaceId = mapping[String(sourceWorkspaceId)]
    const workspace = typeof targetWorkspaceId === 'string' && registry && typeof registry.get === 'function'
      ? registry.get(targetWorkspaceId)
      : undefined
    const targetRoot = workspaceMainDirectoryOf(registry, workspace)
    if (targetRoot === '') {
      counters.workspaces.push({
        workspaceId: String(sourceWorkspaceId),
        status: 'unmapped',
        restored: 0,
        overwritten: 0,
        skipped: 0,
        failed: 0,
      })
      counters.skipped += members.length
      continue
    }
    const root = resolve(targetRoot)
    const packagedMtimes = mtimes.get(String(sourceWorkspaceId))
    let restored = 0
    let overwritten = 0
    let skipped = 0
    let failed = 0
    let bytes = 0
    for (const member of members) {
      const target = resolve(join(root, ...member.segments))
      if (!isInsideRoot(pathKey(target), pathKey(root)) || crossesLink(root, target)) {
        failed += 1
        trace('import', 'workspace-link-skip', `path=${member.segments.join('/').slice(0, 80)}`)
        continue
      }
      try {
        let existing = null
        try {
          existing = statSync(target)
        } catch {
          existing = null
        }
        // A directory in the way cannot be replaced by a file.
        if (existing !== null && !existing.isFile()) {
          failed += 1
          continue
        }
        if (existing !== null) {
          const relative = member.segments.join('/')
          const incoming = packagedMtimes instanceof Map ? packagedMtimes.get(relative) : undefined
          if (mode === 'skip') {
            skipped += 1
            continue
          }
          if (mode === 'newer') {
            // Without a packaged timestamp there is nothing to compare against.
            if (typeof incoming !== 'number' || incoming <= 0 || existing.mtimeMs >= incoming) {
              skipped += 1
              continue
            }
          }
        }
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, member.data)
        if (existing !== null) overwritten += 1
        else restored += 1
        bytes += member.data.length
      } catch {
        failed += 1
      }
    }
    counters.restored += restored
    counters.overwritten += overwritten
    counters.skipped += skipped
    counters.failed += failed
    counters.bytes += bytes
    counters.workspaces.push({
      workspaceId: String(sourceWorkspaceId),
      targetWorkspaceId,
      status: 'restored',
      restored,
      overwritten,
      skipped,
      failed,
    })
  }
  return counters
}

// --- Import archive support --------------------------------------------------

/**
 * Split one archive entry name into safe path segments.
 *
 * @param {string} name archive entry name.
 * @returns {string[] | null} segments, or null when the name escapes the root.
 */
function safeZipSegments(name) {
  if (typeof name !== 'string' || name === '') return null
  const normalized = name.replace(/\\/g, '/')
  if (normalized.startsWith('/')) return null
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null
  return segments
}

/**
 * Read every member of a ZIP archive.
 *
 * Stored and deflated members are supported; ZIP64 is rejected with a clear
 * message because these packages are small enough to stay in memory.
 *
 * @param {Buffer} buffer archive bytes.
 * @returns {Array<{ name: string, data: Buffer }>} members in directory order.
 */
function readZipEntries(buffer, limits = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new Error('不是有效的 ZIP 文件')
  // Tests may pass a smaller cap to exercise the limit without building a
  // gigabyte-sized bomb.
  const unpackedLimit = Number(limits.unpackedLimit) > 0
    ? Number(limits.unpackedLimit)
    : IMPORT_UNPACKED_BYTES_LIMIT
  const residentLimit = Number(limits.residentLimit) > 0
    ? Number(limits.residentLimit)
    : IMPORT_RESIDENT_BYTES_LIMIT
  const searchStart = Math.max(0, buffer.length - 65557)
  let eocd = -1
  for (let offset = buffer.length - 22; offset >= searchStart; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset
      break
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件（找不到目录尾部）')
  const count = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 格式的包')
  }
  if (count > IMPORT_ENTRY_LIMIT) throw new Error(`包内文件过多（${count} 个）`)
  if (centralOffset + centralSize > buffer.length) throw new Error('ZIP 目录损坏')

  const entries = []
  let cursor = centralOffset
  let unpacked = 0
  let unpackedActual = 0
  let resident = 0
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP 目录损坏')
    const method = buffer.readUInt16LE(cursor + 10)
    const expectedCrc = buffer.readUInt32LE(cursor + 16)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const entryName = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength)
    cursor += 46 + nameLength + extraLength + commentLength
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('暂不支持 ZIP64 格式的包')
    }
    unpacked += uncompressedSize
    if (unpacked > unpackedLimit) throw new Error('包解压后体积超过上限')
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP 本地文件头损坏')
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    if (dataStart + compressedSize > buffer.length) throw new Error('ZIP 数据越界')
    const raw = buffer.subarray(dataStart, dataStart + compressedSize)
    let data
    if (method === 0) {
      data = raw
    } else if (method === 8) {
      // The declared size in the directory is attacker-controlled. Cap the
      // inflater at the remaining budget so a deflate bomb is stopped while it
      // is still small instead of being allocated first and rejected afterwards.
      const remaining = Math.min(unpackedLimit - unpackedActual, residentLimit - resident)
      if (remaining <= 0) throw new Error('包解压后体积超过上限')
      try {
        data = inflateRawSync(raw, { maxOutputLength: remaining })
      } catch (error) {
        if (error && error.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error('包解压后体积超过上限（解压已提前停止）')
        }
        throw error
      }
    } else {
      throw new Error(`不支持的 ZIP 压缩方式：${method}`)
    }
    // The CRC in the directory is a cheap integrity check for the members that
    // have no content-addressed name (logs, workspace files, manifest). Verify
    // the real output, never the declared value.
    if (crc32(data) !== expectedCrc) throw new Error(`包成员 CRC 校验失败：${entryName}`)
    // Count the real output as well: a deflate stream may still expand past its
    // declared size inside the cap.
    unpackedActual += data.length
    if (unpackedActual > unpackedLimit) throw new Error('包解压后体积超过上限')
    // Every member stays in memory until the import finishes, so the archive and
    // its decompressed members have to fit together. Without this cap a package
    // inside the size limits could still exhaust the Host heap and kill DSH;
    // failing with a readable message is the better outcome.
    resident += data.length
    if (resident > residentLimit) {
      throw new Error(
        `包内数据需要同时占用 ${Math.round(resident / (1024 * 1024))} MB 内存，超过上限 `
        + `${Math.round(residentLimit / (1024 * 1024))} MB；请分多次导出后再导入`,
      )
    }
    entries.push({ name: entryName, data })
  }
  return entries
}

/**
 * Load and validate one exported package.
 *
 * @param {any} rawPath archive path chosen by the user.
 * @returns {{ zipPath: string, fileName: string, manifest: object, entries: Array<object> }} package data.
 */
function loadImportPackage(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') throw new Error('请填写会话包路径')
  const zipPath = resolve(rawPath.trim())
  let stats = null
  try {
    stats = statSync(zipPath)
  } catch {
    throw new Error(`找不到会话包：${zipPath}`)
  }
  if (!stats.isFile()) throw new Error(`不是文件：${zipPath}`)
  if (stats.size > IMPORT_ZIP_BYTES_LIMIT) throw new Error('会话包体积超过上限')
  const entries = readZipEntries(readFileSync(zipPath))
  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')
  if (!manifestEntry) throw new Error('包内缺少 manifest.json，不是本插件导出的会话包')
  let manifest = null
  try {
    manifest = JSON.parse(manifestEntry.data.toString('utf8'))
  } catch {
    throw new Error('manifest.json 无法解析')
  }
  if (!manifest || manifest.format !== 'dsh-sessions-library-export') {
    throw new Error('不是本插件导出的会话包（manifest.format 不匹配）')
  }
  const version = Number(manifest.version)
  if (!Number.isFinite(version) || version < 1) throw new Error('会话包缺少有效的版本号')
  if (version > 1) throw new Error(`不支持的会话包版本：${manifest.version}`)
  const sessions = Array.isArray(manifest.sessions)
    ? manifest.sessions.filter((session) => session && typeof session.id === 'string' && session.id !== '')
    : []
  if (sessions.length === 0) throw new Error('包内没有可导入的会话')
  if (sessions.length > IMPORT_SESSION_LIMIT) {
    throw new Error(`包内有 ${sessions.length} 个会话，超过单次导入上限 ${IMPORT_SESSION_LIMIT} 个；请拆分导出后再导入`)
  }
  return {
    zipPath,
    fileName: basename(zipPath),
    manifest: {
      ...manifest,
      workspaces: Array.isArray(manifest.workspaces) ? manifest.workspaces : [],
      sessions,
    },
    entries,
  }
}

/**
 * Group archive members by the session directory they belong to.
 *
 * @param {Array<{ name: string, data: Buffer }>} entries archive members.
 * @returns {{ bySession: Map<string, Array<object>>, unknown: string[] }} grouped members and ignored names.
 */
function indexPackageEntries(entries) {
  const bySession = new Map()
  const attachments = []
  const byWorkspace = new Map()
  const unknown = []
  for (const entry of entries) {
    const segments = safeZipSegments(entry.name)
    if (!segments) {
      unknown.push(entry.name)
      continue
    }
    if (segments.length === 1 && segments[0] === 'manifest.json') continue
    if (segments[0] === 'attachments' && segments.length >= 2) {
      attachments.push({ segments: segments.slice(1), data: entry.data })
      continue
    }
    if (segments[0] === 'workspaces' && segments.length >= 3) {
      const workspaceId = segments[1]
      if (!byWorkspace.has(workspaceId)) byWorkspace.set(workspaceId, [])
      byWorkspace.get(workspaceId).push({ segments: segments.slice(2), data: entry.data })
      continue
    }
    if (segments[0] !== 'sessions' || segments.length < 3) {
      unknown.push(entry.name)
      continue
    }
    const sessionId = segments[1]
    if (!bySession.has(sessionId)) bySession.set(sessionId, [])
    bySession.get(sessionId).push({ segments: segments.slice(2), data: entry.data })
  }
  return { bySession, attachments, byWorkspace, unknown }
}

/**
 * Keep a package's project directory name usable as one path segment.
 *
 * @param {any} value manifest value.
 * @returns {string} a safe directory name.
 */
function safeProjectDirName(value) {
  if (typeof value !== 'string' || value === '') return '_no-cwd'
  if (value.includes('/') || value.includes('\\') || value.includes('..')) return '_no-cwd'
  return value
}

/**
 * Build the readable project directory key for one cwd, matching the storage
 * backend's convention so DSH groups the imported session under that folder.
 *
 * @param {string} cwd project directory.
 * @returns {string} one safe path segment.
 */
function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd === '') throw new Error('会话工作目录为空')
  let readable = ''
  let separatorRun = false
  for (let index = 0; index < cwd.length; index += 1) {
    const code = cwd.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  const trimmed = readable.replace(/^-+/, '') || 'root'
  return `--${trimmed.slice(0, 251)}--`
}

/**
 * Measure one zstd frame at the start of a buffer.
 *
 * @param {Buffer} buffer file bytes starting at a frame magic.
 * @returns {number} frame length in bytes.
 */
function firstZstdFrameLength(buffer) {
  if (buffer.length < 6 || buffer.readUInt32LE(0) !== 0xfd2fb528) {
    throw new Error('会话日志不是 zstd 格式，无法改写工作目录')
  }
  const descriptor = buffer[4]
  const fcsFlag = descriptor >> 6
  const singleSegment = (descriptor & 0x20) !== 0
  const checksum = (descriptor & 0x04) !== 0
  const dictionaryFlag = descriptor & 0x03
  let offset = 5
  if (!singleSegment) offset += 1
  offset += dictionaryFlag === 0 ? 0 : dictionaryFlag === 1 ? 1 : dictionaryFlag === 2 ? 2 : 4
  offset += fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
  for (let blocks = 0; blocks < 1000000; blocks += 1) {
    if (offset + 3 > buffer.length) throw new Error('会话日志帧头损坏')
    const blockHeader = buffer.readUIntLE(offset, 3)
    offset += 3
    const isLast = (blockHeader & 1) === 1
    const blockType = (blockHeader >> 1) & 3
    const blockSize = blockHeader >> 3
    offset += blockType === 1 ? 1 : blockSize
    if (offset > buffer.length) throw new Error('会话日志帧数据越界')
    if (isLast) break
  }
  if (checksum) offset += 4
  if (offset > buffer.length) throw new Error('会话日志帧校验越界')
  return offset
}

/**
 * Rank one stored log file by its format version.
 *
 * A session directory keeps every log it ever had (`session.jsonl.zstd`,
 * `session.v3.jsonl.zstd`, `session.v4.jsonl.zstd`, ...), and the store reads
 * the newest one. Directory order is filesystem dependent, so picking "the
 * first `.jsonl.zstd`" reliably selected the oldest log on Windows — the
 * rewrite then hit a file the store no longer reads while the current log kept
 * the old cwd.
 *
 * @param {string} name file name inside a session directory.
 * @returns {number | null} higher is newer; null when the file is not a log.
 */
function logFormatRank(name) {
  if (typeof name !== 'string' || !name.endsWith('.jsonl.zstd')) return null
  const versioned = /^session\.v(\d+)\.jsonl\.zstd$/.exec(name)
  if (versioned !== null) return Number(versioned[1])
  // The unversioned name is the original format: older than every `vN` log.
  if (name === 'session.jsonl.zstd') return 0
  // An unrecognised variant is still a log; keep it as the last resort.
  return -1
}

/**
 * List every stored log of one session, newest format first.
 *
 * @param {string} sessionDir session directory.
 * @returns {string[]} absolute log paths.
 */
function listSessionLogFiles(sessionDir) {
  let children = []
  try {
    children = readdirSync(sessionDir, { withFileTypes: true })
  } catch {
    return []
  }
  const ranked = []
  for (const child of children) {
    if (!child.isFile()) continue
    const rank = logFormatRank(child.name)
    if (rank === null) continue
    ranked.push({ rank, path: join(sessionDir, child.name) })
  }
  ranked.sort((left, right) => right.rank - left.rank)
  return ranked.map((entry) => entry.path)
}

/**
 * Locate the stored log file the session store currently reads.
 *
 * @param {string} sessionDir session directory.
 * @returns {string | undefined} log path.
 */
function findSessionLogFile(sessionDir) {
  const logs = listSessionLogFiles(sessionDir)
  if (logs.length > 0) return logs[0]
  // Compressed logs are the only supported shape; an uncompressed file is kept
  // as a best-effort fallback so an unknown layout is still readable.
  let children = []
  try {
    children = readdirSync(sessionDir, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const child of children) {
    if (child.isFile() && child.name.startsWith('session.')) return join(sessionDir, child.name)
  }
  return undefined
}

// --- Attachment packages -----------------------------------------------------
//
// A session log stores only `attachmentId: sha256:<digest>` plus display
// metadata; the bytes live in the content-addressed store. Exporting the
// objects a package's sessions reference is therefore enough for an import to
// resolve the same history, and it needs no log rewrite on either side.

/**
 * Extract the digest from one stored attachment id.
 *
 * @param {unknown} raw attachment id or any value found in a log.
 * @returns {string | null} the 64 hex digest, or null when the value is not an id.
 */
function attachmentDigest(raw) {
  if (typeof raw !== 'string') return null
  const match = ATTACHMENT_ID_PATTERN.exec(raw.trim())
  return match ? match[1] : null
}

/**
 * Decode a stored session log into its concatenated JSONL text.
 *
 * Session logs are appended one zstd frame at a time, so a one-shot decode only
 * returns the header frame and would hide every attachment reference.
 *
 * A log that does not decode frame by frame cannot be trusted for attachment
 * ownership: the caller has to know whether the text is the whole history or
 * only the prefix before the damage, otherwise a damaged survivor silently
 * looks like it owns nothing and its shared objects become deletable.
 *
 * @param {Buffer} buffer log bytes.
 * @returns {{ text: string | null, complete: boolean }} decoded text and whether every frame decoded.
 */
function decodeSessionLog(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { text: null, complete: true }
  const chunks = []
  let offset = 0
  let decodedFrames = 0
  while (offset < buffer.length) {
    let length = 0
    try {
      length = firstZstdFrameLength(buffer.subarray(offset))
    } catch {
      length = 0
    }
    if (length <= 0 || offset + length > buffer.length) {
      // A log with no frame at all is still readable as plain JSONL; a log that
      // stops after some frames is a truncated append, not a different layout.
      if (decodedFrames === 0 && offset === 0) {
        // ...but a file that starts with the zstd magic and cannot be framed is
        // a damaged log, not an uncompressed one. Returning it as plain text
        // would report a complete scan with zero references, which is the
        // silent under-count the completeness flag exists to prevent.
        if (buffer.length >= 4 && buffer.readUInt32LE(0) === ZSTD_FRAME_MAGIC) {
          return { text: null, complete: false }
        }
        return { text: buffer.toString('utf8'), complete: true }
      }
      return { text: null, complete: false }
    }
    try {
      chunks.push(zstdDecompressSync(buffer.subarray(offset, offset + length)))
    } catch {
      return { text: null, complete: false }
    }
    offset += length
    decodedFrames += 1
  }
  if (decodedFrames === 0) return { text: buffer.toString('utf8'), complete: true }
  return { text: Buffer.concat(chunks).toString('utf8'), complete: true }
}

/**
 * Decode one log only when every frame decodes.
 *
 * @param {Buffer} buffer log bytes.
 * @returns {string | null} decoded text, or null when the log is incomplete.
 */
function decodeSessionLogText(buffer) {
  const outcome = decodeSessionLog(buffer)
  return outcome.complete ? outcome.text : null
}

/**
 * Collect every attachment one stored log references.
 *
 * A reference is any object carrying an `attachmentId`. History entries expose
 * them as `content[].attachment` and the spliced inbox copies as
 * `inserted[].content[].attachment`, so the walk stays schema-agnostic instead
 * of missing the second shape.
 *
 * @param {Buffer} buffer log bytes.
 * @param {Map<string, object>} into accumulated references keyed by digest.
 * @param {(() => void) | null} [onIncomplete] called when the log does not decode fully.
 * @returns {number} references found in this log.
 */
function collectLogAttachments(buffer, into, onIncomplete = null) {
  const outcome = decodeSessionLog(buffer)
  if (!outcome.complete || outcome.text === null) {
    trace('attach', 'log-incomplete', `bytes=${buffer.length} refsUnreadable=true`)
    if (typeof onIncomplete === 'function') onIncomplete()
    return 0
  }
  return collectAttachmentRefsFromText(outcome.text, into, (invalid) => {
    trace('attach', 'log-lines-invalid', `bytes=${buffer.length} invalidLines=${invalid}`)
    if (typeof onIncomplete === 'function') onIncomplete()
  })
}

/**
 * Collect attachment references from decoded JSONL text.
 *
 * @param {string} text decoded log text.
 * @param {Map<string, object>} into accumulated references keyed by digest.
 * @param {((invalidLines: number) => void) | null} [onInvalid] called once when
 *   a non-empty line that mentions `attachmentId` cannot be parsed.
 * @returns {number} references found in this text.
 */
function collectAttachmentRefsFromText(text, into, onInvalid = null) {
  let found = 0
  let invalid = 0
  for (const line of text.split('\n')) {
    if (line.indexOf('attachmentId') < 0) continue
    let event = null
    try {
      event = JSON.parse(line)
    } catch {
      // A frame can inflate cleanly while its JSONL lines are damaged. Silently
      // skipping such a line would hide a reference from the owner index and
      // could let the cleanup delete an attachment that is still in use.
      invalid += 1
      continue
    }
    const stack = [event]
    while (stack.length > 0) {
      const node = stack.pop()
      if (node === null || typeof node !== 'object') continue
      if (Array.isArray(node)) {
        for (const item of node) stack.push(item)
        continue
      }
      if (typeof node.attachmentId === 'string') {
        const hash = attachmentDigest(node.attachmentId)
        if (hash !== null) {
          found += 1
          const known = into.get(hash)
          if (known === undefined) {
            into.set(hash, {
              hash,
              name: typeof node.name === 'string' ? node.name : null,
              mediaType: typeof node.mediaType === 'string' ? node.mediaType : null,
              bytes: Number.isFinite(node.bytes) ? node.bytes : null,
            })
          } else if (known.name === null && typeof node.name === 'string') {
            known.name = node.name
          }
        }
      }
      for (const value of Object.values(node)) stack.push(value)
    }
  }
  if (invalid > 0 && typeof onInvalid === 'function') onInvalid(invalid)
  return found
}

/**
 * Whether DSH itself could read one referenced attachment from this store.
 *
 * Export only needs the bytes somewhere, but the read path is narrower: images
 * resolve `objects/<shard>/<digest>`, while files resolve the name-carrying
 * `files/<shard>/<digest>/<name>` alias — a canonical `file-objects` object
 * without that alias carries the bytes yet stays unreadable.
 *
 * @param {{ hash: string, name: string | null }} ref reference metadata.
 * @returns {boolean} whether the reference resolves on the read path.
 */
function isAttachmentReadable(ref) {
  if (!ref || typeof ref.hash !== 'string' || !/^[a-f0-9]{64}$/.test(ref.hash)) return false
  const shard = ref.hash.slice(0, 2)
  const readable = (filePath) => {
    try {
      return hashFileSha256(filePath) === ref.hash
    } catch {
      return false
    }
  }
  const imagePath = join(ATTACHMENT_IMAGE_DIR, shard, ref.hash)
  // Existence alone is not read-proof: a wrong or damaged object under the
  // right name would make an imported history fail on its next turn. The read
  // path resolves images first, so a damaged image object is never readable.
  if (existsSync(imagePath)) return readable(imagePath)
  const aliasDir = join(ATTACHMENT_ALIAS_DIR, shard, ref.hash)
  if (typeof ref.name === 'string' && ref.name !== '') {
    const aliasPath = join(aliasDir, ref.name)
    if (!existsSync(aliasPath)) return false
    return readable(aliasPath)
  }
  try {
    return readdirSync(aliasDir, { withFileTypes: true })
      .filter((child) => child.isFile())
      .some((child) => readable(join(aliasDir, child.name)))
  } catch {
    return false
  }
}

/**
 * Resolve one referenced attachment to the local file holding its bytes.
 *
 * @param {{ hash: string, name: string | null }} ref reference metadata.
 * @returns {{ kind: string, path: string, segments: string[] } | null} matching store file.
 */
function resolveLocalAttachment(ref) {
  const shard = ref.hash.slice(0, 2)
  const imagePath = join(ATTACHMENT_IMAGE_DIR, shard, ref.hash)
  if (existsSync(imagePath)) {
    return { kind: 'image', path: imagePath, segments: ['v1', 'objects', shard, ref.hash] }
  }
  const aliasDir = join(ATTACHMENT_ALIAS_DIR, shard, ref.hash)
  const names = []
  if (typeof ref.name === 'string' && ref.name !== '') names.push(ref.name)
  let listing = null
  try {
    listing = readdirSync(aliasDir, { withFileTypes: true }).filter((child) => child.isFile())
  } catch {
    listing = null
  }
  if (listing !== null) {
    for (const child of listing) if (!names.includes(child.name)) names.push(child.name)
  }
  for (const name of names) {
    const candidate = join(aliasDir, name)
    if (existsSync(candidate)) {
      return { kind: 'file', path: candidate, segments: ['v1', 'files', shard, ref.hash, name] }
    }
  }
  // A canonical object without its alias still holds the bytes. Pack it under
  // its alias path so an importer restores a reference the read path resolves.
  const objectPath = join(ATTACHMENT_FILE_DIR, shard, ref.hash)
  if (existsSync(objectPath)) {
    const name = typeof ref.name === 'string' && ref.name !== '' ? ref.name : 'file'
    return { kind: 'file', path: objectPath, segments: ['v1', 'files', shard, ref.hash, name] }
  }
  return null
}

/**
 * Build the archive members that carry a set of referenced attachments.
 *
 * Members use the store's own layout below `attachments/`, which the importer
 * writes back verbatim; members are de-duplicated by digest because one object
 * can back several references.
 *
 * @param {Map<string, object>} refs references keyed by digest.
 * @param {number} budget remaining archive byte budget.
 * @returns {{ members: Array<{ name: string, data: Buffer }>, packed: object[], missing: object[], bytes: number }} packing result.
 */
function buildAttachmentMembers(refs, budget) {
  const members = []
  const packed = []
  const missing = []
  const skipped = []
  const seenNames = new Set()
  let bytes = 0
  for (const ref of refs.values()) {
    const local = resolveLocalAttachment(ref)
    if (local === null) {
      missing.push(ref)
      continue
    }
    let size = 0
    try {
      const info = statSync(local.path)
      if (!info.isFile()) {
        missing.push(ref)
        continue
      }
      size = info.size
    } catch {
      missing.push(ref)
      continue
    }
    // An object that exists but does not fit the archive budget is skipped, not
    // missing: reporting it as missing would tell the receiver to expect a
    // degraded reference when the bytes are actually on this machine. Check the
    // size before reading so an object that cannot fit is never loaded.
    if (size > budget - bytes) {
      skipped.push(ref)
      continue
    }
    let data = null
    try {
      data = readFileSync(local.path)
    } catch {
      missing.push(ref)
      continue
    }
    if (data.length > budget - bytes) {
      skipped.push(ref)
      continue
    }
    const name = `attachments/${local.segments.join('/')}`
    if (!seenNames.has(name)) {
      seenNames.add(name)
      members.push({ name, data })
      bytes += data.length
    }
    packed.push({
      attachmentId: `sha256:${ref.hash}`,
      kind: local.kind,
      name: ref.name,
      mediaType: ref.mediaType,
      bytes: data.length,
    })
  }
  return { members, packed, missing, skipped, bytes }
}

/**
 * Collect every attachment the package's session logs reference.
 *
 * @param {Map<string, Array<{ segments: string[], data: Buffer }>>} bySession package session files.
 * @returns {Map<string, object>} references keyed by digest.
 */
function collectPackageAttachmentRefs(bySession) {
  const refs = new Map()
  for (const files of bySession.values()) {
    for (const file of files) {
      const name = file.segments[file.segments.length - 1] ?? ''
      if (!name.endsWith('.jsonl.zstd')) continue
      collectLogAttachments(file.data, refs)
    }
  }
  return refs
}

/**
 * Inspect which attachments a package provides and which its sessions need.
 *
 * @param {Map<string, Array<{ segments: string[], data: Buffer }>>} bySession package session files.
 * @param {Array<{ segments: string[], data: Buffer }>} attachmentEntries package attachment members.
 * @returns {{ needed: number, packaged: number, local: number, missing: number, missingBytes: number, refs: Map<string, object>, missingRefs: object[] }} report.
 */
function analyzePackageAttachments(bySession, attachmentEntries) {
  // A `file-objects` member alone is not enough: the read path resolves the
  // `files/<shard>/<digest>/<name>` alias, so both shapes are tracked apart.
  const aliasMembers = new Set()
  const objectMembers = new Set()
  for (const entry of attachmentEntries) {
    const segments = entry.segments
    if (segments.length >= 5 && segments[1] === 'files') aliasMembers.add(segments[3])
    else if (segments.length >= 4 && segments[1] === 'file-objects') objectMembers.add(segments[3])
    else if (segments.length >= 4 && segments[1] === 'objects') aliasMembers.add(segments[3])
  }
  const refs = collectPackageAttachmentRefs(bySession)
  const missingRefs = []
  let packaged = 0
  let local = 0
  for (const ref of refs.values()) {
    if (aliasMembers.has(ref.hash)) {
      packaged += 1
      continue
    }
    if (isAttachmentReadable(ref)) {
      local += 1
      continue
    }
    // Bytes may ride along as a canonical object only; an importer can rebuild
    // the alias from it, so it counts as packaged rather than missing.
    if (objectMembers.has(ref.hash)) {
      packaged += 1
      continue
    }
    missingRefs.push(ref)
  }
  return {
    needed: refs.size,
    packaged,
    local,
    missing: missingRefs.length,
    missingBytes: missingRefs.reduce((sum, ref) => sum + (Number(ref.bytes) || 0), 0),
    refs,
    missingRefs,
  }
}

/**
 * Count the chat attachments a set of sessions would carry in an export.
 *
 * Reads only the session logs, so the export dialog can show the number before
 * the walk touches a single workspace file.
 *
 * @param {string[]} sessionIds selected session ids.
 * @returns {{ total: number, available: number, bytes: number, missing: number }} preview counters.
 */
function previewSessionAttachments(sessionIds) {
  const refs = new Map()
  for (const id of sessionIds) {
    const dir = findSessionDir(id)
    if (dir === undefined) continue
    for (const logPath of listSessionLogFiles(dir)) {
      let data = null
      try {
        data = readFileSync(logPath)
      } catch {
        data = null
      }
      if (data !== null) collectLogAttachments(data, refs)
    }
  }
  let bytes = 0
  let missing = 0
  let available = 0
  for (const ref of refs.values()) {
    const local = resolveLocalAttachment(ref)
    if (local === null) {
      missing += 1
      continue
    }
    try {
      bytes += statSync(local.path).size
      available += 1
    } catch {
      missing += 1
    }
  }
  return { total: refs.size, available, bytes, missing }
}

/**
 * Replace references to attachments whose bytes no package can provide.
 *
 * A missing object aborts every later turn of the session, so an imported
 * history keeps pluralism by degrading those content items into a plain text
 * note. Only the affected events are rewritten; every other frame is preserved
 * byte for byte.
 *
 * @param {unknown} value JSON value to walk.
 * @param {Set<string>} missing digests no package or local store can provide.
 * @param {{ dropped: number }} state running counter.
 * @returns {unknown} the value with unavailable attachment items replaced.
 */
function scrubMissingAttachments(value, missing, state) {
  if (Array.isArray(value)) return value.map((item) => scrubMissingAttachments(item, missing, state))
  if (value === null || typeof value !== 'object') return value
  const attachment = value.attachment
  if (attachment !== null && typeof attachment === 'object') {
    const hash = attachmentDigest(attachment.attachmentId)
    if (hash !== null && missing.has(hash)) {
      state.dropped += 1
      const label = typeof attachment.name === 'string' && attachment.name !== ''
        ? attachment.name
        : (typeof attachment.mediaType === 'string' ? attachment.mediaType : '附件')
      return { type: 'text', text: `[附件不可用：${label}（sha256:${hash.slice(0, 12)}…）]` }
    }
  }
  const next = {}
  for (const [key, item] of Object.entries(value)) next[key] = scrubMissingAttachments(item, missing, state)
  return next
}

/**
 * Rewrite every frame that references an unavailable attachment.
 *
 * @param {Buffer} buffer stored log bytes.
 * @param {Set<string>} missing digests to degrade.
 * @returns {{ data: Buffer, dropped: number, frames: number, changed: boolean, aborted: boolean }} rewrite result.
 */
function rewriteLogDroppingAttachments(buffer, missing) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || missing.size === 0) {
    return { data: buffer, dropped: 0, frames: 0, changed: false, aborted: false }
  }
  const frames = []
  const state = { dropped: 0 }
  let offset = 0
  let changed = false
  let touched = 0
  while (offset < buffer.length) {
    let length = 0
    try {
      length = firstZstdFrameLength(buffer.subarray(offset))
    } catch {
      return { data: buffer, dropped: 0, frames: 0, changed: false, aborted: true }
    }
    if (length <= 0 || offset + length > buffer.length) {
      return { data: buffer, dropped: 0, frames: 0, changed: false, aborted: true }
    }
    const frameBytes = buffer.subarray(offset, offset + length)
    let text = null
    try {
      text = zstdDecompressSync(frameBytes).toString('utf8')
    } catch {
      return { data: buffer, dropped: 0, frames: 0, changed: false, aborted: true }
    }
    offset += length
    if (text.indexOf('attachmentId') < 0) {
      frames.push(frameBytes)
      continue
    }
    const lines = text.split('\n')
    const nextLines = []
    let frameChanged = false
    for (const line of lines) {
      if (line.indexOf('attachmentId') < 0) {
        nextLines.push(line)
        continue
      }
      let event = null
      try {
        event = JSON.parse(line)
      } catch {
        nextLines.push(line)
        continue
      }
      const before = state.dropped
      const scrubbed = scrubMissingAttachments(event, missing, state)
      if (state.dropped === before) {
        nextLines.push(line)
        continue
      }
      nextLines.push(JSON.stringify(scrubbed))
      frameChanged = true
    }
    if (!frameChanged) {
      frames.push(frameBytes)
      continue
    }
    frames.push(zstdCompressSync(Buffer.from(nextLines.join('\n'), 'utf8')))
    changed = true
    touched += 1
  }
  if (!changed) return { data: buffer, dropped: 0, frames: 0, changed: false, aborted: false }
  return { data: Buffer.concat(frames), dropped: state.dropped, frames: touched, changed: true, aborted: false }
}

/**
 * Rewrite the recorded cwd in every stored log of one session.
 *
 * The current-format log is what the store validates workspace membership
 * against, but a session waiting for a format migration is still read from its
 * previous log, so leaving that one stale keeps the session ungroupable. Each
 * file is written through a temporary file and a rename: a crash mid-write must
 * never truncate a session log.
 *
 * @param {string} sessionDir session directory.
 * @param {string} targetCwd workspace directory to record.
 * @returns {{ changed: boolean, files: number, errors: string[], currentFailed: boolean }} outcome;
 *   `currentFailed` means the newest log (the one the store validates) kept its old cwd.
 */
function rewriteSessionCwdEverywhere(sessionDir, targetCwd) {
  const logs = listSessionLogFiles(sessionDir)
  if (logs.length === 0) {
    return { changed: false, files: 0, errors: ['找不到会话日志'], currentFailed: true }
  }
  let changed = false
  let files = 0
  let currentFailed = false
  const errors = []
  for (let index = 0; index < logs.length; index += 1) {
    const logFile = logs[index]
    try {
      if (rewriteSessionHeaderCwd(logFile, targetCwd)) changed = true
      files += 1
    } catch (error) {
      errors.push(`${basename(logFile)}: ${describeError(error)}`)
      // The first entry is the newest format: if that one fails, the session
      // still records the source cwd and can never be grouped.
      if (index === 0) currentFailed = true
    }
  }
  return { changed, files, errors, currentFailed }
}

/**
 * How much of a session log the header probe reads.
 *
 * The header always sits in the first zstd frame, and reading the complete log
 * (hundreds of megabytes after a long session) just to parse one line made the
 * import preflight read every selected session in full.
 */
const SESSION_HEADER_PROBE_BYTES = 8 * 1024 * 1024

/**
 * Read the leading bytes of one file.
 *
 * @param {string} filePath absolute file path.
 * @param {number} limit maximum number of bytes to read.
 * @returns {Buffer} the bytes that were read.
 */
function readFileHead(filePath, limit) {
  const stats = statSync(filePath)
  const length = Math.min(stats.size, limit)
  const fd = openSync(filePath, 'r')
  try {
    return readFileRange(fd, 0, length)
  } finally {
    closeSync(fd)
  }
}

/**
 * Read the cwd one stored session records in its header.
 *
 * Only the first zstd frame is decoded: that frame carries the session header,
 * and the event frames after it are never touched. Only the head of the file is
 * read — a log whose header frame exceeds that window is reported as unreadable
 * instead of loading the whole session into memory.
 *
 * @param {string} sessionDir session directory.
 * @returns {string | null} recorded cwd, or null when it cannot be read.
 */
function readSessionHeaderCwd(sessionDir) {
  const logFile = findSessionLogFile(sessionDir)
  if (logFile === undefined) return null
  try {
    const buffer = readFileHead(logFile, SESSION_HEADER_PROBE_BYTES)
    const frameLength = firstZstdFrameLength(buffer)
    const frameText = zstdDecompressSync(buffer.subarray(0, frameLength)).toString('utf8')
    const line = frameText.split('\n').find((candidate) => candidate.trim() !== '')
    if (line === undefined) return null
    const header = JSON.parse(line)
    return typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : null
  } catch {
    return null
  }
}

/**
 * Rewrite the stored session header's cwd so the session can belong to a
 * workspace whose directory differs from the source machine's path.
 *
 * Only the first zstd frame is re-encoded; every following frame is preserved
 * byte for byte, so the event history is untouched.
 *
 * @param {string} filePath stored session log path.
 * @param {string} targetCwd workspace directory to record.
 * @returns {boolean} whether the header changed.
 */
function rewriteSessionHeaderCwd(filePath, targetCwd) {
  const buffer = readFileSync(filePath)
  const frameLength = firstZstdFrameLength(buffer)
  const frameText = zstdDecompressSync(buffer.subarray(0, frameLength)).toString('utf8')
  const lines = frameText.split('\n')
  const index = lines.findIndex((line) => line.trim() !== '')
  if (index < 0) throw new Error('会话日志首帧为空，无法改写工作目录')
  let header = null
  try {
    header = JSON.parse(lines[index])
  } catch {
    header = null
  }
  if (!header || header.type !== 'session' || typeof header.id !== 'string') {
    throw new Error('会话日志首行不是会话头，无法改写工作目录')
  }
  if (header.cwd === targetCwd) return false
  header.cwd = targetCwd
  lines[index] = JSON.stringify(header)
  const nextFrame = zstdCompressSync(Buffer.from(lines.join('\n'), 'utf8'))
  // Write through a sibling temporary file and rename: the rewrite replaces the
  // only copy of the session history, so a crash or a full disk must leave the
  // original file intact instead of a truncated log.
  const temporary = `${filePath}.rewrite`
  try {
    writeFileSync(temporary, Buffer.concat([nextFrame, buffer.subarray(frameLength)]))
    renameSync(temporary, filePath)
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // A leftover temporary file is harmless next to the untouched log.
    }
    throw error
  }
  return true
}

/**
 * Read exactly `length` bytes at `position` from an open file.
 *
 * @param {number} fd open file descriptor.
 * @param {number} position byte offset.
 * @param {number} length bytes to read.
 * @returns {Buffer} the bytes actually read.
 */
function readFileRange(fd, position, length) {
  const buffer = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    const chunk = readSync(fd, buffer, read, length - read, position + read)
    if (chunk <= 0) break
    read += chunk
  }
  return buffer.subarray(0, read)
}

/**
 * Read one archive's member directory without touching member data.
 *
 * @param {number} fd open file descriptor.
 * @param {number} size archive size in bytes.
 * @returns {Array<object>} member descriptors.
 */
function readZipDirectoryFromFile(fd, size) {
  const tailLength = Math.min(size, 65557)
  const tail = readFileRange(fd, size - tailLength, tailLength)
  let eocd = -1
  for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
    if (tail.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset
      break
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件')
  const count = tail.readUInt16LE(eocd + 10)
  const centralSize = tail.readUInt32LE(eocd + 12)
  const centralOffset = tail.readUInt32LE(eocd + 16)
  if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 格式的包')
  }
  if (count > IMPORT_ENTRY_LIMIT) throw new Error(`包内文件过多（${count} 个）`)
  if (centralOffset + centralSize > size) throw new Error('ZIP 目录损坏')
  const central = readFileRange(fd, centralOffset, centralSize)
  const entries = []
  let cursor = 0
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > central.length || central.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('ZIP 目录损坏')
    }
    const method = central.readUInt16LE(cursor + 10)
    const crc = central.readUInt32LE(cursor + 16)
    const compressedSize = central.readUInt32LE(cursor + 20)
    const uncompressedSize = central.readUInt32LE(cursor + 24)
    const nameLength = central.readUInt16LE(cursor + 28)
    const extraLength = central.readUInt16LE(cursor + 30)
    const commentLength = central.readUInt16LE(cursor + 32)
    const localOffset = central.readUInt32LE(cursor + 42)
    const name = central.toString('utf8', cursor + 46, cursor + 46 + nameLength)
    cursor += 46 + nameLength + extraLength + commentLength
    entries.push({ name, method, crc32: crc, compressedSize, uncompressedSize, localOffset })
  }
  return entries
}

/**
 * Read one member's data given its directory descriptor.
 *
 * @param {number} fd open file descriptor.
 * @param {object} entry member descriptor.
 * @param {number} [maxBytes] hard cap for both the stored and the inflated bytes.
 * @returns {Buffer} member data.
 */
function readZipMemberFromFile(fd, entry, maxBytes = 4 * 1024 * 1024) {
  if (entry.compressedSize === 0xffffffff || entry.localOffset === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 格式的包')
  }
  const local = readFileRange(fd, entry.localOffset, 30)
  if (local.length < 30 || local.readUInt32LE(0) !== 0x04034b50) throw new Error('ZIP 本地文件头损坏')
  const nameLength = local.readUInt16LE(26)
  const extraLength = local.readUInt16LE(28)
  const dataStart = entry.localOffset + 30 + nameLength + extraLength
  if (entry.compressedSize > maxBytes) throw new Error('包内文件过大')
  const raw = readFileRange(fd, dataStart, entry.compressedSize)
  let data
  if (entry.method === 0) {
    data = raw
  } else if (entry.method === 8) {
    // The declared size is not trusted; cap the inflater at maxBytes so the
    // limit holds before the bytes are allocated, not only after.
    try {
      data = inflateRawSync(raw, { maxOutputLength: maxBytes })
    } catch (error) {
      if (error && error.code === 'ERR_BUFFER_TOO_LARGE') {
        throw new Error('包内文件过大（解压已提前停止）')
      }
      throw error
    }
    if (data.length > maxBytes) throw new Error('包内文件过大')
  } else {
    throw new Error(`不支持的 ZIP 压缩方式：${entry.method}`)
  }
  if (typeof entry.crc32 === 'number' && crc32(data) !== entry.crc32) {
    throw new Error(`包内文件 CRC 校验失败：${entry.name}`)
  }
  return data
}

/**
 * Peek one candidate archive's manifest to tell whether it is a session package.
 *
 * Only the archive directory and the small manifest member are read, so listing
 * a folder full of unrelated zips stays cheap.
 *
 * @param {string} zipPath candidate path.
 * @returns {{ valid: boolean, reason?: string, sessionCount?: number, workspaceCount?: number, exportedAt?: string | null }} package metadata.
 */
function peekPackageMeta(zipPath) {
  let fd = null
  try {
    const stats = statSync(zipPath)
    if (stats.size > IMPORT_ZIP_BYTES_LIMIT) return { valid: false, reason: '体积超过上限' }
    fd = openSync(zipPath, 'r')
    const entries = readZipDirectoryFromFile(fd, stats.size)
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')
    if (!manifestEntry) return { valid: false, reason: '缺少 manifest.json' }
    if (manifestEntry.uncompressedSize > 4 * 1024 * 1024) return { valid: false, reason: 'manifest 过大' }
    const data = readZipMemberFromFile(fd, manifestEntry)
    let manifest = null
    try {
      manifest = JSON.parse(data.toString('utf8'))
    } catch {
      manifest = null
    }
    if (!manifest || manifest.format !== 'dsh-sessions-library-export') {
      return { valid: false, reason: '不是本插件的会话包' }
    }
    const version = Number(manifest.version)
    if (!Number.isFinite(version) || version < 1 || version > 1) {
      return { valid: false, reason: `不支持的包版本：${manifest.version}` }
    }
    return {
      valid: true,
      sessionCount: Array.isArray(manifest.sessions) ? manifest.sessions.length : 0,
      workspaceCount: Array.isArray(manifest.workspaces) ? manifest.workspaces.length : 0,
      exportedAt: typeof manifest.exportedAt === 'string' ? manifest.exportedAt : null,
    }
  } catch (error) {
    return { valid: false, reason: describeError(error) }
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // The descriptor closes with the process either way.
      }
    }
  }
}

/**
 * List session packages available in one folder, newest first.
 *
 * Candidates are validated by peeking their manifest, so unrelated archives do
 * not masquerade as importable packages.
 *
 * @param {any} rawDir folder to scan; empty means the default export folder.
 * @returns {{ dir: string, files: Array<object>, ignored: Array<object> }} folder, packages and rejected archives.
 */
function listImportCandidates(rawDir) {
  const dir = typeof rawDir === 'string' && rawDir.trim() !== '' ? resolve(rawDir.trim()) : EXPORT_DIR
  let children = []
  try {
    children = readdirSync(dir, { withFileTypes: true })
  } catch {
    return { dir, files: [], ignored: [] }
  }
  const files = []
  const ignored = []
  for (const child of children) {
    if (!child.isFile() || !child.name.toLowerCase().endsWith('.zip')) continue
    const full = join(dir, child.name)
    let size = 0
    let modifiedAt = 0
    try {
      const stats = statSync(full)
      size = stats.size
      modifiedAt = stats.mtimeMs
    } catch {
      // A vanished file simply disappears from the list.
    }
    const meta = peekPackageMeta(full)
    if (!meta.valid) {
      ignored.push({ name: child.name, reason: meta.reason || '无法识别' })
      continue
    }
    files.push({
      path: full,
      name: child.name,
      size,
      modifiedAt,
      sessionCount: meta.sessionCount || 0,
      workspaceCount: meta.workspaceCount || 0,
      exportedAt: meta.exportedAt || null,
    })
  }
  files.sort((left, right) => right.modifiedAt - left.modifiedAt)
  return {
    dir,
    files: files.slice(0, 200),
    ignored: ignored.slice(0, 50),
  }
}

/**
 * Inspect one package without writing anything.
 *
 * @param {object} ctx Cordis context.
 * @param {any} rawPath package path.
 * @returns {Promise<object>} preflight report for the Client.
 */
async function inspectImport(ctx, rawPath) {
  const pkg = loadImportPackage(rawPath)
  const { manifest, entries } = pkg
  const { bySession, attachments, byWorkspace, unknown } = indexPackageEntries(entries)

  const registry = ctx.get('workspaceRegistry')
  const localWorkspaces = listWorkspacesSafe(registry).map((workspace) => ({
    workspaceId: String(workspace.id),
    path: workspace.path,
    title: workspace.title,
  }))
  // DSH 0.4 allows several workspaces to share one main directory. Match the
  // registry order (resolveByPath returns the first one), not the last entry.
  const localByPath = new Map()
  for (const workspace of localWorkspaces) {
    if (workspace.path === '') continue
    const key = workspace.path.toLowerCase()
    if (!localByPath.has(key)) localByPath.set(key, workspace.workspaceId)
  }
  const pending = readPendingTrash()
  // Archived sessions hide from both the Native sidebar and the library's
  // default view, so a local duplicate in that state is adoptable instead of a
  // blocking conflict.
  const baseline = await readWorkspaceBaseline(ctx, 'import-inspect')
  const archivedLocal = new Set(baseline.baseline.archivedSessionIds)
  const packageIds = new Set(manifest.sessions.map((session) => session.id))
  const sessions = []
  let conflicts = 0
  let adoptable = 0
  for (const session of manifest.sessions) {
    const files = bySession.get(session.id) ?? []
    const pendingHere = pending[session.id] !== undefined
    const localDir = findSessionDir(session.id)
    let conflict = null
    if (files.length === 0) conflict = 'missing'
    else if (pendingHere) conflict = 'pending'
    else if (localDir !== undefined) conflict = archivedLocal.has(session.id) ? 'archived' : 'exists'
    if (conflict !== null && conflict !== 'archived') conflicts += 1
    if (conflict === 'archived') adoptable += 1
    const parentSession = typeof session.parentSession === 'string' ? session.parentSession : null
    const missingParent = parentSession !== null && parentSession !== ''
      && !packageIds.has(parentSession)
      && findSessionDir(parentSession) === undefined
    sessions.push({
      id: session.id,
      title: typeof session.title === 'string' ? session.title : null,
      role: typeof session.role === 'string' ? session.role : 'root',
      parentSession,
      cwd: typeof session.cwd === 'string' ? session.cwd : null,
      archived: session.archived === true,
      pinned: session.pinned === true,
      workspaceIds: Array.isArray(session.workspaceIds) ? session.workspaceIds.map(String) : [],
      fileCount: files.length,
      bytes: files.reduce((sum, file) => sum + file.data.length, 0),
      conflict,
      missingParent,
    })
  }
  const workspaces = manifest.workspaces.map((workspace) => {
    const workspaceId = String(workspace.workspaceId ?? '')
    const path = typeof workspace.path === 'string' ? workspace.path : ''
    const title = typeof workspace.title === 'string' ? workspace.title : ''
    const suggested = path !== '' ? localByPath.get(path.toLowerCase()) : undefined
    // The Client warns per row when a workspace carries files but has no target:
    // those files are never written, so the count has to travel with the row.
    const members = byWorkspace.get(workspaceId) ?? []
    return {
      workspaceId,
      path,
      title,
      sessionCount: sessions.filter((session) => session.workspaceIds.includes(workspaceId)).length,
      workspaceFileCount: members.length,
      workspaceFileBytes: members.reduce(
        (sum, member) => sum + (member && member.data ? member.data.length : 0),
        0,
      ),
      suggestedTargetId: suggested ?? null,
    }
  })
  const unknownWorkspaceIds = [...new Set(sessions.flatMap((session) => session.workspaceIds))]
    .filter((workspaceId) => !workspaces.some((workspace) => workspace.workspaceId === workspaceId))
  const warnings = []
  const missingParentCount = sessions.filter((session) => session.missingParent).length
  if (missingParentCount > 0) warnings.push(`${missingParentCount} 个会话的父会话不在包内，导入后可能无法继续对话`)
  if (unknown.length > 0) warnings.push(`包内有 ${unknown.length} 个无法识别的文件，将被忽略`)
  if (unknownWorkspaceIds.length > 0) warnings.push(`${unknownWorkspaceIds.length} 个源工作区没有元数据，相关会话将放入未分组`)
  if (sessions.length > IMPORT_SESSION_WARN) {
    warnings.push(`包内有 ${sessions.length} 个会话，导入会逐个写入并挂载，预计需要数分钟；若只需其中一部分，建议拆分导出`)
  }
  if (adoptable > 0) {
    warnings.push(`${adoptable} 个会话在本地已存在且处于归档状态：导入会取消归档，并尽量归入所选目标工作区`)
  }

  // What the packaged history needs versus what the package and this store can
  // supply. A package without attachment objects still imports, but its images
  // are unusable, so the number is reported before anything is written.
  const attachmentAnalysis = analyzePackageAttachments(bySession, attachments)
  if (attachmentAnalysis.missing > 0) {
    warnings.push(
      `${attachmentAnalysis.missing} 个附件在本机与包内都缺失：导入时这些引用会降级为文字占位`
        + `（约 ${(attachmentAnalysis.missingBytes / 1048576).toFixed(2)} MB）`,
    )
  }

  return {
    path: pkg.zipPath,
    fileName: pkg.fileName,
    exportedAt: typeof manifest.exportedAt === 'string' ? manifest.exportedAt : null,
    sourceDshHome: manifest.source && typeof manifest.source.dshHome === 'string'
      ? manifest.source.dshHome
      : null,
    sessions,
    workspaces,
    localWorkspaces,
    unknownEntries: unknown.slice(0, 20),
    warnings,
    attachments: {
      needed: attachmentAnalysis.needed,
      packaged: attachmentAnalysis.packaged,
      local: attachmentAnalysis.local,
      missing: attachmentAnalysis.missing,
      missingBytes: attachmentAnalysis.missingBytes,
      missingRefs: attachmentAnalysis.missingRefs.slice(0, 50).map((ref) => ({
        attachmentId: `sha256:${ref.hash}`,
        name: ref.name,
        mediaType: ref.mediaType,
        bytes: ref.bytes,
      })),
    },
    counts: {
      sessions: sessions.length,
      conflicts,
      adoptable,
      importable: sessions.length - conflicts,
      workspaces: workspaces.length,
      attachments: attachments.length,
      attachmentBytes: attachments.reduce((sum, entry) => sum + entry.data.length, 0),
      workspaceFiles: [...byWorkspace.values()].reduce((sum, members) => sum + members.length, 0),
      workspaceFileBytes: [...byWorkspace.values()]
        .reduce((sum, members) => sum + members.reduce((inner, member) => inner + member.data.length, 0), 0),
    },
  }
}

/**
 * Adopt the local copy of a package session instead of importing a duplicate.
 *
 * A session that already exists locally is normally skipped. When that copy is
 * archived, importing would leave it invisible in both the Native sidebar and
 * the library's default view, so adoption un-archives it and, when the user
 * mapped its source workspace to a local one, re-homes it into that workspace
 * directory (header cwd rewrite only; the event frames stay byte-identical).
 *
 * @param {object} options adoption inputs.
 * @param {object} options.ctx Cordis context (used for the visibility wait).
 * @param {string} options.id session id.
 * @param {string | null} options.title session title.
 * @param {string} options.role session role.
 * @param {string} options.localDir existing session directory.
 * @param {string[]} options.targetWorkspaceIds mapped local workspace ids.
 * @param {string | null} options.targetCwd mapped workspace directory; null keeps the copy in place.
 * @param {object | undefined} options.registry workspace registry service.
 * @returns {Promise<object>} per-session result.
 */
async function adoptLocalSession(options) {
  const { ctx, id, title, role, localDir, targetWorkspaceIds, targetCwd, registry, attachDeadline } = options
  const localCwd = readSessionHeaderCwd(localDir)
  const warnings = []
  const targetSelection = selectAttachTargets(registry, targetWorkspaceIds)
  warnings.push(...targetSelectionWarnings(targetSelection))
  let moved = false
  let rewritten = false
  const attached = []

  // Un-archive first: adoption exists to make the session visible again, and
  // nothing below may leave it hidden when it fails.
  if (!registry || typeof registry.unarchiveSession !== 'function') {
    return { id, title, role, status: 'failed', reason: '工作区服务不可用，无法取消归档' }
  }
  try {
    await registry.unarchiveSession(id)
  } catch (error) {
    return { id, title, role, status: 'failed', reason: `取消归档失败：${describeError(error)}` }
  }

  const targetPath = typeof targetCwd === 'string' && targetCwd !== '' ? targetCwd : null
  // Moving the directory without rewriting the header would leave the store
  // unable to find the session again, so an unreadable header stays in place.
  if (targetPath !== null && localCwd === null) {
    warnings.push('无法读取会话日志头，未迁移目录')
  } else if (targetPath !== null) {
    const projectDir = join(SESSIONS_ROOT, projectKey(targetPath))
    const targetDir = join(projectDir, id)
    const inPlace = resolve(targetDir).toLowerCase() === resolve(localDir).toLowerCase()
    let activeDir = localDir
    if (!inPlace) {
      try {
        if (existsSync(targetDir)) throw new Error('目标工作区目录已存在同 id 会话')
        mkdirSync(projectDir, { recursive: true })
        // A live Agent keeps its log open, so Windows refuses the move and the
        // session simply stays in its current directory.
        renameSync(localDir, targetDir)
        activeDir = targetDir
        moved = true
      } catch (error) {
        warnings.push(`目录未迁移：${describeError(error)}`)
      }
    }
    // The store derives the project directory from the header cwd, so the two
    // may only disagree when the move succeeded or was unnecessary.
    if (moved || inPlace) {
      // Every stored log is rewritten: a session waiting for a format migration
      // is still read from its previous log, so rewriting only the newest one
      // would leave the old cwd in charge for those sessions.
      const rewriteOutcome = rewriteSessionCwdEverywhere(activeDir, targetPath)
      rewritten = rewriteOutcome.changed
      for (const error of rewriteOutcome.errors) warnings.push(`工作目录未改写：${error}`)
      if (registry && typeof registry.get === 'function') {
        // Moving the log means the previous membership no longer describes it.
        try {
          await detachFromWorkspaces(registry, id)
        } catch {
          // Accounting cleanup is best effort.
        }
        // The copy was just moved and rewritten, so the store listing lags the
        // same way it does after an import: wait before recording membership.
        await waitForSessionVisibility(ctx, id, 3000, attachDeadline ?? Infinity)
        for (const workspaceId of targetSelection.targets) {
          const outcome = await attachWorkspaceSession(ctx, registry, workspaceId, id, attachDeadline ?? Infinity)
          if (outcome.ok) attached.push(workspaceId)
          // Membership is best effort here, but never silent: the result
          // warning reaches the import dialog.
          else warnings.push(`未能归入工作区 ${workspaceId}：${outcome.error}`)
        }
      }
    }
  }

  titleCache.delete(id)
  appendOperation({ action: 'adopt', sessionId: id, title, role })
  trace('import', 'adopted', `id=${id} moved=${moved} rewritten=${rewritten} attached=${attached.length}`)
  return {
    id,
    title,
    role,
    status: 'adopted',
    workspaceIds: attached,
    moved,
    rewritten,
    cwd: targetPath !== null ? targetPath : localCwd,
    warning: warnings.length > 0 ? warnings.join('；') : null,
  }
}

/**
 * Write one inspected package into the session store.
 *
 * Existing session ids are skipped (never overwritten), and workspace
 * membership follows the mapping the user chose per source workspace.
 *
 * @param {object} ctx Cordis context.
 * @param {any} rawPath package path.
 * @param {any} rawMapping source workspace id to local workspace id (or null).
 * @param {{ workspaceConflict?: string }} [options] workspace-file conflict policy.
 * @returns {Promise<object>} per-session results and counters.
 */
async function importPackage(ctx, rawPath, rawMapping, options = {}) {
  const pkg = loadImportPackage(rawPath)
  const { manifest, entries } = pkg
  const { bySession, attachments, byWorkspace } = indexPackageEntries(entries)
  // Attachment objects are written before any session, because availability has
  // to be re-read from disk: a restore that failed halfway would otherwise be
  // reported as "provided" and leave an imported history that cannot run a turn.
  // Whatever is still unresolvable afterwards is degraded per event, and the
  // rest of the history stays byte-identical.
  const degradeMissing = options.degradeMissingAttachments !== false
  const attachmentRefs = collectPackageAttachmentRefs(bySession)
  const restoredAttachments = restorePackageAttachments(attachments, attachmentRefs)
  // A write that failed must count as missing even when an old file of the same
  // name is still present: isAttachmentReadable verifies content now, but a
  // partial failure (for example only the alias could not be rebuilt) already
  // names the digest here, so the reference is degraded instead of silently
  // pointing at unusable bytes.
  const failedAttachmentHashes = new Set(
    Array.isArray(restoredAttachments.failedHashes) ? restoredAttachments.failedHashes : [],
  )
  const missingAttachmentHashes = new Set()
  for (const ref of attachmentRefs.values()) {
    if (failedAttachmentHashes.has(ref.hash) || !isAttachmentReadable(ref)) missingAttachmentHashes.add(ref.hash)
  }
  const importWarnings = []
  if (restoredAttachments.failed > 0) {
    importWarnings.push(
      `${restoredAttachments.failed} 个附件对象写回失败：对应引用按缺失处理`
        + `${degradeMissing ? '，已降级为文字占位' : '，会话可能仍无法继续对话'}`,
    )
  }
  let degradedRefs = 0
  let degradedFiles = 0
  const mapping = rawMapping && typeof rawMapping === 'object' && !Array.isArray(rawMapping)
    ? rawMapping
    : {}
  const registry = ctx.get('workspaceRegistry')
  const pending = readPendingTrash()
  const workspacePathById = new Map()
  for (const workspace of listWorkspacesSafe(registry)) {
    workspacePathById.set(String(workspace.id), workspace.path)
  }
  const results = []
  let imported = 0
  let adopted = 0
  let skipped = 0
  let failed = 0
  const baseline = await readWorkspaceBaseline(ctx, 'import-run')
  const archivedLocal = new Set(baseline.baseline.archivedSessionIds)
  // One budget for the whole run: attaching a freshly written session waits for
  // the store listing, and multiplying that wait by the batch size would outlive
  // the Client request.
  const attachDeadline = Date.now() + ATTACH_BUDGET_IMPORT_MS

  for (const session of manifest.sessions) {
    const id = session.id
    const files = bySession.get(id) ?? []
    const title = typeof session.title === 'string' ? session.title : null
    const role = typeof session.role === 'string' ? session.role : 'root'
    // A package manifest is an editable file: an id that is not one path
    // segment would be joined straight into the sessions root.
    if (!isSafeSegment(id) || id.includes('..')) {
      failed += 1
      results.push({ id, title, status: 'failed', reason: '包内的会话 id 非法' })
      continue
    }
    if (files.length === 0) {
      failed += 1
      results.push({ id, title, status: 'failed', reason: '包内缺少该会话的文件' })
      continue
    }
    const requestedWorkspaceIds = [...new Set(
      (Array.isArray(session.workspaceIds) ? session.workspaceIds : [])
        .map((sourceId) => mapping[String(sourceId)])
        .filter((targetId) => typeof targetId === 'string' && targetId !== ''),
    )]
    const targetSelection = selectAttachTargets(registry, requestedWorkspaceIds)
    const targetWorkspaceIds = targetSelection.targets
    // A mapped workspace also decides where the log lives and which cwd the
    // header records. DSH 0.4 no longer requires cwd equality for membership,
    // but the mapped directory is still where the conversation should start
    // and where restored workspace files were written.
    let targetCwd = typeof session.cwd === 'string' && session.cwd !== '' ? session.cwd : null
    let mappedCwd = null
    let rewrite = false
    if (targetWorkspaceIds.length > 0) {
      const targetPath = workspacePathById.get(targetWorkspaceIds[0])
      if (typeof targetPath === 'string' && targetPath !== '') {
        rewrite = targetCwd !== targetPath
        targetCwd = targetPath
        mappedCwd = targetPath
      }
    }
    if (pending[id] !== undefined) {
      skipped += 1
      results.push({ id, title, status: 'skipped', reason: '该会话正在待重启整理队列中' })
      continue
    }
    const localDir = findSessionDir(id)
    if (localDir !== undefined) {
      // A visible duplicate still blocks the import; an archived one is adopted
      // so the package ends up usable instead of silently staying hidden.
      if (!archivedLocal.has(id)) {
        skipped += 1
        results.push({ id, title, status: 'skipped', reason: '本地已存在同 id 会话' })
        continue
      }
      try {
        const outcome = await adoptLocalSession({
          ctx,
          id,
          title,
          role,
          localDir,
          // Pass the raw mapped ids: adoptLocalSession selects the target itself and
          // reports every ignored/unavailable id in the row warning.
          targetWorkspaceIds: requestedWorkspaceIds,
          // Only a mapped workspace re-homes the local copy: the package's own
          // recorded cwd belongs to the source machine and may not exist here.
          targetCwd: mappedCwd,
          registry,
          attachDeadline,
        })
        if (outcome.status === 'adopted') adopted += 1
        else failed += 1
        results.push(outcome)
      } catch (error) {
        failed += 1
        results.push({ id, title, status: 'failed', reason: describeError(error) })
      }
      continue
    }
    // The storage backend derives the project directory from the header cwd, so
    // the package's recorded directory name is only a fallback for sessions that
    // carry no cwd at all.
    const projectDirName = targetCwd !== null
      ? projectKey(targetCwd)
      : safeProjectDirName(session.projectDirName)
    const projectDir = join(SESSIONS_ROOT, projectDirName)
    const sessionDir = join(projectDir, id)
    let createdSessionDir = false
    try {
      if (existsSync(sessionDir)) {
        skipped += 1
        results.push({ id, title, status: 'skipped', reason: '目标目录已存在' })
        continue
      }
      mkdirSync(sessionDir, { recursive: true })
      createdSessionDir = true
      const rootResolved = resolve(sessionDir)
      for (const file of files) {
        const target = resolve(join(sessionDir, ...file.segments))
        if (!target.startsWith(rootResolved + sep)) throw new Error('包内文件路径越界')
        mkdirSync(dirname(target), { recursive: true })
        let data = file.data
        if (degradeMissing && missingAttachmentHashes.size > 0) {
          const leaf = file.segments[file.segments.length - 1] ?? ''
          if (leaf.endsWith('.jsonl.zstd')) {
            const outcome = rewriteLogDroppingAttachments(data, missingAttachmentHashes)
            if (outcome.changed) {
              data = outcome.data
              degradedRefs += outcome.dropped
              degradedFiles += 1
            }
          }
        }
        writeFileSync(target, data)
      }
      if (rewrite) {
        const rewriteOutcome = rewriteSessionCwdEverywhere(sessionDir, targetCwd)
        // Only the newest log decides whether the session can be grouped; an
        // older log that cannot be parsed is recorded, not fatal.
        if (rewriteOutcome.currentFailed) {
          throw new Error(`会话日志改写失败：${rewriteOutcome.errors.join('；') || '找不到会话日志'}`)
        }
        if (rewriteOutcome.errors.length > 0) {
          trace('import', 'rewrite-partial', `id=${id} ${rewriteOutcome.errors.join(' | ')}`)
        }
      }

      const attachOutcome = await attachFreshSession(ctx, registry, id, targetWorkspaceIds, attachDeadline)
      const attached = attachOutcome.attached
      // An imported session must never stay archived: an archived session is
      // hidden from the Native sidebar and from the library's default view, so
      // the user would see a successful import with nothing to show for it.
      if (session.pinned === true) {
        try {
          if (registry && typeof registry.pinSession === 'function') await registry.pinSession(id)
        } catch {
          // Pin state is cosmetic.
        }
      }
      titleCache.delete(id)
      appendOperation({ action: 'import', sessionId: id, title, role })
      imported += 1
      const warningParts = [...targetSelectionWarnings(targetSelection)]
      if (attachOutcome.errors.length > 0) {
        warningParts.push(`未能归入目标工作区：${attachOutcome.errors.join('；')}`)
      }
      results.push({
        id,
        title,
        status: 'imported',
        workspaceIds: attached,
        archived: false,
        unarchivedFromPackage: session.archived === true,
        rewritten: rewrite,
        cwd: targetCwd,
        // Surfaced to the Client so a membership failure is never silent.
        warning: warningParts.length > 0 ? warningParts.join('；') : undefined,
      })
    } catch (error) {
      failed += 1
      // A half-written session must not stay behind as a broken import.
      if (createdSessionDir) {
        try {
          rmSync(sessionDir, { recursive: true, force: true })
        } catch {
          // Leaving it is still better than masking the original failure.
        }
      }
      results.push({ id, title, status: 'failed', reason: describeError(error) })
    }
  }

  // Attachment objects were already written above, before the first session, so
  // the availability set used for degradation reflects the real store.

  // Workspace files go into the mapped local workspace directory. The conflict
  // policy comes from the import dialog; `newer` compares against the packaged
  // modification times recorded in the manifest.
  const packagedMtimes = new Map()
  for (const workspace of Array.isArray(manifest.workspaceFiles) ? manifest.workspaceFiles : []) {
    const workspaceId = typeof workspace.workspaceId === 'string' ? workspace.workspaceId : ''
    if (workspaceId === '') continue
    const byPath = new Map()
    for (const file of Array.isArray(workspace.files) ? workspace.files : []) {
      if (!file || typeof file.name !== 'string') continue
      if (typeof file.mtime !== 'number' || file.mtime <= 0) continue
      byPath.set(file.name, file.mtime)
    }
    packagedMtimes.set(workspaceId, byPath)
  }
  const conflictMode = options.workspaceConflict === 'overwrite' || options.workspaceConflict === 'newer'
    ? options.workspaceConflict
    : 'skip'
  const restoredWorkspaceFiles = restoreWorkspaceFiles(byWorkspace, mapping, registry, {
    mode: conflictMode,
    mtimes: packagedMtimes,
  })
  trace(
    'import',
    'end',
    `imported=${imported} adopted=${adopted} skipped=${skipped} failed=${failed} `
      + `attachments=${restoredAttachments.restored} missing=${missingAttachmentHashes.size} `
      + `degraded=${degradedRefs}/${degradedFiles} `
      + `workspaceFiles=${restoredWorkspaceFiles.restored} `
      + `overwritten=${restoredWorkspaceFiles.overwritten} conflictMode=${conflictMode}`,
  )
  return {
    results,
    imported,
    adopted,
    skipped,
    failed,
    // `restored/skipped/failed` describe the object write; `needed/missing` and
    // `degraded` describe the history that was fixed up around those objects.
    attachments: {
      ...restoredAttachments,
      needed: attachmentRefs.size,
      missing: missingAttachmentHashes.size,
      degraded: degradedRefs,
      degradedFiles,
    },
    warnings: importWarnings,
    workspaceFiles: restoredWorkspaceFiles,
    fileName: pkg.fileName,
  }
}


// Attachment objects can be large, so every full check streams the bytes in
// bounded chunks instead of loading the file into memory.
const ATTACHMENT_HASH_CHUNK = 1024 * 1024
// One orphan preflight verifies at most this many candidates / bytes; the rest
// stay deferred so a large library does not turn one click into a minute.
const ORPHAN_VERIFY_LIMIT = 200
const ORPHAN_VERIFY_BYTES_LIMIT = 512 * 1024 * 1024

/**
 * Compare one on-disk file with the bytes a package carries.
 *
 * @param {string} filePath existing file.
 * @param {Buffer} data expected bytes.
 * @returns {boolean} whether the file already holds exactly these bytes.
 */
function sameFileContent(filePath, data) {
  try {
    return readFileSync(filePath).equals(data)
  } catch {
    return false
  }
}

/**
 * Restore the attachment objects one package carries into the local store.
 *
 * @param {Array<{ segments: string[], data: Buffer }>} entries attachment members.
 * @returns {{ restored: number, skipped: number, failed: number, bytes: number, failedHashes: string[] }} counters; failedHashes are digests whose bytes could not be made readable.
 */
function restorePackageAttachments(entries, refs = null) {
  const counters = { restored: 0, skipped: 0, failed: 0, bytes: 0, failedHashes: [] }
  const failedHashes = new Set()
  const noteFailure = (hash) => {
    counters.failed += 1
    if (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) failedHashes.add(hash)
  }
  if (Array.isArray(entries) && entries.length > 0) {
    for (const entry of entries) {
      // A package is untrusted input: the object name is its SHA-256, so the
      // bytes are verified before they may enter the content-addressed store.
      // Every object is hashed in full here; the delete path streams large files in chunks.
      const expected = expectedAttachmentDigest(entry.segments)
      const target = resolve(join(ATTACHMENTS_ROOT, ...entry.segments))
      if (!isInsideRoot(pathKey(target), pathKey(ATTACHMENTS_ROOT))) {
        noteFailure(expected)
        continue
      }
      if (expected === null) {
        // A member this importer cannot name a digest for cannot be verified,
        // so it is refused instead of written as-is.
        noteFailure(null)
        trace('import', 'attach-layout-unknown', `path=${entry.segments.join('/').slice(0, 80)}`)
        continue
      }
      const actual = createHash('sha256').update(entry.data).digest('hex')
      if (actual !== expected) {
        noteFailure(expected)
        trace('import', 'attach-digest-mismatch', `path=${entry.segments.join('/').slice(0, 80)} expected=${expected.slice(0, 12)} actual=${actual.slice(0, 12)}`)
        continue
      }
      try {
        if (existsSync(target) && sameFileContent(target, entry.data)) {
          counters.skipped += 1
          continue
        }
        if (existsSync(target)) {
          // The name matches but the local bytes differ (a damaged or stale
          // object). Clear the read-only bit DSH puts on store files so the
          // verified bytes can replace them; otherwise Windows refuses the
          // write and the corrupt object stays "readable" by existence.
          clearReadOnly(target)
        }
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, entry.data)
        counters.restored += 1
        counters.bytes += entry.data.length
      } catch (error) {
        noteFailure(expected)
        trace('import', 'attach-write-fail', `hash=${expected.slice(0, 12)} ${describeError(error)}`)
      }
    }
  }
  // A package may carry only the canonical `file-objects` object, while the read
  // path resolves the name-carrying `files/<shard>/<digest>/<name>` alias. Build
  // that alias from the reference metadata so such a package stays readable.
  if (refs instanceof Map) {
    for (const ref of refs.values()) {
      if (isAttachmentReadable(ref)) continue
      const shard = ref.hash.slice(0, 2)
      const objectPath = join(ATTACHMENT_FILE_DIR, shard, ref.hash)
      if (!existsSync(objectPath)) continue
      // The name comes from the imported log, so it is untrusted input: only a
      // single safe segment may become a path component, otherwise `..\..\evil`
      // would make this copy land outside the attachment store.
      const recorded = typeof ref.name === 'string' && ref.name !== '' ? ref.name : null
      // The canonical object may predate this import; never alias bytes that
      // no longer match the digest the name promises.
      try {
        if (hashFileSha256(objectPath) !== ref.hash) {
          noteFailure(ref.hash)
          trace('import', 'attach-object-corrupt', `hash=${ref.hash.slice(0, 12)}`)
          continue
        }
      } catch {
        noteFailure(ref.hash)
        continue
      }
      const name = recorded === null ? 'file' : safeAttachmentName(recorded)
      if (name === null) {
        noteFailure(ref.hash)
        trace('import', 'attach-alias-rejected', `hash=${ref.hash.slice(0, 12)} name=${recorded.slice(0, 40)}`)
        continue
      }
      const aliasPath = join(ATTACHMENT_ALIAS_DIR, shard, ref.hash, name)
      if (!isInsideRoot(pathKey(resolve(aliasPath)), pathKey(ATTACHMENT_ALIAS_DIR))) {
        noteFailure(ref.hash)
        trace('import', 'attach-alias-rejected', `hash=${ref.hash.slice(0, 12)} outside-root`)
        continue
      }
      try {
        mkdirSync(dirname(aliasPath), { recursive: true })
        const size = statSync(objectPath).size
        if (existsSync(aliasPath)) {
          // A damaged alias under the right name must be replaced by a fresh
          // copy of the canonical object; clear the read-only bit first.
          clearReadOnly(aliasPath)
        }
        copyFileSync(objectPath, aliasPath)
        counters.restored += 1
        counters.bytes += size
      } catch (error) {
        noteFailure(ref.hash)
        trace('import', 'attach-alias-write-fail', `hash=${ref.hash.slice(0, 12)} ${describeError(error)}`)
      }
    }
  }
  counters.failedHashes = [...failedHashes]
  return counters
}

/**
 * Read the digest a package member path promises, when it has one.
 *
 * @param {string[]} segments member path below `attachments/`.
 * @returns {string | null} 64-hex digest, or null for an unrecognised layout.
 */
function expectedAttachmentDigest(segments) {
  if (!Array.isArray(segments)) return null
  // Package members mirror the store below `attachments/`, so the layout
  // version (v1) is part of the path but not of the digest position.
  const parts = segments[0] === 'v1' ? segments.slice(1) : segments
  if (parts.length < 3) return null
  if (parts[0] !== 'objects' && parts[0] !== 'file-objects' && parts[0] !== 'files') return null
  const digest = parts[2]
  return /^[a-f0-9]{64}$/.test(digest) ? digest : null
}

/**
 * Accept a log-recorded attachment name only when it is one path segment.
 *
 * `join()` normalizes `..`, so a name that separator-splits would escape the
 * alias directory; the digest still names the object, but the copy destination
 * would not. A name that cannot be a single segment is rejected rather than
 * rewritten: the read path looks the alias up by the recorded name, so a
 * different name would not make the reference readable anyway.
 *
 * @param {string} value recorded name.
 * @returns {string | null} the safe name, or null when it is not one segment.
 */
function safeAttachmentName(value) {
  if (typeof value !== 'string' || value === '' || value.length > 180) return null
  if (value === '.' || value === '..') return null
  // Separators, a drive colon, a NUL or any Windows-forbidden character would
  // escape or fail the path, and trailing dots/spaces are silently trimmed on
  // Windows, which would make the alias unresolvable.
  if (/[\\/:*?"<>|\u0000-\u001F]/.test(value)) return null
  if (value !== value.trim() || value.endsWith('.')) return null
  // A reserved device name would resolve to the device rather than to a file.
  if (WINDOWS_RESERVED_NAME.test(value)) return null
  return value
}

/**
 * Detach a session from every workspace that accounts for it.
 *
 * @param {object | undefined} registry workspace registry service.
 * @param {string} sessionId session id.
 * @returns {Promise<string[]>} workspace ids the session was detached from.
 */
async function detachFromWorkspaces(registry, sessionId) {
  const detached = []
  if (!registry || typeof registry.list !== 'function') return detached
  let workspaces = []
  try {
    workspaces = registry.list()
  } catch {
    return detached
  }
  for (const listed of workspaces) {
    let contains = false
    try {
      contains = [...listed.sessionIds].map(String).includes(sessionId)
    } catch {
      contains = false
    }
    if (!contains) continue
    const workspaceId = String(listed.id)
    // The mutators live on the service object. `registry.list()` may hand out a
    // plain projection, so resolve through `registry.get()` first and only fall
    // back to the listed entry; reading `detachSession` off the listing is what
    // made removal silently a no-op when the listing had no methods.
    const workspace = typeof registry.get === 'function'
      ? (registry.get(workspaceId) || listed)
      : listed
    if (!workspace || typeof workspace.detachSession !== 'function') continue
    detached.push(workspaceId)
    try {
      await workspace.detachSession(sessionId)
    } catch {
      // Accounting cleanup is best effort; the header index filters the rest.
    }
  }
  return detached
}

/**
 * Read the workspace registry as a plain array, swallowing service errors.
 *
 * @param {object | undefined} registry workspace registry service.
 * @returns {Array<object>} listed workspaces with `{ id, title, path, sessionIds }`;
 *   `path` is resolved from DSH 0.4's default environment when the registry
 *   no longer exposes `Workspace.path`.
 */
function listWorkspacesSafe(registry) {
  if (!registry || typeof registry.list !== 'function') return []
  try {
    const listed = registry.list()
    if (!Array.isArray(listed)) return []
    return listed
      .filter((workspace) => workspace && typeof workspace === 'object')
      .map((workspace) => ({
        id: String(workspace.id),
        title: typeof workspace.title === 'string' ? workspace.title : '',
        path: workspaceMainDirectoryOf(registry, workspace),
        sessionIds: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.map(String) : [],
      }))
  } catch {
    return []
  }
}

/**
 * Validate one recorded workspace hint read back from a manifest.
 *
 * The manifest is a plain file on disk: anything a user (or an older Host)
 * wrote there is parsed, so a hint only counts when its shape is sane.
 *
 * @param {any} hint raw hint value.
 * @returns {boolean} whether the hint is usable.
 */
function isWorkspaceHint(hint) {
  return Boolean(hint && typeof hint === 'object'
    && typeof hint.workspaceId === 'string' && hint.workspaceId !== '')
}

/**
 * Build a `workspaceId → { title, path }` map from a registry listing.
 *
 * @param {Array<object>} workspaces workspace listing (see listWorkspacesSafe).
 * @returns {Map<string, object>} id to label info.
 */
function buildWorkspaceIdInfoMap(workspaces) {
  const map = new Map()
  for (const item of Array.isArray(workspaces) ? workspaces : []) {
    if (!item || typeof item.id === 'undefined') continue
    map.set(String(item.id), {
      title: typeof item.title === 'string' ? item.title : null,
      path: typeof item.path === 'string' ? item.path : null,
    })
  }
  return map
}

/**
 * Collect the workspaces a session currently belongs to.
 *
 * Used moments before a delete detaches the session: membership read here is
 * exactly "the origin workspace", so it travels into the trash manifest and
 * survives even a later workspace removal.
 *
 * @param {Array<object>} workspaces workspace listing (see listWorkspacesSafe).
 * @param {string} sessionId session id.
 * @returns {Array<{ workspaceId: string, title: string | null, path: string | null, gone: boolean }>} hints.
 */
function currentWorkspaceHintsFromList(workspaces, sessionId) {
  const hints = []
  const wanted = String(sessionId)
  for (const listed of Array.isArray(workspaces) ? workspaces : []) {
    let contains = false
    try {
      contains = [...listed.sessionIds].map(String).includes(wanted)
    } catch {
      contains = false
    }
    if (!contains) continue
    hints.push({
      workspaceId: String(listed.id),
      title: typeof listed.title === 'string' ? listed.title : null,
      path: typeof listed.path === 'string' ? listed.path : null,
      gone: false,
    })
  }
  return hints
}

/**
 * Resolve bare workspace ids into hints against a registry listing.
 *
 * The belt-and-braces path for deferred moves: when the snapshot taken before
 * the detach is empty, the ids `detachFromWorkspaces` returned may still
 * resolve agains the live registry. A miss is not an error — the hint simply
 * carries `gone: true`.
 *
 * @param {Array<object>} workspaces workspace listing (see listWorkspacesSafe).
 * @param {string[]} workspaceIds ids to resolve.
 * @returns {Array<{ workspaceId: string, title: string | null, path: string | null, gone: boolean }>} hints.
 */
function listWorkspaceHintsFromList(workspaces, workspaceIds) {
  const hints = []
  if (!Array.isArray(workspaceIds) || workspaceIds.length === 0) return hints
  const infoById = buildWorkspaceIdInfoMap(workspaces)
  for (const workspaceId of workspaceIds) {
    const info = infoById.get(String(workspaceId)) ?? null
    hints.push({
      workspaceId: String(workspaceId),
      title: info ? info.title : null,
      path: info ? info.path : null,
      gone: info === null,
    })
  }
  return hints
}

/**
 * Collect one deletion family.
 *
 * A family is the root plus every `origin: 'subagent'` descendant (subagent and
 * Agent Teams teammate sessions). Fork children are returned separately and
 * stay in place unless `includeForks` is set, because their logs carry their
 * own copy of the inherited prefix.
 *
 * @param {string} rootId family root session id.
 * @param {Map<string, object>} byId persistence snapshots by session id.
 * @param {Map<string, string[]>} childrenByParent session id to child ids.
 * @param {boolean} includeForks whether fork children join the family.
 * @returns {{ members: Array<{ id: string, role: string }>, forks: string[] }} family members and kept forks.
 */
function collectFamily(rootId, byId, childrenByParent, includeForks) {
  const members = []
  const forks = []
  const seen = new Set([rootId])
  const queue = [{ id: rootId, role: 'root' }]
  while (queue.length > 0) {
    const current = queue.shift()
    members.push(current)
    for (const childId of childrenByParent.get(current.id) ?? []) {
      if (seen.has(childId)) continue
      seen.add(childId)
      const child = byId.get(childId)
      const isSubagent = Boolean(child && child.header.origin === 'subagent')
      if (!isSubagent && !includeForks) {
        forks.push(childId)
        continue
      }
      queue.push({ id: childId, role: isSubagent ? 'subagent' : 'fork' })
    }
  }
  return { members, forks }
}

/**
 * Build the delete preflight: one family per requested root session.
 *
 * @param {object} ctx Cordis context.
 * @param {string[]} ids requested root session ids.
 * @param {AbortSignal} signal request cancellation.
 * @param {boolean} includeForks whether fork children travel with the family.
 * @returns {Promise<Array<object>>} one family per requested root.
 */
async function buildDeletePreflight(ctx, ids, signal, includeForks) {
  const startedAt = Date.now()
  const persistence = ctx.get('sessionPersistence')
  const controller = ctx.get('sessionController')
  // Both listings are independent, so the dialog waits for the slower one
  // instead of for their sum.
  const [persistedOutcome, summaryOutcome] = await Promise.all([
    persistence && typeof persistence.list === 'function'
      ? withTimeout(Promise.resolve().then(() => persistence.list({ signal })), SUMMARIES_TIMEOUT_MS)
      : Promise.resolve({ timedOut: false, value: undefined }),
    controller && typeof controller.list === 'function'
      ? withTimeout(Promise.resolve().then(() => controller.list({}, signal)), SUMMARIES_TIMEOUT_MS)
      : Promise.resolve({ timedOut: false, value: undefined }),
  ])
  const listsMs = Date.now() - startedAt
  const snapshots = !persistedOutcome.timedOut
    && !persistedOutcome.error
    && Array.isArray(persistedOutcome.value)
    ? persistedOutcome.value
    : []
  // A failed listing leaves every requested id "unknown", which used to be
  // reported as "会话不存在" and hid the real cause from the dialog.
  const listsFailed = Boolean(persistedOutcome.timedOut || persistedOutcome.error)

  const runningById = new Map()
  if (!summaryOutcome.timedOut
    && !summaryOutcome.error
    && summaryOutcome.value
    && Array.isArray(summaryOutcome.value.items)) {
    for (const item of summaryOutcome.value.items) runningById.set(String(item.sessionId), item.running === true)
  }

  const byId = new Map(snapshots.map((snapshot) => [String(snapshot.header.id), snapshot]))
  const childrenByParent = new Map()
  for (const snapshot of snapshots) {
    const parent = snapshot.header.parentSession
    if (!parent) continue
    const childId = String(snapshot.header.id)
    const parentId = String(parent)
    if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, [])
    childrenByParent.get(parentId).push(childId)
  }

  const agents = ctx.get('agents')

  // Collect one family per requested id first, then drop the ids another
  // family actually carries as a member. Dropping by "has a requested
  // ancestor" instead used to discard an explicitly selected fork child: the
  // parent's family only keeps forks in `forks` (they are not members unless
  // `includeForks` is set), so nobody deleted it and no result row mentioned it.
  const collected = ids.map((rootId) => collectFamily(rootId, byId, childrenByParent, includeForks))
  const coveredByAncestor = new Set()
  for (const family of collected) {
    for (let index = 1; index < family.members.length; index += 1) {
      coveredByAncestor.add(family.members[index].id)
    }
  }
  const kept = []
  for (let index = 0; index < ids.length; index += 1) {
    if (coveredByAncestor.has(ids[index])) continue
    kept.push({ rootId: ids[index], family: collected[index] })
  }
  const roots = kept.map((entry) => entry.rootId)
  const memberIds = [...new Set(kept.flatMap(({ family }) => family.members.map((member) => member.id)))]
  // Titles the page snapshot already resolved cost nothing here; only unknown
  // ids fall back to one bounded batch read.
  const titles = new Map()
  const unknownTitleIds = []
  for (const id of memberIds) {
    const cached = titleCache.get(id)
    if (typeof cached === 'string') titles.set(id, cached)
    else unknownTitleIds.push(id)
  }
  const titlesStartedAt = Date.now()
  if (unknownTitleIds.length > 0) {
    const titleResult = await readTitles(ctx, unknownTitleIds, signal, 'delete-preflight')
    for (const [id, title] of titleResult.titles) {
      titles.set(id, title)
      rememberTitle(id, title)
    }
  }
  trace(
    'delete-preflight',
    'scan',
    `ids=${ids.length} roots=${roots.length} members=${memberIds.length} `
      + `lists=${listsMs}ms titles=${Date.now() - titlesStartedAt}ms `
      + `cached=${memberIds.length - unknownTitleIds.length} total=${Date.now() - startedAt}ms`,
  )

  const families = []
  // A fork that was selected explicitly is deleted as its own family, so it must
  // not also be offered as "kept with the parent".
  const keptIds = new Set(roots)
  for (const { rootId, family } of kept) {
    const blockers = []
    const members = []

    for (const entry of family.members) {
      const snapshot = byId.get(entry.id)
      const dir = findSessionDir(entry.id)
      const label = entry.role === 'root' ? '会话' : '家族成员'
      let loaded = false
      try {
        loaded = Boolean(agents && typeof agents.get === 'function' && agents.get(entry.id))
      } catch {
        loaded = false
      }
      const running = runningById.get(entry.id) === true
      if (!snapshot) {
        blockers.push({
          code: listsFailed ? 'list-failed' : 'missing',
          message: listsFailed
            ? `${label}列表读取失败，无法确认该会话`
            : `${label}不存在`,
        })
      }
      if (running) blockers.push({ code: 'running', message: `${label}正在运行` })
      // A loaded-but-idle session is only a warning: `agents.get` means the
      // session was activated in this process (the startup-selected session
      // always is), so blocking it would lock the most-used session forever.
      members.push({
        id: entry.id,
        role: entry.role,
        title: titles.get(entry.id) ?? null,
        running,
        loaded,
        sizeBytes: dir ? dirSize(dir) : 0,
        cwd: snapshot && typeof snapshot.header.cwd === 'string' ? snapshot.header.cwd : null,
      })
    }

    const forks = family.forks
      .filter((forkId) => !keptIds.has(forkId))
      .map((forkId) => {
        const dir = findSessionDir(forkId)
        return {
          id: forkId,
          title: titles.get(forkId) ?? null,
          sizeBytes: dir ? dirSize(dir) : 0,
        }
      })

    const loadedMembers = members.filter((member) => member.loaded === true)
    const warnings = loadedMembers.length > 0
      ? [{
          code: 'loaded',
          message: `有 ${loadedMembers.length} 个会话仍被应用保留（已打开），移入后可能要从重启 DSH 后才从原生侧边栏消失`,
        }]
      : []

    families.push({
      rootId,
      rootTitle: titles.get(rootId) ?? null,
      members,
      forks,
      memberCount: members.length,
      forkCount: forks.length,
      totalBytes: members.reduce((sum, member) => sum + member.sizeBytes, 0),
      canTrash: blockers.length === 0 && members.length > 0,
      blockers,
      warnings,
    })
  }

  return families
}

/**
 * Read the recycle bin index.
 *
 * @returns {Array<object>} trash entries, newest first.
 */
// Entry directories are immutable once moved into the bin, so their size only
// needs to be walked once. The bin re-lists every 15 s while visible and used to
// re-walk every entry (and every session log inside it) on each pass.
const trashSizeCache = new Map()

/**
 * Size of one bin entry, walked at most once per entry directory.
 *
 * @param {string} name entry directory name.
 * @param {string} entryDir absolute directory.
 * @returns {number} total bytes.
 */
function cachedTrashSize(name, entryDir) {
  const cached = trashSizeCache.get(name)
  if (cached !== undefined) return cached
  const size = dirSize(entryDir)
  trashSizeCache.set(name, size)
  return size
}

function readTrashEntries(health = null) {
  // A missing trash root only means no entry was ever physically moved; queued
  // deferred deletions still belong in the list. Any other failure (permission,
  // not-a-directory, I/O) means the bin's references cannot be known, so the
  // owner index must be marked incomplete.
  let names = []
  try {
    names = readdirSync(TRASH_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch (error) {
    names = []
    if (!(error && error.code === 'ENOENT')) {
      trace('trash', 'root-unreadable', describeError(error))
      if (health !== null && typeof health === 'object') {
        health.incomplete = (health.incomplete ?? 0) + 1
      }
    }
  }

  const entries = []
  for (const name of names) {
    const entryDir = join(TRASH_ROOT, name)
    let manifest = null
    try {
      manifest = JSON.parse(readFileSync(join(entryDir, 'manifest.json'), 'utf8'))
    } catch {
      manifest = null
    }
    const sessionDir = join(entryDir, 'session')
    if (!manifest && !existsSync(sessionDir)) continue
    const timestamp = Number(String(name).split('-')[0])
    entries.push({
      entryName: name,
      sessionId: manifest && typeof manifest.id === 'string' ? manifest.id : name.replace(/^\d+-/, ''),
      title: manifest && typeof manifest.title === 'string' ? manifest.title : null,
      role: manifest && typeof manifest.role === 'string' ? manifest.role : 'root',
      familyRoot: manifest && typeof manifest.familyRoot === 'string'
        ? manifest.familyRoot
        : (manifest && typeof manifest.id === 'string' ? manifest.id : name.replace(/^\d+-/, '')),
      memberCount: manifest && Array.isArray(manifest.memberIds) ? manifest.memberIds.length : 1,
      cwd: manifest && typeof manifest.cwd === 'string' ? manifest.cwd : null,
      // Recorded origin workspaces (name, path and the id), or null when the
      // entry was written before hints existed; the trash-list route decorates
      // null entries from live registry data as a best effort.
      workspaces: manifest && Array.isArray(manifest.workspaces)
        ? manifest.workspaces.filter(isWorkspaceHint)
        : null,
      // Bare ids from older manifests: they may still resolve against the live
      // registry, which keeps pre-0.3.2 entries readable too.
      workspaceIds: manifest && Array.isArray(manifest.workspaceIds)
        ? manifest.workspaceIds.map(String).filter((value) => value !== '')
        : null,
      deletedAt: manifest && typeof manifest.deletedAt === 'number' ? manifest.deletedAt : (Number.isFinite(timestamp) ? timestamp : 0),
      sizeBytes: cachedTrashSize(name, entryDir),
      restoreAvailable: existsSync(sessionDir),
    })
  }

  // Forget sizes of entries that no longer exist (purged or restored).
  if (trashSizeCache.size > 0) {
    const alive = new Set(names)
    for (const key of trashSizeCache.keys()) if (!alive.has(key)) trashSizeCache.delete(key)
  }
  // Deferred deletions are listed as pending entries so they appear in the
  // recycle bin immediately, before their log is moved on the next start.
  const pending = readPendingTrash()
  for (const id of Object.keys(pending)) {
    const record = pending[id] && typeof pending[id] === 'object' ? pending[id] : {}
    const dir = findSessionDir(id)
    entries.push({
      entryName: `pending:${id}`,
      sessionId: id,
      title: typeof record.title === 'string' ? record.title : null,
      role: typeof record.role === 'string' ? record.role : 'root',
      familyRoot: typeof record.familyRoot === 'string' ? record.familyRoot : id,
      memberCount: 1,
      cwd: typeof record.cwd === 'string' ? record.cwd : null,
      // The defer record carries the hints captured at delete time; newer
      // writePendingTrash always includes the field (an empty array means
      // ungrouped), older records fall into the decorate fallbacks.
      workspaces: Array.isArray(record.workspaces)
        ? record.workspaces.filter(isWorkspaceHint)
        : null,
      workspaceIds: null,
      deletedAt: typeof record.requestedAt === 'number' ? record.requestedAt : Date.now(),
      sizeBytes: dir ? dirSize(dir) : 0,
      restoreAvailable: true,
      pending: true,
      // A queued permanent delete waits for the next start, when no Agent holds
      // the log file, so it is still a pending entry until then.
      purge: record.purge === true,
    })
  }

  entries.sort((left, right) => right.deletedAt - left.deletedAt)
  return entries
}

/**
 * Attach origin-workspace hints to one trash entry for the Client.
 *
 * Hints recorded at delete time survive a later workspace removal, so they win
 * whenever they exist; their labels are refreshed from the live registry when
 * the workspace is still there (it may have been renamed). Entries from an
 * older Host only carry bare ids, so those resolve against the live registry
 * now, and when even that resolves to nothing the Client shows an
 * "unrecorded" badge instead of a wrong name.
 *
 * @param {object} entry trash entry from the index.
 * @param {Array<object>} workspaces live registry listing.
 * @param {Map<string, object>} infoById id to `{ title, path }` for the same listing.
 * @returns {object} entry with `workspaces` hints and a `workspacesRecorded` flag.
 */
function decorateTrashEntry(entry, workspaces, infoById) {
  // `entry.workspaces` being an array (even empty) means a Host that records
  // hints wrote this entry: an empty array is the "ungrouped" answer, not an
  // absence of information.
  const recorded = Array.isArray(entry.workspaces)
  const enriched = { ...entry, workspacesRecorded: recorded }
  const decorateLive = (hint) => {
    const live = infoById.get(String(hint.workspaceId)) ?? null
    return {
      workspaceId: String(hint.workspaceId),
      title: live !== null ? live.title : (typeof hint.title === 'string' ? hint.title : null),
      path: live !== null ? live.path : (typeof hint.path === 'string' ? hint.path : null),
      gone: live === null,
    }
  }
  if (recorded) {
    enriched.workspaces = entry.workspaces.filter(isWorkspaceHint).map(decorateLive)
    return enriched
  }
  // Legacy entries: a pending session is still attached, so its current
  // membership answers; moved entries fall back to the bare recorded ids.
  let hints = currentWorkspaceHintsFromList(workspaces, entry.sessionId)
  if (hints.length === 0 && Array.isArray(entry.workspaceIds)) {
    hints = listWorkspaceHintsFromList(workspaces, entry.workspaceIds)
  }
  enriched.workspaces = hints
  return enriched
}

/**
 * Move whole families into the recycle bin.
 *
 * @param {object} ctx Cordis context.
 * @param {any} rawIds requested root session ids.
 * @param {AbortSignal} signal request cancellation.
 * @param {boolean} includeForks whether fork children travel with the family.
 * @param {object | null} [progress] live progress entry the Client polls.
 * @returns {Promise<{ results: Array<object>, families: Array<object> }>} per-member results and family summaries.
 */
async function trashSessions(ctx, rawIds, signal, includeForks, progress = null) {
  const ids = normalizeIds(rawIds)
  if (ids.length === 0) return { results: [], families: [] }

  const preflight = await buildDeletePreflight(ctx, ids, signal, includeForks)
  if (progress) {
    // Total work is one step per family member; skipped families count too so
    // the bar still reaches the end when everything was blocked.
    progress.total = preflight.reduce((sum, family) => sum + family.members.length, 0)
    progress.at = Date.now()
  }
  const baseline = await readWorkspaceBaseline(ctx, 'trash')
  const archived = new Set(baseline.baseline.archivedSessionIds)
  const pinned = new Set(baseline.baseline.pinnedSessionIds)
  const registry = ctx.get('workspaceRegistry')
  const pending = readPendingTrash()
  // One registry read for the whole batch: the detach loop below mutates
  // membership, and the pre-detach snapshot is exactly what the manifest
  // records as the origin workspace.
  const workspaceList = listWorkspacesSafe(registry)
  // Queue changes are applied by id on top of the latest file; a snapshot
  // write here could resurrect a record that another request restored.
  const pendingOps = new Map()
  const deferredIds = new Set()
  const results = []
  const families = []

  for (const family of preflight) {
    if (!family.canTrash) {
      for (const member of family.members) {
        results.push({
          id: member.id,
          familyRoot: family.rootId,
          status: 'skipped',
          reason: family.blockers.map((blocker) => blocker.message).join('；'),
        })
        bumpDeleteProgress(progress, member.title)
      }
      continue
    }

    const deletedAt = Date.now()
    const memberIds = family.members.map((member) => member.id)

    for (const member of family.members) {
      // A loaded session still holds its write handle: moving its log now would
      // break the Agent (ENOENT on the next turn). Archive it so the Native
      // sidebar hides it immediately, and queue the physical move for the next
      // start, when no Agent is live.
      if (member.loaded === true && member.running !== true) {
        // A repeat delete of the same session must not read back the archive the
        // first delete applied: the existing record owns the "was it archived
        // before anyone touched it" answer, and earlier queued intents (a
        // pending permanent delete) must survive the second request.
        const previous = pending[member.id] && typeof pending[member.id] === 'object'
          ? pending[member.id]
          : null
        if (registry && typeof registry.archiveSession === 'function' && !archived.has(member.id)) {
          try {
            await registry.archiveSession(member.id, {})
          } catch {
            // Background work may refuse archiving; the deferred move still applies.
          }
        }
        const wasArchived = previous !== null && typeof previous.wasArchived === 'boolean'
          ? previous.wasArchived
          : archived.has(member.id)
        pendingOps.set(member.id, {
          ...(previous ?? {}),
          // Keep the first request's timestamp so the bin entry keeps its age.
          requestedAt: previous !== null && typeof previous.requestedAt === 'number'
            ? previous.requestedAt
            : Date.now(),
          familyRoot: family.rootId,
          role: member.role,
          title: member.title,
          cwd: member.cwd ?? null,
          // Origin workspace at defer time; the flush below writes it into the
          // trash manifest, so the bin can still name it after removal.
          workspaces: currentWorkspaceHintsFromList(workspaceList, member.id),
          // Record the archive state from before the delete: restore must undo
          // only the archive this delete applied to hide the session.
          wasArchived,
          archivedByDelete: !wasArchived,
        })
        deferredIds.add(member.id)
        trace('trash', 'deferred', `id=${member.id} family=${family.rootId}`)
        appendOperation({ action: 'defer', sessionId: member.id, title: member.title, role: member.role })
        results.push({ id: member.id, familyRoot: family.rootId, role: member.role, status: 'deferred' })
        bumpDeleteProgress(progress, member.title)
        continue
      }
      try {
        const dir = findSessionDir(member.id)
        if (!dir) {
          results.push({ id: member.id, familyRoot: family.rootId, status: 'failed', reason: '找不到会话目录' })
          bumpDeleteProgress(progress, member.title)
          continue
        }
        const entryName = `${deletedAt}-${member.id}`
        const entryDir = join(TRASH_ROOT, entryName)
        mkdirSync(entryDir, { recursive: true })

        // Move first (atomic on one volume), then record and clean accounting:
        // a failure after the move still leaves a recoverable trash entry.
        renameSync(dir, join(entryDir, 'session'))

        // Capture the origin workspace *before* the detach: this is the one
        // moment the answer is still strict (membership intact), and the hint
        // must survive later workspace removal, so title and path ride along.
        const hintsWhileAttached = currentWorkspaceHintsFromList(workspaceList, member.id)
        const workspaceIds = await detachFromWorkspaces(registry, member.id)
        const workspaceHints = hintsWhileAttached.length > 0
          ? hintsWhileAttached
          : listWorkspaceHintsFromList(workspaceList, workspaceIds)
        if (archived.has(member.id) && registry && typeof registry.unarchiveSession === 'function') {
          try {
            await registry.unarchiveSession(member.id)
          } catch {
            // Removal cannot introduce an unknown id, so a failure is cosmetic.
          }
        }
        if (pinned.has(member.id) && registry && typeof registry.unpinSession === 'function') {
          try {
            await registry.unpinSession(member.id)
          } catch {
            // Same as above.
          }
        }

        writeFileSync(join(entryDir, 'manifest.json'), JSON.stringify({
          id: member.id,
          entryName,
          role: member.role,
          familyRoot: family.rootId,
          memberIds,
          title: member.title,
          cwd: member.cwd ?? null,
          projectDirName: basename(dirname(dir)),
          originalDir: dir,
          workspaceIds,
          // Self-contained origin workspace: `workspaceIds` alone cannot be
          // resolved once the workspace itself is removed from the registry,
          // so the label travels with the entry.
          workspaces: workspaceHints,
          archived: archived.has(member.id),
          pinned: pinned.has(member.id),
          sizeBytes: member.sizeBytes,
          deletedAt,
        }, null, 2))

        trace('trash', 'end', `ok id=${member.id} family=${family.rootId} role=${member.role} entry=${entryName}`)
        appendOperation({ action: 'trash', sessionId: member.id, title: member.title, role: member.role })
        results.push({ id: member.id, familyRoot: family.rootId, role: member.role, status: 'trashed', entryName })
        bumpDeleteProgress(progress, member.title)
      } catch (error) {
        trace('trash', 'end', `throw id=${member.id} ${describeError(error)}`)
        results.push({ id: member.id, familyRoot: family.rootId, status: 'failed', reason: describeError(error) })
        bumpDeleteProgress(progress, member.title)
      }
    }

    families.push({ familyRoot: family.rootId, memberCount: memberIds.length })
  }

  if (pendingOps.size > 0 && applyPendingTrashOps(pendingOps) !== true) {
    trace('trash', 'queue-write-failed', `ids=${pendingOps.size}`)
    // "deferred" promises a move on the next start; without a durable queue
    // record that promise is false, so report these as failed instead.
    for (const result of results) {
      if (deferredIds.has(result.id) && result.status === 'deferred') {
        result.status = 'failed'
        result.reason = '队列写入失败，重启后不会自动移入回收站；请重试'
      }
    }
  }

  return { results, families }
}

/**
 * Restore recycle-bin entries.
 *
 * With `options.cancelPurgeOnly`, a pending entry only loses its queued
 * permanent deletion: it stays in the recycle bin, still hidden from the Native
 * sidebar, and the next start moves it into the bin as usual.
 *
 * @param {object} ctx Cordis context.
 * @param {any} rawNames requested entry names.
 * @param {AbortSignal} signal request cancellation.
 * @param {{ cancelPurgeOnly?: boolean }} [options] cancel a queued permanent delete only.
 * @returns {Promise<Array<object>>} one result per entry.
 */
async function restoreTrashEntries(ctx, rawNames, signal, options = {}) {
  const allowed = new Set(readTrashEntries().map((entry) => entry.entryName))
  const registry = ctx.get('workspaceRegistry')
  const cancelPurgeOnly = options.cancelPurgeOnly === true
  const results = []
  // Attaching a restored session waits for the store listing; a batch shares one
  // budget so 100 restores cannot outlive the Client request.
  const attachDeadline = Date.now() + ATTACH_BUDGET_RESTORE_MS

  for (const rawName of Array.isArray(rawNames) ? rawNames : []) {
    if (typeof rawName === 'string' && rawName.startsWith('pending:')) {
      const pendingId = rawName.slice('pending:'.length)
      const currentPending = readPendingTrash()
      if (!currentPending[pendingId] || typeof currentPending[pendingId] !== 'object') {
        results.push({ entryName: rawName, status: 'failed', reason: '找不到待移入条目' })
        continue
      }
      if (cancelPurgeOnly) {
        const queued = currentPending[pendingId]
        if (queued.purge !== true) {
          results.push({ entryName: rawName, status: 'failed', reason: '该条目未排队永久删除' })
          continue
        }
        // Drop only the destructive intent: the delete itself stays queued, so
        // the session remains hidden and still moves into the bin next start.
        const { purge, purgeRequestedAt, ...kept } = queued
        if (applyPendingTrashOps(new Map([[pendingId, kept]])) !== true) {
          trace('restore', 'queue-write-failed', `cancel-purge id=${pendingId}`)
          results.push({
            entryName: rawName,
            sessionId: pendingId,
            status: 'failed',
            reason: '队列写入失败；永久删除意图仍保留，请重试取消',
          })
          continue
        }
        trace('restore', 'end', `cancel-purge id=${pendingId}`)
        appendOperation({
          action: 'cancel-purge',
          sessionId: pendingId,
          title: typeof queued.title === 'string' ? queued.title : null,
          role: typeof queued.role === 'string' ? queued.role : 'root',
        })
        results.push({ entryName: rawName, sessionId: pendingId, status: 'canceled' })
        continue
      }
      const record = currentPending[pendingId]
      // Un-archive first: once the queue record is gone the entry disappears
      // from the bin, so a failed un-archive would leave the session hidden with
      // nothing left to retry. Keeping the record makes the failure retryable.
      try {
        // A session that was archived before the delete keeps that state; only
        // the archive added by the delete itself is undone.
        if (record.wasArchived !== true && registry && typeof registry.unarchiveSession === 'function') {
          await registry.unarchiveSession(pendingId)
        }
      } catch (error) {
        trace('restore', 'unarchive-fail', `id=${pendingId} ${describeError(error)}`)
        // A kept purge intent would destroy the session the user just asked to
        // restore on the next start, so the destructive flag is dropped first.
        const { purge, purgeRequestedAt, ...keptRecord } = record
        const dropped = applyPendingTrashOps(new Map([[pendingId, keptRecord]])) === true
        const hadPurge = record.purge === true
        results.push({
          entryName: rawName,
          sessionId: pendingId,
          status: 'failed',
          reason: hadPurge
            ? (dropped
              ? `取消归档失败：${describeError(error)}；已取消永久删除标记`
              : `取消归档失败：${describeError(error)}；永久删除标记仍保留，请重试取消永久删除`)
            : `取消归档失败：${describeError(error)}`,
        })
        continue
      }
      // Delete by id against the latest file: the un-archive await above may
      // have let another window add a record, and writing this snapshot back
      // would drop it.
      if (applyPendingTrashOps(new Map([[pendingId, null]])) !== true) {
        // The archive was undone but the queue still lists the session. A kept
        // `purge: true` would destroy the restored session on the next start,
        // so the destructive intent is dropped even when the write only
        // partially succeeds.
        const { purge, purgeRequestedAt, ...keptRecord } = record
        const dropped = applyPendingTrashOps(new Map([[pendingId, keptRecord]])) === true
        trace('restore', 'queue-write-failed', `id=${pendingId} purge-intent-dropped=${dropped}`)
        const hadPurge = record.purge === true
        results.push({
          entryName: rawName,
          sessionId: pendingId,
          status: 'failed',
          // Only claim the destructive flag was dropped when the second write
          // really succeeded; otherwise the next start would still purge the
          // session the user tried to restore.
          reason: hadPurge
            ? (dropped
              ? '队列写入失败；已取消永久删除标记，请重试恢复'
              : '队列写入失败；永久删除标记仍保留，请重试取消永久删除')
            : '队列写入失败，请重试',
        })
        continue
      }
      trace('restore', 'end', `ok pending id=${pendingId}`)
      appendOperation({
        action: 'restore',
        sessionId: pendingId,
        title: typeof record.title === 'string' ? record.title : null,
        role: typeof record.role === 'string' ? record.role : 'root',
      })
      results.push({ entryName: rawName, sessionId: pendingId, status: 'restored' })
      continue
    }
    if (cancelPurgeOnly) {
      results.push({
        entryName: String(rawName),
        status: 'failed',
        reason: '仅待处理条目支持取消永久删除',
      })
      continue
    }
    if (typeof rawName !== 'string' || !allowed.has(rawName)) {
      results.push({ entryName: String(rawName), status: 'failed', reason: '回收站中找不到该条目' })
      continue
    }
    try {
      const entryDir = join(TRASH_ROOT, rawName)
      const manifest = JSON.parse(readFileSync(join(entryDir, 'manifest.json'), 'utf8'))
      const sessionDir = join(entryDir, 'session')
      if (!existsSync(sessionDir)) {
        results.push({ entryName: rawName, status: 'failed', reason: '会话数据缺失' })
        continue
      }

      const projectDirName = isSafeSegment(manifest.projectDirName)
        && !manifest.projectDirName.includes('..')
        ? manifest.projectDirName
        : '_no-cwd'
      // The manifest is a plain file on disk: never let an edited id escape the
      // sessions root.
      if (!isSafeSegment(manifest.id)) {
        results.push({ entryName: rawName, status: 'failed', reason: '回收站条目里的会话 id 非法' })
        continue
      }
      const projectDir = join(SESSIONS_ROOT, projectDirName)
      const target = join(projectDir, manifest.id)
      if (existsSync(target)) {
        results.push({ entryName: rawName, status: 'failed', reason: '目标位置已存在同 id 会话' })
        continue
      }

      mkdirSync(projectDir, { recursive: true })
      renameSync(sessionDir, target)
      rmSync(entryDir, { recursive: true, force: true })

      // The directory was just moved back, so the store listing lags exactly
      // like it does after an import. Attaching without the wait used to drop
      // membership silently and leave the restored session ungrouped.
      const restoredWorkspaces = []
      const attachErrors = []
      const requestedWorkspaceIds = Array.isArray(manifest.workspaceIds)
        ? manifest.workspaceIds.map(String).filter((id) => id !== '')
        : []
      const targetSelection = selectAttachTargets(registry, requestedWorkspaceIds)
      const targetWorkspaceIds = targetSelection.targets
      if (targetWorkspaceIds.length > 0) {
        await waitForSessionVisibility(ctx, manifest.id, 3000, attachDeadline)
        for (const workspaceId of targetWorkspaceIds) {
          const outcome = await attachWorkspaceSession(ctx, registry, workspaceId, manifest.id, attachDeadline)
          if (outcome.ok) restoredWorkspaces.push(workspaceId)
          else {
            attachErrors.push(`${workspaceId}: ${outcome.error}`)
            trace('restore', 'attach-fail', `id=${manifest.id} workspace=${workspaceId} ${outcome.error}`)
          }
        }
      }
      if (manifest.pinned && registry && typeof registry.pinSession === 'function') {
        try {
          await registry.pinSession(manifest.id)
        } catch {
          // Pin restore is cosmetic.
        }
      }
      if (manifest.archived && registry && typeof registry.archiveSession === 'function') {
        try {
          await registry.archiveSession(manifest.id)
        } catch {
          // Archive restore is cosmetic.
        }
      }

      trace('restore', 'end', `ok id=${manifest.id} entry=${rawName}`)
      appendOperation({
        action: 'restore',
        sessionId: manifest.id,
        title: typeof manifest.title === 'string' ? manifest.title : null,
        role: typeof manifest.role === 'string' ? manifest.role : 'root',
      })
      const restoreWarnings = [...targetSelectionWarnings(targetSelection)]
      if (attachErrors.length > 0) restoreWarnings.push(`未能归入工作区：${attachErrors.join('；')}`)
      results.push({
        entryName: rawName,
        sessionId: manifest.id,
        status: 'restored',
        workspaceIds: restoredWorkspaces,
        // Surfaced so the bin can tell the user a restore that landed on disk
        // but could not be re-grouped instead of claiming a clean success.
        warning: restoreWarnings.length > 0 ? restoreWarnings.join('；') : undefined,
      })
    } catch (error) {
      trace('restore', 'end', `throw entry=${rawName} ${describeError(error)}`)
      results.push({ entryName: rawName, status: 'failed', reason: describeError(error) })
    }
  }

  return results
}

/**
 * Append one durable audit record for a destructive operation.
 *
 * @param {object} record JSON-serializable record.
 */
function appendAudit(record) {
  try {
    mkdirSync(dirname(PURGE_AUDIT_FILE), { recursive: true })
    appendFileSync(PURGE_AUDIT_FILE, `${JSON.stringify(record)}\n`)
    return true
  } catch (error) {
    // Audit failures must not block the purge, but they must be visible: the
    // audit trail is the only record of what was destroyed.
    trace('audit', 'write-fail', describeError(error))
    return false
  }
}

// --- Attachment cleanup on permanent delete --------------------------------
//
// A permanently deleted session takes its attachments with it, but only those no
// other session still references: an attachment is addressed by content, so two
// sessions can share one object and deleting a shared object would break the
// survivor on its very next turn. Everything here is conservative — a failed or
// unreadable scan keeps the objects instead of deleting them.

/**
 * Collect the attachments one stored session directory references.
 *
 * @param {string} sessionDir absolute session directory.
 * @returns {Map<string, object>} references keyed by digest.
 */
function collectSessionAttachmentRefs(sessionDir, health = null) {
  const refs = new Map()
  const markIncomplete = (reason) => {
    if (health !== null && typeof health === 'object') health.incomplete = (health.incomplete ?? 0) + 1
    trace('attach', 'scan-incomplete', `${basename(sessionDir)}: ${reason}`)
  }
  try {
    readdirSync(sessionDir, { withFileTypes: true })
  } catch {
    markIncomplete('session directory unreadable')
    return refs
  }
  const logs = listSessionLogFiles(sessionDir)
  // A session that has not written a log yet references nothing, so an empty
  // directory is complete rather than degraded.
  if (logs.length === 0) return refs
  for (const logPath of logs) {
    let data = null
    try {
      data = readFileSync(logPath)
    } catch {
      markIncomplete(`unreadable ${basename(logPath)}`)
      continue
    }
    const outcome = decodeSessionLog(data)
    if (!outcome.complete || outcome.text === null) {
      markIncomplete(`undecodable ${basename(logPath)}`)
      continue
    }
    collectAttachmentRefsFromText(outcome.text, refs, (invalid) => {
      markIncomplete(`invalid-jsonl ${basename(logPath)} lines=${invalid}`)
    })
  }
  return refs
}

/**
 * Read the cached per-session attachment signatures and digest lists.
 *
 * @returns {Record<string, { signature: string, digests: string[] }>} cache, or an empty object when missing/invalid.
 */
function readAttachmentIndexCache() {
  try {
    const parsed = JSON.parse(readFileSync(ATTACHMENT_INDEX_CACHE, 'utf8'))
    // The file is a derived cache, but a different schema or a malformed entry
    // must never be read as "this session references these digests" — that
    // would hide real owners from the cleanup guard. Treat it as a miss.
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return {}
    if (!parsed.sessions || typeof parsed.sessions !== 'object' || Array.isArray(parsed.sessions)) return {}
    return parsed.sessions
  } catch {
    return {}
  }
}

function writeAttachmentIndexCache(sessions) {
  try {
    mkdirSync(dirname(ATTACHMENT_INDEX_CACHE), { recursive: true })
    const temporary = `${ATTACHMENT_INDEX_CACHE}.tmp`
    writeFileSync(temporary, JSON.stringify({ version: 1, sessions }))
    renameSync(temporary, ATTACHMENT_INDEX_CACHE)
  } catch {
    // A cache miss only costs time.
  }
}

/**
 * Signature one session log set: a name/mtime/size list that changes on append.
 *
 * @param {string} sessionDir session directory.
 * @returns {string | null} signature, empty for "no log yet", or null when the directory cannot be read or a log cannot be statted.
 */
function sessionLogSignature(sessionDir) {
  // listSessionLogFiles treats an unreadable directory like an empty one; that
  // distinction matters here: an unreadable directory must never be cached as
  // "no log yet" (a later read failure could then hit an empty cached entry and
  // skip the real scan without marking the index incomplete).
  try {
    readdirSync(sessionDir, { withFileTypes: true })
  } catch {
    return null
  }
  const logs = listSessionLogFiles(sessionDir)
  // An empty string means "no log to cache"; null is reserved for a read/stat
  // failure, which must mark the index incomplete instead.
  if (logs.length === 0) return ''
  const parts = []
  try {
    for (const logPath of logs) {
      const stats = statSync(logPath)
      // Exact millisecond fractions plus ctime: rounding to whole milliseconds
      // could let a quick rewrite keep the old signature and reuse stale refs.
      parts.push(`${basename(logPath)}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}`)
    }
  } catch {
    return null
  }
  return parts.join('|')
}

/**
 * Index which remaining session references each attachment.
 *
 * Scans the live store and the recycle bin: a trashed session can be restored,
 * so it still counts as an owner. Roughly 2 s for 120 logs / 60 MB.
 *
 * @param {Set<string>} excludedIds session ids that are being deleted.
 * @param {{ incomplete?: number, rootUnreadable?: boolean } | null} [health] completeness counters filled during the scan.
 * @returns {Map<string, Set<string>>} owner session ids per digest.
 */
function buildAttachmentOwners(excludedIds, health = null) {
  const owners = new Map()
  const markIncomplete = (reason) => {
    if (health !== null && typeof health === 'object') health.incomplete = (health.incomplete ?? 0) + 1
    trace('attach', 'index-incomplete', reason)
  }
  const remember = (hash, id) => {
    if (!owners.has(hash)) owners.set(hash, new Set())
    owners.get(hash).add(id)
  }
  let projects = []
  try {
    projects = readdirSync(SESSIONS_ROOT, { withFileTypes: true })
  } catch {
    projects = []
    // Without the session root every reference looks unreferenced, so the whole
    // cleanup has to stand down rather than delete anything.
    if (health !== null && typeof health === 'object') health.rootUnreadable = true
    trace('attach', 'index-incomplete', 'sessions root unreadable')
  }
  const previousCache = readAttachmentIndexCache()
  const nextCache = {}
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let sessions = []
    try {
      sessions = readdirSync(join(SESSIONS_ROOT, project.name), { withFileTypes: true })
    } catch {
      markIncomplete(`project unreadable: ${project.name}`)
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const id = session.name
      if (excludedIds.has(id)) continue
      const sessionDir = join(SESSIONS_ROOT, project.name, id)
      const key = `${project.name}/${id}`
      const signature = sessionLogSignature(sessionDir)
      const cached = signature !== null ? previousCache[key] : undefined
      if (cached && typeof cached.signature === 'string' && cached.signature === signature
        && Array.isArray(cached.digests)
        && cached.digests.every((hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) {
        for (const hash of cached.digests) remember(hash, id)
        nextCache[key] = cached
        continue
      }
      // A stat failure means the logs may have changed; scan them anyway and
      // mark the index incomplete so cleanup stays conservative.
      const local = { incomplete: signature === null ? 1 : 0 }
      const refs = collectSessionAttachmentRefs(sessionDir, local)
      if (health !== null && typeof health === 'object') health.incomplete = (health.incomplete ?? 0) + local.incomplete
      for (const hash of refs.keys()) remember(hash, id)
      // Only a complete scan is cacheable; a damaged log is retried next time.
      if (local.incomplete === 0) nextCache[key] = { signature, digests: [...refs.keys()] }
    }
  }
  writeAttachmentIndexCache(nextCache)
  for (const entry of readTrashEntries(health)) {
    const id = typeof entry.sessionId === 'string' && entry.sessionId !== ''
      ? entry.sessionId
      : entry.entryName
    if (excludedIds.has(id)) continue
    const sessionDir = join(TRASH_ROOT, entry.entryName, 'session')
    if (!existsSync(sessionDir)) continue
    for (const hash of collectSessionAttachmentRefs(sessionDir, health).keys()) remember(hash, id)
  }
  return owners
}

/**
 * Clear the read-only bit DSH puts on every content-addressed attachment.
 *
 * The objects are immutable by design, so the store marks them read-only.
 * Windows then refuses to unlink them, and the Host runs on Electron's Node
 * (v24.21) where fs.rmSync reports that as EPERM instead of retrying the way a
 * plain Node build does. chmod(0o666) clears the bit so the unlink can proceed;
 * the content was already verified against its digest before this runs.
 *
 * @param {string} target file or directory.
 * @returns {void}
 */
function clearReadOnly(target) {
  try {
    if (process.platform === 'win32') {
      chmodSync(target, 0o666)
      return
    }
    // On POSIX the read-only bit is the owner write bit; rewriting the mode as
    // 0o666 would strip a directory's execute bit and break the recursive rm.
    const mode = statSync(target).mode & 0o7777
    chmodSync(target, mode | 0o200)
  } catch {
    // A missing path or an unchangeable directory is the caller's problem.
  }
}

/**
 * Remove one attachment path after clearing its read-only bit.
 *
 * @param {string} target file or directory.
 * @param {boolean} [recursive] remove a directory tree.
 * @returns {{ ok: boolean, code?: string }} outcome with the OS error code.
 */
function removeAttachmentPath(target, recursive = false) {
  clearReadOnly(target)
  try {
    rmSync(target, { recursive: recursive === true, force: true })
    return { ok: true }
  } catch (first) {
    // A scanner or the Host can re-apply the attribute between the chmod and
    // the unlink; one retry covers that window without masking real failures.
    clearReadOnly(target)
    try {
      rmSync(target, { recursive: recursive === true, force: true })
      return { ok: true }
    } catch (second) {
      return { ok: false, code: (second && second.code) || (first && first.code) || 'unknown' }
    }
  }
}

/**
 * Delete one content-addressed attachment from every path that can hold it.
 *
 * The digest is verified against the bytes before a file leaves the disk, so a
 * wrong shard, a foreign file or a damaged object is kept rather than silently
 * destroyed.
 *
 * @param {string} hash attachment digest.
 * @returns {{ deleted: number, bytes: number, failed: number, deletedPaths: number, failedPaths: number, errorCodes: Record<string, number> }} deletion counters.
 */
function deleteAttachmentObject(hash) {
  const shard = hash.slice(0, 2)
  // `deleted` / `failed` count digests, so the dialog and the preflight agree;
  // `deletedPaths` / `failedPaths` keep the per-path detail for diagnostics.
  const counters = {
    deleted: 0,
    bytes: 0,
    failed: 0,
    partial: 0,
    deletedPaths: 0,
    failedPaths: 0,
    errorCodes: {},
  }
  const noteFailure = (code) => {
    counters.failedPaths += 1
    const key = typeof code === 'string' && code !== '' ? code : 'unknown'
    counters.errorCodes[key] = (counters.errorCodes[key] ?? 0) + 1
  }
  const outcome = () => {
    // A digest is fully deleted only when everything that existed is gone. A
    // removal that already unlinked one path and failed on another is counted
    // as failed AND partial: reporting it as "nothing happened" hid the fact
    // that the remaining paths (an alias, say) can still be cleaned later.
    counters.deleted = counters.deletedPaths > 0 && counters.failedPaths === 0 ? 1 : 0
    counters.failed = counters.failedPaths > 0 ? 1 : 0
    counters.partial = counters.deletedPaths > 0 && counters.failedPaths > 0 ? 1 : 0
    return counters
  }
  const verified = (filePath) => {
    try {
      return hashFileSha256(filePath) === hash
    } catch {
      return false
    }
  }
  const targets = [
    join(ATTACHMENT_IMAGE_DIR, shard, hash),
    join(ATTACHMENT_FILE_DIR, shard, hash),
  ]
  // The canonical file object and the alias are hard links to the same bytes on
  // this filesystem, so only one of them may contribute to the byte total.
  let countedBytes = false
  for (const target of targets) {
    if (!existsSync(target)) continue
    if (!verified(target)) {
      noteFailure('verify-failed')
      continue
    }
    let size = 0
    try {
      size = statSync(target).size
    } catch {
      noteFailure('stat-failed')
      continue
    }
    const removal = removeAttachmentPath(target)
    if (!removal.ok) {
      noteFailure(removal.code)
      continue
    }
    counters.deletedPaths += 1
    if (!countedBytes) {
      counters.bytes += size
      countedBytes = true
    }
  }
  // The name-carrying alias lives in a directory per digest; its entries are
  // hard links (or copies) of the canonical object.
  const aliasDir = join(ATTACHMENT_ALIAS_DIR, shard, hash)
  if (existsSync(aliasDir)) {
    const resolved = resolve(aliasDir)
    if (!isInsideRoot(pathKey(resolved), pathKey(ATTACHMENT_ALIAS_DIR))) {
      noteFailure('alias-outside-root')
      return outcome()
    }
    let aliasBytes = 0
    let aliasOk = true
    try {
      for (const child of readdirSync(aliasDir, { withFileTypes: true })) {
        if (!child.isFile()) continue
        const childPath = join(aliasDir, child.name)
        if (!verified(childPath)) {
          aliasOk = false
          break
        }
        aliasBytes += statSync(childPath).size
      }
    } catch {
      aliasOk = false
    }
    if (!aliasOk) {
      noteFailure('alias-verify-failed')
      return outcome()
    }
    // Alias entries are hard links of the same read-only object, so each one
    // has to lose the attribute before the directory can go.
    try {
      for (const child of readdirSync(aliasDir, { withFileTypes: true })) {
        if (child.isFile()) clearReadOnly(join(aliasDir, child.name))
      }
    } catch {
      // The removal below reports the real error.
    }
    const aliasRemoval = removeAttachmentPath(aliasDir, true)
    if (!aliasRemoval.ok) {
      noteFailure(aliasRemoval.code)
      return outcome()
    }
    counters.deletedPaths += 1
    if (!countedBytes) counters.bytes += aliasBytes
  }
  return outcome()
}

/**
 * Decide which attachments a permanent delete may remove.
 *
 * @param {Array<{ sessionId: string, refs: Map<string, object> }>} sessions sessions being deleted.
 * @param {{ incomplete?: number, rootUnreadable?: boolean } | null} [entryHealth] completeness of reading the deleted sessions' own logs.
 * @returns {{ deletable: object[], shared: object[], referenced: number }} plan.
 */
function planAttachmentCleanup(sessions, entryHealth = null) {
  const merged = new Map()
  const ids = new Set()
  for (const session of sessions) {
    if (typeof session.sessionId === 'string' && session.sessionId !== '') ids.add(session.sessionId)
    for (const [hash, meta] of session.refs) if (!merged.has(hash)) merged.set(hash, meta)
  }
  // The logs of the sessions being deleted were read by the caller; when such a
  // read is incomplete its references are unknown, so the whole plan has to
  // stand down just like an incomplete survivor index.
  const incomingIncomplete = entryHealth !== null && typeof entryHealth === 'object'
    && ((Number(entryHealth.incomplete) || 0) > 0 || entryHealth.rootUnreadable === true)
  if (merged.size === 0) {
    return {
      deletable: [],
      shared: [],
      referenced: 0,
      indexIncomplete: incomingIncomplete,
      keptUnverified: 0,
    }
  }
  // A scan that could not read every surviving session cannot prove an object
  // is unused, so its result is reported separately instead of deleting.
  const health = { incomplete: 0, rootUnreadable: false }
  const owners = buildAttachmentOwners(ids, health)
  const deletable = []
  const shared = []
  for (const [hash, meta] of merged) {
    const others = owners.get(hash)
    if (others !== undefined && others.size > 0) shared.push({ hash, meta, owners: [...others] })
    else deletable.push({ hash, meta })
  }
  const indexIncomplete = health.incomplete > 0 || health.rootUnreadable === true || incomingIncomplete
  if (indexIncomplete) {
    trace(
      'purge',
      'attach-index-incomplete',
      `incomplete=${health.incomplete} rootUnreadable=${health.rootUnreadable === true} `
        + `entriesIncomplete=${incomingIncomplete} kept=${deletable.length}`,
    )
    return { deletable: [], shared, referenced: merged.size, indexIncomplete: true, keptUnverified: deletable.length }
  }
  return { deletable, shared, referenced: merged.size, indexIncomplete: false, keptUnverified: 0 }
}

/**
 * Run one cleanup plan; shared attachments are reported, never removed.
 *
 * @param {{ deletable: object[], shared: object[], referenced: number }} plan cleanup plan.
 * @returns {{ referenced: number, deleted: number, bytes: number, failed: number, keptShared: number, keptSharedBytes: number, missing: number }} counters.
 */
function runAttachmentCleanup(plan) {
  const counters = {
    referenced: plan.referenced,
    deleted: 0,
    bytes: 0,
    failed: 0,
    keptShared: 0,
    keptSharedBytes: 0,
    missing: 0,
    // Why a removal failed, so a retry can be diagnosed instead of guessed.
    errorCodes: {},
    // True when the owner index could not be trusted; nothing was deleted.
    indexIncomplete: plan.indexIncomplete === true,
    keptUnverified: Number(plan.keptUnverified) || 0,
    deletedPaths: 0,
    failedPaths: 0,
    // Digests counted in failed whose some paths were already removed.
    partial: 0,
  }
  for (const item of plan.deletable) {
    const outcome = deleteAttachmentObject(item.hash)
    counters.deleted += outcome.deleted
    counters.bytes += outcome.bytes
    counters.failed += outcome.failed
    counters.partial += Number(outcome.partial) || 0
    counters.deletedPaths += Number(outcome.deletedPaths) || 0
    counters.failedPaths += Number(outcome.failedPaths) || 0
    for (const [code, times] of Object.entries(outcome.errorCodes ?? {})) {
      counters.errorCodes[code] = (counters.errorCodes[code] ?? 0) + times
    }
    if (outcome.deleted === 0 && outcome.failed === 0) counters.missing += 1
  }
  if (counters.failed > 0) {
    trace('purge', 'attach-fail', JSON.stringify(counters.errorCodes))
  }
  for (const item of plan.shared) {
    counters.keptShared += 1
    counters.keptSharedBytes += Number(item.meta.bytes) || 0
  }
  return counters
}

/**
 * Enumerate every digest the attachment store holds, with its paths and size.
 *
 * A missing store directory is a valid empty store. Any other read failure
 * (permissions, a file where a directory belongs, I/O) makes the result
 * unreliable and is counted in `health.incomplete` so callers never report
 * "no orphan" from a partial listing.
 *
 * @param {{ incomplete?: number } | null} [health] completeness counter filled during the walk.
 * @returns {Map<string, { bytes: number, paths: string[] }>} inventory keyed by digest.
 */
function enumerateAttachmentStore(health = null) {
  const inventory = new Map()
  const markIncomplete = (reason) => {
    if (health !== null && typeof health === 'object') health.incomplete = (health.incomplete ?? 0) + 1
    trace('orphans', 'inventory-incomplete', reason)
  }
  const isMissing = (error) => Boolean(error && error.code === 'ENOENT')
  const add = (hash, path, bytes) => {
    if (!/^[a-f0-9]{64}$/.test(hash)) return
    const known = inventory.get(hash) ?? { bytes: 0, paths: [] }
    known.paths.push(path)
    known.bytes = Math.max(known.bytes, bytes)
    inventory.set(hash, known)
  }
  const flat = (dir) => {
    let shards = []
    try {
      shards = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    } catch (error) {
      if (!isMissing(error)) markIncomplete(`unreadable ${basename(dir)}`)
      return
    }
    for (const shard of shards) {
      let files = []
      try {
        files = readdirSync(join(dir, shard.name), { withFileTypes: true }).filter((entry) => entry.isFile())
      } catch (error) {
        if (!isMissing(error)) markIncomplete(`unreadable ${basename(dir)}/${shard.name}`)
        continue
      }
      for (const file of files) {
        const path = join(dir, shard.name, file.name)
        try {
          add(file.name, path, statSync(path).size)
        } catch (error) {
          if (isMissing(error)) continue
          add(file.name, path, 0)
          markIncomplete(`stat ${basename(dir)}/${shard.name}/${file.name}`)
        }
      }
    }
  }
  flat(ATTACHMENT_IMAGE_DIR)
  flat(ATTACHMENT_FILE_DIR)
  let shards = []
  try {
    shards = readdirSync(ATTACHMENT_ALIAS_DIR, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch (error) {
    if (!isMissing(error)) markIncomplete(`unreadable ${basename(ATTACHMENT_ALIAS_DIR)}`)
    shards = []
  }
  for (const shard of shards) {
    let digests = []
    try {
      digests = readdirSync(join(ATTACHMENT_ALIAS_DIR, shard.name), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
    } catch (error) {
      if (!isMissing(error)) markIncomplete(`unreadable ${basename(ATTACHMENT_ALIAS_DIR)}/${shard.name}`)
      continue
    }
    for (const digest of digests) {
      const dir = join(ATTACHMENT_ALIAS_DIR, shard.name, digest.name)
      let files = []
      try {
        files = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile())
      } catch (error) {
        if (!isMissing(error)) markIncomplete(`unreadable ${basename(ATTACHMENT_ALIAS_DIR)}/${shard.name}/${digest.name}`)
        continue
      }
      for (const file of files) {
        const path = join(dir, file.name)
        try {
          add(digest.name, path, statSync(path).size)
        } catch (error) {
          if (isMissing(error)) continue
          add(digest.name, path, 0)
          markIncomplete(`stat ${basename(ATTACHMENT_ALIAS_DIR)}/${shard.name}/${digest.name}/${file.name}`)
        }
      }
    }
  }
  return inventory
}

/**
 * SHA-256 of one file, read in bounded chunks.
 *
 * `readFileSync` on a multi-gigabyte attachment would hold the whole object in
 * memory; the store is content addressed, so the hash has to be computed, but
 * it does not have to be held.
 *
 * @param {string} filePath file to hash.
 * @returns {string} lowercase hex digest.
 */
function hashFileSha256(filePath) {
  const hash = createHash('sha256')
  const fd = openSync(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(ATTACHMENT_HASH_CHUNK)
    let position = 0
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, position)
      if (read <= 0) break
      hash.update(buffer.subarray(0, read))
      position += read
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

/**
 * Verify every stored path of one digest against its name.
 *
 * @param {string} hash digest.
 * @param {string[]} paths stored paths.
 * @returns {boolean} true when every existing path hashes to the digest.
 */
function verifyAttachmentDigest(hash, paths) {
  for (const path of paths) {
    try {
      if (hashFileSha256(path) !== hash) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * Read-only orphan report: digests nothing references any more.
 *
 * @param {{ verifyLimit?: number, verifyBytesLimit?: number }} [options] verification budget overrides (used by tests).
 * @returns {object} inventory totals plus the verified candidate list.
 */
function buildOrphanReport(options = {}) {
  const verifyLimit = Number(options.verifyLimit) > 0 ? Number(options.verifyLimit) : ORPHAN_VERIFY_LIMIT
  const verifyBytesLimit = Number(options.verifyBytesLimit) > 0
    ? Number(options.verifyBytesLimit)
    : ORPHAN_VERIFY_BYTES_LIMIT
  const health = { incomplete: 0, rootUnreadable: false }
  const owners = buildAttachmentOwners(new Set(), health)
  // An unreadable store directory makes the inventory unreliable: report it
  // as incomplete instead of pretending an empty-looking walk means "no orphan".
  const inventoryHealth = { incomplete: 0 }
  const inventory = enumerateAttachmentStore(inventoryHealth)
  const inventoryIncomplete = (Number(inventoryHealth.incomplete) || 0) > 0
  const indexIncomplete = health.incomplete > 0 || health.rootUnreadable === true || inventoryIncomplete
  const candidates = []
  let totalBytes = 0
  let verifiedBytes = 0
  let verifiedCount = 0
  let unverifiedCount = 0
  let deferredCount = 0
  let hashedBytes = 0
  // Larger objects first: the first batch should reclaim the most space, and
  // the deferred set stays deterministic between runs.
  const orphans = [...inventory.entries()]
    .filter(([hash]) => !owners.has(hash))
    .map(([hash, info]) => ({ hash, bytes: info.bytes, paths: info.paths }))
    .sort((left, right) => right.bytes - left.bytes)
  for (const candidate of orphans) {
    totalBytes += candidate.bytes
    if (inventoryIncomplete) {
      // Hashes would be computed against a listing we already know is partial;
      // leave the candidates deferred and let the panel stand down.
      deferredCount += 1
      candidates.push({ hash: candidate.hash, bytes: candidate.bytes, verified: false, deferred: true })
      continue
    }
    const attempts = verifiedCount + unverifiedCount
    // Verification is the expensive half; the first batch is bounded so one
    // click cannot hash an unbounded library. The byte budget only applies
    // after the first attempt: a single object bigger than the whole budget
    // would otherwise be deferred forever and never become deletable.
    //
    // The budget only stops the scan once at least one candidate passed: when
    // every attempt so far failed, stopping would retry the same failing head
    // on every click and leave everything behind it deferred for good. Keep
    // scanning until a verifiable candidate is found or the list ends.
    const overCount = attempts >= verifyLimit && verifiedCount > 0
    const overBytes = attempts > 0 && verifiedCount > 0
      && hashedBytes + candidate.bytes > verifyBytesLimit
    if (overCount || overBytes) {
      deferredCount += 1
      candidates.push({ hash: candidate.hash, bytes: candidate.bytes, verified: false, deferred: true })
      continue
    }
    const verified = verifyAttachmentDigest(candidate.hash, candidate.paths)
    hashedBytes += candidate.bytes
    if (verified) {
      verifiedCount += 1
      verifiedBytes += candidate.bytes
    } else {
      unverifiedCount += 1
    }
    candidates.push({ hash: candidate.hash, bytes: candidate.bytes, verified })
  }
  candidates.sort((left, right) => right.bytes - left.bytes)
  return {
    total: inventory.size,
    referenced: owners.size,
    orphanCount: candidates.length,
    // Every unreferenced digest's bytes; verifiedBytes is the part that can be
    // deleted right now (the panel shows both so the totals are not understated
    // when some candidates failed verification or stayed deferred).
    orphanBytes: totalBytes,
    verifiedBytes,
    // Candidates the preflight could hash successfully; the panel and the
    // cleanup both use this count rather than re-deriving it from the slice.
    verifiedCount,
    unverifiedCount,
    // Candidates this run deliberately did not hash; after the verified batch
    // is cleaned the panel reloads and verifies the next one.
    deferredCount,
    indexIncomplete,
    inventoryIncomplete,
    candidates: candidates.slice(0, 500),
    truncated: candidates.length > 500,
  }
}

/**
 * Delete orphan attachments that are still unreferenced and verify.
 *
 * The caller only passes digests the preflight showed, but the reference
 * index is recomputed here: a session may have been restored in between.
 *
 * @param {any} rawHashes digests requested by the Client.
 * @returns {object} deletion counters.
 */
function cleanupOrphans(rawHashes) {
  const requested = (Array.isArray(rawHashes) ? rawHashes : [])
    .filter((hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))
  const wanted = [...new Set(requested)].slice(0, 500)
  const counters = {
    requested: wanted.length,
    deleted: 0,
    deletedPaths: 0,
    failedPaths: 0,
    bytes: 0,
    failed: 0,
    // Failed removals where at least one path was already deleted.
    partial: 0,
    skippedShared: 0,
    skippedUnverified: 0,
    missing: 0,
    indexIncomplete: false,
    inventoryIncomplete: false,
    errorCodes: {},
  }
  if (wanted.length === 0) return counters
  const health = { incomplete: 0, rootUnreadable: false }
  const owners = buildAttachmentOwners(new Set(), health)
  if (health.incomplete > 0 || health.rootUnreadable === true) {
    counters.indexIncomplete = true
    return counters
  }
  const inventoryHealth = { incomplete: 0 }
  const inventory = enumerateAttachmentStore(inventoryHealth)
  if ((Number(inventoryHealth.incomplete) || 0) > 0) {
    // The store could not be listed completely; a digest that looks gone may
    // still have paths we did not see. Refuse the whole batch.
    counters.indexIncomplete = true
    counters.inventoryIncomplete = true
    return counters
  }
  for (const hash of wanted) {
    if (owners.has(hash)) {
      counters.skippedShared += 1
      continue
    }
    const info = inventory.get(hash)
    if (!info) {
      counters.missing += 1
      continue
    }
    if (!verifyAttachmentDigest(hash, info.paths)) {
      counters.skippedUnverified += 1
      continue
    }
    // deleteAttachmentObject verifies the paths again before unlinking them:
    // the preflight result is advisory, the delete path re-checks what it is
    // about to remove (two reads on purpose, both streamed in small chunks).
    const outcome = deleteAttachmentObject(hash)
    if (outcome.deleted === 0 && outcome.failed === 0) {
      counters.missing += 1
      continue
    }
    counters.deleted += outcome.deleted
    counters.deletedPaths += Number(outcome.deletedPaths) || 0
    counters.failedPaths += Number(outcome.failedPaths) || 0
    counters.bytes += outcome.bytes
    counters.failed += outcome.failed
    counters.partial += Number(outcome.partial) || 0
    for (const [code, times] of Object.entries(outcome.errorCodes ?? {})) {
      counters.errorCodes[code] = (counters.errorCodes[code] ?? 0) + times
    }
  }
  appendAudit({
    at: new Date().toISOString(),
    action: 'orphan-cleanup',
    requested: counters.requested,
    deleted: counters.deleted,
    deletedPaths: counters.deletedPaths,
    failedPaths: counters.failedPaths,
    bytes: counters.bytes,
    failed: counters.failed,
    partial: counters.partial,
    skippedShared: counters.skippedShared,
    skippedUnverified: counters.skippedUnverified,
    // Keep the deleted digests for after-the-fact inspection, bounded so one
    // very large batch cannot grow the audit file without limit.
    digests: wanted.slice(0, 200),
    digestsTruncated: wanted.length > 200,
  })
  trace('orphans', 'end', `requested=${counters.requested} deleted=${counters.deleted} failed=${counters.failed} bytes=${counters.bytes}`)
  return counters
}

/**
 * Read-only preview of the attachment side of a permanent delete.
 *
 * @param {any} rawNames requested recycle-bin entry names.
 * @returns {object} per-entry and total counters plus the shared references.
 */
function buildPurgeAttachmentReport(rawNames) {
  // An unreadable bin root means the requested entry names cannot even be
  // resolved; the preview must then say "incomplete" instead of "0 attachments
  // to delete" (the real purge fails closed with "entry not found").
  const trashHealth = { incomplete: 0, rootUnreadable: false }
  const entries = readTrashEntries(trashHealth)
  const byName = new Map(entries.map((entry) => [entry.entryName, entry]))
  const requested = (Array.isArray(rawNames) ? rawNames : [])
    .filter((name) => typeof name === 'string' && byName.has(name))
  // Reading the to-be-deleted logs can be incomplete too (damaged frame or bad
  // JSONL line); then the counts below cannot be trusted and the dialog must
  // promise no attachment deletion.
  const entryHealth = { incomplete: 0, rootUnreadable: false }
  const sessions = requested.map((name) => {
    const entry = byName.get(name)
    const sessionDir = join(TRASH_ROOT, entry.entryName, 'session')
    const refs = existsSync(sessionDir) ? collectSessionAttachmentRefs(sessionDir, entryHealth) : new Map()
    return {
      entryName: entry.entryName,
      sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : '',
      refs,
    }
  })
  const plan = planAttachmentCleanup(sessions, entryHealth)
  const bytesOf = (items) => items.reduce((sum, item) => sum + (Number(item.meta.bytes) || 0), 0)
  return {
    totals: {
      sessions: sessions.length,
      referenced: plan.referenced,
      deletable: plan.deletable.length,
      deletableBytes: bytesOf(plan.deletable),
      shared: plan.shared.length,
      sharedBytes: bytesOf(plan.shared),
      // The dialog must not promise a deletion the cleanup will refuse to run.
      indexIncomplete: plan.indexIncomplete === true
        || (Number(trashHealth.incomplete) || 0) > 0
        || trashHealth.rootUnreadable === true,
      keptUnverified: Number(plan.keptUnverified) || 0,
    },
    entries: sessions.map((session) => ({
      entryName: session.entryName,
      sessionId: session.sessionId,
      refs: session.refs.size,
    })),
    sharedRefs: plan.shared.slice(0, 50).map((item) => ({
      attachmentId: `sha256:${item.hash}`,
      name: item.meta.name ?? null,
      bytes: Number(item.meta.bytes) || 0,
      owners: item.owners.slice(0, 10),
      ownerCount: item.owners.length,
    })),
  }
}

/**
 * Permanently delete recycle-bin entries.
 *
 * Only entry names currently present in the recycle bin are accepted, and the
 * resolved directory must stay inside the trash root.
 *
 * @param {any} rawNames requested entry names.
 * @returns {Promise<Array<object>>} one result per entry.
 */
async function purgeTrashEntries(rawNames) {
  const entries = readTrashEntries()
  const byName = new Map(entries.map((entry) => [entry.entryName, entry]))
  const trashRoot = resolve(TRASH_ROOT)
  const pending = readPendingTrash()
  const pendingOps = new Map()
  const results = []
  const purged = []
  const queued = []
  // References of every entry actually purged in this call, read before its
  // directory is removed and used to plan the attachment cleanup afterwards.
  const purgeSessions = []
  // Completeness of reading those logs; an incomplete read keeps every
  // attachment (the plan refuses to delete).
  const purgeHealth = { incomplete: 0, rootUnreadable: false }

  for (const rawName of Array.isArray(rawNames) ? rawNames : []) {
    if (typeof rawName === 'string' && rawName.startsWith('pending:')) {
      const pendingId = rawName.slice('pending:'.length)
      const record = pending[pendingId]
      if (!record || typeof record !== 'object' || !byName.has(rawName)) {
        results.push({ entryName: rawName, status: 'failed', reason: '回收站中找不到该条目' })
        continue
      }
      // The session is still open, so its log cannot be removed now; queue the
      // deletion for the next start instead of rejecting it.
      if (record.purge !== true) {
        pendingOps.set(pendingId, { ...record, purge: true, purgeRequestedAt: Date.now() })
        appendOperation({
          action: 'queue-purge',
          sessionId: pendingId,
          title: typeof record.title === 'string' ? record.title : null,
          role: typeof record.role === 'string' ? record.role : 'root',
        })
      }
      queued.push({ entryName: rawName, sessionId: pendingId })
      results.push({ entryName: rawName, sessionId: pendingId, status: 'queued' })
      continue
    }
    if (typeof rawName !== 'string' || !byName.has(rawName)) {
      results.push({ entryName: String(rawName), status: 'failed', reason: '回收站中找不到该条目' })
      continue
    }
    const entry = byName.get(rawName)
    const entryDir = join(TRASH_ROOT, rawName)
    try {
      const resolved = resolve(entryDir)
      if (resolved === trashRoot || !resolved.startsWith(trashRoot + sep)) {
        results.push({ entryName: rawName, status: 'failed', reason: '条目路径非法' })
        continue
      }
      // Read the references before the directory disappears: the owner index is
      // built afterwards, so a concurrently appended log cannot hide an owner.
      const sessionDir = join(entryDir, 'session')
      const refs = existsSync(sessionDir) ? collectSessionAttachmentRefs(sessionDir, purgeHealth) : new Map()
      rmSync(entryDir, { recursive: true, force: true })
      appendOperation({
        action: 'purge',
        sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : '',
        title: typeof entry.title === 'string' ? entry.title : null,
        role: typeof entry.role === 'string' ? entry.role : 'root',
      })
      results.push({ entryName: rawName, sessionId: entry.sessionId, status: 'purged', sizeBytes: entry.sizeBytes })
      purged.push(entry)
      purgeSessions.push({
        sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : '',
        refs,
      })
    } catch (error) {
      results.push({ entryName: rawName, status: 'failed', reason: describeError(error) })
    }
  }

  if (pendingOps.size > 0 && applyPendingTrashOps(pendingOps) !== true) {
    trace('purge', 'queue-write-failed', `ids=${pendingOps.size}`)
    // The queued permanent-delete intent did not reach disk; never let the
    // dialog say "queued" for a record that is not in the queue.
    for (const result of results) {
      if (result.status === 'queued' && pendingOps.has(result.sessionId)) {
        result.status = 'failed'
        result.reason = '队列写入失败，永久删除意图未保存；请重试'
      }
    }
  }

  let attachments = null
  if (purged.length > 0) {
    // Only attachments no other session (or restorable bin entry) references are
    // removed; the shared ones stay and are reported back to the caller.
    attachments = runAttachmentCleanup(planAttachmentCleanup(purgeSessions, purgeHealth))
    appendAudit({
      at: new Date().toISOString(),
      action: 'purge',
      entries: purged.map((entry) => ({
        entryName: entry.entryName,
        sessionId: entry.sessionId,
        familyRoot: entry.familyRoot,
        role: entry.role,
        sizeBytes: entry.sizeBytes,
      })),
      attachments,
    })
  }
  trace(
    'purge',
    'end',
    `purged=${purged.length} queued=${results.filter((result) => result.status === 'queued').length} `
      + `failed=${results.filter((result) => result.status === 'failed').length} `
      + (attachments === null
        ? 'attachments=none'
        : `attachments deleted=${attachments.deleted} keptShared=${attachments.keptShared} `
          + `failed=${attachments.failed} bytes=${attachments.bytes}`),
  )
  return { results, attachments }
}

/**
 * Export the requested sessions as one self-describing ZIP package.
 *
 * The package copies every session directory verbatim (logs stay in their
 * stored format) and carries the workspace membership plus the per-session
 * metadata an importer needs: role, parent, cwd, project directory name and
 * archive/pin state.
 *
 * @param {object} ctx Cordis context.
 * @param {any} rawIds requested root session ids.
 * @param {AbortSignal} signal request cancellation.
 * @param {{ targetDir?: string, createDir?: boolean }} [options] destination, and
 *   whether a missing destination may be created.
 * @returns {Promise<object>} archive description.
 */
async function exportSessions(ctx, rawIds, signal, options = {}) {
  const normalizedIds = normalizeIdList(rawIds, EXPORT_BATCH_LIMIT)
  const ids = normalizedIds.ids
  if (ids.length === 0) throw new Error('请先勾选要导出的会话')

  // Resolve and validate the destination before doing any reading work. A
  // missing directory is reported with its own code so the Client can ask the
  // user whether to create it.
  let targetDir = EXPORT_DIR
  const requestedDir = typeof options.targetDir === 'string' ? options.targetDir.trim() : ''
  if (requestedDir !== '') {
    targetDir = resolve(requestedDir)
    let stats = null
    try {
      stats = statSync(targetDir)
    } catch {
      stats = null
    }
    if (stats === null) {
      if (options.createDir === true) {
        try {
          mkdirSync(targetDir, { recursive: true })
        } catch (error) {
          throw new Error(`无法创建导出位置：${describeError(error)}`)
        }
      } else {
        const missing = new Error(`导出位置不存在：${targetDir}`)
        missing.code = 'export-dir-missing'
        throw missing
      }
    } else if (!stats.isDirectory()) {
      throw new Error(`导出位置不是文件夹：${targetDir}`)
    }
  }

  const persistence = ctx.get('sessionPersistence')
  if (!persistence || typeof persistence.list !== 'function') throw new Error('会话持久化服务不可用')
  const outcome = await withTimeout(
    Promise.resolve().then(() => persistence.list({ signal })),
    SUMMARIES_TIMEOUT_MS,
  )
  const snapshots = !outcome.timedOut && !outcome.error && Array.isArray(outcome.value)
    ? outcome.value
    : []
  if (snapshots.length === 0) throw new Error('读取会话列表失败')

  const byId = new Map(snapshots.map((snapshot) => [String(snapshot.header.id), snapshot]))
  const childrenByParent = new Map()
  for (const snapshot of snapshots) {
    const parent = snapshot.header.parentSession
    if (!parent) continue
    const parentId = String(parent)
    const childId = String(snapshot.header.id)
    if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, [])
    childrenByParent.get(parentId).push(childId)
  }

  // Selected sessions plus every child session, so an exported family arrives
  // intact. Forks carry no `origin: 'subagent'` marker (the fork lineage lives
  // outside the log header), so filtering on origin left them behind and a
  // cross-machine import silently lost that branch of the family.
  const selected = []
  const seen = new Set()
  const queue = [...ids]
  while (queue.length > 0) {
    const id = queue.shift()
    if (seen.has(id)) continue
    seen.add(id)
    if (!byId.has(id)) continue
    selected.push(id)
    for (const childId of childrenByParent.get(id) ?? []) {
      if (byId.has(childId)) queue.push(childId)
    }
  }
  if (selected.length === 0) throw new Error('勾选的会话在磁盘上不存在')

  const baseline = await readWorkspaceBaseline(ctx, 'export')
  const workspaceById = new Map(
    baseline.baseline.items.map((item) => [String(item.workspaceId), item]),
  )
  const archived = new Set(baseline.baseline.archivedSessionIds.map(String))
  const pinned = new Set(baseline.baseline.pinnedSessionIds.map(String))
  const workspaceIdsBySession = new Map()
  for (const item of baseline.baseline.items) {
    for (const sessionId of item.sessionIds ?? []) {
      const key = String(sessionId)
      if (!workspaceIdsBySession.has(key)) workspaceIdsBySession.set(key, [])
      workspaceIdsBySession.get(key).push(String(item.workspaceId))
    }
  }

  const titles = new Map()
  const unknownTitleIds = []
  for (const id of selected) {
    const cached = titleCache.get(id)
    if (typeof cached === 'string') titles.set(id, cached)
    else unknownTitleIds.push(id)
  }
  if (unknownTitleIds.length > 0) {
    const titleResult = await readTitles(ctx, unknownTitleIds, signal, 'export')
    for (const [id, title] of titleResult.titles) {
      titles.set(id, title)
      rememberTitle(id, title)
    }
  }

  const entries = []
  const sessions = []
  let totalBytes = 0
  for (const id of selected) {
    const snapshot = byId.get(id)
    const dir = findSessionDir(id)
    if (!snapshot || !dir) continue
    const prefix = `sessions/${id}`
    const before = entries.length
    totalBytes += collectDirectoryEntries(dir, prefix, entries, EXPORT_MAX_BYTES - totalBytes)
    if (entries.length === before) continue
    const header = snapshot.header
    sessions.push({
      id,
      title: titles.get(id) ?? null,
      role: header.origin === 'subagent' ? 'subagent' : (header.parentSession ? 'fork' : 'root'),
      parentSession: typeof header.parentSession === 'string' ? header.parentSession : null,
      cwd: typeof header.cwd === 'string' ? header.cwd : null,
      createdAt: typeof header.createdAt === 'number' ? header.createdAt : null,
      formatStatus: typeof snapshot.formatStatus === 'string' ? snapshot.formatStatus : null,
      archived: archived.has(id),
      pinned: pinned.has(id),
      workspaceIds: workspaceIdsBySession.get(id) ?? [],
      projectDirName: basename(dirname(dir)),
      files: entries.slice(before).map((entry) => entry.name.slice(prefix.length + 1)),
    })
  }
  if (sessions.length === 0) throw new Error('没有可写入导出包的会话文件')

  // Chat attachments ride along as the store's own objects: a session log keeps
  // only their hashes, so restoring the bytes is the whole migration. Exporters
  // that packed `workspaces/` alone produced packages whose imported sessions
  // could not run a single turn once an image object was missing.
  const attachmentRefs = new Map()
  // A log this Host cannot decode fully hides its references, so the package
  // would silently miss those objects. Count them and report the count instead
  // of pretending the session referenced nothing.
  let attachmentScanIncomplete = 0
  if (options.includeAttachments !== false) {
    for (const entry of entries) {
      if (!entry.name.endsWith('.jsonl.zstd')) continue
      collectLogAttachments(entry.data, attachmentRefs, () => {
        attachmentScanIncomplete += 1
      })
    }
  }
  const attachmentPack = options.includeAttachments !== false
    ? buildAttachmentMembers(attachmentRefs, EXPORT_MAX_BYTES - totalBytes)
    : { members: [], packed: [], missing: [], skipped: [], bytes: 0 }
  for (const member of attachmentPack.members) {
    entries.push(member)
    totalBytes += member.data.length
  }
  if (options.includeAttachments !== false) {
    trace(
      'export',
      'attachments',
      `refs=${attachmentRefs.size} packed=${attachmentPack.packed.length} `
        + `missing=${attachmentPack.missing.length} skipped=${attachmentPack.skipped.length} `
        + `bytes=${attachmentPack.bytes}`,
    )
  }

  const workspaces = []
  for (const workspaceId of [...new Set(sessions.flatMap((session) => session.workspaceIds))]) {
    const item = workspaceById.get(workspaceId)
    if (item) workspaces.push({ workspaceId, path: item.path, title: item.title })
  }

  // Optional workspace backup (the user's "附件"): the files under each selected
  // session's workspace directory. Development artefacts are skipped, and the
  // caps keep one export from reading an unbounded tree.
  const workspaceFiles = []
  let workspaceFilesSkipped = 0
  let workspaceLinksSkipped = 0
  let workspaceExcludePaths = []
  if (options.includeWorkspaceFiles === true) {
    const backup = await collectWorkspaceBackup(ctx, selected, options.excludePaths)
    workspaceExcludePaths = backup.excludePaths
    workspaceFilesSkipped += backup.unmatched
    // Symbolic links and junctions inside a workspace are not followed; report
    // them so a package is never silently missing their targets.
    workspaceLinksSkipped += backup.skippedLinks ?? 0
    for (const workspace of backup.workspaces) {
      if (workspace.unavailable === true || workspace.files.length === 0) {
        workspaceFilesSkipped += 1
        continue
      }
      const included = []
      for (const file of workspace.files) {
        if (totalBytes + file.bytes > EXPORT_MAX_BYTES) {
          workspaceFilesSkipped += 1
          continue
        }
        let data = null
        try {
          data = readFileSync(file.path)
        } catch {
          workspaceFilesSkipped += 1
          continue
        }
        totalBytes += data.length
        entries.push({ name: `workspaces/${workspace.workspaceId}/${file.relative}`, data })
        included.push({ name: file.relative, bytes: data.length, mtime: file.mtime || 0 })
      }
      if (included.length === 0) continue
      workspaceFiles.push({
        workspaceId: workspace.workspaceId,
        path: workspace.path,
        title: workspace.title,
        fileCount: included.length,
        bytes: included.reduce((sum, item) => sum + item.bytes, 0),
        truncated: workspace.truncated === true,
        files: included,
      })
    }
    trace(
      'export',
      'workspace-files',
      `workspaces=${workspaceFiles.length} `
        + `files=${workspaceFiles.reduce((sum, item) => sum + item.fileCount, 0)}`
        + ` skipped=${workspaceFilesSkipped} links=${workspaceLinksSkipped}`,
    )
  }

  const manifest = {
    format: 'dsh-sessions-library-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    source: { dshHome: DSH_HOME },
    // Session directories are copied verbatim; an importer restores them under
    // the target sessions root and reads workspace membership from here.
    workspaces,
    sessions,
    // Content-addressed attachment objects carried below `attachments/`. The
    // listing names what the bytes are so a receiver can report them instead of
    // silently importing a history that cannot render its own images.
    ...(attachmentPack.packed.length > 0 || attachmentPack.missing.length > 0
      ? {
          attachments: attachmentPack.packed,
          ...(attachmentPack.missing.length > 0
            ? {
                attachmentsMissing: attachmentPack.missing.map((ref) => ({
                  attachmentId: `sha256:${ref.hash}`,
                  name: ref.name,
                  mediaType: ref.mediaType,
                  bytes: ref.bytes,
                })),
              }
            : {}),
        }
      : {}),
    // Present only when the exporter asked for the workspace file backup; the
    // listing lets the importer report conflicts before writing anything.
    ...(workspaceFiles.length > 0 ? { workspaceFiles } : {}),
    // Records the paths the user left out, so the receiver can tell why a file is
    // missing (informational only).
    ...(workspaceFiles.length > 0 && workspaceExcludePaths.length > 0 ? { workspaceExcludePaths } : {}),
  }
  entries.unshift({
    name: 'manifest.json',
    data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
  })

  const archive = buildStoredZip(entries)
  try {
    mkdirSync(targetDir, { recursive: true })
  } catch (error) {
    throw new Error(`无法写入导出位置：${describeError(error)}`)
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
  // Two exports in the same second must not overwrite each other.
  let fileName = `dsh-sessions-${stamp}.zip`
  let target = join(targetDir, fileName)
  for (let index = 2; existsSync(target); index += 1) {
    fileName = `dsh-sessions-${stamp}-${index}.zip`
    target = join(targetDir, fileName)
  }
  writeFileSync(target, archive)
  for (const session of sessions) {
    appendOperation({
      action: 'export',
      sessionId: session.id,
      title: session.title,
      role: session.role,
    })
  }
  trace('export', 'end', `sessions=${sessions.length} bytes=${archive.length} file=${fileName}`)
  return {
    fileName,
    path: target,
    sessionCount: sessions.length,
    workspaceCount: workspaces.length,
    workspaceFileCount: workspaceFiles.reduce((sum, item) => sum + item.fileCount, 0),
    workspaceFileBytes: workspaceFiles.reduce((sum, item) => sum + item.bytes, 0),
    workspaceFilesSkipped,
    workspaceLinksSkipped,
    attachmentCount: attachmentPack.packed.length,
    attachmentBytes: attachmentPack.bytes,
    attachmentMissing: attachmentPack.missing.length,
    attachmentSkipped: attachmentPack.skipped.length,
    // Logs whose references could not be read; the package may lack those
    // objects, so the Client can warn instead of presenting a complete export.
    attachmentScanIncomplete,
    bytes: archive.length,
    missing: ids.filter((id) => !byId.has(id)).length,
    // The Host accepts a bounded batch; report it instead of letting the Client
    // show "exported N" when the selection was larger than N.
    limit: {
      max: EXPORT_BATCH_LIMIT,
      requested: normalizedIds.requested,
      accepted: ids.length,
    },
  }
}

/**
 * Finish queued deletions after start.
 *
 * Runs shortly after start, when no Agent is live yet, so moving or removing a
 * stored session is always safe. Records flagged `purge` are destroyed here
 * instead of moving into the recycle bin; failures stay queued for the next
 * attempt.
 *
 * @param {object} ctx Cordis context.
 * @returns {Promise<void>} resolution after every queued session was handled.
 */
/**
 * Remove trash entries that a crash left without their session directory.
 *
 * The flush writes the manifest before moving the session in, so dying in
 * between leaves an entry that lists in the bin but can never be restored.
 * Only entries whose manifest names a session still queued are removed: the
 * retry recreates them under a fresh name.
 *
 * @param {Set<string>} pendingIds session ids still present in the queue.
 * @returns {void}
 */
function sweepPhantomTrashEntries(pendingIds) {
  let names = []
  try {
    names = readdirSync(TRASH_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return
  }
  const trashRoot = resolve(TRASH_ROOT)
  for (const name of names) {
    const entryDir = join(TRASH_ROOT, name)
    const resolved = resolve(entryDir)
    if (resolved === trashRoot || !resolved.startsWith(trashRoot + sep)) continue
    // Never touch an entry that still holds its session.
    if (existsSync(join(entryDir, 'session'))) continue
    let manifest = null
    try {
      manifest = JSON.parse(readFileSync(join(entryDir, 'manifest.json'), 'utf8'))
    } catch {
      continue
    }
    if (!manifest || typeof manifest.id !== 'string' || !pendingIds.has(manifest.id)) continue
    try {
      rmSync(entryDir, { recursive: true, force: true })
      trace('trash', 'phantom-removed', `entry=${name} id=${manifest.id}`)
      appendAudit({ at: new Date().toISOString(), action: 'trash-phantom', entryName: name, sessionId: manifest.id })
    } catch (error) {
      trace('trash', 'phantom-remove-fail', `entry=${name} ${describeError(error)}`)
    }
  }
}

async function flushPendingTrash(ctx) {
  const queueState = readPendingTrashState()
  if (queueState.ok !== true) {
    trace('trash', 'queue-unreadable', queueState.error ?? 'unreadable')
    return
  }
  const items = queueState.items
  const ids = Object.keys(items)
  if (ids.length === 0) return

  // A crash between the manifest and the move leaves an entry that lists but
  // cannot be restored; the queued record retries it under a fresh name.
  sweepPhantomTrashEntries(new Set(ids))
  const registry = ctx.get('workspaceRegistry')
  // A queued session can be opened again before this runs (the "all" view lists
  // archived sessions), and the plugin can also be re-applied while sessions are
  // live. Destroying a loaded session's log would break its Agent, so those
  // records stay queued instead of being flushed.
  const agents = ctx.get('agents')
  const isLoaded = (id) => Boolean(agents && typeof agents.get === 'function' && agents.get(id))
  // One listing for the whole flush; hints below only read it, the detach
  // inside the loop is the only mutation.
  const workspaceList = listWorkspacesSafe(registry)
  const remaining = {}
  // References of every session this flush destroys, read before its directory
  // disappears and used for the shared-attachment check afterwards.
  const purgeSessions = []
  // Completeness of reading the destroyed logs; an incomplete read keeps the
  // attachments instead of deleting on partial knowledge.
  const purgeHealth = { incomplete: 0, rootUnreadable: false }
  for (const id of ids) {
    const record = items[id] && typeof items[id] === 'object' ? items[id] : {}
    try {
      // Earlier iterations awaited, so another request may have restored or
      // rewritten this record in the meantime.
      const queuedNow = readPendingTrashState()
      if (queuedNow.ok !== true || queuedNow.items[id] === undefined
        || JSON.stringify(queuedNow.items[id]) !== JSON.stringify(record)) {
        trace('trash', 'deferred-skip', `id=${id} queue changed before flush`)
        continue
      }
      if (isLoaded(id)) {
        remaining[id] = record
        trace('trash', 'deferred-skip', `id=${id} loaded again`)
        continue
      }
      const dir = findSessionDir(id)
      if (!dir) {
        trace('trash', 'deferred-skip', `id=${id} already gone`)
        continue
      }
      // A queued permanent delete destroys the log here instead of creating a
      // trash entry: the guard above proved no Agent is live for it, and the
      // durable audit records it.
      if (record.purge === true) {
        const refs = collectSessionAttachmentRefs(dir, purgeHealth)
        const sizeBytes = dirSize(dir)
        rmSync(dir, { recursive: true, force: true })
        await detachFromWorkspaces(registry, id)
        if (registry && typeof registry.unarchiveSession === 'function') {
          try {
            await registry.unarchiveSession(id)
          } catch {
            // Removing an id cannot introduce an unknown one.
          }
        }
        if (registry && typeof registry.unpinSession === 'function') {
          try {
            await registry.unpinSession(id)
          } catch {
            // Already unpinned or unknown; both are harmless.
          }
        }
        appendAudit({
          at: new Date().toISOString(),
          action: 'purge',
          deferred: true,
          entries: [{
            entryName: id,
            sessionId: id,
            familyRoot: typeof record.familyRoot === 'string' ? record.familyRoot : id,
            role: typeof record.role === 'string' ? record.role : 'root',
            sizeBytes,
          }],
        })
        trace('trash', 'purge-ok', `id=${id}`)
        appendOperation({
          action: 'flush-purge',
          sessionId: id,
          title: typeof record.title === 'string' ? record.title : null,
          role: typeof record.role === 'string' ? record.role : 'root',
        })
        purgeSessions.push({ sessionId: id, refs })
        continue
      }
      const deletedAt = Date.now()
      const entryName = `${deletedAt}-${id}`
      const entryDir = join(TRASH_ROOT, entryName)
      // Hint priority: the wipe record captured the origin membership at delete
      // time, so it wins even when the workspace is gone by now; the attached
      // membership and the bare ids only serve records written by an older Host.
      // An array in the record is trusted even when empty: "empty" means the
      // session was ungrouped already.
      const recordedHints = Array.isArray(record.workspaces)
        ? record.workspaces.filter(isWorkspaceHint)
        : []
      const trustRecordedHints = Array.isArray(record.workspaces)
      const hintsWhileAttached = currentWorkspaceHintsFromList(workspaceList, id)
      const workspaceIds = await detachFromWorkspaces(registry, id)
      const workspaceHints = trustRecordedHints
        ? recordedHints
        : (hintsWhileAttached.length > 0
          ? hintsWhileAttached
          : listWorkspaceHintsFromList(workspaceList, workspaceIds))
      // The delete archived the session so the Native sidebar hid it; drop that
      // residue now that the log is really gone.
      if (registry && typeof registry.unarchiveSession === 'function') {
        try {
          await registry.unarchiveSession(id)
        } catch {
          // Removing an id cannot introduce an unknown one.
        }
      }
      if (registry && typeof registry.unpinSession === 'function') {
        try {
          await registry.unpinSession(id)
        } catch {
          // Already unpinned or unknown; both are harmless.
        }
      }
      // The awaits above let another window open the session or restore it.
      // Re-check both guards immediately before anything is written or moved.
      if (isLoaded(id)) {
        remaining[id] = record
        trace('trash', 'deferred-skip', `id=${id} loaded again during flush`)
        continue
      }
      const stillQueued = readPendingTrashState()
      if (stillQueued.ok !== true || stillQueued.items[id] === undefined
        || JSON.stringify(stillQueued.items[id]) !== JSON.stringify(record)) {
        trace('trash', 'deferred-skip', `id=${id} queue changed during flush`)
        continue
      }
      // Only a directory this attempt created may be removed again on failure;
      // an existing entry of the same name belongs to an earlier attempt.
      let entryDirCreated = false
      if (!existsSync(entryDir)) {
        mkdirSync(entryDir, { recursive: true })
        entryDirCreated = true
      }
      // The manifest is written before the session directory moves. A crash in
      // between leaves an entry the queued record retries; the old order left a
      // moved session without a manifest that no restore could ever read.
      writeFileSync(join(entryDir, 'manifest.json'), JSON.stringify({
        id,
        entryName,
        role: typeof record.role === 'string' ? record.role : 'root',
        familyRoot: typeof record.familyRoot === 'string' ? record.familyRoot : id,
        memberIds: [id],
        title: typeof record.title === 'string' ? record.title : null,
        cwd: typeof record.cwd === 'string' ? record.cwd : null,
        projectDirName: basename(dirname(dir)),
        originalDir: dir,
        workspaceIds,
        // Same self-contained origin workspace as the direct delete path; an
        // empty array is meaningful (the session was ungrouped).
        workspaces: workspaceHints,
        archived: false,
        pinned: false,
        sizeBytes: dirSize(dir),
        deletedAt,
        deferred: true,
      }, null, 2))
      try {
        renameSync(dir, join(entryDir, 'session'))
      } catch (error) {
        // A manifest without the session lists as an unrestorable entry, and the
        // queue retries this session anyway, so drop the half-built directory
        // (but never one that existed before this attempt).
        if (entryDirCreated) {
          try {
            rmSync(entryDir, { recursive: true, force: true })
          } catch {
            // A leftover directory is harmless; the next attempt overwrites it.
          }
        }
        throw error
      }
      trace('trash', 'deferred-ok', `id=${id}`)
      appendOperation({
        action: 'flush-trash',
        sessionId: id,
        title: typeof record.title === 'string' ? record.title : null,
        role: typeof record.role === 'string' ? record.role : 'root',
      })
    } catch (error) {
      remaining[id] = record
      trace('trash', 'deferred-fail', `id=${id} ${describeError(error)}`)
    }
  }
  if (purgeSessions.length > 0) {
    // Same rule as the interactive purge: shared attachments stay on disk.
    const attachments = runAttachmentCleanup(planAttachmentCleanup(purgeSessions, purgeHealth))
    appendAudit({
      at: new Date().toISOString(),
      action: 'purge-attachments',
      deferred: true,
      attachments,
    })
    trace(
      'trash',
      'purge-attachments',
      `deleted=${attachments.deleted} keptShared=${attachments.keptShared} `
        + `failed=${attachments.failed} bytes=${attachments.bytes}`,
    )
  }
  // Merge instead of replacing: a restore or a fresh delete can rewrite the
  // queue while this flush runs, and writing back only `remaining` would drop
  // whatever it just added. Only remove records that are still exactly the
  // snapshot this flush consumed; a concurrently rewritten record is kept.
  const latestState = readPendingTrashState()
  if (latestState.ok !== true) {
    trace('trash', 'flush-merge-skip', latestState.error ?? 'unreadable')
    return
  }
  const merged = { ...latestState.items }
  for (const id of ids) {
    if (remaining[id] !== undefined) continue
    const current = latestState.items[id]
    if (current === undefined) continue
    if (JSON.stringify(current) === JSON.stringify(items[id])) delete merged[id]
  }
  if (writePendingTrash(merged) !== true) trace('trash', 'flush-queue-write-failed', '')
}

/**
 * Activate the Host half.
 *
 * @param {object} ctx Cordis context.
 */
export function apply(ctx) {
  resetTrace(`plugin activated; dshHome=${DSH_HOME}`)

  ctx.inject(['connection'], (injected) => {
    const connection = injected.get('connection')
    const register = connection && connection.fetch && typeof connection.fetch.register === 'function'
      ? connection.fetch.register.bind(connection.fetch)
      : undefined
    if (!register) {
      trace('boot', 'route', 'connection.fetch.register unavailable')
      return
    }

    const routes = [
      {
        path: SNAPSHOT_PATH,
        label: 'snapshot',
        handler: async (request) => jsonResponse(await runSnapshot(ctx, request.signal)),
      },
      {
        path: DELETE_PREFLIGHT_PATH,
        label: 'delete-preflight',
        handler: async (request) => {
          const body = await readJsonBody(request)
          const normalized = normalizeIdList(body.sessionIds)
          if (normalized.requested > normalized.ids.length) {
            trace('delete-preflight', 'limit', `requested=${normalized.requested} accepted=${normalized.ids.length}`)
          }
          const families = await buildDeletePreflight(
            ctx,
            normalized.ids,
            request.signal,
            body.includeForks === true,
          )
          return jsonResponse({
            ok: true,
            families,
            limit: {
              max: DELETE_BATCH_LIMIT,
              requested: normalized.requested,
              accepted: normalized.ids.length,
            },
          })
        },
      },
      {
        path: DELETE_PATH,
        label: 'delete',
        handler: async (request) => {
          const body = await readJsonBody(request)
          const normalized = normalizeIdList(body.sessionIds)
          if (normalized.requested > normalized.ids.length) {
            trace('delete', 'limit', `requested=${normalized.requested} accepted=${normalized.ids.length}`)
          }
          const token = typeof body.progressToken === 'string' && body.progressToken.length > 0
            && body.progressToken.length <= 64
            ? body.progressToken
            : null
          let progress = null
          if (token !== null) {
            pruneDeleteProgress()
            progress = { done: 0, total: 0, current: '', finished: false, at: Date.now() }
            deleteProgress.set(token, progress)
          }
          const deleteStartedAt = Date.now()
          try {
            const outcome = await trashSessions(
              ctx,
              normalized.ids,
              request.signal,
              body.includeForks === true,
              progress,
            )
            trace('delete', 'done', `results=${outcome.results.length} ms=${Date.now() - deleteStartedAt}`)
            return jsonResponse({
              ok: true,
              results: outcome.results,
              families: outcome.families,
              limit: {
                max: DELETE_BATCH_LIMIT,
                requested: normalized.requested,
                accepted: normalized.ids.length,
              },
            })
          } finally {
            if (progress) {
              progress.finished = true
              progress.at = Date.now()
            }
          }
        },
      },
      {
        path: DELETE_PROGRESS_PATH,
        label: 'delete-progress',
        handler: async (request) => {
          const body = await readJsonBody(request)
          const token = typeof body.token === 'string' ? body.token : ''
          pruneDeleteProgress()
          const entry = token !== '' ? deleteProgress.get(token) : undefined
          return jsonResponse({
            ok: true,
            progress: entry
              ? {
                  done: entry.done,
                  total: entry.total,
                  current: entry.current,
                  finished: entry.finished === true,
                }
              : null,
          })
        },
      },
      {
        path: TRASH_LIST_PATH,
        label: 'trash-list',
        handler: async () => {
          const workspaces = listWorkspacesSafe(ctx.get('workspaceRegistry'))
          const infoById = buildWorkspaceIdInfoMap(workspaces)
          const entries = readTrashEntries()
            .map((entry) => decorateTrashEntry(entry, workspaces, infoById))
          return jsonResponse({ ok: true, entries })
        },
      },
      {
        path: TRASH_RESTORE_PATH,
        label: 'trash-restore',
        handler: async (request) => {
          const body = await readJsonBody(request)
          const results = await restoreTrashEntries(ctx, body.entryNames, request.signal, {
            cancelPurgeOnly: body.cancelPurgeOnly === true,
          })
          return jsonResponse({ ok: true, results })
        },
      },
      {
        path: PURGE_PREFLIGHT_PATH,
        label: 'purge-preflight',
        handler: async (request) => {
          const body = await readJsonBody(request)
          return jsonResponse({ ok: true, ...buildPurgeAttachmentReport(body.entryNames) })
        },
      },
      {
        path: TRASH_PURGE_PATH,
        label: 'trash-purge',
        handler: async (request) => {
          const body = await readJsonBody(request)
          const outcome = await purgeTrashEntries(body.entryNames)
          return jsonResponse({ ok: true, results: outcome.results, attachments: outcome.attachments })
        },
      },
      {
        path: ORPHANS_PATH,
        label: 'orphans',
        handler: async () => jsonResponse({ ok: true, ...buildOrphanReport() }),
      },
      {
        path: ORPHANS_CLEANUP_PATH,
        label: 'orphans-cleanup',
        handler: async (request) => {
          const body = await readJsonBody(request)
          return jsonResponse({ ok: true, ...cleanupOrphans(body.hashes) })
        },
      },
      {
        path: LOGS_PATH,
        label: 'logs',
        handler: async (request) => {
          const body = await readJsonBody(request)
          return jsonResponse({ ok: true, entries: readOperations(body.limit) })
        },
      },
      {
        path: LOGS_CLEAR_PATH,
        label: 'logs-clear',
        handler: async () => {
          clearOperations()
          trace('logs', 'cleared', '')
          return jsonResponse({ ok: true })
        },
      },
      {
        path: LOGS_DELETE_PATH,
        label: 'logs-delete',
        handler: async (request) => {
          const body = await readJsonBody(request)
          const removed = deleteOperations(body.ids)
          trace('logs', 'deleted', `rows=${removed}`)
          return jsonResponse({ ok: true, removed })
        },
      },
      {
        path: WORKSPACE_BROWSE_PATH,
        label: 'workspace-browse',
        handler: async (request) => {
          const body = await readJsonBody(request)
          const target = typeof body.path === 'string' && body.path.trim() !== ''
            ? body.path.trim()
            : ''
          if (target === '') throw new Error('请提供一个目录路径')
          const root = typeof body.root === 'string' ? body.root.trim() : ''
          return jsonResponse({ ok: true, ...listDirectoryLevel(target, root) })
        },
      },
      {
        path: WORKSPACE_PREFLIGHT_PATH,
        label: 'workspace-preflight',
        handler: async (request) => {
          const body = await readJsonBody(request)
          const normalized = normalizeIdList(body.sessionIds, EXPORT_BATCH_LIMIT)
          const backup = await collectWorkspaceBackup(ctx, normalized.ids, body.excludePaths)
          const workspaces = backup.workspaces.map((workspace) => ({
            workspaceId: workspace.workspaceId,
            title: workspace.title,
            path: workspace.path,
            fileCount: workspace.files.length,
            bytes: workspace.totalBytes,
            truncated: workspace.truncated === true,
            excludedPathsHit: workspace.excludedPathsHit ?? 0,
            skippedLinks: workspace.skippedLinks ?? 0,
            unavailable: workspace.unavailable === true,
          }))
          return jsonResponse({
            ok: true,
            totalFiles: workspaces.reduce((sum, item) => sum + item.fileCount, 0),
            totalBytes: workspaces.reduce((sum, item) => sum + item.bytes, 0),
            truncated: workspaces.some((item) => item.truncated === true),
            skippedLinks: backup.skippedLinks ?? 0,
            unmatched: backup.unmatched,
            // Same batch bound the export applies; the Client warns when the
            // selection is larger, because the preview only covers the head.
            limit: {
              max: EXPORT_BATCH_LIMIT,
              requested: normalized.requested,
              accepted: normalized.ids.length,
            },
            // Echo the normalized picked paths so the Client can show what the
            // Host actually applied.
            excludePaths: backup.excludePaths,
            workspaces,
            // Chat attachments travel with the package; report their number and
            // size so the dialog can offer the switch before the export runs.
            attachments: previewSessionAttachments(normalized.ids),
          })
        },
      },
      {
        path: EXPORT_PATH,
        label: 'export',
        handler: async (request) => {
          const body = await readJsonBody(request)
          const result = await exportSessions(ctx, body.sessionIds, request.signal, {
            targetDir: typeof body.targetDir === 'string' ? body.targetDir : undefined,
            createDir: body.createDir === true,
            includeWorkspaceFiles: body.includeWorkspaceFiles === true,
            // Defaults to on: a package without its attachment objects produces
            // a session that cannot run a turn on the receiving machine.
            includeAttachments: body.includeAttachments !== false,
            excludePaths: body.excludePaths,
          })
          return jsonResponse({ ok: true, ...result })
        },
      },
      {
        path: IMPORT_LIST_PATH,
        label: 'import-list',
        handler: async (request) => {
          const body = await readJsonBody(request)
          const listing = listImportCandidates(body.dir)
          return jsonResponse({ ok: true, ...listing })
        },
      },
      {
        path: IMPORT_PREFLIGHT_PATH,
        label: 'import-preflight',
        handler: async (request) => {
          const body = await readJsonBody(request)
          const report = await inspectImport(ctx, body.path)
          return jsonResponse({ ok: true, report })
        },
      },
      {
        path: IMPORT_RUN_PATH,
        label: 'import-run',
        handler: async (request) => {
          const body = await readJsonBody(request)
          const outcome = await importPackage(ctx, body.path, body.mapping, {
            workspaceConflict: body.workspaceConflict,
            // Defaults to on: an unusable reference makes the whole imported
            // session fail every turn instead of just one message.
            degradeMissingAttachments: body.degradeMissingAttachments !== false,
          })
          return jsonResponse({ ok: true, ...outcome })
        },
      },
    ]

    for (const route of routes) {
      ctx.effect(() => register({
        path: route.path,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            return await route.handler(request)
          } catch (error) {
            trace('route', route.label, describeError(error))
            // Domain errors may carry their own stable code so the Client can
            // react differently (for example: destination folder missing).
            const code = error && typeof error.code === 'string' && error.code !== ''
              ? error.code
              : `${route.label}-failed`
            return jsonResponse({
              ok: false,
              error: { code, message: describeError(error) },
            }, 500)
          }
        },
      }), `sessions-library: ${route.label} route`)
    }
    trace('boot', 'route', `registered ${routes.length}`)
  })

  // Debug-phase self test: proves which aggregation layers work after a restart
  // without needing the browser to open the page.
  const timer = setTimeout(() => {
    const requestId = 'selftest'
    trace(requestId, 'start', '')
    const signal = new AbortController().signal
    withTimeout(buildSnapshot(ctx, signal, requestId), SELF_TEST_TIMEOUT_MS).then((outcome) => {
      if (outcome.timedOut) {
        trace(requestId, 'end', `timeout>${SELF_TEST_TIMEOUT_MS}ms`)
        return
      }
      if (outcome.error) {
        trace(requestId, 'end', `throw ${describeError(outcome.error)}`)
        return
      }
      const snapshot = outcome.value
      trace(
        requestId,
        'end',
        `ok workspaces=${snapshot.workspaces.length} sessions=${snapshot.counts.total} ` +
          `archived=${snapshot.counts.archived} sources=${JSON.stringify(snapshot.sources)}`,
      )
      writeSnapshotFile(snapshot)
    }).catch((error) => {
      // Without this a throw inside the callback would surface as an unhandled
      // rejection, and Node terminates the process for those: the desktop shell
      // would report a Host crash.
      trace(requestId, 'end', `fail ${describeError(error)}`)
    })
  }, SELF_TEST_DELAY_MS)
  ctx.effect(() => () => clearTimeout(timer), 'sessions-library: self-test')

  // Deferred deletions are queued while the session was still loaded; move them
  // now that no Agent is live.
  const flushTimer = setTimeout(() => {
    flushPendingTrash(ctx).catch((error) => trace('trash', 'deferred-fail', describeError(error)))
  }, 6000)
  ctx.effect(() => () => clearTimeout(flushTimer), 'sessions-library: deferred trash flush')
}

// Test-only surface: the harness needs the internals, but the shipped bundle must
// not expose them. The runner sets the variable before importing this module.
export const __test = process.env.DSH_SESSIONS_LIBRARY_TEST === '1'
  ? {
      decodeSessionLog,
      safeAttachmentName,
      clearReadOnly,
      readPendingTrash,
      writePendingTrash,
      applyPendingTrashOps,
      flushPendingTrash,
      restorePackageAttachments,
      collectSessionAttachmentRefs,
      planAttachmentCleanup,
      runAttachmentCleanup,
      deleteAttachmentObject,
      buildAttachmentOwners,
      sweepPhantomTrashEntries,
      restoreTrashEntries,
      restoreWorkspaceFiles,
      workspaceMainDirectoryOf,
      workspaceOwnershipIsExclusive,
      selectAttachTargets,
      listWorkspacesSafe,
      normalizeBaseline,
      readWorkspaceBaseline,
      inspectImport,
      importPackage,
      projectKey,
      buildOrphanReport,
      cleanupOrphans,
      readZipEntries,
      peekPackageMeta,
      collectDirectoryEntries,
      isAttachmentReadable,
      sessionLogSignature,
      buildPurgeAttachmentReport,
    }
  : null
