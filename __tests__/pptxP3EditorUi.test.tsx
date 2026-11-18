// @vitest-environment jsdom
import React, { useState } from 'react';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Slide } from '../src/types/presentation';
import type { PptxPackageManifest } from '../src/types/pptx';
import { PptxBlockEditor } from '../src/features/pptx/PptxBlockEditor';
import { prepareSyntheticPptxInDataDir } from './helpers/pptxTestFixtures';

vi.mock('../src/features/pptx/LazyPptxSlideHost', () => ({
  LazyPptxSlideHost: (props) => <div data-testid="local-preview" data-muted={String(props.isPreview)} data-stop={`${props.pptxState.stop.pageIndex}:${props.pptxState.stop.completedGroups}`} />,
}));

let dir: string;
let manifest: PptxPackageManifest;
let slide: Slide;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sefer-p3-ui-'));
  manifest = (await prepareSyntheticPptxInDataDir(dir, [{ title: 'A', clickGroups: 3 }, { title: 'B', clickGroups: 0 }, { title: 'C', clickGroups: 0 }])).manifest;
  slide = { id: 'edit', type: 'pptx', label: 'PPTX', lines: [], pptx: { packageId: manifest.packageId, range: { first: manifest.stops[0], last: manifest.stops.at(-1)! }, excludedStops: [], playback: 'manual', background: { mode: 'none' } } };
});
afterEach(cleanup);
afterAll(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

describe('P3 authoring controls', () => {
  it('keeps preview local/muted, filters native navigation, protects endpoints and splits at the preview stop', () => {
    const split = vi.fn();
    let edited = slide;
    function Editor() {
      const [current, setCurrent] = useState(slide);
      return <PptxBlockEditor slide={current} manifest={manifest} onSplit={split} onChange={(block) => { edited = { ...current, pptx: block }; setCurrent(edited); }} />;
    }
    render(<Editor />);
    expect(screen.queryByTestId('local-preview')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Previsualización' }));
    const preview = screen.getByTestId('local-preview');
    expect(preview.getAttribute('data-muted')).toBe('true');
    const navigation = screen.getByRole('group', { name: 'Navegación de previsualización' });
    const globalKey = vi.fn();
    window.addEventListener('keydown', globalKey);
    fireEvent.keyDown(within(navigation).getByRole('button', { name: 'Siguiente' }), { key: 'ArrowRight' });
    window.removeEventListener('keydown', globalKey);
    expect(globalKey).not.toHaveBeenCalled();
    const jump = within(navigation).getByRole('combobox') as HTMLSelectElement;
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes[0].disabled).toBe(true);
    fireEvent.click(checkboxes[1]);
    expect(edited.pptx!.excludedStops).toEqual([manifest.stops[1]]);
    expect(jump.options.length).toBe(manifest.stops.length - 1);
    fireEvent.click(within(navigation).getByRole('button', { name: 'Siguiente' }));
    expect(preview.getAttribute('data-stop')).toBe('0:2');
    fireEvent.click(within(navigation).getByRole('button', { name: 'Dividir antes de esta parada' }));
    expect(split).toHaveBeenCalledWith(manifest.stops[2]);
    expect(edited.pptx!.range).toEqual(slide.pptx!.range);
    fireEvent.click(within(navigation).getByRole('button', { name: 'Anterior' }));
    expect(preview.getAttribute('data-stop')).toBe('0:0');
  });

  it('can restore a fully excluded page and safely edits range endpoints', () => {
    const excludedPage = manifest.stops.find((s) => s.pageIndex === 1)!;
    function Editor() {
      const [current, setCurrent] = useState({ ...slide, pptx: { ...slide.pptx!, excludedStops: [excludedPage] } });
      return <PptxBlockEditor slide={current} manifest={manifest} onSplit={vi.fn()} onChange={(pptx) => setCurrent({ ...current, pptx })} />;
    }
    render(<Editor />);
    fireEvent.click(screen.getByRole('button', { name: 'Previsualización' }));
    fireEvent.change(screen.getByLabelText('Página para editar'), { target: { value: '1' } });
    const checkbox = screen.getByRole('checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect((screen.getByLabelText('Ir a parada') as HTMLSelectElement).options.length).toBe(manifest.stops.length);
    fireEvent.change(screen.getByLabelText('Desde'), { target: { value: '1' } });
    expect(screen.getByTestId('local-preview').getAttribute('data-stop')).toBe('0:1');
    expect((screen.getByLabelText('Hasta') as HTMLSelectElement).options[0].disabled).toBe(true);
  });
});
