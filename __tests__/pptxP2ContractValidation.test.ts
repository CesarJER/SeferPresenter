import { describe, expect, it } from 'vitest';
import type { Presentation } from '../src/types/presentation';
import { normalizePresentation } from '../src/utils/normalizePresentation';
import {
  validatePresentationList as validateClientPresentations,
  validateSyncMessage as validateClientSyncMessage,
} from '../src/utils/validation';
import { validatePresentationsPayload as validateServerPresentations } from '../server/content-validation.mjs';
import { validateLargePresentationMessage as validateServerSyncMessage } from '../server/ws-message-validation.mjs';
import { validatePptxSelectionGuardValue } from '../server/pptx/contract.mjs';

const validateSelectStepPptxTarget = (target: unknown) => {
  const errors: string[] = [];
  const ok = validatePptxSelectionGuardValue(target, 'pptxTarget', errors) && errors.length === 0;
  return { ok, errors };
};

const VALID_SHA = 'a'.repeat(64);
const ALT_SHA = 'b'.repeat(64);

const makeValidPresentation = (): Presentation => ({
  id: 'pres-p2-1',
  title: 'Presentación mixta P2',
  background: '',
  mode: 'trilingual',
  fontScale: 1,
  slides: [
    {
      id: 'slide-title',
      label: 'Título',
      lines: ['Introducción', '-', '-'],
    },
    {
      id: 'slide-pptx-1',
      label: 'PPTX 1',
      lines: [],
      type: 'pptx',
      pptx: {
        packageId: VALID_SHA,
        range: {
          first: { pageIndex: 0, completedGroups: 0 },
          last: { pageIndex: 1, completedGroups: 1 },
        },
        excludedStops: [],
        playback: 'manual',
        background: { mode: 'none' },
      },
    },
    {
      id: 'slide-media-1',
      label: 'Media 1',
      lines: ['[VIDEO - "/bg/demo.mp4" - 0.8 - 1.0 - 1 - 1]', '-', '-'],
      type: 'media',
      mediaSrc: '/bg/demo.mp4',
    },
    {
      id: 'slide-tanaj-1',
      label: 'Gén 1:1',
      lines: ['בְּרֵאשִׁית', 'Bereshit', 'En el principio'],
      type: 'tanaj',
      scriptureBook: 'Génesis',
      scriptureChapter: '1',
      scriptureVerseStart: '1',
      scriptureVerseEnd: '1',
    },
  ],
});

describe('P2 PPTX contract validation parity (client & server)', () => {
  it('round-trips mixed legacy + manual PPTX catalog cleanly without injecting fallback lines', () => {
    const original = makeValidPresentation();
    const normalized = normalizePresentation(original);
    const jsonRoundTrip = JSON.parse(JSON.stringify([normalized])) as Presentation[];

    expect(jsonRoundTrip[0].slides[1].type).toBe('pptx');
    expect(jsonRoundTrip[0].slides[1].lines).toEqual([]);
    expect(jsonRoundTrip[0].slides[1].pptx).toEqual(original.slides[1].pptx);

    const clientCheck = validateClientPresentations(jsonRoundTrip);
    const serverCheck = validateServerPresentations(jsonRoundTrip);
    expect(clientCheck.ok).toBe(true);
    expect(serverCheck.ok).toBe(true);
  });

  it('rejects equivalent invalid PPTX slides and P3-P4 fields on both client and server', () => {
    const base = makeValidPresentation();
    const cases: Array<{ name: string; mutate: (p: Presentation) => void }> = [
      {
        name: 'non-empty lines on pptx slide',
        mutate: (p) => {
          p.slides[1].lines = ['texto indebido'];
        },
      },
      {
        name: 'missing pptx payload on pptx slide',
        mutate: (p) => {
          delete p.slides[1].pptx;
        },
      },
      {
        name: 'mediaSrc combined with pptx',
        mutate: (p) => {
          p.slides[1].mediaSrc = '/bg/video.mp4';
        },
      },
      {
        name: 'pptx payload attached to normal slide',
        mutate: (p) => {
          p.slides[0].pptx = structuredClone(p.slides[1].pptx);
        },
      },
      {
        name: 'non-manual P3 playback mode',
        mutate: (p) => {
          (p.slides[1].pptx as unknown as Record<string, unknown>).playback = 'auto';
        },
      },
      {
        name: 'non-empty excludedStops in P2',
        mutate: (p) => {
          p.slides[1].pptx!.excludedStops = [{ pageIndex: 0, completedGroups: 0 }];
        },
      },
      {
        name: 'non-none background mode in P2',
        mutate: (p) => {
          (p.slides[1].pptx!.background as unknown as Record<string, unknown>).mode = 'inherit';
        },
      },
      {
        name: 'reversed stop range',
        mutate: (p) => {
          p.slides[1].pptx!.range = {
            first: { pageIndex: 2, completedGroups: 0 },
            last: { pageIndex: 1, completedGroups: 0 },
          };
        },
      },
      {
        name: 'invalid packageId hash',
        mutate: (p) => {
          p.slides[1].pptx!.packageId = 'not-a-sha256';
        },
      },
      {
        name: 'unknown key on pptx block',
        mutate: (p) => {
          (p.slides[1].pptx as unknown as Record<string, unknown>).extra = 123;
        },
      },
    ];

    for (const testCase of cases) {
      const candidate = structuredClone(base);
      testCase.mutate(candidate);
      const clientResult = validateClientPresentations([candidate]);
      const serverResult = validateServerPresentations([candidate]);
      expect(clientResult.ok, `client should reject: ${testCase.name}`).toBe(false);
      expect(serverResult.ok, `server should reject: ${testCase.name}`).toBe(false);
    }
  });

  it('validates SELECT_STEP pptxTarget and SYNC_STATE pptxState equivalently on client and server', () => {
    const validCommand = {
      type: 'REMOTE_COMMAND',
      clientId: 'ctrl-1',
      origin: 'control',
      payload: {
        command: 'SELECT_STEP',
        stepIndex: 1,
        pptxTarget: {
          presentationId: 'pres-1',
          slideId: 'slide-pptx-1',
          packageId: VALID_SHA,
          stop: { pageIndex: 0, completedGroups: 1 },
        },
      },
    };
    expect(validateClientSyncMessage(validCommand).ok).toBe(true);
    expect(validateSelectStepPptxTarget(validCommand.payload.pptxTarget).ok).toBe(true);

    const badCommand = structuredClone(validCommand);
    badCommand.payload.pptxTarget.packageId = 'short';
    expect(validateClientSyncMessage(badCommand).ok).toBe(false);
    expect(validateSelectStepPptxTarget(badCommand.payload.pptxTarget).ok).toBe(false);

    const validSyncState = {
      type: 'SYNC_STATE',
      clientId: 'ctrl-1',
      origin: 'control',
      presentation: makeValidPresentation(),
      slideIndex: 1,
      stepIndex: 1,
      backgroundLock: false,
      lockedBackgroundValue: null,
      userSelectedBackground: null,
      videoState: null,
      appMode: 'slides',
      scriptureState: null,
      audioState: {
        isPlaying: false,
        currentTime: 0,
        duration: 0,
        volume: 1,
        audioSrc: null,
        activeSyncMapId: null,
        syncMode: 'none',
        lastUpdatedBy: 'controller',
        timestamp: 1,
      },
      pptxState: {
        instanceId: 'inst-1',
        operationId: 'op-1',
        slideId: 'slide-pptx-1',
        packageId: ALT_SHA,
        stop: { pageIndex: 1, completedGroups: 0 },
        transport: null,
      },
    };
    const serializedValidSyncState = JSON.stringify(validSyncState);
    expect(validateClientSyncMessage(validSyncState).ok).toBe(true);
    expect(validateServerSyncMessage(validSyncState, 'control', Buffer.byteLength(serializedValidSyncState))).toBe(true);

    const badSyncState = structuredClone(validSyncState);
    (badSyncState.pptxState as unknown as Record<string, unknown>).transport = { status: 'playing' };
    const serializedBadSyncState = JSON.stringify(badSyncState);
    expect(validateClientSyncMessage(badSyncState).ok).toBe(false);
    expect(validateServerSyncMessage(badSyncState, 'control', Buffer.byteLength(serializedBadSyncState))).toBe(false);
  });
});
