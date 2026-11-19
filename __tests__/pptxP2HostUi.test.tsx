// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Presentation, Slide } from '../src/types/presentation';
import type { PptxPackageManifest, PptxProjectionState } from '../src/types/pptx';
import PptxSlideHost from '../src/features/pptx/PptxSlideHost';
import SlideVisualizer from '../src/components/shared/SlideVisualizer';
import { PresentationEditor } from '../src/components/control/PresentationEditor';
import type { PptxPackageCatalogResult, PptxPackageSummary } from '../src/features/pptx/pptxPackagesApi';
import { computeManifestPackageId, PPTX_PREPARER_VERSION, sha256Hex, validatePptxManifest } from '../modules/pptx/manifest.mjs';

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const ENGINE_REV = 'c8a96ebef4516e9d483c0bc54c61a3245c15aeb4';

const makeManifest = (): PptxPackageManifest => {
  const manifest: PptxPackageManifest = {
  schemaVersion: 1,
  packageId: '',
  sourceSha256: 'd'.repeat(64),
  entryPath: 'index.html',
  viewport: { widthPx: 1280, heightPx: 720 },
  pages: [
    { pageIndex: 0, nativeGroupCount: 1 },
    { pageIndex: 1, nativeGroupCount: 1 },
  ],
  stops: [
    { pageIndex: 0, completedGroups: 0 },
    { pageIndex: 0, completedGroups: 1 },
    { pageIndex: 1, completedGroups: 0 },
    { pageIndex: 1, completedGroups: 1 },
  ],
  resources: [],
  files: [{ path: 'index.html', sha256: sha256Hex('fixture'), byteLength: 7 }],
  capabilities: { manual: true, timed: false, pause: 'after-motion', recovery: 'stable-exact-intermediate-limited' },
  diagnostics: [],
  timing: null,
  audio: [],
  preparation: {
    preparerVersion: PPTX_PREPARER_VERSION,
    engineRevision: ENGINE_REV,
    profileSha256: 'f'.repeat(64),
  },
  };
  manifest.packageId = computeManifestPackageId(manifest);
  return manifest;
};
const PKG_ID = makeManifest().packageId;

const makePptxSlide = (): Slide => ({
  id: 'slide-pptx-ui',
  label: 'PPTX 1',
  lines: [],
  type: 'pptx',
  pptx: {
    packageId: PKG_ID,
    range: {
      first: { pageIndex: 0, completedGroups: 0 },
      last: { pageIndex: 1, completedGroups: 1 },
    },
    excludedStops: [],
    playback: 'manual',
    background: { mode: 'none' },
  },
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('P2 PptxSlideHost, SlideVisualizer, and minimal Editor UI', () => {
  it('uses a UI fixture that satisfies the real manifest contract', () => {
    expect(validatePptxManifest(makeManifest())).toEqual({ ok: true, errors: [] });
  });

  it('applies the timed snapshot in the host and mutes, resumes and cleans up audio locally', async () => {
    const manifest = makeManifest();
    const [first, last] = manifest.stops;
    const sha256 = sha256Hex('test audio');
    manifest.pages = manifest.pages.slice(0, 1);
    manifest.stops = [first, last];
    manifest.capabilities.timed = true;
    manifest.resources = [{ sha256, url: `/pptx/assets/${sha256}.wav`, mediaType: 'audio/wav', byteLength: 10, sourceSha256: sha256, transform: 'original' }];
    manifest.audio = [{ occurrenceId: 'audio', resourceSha256: sha256, role: 'background', pageIndex: 0, nativeCueId: 'fixture', volume: 0.6,
      timing: { startMs: 0, endMs: 1500, resourceOffsetMs: 100 } }];
    manifest.timing = {
      durationMs: 1500,
      stops: [{ stop: first, positionMs: 0 }, { stop: last, positionMs: 1000 }],
      motions: [
        { target: first, phase: 'transition', nativeGroupIndex: null, originalStartMs: 0, effectiveStartMs: 0, durationMs: 0 },
        { target: last, phase: 'group', nativeGroupIndex: 0, originalStartMs: 500, effectiveStartMs: 500, durationMs: 500 },
      ],
    };
    manifest.packageId = computeManifestPackageId(manifest);
    expect(validatePptxManifest(manifest).ok).toBe(true);
    const slide: Slide = { ...makePptxSlide(), pptx: { packageId: manifest.packageId, range: { first, last },
      excludedStops: [], playback: 'timed', background: { mode: 'linked', occurrenceId: 'audio' } } };
    const state: PptxProjectionState = {
      instanceId: 'timed', operationId: 'play', slideId: slide.id, packageId: manifest.packageId, stop: first,
      transport: { timelineId: 'timed', status: 'playing', version: 1, basePositionSec: 0, baseServerTimeMs: 10000, endPositionSec: 1.5, endStop: last, pendingPause: null },
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(manifest))));
    const audio = {
      paused: true, currentTime: 0, volume: 1,
      play: vi.fn(async () => { audio.paused = false; }),
      pause: vi.fn(() => { audio.paused = true; }),
      removeAttribute: vi.fn(), load: vi.fn(),
    };
    const Audio = vi.fn(function () { return audio; });
    vi.stubGlobal('Audio', Audio);
    const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame');
    let now = 10200;
    const { container, unmount } = render(<PptxSlideHost slide={slide} pptxState={state} requireProjectionState serverNow={() => now} />);
    const iframe = await waitFor(() => {
      const frame = container.querySelector('iframe');
      expect(frame).not.toBeNull();
      return frame!;
    });
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = '<div class="pp-deck"></div>';
    const player = {
      destroy: vi.fn(), seek: vi.fn(), previewTransition: vi.fn(), renderTransition: vi.fn(), render: vi.fn(),
      runCommands: vi.fn(), onStepComplete: vi.fn(), scheduleAdvance: vi.fn(), loop: vi.fn(),
    };
    Object.defineProperty(iframe, 'contentDocument', { configurable: true, value: doc });
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: { pptxPlayer: player } });
    fireEvent.load(iframe);
    await waitFor(() => expect(audio.play).toHaveBeenCalledOnce());
    expect(audio.currentTime).toBeCloseTo(0.3);
    now = 10300;
    fireEvent.click(screen.getByRole('button', { name: 'Silenciar audio PPTX' }));
    expect(audio.paused).toBe(true);
    now = 10475;
    fireEvent.click(screen.getByRole('button', { name: 'Activar audio PPTX' }));
    await waitFor(() => expect(audio.paused).toBe(false));
    expect(audio.currentTime).toBeCloseTo(0.575);
    expect(Audio).toHaveBeenCalledOnce();
    expect(container.querySelector('iframe')).toBe(iframe);
    cancelFrame.mockClear();
    unmount();
    expect(cancelFrame).toHaveBeenCalledOnce();
    expect(audio.removeAttribute).toHaveBeenCalledWith('src');
    expect(audio.paused).toBe(true);
  });
  it('hardens passive iframe runtime, calls seek(pageIndex, completedGroups) without reload, and mutes native media', async () => {
    const manifest = makeManifest();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const slide = makePptxSlide();
    slide.pptx!.range.last = { pageIndex: 1, completedGroups: 0 };
    const state1: PptxProjectionState = {
      instanceId: 'inst-ui-1',
      operationId: 'op-1',
      slideId: slide.id,
      packageId: PKG_ID,
      stop: { pageIndex: 0, completedGroups: 1 },
      transport: null,
    };

    const { container, rerender } = render(
      React.createElement(PptxSlideHost, {
        slide,
        pptxState: state1,
        requireProjectionState: true,
      }),
    );

    const iframe = await waitFor(() => {
      const el = container.querySelector('iframe');
      expect(el).not.toBeNull();
      return el as HTMLIFrameElement;
    });

    const destroy = vi.fn();
    const seek = vi.fn();
    const fit = vi.fn();
    const stopSounds = vi.fn();

    const doc = document.implementation.createHTMLDocument('pptx-inner');
    const deck = doc.createElement('div');
    deck.className = 'pp-deck';
    const audio = doc.createElement('audio');
    const audioPause = vi.spyOn(audio, 'pause').mockImplementation(() => {});
    const video = doc.createElement('video');
    const videoPause = vi.spyOn(video, 'pause').mockImplementation(() => {});
    deck.appendChild(audio);
    deck.appendChild(video);
    doc.body.appendChild(deck);

    Object.defineProperty(iframe, 'contentDocument', { configurable: true, value: doc });
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: { pptxPlayer: { destroy, seek, fit, stopSounds } },
    });

    fireEvent.load(iframe);

    await waitFor(() => {
      const host = container.querySelector('[data-pptx-host="true"]');
      expect(host?.getAttribute('data-pptx-status')).toBe('ready');
    });

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(seek).toHaveBeenCalledWith(0, 1);
    expect(fit).toHaveBeenCalled();
    expect(stopSounds).toHaveBeenCalled();
    expect(audio.muted).toBe(true);
    expect(video.muted).toBe(true);
    expect(audioPause).toHaveBeenCalled();
    expect(videoPause).toHaveBeenCalled();

    // Subsequent step with same instanceId reuses iframe and seeks to new stop
    const state2: PptxProjectionState = {
      ...state1,
      operationId: 'op-2',
      stop: { pageIndex: 1, completedGroups: 0 },
    };
    rerender(
      React.createElement(PptxSlideHost, {
        slide,
        pptxState: state2,
        requireProjectionState: true,
      }),
    );

    await waitFor(() => {
      expect(seek).toHaveBeenCalledWith(1, 0);
    });
    expect(container.querySelector('iframe')).toBe(iframe);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // A contiguous block of the same instance retains the iframe/runtime.
    const contiguous = { ...slide, id: 'next-block', pptx: { ...slide.pptx!, range: { first: { pageIndex: 1, completedGroups: 1 }, last: { pageIndex: 1, completedGroups: 1 } } } };
    const nextState = { ...state2, slideId: contiguous.id, operationId: 'op-3', stop: { pageIndex: 1, completedGroups: 1 } };
    rerender(React.createElement(PptxSlideHost, { slide: contiguous, pptxState: nextState, requireProjectionState: true }));
    await waitFor(() => expect(seek).toHaveBeenLastCalledWith(1, 1));
    expect(container.querySelector('iframe')).toBe(iframe);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A failed frame must not poison later instances of the same package.
    seek.mockImplementation(() => { throw new Error('Runtime failure'); });
    rerender(React.createElement(PptxSlideHost, { slide: contiguous, pptxState: { ...nextState, operationId: 'failed-seek' }, requireProjectionState: true }));
    await waitFor(() => expect(container.querySelector('iframe')).toBeNull());
    seek.mockImplementation(() => {});
    rerender(React.createElement(PptxSlideHost, { slide: contiguous, pptxState: { ...nextState, instanceId: 'recovered', operationId: 'op-5' }, requireProjectionState: true }));
    const recoveredFrame = await waitFor(() => {
      expect(container.querySelector('iframe')).not.toBeNull();
      return container.querySelector('iframe')!;
    });
    Object.defineProperty(recoveredFrame, 'contentDocument', { configurable: true, value: doc });
    Object.defineProperty(recoveredFrame, 'contentWindow', { configurable: true, value: { pptxPlayer: { destroy, seek, fit, stopSounds } } });
    fireEvent.load(recoveredFrame);
    await waitFor(() => expect(container.querySelector('[data-pptx-status="ready"]')).not.toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Explicitly starting a new instance replaces the frame even for the same package.
    rerender(React.createElement(PptxSlideHost, { slide: contiguous, pptxState: { ...nextState, instanceId: 'different', operationId: 'op-4' }, requireProjectionState: true }));
    await waitFor(() => expect(container.querySelector('iframe')).not.toBe(recoveredFrame));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('displays clear error states when package is missing, unavailable, incompatible, or runtime is broken', async () => {
    const slide = makePptxSlide();

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'PPTX_PACKAGE_NOT_FOUND', error: 'No encontrado' }), {
          status: 404,
        }),
      ),
    );
    const missingRender = render(
      React.createElement(PptxSlideHost, {
        slide,
        pptxState: {
          instanceId: 'i',
          operationId: 'o',
          slideId: slide.id,
          packageId: PKG_ID,
          stop: { pageIndex: 0, completedGroups: 0 },
          transport: null,
        },
        requireProjectionState: true,
      }),
    );
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Paquete PPTX ausente');
    });
    missingRender.unmount();

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'PPTX_MODULE_UNAVAILABLE', error: 'Módulo no instalado' }), {
          status: 503,
        }),
      ),
    );
    const unavailableRender = render(
      React.createElement(PptxSlideHost, {
        slide,
        isPreview: true,
      }),
    );
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Módulo PPTX no disponible');
    });
    unavailableRender.unmount();

    // Missing projection state when required fails closed cleanly even if manifest succeeds
    const manifest = makeManifest();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    render(
      React.createElement(PptxSlideHost, {
        slide,
        pptxState: null,
        requireProjectionState: true,
      }),
    );
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Estado PPTX no sincronizado');
    });
  });

  it('renders muted preview in SlideVisualizer and supports minimal manual PPTX block insertion in PresentationEditor', async () => {
    const manifest = makeManifest();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    const slide = makePptxSlide();
    render(
      React.createElement(SlideVisualizer, {
        slide,
        appMode: 'slides',
        scriptureState: null,
      }),
    );
    expect(screen.queryByText(/No hay diapositiva o versículo proyectado/i)).toBeNull();

    cleanup();

    const pkgSummary: PptxPackageSummary = {
      packageId: PKG_ID,
      sourceSha256: manifest.sourceSha256,
      entryPath: 'index.html',
      viewport: manifest.viewport,
      pageCount: 2,
      stopCount: 4,
      firstStop: manifest.stops[0],
      lastStop: manifest.stops[3],
      capabilities: manifest.capabilities,
      diagnostics: manifest.diagnostics,
      preparation: manifest.preparation,
    };
    const pptxCatalog: PptxPackageCatalogResult = {
      available: true,
      status: 'AVAILABLE',
      reason: null,
      message: null,
      packages: [pkgSummary],
      errors: [],
    };
    const handleAddPptxSlide = vi.fn();
    const setSlidesMock = vi.fn();
    const dummyPres: Presentation = {
      id: 'pres-ed',
      title: 'Editor Demo',
      background: '',
      mode: 'standard',
      fontScale: 1,
      slides: [{ id: 'slide-title', label: 'Título', lines: ['Hola', '-', '-'] }, slide],
    };

    render(
      React.createElement(PresentationEditor, {
        id: 'pres-ed',
        title: 'Editor Demo',
        setTitle: vi.fn(),
        bg: '',
        setBg: vi.fn(),
        tags: [],
        setTags: vi.fn(),
        availableTags: [],
        backgrounds: [],
        slides: dummyPres.slides,
        setSlides: setSlidesMock,
        mode: 'standard',
        fontScale: 1,
        setFontScale: vi.fn(),
        isTableMode: true,
        setEditorMode: vi.fn(),
        currentPresentation: dummyPres,
        currentSlideIndex: 0,
        videoState: null,
        videoDurations: {},
        expandedRows: {},
        setExpandedRows: vi.fn(),
        standardText: '',
        setStandardText: vi.fn(),
        hebText: '',
        setHebText: vi.fn(),
        transText: '',
        setTransText: vi.fn(),
        traText: '',
        setTraText: vi.fn(),
        textareaClass: '',
        handleModeChange: vi.fn(),
        toggleEditMode: vi.fn(),
        handleSave: vi.fn(),
        handleTransliterateAllTable: vi.fn(),
        getScriptureRangeRootIndex: () => -1,
        getScriptureRangeEndIndex: (i) => i,
        isScriptureRangeRoot: () => false,
        parseSlides: () => dummyPres.slides,
        onSelectPresentation: vi.fn(),
        handleUpdateLabel: vi.fn(),
        handleUpdateScriptureVerseBackground: vi.fn(),
        handleUpdateScriptureSlide: vi.fn(),
        handleUpdateVideoParams: vi.fn(),
        handleUpdateImagePresenterNav: vi.fn(),
        handleUpdateQuizData: vi.fn(),
        handleUpdateLine: vi.fn(),
        handleUpdateSlideBg: vi.fn(),
        handleTransliterateRow: vi.fn(),
        handleMoveUp: vi.fn(),
        handleMoveDown: vi.fn(),
        handleDeleteSlide: vi.fn(),
        handleChangeSlideType: vi.fn(),
        handleAddSlide: vi.fn(),
        handleAddMediaSlide: vi.fn(),
        handleAddQuizSlide: vi.fn(),
        handleAddPptxSlide,
        handleTransliterate: vi.fn(),
        pptxCatalog,
        pptxManifests: new Map([[PKG_ID, manifest]]),
      }),
    );

    expect(screen.getByText(/Bloque PPTX \(manual\)/i)).toBeTruthy();
    expect(screen.getByText(/Verificado · 2 diapositivas · 4 paradas/i)).toBeTruthy();

    fireEvent.click(screen.getByTitle('Añadir bloque PPTX manual'));
    expect(handleAddPptxSlide).toHaveBeenCalledWith(pkgSummary);
    // LAN HTTP may not expose crypto.randomUUID; splitting still uses the existing ID helper.
    vi.stubGlobal('crypto', {});
    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dividir antes de esta parada' }));
    expect(setSlidesMock).toHaveBeenCalledOnce();
    const updater = setSlidesMock.mock.calls[0][0];
    const splitSlides = updater(dummyPres.slides);
    expect(splitSlides).toHaveLength(3);
    expect(splitSlides[1].id).not.toBe(splitSlides[2].id);
    expect(splitSlides[1].pptx.packageId).toBe(splitSlides[2].pptx.packageId);
    expect(updater(dummyPres.slides)).toEqual(splitSlides);
  });
});
