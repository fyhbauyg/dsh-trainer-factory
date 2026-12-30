/**
 * Online updater for dsh-trainer-factory.
 *
 * Reads the remote package.json from the GitHub branch, compares it with the
 * installed package.json version, downloads the branch tarball, extracts it in
 * memory with the built-in zlib (no external tar executable), validates the
 * archive, backs up every file it will overwrite and overlays the plugin tree.
 *
 * `node_modules` and `.git` are never touched, so the installed koffi
 * dependency (the plugin's only runtime dependency) and the local history
 * survive an update.
 *
 * @module dsh-trainer-factory/update
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

export const DEFAULT_UPDATE_REPO = 'fyhbauyg/dsh-trainer-factory'
export const DEFAULT_UPDATE_BRANCH = 'main'

/** Directories that are never extracted over or backed up. */
const PROTECTED_TOP = new Set(['.git', 'node_modules'])
/** Required files of a valid plugin archive. */
const REQUIRED_FILES = ['package.json', 'index.js', 'client.js', 'cordis.patch.yml']
const MAX_TARBALL_BYTES = 64 * 1024 * 1024
const MAX_EXTRACT_BYTES = 128 * 1024 * 1024

/** Read a package.json, or null when it is missing or not JSON. */
export function readManifest(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** Compare dotted numeric versions (major.minor.patch); non-numeric parts compare as 0. */
export function compareVersions(a, b) {
  const parse = (value) =>
    String(value ?? '')
      .replace(/^v/i, '')
      .split(/[.+-]/)
      .slice(0, 3)
      .map((part) => {
        const n = parseInt(part, 10)
        return Number.isFinite(n) ? n : 0
      })
  const left = parse(a)
  const right = parse(b)
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1
  }
  return 0
}

/** sha256 hex of a buffer. */
export function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

/** Fetch a URL into a Buffer with a hard timeout. */
async function fetchBuffer(url, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('fetch_unavailable')
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      headers: { 'user-agent': 'dsh-trainer-factory-updater', accept: '*/*' },
      signal: controller.signal,
    })
    if (!response || !response.ok) throw new Error(`http_${response ? response.status : 'no_response'}`)
    const body = Buffer.from(await response.arrayBuffer())
    if (body.length > MAX_TARBALL_BYTES) throw new Error('response_too_large')
    return body
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('timeout')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** Default raw manifest URL for a repo/branch. */
export function manifestUrlFor(repo, branch) {
  return `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/package.json`
}

/** Default tarball URL for a repo/branch. */
export function tarballUrlFor(repo, branch) {
  return `https://codeload.github.com/${repo}/tar.gz/refs/heads/${encodeURIComponent(branch)}`
}

function parseOctal(buffer, start, length) {
  const text = buffer.subarray(start, start + length).toString('utf8').replace(/\0.*$/, '').trim()
  if (text === '') return 0
  const value = parseInt(text, 8)
  return Number.isFinite(value) && value >= 0 ? value : 0
}

/** Parse a pax extended header record and return its `path` (or ''). */
function paxPath(text) {
  let offset = 0
  while (offset < text.length) {
    const space = text.indexOf(' ', offset)
    if (space < 0) break
    const length = parseInt(text.slice(offset, space), 10)
    if (!Number.isFinite(length) || length <= 0) break
    const record = text.slice(space + 1, offset + length).replace(/\n$/, '')
    const eq = record.indexOf('=')
    if (eq > 0 && record.slice(0, eq) === 'path') return record.slice(eq + 1)
    offset += length
  }
  return ''
}

/**
 * Extract a .tar.gz buffer into `destDir`, stripping the archive's single
 * top-level directory (GitHub tarballs wrap everything in `<repo>-<sha>/`).
 * Returns the list of extracted relative file paths (POSIX separators).
 * @throws when an entry escapes the destination or the archive exceeds the bound.
 */
export function extractTarGz(gzBuffer, destDir) {
  const tar = zlib.gunzipSync(gzBuffer)
  if (tar.length > MAX_EXTRACT_BYTES) throw new Error('archive_too_large')
  const files = []
  let offset = 0
  let pendingName = ''
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    let name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    if (prefix !== '') name = `${prefix}/${name}`
    const size = parseOctal(header, 124, 12)
    const type = String.fromCharCode(header[156] || 48)
    const dataStart = offset + 512
    const data = tar.subarray(dataStart, Math.min(dataStart + size, tar.length))
    offset = dataStart + Math.ceil(size / 512) * 512

    if (type === 'g') continue
    if (type === 'x') {
      const pathFromPax = paxPath(data.toString('utf8'))
      if (pathFromPax !== '') pendingName = pathFromPax
      continue
    }
    if (type === 'L') {
      pendingName = data.toString('utf8').replace(/\0.*$/, '')
      continue
    }
    if (pendingName !== '') {
      name = pendingName
      pendingName = ''
    }
    if (name === '') continue

    const rawParts = name.split('/').filter((part) => part !== '' && part !== '.')
    if (rawParts.length < 2) continue /* the wrapper directory itself */
    const parts = rawParts.slice(1)
    if (parts.some((part) => part === '..') || path.isAbsolute(name)) throw new Error('unsafe_archive_path')
    if (PROTECTED_TOP.has(parts[0])) continue
    const target = path.join(destDir, ...parts)

    if (type === '5') {
      fs.mkdirSync(target, { recursive: true })
      continue
    }
    if (type !== '0' && type !== '7') continue /* link types are not part of a source archive */
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, data)
    files.push(parts.join('/'))
  }
  return files
}

/**
 * Compare the installed package version with the remote branch manifest.
 * Never writes anything.
 */
export async function checkUpdate(options) {
  const packageDir = options.packageDir
  const local = readManifest(packageDir)
  if (!local || typeof local.version !== 'string') throw new Error('local_manifest_unreadable')
  const manifestUrl = options.manifestUrl ?? manifestUrlFor(options.repo, options.branch)
  const raw = await fetchBuffer(manifestUrl, options)
  let remote
  try {
    remote = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error('remote_manifest_invalid_json')
  }
  if (!remote || typeof remote.version !== 'string') throw new Error('remote_manifest_missing_version')
  if (typeof remote.name !== 'string' || remote.name !== local.name) {
    throw new Error(`remote_package_name_mismatch:${remote.name}`)
  }
  if (!remote.dsh || !remote.dsh.bundle || typeof remote.dsh.bundle.patch !== 'string') {
    throw new Error('remote_not_a_dsh_bundle')
  }
  const comparison = compareVersions(remote.version, local.version)
  return {
    currentVersion: local.version,
    latestVersion: remote.version,
    updateAvailable: comparison > 0,
    localNewer: comparison < 0,
    repo: options.repo,
    branch: options.branch,
    manifestUrl,
    checkedAt: new Date().toISOString(),
  }
}

/**
 * Download, validate and install the remote branch over `options.packageDir`.
 * `options.force` reinstalls the same version. Returns a bounded result object
 * instead of throwing for expected failures (network, invalid archive).
 */
export async function installUpdate(options) {
  const packageDir = options.packageDir
  const local = readManifest(packageDir)
  if (!local || typeof local.version !== 'string') {
    return { status: 'error', errors: [{ path: 'update', message: 'local_manifest_unreadable' }] }
  }
  const force = options.force === true
  let check
  try {
    check = await checkUpdate(options)
  } catch (error) {
    return { status: 'error', errors: [{ path: 'update', message: messageOf(error) }] }
  }
  if (!check.updateAvailable && !force) {
    return { status: 'ok', mode: 'install', ...check, updated: false, upToDate: true }
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainer-factory-update-'))
  try {
    let tarball
    try {
      tarball = await fetchBuffer(options.tarballUrl ?? tarballUrlFor(options.repo, options.branch), options)
    } catch (error) {
      return { status: 'error', errors: [{ path: 'download', message: messageOf(error) }] }
    }
    let files
    try {
      files = extractTarGz(tarball, tempDir)
    } catch (error) {
      return { status: 'error', errors: [{ path: 'archive', message: messageOf(error) }] }
    }
    for (const required of REQUIRED_FILES) {
      if (!files.includes(required)) {
        return { status: 'error', errors: [{ path: 'archive', message: `missing_file:${required}` }] }
      }
    }
    const incoming = readManifest(tempDir)
    if (!incoming || incoming.name !== local.name || typeof incoming.version !== 'string') {
      return { status: 'error', errors: [{ path: 'archive', message: 'invalid_package_manifest' }] }
    }
    if (!incoming.dsh || !incoming.dsh.bundle || typeof incoming.dsh.bundle.patch !== 'string') {
      return { status: 'error', errors: [{ path: 'archive', message: 'remote_not_a_dsh_bundle' }] }
    }
    if (!files.includes(incoming.dsh.bundle.patch.replace(/^\.\//, ''))) {
      return { status: 'error', errors: [{ path: 'archive', message: 'bundle_patch_missing' }] }
    }
    const comparison = compareVersions(incoming.version, local.version)
    if (comparison <= 0 && !force) {
      return {
        status: 'ok',
        mode: 'install',
        ...check,
        updated: false,
        upToDate: true,
        notes: ['remote_changed_during_update: the downloaded manifest is not newer than the installed one'],
      }
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backupDir = path.join(
      options.backupRoot,
      `${safeSegment(local.version)}-to-${safeSegment(incoming.version)}-${stamp}`,
    )
    fs.mkdirSync(backupDir, { recursive: true })

    /* Back up every existing file the update is about to overwrite. */
    const backedUp = []
    for (const rel of files) {
      const target = path.join(packageDir, ...rel.split('/'))
      if (fs.existsSync(target)) {
        const backup = path.join(backupDir, ...rel.split('/'))
        fs.mkdirSync(path.dirname(backup), { recursive: true })
        fs.copyFileSync(target, backup)
        backedUp.push(rel)
      }
    }

    /* Overlay the new tree: write to a temp sibling and rename over the target. */
    for (const rel of files) {
      const source = path.join(tempDir, ...rel.split('/'))
      const target = path.join(packageDir, ...rel.split('/'))
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const tmp = `${target}.tf-update.tmp`
      fs.copyFileSync(source, tmp)
      fs.renameSync(tmp, target)
    }

    const record = {
      time: new Date().toISOString(),
      fromVersion: local.version,
      toVersion: incoming.version,
      repo: options.repo,
      branch: options.branch,
      tarballSha256: sha256(tarball),
      files: files.length,
      backedUp: backedUp.length,
      backupDir,
    }
    const historyPath = path.join(path.dirname(options.backupRoot), 'history.json')
    try {
      let history = []
      try {
        const existing = JSON.parse(fs.readFileSync(historyPath, 'utf8'))
        if (Array.isArray(existing)) history = existing
      } catch {
        /* first recorded update */
      }
      history.push(record)
      fs.writeFileSync(historyPath, JSON.stringify(history.slice(-20), null, 2))
    } catch {
      /* history is best effort; the update itself already succeeded */
    }

    return {
      status: 'ok',
      mode: 'install',
      ...check,
      currentVersion: local.version,
      latestVersion: incoming.version,
      toVersion: incoming.version,
      updated: true,
      restartRequired: true,
      backupDir,
      filesWritten: files.length,
      filesBackedUp: backedUp.length,
      tarballSha256: sha256(tarball),
      notes: ['restart DSH to load the updated Host/Client modules'],
    }
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true })
    } catch {
      /* temp cleanup is best effort */
    }
  }
}

function safeSegment(value) {
  return String(value).replace(/[^0-9A-Za-z._-]/g, '_').slice(0, 40) || '0.0.0'
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
