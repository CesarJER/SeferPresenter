import { translate } from '../../i18n/runtime';
import { useUiTranslation } from '../../i18n/useUiTranslation';
import React, { useMemo } from 'react';
import { FileText, HelpCircle, Image as ImageIcon, Languages, Layers, Plus, Presentation as PresentationIcon, Save, Table, Video, X } from 'lucide-react';
import type { Presentation, QuizData, Slide, VideoState } from '../../types/presentation';
import {
  usePptxManifests,
  type PptxPackageCatalogResult,
  type PptxPackageSummary,
} from '../../features/pptx/pptxPackagesApi';
import { CustomSearchSelect } from '../shared/CustomSearchSelect';
import { FormatLegend } from '../shared/FormatLegend';
import { SlideRow } from './SlideRow';
import { splitPptxSlide, ungroupPptxSlide, extractPptxPage } from '../../utils/pptxAuthoring';
import { makeClientId } from '../../utils/normalizePresentation';

type EditorMode = 'list' | 'edit';
type PresentationMode = 'standard' | 'trilingual';
type SlideType = 'text' | 'media' | 'tanaj' | 'sefer' | 'quiz' | 'pptx';
type ScriptureSlideUpdate = {
  scriptureBook: string;
  scriptureChapter: string;
  scriptureVerseStart: string;
  scriptureVerseEnd?: string;
  label: string;
};

type VideoParamUpdate = {
  mediaSrc?: string;
  mediaFit?: 'cover' | 'contain' | 'fill';
  volume?: number;
  speed?: number;
  loop?: boolean;
  presenterNav?: boolean;
  mediaShowBg?: boolean;
  startTime?: number;
  endTime?: number;
};

interface PresentationEditorProps {
  id: string;
  title: string;
  setTitle: React.Dispatch<React.SetStateAction<string>>;
  bg: string;
  setBg: React.Dispatch<React.SetStateAction<string>>;
  tags: string[];
  setTags: React.Dispatch<React.SetStateAction<string[]>>;
  availableTags: string[];
  backgrounds: string[];
  slides: Slide[];
  setSlides: React.Dispatch<React.SetStateAction<Slide[]>>;
  mode: PresentationMode;
  fontScale: number;
  setFontScale: React.Dispatch<React.SetStateAction<number>>;
  isTableMode: boolean;
  setEditorMode: React.Dispatch<React.SetStateAction<EditorMode>>;
  currentPresentation: Presentation | null;
  currentSlideIndex: number;
  videoState: VideoState | null;
  videoDurations: Record<string, number>;
  expandedRows: Record<string, boolean>;
  setExpandedRows: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  standardText: string;
  setStandardText: React.Dispatch<React.SetStateAction<string>>;
  hebText: string;
  setHebText: React.Dispatch<React.SetStateAction<string>>;
  transText: string;
  setTransText: React.Dispatch<React.SetStateAction<string>>;
  traText: string;
  setTraText: React.Dispatch<React.SetStateAction<string>>;
  textareaClass: string;
  handleModeChange: (newMode: PresentationMode) => void | Promise<void>;
  toggleEditMode: () => void;
  handleSave: () => void | Promise<void>;
  handleTransliterateAllTable: () => void;
  getScriptureRangeRootIndex: (idx: number) => number;
  getScriptureRangeEndIndex: (startIdx: number) => number;
  isScriptureRangeRoot: (slide: Slide) => boolean;
  parseSlides: () => Slide[];
  onSelectPresentation: (p: Presentation, slideIdx?: number, targetVerse?: string) => void;
  handleUpdateLabel: (idx: number, newLabel: string) => void;
  handleUpdateScriptureVerseBackground: (idx: number, verse: string, bgValue: string) => void;
  handleUpdateScriptureSlide: (idx: number, payload: ScriptureSlideUpdate) => void;
  handleUpdateVideoParams: (idx: number, changes: VideoParamUpdate) => void;
  handleUpdateImagePresenterNav: (idx: number, visible: boolean) => void;
  handleUpdateQuizData: (idx: number, quizData: QuizData) => void;
  handleUpdateLine: (slideIdx: number, lineIdx: number, textValue: string) => void;
  handleUpdateSlideBg: (idx: number, bgValue: string) => void;
  handleTransliterateRow: (idx: number) => void;
  handleMoveUp: (idx: number) => void;
  handleMoveDown: (idx: number) => void;
  handleDeleteSlide: (idx: number) => void;
  handleChangeSlideType: (idx: number, newType: SlideType) => void;
  handleAddSlide: () => void;
  handleAddMediaSlide: () => void;
  handleAddQuizSlide: () => void;
  handleAddPptxSlide?: (pkg?: PptxPackageSummary) => void;
  handleTransliterate: () => void;
  pptxCatalog?: PptxPackageCatalogResult | null;
  pptxCatalogLoading?: boolean;
  onReloadPptxCatalog?: () => void;
}

export const PresentationEditor: React.FC<PresentationEditorProps> = ({
  id,
  title,
  setTitle,
  bg,
  setBg,
  tags,
  setTags,
  availableTags,
  backgrounds,
  slides,
  setSlides,
  mode,
  fontScale,
  setFontScale,
  isTableMode,
  setEditorMode,
  currentPresentation,
  currentSlideIndex,
  videoState,
  videoDurations,
  expandedRows,
  setExpandedRows,
  standardText,
  setStandardText,
  hebText,
  setHebText,
  transText,
  setTransText,
  traText,
  setTraText,
  textareaClass,
  handleModeChange,
  toggleEditMode,
  handleSave,
  handleTransliterateAllTable,
  getScriptureRangeRootIndex,
  getScriptureRangeEndIndex,
  isScriptureRangeRoot,
  parseSlides,
  onSelectPresentation,
  handleUpdateLabel,
  handleUpdateScriptureVerseBackground,
  handleUpdateScriptureSlide,
  handleUpdateVideoParams,
  handleUpdateImagePresenterNav,
  handleUpdateQuizData,
  handleUpdateLine,
  handleUpdateSlideBg,
  handleTransliterateRow,
  handleMoveUp,
  handleMoveDown,
  handleDeleteSlide,
  handleChangeSlideType,
  handleAddSlide,
  handleAddMediaSlide,
  handleAddQuizSlide,
  handleAddPptxSlide,
  handleTransliterate,
  pptxCatalog = null,
  pptxCatalogLoading = false,
  onReloadPptxCatalog,
}) => {
  useUiTranslation('control');
  const draftManifestInput = useMemo(() => [{ slides }], [slides]);
  const {
    manifestsByPackageId: pptxManifests,
    errorsByPackageId: pptxManifestErrors,
    reloadManifests: reloadDraftManifests,
  } = usePptxManifests(draftManifestInput);
  const availablePptxPackages = useMemo(
    () => pptxCatalog?.packages ?? [],
    [pptxCatalog?.packages],
  );

  return ((              <div id="section-presentation-editor">
                {/* Header del Editor */}
                <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between rounded-md bg-gray-900 border border-gray-700 p-3 mb-3">
                  <div className="flex items-center gap-2.5 flex-1 min-w-0">
                    {/* Close/Exit X button */}
                    <button
                      type="button"
                      onClick={() => setEditorMode('list')}
                      className="p-1.5 rounded-full hover:bg-gray-800 text-gray-400 hover:text-white transition-colors cursor-pointer"
                      title={translate("control:PresentationEditor.exitEditor", "Salir del editor")}
                    >
                      <X size={18} />
                    </button>

                    {/* Inline Title input */}
                    <input
                      type="text"
                      value={title}
                      onChange={e => setTitle(e.target.value)}
                      placeholder={translate("control:PresentationEditor.enterTheTitle", "Escribe el título...")}
                      className="bg-transparent border-b border-transparent hover:border-gray-700 focus:border-yellow-500 outline-hidden text-base font-bold text-white px-2 py-1 flex-1 min-w-0 transition-colors"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-3 justify-end">
                    {/* Selector Fondo Principal del Editor y botón aplicar a todo */}
                    <div className="flex items-center gap-2 bg-gray-800 border border-gray-750 px-2.5 py-1 rounded-md min-w-[210px]">
                      <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400">{translate("control:PresentationEditor.main", "Principal")}</label>
                      <CustomSearchSelect
                        value={bg || "Principal"}
                        onChange={(val) => setBg(val)}
                        options={[
                          { label: translate("control:PresentationEditor.main", "Principal"), value: "Principal" },
                          { label: translate("control:PresentationEditor.ignore", "Ignorar"), value: "Ignorar" },
                          { label: translate("control:PresentationEditor.previous", "Anterior"), value: "Anterior" },
                          ...backgrounds.map(background => ({
                            label: background.split('/').pop() || background,
                            value: background
                          }))
                        ]}
                        placeholder={translate("control:PresentationEditor.mainBackground", "Fondo principal...")}
                        dropdownWidthClass="w-[200px]"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          if (bg !== undefined) {
                            const updatedSlides = slides.map(slide => ({
                              ...slide,
                              background: bg
                            }));
                            setSlides(updatedSlides);
                            alert(translate("control:PresentationEditor.allSlideBackgroundsHaveBeenSetToTheSelected", "Se han configurado todos los fondos de las diapositivas al seleccionado."));
                          }
                        }}
                        className="p-1.5 rounded-sm bg-yellow-600 hover:bg-yellow-500 text-white transition-all cursor-pointer flex items-center justify-center"
                        title={translate("control:PresentationEditor.applyThisBackgroundToAllSlides", "Aplicar este fondo a todas las diapositivas")}
                      >
                        <Layers size={13} />
                      </button>
                    </div>

                    {/* Selector de Tags Públicos */}
                    {availableTags.length > 0 && (
                      <div className="flex items-center gap-2 bg-gray-800 border border-gray-750 px-2.5 py-1 rounded-md max-w-full overflow-x-auto">
                        <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400">{translate("control:PresentationEditor.public", "Público")}</label>
                        <div className="flex flex-wrap gap-1">
                          {availableTags.map(tag => {
                            const active = tags.includes(tag);
                            return (
                              <button
                                key={tag}
                                type="button"
                                onClick={() => {
                                  if (active) setTags(tags.filter(t => t !== tag));
                                  else setTags([...tags, tag]);
                                }}
                                className={`px-2 py-0.5 rounded text-[10px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
                                  active 
                                    ? 'bg-yellow-600 text-white shadow-xs'
                                    : 'bg-gray-700 text-gray-400 hover:text-white hover:bg-gray-600'
                                }`}
                                title={translate("control:PresentationEditor.assignTagForCatalogPublication", "Asignar tag '{{value1}}' para publicación en catálogo", { value1: tag })}
                              >
                                {tag}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* 1x / 3x segmented module switcher */}
                    <div className="flex items-center bg-gray-800 p-0.5 rounded-md border border-gray-750">
                      <button
                        type="button"
                        onClick={() => handleModeChange('standard')}
                        className={`px-3 py-1.5 rounded-md text-xs font-black transition-all cursor-pointer ${mode === 'standard'
                          ? 'bg-yellow-600 text-white shadow-md'
                          : 'text-gray-400 hover:text-white'
                          }`}
                        title={translate("control:PresentationEditor.standardMode1LinePerSlide", "Modo Estándar (1 línea por diapositiva)")}
                      >
                        {translate("control:PresentationEditor.1x", "1x")}</button>
                      <button
                        type="button"
                        onClick={() => handleModeChange('trilingual')}
                        className={`px-3 py-1.5 rounded-md text-xs font-black transition-all cursor-pointer ${mode === 'trilingual'
                          ? 'bg-yellow-600 text-white shadow-md'
                          : 'text-gray-400 hover:text-white'
                          }`}
                        title={translate("control:PresentationEditor.trilingualMode3LinesPerSlide", "Modo Trilingüe (3 líneas por diapositiva)")}
                      >
                        {translate("control:PresentationEditor.3x", "3x")}</button>
                    </div>

                    {/* Font Scale slider */}
                    <div className="flex items-center gap-2 bg-gray-800 border border-gray-750 px-2.5 py-1 rounded-md">
                      <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400">{translate("control:PresentationEditor.lyrics", "Letra")}</label>
                      <input
                        type="range"
                        min="0.75"
                        max="1.45"
                        step="0.05"
                        value={fontScale}
                        onChange={e => setFontScale(Number(e.target.value))}
                        className="w-16 sm:w-20 accent-yellow-500"
                      />
                      <span className="text-[10px] text-gray-400 font-bold min-w-[28px] text-end">
                        {Math.round(fontScale * 100)}%
                      </span>
                    </div>

                    {/* View Mode: Table / Quick Edit */}
                    <div className="flex items-center bg-gray-800 p-0.5 rounded-md border border-gray-750">
                      <button
                        type="button"
                        onClick={() => { if (!isTableMode) toggleEditMode(); }}
                        className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-bold transition-all cursor-pointer ${isTableMode
                          ? 'bg-yellow-600 text-white shadow-md'
                          : 'text-gray-400 hover:text-white'
                          }`}
                      >
                        <Table size={12} />
                        <span className="hidden sm:inline">{translate("control:PresentationEditor.table", "Tabla")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => { if (isTableMode) toggleEditMode(); }}
                        className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-bold transition-all cursor-pointer ${!isTableMode
                          ? 'bg-yellow-600 text-white shadow-md'
                          : 'text-gray-400 hover:text-white'
                          }`}
                      >
                        <FileText size={12} />
                        <span className="hidden sm:inline">{translate("control:PresentationEditor.quick", "Rápida")}</span>
                      </button>
                    </div>

                    {/* Save Icon button (Only Logo) */}
                    <button
                      type="button"
                      onClick={handleSave}
                      className="p-2 rounded-md bg-yellow-600 hover:bg-yellow-500 text-white shadow-md cursor-pointer transition-all hover:scale-105"
                      title={translate("control:PresentationEditor.savePresentationPermanently", "Guardar presentación de forma permanente")}
                    >
                      <Save size={15} />
                    </button>
                  </div>
                </div>

                {/* Table or Text Editor Area */}
                {isTableMode ? (
                  <div className="space-y-4">
                    {/* Visual Editor Table */}
                    <div className="overflow-x-auto rounded-lg border border-gray-700 bg-gray-900/40 backdrop-blur-md shadow-lg">
                      <table className="w-full table-fixed min-w-[680px] text-start border-collapse">
                        <thead>
                          <tr className="border-b border-gray-700 bg-gray-900/80 text-xs font-semibold uppercase tracking-wider text-gray-400">
                            <th className="px-3 py-3 w-[80px] text-center">{translate("control:PresentationEditor.label", "Etiqueta")}</th>
                            <th className="px-3 py-3">
                              <div className="flex items-center justify-between">
                                <span>{translate("control:PresentationEditor.slideContent", "Contenido de la Diapositiva")}</span>
                                {mode === 'trilingual' && (
                                  <button
                                    type="button"
                                    onClick={handleTransliterateAllTable}
                                    className="inline-flex items-center gap-1 bg-blue-600 hover:bg-blue-500 text-white text-[10px] px-2.5 py-1 rounded-sm transition-all cursor-pointer shadow-xs"
                                    title={translate("control:PresentationEditor.generateTransliterationForAllSlides", "Generar transliteración para todas las diapositivas")}
                                  >
                                    <Languages size={10} />
                                    <span>{translate("control:PresentationEditor.transliterateAll", "Transliterar todas")}</span>
                                  </button>
                                )}
                              </div>
                            </th>
                            <th className="px-3 py-3 w-[150px] text-center">{translate("control:PresentationEditor.background", "Fondo")}</th>
                            <th className="px-3 py-3 w-[120px] text-center font-bold">{translate("control:PresentationEditor.orderAction", "Orden / Acción")}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-800 text-sm">
                          {slides.map((slide, idx) => (
                            <SlideRow
                              key={slide.id}
                              onPptxChange={(block) => setSlides((current) => current.map((item) => item.id === slide.id ? { ...item, pptx: block } : item))}
                              onPptxSplit={(stop) => {
                                const newSlideId = makeClientId();
                                setSlides((current) => {
                                  const index = current.findIndex((item) => item.id === slide.id);
                                  const manifest = slide.pptx && pptxManifests?.get(slide.pptx.packageId);
                                  if (index < 0 || !manifest) return current;
                                  const parts = splitPptxSlide(current[index], stop, manifest, newSlideId);
                                  return [...current.slice(0, index), ...parts, ...current.slice(index + 1)];
                                });
                              }}
                              onPptxUngroup={() => {
                                setSlides((current) => {
                                  const index = current.findIndex((item) => item.id === slide.id);
                                  const manifest = slide.pptx && pptxManifests?.get(slide.pptx.packageId);
                                  if (index < 0 || !manifest) return current;
                                  const parts = ungroupPptxSlide(current[index], manifest, makeClientId);
                                  return [...current.slice(0, index), ...parts, ...current.slice(index + 1)];
                                });
                              }}
                              onPptxExtractPage={(pageIndex) => {
                                setSlides((current) => {
                                  const index = current.findIndex((item) => item.id === slide.id);
                                  const manifest = slide.pptx && pptxManifests?.get(slide.pptx.packageId);
                                  if (index < 0 || !manifest) return current;
                                  const parts = extractPptxPage(current[index], pageIndex, manifest, makeClientId);
                                  return [...current.slice(0, index), ...parts, ...current.slice(index + 1)];
                                });
                              }}
                              onPptxSelectPackage={(pkg) => {
                                if (!pkg.firstStop || !pkg.lastStop) return;
                                setSlides((current) =>
                                  current.map((item) =>
                                    item.id === slide.id
                                      ? {
                                          ...item,
                                          type: 'pptx',
                                          lines: [],
                                          pptx: {
                                            packageId: pkg.packageId,
                                            range: {
                                              first: { ...pkg.firstStop! },
                                              last: { ...pkg.lastStop! },
                                            },
                                            excludedStops: [],
                                            playback: 'manual',
                                            background: { mode: 'none' },
                                          },
                                        }
                                      : item,
                                  ),
                                );
                              }}
                              pptxCatalog={pptxCatalog}
                              pptxCatalogLoading={pptxCatalogLoading}
                              onReloadPptxCatalog={() => {
                                onReloadPptxCatalog?.();
                                reloadDraftManifests();
                              }}
                              slide={slide}
                              idx={idx}
                              slides={slides}
                              id={id}
                              title={title}
                              bg={bg}
                              mode={mode}
                              fontScale={fontScale}
                              currentPresentation={currentPresentation}
                              currentSlideIndex={currentSlideIndex}
                              videoState={videoState}
                              videoDurations={videoDurations}
                              expandedRows={expandedRows}
                              setExpandedRows={setExpandedRows}
                              backgrounds={backgrounds}
                              getScriptureRangeRootIndex={getScriptureRangeRootIndex}
                              getScriptureRangeEndIndex={getScriptureRangeEndIndex}
                              isScriptureRangeRoot={isScriptureRangeRoot}
                              parseSlides={parseSlides}
                              onSelectPresentation={onSelectPresentation}
                              handleUpdateLabel={handleUpdateLabel}
                              handleUpdateScriptureVerseBackground={handleUpdateScriptureVerseBackground}
                              handleUpdateScriptureSlide={handleUpdateScriptureSlide}
                              handleUpdateVideoParams={handleUpdateVideoParams}
                              handleUpdateImagePresenterNav={handleUpdateImagePresenterNav}
                              handleUpdateQuizData={handleUpdateQuizData}
                              handleUpdateLine={handleUpdateLine}
                              handleUpdateSlideBg={handleUpdateSlideBg}
                              handleTransliterateRow={handleTransliterateRow}
                              handleMoveUp={handleMoveUp}
                              handleMoveDown={handleMoveDown}
                              handleDeleteSlide={handleDeleteSlide}
                              handleChangeSlideType={handleChangeSlideType}
                              pptxManifests={pptxManifests}
                              pptxManifestErrors={pptxManifestErrors}
                              pptxSourceName={slide.pptx && availablePptxPackages.find((pkg) => pkg.packageId === slide.pptx?.packageId)?.sourceName}
                            />
                          ))}
                        </tbody>
                      </table>
                    </div>

                    {/* Add Slide button with integrated secondary shortcuts */}
                    <div className="mt-1 flex items-center justify-between gap-2 w-full rounded-md border border-dashed border-gray-650 bg-gray-900/20 px-3 py-2 text-xs font-bold shadow-xs">
                      {/* Left: + Image Shortcut */}
                      <button
                        type="button"
                        onClick={handleAddMediaSlide}
                        className="flex items-center gap-1 text-gray-500 hover:text-white transition-colors cursor-pointer pe-2 border-r border-gray-800"
                        title={translate("control:PresentationEditor.addImageOnlySlide", "Añadir Diapositiva de Imagen Pura (+ 🖼️)")}
                      >
                        <span className="text-[11px] font-black text-gray-400">+</span>
                        <ImageIcon size={14} className="text-gray-400" />
                      </button>

                      {/* Center: Main Add Slide */}
                      <button
                        type="button"
                        onClick={handleAddSlide}
                        className="flex-1 flex items-center justify-center gap-1.5 text-gray-300 hover:text-white transition-all cursor-pointer py-0.5"
                      >
                        <Plus size={14} />
                        <span>{translate("control:PresentationEditor.addNewSlide", "Añadir Nueva Diapositiva")}</span>
                      </button>

                      {/* Right: + Video Shortcut */}
                      <button
                        type="button"
                        onClick={handleAddMediaSlide}
                        className="flex items-center gap-1 text-gray-500 hover:text-white transition-colors cursor-pointer ps-2 border-l border-gray-800"
                        title={translate("control:PresentationEditor.addVideoSlide", "Añadir Diapositiva de Video (+ 🎥)")}
                      >
                        <span className="text-[11px] font-black text-gray-400">+</span>
                        <Video size={14} className="text-gray-400" />
                      </button>
                      <button
                        type="button"
                        onClick={handleAddQuizSlide}
                        className="flex items-center gap-1 text-gray-500 hover:text-white transition-colors cursor-pointer ps-2 border-l border-gray-800"
                        title={translate("control:PresentationEditor.addQuizSlide", "Añadir Diapositiva de Quiz")}
                      >
                        <span className="text-[11px] font-black text-gray-400">+</span>
                        <HelpCircle size={14} className="text-gray-400" />
                      </button>

                      {handleAddPptxSlide && (
                        <button
                          type="button"
                          onClick={() => handleAddPptxSlide()}
                          className="flex items-center gap-1 text-amber-300/80 hover:text-amber-200 transition-colors cursor-pointer ps-2 border-l border-gray-800"
                          title={translate("control:PresentationEditor.addPresentationSlide", "Añadir Diapositiva de Presentación (PPTX)")}
                        >
                          <span className="text-[11px] font-black">+</span>
                          <PresentationIcon size={14} />
                          <span className="hidden sm:inline">{translate("control:PresentationEditor.presentation", "Presentación")}</span>
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  /* Text Editor Area (Quick Edit) */
                  mode === 'standard' ? (
                    <div className="flex flex-col gap-3">
                      <textarea
                        className={`${textareaClass} min-h-80 md:min-h-104`}
                        value={standardText}
                        onChange={e => setStandardText(e.target.value)}
                        placeholder={translate("control:PresentationEditor.chorusThisIsASampleChorusThisIsParagraph", "#Coro\nEste es un ejemplo de coro.\n\nEste es el párrafo 1.")}
                      />
                      <FormatLegend />
                    </div>
                  ) : (
                    <div className="flex flex-col gap-4">
                      <div className="flex flex-col gap-1.5">
                        <div className="flex items-center justify-between">
                          <label className="text-xs font-semibold uppercase tracking-wide text-gray-400">{translate("control:PresentationEditor.hebrew", "Hebreo")}</label>
                          <button
                            type="button"
                            onClick={handleTransliterate}
                            className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1.5 text-xs font-bold text-white hover:bg-blue-500"
                            title={translate("control:PresentationEditor.generateTransliterationOfHebrewText", "Generar transliteración del texto en hebreo")}
                          >
                            <Languages size={13} />
                            <span>{translate("control:PresentationEditor.transliterate", "Transliterar")}</span>
                          </button>
                        </div>
                        <textarea
                          className={`${textareaClass} min-h-80 md:min-h-96`}
                          value={hebText}
                          onChange={e => setHebText(e.target.value)}
                          dir="rtl"
                          placeholder={translate("control:PresentationEditor.myTitle1", "> Mi título\n#1\nשְׁמַע יִשְׂרָאֵל")}
                        />
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label className="text-xs font-semibold uppercase tracking-wide text-gray-400">{translate("control:PresentationEditor.transliteration", "Transliteración")}</label>
                        <textarea
                          className={`${textareaClass} min-h-80 md:min-h-96`}
                          value={transText}
                          onChange={e => setTransText(e.target.value)}
                          placeholder={translate("control:PresentationEditor.myTitleShemIsrael", "> Mi título\nShemá Israel")}
                        />
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label className="text-xs font-semibold uppercase tracking-wide text-gray-400">{translate("control:PresentationEditor.translation", "Traducción")}</label>
                        <textarea
                          className={`${textareaClass} min-h-80 md:min-h-96`}
                          value={traText}
                          onChange={e => setTraText(e.target.value)}
                          placeholder={translate("control:PresentationEditor.myTitleListenIsrael", "> Mi título\nEscucha Israel")}
                        />
                      </div>

                      <FormatLegend />
                    </div>
                  )
                )}
              </div>

)); };
