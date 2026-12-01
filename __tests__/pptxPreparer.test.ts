import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { ESLint } from 'eslint'
import js from '@eslint/js'
import globals from 'globals'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPptxPackageRegistry } from '../server/pptx/package-registry.mjs'
import type { PptxPackageManifest } from '../src/types/pptx'
import {
  PPTX_ENGINE_REVISION,
  PPTX_PREPARER_VERSION,
  canonicalizeJson,
  checkPptxModuleAvailability,
  computeManifestPackageId,
  computePreparationCacheKey,
  computeProfileSha256,
  normalizePreparationProfile,
  preparePptxPackage,
  sha256Hex,
  validatePptxManifest,
  validateSafeSvgContent,
  verifyPublishedPptxPackage,
} from '../modules/pptx/index.mjs'
import { verifySanitizedHtml } from '../modules/pptx/preparer.mjs'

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

const crc32 = (buf: Buffer): number => {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

interface ZipEntrySpec {
  name: string
  data: Buffer | string
  method?: 0 | 8
  flags?: number
  externalAttrs?: number
  corruptCrc?: boolean
}

const buildZipBuffer = (entries: ZipEntrySpec[]): Buffer => {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const rawData = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data
    const method = entry.method ?? 8
    const compressed = method === 8 ? zlib.deflateRawSync(rawData) : Buffer.from(rawData)
    const entryCrc = entry.corruptCrc ? (crc32(rawData) ^ 0xffffffff) >>> 0 : crc32(rawData)
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const flags = entry.flags ?? 0
    const externalAttrs = entry.externalAttrs ?? 0

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(flags, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(entryCrc, 14)
    localHeader.writeUInt32LE(compressed.length, 18)
    localHeader.writeUInt32LE(rawData.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, compressed)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(flags, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(entryCrc, 16)
    centralHeader.writeUInt32LE(compressed.length, 20)
    centralHeader.writeUInt32LE(rawData.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(externalAttrs, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + compressed.length
  }

  const cdBuffer = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, cdBuffer, eocd])
}

const createMinimalPngBuffer = (r = 20, g = 100, b = 220): Buffer => {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const makeChunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const typeBuf = Buffer.from(type, 'ascii')
    const crcBuf = Buffer.alloc(4)
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
    return Buffer.concat([len, typeBuf, data, crcBuf])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const idat = zlib.deflateSync(Buffer.from([0, r, g, b]))
  return Buffer.concat([signature, makeChunk('IHDR', ihdr), makeChunk('IDAT', idat), makeChunk('IEND', Buffer.alloc(0))])
}

const createMinimalWavBuffer = (durationMs = 1000, sampleRate = 8000): Buffer => {
  const numSamples = Math.max(1, Math.round((sampleRate * durationMs) / 1000))
  const dataSize = numSamples
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate, 28)
  buf.writeUInt16LE(1, 32)
  buf.writeUInt16LE(8, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataSize, 40)
  let seed = (durationMs * 131 + sampleRate) >>> 0
  for (let i = 0; i < dataSize; i += 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    buf[44 + i] = (seed >>> 24) & 0xff
  }
  return buf
}

const createMinimalEmfBuffer = (): Buffer => {
  const header = Buffer.alloc(88)
  header.writeUInt32LE(1, 0)
  header.writeUInt32LE(88, 4)
  header.writeInt32LE(0, 8)
  header.writeInt32LE(0, 12)
  header.writeInt32LE(100, 16)
  header.writeInt32LE(80, 20)
  header.writeInt32LE(0, 24)
  header.writeInt32LE(0, 28)
  header.writeInt32LE(2500, 32)
  header.writeInt32LE(2000, 36)
  header.writeUInt32LE(0x464d4520, 40)
  header.writeUInt32LE(0x00010000, 44)
  header.writeUInt32LE(132, 48)
  header.writeUInt32LE(3, 52)
  header.writeUInt16LE(1, 56)

  const rect = Buffer.alloc(24)
  rect.writeUInt32LE(43, 0)
  rect.writeUInt32LE(24, 4)
  rect.writeInt32LE(10, 8)
  rect.writeInt32LE(10, 12)
  rect.writeInt32LE(90, 16)
  rect.writeInt32LE(70, 20)

  const eof = Buffer.alloc(20)
  eof.writeUInt32LE(14, 0)
  eof.writeUInt32LE(20, 4)
  eof.writeUInt32LE(0, 8)
  eof.writeUInt32LE(16, 12)
  eof.writeUInt32LE(20, 16)

  return Buffer.concat([header, rect, eof])
}

const createMinimalWmfBuffer = (): Buffer => {
  const placeable = Buffer.alloc(22)
  placeable.writeUInt32LE(0x9ac6cdd7, 0)
  placeable.writeInt16LE(0, 6)
  placeable.writeInt16LE(0, 8)
  placeable.writeInt16LE(100, 10)
  placeable.writeInt16LE(80, 12)
  placeable.writeUInt16LE(96, 14)

  const stdHeader = Buffer.alloc(18)
  stdHeader.writeUInt16LE(1, 0)
  stdHeader.writeUInt16LE(9, 2)
  stdHeader.writeUInt16LE(0x0300, 4)
  stdHeader.writeUInt32LE(19, 6)

  const rectRecord = Buffer.alloc(14)
  rectRecord.writeUInt32LE(7, 0)
  rectRecord.writeUInt16LE(0x041b, 4)
  rectRecord.writeInt16LE(70, 6)
  rectRecord.writeInt16LE(90, 8)
  rectRecord.writeInt16LE(10, 10)
  rectRecord.writeInt16LE(10, 12)

  const eofRecord = Buffer.alloc(6)
  eofRecord.writeUInt32LE(3, 0)
  eofRecord.writeUInt16LE(0x0000, 4)

  return Buffer.concat([placeable, stdHeader, rectRecord, eofRecord])
}

const createMinimalTiffBuffer = (): Buffer => {
  const entries = [
    [256, 3, 1, 2],
    [257, 3, 1, 2],
    [258, 3, 1, 8],
    [259, 3, 1, 1],
    [262, 3, 1, 1],
    [273, 4, 1, 120],
    [277, 3, 1, 1],
    [278, 3, 1, 2],
    [279, 4, 1, 4],
  ]
  const buf = Buffer.alloc(124)
  buf.write('II', 0, 'ascii')
  buf.writeUInt16LE(42, 2)
  buf.writeUInt32LE(8, 4)
  buf.writeUInt16LE(entries.length, 8)
  let pos = 10
  for (const [tag, type, count, val] of entries) {
    buf.writeUInt16LE(tag, pos)
    buf.writeUInt16LE(type, pos + 2)
    buf.writeUInt32LE(count, pos + 4)
    if (type === 3) {
      buf.writeUInt16LE(val, pos + 8)
    } else {
      buf.writeUInt32LE(val, pos + 8)
    }
    pos += 12
  }
  buf.writeUInt32LE(0, pos)
  buf[120] = 64
  buf[121] = 128
  buf[122] = 192
  buf[123] = 255
  return buf
}

interface SyntheticSlideSpec {
  title?: string
  hidden?: boolean
  runColorHex?: string
  hyperlinkUrl?: string
  notesText?: string
  transitionXml?: string
  timingXml?: string
  timingTagVal?: string
  images?: Array<{ rId: string; target: string; external?: boolean }>
  audios?: Array<{ rId: string; target: string; spid: string }>
  extraShapesXml?: string
}

interface SyntheticPptxSpec {
  slides: SyntheticSlideSpec[]
  mediaFiles?: Record<string, Buffer>
  author?: string
  deckTitle?: string
  extraEntries?: ZipEntrySpec[]
  contentTypesOverrideXml?: string
  presentationExtraXml?: string
}

const buildSyntheticPptxBuffer = (spec: SyntheticPptxSpec): Buffer => {
  const entries: ZipEntrySpec[] = []
  const slideCount = spec.slides.length

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="emf" ContentType="image/x-emf"/>
  <Default Extension="wmf" ContentType="image/x-wmf"/>
  <Default Extension="tif" ContentType="image/tiff"/>
  <Default Extension="wav" ContentType="audio/wav"/>
  <Default Extension="mp3" ContentType="audio/mpeg"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  ${spec.slides
    .map(
      (_, i) =>
        `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    )
    .join('\n  ')}
  ${spec.contentTypesOverrideXml ?? ''}
</Types>`

  entries.push({ name: '[Content_Types].xml', data: contentTypesXml })

  entries.push({
    name: '_rels/.rels',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`,
  })

  entries.push({
    name: 'docProps/core.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>${spec.deckTitle ?? 'Secret Deck Title'}</dc:title>
  <dc:creator>${spec.author ?? 'Secret Author Name'}</dc:creator>
</cp:coreProperties>`,
  })

  entries.push({
    name: 'ppt/presentation.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>
    ${Array.from({ length: slideCount }, (_, i) => `<p:sldId id="${256 + i}" r:id="rIdSlide${i + 1}"/>`).join('\n    ')}
  </p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
  ${spec.presentationExtraXml ?? ''}
</p:presentation>`,
  })

  entries.push({
    name: 'ppt/_rels/presentation.xml.rels',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${Array.from(
    { length: slideCount },
    (_, i) =>
      `<Relationship Id="rIdSlide${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`,
  ).join('\n  ')}
</Relationships>`,
  })

  spec.slides.forEach((slide, idx) => {
    const slideNum = idx + 1
    const relItems: string[] = []
    let picShapes = ''

    for (const img of slide.images ?? []) {
      relItems.push(
        `<Relationship Id="${img.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${img.target}"${img.external ? ' TargetMode="External"' : ''}/>`,
      )
      picShapes += `
      <p:pic>
        <p:nvPicPr>
          <p:cNvPr id="${10 + relItems.length}" name="Pic ${img.rId}"/>
          <p:cNvPicPr/>
          <p:nvPr/>
        </p:nvPicPr>
        <p:blipFill>
          <a:blip r:embed="${img.rId}"/>
          <a:stretch><a:fillRect/></a:stretch>
        </p:blipFill>
        <p:spPr>
          <a:xfrm><a:off x="914400" y="914400"/><a:ext cx="1828800" cy="1828800"/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        </p:spPr>
      </p:pic>`
    }

    for (const aud of slide.audios ?? []) {
      relItems.push(
        `<Relationship Id="${aud.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/audio" Target="${aud.target}"/>`,
      )
      picShapes += `
      <p:pic>
        <p:nvPicPr>
          <p:cNvPr id="${aud.spid}" name="Audio ${aud.rId}"/>
          <p:cNvPicPr/>
          <p:nvPr>
            <a:audioFile r:link="${aud.rId}"/>
          </p:nvPr>
        </p:nvPicPr>
        <p:blipFill>
          <a:stretch><a:fillRect/></a:stretch>
        </p:blipFill>
        <p:spPr>
          <a:xfrm><a:off x="457200" y="457200"/><a:ext cx="457200" cy="457200"/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        </p:spPr>
      </p:pic>`
    }

    let hlinkXml = ''
    if (slide.hyperlinkUrl) {
      relItems.push(
        `<Relationship Id="rIdHlink1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${slide.hyperlinkUrl}" TargetMode="External"/>`,
      )
      hlinkXml = `<a:hlinkClick r:id="rIdHlink1"/>`
    }

    if (slide.notesText) {
      relItems.push(
        `<Relationship Id="rIdNotes1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${slideNum}.xml"/>`,
      )
      entries.push({
        name: `ppt/notesSlides/notesSlide${slideNum}.xml`,
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${slide.notesText}</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:notes>`,
      })
    }

    if (slide.timingTagVal) {
      relItems.push(
        `<Relationship Id="rIdTag1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tags" Target="../tags/tag${slideNum}.xml"/>`,
      )
      entries.push({
        name: `ppt/tags/tag${slideNum}.xml`,
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:tagLst xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:tag name="TIMING" val="${slide.timingTagVal}"/>
</p:tagLst>`,
      })
    }

    const colorXml = slide.runColorHex
      ? `<a:solidFill><a:srgbClr val="${slide.runColorHex}"/></a:solidFill>`
      : ''

    const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld${slide.hidden ? ' show="0"' : ''} xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld name="PrivateSlideName${slideNum}">
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr>
          <p:cNvPr id="2" name="Title ${slideNum}">${hlinkXml}</p:cNvPr>
          <p:cNvSpPr/>
          <p:nvPr/>
        </p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="457200" y="457200"/><a:ext cx="8229600" cy="1371600"/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        </p:spPr>
        <p:txBody>
          <a:bodyPr/>
          <a:lstStyle/>
          <a:p>
            <a:r>
              <a:rPr lang="en-US" sz="2800">${colorXml}${hlinkXml}</a:rPr>
              <a:t>${slide.title ?? `Slide ${slideNum}`}</a:t>
            </a:r>
          </a:p>
        </p:txBody>
      </p:sp>
      ${picShapes}
      ${slide.extraShapesXml ?? ''}
    </p:spTree>
  </p:cSld>
  ${slide.transitionXml ?? ''}
  ${slide.timingXml ?? ''}
</p:sld>`

    entries.push({ name: `ppt/slides/slide${slideNum}.xml`, data: slideXml })
    entries.push({
      name: `ppt/slides/_rels/slide${slideNum}.xml.rels`,
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${relItems.join('\n  ')}
</Relationships>`,
    })
  })

  for (const [partName, buf] of Object.entries(spec.mediaFiles ?? {})) {
    entries.push({ name: partName, data: buf })
  }

  for (const extra of spec.extraEntries ?? []) {
    entries.push(extra)
  }

  return buildZipBuffer(entries)
}

const buildMainSeqTimingXml = (
  groups: Array<{
    auto: boolean
    delay?: number
    dur?: number | 'indefinite'
    spid?: string
  }>,
  extraRootChildrenXml = '',
): string => `
<p:timing>
  <p:tnLst>
    <p:par>
      <p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot">
        <p:childTnLst>
          <p:seq concurrent="1" nextAc="seek">
            <p:cTn id="2" dur="indefinite" nodeType="mainSeq">
              <p:childTnLst>
                ${groups
                  .map((g, i) => {
                    const condEvt = g.auto ? `evt="onBegin" delay="${g.delay ?? 0}"` : 'delay="indefinite"'
                    const durVal = g.dur ?? 500
                    return `<p:par>
                      <p:cTn id="${10 + i * 3}" fill="hold">
                        <p:stCondLst><p:cond ${condEvt}/></p:stCondLst>
                        <p:childTnLst>
                          <p:animEffect transition="in" filter="fade">
                            <p:cBhvr>
                              <p:cTn id="${11 + i * 3}" dur="${durVal}" fill="hold" presetClass="entr" presetID="10" nodeType="${g.auto ? 'afterEffect' : 'clickEffect'}"/>
                              <p:tgtEl><p:spTgt spid="${g.spid ?? '2'}"/></p:tgtEl>
                            </p:cBhvr>
                          </p:animEffect>
                        </p:childTnLst>
                      </p:cTn>
                    </p:par>`
                  })
                  .join('\n')}
              </p:childTnLst>
            </p:cTn>
          </p:seq>
          ${extraRootChildrenXml}
        </p:childTnLst>
      </p:cTn>
    </p:par>
  </p:tnLst>
</p:timing>`

const tempDirs: string[] = []

const makeTempDataDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sefer-pptx-p1-'))
  fs.mkdirSync(path.join(dir, 'private', 'pptx'), { recursive: true })
  tempDirs.push(dir)
  return dir
}

const writeSourcePptx = (dataDir: string, fileName: string, buf: Buffer): string => {
  const filePath = path.join(dataDir, 'private', 'pptx', fileName)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, buf)
  return filePath
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('P1 PPTX Preparer & Manifest Contract', () => {
  it('validates canonical manifests and rejects malformed fields, error diagnostics, or packageId tampering', () => {
    const baseWithoutId = {
      schemaVersion: 1 as const,
      sourceSha256: 'a'.repeat(64),
      preparation: {
        engineRevision: PPTX_ENGINE_REVISION,
        preparerVersion: PPTX_PREPARER_VERSION,
        profileSha256: 'b'.repeat(64),
      },
      viewport: { widthPx: 1280, heightPx: 720 },
      entryPath: 'index.html',
      files: [{ path: 'index.html', sha256: 'c'.repeat(64), byteLength: 1024 }],
      resources: [
        {
          sha256: 'd'.repeat(64),
          url: `/pptx/assets/${'d'.repeat(64)}.wav`,
          mediaType: 'audio/wav',
          byteLength: 512,
          sourceSha256: 'd'.repeat(64),
          transform: 'identity',
        },
      ],
      pages: [{ pageIndex: 0, nativeGroupCount: 1 }],
      stops: [
        { pageIndex: 0, completedGroups: 0 },
        { pageIndex: 0, completedGroups: 1 },
      ],
      timing: null,
      audio: [
        {
          occurrenceId: 'occ-1',
          resourceSha256: 'd'.repeat(64),
          role: 'background' as const,
          pageIndex: 0,
          nativeCueId: 'cue-1',
          volume: 0.8,
          timing: null,
        },
      ],
      capabilities: {
        manual: true,
        timed: false,
        pause: 'after-motion' as const,
        recovery: 'stable-exact-intermediate-limited' as const,
      },
      diagnostics: [{ code: 'SAMPLE_WARNING', severity: 'warning' as const, pageIndex: 0 }],
    }

    const validManifest: PptxPackageManifest = {
      packageId: computeManifestPackageId(baseWithoutId),
      ...baseWithoutId,
    }

    expect(validatePptxManifest(validManifest)).toEqual({ ok: true, errors: [] })

    expect(validatePptxManifest({ ...validManifest, extraKey: true }).ok).toBe(false)
    expect(validatePptxManifest({ ...validManifest, packageId: 'f'.repeat(64) }).ok).toBe(false)
    expect(
      validatePptxManifest({
        ...validManifest,
        diagnostics: [{ code: 'FATAL_ERR', severity: 'error', pageIndex: 0 }],
      }).ok,
    ).toBe(false)
    expect(
      validatePptxManifest({
        ...validManifest,
        stops: [
          { pageIndex: 0, completedGroups: 1 },
          { pageIndex: 0, completedGroups: 0 },
        ],
      }).ok,
    ).toBe(false)
  })

  it('computes deterministic profile and cache hashes independent of key order', () => {
    expect(canonicalizeJson({ z: 1, a: [2, { y: true, x: null }] })).toBe(
      '{"a":[2,{"x":null,"y":true}],"z":1}',
    )
    const p1 = computeProfileSha256({
      acceptTimingAdjustments: true,
      budgets: { maxPages: 50, maxResources: 100 },
    })
    const p2 = computeProfileSha256({
      budgets: { maxResources: 100, maxPages: 50 },
      acceptTimingAdjustments: true,
    })
    expect(p1).toBe(p2)

    const k1 = computePreparationCacheKey({
      schemaVersion: 1,
      sourceSha256: '1'.repeat(64),
      preparation: {
        engineRevision: PPTX_ENGINE_REVISION,
        preparerVersion: PPTX_PREPARER_VERSION,
        profileSha256: p1,
      },
    })
    const k2 = computePreparationCacheKey({
      schemaVersion: 1,
      sourceSha256: '1'.repeat(64),
      preparation: {
        engineRevision: PPTX_ENGINE_REVISION,
        preparerVersion: PPTX_PREPARER_VERSION,
        profileSha256: computeProfileSha256({ acceptTimingAdjustments: false }),
      },
    })
    expect(k1).not.toBe(k2)
  })

  it('prepares an immutable package, reuses cache for identical source/profile, and keeps originals untouched', async () => {
    const dataDir = makeTempDataDir()
    const png = createMinimalPngBuffer(40, 80, 160)
    const pptxBuf = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'First Slide',
          runColorHex: 'FF3366',
          hyperlinkUrl: 'https://example.com/should-not-navigate',
          notesText: 'CONFIDENTIAL SPEAKER NOTE',
          images: [{ rId: 'rIdImg1', target: '../media/image1.png' }],
        },
        {
          title: 'Second Slide',
          images: [{ rId: 'rIdImg1', target: '../media/image1.png' }],
        },
      ],
      mediaFiles: { 'ppt/media/image1.png': png },
      author: 'Hidden Author',
      deckTitle: 'Hidden Deck Title',
    })

    const fileA = writeSourcePptx(dataDir, 'deck-a.pptx', pptxBuf)
    const fileB = writeSourcePptx(dataDir, 'copy-of-deck-a.pptx', pptxBuf)
    const beforeSha = sha256Hex(fs.readFileSync(fileA))

    const res1 = await preparePptxPackage({ dataDir, sourceFile: 'deck-a.pptx' })
    expect(res1.status).toBe('READY')
    expect(res1.reusedCache).toBe(false)
    expect(res1.manifest).not.toBeNull()

    const manifest = res1.manifest as PptxPackageManifest
    expect(manifest.resources).toHaveLength(1)
    expect(manifest.resources[0].sha256).toBe(sha256Hex(png))
    expect(manifest.resources[0].transform).toBe('identity')
    expect(manifest.pages).toEqual([
      { pageIndex: 0, nativeGroupCount: 0 },
      { pageIndex: 1, nativeGroupCount: 0 },
    ])
    expect(manifest.stops).toEqual([
      { pageIndex: 0, completedGroups: 0 },
      { pageIndex: 1, completedGroups: 0 },
    ])

    const res2 = await preparePptxPackage({ dataDir, sourceFile: fileB })
    expect(res2.status).toBe('READY')
    expect(res2.reusedCache).toBe(true)
    expect(res2.packageId).toBe(res1.packageId)
    expect(res2.cacheKey).toBe(res1.cacheKey)

    const processingIndexPath = path.join(dataDir, 'private', 'pptx-processing', 'index.json')
    const processingIndex = JSON.parse(fs.readFileSync(processingIndexPath, 'utf8'))
    expect(processingIndex.entries[res1.cacheKey].sourceName).toBe('deck-a.pptx')
    delete processingIndex.entries[res1.cacheKey].sourceName
    fs.writeFileSync(processingIndexPath, JSON.stringify(processingIndex))

    const recovered = await preparePptxPackage({ dataDir, sourceFile: fileA })
    expect(recovered.status).toBe('READY')
    expect(recovered.packageId).toBe(res1.packageId)
    const recoveredIndex = JSON.parse(fs.readFileSync(processingIndexPath, 'utf8'))
    expect(recoveredIndex.entries[res1.cacheKey].sourceName).toBe('deck-a.pptx')

    expect(sha256Hex(fs.readFileSync(fileA))).toBe(beforeSha)
    expect(sha256Hex(fs.readFileSync(fileB))).toBe(beforeSha)

    const publishedHtmlPath = path.join(dataDir, 'public', 'pptx', 'packages', res1.packageId, 'index.html')
    const html = fs.readFileSync(publishedHtmlPath, 'utf8')
    expect(html).not.toContain('CONFIDENTIAL SPEAKER NOTE')
    expect(html).not.toContain('Hidden Author')
    expect(html).not.toContain('Hidden Deck Title')
    expect(html).not.toContain('PrivateSlideName1')
    expect(html).not.toContain('https://example.com/should-not-navigate')
    expect(html).not.toMatch(/<a\b[^>]*\bhref=/i)
    expect(html).not.toContain(res1.packageId)
    expect(html).toContain('data-pptx-run-color')
    expect(html).toContain('--pptx-run-color')

    const verified = verifyPublishedPptxPackage({ dataDir, packageId: res1.packageId })
    expect(verified).toEqual(manifest)
    expect(fs.readdirSync(path.join(dataDir, 'private', 'pptx-processing', 'staging'))).toHaveLength(0)
  })

  it('converts EMF, WMF, and TIFF resources via engine fallbacks and records sourceSha256 + transform', async () => {
    const dataDir = makeTempDataDir()
    const emfBytes = createMinimalEmfBuffer()
    const wmfBytes = createMinimalWmfBuffer()
    const tiffBytes = createMinimalTiffBuffer()

    const pptxBuf = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Legacy Graphics',
          images: [
            { rId: 'rIdEmf', target: '../media/vector1.emf' },
            { rId: 'rIdWmf', target: '../media/vector2.wmf' },
            { rId: 'rIdTif', target: '../media/raster3.tif' },
          ],
        },
      ],
      mediaFiles: {
        'ppt/media/vector1.emf': emfBytes,
        'ppt/media/vector2.wmf': wmfBytes,
        'ppt/media/raster3.tif': tiffBytes,
      },
    })

    writeSourcePptx(dataDir, 'legacy-graphics.pptx', pptxBuf)
    const res = await preparePptxPackage({ dataDir, sourceFile: 'legacy-graphics.pptx' })
    expect(res.status).toBe('READY')
    const resources = (res.manifest as PptxPackageManifest).resources
    expect(resources).toHaveLength(3)

    const emfRes = resources.find((r) => r.transform === 'emf-to-svg')
    const wmfRes = resources.find((r) => r.transform === 'wmf-to-svg')
    const tifRes = resources.find((r) => r.transform === 'tiff-to-png')

    expect(emfRes).toBeDefined()
    expect(emfRes?.mediaType).toBe('image/svg+xml')
    expect(emfRes?.sourceSha256).toBe(sha256Hex(emfBytes))
    expect(emfRes?.sha256).not.toBe(emfRes?.sourceSha256)
    expect(emfRes?.url.endsWith('.svg')).toBe(true)

    expect(wmfRes).toBeDefined()
    expect(wmfRes?.mediaType).toBe('image/svg+xml')
    expect(wmfRes?.sourceSha256).toBe(sha256Hex(wmfBytes))
    expect(wmfRes?.sha256).not.toBe(wmfRes?.sourceSha256)

    expect(tifRes).toBeDefined()
    expect(tifRes?.mediaType).toBe('image/png')
    expect(tifRes?.sourceSha256).toBe(sha256Hex(tiffBytes))
    expect(tifRes?.sha256).not.toBe(tifRes?.sourceSha256)
    expect(tifRes?.url.endsWith('.png')).toBe(true)
  })

  it('computes deterministic native stops collapsing initial and post-click auto chains', async () => {
    const dataDir = makeTempDataDir()
    const pptxBuf = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Slide 0: No animations',
        },
        {
          title: 'Slide 1: 1 initial auto + 1 click + 1 post-click auto + 1 click',
          timingXml: buildMainSeqTimingXml([
            { auto: true, delay: 100, dur: 300 },
            { auto: false, dur: 400 },
            { auto: true, delay: 50, dur: 250 },
            { auto: false, dur: 500 },
          ]),
        },
      ],
    })

    writeSourcePptx(dataDir, 'stops.pptx', pptxBuf)
    const res = await preparePptxPackage({ dataDir, sourceFile: 'stops.pptx' })
    expect(res.status).toBe('READY')
    const manifest = res.manifest as PptxPackageManifest

    expect(manifest.pages).toEqual([
      { pageIndex: 0, nativeGroupCount: 0 },
      { pageIndex: 1, nativeGroupCount: 4 },
    ])
    expect(manifest.stops).toEqual([
      { pageIndex: 0, completedGroups: 0 },
      { pageIndex: 1, completedGroups: 1 },
      { pageIndex: 1, completedGroups: 3 },
      { pageIndex: 1, completedGroups: 4 },
    ])
  })

  it('detects rehearsal timing conflicts, requires operator acceptance, and rejects deadline overruns', async () => {
    const dataDir = makeTempDataDir()
    // Slide 0 has 2 click groups:
    // Click 1 recorded at 500ms, duration 800ms (finishes at 1300ms).
    // Click 2 recorded at 900ms (< 1300ms -> conflict!), duration 400ms (effective 1300..1700ms).
    // Final slide dwell interval is 1000ms (total recorded 500 + 400 + 1000 = 1900ms >= 1700ms -> fits in slack!).
    const conflictDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Timed Conflict Slide',
          transitionXml: '<p:transition spd="fast" advTm="1900"><p:fade/></p:transition>',
          timingTagVal: '|500|400|1000',
          timingXml: buildMainSeqTimingXml([
            { auto: false, dur: 800 },
            { auto: false, dur: 400 },
          ]),
        },
      ],
    })

    writeSourcePptx(dataDir, 'conflict.pptx', conflictDeck)

    const unaccepted = await preparePptxPackage({
      dataDir,
      sourceFile: 'conflict.pptx',
      profile: { acceptTimingAdjustments: false },
    })
    expect(unaccepted.status).toBe('READY')
    expect(unaccepted.manifest?.capabilities.manual).toBe(true)
    expect(unaccepted.manifest?.capabilities.timed).toBe(false)
    expect(unaccepted.manifest?.timing).toBeNull()
    expect(unaccepted.manifest?.diagnostics).toContainEqual({
      code: 'TIMING_CONFLICT_REQUIRES_ACCEPTANCE',
      severity: 'warning',
      pageIndex: 0,
    })

    const accepted = await preparePptxPackage({
      dataDir,
      sourceFile: 'conflict.pptx',
      profile: { acceptTimingAdjustments: true },
    })
    expect(accepted.status).toBe('READY')
    expect(accepted.manifest?.capabilities.timed).toBe(true)
    expect(accepted.manifest?.timing).not.toBeNull()
    expect(accepted.manifest?.timing?.durationMs).toBe(1900)
    expect(accepted.manifest?.diagnostics).toContainEqual({
      code: 'TIMING_CONFLICT_ADJUSTED',
      severity: 'warning',
      pageIndex: 0,
    })

    const motions = accepted.manifest?.timing?.motions ?? []
    expect(motions).toHaveLength(3)
    expect(motions[1].originalStartMs).toBe(500)
    expect(motions[1].effectiveStartMs).toBe(500)
    expect(motions[2].originalStartMs).toBe(900)
    expect(motions[2].effectiveStartMs).toBe(1300)

    // Now test deadline overrun (total recorded 1200ms < 1700ms needed)
    const overrunDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Overrun Slide',
          transitionXml: '<p:transition spd="fast" advTm="1200"><p:fade/></p:transition>',
          timingTagVal: '|500|400|300',
          timingXml: buildMainSeqTimingXml([
            { auto: false, dur: 800 },
            { auto: false, dur: 400 },
          ]),
        },
      ],
    })
    writeSourcePptx(dataDir, 'overrun.pptx', overrunDeck)
    const overrunRes = await preparePptxPackage({
      dataDir,
      sourceFile: 'overrun.pptx',
      profile: { acceptTimingAdjustments: true },
    })
    expect(overrunRes.status).toBe('READY')
    expect(overrunRes.manifest?.capabilities.timed).toBe(false)
    expect(overrunRes.manifest?.timing).toBeNull()
    expect(overrunRes.manifest?.diagnostics).toContainEqual({
      code: 'TIMING_DEADLINE_EXCEEDED',
      severity: 'warning',
      pageIndex: 0,
    })
  })

  it('extracts background and object audio occurrences and enforces single background resolution', async () => {
    const dataDir = makeTempDataDir()
    const bgWav = createMinimalWavBuffer(3000)
    const fxWav = createMinimalWavBuffer(600)

    const singleBgDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Audio Slide 1',
          transitionXml: '<p:transition advTm="2000"/>',
          timingTagVal: '|2000',
          audios: [
            { rId: 'rIdAudBg', target: '../media/bg.wav', spid: '50' },
            { rId: 'rIdAudFx', target: '../media/fx.wav', spid: '51' },
          ],
          timingXml: buildMainSeqTimingXml(
            [],
            `<p:audio>
              <p:cMediaNode vol="75000" numSld="999">
                <p:cTn id="90" display="0"/>
                <p:tgtEl><p:spTgt spid="50"/></p:tgtEl>
              </p:cMediaNode>
            </p:audio>`,
          ),
        },
      ],
      mediaFiles: {
        'ppt/media/bg.wav': bgWav,
        'ppt/media/fx.wav': fxWav,
      },
    })

    writeSourcePptx(dataDir, 'audio-single-bg.pptx', singleBgDeck)
    const res = await preparePptxPackage({ dataDir, sourceFile: 'audio-single-bg.pptx' })
    expect(res.status).toBe('READY')
    expect(res.manifest?.capabilities.timed).toBe(true)
    const audio = res.manifest?.audio ?? []
    expect(audio).toHaveLength(2)

    const bgOcc = audio.find((a) => a.role === 'background')
    const objOcc = audio.find((a) => a.role === 'object')
    expect(bgOcc).toBeDefined()
    expect(bgOcc?.volume).toBe(0.75)
    expect(bgOcc?.timing).toEqual({ startMs: 0, endMs: 2000, resourceOffsetMs: 0 })
    expect(objOcc).toBeDefined()
    expect(objOcc?.timing).toEqual({ startMs: 0, endMs: 600, resourceOffsetMs: 0 })

    // Multiple background candidates:
    const dualBgDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Dual BG Slide',
          transitionXml: '<p:transition advTm="2000"/>',
          timingTagVal: '|2000',
          audios: [
            { rId: 'rIdAudBg1', target: '../media/bg.wav', spid: '60' },
            { rId: 'rIdAudBg2', target: '../media/fx.wav', spid: '61' },
          ],
          timingXml: buildMainSeqTimingXml(
            [],
            `<p:audio>
              <p:cMediaNode vol="80000" numSld="999">
                <p:cTn id="91" display="0"/>
                <p:tgtEl><p:spTgt spid="60"/></p:tgtEl>
              </p:cMediaNode>
            </p:audio>
            <p:audio>
              <p:cMediaNode vol="60000" numSld="999">
                <p:cTn id="92" display="0"/>
                <p:tgtEl><p:spTgt spid="61"/></p:tgtEl>
              </p:cMediaNode>
            </p:audio>`,
          ),
        },
      ],
      mediaFiles: {
        'ppt/media/bg.wav': bgWav,
        'ppt/media/fx.wav': fxWav,
      },
    })

    writeSourcePptx(dataDir, 'audio-dual-bg.pptx', dualBgDeck)
    const unresolved = await preparePptxPackage({ dataDir, sourceFile: 'audio-dual-bg.pptx' })
    expect(unresolved.status).toBe('READY')
    expect(unresolved.manifest?.capabilities.timed).toBe(false)
    expect(unresolved.manifest?.diagnostics).toContainEqual({
      code: 'AMBIGUOUS_BACKGROUND_AUDIO',
      severity: 'warning',
      pageIndex: 0,
    })

    const chosenId = unresolved.manifest?.audio[0].occurrenceId
    const resolved = await preparePptxPackage({
      dataDir,
      sourceFile: 'audio-dual-bg.pptx',
      profile: { backgroundOccurrenceId: chosenId },
    })
    expect(resolved.status).toBe('READY')
    expect(resolved.manifest?.capabilities.timed).toBe(true)
    expect(resolved.manifest?.audio.filter((a) => a.role === 'background')).toHaveLength(1)
  })

  it('supports real PowerPoint TIMING tags with clickCount values paired with advTm', async () => {
    const dataDir = makeTempDataDir()
    const buf = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Rehearsal Clicks',
          timingXml: buildMainSeqTimingXml([
            { auto: false, dur: 400 },
            { auto: false, dur: 400 },
          ]),
          transitionXml: '<p:transition advTm="4000"/>',
          timingTagVal: '|1.2|1.5',
        },
      ],
    })
    writeSourcePptx(dataDir, 'real-timing.pptx', buf)
    const res = await preparePptxPackage({ dataDir, sourceFile: 'real-timing.pptx' })
    expect(res.status).toBe('READY')
    expect(res.manifest?.capabilities.timed).toBe(true)
    expect(res.manifest?.timing?.durationMs).toBe(4000)
    expect(res.manifest?.timing?.stops.map((s) => s.positionMs)).toEqual([0, 1600, 3100])
  })

  it('preserves previously published packages when a subsequent conversion fails', async () => {
    const dataDir = makeTempDataDir()
    const validBuf = buildSyntheticPptxBuffer({
      slides: [{ title: 'Valid Package' }],
    })
    writeSourcePptx(dataDir, 'valid.pptx', validBuf)

    const good = await preparePptxPackage({ dataDir, sourceFile: 'valid.pptx' })
    expect(good.status).toBe('READY')
    const indexPath = path.join(dataDir, 'public', 'pptx', 'packages', 'index.json')
    const indexBefore = fs.readFileSync(indexPath, 'utf8')
    const manifestPath = path.join(dataDir, 'public', 'pptx', 'packages', good.packageId, 'manifest.json')
    const manifestBefore = fs.readFileSync(manifestPath, 'utf8')

    // Write a corrupt file and try to prepare it
    writeSourcePptx(dataDir, 'corrupt.pptx', Buffer.from('PK\x03\x04corrupt-archive-bytes'))
    const failed = await preparePptxPackage({ dataDir, sourceFile: 'corrupt.pptx' })
    expect(failed.status).toBe('ERROR')
    expect(failed.code).toBe('ZIP_CORRUPT')

    expect(fs.readFileSync(indexPath, 'utf8')).toBe(indexBefore)
    expect(fs.readFileSync(manifestPath, 'utf8')).toBe(manifestBefore)
    expect(fs.readdirSync(path.join(dataDir, 'private', 'pptx-processing', 'staging'))).toHaveLength(0)
  })

  it('distinguishes MODULE_UNAVAILABLE from ERROR when engine is absent', async () => {
    const dataDir = makeTempDataDir()
    const validBuf = buildSyntheticPptxBuffer({ slides: [{ title: 'Test' }] })
    writeSourcePptx(dataDir, 'deck.pptx', validBuf)

    const emptyModuleRoot = path.join(dataDir, 'empty-module-root')
    fs.mkdirSync(emptyModuleRoot, { recursive: true })

    const avail = await checkPptxModuleAvailability({ moduleRoot: emptyModuleRoot })
    expect(avail.available).toBe(false)
    expect(avail.status).toBe('MODULE_UNAVAILABLE')

    const res = await preparePptxPackage({
      dataDir,
      sourceFile: 'deck.pptx',
      moduleRoot: emptyModuleRoot,
    })
    expect(res.status).toBe('MODULE_UNAVAILABLE')
    expect(res.manifest).toBeNull()
  })

  it('enforces explicit budgets and rejects traversal, symlinks, encrypted/corrupt ZIPs, macros, OLE, and remote downloads', async () => {
    const dataDir = makeTempDataDir()
    const validBuf = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Slide 1',
          timingXml: buildMainSeqTimingXml([
            { auto: false, dur: 200 },
            { auto: false, dur: 200 },
          ]),
          images: [{ rId: 'rId1', target: '../media/img1.png' }],
        },
        { title: 'Slide 2' },
      ],
      mediaFiles: { 'ppt/media/img1.png': createMinimalPngBuffer() },
    })
    writeSourcePptx(dataDir, 'budget.pptx', validBuf)

    // 1. Path traversal outside private/pptx/
    const traversal = await preparePptxPackage({ dataDir, sourceFile: '../outside.pptx' })
    expect(traversal.status).toBe('ERROR')
    expect(traversal.code).toBe('SOURCE_PATH_TRAVERSAL')

    // 2. maxInputBytes budget
    const inputBudget = await preparePptxPackage({
      dataDir,
      sourceFile: 'budget.pptx',
      profile: { budgets: { maxInputBytes: 100 } },
    })
    expect(inputBudget.status).toBe('ERROR')
    expect(inputBudget.code).toBe('BUDGET_INPUT_BYTES_EXCEEDED')

    // 3. maxZipParts budget
    const partsBudget = await preparePptxPackage({
      dataDir,
      sourceFile: 'budget.pptx',
      profile: { budgets: { maxZipParts: 3 } },
    })
    expect(partsBudget.status).toBe('ERROR')
    expect(partsBudget.code).toBe('BUDGET_ZIP_PARTS_EXCEEDED')

    // 4. maxZipExpandedBytes budget
    const expandedBudget = await preparePptxPackage({
      dataDir,
      sourceFile: 'budget.pptx',
      profile: { budgets: { maxZipExpandedBytes: 500 } },
    })
    expect(expandedBudget.status).toBe('ERROR')
    expect(expandedBudget.code).toBe('BUDGET_ZIP_EXPANDED_EXCEEDED')

    // 5. maxCompressionRatio budget (ZIP bomb defense)
    const bombBuf = buildSyntheticPptxBuffer({
      slides: [{ title: 'Bomb' }],
      extraEntries: [{ name: 'ppt/media/zeros.png', data: Buffer.alloc(100_000, 0) }],
    })
    writeSourcePptx(dataDir, 'bomb.pptx', bombBuf)
    const ratioBudget = await preparePptxPackage({
      dataDir,
      sourceFile: 'bomb.pptx',
      profile: { budgets: { maxCompressionRatio: 15 } },
    })
    expect(ratioBudget.status).toBe('ERROR')
    expect(ratioBudget.code).toBe('BUDGET_COMPRESSION_RATIO_EXCEEDED')

    // 6. maxPages, maxGroupsPerPage, maxResources, maxOutputBytes, maxRssBytes
    expect(
      (
        await preparePptxPackage({
          dataDir,
          sourceFile: 'budget.pptx',
          profile: { budgets: { maxPages: 1 } },
        })
      ).code,
    ).toBe('BUDGET_PAGES_EXCEEDED')

    expect(
      (
        await preparePptxPackage({
          dataDir,
          sourceFile: 'budget.pptx',
          profile: { budgets: { maxGroupsPerPage: 1 } },
        })
      ).code,
    ).toBe('BUDGET_GROUPS_PER_PAGE_EXCEEDED')

    expect(
      (
        await preparePptxPackage({
          dataDir,
          sourceFile: 'budget.pptx',
          profile: { budgets: { maxResourceBytes: 10 } },
        })
      ).code,
    ).toBe('BUDGET_RESOURCE_BYTES_EXCEEDED')

    expect(
      (
        await preparePptxPackage({
          dataDir,
          sourceFile: 'budget.pptx',
          profile: { budgets: { maxOutputBytes: 500 } },
        })
      ).code,
    ).toBe('BUDGET_OUTPUT_BYTES_EXCEEDED')

    expect(
      (
        await preparePptxPackage({
          dataDir,
          sourceFile: 'budget.pptx',
          profile: { budgets: { maxRssBytes: 1024 } },
        })
      ).code,
    ).toBe('BUDGET_MEMORY_EXCEEDED')

    // 7. Encrypted ZIP entry & OLE2 encrypted container
    const encryptedZip = buildZipBuffer([
      { name: '[Content_Types].xml', data: '<Types/>', flags: 0x01 },
    ])
    writeSourcePptx(dataDir, 'encrypted.pptx', encryptedZip)
    expect((await preparePptxPackage({ dataDir, sourceFile: 'encrypted.pptx' })).code).toBe('ZIP_ENCRYPTED')

    const oleContainer = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0])
    writeSourcePptx(dataDir, 'ole-encrypted.pptx', oleContainer)
    expect((await preparePptxPackage({ dataDir, sourceFile: 'ole-encrypted.pptx' })).code).toBe('ZIP_ENCRYPTED')

    // 8. ZIP entry path traversal & ZIP symlink
    const zipTraversal = buildZipBuffer([
      { name: '../evil.xml', data: '<evil/>' },
    ])
    writeSourcePptx(dataDir, 'zip-traversal.pptx', zipTraversal)
    expect((await preparePptxPackage({ dataDir, sourceFile: 'zip-traversal.pptx' })).code).toBe(
      'ZIP_PATH_TRAVERSAL',
    )

    const zipSymlink = buildZipBuffer([
      { name: 'ppt/symlink.xml', data: 'target', externalAttrs: (0o120777 << 16) >>> 0 },
    ])
    writeSourcePptx(dataDir, 'zip-symlink.pptx', zipSymlink)
    expect((await preparePptxPackage({ dataDir, sourceFile: 'zip-symlink.pptx' })).code).toBe(
      'ZIP_SYMLINK_FORBIDDEN',
    )

    // 9. VBA Macros & OLE / ActiveX
    const macroDeck = buildSyntheticPptxBuffer({
      slides: [{ title: 'Macro' }],
      extraEntries: [{ name: 'ppt/vbaProject.bin', data: Buffer.from('VBA') }],
    })
    writeSourcePptx(dataDir, 'macro.pptx', macroDeck)
    expect((await preparePptxPackage({ dataDir, sourceFile: 'macro.pptx' })).code).toBe(
      'FORBIDDEN_MACRO_CONTENT',
    )

    const oleDeck = buildSyntheticPptxBuffer({
      slides: [{ title: 'OLE', extraShapesXml: '<p:oleObj spid="_x0000_s1025" name="Obj"/>' }],
    })
    writeSourcePptx(dataDir, 'ole.pptx', oleDeck)
    expect((await preparePptxPackage({ dataDir, sourceFile: 'ole.pptx' })).code).toBe(
      'FORBIDDEN_EXECUTABLE_OR_OLE',
    )

    // 10. External resource download in relationships
    const remoteImgDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Remote Image',
          images: [{ rId: 'rIdRemote', target: 'https://evil.example.com/beacon.png', external: true }],
        },
      ],
    })
    writeSourcePptx(dataDir, 'remote.pptx', remoteImgDeck)
    expect((await preparePptxPackage({ dataDir, sourceFile: 'remote.pptx' })).code).toBe(
      'EXTERNAL_RESOURCE_FORBIDDEN',
    )

    // 11. maxTotalGroups & maxResources budgets
    expect(
      (
        await preparePptxPackage({
          dataDir,
          sourceFile: 'budget.pptx',
          profile: { budgets: { maxTotalGroups: 1 } },
        })
      ).code,
    ).toBe('BUDGET_TOTAL_GROUPS_EXCEEDED')

    const twoImgDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Two Images',
          images: [
            { rId: 'rId1', target: '../media/img1.png' },
            { rId: 'rId2', target: '../media/img2.png' },
          ],
        },
      ],
      mediaFiles: {
        'ppt/media/img1.png': createMinimalPngBuffer(10, 20, 30),
        'ppt/media/img2.png': createMinimalPngBuffer(40, 50, 60),
      },
    })
    writeSourcePptx(dataDir, 'two-img.pptx', twoImgDeck)
    expect(
      (
        await preparePptxPackage({
          dataDir,
          sourceFile: 'two-img.pptx',
          profile: { budgets: { maxResources: 1 } },
        })
      ).code,
    ).toBe('BUDGET_RESOURCES_EXCEEDED')

    // 12. Infinite auto chain duration rejection & partial recording fallback
    const infiniteAutoDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Infinite Auto',
          timingXml: buildMainSeqTimingXml([{ auto: true, dur: 'indefinite' }]),
        },
      ],
    })
    writeSourcePptx(dataDir, 'infinite-auto.pptx', infiniteAutoDeck)
    expect((await preparePptxPackage({ dataDir, sourceFile: 'infinite-auto.pptx' })).code).toBe(
      'INFINITE_AUTO_CHAIN_DURATION',
    )

    const partialTimedDeck = buildSyntheticPptxBuffer({
      slides: [
        { title: 'Timed Slide', transitionXml: '<p:transition advTm="1000"/>' },
        { title: 'Untimed Slide' },
      ],
    })
    writeSourcePptx(dataDir, 'partial-timed.pptx', partialTimedDeck)
    const partialRes = await preparePptxPackage({ dataDir, sourceFile: 'partial-timed.pptx' })
    expect(partialRes.status).toBe('READY')
    expect(partialRes.manifest?.capabilities.manual).toBe(true)
    expect(partialRes.manifest?.capabilities.timed).toBe(false)
    expect(partialRes.manifest?.diagnostics).toContainEqual({
      code: 'TIMED_PARTIAL_RECORDING',
      severity: 'warning',
      pageIndex: 1,
    })

    // 13. Unsafe SVG rejection
    expect(() =>
      validateSafeSvgContent(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')),
    ).toThrow(/forbidden/i)
    expect(() =>
      validateSafeSvgContent(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.com/x.png"/></svg>'),
      ),
    ).toThrow(/forbidden/i)
  }, 20000)

  it('remediates F01/F03/R3: blocks font CSS/script breakout, uses sha256 CSP, enforces strict SVG AST allowlist, and parses entities/alternate namespaces in OOXML', async () => {
    const dataDir = makeTempDataDir()

    // F01: Malicious embedded font typeface attempting </style><script> breakout
    const fontBreakoutDeck = buildSyntheticPptxBuffer({
      slides: [{ title: 'Font Breakout' }],
      presentationExtraXml: `
        <p:embeddedFontLst>
          <p:embeddedFont>
            <p:font typeface="EvilFont&quot;};&lt;/style&gt;&lt;script&gt;window.__pwn=1&lt;/script&gt;"/>
          </p:embeddedFont>
        </p:embeddedFontLst>`,
    })
    writeSourcePptx(dataDir, 'font-breakout.pptx', fontBreakoutDeck)
    const fontRes = await preparePptxPackage({ dataDir, sourceFile: 'font-breakout.pptx' })
    expect(fontRes.status).toBe('ERROR')
    expect(fontRes.code).toBe('FORBIDDEN_FONT_NAME')

    // F01: Valid HTML must use sha256 script-src CSP and verifySanitizedHtml rejects extra script/style tags
    const cleanDeck = buildSyntheticPptxBuffer({ slides: [{ title: 'Clean CSP' }] })
    writeSourcePptx(dataDir, 'clean-csp.pptx', cleanDeck)
    const cleanRes = await preparePptxPackage({ dataDir, sourceFile: 'clean-csp.pptx' })
    expect(cleanRes.status).toBe('READY')
    const htmlPath = path.join(dataDir, 'public', 'pptx', 'packages', cleanRes.packageId!, 'index.html')
    const html = fs.readFileSync(htmlPath, 'utf8')
    const cspScriptMatch = /script-src 'sha256-([A-Za-z0-9+/=]+)'/.exec(html)
    const literalScriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html)
    expect(cspScriptMatch).not.toBeNull()
    expect(literalScriptMatch).not.toBeNull()
    expect(cspScriptMatch![1]).toBe(
      createHash('sha256').update(literalScriptMatch![1], 'utf8').digest('base64'),
    )
    expect(html).not.toContain("script-src 'unsafe-inline'")
    expect(() =>
      verifySanitizedHtml(html.replace('</body>', '<script>alert(1)</script></body>')),
    ).toThrow()

    // F03: Namespaced <s:script>, numeric entity external href, CSS escape in SVG, and <style>
    expect(() =>
      validateSafeSvgContent(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>'),
      ),
    ).toThrow(/forbidden/i)
    expect(() =>
      validateSafeSvgContent(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="&#x68;ttps://evil.example/a.png"/></svg>'),
      ),
    ).toThrow(/forbidden/i)
    expect(() =>
      validateSafeSvgContent(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(\\68ttps://evil.example/a)"/></svg>'),
      ),
    ).toThrow(/forbidden/i)
    expect(() =>
      validateSafeSvgContent(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><style>@import url(https://evil.example/x.css);</style></svg>'),
      ),
    ).toThrow(/forbidden/i)
    expect(() =>
      validateSafeSvgContent(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:url(https://evil.example/a.svg#x)}</style></svg>'),
      ),
    ).toThrow(/forbidden/i)
    expect(() =>
      validateSafeSvgContent(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><style><![CDATA[.cls-1{fill:#123456;stroke:none;}]]></style><rect class="cls-1" width="10" height="10"/></svg>'),
      ),
    ).not.toThrow()
    // Safe raster data URI inside SVG (as emitted by EMF converter) must still be accepted
    expect(() =>
      validateSafeSvgContent(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,iVBORw0KGgo="/></svg>'),
      ),
    ).not.toThrow()

    // R3: Alternate OOXML namespace prefix on oleObj and entity-encoded external Relationship Target
    const altNsOleDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Alt NS OLE',
          extraShapesXml:
            '<p2:oleObj xmlns:p2="http://schemas.openxmlformats.org/presentationml/2006/main" spid="_x0000_s1" name="Evil"/>',
        },
      ],
    })
    writeSourcePptx(dataDir, 'alt-ns-ole.pptx', altNsOleDeck)
    expect((await preparePptxPackage({ dataDir, sourceFile: 'alt-ns-ole.pptx' })).code).toBe(
      'FORBIDDEN_EXECUTABLE_OR_OLE',
    )

    const entityRelDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Entity Rel',
          images: [{ rId: 'rIdEnt', target: '&#x68;ttps://evil.example/track.png' }],
        },
      ],
    })
    writeSourcePptx(dataDir, 'entity-rel.pptx', entityRelDeck)
    expect((await preparePptxPackage({ dataDir, sourceFile: 'entity-rel.pptx' })).code).toBe(
      'EXTERNAL_RESOURCE_FORBIDDEN',
    )
  })

  it('remediates F02: rejects dual-EOCD ZIP archives and trailing comment smuggling', async () => {
    const dataDir = makeTempDataDir()
    const cleanDeck = buildSyntheticPptxBuffer({ slides: [{ title: 'Clean Base' }] })
    const maliciousInnerDeck = buildSyntheticPptxBuffer({
      slides: [{ title: 'Malicious Inner' }],
      extraEntries: [{ name: 'ppt/vbaProject.bin', data: Buffer.from('VBA-PAYLOAD') }],
    })

    // Append malicious ZIP tail inside outer ZIP comment (same parser differential attack as F02)
    const commentPayload = Buffer.from(maliciousInnerDeck)
    expect(commentPayload.length).toBeLessThan(65535)
    const eocdPos = cleanDeck.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    const poisoned = Buffer.concat([cleanDeck.subarray(0, eocdPos + 20), Buffer.alloc(2), commentPayload])
    poisoned.writeUInt16LE(commentPayload.length, eocdPos + 20)

    writeSourcePptx(dataDir, 'dual-eocd.pptx', poisoned)
    const res = await preparePptxPackage({ dataDir, sourceFile: 'dual-eocd.pptx' })
    expect(res.status).toBe('ERROR')
    expect(res.code).toBe('ZIP_CORRUPT')
  })

  it('remediates F04/F10/R2: rejects symlinks on reportsRoot and rolls back cleanly on pre-commit failure without mutating indices', async () => {
    const dataDir = makeTempDataDir()

    // Publish an initial good package
    const firstDeck = buildSyntheticPptxBuffer({ slides: [{ title: 'First Good' }] })
    writeSourcePptx(dataDir, 'first.pptx', firstDeck)
    const firstRes = await preparePptxPackage({ dataDir, sourceFile: 'first.pptx' })
    expect(firstRes.status).toBe('READY')

    const pubIndexPath = path.join(dataDir, 'public', 'pptx', 'packages', 'index.json')
    const procIndexPath = path.join(dataDir, 'private', 'pptx-processing', 'index.json')
    const pubBefore = fs.readFileSync(pubIndexPath, 'utf8')
    const procBefore = fs.readFileSync(procIndexPath, 'utf8')

    // Compute cacheKey for a second deck and plant a directory at reports/<cacheKey>.json
    // so writing the report throws EISDIR/EPERM before final commit point.
    const secondDeck = buildSyntheticPptxBuffer({ slides: [{ title: 'Second Faulty' }] })
    writeSourcePptx(dataDir, 'second.pptx', secondDeck)
    const secondCacheKey = computePreparationCacheKey({
      sourceSha256: sha256Hex(secondDeck),
      preparation: {
        engineRevision: PPTX_ENGINE_REVISION,
        preparerVersion: PPTX_PREPARER_VERSION,
        profileSha256: computeProfileSha256({}),
      },
    })
    const blockingReportDir = path.join(dataDir, 'private', 'pptx-processing', 'reports', `${secondCacheKey}.json`)
    fs.mkdirSync(blockingReportDir, { recursive: true })

    const secondRes = await preparePptxPackage({ dataDir, sourceFile: 'second.pptx' })
    expect(secondRes.status).toBe('ERROR')
    expect(fs.readFileSync(pubIndexPath, 'utf8')).toBe(pubBefore)
    expect(fs.readFileSync(procIndexPath, 'utf8')).toBe(procBefore)
    expect(fs.readdirSync(path.join(dataDir, 'public', 'pptx', 'packages')).filter((f) => f !== 'index.json')).toEqual([
      firstRes.packageId,
    ])
    fs.rmSync(blockingReportDir, { recursive: true, force: true })

    // F10: Symlink at reportsRoot must be rejected before publication
    const symDataDir = makeTempDataDir()
    const symProcessing = path.join(symDataDir, 'private', 'pptx-processing')
    const outsideDir = makeTempDataDir()
    fs.mkdirSync(symProcessing, { recursive: true })
    const reportsSym = path.join(symProcessing, 'reports')
    let symlinkCreated
    try {
      fs.symlinkSync(outsideDir, reportsSym, 'junction')
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }
    if (symlinkCreated) {
      writeSourcePptx(symDataDir, 'sym.pptx', firstDeck)
      const symRes = await preparePptxPackage({ dataDir: symDataDir, sourceFile: 'sym.pptx' })
      expect(symRes.status).toBe('ERROR')
      expect(symRes.code).toBe('STAGING_SYMLINK_FORBIDDEN')
    }
  })

  it('remediates F05: terminates synchronous processing in worker thread when timeoutMs budget is exceeded', async () => {
    const dataDir = makeTempDataDir()
    const heavySlides = Array.from({ length: 40 }, (_, i) => ({
      title: `Slide ${i + 1}`,
      timingXml: buildMainSeqTimingXml([
        { auto: false, dur: 300 },
        { auto: true, dur: 200 },
      ]),
    }))
    const heavyDeck = buildSyntheticPptxBuffer({ slides: heavySlides })
    writeSourcePptx(dataDir, 'heavy.pptx', heavyDeck)

    const res = await preparePptxPackage({
      dataDir,
      sourceFile: 'heavy.pptx',
      profile: { budgets: { timeoutMs: 25 } },
    })
    expect(res.status).toBe('ERROR')
    expect(res.code).toBe('BUDGET_TIMEOUT_EXCEEDED')
    expect(fs.existsSync(path.join(dataDir, 'public', 'pptx', 'packages', 'index.json'))).toBe(false)
  })

  it('remediates F06: computes true motion durations including text iteration by letter via runtime stepEnd', async () => {
    const dataDir = makeTempDataDir()
    // Word "ABCDEF" (6 letters): dur=500ms + 5 * 100ms = 1000ms true runtime end.
    // Recorded click gap of 700ms conflicts (1000ms > 700ms).
    const iterateTimingXml = `
<p:timing>
  <p:tnLst>
    <p:par>
      <p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot">
        <p:childTnLst>
          <p:seq concurrent="1" nextAc="seek">
            <p:cTn id="2" dur="indefinite" nodeType="mainSeq">
              <p:childTnLst>
                <p:par>
                  <p:cTn id="10" fill="hold">
                    <p:stCondLst><p:cond delay="indefinite"/></p:stCondLst>
                    <p:childTnLst>
                      <p:par>
                        <p:cTn id="11" fill="hold" presetClass="entr" presetID="10" nodeType="clickEffect">
                          <p:iterate type="lt"><p:tmAbs val="100"/></p:iterate>
                          <p:childTnLst>
                            <p:animEffect transition="in" filter="fade">
                              <p:cBhvr>
                                <p:cTn id="12" dur="500" fill="hold"/>
                                <p:tgtEl><p:spTgt spid="2"/></p:tgtEl>
                              </p:cBhvr>
                            </p:animEffect>
                          </p:childTnLst>
                        </p:cTn>
                      </p:par>
                    </p:childTnLst>
                  </p:cTn>
                </p:par>
                <p:par>
                  <p:cTn id="20" fill="hold">
                    <p:stCondLst><p:cond delay="indefinite"/></p:stCondLst>
                    <p:childTnLst>
                      <p:animEffect transition="in" filter="fade">
                        <p:cBhvr>
                          <p:cTn id="21" dur="400" fill="hold" presetClass="entr" presetID="10" nodeType="clickEffect"/>
                          <p:tgtEl><p:spTgt spid="2"/></p:tgtEl>
                        </p:cBhvr>
                      </p:animEffect>
                    </p:childTnLst>
                  </p:cTn>
                </p:par>
              </p:childTnLst>
            </p:cTn>
          </p:seq>
        </p:childTnLst>
      </p:cTn>
    </p:par>
  </p:tnLst>
</p:timing>`

    const iterDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'ABCDEF',
          transitionXml: '<p:transition advTm="2500"/>',
          timingTagVal: '700|700|1100',
          timingXml: iterateTimingXml,
        },
      ],
    })
    writeSourcePptx(dataDir, 'iterate-conflict.pptx', iterDeck)

    const unaccepted = await preparePptxPackage({ dataDir, sourceFile: 'iterate-conflict.pptx' })
    expect(unaccepted.status).toBe('READY')
    expect(unaccepted.manifest?.capabilities.timed).toBe(false)
    expect(unaccepted.manifest?.diagnostics).toContainEqual({
      code: 'TIMING_CONFLICT_REQUIRES_ACCEPTANCE',
      severity: 'warning',
      pageIndex: 0,
    })

    const accepted = await preparePptxPackage({
      dataDir,
      sourceFile: 'iterate-conflict.pptx',
      profile: { acceptTimingAdjustments: true },
    })
    expect(accepted.status).toBe('READY')
    expect(accepted.manifest?.capabilities.timed).toBe(true)
    const motions = accepted.manifest?.timing?.motions ?? []
    expect(motions[1]?.durationMs).toBe(1000)
    expect(motions[2]?.originalStartMs).toBe(1400)
    expect(motions[2]?.effectiveStartMs).toBe(1700)
  })

  it('remediates F07/F08: clamps audio stop commands, strips excluded audio from HTML, and deduplicates by shape spid rather than partName', async () => {
    const dataDir = makeTempDataDir()
    const longWav = createMinimalWavBuffer(5000)

    const stopCmdTimingXml = `
<p:timing>
  <p:tnLst>
    <p:par>
      <p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot">
        <p:childTnLst>
          <p:seq concurrent="1" nextAc="seek">
            <p:cTn id="2" dur="indefinite" nodeType="mainSeq">
              <p:childTnLst>
                <p:par>
                  <p:cTn id="10" fill="hold">
                    <p:stCondLst><p:cond delay="indefinite"/></p:stCondLst>
                    <p:childTnLst>
                      <p:cmd type="call" cmd="play">
                        <p:cBhvr>
                          <p:cTn id="11" dur="500" fill="hold" presetClass="mediacall" nodeType="clickEffect"/>
                          <p:tgtEl><p:spTgt spid="51"/></p:tgtEl>
                        </p:cBhvr>
                      </p:cmd>
                    </p:childTnLst>
                  </p:cTn>
                </p:par>
                <p:par>
                  <p:cTn id="20" fill="hold">
                    <p:stCondLst><p:cond delay="indefinite"/></p:stCondLst>
                    <p:childTnLst>
                      <p:cmd type="call" cmd="stop">
                        <p:cBhvr>
                          <p:cTn id="21" dur="200" fill="hold" presetClass="mediacall" nodeType="clickEffect"/>
                          <p:tgtEl><p:spTgt spid="51"/></p:tgtEl>
                        </p:cBhvr>
                      </p:cmd>
                    </p:childTnLst>
                  </p:cTn>
                </p:par>
              </p:childTnLst>
            </p:cTn>
          </p:seq>
        </p:childTnLst>
      </p:cTn>
    </p:par>
  </p:tnLst>
</p:timing>`

    // Both background (spid 50) and foreground stopped object (spid 51) share the exact same audio part!
    const sharedAudioDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Shared Audio Stop & Exclude',
          transitionXml: '<p:transition advTm="3000"/>',
          timingTagVal: '500|500|2000',
          audios: [
            { rId: 'rIdAudBg', target: '../media/shared.wav', spid: '50' },
            { rId: 'rIdAudFx', target: '../media/shared.wav', spid: '51' },
          ],
          timingXml: `
<p:timing>
  <p:tnLst>
    <p:par>
      <p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot">
        <p:childTnLst>
          ${stopCmdTimingXml.match(/<p:seq[\s\S]*?<\/p:seq>/)![0]}
          <p:audio>
            <p:cMediaNode vol="80000" numSld="999">
              <p:cTn id="90" display="0"/>
              <p:tgtEl><p:spTgt spid="50"/></p:tgtEl>
            </p:cMediaNode>
          </p:audio>
        </p:childTnLst>
      </p:cTn>
    </p:par>
  </p:tnLst>
</p:timing>`,
        },
      ],
      mediaFiles: { 'ppt/media/shared.wav': longWav },
    })

    writeSourcePptx(dataDir, 'shared-stop.pptx', sharedAudioDeck)
    const res = await preparePptxPackage({ dataDir, sourceFile: 'shared-stop.pptx' })
    expect(res.status).toBe('READY')
    expect(res.manifest?.capabilities.timed).toBe(true)
    expect(res.manifest?.diagnostics.some((d) => d.code === 'AMBIGUOUS_BACKGROUND_AUDIO')).toBe(false)

    const bgOcc = res.manifest?.audio.find((a) => a.nativeCueId === 'audio-sp50')
    const fxOcc = res.manifest?.audio.find((a) => a.nativeCueId === 'cmd-g0-sp51')
    expect(bgOcc?.role).toBe('background')
    expect(fxOcc?.role).toBe('object')
    expect(fxOcc?.timing).toEqual({ startMs: 500, endMs: 1000, resourceOffsetMs: 0 })

    // Exclude spid 51 occurrence -> removed from manifest AND stripped from rendered HTML
    const excludedRes = await preparePptxPackage({
      dataDir,
      sourceFile: 'shared-stop.pptx',
      profile: { excludedAudioOccurrenceIds: [fxOcc!.occurrenceId] },
    })
    expect(excludedRes.status).toBe('READY')
    expect(excludedRes.manifest?.audio).toHaveLength(1)
    expect(excludedRes.manifest?.audio[0]?.occurrenceId).toBe(bgOcc?.occurrenceId)
    const exclHtml = fs.readFileSync(
      path.join(dataDir, 'public', 'pptx', 'packages', excludedRes.packageId!, 'index.html'),
      'utf8',
    )
    expect(exclHtml).not.toContain('data-spid="51" data-media="audio"')
  })

  it('remediates F09/F11/F12/F13/F14: enforces type safety, missing-content errors, hidden slide exclusion, advTm conflicts, and corrupt engine errors', async () => {
    const dataDir = makeTempDataDir()

    // F09: array coercion and malformed fields must never pass or throw TypeError
    expect(() =>
      normalizePreparationProfile({ backgroundOccurrenceId: ['occ-1'] as unknown as string }),
    ).toThrow()

    const baseDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Visible Timed',
          transitionXml: '<p:transition advTm="2000"/>',
          timingTagVal: '500|1500',
          timingXml: buildMainSeqTimingXml([{ auto: false, dur: 400 }]),
        },
        {
          title: 'Hidden Slide',
          hidden: true,
        },
      ],
    })
    writeSourcePptx(dataDir, 'hidden-slide.pptx', baseDeck)

    // F12: hidden slide kept in manifest.pages, omitted from manifest.stops and manifest.timing
    const hiddenRes = await preparePptxPackage({ dataDir, sourceFile: 'hidden-slide.pptx' })
    expect(hiddenRes.status).toBe('READY')
    expect(hiddenRes.manifest?.pages).toHaveLength(2)
    expect(hiddenRes.manifest?.stops.every((s) => s.pageIndex === 0)).toBe(true)
    expect(hiddenRes.manifest?.capabilities.timed).toBe(true)
    expect(hiddenRes.manifest?.diagnostics).toContainEqual({
      code: 'HIDDEN_SLIDE_SKIPPED',
      severity: 'warning',
      pageIndex: 1,
    })

    // F09: omit group motion from valid manifest -> rejected semantically
    const brokenManifest = structuredClone(hiddenRes.manifest!) as unknown as Record<string, unknown>
    ;(brokenManifest.timing as { motions: unknown[] }).motions.pop()
    brokenManifest.packageId = computeManifestPackageId(brokenManifest)
    expect(validatePptxManifest(brokenManifest).ok).toBe(false)

    // Non-array stops / non-string mediaType must fail validation cleanly without throwing TypeError
    const malformedManifest = structuredClone(hiddenRes.manifest!) as unknown as Record<string, unknown>
    malformedManifest.stops = 42
    malformedManifest.resources = [
      {
        sha256: ['a'.repeat(64)],
        url: '/pptx/assets/' + 'a'.repeat(64) + '.png',
        mediaType: 123,
        byteLength: 10,
        sourceSha256: 'a'.repeat(64),
        transform: 'identity',
      },
    ]
    malformedManifest.audio = [
      {
        occurrenceId: 'occ-1',
        resourceSha256: 'a'.repeat(64),
        role: 'object',
        pageIndex: 0,
        nativeCueId: 'cue-1',
        volume: 1,
        timing: null,
      },
    ]
    expect(() => validatePptxManifest(malformedManifest)).not.toThrow()
    expect(validatePptxManifest(malformedManifest).ok).toBe(false)

    // F11: missing referenced image part must fail with ENGINE_CONTENT_MISSING
    const missingImgDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Missing Image',
          images: [{ rId: 'rIdMissing', target: '../media/does-not-exist.png' }],
        },
      ],
    })
    writeSourcePptx(dataDir, 'missing-img.pptx', missingImgDeck)
    const missingRes = await preparePptxPackage({ dataDir, sourceFile: 'missing-img.pptx' })
    expect(missingRes.status).toBe('ERROR')
    expect(missingRes.code).toBe('ENGINE_CONTENT_MISSING')

    // F13: TIMING tag exceeding advTm must fail timed mode with TIMING_DEADLINE_EXCEEDED
    const advConflictDeck = buildSyntheticPptxBuffer({
      slides: [
        {
          title: 'Adv Conflict',
          transitionXml: '<p:transition advTm="1000"/>',
          timingTagVal: '|2000',
        },
      ],
    })
    writeSourcePptx(dataDir, 'adv-conflict.pptx', advConflictDeck)
    const advRes = await preparePptxPackage({
      dataDir,
      sourceFile: 'adv-conflict.pptx',
      profile: { acceptTimingAdjustments: true },
    })
    expect(advRes.status).toBe('READY')
    expect(advRes.manifest?.capabilities.timed).toBe(false)
    expect(advRes.manifest?.diagnostics).toContainEqual({
      code: 'TIMING_DEADLINE_EXCEEDED',
      severity: 'warning',
      pageIndex: 0,
    })

    // F14: corrupt / incomplete installed pptx2html directory returns ERROR, not MODULE_UNAVAILABLE
    const brokenModuleRoot = path.join(dataDir, 'broken-module-root')
    fs.mkdirSync(path.join(brokenModuleRoot, 'node_modules', 'pptx2html'), { recursive: true })
    const brokenAvail = await checkPptxModuleAvailability({ moduleRoot: brokenModuleRoot })
    expect(brokenAvail.available).toBe(false)
    expect(brokenAvail.status).toBe('ERROR')

    const brokenRes = await preparePptxPackage({
      dataDir,
      sourceFile: 'hidden-slide.pptx',
      moduleRoot: brokenModuleRoot,
    })
    expect(brokenRes.status).toBe('ERROR')
    expect(brokenRes.code).toBe('ENGINE_INSTALLATION_INVALID')
  })

  it.each(['1.0.0', '1.0.1', '1.0.2'])('rejects correctly hashed legacy package %s without modifying its bytes', async (version) => {
    const dataDir = makeTempDataDir()
    const source = buildSyntheticPptxBuffer({ slides: [{ title: 'Versioned source' }] })
    const sourceFile = writeSourcePptx(dataDir, 'versioned.pptx', source)
    const current = await preparePptxPackage({ dataDir, sourceFile })
    expect(current.status).toBe('READY')
    const legacy = structuredClone(current.manifest!) as PptxPackageManifest
    legacy.preparation.preparerVersion = version
    const legacyHtml = Buffer.from('<!doctype html><script>globalThis.LEGACY_AUDIT_MARKER=1</script>')
    legacy.files = [{ path: 'index.html', sha256: sha256Hex(legacyHtml), byteLength: legacyHtml.length }]
    legacy.packageId = computeManifestPackageId(legacy)
    expect(validatePptxManifest(legacy).ok).toBe(true)
    const packagesRoot = path.join(dataDir, 'public', 'pptx', 'packages')
    const legacyDir = path.join(packagesRoot, legacy.packageId)
    fs.mkdirSync(legacyDir)
    fs.writeFileSync(path.join(legacyDir, 'index.html'), legacyHtml)
    fs.writeFileSync(path.join(legacyDir, 'manifest.json'), canonicalizeJson(legacy))
    const publicIndexPath = path.join(packagesRoot, 'index.json')
    const publicIndex = JSON.parse(fs.readFileSync(publicIndexPath, 'utf8'))
    publicIndex.packages[legacy.packageId] = { packageId: legacy.packageId }
    fs.writeFileSync(publicIndexPath, canonicalizeJson(publicIndex))
    const cachePath = path.join(dataDir, 'private', 'pptx-processing', 'index.json')
    const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
    cache.entries[current.cacheKey!].packageId = legacy.packageId
    fs.writeFileSync(cachePath, canonicalizeJson(cache))
    expect(() => verifyPublishedPptxPackage({ dataDir, packageId: legacy.packageId })).toThrow(/preparer version/)
    const registry = createPptxPackageRegistry({ dataDir, moduleDir: path.resolve('modules/pptx') })
    expect((await registry.verifyPackage(legacy.packageId)).ok).toBe(false)
    expect((await registry.listPackages()).packages.map((pkg) => pkg.packageId)).not.toContain(legacy.packageId)
    for (const file of ['index.html', 'manifest.json']) {
      expect((await registry.resolveStaticRequest(`/pptx/packages/${legacy.packageId}/${file}`)).status).toBe(422)
    }
    const regenerated = await preparePptxPackage({ dataDir, sourceFile })
    expect(regenerated.status).toBe('READY')
    expect(regenerated.reusedCache).toBe(false)
    expect(regenerated.manifest?.preparation.preparerVersion).toBe(PPTX_PREPARER_VERSION)
    expect(fs.readFileSync(path.join(legacyDir, 'index.html'))).toEqual(legacyHtml)
    expect(fs.readFileSync(sourceFile)).toEqual(source)
  })

  it('publishes in the parent, rolls back a final-index failure, and permits the next preparation', async () => {
    const dataDir = makeTempDataDir()
    const firstSource = writeSourcePptx(dataDir, 'first.pptx', buildSyntheticPptxBuffer({ slides: [{ title: 'First' }] }))
    const secondSource = writeSourcePptx(dataDir, 'second.pptx', buildSyntheticPptxBuffer({ slides: [{ title: 'Second' }] }))
    const first = await preparePptxPackage({ dataDir, sourceFile: firstSource })
    expect(first.status).toBe('READY')
    const processingRoot = path.join(dataDir, 'private', 'pptx-processing')
    const privateIndexPath = path.join(processingRoot, 'index.json')
    const publicIndexPath = path.join(dataDir, 'public', 'pptx', 'packages', 'index.json')
    const beforePrivate = fs.readFileSync(privateIndexPath)
    const beforePublic = fs.readFileSync(publicIndexPath)
    const rename = fs.renameSync
    let failedInParent = false
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === publicIndexPath && !failedInParent) {
        failedInParent = true
        expect(JSON.parse(fs.readFileSync(path.join(processingRoot, '.lock'), 'utf8')).pid).toBe(process.pid)
        expect(fs.readFileSync(privateIndexPath)).not.toEqual(beforePrivate)
        throw Object.assign(new Error('Synthetic final-index failure'), { code: 'EACCES' })
      }
      rename(from, to)
    })
    try {
      const failed = await preparePptxPackage({ dataDir, sourceFile: secondSource })
      expect(failed.status).toBe('ERROR')
      expect(failed.message).toContain('Synthetic final-index failure')
      expect(failedInParent).toBe(true)
    } finally {
      spy.mockRestore()
    }
    expect(fs.readFileSync(privateIndexPath)).toEqual(beforePrivate)
    expect(fs.readFileSync(publicIndexPath)).toEqual(beforePublic)
    expect(fs.existsSync(path.join(processingRoot, '.lock'))).toBe(false)
    expect(fs.readdirSync(path.join(processingRoot, 'staging'))).toEqual([])
    expect(verifyPublishedPptxPackage({ dataDir, packageId: first.packageId }).packageId).toBe(first.packageId)
    expect((await preparePptxPackage({ dataDir, sourceFile: secondSource })).status).toBe('READY')
  })

  it('keeps READY and reports deferred staging cleanup when cleanup fails after publication', async () => {
    const dataDir = makeTempDataDir()
    const sourceFile = writeSourcePptx(dataDir, 'cleanup.pptx', buildSyntheticPptxBuffer({ slides: [{ title: 'Cleanup' }] }))
    const stagingRoot = path.join(dataDir, 'private', 'pptx-processing', 'staging')
    const remove = fs.rmSync
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (String(target).startsWith(stagingRoot + path.sep)) {
        throw Object.assign(new Error('Synthetic staging EPERM'), { code: 'EPERM' })
      }
      remove(target, options)
    })
    try {
      const result = await preparePptxPackage({ dataDir, sourceFile })
      expect(result.status).toBe('READY')
      expect(result.diagnostics).toContainEqual({ code: 'STAGING_CLEANUP_FAILED', severity: 'warning', pageIndex: null })
      expect(result.manifest?.diagnostics).not.toContainEqual({ code: 'STAGING_CLEANUP_FAILED', severity: 'warning', pageIndex: null })
      expect(verifyPublishedPptxPackage({ dataDir, packageId: result.packageId })).toEqual(result.manifest)
      expect(fs.existsSync(path.join(dataDir, 'private', 'pptx-processing', '.lock'))).toBe(false)
      expect(fs.readdirSync(stagingRoot)).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
    expect((await preparePptxPackage({ dataDir, sourceFile })).status).toBe('READY')
  })

  it('recovers after a worker timeout and serializes concurrent publications with isolated staging', async () => {
    const dataDir = makeTempDataDir()
    const firstSource = writeSourcePptx(dataDir, 'one.pptx', buildSyntheticPptxBuffer({ slides: [{ title: 'One' }] }))
    const secondSource = writeSourcePptx(dataDir, 'two.pptx', buildSyntheticPptxBuffer({ slides: [{ title: 'Two' }] }))
    const timedOut = await preparePptxPackage({ dataDir, sourceFile: firstSource, profile: { budgets: { timeoutMs: 1 } } })
    expect(timedOut.code).toBe('BUDGET_TIMEOUT_EXCEEDED')
    const processingRoot = path.join(dataDir, 'private', 'pptx-processing')
    expect(fs.existsSync(path.join(processingRoot, '.lock'))).toBe(false)
    expect(fs.existsSync(path.join(dataDir, 'public', 'pptx', 'packages', 'index.json'))).toBe(false)
    const results = await Promise.all([
      preparePptxPackage({ dataDir, sourceFile: firstSource }),
      preparePptxPackage({ dataDir, sourceFile: secondSource }),
    ])
    expect(results.map((result) => result.status)).toEqual(['READY', 'READY'])
    const index = JSON.parse(fs.readFileSync(path.join(dataDir, 'public', 'pptx', 'packages', 'index.json'), 'utf8'))
    for (const result of results) {
      expect(index.packages[result.packageId!]).toBeDefined()
      expect(verifyPublishedPptxPackage({ dataDir, packageId: result.packageId }).packageId).toBe(result.packageId)
    }
    expect(fs.existsSync(path.join(processingRoot, '.lock'))).toBe(false)
    expect(fs.readdirSync(path.join(processingRoot, 'staging'))).toEqual([])
    const synchronous = await preparePptxPackage({ dataDir, sourceFile: firstSource, useWorker: false })
    expect(synchronous.status).toBe('READY')
    expect(synchronous.reusedCache).toBe(true)
  })

  it('passes strict ESLint recommended rules on all modules/pptx/*.mjs files', async () => {
    const eslint = new ESLint({
      overrideConfigFile: true,
      overrideConfig: [
        js.configs.recommended,
        {
          languageOptions: {
            ecmaVersion: 2024,
            sourceType: 'module',
            globals: globals.node,
          },
          rules: {
            'no-control-regex': 'off',
          },
        },
      ],
    })
    const results = await eslint.lintFiles([
      path.resolve(process.cwd(), 'modules/pptx/index.mjs'),
      path.resolve(process.cwd(), 'modules/pptx/manifest.mjs'),
      path.resolve(process.cwd(), 'modules/pptx/preparer.mjs'),
    ])
    const errorCount = results.reduce((acc, r) => acc + r.errorCount, 0)
    const warningCount = results.reduce((acc, r) => acc + r.warningCount, 0)
    const formatted = results.flatMap((r) =>
      r.messages.map((m) => `${path.basename(r.filePath)}:${m.line}: ${m.message} (${m.ruleId})`),
    )
    expect(formatted).toEqual([])
    expect(errorCount).toBe(0)
    expect(warningCount).toBe(0)
  })
})
