import type {
  PptxPackageManifest,
  PptxPresentationStep,
  PptxProjectionState,
  PptxSelectionGuard,
  PptxStop,
} from '../types/pptx';
import type { Presentation, PresentationStep, Slide } from '../types/presentation';
import type { RemoteCommandPayload } from '../types/sync';
import { checkPptxBlockCompatibility, isSamePptxStop } from './pptxValidation';

export function expandPptxSlideSteps(
  slide: Slide,
  slideIndex: number,
  manifestsByPackageId?: ReadonlyMap<string, PptxPackageManifest | null>,
): PptxPresentationStep[] {
  if (slide.type !== 'pptx' || !slide.pptx) return [];
  const manifest = manifestsByPackageId?.get(slide.pptx.packageId) ?? null;
  const compat = checkPptxBlockCompatibility(slide.pptx, manifest);
  if (!compat.ok || !manifest) return [];

  const firstIdx = manifest.stops.findIndex((stop) => isSamePptxStop(stop, slide.pptx!.range.first));
  const lastIdx = manifest.stops.findIndex((stop) => isSamePptxStop(stop, slide.pptx!.range.last));
  if (firstIdx < 0 || lastIdx < 0 || firstIdx > lastIdx) return [];

  const excluded = new Set(slide.pptx.excludedStops.map((stop) => `${stop.pageIndex}:${stop.completedGroups}`));
  return manifest.stops.slice(firstIdx, lastIdx + 1).filter((stop) => !excluded.has(`${stop.pageIndex}:${stop.completedGroups}`)).map((stop) => ({
    type: 'pptx',
    slideIndex,
    packageId: slide.pptx!.packageId,
    stop: { pageIndex: stop.pageIndex, completedGroups: stop.completedGroups },
  }));
}

export function buildPptxSelectionGuard(
  presentationId: string,
  slideId: string,
  packageId: string,
  stop: PptxStop,
): PptxSelectionGuard {
  return {
    presentationId,
    slideId,
    packageId,
    stop: { pageIndex: stop.pageIndex, completedGroups: stop.completedGroups },
  };
}

export function createSelectStepCommand(
  presentation: Presentation | null,
  steps: PresentationStep[],
  stepIndex: number,
): Extract<RemoteCommandPayload, { command: 'SELECT_STEP' }> {
  const step = steps[stepIndex];
  const slide = step ? presentation?.slides[step.slideIndex] : undefined;
  if (presentation && step && step.type === 'pptx' && slide) {
    return {
      command: 'SELECT_STEP',
      stepIndex,
      pptxTarget: buildPptxSelectionGuard(presentation.id, slide.id, step.packageId, step.stop),
    };
  }
  return { command: 'SELECT_STEP', stepIndex };
}

const randomUuid = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `pptx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export function buildLocalPptxProjectionState(
  prevState: PptxProjectionState | null,
  presentation: Presentation | null,
  prevSlideIndex: number,
  targetSlideIndex: number,
  stop: PptxStop,
  manifestsByPackageId: ReadonlyMap<string, PptxPackageManifest | null> | undefined,
  previousPresentationId: string | null,
  previousBlock?: Slide['pptx'],
): PptxProjectionState | null {
  const targetSlide = presentation?.slides[targetSlideIndex];
  if (!presentation || !targetSlide || targetSlide.type !== 'pptx' || !targetSlide.pptx) {
    return null;
  }

  let reuseInstance = false;
  if (
    prevState &&
    previousPresentationId === presentation.id &&
    prevSlideIndex >= 0 &&
    presentation.slides[prevSlideIndex]?.id === prevState.slideId &&
    prevState.packageId === targetSlide.pptx.packageId
  ) {
    const startIdx = Math.min(prevSlideIndex, targetSlideIndex);
    const endIdx = Math.max(prevSlideIndex, targetSlideIndex);
    reuseInstance = true;
    for (let i = startIdx; i <= endIdx; i += 1) {
      const candidate = presentation.slides[i];
      if (!candidate || candidate.type !== 'pptx' || !candidate.pptx) {
        reuseInstance = false;
        break;
      }
      if (candidate.pptx.packageId !== targetSlide.pptx.packageId) {
        reuseInstance = false;
        break;
      }
      if (candidate.pptx.playback !== targetSlide.pptx.playback) {
        reuseInstance = false;
        break;
      }
      if ((candidate.pptx.background?.mode || 'none') !== (targetSlide.pptx.background?.mode || 'none')) {
        reuseInstance = false;
        break;
      }
      if (targetSlide.pptx.background.mode === 'linked' &&
          (candidate.pptx.background.mode !== 'linked' || candidate.pptx.background.occurrenceId !== targetSlide.pptx.background.occurrenceId)) {
        reuseInstance = false;
        break;
      }
      if (i > startIdx) {
        const manifest = manifestsByPackageId?.get(targetSlide.pptx.packageId);
        const previous = presentation.slides[i - 1].pptx!;
        const lastIdx = manifest?.stops.findIndex((s) => isSamePptxStop(s, previous.range.last)) ?? -1;
        if (!manifest || !checkPptxBlockCompatibility(candidate.pptx, manifest).ok ||
            !checkPptxBlockCompatibility(previous, manifest).ok || lastIdx < 0 ||
            !manifest.stops[lastIdx + 1] || !isSamePptxStop(manifest.stops[lastIdx + 1], candidate.pptx.range.first)) {
          reuseInstance = false;
          break;
        }
      }
    }
  }
  if (reuseInstance && previousBlock && (
    previousBlock.playback !== targetSlide.pptx.playback ||
    previousBlock.background.mode !== targetSlide.pptx.background.mode ||
    (previousBlock.background.mode === 'linked' && targetSlide.pptx.background.mode === 'linked' &&
      previousBlock.background.occurrenceId !== targetSlide.pptx.background.occurrenceId)
  )) reuseInstance = false;

  return {
    instanceId: reuseInstance && prevState ? prevState.instanceId : randomUuid(),
    operationId: randomUuid(),
    slideId: targetSlide.id,
    packageId: targetSlide.pptx.packageId,
    stop: { pageIndex: stop.pageIndex, completedGroups: stop.completedGroups },
    transport: null,
  };
}
