import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkPptxBlockCompatibility, PPTX_SHA256_PATTERN } from './contract.mjs'

const PACKAGE_ROUTE_RE = /^\/pptx\/packages\/([a-f0-9]{64})\/(.+)$/
const ASSET_ROUTE_RE = /^\/pptx\/assets\/([a-f0-9]{64})\.([a-z0-9]{1,16})$/

const PPTX_DOCUMENT_CSP =
  "frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'"
const PPTX_STATIC_CSP = "default-src 'none'; frame-ancestors 'none'"

const summarizeManifest = (manifest) => ({
  packageId: manifest.packageId,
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
  let cachedModule = null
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

  const listPackages = async () => {
    const availability = await loadManifestModule()
    if (!availability.available) {
      return {
        available: false,
        status: availability.status,
        reason: availability.reason,
        message: availability.message,
        packages: [],
        errors: [],
      }
    }

    const packagesRoot = path.resolve(dataDir, 'public', 'pptx', 'packages')
    if (!fs.existsSync(packagesRoot)) {
      return { available: true, status: 'AVAILABLE', reason: null, message: null, packages: [], errors: [] }
    }

    const rootStat = fs.lstatSync(packagesRoot)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return {
        available: true,
        status: 'AVAILABLE',
        reason: null,
        message: null,
        packages: [],
        errors: [{ packageId: '*', code: 'PPTX_PACKAGES_ROOT_INVALID', message: 'PPTX packages root is invalid' }],
      }
    }

    const packages = []
    const errors = []
    const entries = fs.readdirSync(packagesRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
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
        packages.push(summarizeManifest(verified.manifest))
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

  const validateCatalogReferences = async (presentations) => {
    const pptxBlocks = []
    presentations.forEach((pres, presIndex) => {
      ;(pres?.slides || []).forEach((slide, slideIndex) => {
        if (slide?.type === 'pptx' && slide?.pptx) {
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

  return {
    getModuleAvailability: loadManifestModule,
    listPackages,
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
