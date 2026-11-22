import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const PPTX_ENGINE_REVISION = 'c8a96ebef4516e9d483c0bc54c61a3245c15aeb4'
export const PPTX_PREPARER_VERSION = '1.0.3'

export const DEFAULT_PPTX_BUDGETS = Object.freeze({
  maxInputBytes: 64 * 1024 * 1024,
  maxOutputBytes: 128 * 1024 * 1024,
  maxZipParts: 2000,
  maxZipExpandedBytes: 192 * 1024 * 1024,
  maxZipEntryBytes: 64 * 1024 * 1024,
  maxCompressionRatio: 100,
  maxPages: 200,
  maxGroupsPerPage: 250,
  maxTotalGroups: 2000,
  maxResources: 500,
  maxResourceBytes: 64 * 1024 * 1024,
  maxHeapDeltaBytes: 512 * 1024 * 1024,
  maxRssBytes: 1536 * 1024 * 1024,
  timeoutMs: 30000,
})

const SHA256_PATTERN = /^[a-f0-9]{64}$/
const BOUNDED_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const DIAGNOSTIC_CODE_PATTERN = /^[A-Z0-9_]{2,64}$/
const MEDIA_TYPE_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i
const ASSET_URL_PATTERN = /^\/pptx\/assets\/([a-f0-9]{64})\.([a-z0-9]{1,16})$/

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

const hasExactKeys = (obj, expectedKeys) => {
  if (!isPlainObject(obj)) return false
  const keys = Object.keys(obj)
  if (keys.length !== expectedKeys.length) return false
  const set = new Set(expectedKeys)
  return keys.every((key) => set.has(key))
}

const isNonNegativeSafeInt = (value) => Number.isSafeInteger(value) && value >= 0
const isFiniteNonNegative = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0
const isPositiveFinite = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0
const isBoundedString = (value, maxLength = 128) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= maxLength &&
  value.trim() === value &&
  !/[\u0000-\u001f\u007f]/.test(value)
const isSha256 = (value) => typeof value === 'string' && SHA256_PATTERN.test(value)
const isBoundedId = (value) => isBoundedString(value, 128) && BOUNDED_ID_PATTERN.test(value)
const isDiagnosticCode = (value) => isBoundedString(value, 64) && DIAGNOSTIC_CODE_PATTERN.test(value)

export const sha256Hex = (input) => createHash('sha256').update(input).digest('hex')

const normalizeCanonicalValue = (value) => {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Canonical JSON requires finite numbers')
    return Object.is(value, -0) ? 0 : value
  }
  if (Array.isArray(value)) return value.map(normalizeCanonicalValue)
  if (isPlainObject(value)) {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) throw new TypeError(`Undefined value is not allowed in canonical JSON: ${key}`)
      out[key] = normalizeCanonicalValue(value[key])
    }
    return out
  }
  throw new TypeError('Unsupported value type in canonical JSON')
}

export const canonicalizeJson = (value) => JSON.stringify(normalizeCanonicalValue(value))

export const isPathInsideRoot = (rootPath, candidatePath) => {
  const root = path.resolve(rootPath)
  const candidate = path.resolve(candidatePath)
  const relative = path.relative(root, candidate)
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  )
}

export const resolvePathInsideRoot = (rootPath, requestedPath) => {
  if (typeof requestedPath !== 'string' || !requestedPath) return null
  const relativeRequest = requestedPath.replace(/^[/\\]+/, '')
  const candidate = path.resolve(rootPath, relativeRequest)
  return isPathInsideRoot(rootPath, candidate) ? candidate : null
}

export const isValidPackageFilePath = (filePath) => {
  if (!isBoundedString(filePath, 256)) return false
  if (
    filePath.startsWith('/') ||
    filePath.endsWith('/') ||
    filePath.includes('\\') ||
    filePath.includes('%') ||
    filePath.includes(':') ||
    filePath.includes('?') ||
    filePath.includes('#')
  ) {
    return false
  }
  const segments = filePath.split('/')
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== '.' &&
      segment !== '..' &&
      /^[A-Za-z0-9._-]+$/.test(segment),
  )
}

export const isValidManagedResourceUrl = (url, expectedSha256) => {
  if (!isBoundedString(url, 256)) return false
  if (url.includes('\\') || url.includes('..') || url.includes('%') || url.includes('?') || url.includes('#')) {
    return false
  }
  const match = ASSET_URL_PATTERN.exec(url)
  if (!match) return false
  return expectedSha256 ? match[1] === expectedSha256 : true
}

export const normalizePreparationProfile = (profile = {}) => {
  if (!isPlainObject(profile)) throw new Error('Preparation profile must be a plain object')
  const allowedProfileKeys = new Set([
    'budgets',
    'acceptTimingAdjustments',
    'backgroundOccurrenceId',
    'excludedAudioOccurrenceIds',
    'audioDurationsMs',
  ])
  for (const key of Object.keys(profile)) {
    if (!allowedProfileKeys.has(key)) throw new Error(`Unknown preparation profile key: ${key}`)
  }

  const rawBudgets = profile.budgets ?? {}
  if (!isPlainObject(rawBudgets)) throw new Error('profile.budgets must be a plain object')
  const budgets = { ...DEFAULT_PPTX_BUDGETS }
  for (const [key, value] of Object.entries(rawBudgets)) {
    if (!(key in DEFAULT_PPTX_BUDGETS)) throw new Error(`Unknown budget key: ${key}`)
    if (!isNonNegativeSafeInt(value) || value < 1) {
      throw new Error(`Budget ${key} must be a positive safe integer`)
    }
    budgets[key] = value
  }

  const acceptTimingAdjustments = profile.acceptTimingAdjustments ?? false
  if (typeof acceptTimingAdjustments !== 'boolean') {
    throw new Error('profile.acceptTimingAdjustments must be a boolean')
  }

  const backgroundOccurrenceId = profile.backgroundOccurrenceId ?? null
  if (backgroundOccurrenceId !== null && !isBoundedId(backgroundOccurrenceId)) {
    throw new Error('profile.backgroundOccurrenceId must be null or a bounded identifier')
  }

  const rawExcludedAudio = profile.excludedAudioOccurrenceIds ?? []
  if (!Array.isArray(rawExcludedAudio) || !rawExcludedAudio.every((id) => isBoundedId(id))) {
    throw new Error('profile.excludedAudioOccurrenceIds must be an array of bounded identifiers')
  }
  const excludedAudioOccurrenceIds = [...new Set(rawExcludedAudio)].sort()

  const rawAudioDurations = profile.audioDurationsMs ?? {}
  if (!isPlainObject(rawAudioDurations)) throw new Error('profile.audioDurationsMs must be a plain object')
  const audioDurationsMs = {}
  for (const key of Object.keys(rawAudioDurations).sort()) {
    if (!isSha256(key)) throw new Error(`Invalid audioDurationsMs sha256 key: ${key}`)
    const val = rawAudioDurations[key]
    if (!isPositiveFinite(val)) throw new Error(`Invalid audioDurationsMs value for ${key}`)
    audioDurationsMs[key] = val
  }

  return {
    budgets,
    acceptTimingAdjustments,
    backgroundOccurrenceId,
    excludedAudioOccurrenceIds,
    audioDurationsMs,
  }
}

export const computeProfileSha256 = (profile = {}) =>
  sha256Hex(canonicalizeJson(normalizePreparationProfile(profile)))

export const computePreparationCacheKey = ({
  schemaVersion = 1,
  sourceSha256,
  preparation,
}) => {
  if (schemaVersion !== 1) throw new Error('Unsupported schemaVersion for cache key')
  if (!isSha256(sourceSha256)) throw new Error('Invalid sourceSha256 for cache key')
  if (
    !hasExactKeys(preparation, ['engineRevision', 'preparerVersion', 'profileSha256']) ||
    preparation.engineRevision !== PPTX_ENGINE_REVISION ||
    !isBoundedString(preparation.preparerVersion, 64) ||
    !isSha256(preparation.profileSha256)
  ) {
    throw new Error('Invalid preparation descriptor for cache key')
  }
  return sha256Hex(
    canonicalizeJson({
      schemaVersion: 1,
      sourceSha256,
      preparation: {
        engineRevision: preparation.engineRevision,
        preparerVersion: preparation.preparerVersion,
        profileSha256: preparation.profileSha256,
      },
    }),
  )
}

export const sortManifestCollections = (manifest) => ({
  ...manifest,
  files: [...manifest.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  resources: [...manifest.resources].sort((a, b) => (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0)),
  audio: [...manifest.audio].sort((a, b) =>
    a.occurrenceId < b.occurrenceId ? -1 : a.occurrenceId > b.occurrenceId ? 1 : 0,
  ),
})

export const computeManifestPackageId = (manifest) => {
  const sorted = sortManifestCollections(manifest)
  const rest = { ...sorted }
  delete rest.packageId
  return sha256Hex(canonicalizeJson(rest))
}

export const validatePptxStop = (stop, pages = null) => {
  if (!hasExactKeys(stop, ['pageIndex', 'completedGroups'])) return false
  if (!isNonNegativeSafeInt(stop.pageIndex) || !isNonNegativeSafeInt(stop.completedGroups)) return false
  if (Array.isArray(pages)) {
    if (stop.pageIndex >= pages.length) return false
    const page = pages[stop.pageIndex]
    if (!page || stop.completedGroups > page.nativeGroupCount) return false
  }
  return true
}

export const validatePptxManifest = (manifest, options = {}) => {
  const errors = []
  const allowErrorDiagnostics = options.allowErrorDiagnostics === true

  if (
    !hasExactKeys(manifest, [
      'schemaVersion',
      'packageId',
      'sourceSha256',
      'preparation',
      'viewport',
      'entryPath',
      'files',
      'resources',
      'pages',
      'stops',
      'timing',
      'audio',
      'capabilities',
      'diagnostics',
    ])
  ) {
    return { ok: false, errors: ['manifest must be a plain object with exact v1 keys'] }
  }

  if (manifest.schemaVersion !== 1) errors.push('schemaVersion must be literal 1')
  if (!isSha256(manifest.packageId)) errors.push('packageId must be a 64-char lowercase hex sha256')
  if (!isSha256(manifest.sourceSha256)) errors.push('sourceSha256 must be a 64-char lowercase hex sha256')

  if (!hasExactKeys(manifest.preparation, ['engineRevision', 'preparerVersion', 'profileSha256'])) {
    errors.push('preparation has invalid keys')
  } else {
    if (manifest.preparation.engineRevision !== PPTX_ENGINE_REVISION) {
      errors.push('preparation.engineRevision does not match pinned revision')
    }
    if (!isBoundedString(manifest.preparation.preparerVersion, 64)) {
      errors.push('preparation.preparerVersion must be a bounded string')
    }
    if (!isSha256(manifest.preparation.profileSha256)) {
      errors.push('preparation.profileSha256 must be a 64-char lowercase hex sha256')
    }
  }

  if (!hasExactKeys(manifest.viewport, ['widthPx', 'heightPx'])) {
    errors.push('viewport has invalid keys')
  } else if (!isPositiveFinite(manifest.viewport.widthPx) || !isPositiveFinite(manifest.viewport.heightPx)) {
    errors.push('viewport dimensions must be positive finite numbers')
  }

  if (!isValidPackageFilePath(manifest.entryPath)) {
    errors.push('entryPath must be a valid relative package path')
  }

  const filePaths = new Set()
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    errors.push('files must be a non-empty array')
  } else {
    let previousPath = null
    for (let i = 0; i < manifest.files.length; i += 1) {
      const file = manifest.files[i]
      if (!hasExactKeys(file, ['path', 'sha256', 'byteLength'])) {
        errors.push(`files[${i}] has invalid keys`)
        continue
      }
      if (!isValidPackageFilePath(file.path)) errors.push(`files[${i}].path is invalid`)
      if (filePaths.has(file.path)) errors.push(`files[${i}].path is duplicated`)
      filePaths.add(file.path)
      if (typeof file.path === 'string') {
        if (previousPath !== null && file.path < previousPath) {
          errors.push('files must be sorted lexicographically by path')
        }
        previousPath = file.path
      }
      if (!isSha256(file.sha256)) errors.push(`files[${i}].sha256 is invalid`)
      if (!isNonNegativeSafeInt(file.byteLength) || file.byteLength === 0) {
        errors.push(`files[${i}].byteLength must be a positive safe integer`)
      }
    }
    if (typeof manifest.entryPath === 'string' && !filePaths.has(manifest.entryPath)) {
      errors.push('entryPath must exist in files')
    }
  }

  const resourceMap = new Map()
  if (!Array.isArray(manifest.resources)) {
    errors.push('resources must be an array')
  } else {
    let previousSha = null
    for (let i = 0; i < manifest.resources.length; i += 1) {
      const resource = manifest.resources[i]
      if (!hasExactKeys(resource, ['sha256', 'url', 'mediaType', 'byteLength', 'sourceSha256', 'transform'])) {
        errors.push(`resources[${i}] has invalid keys`)
        continue
      }
      if (!isSha256(resource.sha256)) errors.push(`resources[${i}].sha256 is invalid`)
      if (isSha256(resource.sha256)) {
        if (resourceMap.has(resource.sha256)) errors.push(`resources[${i}].sha256 is duplicated`)
        resourceMap.set(resource.sha256, resource)
        if (previousSha !== null && resource.sha256 < previousSha) {
          errors.push('resources must be sorted lexicographically by sha256')
        }
        previousSha = resource.sha256
      }
      if (!isValidManagedResourceUrl(resource.url, isSha256(resource.sha256) ? resource.sha256 : null)) {
        errors.push(`resources[${i}].url must be a managed same-origin asset URL matching sha256`)
      }
      if (!isBoundedString(resource.mediaType, 128) || !MEDIA_TYPE_PATTERN.test(resource.mediaType)) {
        errors.push(`resources[${i}].mediaType is invalid`)
      }
      if (!isNonNegativeSafeInt(resource.byteLength) || resource.byteLength === 0) {
        errors.push(`resources[${i}].byteLength must be a positive safe integer`)
      }
      if (!isSha256(resource.sourceSha256)) {
        errors.push(`resources[${i}].sourceSha256 is invalid`)
      }
      if (!isBoundedString(resource.transform, 64)) {
        errors.push(`resources[${i}].transform is invalid`)
      } else if (resource.transform === 'identity' && resource.sha256 !== resource.sourceSha256) {
        errors.push(`resources[${i}] with identity transform must preserve sourceSha256`)
      }
    }
  }

  const validPages = Array.isArray(manifest.pages) && manifest.pages.length > 0
  if (!validPages) {
    errors.push('pages must be a non-empty array')
  } else {
    for (let i = 0; i < manifest.pages.length; i += 1) {
      const page = manifest.pages[i]
      if (!hasExactKeys(page, ['pageIndex', 'nativeGroupCount'])) {
        errors.push(`pages[${i}] has invalid keys`)
        continue
      }
      if (page.pageIndex !== i) errors.push(`pages[${i}].pageIndex must be contiguous starting at 0`)
      if (!isNonNegativeSafeInt(page.nativeGroupCount)) {
        errors.push(`pages[${i}].nativeGroupCount must be a non-negative safe integer`)
      }
    }
  }

  const stopKeys = new Set()
  const visiblePageIndices = new Set()
  const lastCompletedByPage = new Map()
  const validStopsArray = Array.isArray(manifest.stops) && manifest.stops.length > 0
  if (!validStopsArray) {
    errors.push('stops must be a non-empty array')
  } else {
    let prevStop = null
    for (let i = 0; i < manifest.stops.length; i += 1) {
      const stop = manifest.stops[i]
      if (!validatePptxStop(stop, validPages ? manifest.pages : null)) {
        errors.push(`stops[${i}] is invalid`)
        continue
      }
      const key = `${stop.pageIndex}:${stop.completedGroups}`
      if (stopKeys.has(key)) errors.push(`stops[${i}] is duplicated`)
      stopKeys.add(key)
      visiblePageIndices.add(stop.pageIndex)
      lastCompletedByPage.set(stop.pageIndex, stop.completedGroups)
      if (
        prevStop &&
        (stop.pageIndex < prevStop.pageIndex ||
          (stop.pageIndex === prevStop.pageIndex && stop.completedGroups <= prevStop.completedGroups))
      ) {
        errors.push('stops must be strictly ordered by pageIndex and completedGroups')
      }
      prevStop = stop
    }
    if (validPages) {
      for (const pageIndex of visiblePageIndices) {
        const expectedTotalGroups = manifest.pages[pageIndex]?.nativeGroupCount
        if (lastCompletedByPage.get(pageIndex) !== expectedTotalGroups) {
          errors.push(`stops for page ${pageIndex} must terminate at completedGroups=${expectedTotalGroups}`)
        }
      }
    }
  }

  if (!hasExactKeys(manifest.capabilities, ['manual', 'timed', 'pause', 'recovery'])) {
    errors.push('capabilities has invalid keys')
  } else {
    if (typeof manifest.capabilities.manual !== 'boolean') errors.push('capabilities.manual must be boolean')
    if (typeof manifest.capabilities.timed !== 'boolean') errors.push('capabilities.timed must be boolean')
    if (manifest.capabilities.pause !== 'after-motion') errors.push('capabilities.pause must be after-motion')
    if (manifest.capabilities.recovery !== 'stable-exact-intermediate-limited') {
      errors.push('capabilities.recovery must be stable-exact-intermediate-limited')
    }
    if (!manifest.capabilities.manual && !manifest.capabilities.timed) {
      errors.push('Package must have at least one valid playback capability')
    }
    if (manifest.capabilities.timed && manifest.timing === null) {
      errors.push('capabilities.timed requires a non-null timing map')
    }
  }

  const timedModeActive = manifest.capabilities?.timed === true
  let validTimingDurationMs = null

  if (manifest.timing !== null) {
    if (!hasExactKeys(manifest.timing, ['durationMs', 'stops', 'motions'])) {
      errors.push('timing has invalid keys')
    } else {
      const { durationMs, stops: timedStops, motions } = manifest.timing
      if (!isFiniteNonNegative(durationMs)) {
        errors.push('timing.durationMs must be a finite non-negative number')
      } else {
        validTimingDurationMs = durationMs
      }
      if (!validStopsArray || !Array.isArray(timedStops) || timedStops.length !== manifest.stops.length) {
        errors.push('timing.stops must match manifest.stops length')
      } else {
        let prevPos = -1
        for (let i = 0; i < timedStops.length; i += 1) {
          const item = timedStops[i]
          const expectedStop = manifest.stops[i]
          if (!hasExactKeys(item, ['stop', 'positionMs']) || !validatePptxStop(item.stop, validPages ? manifest.pages : null)) {
            errors.push(`timing.stops[${i}] is invalid`)
            continue
          }
          if (
            expectedStop &&
            (item.stop.pageIndex !== expectedStop.pageIndex ||
              item.stop.completedGroups !== expectedStop.completedGroups)
          ) {
            errors.push(`timing.stops[${i}].stop does not match manifest.stops[${i}]`)
          }
          if (!isFiniteNonNegative(item.positionMs) || (isFiniteNonNegative(durationMs) && item.positionMs > durationMs)) {
            errors.push(`timing.stops[${i}].positionMs is out of range`)
          }
          if (item.positionMs < prevPos) {
            errors.push('timing.stops positionMs must be non-decreasing')
          }
          prevPos = item.positionMs
        }
      }

      if (!Array.isArray(motions) || motions.length === 0) {
        errors.push('timing.motions must be a non-empty array')
      } else {
        let previousMotionEnd = 0
        let previousTarget = null
        const transitionByPage = new Map()
        const groupsByPage = new Map()
        for (let i = 0; i < motions.length; i += 1) {
          const motion = motions[i]
          if (
            !hasExactKeys(motion, [
              'target',
              'phase',
              'nativeGroupIndex',
              'originalStartMs',
              'effectiveStartMs',
              'durationMs',
            ])
          ) {
            errors.push(`timing.motions[${i}] has invalid keys`)
            continue
          }
          if (!validatePptxStop(motion.target, validPages ? manifest.pages : null)) {
            errors.push(`timing.motions[${i}].target is invalid`)
          }
          if (motion.phase === 'transition') {
            if (motion.nativeGroupIndex !== null) {
              errors.push(`timing.motions[${i}].nativeGroupIndex must be null for transition`)
            }
            if (motion.target && isNonNegativeSafeInt(motion.target.pageIndex)) {
              if (motion.target.completedGroups !== 0) {
                errors.push(`timing.motions[${i}].target.completedGroups must be 0 for transition`)
              }
              if (transitionByPage.has(motion.target.pageIndex)) {
                errors.push(`Duplicate transition motion for page ${motion.target.pageIndex}`)
              }
              transitionByPage.set(motion.target.pageIndex, motion)
            }
          } else if (motion.phase === 'group') {
            const page = validPages && motion.target ? manifest.pages[motion.target.pageIndex] : null
            if (
              !isNonNegativeSafeInt(motion.nativeGroupIndex) ||
              (page && motion.nativeGroupIndex >= page.nativeGroupCount)
            ) {
              errors.push(`timing.motions[${i}].nativeGroupIndex is invalid for group`)
            } else if (motion.target && isNonNegativeSafeInt(motion.target.pageIndex)) {
              if (motion.target.completedGroups !== motion.nativeGroupIndex + 1) {
                errors.push(`timing.motions[${i}].target.completedGroups must equal nativeGroupIndex + 1`)
              }
              const list = groupsByPage.get(motion.target.pageIndex) || []
              list.push(motion)
              groupsByPage.set(motion.target.pageIndex, list)
            }
          } else {
            errors.push(`timing.motions[${i}].phase must be transition or group`)
          }
          if (
            !isFiniteNonNegative(motion.originalStartMs) ||
            !isFiniteNonNegative(motion.effectiveStartMs) ||
            !isFiniteNonNegative(motion.durationMs)
          ) {
            errors.push(`timing.motions[${i}] times must be finite non-negative numbers`)
          } else if (
            isFiniteNonNegative(durationMs) &&
            motion.effectiveStartMs + motion.durationMs > durationMs
          ) {
            errors.push(`timing.motions[${i}] exceeds timing.durationMs`)
          }
          if (isFiniteNonNegative(motion.effectiveStartMs) && isFiniteNonNegative(motion.durationMs)) {
            if (motion.effectiveStartMs < previousMotionEnd) {
              errors.push('timing.motions must not overlap')
            }
            previousMotionEnd = motion.effectiveStartMs + motion.durationMs
          }
          if (validatePptxStop(motion.target, validPages ? manifest.pages : null)) {
            if (previousTarget && (previousTarget.pageIndex > motion.target.pageIndex ||
                (previousTarget.pageIndex === motion.target.pageIndex && previousTarget.completedGroups >= motion.target.completedGroups))) {
              errors.push('timing.motions must be in native target order')
            }
            previousTarget = motion.target
          }
        }

        if (validPages && validStopsArray) {
          for (const pageIndex of visiblePageIndices) {
            if (!transitionByPage.has(pageIndex)) {
              errors.push(`timing.motions is missing transition motion for visible page ${pageIndex}`)
            }
            const pageGroupCount = manifest.pages[pageIndex]?.nativeGroupCount ?? 0
            const pageGroups = groupsByPage.get(pageIndex) || []
            if (pageGroups.length !== pageGroupCount) {
              errors.push(
                `timing.motions group count (${pageGroups.length}) does not match nativeGroupCount (${pageGroupCount}) on page ${pageIndex}`,
              )
            } else {
              for (let g = 0; g < pageGroupCount; g += 1) {
                if (pageGroups[g].nativeGroupIndex !== g) {
                  errors.push(`timing.motions on page ${pageIndex} has out-of-order nativeGroupIndex at ${g}`)
                  break
                }
              }
            }
          }
          for (const pageIndex of transitionByPage.keys()) {
            if (!visiblePageIndices.has(pageIndex)) {
              errors.push(`timing.motions contains transition for page ${pageIndex} absent from stops`)
            }
          }
          for (const pageIndex of groupsByPage.keys()) {
            if (!visiblePageIndices.has(pageIndex)) {
              errors.push(`timing.motions contains group motions for page ${pageIndex} absent from stops`)
            }
          }
          if (Array.isArray(timedStops) && timedStops.length === manifest.stops.length) {
            for (let i = 0; i < timedStops.length; i += 1) {
              const item = timedStops[i]
              if (!item || !item.stop || !isFiniteNonNegative(item.positionMs)) continue
              const p = item.stop.pageIndex
              const cg = item.stop.completedGroups
              if (cg === 0) {
                const tr = transitionByPage.get(p)
                if (tr && isFiniteNonNegative(tr.effectiveStartMs) && isFiniteNonNegative(tr.durationMs)) {
                  const expectedEnd = tr.effectiveStartMs + tr.durationMs
                  if (item.positionMs < expectedEnd) {
                    errors.push(`timing.stops[${i}].positionMs precedes page transition completion`)
                  }
                }
              } else {
                const grp = (groupsByPage.get(p) || [])[cg - 1]
                if (grp && isFiniteNonNegative(grp.effectiveStartMs) && isFiniteNonNegative(grp.durationMs)) {
                  const expectedEnd = grp.effectiveStartMs + grp.durationMs
                  if (item.positionMs !== expectedEnd) {
                    errors.push(`timing.stops[${i}].positionMs (${item.positionMs}) must equal motion completion (${expectedEnd})`)
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  if (!Array.isArray(manifest.audio)) {
    errors.push('audio must be an array')
  } else {
    const occurrenceIds = new Set()
    let prevOccurrenceId = null
    let backgroundCount = 0
    for (let i = 0; i < manifest.audio.length; i += 1) {
      const occ = manifest.audio[i]
      if (
        !hasExactKeys(occ, [
          'occurrenceId',
          'resourceSha256',
          'role',
          'pageIndex',
          'nativeCueId',
          'volume',
          'timing',
        ])
      ) {
        errors.push(`audio[${i}] has invalid keys`)
        continue
      }
      if (!isBoundedId(occ.occurrenceId)) {
        errors.push(`audio[${i}].occurrenceId is invalid`)
      } else {
        if (occurrenceIds.has(occ.occurrenceId)) {
          errors.push(`audio[${i}].occurrenceId is duplicated`)
        }
        occurrenceIds.add(occ.occurrenceId)
        if (prevOccurrenceId !== null && occ.occurrenceId < prevOccurrenceId) {
          errors.push('audio must be sorted lexicographically by occurrenceId')
        }
        prevOccurrenceId = occ.occurrenceId
      }
      const linkedResource = isSha256(occ.resourceSha256) ? resourceMap.get(occ.resourceSha256) : null
      if (
        !linkedResource ||
        typeof linkedResource.mediaType !== 'string' ||
        !linkedResource.mediaType.toLowerCase().startsWith('audio/')
      ) {
        errors.push(`audio[${i}].resourceSha256 must reference an audio resource in manifest.resources`)
      }
      if (occ.role === 'background') {
        backgroundCount += 1
      } else if (occ.role !== 'object') {
        errors.push(`audio[${i}].role must be background or object`)
      }
      if (!isNonNegativeSafeInt(occ.pageIndex) || (validPages && occ.pageIndex >= manifest.pages.length)) {
        errors.push(`audio[${i}].pageIndex is out of range`)
      }
      if (!isBoundedId(occ.nativeCueId)) {
        errors.push(`audio[${i}].nativeCueId is invalid`)
      }
      if (!isFiniteNonNegative(occ.volume) || occ.volume > 1) {
        errors.push(`audio[${i}].volume must be between 0 and 1`)
      }
      if (occ.timing !== null) {
        if (!hasExactKeys(occ.timing, ['startMs', 'endMs', 'resourceOffsetMs'])) {
          errors.push(`audio[${i}].timing has invalid keys`)
        } else if (
          !isFiniteNonNegative(occ.timing.startMs) ||
          !isFiniteNonNegative(occ.timing.endMs) ||
          !isFiniteNonNegative(occ.timing.resourceOffsetMs) ||
          occ.timing.endMs < occ.timing.startMs
        ) {
          errors.push(`audio[${i}].timing has invalid interval`)
        } else if (validTimingDurationMs !== null && occ.timing.endMs > validTimingDurationMs) {
          errors.push(`audio[${i}].timing.endMs exceeds timing.durationMs`)
        }
      } else if (timedModeActive) {
        errors.push(`audio[${i}].timing must not be null when capabilities.timed is true`)
      }
    }
    if (backgroundCount > 1) {
      errors.push('At most one audio occurrence may have role background')
    }
  }

  if (!Array.isArray(manifest.diagnostics)) {
    errors.push('diagnostics must be an array')
  } else {
    for (let i = 0; i < manifest.diagnostics.length; i += 1) {
      const diag = manifest.diagnostics[i]
      if (!hasExactKeys(diag, ['code', 'severity', 'pageIndex'])) {
        errors.push(`diagnostics[${i}] has invalid keys`)
        continue
      }
      if (!isDiagnosticCode(diag.code)) {
        errors.push(`diagnostics[${i}].code is invalid`)
      }
      if (diag.severity !== 'warning' && diag.severity !== 'error') {
        errors.push(`diagnostics[${i}].severity must be warning or error`)
      }
      if (diag.severity === 'error' && !allowErrorDiagnostics) {
        errors.push(`diagnostics[${i}] has severity error, which prevents publication`)
      }
      if (
        diag.pageIndex !== null &&
        (!isNonNegativeSafeInt(diag.pageIndex) || (validPages && diag.pageIndex >= manifest.pages.length))
      ) {
        errors.push(`diagnostics[${i}].pageIndex is out of range`)
      }
    }
  }

  if (errors.length === 0) {
    try {
      const expectedPackageId = computeManifestPackageId(manifest)
      if (manifest.packageId !== expectedPackageId) {
        errors.push(`packageId mismatch: expected ${expectedPackageId}, got ${manifest.packageId}`)
      }
    } catch (error) {
      errors.push(`Failed to compute canonical packageId: ${error.message}`)
    }
  }

  return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors }
}

const assertRealFile = (filePath, label) => {
  const stats = fs.lstatSync(filePath)
  if (!stats.isFile() || stats.isSymbolicLink()) throw new Error(`${label} must be a real file`)
}

const assertRealDirectory = (dirPath, label) => {
  const stats = fs.lstatSync(dirPath)
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error(`${label} must be a real directory`)
}

export const verifyPublishedPptxPackage = ({ dataDir, packageId }) => {
  if (!dataDir || typeof dataDir !== 'string') throw new Error('dataDir is required')
  if (!isSha256(packageId)) throw new Error('Invalid packageId')

  const packagesRoot = path.resolve(dataDir, 'public', 'pptx', 'packages')
  const assetsRoot = path.resolve(dataDir, 'public', 'pptx', 'assets')
  const packageDir = resolvePathInsideRoot(packagesRoot, packageId)
  if (!packageDir || !fs.existsSync(packageDir)) {
    throw new Error(`Published PPTX package not found: ${packageId}`)
  }

  assertRealDirectory(packagesRoot, 'PPTX packages root')
  assertRealDirectory(packageDir, `PPTX package directory ${packageId}`)

  const manifestPath = resolvePathInsideRoot(packageDir, 'manifest.json')
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json for package ${packageId}`)
  }
  assertRealFile(manifestPath, 'PPTX manifest.json')
  const rawManifestBytes = fs.readFileSync(manifestPath)
  if (rawManifestBytes.length >= 3 && rawManifestBytes[0] === 0xef && rawManifestBytes[1] === 0xbb && rawManifestBytes[2] === 0xbf) {
    throw new Error('manifest.json must not contain a UTF-8 BOM')
  }
  const rawManifestText = rawManifestBytes.toString('utf8')
  const manifest = JSON.parse(rawManifestText)

  const validation = validatePptxManifest(manifest)
  if (!validation.ok) {
    throw new Error(`Invalid PPTX manifest (${packageId}): ${validation.errors.join('; ')}`)
  }
  if (manifest.preparation.preparerVersion !== PPTX_PREPARER_VERSION) {
    throw new Error('Unsupported PPTX preparer version; prepare the original again')
  }
  if (manifest.packageId !== packageId) {
    throw new Error(`Manifest packageId ${manifest.packageId} does not match directory ${packageId}`)
  }
  if (rawManifestText !== canonicalizeJson(manifest)) {
    throw new Error('manifest.json is not in canonical serialized form')
  }

  for (const fileDesc of manifest.files) {
    const resolvedFile = resolvePathInsideRoot(packageDir, fileDesc.path)
    if (!resolvedFile || !fs.existsSync(resolvedFile)) {
      throw new Error(`Missing package file: ${fileDesc.path}`)
    }
    let cursor = path.dirname(resolvedFile)
    while (cursor !== packageDir && isPathInsideRoot(packageDir, cursor)) {
      assertRealDirectory(cursor, `Package subdirectory ${fileDesc.path}`)
      cursor = path.dirname(cursor)
    }
    assertRealFile(resolvedFile, `Package file ${fileDesc.path}`)
    const fileBytes = fs.readFileSync(resolvedFile)
    if (fileBytes.byteLength !== fileDesc.byteLength) {
      throw new Error(`Package file byteLength mismatch: ${fileDesc.path}`)
    }
    if (sha256Hex(fileBytes) !== fileDesc.sha256) {
      throw new Error(`Package file sha256 mismatch: ${fileDesc.path}`)
    }
    if (fileBytes.toString('utf8').includes(packageId)) {
      throw new Error(`Package file ${fileDesc.path} must not embed its own packageId`)
    }
  }

  if (manifest.resources.length > 0) {
    assertRealDirectory(assetsRoot, 'PPTX assets root')
  }
  for (const resource of manifest.resources) {
    const fileName = resource.url.slice('/pptx/assets/'.length)
    const resolvedAsset = resolvePathInsideRoot(assetsRoot, fileName)
    if (!resolvedAsset || !fs.existsSync(resolvedAsset)) {
      throw new Error(`Missing PPTX resource asset: ${resource.url}`)
    }
    assertRealFile(resolvedAsset, `PPTX asset ${fileName}`)
    const assetBytes = fs.readFileSync(resolvedAsset)
    if (assetBytes.byteLength !== resource.byteLength) {
      throw new Error(`PPTX asset byteLength mismatch: ${resource.url}`)
    }
    if (sha256Hex(assetBytes) !== resource.sha256) {
      throw new Error(`PPTX asset sha256 mismatch: ${resource.url}`)
    }
  }

  return manifest
}

export const loadPublishedPptxManifest = ({ dataDir, packageId }) =>
  verifyPublishedPptxPackage({ dataDir, packageId })
