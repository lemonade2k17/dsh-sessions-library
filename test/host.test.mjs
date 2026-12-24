/**
 * Host-side regression suite for dsh-sessions-library.
 *
 * Every path lives under a fresh temporary DSH_HOME created before the module
 * is imported (the module captures DSH_HOME at load time); the real ~/.dsh is
 * never opened. Run with `node test/host.test.mjs` or `npm test`.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync, readdirSync, statSync, appendFileSync, symlinkSync, renameSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { deflateRawSync, zstdCompressSync } from 'node:zlib'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const home = mkdtempSync(join(tmpdir(), 'sl-host-test-'))
process.env.DSH_HOME = home
process.env.DSH_SESSIONS_LIBRARY_TEST = '1'

const { __test } = await import('../index.js')
if (!__test) {
  console.error('the module did not expose __test; is DSH_SESSIONS_LIBRARY_TEST set before import?')
  process.exit(1)
}

const {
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
  buildAttachmentOwners,
  restoreTrashEntries,
  restoreWorkspaceFiles,
  workspaceMainDirectoryOf,
  selectAttachTargets,
  listWorkspacesSafe,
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
} = __test

// The whole suite must stay inside the temporary home.
assert.ok(home.toLowerCase().startsWith(tmpdir().toLowerCase()), 'DSH_HOME must be the temporary directory')

const checks = []
function check(name, fn) {
  checks.push({ name, fn })
}

const sessionsRoot = join(home, 'sessions')
const trashRoot = join(home, 'sessions-trash')
const attachmentsRoot = join(home, 'attachments', 'v1')
const objectsDir = join(attachmentsRoot, 'objects')
const filesDir = join(attachmentsRoot, 'file-objects')
const aliasesDir = join(attachmentsRoot, 'files')
for (const dir of [sessionsRoot, trashRoot, objectsDir, filesDir, aliasesDir]) mkdirSync(dir, { recursive: true })

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex')
const frame = (text) => zstdCompressSync(Buffer.from(text, 'utf8'))

/**
 * Compute the CRC-32 the importer expects from a member's real bytes.
 *
 * @param {Buffer} buffer uncompressed member data.
 * @returns {number} the checksum.
 */
function testCrc32(buffer) {
  let value = 0xffffffff
  for (let index = 0; index < buffer.length; index += 1) {
    value ^= buffer[index]
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (0xedb88320 ^ (value >>> 1)) : value >>> 1
    }
  }
  return (value ^ 0xffffffff) >>> 0
}

/**
 * Build a small ZIP archive for the reader tests. `data` is the uncompressed
 * member (used for the CRC), `crc` overrides the checksum to forge a bad one,
 * and `declaredSize` lets a test lie about the inflated length.
 */
function buildTestZip(members) {
  const chunks = []
  const central = []
  let offset = 0
  for (const member of members) {
    const nameBytes = Buffer.from(member.name, 'utf8')
    const method = member.method ?? 8
    const declared = member.declaredSize ?? member.raw.length
    const checksum = Number.isFinite(member.crc) ? member.crc : testCrc32(member.data ?? member.raw)
    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(member.raw.length, 18)
    local.writeUInt32LE(declared, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    nameBytes.copy(local, 30)
    chunks.push(local, member.raw)
    const entry = Buffer.alloc(46 + nameBytes.length)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(method, 10)
    entry.writeUInt32LE(checksum, 16)
    entry.writeUInt32LE(member.raw.length, 20)
    entry.writeUInt32LE(declared, 24)
    entry.writeUInt16LE(nameBytes.length, 28)
    entry.writeUInt32LE(offset, 42)
    nameBytes.copy(entry, 46)
    central.push(entry)
    offset += local.length + member.raw.length
  }
  const directory = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(members.length, 8)
  eocd.writeUInt16LE(members.length, 10)
  eocd.writeUInt32LE(directory.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, directory, eocd])
}

function writeObject(dir, bytes) {
  const hash = sha256(bytes)
  mkdirSync(join(dir, hash.slice(0, 2)), { recursive: true })
  const path = join(dir, hash.slice(0, 2), hash)
  writeFileSync(path, bytes)
  chmodSync(path, 0o444)
  return { hash, path }
}

function attachmentEvent(refs) {
  return JSON.stringify({
    type: 'user',
    content: refs.map((ref) => ({
      type: 'image',
      attachment: { attachmentId: `sha256:${ref.hash}`, name: ref.name, bytes: ref.bytes },
    })),
  }) + '\n'
}

function logFrames(sessionId, refs, extra = []) {
  const header = JSON.stringify({ type: 'session', id: sessionId, cwd: 'C:\\tmp\\project' }) + '\n'
  const frames = [frame(header), frame(attachmentEvent(refs))]
  for (const item of extra) frames.push(item)
  return Buffer.concat(frames)
}

function makeSession(id, buffer, project = '--C-tmp-project--') {
  const dir = join(sessionsRoot, project, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), buffer)
  return dir
}

// --- decodeSessionLog: damage is never reported as a complete scan ----------
check('plain JSONL is still readable as a complete log', () => {
  const outcome = decodeSessionLog(Buffer.from('{"type":"session","id":"x"}\n', 'utf8'))
  assert.equal(outcome.complete, true)
  assert.match(outcome.text, /"type":"session"/)
})

check('a zstd-magic file without a decodable frame is incomplete', () => {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01])
  const outcome = decodeSessionLog(magic)
  assert.equal(outcome.complete, false)
  assert.equal(outcome.text, null)
})

check('a log truncated inside a frame is incomplete', () => {
  const full = logFrames('s', [])
  const outcome = decodeSessionLog(full.subarray(0, full.length - 3))
  assert.equal(outcome.complete, false)
})

// --- safeAttachmentName -----------------------------------------------------
check('traversal names are rejected', () => {
  assert.equal(safeAttachmentName('..\\..\\evil'), null)
  assert.equal(safeAttachmentName('/etc/passwd'), null)
  assert.equal(safeAttachmentName('a\x00b'), null)
})

check('Windows device names are rejected but normal names pass', () => {
  assert.equal(safeAttachmentName('CON'), null)
  assert.equal(safeAttachmentName('nul.png'), null)
  assert.equal(safeAttachmentName('COM1'), null)
  assert.equal(safeAttachmentName('截图 2025-11-25 10.00.00.png'), '截图 2025-11-25 10.00.00.png')
})

// --- import path: name + digest are both enforced ---------------------------
check('restorePackageAttachments rejects a traversal name', () => {
  const bytes = Buffer.from('untracked-bytes', 'utf8')
  const object = writeObject(filesDir, bytes)
  const outcome = restorePackageAttachments([], new Map([[object.hash, {
    hash: object.hash,
    name: '..\\..\\..\\..\\evil.txt',
    bytes: bytes.length,
  }]]))
  assert.equal(outcome.failed, 1)
  assert.equal(outcome.restored, 0)
  assert.equal(existsSync(join(home, 'evil.txt')), false)
})

check('restorePackageAttachments rejects bytes that do not match their name', () => {
  const digest = sha256(Buffer.from('expected', 'utf8'))
  const outcome = restorePackageAttachments([{
    segments: ['v1', 'objects', digest.slice(0, 2), digest],
    data: Buffer.from('different', 'utf8'),
  }], null)
  assert.equal(outcome.failed, 1)
  assert.equal(existsSync(join(objectsDir, digest.slice(0, 2), digest)), false)
})

check('restorePackageAttachments accepts a matching object', () => {
  const bytes = Buffer.from('matching-object', 'utf8')
  const digest = sha256(bytes)
  const outcome = restorePackageAttachments([{
    segments: ['v1', 'objects', digest.slice(0, 2), digest],
    data: bytes,
  }], null)
  assert.equal(outcome.restored, 1)
  assert.equal(existsSync(join(objectsDir, digest.slice(0, 2), digest)), true)
})

// --- owner index and cleanup ------------------------------------------------
const sharedBytes = Buffer.from('shared-image', 'utf8')
const shared = writeObject(objectsDir, sharedBytes)
const uniqueBytes = Buffer.from('unique-image', 'utf8')
const unique = writeObject(objectsDir, uniqueBytes)

const survivorDir = makeSession('session-survivor', logFrames('session-survivor', [{ hash: shared.hash, name: 'pic.png', bytes: sharedBytes.length }]))

check('a healthy survivor keeps a shared object', () => {
  const plan = planAttachmentCleanup([{ sessionId: 'session-purged', refs: new Map([[shared.hash, { hash: shared.hash, name: 'pic.png' }]]) }])
  const run = runAttachmentCleanup(plan)
  assert.equal(plan.shared.length, 1)
  assert.equal(plan.deletable.length, 0)
  assert.equal(run.deleted, 0)
  assert.equal(existsSync(shared.path), true)
})

check('a digest that nobody references is deleted and counted once', () => {
  const plan = planAttachmentCleanup([{ sessionId: 'session-purged', refs: new Map([[unique.hash, { hash: unique.hash, name: 'u.png' }]]) }])
  const run = runAttachmentCleanup(plan)
  assert.equal(run.deleted, 1)
  assert.equal(run.deletedPaths, 1)
  assert.equal(existsSync(unique.path), false)
})

check('a file object plus its alias counts once and removes both paths', () => {
  const bytes = Buffer.from('file-object-bytes', 'utf8')
  const object = writeObject(filesDir, bytes)
  const aliasDir = join(aliasesDir, object.hash.slice(0, 2), object.hash)
  mkdirSync(aliasDir, { recursive: true })
  const aliasPath = join(aliasDir, 'report.pdf')
  writeFileSync(aliasPath, bytes)
  chmodSync(aliasPath, 0o444)
  const run = runAttachmentCleanup(planAttachmentCleanup([
    { sessionId: 'session-purged', refs: new Map([[object.hash, { hash: object.hash, name: 'report.pdf' }]]) },
  ]))
  assert.equal(run.deleted, 1)
  assert.equal(run.deletedPaths, 2)
  assert.equal(existsSync(object.path), false)
  assert.equal(existsSync(aliasPath), false)
})

check('a damaged survivor blocks every attachment deletion', () => {
  const damagedDir = makeSession('session-damaged', logFrames('session-damaged', []))
  const logPath = join(damagedDir, 'session.v4.jsonl.zstd')
  const full = readFileSync(logPath)
  writeFileSync(logPath, full.subarray(0, full.length - 2))
  const health = { incomplete: 0, rootUnreadable: false }
  collectSessionAttachmentRefs(damagedDir, health)
  assert.ok(health.incomplete > 0)
  const candidateBytes = Buffer.from('damaged-candidate', 'utf8')
  const candidate = writeObject(objectsDir, candidateBytes)
  const plan = planAttachmentCleanup([{ sessionId: 'session-purged', refs: new Map([[candidate.hash, { hash: candidate.hash }]]) }])
  assert.equal(plan.indexIncomplete, true)
  assert.equal(plan.deletable.length, 0)
  assert.equal(plan.keptUnverified, 1)
  const run = runAttachmentCleanup(plan)
  assert.equal(run.deleted, 0)
  assert.equal(existsSync(candidate.path), true)
  rmSync(damagedDir, { recursive: true, force: true })
})

// --- orphan attachment cleanup ---------------------------------------------
check('orphan preflight lists only unreferenced objects', () => {
  const orphan = writeObject(objectsDir, Buffer.from('orphan-preflight', 'utf8'))
  const report = buildOrphanReport()
  const hashes = report.candidates.map((candidate) => candidate.hash)
  assert.equal(hashes.includes(orphan.hash), true)
  assert.equal(hashes.includes(shared.hash), false, 'a referenced object must not be listed')
  assert.equal(report.indexIncomplete, false)
})

check('orphan cleanup deletes a verified unreferenced object', () => {
  const orphan = writeObject(objectsDir, Buffer.from('orphan-delete', 'utf8'))
  const outcome = cleanupOrphans([orphan.hash])
  assert.equal(outcome.deleted, 1)
  assert.equal(outcome.deletedPaths, 1)
  assert.equal(existsSync(orphan.path), false)
})

check('orphan cleanup refuses an object a session still references', () => {
  const outcome = cleanupOrphans([shared.hash])
  assert.equal(outcome.skippedShared, 1)
  assert.equal(outcome.deleted, 0)
  assert.equal(existsSync(shared.path), true)
})

check('orphan cleanup reports an unknown digest as missing', () => {
  const outcome = cleanupOrphans(['f'.repeat(64)])
  assert.equal(outcome.missing, 1)
  assert.equal(outcome.deleted, 0)
})

check('orphan cleanup refuses everything while the index is incomplete', () => {
  const dir = makeSession('session-orphan-damaged', logFrames('session-orphan-damaged', []))
  const logPath = join(dir, 'session.v4.jsonl.zstd')
  const full = readFileSync(logPath)
  writeFileSync(logPath, full.subarray(0, full.length - 2))
  const orphan = writeObject(objectsDir, Buffer.from('orphan-blocked', 'utf8'))
  const outcome = cleanupOrphans([orphan.hash])
  assert.equal(outcome.indexIncomplete, true)
  assert.equal(outcome.deleted, 0)
  assert.equal(existsSync(orphan.path), true)
  rmSync(dir, { recursive: true, force: true })
})

check('orphan cleanup keeps an object whose bytes do not match its name', () => {
  const bytes = Buffer.from('tampered-bytes', 'utf8')
  const digest = sha256(bytes)
  const shard = digest.slice(0, 2)
  mkdirSync(join(objectsDir, shard), { recursive: true })
  const path = join(objectsDir, shard, digest)
  writeFileSync(path, Buffer.from('different-bytes', 'utf8'))
  const outcome = cleanupOrphans([digest])
  assert.equal(outcome.deleted, 0)
  assert.equal(outcome.skippedUnverified, 1)
  assert.equal(existsSync(path), true)
})

check('orphan cleanup re-checks references before deleting', () => {
  const bytes = Buffer.from('late-reference', 'utf8')
  const orphan = writeObject(objectsDir, bytes)
  // The object is an orphan, then a session starts referencing it afterwards.
  const ref = { hash: orphan.hash, name: 'late.png' }
  makeSession('session-late-ref', logFrames('session-late-ref', [{ hash: orphan.hash, name: 'late.png', bytes: bytes.length }]))
  const outcome = cleanupOrphans([orphan.hash])
  assert.equal(outcome.skippedShared, 1)
  assert.equal(outcome.deleted, 0)
  assert.equal(existsSync(orphan.path), true)
  rmSync(join(sessionsRoot, '--C-tmp-project--', 'session-late-ref'), { recursive: true, force: true })
})

check('streaming hash handles a multi-chunk object', () => {
  const bytes = Buffer.allocUnsafe(2.5 * 1024 * 1024)
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 31) & 0xff
  const orphan = writeObject(objectsDir, bytes)
  const outcome = cleanupOrphans([orphan.hash])
  assert.equal(outcome.deleted, 1)
  assert.equal(existsSync(orphan.path), false)
})

check('an object above the old size cap is hashed and deleted', () => {
  const bytes = Buffer.alloc(9 * 1024 * 1024, 9)
  const orphan = writeObject(objectsDir, bytes)
  const report = buildOrphanReport()
  const candidate = report.candidates.find((item) => item.hash === orphan.hash)
  assert.ok(candidate, 'the large object must be listed')
  assert.equal(candidate.verified, true)
  const outcome = cleanupOrphans([orphan.hash])
  assert.equal(outcome.deleted, 1)
  assert.equal(existsSync(orphan.path), false)
})

check('a large object with tampered bytes is kept', () => {
  const bytes = Buffer.alloc(9 * 1024 * 1024, 3)
  const digest = sha256(bytes)
  const shard = digest.slice(0, 2)
  mkdirSync(join(objectsDir, shard), { recursive: true })
  const path = join(objectsDir, shard, digest)
  const tampered = Buffer.alloc(9 * 1024 * 1024, 4)
  writeFileSync(path, tampered)
  chmodSync(path, 0o444)
  const outcome = cleanupOrphans([digest])
  assert.equal(outcome.deleted, 0)
  assert.equal(outcome.skippedUnverified, 1)
  assert.equal(existsSync(path), true)
})

check('the preflight verifies a bounded batch and defers the rest', () => {
  for (let index = 0; index < 205; index += 1) {
    writeObject(objectsDir, Buffer.from(`bulk-orphan-${index}`, 'utf8'))
  }
  const report = buildOrphanReport()
  assert.ok(report.verifiedCount >= 1)
  assert.ok(report.deferredCount >= 5)
  assert.equal(report.verifiedCount + report.unverifiedCount <= 200, true)
  assert.equal(
    report.verifiedCount + report.unverifiedCount + report.deferredCount,
    report.orphanCount,
  )
  const deferred = report.candidates.find((item) => item.deferred === true)
  assert.ok(deferred, 'the deferred part must be reported')
  assert.equal(deferred.verified, false)
  const deferredPath = join(objectsDir, deferred.hash.slice(0, 2), deferred.hash)
  assert.equal(existsSync(deferredPath), true)
  const verified = report.candidates.find((item) => item.verified === true)
  assert.ok(verified)
  cleanupOrphans([verified.hash])
  assert.equal(existsSync(join(objectsDir, verified.hash.slice(0, 2), verified.hash)), false)
  // Deleting the verified batch must leave the deferred object untouched.
  assert.equal(existsSync(deferredPath), true)
})

// --- owner index cache ------------------------------------------------------
check('the owner index caches complete scans and reuses them', () => {
  const beforeCache = sanitizeCache()
  const first = buildAttachmentOwners(new Set())
  const cacheFile = join(home, 'cache', 'sessions-library', 'attachment-index.json')
  assert.equal(existsSync(cacheFile), true)
  const cacheBytes = readFileSync(cacheFile, 'utf8')
  const second = buildAttachmentOwners(new Set())
  assert.equal(second.size, first.size)
  assert.equal(readFileSync(cacheFile, 'utf8').length, cacheBytes.length)
  assert.equal(beforeCache, true)
})

check('appending to a log invalidates its cache entry', () => {
  const before = buildAttachmentOwners(new Set())
  const extraBytes = Buffer.from('appended-image', 'utf8')
  const extra = writeObject(objectsDir, extraBytes)
  const logPath = join(survivorDir, 'session.v4.jsonl.zstd')
  appendFileSync(logPath, frame(attachmentEvent([{ hash: extra.hash, name: 'new.png', bytes: extraBytes.length }])))
  const after = buildAttachmentOwners(new Set())
  assert.equal(after.has(extra.hash), true)
  assert.equal(after.has(extra.hash) && !before.has(extra.hash), true)
})

// --- pending queue: merge writes and phantom sweep --------------------------
check('queue changes merge instead of overwriting a concurrent update', () => {
  writePendingTrash({ concurrent: { requestedAt: 1 } })
  writePendingTrash({ concurrent: { requestedAt: 1 }, mine: { requestedAt: 2 } })
  const ops = new Map([['mine', null], ['newer', { requestedAt: 3 }]])
  assert.equal(applyPendingTrashOps(ops), true)
  const latest = readPendingTrash()
  assert.equal(latest.concurrent !== undefined, true, 'a concurrent record must survive')
  assert.equal(latest.mine, undefined)
  assert.equal(latest.newer !== undefined, true)
  writePendingTrash({})
})

check('a session directory without a log does not degrade the index', () => {
  // A brand new session has no log yet; it references nothing, so it must not
  // flip the owner index to "incomplete" and block attachment cleanup forever.
  mkdirSync(join(sessionsRoot, '--C-empty--', 'session-empty'), { recursive: true })
  const health = { incomplete: 0, rootUnreadable: false }
  buildAttachmentOwners(new Set(), health)
  assert.equal(health.incomplete, 0)
})

check('a corrupt queue is preserved next to itself', () => {
  const queueFile = join(home, 'sessions-library', 'pending-trash.json')
  mkdirSync(join(home, 'sessions-library'), { recursive: true })
  writeFileSync(queueFile, '{not json')
  const items = readPendingTrash()
  assert.deepEqual(items, {})
  const leftovers = readdirSync(join(home, 'sessions-library')).filter((name) => name.startsWith('pending-trash.json.corrupt-'))
  assert.ok(leftovers.length >= 1)
  rmSync(queueFile, { force: true })
  for (const name of leftovers) rmSync(join(home, 'sessions-library', name), { force: true })
})

check('flush skips a session that reports itself as loaded', async () => {
  const id = 'session-live'
  const dir = makeSession(id, logFrames(id, []))
  writePendingTrash({ [id]: { requestedAt: 1, workspaces: [], wasArchived: false } })
  const agents = { get: (sessionId) => (sessionId === id ? { id } : undefined) }
  await flushPendingTrash({ get: (name) => (name === 'agents' ? agents : undefined) })
  assert.equal(existsSync(dir), true)
  assert.equal(readPendingTrash()[id] !== undefined, true)
  writePendingTrash({})
})

check('flush writes the manifest before moving the session', async () => {
  const id = 'session-move'
  const dir = makeSession(id, logFrames(id, []))
  writePendingTrash({ [id]: { requestedAt: 1, workspaces: [], wasArchived: false } })
  await flushPendingTrash({ get: () => undefined })
  const entries = readdirSync(trashRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  const moved = entries.find((entry) => existsSync(join(trashRoot, entry.name, 'session')))
  assert.ok(moved, 'the session must land in the bin')
  const manifest = JSON.parse(readFileSync(join(trashRoot, moved.name, 'manifest.json'), 'utf8'))
  assert.equal(manifest.id, id)
  assert.equal(existsSync(dir), false)
  assert.equal(readPendingTrash()[id], undefined)
})

check('flush removes a phantom entry that has no session directory', async () => {
  const id = 'session-phantom'
  makeSession(id, logFrames(id, []))
  writePendingTrash({ [id]: { requestedAt: 1, workspaces: [], wasArchived: false } })
  const phantomDir = join(trashRoot, '1700000000000-phantom')
  mkdirSync(phantomDir, { recursive: true })
  writeFileSync(join(phantomDir, 'manifest.json'), JSON.stringify({ id, title: 'phantom' }))
  await flushPendingTrash({ get: () => undefined })
  assert.equal(existsSync(phantomDir), false)
})

check('flush leaves an entry that still holds its session alone', async () => {
  const id = 'session-kept'
  const entryDir = join(trashRoot, '1700000000001-kept')
  mkdirSync(join(entryDir, 'session'), { recursive: true })
  writeFileSync(join(entryDir, 'manifest.json'), JSON.stringify({ id, title: 'kept' }))
  writePendingTrash({ [id]: { requestedAt: 1, workspaces: [], wasArchived: false } })
  await flushPendingTrash({ get: () => undefined })
  assert.equal(existsSync(entryDir), true)
  writePendingTrash({})
})


// --- 0.7.1 additions --------------------------------------------------------
check('workspace restore writes normally when no link is in the way', () => {
  const workspaceRoot = join(home, 'workspace-ok')
  mkdirSync(workspaceRoot, { recursive: true })
  const outcome = restoreWorkspaceFiles(
    new Map([['src', [{ segments: ['notes', 'a.txt'], data: Buffer.from('hello') }]]]),
    { src: 'w1' },
    { get: () => ({ path: workspaceRoot }) },
    { mode: 'overwrite' },
  )
  assert.equal(outcome.failed, 0)
  assert.equal(outcome.restored, 1)
  assert.equal(readFileSync(join(workspaceRoot, 'notes', 'a.txt'), 'utf8'), 'hello')
})

check('workspace restore refuses to write through a junction or symlink', () => {
  const outside = join(home, 'outside')
  const workspaceRoot = join(home, 'workspace-linked')
  mkdirSync(outside, { recursive: true })
  mkdirSync(workspaceRoot, { recursive: true })
  symlinkSync(outside, join(workspaceRoot, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const outcome = restoreWorkspaceFiles(
    new Map([['src', [{ segments: ['linked', 'evil.txt'], data: Buffer.from('payload') }]]]),
    { src: 'w1' },
    { get: () => ({ path: workspaceRoot }) },
    { mode: 'overwrite' },
  )
  assert.equal(outcome.failed, 1)
  assert.equal(existsSync(join(outside, 'evil.txt')), false)
})

check('restore of a queued session drops the queue record on success', async () => {
  const id = 'session-queued-restore'
  writePendingTrash({ [id]: { requestedAt: 1, familyRoot: id, role: 'root', workspaces: [], wasArchived: false } })
  const registry = { unarchiveSession: async () => {} }
  const results = await restoreTrashEntries({ get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }, ['pending:' + id], undefined, {})
  assert.equal(results[0].status, 'restored')
  assert.equal(readPendingTrash()[id], undefined)
})

check('a failed un-archive keeps the record but drops the purge intent', async () => {
  const id = 'session-queued-failed'
  writePendingTrash({ [id]: { requestedAt: 1, familyRoot: id, role: 'root', purge: true, workspaces: [], wasArchived: false } })
  const registry = { unarchiveSession: async () => { throw new Error('nope') } }
  const results = await restoreTrashEntries({ get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }, ['pending:' + id], undefined, {})
  assert.equal(results[0].status, 'failed')
  const kept = readPendingTrash()[id]
  assert.ok(kept, 'the record must stay retryable')
  assert.equal(kept.purge === true, false)
  writePendingTrash({})
})

check('clearReadOnly preserves permission bits on POSIX', () => {
  const file = join(home, 'chmod-probe.bin')
  writeFileSync(file, Buffer.from('x'))
  chmodSync(file, 0o444)
  clearReadOnly(file)
  const mode = statSync(file).mode & 0o777
  if (process.platform === 'win32') {
    assert.equal(mode, 0o666)
  } else {
    assert.equal(mode & 0o200, 0o200)
    assert.equal(mode & 0o044, 0o044)
  }
})

check('an attachment member without a verifiable layout is refused', () => {
  const outcome = restorePackageAttachments([{ segments: ['v1', 'mystery', 'x'], data: Buffer.from('x') }], null)
  assert.equal(outcome.failed, 1)
  assert.equal(outcome.restored, 0)
})

// --- 0.7.7 additions --------------------------------------------------------

check('a corrupt queue refuses merged writes instead of dropping records', () => {
  const queueFile = join(home, 'sessions-library', 'pending-trash.json')
  mkdirSync(join(home, 'sessions-library'), { recursive: true })
  writeFileSync(queueFile, '{broken json')
  const changed = applyPendingTrashOps(new Map([['replacement', { requestedAt: 5 }]]))
  assert.equal(changed, false)
  assert.equal(readFileSync(queueFile, 'utf8'), '{broken json')
  rmSync(queueFile, { force: true })
  for (const name of readdirSync(join(home, 'sessions-library')).filter((entry) => entry.startsWith('pending-trash.json.corrupt-'))) {
    rmSync(join(home, 'sessions-library', name), { force: true })
  }
})

check('an unreadable trash root blocks orphan cleanup', () => {
  const orphan = writeObject(objectsDir, Buffer.from('trash-root-orphan', 'utf8'))
  const aside = join(home, 'sessions-trash-aside')
  renameSync(trashRoot, aside)
  writeFileSync(trashRoot, 'not a directory')
  try {
    const report = buildOrphanReport()
    assert.equal(report.indexIncomplete, true)
    const outcome = cleanupOrphans([orphan.hash])
    assert.equal(outcome.indexIncomplete, true)
    assert.equal(outcome.deleted, 0)
    assert.equal(existsSync(orphan.path), true)
  } finally {
    rmSync(trashRoot, { force: true })
    renameSync(aside, trashRoot)
  }
})

check('flush re-checks the queue after awaits and leaves a restored session in place', async () => {
  const id = 'session-queued-race'
  const dir = makeSession(id, logFrames(id, []))
  writePendingTrash({ [id]: { requestedAt: 1, workspaces: [], wasArchived: false } })
  const registry = {
    list: () => [],
    unarchiveSession: async () => { writePendingTrash({}) },
  }
  await flushPendingTrash({ get: (name) => (name === 'workspaceRegistry' ? registry : undefined) })
  assert.equal(existsSync(dir), true, 'the restored session must stay in the live store')
  assert.equal(readPendingTrash()[id], undefined)
  rmSync(dir, { recursive: true, force: true })
})

check('flush keeps a queue record that changed while it was waiting', async () => {
  const id = 'session-queued-race2'
  const dir = makeSession(id, logFrames(id, []))
  const initial = { requestedAt: 1, workspaces: [], wasArchived: false }
  writePendingTrash({ [id]: initial })
  const registry = {
    list: () => [],
    unarchiveSession: async () => {
      writePendingTrash({ [id]: { ...initial, purge: true, purgeRequestedAt: 2 } })
    },
  }
  await flushPendingTrash({ get: (name) => (name === 'workspaceRegistry' ? registry : undefined) })
  assert.equal(existsSync(dir), true)
  const after = readPendingTrash()[id]
  assert.ok(after, 'the concurrently rewritten record must survive')
  assert.equal(after.purge, true)
  writePendingTrash({})
  rmSync(dir, { recursive: true, force: true })
})

check('a normal deflated ZIP member still reads', () => {
  const data = Buffer.from('hello zip', 'utf8')
  const zip = buildTestZip([{ name: 'a.txt', raw: deflateRawSync(data), declaredSize: data.length, data }])
  const entries = readZipEntries(zip)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].name, 'a.txt')
  assert.equal(entries[0].data.toString('utf8'), 'hello zip')
})

check('a deflate bomb is stopped at the output cap, not allocated first', () => {
  const data = Buffer.alloc(5 * 1024 * 1024, 0x41)
  const zip = buildTestZip([{ name: 'manifest.json', raw: deflateRawSync(data), declaredSize: 64, method: 8, crc: 0 }])
  assert.throws(
    () => readZipEntries(zip, { unpackedLimit: 4096, residentLimit: 4096 }),
    /包解压后体积超过上限（解压已提前停止）/,
  )
  const bombPath = join(home, 'manifest-bomb.zip')
  writeFileSync(bombPath, zip)
  const meta = peekPackageMeta(bombPath)
  assert.equal(meta.valid, false)
  assert.match(meta.reason, /包内文件过大（解压已提前停止）/)
  rmSync(bombPath, { force: true })
})

check('session export walk skips links and checks the budget before reading', () => {
  const root = join(home, 'export-walk')
  const outside = join(home, 'export-outside')
  mkdirSync(root, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(root, 'ok.txt'), 'ok')
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  symlinkSync(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const entries = []
  const used = collectDirectoryEntries(root, 'sessions/s1', entries, 1024 * 1024)
  assert.equal(used, 2)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].name, 'sessions/s1/ok.txt')
  assert.equal(entries.some((entry) => entry.name.includes('secret')), false)
  writeFileSync(join(root, 'big.bin'), Buffer.alloc(2048, 7))
  assert.throws(() => collectDirectoryEntries(root, 'sessions/s2', [], 1024), /超过体积上限/)
})

check('a cache entry with malformed digests is discarded and rescanned', () => {
  const baseline = buildAttachmentOwners(new Set())
  const cacheFile = join(home, 'cache', 'sessions-library', 'attachment-index.json')
  const cache = JSON.parse(readFileSync(cacheFile, 'utf8'))
  assert.equal(cache.version, 1)
  const key = Object.keys(cache.sessions).find((name) => (
    Array.isArray(cache.sessions[name].digests) && cache.sessions[name].digests.length > 0
  ))
  assert.ok(key, 'the cache must contain at least one scanned session')
  const original = cache.sessions[key].digests[0]
  assert.equal(baseline.has(original), true)
  const invalidDigest = 'z'.repeat(64)
  cache.sessions[key] = { signature: cache.sessions[key].signature, digests: [invalidDigest] }
  writeFileSync(cacheFile, JSON.stringify(cache))
  const after = buildAttachmentOwners(new Set())
  assert.equal(after.has(invalidDigest), false, 'an invalid cached digest must not become an owner key')
  assert.equal(after.has(original), true, 'the damaged entry must be rescanned, not trusted')
})

check('a malformed JSONL line mentioning an attachment makes the scan incomplete', () => {
  const id = 'session-bad-jsonl'
  const digest = sha256(Buffer.from('bad-jsonl-owner', 'utf8'))
  const header = JSON.stringify({ type: 'session', id, cwd: 'C:\\tmp\\project' }) + '\n'
  const broken = '{"type":"user","attachmentId":"sha256:' + digest + '","name":"lost.png"'
  const dir = makeSession(id, Buffer.concat([frame(header), frame(broken + '\n')]))
  const health = { incomplete: 0, rootUnreadable: false }
  collectSessionAttachmentRefs(dir, health)
  assert.ok(health.incomplete > 0, 'a broken attachment line must mark the scan incomplete')
  rmSync(dir, { recursive: true, force: true })
})

check('a restore that cannot clear a queued purge says so instead of claiming it was cancelled', async () => {
  const id = 'session-restore-queue-fail'
  writePendingTrash({ [id]: { requestedAt: 1, familyRoot: id, role: 'root', purge: true, workspaces: [], wasArchived: false } })
  const queueFile = join(home, 'sessions-library', 'pending-trash.json')
  const registry = {
    unarchiveSession: async () => { writeFileSync(queueFile, '{broken json') },
  }
  const results = await restoreTrashEntries({ get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }, ['pending:' + id], undefined, {})
  assert.equal(results[0].status, 'failed')
  assert.equal(results[0].reason.includes('已取消'), false)
  assert.equal(results[0].reason.includes('仍保留'), true)
  assert.equal(readFileSync(queueFile, 'utf8'), '{broken json')
  rmSync(queueFile, { force: true })
  for (const name of readdirSync(join(home, 'sessions-library')).filter((entry) => entry.startsWith('pending-trash.json.corrupt-'))) {
    rmSync(join(home, 'sessions-library', name), { force: true })
  }
  writePendingTrash({})
})

// --- 0.7.8 additions --------------------------------------------------------

check('restorePackageAttachments replaces a corrupt local object and verifies readability', () => {
  const bytes = Buffer.from('restore-corrupt-image', 'utf8')
  const digest = sha256(bytes)
  const shard = digest.slice(0, 2)
  mkdirSync(join(objectsDir, shard), { recursive: true })
  const path = join(objectsDir, shard, digest)
  writeFileSync(path, Buffer.from('stale-bytes', 'utf8'))
  chmodSync(path, 0o444)
  const ref = { hash: digest, name: null }
  assert.equal(isAttachmentReadable(ref), false, 'existence alone must not count as readable')
  const outcome = restorePackageAttachments([{ segments: ['v1', 'objects', shard, digest], data: bytes }], null)
  assert.equal(outcome.restored, 1)
  assert.equal(outcome.failed, 0)
  assert.deepEqual(outcome.failedHashes, [])
  assert.equal(readFileSync(path).equals(bytes), true)
  assert.equal(isAttachmentReadable(ref), true)
})

check('restorePackageAttachments rebuilds a corrupt alias and reports blocked digests', () => {
  const bytes = Buffer.from('restore-corrupt-alias', 'utf8')
  const object = writeObject(filesDir, bytes)
  const aliasDir = join(aliasesDir, object.hash.slice(0, 2), object.hash)
  mkdirSync(aliasDir, { recursive: true })
  const aliasPath = join(aliasDir, 'report.pdf')
  writeFileSync(aliasPath, Buffer.from('bad alias bytes', 'utf8'))
  chmodSync(aliasPath, 0o444)
  const ref = { hash: object.hash, name: 'report.pdf' }
  assert.equal(isAttachmentReadable(ref), false)
  const aliasOutcome = restorePackageAttachments([], new Map([[object.hash, ref]]))
  assert.equal(aliasOutcome.restored, 1)
  assert.equal(aliasOutcome.failed, 0)
  assert.equal(readFileSync(aliasPath).equals(bytes), true)
  assert.equal(isAttachmentReadable(ref), true)

  // A directory where the image object should go blocks the write; the digest
  // must be reported as failed so the importer can degrade that reference.
  const blockedBytes = Buffer.from('restore-blocked', 'utf8')
  const blockedDigest = sha256(blockedBytes)
  const blockedShard = blockedDigest.slice(0, 2)
  mkdirSync(join(objectsDir, blockedShard), { recursive: true })
  const blockedPath = join(objectsDir, blockedShard, blockedDigest)
  mkdirSync(blockedPath, { recursive: true })
  const blocked = restorePackageAttachments([{ segments: ['v1', 'objects', blockedShard, blockedDigest], data: blockedBytes }], null)
  assert.equal(blocked.failed, 1)
  assert.equal(blocked.failedHashes.includes(blockedDigest), true)
  assert.equal(isAttachmentReadable({ hash: blockedDigest, name: null }), false)
  rmSync(blockedPath, { recursive: true, force: true })
})

check('an incomplete entry scan keeps the purged attachments', () => {
  const candidate = writeObject(objectsDir, Buffer.from('kept-entry-health', 'utf8'))
  const sessions = [{ sessionId: 'session-health-probe', refs: new Map([[candidate.hash, { hash: candidate.hash, name: null, bytes: 22 }]]) }]
  const plan = planAttachmentCleanup(sessions, { incomplete: 1, rootUnreadable: false })
  assert.equal(plan.indexIncomplete, true)
  assert.equal(plan.deletable.length, 0)
  assert.equal(plan.keptUnverified, 1)
  const emptyPlan = planAttachmentCleanup([], { incomplete: 1, rootUnreadable: false })
  assert.equal(emptyPlan.indexIncomplete, true)
  assert.equal(existsSync(candidate.path), true)
})

check('a partially removed attachment is reported as partial, not as unchanged', () => {
  const bytes = Buffer.from('partial-delete-probe', 'utf8')
  const orphan = writeObject(objectsDir, bytes)
  // A directory under the canonical file-objects name makes the second target
  // unverifiable AFTER the image object was already removed: the digest is
  // then failed AND partial (one path gone, one left).
  const blockerDir = join(filesDir, orphan.hash.slice(0, 2), orphan.hash)
  mkdirSync(blockerDir, { recursive: true })
  const outcome = cleanupOrphans([orphan.hash])
  assert.equal(outcome.deleted, 0)
  assert.equal(outcome.failed, 1)
  assert.equal(outcome.partial, 1)
  assert.equal(outcome.deletedPaths, 1)
  assert.equal(outcome.failedPaths, 1)
  assert.equal(existsSync(orphan.path), false)
  assert.equal(existsSync(blockerDir), true)
  rmSync(blockerDir, { recursive: true, force: true })
})

check('an unreadable attachment store marks the orphan report incomplete', () => {
  const orphan = writeObject(objectsDir, Buffer.from('store-unreadable-probe', 'utf8'))
  const aside = join(home, 'objects-aside')
  renameSync(objectsDir, aside)
  writeFileSync(objectsDir, 'not a directory')
  try {
    const report = buildOrphanReport()
    assert.equal(report.indexIncomplete, true)
    assert.equal(report.inventoryIncomplete, true)
    const outcome = cleanupOrphans([orphan.hash])
    assert.equal(outcome.indexIncomplete, true)
    assert.equal(outcome.inventoryIncomplete, true)
    assert.equal(outcome.deleted, 0)
  } finally {
    rmSync(objectsDir, { force: true })
    renameSync(aside, objectsDir)
  }
  assert.equal(existsSync(orphan.path), true)
})

check('an all-failing verification head does not keep later orphans deferred forever', () => {
  const makeTampered = (size, fill) => {
    const realBytes = Buffer.alloc(size, fill)
    const digest = sha256(realBytes)
    mkdirSync(join(objectsDir, digest.slice(0, 2)), { recursive: true })
    const path = join(objectsDir, digest.slice(0, 2), digest)
    writeFileSync(path, Buffer.alloc(size - 1, fill + 1))
    chmodSync(path, 0o444)
    return { digest, path }
  }
  // Own candidates, larger than every earlier leftover: two tampered objects
  // (the would-be all-failing head) and one valid candidate right behind them.
  const badOne = makeTampered(4096, 0x11)
  const badTwo = makeTampered(4095, 0x22)
  const good = writeObject(objectsDir, Buffer.alloc(4090, 0x55))
  try {
    const report = buildOrphanReport({ verifyLimit: 2 })
    assert.ok(report.unverifiedCount >= 2)
    assert.ok(report.verifiedCount >= 1, 'the scan must continue past an all-failing head')
    assert.ok(report.deferredCount >= 1)
    const one = report.candidates.find((candidate) => candidate.hash === badOne.digest)
    const two = report.candidates.find((candidate) => candidate.hash === badTwo.digest)
    const chosen = report.candidates.find((candidate) => candidate.hash === good.hash)
    assert.ok(one, 'the first tampered candidate must be listed')
    assert.ok(two, 'the second tampered candidate must be listed')
    assert.equal(one.verified, false)
    assert.equal(two.verified, false)
    // Both were actually attempted, not deferred: the budget stopped only after
    // the valid candidate behind them had been verified.
    assert.notEqual(one.deferred, true)
    assert.notEqual(two.deferred, true)
    assert.ok(chosen)
    assert.equal(chosen.verified, true)
    // A budget-only regression would defer everything after two failed hashes.
    assert.equal(report.verifiedCount, 1)
  } finally {
    clearReadOnly(badOne.path)
    clearReadOnly(badTwo.path)
    clearReadOnly(good.path)
    rmSync(badOne.path, { force: true })
    rmSync(badTwo.path, { force: true })
    rmSync(good.path, { force: true })
  }
})

check('sessionLogSignature treats an unreadable directory as unknown, not as empty', () => {
  const notDir = join(home, 'signature-not-dir')
  writeFileSync(notDir, 'x')
  assert.equal(sessionLogSignature(notDir), null)
  const emptyDir = join(home, 'signature-empty')
  mkdirSync(emptyDir, { recursive: true })
  assert.equal(sessionLogSignature(emptyDir), '')
})

check('a ZIP member with a wrong CRC is rejected before it is imported', () => {
  const manifest = Buffer.from('{"format":"dsh-sessions-library-export"}', 'utf8')
  const zip = buildTestZip([{
    name: 'manifest.json',
    raw: deflateRawSync(manifest),
    declaredSize: manifest.length,
    data: manifest,
    crc: 0x12345678,
  }])
  assert.throws(() => readZipEntries(zip), /CRC/)
  const badPath = join(home, 'crc-bad.zip')
  writeFileSync(badPath, zip)
  const meta = peekPackageMeta(badPath)
  assert.equal(meta.valid, false)
  assert.match(meta.reason, /CRC/)
  rmSync(badPath, { force: true })
})

check('a purge preview refuses attachment deletion when an entry log is damaged', () => {
  const id = 'purge-health-probe'
  const entryName = '1766000000000-purge-health-probe'
  const entryDir = join(trashRoot, entryName)
  const sessionDir = join(entryDir, 'session')
  mkdirSync(sessionDir, { recursive: true })
  const digest = sha256(Buffer.from('purge-health-owner', 'utf8'))
  const header = JSON.stringify({ type: 'session', id, cwd: 'C:\\tmp\\project' }) + '\n'
  const broken = '{"type":"user","attachmentId":"sha256:' + digest + '","name":"lost.png"'
  // One readable reference plus one broken line: the refs are non-empty while
  // the entry scan is incomplete, so the preview must report the digest as kept.
  writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), Buffer.concat([
    frame(header),
    frame(attachmentEvent([{ hash: digest, name: 'lost.png', bytes: 10 }])),
    frame(broken + '\n'),
  ]))
  writeFileSync(join(entryDir, 'manifest.json'), JSON.stringify({
    id, title: 'probe', role: 'root', familyRoot: id, deletedAt: 1766000000000,
  }))
  const emptyEntryName = '1766000000001-purge-health-empty'
  const emptyEntryDir = join(trashRoot, emptyEntryName)
  mkdirSync(join(emptyEntryDir, 'session'), { recursive: true })
  writeFileSync(join(emptyEntryDir, 'session', 'session.v4.jsonl.zstd'), Buffer.concat([
    frame(header),
    frame(broken + '\n'),
  ]))
  writeFileSync(join(emptyEntryDir, 'manifest.json'), JSON.stringify({
    id: 'purge-health-empty', title: 'empty', role: 'root', familyRoot: 'purge-health-empty', deletedAt: 1766000000001,
  }))
  try {
    const report = buildPurgeAttachmentReport([entryName])
    assert.equal(report.totals.sessions, 1)
    assert.equal(report.totals.referenced, 1)
    assert.equal(report.totals.indexIncomplete, true)
    assert.equal(report.totals.deletable, 0)
    assert.equal(report.totals.keptUnverified, 1)
    // A damaged entry with no readable reference must still be flagged.
    const emptyReport = buildPurgeAttachmentReport([emptyEntryName])
    assert.equal(emptyReport.totals.sessions, 1)
    assert.equal(emptyReport.totals.referenced, 0)
    assert.equal(emptyReport.totals.indexIncomplete, true)
    assert.equal(emptyReport.totals.deletable, 0)
  } finally {
    rmSync(entryDir, { recursive: true, force: true })
    rmSync(emptyEntryDir, { recursive: true, force: true })
  }
})

check('a purge preview reports an unreadable recycle bin as an incomplete index', () => {
  const aside = join(home, 'trash-aside-078')
  renameSync(trashRoot, aside)
  writeFileSync(trashRoot, 'not a directory')
  try {
    const report = buildPurgeAttachmentReport(['whatever'])
    assert.equal(report.totals.sessions, 0)
    assert.equal(report.totals.indexIncomplete, true)
  } finally {
    rmSync(trashRoot, { force: true })
    renameSync(aside, trashRoot)
  }
})

// --- 0.8.0 additions: DSH 0.4 environment-backed workspaces ------------------

/**
 * Build the smallest package the importer accepts for one session.
 *
 * @param {{ zipName: string, sessionId: string, workspaceIds: string[],
 *   workspaces: Array<{ workspaceId: string, title: string, path: string }>,
 *   cwd: string }} options fixture.
 * @returns {{ zipPath: string, tail: Buffer }} written ZIP path and the frame
 *   bytes that follow the session header (kept verbatim by a cwd rewrite).
 */
function buildImportFixture(options) {
  const header = JSON.stringify({
    type: 'session',
    version: 4,
    id: options.sessionId,
    createdAt: 1766000000000,
    cwd: options.cwd,
  }) + '\n'
  // DSH 0.4 records the followed environment in this event. The plugin must
  // carry it as opaque bytes; only the first-frame header cwd is ever rewritten.
  const environmentChange = JSON.stringify({
    type: 'environment/change',
    environmentId: 'env-source-history',
  }) + '\n'
  const tail = Buffer.concat([frame(environmentChange), frame(attachmentEvent([]))])
  const log = Buffer.concat([frame(header), tail])
  const manifest = Buffer.from(JSON.stringify({
    format: 'dsh-sessions-library-export',
    version: 1,
    exportedAt: '2026-12-24T00:00:00.000Z',
    source: { dshHome: 'C:\\source-home', appVersion: '0.4.0-alpha.1' },
    workspaces: options.workspaces,
    sessions: [{
      id: options.sessionId,
      title: 'DSH 0.4 import fixture',
      role: 'root',
      parentSession: null,
      cwd: options.cwd,
      createdAt: 1766000000000,
      formatStatus: 'current',
      archived: false,
      pinned: false,
      workspaceIds: options.workspaceIds,
      projectDirName: '--Z-source--',
      files: ['session.v4.jsonl.zstd'],
    }],
  }), 'utf8')
  const zipPath = join(home, options.zipName)
  writeFileSync(zipPath, buildTestZip([
    {
      name: 'manifest.json',
      raw: deflateRawSync(manifest),
      declaredSize: manifest.length,
      data: manifest,
    },
    {
      name: `sessions/${options.sessionId}/session.v4.jsonl.zstd`,
      raw: deflateRawSync(log),
      declaredSize: log.length,
      data: log,
    },
  ]))
  return { zipPath, tail }
}

check('DSH 0.4 workspace directories resolve through the environment table', () => {
  const root = join(home, 'env-root')
  const resourcesRoot = join(home, 'env-resources-root')
  const registry = {
    environments: {
      mainDirectory(id) {
        if (id === 'env-ok') return root
        if (id === 'env-throws') throw new Error('environment has no main directory')
        return ''
      },
      get(id) {
        if (id === 'env-fallback') {
          return {
            resources: [
              { kind: 'git', path: join(home, 'not-a-directory') },
              { kind: 'dir', path: resourcesRoot },
            ],
          }
        }
        return undefined
      },
    },
  }
  assert.equal(workspaceMainDirectoryOf(registry, { defaultEnvironmentId: 'env-ok' }), root)
  assert.equal(
    workspaceMainDirectoryOf(registry, { path: join(home, 'legacy-root'), defaultEnvironmentId: 'env-ok' }),
    join(home, 'legacy-root'),
  )
  assert.equal(workspaceMainDirectoryOf(registry, { defaultEnvironmentId: 'env-fallback' }), resourcesRoot)
  assert.equal(workspaceMainDirectoryOf(registry, { defaultEnvironmentId: 'env-throws' }), '')
  assert.equal(workspaceMainDirectoryOf(registry, { defaultEnvironmentId: 'env-missing' }), '')
  assert.equal(workspaceMainDirectoryOf(undefined, { defaultEnvironmentId: 'env-ok' }), '')

  const listed = listWorkspacesSafe({
    environments: registry.environments,
    list: () => [
      { id: 'ws-ok', title: 'Env backed', defaultEnvironmentId: 'env-ok', sessionIds: ['s1', 's2'] },
      { id: 'ws-missing', title: 'No env', defaultEnvironmentId: 'env-missing', sessionIds: [] },
    ],
  })
  assert.deepEqual(
    listed.map((workspace) => ({ id: workspace.id, path: workspace.path, title: workspace.title, sessionIds: workspace.sessionIds })),
    [
      { id: 'ws-ok', path: root, title: 'Env backed', sessionIds: ['s1', 's2'] },
      { id: 'ws-missing', path: '', title: 'No env', sessionIds: [] },
    ],
  )
})

check('DSH 0.4 target selection keeps the first workspace while legacy registries keep all', () => {
  const modern = {
    environments: { mainDirectory: () => '' },
    get: (id) => (id === 'gone' ? undefined : { attachSession: async () => {} }),
  }
  const legacy = { get: () => undefined }
  assert.deepEqual(
    selectAttachTargets(modern, ['w1', 'w2', 'w1', '']),
    { targets: ['w1'], dropped: ['w2'], unavailable: [] },
  )
  assert.deepEqual(selectAttachTargets(modern, ['w1']), { targets: ['w1'], dropped: [], unavailable: [] })
  assert.deepEqual(selectAttachTargets(modern, []), { targets: [], dropped: [], unavailable: [] })
  assert.deepEqual(
    selectAttachTargets(modern, ['gone', 'w2', 'w3']),
    { targets: ['w2'], dropped: ['w3'], unavailable: ['gone'] },
  )
  assert.deepEqual(selectAttachTargets(modern, ['gone']), { targets: [], dropped: [], unavailable: ['gone'] })
  assert.deepEqual(
    selectAttachTargets(legacy, ['w1', 'w2']),
    { targets: ['w1', 'w2'], dropped: [], unavailable: [] },
  )
  assert.deepEqual(
    selectAttachTargets(undefined, ['w1', 'w2']),
    { targets: ['w1', 'w2'], dropped: [], unavailable: [] },
  )
})

check('the DSH 0.4 registry fallback resolves main directories and keeps archive/pin sets', async () => {
  const root = join(home, 'ws-registry-v3')
  const storageDir = join(home, 'storages')
  const workspaceFile = join(storageDir, 'workspace.json')
  mkdirSync(storageDir, { recursive: true })
  let previous = null
  try {
    previous = readFileSync(workspaceFile)
  } catch {
    previous = null
  }
  writeFileSync(workspaceFile, JSON.stringify({
    unit: { name: 'workspace', version: 3 },
    global: { workspaceIds: ['ws-v3'], archivedSessionIds: ['archived-v3'], pinnedSessionIds: ['pinned-v3'] },
    tables: { workspaces: {}, environments: {} },
  }))
  try {
    const registry = {
      environments: { mainDirectory: (id) => (id === 'env-v3' ? root : '') },
      list: () => [
        { id: 'ws-v3', title: 'Env workspace', defaultEnvironmentId: 'env-v3', sessionIds: ['session-v3'] },
      ],
    }
    const outcome = await readWorkspaceBaseline(
      { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) },
      'host-test-registry-v3',
    )
    assert.equal(outcome.source, 'registry')
    assert.deepEqual(outcome.baseline.items, [{
      workspaceId: 'ws-v3',
      path: root,
      title: 'Env workspace',
      sessionIds: ['session-v3'],
    }])
    assert.deepEqual(outcome.baseline.archivedSessionIds, ['archived-v3'])
    assert.deepEqual(outcome.baseline.pinnedSessionIds, ['pinned-v3'])
  } finally {
    if (previous === null) rmSync(workspaceFile, { force: true })
    else writeFileSync(workspaceFile, previous)
  }
})

check('a DSH 0.4 follow baseline fills missing paths from its environments table', async () => {
  const followRoot = join(home, 'ws-follow-env')
  const explicitRoot = join(home, 'ws-follow-explicit')
  const controller = {
    async *follow() {
      yield {
        type: 'baseline',
        value: {
          items: [
            {
              workspaceId: 'ws-follow',
              defaultEnvironmentId: 'env-follow',
              title: 'Follow env',
              sessionIds: ['session-follow'],
            },
            {
              workspaceId: 'ws-explicit',
              path: explicitRoot,
              defaultEnvironmentId: 'env-follow',
              title: 'Explicit path',
              sessionIds: [],
            },
          ],
          environments: [{
            environmentId: 'env-follow',
            resources: [
              { kind: 'git', path: join(home, 'ignored-git-resource') },
              { kind: 'dir', path: followRoot },
            ],
          }],
          archivedSessionIds: ['archived-follow'],
          pinnedSessionIds: ['pinned-follow'],
        },
      }
    },
  }
  const outcome = await readWorkspaceBaseline(
    { get: (name) => (name === 'workspaceController' ? controller : undefined) },
    'host-test-follow-v3',
  )
  assert.equal(outcome.source, 'follow')
  assert.deepEqual(outcome.baseline.items, [
    { workspaceId: 'ws-follow', path: followRoot, title: 'Follow env', sessionIds: ['session-follow'] },
    { workspaceId: 'ws-explicit', path: explicitRoot, title: 'Explicit path', sessionIds: [] },
  ])
  assert.deepEqual(outcome.baseline.archivedSessionIds, ['archived-follow'])
  assert.deepEqual(outcome.baseline.pinnedSessionIds, ['pinned-follow'])
})

check('workspace restore writes into the DSH 0.4 environment main directory', () => {
  const root = join(home, 'ws-restore-v3')
  mkdirSync(root, { recursive: true })
  const registry = {
    environments: { mainDirectory: (id) => (id === 'env-restore' ? root : '') },
    get: (id) => (id === 'ws-restore'
      ? { id: 'ws-restore', title: 'Restore env', defaultEnvironmentId: 'env-restore', sessionIds: [] }
      : undefined),
  }
  const outcome = restoreWorkspaceFiles(
    new Map([['src', [{ segments: ['notes', 'v3.txt'], data: Buffer.from('from v3') }]]]),
    { src: 'ws-restore' },
    registry,
    { mode: 'overwrite' },
  )
  assert.equal(outcome.failed, 0)
  assert.equal(outcome.restored, 1)
  assert.equal(outcome.workspaces[0].status, 'restored')
  assert.equal(readFileSync(join(root, 'notes', 'v3.txt'), 'utf8'), 'from v3')
})

check('import inspection maps a package workspace to a DSH 0.4 environment directory', async () => {
  const root = join(home, 'ws-inspect-v3')
  mkdirSync(root, { recursive: true })
  const registry = {
    environments: { mainDirectory: (id) => (id === 'env-shared' ? root : '') },
    list: () => [
      { id: 'ws-first', title: 'First at root', defaultEnvironmentId: 'env-shared', sessionIds: [] },
      { id: 'ws-second', title: 'Second at root', defaultEnvironmentId: 'env-shared', sessionIds: [] },
    ],
  }
  const { zipPath } = buildImportFixture({
    zipName: 'ws-inspect-v3.zip',
    sessionId: 'host-test-v3-inspect',
    workspaceIds: ['source-ws'],
    workspaces: [{ workspaceId: 'source-ws', title: 'Source', path: root }],
    cwd: 'Z:\\source-project',
  })
  const report = await inspectImport(
    { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) },
    zipPath,
  )
  assert.deepEqual(report.localWorkspaces, [
    { workspaceId: 'ws-first', path: root, title: 'First at root' },
    { workspaceId: 'ws-second', path: root, title: 'Second at root' },
  ])
  assert.equal(report.workspaces[0].suggestedTargetId, 'ws-first')
  assert.equal(report.counts.importable, 1)
})

check('importing into DSH 0.4 rewrites cwd to the env directory and attaches only the first target', async () => {
  const rootA = join(home, 'ws-import-v3-a')
  const rootB = join(home, 'ws-import-v3-b')
  mkdirSync(rootA, { recursive: true })
  mkdirSync(rootB, { recursive: true })
  const envDirs = new Map([['env-a', rootA], ['env-b', rootB]])
  const workspaces = []
  const owners = new Map()
  const attachCalls = []
  const addWorkspace = (id, envId, title) => {
    const workspace = {
      id,
      title,
      defaultEnvironmentId: envId,
      sessionIds: [],
      attachSession: async (sessionId) => {
        const owner = owners.get(sessionId)
        if (owner !== undefined && owner !== id) {
          throw new Error(`WorkspaceSessionOwnedError: ${sessionId} is already owned by ${owner}`)
        }
        owners.set(sessionId, id)
        if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId)
        attachCalls.push(`${id}:${sessionId}`)
      },
      detachSession: async (sessionId) => {
        if (owners.get(sessionId) === id) owners.delete(sessionId)
      },
    }
    workspaces.push(workspace)
  }
  addWorkspace('ws-import-a', 'env-a', 'Import A')
  addWorkspace('ws-import-b', 'env-b', 'Import B')
  const registry = {
    environments: { mainDirectory: (id) => envDirs.get(id) ?? '' },
    list: () => workspaces,
    get: (id) => workspaces.find((workspace) => workspace.id === id),
    unarchiveSession: async () => {},
    pinSession: async () => {},
  }
  const sessionId = 'host-test-v3-import-single'
  const { zipPath, tail } = buildImportFixture({
    zipName: 'ws-import-v3.zip',
    sessionId,
    workspaceIds: ['source-a', 'source-b'],
    workspaces: [
      { workspaceId: 'source-a', title: 'Source A', path: 'Z:\\source-a' },
      { workspaceId: 'source-b', title: 'Source B', path: 'Z:\\source-b' },
    ],
    cwd: 'Z:\\source-a',
  })
  const outcome = await importPackage(
    { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) },
    zipPath,
    { 'source-a': 'ws-import-a', 'source-b': 'ws-import-b' },
  )
  assert.equal(outcome.imported, 1)
  assert.equal(outcome.failed, 0)
  assert.equal(outcome.results.length, 1)
  const row = outcome.results[0]
  assert.equal(row.status, 'imported')
  assert.deepEqual(row.workspaceIds, ['ws-import-a'])
  assert.equal(row.cwd, rootA)
  assert.equal(row.rewritten, true)
  assert.match(row.warning, /一个会话只能归属一个工作区/)
  assert.match(row.warning, /已归入 ws-import-a/)
  assert.match(row.warning, /ws-import-b/)
  assert.doesNotMatch(row.warning, /未能归入/)
  assert.deepEqual(attachCalls, [`ws-import-a:${sessionId}`])
  assert.equal(owners.get(sessionId), 'ws-import-a')
  assert.equal(existsSync(join(sessionsRoot, projectKey(rootB), sessionId)), false)
  const storedLog = join(sessionsRoot, projectKey(rootA), sessionId, 'session.v4.jsonl.zstd')
  assert.ok(existsSync(storedLog), 'the imported log must live under the env directory project key')
  const storedBytes = readFileSync(storedLog)
  assert.ok(
    storedBytes.subarray(storedBytes.length - tail.length).equals(tail),
    'environment/change and other non-header frames must survive the cwd rewrite byte-for-byte',
  )
  const decoded = decodeSessionLog(storedBytes)
  assert.equal(decoded.complete, true)
  const lines = decoded.text.split(/\r?\n/).filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
  const header = lines[0]
  assert.equal(header.id, sessionId)
  assert.equal(header.cwd, rootA)
  assert.equal(lines.some((line) => line.type === 'environment/change' && line.environmentId === 'env-source-history'), true)
})

check('a DSH 0.4 archived copy is adopted with the single-owner warning', async () => {
  const rootA = join(home, 'ws-adopt-v3-a')
  const rootB = join(home, 'ws-adopt-v3-b')
  mkdirSync(rootA, { recursive: true })
  mkdirSync(rootB, { recursive: true })
  const envDirs = new Map([['env-adopt-a', rootA], ['env-adopt-b', rootB]])
  const workspaces = []
  const owners = new Map()
  const attachCalls = []
  const addWorkspace = (id, envId, title) => {
    const workspace = {
      id,
      title,
      defaultEnvironmentId: envId,
      sessionIds: [],
      attachSession: async (sessionId) => {
        const owner = owners.get(sessionId)
        if (owner !== undefined && owner !== id) {
          throw new Error(`WorkspaceSessionOwnedError: ${sessionId} is already owned by ${owner}`)
        }
        owners.set(sessionId, id)
        if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId)
        attachCalls.push(`${id}:${sessionId}`)
      },
      detachSession: async (sessionId) => {
        if (owners.get(sessionId) === id) owners.delete(sessionId)
      },
    }
    workspaces.push(workspace)
  }
  addWorkspace('ws-adopt-a', 'env-adopt-a', 'Adopt A')
  addWorkspace('ws-adopt-b', 'env-adopt-b', 'Adopt B')
  const registry = {
    environments: { mainDirectory: (id) => envDirs.get(id) ?? '' },
    list: () => workspaces,
    get: (id) => workspaces.find((workspace) => workspace.id === id),
    unarchiveSession: async () => {},
    pinSession: async () => {},
  }
  const sessionId = 'host-test-v3-adopt'
  const localDir = makeSession(sessionId, logFrames(sessionId, []))
  const controller = {
    async *follow() {
      yield {
        type: 'baseline',
        value: {
          items: workspaces.map((workspace) => ({
            workspaceId: workspace.id,
            path: envDirs.get(workspace.defaultEnvironmentId),
            title: workspace.title,
            sessionIds: [],
          })),
          environments: [],
          archivedSessionIds: [sessionId],
          pinnedSessionIds: [],
        },
      }
    },
  }
  const ctx = {
    get: (name) => {
      if (name === 'workspaceRegistry') return registry
      if (name === 'workspaceController') return controller
      return undefined
    },
  }
  const { zipPath } = buildImportFixture({
    zipName: 'ws-adopt-v3.zip',
    sessionId,
    workspaceIds: ['source-a', 'source-b'],
    workspaces: [
      { workspaceId: 'source-a', title: 'Source A', path: 'Z:\\source-a' },
      { workspaceId: 'source-b', title: 'Source B', path: 'Z:\\source-b' },
    ],
    cwd: 'Z:\\source-a',
  })
  const outcome = await importPackage(
    ctx,
    zipPath,
    { 'source-a': 'ws-adopt-a', 'source-b': 'ws-adopt-b' },
  )
  assert.equal(outcome.adopted, 1)
  assert.equal(outcome.imported, 0)
  assert.equal(outcome.failed, 0)
  const row = outcome.results[0]
  assert.equal(row.status, 'adopted')
  assert.deepEqual(row.workspaceIds, ['ws-adopt-a'])
  assert.match(row.warning, /一个会话只能归属一个工作区/)
  assert.match(row.warning, /已归入 ws-adopt-a/)
  assert.match(row.warning, /ws-adopt-b/)
  assert.doesNotMatch(row.warning, /未能归入/)
  assert.deepEqual(attachCalls, [`ws-adopt-a:${sessionId}`])
  assert.equal(existsSync(localDir), false, 'the adopted copy must move out of its old project directory')
  const movedLog = join(sessionsRoot, projectKey(rootA), sessionId, 'session.v4.jsonl.zstd')
  assert.ok(existsSync(movedLog))
  const decoded = decodeSessionLog(readFileSync(movedLog))
  assert.equal(decoded.complete, true)
  const header = JSON.parse(decoded.text.split(/\r?\n/).find((line) => line.trim() !== ''))
  assert.equal(header.cwd, rootA)
})

check('DSH 0.4 import skips a deleted first target and attaches the next available workspace', async () => {
  const root = join(home, 'ws-import-v3-fallback')
  mkdirSync(root, { recursive: true })
  const attachCalls = []
  const workspace = {
    id: 'ws-fallback-b',
    title: 'Fallback B',
    defaultEnvironmentId: 'env-fallback-b',
    sessionIds: [],
    attachSession: async (sessionId) => {
      if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId)
      attachCalls.push(`ws-fallback-b:${sessionId}`)
    },
  }
  const registry = {
    environments: { mainDirectory: (id) => (id === 'env-fallback-b' ? root : '') },
    list: () => [workspace],
    get: (id) => (id === 'ws-fallback-b' ? workspace : undefined),
    pinSession: async () => {},
  }
  const sessionId = 'host-test-v3-import-fallback'
  const { zipPath } = buildImportFixture({
    zipName: 'ws-import-v3-fallback.zip',
    sessionId,
    workspaceIds: ['source-a', 'source-b'],
    workspaces: [
      { workspaceId: 'source-a', title: 'Source A', path: 'Z:\\source-a' },
      { workspaceId: 'source-b', title: 'Source B', path: 'Z:\\source-b' },
    ],
    cwd: 'Z:\\source-a',
  })
  const outcome = await importPackage(
    { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) },
    zipPath,
    { 'source-a': 'ws-gone', 'source-b': 'ws-fallback-b' },
  )
  assert.equal(outcome.imported, 1)
  assert.equal(outcome.failed, 0)
  const row = outcome.results[0]
  assert.equal(row.status, 'imported')
  assert.deepEqual(row.workspaceIds, ['ws-fallback-b'])
  assert.equal(row.cwd, root)
  assert.equal(row.rewritten, true)
  assert.match(row.warning, /目标工作区不可用/)
  assert.match(row.warning, /ws-gone/)
  assert.doesNotMatch(row.warning, /只能归属一个工作区/)
  assert.doesNotMatch(row.warning, /未能归入/)
  assert.deepEqual(attachCalls, [`ws-fallback-b:${sessionId}`])
  const storedLog = join(sessionsRoot, projectKey(root), sessionId, 'session.v4.jsonl.zstd')
  assert.ok(existsSync(storedLog))
  const decoded = decodeSessionLog(readFileSync(storedLog))
  const header = JSON.parse(decoded.text.split(/\r?\n/).find((line) => line.trim() !== ''))
  assert.equal(header.cwd, root)
})

check('DSH 0.4 trash restore reports ignored and unavailable targets after attaching one', async () => {
  const rootA = join(home, 'ws-trash-v3-a')
  const rootB = join(home, 'ws-trash-v3-b')
  mkdirSync(rootA, { recursive: true })
  mkdirSync(rootB, { recursive: true })
  const envDirs = new Map([['env-trash-a', rootA], ['env-trash-b', rootB]])
  const workspaces = []
  const attachCalls = []
  const addWorkspace = (id, envId, title) => {
    const workspace = {
      id,
      title,
      defaultEnvironmentId: envId,
      sessionIds: [],
      attachSession: async (sessionId) => {
        if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId)
        attachCalls.push(`${id}:${sessionId}`)
      },
    }
    workspaces.push(workspace)
  }
  addWorkspace('ws-trash-a', 'env-trash-a', 'Trash A')
  addWorkspace('ws-trash-b', 'env-trash-b', 'Trash B')
  const registry = {
    environments: { mainDirectory: (id) => envDirs.get(id) ?? '' },
    list: () => workspaces,
    get: (id) => workspaces.find((workspace) => workspace.id === id),
  }
  const id = 'host-test-v3-trash-restore'
  const entryName = '1766000099000-v3-restore'
  const entryDir = join(trashRoot, entryName)
  mkdirSync(join(entryDir, 'session'), { recursive: true })
  writeFileSync(join(entryDir, 'session', 'session.v4.jsonl.zstd'), logFrames(id, []))
  writeFileSync(join(entryDir, 'manifest.json'), JSON.stringify({
    id,
    title: 'V3 restore',
    role: 'root',
    projectDirName: '--C-tmp-project--',
    workspaceIds: ['ws-trash-a', 'ws-trash-b', 'ws-trash-missing'],
    pinned: false,
    archived: false,
  }))
  const results = await restoreTrashEntries(
    { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) },
    [entryName],
    undefined,
    {},
  )
  assert.equal(results[0].status, 'restored')
  assert.deepEqual(results[0].workspaceIds, ['ws-trash-a'])
  assert.match(results[0].warning, /一个会话只能归属一个工作区/)
  assert.match(results[0].warning, /已归入 ws-trash-a/)
  assert.match(results[0].warning, /ws-trash-b/)
  assert.match(results[0].warning, /ws-trash-missing/)
  assert.match(results[0].warning, /目标工作区不可用/)
  assert.doesNotMatch(results[0].warning, /未能归入/)
  assert.deepEqual(attachCalls, [`ws-trash-a:${id}`])
  assert.ok(existsSync(join(sessionsRoot, '--C-tmp-project--', id, 'session.v4.jsonl.zstd')))
})

// --- summary ----------------------------------------------------------------
function sanitizeCache() {
  // The cache lives inside the temporary home; assert the real one is untouched.
  const realCache = join(process.env.USERPROFILE || '', '.dsh', 'cache', 'sessions-library', 'attachment-index.json')
  return !home.toLowerCase().includes('.dsh') && (process.env.USERPROFILE ? !realCache.toLowerCase().includes(home.toLowerCase()) : true)
}

const failed = []
for (const { name, fn } of checks) {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed.push({ name, error })
    console.log(`FAIL ${name}: ${error.message}`)
  }
}

let exitCode = 0
if (failed.length > 0) {
  exitCode = 1
  for (const { name, error } of failed) console.log(`failed: ${name}\n  ${error && error.stack ? error.stack.split('\n').slice(0, 3).join('\n  ') : ''}`)
}

// Best-effort clean-up: the store marks objects read-only on this platform.
function clearReadOnlyTree(dir) {
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    try {
      if (entry.isDirectory()) {
        clearReadOnlyTree(path)
        chmodSync(path, 0o777)
      } else {
        chmodSync(path, 0o666)
      }
    } catch {
      // Best effort only.
    }
  }
}
try {
  clearReadOnlyTree(home)
  rmSync(home, { recursive: true, force: true })
} catch (error) {
  console.log(`cleanup left ${home}: ${error.code ?? error.message}`)
}

console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
process.exit(exitCode)
