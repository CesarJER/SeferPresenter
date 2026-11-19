import type {
  PptxBlockData,
  PptxEngineRevision,
  PptxPackageManifest,
  PptxProjectionState,
  PptxSelectionGuard,
  PptxStop,
} from '../types/pptx';

export const PPTX_ENGINE_REVISION: PptxEngineRevision = 'c8a96ebef4516e9d483c0bc54c61a3245c15aeb4';
export const PPTX_SHA256_PATTERN = /^[a-f0-9]{64}$/;
export const PPTX_STOP_LIMIT = 100000;
export const hasPptxTiming = (manifest: PptxPackageManifest): boolean =>
  Boolean(manifest.capabilities.timed && manifest.timing) &&
  !manifest.resources.some((resource) => resource.mediaType.startsWith('video/'));
export const PPTX_ID_MAX_LENGTH = 200;

const STOP_KEYS = ['pageIndex', 'completedGroups'] as const;
const RANGE_KEYS = ['first', 'last'] as const;
const BLOCK_KEYS = ['packageId', 'range', 'excludedStops', 'playback', 'background'] as const;
const BACKGROUND_KEYS = ['mode'] as const;
const GUARD_KEYS = ['presentationId', 'slideId', 'packageId', 'stop'] as const;
const STATE_KEYS = ['instanceId', 'operationId', 'slideId', 'packageId', 'stop', 'transport'] as const;
const TRANSPORT_KEYS = ['timelineId', 'version', 'status', 'basePositionSec', 'baseServerTimeMs', 'endPositionSec', 'endStop', 'pendingPause'] as const;
const PAUSE_KEYS = ['positionSec', 'serverTimeMs'] as const;
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const checkExactKeys = (
  value: unknown,
  expectedKeys: readonly string[],
  path: string,
  errors: string[],
): value is Record<string, unknown> => {
  if (!isPlainObject(value)) {
    errors.push(`${path} must be a plain object`);
    return false;
  }
  const actualKeys = Object.keys(value);
  const expectedSet = new Set(expectedKeys);
  const unknownKeys = actualKeys.filter((key) => !expectedSet.has(key));
  if (unknownKeys.length > 0) {
    errors.push(`${path} contains unsupported keys: ${unknownKeys.join(', ')}`);
  }
  const missingKeys = expectedKeys.filter((key) => !Object.prototype.hasOwnProperty.call(value, key));
  if (missingKeys.length > 0) {
    errors.push(`${path} is missing required keys: ${missingKeys.join(', ')}`);
  }
  return unknownKeys.length === 0 && missingKeys.length === 0;
};

const isNonNegativeBoundedString = (value: unknown, maxLength = PPTX_ID_MAX_LENGTH): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= maxLength && value.trim() !== '';

export const comparePptxStops = (a: PptxStop, b: PptxStop): number => {
  if (a.pageIndex !== b.pageIndex) return a.pageIndex - b.pageIndex;
  return a.completedGroups - b.completedGroups;
};

export const isSamePptxStop = (a: PptxStop, b: PptxStop): boolean =>
  a.pageIndex === b.pageIndex && a.completedGroups === b.completedGroups;

export const isPptxStopInRange = (stop: PptxStop, range: { first: PptxStop; last: PptxStop }): boolean =>
  comparePptxStops(stop, range.first) >= 0 && comparePptxStops(stop, range.last) <= 0;

export const validatePptxStopValue = (value: unknown, path: string, errors: string[]): value is PptxStop => {
  const startErrors = errors.length;
  if (!checkExactKeys(value, STOP_KEYS, path, errors)) return false;
  if (!Number.isInteger(value.pageIndex) || (value.pageIndex as number) < 0 || (value.pageIndex as number) > PPTX_STOP_LIMIT) {
    errors.push(`${path}.pageIndex must be a non-negative integer`);
  }
  if (
    !Number.isInteger(value.completedGroups) ||
    (value.completedGroups as number) < 0 ||
    (value.completedGroups as number) > PPTX_STOP_LIMIT
  ) {
    errors.push(`${path}.completedGroups must be a non-negative integer`);
  }
  return errors.length === startErrors;
};

export const validatePptxBlockDataValue = (value: unknown, path: string, errors: string[]): value is PptxBlockData => {
  const startErrors = errors.length;
  checkExactKeys(value, BLOCK_KEYS, path, errors);
  if (!isPlainObject(value)) return false;

  if (typeof value.packageId !== 'string' || !PPTX_SHA256_PATTERN.test(value.packageId)) {
    errors.push(`${path}.packageId must be a lowercase 64-char sha256 hex digest`);
  }

  checkExactKeys(value.range, RANGE_KEYS, `${path}.range`, errors);
  if (isPlainObject(value.range)) {
    const firstValid = validatePptxStopValue(value.range.first, `${path}.range.first`, errors);
    const lastValid = validatePptxStopValue(value.range.last, `${path}.range.last`, errors);
    if (
      firstValid &&
      lastValid &&
      comparePptxStops(value.range.first as PptxStop, value.range.last as PptxStop) > 0
    ) {
      errors.push(`${path}.range.first must not exceed range.last`);
    }
  }

  if (!Array.isArray(value.excludedStops)) {
    errors.push(`${path}.excludedStops must be an array`);
  } else {
    const seen = new Set<string>();
    if (value.excludedStops.length > PPTX_STOP_LIMIT) errors.push(`${path}.excludedStops exceeds limit`);
    value.excludedStops.forEach((stop, index) => {
      if (!validatePptxStopValue(stop, `${path}.excludedStops[${index}]`, errors)) return;
      const key = `${stop.pageIndex}:${stop.completedGroups}`;
      if (seen.has(key)) errors.push(`${path}.excludedStops contains duplicates`);
      seen.add(key);
      if (isPlainObject(value.range)) {
        const rangeErrors: string[] = [];
        if (validatePptxStopValue(value.range.first, 'first', rangeErrors) &&
            validatePptxStopValue(value.range.last, 'last', rangeErrors) &&
            (comparePptxStops(stop, value.range.first) <= 0 || comparePptxStops(stop, value.range.last) >= 0)) {
          errors.push(`${path}.excludedStops must be strictly inside the range`);
        }
      }
    });
  }

  if (value.playback !== 'manual' && value.playback !== 'timed') {
    errors.push(`${path}.playback must be manual or timed`);
  }

  const background = value.background;
  if (isPlainObject(background) && background.mode === 'linked') {
    checkExactKeys(background, ['mode', 'occurrenceId'], `${path}.background`, errors);
    if (value.playback !== 'timed' || !isNonNegativeBoundedString(background.occurrenceId)) {
      errors.push(`${path}.background requires timed playback and an occurrenceId`);
    }
  } else if (checkExactKeys(background, BACKGROUND_KEYS, `${path}.background`, errors) &&
             background.mode !== 'none' && background.mode !== 'independent') {
    errors.push(`${path}.background.mode must be none, independent or linked`);
  }

  return errors.length === startErrors;
};

export const validatePptxSelectionGuardValue = (
  value: unknown,
  path: string,
  errors: string[],
): value is PptxSelectionGuard => {
  const startErrors = errors.length;
  checkExactKeys(value, GUARD_KEYS, path, errors);
  if (!isPlainObject(value)) return false;

  if (!isNonNegativeBoundedString(value.presentationId)) {
    errors.push(`${path}.presentationId must be a non-empty bounded string`);
  }
  if (!isNonNegativeBoundedString(value.slideId)) {
    errors.push(`${path}.slideId must be a non-empty bounded string`);
  }
  if (typeof value.packageId !== 'string' || !PPTX_SHA256_PATTERN.test(value.packageId)) {
    errors.push(`${path}.packageId must be a lowercase 64-char sha256 hex digest`);
  }
  validatePptxStopValue(value.stop, `${path}.stop`, errors);

  return errors.length === startErrors;
};

export const validatePptxProjectionStateValue = (
  value: unknown,
  path: string,
  errors: string[],
): value is PptxProjectionState => {
  const startErrors = errors.length;
  checkExactKeys(value, STATE_KEYS, path, errors);
  if (!isPlainObject(value)) return false;

  if (!isNonNegativeBoundedString(value.instanceId)) {
    errors.push(`${path}.instanceId must be a non-empty bounded string`);
  }
  if (!isNonNegativeBoundedString(value.operationId)) {
    errors.push(`${path}.operationId must be a non-empty bounded string`);
  }
  if (!isNonNegativeBoundedString(value.slideId)) {
    errors.push(`${path}.slideId must be a non-empty bounded string`);
  }
  if (typeof value.packageId !== 'string' || !PPTX_SHA256_PATTERN.test(value.packageId)) {
    errors.push(`${path}.packageId must be a lowercase 64-char sha256 hex digest`);
  }
  validatePptxStopValue(value.stop, `${path}.stop`, errors);
  const t = value.transport;
  if (t !== null && checkExactKeys(t, TRANSPORT_KEYS, `${path}.transport`, errors)) {
    if (!isNonNegativeBoundedString(t.timelineId) || !Number.isSafeInteger(t.version) || !isTime(t.version) ||
        !['idle', 'playing', 'paused', 'ended'].includes(String(t.status)) ||
        !isTime(t.basePositionSec) || !isTime(t.baseServerTimeMs) || !isTime(t.endPositionSec) || t.basePositionSec > t.endPositionSec) {
      errors.push(`${path}.transport has invalid anchor or bounds`);
    }
    validatePptxStopValue(t.endStop, `${path}.transport.endStop`, errors);
    if (t.pendingPause !== null && checkExactKeys(t.pendingPause, PAUSE_KEYS, `${path}.transport.pendingPause`, errors)) {
      const p = t.pendingPause;
      if (t.status !== 'playing' || !isTime(p.positionSec) || !isTime(p.serverTimeMs) ||
          !isTime(t.basePositionSec) || !isTime(t.baseServerTimeMs) || !isTime(t.endPositionSec) ||
          p.positionSec < t.basePositionSec || p.positionSec > t.endPositionSec || p.serverTimeMs < t.baseServerTimeMs ||
          Math.abs((p.positionSec - t.basePositionSec) * 1000 - (p.serverTimeMs - t.baseServerTimeMs)) > 1) {
        errors.push(`${path}.transport.pendingPause has invalid boundary`);
      }
    }
  }

  return errors.length === startErrors;
};

export const validatePptxSlideConstraints = (
  slide: Record<string, unknown>,
  path: string,
  errors: string[],
): void => {
  if (slide.type === 'pptx') {
    if (Array.isArray(slide.lines) && slide.lines.length > 0) {
      errors.push(`${path}.lines must be empty for pptx slides`);
    }
    if (slide.mediaSrc !== undefined) {
      errors.push(`${path}.mediaSrc is forbidden for pptx slides`);
    }
    if (slide.quizData !== undefined) {
      errors.push(`${path}.quizData is forbidden for pptx slides`);
    }
    if (slide.pptx === undefined) {
      errors.push(`${path}.pptx is required for pptx slides`);
    } else {
      validatePptxBlockDataValue(slide.pptx, `${path}.pptx`, errors);
    }
  } else if (slide.pptx !== undefined) {
    errors.push(`${path}.pptx is only valid when type is "pptx"`);
  }
};

export const checkPptxBlockCompatibility = (
  block: PptxBlockData,
  manifest: PptxPackageManifest | null | undefined,
): { ok: boolean; code?: string; message?: string } => {
  const errors: string[] = [];
  if (!validatePptxBlockDataValue(block, 'pptx', errors)) {
    return { ok: false, code: 'PPTX_BLOCK_INVALID', message: errors[0] };
  }
  if (!manifest) {
    return {
      ok: false,
      code: 'PPTX_PACKAGE_UNAVAILABLE',
      message: `PPTX package ${block.packageId} is not available`,
    };
  }
  if (manifest.packageId !== block.packageId) {
    return {
      ok: false,
      code: 'PPTX_PACKAGE_MISMATCH',
      message: `Manifest packageId ${manifest.packageId} does not match block ${block.packageId}`,
    };
  }
  if (manifest.schemaVersion !== 1 || manifest.preparation?.engineRevision !== PPTX_ENGINE_REVISION) {
    return {
      ok: false,
      code: 'PPTX_PACKAGE_INCOMPATIBLE',
      message: `PPTX package ${block.packageId} engine revision is incompatible`,
    };
  }
  if (!manifest.capabilities?.manual) {
    return {
      ok: false,
      code: 'PPTX_CAPABILITY_UNSUPPORTED',
      message: `PPTX package ${block.packageId} does not support manual playback`,
    };
  }
  if (block.playback === 'timed' && !hasPptxTiming(manifest)) {
    return { ok: false, code: 'PPTX_TIMING_UNAVAILABLE', message: 'PPTX package has no accepted timing map' };
  }
  const background = block.background;
  if (background.mode === 'linked' && !manifest.audio.some((a) => a.role === 'background' && a.occurrenceId === background.occurrenceId && a.timing)) {
    return { ok: false, code: 'PPTX_BACKGROUND_UNAVAILABLE', message: 'Linked PPTX background occurrence is unavailable' };
  }
  const firstIdx = manifest.stops.findIndex((stop) => isSamePptxStop(stop, block.range.first));
  const lastIdx = manifest.stops.findIndex((stop) => isSamePptxStop(stop, block.range.last));
  if (firstIdx < 0 || lastIdx < 0 || firstIdx > lastIdx) {
    return {
      ok: false,
      code: 'PPTX_RANGE_OUT_OF_BOUNDS',
      message: `PPTX block range for ${block.packageId} does not match package stops`,
    };
  }
  const nativeStops = new Set(manifest.stops.slice(firstIdx + 1, lastIdx).map((stop) => `${stop.pageIndex}:${stop.completedGroups}`));
  if (block.excludedStops.some((stop) => !nativeStops.has(`${stop.pageIndex}:${stop.completedGroups}`))) {
    return { ok: false, code: 'PPTX_EXCLUSION_OUT_OF_BOUNDS', message: 'Excluded stop is not a native stop inside the range' };
  }
  return { ok: true };
};
