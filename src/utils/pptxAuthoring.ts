import type { PptxBlockData, PptxPackageManifest, PptxStop } from '../types/pptx';
import type { Slide } from '../types/presentation';
import { checkPptxBlockCompatibility, comparePptxStops, isSamePptxStop } from './pptxValidation';
import { expandPptxSlideSteps } from './pptxNavigation';

const stopKey = (s: PptxStop) => `${s.pageIndex}:${s.completedGroups}`;

export function resizePptxRange(
  block: PptxBlockData,
  first: PptxStop,
  last: PptxStop,
  manifest: PptxPackageManifest,
): PptxBlockData {
  const next = {
    ...block,
    range: { first: { ...first }, last: { ...last } },
    excludedStops: block.excludedStops.filter(
      (s) => comparePptxStops(s, first) > 0 && comparePptxStops(s, last) < 0,
    ),
  };
  if (!checkPptxBlockCompatibility(next, manifest).ok) throw new Error('Invalid PPTX range');
  return next;
}

export function getIncludedPptxStops(block: PptxBlockData, manifest: PptxPackageManifest): PptxStop[] {
  const firstIdx = manifest.stops.findIndex((s) => isSamePptxStop(s, block.range.first));
  const lastIdx = manifest.stops.findIndex((s) => isSamePptxStop(s, block.range.last));
  if (firstIdx < 0 || lastIdx < 0 || firstIdx > lastIdx) return [];
  const excluded = new Set(block.excludedStops.map(stopKey));
  return manifest.stops
    .slice(firstIdx, lastIdx + 1)
    .filter((s) => !excluded.has(stopKey(s)))
    .map((s) => ({ pageIndex: s.pageIndex, completedGroups: s.completedGroups }));
}

export function getIncludedPptxPageIndices(block: PptxBlockData, manifest: PptxPackageManifest): number[] {
  const pages = new Set<number>();
  for (const stop of getIncludedPptxStops(block, manifest)) {
    pages.add(stop.pageIndex);
  }
  return Array.from(pages).sort((a, b) => a - b);
}

export function setIncludedPptxStops(
  block: PptxBlockData,
  includedStops: readonly PptxStop[],
  manifest: PptxPackageManifest,
): PptxBlockData {
  const includedSet = new Set(includedStops.map(stopKey));
  const ordered = manifest.stops.filter((s) => includedSet.has(stopKey(s)));
  if (ordered.length === 0) return block;

  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  const firstIdx = manifest.stops.findIndex((s) => isSamePptxStop(s, first));
  const lastIdx = manifest.stops.findIndex((s) => isSamePptxStop(s, last));
  const orderedSet = new Set(ordered.map(stopKey));
  const excludedStops = manifest.stops
    .slice(firstIdx + 1, lastIdx)
    .filter((s) => !orderedSet.has(stopKey(s)))
    .map((s) => ({ pageIndex: s.pageIndex, completedGroups: s.completedGroups }));

  const next: PptxBlockData = {
    ...block,
    range: {
      first: { pageIndex: first.pageIndex, completedGroups: first.completedGroups },
      last: { pageIndex: last.pageIndex, completedGroups: last.completedGroups },
    },
    excludedStops,
  };
  if (!checkPptxBlockCompatibility(next, manifest).ok) throw new Error('Invalid PPTX selection');
  return next;
}

export function togglePptxPage(
  block: PptxBlockData,
  pageIndex: number,
  manifest: PptxPackageManifest,
): PptxBlockData {
  const current = getIncludedPptxStops(block, manifest);
  const hasPage = current.some((s) => s.pageIndex === pageIndex);
  if (hasPage) {
    const remaining = current.filter((s) => s.pageIndex !== pageIndex);
    if (remaining.length === 0) return block;
    return setIncludedPptxStops(block, remaining, manifest);
  }
  const pageStops = manifest.stops.filter((s) => s.pageIndex === pageIndex);
  if (pageStops.length === 0) return block;
  return setIncludedPptxStops(block, [...current, ...pageStops], manifest);
}

export function togglePptxStop(
  block: PptxBlockData,
  stop: PptxStop,
  manifest: PptxPackageManifest,
): PptxBlockData {
  const current = getIncludedPptxStops(block, manifest);
  const exists = current.some((s) => isSamePptxStop(s, stop));
  if (exists) {
    const remaining = current.filter((s) => !isSamePptxStop(s, stop));
    if (remaining.length === 0) return block;
    return setIncludedPptxStops(block, remaining, manifest);
  }
  return setIncludedPptxStops(block, [...current, stop], manifest);
}

export function selectOnlyPptxPage(
  block: PptxBlockData,
  pageIndex: number,
  manifest: PptxPackageManifest,
): PptxBlockData {
  const pageStops = manifest.stops.filter((s) => s.pageIndex === pageIndex);
  if (pageStops.length === 0) return block;
  return setIncludedPptxStops(block, pageStops, manifest);
}

export function splitPptxSlide(
  slide: Slide,
  before: PptxStop,
  manifest: PptxPackageManifest,
  newSlideId: string,
): [Slide, Slide] {
  if (!slide.pptx || !newSlideId || newSlideId === slide.id) throw new Error('Invalid PPTX split');
  const stops = expandPptxSlideSteps(slide, 0, new Map([[manifest.packageId, manifest]])).map((s) => s.stop);
  const index = stops.findIndex((s) => isSamePptxStop(s, before));
  if (index <= 0) throw new Error('Split must precede an interior selected stop');
  // Use selected endpoints: an excluded stop at the cut remains a native gap, never reintroduced.
  return [
    { ...slide, pptx: resizePptxRange(slide.pptx, slide.pptx.range.first, stops[index - 1], manifest) },
    { ...slide, id: newSlideId, pptx: resizePptxRange(slide.pptx, stops[index], slide.pptx.range.last, manifest) },
  ];
}

export function ungroupPptxSlide(
  slide: Slide,
  manifest: PptxPackageManifest,
  makeId: () => string,
): Slide[] {
  if (!slide.pptx) return [slide];
  const included = getIncludedPptxStops(slide.pptx, manifest);
  const byPage = new Map<number, PptxStop[]>();
  for (const stop of included) {
    const list = byPage.get(stop.pageIndex) ?? [];
    list.push(stop);
    byPage.set(stop.pageIndex, list);
  }
  const pageEntries = Array.from(byPage.entries()).sort((a, b) => a[0] - b[0]);
  if (pageEntries.length <= 1) return [slide];

  const baseLabel = slide.label?.trim() || 'PPTX';
  return pageEntries.map(([pageIndex, pageStops], idx) => ({
    ...slide,
    id: idx === 0 ? slide.id : makeId(),
    label: `${baseLabel} · p.${pageIndex + 1}`,
    pptx: setIncludedPptxStops(slide.pptx!, pageStops, manifest),
  }));
}

export function extractPptxPage(
  slide: Slide,
  pageIndex: number,
  manifest: PptxPackageManifest,
  makeId: () => string,
): Slide[] {
  if (!slide.pptx) return [slide];
  const included = getIncludedPptxStops(slide.pptx, manifest);
  const pageStops = included.filter((s) => s.pageIndex === pageIndex);
  if (pageStops.length === 0) return [slide];
  const beforeStops = included.filter((s) => s.pageIndex < pageIndex);
  const afterStops = included.filter((s) => s.pageIndex > pageIndex);
  if (beforeStops.length === 0 && afterStops.length === 0) return [slide];

  const baseLabel = slide.label?.trim() || 'PPTX';
  const extractedSlide: Slide = {
    ...slide,
    id: beforeStops.length === 0 ? slide.id : makeId(),
    label: `${baseLabel} · p.${pageIndex + 1}`,
    pptx: setIncludedPptxStops(slide.pptx, pageStops, manifest),
  };

  const result: Slide[] = [];
  if (beforeStops.length > 0) {
    result.push({
      ...slide,
      id: slide.id,
      pptx: setIncludedPptxStops(slide.pptx, beforeStops, manifest),
    });
  }
  result.push(extractedSlide);
  if (afterStops.length > 0) {
    result.push({
      ...slide,
      id: makeId(),
      pptx: setIncludedPptxStops(slide.pptx, afterStops, manifest),
    });
  }
  return result;
}
