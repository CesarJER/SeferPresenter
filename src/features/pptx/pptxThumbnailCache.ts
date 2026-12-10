import type { PptxPackageManifest } from '../../types/pptx';

export interface ParsedPptxThumbnails {
  styleCss: string;
  slidesHtmlByIndex: Map<number, string>;
}

const packageCache = new Map<string, Promise<ParsedPptxThumbnails | null>>();

export async function loadPptxThumbnails(
  packageId: string,
  entryPath: string,
): Promise<ParsedPptxThumbnails | null> {
  const key = `${packageId}:${entryPath}`;
  const existing = packageCache.get(key);
  if (existing) return existing;

  const promise = (async (): Promise<ParsedPptxThumbnails | null> => {
    try {
      const entry = entryPath.replace(/^\/+/, '');
      const res = await fetch(`/pptx/packages/${encodeURIComponent(packageId)}/${entry}`, {
        credentials: 'same-origin',
      });
      if (!res.ok) return null;
      const html = await res.text();
      if (typeof DOMParser === 'undefined') return null;

      const doc = new DOMParser().parseFromString(html, 'text/html');
      const styleCss = Array.from(doc.querySelectorAll('style'))
        .map((node) => node.textContent || '')
        .join('\n');

      const slidesHtmlByIndex = new Map<number, string>();
      const sections = doc.querySelectorAll('section.pp-slide');
      sections.forEach((section, fallbackIdx) => {
        const clone = section.cloneNode(true) as HTMLElement;
        clone.querySelectorAll('script').forEach((s) => s.remove());
        const attr = clone.getAttribute('data-index');
        const pageIndex = attr !== null && /^\d+$/.test(attr) ? Number(attr) : fallbackIdx;
        slidesHtmlByIndex.set(pageIndex, clone.outerHTML);
      });
      return { styleCss, slidesHtmlByIndex };
    } catch {
      return null;
    }
  })();

  packageCache.set(key, promise);
  return promise;
}

export function buildPptxThumbnailSrcDoc(
  parsed: ParsedPptxThumbnails,
  pageIndex: number,
  viewport: PptxPackageManifest['viewport'],
  containerWidthPx = 224,
): string | null {
  const slideHtml = parsed.slidesHtmlByIndex.get(pageIndex);
  if (!slideHtml) return null;
  const width = Math.max(1, viewport.widthPx || 1280);
  const height = Math.max(1, viewport.heightPx || 720);
  const scale = containerWidthPx / width;

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
${parsed.styleCss}
html, body { margin: 0; padding: 0; overflow: hidden; background: #000; width: 100%; height: 100%; }
.thumb-wrap { width: ${width}px; height: ${height}px; transform-origin: top left; transform: scale(${scale}); }
.thumb-wrap .pp-slide { display: block !important; margin: 0 !important; box-shadow: none !important; }
</style>
</head>
<body>
<div class="thumb-wrap">${slideHtml}</div>
</body>
</html>`;
}
