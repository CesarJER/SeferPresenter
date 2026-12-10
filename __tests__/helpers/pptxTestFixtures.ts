import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { preparePptxPackage } from '../../modules/pptx/index.mjs';
import type { PptxPackageManifest } from '../../src/types/pptx';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (buf: Buffer): number => {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

interface ZipEntrySpec {
  name: string;
  data: Buffer | string;
}

const buildZipBuffer = (entries: ZipEntrySpec[]): Buffer => {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const rawData = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
    const compressed = zlib.deflateRawSync(rawData);
    const entryCrc = crc32(rawData);
    const nameBuf = Buffer.from(entry.name, 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(entryCrc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(entryCrc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const cdBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, cdBuffer, eocd]);
};

export const createMinimalPngBuffer = (r = 30, g = 140, b = 220): Buffer => {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const makeChunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = zlib.deflateSync(Buffer.from([0, r, g, b]));
  return Buffer.concat([signature, makeChunk('IHDR', ihdr), makeChunk('IDAT', idat), makeChunk('IEND', Buffer.alloc(0))]);
};

const buildClickTimingXml = (groupCount: number, backgroundAudio: boolean): string => {
  if (groupCount <= 0 && !backgroundAudio) return '';
  const pars = Array.from({ length: groupCount }, (_, idx) => {
    const base = 10 + idx * 3;
    return `<p:par>
      <p:cTn id="${base}" fill="hold">
        <p:stCondLst><p:cond delay="indefinite"/></p:stCondLst>
        <p:childTnLst>
          <p:par>
            <p:cTn id="${base + 1}" presetID="1" presetClass="entr" presetSubtype="0" fill="hold" nodeType="clickEffect">
              <p:stCondLst><p:cond delay="0"/></p:stCondLst>
              <p:childTnLst>
                <p:set>
                  <p:cBhvr>
                    <p:cTn id="${base + 2}" dur="1" fill="hold"/>
                    <p:tgtEl><p:spTgt spid="2"/></p:tgtEl>
                    <p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst>
                  </p:cBhvr>
                  <p:to><p:strVal val="visible"/></p:to>
                </p:set>
              </p:childTnLst>
            </p:cTn>
          </p:par>
        </p:childTnLst>
      </p:cTn>
    </p:par>`;
  }).join('\n');

  return `<p:timing>
    <p:tnLst>
      <p:par>
        <p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot">
          <p:childTnLst>
            <p:seq concurrent="1" nextAc="seek">
              <p:cTn id="2" dur="indefinite" nodeType="mainSeq">
                <p:childTnLst>${pars}</p:childTnLst>
              </p:cTn>
            </p:seq>
            ${backgroundAudio ? '<p:audio><p:cMediaNode vol="60000" numSld="999"><p:cTn id="901" display="0"/><p:tgtEl><p:spTgt spid="40"/></p:tgtEl></p:cMediaNode></p:audio>' : ''}
          </p:childTnLst>
        </p:cTn>
      </p:par>
    </p:tnLst>
  </p:timing>`;
};

export interface SyntheticDeckSlideConfig {
  title: string;
  clickGroups?: number;
  withImage?: boolean;
  notesText?: string;
  advanceMs?: number;
  transitionDurationMs?: number;
  backgroundAudio?: boolean;
}

export async function prepareSyntheticPptxInDataDir(
  dataDir: string,
  slides: SyntheticDeckSlideConfig[] = [
    { title: 'Primera Diapositiva', clickGroups: 1, withImage: true, notesText: 'Nota privada 1' },
    { title: 'Segunda Diapositiva', clickGroups: 1, notesText: 'Nota privada 2' },
  ],
): Promise<{ packageId: string; manifest: PptxPackageManifest; sourceFile: string }> {
  const entries: ZipEntrySpec[] = [
    {
      name: '[Content_Types].xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-officedocument.presentationml.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="wav" ContentType="audio/wav"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  ${slides
    .map(
      (_, i) =>
        `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    )
    .join('\n  ')}
</Types>`,
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`,
    },
    {
      name: 'docProps/core.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>Synthetic P2 Deck</dc:title>
  <dc:creator>Test Suite</dc:creator>
</cp:coreProperties>`,
    },
    {
      name: 'ppt/presentation.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>
    ${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rIdSlide${i + 1}"/>`).join('\n    ')}
  </p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`,
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${slides
    .map(
      (_, i) =>
        `<Relationship Id="rIdSlide${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`,
    )
    .join('\n  ')}
</Relationships>`,
    },
  ];

  let addedPng = false;
  slides.forEach((slide, idx) => {
    const slideNum = idx + 1;
    const rels: string[] = [];
    let picXml = '';
    if (slide.backgroundAudio) {
      rels.push('<Relationship Id="rIdAudio" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/audio" Target="../media/background.wav"/>');
      picXml = `<p:pic>
        <p:nvPicPr><p:cNvPr id="40" name="Background"/><p:cNvPicPr/><p:nvPr><a:audioFile r:link="rIdAudio"/></p:nvPr></p:nvPicPr>
        <p:blipFill><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="457200" cy="457200"/></a:xfrm></p:spPr>
      </p:pic>`;
    }
    if (slide.withImage) {
      addedPng = true;
      rels.push(
        `<Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>`,
      );
      picXml += `<p:pic>
        <p:nvPicPr><p:cNvPr id="3" name="Img"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rIdImg1"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr>
          <a:xfrm><a:off x="914400" y="2200000"/><a:ext cx="1828800" cy="1828800"/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        </p:spPr>
      </p:pic>`;
    }

    if (slide.notesText) {
      rels.push(
        `<Relationship Id="rIdNotes1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${slideNum}.xml"/>`,
      );
      entries.push({
        name: `ppt/notesSlides/notesSlide${slideNum}.xml`,
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${slide.notesText}</a:t></a:r></p:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:notes>`,
      });
    }

    entries.push({
      name: `ppt/slides/slide${slideNum}.xml`,
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title ${slideNum}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="457200" y="457200"/><a:ext cx="8229600" cy="1371600"/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        </p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2800"/><a:t>${slide.title}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      ${picXml}
    </p:spTree>
  </p:cSld>
  ${slide.advanceMs === undefined ? '' : `<p:transition advTm="${slide.advanceMs}"${slide.transitionDurationMs === undefined ? '' : ` p14:dur="${slide.transitionDurationMs}"`}><p:fade/></p:transition>`}
  ${buildClickTimingXml(slide.clickGroups ?? 0, slide.backgroundAudio === true)}
</p:sld>`,
    });

    entries.push({
      name: `ppt/slides/_rels/slide${slideNum}.xml.rels`,
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${rels.join('\n  ')}
</Relationships>`,
    });
  });

  if (addedPng) {
    entries.push({ name: 'ppt/media/image1.png', data: createMinimalPngBuffer() });
  }
  if (slides.some((slide) => slide.backgroundAudio)) {
    const wav = Buffer.alloc(44 + 8000);
    wav.write('RIFF');
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(8000, 28);
    wav.writeUInt16LE(1, 32);
    wav.writeUInt16LE(8, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(8000, 40);
    let sample = 7;
    for (let i = 44; i < wav.length; i += 1) {
      sample = (Math.imul(sample, 1664525) + 1013904223) >>> 0;
      wav[i] = 120 + (sample >>> 28);
    }
    entries.push({ name: 'ppt/media/background.wav', data: wav });
  }

  const privatePptxDir = path.join(dataDir, 'private', 'pptx');
  fs.mkdirSync(privatePptxDir, { recursive: true });
  const sourceFileName = `synthetic-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.pptx`;
  const sourceFile = path.join(privatePptxDir, sourceFileName);
  fs.writeFileSync(sourceFile, buildZipBuffer(entries));

  const prep = await preparePptxPackage({ dataDir, sourceFile: sourceFileName });
  if (prep.status !== 'READY' || !prep.manifest) {
    throw new Error(
      `Failed to prepare synthetic PPTX fixture: status=${prep.status}, code=${prep.code}, message=${prep.message}`,
    );
  }
  return {
    packageId: prep.manifest.packageId,
    manifest: prep.manifest as PptxPackageManifest,
    sourceFile,
  };
}
