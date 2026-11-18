import type { PptxBlockData, PptxPackageManifest, PptxStop } from '../types/pptx';
import type { Slide } from '../types/presentation';
import { checkPptxBlockCompatibility, comparePptxStops, isSamePptxStop } from './pptxValidation';
import { expandPptxSlideSteps } from './pptxNavigation';

export function resizePptxRange(block: PptxBlockData, first: PptxStop, last: PptxStop, manifest: PptxPackageManifest): PptxBlockData {
  const next = {
    ...block,
    range: { first: { ...first }, last: { ...last } },
    excludedStops: block.excludedStops.filter((s) => comparePptxStops(s, first) > 0 && comparePptxStops(s, last) < 0),
  };
  if (!checkPptxBlockCompatibility(next, manifest).ok) throw new Error('Invalid PPTX range');
  return next;
}

export function splitPptxSlide(slide: Slide, before: PptxStop, manifest: PptxPackageManifest, newSlideId: string): [Slide, Slide] {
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
