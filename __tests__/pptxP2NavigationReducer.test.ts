import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Presentation } from '../src/types/presentation';
import type { PptxPackageManifest } from '../src/types/pptx';
import { generatePresentationSteps as generateClientSteps } from '../src/utils/navigationUtils';
import { createSelectStepCommand } from '../src/utils/pptxNavigation';
import {
  generatePresentationSteps as generateServerSteps,
  reduceProjectionCommand,
} from '../server/projection-state-reducer.mjs';
import { prepareSyntheticPptxInDataDir } from './helpers/pptxTestFixtures';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P2 PPTX step expansion and server projection reducer', () => {
  it('matches client and server steps, manages instanceId/operationId lifecycle, and rejects stale/missing guards', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sefer-p2-reducer-'));
    tempDirs.push(dataDir);

    const deckA = await prepareSyntheticPptxInDataDir(dataDir, [
      { title: 'DeckA Slide 1', clickGroups: 1 },
      { title: 'DeckA Slide 2', clickGroups: 1 },
    ]);
    const deckB = await prepareSyntheticPptxInDataDir(dataDir, [
      { title: 'DeckB Slide 1', clickGroups: 0 },
    ]);

    const manifests = new Map<string, PptxPackageManifest>([
      [deckA.packageId, deckA.manifest],
      [deckB.packageId, deckB.manifest],
    ]);

    const presentation: Presentation = {
      id: 'pres-mixed',
      title: 'Mixta',
      background: '',
      mode: 'trilingual',
      fontScale: 1,
      slides: [
        { id: 'intro', label: 'Intro', lines: ['Hola', '-', '-'] },
        {
          id: 'pptx-a1',
          label: 'PPTX A1',
          lines: [],
          type: 'pptx',
          pptx: {
            packageId: deckA.packageId,
            range: {
              first: { pageIndex: 0, completedGroups: 0 },
              last: { pageIndex: 1, completedGroups: 0 },
            },
            excludedStops: [],
            playback: 'manual',
            background: { mode: 'none' },
          },
        },
        {
          id: 'pptx-a2',
          label: 'PPTX A2',
          lines: [],
          type: 'pptx',
          pptx: {
            packageId: deckA.packageId,
            range: {
              first: { pageIndex: 1, completedGroups: 1 },
              last: { pageIndex: 1, completedGroups: 1 },
            },
            excludedStops: [],
            playback: 'manual',
            background: { mode: 'none' },
          },
        },
        { id: 'mid-normal', label: 'Gap', lines: ['Separador', '-', '-'] },
        {
          id: 'pptx-b1',
          label: 'PPTX B1',
          lines: [],
          type: 'pptx',
          pptx: {
            packageId: deckB.packageId,
            range: {
              first: { pageIndex: 0, completedGroups: 0 },
              last: { pageIndex: 0, completedGroups: 0 },
            },
            excludedStops: [],
            playback: 'manual',
            background: { mode: 'none' },
          },
        },
      ],
    };

    const clientSteps = generateClientSteps(presentation, manifests);
    const serverSteps = generateServerSteps(presentation, manifests);
    expect(clientSteps).toEqual(serverSteps);
    expect(clientSteps).toHaveLength(7);
    expect(clientSteps[1]).toEqual({
      type: 'pptx',
      slideIndex: 1,
      packageId: deckA.packageId,
      stop: { pageIndex: 0, completedGroups: 0 },
    });
    expect(clientSteps[3]).toEqual({
      type: 'pptx',
      slideIndex: 1,
      packageId: deckA.packageId,
      stop: { pageIndex: 1, completedGroups: 0 },
    });
    expect(clientSteps[4]).toEqual({
      type: 'pptx',
      slideIndex: 2,
      packageId: deckA.packageId,
      stop: { pageIndex: 1, completedGroups: 1 },
    });

    let idSeq = 0;
    const metadata = {
      pptxManifests: manifests,
      createId: () => `id-${++idSeq}`,
    };

    let res = reduceProjectionCommand(undefined, {
      command: 'SELECT_PRESENTATION_AND_SLIDE',
      presentation,
      slideIndex: 1,
      direction: 'forward',
    }, metadata);
    expect(res.ok).toBe(true);
    const firstInstanceId = res.state.pptxState.instanceId;
    const firstOpId = res.state.pptxState.operationId;
    expect(res.state.stepIndex).toBe(1);
    expect(res.state.pptxState.stop).toEqual({ pageIndex: 0, completedGroups: 0 });

    // Next stop within block preserves instanceId and increments operationId
    res = reduceProjectionCommand(res.state, createSelectStepCommand(presentation, clientSteps, 2), metadata);
    expect(res.ok).toBe(true);
    expect(res.state.stepIndex).toBe(2);
    expect(res.state.pptxState.instanceId).toBe(firstInstanceId);
    expect(res.state.pptxState.operationId).not.toBe(firstOpId);
    expect(res.state.pptxState.stop).toEqual({ pageIndex: 0, completedGroups: 1 });

    // Contiguous compatible block of the same packageId preserves instanceId
    res = reduceProjectionCommand(res.state, createSelectStepCommand(presentation, clientSteps, 4), metadata);
    expect(res.ok).toBe(true);
    expect(res.state.slideIndex).toBe(2);
    expect(res.state.pptxState.slideId).toBe('pptx-a2');
    expect(res.state.pptxState.instanceId).toBe(firstInstanceId);
    expect(res.state.pptxState.stop).toEqual({ pageIndex: 1, completedGroups: 1 });

    // Stale/wrong pptxTarget MUST be rejected cleanly without mutating canonical state
    const snapshotBeforeReject = structuredClone(res.state);
    const staleRes = reduceProjectionCommand(res.state, {
      command: 'SELECT_STEP',
      stepIndex: 2,
      pptxTarget: {
        presentationId: 'pres-mixed',
        slideId: 'pptx-a1',
        packageId: deckA.packageId,
        stop: { pageIndex: 0, completedGroups: 0 }, // does not match step 2 stop 0:1
      },
    }, metadata);
    expect(staleRes.ok).toBe(false);
    expect(staleRes.error).toContain('guard mismatch');
    expect(res.state).toEqual(snapshotBeforeReject);

    // Missing pptxTarget when targeting a PPTX step MUST be rejected
    const missingGuardRes = reduceProjectionCommand(res.state, {
      command: 'SELECT_STEP',
      stepIndex: 2,
    }, metadata);
    expect(missingGuardRes.ok).toBe(false);
    expect(missingGuardRes.error).toContain('selection guard is required');

    // Leaving to normal slide clears pptxState
    const gapStepIdx = clientSteps.findIndex((s) => s.slideIndex === 3);
    expect(gapStepIdx).toBeGreaterThanOrEqual(0);
    res = reduceProjectionCommand(res.state, { command: 'SELECT_STEP', stepIndex: gapStepIdx }, metadata);
    expect(res.ok).toBe(true);
    expect(res.state.pptxState).toBeNull();

    // Entering deckB creates new instanceId
    const bStepIdx = clientSteps.findIndex((s) => s.slideIndex === 4);
    res = reduceProjectionCommand(
      res.state,
      createSelectStepCommand(presentation, clientSteps, bStepIdx),
      metadata,
    );
    expect(res.ok).toBe(true);
    expect(res.state.pptxState.packageId).toBe(deckB.packageId);
    expect(res.state.pptxState.instanceId).not.toBe(firstInstanceId);

    // RESET_STATE clears pptxState cleanly
    res = reduceProjectionCommand(res.state, { command: 'RESET_STATE', clearSession: true }, metadata);
    expect(res.ok).toBe(true);
    expect(res.state.pptxState).toBeNull();
  });
});
