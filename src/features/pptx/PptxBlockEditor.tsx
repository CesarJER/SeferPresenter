import React, { useMemo, useState } from 'react';
import {
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Columns3,
  Eye,
  FolderSync,
  Layers,
  LayoutGrid,
  Loader2,
  Play,
  Rows3,
  Scissors,
  Settings2,
  Square,
  Ungroup,
} from 'lucide-react';
import type { Slide } from '../../types/presentation';
import type { PptxBlockData, PptxPackageManifest, PptxStop } from '../../types/pptx';
import {
  getIncludedPptxStops,
  resizePptxRange,
  selectOnlyPptxPage,
  togglePptxPage,
  togglePptxStop,
} from '../../utils/pptxAuthoring';
import { hasPptxTiming, isSamePptxStop } from '../../utils/pptxValidation';
import { translate } from '../../i18n/runtime';
import { useUiTranslation } from '../../i18n/useUiTranslation';
import { LazyPptxSlideHost } from './LazyPptxSlideHost';
import { PptxPageThumbnail } from './PptxPageThumbnail';
import { preparePptxSource, type PptxPackageSummary } from './pptxPackagesApi';

interface Props {
  slide: Slide;
  manifest: PptxPackageManifest;
  sourceName?: string | null;
  onChange: (block: PptxBlockData) => void;
  onSplit: (before: PptxStop) => void;
  onUngroup?: () => void;
  onExtractPage?: (pageIndex: number) => void;
  onProjectStop?: (stop: PptxStop) => void;
  onChangePackage?: () => void;
  onPackageRePrepared?: (pkg: PptxPackageSummary) => void;
}

const stopKey = (s: PptxStop) => `${s.pageIndex}:${s.completedGroups}`;

export const PptxBlockEditor: React.FC<Props> = ({
  slide,
  manifest,
  sourceName,
  onChange,
  onSplit,
  onUngroup,
  onExtractPage,
  onProjectStop,
  onChangePackage,
  onPackageRePrepared,
}) => {
  useUiTranslation('control');
  const block = slide.pptx!;

  const [layout, setLayout] = useState<'horizontal' | 'grid' | 'vertical'>('horizontal');
  const [showAllPages, setShowAllPages] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [previewStop, setPreviewStop] = useState<PptxStop | null>(null);
  const [expandedStepsPages, setExpandedStepsPages] = useState<Record<number, boolean>>({});
  const [repreparingTiming, setRepreparingTiming] = useState(false);
  const [timingPrepareError, setTimingPrepareError] = useState<string | null>(null);

  const includedStops = useMemo(() => getIncludedPptxStops(block, manifest), [block, manifest]);
  const includedSet = useMemo(() => new Set(includedStops.map(stopKey)), [includedStops]);

  const stopsByPage = useMemo(() => {
    const map = new Map<number, PptxStop[]>();
    for (const stop of manifest.stops) {
      const list = map.get(stop.pageIndex) ?? [];
      list.push(stop);
      map.set(stop.pageIndex, list);
    }
    return map;
  }, [manifest.stops]);

  const includedPageIndices = useMemo(() => {
    const set = new Set<number>();
    for (const stop of includedStops) set.add(stop.pageIndex);
    return Array.from(set).sort((a, b) => a - b);
  }, [includedStops]);

  const isSubRange =
    block.range.first.pageIndex > 0 ||
    block.range.last.pageIndex < manifest.pages.length - 1 ||
    block.excludedStops.length > 0;

  const visiblePages = useMemo(() => {
    if (showAllPages || !isSubRange) {
      return manifest.pages.map((p) => p.pageIndex);
    }
    const minPage = block.range.first.pageIndex;
    const maxPage = block.range.last.pageIndex;
    return manifest.pages
      .map((p) => p.pageIndex)
      .filter((pageIndex) => pageIndex >= minPage && pageIndex <= maxPage);
  }, [manifest.pages, showAllPages, isSubRange, block.range.first.pageIndex, block.range.last.pageIndex]);

  const firstIncludedPage = includedPageIndices[0] ?? null;

  const activePreviewStop = useMemo(() => {
    if (!previewStop) return null;
    if (includedSet.has(stopKey(previewStop))) return previewStop;
    return includedStops[0] ?? block.range.first;
  }, [previewStop, includedSet, includedStops, block.range.first]);

  const activePreviewIndex = activePreviewStop
    ? Math.max(0, includedStops.findIndex((s) => isSamePptxStop(s, activePreviewStop)))
    : 0;

  const stopLabel = (s: PptxStop) =>
    translate('control:PptxBlockEditor.stop', 'Página {{page}} · paso {{step}}', {
      page: s.pageIndex + 1,
      step: s.completedGroups,
    });

  const btnCls =
    'inline-flex items-center gap-1 rounded border border-gray-700 bg-gray-900 px-2 py-1 text-[11px] font-medium text-gray-200 hover:bg-gray-800 hover:text-white disabled:opacity-40 cursor-pointer';

  const selectAllPages = () => {
    const first = manifest.stops[0];
    const last = manifest.stops[manifest.stops.length - 1];
    if (!first || !last) return;
    onChange(resizePptxRange(block, first, last, manifest));
  };

  return (
    <section
      className="min-w-0 max-w-full overflow-hidden space-y-2.5"
      onKeyDown={(e) => e.stopPropagation()}
      aria-label={translate('control:PptxBlockEditor.editor', 'Editar presentación PPTX')}
    >
      {/* Top toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-gray-800 bg-gray-900/70 px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {sourceName && (
            <span
              className="max-w-56 truncate rounded bg-gray-950 px-2 py-0.5 text-[11px] font-semibold text-amber-200 border border-amber-800/50"
              title={sourceName}
            >
              {sourceName}
            </span>
          )}
          <span className="text-[11px] text-gray-300 font-medium">
            {includedPageIndices.length} / {manifest.pages.length}{' '}
            {translate('control:PptxBlockEditor.slidesCount', 'diapositivas')}
            {includedStops.length !== includedPageIndices.length && (
              <span className="text-gray-400"> · {includedStops.length} pasos</span>
            )}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex rounded border border-gray-700 bg-gray-950 p-0.5">
            <button
              type="button"
              onClick={() => setLayout('horizontal')}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] cursor-pointer ${
                layout === 'horizontal'
                  ? 'bg-amber-600 text-white font-semibold'
                  : 'text-gray-400 hover:text-white'
              }`}
              title={translate('control:PptxBlockEditor.horizontalView', 'Vista horizontal')}
            >
              <Columns3 size={12} />
              <span>{translate('control:PptxBlockEditor.horizontal', 'Horizontal')}</span>
            </button>
            <button
              type="button"
              onClick={() => setLayout('grid')}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] cursor-pointer ${
                layout === 'grid'
                  ? 'bg-amber-600 text-white font-semibold'
                  : 'text-gray-400 hover:text-white'
              }`}
              title={translate('control:PptxBlockEditor.gridView', 'Vista cuadrícula')}
            >
              <LayoutGrid size={12} />
              <span>{translate('control:PptxBlockEditor.grid', 'Cuadrícula')}</span>
            </button>
            <button
              type="button"
              onClick={() => setLayout('vertical')}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] cursor-pointer ${
                layout === 'vertical'
                  ? 'bg-amber-600 text-white font-semibold'
                  : 'text-gray-400 hover:text-white'
              }`}
              title={translate('control:PptxBlockEditor.verticalView', 'Vista vertical')}
            >
              <Rows3 size={12} />
              <span>{translate('control:PptxBlockEditor.vertical', 'Vertical')}</span>
            </button>
          </div>

          {isSubRange && (
            <button
              type="button"
              className={btnCls}
              onClick={() => setShowAllPages((v) => !v)}
              title={translate('control:PptxBlockEditor.toggleAllPages', 'Mostrar todas las diapositivas del archivo')}
            >
              <Layers size={12} />
              <span>
                {showAllPages
                  ? translate('control:PptxBlockEditor.onlyBlock', 'Solo este bloque')
                  : translate('control:PptxBlockEditor.showAllPages', 'Ver todas ({{total}})', {
                      total: manifest.pages.length,
                    })}
              </span>
            </button>
          )}

          {(isSubRange || includedStops.length < manifest.stops.length) && (
            <button
              type="button"
              className={btnCls}
              onClick={selectAllPages}
              title={translate('control:PptxBlockEditor.selectAll', 'Incluir todas las diapositivas')}
            >
              <CheckSquare size={12} />
              <span>{translate('control:PptxBlockEditor.all', 'Todas')}</span>
            </button>
          )}

          {onUngroup && includedPageIndices.length > 1 && (
            <button
              type="button"
              className={btnCls}
              onClick={onUngroup}
              title={translate('control:PptxBlockEditor.ungroup', 'Separar cada diapositiva en una fila independiente')}
            >
              <Ungroup size={12} />
              <span>{translate('control:PptxBlockEditor.ungroupLabel', 'Desagrupar')}</span>
            </button>
          )}

          {onChangePackage && (
            <button
              type="button"
              className={btnCls}
              onClick={onChangePackage}
              title={translate('control:PptxBlockEditor.changePackage', 'Cambiar archivo PPTX')}
            >
              <FolderSync size={12} />
              <span>{translate('control:PptxBlockEditor.change', 'Cambiar')}</span>
            </button>
          )}

          <button
            type="button"
            className={btnCls}
            aria-expanded={showSettings}
            onClick={() => setShowSettings((v) => !v)}
            title={translate('control:PptxBlockEditor.settings', 'Reproducción y audio')}
          >
            <Settings2 size={12} />
          </button>
        </div>
      </div>

      {/* Collapsible playback & audio settings */}
      {showSettings && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 rounded-md border border-gray-800 bg-gray-900/50 p-2.5">
          <label className="flex flex-col gap-1 text-xs text-gray-300">
            {translate('control:PptxTransport.mode', 'Reproducción')}
            <select
              className="bg-gray-950 border border-gray-700 rounded p-1 text-xs text-gray-200 min-w-0"
              value={block.playback}
              onChange={(event) => {
                const timed = event.target.value === 'timed';
                onChange({
                  ...block,
                  playback: timed ? 'timed' : 'manual',
                  background:
                    !timed && block.background.mode === 'linked' ? { mode: 'none' } : block.background,
                });
              }}
            >
              <option value="manual">{translate('control:PptxTransport.manual', 'Manual')}</option>
              <option value="timed" disabled={!hasPptxTiming(manifest)}>
                {translate('control:PptxTransport.timed', 'Usar tiempos grabados de este paquete')}
              </option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-gray-300">
            {translate('control:PptxTransport.background', 'Fondo de audio')}
            <select
              className="bg-gray-950 border border-gray-700 rounded p-1 text-xs text-gray-200 min-w-0"
              value={block.background.mode}
              onChange={(event) => {
                const mode = event.target.value;
                const background = manifest.audio.find((item) => item.role === 'background' && item.timing);
                if (mode === 'linked' && background) {
                  onChange({ ...block, background: { mode, occurrenceId: background.occurrenceId } });
                } else {
                  onChange({
                    ...block,
                    background: { mode: mode === 'independent' ? 'independent' : 'none' },
                  });
                }
              }}
            >
              <option value="none">{translate('control:PptxTransport.none', 'Sin fondo del PPTX')}</option>
              <option value="independent">
                {translate('control:PptxTransport.independent', 'Audio general independiente')}
              </option>
              <option
                value="linked"
                disabled={
                  block.playback !== 'timed' ||
                  !manifest.audio.some((item) => item.role === 'background' && item.timing)
                }
              >
                {translate('control:PptxTransport.linked', 'Fondo vinculado a los tiempos PPTX')}
              </option>
            </select>
          </label>
          {!hasPptxTiming(manifest) && (() => {
            const needsAcceptance = manifest.diagnostics.some(
              (d) => d.code === 'TIMING_CONFLICT_REQUIRES_ACCEPTANCE',
            );
            const hasVideo = manifest.resources.some((r) => r.mediaType.startsWith('video/'));
            return (
              <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-2 rounded border border-amber-900/50 bg-amber-950/20 px-2.5 py-1.5 text-[11px] text-amber-200">
                <span>
                  {hasVideo
                    ? 'Tiempos grabados no disponibles: la presentación contiene vídeo incrustado.'
                    : needsAcceptance
                      ? 'Hay pequeños solapamientos entre clics y animaciones. Acepta los tiempos ajustados para habilitar reproducción temporizada y audio vinculado.'
                      : 'Tiempos grabados no disponibles en este paquete.'}
                </span>
                {needsAcceptance && sourceName && onPackageRePrepared && (
                  <button
                    type="button"
                    disabled={repreparingTiming}
                    onClick={async () => {
                      setTimingPrepareError(null);
                      setRepreparingTiming(true);
                      try {
                        const result = await preparePptxSource(sourceName, {
                          acceptTimingAdjustments: true,
                        });
                        if (!result.ok) {
                          setTimingPrepareError(result.message);
                          return;
                        }
                        onPackageRePrepared(result.package);
                      } catch (err) {
                        setTimingPrepareError(
                          err instanceof Error ? err.message : 'Error aceptando tiempos',
                        );
                      } finally {
                        setRepreparingTiming(false);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded bg-amber-700 hover:bg-amber-600 px-2 py-1 text-[11px] font-semibold text-white disabled:opacity-40 cursor-pointer"
                  >
                    {repreparingTiming && <Loader2 size={11} className="animate-spin" />}
                    <span>Aceptar tiempos ajustados y habilitar</span>
                  </button>
                )}
                {timingPrepareError && (
                  <span className="w-full text-red-300">{timingPrepareError}</span>
                )}
              </div>
            );
          })()}
        </div>
      )}

      {/* Sub-slide visual strip: Horizontal filmstrip, Flex Grid, or Vertical list */}
      <div
        className={
          layout === 'horizontal'
            ? 'flex w-full max-w-full gap-2.5 overflow-x-auto pb-2 pt-0.5 scrollbar-thin'
            : layout === 'grid'
              ? 'flex flex-wrap gap-2.5 pt-0.5 max-h-[34rem] overflow-y-auto pe-1 scrollbar-thin'
              : 'flex flex-col gap-2 max-h-[34rem] overflow-y-auto pe-1 scrollbar-thin'
        }
      >
        {visiblePages.map((pageIndex) => {
          const pageStops = stopsByPage.get(pageIndex) ?? [];
          const includedPageStops = pageStops.filter((s) => includedSet.has(stopKey(s)));
          const isPageIncluded = includedPageStops.length > 0;
          const canUncheckPage = !isPageIncluded || includedPageIndices.length > 1;
          const firstPageStop = includedPageStops[0] ?? pageStops[0];
          const canSplitBefore =
            isPageIncluded &&
            firstIncludedPage !== null &&
            pageIndex > firstIncludedPage &&
            Boolean(firstPageStop);
          const canExtract = isPageIncluded && includedPageIndices.length > 1 && Boolean(onExtractPage);
          const hasMultiSteps = pageStops.length > 1;
          const stepsExpanded = Boolean(expandedStepsPages[pageIndex]);

          return (
            <div
              key={pageIndex}
              data-pptx-page-card={pageIndex}
              className={`rounded-lg border transition-all ${
                isPageIncluded
                  ? 'border-amber-700/60 bg-gray-900/90 shadow-sm'
                  : 'border-gray-800 bg-gray-950/50 opacity-55'
              } ${
                layout === 'horizontal'
                  ? 'w-52 shrink-0 flex flex-col'
                  : layout === 'grid'
                    ? 'w-48 sm:w-52 flex flex-col'
                    : 'w-full flex flex-col sm:flex-row gap-3 p-2'
              }`}
            >
              {/* Thumbnail */}
              <div
                className={`relative overflow-hidden rounded-t-md ${
                  layout === 'vertical' ? 'sm:w-56 sm:shrink-0 sm:rounded-md' : ''
                }`}
              >
                <PptxPageThumbnail
                  packageId={manifest.packageId}
                  entryPath={manifest.entryPath}
                  pageIndex={pageIndex}
                  viewport={manifest.viewport}
                  widthPx={layout === 'horizontal' ? 208 : 224}
                />

                {/* Top-left page number + include checkbox */}
                <label
                  className="absolute top-1.5 start-1.5 z-10 inline-flex items-center gap-1 rounded bg-black/80 px-1.5 py-0.5 text-[11px] font-bold text-white cursor-pointer border border-white/15"
                  title={
                    canUncheckPage
                      ? translate('control:PptxBlockEditor.toggleSlide', 'Incluir/excluir diapositiva')
                      : translate('control:PptxBlockEditor.atLeastOne', 'Debe quedar al menos una diapositiva')
                  }
                >
                  <input
                    type="checkbox"
                    checked={isPageIncluded}
                    disabled={!canUncheckPage}
                    onChange={() => onChange(togglePptxPage(block, pageIndex, manifest))}
                    className="accent-amber-500 h-3.5 w-3.5 cursor-pointer"
                  />
                  <span>{pageIndex + 1}</span>
                </label>

                {/* Top-right step count badge if animated */}
                {hasMultiSteps && (
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedStepsPages((prev) => ({ ...prev, [pageIndex]: !prev[pageIndex] }))
                    }
                    className="absolute top-1.5 end-1.5 z-10 inline-flex items-center gap-0.5 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 border border-amber-600/40 hover:bg-black cursor-pointer"
                    title={translate('control:PptxBlockEditor.animationSteps', 'Pasos de animación de esta diapositiva')}
                  >
                    {stepsExpanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                    <span>
                      {includedPageStops.length}/{pageStops.length}
                    </span>
                  </button>
                )}
              </div>

              {/* Card actions & optional animation steps */}
              <div
                className={`flex flex-col justify-between gap-1.5 ${
                  layout === 'vertical' ? 'flex-1 min-w-0 py-0.5' : 'p-2'
                }`}
              >
                <div className="flex flex-wrap items-center gap-1">
                  {firstPageStop && onProjectStop && isPageIncluded && (
                    <button
                      type="button"
                      onClick={() => onProjectStop(firstPageStop)}
                      className="inline-flex items-center gap-1 rounded bg-yellow-600/90 hover:bg-yellow-500 px-1.5 py-0.5 text-[10px] font-bold text-white cursor-pointer"
                      title={translate('control:PptxBlockEditor.projectThisSlide', 'Proyectar esta diapositiva')}
                    >
                      <Play size={10} fill="currentColor" />
                      <span>{translate('control:PptxBlockEditor.project', 'Proyectar')}</span>
                    </button>
                  )}

                  {firstPageStop && (
                    <button
                      type="button"
                      onClick={() => setPreviewStop(firstPageStop)}
                      className="inline-flex items-center gap-1 rounded border border-gray-700 bg-gray-800 hover:bg-gray-700 px-1.5 py-0.5 text-[10px] text-gray-200 cursor-pointer"
                      title={translate('control:PptxBlockEditor.previewSlide', 'Previsualizar diapositiva')}
                    >
                      <Eye size={10} />
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => onChange(selectOnlyPptxPage(block, pageIndex, manifest))}
                    className="inline-flex items-center gap-1 rounded border border-gray-700 bg-gray-800 hover:bg-gray-700 px-1.5 py-0.5 text-[10px] text-gray-200 cursor-pointer"
                    title={translate('control:PptxBlockEditor.onlyThis', 'Dejar solo esta diapositiva')}
                  >
                    <Square size={10} />
                    <span>{translate('control:PptxBlockEditor.only', 'Solo')}</span>
                  </button>

                  {canSplitBefore && firstPageStop && (
                    <button
                      type="button"
                      onClick={() => onSplit(firstPageStop)}
                      className="inline-flex items-center gap-1 rounded border border-gray-700 bg-gray-800 hover:bg-gray-700 px-1.5 py-0.5 text-[10px] text-gray-200 cursor-pointer"
                      title={translate('control:PptxBlockEditor.splitHere', 'Dividir bloque antes de esta diapositiva para intercalar otras')}
                    >
                      <Scissors size={10} />
                      <span>{translate('control:PptxBlockEditor.splitShort', 'Dividir')}</span>
                    </button>
                  )}

                  {canExtract && (
                    <button
                      type="button"
                      onClick={() => onExtractPage?.(pageIndex)}
                      className="inline-flex items-center gap-1 rounded border border-gray-700 bg-gray-800 hover:bg-gray-700 px-1.5 py-0.5 text-[10px] text-gray-200 cursor-pointer"
                      title={translate('control:PptxBlockEditor.extractSlide', 'Extraer como diapositiva independiente')}
                    >
                      <Ungroup size={10} />
                      <span>{translate('control:PptxBlockEditor.extract', 'Extraer')}</span>
                    </button>
                  )}
                </div>

                {/* Expandable animation steps inside card */}
                {hasMultiSteps && (stepsExpanded || layout === 'vertical') && (
                  <div className="mt-1 space-y-1 border-t border-gray-800 pt-1.5">
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">
                      {translate('control:PptxBlockEditor.stepsInSlide', 'Pasos de animación')}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {pageStops.map((s) => {
                        const checked = includedSet.has(stopKey(s));
                        const disabled = checked && includedStops.length <= 1;
                        return (
                          <div
                            key={stopKey(s)}
                            className="inline-flex items-center gap-1 rounded border border-gray-800 bg-gray-950/70 px-1.5 py-0.5 text-[10px] text-gray-200"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={disabled}
                              onChange={() => onChange(togglePptxStop(block, s, manifest))}
                              className="accent-amber-500 h-3 w-3 cursor-pointer"
                            />
                            <button
                              type="button"
                              onClick={() => setPreviewStop(s)}
                              className="hover:text-amber-300 cursor-pointer"
                              title={stopLabel(s)}
                            >
                              #{s.completedGroups}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* On-demand interactive preview panel */}
      {activePreviewStop && (
        <div className="rounded-lg border border-gray-700 bg-gray-950 p-2 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-gray-300 font-semibold">
              {stopLabel(activePreviewStop)}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className={btnCls}
                disabled={activePreviewIndex === 0}
                onClick={() => setPreviewStop(includedStops[activePreviewIndex - 1])}
              >
                {translate('control:PptxBlockEditor.previous', 'Anterior')}
              </button>
              <button
                type="button"
                className={btnCls}
                disabled={activePreviewIndex >= includedStops.length - 1}
                onClick={() => setPreviewStop(includedStops[activePreviewIndex + 1])}
              >
                {translate('control:PptxBlockEditor.next', 'Siguiente')}
              </button>
              <button
                type="button"
                className={btnCls}
                onClick={() => setPreviewStop(null)}
              >
                {translate('control:PptxBlockEditor.closePreview', 'Cerrar')}
              </button>
            </div>
          </div>
          <div className="mx-auto aspect-video w-full max-h-[540px] max-w-[960px] overflow-hidden rounded bg-black">
            <LazyPptxSlideHost
              slide={slide}
              isPreview
              pptxState={{
                instanceId: `preview:${slide.id}`,
                operationId: `preview:${activePreviewStop.pageIndex}:${activePreviewStop.completedGroups}`,
                slideId: slide.id,
                packageId: block.packageId,
                stop: activePreviewStop,
                transport: null,
              }}
            />
          </div>
        </div>
      )}
    </section>
  );
};
