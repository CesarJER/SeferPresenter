import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import type { PptxMotion, PptxPackageManifest, PptxStop, PptxTransportState } from '../src/types/pptx';
import type { Presentation, Slide } from '../src/types/presentation';
import { advancePptxTransport, generatePresentationSteps, reduceProjectionCommand } from '../server/projection-state-reducer.mjs';
import { pptxPausePosition } from '../server/pptx/transport.mjs';
import { validatePptxProjectionStateValue } from '../src/utils/pptxValidation';
import { createPptxOccurrenceAudio, createTimedPptxVisual, didSeekPptx, timedPositionMs, type NativeTimedPlayer } from '../src/features/pptx/pptxTimedPlayer';
import { prepareSyntheticPptxInDataDir } from './helpers/pptxTestFixtures';

const stop = (pageIndex: number, completedGroups: number): PptxStop => ({ pageIndex, completedGroups });
const start = stop(0, 1), chain = stop(0, 3), excluded = stop(0, 4), entry = stop(1, 0), last = stop(1, 1);
const id = 'e'.repeat(64);
const group = (pageIndex: number, nativeGroupIndex: number, startMs: number, durationMs: number): PptxMotion => ({
  target: stop(pageIndex, nativeGroupIndex + 1), phase: 'group', nativeGroupIndex, originalStartMs: startMs, effectiveStartMs: startMs, durationMs,
});
const transition = (pageIndex: number, startMs: number, durationMs: number): PptxMotion => ({
  target: stop(pageIndex, 0), phase: 'transition', nativeGroupIndex: null, originalStartMs: startMs, effectiveStartMs: startMs, durationMs,
});
const timing = {
  durationMs: 5000,
  stops: [start, chain, excluded, entry, last].map((target, i) => ({ stop: target, positionMs: [500, 2000, 2500, 3500, 4200][i] })),
  motions: [transition(0, 0, 0), group(0, 0, 100, 400), group(0, 1, 1200, 300), group(0, 2, 1700, 300),
    group(0, 3, 2200, 300), transition(1, 3000, 500), group(1, 0, 3700, 500)],
};
const digest = 'a'.repeat(64);
const manifest: PptxPackageManifest = {
  schemaVersion: 1, sourceSha256: digest, packageId: id, entryPath: 'index.html',
  preparation: { engineRevision: 'c8a96ebef4516e9d483c0bc54c61a3245c15aeb4', preparerVersion: '1.0.4', profileSha256: digest },
  files: [], viewport: { widthPx: 1280, heightPx: 720 }, pages: [{ pageIndex: 0, nativeGroupCount: 4 }, { pageIndex: 1, nativeGroupCount: 1 }],
  stops: timing.stops.map((item) => item.stop), timing, diagnostics: [],
  resources: [{ sha256: digest, mediaType: 'audio/wav', url: '/pptx/assets/a.wav', byteLength: 44, sourceSha256: digest, transform: 'original' }],
  capabilities: { manual: true, timed: true, pause: 'after-motion', recovery: 'stable-exact-intermediate-limited' },
  audio: [
    { occurrenceId: 'bg', role: 'background', startMs: 50, endMs: 4200, resourceOffsetMs: 100 },
    { occurrenceId: 'object-a', role: 'object', startMs: 1200, endMs: 1550, resourceOffsetMs: 200 },
    { occurrenceId: 'object-b', role: 'object', startMs: 1300, endMs: 2800, resourceOffsetMs: 0 },
  ].map(({ occurrenceId, role, startMs, endMs, resourceOffsetMs }) => ({
    occurrenceId, role: role as 'background' | 'object', resourceSha256: digest,
    pageIndex: 0, nativeCueId: occurrenceId, volume: 0.6, timing: { startMs, endMs, resourceOffsetMs },
  })),
};
const block = (id: string, first: PptxStop, lastStop: PptxStop): Slide => ({
  id, label: id, lines: [], type: 'pptx', pptx: {
    packageId: manifest.packageId, range: { first, last: lastStop },
    excludedStops: id === 'full' ? [excluded] : [], playback: 'timed', background: { mode: 'linked', occurrenceId: 'bg' },
  },
});
const presentation = (slides: Slide[]): Presentation => ({
  id: 'P4', title: 'P4', background: '', fontScale: 1, mode: 'trilingual', slides,
});
const map = new Map([[id, manifest]]);
const base = 10000;
const open = (slides = [block('full', start, last)]) =>
  reduceProjectionCommand(undefined, { command: 'SELECT_PRESENTATION_AND_SLIDE', presentation: presentation(slides), slideIndex: 0 }, { pptxManifests: map, now: base }).state;
function act(state: ReturnType<typeof open>, action: string, offset = 0) {
  return reduceProjectionCommand(state, {
    command: 'PPTX_TRANSPORT', action, instanceId: state.pptxState.instanceId, expectedVersion: state.pptxState.transport.version,
  }, { pptxManifests: map, now: base + offset });
}
const tick = (state: ReturnType<typeof open>, offset: number) => advancePptxTransport(state, { pptxManifests: map, now: base + offset });

describe('server-authoritative P4 transport', () => {
  it('uses a single anchor through preamble, pause inside an automatic chain, cancellation, and tail', () => {
    const idle = open();
    expect(idle.pptxState.transport).toMatchObject({ status: 'idle', basePositionSec: 0.5, endPositionSec: 5 });
    const playing = act(idle, 'PLAY').state;
    expect(playing.pptxState.transport).toMatchObject({ status: 'playing', basePositionSec: 0 });
    expect(pptxPausePosition(timing, 0.2, last)).toBe(0.5);
    expect(pptxPausePosition(timing, 0.8, last)).toBe(0.8);
    expect(pptxPausePosition(timing, 3.2, last)).toBe(3.5);
    const pending = act(playing, 'PAUSE', 1600).state;
    expect(pending.pptxState.transport.pendingPause).toEqual({ positionSec: 2, serverTimeMs: base + 2000 });
    expect(act(pending, 'PAUSE', 1750).state.pptxState.transport).toEqual(pending.pptxState.transport);
    expect(validatePptxProjectionStateValue(pending.pptxState, 'pptx', [])).toBe(true);
    expect(timedPositionMs(pending.pptxState.transport, base + 2400)).toBe(2000);
    const resumedBeforePause = act(pending, 'PLAY', 1700).state;
    expect(resumedBeforePause.pptxState.transport).toMatchObject({ baseServerTimeMs: base, pendingPause: null });
    const paused = tick(pending, 2200);
    expect(paused.pptxState.stop).toEqual(chain);
    expect(paused.pptxState.transport).toMatchObject({ status: 'paused', basePositionSec: 2, pendingPause: null });
    const resumed = act(paused, 'PLAY', 3000).state;
    expect(tick(resumed, 5300).pptxState.stop).toEqual(last);
    expect(tick(resumed, 5300).pptxState.transport.status).toBe('playing');
    const ended = tick(resumed, 6000);
    expect(ended.pptxState.stop).toEqual(last);
    expect(ended.pptxState.transport).toMatchObject({ status: 'ended', basePositionSec: 5 });
    expect(act(ended, 'STOP', 6100).state.pptxState).toMatchObject({ stop: start, transport: { status: 'idle', basePositionSec: 0.5 } });
  });

  it('advances automatically across consecutive blocks, preserving anchor and instance', () => {
    const playing = act(open([block('left', start, excluded), block('right', entry, last)]), 'PLAY').state;
    const crossed = tick(playing, 3500);
    expect(crossed.slideIndex).toBe(1);
    expect(crossed.pptxState).toMatchObject({ slideId: 'right', stop: entry, instanceId: playing.pptxState.instanceId });
    expect(crossed.pptxState.transport).toEqual(playing.pptxState.transport);
    expect(crossed.pptxState.operationId).toBe(playing.pptxState.operationId);
  });

  it('does not keep an old linked instance when projecting an edited copy of the same block', () => {
    const state = act(open(), 'PLAY').state;
    const edited = structuredClone(state.presentation) as Presentation;
    edited.slides[0].pptx!.background = { mode: 'independent' };
    const changed = reduceProjectionCommand(state, { command: 'SELECT_PRESENTATION_AND_SLIDE', presentation: edited, slideIndex: 0 }, { pptxManifests: map, now: base + 800 });
    expect(changed.ok).toBe(true);
    expect(changed.state.pptxState.instanceId).not.toBe(state.pptxState.instanceId);
  });

  it.each(['playing', 'paused'])('preserves %s on a seek across a native gap; rejects a superseded operation', (status) => {
    let state = act(open([block('left', start, chain), block('right', entry, last)]), 'PLAY').state;
    if (status === 'paused') state = act(state, 'PAUSE', 800).state;
    const steps = generatePresentationSteps(state.presentation, map);
    const stepIndex = steps.findIndex((step) => step.slideIndex === 1);
    const result = reduceProjectionCommand(state, { command: 'SELECT_STEP', stepIndex, pptxTarget: {
      presentationId: 'P4', slideId: 'right', packageId: id, stop: entry,
    } }, { pptxManifests: map, now: base + 900 });
    expect(result.ok).toBe(true);
    expect(result.state.pptxState.instanceId).not.toBe(state.pptxState.instanceId);
    expect(result.state.pptxState.transport).toMatchObject({ status, basePositionSec: 3.5, pendingPause: null });
    expect(reduceProjectionCommand(result.state, { command: 'PPTX_TRANSPORT', action: 'STOP', instanceId: state.pptxState.instanceId, expectedVersion: state.pptxState.transport.version }, { pptxManifests: map }).ok).toBe(false);
  });
});

describe('pinned player adapter and occurrence audio', () => {
  it('loads the prepared native runtime passively before iframe load and renders its real transition', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sefer-p4-player-'));
    let dom: JSDOM | undefined;
    try {
      const prepared = await prepareSyntheticPptxInDataDir(dir, [
        { title: 'A', advanceMs: 200 }, { title: 'B', advanceMs: 300, transitionDurationMs: 0 },
      ]);
      const html = fs.readFileSync(path.join(dir, 'public', 'pptx', 'packages', prepared.packageId, 'index.html'), 'utf8');
      // Only the just-prepared synthetic package runs scripts inside this test DOM.
      dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true });
      await new Promise<void>((resolve) => dom!.window.addEventListener('load', () => resolve(), { once: true }));
      const player = dom.window.pptxPlayer;
      expect(player).toBeDefined();
      expect(player.state().slide).toBe(0);
      expect(player.raf).toBeFalsy();
      expect(player.advTimer).toBeFalsy();
      player.destroy();
      const visual = createTimedPptxVisual(player, prepared.manifest.timing!);
      const [first, endStop] = prepared.manifest.stops;
      const transport: PptxTransportState = {
        timelineId: 'native-test', version: 1, status: 'playing', basePositionSec: 0, baseServerTimeMs: 0,
        endPositionSec: 1, endStop, pendingPause: null,
      };
      visual.render(450, transport, first, false);
      expect(player.state()).toMatchObject({ slide: 1, transition: 'fade' });
      expect(dom.window.document.querySelector('.pp-prev')).not.toBeNull();
      visual.render(700, transport, endStop, false);
      expect(player.state()).toMatchObject({ slide: 1, step: 0, transition: null });
      expect(dom.window.document.querySelector('.pp-prev')).toBeNull();
    } finally {
      dom?.window.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects a short seek even at the same server millisecond', () => {
    const before = act(open(), 'PLAY').state.pptxState.transport as PptxTransportState;
    expect(didSeekPptx(before, { ...before, version: before.version + 1, basePositionSec: 0.1 })).toBe(true);
    expect(didSeekPptx(before, { ...before, version: before.version + 1 })).toBe(false);
  });
  it('lets a normal motion run, freezes a late arrival, then settles at the same stop', () => {
    const createPlayer = (): NativeTimedPlayer => ({
      seek: vi.fn(), previewTransition: vi.fn(() => true), renderTransition: vi.fn(), render: vi.fn(),
      loop: vi.fn(), runCommands: vi.fn(), onStepComplete: vi.fn(), scheduleAdvance: vi.fn(), step: 0, stepStart: null,
      transition: { start: 100, dur: 500 },
    });
    const transport = act(open(), 'PLAY').state.pptxState.transport as PptxTransportState;
    const regular = createPlayer(), late = createPlayer();
    const visual = createTimedPptxVisual(regular, timing);
    const recovered = createTimedPptxVisual(late, timing);
    expect(visual.render(1250, transport, start, false)).toBe(false);
    expect(regular.stepStart).toBe(-50);
    expect(recovered.render(1330, transport, start, true)).toBe(true);
    recovered.render(1400, transport, start, false);
    expect(late.stepStart).toBe(-130);
    visual.render(2000, transport, chain, false);
    expect(recovered.render(2000, transport, chain, false)).toBe(false);
    expect(regular.seek).toHaveBeenLastCalledWith(0, 3);
    expect(late.seek).toHaveBeenLastCalledWith(0, 3);
    visual.render(3250, transport, excluded, false);
    expect(regular.previewTransition).toHaveBeenCalledWith(1, 0);
    expect(regular.renderTransition).toHaveBeenLastCalledWith(350);
    visual.render(3500, transport, entry, false);
    expect(regular.seek).toHaveBeenLastCalledWith(1, 0);
    // A pause exactly when another group begins leaves the pose before that group.
    visual.render(3700, transport, entry, false, false);
    expect(regular.seek).toHaveBeenLastCalledWith(1, 0);
  });

  it('keeps overlapping occurrences distinct, keeps the linked audio across pages, and skips history', () => {
    const entries: Array<ReturnType<typeof media>> = [];
    function media() {
      return {
        paused: true, currentTime: 0, volume: 1, load: vi.fn(), removeAttribute: vi.fn(),
        play: vi.fn(async function (this: { paused: boolean }) { this.paused = false; }),
        pause: vi.fn(function (this: { paused: boolean }) { this.paused = true; }),
      };
    }
    const createAudio = vi.fn(() => {
      const entry = media();
      entries.push(entry);
      return entry as unknown as HTMLAudioElement;
    });
    const audio = createPptxOccurrenceAudio(manifest, { mode: 'linked', occurrenceId: 'bg' }, vi.fn(), createAudio);
    audio.update(0, true, false);
    expect(entries).toHaveLength(0);
    audio.update(1400, true, false);
    expect(entries.map((entry) => entry.currentTime)).toEqual([1.45, 0.4, 0.1]);
    expect(createAudio.mock.calls).toHaveLength(3);
    audio.update(1450, false, false);
    expect(entries.every((entry) => entry.paused)).toBe(true);
    audio.update(3500, false, true);
    expect(entries[0].currentTime).toBe(3.55);
    expect(entries[1].removeAttribute).toHaveBeenCalledWith('src');
    expect(entries[2].removeAttribute).toHaveBeenCalledWith('src');
    audio.update(3600, true, false);
    expect(entries).toHaveLength(3);
    audio.update(4500, true, false);
    expect(entries[0].paused).toBe(true);
    expect(entries[0].removeAttribute).toHaveBeenCalledWith('src');
    audio.dispose();
    const independent = createPptxOccurrenceAudio(manifest, { mode: 'independent' }, vi.fn(), createAudio);
    independent.update(3500, true, true);
    expect(entries).toHaveLength(3);
    independent.dispose();
  });
});
