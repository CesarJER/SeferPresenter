// @vitest-environment jsdom
import React, { useState } from 'react';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Slide } from '../src/types/presentation';
import type { PptxPackageManifest } from '../src/types/pptx';
import { DEFAULT_AUDIO_STATE } from '../src/types/audio';
import MenuPopup from '../src/components/control/MenuPopup';
import { PptxBlockEditor } from '../src/features/pptx/PptxBlockEditor';
import { prepareSyntheticPptxInDataDir } from './helpers/pptxTestFixtures';

vi.mock('../src/features/pptx/LazyPptxSlideHost', () => ({
  LazyPptxSlideHost: (props) => (
    <div
      data-testid="local-preview"
      data-muted={String(props.isPreview)}
      data-stop={`${props.pptxState.stop.pageIndex}:${props.pptxState.stop.completedGroups}`}
    />
  ),
}));

let dir: string;
let manifest: PptxPackageManifest;
let slide: Slide;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sefer-p3-ui-'));
  manifest = (
    await prepareSyntheticPptxInDataDir(dir, [
      { title: 'A', clickGroups: 3 },
      { title: 'B', clickGroups: 0 },
      { title: 'C', clickGroups: 0 },
    ])
  ).manifest;
  slide = {
    id: 'edit',
    type: 'pptx',
    label: 'PPTX',
    lines: [],
    pptx: {
      packageId: manifest.packageId,
      range: { first: manifest.stops[0], last: manifest.stops.at(-1)! },
      excludedStops: [],
      playback: 'manual',
      background: { mode: 'none' },
    },
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe('P3 authoring controls', () => {
  it('adds a Presentation slide, selects a prepared PPTX package, and verifies it before saving', async () => {
    const manifestUrl = `/pptx/packages/${manifest.packageId}/manifest.json`;
    const sourceName = 'Presentación de prueba.pptx';
    const fetchMock = vi.fn(async (url: string) => {
      if (url === manifestUrl) return Response.json(manifest);
      if (url === '/api/pptx/packages') {
        return Response.json({
          available: true,
          status: 'AVAILABLE',
          packages: [
            {
              packageId: manifest.packageId,
              sourceName,
              pageCount: manifest.pages.length,
              stopCount: manifest.stops.length,
              firstStop: manifest.stops[0],
              lastStop: manifest.stops.at(-1),
            },
          ],
          sources: [],
        });
      }
      return Response.json([]);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('EventSource', class { close() {} });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const onSave = vi.fn();

    render(
      <MenuPopup
        presentations={[]}
        backgrounds={[]}
        currentPresentation={null}
        currentSlideIndex={-1}
        activeBackground=""
        backgroundLock={false}
        onToggleBackgroundLock={vi.fn()}
        onSelectBackgroundOverride={vi.fn()}
        onSave={onSave}
        onSelectPresentation={vi.fn()}
        onSelectSlide={vi.fn()}
        onImport={vi.fn()}
        audioState={DEFAULT_AUDIO_STATE}
        audioSyncMaps={[]}
        availableAudioFiles={[]}
        onAudioStateChange={vi.fn()}
        onAudioSyncMapsChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Nueva Presentación' }));
    const addPresentationBtn = await screen.findByTitle('Añadir Diapositiva de Presentación (PPTX)');
    fireEvent.click(addPresentationBtn);

    const packageBtn = await screen.findByRole('button', { name: /Presentación de prueba\.pptx/ });
    fireEvent.click(packageBtn);

    expect(await screen.findByText('Verificado · 3 diapositivas · 6 paradas')).toBeTruthy();
    expect(screen.getByText(sourceName, { exact: true })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(manifestUrl, expect.anything());
    expect(onSave).not.toHaveBeenCalled();
  });

  it('keeps preview local/muted, supports horizontal/vertical views, animation step checkboxes, and splits', () => {
    const split = vi.fn();
    let edited = slide;
    function Editor() {
      const [current, setCurrent] = useState(slide);
      return (
        <PptxBlockEditor
          slide={current}
          manifest={manifest}
          onSplit={split}
          onChange={(block) => {
            edited = { ...current, pptx: block };
            setCurrent(edited);
          }}
        />
      );
    }
    const { container } = render(<Editor />);
    expect(screen.queryByTestId('local-preview')).toBeNull();

    // Switch to vertical view to expose animation steps directly
    fireEvent.click(screen.getByRole('button', { name: 'Vertical' }));
    const page0Card = container.querySelector('[data-pptx-page-card="0"]') as HTMLElement;
    expect(page0Card).not.toBeNull();

    // Open on-demand preview on page 0
    fireEvent.click(within(page0Card).getByTitle('Previsualizar diapositiva'));
    const preview = screen.getByTestId('local-preview');
    expect(preview.getAttribute('data-muted')).toBe('true');

    // Keyboard inside editor must not leak to window
    const globalKey = vi.fn();
    window.addEventListener('keydown', globalKey);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Siguiente' }), { key: 'ArrowRight' });
    window.removeEventListener('keydown', globalKey);
    expect(globalKey).not.toHaveBeenCalled();

    // Uncheck animation step #1 on page 0
    const stepCheckboxes = within(page0Card).getAllByRole('checkbox') as HTMLInputElement[];
    // stepCheckboxes[0] is page include checkbox; stepCheckboxes[2] is step #1
    fireEvent.click(stepCheckboxes[2]);
    expect(edited.pptx!.excludedStops).toEqual([manifest.stops[1]]);

    // Split before page 1
    const page1Card = container.querySelector('[data-pptx-page-card="1"]') as HTMLElement;
    fireEvent.click(within(page1Card).getByRole('button', { name: 'Dividir' }));
    expect(split).toHaveBeenCalledWith(manifest.stops[4]);
    expect(edited.pptx!.range).toEqual(slide.pptx!.range);
  });

  it('can toggle and restore any page including first/last, and show all pages of a sub-range', () => {
    const excludedPage = manifest.stops.find((s) => s.pageIndex === 1)!;
    let edited: Slide = { ...slide, pptx: { ...slide.pptx!, excludedStops: [excludedPage] } };
    function Editor() {
      const [current, setCurrent] = useState(edited);
      return (
        <PptxBlockEditor
          slide={current}
          manifest={manifest}
          onSplit={vi.fn()}
          onChange={(pptx) => {
            edited = { ...current, pptx };
            setCurrent(edited);
          }}
        />
      );
    }
    const { container } = render(<Editor />);
    const page1Card = container.querySelector('[data-pptx-page-card="1"]') as HTMLElement;
    const page1Checkbox = within(page1Card).getAllByRole('checkbox')[0] as HTMLInputElement;
    expect(page1Checkbox.checked).toBe(false);
    fireEvent.click(page1Checkbox);
    expect(edited.pptx!.excludedStops).toEqual([]);

    // Can also exclude page 0 (first page) cleanly
    const page0Card = container.querySelector('[data-pptx-page-card="0"]') as HTMLElement;
    fireEvent.click(within(page0Card).getAllByRole('checkbox')[0]);
    expect(edited.pptx!.range.first.pageIndex).toBe(1);
    expect(screen.getByRole('button', { name: /Ver todas \(3\)/ })).toBeTruthy();
  });
});
