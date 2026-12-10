import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { checkPptxBlockCompatibility, PPTX_SHA256_PATTERN } from './contract.mjs'

const MAX_PPTX_UPLOAD_BYTES = 64 * 1024 * 1024

const isValidSourceFileName = (fileName) => {
  if (typeof fileName !== 'string') return false
  const trimmed = fileName.trim()
  if (!trimmed || trimmed.length > 180) return false
  if (trimmed === '.' || trimmed === '..' || /[/\\\u0000-\u001f\u007f]/.test(trimmed)) return false
  return /\.pptx$/i.test(trimmed)
}

const PACKAGE_ROUTE_RE = /^\/pptx\/packages\/([a-f0-9]{64})\/(.+)$/
const ASSET_ROUTE_RE = /^\/pptx\/assets\/([a-f0-9]{64})\.([a-z0-9]{1,16})$/

const PPTX_DOCUMENT_CSP =
  "frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'"
const PPTX_STATIC_CSP = "default-src 'none'; frame-ancestors 'none'"

const summarizeManifest = (manifest, sourceName) => ({
  packageId: manifest.packageId,
  sourceName,
  sourceSha256: manifest.sourceSha256,
  entryPath: manifest.entryPath,
  viewport: manifest.viewport,
  pageCount: manifest.pages.length,
  stopCount: manifest.stops.length,
  firstStop: manifest.stops[0] ?? null,
  lastStop: manifest.stops[manifest.stops.length - 1] ?? null,
  capabilities: manifest.capabilities,
  diagnostics: manifest.diagnostics,
  preparation: manifest.preparation,
})

const readPackageSourceNames = (dataDir) => {
  const names = new Map()
  try {
    const indexPath = path.join(fs.realpathSync(dataDir), 'private', 'pptx-processing', 'index.json')
    if (!fs.lstatSync(indexPath).isFile() || fs.realpathSync(indexPath) !== indexPath) return names

    const { entries } = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
    for (const entry of Object.values(entries ?? {})) {
      const { packageId, sourceName } = entry ?? {}
      if (typeof packageId !== 'string' || !PPTX_SHA256_PATTERN.test(packageId)) continue
      if (typeof sourceName !== 'string' || !sourceName.trim() || /[/\\]/.test(sourceName)) continue
      names.set(packageId, sourceName)
    }
  } catch {
    // Older and unavailable private indexes leave the package usable without a name.
  }
  return names
}

const classifyPackageError = (error) => {
  const message = error?.message || 'Invalid PPTX package'
  if (/not found|missing manifest\.json/i.test(message)) {
    return { status: 404, code: 'PPTX_PACKAGE_NOT_FOUND', message }
  }
  return { status: 422, code: 'PPTX_PACKAGE_INVALID', message }
}

export const createPptxPackageRegistry = ({ dataDir, moduleDir }) => {
  if (!dataDir) throw new Error('dataDir is required for PPTX package registry')
  const manifestModulePath = moduleDir ? path.join(moduleDir, 'manifest.mjs') : null
  const preparerModulePath = moduleDir ? path.join(moduleDir, 'preparer.mjs') : null
  let cachedModule = null
  let cachedPreparerModule = null
  const knownAssetOwners = new Map()

  const loadManifestModule = async () => {
    if (!manifestModulePath || !fs.existsSync(manifestModulePath)) {
      cachedModule = null
      return {
        available: false,
        status: 'UNAVAILABLE',
        reason: 'PPTX_MODULE_UNAVAILABLE',
        message: 'Optional PPTX module is not installed',
        api: null,
      }
    }
    try {
      const stat = fs.lstatSync(manifestModulePath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        cachedModule = null
        return {
          available: false,
          status: 'ERROR',
          reason: 'PPTX_MODULE_INVALID',
          message: 'PPTX manifest module must be a real file',
          api: null,
        }
      }
      if (!cachedModule || cachedModule.path !== manifestModulePath || cachedModule.mtimeMs !== stat.mtimeMs) {
        const mod = await import(`${pathToFileURL(manifestModulePath).href}?t=${stat.mtimeMs}`)
        cachedModule = { path: manifestModulePath, mtimeMs: stat.mtimeMs, api: mod }
      }
      return {
        available: true,
        status: 'AVAILABLE',
        reason: null,
        message: null,
        api: cachedModule.api,
      }
    } catch (error) {
      cachedModule = null
      return {
        available: false,
        status: 'ERROR',
        reason: 'PPTX_MODULE_LOAD_FAILED',
        message: error?.message || 'Failed to load PPTX manifest module',
        api: null,
      }
    }
  }

  const recordAssetOwners = (manifest) => {
    if (!manifest || !Array.isArray(manifest.resources)) return
    for (const resource of manifest.resources) {
      if (typeof resource?.url === 'string') {
        knownAssetOwners.set(resource.url, manifest.packageId)
      }
    }
  }

  const verifyPackageSync = (packageId) => {
    if (typeof packageId !== 'string' || !PPTX_SHA256_PATTERN.test(packageId)) {
      return { ok: false, status: 400, code: 'PPTX_PACKAGE_INVALID_ID', message: 'Invalid packageId format' }
    }
    if (!manifestModulePath || !fs.existsSync(manifestModulePath)) {
      cachedModule = null
      return {
        ok: false,
        status: 503,
        code: 'PPTX_MODULE_UNAVAILABLE',
        message: 'Optional PPTX module is not installed',
      }
    }
    const verifyFn = cachedModule?.api?.verifyPublishedPptxPackage
    if (!verifyFn) {
      return {
        ok: false,
        status: 503,
        code: 'PPTX_MODULE_UNAVAILABLE',
        message: 'Optional PPTX module is not yet loaded',
      }
    }
    try {
      const manifest = verifyFn({ dataDir, packageId })
      recordAssetOwners(manifest)
      return { ok: true, manifest }
    } catch (error) {
      const classified = classifyPackageError(error)
      return { ok: false, ...classified }
    }
  }

  const verifyPackage = async (packageId) => {
    if (typeof packageId !== 'string' || !PPTX_SHA256_PATTERN.test(packageId)) {
      return { ok: false, status: 400, code: 'PPTX_PACKAGE_INVALID_ID', message: 'Invalid packageId format' }
    }
    const availability = await loadManifestModule()
    if (!availability.available || !availability.api?.verifyPublishedPptxPackage) {
      return {
        ok: false,
        status: 503,
        code: availability.reason || 'PPTX_MODULE_UNAVAILABLE',
        message: availability.message || 'Optional PPTX module is not available',
      }
    }
    return verifyPackageSync(packageId)
  }

  const loadPreparerModule = async () => {
    const availability = await loadManifestModule()
    if (!availability.available) return availability
    if (!preparerModulePath || !fs.existsSync(preparerModulePath)) {
      cachedPreparerModule = null
      return {
        available: false,
        status: 'UNAVAILABLE',
        reason: 'PPTX_MODULE_UNAVAILABLE',
        message: 'Optional PPTX preparer module is not installed',
        api: null,
      }
    }
    try {
      const stat = fs.lstatSync(preparerModulePath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        cachedPreparerModule = null
        return {
          available: false,
          status: 'ERROR',
          reason: 'PPTX_MODULE_INVALID',
          message: 'PPTX preparer module must be a real file',
          api: null,
        }
      }
      if (!cachedPreparerModule || cachedPreparerModule.path !== preparerModulePath || cachedPreparerModule.mtimeMs !== stat.mtimeMs) {
        const mod = await import(`${pathToFileURL(preparerModulePath).href}?t=${stat.mtimeMs}`)
        cachedPreparerModule = { path: preparerModulePath, mtimeMs: stat.mtimeMs, api: mod }
      }
      return {
        available: true,
        status: 'AVAILABLE',
        reason: null,
        message: null,
        api: cachedPreparerModule.api,
      }
    } catch (error) {
      cachedPreparerModule = null
      return {
        available: false,
        status: 'ERROR',
        reason: 'PPTX_MODULE_LOAD_FAILED',
        message: error?.message || 'Failed to load PPTX preparer module',
        api: null,
      }
    }
  }

  const listSourceFiles = async (verifiedPackageIds = null) => {
    const sourcesRoot = path.resolve(dataDir, 'private', 'pptx')
    if (!fs.existsSync(sourcesRoot)) return []
    const rootStat = fs.lstatSync(sourcesRoot)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return []

    const sourceNames = readPackageSourceNames(dataDir)
    const packageIdBySourceName = new Map()
    for (const [packageId, sourceName] of sourceNames.entries()) {
      if (verifiedPackageIds ? verifiedPackageIds.has(packageId) : (await verifyPackage(packageId)).ok) {
        packageIdBySourceName.set(sourceName, packageId)
      }
    }

    const sources = []
    const entries = fs.readdirSync(sourcesRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (!isValidSourceFileName(entry.name) || entry.isSymbolicLink()) continue
      const fullPath = path.join(sourcesRoot, entry.name)
      try {
        const stat = fs.lstatSync(fullPath)
        if (!stat.isFile() || stat.isSymbolicLink()) continue
        sources.push({
          fileName: entry.name,
          sizeBytes: stat.size,
          mtimeMs: Math.round(stat.mtimeMs),
          preparedPackageId: packageIdBySourceName.get(entry.name) ?? null,
        })
      } catch {
        // Ignore unreadable entries.
      }
    }
    return sources
  }

  const prepareSourceFile = async (fileName, { acceptTimingAdjustments = false } = {}) => {
    if (!isValidSourceFileName(fileName)) {
      return { ok: false, status: 400, code: 'PPTX_SOURCE_INVALID_NAME', message: 'Invalid PPTX file name' }
    }
    const cleanName = fileName.trim()
    const preparer = await loadPreparerModule()
    if (!preparer.available || typeof preparer.api?.preparePptxPackage !== 'function') {
      return {
        ok: false,
        status: 503,
        code: preparer.reason || 'PPTX_MODULE_UNAVAILABLE',
        message: preparer.message || 'Optional PPTX module is not available',
      }
    }
    const sourcesRoot = path.resolve(dataDir, 'private', 'pptx')
    const availability = await loadManifestModule()
    const resolvedSource = availability.api?.resolvePathInsideRoot?.(sourcesRoot, cleanName)
    if (!resolvedSource || !fs.existsSync(resolvedSource)) {
      return { ok: false, status: 404, code: 'PPTX_SOURCE_NOT_FOUND', message: `PPTX source file not found: ${cleanName}` }
    }
    const stat = fs.lstatSync(resolvedSource)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { ok: false, status: 400, code: 'PPTX_SOURCE_INVALID', message: 'PPTX source must be a real file' }
    }

    try {
      const result = await preparer.api.preparePptxPackage({
        dataDir,
        sourceFile: resolvedSource,
        moduleRoot: moduleDir,
        profile: acceptTimingAdjustments ? { acceptTimingAdjustments: true } : undefined,
      })
      if (result?.status !== 'READY' || !result.manifest) {
        return {
          ok: false,
          status: result?.status === 'MODULE_UNAVAILABLE' ? 503 : 422,
          code: result?.code || 'PPTX_PREPARE_FAILED',
          message: result?.message || 'Failed to prepare PPTX package',
        }
      }
      recordAssetOwners(result.manifest)
      return {
        ok: true,
        fileName: cleanName,
        package: summarizeManifest(result.manifest, cleanName),
      }
    } catch (error) {
      return {
        ok: false,
        status: 422,
        code: error?.code || 'PPTX_PREPARE_FAILED',
        message: error?.message || 'Failed to prepare PPTX package',
      }
    }
  }

  const uploadAndPrepare = async ({ fileName, buffer }) => {
    if (!isValidSourceFileName(fileName)) {
      return { ok: false, status: 400, code: 'PPTX_SOURCE_INVALID_NAME', message: 'Invalid PPTX file name' }
    }
    if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
      return { ok: false, status: 400, code: 'PPTX_UPLOAD_EMPTY', message: 'Uploaded PPTX file is empty' }
    }
    if (buffer.byteLength > MAX_PPTX_UPLOAD_BYTES) {
      return { ok: false, status: 413, code: 'PPTX_UPLOAD_TOO_LARGE', message: 'Uploaded PPTX file exceeds 64 MiB limit' }
    }
    const cleanName = path.basename(fileName.trim())
    const sourcesRoot = path.resolve(dataDir, 'private', 'pptx')
    fs.mkdirSync(sourcesRoot, { recursive: true })
    const rootStat = fs.lstatSync(sourcesRoot)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return { ok: false, status: 422, code: 'PPTX_SOURCES_ROOT_INVALID', message: 'PPTX sources directory is invalid' }
    }

    const targetPath = path.join(sourcesRoot, cleanName)
    const tempPath = path.join(sourcesRoot, `.${cleanName}.${process.pid}.${randomUUID()}.tmp`)
    try {
      fs.writeFileSync(tempPath, buffer, { flag: 'wx' })
      fs.renameSync(tempPath, targetPath)
    } catch (error) {
      if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true })
      return {
        ok: false,
        status: 500,
        code: 'PPTX_UPLOAD_WRITE_FAILED',
        message: error?.message || 'Failed to store uploaded PPTX file',
      }
    }
    return prepareSourceFile(cleanName)
  }

  const listPackages = async ({ includeSourceNames = false } = {}) => {
    const availability = await loadManifestModule()
    if (!availability.available) {
      return {
        available: false,
        status: availability.status,
        reason: availability.reason,
        message: availability.message,
        packages: [],
        sources: includeSourceNames ? await listSourceFiles(new Set()) : [],
        errors: [],
      }
    }

    const packagesRoot = path.resolve(dataDir, 'public', 'pptx', 'packages')
    if (!fs.existsSync(packagesRoot)) {
      return {
        available: true,
        status: 'AVAILABLE',
        reason: null,
        message: null,
        packages: [],
        sources: includeSourceNames ? await listSourceFiles(new Set()) : [],
        errors: [],
      }
    }

    const rootStat = fs.lstatSync(packagesRoot)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return {
        available: true,
        status: 'AVAILABLE',
        reason: null,
        message: null,
        packages: [],
        sources: includeSourceNames ? await listSourceFiles(new Set()) : [],
        errors: [{ packageId: '*', code: 'PPTX_PACKAGES_ROOT_INVALID', message: 'PPTX packages root is invalid' }],
      }
    }

    const packages = []
    const errors = []
    const verifiedIds = new Set()
    const sourceNames = includeSourceNames ? readPackageSourceNames(dataDir) : null
    const entries = fs.readdirSync(packagesRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (entry.name === 'index.json' && entry.isFile()) continue
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        errors.push({
          packageId: entry.name,
          code: 'PPTX_PACKAGE_INVALID_ENTRY',
          message: `Unexpected entry in PPTX packages directory: ${entry.name}`,
        })
        continue
      }
      if (!PPTX_SHA256_PATTERN.test(entry.name)) {
        errors.push({
          packageId: entry.name,
          code: 'PPTX_PACKAGE_INVALID_ID',
          message: `Package directory name must be a 64-char sha256 hex digest: ${entry.name}`,
        })
        continue
      }
      const verified = await verifyPackage(entry.name)
      if (verified.ok) {
        verifiedIds.add(entry.name)
        packages.push(summarizeManifest(verified.manifest, sourceNames?.get(entry.name) ?? null))
      } else {
        errors.push({ packageId: entry.name, code: verified.code, message: verified.message })
      }
    }

    return {
      available: true,
      status: 'AVAILABLE',
      reason: null,
      message: null,
      packages,
      sources: includeSourceNames ? await listSourceFiles(verifiedIds) : [],
      errors,
    }
  }

  const getManifestMapForPresentations = async (presentations) => {
    const neededPackageIds = new Set()
    for (const pres of presentations || []) {
      for (const slide of pres?.slides || []) {
        if (slide?.type === 'pptx' && typeof slide?.pptx?.packageId === 'string') {
          neededPackageIds.add(slide.pptx.packageId)
        }
      }
    }
    const manifestsByPackageId = new Map()
    const errorsByPackageId = new Map()
    for (const packageId of neededPackageIds) {
      const result = await verifyPackage(packageId)
      if (result.ok) manifestsByPackageId.set(packageId, result.manifest)
      else errorsByPackageId.set(packageId, result)
    }
    return { manifestsByPackageId, errorsByPackageId }
  }

  const validateCatalogReferences = async (presentations, existingPresentations = null) => {
    const existingBlocks = new Map()
    if (Array.isArray(existingPresentations)) {
      for (const pres of existingPresentations) {
        for (const slide of pres?.slides || []) {
          if (slide?.type === 'pptx' && slide?.pptx && typeof pres?.id === 'string' && typeof slide?.id === 'string') {
            existingBlocks.set(`${pres.id}::${slide.id}`, JSON.stringify(slide.pptx))
          }
        }
      }
    }

    const pptxBlocks = []
    presentations.forEach((pres, presIndex) => {
      ;(pres?.slides || []).forEach((slide, slideIndex) => {
        if (slide?.type === 'pptx' && slide?.pptx) {
          const key = typeof pres?.id === 'string' && typeof slide?.id === 'string' ? `${pres.id}::${slide.id}` : null
          if (key && existingBlocks.get(key) === JSON.stringify(slide.pptx)) {
            return
          }
          pptxBlocks.push({
            path: `presentations[${presIndex}].slides[${slideIndex}].pptx`,
            block: slide.pptx,
          })
        }
      })
    })
    if (pptxBlocks.length === 0) return { ok: true }

    const availability = await loadManifestModule()
    if (!availability.available) {
      return {
        ok: false,
        status: 503,
        code: availability.reason || 'PPTX_MODULE_UNAVAILABLE',
        message: availability.message || 'Optional PPTX module is not installed',
      }
    }

    for (const { path: blockPath, block } of pptxBlocks) {
      const verified = await verifyPackage(block.packageId)
      if (!verified.ok) {
        return {
          ok: false,
          status: verified.status === 404 || verified.status === 422 ? 400 : verified.status,
          code: verified.code,
          message: `${blockPath}: ${verified.message}`,
        }
      }
      const compat = checkPptxBlockCompatibility(block, verified.manifest)
      if (!compat.ok) {
        return {
          ok: false,
          status: 400,
          code: compat.code,
          message: `${blockPath}: ${compat.message}`,
        }
      }
    }
    return { ok: true }
  }

  const resolveStaticRequest = async (cleanPath) => {
    const lowerPath = cleanPath.toLowerCase()
    if (lowerPath !== '/pptx' && !lowerPath.startsWith('/pptx/')) {
      return { handled: false }
    }

    const pkgMatch = PACKAGE_ROUTE_RE.exec(cleanPath)
    if (pkgMatch) {
      const [, packageId, relPath] = pkgMatch
      const verified = await verifyPackage(packageId)
      if (!verified.ok) {
        return { handled: true, status: verified.status, code: verified.code, error: verified.message }
      }
      const manifest = verified.manifest
      const isAllowedFile =
        relPath === 'manifest.json' || manifest.files.some((fileDesc) => fileDesc.path === relPath)
      if (!isAllowedFile) {
        return { handled: true, status: 404, code: 'PPTX_FILE_NOT_APPROVED', error: 'File not listed in manifest' }
      }

      const availability = await loadManifestModule()
      const packageDir = path.resolve(dataDir, 'public', 'pptx', 'packages', packageId)
      const filePath = availability.api.resolvePathInsideRoot(packageDir, relPath)
      if (!filePath || !fs.existsSync(filePath)) {
        return { handled: true, status: 404, code: 'PPTX_FILE_NOT_FOUND', error: 'File not found' }
      }
      const stat = fs.lstatSync(filePath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return { handled: true, status: 404, code: 'PPTX_FILE_INVALID', error: 'Invalid package file' }
      }

      return {
        handled: true,
        status: 200,
        filePath,
        cspHeader: relPath === manifest.entryPath ? PPTX_DOCUMENT_CSP : PPTX_STATIC_CSP,
      }
    }

    const assetMatch = ASSET_ROUTE_RE.exec(cleanPath)
    if (assetMatch) {
      const fileName = `${assetMatch[1]}.${assetMatch[2]}`
      const expectedSha = assetMatch[1]
      const availability = await loadManifestModule()
      if (!availability.available || !availability.api?.resolvePathInsideRoot || !availability.api?.sha256Hex) {
        return {
          handled: true,
          status: 503,
          code: availability.reason || 'PPTX_MODULE_UNAVAILABLE',
          error: availability.message || 'Optional PPTX module is not available',
        }
      }

      let ownerPackageId = knownAssetOwners.get(cleanPath) || null
      if (!ownerPackageId) {
        await listPackages()
        ownerPackageId = knownAssetOwners.get(cleanPath) || null
      }
      if (!ownerPackageId) {
        return { handled: true, status: 404, code: 'PPTX_ASSET_NOT_REFERENCED', error: 'Asset not referenced by any valid package' }
      }
      const ownerVerified = await verifyPackage(ownerPackageId)
      if (!ownerVerified.ok || !ownerVerified.manifest.resources.some((resource) => resource.url === cleanPath)) {
        knownAssetOwners.delete(cleanPath)
        return { handled: true, status: 404, code: 'PPTX_ASSET_NOT_APPROVED', error: 'Asset owner package is invalid' }
      }

      const assetsRoot = path.resolve(dataDir, 'public', 'pptx', 'assets')
      const filePath = availability.api.resolvePathInsideRoot(assetsRoot, fileName)
      if (!filePath || !fs.existsSync(filePath)) {
        return { handled: true, status: 404, code: 'PPTX_ASSET_NOT_FOUND', error: 'Asset file not found' }
      }
      const stat = fs.lstatSync(filePath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return { handled: true, status: 404, code: 'PPTX_ASSET_INVALID', error: 'Invalid asset file' }
      }
      if (availability.api.sha256Hex(fs.readFileSync(filePath)) !== expectedSha) {
        return { handled: true, status: 422, code: 'PPTX_ASSET_HASH_MISMATCH', error: 'Asset hash mismatch' }
      }

      return {
        handled: true,
        status: 200,
        filePath,
        cspHeader: PPTX_STATIC_CSP,
      }
    }

    return { handled: true, status: 404, code: 'PPTX_ROUTE_FORBIDDEN', error: 'PPTX route not found' }
  }

  const getManifestMapForPresentationsSync = (presentations) => {
    const neededPackageIds = new Set()
    for (const pres of presentations || []) {
      for (const slide of pres?.slides || []) {
        if (slide?.type === 'pptx' && typeof slide?.pptx?.packageId === 'string') {
          neededPackageIds.add(slide.pptx.packageId)
        }
      }
    }
    const manifestsByPackageId = new Map()
    const errorsByPackageId = new Map()
    for (const packageId of neededPackageIds) {
      const result = verifyPackageSync(packageId)
      if (result.ok) manifestsByPackageId.set(packageId, result.manifest)
      else errorsByPackageId.set(packageId, result)
    }
    return { manifestsByPackageId, errorsByPackageId }
  }

  const writeJsonAtomic = (filePath, value) => {
    const dir = path.dirname(filePath)
    fs.mkdirSync(dir, { recursive: true })
    const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
    try {
      fs.writeFileSync(tmp, JSON.stringify(value), { encoding: 'utf8', flag: 'wx' })
      fs.renameSync(tmp, filePath)
    } finally {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true })
    }
  }

  const deletePackage = async (packageId, presentations = []) => {
    if (typeof packageId !== 'string' || !PPTX_SHA256_PATTERN.test(packageId)) {
      return { ok: false, status: 400, code: 'PPTX_PACKAGE_INVALID_ID', message: 'Invalid packageId format' }
    }

    const usedInTitles = []
    for (const pres of presentations || []) {
      const uses = (pres?.slides || []).some(
        (slide) => slide?.type === 'pptx' && slide?.pptx?.packageId === packageId,
      )
      if (uses) usedInTitles.push(pres.title || pres.id || 'Sin título')
    }
    if (usedInTitles.length > 0) {
      return {
        ok: false,
        status: 409,
        code: 'PPTX_PACKAGE_IN_USE',
        message: `El paquete está en uso por: ${usedInTitles.join(', ')}`,
      }
    }

    const availability = await loadManifestModule()
    if (!availability.available || !availability.api?.resolvePathInsideRoot) {
      return {
        ok: false,
        status: 503,
        code: availability.reason || 'PPTX_MODULE_UNAVAILABLE',
        message: availability.message || 'Optional PPTX module is not available',
      }
    }

    const packagesRoot = path.resolve(dataDir, 'public', 'pptx', 'packages')
    const packageDir = availability.api.resolvePathInsideRoot(packagesRoot, packageId)
    if (!packageDir || !fs.existsSync(packageDir)) {
      return { ok: false, status: 404, code: 'PPTX_PACKAGE_NOT_FOUND', message: 'PPTX package not found' }
    }
    const stat = fs.lstatSync(packageDir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return { ok: false, status: 404, code: 'PPTX_PACKAGE_INVALID', message: 'Invalid PPTX package directory' }
    }

    fs.rmSync(packageDir, { recursive: true, force: true })

    const publicIndexPath = path.join(packagesRoot, 'index.json')
    if (fs.existsSync(publicIndexPath)) {
      try {
        const publicIndex = JSON.parse(fs.readFileSync(publicIndexPath, 'utf8'))
        if (publicIndex?.packages && typeof publicIndex.packages === 'object' && packageId in publicIndex.packages) {
          delete publicIndex.packages[packageId]
          writeJsonAtomic(publicIndexPath, publicIndex)
        }
      } catch {
        // Keep best-effort cleanup on index.json.
      }
    }

    const processingIndexPath = path.join(dataDir, 'private', 'pptx-processing', 'index.json')
    if (fs.existsSync(processingIndexPath)) {
      try {
        const processingIndex = JSON.parse(fs.readFileSync(processingIndexPath, 'utf8'))
        if (processingIndex?.entries && typeof processingIndex.entries === 'object') {
          let changed = false
          for (const [key, entry] of Object.entries(processingIndex.entries)) {
            if (entry?.packageId === packageId) {
              delete processingIndex.entries[key]
              changed = true
            }
          }
          if (changed) writeJsonAtomic(processingIndexPath, processingIndex)
        }
      } catch {
        // Keep best-effort cleanup on processing index.
      }
    }

    for (const [assetUrl, ownerId] of knownAssetOwners.entries()) {
      if (ownerId === packageId) knownAssetOwners.delete(assetUrl)
    }

    return { ok: true, packageId }
  }

  return {
    getModuleAvailability: loadManifestModule,
    listPackages,
    listSourceFiles,
    prepareSourceFile,
    uploadAndPrepare,
    deletePackage,
    verifyPackage,
    verifyPackageSync,
    getManifest: async (packageId) => {
      const result = await verifyPackage(packageId)
      return result.ok ? result.manifest : null
    },
    getManifestSync: (packageId) => {
      const result = verifyPackageSync(packageId)
      return result.ok ? result.manifest : null
    },
    getManifestMapForPresentations,
    getManifestMapForPresentationsSync,
    validateCatalogReferences,
    resolveStaticRequest,
  }
}
