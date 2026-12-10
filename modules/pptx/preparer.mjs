import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import zlib from 'node:zlib'
import {
  PPTX_ENGINE_REVISION,
  PPTX_PREPARER_VERSION,
  canonicalizeJson,
  computeManifestPackageId,
  computePreparationCacheKey,
  computeProfileSha256,
  isPathInsideRoot,
  normalizePreparationProfile,
  resolvePathInsideRoot,
  sha256Hex,
  sortManifestCollections,
  validatePptxManifest,
  verifyPublishedPptxPackage,
} from './manifest.mjs'

const DEFAULT_MODULE_ROOT = path.dirname(fileURLToPath(import.meta.url))
const PREPARER_FILE_URL = import.meta.url

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
const ZIP_LOCAL_MAGIC = 0x04034b50
const ZIP_CENTRAL_MAGIC = 0x02014b50
const ZIP_EOCD_MAGIC = 0x06054b50
const ZIP_DATA_DESC_MAGIC = 0x08074b50
const ZIP64_EOCD_LOCATOR_MAGIC = 0x07064b50

// Exact SHA-256 digests verified against pptx2html commit c8a96ebef4516e9d483c0bc54c61a3245c15aeb4.
const PINNED_ENGINE_FILE_HASHES = Object.freeze({
  'package.json': '37a0c6205d439edbc9977924535ed5ba130a0d93389c4b7fc41a1d37976b0989',
  'src/index.js': 'd39100b98eb6731f578d74455c7a9f90acac4e2034e2cde979a779ca349cb2f9',
  'src/util/webimage.js': 'c77dd6b2383b2fd84f10149cb280eecb41d388dc21b6a7c8ee535de41de8ae41',
  'src/util/xml.js': 'f73c040178e11d05b59d4311f09ff280116961fd5702cdafad6c4f1427d27b85',
  'src/runtime/engine.js': 'fd5403c39c583b2729237c0e9ff75d5b28ad36d09cd99dc37cfc1cc9b33501ea',
  'src/generated/player-source.js': '4591e4a39b470a27a9e62dc1dbe86f86e7713f9d993a1f0ebb55aff591b3b08d',
})

const MIME_TO_EXTENSION = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/webm': 'webm',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/ogg': 'ogv',
})

const ALLOWED_SVG_ELEMENTS = new Set([
  'svg',
  'g',
  'defs',
  'symbol',
  'use',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'clipPath',
  'mask',
  'linearGradient',
  'radialGradient',
  'stop',
  'pattern',
  'filter',
  'feGaussianBlur',
  'feOffset',
  'feBlend',
  'feColorMatrix',
  'feComponentTransfer',
  'feFuncR',
  'feFuncG',
  'feFuncB',
  'feFuncA',
  'feMerge',
  'feMergeNode',
  'feFlood',
  'feComposite',
  'image',
  'title',
  'desc',
  'metadata',
  'switch',
  'style',
])

const UNSAFE_FONT_CHAR_PATTERN = /[<>"{};\\\u0000-\u001f\u007f]|<\/style|@import|expression\s*\(|url\s*\(/i
const SAFE_FRAGMENT_REF_PATTERN = /^#[A-Za-z0-9._:-]+$/
const SAFE_RASTER_DATA_URI_PATTERN = /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,[A-Za-z0-9+/=\s]+$/i

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

const computeCrc32 = (buffer) => {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

class PptxPreparationError extends Error {
  constructor(code, message, pageIndex = null) {
    super(message)
    this.name = 'PptxPreparationError'
    this.code = code
    this.pageIndex = pageIndex
  }
}

const makeDiagnostic = (code, severity, pageIndex = null) => ({
  code,
  severity,
  pageIndex: Number.isSafeInteger(pageIndex) && pageIndex >= 0 ? pageIndex : null,
})

let cachedParseXml = null

const checkOperationalBudgets = (startTimeMs, startHeapUsed, budgets) => {
  const elapsedMs = Date.now() - startTimeMs
  if (elapsedMs > budgets.timeoutMs) {
    throw new PptxPreparationError(
      'BUDGET_TIMEOUT_EXCEEDED',
      `Preparation exceeded timeout budget (${elapsedMs}ms > ${budgets.timeoutMs}ms)`,
    )
  }
  const mem = process.memoryUsage()
  const heapDelta = Math.max(0, mem.heapUsed - startHeapUsed)
  if (heapDelta > budgets.maxHeapDeltaBytes) {
    throw new PptxPreparationError(
      'BUDGET_MEMORY_EXCEEDED',
      `Preparation exceeded heap delta budget (${heapDelta} > ${budgets.maxHeapDeltaBytes})`,
    )
  }
  if (mem.rss > budgets.maxRssBytes) {
    throw new PptxPreparationError(
      'BUDGET_MEMORY_EXCEEDED',
      `Preparation exceeded RSS budget (${mem.rss} > ${budgets.maxRssBytes})`,
    )
  }
}

export const checkPptxModuleAvailability = async (options = {}) => {
  const moduleRoot = path.resolve(options.moduleRoot ?? DEFAULT_MODULE_ROOT)
  const engineRoot = resolvePathInsideRoot(moduleRoot, path.join('node_modules', 'pptx2html'))
  if (!engineRoot || !fs.existsSync(engineRoot)) {
    return {
      available: false,
      status: 'MODULE_UNAVAILABLE',
      reason: 'ENGINE_NOT_INSTALLED',
      message: 'Optional pptx2html module is not installed',
      engineRevision: PPTX_ENGINE_REVISION,
    }
  }

  try {
    const lockPath = resolvePathInsideRoot(moduleRoot, 'package-lock.json')
    if (!lockPath || !fs.existsSync(lockPath)) {
      return {
        available: false,
        status: 'ERROR',
        reason: 'ENGINE_INSTALLATION_INVALID',
        message: 'Missing modules/pptx/package-lock.json for installed pptx2html module',
        engineRevision: PPTX_ENGINE_REVISION,
      }
    }

    const lockJson = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    const resolvedUrl = lockJson?.packages?.['node_modules/pptx2html']?.resolved ?? ''
    if (!resolvedUrl.includes(PPTX_ENGINE_REVISION)) {
      return {
        available: false,
        status: 'ERROR',
        reason: 'ENGINE_REVISION_MISMATCH',
        message: `Installed pptx2html revision does not match pinned ${PPTX_ENGINE_REVISION}`,
        engineRevision: PPTX_ENGINE_REVISION,
      }
    }

    const resolvedPaths = {}
    for (const [relFile, expectedHash] of Object.entries(PINNED_ENGINE_FILE_HASHES)) {
      const fullPath = resolvePathInsideRoot(engineRoot, relFile)
      if (!fullPath || !fs.existsSync(fullPath)) {
        return {
          available: false,
          status: 'ERROR',
          reason: 'ENGINE_INSTALLATION_INVALID',
          message: `Missing pinned pptx2html file: ${relFile}`,
          engineRevision: PPTX_ENGINE_REVISION,
        }
      }
      const fileStat = fs.lstatSync(fullPath)
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
        return {
          available: false,
          status: 'ERROR',
          reason: 'ENGINE_INSTALLATION_INVALID',
          message: `Pinned pptx2html file must be a real file: ${relFile}`,
          engineRevision: PPTX_ENGINE_REVISION,
        }
      }
      const actualHash = sha256Hex(fs.readFileSync(fullPath))
      if (actualHash !== expectedHash) {
        return {
          available: false,
          status: 'ERROR',
          reason: 'ENGINE_REVISION_MISMATCH',
          message: `SHA-256 mismatch for pinned pptx2html file: ${relFile}`,
          engineRevision: PPTX_ENGINE_REVISION,
        }
      }
      resolvedPaths[relFile] = fullPath
    }

    const [engineMod, playerMod, webimageMod, xmlMod, runtimeEngineMod] = await Promise.all([
      import(pathToFileURL(resolvedPaths['src/index.js']).href),
      import(pathToFileURL(resolvedPaths['src/generated/player-source.js']).href),
      import(pathToFileURL(resolvedPaths['src/util/webimage.js']).href),
      import(pathToFileURL(resolvedPaths['src/util/xml.js']).href),
      import(pathToFileURL(resolvedPaths['src/runtime/engine.js']).href),
    ])

    cachedParseXml = xmlMod.parseXml

    return {
      available: true,
      status: 'AVAILABLE',
      reason: null,
      message: null,
      engineRevision: PPTX_ENGINE_REVISION,
      engine: {
        loadPresentation: engineMod.loadPresentation,
        renderDocument: engineMod.renderDocument,
        PLAYER_SOURCE: playerMod.PLAYER_SOURCE,
        toWebImage: webimageMod.toWebImage,
        parseXml: xmlMod.parseXml,
        stepEnd: runtimeEngineMod.stepEnd,
      },
    }
  } catch (error) {
    return {
      available: false,
      status: 'ERROR',
      reason: 'ENGINE_LOAD_FAILED',
      message: error?.message || 'Failed to load pptx2html engine',
      engineRevision: PPTX_ENGINE_REVISION,
    }
  }
}

const assertNoSymlinkChain = (rootDir, targetPath, errorCode = 'SOURCE_SYMLINK_FORBIDDEN') => {
  const resolvedRoot = path.resolve(rootDir)
  const resolvedTarget = path.resolve(targetPath)
  if (!isPathInsideRoot(resolvedRoot, resolvedTarget)) {
    throw new PptxPreparationError('SOURCE_PATH_OUTSIDE_ROOT', 'Path is outside the allowed root')
  }
  const rel = path.relative(resolvedRoot, resolvedTarget)
  const segments = rel ? rel.split(path.sep) : []
  let current = resolvedRoot
  if (fs.existsSync(current)) {
    const rootStat = fs.lstatSync(current)
    if (rootStat.isSymbolicLink()) {
      throw new PptxPreparationError(errorCode, 'Root directory must not be a symbolic link')
    }
  }
  for (const segment of segments) {
    current = path.join(current, segment)
    if (fs.existsSync(current)) {
      const stat = fs.lstatSync(current)
      if (stat.isSymbolicLink()) {
        throw new PptxPreparationError(errorCode, `Symbolic link is forbidden: ${segment}`)
      }
    }
  }
}

const isSafeZipEntryName = (name) => {
  if (typeof name !== 'string' || name.length === 0 || name.length > 512) return false
  if (
    name.startsWith('/') ||
    name.includes('\\') ||
    name.includes('\0') ||
    name.includes(':') ||
    /%2e|%2f|%5c/i.test(name)
  ) {
    return false
  }
  const segments = name.split('/')
  return segments.every((seg) => seg !== '..' && seg !== '.')
}

const findSingleValidEocdOffset = (bytes) => {
  const minOffset = Math.max(0, bytes.length - 65557)
  let foundOffset = -1
  let eocdCount = 0

  for (let offset = bytes.length - 22; offset >= minOffset; offset -= 1) {
    const sig = bytes.readUInt32LE(offset)
    if (sig === ZIP64_EOCD_LOCATOR_MAGIC) {
      throw new PptxPreparationError('ZIP_CORRUPT', 'ZIP64 archives are not supported')
    }
    if (sig === ZIP_EOCD_MAGIC) {
      eocdCount += 1
      if (eocdCount > 1) {
        throw new PptxPreparationError('ZIP_CORRUPT', 'Multiple ZIP End of Central Directory signatures are forbidden')
      }
      const commentLength = bytes.readUInt16LE(offset + 20)
      if (commentLength !== 0 || offset + 22 !== bytes.length) {
        throw new PptxPreparationError('ZIP_CORRUPT', 'ZIP End of Central Directory comment or trailing bytes are forbidden')
      }
      foundOffset = offset
    }
  }

  return foundOffset
}

const buildCanonicalZipBuffer = (entries) => {
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const [name, data] of entries.entries()) {
    const rawData = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const nameBytes = Buffer.from(name, 'utf8')
    const crc = computeCrc32(rawData)
    const flags = 0x0800
    const method = 0

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(ZIP_LOCAL_MAGIC, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(flags, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(rawData.length, 18)
    localHeader.writeUInt32LE(rawData.length, 22)
    localHeader.writeUInt16LE(nameBytes.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBytes, rawData)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(ZIP_CENTRAL_MAGIC, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(flags, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(rawData.length, 20)
    centralHeader.writeUInt32LE(rawData.length, 24)
    centralHeader.writeUInt16LE(nameBytes.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBytes)
    offset += localHeader.length + nameBytes.length + rawData.length
  }

  const centralDirSize = centralParts.reduce((acc, part) => acc + part.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(ZIP_EOCD_MAGIC, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.size, 8)
  eocd.writeUInt16LE(entries.size, 10)
  eocd.writeUInt32LE(centralDirSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return new Uint8Array(Buffer.concat([...localParts, ...centralParts, eocd]))
}

const decodeXmlEntitiesBasic = (input) => {
  if (typeof input !== 'string' || !input.includes('&')) return input
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|apos|quot);/g, (full, entity) => {
    if (entity === 'lt') return '<'
    if (entity === 'gt') return '>'
    if (entity === 'amp') return '&'
    if (entity === 'apos') return "'"
    if (entity === 'quot') return '"'
    if (entity.startsWith('#x')) {
      const code = Number.parseInt(entity.slice(2), 16)
      return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10)
      return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
    }
    return full
  })
}

const parseXmlTreeFallback = (src) => {
  const root = { name: '#document', local: '#document', attrs: {}, children: [], text: '' }
  const stack = [root]
  const tagRegex = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<(\/?)([^\s/>]+)([\s\S]*?)(\/?)>/g
  let match = tagRegex.exec(src)
  while (match) {
    const full = match[0]
    if (!full.startsWith('<!')) {
      const isClose = match[1] === '/'
      const rawName = match[2]
      const attrSrc = match[3] || ''
      const isSelfClosing = match[4] === '/'
      if (isClose) {
        if (stack.length > 1) stack.pop()
      } else if (!rawName.startsWith('?')) {
        const attrs = {}
        const attrRegex = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
        let aMatch = attrRegex.exec(attrSrc)
        while (aMatch) {
          attrs[aMatch[1]] = decodeXmlEntitiesBasic(aMatch[2] ?? aMatch[3] ?? '')
          aMatch = attrRegex.exec(attrSrc)
        }
        const colon = rawName.indexOf(':')
        const node = {
          name: rawName,
          local: colon >= 0 ? rawName.slice(colon + 1) : rawName,
          attrs,
          children: [],
          text: '',
        }
        stack[stack.length - 1].children.push(node)
        if (!isSelfClosing) stack.push(node)
      }
    }
    match = tagRegex.exec(src)
  }
  return root.children[0] || root
}

const walkXmlNodes = (node, visitor) => {
  if (!node) return
  visitor(node)
  for (const child of node.children || []) {
    walkXmlNodes(child, visitor)
  }
}

const inspectXmlPartSecurity = ({ name, text, budgets, parseXml, groupBudgetState }) => {
  if (/<!ENTITY\b/i.test(text) || /<!DOCTYPE\b/i.test(text)) {
    throw new PptxPreparationError('XML_ENTITY_FORBIDDEN', `XML entity or DOCTYPE declarations are forbidden in ${name}`)
  }

  const lower = name.toLowerCase()
  const xmlTree = (parseXml || parseXmlTreeFallback)(text)
  if (!xmlTree) return

  let parCountInSlide = 0
  walkXmlNodes(xmlTree, (node) => {
    const localName = node.local || ''
    const nodeName = node.name || ''

    if (lower === '[content_types].xml') {
      const contentType = String(node.attrs?.ContentType || '')
      if (/macroEnabled|vbaProject/i.test(contentType)) {
        throw new PptxPreparationError('FORBIDDEN_MACRO_CONTENT', 'Macro-enabled content type is forbidden')
      }
      if (/oleObject|activeX/i.test(contentType)) {
        throw new PptxPreparationError('FORBIDDEN_EXECUTABLE_OR_OLE', 'OLE/ActiveX content type is forbidden')
      }
    }

    if (
      localName === 'oleObj' ||
      localName === 'control' ||
      localName === 'controls' ||
      localName === 'OLEObject' ||
      nodeName === 'p:oleObj' ||
      nodeName === 'p:control' ||
      nodeName === 'p:controls' ||
      nodeName === 'v:ole'
    ) {
      throw new PptxPreparationError(
        'FORBIDDEN_EXECUTABLE_OR_OLE',
        `OLE object or ActiveX control is forbidden in ${name}`,
      )
    }

    const actionAttr = String(node.attrs?.action || '')
    if (/ppaction:\/\/(?:macro|program|ole)/i.test(actionAttr)) {
      throw new PptxPreparationError(
        'FORBIDDEN_EXECUTABLE_OR_OLE',
        `Executable action (${actionAttr}) is forbidden in ${name}`,
      )
    }

    if (lower.endsWith('.rels') && localName === 'Relationship') {
      const relType = String(node.attrs?.Type || '')
      const relTarget = String(node.attrs?.Target || '').trim()
      const relMode = String(node.attrs?.TargetMode || '').trim()

      if (/vbaProject/i.test(relType)) {
        throw new PptxPreparationError('FORBIDDEN_MACRO_CONTENT', `VBA relationship in ${name}`)
      }
      if (/(?:oleObject|control|activeX|package)$/i.test(relType)) {
        throw new PptxPreparationError('FORBIDDEN_EXECUTABLE_OR_OLE', `OLE/ActiveX relationship in ${name}`)
      }

      const isHyperlinkRel = /\/relationships\/hyperlink$/i.test(relType)
      if (/^(?:javascript|vbscript|data|file):/i.test(relTarget) || relTarget.startsWith('\\\\')) {
        throw new PptxPreparationError(
          'EXTERNAL_RESOURCE_FORBIDDEN',
          `Forbidden URI scheme in relationship target (${name})`,
        )
      }
      if (
        !isHyperlinkRel &&
        (relMode.toLowerCase() === 'external' || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(relTarget))
      ) {
        throw new PptxPreparationError(
          'EXTERNAL_RESOURCE_FORBIDDEN',
          `External resource download is forbidden in ${name}: ${relTarget}`,
        )
      }
    }

    if (/^ppt\/slides\/slide\d+\.xml$/i.test(lower) && nodeName === 'p:par') {
      parCountInSlide += 1
    }
  })

  if (parCountInSlide > 0 && budgets) {
    // Allow deep native wrappers per click step while stopping structural time-node bombs before loadPresentation.
    const maxParPerSlide = Math.max(2048, budgets.maxGroupsPerPage * 64)
    if (parCountInSlide > maxParPerSlide) {
      throw new PptxPreparationError(
        'BUDGET_GROUPS_PER_PAGE_EXCEEDED',
        `Slide ${name} exceeds structural timing node limit (${parCountInSlide} > ${maxParPerSlide})`,
      )
    }
    groupBudgetState.totalParNodes += parCountInSlide
    const maxTotalPar = Math.max(8192, budgets.maxTotalGroups * 64)
    if (groupBudgetState.totalParNodes > maxTotalPar) {
      throw new PptxPreparationError(
        'BUDGET_TOTAL_GROUPS_EXCEEDED',
        `Presentation exceeds total structural timing node limit (${groupBudgetState.totalParNodes} > ${maxTotalPar})`,
      )
    }
  }
}

export const inspectAndValidatePptxArchive = (bytes, budgets, budgetTracker, parseXml = cachedParseXml) => {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new PptxPreparationError('INVALID_INPUT_BYTES', 'PPTX input bytes are empty')
  }
  if (bytes.length > budgets.maxInputBytes) {
    throw new PptxPreparationError('BUDGET_INPUT_BYTES_EXCEEDED', 'Input file exceeds maxInputBytes budget')
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(OLE2_MAGIC)) {
    throw new PptxPreparationError(
      'ZIP_ENCRYPTED',
      'OLE2 compound container (encrypted PPTX or legacy binary PPT) is forbidden',
    )
  }
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== ZIP_LOCAL_MAGIC) {
    throw new PptxPreparationError('ZIP_CORRUPT', 'File is not a valid ZIP archive')
  }

  const eocdOffset = findSingleValidEocdOffset(bytes)
  if (eocdOffset < 0) {
    throw new PptxPreparationError('ZIP_CORRUPT', 'Missing or corrupt ZIP End of Central Directory')
  }

  const diskNumber = bytes.readUInt16LE(eocdOffset + 4)
  const cdDisk = bytes.readUInt16LE(eocdOffset + 6)
  const diskEntries = bytes.readUInt16LE(eocdOffset + 8)
  const totalEntries = bytes.readUInt16LE(eocdOffset + 10)
  const cdSize = bytes.readUInt32LE(eocdOffset + 12)
  const cdOffset = bytes.readUInt32LE(eocdOffset + 16)

  if (diskNumber !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    throw new PptxPreparationError('ZIP_CORRUPT', 'Multi-disk ZIP archives are not supported')
  }
  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize !== eocdOffset
  ) {
    throw new PptxPreparationError('ZIP_CORRUPT', 'Corrupt or unsupported Central Directory bounds')
  }
  if (totalEntries === 0) {
    throw new PptxPreparationError('ZIP_CORRUPT', 'ZIP archive has no entries')
  }
  if (totalEntries > budgets.maxZipParts) {
    throw new PptxPreparationError(
      'BUDGET_ZIP_PARTS_EXCEEDED',
      `ZIP part count ${totalEntries} exceeds maxZipParts ${budgets.maxZipParts}`,
    )
  }

  const entries = new Map()
  const localRanges = []
  let totalExpandedBytes = 0
  let cursor = cdOffset
  let slidePartCount = 0

  for (let i = 0; i < totalEntries; i += 1) {
    if (budgetTracker) budgetTracker()
    if (cursor + 46 > eocdOffset || bytes.readUInt32LE(cursor) !== ZIP_CENTRAL_MAGIC) {
      throw new PptxPreparationError('ZIP_CORRUPT', `Invalid Central Directory header at entry ${i}`)
    }

    const flags = bytes.readUInt16LE(cursor + 8)
    const method = bytes.readUInt16LE(cursor + 10)
    const expectedCrc32 = bytes.readUInt32LE(cursor + 16)
    const compressedSize = bytes.readUInt32LE(cursor + 20)
    const uncompressedSize = bytes.readUInt32LE(cursor + 24)
    const nameLen = bytes.readUInt16LE(cursor + 28)
    const extraLen = bytes.readUInt16LE(cursor + 30)
    const commentLen = bytes.readUInt16LE(cursor + 32)
    const externalAttrs = bytes.readUInt32LE(cursor + 38)
    const localHeaderOffset = bytes.readUInt32LE(cursor + 42)

    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen
    if (nextCursor > eocdOffset) {
      throw new PptxPreparationError('ZIP_CORRUPT', `Truncated Central Directory entry ${i}`)
    }

    const rawNameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLen)
    const isUtf8 = (flags & 0x800) !== 0
    if (!isUtf8 && rawNameBytes.some((b) => b > 0x7f)) {
      throw new PptxPreparationError('ZIP_CORRUPT', 'Non-ASCII ZIP filename must declare UTF-8 flag (0x800)')
    }
    const name = rawNameBytes.toString('utf8')
    cursor = nextCursor

    if ((flags & 0x01) !== 0 || (flags & 0x40) !== 0 || method === 99) {
      throw new PptxPreparationError('ZIP_ENCRYPTED', `Encrypted ZIP entry is forbidden: ${name}`)
    }

    const unixMode = (externalAttrs >>> 16) & 0o170000
    if (unixMode === 0o120000) {
      throw new PptxPreparationError('ZIP_SYMLINK_FORBIDDEN', `Symbolic link entry in ZIP is forbidden: ${name}`)
    }

    if (!isSafeZipEntryName(name)) {
      throw new PptxPreparationError('ZIP_PATH_TRAVERSAL', `Unsafe ZIP entry path: ${name}`)
    }

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new PptxPreparationError('ZIP_CORRUPT', 'ZIP64 entries are not supported')
    }

    if (localHeaderOffset + 30 > cdOffset || bytes.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_MAGIC) {
      throw new PptxPreparationError('ZIP_CORRUPT', `Invalid local header for entry ${name}`)
    }

    const localFlags = bytes.readUInt16LE(localHeaderOffset + 6)
    const localMethod = bytes.readUInt16LE(localHeaderOffset + 8)
    const localCrc32 = bytes.readUInt32LE(localHeaderOffset + 14)
    const localCompressedSize = bytes.readUInt32LE(localHeaderOffset + 18)
    const localUncompressedSize = bytes.readUInt32LE(localHeaderOffset + 22)
    const localNameLen = bytes.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = bytes.readUInt16LE(localHeaderOffset + 28)

    if ((localFlags & 0x01) !== 0 || (localFlags & 0x40) !== 0) {
      throw new PptxPreparationError('ZIP_ENCRYPTED', `Encrypted local header for entry ${name}`)
    }
    if (localMethod !== method) {
      throw new PptxPreparationError('ZIP_CORRUPT', `Local/Central header compression method mismatch for ${name}`)
    }
    const localNameEnd = localHeaderOffset + 30 + localNameLen
    if (localNameEnd + localExtraLen > cdOffset) {
      throw new PptxPreparationError('ZIP_CORRUPT', `Truncated local header for entry ${name}`)
    }
    const localNameBytes = bytes.subarray(localHeaderOffset + 30, localNameEnd)
    if (!localNameBytes.equals(rawNameBytes)) {
      throw new PptxPreparationError('ZIP_CORRUPT', `Local/Central filename mismatch for ${name}`)
    }

    const dataStart = localNameEnd + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > cdOffset) {
      throw new PptxPreparationError('ZIP_CORRUPT', `Entry data out of bounds for ${name}`)
    }

    let rangeEnd = dataEnd
    if ((localFlags & 0x08) !== 0) {
      if (dataEnd + 16 <= cdOffset && bytes.readUInt32LE(dataEnd) === ZIP_DATA_DESC_MAGIC) {
        const descCrc = bytes.readUInt32LE(dataEnd + 4)
        const descCsize = bytes.readUInt32LE(dataEnd + 8)
        const descUsize = bytes.readUInt32LE(dataEnd + 12)
        if (descCrc !== expectedCrc32 || descCsize !== compressedSize || descUsize !== uncompressedSize) {
          throw new PptxPreparationError('ZIP_CORRUPT', `ZIP data descriptor mismatch for ${name}`)
        }
        rangeEnd += 16
      } else if (dataEnd + 12 <= cdOffset) {
        const descCrc = bytes.readUInt32LE(dataEnd)
        const descCsize = bytes.readUInt32LE(dataEnd + 4)
        const descUsize = bytes.readUInt32LE(dataEnd + 8)
        if (descCrc !== expectedCrc32 || descCsize !== compressedSize || descUsize !== uncompressedSize) {
          throw new PptxPreparationError('ZIP_CORRUPT', `ZIP data descriptor mismatch for ${name}`)
        }
        rangeEnd += 12
      } else {
        throw new PptxPreparationError('ZIP_CORRUPT', `Missing ZIP data descriptor for ${name}`)
      }
    } else if (
      localCrc32 !== expectedCrc32 ||
      localCompressedSize !== compressedSize ||
      localUncompressedSize !== uncompressedSize
    ) {
      throw new PptxPreparationError('ZIP_CORRUPT', `Local/Central size or CRC mismatch for ${name}`)
    }

    localRanges.push({ start: localHeaderOffset, end: rangeEnd })

    if (name.endsWith('/')) continue

    if (entries.has(name)) {
      throw new PptxPreparationError('ZIP_CORRUPT', `Duplicate ZIP entry: ${name}`)
    }

    if (method !== 0 && method !== 8) {
      throw new PptxPreparationError('ZIP_UNSUPPORTED_METHOD', `Unsupported ZIP compression method ${method}`)
    }

    if (uncompressedSize > budgets.maxZipEntryBytes) {
      throw new PptxPreparationError(
        'BUDGET_ZIP_EXPANDED_EXCEEDED',
        `ZIP entry ${name} exceeds maxZipEntryBytes (${uncompressedSize} > ${budgets.maxZipEntryBytes})`,
      )
    }

    totalExpandedBytes += uncompressedSize
    if (totalExpandedBytes > budgets.maxZipExpandedBytes) {
      throw new PptxPreparationError(
        'BUDGET_ZIP_EXPANDED_EXCEEDED',
        `Total expanded ZIP bytes ${totalExpandedBytes} exceed maxZipExpandedBytes ${budgets.maxZipExpandedBytes}`,
      )
    }

    if (uncompressedSize > 4096) {
      const ratio = uncompressedSize / Math.max(1, compressedSize)
      if (ratio > budgets.maxCompressionRatio) {
        throw new PptxPreparationError(
          'BUDGET_COMPRESSION_RATIO_EXCEEDED',
          `ZIP entry ${name} compression ratio ${ratio.toFixed(1)} exceeds maxCompressionRatio ${budgets.maxCompressionRatio}`,
        )
      }
    }

    const compressedSlice = bytes.subarray(dataStart, dataEnd)
    let expanded
    try {
      expanded =
        method === 0
          ? Buffer.from(compressedSlice)
          : zlib.inflateRawSync(compressedSlice, { maxOutputLength: budgets.maxZipEntryBytes })
    } catch (error) {
      if (error && error.code === 'ERR_BUFFER_TOO_LARGE') {
        throw new PptxPreparationError(
          'BUDGET_ZIP_EXPANDED_EXCEEDED',
          `Decompressed entry ${name} exceeded maxZipEntryBytes`,
        )
      }
      throw new PptxPreparationError('ZIP_CORRUPT', `Failed to decompress entry ${name}`)
    }

    if (expanded.length !== uncompressedSize) {
      throw new PptxPreparationError('ZIP_CORRUPT', `Size mismatch after decompressing ${name}`)
    }

    const actualCrc32 = computeCrc32(expanded)
    if (actualCrc32 !== expectedCrc32) {
      throw new PptxPreparationError('ZIP_CORRUPT', `CRC32 mismatch for entry ${name}`)
    }

    const lowerName = name.toLowerCase()
    if (lowerName === 'encryptioninfo' || lowerName === 'encryptedpackage') {
      throw new PptxPreparationError('ZIP_ENCRYPTED', 'Encrypted OOXML package is forbidden')
    }
    if (
      lowerName.endsWith('vbaproject.bin') ||
      lowerName.endsWith('vbadata.xml') ||
      lowerName.includes('/vba')
    ) {
      throw new PptxPreparationError('FORBIDDEN_MACRO_CONTENT', `VBA macro part is forbidden: ${name}`)
    }
    if (
      lowerName.startsWith('ppt/embeddings/') ||
      lowerName.startsWith('ppt/activex/') ||
      /\.(exe|dll|ocx|bat|cmd|ps1|vbs|js|jar|msi|com|scr)$/i.test(lowerName) ||
      (lowerName.endsWith('.bin') && !lowerName.startsWith('ppt/printersettings/'))
    ) {
      throw new PptxPreparationError(
        'FORBIDDEN_EXECUTABLE_OR_OLE',
        `Executable, OLE, or ActiveX part is forbidden: ${name}`,
      )
    }

    if (/^ppt\/slides\/slide\d+\.xml$/i.test(lowerName)) {
      slidePartCount += 1
      if (slidePartCount > budgets.maxPages) {
        throw new PptxPreparationError(
          'BUDGET_PAGES_EXCEEDED',
          `Slide count ${slidePartCount} exceeds maxPages ${budgets.maxPages}`,
        )
      }
    }

    entries.set(name, expanded)
  }

  if (cursor !== eocdOffset) {
    throw new PptxPreparationError('ZIP_CORRUPT', 'Central Directory size mismatch')
  }

  localRanges.sort((a, b) => a.start - b.start)
  if (localRanges.length === 0 || localRanges[0].start !== 0 || localRanges[localRanges.length - 1].end !== cdOffset) {
    throw new PptxPreparationError('ZIP_CORRUPT', 'ZIP local entries do not contiguously span archive payload')
  }
  for (let i = 1; i < localRanges.length; i += 1) {
    if (localRanges[i].start !== localRanges[i - 1].end) {
      throw new PptxPreparationError('ZIP_CORRUPT', 'Hidden gaps or overlapping local headers in ZIP archive')
    }
  }

  if (!entries.has('[Content_Types].xml') || !entries.has('ppt/presentation.xml')) {
    throw new PptxPreparationError('INVALID_PPTX_STRUCTURE', 'Missing mandatory OOXML presentation parts')
  }

  const groupBudgetState = { totalParNodes: 0 }
  for (const [name, content] of entries.entries()) {
    if (budgetTracker) budgetTracker()
    const lower = name.toLowerCase()
    if (lower.endsWith('.xml') || lower.endsWith('.rels') || lower.endsWith('.vml')) {
      const text = content.toString('utf8')
      inspectXmlPartSecurity({ name, text, budgets, parseXml, groupBudgetState })
    }
  }

  return entries
}

const isSafeSvgCssValue = (rawCss) => {
  const value = String(rawCss || '')
  if (
    value.includes('\\') ||
    /@import\b/i.test(value) ||
    /expression\s*\(/i.test(value) ||
    /-moz-binding\b/i.test(value) ||
    /javascript\s*:/i.test(value) ||
    /vbscript\s*:/i.test(value) ||
    /<\//.test(value)
  ) {
    return false
  }
  const urlRegex = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi
  let match = urlRegex.exec(value)
  while (match) {
    const inner = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (!SAFE_FRAGMENT_REF_PATTERN.test(inner)) {
      return false
    }
    match = urlRegex.exec(value)
  }
  return true
}

export const validateSafeSvgContent = (svgBytes, parseXml = cachedParseXml) => {
  const text = Buffer.from(svgBytes).toString('utf8')
  if (/<!ENTITY\b/i.test(text) || /<!DOCTYPE\b/i.test(text)) {
    throw new PptxPreparationError('UNSAFE_SVG_RESOURCE', 'SVG resource contains forbidden DOCTYPE or ENTITY declarations')
  }
  const root = (parseXml || parseXmlTreeFallback)(text)
  if (!root || root.local !== 'svg') {
    throw new PptxPreparationError('UNSAFE_SVG_RESOURCE', 'SVG resource does not have an <svg> root element')
  }

  const styleTagRegex = /<(?:[A-Za-z0-9_.-]+:)?style\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?style>/gi
  let styleMatch = styleTagRegex.exec(text)
  while (styleMatch) {
    const rawBody = styleMatch[1].replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/i, '$1')
    const decodedBody = decodeXmlEntitiesBasic(rawBody)
    if (!isSafeSvgCssValue(decodedBody)) {
      throw new PptxPreparationError('UNSAFE_SVG_RESOURCE', 'SVG resource contains forbidden CSS in <style>')
    }
    styleMatch = styleTagRegex.exec(text)
  }

  walkXmlNodes(root, (node) => {
    if (!ALLOWED_SVG_ELEMENTS.has(node.local)) {
      throw new PptxPreparationError(
        'UNSAFE_SVG_RESOURCE',
        `SVG resource contains forbidden element <${node.name || node.local}>`,
      )
    }

    if (node.local === 'style') {
      if (node.children?.length > 0) {
        throw new PptxPreparationError('UNSAFE_SVG_RESOURCE', 'SVG <style> element cannot contain child elements')
      }
      if (node.text && !isSafeSvgCssValue(node.text)) {
        throw new PptxPreparationError('UNSAFE_SVG_RESOURCE', 'SVG resource contains forbidden CSS in <style>')
      }
    }

    for (const [rawAttrName, rawAttrValue] of Object.entries(node.attrs || {})) {
      const colonIdx = rawAttrName.indexOf(':')
      const localAttr = (colonIdx >= 0 ? rawAttrName.slice(colonIdx + 1) : rawAttrName).toLowerCase()
      const fullAttrLower = rawAttrName.toLowerCase()
      const attrVal = String(rawAttrValue ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim()

      if (/^on[a-z]/i.test(localAttr) || /^on[a-z]/i.test(fullAttrLower)) {
        throw new PptxPreparationError('UNSAFE_SVG_RESOURCE', `SVG resource contains forbidden event attribute ${rawAttrName}`)
      }

      if (localAttr === 'href' || localAttr === 'src' || fullAttrLower === 'xlink:href') {
        if (attrVal && !SAFE_FRAGMENT_REF_PATTERN.test(attrVal) && !SAFE_RASTER_DATA_URI_PATTERN.test(attrVal)) {
          throw new PptxPreparationError(
            'UNSAFE_SVG_RESOURCE',
            `SVG resource contains forbidden reference target in ${rawAttrName}`,
          )
        }
      } else if (
        localAttr === 'style' ||
        localAttr === 'fill' ||
        localAttr === 'stroke' ||
        localAttr === 'filter' ||
        localAttr === 'clip-path' ||
        localAttr === 'mask'
      ) {
        if (!isSafeSvgCssValue(attrVal)) {
          throw new PptxPreparationError(
            'UNSAFE_SVG_RESOURCE',
            `SVG resource contains forbidden CSS value in ${rawAttrName}`,
          )
        }
      }
    }
  })
}

export const parseWavDurationMs = (bytes) => {
  if (!bytes || bytes.length < 44) return null
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return null
  }
  let offset = 12
  let byteRate = 0
  let dataBytes = 0
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4)
    const chunkSize = buf.readUInt32LE(offset + 4)
    const chunkDataStart = offset + 8
    if (chunkDataStart + chunkSize > buf.length) break
    if (chunkId === 'fmt ' && chunkSize >= 16) {
      byteRate = buf.readUInt32LE(chunkDataStart + 8)
    } else if (chunkId === 'data') {
      dataBytes = chunkSize
      if (byteRate > 0) break
    }
    offset = chunkDataStart + chunkSize + (chunkSize % 2)
  }
  if (byteRate <= 0 || dataBytes <= 0) return null
  return Math.round((dataBytes / byteRate) * 1000)
}

const MP3_BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
const MP3_BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
const MP3_SAMPLE_RATES = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
}

export const parseMp3DurationMs = (bytes) => {
  if (!bytes || bytes.length < 4) return null
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0
  if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'ID3') {
    const tagSize =
      ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f)
    offset = 10 + tagSize
  }

  let totalMs = 0
  let frames = 0
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff || (buf[offset + 1] & 0xe0) !== 0xe0) {
      offset += 1
      continue
    }
    const versionBits = (buf[offset + 1] >> 3) & 0x03
    const layerBits = (buf[offset + 1] >> 1) & 0x03
    const bitrateIdx = (buf[offset + 2] >> 4) & 0x0f
    const sampleRateIdx = (buf[offset + 2] >> 2) & 0x03
    const padding = (buf[offset + 2] >> 1) & 0x01
    const sampleRates = MP3_SAMPLE_RATES[versionBits]
    if (!sampleRates || layerBits !== 1 || bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) {
      offset += 1
      continue
    }
    const sampleRate = sampleRates[sampleRateIdx]
    const bitrateKbps = versionBits === 3 ? MP3_BITRATES_V1_L3[bitrateIdx] : MP3_BITRATES_V2_L3[bitrateIdx]
    const samplesPerFrame = versionBits === 3 ? 1152 : 576
    const frameLen = Math.floor(((samplesPerFrame / 8) * bitrateKbps * 1000) / sampleRate) + padding
    if (frameLen < 4 || offset + frameLen > buf.length) break

    if (frames === 0) {
      const channelMode = (buf[offset + 3] >> 6) & 0x03
      const sideInfo = versionBits === 3 ? (channelMode === 3 ? 17 : 32) : channelMode === 3 ? 9 : 17
      const xingOffset = offset + 4 + sideInfo
      if (xingOffset + 12 <= buf.length) {
        const tag = buf.toString('ascii', xingOffset, xingOffset + 4)
        if ((tag === 'Xing' || tag === 'Info') && (buf.readUInt32BE(xingOffset + 4) & 0x01) !== 0) {
          const vbrFrames = buf.readUInt32BE(xingOffset + 8)
          if (vbrFrames > 0) return Math.round((vbrFrames * samplesPerFrame * 1000) / sampleRate)
        }
      }
      const vbriOffset = offset + 4 + 32
      if (vbriOffset + 18 <= buf.length && buf.toString('ascii', vbriOffset, vbriOffset + 4) === 'VBRI') {
        const vbriFrames = buf.readUInt32BE(vbriOffset + 14)
        if (vbriFrames > 0) return Math.round((vbriFrames * samplesPerFrame * 1000) / sampleRate)
      }
    }

    totalMs += (samplesPerFrame * 1000) / sampleRate
    frames += 1
    offset += frameLen
  }
  return frames > 0 ? Math.round(totalMs) : null
}

const assertSafeFontTypeface = (typeface) => {
  if (typeof typeface !== 'string' || !typeface) return
  if (UNSAFE_FONT_CHAR_PATTERN.test(typeface)) {
    throw new PptxPreparationError(
      'FORBIDDEN_FONT_NAME',
      `Presentation font typeface contains unsafe characters: ${typeface.slice(0, 64)}`,
    )
  }
}

const validateStyleFonts = (styleObj) => {
  if (!styleObj || typeof styleObj !== 'object') return
  assertSafeFontTypeface(styleObj.latin)
  assertSafeFontTypeface(styleObj.ea)
  assertSafeFontTypeface(styleObj.cs)
  assertSafeFontTypeface(styleObj.font)
  if (styleObj.bullet && typeof styleObj.bullet === 'object') {
    assertSafeFontTypeface(styleObj.bullet.font)
  }
}

const validateAndStripTextObject = (textObj) => {
  if (!textObj || !Array.isArray(textObj.paragraphs)) return
  validateStyleFonts(textObj)
  for (const para of textObj.paragraphs) {
    validateStyleFonts(para)
    validateStyleFonts(para.defaultRun)
    for (const run of para.runs || []) {
      validateStyleFonts(run)
      delete run.link
      delete run.hover
    }
  }
}

const stripPresentationActiveMetadata = (pres) => {
  pres.props = {}
  pres.show = {
    loop: false,
    kiosk: false,
    useTimings: false,
    showNarration: true,
    showAnimation: true,
  }

  for (const fontEntry of pres.fonts || []) {
    assertSafeFontTypeface(fontEntry?.typeface)
  }
  if (pres.theme && Array.isArray(pres.theme.fonts)) {
    for (const fontEntry of pres.theme.fonts) {
      assertSafeFontTypeface(fontEntry?.typeface || fontEntry)
    }
  }
  validateStyleFonts(pres.defaultTextStyle)

  const stripElementLinksAndValidateFonts = (elements) => {
    for (const el of elements || []) {
      delete el.link
      delete el.hover
      validateAndStripTextObject(el.text)
      if (Array.isArray(el.children)) {
        stripElementLinksAndValidateFonts(el.children)
      }
      if (el.table && Array.isArray(el.table.rows)) {
        for (const row of el.table.rows) {
          for (const cell of row.cells || []) {
            validateAndStripTextObject(cell.text)
          }
        }
      }
    }
  }

  for (const slide of pres.slides || []) {
    slide.notes = null
    slide.name = ''
    stripElementLinksAndValidateFonts(slide.elements)
  }
}

const extractSlideRehearsalTimingsMap = (pres, parseXml) => {
  const pkg = pres.media?.pkg
  const bySlideIndex = new Map()
  if (!pkg) return bySlideIndex

  for (const slide of pres.slides || []) {
    const partName = slide.part
    if (!partName) continue
    const tagRels = pkg.relsByType ? pkg.relsByType(partName, 'tags') : []
    let segments = null
    for (const rel of tagRels || []) {
      if (rel.external || !pkg.has(rel.partName)) continue
      const xml = pkg.xml ? pkg.xml(rel.partName) : parseXml(pkg.text(rel.partName))
      if (!xml) continue
      for (const tagNode of xml.find ? xml.find('p:tag') : []) {
        if (tagNode.attr('name', '').toUpperCase() === 'TIMING') {
          const rawVal = tagNode.attr('val', '')
          const tokens = rawVal
            .split('|')
            .map((t) => t.trim())
            .filter((t) => t.length > 0)
          if (tokens.length > 0) {
            const nums = tokens.map(Number)
            if (nums.some((n) => !Number.isFinite(n) || n < 0)) {
              segments = { invalid: true, values: [] }
            } else {
              const hasDecimal = tokens.some((t) => t.includes('.'))
              const advTm = slide.transition?.advTm
              const sumNums = nums.reduce((acc, n) => acc + n, 0)
              const scale =
                hasDecimal ||
                (Number.isFinite(advTm) &&
                  advTm > 0 &&
                  sumNums > 0 &&
                  (Math.abs(sumNums * 1000 - advTm) < 50 || (sumNums * 1000 <= advTm + 50 && sumNums < advTm / 50)))
                  ? 1000
                  : 1
              segments = { invalid: false, values: nums.map((n) => Math.round(n * scale)) }
            }
          }
        }
      }
    }
    bySlideIndex.set(slide.index, segments)
  }
  return bySlideIndex
}

const isBehaviourInfinite = (b) => {
  if (!b) return false
  if (b.dur === Infinity || b.repeat === Infinity || b.repeatDur === Infinity) return true
  if (Array.isArray(b.wrappers)) {
    for (const w of b.wrappers) {
      if (w.dur === Infinity || w.repeat === Infinity || w.repeatDur === Infinity) return true
    }
  }
  return false
}

const isStepInfinite = (step) => {
  if (!step) return false
  if (!Number.isFinite(step.dur)) return true
  return (step.behaviours || []).some(isBehaviourInfinite)
}

const countTextIterationUnits = (slide, key, iterateType) => {
  const [spid, sub] = String(key || '').split(':')
  if (!spid || sub === 'bg') return null

  const findShape = (elements) => {
    for (const el of elements || []) {
      if (String(el.id || '') === spid) return el
      if (Array.isArray(el.children)) {
        const nested = findShape(el.children)
        if (nested) return nested
      }
    }
    return null
  }

  const shape = findShape(slide.elements)
  if (!shape || !shape.text || !Array.isArray(shape.text.paragraphs)) return null

  let paragraphs = shape.text.paragraphs
  if (sub && sub.startsWith('p')) {
    const pIndex = Number.parseInt(sub.slice(1), 10)
    if (!Number.isSafeInteger(pIndex) || pIndex < 0 || pIndex >= paragraphs.length) return null
    paragraphs = [paragraphs[pIndex]]
  }

  let count = 0
  for (const para of paragraphs) {
    for (const run of para.runs || []) {
      if (run.kind === 'br' || typeof run.text !== 'string' || !run.text.length) continue
      if (iterateType === 'lt') {
        count += [...run.text].length
      } else {
        const pieces = run.text.split(/(\s+)/).filter((x) => x.length && !/^\s+$/.test(x))
        count += pieces.length
      }
    }
  }

  return count
}

const computeSlideStepDurationMs = ({ slide, step, stepEnd }) => {
  const countsByKey = new Map()
  for (const b of step.behaviours || []) {
    if (!b.iterate) continue
    for (const key of b.keys || []) {
      const unitCount = countTextIterationUnits(slide, key, b.iterate.type)
      if (!Number.isSafeInteger(unitCount) || unitCount <= 0) {
        return { unresolvedIteration: true, durationMs: 0 }
      }
      countsByKey.set(key, unitCount)
    }
  }

  if (typeof stepEnd === 'function') {
    const end = stepEnd(step, (k) => countsByKey.get(k) || 0)
    return {
      unresolvedIteration: false,
      durationMs: Number.isFinite(end) ? Math.max(0, Math.round(end)) : Infinity,
    }
  }
  return {
    unresolvedIteration: false,
    durationMs: Number.isFinite(step.dur) ? Math.max(0, Math.round(step.dur)) : Infinity,
  }
}

const computePagesAndStops = (pres, budgets) => {
  const slides = pres.slides || []
  if (slides.length === 0) {
    throw new PptxPreparationError('EMPTY_PRESENTATION', 'Presentation has no slides')
  }
  if (slides.length > budgets.maxPages) {
    throw new PptxPreparationError(
      'BUDGET_PAGES_EXCEEDED',
      `Slide count ${slides.length} exceeds maxPages ${budgets.maxPages}`,
    )
  }

  const pages = []
  const stops = []
  const pageChains = []
  const diagnostics = []
  let totalGroups = 0

  for (let pageIndex = 0; pageIndex < slides.length; pageIndex += 1) {
    const slide = slides[pageIndex]
    const mainSteps = slide.timing?.main ?? []
    const nativeGroupCount = mainSteps.length

    if (nativeGroupCount > budgets.maxGroupsPerPage) {
      throw new PptxPreparationError(
        'BUDGET_GROUPS_PER_PAGE_EXCEEDED',
        `Slide ${pageIndex} group count ${nativeGroupCount} exceeds maxGroupsPerPage ${budgets.maxGroupsPerPage}`,
        pageIndex,
      )
    }
    totalGroups += nativeGroupCount
    if (totalGroups > budgets.maxTotalGroups) {
      throw new PptxPreparationError(
        'BUDGET_TOTAL_GROUPS_EXCEEDED',
        `Total native group count ${totalGroups} exceeds maxTotalGroups ${budgets.maxTotalGroups}`,
        pageIndex,
      )
    }

    pages.push({ pageIndex, nativeGroupCount })

    if (slide.hidden) {
      diagnostics.push(makeDiagnostic('HIDDEN_SLIDE_SKIPPED', 'warning', pageIndex))
      pageChains.push({
        pageIndex,
        hidden: true,
        initialStop: null,
        initialAutoGroupIndices: [],
        clickChains: [],
        mainSteps,
      })
      continue
    }

    let cursor = 0
    while (cursor < nativeGroupCount && mainSteps[cursor].auto === true) {
      if (isStepInfinite(mainSteps[cursor])) {
        throw new PptxPreparationError(
          'INFINITE_AUTO_CHAIN_DURATION',
          `Slide ${pageIndex} initial auto group ${cursor} has infinite duration and never settles`,
          pageIndex,
        )
      }
      cursor += 1
    }

    const initialAutoGroupIndices = []
    for (let g = 0; g < cursor; g += 1) initialAutoGroupIndices.push(g)
    const initialStop = { pageIndex, completedGroups: cursor }
    stops.push(initialStop)

    const clickChains = []
    while (cursor < nativeGroupCount) {
      const clickGroupIndex = cursor
      if (isStepInfinite(mainSteps[clickGroupIndex])) {
        diagnostics.push(makeDiagnostic('MANUAL_INFINITE_ANIMATION_GROUP', 'warning', pageIndex))
      }
      const chainGroupIndices = [clickGroupIndex]
      cursor += 1
      while (cursor < nativeGroupCount && mainSteps[cursor].auto === true) {
        if (isStepInfinite(mainSteps[cursor - 1]) || isStepInfinite(mainSteps[cursor])) {
          throw new PptxPreparationError(
            'INFINITE_AUTO_CHAIN_DURATION',
            `Slide ${pageIndex} auto chain at group ${cursor} has infinite duration and never settles`,
            pageIndex,
          )
        }
        chainGroupIndices.push(cursor)
        cursor += 1
      }
      const stop = { pageIndex, completedGroups: cursor }
      stops.push(stop)
      clickChains.push({
        stop,
        groupIndices: chainGroupIndices,
      })
    }

    pageChains.push({
      pageIndex,
      hidden: false,
      initialStop,
      initialAutoGroupIndices,
      clickChains,
      mainSteps,
    })
  }

  if (stops.length === 0) {
    throw new PptxPreparationError('NO_VISIBLE_SLIDES', 'Presentation contains no visible slides')
  }

  return { pages, stops, pageChains, diagnostics }
}

const buildTimingEvaluation = ({ pres, pageChains, normalizedProfile, parseXml, stepEnd }) => {
  const slides = pres.slides || []
  const tagMap = extractSlideRehearsalTimingsMap(pres, parseXml)
  const diagnostics = []

  const visibleIndices = []
  for (let i = 0; i < slides.length; i += 1) {
    if (!slides[i].hidden) visibleIndices.push(i)
  }

  const slideHasTimingSignal = new Map()
  for (const pageIndex of visibleIndices) {
    const s = slides[pageIndex]
    const hasAdvTm = s.transition && s.transition.advTm !== null && s.transition.advTm !== undefined
    const hasTag = tagMap.has(s.index) && tagMap.get(s.index) !== null
    slideHasTimingSignal.set(pageIndex, Boolean(hasAdvTm || hasTag))
  }

  for (const pageIndex of visibleIndices) {
    const triggers = slides[pageIndex].timing?.triggers ?? []
    if (triggers.length > 0) {
      diagnostics.push(makeDiagnostic('INTERACTIVE_TRIGGERS_PRESENT', 'warning', pageIndex))
    }
  }

  const signalValues = [...slideHasTimingSignal.values()]
  const anyTimedSignal = signalValues.some(Boolean)
  if (!anyTimedSignal) {
    return {
      timedSupported: false,
      timing: null,
      proposedTiming: null,
      slideWindows: new Map(),
      diagnostics,
    }
  }

  for (const [pageIndex, hasSignal] of slideHasTimingSignal.entries()) {
    if (!hasSignal) {
      diagnostics.push(makeDiagnostic('TIMED_PARTIAL_RECORDING', 'warning', pageIndex))
      return {
        timedSupported: false,
        timing: null,
        proposedTiming: null,
        slideWindows: new Map(),
        diagnostics,
      }
    }
  }

  for (const pageIndex of visibleIndices) {
    const triggers = slides[pageIndex].timing?.triggers ?? []
    if (triggers.length > 0) {
      return {
        timedSupported: false,
        timing: null,
        proposedTiming: null,
        slideWindows: new Map(),
        diagnostics,
      }
    }
    const mainSteps = slides[pageIndex].timing?.main ?? []
    if (mainSteps.some(isStepInfinite)) {
      diagnostics.push(makeDiagnostic('TIMED_INFINITE_ANIMATION', 'warning', pageIndex))
      return {
        timedSupported: false,
        timing: null,
        proposedTiming: null,
        slideWindows: new Map(),
        diagnostics,
      }
    }
  }

  const timedStops = []
  const motions = []
  const slideWindows = new Map()
  const conflictPages = new Set()
  const deadlineExceededPages = new Set()
  let presentationCursorMs = 0

  for (let vIdx = 0; vIdx < visibleIndices.length; vIdx += 1) {
    const pageIndex = visibleIndices[vIdx]
    const slide = slides[pageIndex]
    const chainInfo = pageChains[pageIndex]
    const clickCount = chainInfo.clickChains.length
    const tagEntry = tagMap.get(slide.index)
    const advTm =
      slide.transition && Number.isFinite(slide.transition.advTm) && slide.transition.advTm >= 0
        ? Math.round(slide.transition.advTm)
        : null

    if (tagEntry && tagEntry.invalid) {
      diagnostics.push(makeDiagnostic('TIMING_TAG_INVALID', 'warning', pageIndex))
      return {
        timedSupported: false,
        timing: null,
        proposedTiming: null,
        slideWindows: new Map(),
        diagnostics,
      }
    }

    let intervals
    if (tagEntry && Array.isArray(tagEntry.values)) {
      if (tagEntry.values.length === clickCount + 1) {
        intervals = tagEntry.values
      } else if (tagEntry.values.length === clickCount && advTm !== null) {
        const sumClicks = tagEntry.values.reduce((acc, v) => acc + v, 0)
        if (advTm >= sumClicks) {
          intervals = [...tagEntry.values, advTm - sumClicks]
        } else {
          diagnostics.push(makeDiagnostic('TIMING_TAG_CLICK_MISMATCH', 'warning', pageIndex))
          return {
            timedSupported: false,
            timing: null,
            proposedTiming: null,
            slideWindows: new Map(),
            diagnostics,
          }
        }
      } else {
        diagnostics.push(makeDiagnostic('TIMING_TAG_CLICK_MISMATCH', 'warning', pageIndex))
        return {
          timedSupported: false,
          timing: null,
          proposedTiming: null,
          slideWindows: new Map(),
          diagnostics,
        }
      }
    } else if (clickCount === 0 && advTm !== null) {
      intervals = [advTm]
    } else {
      diagnostics.push(makeDiagnostic('TIMING_TAG_CLICK_MISMATCH', 'warning', pageIndex))
      return {
        timedSupported: false,
        timing: null,
        proposedTiming: null,
        slideWindows: new Map(),
        diagnostics,
      }
    }

    const slideEntryMs = presentationCursorMs
    const transitionDurMs =
      vIdx > 0 && slide.transition && slide.transition.type && slide.transition.type !== 'none'
        ? Math.max(1, Math.round(Number(slide.transition.dur) || 500))
        : 0

    motions.push({
      target: { pageIndex, completedGroups: 0 },
      phase: 'transition',
      nativeGroupIndex: null,
      originalStartMs: slideEntryMs,
      effectiveStartMs: slideEntryMs,
      durationMs: transitionDurMs,
    })

    const localClockStartMs = slideEntryMs + transitionDurMs
    let origCursorMs = localClockStartMs
    let effCursorMs = localClockStartMs
    const groupEffectiveStarts = new Map()

    for (const g of chainInfo.initialAutoGroupIndices) {
      const step = chainInfo.mainSteps[g]
      const delayMs = Math.max(0, Math.round(Number(step.delay) || 0))
      const durInfo = computeSlideStepDurationMs({ slide, step, stepEnd })
      if (durInfo.unresolvedIteration) {
        diagnostics.push(makeDiagnostic('TIMED_ITERATION_TARGET_UNRESOLVED', 'warning', pageIndex))
        return {
          timedSupported: false,
          timing: null,
          proposedTiming: null,
          slideWindows: new Map(),
          diagnostics,
        }
      }
      const durMs = durInfo.durationMs
      const origStart = origCursorMs + delayMs
      const effStart = effCursorMs + delayMs
      motions.push({
        target: { pageIndex, completedGroups: g + 1 },
        phase: 'group',
        nativeGroupIndex: g,
        originalStartMs: origStart,
        effectiveStartMs: effStart,
        durationMs: durMs,
      })
      groupEffectiveStarts.set(g, effStart)
      origCursorMs = origStart + durMs
      effCursorMs = effStart + durMs
    }

    timedStops.push({
      stop: chainInfo.initialStop,
      positionMs: effCursorMs,
    })

    let cumulativeRecordedMs = 0
    for (let c = 0; c < clickCount; c += 1) {
      cumulativeRecordedMs += intervals[c]
      const recordedClickStartMs = localClockStartMs + cumulativeRecordedMs
      const effectiveClickStartMs = Math.max(recordedClickStartMs, effCursorMs)
      if (effectiveClickStartMs > recordedClickStartMs) {
        conflictPages.add(pageIndex)
      }

      let chainOrigCursor = recordedClickStartMs
      let chainEffCursor = effectiveClickStartMs
      const clickChain = chainInfo.clickChains[c]

      for (let idx = 0; idx < clickChain.groupIndices.length; idx += 1) {
        const g = clickChain.groupIndices[idx]
        const step = chainInfo.mainSteps[g]
        const delayMs = idx === 0 ? 0 : Math.max(0, Math.round(Number(step.delay) || 0))
        const durInfo = computeSlideStepDurationMs({ slide, step, stepEnd })
        if (durInfo.unresolvedIteration) {
          diagnostics.push(makeDiagnostic('TIMED_ITERATION_TARGET_UNRESOLVED', 'warning', pageIndex))
          return {
            timedSupported: false,
            timing: null,
            proposedTiming: null,
            slideWindows: new Map(),
            diagnostics,
          }
        }
        const durMs = durInfo.durationMs
        const origStart = chainOrigCursor + delayMs
        const effStart = chainEffCursor + delayMs
        if (effStart > origStart) {
          conflictPages.add(pageIndex)
        }
        motions.push({
          target: { pageIndex, completedGroups: g + 1 },
          phase: 'group',
          nativeGroupIndex: g,
          originalStartMs: origStart,
          effectiveStartMs: effStart,
          durationMs: durMs,
        })
        groupEffectiveStarts.set(g, effStart)
        chainOrigCursor = origStart + durMs
        chainEffCursor = effStart + durMs
      }

      effCursorMs = chainEffCursor
      timedStops.push({
        stop: clickChain.stop,
        positionMs: effCursorMs,
      })
    }

    const sumIntervalsMs = intervals.reduce((acc, v) => acc + v, 0)
    let recordedLocalDurationMs = sumIntervalsMs
    if (advTm !== null) {
      recordedLocalDurationMs = advTm
      if (sumIntervalsMs > advTm) {
        deadlineExceededPages.add(pageIndex)
      } else if (sumIntervalsMs < advTm) {
        conflictPages.add(pageIndex)
      }
    }

    const recordedSlideEndMs = localClockStartMs + recordedLocalDurationMs
    if (effCursorMs > recordedSlideEndMs) {
      deadlineExceededPages.add(pageIndex)
    }

    const slideExitMs = Math.max(recordedSlideEndMs, effCursorMs)
    slideWindows.set(pageIndex, {
      pageIndex,
      slideEntryMs,
      localClockStartMs,
      slideExitMs: recordedSlideEndMs,
      groupEffectiveStarts,
    })
    presentationCursorMs = slideExitMs
  }

  const proposedTiming = {
    durationMs: presentationCursorMs,
    stops: timedStops,
    motions,
  }

  if (deadlineExceededPages.size > 0) {
    for (const p of deadlineExceededPages) {
      diagnostics.push(makeDiagnostic('TIMING_DEADLINE_EXCEEDED', 'warning', p))
    }
    return {
      timedSupported: false,
      timing: null,
      proposedTiming,
      slideWindows: new Map(),
      diagnostics,
    }
  }

  if (conflictPages.size > 0) {
    if (!normalizedProfile.acceptTimingAdjustments) {
      for (const p of conflictPages) {
        diagnostics.push(makeDiagnostic('TIMING_CONFLICT_REQUIRES_ACCEPTANCE', 'warning', p))
      }
      return {
        timedSupported: false,
        timing: null,
        proposedTiming,
        slideWindows: new Map(),
        diagnostics,
      }
    }
    for (const p of conflictPages) {
      diagnostics.push(makeDiagnostic('TIMING_CONFLICT_ADJUSTED', 'warning', p))
    }
  }

  return {
    timedSupported: true,
    timing: proposedTiming,
    proposedTiming,
    slideWindows,
    diagnostics,
  }
}

const stripExcludedOccurrenceFromSlide = (slide, occ) => {
  if (!slide) return
  if (occ.triggerKind === 'transition' && slide.transition) {
    delete slide.transition.sound
    return
  }

  const removeElementMediaBySpid = (elements) => {
    for (const el of elements || []) {
      if (occ.spid && String(el.id || '') === String(occ.spid)) {
        delete el.media
      }
      if (Array.isArray(el.children)) removeElementMediaBySpid(el.children)
    }
  }

  if (occ.spid) {
    removeElementMediaBySpid(slide.elements)
  }

  const filterStep = (step) => {
    if (!step || !Array.isArray(step.behaviours)) return
    step.behaviours = step.behaviours.filter((b) => {
      if (occ.spid && String(b.spid || '') === String(occ.spid)) {
        if (b.type === 'media' || b.type === 'cmd') return false
      }
      if (
        b.type === 'media' &&
        b.sound &&
        b.sound.partName === occ.mediaDescriptor.partName &&
        !occ.spid
      ) {
        return false
      }
      return true
    })
  }

  for (const step of slide.timing?.main || []) filterStep(step)
  for (const trig of slide.timing?.triggers || []) {
    for (const step of trig.steps || []) filterStep(step)
  }
}

const extractAudioOccurrencesAndValidate = ({
  pres,
  registerMediaDescriptor,
  normalizedProfile,
  timingEval,
  parseXml,
}) => {
  const slides = pres.slides || []
  const pkg = pres.media?.pkg
  const rawOccurrences = []
  const seenCueKeys = new Set()

  const recordCandidate = ({
    pageIndex,
    spid = '',
    nativeCueId,
    mediaDescriptor,
    volume = 1,
    numSld = 1,
    isBackgroundHint = false,
    triggerKind = 'group',
    groupIndex = null,
    offsetWithinGroupMs = 0,
    resourceOffsetMs = 0,
    trimEndMs = 0,
    explicitDurationMs = null,
    stopTrigger = null,
    hasNonlinearTransport = false,
  }) => {
    if (!mediaDescriptor || mediaDescriptor.external) return
    if (String(mediaDescriptor.mime || '').toLowerCase().startsWith('video/')) return

    const rawUint8 = pres.media.bytes(mediaDescriptor.id)
    if (!rawUint8 || rawUint8.byteLength === 0) {
      throw new PptxPreparationError('MISSING_MEDIA_BYTES', `Missing bytes for media part ${mediaDescriptor.id}`, pageIndex)
    }
    const rawBuffer = Buffer.from(rawUint8.buffer, rawUint8.byteOffset, rawUint8.byteLength)
    const sourceSha256 = sha256Hex(rawBuffer)

    const clampedVolume = Math.max(0, Math.min(1, Number.isFinite(volume) ? Number(volume) : 1))
    const occurrenceIndex = rawOccurrences.length + 1
    const safeCueId = String(nativeCueId || `cue-${occurrenceIndex}`).replace(/[^A-Za-z0-9._:-]/g, '_')
    const occurrenceId = `occ-s${pageIndex}-${occurrenceIndex}-${safeCueId}`.slice(0, 128)

    rawOccurrences.push({
      occurrenceId,
      spid: String(spid || ''),
      preResourceSha256: sourceSha256,
      mediaDescriptor,
      isBackgroundCandidate: Boolean(isBackgroundHint || (Number.isSafeInteger(numSld) && numSld > 1)),
      numSld: Number.isSafeInteger(numSld) && numSld > 1 ? numSld : 1,
      pageIndex,
      nativeCueId: safeCueId.slice(0, 128),
      volume: Math.round(clampedVolume * 1000) / 1000,
      triggerKind,
      groupIndex,
      offsetWithinGroupMs: Math.max(0, Math.round(Number(offsetWithinGroupMs) || 0)),
      resourceOffsetMs: Math.max(0, Math.round(Number(resourceOffsetMs) || 0)),
      trimEndMs: Math.max(0, Math.round(Number(trimEndMs) || 0)),
      explicitDurationMs:
        Number.isFinite(explicitDurationMs) && explicitDurationMs > 0
          ? Math.round(explicitDurationMs)
          : null,
      stopTrigger,
      hasNonlinearTransport,
    })
  }

  for (let pageIndex = 0; pageIndex < slides.length; pageIndex += 1) {
    const slide = slides[pageIndex]
    const shapeMediaBySpid = new Map()

    const collectAudioShapes = (elements) => {
      for (const el of elements || []) {
        if (el.media && el.media.kind === 'audio' && el.media.src) {
          shapeMediaBySpid.set(String(el.id || ''), el)
        }
        if (Array.isArray(el.children)) collectAudioShapes(el.children)
      }
    }
    collectAudioShapes(slide.elements)

    if (slide.transition?.sound) {
      seenCueKeys.add(`${pageIndex}|transition|${slide.transition.sound.partName}`)
      recordCandidate({
        pageIndex,
        nativeCueId: `transition-${pageIndex}`,
        mediaDescriptor: slide.transition.sound,
        volume: 1,
        numSld: 1,
        isBackgroundHint: false,
        triggerKind: 'transition',
      })
    }

    const mainSteps = slide.timing?.main ?? []
    const cmdsBySpid = new Map()
    for (let g = 0; g < mainSteps.length; g += 1) {
      const step = mainSteps[g]
      for (let bIdx = 0; bIdx < (step.behaviours || []).length; bIdx += 1) {
        const b = step.behaviours[bIdx]
        if (b.spid) {
          const list = cmdsBySpid.get(String(b.spid)) || []
          list.push({ g, bIdx, b })
          cmdsBySpid.set(String(b.spid), list)
        }
      }
    }

    const analyzeTrailingCommands = (spid, startGroupIndex) => {
      const events = cmdsBySpid.get(String(spid)) || []
      let stopTrigger = null
      let paused = false
      let hasNonlinearTransport = false

      for (const { g, b } of events) {
        if (g <= startGroupIndex) continue
        if (b.type === 'cmd') {
          const cmdRaw = String(b.cmd || '').trim()
          const cmdMatch = /^(\w+)(?:\(([^)]*)\))?/.exec(cmdRaw)
          const cmdName = (cmdMatch ? cmdMatch[1] : cmdRaw).toLowerCase()
          if (cmdName === 'stop') {
            if (!stopTrigger) {
              stopTrigger = { groupIndex: g, offsetWithinGroupMs: b.begin || 0 }
            }
          } else if (cmdName === 'pause') {
            paused = true
            if (!stopTrigger) {
              stopTrigger = { groupIndex: g, offsetWithinGroupMs: b.begin || 0 }
            }
          } else if (cmdName === 'resume' || cmdName === 'play' || cmdName === 'playfrom') {
            if (paused || stopTrigger) hasNonlinearTransport = true
          } else if (cmdName === 'togglepause' || cmdName === 'seek') {
            hasNonlinearTransport = true
          }
        }
      }

      return { stopTrigger, hasNonlinearTransport }
    }

    for (let g = 0; g < mainSteps.length; g += 1) {
      const step = mainSteps[g]
      for (let bIdx = 0; bIdx < (step.behaviours || []).length; bIdx += 1) {
        const b = step.behaviours[bIdx]
        const spidStr = b.spid ? String(b.spid) : ''

        if (b.type === 'media' && (b.media === 'audio' || b.sound)) {
          const shapeEl = spidStr ? shapeMediaBySpid.get(spidStr) : null
          const descriptor = b.sound || shapeEl?.media?.src || null
          if (!descriptor) continue
          const cueId = spidStr ? `main-g${g}-sp${spidStr}` : `main-g${g}-b${bIdx}`
          seenCueKeys.add(`${pageIndex}|spid|${spidStr}|${descriptor.partName}`)
          const trailing = spidStr
            ? analyzeTrailingCommands(spidStr, g)
            : { stopTrigger: null, hasNonlinearTransport: false }
          const infiniteLoop = isBehaviourInfinite(b) && !trailing.stopTrigger && (b.numSld ?? 1) <= 1

          recordCandidate({
            pageIndex,
            spid: spidStr,
            nativeCueId: cueId,
            mediaDescriptor: descriptor,
            volume: b.mute ? 0 : b.vol ?? 1,
            numSld: b.numSld ?? 1,
            isBackgroundHint: (b.numSld ?? 1) > 1,
            triggerKind: 'group',
            groupIndex: g,
            offsetWithinGroupMs: b.begin || 0,
            resourceOffsetMs: shapeEl?.media?.trim?.st || 0,
            trimEndMs: shapeEl?.media?.trim?.end || 0,
            explicitDurationMs: Number.isFinite(b.dur) && b.dur > 0 ? b.dur : null,
            stopTrigger: trailing.stopTrigger,
            hasNonlinearTransport: trailing.hasNonlinearTransport || infiniteLoop,
          })
        } else if (b.type === 'cmd' && spidStr && shapeMediaBySpid.has(spidStr)) {
          const cmdRaw = String(b.cmd || '').trim()
          const cmdMatch = /^(\w+)(?:\(([^)]*)\))?/.exec(cmdRaw)
          const cmdName = (cmdMatch ? cmdMatch[1] : cmdRaw).toLowerCase()
          if (cmdName === 'play' || cmdName === 'playfrom' || cmdName === 'togglepause' || cmdName === 'seek') {
            const shapeEl = shapeMediaBySpid.get(spidStr)
            const descriptor = shapeEl.media.src
            seenCueKeys.add(`${pageIndex}|spid|${spidStr}|${descriptor.partName}`)
            const trailing = analyzeTrailingCommands(spidStr, g)
            const playFromSec = cmdName === 'playfrom' && cmdMatch?.[2] ? Number.parseFloat(cmdMatch[2]) : NaN
            const resourceOffsetMs =
              cmdName === 'playfrom' && Number.isFinite(playFromSec) && playFromSec >= 0
                ? Math.round(playFromSec * 1000)
                : shapeEl?.media?.trim?.st || 0

            recordCandidate({
              pageIndex,
              spid: spidStr,
              nativeCueId: `cmd-g${g}-sp${spidStr}`,
              mediaDescriptor: descriptor,
              volume: 1,
              numSld: 1,
              isBackgroundHint: false,
              triggerKind: 'group',
              groupIndex: g,
              offsetWithinGroupMs: b.begin || 0,
              resourceOffsetMs,
              trimEndMs: shapeEl?.media?.trim?.end || 0,
              explicitDurationMs: null,
              stopTrigger: trailing.stopTrigger,
              hasNonlinearTransport:
                trailing.hasNonlinearTransport || cmdName === 'togglepause' || cmdName === 'seek',
            })
          }
        }
      }
    }

    for (let tIdx = 0; tIdx < (slide.timing?.triggers || []).length; tIdx += 1) {
      const trig = slide.timing.triggers[tIdx]
      for (let sIdx = 0; sIdx < (trig.steps || []).length; sIdx += 1) {
        const step = trig.steps[sIdx]
        for (let bIdx = 0; bIdx < (step.behaviours || []).length; bIdx += 1) {
          const b = step.behaviours[bIdx]
          const spidStr = b.spid ? String(b.spid) : ''
          const shapeEl = spidStr ? shapeMediaBySpid.get(spidStr) : null
          const descriptor = b.sound || shapeEl?.media?.src || null
          if (!descriptor) continue
          seenCueKeys.add(`${pageIndex}|spid|${spidStr}|${descriptor.partName}`)
          recordCandidate({
            pageIndex,
            spid: spidStr,
            nativeCueId: `trig-${tIdx}-s${sIdx}-b${bIdx}`,
            mediaDescriptor: descriptor,
            volume: b.mute ? 0 : b.vol ?? 1,
            numSld: 1,
            isBackgroundHint: false,
            triggerKind: 'interactive',
            hasNonlinearTransport: true,
          })
        }
      }
    }

    if (pkg && slide.part && pkg.has(slide.part)) {
      const sldXml = pkg.xml ? pkg.xml(slide.part) : parseXml(pkg.text(slide.part))
      const audioNodes = sldXml?.find ? sldXml.find('p:audio') : []
      for (let aIdx = 0; aIdx < audioNodes.length; aIdx += 1) {
        const audioNode = audioNodes[aIdx]
        const cMedia = audioNode.child('p:cMediaNode')
        if (!cMedia) continue
        const numSld = cMedia.int('numSld', 1)
        const vol = cMedia.bool('mute', false) ? 0 : cMedia.num('vol', 80000) / 100000
        const tgtEl = cMedia.child('p:tgtEl')
        const spTgt = tgtEl?.child('p:spTgt')
        const sndTgt = tgtEl?.child('p:sndTgt')
        const spid = spTgt ? spTgt.attr('spid', '') : ''
        let descriptor = null
        let shapeEl = null
        if (spid && shapeMediaBySpid.has(spid)) {
          shapeEl = shapeMediaBySpid.get(spid)
          descriptor = shapeEl.media.src
        } else if (sndTgt && sndTgt.attrs['r:embed']) {
          const rel = pkg.rel(slide.part, sndTgt.attrs['r:embed'])
          if (rel && !rel.external && pkg.has(rel.partName)) {
            descriptor = pres.media.part(rel.partName)
          }
        }
        if (!descriptor) continue

        const dedupKey = `${pageIndex}|spid|${spid}|${descriptor.partName}`
        if (seenCueKeys.has(dedupKey)) {
          if (numSld > 1) {
            for (const existing of rawOccurrences) {
              const matchesSpid = spid
                ? existing.spid === spid
                : existing.mediaDescriptor.partName === descriptor.partName
              if (existing.pageIndex === pageIndex && matchesSpid) {
                existing.isBackgroundCandidate = true
                existing.numSld = Math.max(existing.numSld, numSld)
              }
            }
          }
          continue
        }
        seenCueKeys.add(dedupKey)
        recordCandidate({
          pageIndex,
          spid,
          nativeCueId: spid ? `audio-sp${spid}` : `audio-node-${aIdx}`,
          mediaDescriptor: descriptor,
          volume: vol,
          numSld,
          isBackgroundHint: numSld > 1,
          triggerKind: 'entry',
          resourceOffsetMs: shapeEl?.media?.trim?.st || 0,
          trimEndMs: shapeEl?.media?.trim?.end || 0,
        })
      }
    }

    for (const [spid, shapeEl] of shapeMediaBySpid.entries()) {
      const descriptor = shapeEl.media.src
      const dedupKey = `${pageIndex}|spid|${spid}|${descriptor.partName}`
      if (seenCueKeys.has(dedupKey)) continue
      seenCueKeys.add(dedupKey)
      recordCandidate({
        pageIndex,
        spid,
        nativeCueId: `shape-sp${spid || '0'}`,
        mediaDescriptor: descriptor,
        volume: 1,
        numSld: 1,
        isBackgroundHint: false,
        triggerKind: 'entry',
        resourceOffsetMs: shapeEl.media?.trim?.st || 0,
        trimEndMs: shapeEl.media?.trim?.end || 0,
      })
    }
  }

  const excludedSet = new Set(normalizedProfile.excludedAudioOccurrenceIds)
  const activeOccurrences = []
  for (const occ of rawOccurrences) {
    if (excludedSet.has(occ.occurrenceId)) {
      stripExcludedOccurrenceFromSlide(slides[occ.pageIndex], occ)
    } else {
      activeOccurrences.push(occ)
    }
  }

  const diagnostics = []
  let timedAudioCompatible = true

  const backgroundCandidates = activeOccurrences.filter((occ) => occ.isBackgroundCandidate && !slides[occ.pageIndex]?.hidden)
  let selectedBackgroundId = null

  if (backgroundCandidates.length === 1) {
    if (
      normalizedProfile.backgroundOccurrenceId !== null &&
      normalizedProfile.backgroundOccurrenceId !== backgroundCandidates[0].occurrenceId
    ) {
      diagnostics.push(
        makeDiagnostic('BACKGROUND_AUDIO_PROFILE_MISMATCH', 'warning', backgroundCandidates[0].pageIndex),
      )
      timedAudioCompatible = false
    } else {
      selectedBackgroundId = backgroundCandidates[0].occurrenceId
    }
  } else if (backgroundCandidates.length > 1) {
    const matched = backgroundCandidates.find(
      (occ) => occ.occurrenceId === normalizedProfile.backgroundOccurrenceId,
    )
    if (matched) {
      selectedBackgroundId = matched.occurrenceId
      diagnostics.push(makeDiagnostic('MULTIPLE_BACKGROUND_AUDIO_RESOLVED', 'warning', matched.pageIndex))
    } else {
      diagnostics.push(
        makeDiagnostic('AMBIGUOUS_BACKGROUND_AUDIO', 'warning', backgroundCandidates[0].pageIndex),
      )
      timedAudioCompatible = false
    }
  }

  const getMediaDurationMs = (occ, resourceSha256) => {
    if (normalizedProfile.audioDurationsMs[resourceSha256]) {
      return Math.round(normalizedProfile.audioDurationsMs[resourceSha256])
    }
    if (occ.explicitDurationMs !== null && occ.explicitDurationMs > occ.resourceOffsetMs) {
      return occ.explicitDurationMs
    }
    const rawBytes = pres.media.bytes(occ.mediaDescriptor.id)
    const wavDur = parseWavDurationMs(rawBytes)
    if (wavDur !== null && wavDur > 0) return wavDur
    const mp3Dur = parseMp3DurationMs(rawBytes)
    if (mp3Dur !== null && mp3Dur > 0) return mp3Dur
    return null
  }

  const computedAudio = []
  for (const occ of activeOccurrences) {
    const resource = registerMediaDescriptor(occ.mediaDescriptor)
    const role = occ.occurrenceId === selectedBackgroundId ? 'background' : 'object'
    let timing = null
    const slideHidden = Boolean(slides[occ.pageIndex]?.hidden)

    if (!slideHidden && timingEval.timedSupported && timedAudioCompatible && timingEval.timing) {
      if (occ.hasNonlinearTransport) {
        diagnostics.push(makeDiagnostic('AUDIO_NONLINEAR_TRANSPORT_UNSUPPORTED', 'warning', occ.pageIndex))
        timedAudioCompatible = false
      } else {
        const slideWin = timingEval.slideWindows.get(occ.pageIndex)
        const mediaDurationMs = getMediaDurationMs(occ, resource.sha256)
        let startMs = null
        if (occ.triggerKind === 'transition' && slideWin) {
          startMs = slideWin.slideEntryMs
        } else if (occ.triggerKind === 'entry' && slideWin) {
          startMs = slideWin.localClockStartMs + occ.offsetWithinGroupMs
        } else if (occ.triggerKind === 'group' && slideWin && occ.groupIndex !== null) {
          const groupStart = slideWin.groupEffectiveStarts.get(occ.groupIndex)
          if (groupStart !== undefined) {
            startMs = groupStart + occ.offsetWithinGroupMs
          }
        }

        const effectiveResourceEndMs =
          mediaDurationMs !== null ? Math.max(0, mediaDurationMs - occ.trimEndMs) : null
        if (
          startMs !== null &&
          effectiveResourceEndMs !== null &&
          effectiveResourceEndMs > occ.resourceOffsetMs
        ) {
          const playableMs = effectiveResourceEndMs - occ.resourceOffsetMs
          let horizonMs = slideWin ? slideWin.slideExitMs : timingEval.timing.durationMs
          if (role === 'background' || occ.numSld > 1) {
            let lastVisibleWin = slideWin
            const limitIdx = Math.min(slides.length - 1, occ.pageIndex + occ.numSld - 1)
            for (let p = occ.pageIndex; p <= limitIdx; p += 1) {
              if (timingEval.slideWindows.has(p)) lastVisibleWin = timingEval.slideWindows.get(p)
            }
            horizonMs = lastVisibleWin ? lastVisibleWin.slideExitMs : timingEval.timing.durationMs
          }
          if (occ.stopTrigger && slideWin) {
            const stopGroupStart = slideWin.groupEffectiveStarts.get(occ.stopTrigger.groupIndex)
            if (stopGroupStart !== undefined) {
              horizonMs = Math.min(horizonMs, stopGroupStart + occ.stopTrigger.offsetWithinGroupMs)
            }
          }
          const endMs = Math.min(horizonMs, startMs + playableMs)
          if (endMs >= startMs) {
            timing = {
              startMs,
              endMs,
              resourceOffsetMs: occ.resourceOffsetMs,
            }
          }
        }

        if (timing === null) {
          diagnostics.push(makeDiagnostic('AUDIO_TIMING_UNRECOVERABLE', 'warning', occ.pageIndex))
          timedAudioCompatible = false
        }
      }
    }

    computedAudio.push({
      occurrenceId: occ.occurrenceId,
      resourceSha256: resource.sha256,
      role,
      pageIndex: occ.pageIndex,
      nativeCueId: occ.nativeCueId,
      volume: occ.volume,
      timing,
    })
  }

  if (!timedAudioCompatible) {
    for (const item of computedAudio) {
      item.timing = null
    }
  }

  return {
    audio: computedAudio,
    timedAudioCompatible,
    diagnostics,
  }
}

const resolveEngineSlidePageIndex = (pres, item) => {
  const candidates = [...(item.parts || []), item.message]
  for (const text of candidates) {
    const match = /ppt\/slides\/slide\d+\.xml/i.exec(String(text || ''))
    if (!match) continue
    const targetPart = match[0].toLowerCase()
    const idx = (pres.slides || []).findIndex((s) => String(s.part || '').toLowerCase() === targetPart)
    if (idx >= 0) return idx
  }
  return null
}

const collectEngineDiagnostics = (pres) => {
  const rawList = pres.diagnostics?.list?.() ?? []
  const mappedDiagnostics = []
  const seen = new Set()

  for (const item of rawList) {
    if (item.kind === 'missing' && item.message === 'picture fill without image data') {
      continue
    }
    const pageIndex = resolveEngineSlidePageIndex(pres, item)
    if (item.kind === 'error' || item.kind === 'missing') {
      throw new PptxPreparationError(
        'ENGINE_CONTENT_MISSING',
        item.message || `PPTX2HTML reported ${item.kind} content during preparation`,
        pageIndex,
      )
    }
    const code = item.kind === 'unsupported' ? 'ENGINE_UNSUPPORTED_FEATURE' : 'ENGINE_APPROXIMATED_FEATURE'
    const dedupKey = `${code}|${pageIndex ?? 'null'}`
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey)
      mappedDiagnostics.push(makeDiagnostic(code, 'warning', pageIndex))
    }
  }

  return { mappedDiagnostics, rawEngineDiagnostics: rawList }
}

const injectHostHardeningIntoHtml = (rawHtml, expectedPlayerScript) => {
  const playerScriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(rawHtml)
  if (
    !playerScriptMatch ||
    (playerScriptMatch[1] !== expectedPlayerScript && playerScriptMatch[1] !== `${expectedPlayerScript}\n`)
  ) {
    throw new PptxPreparationError(
      'UNSAFE_HTML_STRUCTURE',
      'Rendered HTML does not contain the expected player script block',
    )
  }
  const scriptDigestBase64 = createHash('sha256').update(playerScriptMatch[1], 'utf8').digest('base64')
  const cspMeta =
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; media-src 'self'; font-src data:; style-src 'unsafe-inline'; script-src 'sha256-${scriptDigestBase64}';">`
  let html = rawHtml.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n${cspMeta}`)
  html = html.replace(/<a\s+class="pp-hit"[^>]*><\/a>/gi, '')
  return html
}

export const verifySanitizedHtml = (html, { packageId = null, expectedPlayerScript = null } = {}) => {
  if (typeof html !== 'string' || html.length === 0) {
    throw new PptxPreparationError('INVALID_HTML_OUTPUT', 'Rendered HTML output is empty')
  }
  if (/<a\b[^>]*\bhref\s*=/i.test(html)) {
    throw new PptxPreparationError('ACTIVE_LINKS_PRESENT', 'Published HTML must not contain active anchor links')
  }
  if (/<\s*(?:iframe|object|embed|applet|base|form)\b/i.test(html) || /<meta\b[^>]*http-equiv\s*=\s*["']?refresh/i.test(html)) {
    throw new PptxPreparationError('UNSAFE_HTML_STRUCTURE', 'Published HTML contains forbidden active elements')
  }

  const styleMatches = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)]
  if (styleMatches.length !== 1 || /<style\b/i.test(styleMatches[0][1]) || /<\/?script\b/i.test(styleMatches[0][1])) {
    throw new PptxPreparationError('UNSAFE_HTML_STRUCTURE', 'Published HTML must contain exactly one clean <style> block')
  }

  const allScriptOpens = html.match(/<script\b/gi) || []
  const dataScriptMatch = /<script\s+type="application\/json"\s+id="pp-data">([\s\S]*?)<\/script>/i.exec(html)
  const playerScriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html)
  if (allScriptOpens.length !== 2 || !dataScriptMatch || !playerScriptMatch) {
    throw new PptxPreparationError('UNSAFE_HTML_STRUCTURE', 'Published HTML contains unexpected <script> tags')
  }

  if (/<\/?script\b/i.test(dataScriptMatch[1])) {
    throw new PptxPreparationError('UNSAFE_HTML_STRUCTURE', 'Data script contains embedded script tag')
  }
  try {
    JSON.parse(dataScriptMatch[1])
  } catch {
    throw new PptxPreparationError('UNSAFE_HTML_STRUCTURE', 'Embedded pp-data JSON script is malformed')
  }

  if (expectedPlayerScript !== null && playerScriptMatch[1] !== `${expectedPlayerScript}\n` && playerScriptMatch[1] !== expectedPlayerScript) {
    throw new PptxPreparationError('UNSAFE_HTML_STRUCTURE', 'Player runtime script does not match trusted digest')
  }

  const cspMatch = /<meta\s+http-equiv=["']Content-Security-Policy["']\s+content="([^"]+)"/i.exec(html)
  const expectedScriptDigest = createHash('sha256').update(playerScriptMatch[1], 'utf8').digest('base64')
  if (!cspMatch || !cspMatch[1].includes(`'sha256-${expectedScriptDigest}'`)) {
    throw new PptxPreparationError('UNSAFE_HTML_STRUCTURE', 'CSP script-src hash does not match literal player script')
  }

  const strippedMarkup = html
    .replace(styleMatches[0][0], '')
    .replace(dataScriptMatch[0], '')
    .replace(playerScriptMatch[0], '')
  if (/\bon[a-z]+\s*=/i.test(strippedMarkup) || /<script\b|<style\b/i.test(strippedMarkup)) {
    throw new PptxPreparationError('UNSAFE_HTML_STRUCTURE', 'Published HTML contains inline handlers or stray style/script tags')
  }

  if (packageId && html.includes(packageId)) {
    throw new PptxPreparationError('SELF_REFERENTIAL_PACKAGE_ID', 'Published HTML must not embed packageId')
  }
}

const writeCanonicalJsonAtomic = (filePath, value) => {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  const serialized = canonicalizeJson(value)
  try {
    fs.writeFileSync(tempPath, serialized, { encoding: 'utf8', flag: 'wx' })
    fs.renameSync(tempPath, filePath)
  } finally {
    if (fs.existsSync(tempPath)) {
      fs.rmSync(tempPath, { force: true })
    }
  }
}

const restoreFileSnapshot = (filePath, previousBytes) => {
  if (previousBytes === null) {
    fs.rmSync(filePath, { force: true })
    return
  }
  const dir = path.dirname(filePath)
  const tempPath = path.join(dir, `.${path.basename(filePath)}.rollback.${process.pid}.${randomUUID()}.tmp`)
  fs.writeFileSync(tempPath, previousBytes, { flag: 'wx' })
  fs.renameSync(tempPath, filePath)
}

const readJsonOrDefault = (filePath, fallback) => {
  if (!fs.existsSync(filePath)) return fallback
  const stat = fs.lstatSync(filePath)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new PptxPreparationError('INDEX_SYMLINK_FORBIDDEN', `Index file must be a real file: ${filePath}`)
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

const isProcessAlive = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const acquireProcessingLock = async (processingRoot, timeoutMs) => {
  const lockPath = path.join(processingRoot, '.lock')
  const deadline = Date.now() + Math.min(Math.max(timeoutMs, 200), 10000)

  while (true) {
    try {
      const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now() })
      fs.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' })
      return () => {
        try {
          if (fs.existsSync(lockPath)) {
            const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
            if (raw?.pid === process.pid) {
              fs.rmSync(lockPath, { force: true })
            }
          }
        } catch {
          fs.rmSync(lockPath, { force: true })
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw error
      }
      try {
        const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
        if (existing?.pid && existing.pid !== process.pid && !isProcessAlive(existing.pid)) {
          fs.rmSync(lockPath, { force: true })
          continue
        }
      } catch {
        // Ignore transient read error on lockfile; retry until deadline.
      }
      if (Date.now() >= deadline) {
        throw new PptxPreparationError(
          'CONCURRENT_PREPARATION_LOCKED',
          'Timed out waiting for exclusive pptx-processing lock',
        )
      }
      await sleepMs(25)
    }
  }
}

const buildPptxPackage = async ({
  dataDir,
  sourceFile,
  profile = {},
  moduleRoot = DEFAULT_MODULE_ROOT,
}) => {
  let normalizedProfile
  try {
    normalizedProfile = normalizePreparationProfile(profile)
  } catch (error) {
    return {
      status: 'ERROR',
      code: 'INVALID_PREPARATION_PROFILE',
      message: error.message,
      diagnostics: [makeDiagnostic('INVALID_PREPARATION_PROFILE', 'error', null)],
      manifest: null,
      packageId: null,
      cacheKey: null,
      reusedCache: false,
    }
  }

  const availability = await checkPptxModuleAvailability({ moduleRoot })
  if (!availability.available) {
    if (availability.status === 'MODULE_UNAVAILABLE') {
      return {
        status: 'MODULE_UNAVAILABLE',
        reason: availability.reason,
        diagnostics: [],
        manifest: null,
        packageId: null,
        cacheKey: null,
        reusedCache: false,
      }
    }
    const errCode = availability.reason || 'ENGINE_LOAD_FAILED'
    return {
      status: 'ERROR',
      code: errCode,
      message: availability.message || 'Failed to verify or load pptx2html engine',
      diagnostics: [makeDiagnostic(errCode, 'error', null)],
      manifest: null,
      packageId: null,
      cacheKey: null,
      reusedCache: false,
    }
  }

  const { loadPresentation, renderDocument, PLAYER_SOURCE, toWebImage, parseXml, stepEnd } = availability.engine
  const budgets = normalizedProfile.budgets
  const startTimeMs = Date.now()
  const startHeapUsed = process.memoryUsage().heapUsed
  const checkBudgets = () => checkOperationalBudgets(startTimeMs, startHeapUsed, budgets)

  const resolvedDataDir = path.resolve(dataDir)
  const privatePptxRoot = path.join(resolvedDataDir, 'private', 'pptx')
  const processingRoot = path.join(resolvedDataDir, 'private', 'pptx-processing')
  const stagingRoot = path.join(processingRoot, 'staging')
  const reportsRoot = path.join(processingRoot, 'reports')
  const processingIndexPath = path.join(processingRoot, 'index.json')
  const publicPptxRoot = path.join(resolvedDataDir, 'public', 'pptx')
  const publicAssetsRoot = path.join(publicPptxRoot, 'assets')
  const publicPackagesRoot = path.join(publicPptxRoot, 'packages')
  const publicPackagesIndexPath = path.join(publicPackagesRoot, 'index.json')

  try {
    checkBudgets()

    assertNoSymlinkChain(resolvedDataDir, privatePptxRoot, 'SOURCE_SYMLINK_FORBIDDEN')
    assertNoSymlinkChain(resolvedDataDir, stagingRoot, 'STAGING_SYMLINK_FORBIDDEN')
    assertNoSymlinkChain(resolvedDataDir, reportsRoot, 'STAGING_SYMLINK_FORBIDDEN')
    assertNoSymlinkChain(resolvedDataDir, processingIndexPath, 'INDEX_SYMLINK_FORBIDDEN')
    assertNoSymlinkChain(resolvedDataDir, publicAssetsRoot, 'PUBLIC_SYMLINK_FORBIDDEN')
    assertNoSymlinkChain(resolvedDataDir, publicPackagesRoot, 'PUBLIC_SYMLINK_FORBIDDEN')
    assertNoSymlinkChain(resolvedDataDir, publicPackagesIndexPath, 'INDEX_SYMLINK_FORBIDDEN')

    let candidateSourcePath
    if (path.isAbsolute(sourceFile)) {
      candidateSourcePath = path.resolve(sourceFile)
    } else {
      candidateSourcePath = resolvePathInsideRoot(privatePptxRoot, sourceFile)
    }
    if (!candidateSourcePath || !isPathInsideRoot(privatePptxRoot, candidateSourcePath)) {
      throw new PptxPreparationError(
        'SOURCE_PATH_TRAVERSAL',
        'sourceFile must reside inside private/pptx/',
      )
    }

    assertNoSymlinkChain(privatePptxRoot, candidateSourcePath, 'SOURCE_SYMLINK_FORBIDDEN')

    if (!fs.existsSync(candidateSourcePath)) {
      throw new PptxPreparationError('SOURCE_NOT_FOUND', 'Source PPTX file does not exist')
    }
    const sourceStats = fs.lstatSync(candidateSourcePath)
    if (!sourceStats.isFile() || sourceStats.isSymbolicLink()) {
      throw new PptxPreparationError('SOURCE_SYMLINK_FORBIDDEN', 'Source PPTX must be a regular file')
    }
    if (sourceStats.size === 0) {
      throw new PptxPreparationError('EMPTY_INPUT_FILE', 'Source PPTX file is empty')
    }
    if (sourceStats.size > budgets.maxInputBytes) {
      throw new PptxPreparationError(
        'BUDGET_INPUT_BYTES_EXCEEDED',
        `Source PPTX size ${sourceStats.size} exceeds maxInputBytes ${budgets.maxInputBytes}`,
      )
    }

    const sourceBytes = fs.readFileSync(candidateSourcePath)
    const sourceSha256 = sha256Hex(sourceBytes)
    const profileSha256 = computeProfileSha256(normalizedProfile)
    const preparationDescriptor = {
      engineRevision: PPTX_ENGINE_REVISION,
      preparerVersion: PPTX_PREPARER_VERSION,
      profileSha256,
    }
    const cacheKey = computePreparationCacheKey({
      schemaVersion: 1,
      sourceSha256,
      preparation: preparationDescriptor,
    })

    if (fs.existsSync(processingIndexPath)) {
      const cacheIndex = readJsonOrDefault(processingIndexPath, { schemaVersion: 1, entries: {} })
      const cachedEntry = cacheIndex?.entries?.[cacheKey]
      if (typeof cachedEntry?.sourceName === 'string' && typeof cachedEntry.packageId === 'string') {
        try {
          const verifiedManifest = verifyPublishedPptxPackage({
            dataDir: resolvedDataDir,
            packageId: cachedEntry.packageId,
          })
          if (
            verifiedManifest.sourceSha256 === sourceSha256 &&
            verifiedManifest.preparation.profileSha256 === profileSha256 &&
            verifiedManifest.preparation.engineRevision === PPTX_ENGINE_REVISION &&
            verifiedManifest.preparation.preparerVersion === PPTX_PREPARER_VERSION
          ) {
            return {
              status: 'READY',
              code: null,
              diagnostics: verifiedManifest.diagnostics,
              manifest: verifiedManifest,
              packageId: verifiedManifest.packageId,
              cacheKey,
              reusedCache: true,
            }
          }
        } catch {
          // Cached package is missing or invalid; proceed with fresh preparation.
        }
      }
    }

    const validatedEntries = inspectAndValidatePptxArchive(sourceBytes, budgets, checkBudgets, parseXml)
    const canonicalZipBytes = buildCanonicalZipBuffer(validatedEntries)
    checkBudgets()

    let pres
    try {
      pres = loadPresentation(canonicalZipBytes, {
        liveDates: false,
        includeHidden: true,
        strict: false,
      })
    } catch (error) {
      throw new PptxPreparationError(
        'ENGINE_PARSE_FAILED',
        `PPTX2HTML failed to load presentation: ${error.message}`,
      )
    }

    const loadedZipNames = pres?.media?.pkg?.zip?.names?.() || []
    const expectedZipNames = [...validatedEntries.keys()]
    if (
      loadedZipNames.length !== expectedZipNames.length ||
      loadedZipNames.slice().sort().join('\0') !== expectedZipNames.slice().sort().join('\0')
    ) {
      throw new PptxPreparationError('ZIP_CORRUPT', 'Engine ZIP view diverged from validated archive directory')
    }

    checkBudgets()

    if (!pres || !Number.isFinite(pres.width) || !Number.isFinite(pres.height) || pres.width <= 0 || pres.height <= 0) {
      throw new PptxPreparationError('INVALID_VIEWPORT', 'Presentation viewport dimensions are invalid')
    }

    const { pages, stops, pageChains, diagnostics: pageDiagnostics } = computePagesAndStops(pres, budgets)
    checkBudgets()

    const resourcesBySha = new Map()
    const assetBytesBySha = new Map()
    let totalAssetBytes = 0

    const registerMediaDescriptor = (media) => {
      if (!media) return null
      if (media.external) {
        throw new PptxPreparationError(
          'EXTERNAL_RESOURCE_FORBIDDEN',
          `External media reference is forbidden: ${media.url || media.id}`,
        )
      }
      const rawUint8 = pres.media.bytes(media.id)
      if (!rawUint8 || rawUint8.byteLength === 0) {
        throw new PptxPreparationError('MISSING_MEDIA_BYTES', `Missing bytes for media part ${media.id}`)
      }
      const rawBuffer = Buffer.from(rawUint8.buffer, rawUint8.byteOffset, rawUint8.byteLength)
      const originalMediaSha256 = sha256Hex(rawBuffer)

      let finalBuffer = rawBuffer
      let finalMime = String(media.mime || 'application/octet-stream').toLowerCase()
      let transform = 'identity'

      if (finalMime === 'image/x-emf' || finalMime === 'image/x-wmf' || finalMime === 'image/tiff') {
        const converted = toWebImage(rawUint8, finalMime)
        if (!converted || !converted.bytes || converted.bytes.byteLength === 0) {
          throw new PptxPreparationError(
            'UNSUPPORTED_LEGACY_IMAGE',
            `Failed to convert legacy image (${finalMime}) in ${media.id}`,
          )
        }
        finalBuffer = Buffer.from(
          converted.bytes.buffer,
          converted.bytes.byteOffset,
          converted.bytes.byteLength,
        )
        finalMime = String(converted.mime || '').toLowerCase()
        transform =
          media.mime === 'image/x-emf'
            ? 'emf-to-svg'
            : media.mime === 'image/x-wmf'
              ? 'wmf-to-svg'
              : 'tiff-to-png'
      }

      if (finalMime === 'image/svg+xml') {
        validateSafeSvgContent(finalBuffer, parseXml)
      }

      const ext = MIME_TO_EXTENSION[finalMime]
      if (!ext) {
        throw new PptxPreparationError(
          'UNSUPPORTED_MEDIA_TYPE',
          `Unsupported media MIME type ${finalMime} for ${media.id}`,
        )
      }

      if (finalBuffer.byteLength > budgets.maxResourceBytes) {
        throw new PptxPreparationError(
          'BUDGET_RESOURCE_BYTES_EXCEEDED',
          `Resource ${media.id} size ${finalBuffer.byteLength} exceeds maxResourceBytes ${budgets.maxResourceBytes}`,
        )
      }

      const finalSha256 = sha256Hex(finalBuffer)
      if (resourcesBySha.has(finalSha256)) {
        return resourcesBySha.get(finalSha256)
      }

      if (resourcesBySha.size + 1 > budgets.maxResources) {
        throw new PptxPreparationError(
          'BUDGET_RESOURCES_EXCEEDED',
          `Unique resource count exceeds maxResources ${budgets.maxResources}`,
        )
      }

      totalAssetBytes += finalBuffer.byteLength
      if (totalAssetBytes > budgets.maxOutputBytes) {
        throw new PptxPreparationError(
          'BUDGET_OUTPUT_BYTES_EXCEEDED',
          `Total output bytes exceed maxOutputBytes ${budgets.maxOutputBytes}`,
        )
      }

      const resourceDesc = {
        sha256: finalSha256,
        url: `/pptx/assets/${finalSha256}.${ext}`,
        mediaType: finalMime,
        byteLength: finalBuffer.byteLength,
        sourceSha256: transform === 'identity' ? finalSha256 : originalMediaSha256,
        transform,
      }
      resourcesBySha.set(finalSha256, resourceDesc)
      assetBytesBySha.set(finalSha256, { ext, bytes: finalBuffer })
      return resourceDesc
    }

    const timingEval = buildTimingEvaluation({
      pres,
      pageChains,
      normalizedProfile,
      parseXml,
      stepEnd,
    })
    checkBudgets()

    const audioEval = extractAudioOccurrencesAndValidate({
      pres,
      registerMediaDescriptor,
      normalizedProfile,
      timingEval,
      parseXml,
    })
    checkBudgets()

    stripPresentationActiveMetadata(pres)

    const runColorPreserveScript =
      '(()=>{for(const s of document.querySelectorAll(".pp-p span")){if(s.style&&s.style.color){s.dataset.pptxRunColor=s.style.color;s.style.setProperty("--pptx-run-color",s.style.color)}}})();\n'
    // The pinned bootstrap registers autoStart for DOMContentLoaded. Disable its
    // clock and media commands before that callback, not after the iframe load.
    const passiveBootstrap =
      '\n(()=>{const p=window.PPTXPlayer.prototype;const passive=()=>{};p.loop=passive;p.scheduleAdvance=passive;p.runCommands=passive;p.onStepComplete=passive;})();\n'
    const trustedPlayerScript = runColorPreserveScript + PLAYER_SOURCE + passiveBootstrap
    const extraCss =
      '\n.pp-ui,.pp-progress,.pp-notes{display:none!important}\n.pp-p span[data-pptx-run-color]{color:var(--pptx-run-color)}\n'

    const rawRenderedHtml = renderDocument(pres, {
      title: 'Presentation',
      mode: 'deck',
      strict: true,
      player: trustedPlayerScript,
      extraCss,
      mediaUrl: (media) => {
        checkBudgets()
        const resource = registerMediaDescriptor(media)
        return resource ? resource.url : ''
      },
    })

    checkBudgets()

    const { mappedDiagnostics: engineDiagnostics, rawEngineDiagnostics } = collectEngineDiagnostics(pres)

    const sanitizedHtml = injectHostHardeningIntoHtml(rawRenderedHtml, trustedPlayerScript)
    verifySanitizedHtml(sanitizedHtml, { expectedPlayerScript: trustedPlayerScript })
    const htmlBytes = Buffer.from(sanitizedHtml, 'utf8')

    if (totalAssetBytes + htmlBytes.byteLength > budgets.maxOutputBytes) {
      throw new PptxPreparationError(
        'BUDGET_OUTPUT_BYTES_EXCEEDED',
        `Package output bytes (${totalAssetBytes + htmlBytes.byteLength}) exceed maxOutputBytes ${budgets.maxOutputBytes}`,
      )
    }

    const hasVideo = [...resourcesBySha.values()].some((resource) => resource.mediaType.startsWith('video/'))
    const finalTimedSupported = Boolean(timingEval.timedSupported && audioEval.timedAudioCompatible && !hasVideo)
    const finalTimingMap = finalTimedSupported ? timingEval.timing : null
    const allDiagnostics = [
      ...pageDiagnostics,
      ...timingEval.diagnostics,
      ...audioEval.diagnostics,
      ...engineDiagnostics,
      ...(hasVideo && timingEval.timedSupported ? [makeDiagnostic('TIMED_EMBEDDED_VIDEO_UNSUPPORTED', 'warning', null)] : []),
    ]

    const unsignedManifest = sortManifestCollections({
      schemaVersion: 1,
      sourceSha256,
      preparation: preparationDescriptor,
      viewport: {
        widthPx: pres.width,
        heightPx: pres.height,
      },
      entryPath: 'index.html',
      files: [
        {
          path: 'index.html',
          sha256: sha256Hex(htmlBytes),
          byteLength: htmlBytes.byteLength,
        },
      ],
      resources: [...resourcesBySha.values()],
      pages,
      stops,
      timing: finalTimingMap,
      audio: audioEval.audio,
      capabilities: {
        manual: true,
        timed: finalTimedSupported,
        pause: 'after-motion',
        recovery: 'stable-exact-intermediate-limited',
      },
      diagnostics: allDiagnostics,
    })

    const packageId = computeManifestPackageId(unsignedManifest)
    verifySanitizedHtml(sanitizedHtml, { packageId, expectedPlayerScript: trustedPlayerScript })

    const manifest = {
      schemaVersion: unsignedManifest.schemaVersion,
      packageId,
      sourceSha256: unsignedManifest.sourceSha256,
      preparation: unsignedManifest.preparation,
      viewport: unsignedManifest.viewport,
      entryPath: unsignedManifest.entryPath,
      files: unsignedManifest.files,
      resources: unsignedManifest.resources,
      pages: unsignedManifest.pages,
      stops: unsignedManifest.stops,
      timing: unsignedManifest.timing,
      audio: unsignedManifest.audio,
      capabilities: unsignedManifest.capabilities,
      diagnostics: unsignedManifest.diagnostics,
    }

    const manifestValidation = validatePptxManifest(manifest)
    if (!manifestValidation.ok) {
      throw new PptxPreparationError(
        'MANIFEST_VALIDATION_FAILED',
        `Generated manifest failed validation: ${manifestValidation.errors.join('; ')}`,
      )
    }

    return {
      status: 'PREPARED', manifest, packageId, sourceSha256, cacheKey, preparationDescriptor,
      htmlBytes, assets: [...assetBytesBySha.entries()],
      proposedTiming: timingEval.proposedTiming, rawEngineDiagnostics,
    }
  } catch (error) {
    const code = error instanceof PptxPreparationError ? error.code : 'PREPARATION_FAILED'
    const pageIndex = error instanceof PptxPreparationError ? error.pageIndex : null
    return {
      status: 'ERROR',
      code,
      message: error.message,
      diagnostics: [makeDiagnostic(code, 'error', pageIndex)],
      manifest: null,
      packageId: null,
      cacheKey: null,
      reusedCache: false,
    }
  }
}

const publishPptxPackage = async ({ dataDir, sourceName, profile, prepared }) => {
  const { manifest, packageId, sourceSha256, cacheKey, preparationDescriptor, htmlBytes,
    proposedTiming, rawEngineDiagnostics } = prepared
  const assetBytesBySha = new Map(prepared.assets)
  const budgets = normalizePreparationProfile(profile).budgets
  const resolvedDataDir = path.resolve(dataDir)
  const processingRoot = path.join(resolvedDataDir, 'private', 'pptx-processing')
  const stagingRoot = path.join(processingRoot, 'staging')
  const reportsRoot = path.join(processingRoot, 'reports')
  const processingIndexPath = path.join(processingRoot, 'index.json')
  const publicPptxRoot = path.join(resolvedDataDir, 'public', 'pptx')
  const publicAssetsRoot = path.join(publicPptxRoot, 'assets')
  const publicPackagesRoot = path.join(publicPptxRoot, 'packages')
  const publicPackagesIndexPath = path.join(publicPackagesRoot, 'index.json')

  let stageJobDir = null
  let releaseLock = null
  let response
  try {
    for (const [target, code] of [
      [stagingRoot, 'STAGING_SYMLINK_FORBIDDEN'],
      [reportsRoot, 'STAGING_SYMLINK_FORBIDDEN'],
      [processingIndexPath, 'INDEX_SYMLINK_FORBIDDEN'],
      [publicAssetsRoot, 'PUBLIC_SYMLINK_FORBIDDEN'],
      [publicPackagesRoot, 'PUBLIC_SYMLINK_FORBIDDEN'],
      [publicPackagesIndexPath, 'INDEX_SYMLINK_FORBIDDEN'],
    ]) assertNoSymlinkChain(resolvedDataDir, target, code)
    fs.mkdirSync(stagingRoot, { recursive: true })
    fs.mkdirSync(reportsRoot, { recursive: true })
    fs.mkdirSync(publicAssetsRoot, { recursive: true })
    fs.mkdirSync(publicPackagesRoot, { recursive: true })

    assertNoSymlinkChain(resolvedDataDir, stagingRoot, 'STAGING_SYMLINK_FORBIDDEN')
    assertNoSymlinkChain(resolvedDataDir, reportsRoot, 'STAGING_SYMLINK_FORBIDDEN')
    assertNoSymlinkChain(resolvedDataDir, publicAssetsRoot, 'PUBLIC_SYMLINK_FORBIDDEN')
    assertNoSymlinkChain(resolvedDataDir, publicPackagesRoot, 'PUBLIC_SYMLINK_FORBIDDEN')

    releaseLock = await acquireProcessingLock(processingRoot, budgets.timeoutMs)

    if (fs.existsSync(processingIndexPath)) {
      const recheckIndex = readJsonOrDefault(processingIndexPath, { schemaVersion: 1, entries: {} })
      const recheckEntry = recheckIndex?.entries?.[cacheKey]
      if (recheckEntry?.packageId === packageId && typeof recheckEntry.sourceName === 'string') {
        try {
          const verifiedManifest = verifyPublishedPptxPackage({
            dataDir: resolvedDataDir,
            packageId,
          })
          return (response = {
            status: 'READY',
            code: null,
            diagnostics: verifiedManifest.diagnostics,
            manifest: verifiedManifest,
            packageId: verifiedManifest.packageId,
            cacheKey,
            reusedCache: true,
          })
        } catch {
          // Proceed with fresh promotion.
        }
      }
    }

    stageJobDir = path.join(stagingRoot, `job-${process.pid}-${randomUUID()}`)
    const stageAssetsDir = path.join(stageJobDir, 'assets')
    const stagePackageDir = path.join(stageJobDir, 'package')
    fs.mkdirSync(stageAssetsDir, { recursive: true })
    fs.mkdirSync(stagePackageDir, { recursive: true })

    for (const [sha, { ext, bytes }] of assetBytesBySha.entries()) {
      const stageAssetPath = path.join(stageAssetsDir, `${sha}.${ext}`)
      fs.writeFileSync(stageAssetPath, bytes, { flag: 'wx' })
    }

    const stageIndexHtmlPath = path.join(stagePackageDir, 'index.html')
    const stageManifestPath = path.join(stagePackageDir, 'manifest.json')
    fs.writeFileSync(stageIndexHtmlPath, htmlBytes, { flag: 'wx' })
    fs.writeFileSync(stageManifestPath, canonicalizeJson(manifest), { encoding: 'utf8', flag: 'wx' })

    const reportPath = resolvePathInsideRoot(reportsRoot, `${cacheKey}.json`)
    if (!reportPath) {
      throw new PptxPreparationError('REPORT_PATH_INVALID', `Invalid report path for ${cacheKey}`)
    }
    const targetPackageDir = resolvePathInsideRoot(publicPackagesRoot, packageId)
    if (!targetPackageDir) {
      throw new PptxPreparationError('PACKAGE_PATH_INVALID', `Invalid package directory for ${packageId}`)
    }

    const prevProcessingIndexBytes = fs.existsSync(processingIndexPath) ? fs.readFileSync(processingIndexPath) : null
    const prevPublicIndexBytes = fs.existsSync(publicPackagesIndexPath) ? fs.readFileSync(publicPackagesIndexPath) : null
    const prevReportBytes =
      fs.existsSync(reportPath) && fs.lstatSync(reportPath).isFile() ? fs.readFileSync(reportPath) : null

    const processingIndex = readJsonOrDefault(processingIndexPath, { schemaVersion: 1, entries: {} })
    processingIndex.schemaVersion = 1
    processingIndex.entries = processingIndex.entries || {}
    processingIndex.entries[cacheKey] = {
      cacheKey,
      packageId,
      sourceSha256,
      sourceName,
      preparation: preparationDescriptor,
    }

    const publicIndex = readJsonOrDefault(publicPackagesIndexPath, { schemaVersion: 1, packages: {} })
    publicIndex.schemaVersion = 1
    publicIndex.packages = publicIndex.packages || {}
    publicIndex.packages[packageId] = {
      packageId,
      sourceSha256,
      entryPath: manifest.entryPath,
      capabilities: manifest.capabilities,
      pageCount: manifest.pages.length,
      stopCount: manifest.stops.length,
    }

    const promotedAssetPaths = []
    let promotedPackageDir = false
    let reportWritten = false
    let processingIndexWritten = false

    try {
      for (const [sha, { ext, bytes }] of assetBytesBySha.entries()) {
        const assetFileName = `${sha}.${ext}`
        const targetAssetPath = resolvePathInsideRoot(publicAssetsRoot, assetFileName)
        const stageAssetPath = path.join(stageAssetsDir, assetFileName)
        if (!targetAssetPath) {
          throw new PptxPreparationError('ASSET_PATH_INVALID', `Invalid asset path ${assetFileName}`)
        }
        if (fs.existsSync(targetAssetPath)) {
          const existingStat = fs.lstatSync(targetAssetPath)
          if (!existingStat.isFile() || existingStat.isSymbolicLink()) {
            throw new PptxPreparationError('PUBLIC_SYMLINK_FORBIDDEN', `Asset ${assetFileName} is not a real file`)
          }
          const existingBytes = fs.readFileSync(targetAssetPath)
          if (existingBytes.byteLength !== bytes.byteLength || sha256Hex(existingBytes) !== sha) {
            throw new PptxPreparationError(
              'ASSET_IMMUTABILITY_VIOLATION',
              `Existing asset ${assetFileName} failed integrity verification`,
            )
          }
        } else {
          fs.renameSync(stageAssetPath, targetAssetPath)
          promotedAssetPaths.push(targetAssetPath)
        }
      }

      if (fs.existsSync(targetPackageDir)) {
        verifyPublishedPptxPackage({ dataDir: resolvedDataDir, packageId })
      } else {
        fs.renameSync(stagePackageDir, targetPackageDir)
        promotedPackageDir = true
        verifyPublishedPptxPackage({ dataDir: resolvedDataDir, packageId })
      }

      writeCanonicalJsonAtomic(reportPath, {
        schemaVersion: 1,
        status: 'READY',
        cacheKey,
        packageId,
        sourceSha256,
        preparation: preparationDescriptor,
        proposedTiming,
        diagnostics: manifest.diagnostics,
        engineDiagnostics: rawEngineDiagnostics,
      })
      reportWritten = true

      writeCanonicalJsonAtomic(processingIndexPath, processingIndex)
      processingIndexWritten = true

      // Single final public commit point: once renamed, this preparation succeeds atomically.
      writeCanonicalJsonAtomic(publicPackagesIndexPath, publicIndex)
    } catch (commitError) {
      try {
        if (processingIndexWritten) restoreFileSnapshot(processingIndexPath, prevProcessingIndexBytes)
        if (reportWritten) restoreFileSnapshot(reportPath, prevReportBytes)
        if (promotedPackageDir && fs.existsSync(targetPackageDir)) {
          fs.rmSync(targetPackageDir, { recursive: true, force: true })
        }
        for (const assetPath of promotedAssetPaths) {
          fs.rmSync(assetPath, { force: true })
        }
        if (fs.existsSync(publicPackagesIndexPath) && prevPublicIndexBytes !== null) {
          restoreFileSnapshot(publicPackagesIndexPath, prevPublicIndexBytes)
        }
      } catch {
        // Best-effort rollback before propagating original failure.
      }
      throw commitError
    }

    return (response = {
      status: 'READY',
      code: null,
      diagnostics: manifest.diagnostics,
      manifest,
      packageId,
      cacheKey,
      reusedCache: false,
    })
  } catch (error) {
    const code = error instanceof PptxPreparationError ? error.code : 'PREPARATION_FAILED'
    const pageIndex = error instanceof PptxPreparationError ? error.pageIndex : null
    return (response = {
      status: 'ERROR',
      code,
      message: error.message,
      diagnostics: [makeDiagnostic(code, 'error', pageIndex)],
      manifest: null,
      packageId: null,
      cacheKey: null,
      reusedCache: false,
    })
  } finally {
    try {
      if (releaseLock) releaseLock()
    } catch {
      response.diagnostics = [...response.diagnostics, makeDiagnostic('LOCK_CLEANUP_FAILED', 'warning')]
    }
    try {
      if (stageJobDir && fs.existsSync(stageJobDir)) {
        fs.rmSync(stageJobDir, { recursive: true, force: true })
      }
    } catch {
      response.diagnostics = [...response.diagnostics, makeDiagnostic('STAGING_CLEANUP_FAILED', 'warning')]
    }
  }
}

const runInBoundedWorker = ({ dataDir, sourceFile, profile, moduleRoot, budgets }) =>
  new Promise((resolve) => {
    const maxOldGenMb = Math.max(64, Math.ceil((budgets.maxHeapDeltaBytes + 64 * 1024 * 1024) / (1024 * 1024)))
    const worker = new Worker(new URL(PREPARER_FILE_URL), {
      workerData: {
        kind: 'pptx-prepare-worker',
        dataDir,
        sourceFile,
        profile,
        moduleRoot,
      },
      resourceLimits: {
        maxOldGenerationSizeMb: maxOldGenMb,
      },
    })

    let settled = false
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      void worker.terminate()
    }, budgets.timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(payload)
    }

    worker.on('message', (msg) => {
      if (timedOut) return
      if (msg && msg.ok) {
        finish(msg.result)
      } else {
        const code = msg?.error?.code || 'PREPARATION_FAILED'
        const pageIndex = msg?.error?.pageIndex ?? null
        finish({
          status: 'ERROR',
          code,
          message: msg?.error?.message || 'Worker preparation failed',
          diagnostics: [makeDiagnostic(code, 'error', pageIndex)],
          manifest: null,
          packageId: null,
          cacheKey: null,
          reusedCache: false,
        })
      }
    })

    worker.on('error', (error) => {
      const code = timedOut
        ? 'BUDGET_TIMEOUT_EXCEEDED'
        : error?.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? 'BUDGET_MEMORY_EXCEEDED'
          : 'PREPARATION_FAILED'
      finish({
        status: 'ERROR',
        code,
        message: timedOut
          ? `Preparation worker exceeded timeout budget (${budgets.timeoutMs}ms)`
          : error?.message || 'Preparation worker errored',
        diagnostics: [makeDiagnostic(code, 'error', null)],
        manifest: null,
        packageId: null,
        cacheKey: null,
        reusedCache: false,
      })
    })

    worker.on('exit', (exitCode) => {
      if (settled) return
      const code = timedOut
        ? 'BUDGET_TIMEOUT_EXCEEDED'
        : exitCode === 0
          ? 'PREPARATION_FAILED'
          : 'BUDGET_MEMORY_EXCEEDED'
      finish({
        status: 'ERROR',
        code,
        message: timedOut
          ? `Preparation worker terminated after timeout budget (${budgets.timeoutMs}ms)`
          : `Preparation worker exited unexpectedly (code ${exitCode})`,
        diagnostics: [makeDiagnostic(code, 'error', null)],
        manifest: null,
        packageId: null,
        cacheKey: null,
        reusedCache: false,
      })
    })
  })

export const preparePptxPackage = async ({
  dataDir,
  sourceFile,
  profile = {},
  moduleRoot = DEFAULT_MODULE_ROOT,
  useWorker = true,
} = {}) => {
  if (!dataDir || typeof dataDir !== 'string') {
    throw new Error('dataDir is required')
  }
  if (!sourceFile || typeof sourceFile !== 'string') {
    throw new Error('sourceFile is required')
  }

  let normalizedProfile
  try {
    normalizedProfile = normalizePreparationProfile(profile)
  } catch (error) {
    return {
      status: 'ERROR',
      code: 'INVALID_PREPARATION_PROFILE',
      message: error.message,
      diagnostics: [makeDiagnostic('INVALID_PREPARATION_PROFILE', 'error', null)],
      manifest: null,
      packageId: null,
      cacheKey: null,
      reusedCache: false,
    }
  }

  const availability = await checkPptxModuleAvailability({ moduleRoot })
  if (!availability.available) {
    if (availability.status === 'MODULE_UNAVAILABLE') {
      return {
        status: 'MODULE_UNAVAILABLE',
        reason: availability.reason,
        diagnostics: [],
        manifest: null,
        packageId: null,
        cacheKey: null,
        reusedCache: false,
      }
    }
    const errCode = availability.reason || 'ENGINE_LOAD_FAILED'
    return {
      status: 'ERROR',
      code: errCode,
      message: availability.message || 'Failed to verify or load pptx2html engine',
      diagnostics: [makeDiagnostic(errCode, 'error', null)],
      manifest: null,
      packageId: null,
      cacheKey: null,
      reusedCache: false,
    }
  }

  const prepared = useWorker !== false && isMainThread
    ? await runInBoundedWorker({
      dataDir, sourceFile, profile, moduleRoot, budgets: normalizedProfile.budgets,
    })
    : await buildPptxPackage({ dataDir, sourceFile, profile, moduleRoot })
  if (prepared.status !== 'PREPARED') return prepared
  return publishPptxPackage({ dataDir, sourceName: path.basename(sourceFile), profile, prepared })
}

if (!isMainThread && workerData && workerData.kind === 'pptx-prepare-worker') {
  buildPptxPackage({
    dataDir: workerData.dataDir,
    sourceFile: workerData.sourceFile,
    profile: workerData.profile,
    moduleRoot: workerData.moduleRoot,
  })
    .then((result) => {
      parentPort?.postMessage({ ok: true, result })
    })
    .catch((error) => {
      parentPort?.postMessage({
        ok: false,
        error: {
          code: error?.code || 'PREPARATION_FAILED',
          message: error?.message || String(error),
          pageIndex: error?.pageIndex ?? null,
        },
      })
    })
}
