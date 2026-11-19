import React, { useState } from 'react';
import type { Slide } from '../../types/presentation';
import type { PptxBlockData, PptxPackageManifest, PptxStop } from '../../types/pptx';
import { expandPptxSlideSteps } from '../../utils/pptxNavigation';
import { hasPptxTiming, isSamePptxStop } from '../../utils/pptxValidation';
import { resizePptxRange } from '../../utils/pptxAuthoring';
import { translate } from '../../i18n/runtime';
import { useUiTranslation } from '../../i18n/useUiTranslation';
import { LazyPptxSlideHost } from './LazyPptxSlideHost';

interface Props {
  slide: Slide;
  manifest: PptxPackageManifest;
  onChange: (block: PptxBlockData) => void;
  onSplit: (before: PptxStop) => void;
}

export const PptxBlockEditor: React.FC<Props> = ({ slide, manifest, onChange, onSplit }) => {
  useUiTranslation('control');
  const block = slide.pptx!;
  const [previewStop, setPreviewStop] = useState(block.range.first);
  const [editingPage, setEditingPage] = useState<number | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const steps = expandPptxSlideSteps(slide, 0, new Map([[manifest.packageId, manifest]]));
  const index = Math.max(0, steps.findIndex((s) => isSamePptxStop(s.stop, previewStop)));
  const stop = steps[index]?.stop ?? block.range.first;
  const firstIndex = manifest.stops.findIndex((s) => isSamePptxStop(s, block.range.first));
  const lastIndex = manifest.stops.findIndex((s) => isSamePptxStop(s, block.range.last));
  const page = editingPage !== null && editingPage >= block.range.first.pageIndex && editingPage <= block.range.last.pageIndex ? editingPage : stop.pageIndex;
  const label = (s: PptxStop) => translate('control:PptxBlockEditor.stop', 'Página {{page}} · paso {{step}}', { page: s.pageIndex + 1, step: s.completedGroups });
  const inputClass = 'bg-gray-900 border border-gray-700 rounded p-1 text-xs text-gray-200 min-w-0';
  const buttonClass = 'px-2 py-1 border border-gray-700 rounded text-xs disabled:opacity-40 hover:bg-gray-800';
  return (
    <section className="space-y-2" onKeyDown={(e) => e.stopPropagation()} aria-label={translate('control:PptxBlockEditor.editor', 'Editar rango PPTX')}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <label className="flex flex-col gap-1 text-xs">
          {translate('control:PptxTransport.mode', 'Reproducción')}
          <select className={inputClass} value={block.playback} onChange={(event) => {
            const timed = event.target.value === 'timed';
            onChange({ ...block, playback: timed ? 'timed' : 'manual',
              background: !timed && block.background.mode === 'linked' ? { mode: 'none' } : block.background });
          }}>
            <option value="manual">{translate('control:PptxTransport.manual', 'Manual')}</option>
            <option value="timed" disabled={!hasPptxTiming(manifest)}>
              {translate('control:PptxTransport.timed', 'Usar tiempos grabados de este paquete')}
            </option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          {translate('control:PptxTransport.background', 'Fondo de audio')}
          <select className={inputClass} value={block.background.mode} onChange={(event) => {
            const mode = event.target.value;
            const background = manifest.audio.find((item) => item.role === 'background' && item.timing);
            if (mode === 'linked' && background) onChange({ ...block, background: { mode, occurrenceId: background.occurrenceId } });
            else onChange({ ...block, background: { mode: mode === 'independent' ? 'independent' : 'none' } });
          }}>
            <option value="none">{translate('control:PptxTransport.none', 'Sin fondo del PPTX')}</option>
            <option value="independent">{translate('control:PptxTransport.independent', 'Audio general independiente')}</option>
            <option value="linked" disabled={block.playback !== 'timed' || !manifest.audio.some((item) => item.role === 'background' && item.timing)}>
              {translate('control:PptxTransport.linked', 'Fondo vinculado a los tiempos PPTX')}
            </option>
          </select>
        </label>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {(['first', 'last'] as const).map((edge) => (
          <label key={edge} className="flex flex-col gap-1 text-xs">
            {edge === 'first' ? translate('control:PptxBlockEditor.first', 'Desde') : translate('control:PptxBlockEditor.last', 'Hasta')}
            <select className={inputClass} value={edge === 'first' ? firstIndex : lastIndex}
              onChange={(e) => {
                const selected = manifest.stops[Number(e.target.value)];
                onChange(resizePptxRange(block, edge === 'first' ? selected : block.range.first, edge === 'last' ? selected : block.range.last, manifest));
              }}>
              {manifest.stops.map((s, i) => <option key={i} value={i} disabled={edge === 'first' ? i > lastIndex : i < firstIndex}>{label(s)}</option>)}
            </select>
          </label>
        ))}
      </div>
      <p className="text-xs text-gray-400">{translate('control:PptxBlockEditor.muted', 'Previsualización local sin sonido. No cambia la proyección.')}</p>
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 bg-gray-950 p-2 rounded" role="group" aria-label={translate('control:PptxBlockEditor.navigation', 'Navegación de previsualización')}>
        <button type="button" className={buttonClass} disabled={index === 0} onClick={() => setPreviewStop(steps[index - 1].stop)}>{translate('control:PptxBlockEditor.previous', 'Anterior')}</button>
        <select className={`${inputClass} flex-1`} aria-label={translate('control:PptxBlockEditor.jump', 'Ir a parada')} value={index} onChange={(e) => setPreviewStop(steps[Number(e.target.value)].stop)}>
          {steps.map((s, i) => <option key={i} value={i}>{label(s.stop)}</option>)}
        </select>
        <button type="button" className={buttonClass} disabled={index >= steps.length - 1} onClick={() => setPreviewStop(steps[index + 1].stop)}>{translate('control:PptxBlockEditor.next', 'Siguiente')}</button>
        <button type="button" className={buttonClass} disabled={index === 0} onClick={() => onSplit(stop)}>{translate('control:PptxBlockEditor.split', 'Dividir antes de esta parada')}</button>
      </div>
      <button type="button" className={buttonClass} aria-expanded={previewOpen} onClick={() => setPreviewOpen(!previewOpen)}>{translate('control:PptxBlockEditor.preview', 'Previsualización')}</button>
      {previewOpen && <div className="aspect-video w-full bg-black">
        <LazyPptxSlideHost slide={slide} isPreview pptxState={{ instanceId: `preview:${slide.id}`, operationId: `preview:${stop.pageIndex}:${stop.completedGroups}`, slideId: slide.id, packageId: block.packageId, stop, transport: null }} />
      </div>}
      <fieldset className="max-h-40 overflow-auto space-y-1 text-xs">
        <legend>{translate('control:PptxBlockEditor.include', 'Paradas de esta página incluidas en la navegación')}</legend>
        <label className="flex items-center gap-2">
          {translate('control:PptxBlockEditor.page', 'Página para editar')}
          <select className={inputClass} value={page} onChange={(e) => setEditingPage(Number(e.target.value))}>
            {manifest.pages.filter((p) => p.pageIndex >= block.range.first.pageIndex && p.pageIndex <= block.range.last.pageIndex).map((p) => <option key={p.pageIndex} value={p.pageIndex}>{p.pageIndex + 1}</option>)}
          </select>
        </label>
        {manifest.stops.slice(firstIndex, lastIndex + 1).filter((s) => s.pageIndex === page).map((s) => {
          const excluded = block.excludedStops.some((e) => isSamePptxStop(e, s));
          const endpoint = isSamePptxStop(s, block.range.first) || isSamePptxStop(s, block.range.last);
          return <label key={`${s.pageIndex}:${s.completedGroups}`} className="flex items-center gap-2">
            <input type="checkbox" checked={!excluded} disabled={endpoint} onChange={() => onChange({ ...block, excludedStops: excluded ? block.excludedStops.filter((e) => !isSamePptxStop(e, s)) : [...block.excludedStops, { ...s }] })} />
            {label(s)}
          </label>;
        })}
      </fieldset>
    </section>
  );
};
