import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Presentation, Slide } from '../src/types/presentation';
import type { PptxPackageManifest } from '../src/types/pptx';
import { prepareSyntheticPptxInDataDir } from './helpers/pptxTestFixtures';
import {
  extractPptxPage,
  resizePptxRange,
  selectOnlyPptxPage,
  splitPptxSlide,
  togglePptxPage,
  togglePptxStop,
  ungroupPptxSlide,
} from '../src/utils/pptxAuthoring';
import { generatePresentationSteps as clientSteps } from '../src/utils/navigationUtils';
import { generatePresentationSteps as serverSteps, reduceProjectionCommand } from '../server/projection-state-reducer.mjs';
import { buildLocalPptxProjectionState, createSelectStepCommand } from '../src/utils/pptxNavigation';
import { checkPptxBlockCompatibility as clientCompat, validatePptxBlockDataValue as clientValidate } from '../src/utils/pptxValidation';
import { checkPptxBlockCompatibility as serverCompat, validatePptxBlockDataValue as serverValidate } from '../server/pptx/contract.mjs';
import { validatePresentationList } from '../src/utils/validation';
import { validatePresentationsPayload } from '../server/content-validation.mjs';
import { normalizePresentation } from '../src/utils/normalizePresentation';

let dir: string;
let manifest: PptxPackageManifest;
let slide: Slide;
const presentation = (slides: Slide[]): Presentation => ({ id: 'p3', title: 'P3', background: '', mode: 'trilingual', fontScale: 1, slides });
const maps = () => new Map([[manifest.packageId, manifest]]);
const expanded = (slides: Slide[]) => clientSteps(presentation(slides), maps());

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sefer-p3-authoring-'));
  manifest = (await prepareSyntheticPptxInDataDir(dir, [{ title: 'A', clickGroups: 4 }, { title: 'B', clickGroups: 2 }])).manifest;
  slide = { id: 's', type: 'pptx', label: 'PPTX', lines: [], pptx: { packageId: manifest.packageId, range: { first: manifest.stops[0], last: manifest.stops.at(-1)! }, excludedStops: [], playback: 'manual', background: { mode: 'none' } } };
});
afterAll(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

describe('P3 native ranges and exclusions', () => {
  it('filters destinations without renumbering accumulated native groups and round-trips unchanged', () => {
    const edited: Slide = { ...slide, pptx: { ...slide.pptx!, excludedStops: [manifest.stops[1], manifest.stops[3]] } };
    const p = normalizePresentation(presentation([edited]));
    const json = JSON.parse(JSON.stringify([p]));
    expect(validatePresentationList(json).ok).toBe(true);
    expect(validatePresentationsPayload(json).ok).toBe(true);
    expect(json[0].slides[0].pptx).toEqual(edited.pptx);
    const steps = clientSteps(p, maps());
    expect(steps).toEqual(serverSteps(p, maps()));
    expect(steps.filter((s) => s.type === 'pptx').map((s) => s.stop)).toEqual(manifest.stops.filter((_, i) => i !== 1 && i !== 3));
    expect(steps[1]).toMatchObject({ stop: { pageIndex: 0, completedGroups: 2 } });
  });

  it.each(['first', 'last', 'outside', 'duplicate', 'malformed', 'missing-native'] as const)('rejects %s exclusions at the appropriate boundary with parity', (kind) => {
    const b = structuredClone(slide.pptx!);
    if (kind === 'first') b.excludedStops = [b.range.first];
    if (kind === 'last') b.excludedStops = [b.range.last];
    if (kind === 'outside') b.excludedStops = [{ pageIndex: 3, completedGroups: 0 }];
    if (kind === 'duplicate') b.excludedStops = [manifest.stops[1], manifest.stops[1]];
    if (kind === 'malformed') b.excludedStops = [{ pageIndex: 0, completedGroups: -1 }];
    if (kind === 'missing-native') b.excludedStops = [{ pageIndex: 0, completedGroups: 99 }];
    const a: string[] = [], z: string[] = [];
    expect(clientValidate(b, 'pptx', a)).toBe(serverValidate(b, 'pptx', z));
    expect(a).toEqual(z);
    if (kind === 'missing-native') expect(a).toEqual([]);
    else expect(a.length).toBeGreaterThan(0);
    expect(clientCompat(b, manifest).ok).toBe(false);
    expect(serverCompat(b, manifest)).toEqual(clientCompat(b, manifest));
    expect(expanded([{ ...slide, pptx: b }])).toEqual([]);
    expect(serverSteps(presentation([{ ...slide, pptx: b }]), maps())).toEqual([]);
  });

  it('resizes inclusive ranges, discards exclusions that become endpoints, and rejects non-native endpoints', () => {
    const b = { ...slide.pptx!, excludedStops: [manifest.stops[1], manifest.stops[3]] };
    const next = resizePptxRange(b, manifest.stops[1], manifest.stops[4], manifest);
    expect(next.excludedStops).toEqual([manifest.stops[3]]);
    expect(next.range.first).toEqual(manifest.stops[1]);
    expect(b.excludedStops).toHaveLength(2);
    expect(() => resizePptxRange(b, manifest.stops[4], manifest.stops[0], manifest)).toThrow();
    expect(() => resizePptxRange(b, { pageIndex: 0, completedGroups: 99 }, manifest.stops.at(-1)!, manifest)).toThrow();
  });

  it.each([false, true])('splits without copying packages, duplicating or reintroducing selected stops (excluded cut: %s)', (gap) => {
    const original = { ...slide, pptx: { ...slide.pptx!, excludedStops: gap ? [manifest.stops[1], manifest.stops[3]] : [] } };
    const snapshot = structuredClone(original);
    const parts = splitPptxSlide(original, manifest.stops[2], manifest, 's-new');
    expect(parts.map((s) => s.id)).toEqual(['s', 's-new']);
    expect(parts.every((s) => s.pptx!.packageId === manifest.packageId)).toBe(true);
    expect(parts.every((s) => clientCompat(s.pptx!, manifest).ok)).toBe(true);
    expect(expanded(parts).map((s) => s.type === 'pptx' && s.stop)).toEqual(expanded([original]).map((s) => s.type === 'pptx' && s.stop));
    expect(original).toEqual(snapshot);
    expect(parts[0].pptx!.range.last).toEqual(manifest.stops[gap ? 0 : 1]);
    expect(() => splitPptxSlide(original, manifest.stops[0], manifest, 'x')).toThrow();
    expect(() => splitPptxSlide(original, manifest.stops[2], manifest, original.id)).toThrow();
  });

  it('toggles arbitrary pages including endpoints, selects single pages, ungroups, and extracts pages', () => {
    // Toggle off the first page (page 0) -> range automatically advances to page 1
    const withoutFirst = togglePptxPage(slide.pptx!, 0, manifest);
    expect(withoutFirst.range.first.pageIndex).toBe(1);
    expect(clientCompat(withoutFirst, manifest).ok).toBe(true);

    // Toggle back page 0 -> restores page 0 stops
    const restored = togglePptxPage(withoutFirst, 0, manifest);
    expect(restored.range.first).toEqual(manifest.stops[0]);
    expect(clientCompat(restored, manifest).ok).toBe(true);

    // Toggle individual stop inside page 0
    const toggledStop = togglePptxStop(slide.pptx!, manifest.stops[1], manifest);
    expect(toggledStop.excludedStops).toContainEqual(manifest.stops[1]);

    // Select only page 1
    const onlyPage1 = selectOnlyPptxPage(slide.pptx!, 1, manifest);
    expect(onlyPage1.range.first.pageIndex).toBe(1);
    expect(onlyPage1.range.last.pageIndex).toBe(1);

    // Ungroup into independent page slides
    let seq = 0;
    const ungrouped = ungroupPptxSlide(slide, manifest, () => `ungrouped-${++seq}`);
    expect(ungrouped).toHaveLength(2);
    expect(ungrouped[0].id).toBe(slide.id);
    expect(ungrouped[1].id).toBe('ungrouped-1');
    expect(ungrouped[0].pptx!.range.first.pageIndex).toBe(0);
    expect(ungrouped[0].pptx!.range.last.pageIndex).toBe(0);
    expect(ungrouped[1].pptx!.range.first.pageIndex).toBe(1);
    expect(ungrouped[1].pptx!.range.last.pageIndex).toBe(1);

    // Extract page 1 from full deck
    let extSeq = 0;
    const extracted = extractPptxPage(slide, 1, manifest, () => `ext-${++extSeq}`);
    expect(extracted).toHaveLength(2);
    expect(extracted[0].pptx!.range.last.pageIndex).toBe(0);
    expect(extracted[1].pptx!.range.first.pageIndex).toBe(1);
  });
});

describe('P3 projection continuity and context guards', () => {
  it('starts another instance across presentations even when slide IDs and package are identical', () => {
    const p = presentation([slide]);
    const other = { ...p, id: 'other-presentation' };
    const metadata = { pptxManifests: maps() };
    const first = reduceProjectionCommand(undefined, { command: 'SELECT_PRESENTATION_AND_SLIDE', presentation: p, slideIndex: 0 }, metadata);
    expect(first.ok).toBe(true);
    const next = reduceProjectionCommand(first.state, { command: 'SELECT_PRESENTATION_AND_SLIDE', presentation: other, slideIndex: 0 }, metadata);
    const local = buildLocalPptxProjectionState(first.state.pptxState, other, 0, 0, slide.pptx!.range.first, maps(), p.id)!;
    expect(next.ok).toBe(true);
    expect(next.state.pptxState.instanceId).not.toBe(first.state.pptxState.instanceId);
    expect(local.instanceId).not.toBe(first.state.pptxState.instanceId);
  });
  it.each(['adjacent', 'gap', 'overlap', 'normal-between'] as const)('handles %s forward/backward identically on server and local client', (kind) => {
    const left = { ...slide, pptx: resizePptxRange(slide.pptx!, manifest.stops[0], manifest.stops[1], manifest) };
    const right = { ...slide, id: 'right', pptx: resizePptxRange(slide.pptx!, manifest.stops[kind === 'gap' ? 3 : kind === 'overlap' ? 1 : 2], manifest.stops.at(-1)!, manifest) };
    const p = presentation(kind === 'normal-between' ? [left, { id: 'normal', label: '', lines: ['Normal'] }, right] : [left, right]);
    const steps = clientSteps(p, maps());
    const targetIndex = p.slides.length - 1;
    const forward = steps.findIndex((s) => s.slideIndex === targetIndex);
    const metadata = { pptxManifests: maps() };
    let res = reduceProjectionCommand(undefined, { command: 'SELECT_PRESENTATION_AND_SLIDE', presentation: p, slideIndex: 0 }, metadata);
    expect(res.ok).toBe(true);
    const first = res.state.pptxState;
    const local = buildLocalPptxProjectionState(first, p, 0, targetIndex, right.pptx.range.first, maps(), p.id)!;
    res = reduceProjectionCommand(res.state, createSelectStepCommand(p, steps, forward), metadata);
    expect(res.ok).toBe(true);
    expect(res.state.pptxState.instanceId === first.instanceId).toBe(kind === 'adjacent');
    expect(local.instanceId === first.instanceId).toBe(kind === 'adjacent');
    const second = res.state.pptxState;
    const back = buildLocalPptxProjectionState(second, p, targetIndex, 0, left.pptx.range.first, maps(), p.id)!;
    res = reduceProjectionCommand(res.state, createSelectStepCommand(p, steps, 0), metadata);
    expect(res.ok).toBe(true);
    expect(res.state.pptxState.instanceId === second.instanceId).toBe(kind === 'adjacent');
    expect(back.instanceId === second.instanceId).toBe(kind === 'adjacent');
  });

  it('rejects a formerly valid destination after filtering; direct seek keeps the native accumulated coordinate', () => {
    const p = presentation([{ ...slide, pptx: { ...slide.pptx!, excludedStops: [manifest.stops[1]] } }]);
    const steps = clientSteps(p, maps());
    const metadata = { pptxManifests: maps() };
    let res = reduceProjectionCommand(undefined, { command: 'SELECT_PRESENTATION_AND_SLIDE', presentation: p, slideIndex: 0 }, metadata);
    const snapshot = structuredClone(res.state);
    const stale = createSelectStepCommand(presentation([slide]), expanded([slide]), 1);
    const denied = reduceProjectionCommand(res.state, stale, metadata);
    expect(denied.ok).toBe(false);
    expect(res.state).toEqual(snapshot);
    res = reduceProjectionCommand(res.state, createSelectStepCommand(p, steps, 1), metadata);
    expect(res.ok).toBe(true);
    expect(res.state.pptxState.stop).toEqual({ pageIndex: 0, completedGroups: 2 });
    expect(res.state.pptxState.transport).toBeNull();
  });
});
