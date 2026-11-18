/** PPTX integration contract. P1–P3 manual support; timing/audio remain deferred. See docs/api/pptx.md. */
export type PptxEngineRevision = 'c8a96ebef4516e9d483c0bc54c61a3245c15aeb4';

/** Zero-based native page and number of completed native main-sequence groups. */
export interface PptxStop {
  pageIndex: number;
  completedGroups: number;
}

export interface PptxPackageFile {
  path: string;
  sha256: string;
  byteLength: number;
}

export interface PptxResource {
  sha256: string;
  url: string;
  mediaType: string;
  byteLength: number;
  sourceSha256: string;
  transform: string;
}

export interface PptxMotion {
  target: PptxStop;
  phase: 'transition' | 'group';
  nativeGroupIndex: number | null;
  originalStartMs: number;
  effectiveStartMs: number;
  durationMs: number;
}

export interface PptxTimingMap {
  durationMs: number;
  stops: { stop: PptxStop; positionMs: number }[];
  motions: PptxMotion[];
}

export interface PptxAudioOccurrence {
  occurrenceId: string;
  resourceSha256: string;
  role: 'background' | 'object';
  pageIndex: number;
  nativeCueId: string;
  volume: number;
  timing: {
    startMs: number;
    endMs: number;
    resourceOffsetMs: number;
  } | null;
}

export interface PptxPackageManifest {
  schemaVersion: 1;
  packageId: string;
  sourceSha256: string;
  preparation: {
    engineRevision: PptxEngineRevision;
    preparerVersion: string;
    profileSha256: string;
  };
  viewport: { widthPx: number; heightPx: number };
  entryPath: string;
  files: PptxPackageFile[];
  resources: PptxResource[];
  pages: { pageIndex: number; nativeGroupCount: number }[];
  stops: PptxStop[];
  timing: PptxTimingMap | null;
  audio: PptxAudioOccurrence[];
  capabilities: {
    manual: boolean;
    timed: boolean;
    pause: 'after-motion';
    recovery: 'stable-exact-intermediate-limited';
  };
  diagnostics: {
    code: string;
    severity: 'warning' | 'error';
    pageIndex: number | null;
  }[];
}

export type PptxBackgroundPolicy =
  | { mode: 'none' }
  | { mode: 'independent' }
  | { mode: 'linked'; occurrenceId: string };

/** Slide.pptx data; package stops stay outside the persisted catalog. */
export interface PptxBlockData {
  packageId: string;
  range: { first: PptxStop; last: PptxStop };
  excludedStops: PptxStop[];
  playback: 'manual' | 'timed';
  background: PptxBackgroundPolicy;
}

/** Member of PresentationStep, resolved through the existing SELECT_STEP. */
export interface PptxPresentationStep {
  type: 'pptx';
  slideIndex: number;
  packageId: string;
  stop: PptxStop;
}

/** Required context guard for a future SELECT_STEP targeting a PPTX stop. */
export interface PptxSelectionGuard {
  presentationId: string;
  slideId: string;
  packageId: string;
  stop: PptxStop;
}

/** Transport is scoped to PPTX; independent general audio keeps its own state. */
export interface PptxTransportState {
  timelineId: string;
  version: number;
  status: 'idle' | 'playing' | 'paused' | 'ended';
  basePositionSec: number;
  baseServerTimeMs: number;
  pendingPause: { positionSec: number; serverTimeMs: number } | null;
}

/** Future SyncStatePayload.pptxState; ordered by the existing epoch/revision. */
export interface PptxProjectionState {
  instanceId: string;
  operationId: string;
  slideId: string;
  packageId: string;
  stop: PptxStop;
  transport: PptxTransportState | null;
}

/** Future RemoteCommandPayload member; explicit seeks use SELECT_STEP. */
export interface PptxTransportCommand {
  command: 'PPTX_TRANSPORT';
  instanceId: string;
  expectedVersion: number;
  action: 'PLAY' | 'PAUSE' | 'STOP';
}
