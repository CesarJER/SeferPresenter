import { translate } from '../../i18n/runtime';
import { sameValue } from '../../utils/catalogMerge';
import { useUiTranslation } from '../../i18n/useUiTranslation';
import React, { useCallback, useEffect, useState, useRef } from 'react';
import type { Presentation, PresentationStep, QuizData, Slide, VideoState, AppMode, ScriptureNavState } from '../../types/presentation';
import type { PptxProjectionState } from '../../types/pptx';
import {
  fetchPptxPackageCatalog,
  type PptxManifestError,
  type PptxPackageCatalogResult,
  type PptxPackageSummary,
} from '../../features/pptx/pptxPackagesApi';
import type { SeferReaderState } from '../../types/scripture';
import { transliterateText } from '../../utils/transliterate';
import { parseMediaSlideString, serializeMediaToText } from '../../utils/mediaUtils';
import {
  auditQuickScriptureReferences,
  auditSlideScriptureReferences,
  materializeScriptureSlides,
  parseScriptureTag,
  scriptureSlideToTag,
  type ScriptureAuditIssue,
} from '../../utils/scriptureLookup';
import { ArrowUp, Pencil, Maximize2, Minimize2, Music, ArrowUpDown } from 'lucide-react';
import SeferControlPanel from './SeferControlPanel';
import SeferControlPanelMini from './SeferControlPanelMini';
import { useSeferControlLogic } from '../../hooks/useSeferControlLogic';
import { MediaControls } from './MediaControls';
import SlideVisualizer from '../shared/SlideVisualizer';
import { BackgroundSelector } from './BackgroundSelector';
import { AudioPanel } from './AudioPanel';
import { PresentationList } from './PresentationList';
import { PresentationEditor } from './PresentationEditor';
import { CustomSearchSelect } from '../shared/CustomSearchSelect';
import type { AudioState, AudioSyncMap, AudioTimelineAction } from '../../types/audio';
import type { QuizOptionId, QuizSubslide, QuizTimerState } from '../../types/quiz';
import type { PendingControlAuthorization, LiveAudioControlState } from '../../types/liveAudio';
import type { WebSocketConnectionStatus } from '../../hooks/useWebSocket';
import type { RemoteCommandPayload } from '../../types/sync';

import ControlParticipationOwner from './ControlParticipationOwner';
import { useControllerAnswers } from '../../hooks/useQuizAnswers';
import { QuizControllerView } from '../quiz/QuizControllerView';
import { applyNeutralBrandingFallback } from '../../utils/branding';
import {
  looksLikeQuizBlock,
  makeDefaultQuizData,
  parseQuizBlock,
  parseResultProfiles,
  serializeQuizToText,
  serializeResultProfiles,
  calcMaxBaseCentipunts,
} from '../../utils/quizUtils';

interface MenuPopupProps {
  presentations: Presentation[];
  backgrounds: string[];
  currentPresentation: Presentation | null;
  currentSlideIndex: number;
  activeBackground: string;
  backgroundLock: boolean;
  onToggleBackgroundLock: (locked: boolean) => void;
  onSelectBackgroundOverride: (bg: string) => void;
  onSave: (p: Presentation) => void | Presentation | null | Promise<void | Presentation | null>;
  onSelectPresentation: (p: Presentation, slideIdx?: number, targetVerse?: string) => void;
  onSelectSlide: (idx: number) => void;
  onImport: (imported: Presentation[]) => void;
  isMediaMaster?: boolean;
  programAudioEnabled?: boolean;
  onProgramAudioEnabledChange?: (enabled: boolean) => void;
  videoState?: VideoState | null;
  onVideoStateChange?: (state: VideoState | null) => void;
  emitVideoTelemetry?: (state: VideoState) => void;
  emitCommand?: (payload: RemoteCommandPayload) => void;
  appMode?: AppMode;
  scriptureState?: ScriptureNavState | null;
  onToggleAppMode?: (mode: AppMode) => void;
  onProjectScripture?: (state: SeferReaderState, command?: 'navigate' | 'next' | 'previous') => void;
  onAddScriptureSlide?: (state: SeferReaderState, kind?: 'sefer' | 'tanaj') => void;
  onBoundaryReached?: (direction: 'next' | 'previous') => void;
  onUpdateScriptureFontSizes?: (sizes: { hebrewFontSize: number; combinedTextBaseSize: number }) => void;
  audioState: AudioState;
  audioSyncMaps: AudioSyncMap[];
  availableAudioFiles: string[];
  onAudioStateChange: (state: AudioState) => void;
  audioDispatchAction?: (action: AudioTimelineAction) => void;
  audioEstimatedPositionSec?: number;
  audioLoop?: boolean;
  onAudioSyncMapsChange: (maps: AudioSyncMap[], baseMaps?: AudioSyncMap[]) => void | AudioSyncMap[] | Promise<void | AudioSyncMap[]>;
  autoduckState?: import('../../types/sync').AutoduckState;
  onAutoduckStateChange?: (state: import('../../types/sync').AutoduckState) => void;
  onResetState?: (clearSession?: boolean, hardRefresh?: boolean) => void;
  quizSubslides?: QuizSubslide[];
  quizCurrentSubslideIndex?: number;
  quizTimerState?: QuizTimerState;
  quizPresenterDemoSelection?: QuizOptionId | null;
  quizMaxBaseCentipunts?: number;
  onQuizSubslideSelect?: (idx: number) => void;
  onQuizStartTimer?: () => void;
  onQuizPauseTimer?: () => void;
  onQuizResumeTimer?: () => void;
  onQuizResetTimer?: () => void;
  onQuizComplete?: () => void;
  onQuizDemoSelect?: (optionId: QuizOptionId | null) => void;
  onQuizPlayApplause?: () => void;
  onQuizPlayMal?: () => void;
  onQuizAdjustTimer?: (seconds: number) => void;
  controlAuthorization?: { role: string; verificationCode?: string; pendingControls?: PendingControlAuthorization[]; controlState?: LiveAudioControlState | null; presentationSessionId?: string | null; };
  onApproveControlRequest?: (sessionId: string) => void;
  onRejectControlRequest?: (sessionId: string) => void;
  wsSend?: (type: string, payload?: unknown) => boolean;
  subscribeToWsMessage?: (handler: (type: string, payload: Record<string, unknown>) => void) => () => void;
  wsStatus?: WebSocketConnectionStatus;
  controlSessionId?: string | null;
  audioOutputId?: string;
  steps?: PresentationStep[];
  currentStepIndex?: number;
  onSelectStep?: (stepIndex: number) => void;
  pptxState?: PptxProjectionState | null;
  pptxManifestErrors?: ReadonlyMap<string, PptxManifestError>;
  onReloadPptxManifests?: () => void;
}

const isTitleSlide = (slide: Slide) =>
  slide.id === 'slide-title' || slide.label === 'Título';

const mapScriptureDraftToSlide = (
  draft: Awaited<ReturnType<typeof materializeScriptureSlides>>[number],
): Slide => ({
  id: draft.id,
  label: draft.label,
  lines: draft.lines,
  type: draft.type,
  scriptureBook: draft.scriptureBook,
  scriptureChapter: draft.scriptureChapter,
  scriptureVerseStart: draft.scriptureVerseStart,
  scriptureVerseEnd: draft.scriptureVerseEnd,
});

const parseScriptureDirectiveFromText = async (text: string): Promise<Slide[] | null> => {
  const tag = parseScriptureTag(text);
  if (!tag) return null;
  const materialized = await materializeScriptureSlides(tag);
  return materialized.map(mapScriptureDraftToSlide);
};

;


const MenuPopup: React.FC<MenuPopupProps> = ({
  presentations,
  backgrounds,
  currentPresentation,
  currentSlideIndex,
  activeBackground,
  backgroundLock,
  onToggleBackgroundLock,
  onSelectBackgroundOverride,
  onSave,
  onSelectPresentation,
  onSelectSlide,
  onImport,
  isMediaMaster,
  programAudioEnabled,
  onProgramAudioEnabledChange,
  videoState = null,
  onVideoStateChange = () => { },
  emitVideoTelemetry,
  emitCommand,
  appMode = 'slides',
  scriptureState = null,
  onToggleAppMode = () => { },
  onProjectScripture = () => { },
  onAddScriptureSlide = () => { },
  onBoundaryReached = () => { },
  onUpdateScriptureFontSizes = () => { },
  audioState,
  audioSyncMaps,
  availableAudioFiles,
  onAudioStateChange,
  audioDispatchAction,
  audioEstimatedPositionSec,
  audioLoop,
  autoduckState,
  onAutoduckStateChange,
  onResetState,
  quizSubslides = [],
  quizCurrentSubslideIndex = 0,
  quizTimerState,
  quizPresenterDemoSelection = null,
  quizMaxBaseCentipunts,
  onQuizSubslideSelect = () => { },
  onQuizStartTimer = () => { },
  onQuizPauseTimer = () => { },
  onQuizResumeTimer = () => { },
  onQuizResetTimer = () => { },
  onQuizComplete = () => { },
  onQuizDemoSelect = () => { },
  onQuizPlayApplause = () => { },
  onQuizPlayMal = () => { },
  onQuizAdjustTimer = () => { },
  controlAuthorization,
  onApproveControlRequest,
  onRejectControlRequest,
  wsSend,
  subscribeToWsMessage,
  wsStatus,
  controlSessionId,
  audioOutputId,
  steps = [],
  currentStepIndex = 0,
  onSelectStep,
  pptxState = null,
  pptxManifestErrors,
  onReloadPptxManifests,
}) => {
  useUiTranslation('control');
  const controllerAnswers = useControllerAnswers(currentPresentation?.id ?? null);
  // ────────────────────────────────────────────────────────────────
  // States
  // ────────────────────────────────────────────────────────────────
  const activeSlide = currentPresentation && currentSlideIndex >= 0 && currentSlideIndex < currentPresentation.slides.length
    ? currentPresentation.slides[currentSlideIndex]
    : null;
  const quizQuestionSlides = currentPresentation?.slides.filter(
    (slide) => slide.type === 'quiz' && slide.quizData && !slide.quizData.isResultsSlide,
  ) ?? [];
  const fullQuizMaxBaseCentipunts = calcMaxBaseCentipunts(quizQuestionSlides.map((slide) => slide.quizData!));
  const effectiveQuizMaxBaseCentipunts = quizMaxBaseCentipunts ?? fullQuizMaxBaseCentipunts;
  const recalculateResultSlideIds = quizQuestionSlides
    .filter((slide) => controllerAnswers.getSubmittedCount(slide.id) > 0)
    .map((slide) => slide.id);
  const handleRecalculateQuizResults = () => {
    if (recalculateResultSlideIds.length === 0) return;
    emitCommand?.({ command: 'QUIZ_RECALCULATE_RESULTS', slideIds: recalculateResultSlideIds });
  };
  const handleClearQuizAnswers = async (slideId: string) => {
    try {
      if (await controllerAnswers.clearSlideAnswers(slideId)) {
        emitCommand?.({ command: 'QUIZ_CLEAR_QUESTION_RESULTS', slideId });
      }
    } catch {
      alert(translate("control:MenuPopup.couldNotConfirmAnswerDeletionCheckTheConnectionControl", "No se pudo confirmar el borrado de respuestas. Comprueba la conexión, la autorización de Control y el estado del servidor antes de reintentar."));
    }
  };
  const isActiveScriptureSlide = !!activeSlide && (activeSlide.type === 'sefer' || activeSlide.type === 'tanaj' || !!activeSlide.scriptureBook);
  const scriptureController = useSeferControlLogic({
    keyboardMode: appMode === 'seferManual' ? 'manual' : isActiveScriptureSlide && scriptureState ? 'projected' : null,
    onProject: onProjectScripture,
    onDeactivate: () => onToggleAppMode('slides'),
    onAddSlide: onAddScriptureSlide,
    onBoundaryReached,
    restoredState: scriptureState,
    onUpdateFontSizes: onUpdateScriptureFontSizes,
  });
  const resolvedScriptureState = scriptureController.currentVerse;

  const [id, setId] = useState('');
  const [title, setTitle] = useState('');
  const [bg, setBg] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [availableTags, setAvailableTags] = useState<string[]>([]);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isMusicPanelOpen, setIsMusicPanelOpen] = useState(false);
  const [voiceSuggestionsTarget, setVoiceSuggestionsTarget] = useState<HTMLDivElement | null>(null);

  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const resetDialogRef = useRef<HTMLDivElement>(null);
  const resetCancelButtonRef = useRef<HTMLButtonElement>(null);
  const resetTriggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!showResetConfirm) return;
    resetTriggerRef.current = document.activeElement as HTMLElement | null;
    resetCancelButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setShowResetConfirm(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = Array.from(
        resetDialogRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') || [],
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      resetTriggerRef.current?.focus();
    };
  }, [showResetConfirm]);

  // ────────────────────────────────────────────────────────────────
  // Effects
  // ────────────────────────────────────────────────────────────────
  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch((err) => {
        console.error(`Error attempting to enable fullscreen: ${err.message}`);
      });
    } else {
      document.exitFullscreen();
    }
  };

  const handleOpenAudioEditor = () => {
    const width = 1100;
    const height = 800;
    const left = (window.screen.width - width) / 2;
    const top = (window.screen.height - height) / 2;

    window.open(
      `${window.location.origin}/audio-editor`,
      '_blank',
      `width=${width},height=${height},top=${top},left=${left},resizable=yes,scrollbars=yes`
    );
  };

  const [mode, setMode] = useState<'standard' | 'trilingual'>('standard');
  const [fontScale, setFontScale] = useState(1);
  const [standardText, setStandardText] = useState('');
  const [hebText, setHebText] = useState('');
  const [transText, setTransText] = useState('');
  const [traText, setTraText] = useState('');

  // Estados reactivos para la gestión de diapositivas del editor visual
  const [slides, setSlides] = useState<Slide[]>([]);
  const [isTableMode, setIsTableMode] = useState(true);

  const showScriptureAudit = (action: string, issues: ScriptureAuditIssue[]) => {
    const details = issues.map((issue, index) => `${index + 1}. ${issue.location}: ${issue.message}`).join('\n');
    alert(translate('control:scriptureAudit', 'No se puede {{action}}. Se encontraron {{count}} errores en citas bíblicas:\n\n{{details}}\n\nCorrige las referencias y vuelve a intentarlo.', { action, count: issues.length, details }));
  };

  const auditQuickEditor = async (action: string) => {
    try {
      const primaryText = mode === 'standard' ? standardText : hebText;
      const issues = await auditQuickScriptureReferences(primaryText);
      if (issues.length === 0) return true;
      showScriptureAudit(action, issues);
      return false;
    } catch (error) {
      console.error('Error auditing scripture references', error);
      alert(translate("control:MenuPopup.cannotBecauseBiblicalReferencesCouldNotBeCheckedVerify", "No se puede {{value1}} porque no fue posible comprobar las citas bíblicas. Verifica que metadata.json esté disponible y vuelve a intentarlo.", { value1: action }));
      return false;
    }
  };

  // NUEVOS estados para visor/reproducción reestructurado
  const [editorMode, setEditorMode] = useState<'list' | 'edit'>('list');
  const [isSavingPresentation, setIsSavingPresentation] = useState(false);
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});
  const [pptxCatalog, setPptxCatalog] = useState<PptxPackageCatalogResult | null>(null);
  const [pptxCatalogLoading, setPptxCatalogLoading] = useState(false);

  const loadPptxCatalog = useCallback(async () => {
    setPptxCatalogLoading(true);
    try {
      const result = await fetchPptxPackageCatalog();
      setPptxCatalog(result);
    } catch (error) {
      setPptxCatalog({
        available: false,
        status: 'ERROR',
        reason: 'PPTX_CATALOG_FETCH_ERROR',
        message: error instanceof Error ? error.message : 'Error consultando paquetes PPTX',
        packages: [],
        errors: [],
      });
    } finally {
      setPptxCatalogLoading(false);
    }
  }, []);

  useEffect(() => {
    if (editorMode === 'edit') {
      void loadPptxCatalog();
      onReloadPptxManifests?.();
    }
  }, [editorMode, loadPptxCatalog, onReloadPptxManifests]);

  useEffect(() => {
    fetch('/api/public-catalogs')
      .then(r => r.json())
      .then((catalogs: Array<{ tags?: string[] }>) => {
        const allTags = new Set(catalogs.flatMap(c => c.tags || []));
        setAvailableTags(Array.from(allTags));
      })
      .catch(err => console.error('Error fetching public catalogs tags', err));
  }, []);
  // Local video state for scrubbing (prevents slider fighting telemetry)



  // Store loaded durations of videos to clamp row-level duration editor inputs
  const [videoDurations, setVideoDurations] = useState<Record<string, number>>({});
  const loadedPathsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const videoPaths = new Set<string>();
    slides.forEach(slide => {
      if (slide.type === 'media' && slide.mediaSrc && /\.(mp4|webm|ogg|mov)$/i.test(slide.mediaSrc)) {
        videoPaths.add(slide.mediaSrc);
      }
    });

    const toLoad = Array.from(videoPaths).filter(src => !loadedPathsRef.current.has(src));
    if (toLoad.length === 0) return;

    toLoad.forEach(src => loadedPathsRef.current.add(src));

    const loadVideoDuration = (src: string): Promise<number> => {
      return new Promise((resolve) => {
        const video = document.createElement('video');
        video.preload = 'none';
        video.src = src;
        video.onloadedmetadata = () => {
          resolve(video.duration);
        };
        video.onerror = () => {
          resolve(0);
        };
        setTimeout(() => {
          resolve(0);
        }, 5000);
      });
    };

    Promise.all(
      toLoad.map(async (src) => {
        const duration = await loadVideoDuration(src);
        return { src, duration };
      })
    ).then((results) => {
      setVideoDurations(prev => {
        const next = { ...prev };
        results.forEach(({ src, duration }) => {
          if (duration > 0) {
            next[src] = duration;
          }
        });
        return next;
      });
    });
  }, [slides, backgrounds]);





  // ────────────────────────────────────────────────────────────────
  // Handlers
  // ────────────────────────────────────────────────────────────────
  const handleNew = useCallback(() => {
    setId(Date.now().toString());
    setTitle('');
    setBg(backgrounds[0] || '');
    setMode('standard');
    setFontScale(1);
    setStandardText('');
    setHebText('');
    setTransText('');
    setTraText('');
    setSlides([
      { id: 'slide-title', label: 'Título', lines: ['', '-', '-'] }
    ]);
    setIsTableMode(true);
  }, [
    backgrounds,
    setBg,
    setFontScale,
    setHebText,
    setId,
    setIsTableMode,
    setMode,
    setSlides,
    setStandardText,
    setTitle,
    setTraText,
    setTransText,
  ]);

  const handleStartEditing = (p: Presentation) => {
    setEditorMode('edit');
    setId(p.id);
    setTitle(p.title);
    setBg(p.background);
    setTags(p.tags || []);
    setMode(p.mode);
    setFontScale(p.fontScale ?? 1);
    setSlides(p.slides);
    setIsTableMode(true);

    const contentSlides = p.slides.filter(slide => !isTitleSlide(slide));
    const titleSlide = p.slides.find(isTitleSlide);

    // Pre-computación para modo estándar
    const titleLine = titleSlide?.lines[0];
    const titleBlock = titleSlide ? `> ${titleLine ?? ''}` : '';
    const parts = [
      titleBlock,
      ...contentSlides.map(slide => (slide.label ? `#${slide.label}\n` : '') + (slide.lines[0] || ''))
    ].filter(Boolean);
    setStandardText(parts.join('\n\n'));

    // Pre-computación para modo trilingüe
    const titleLines = titleSlide?.lines ?? ['', '', ''];
    const buildTitleBlock = (value: string) => (value.trim() ? `> ${value}` : '');

    setHebText(
      [buildTitleBlock(titleLines[0] || ''), ...contentSlides.map(slide => (slide.label ? `#${slide.label}\n` : '') + (slide.lines[0] || ''))]
        .filter(Boolean)
        .join('\n\n')
    );
    setTransText(
      [buildTitleBlock(titleLines[1] || ''), ...contentSlides.map(slide => slide.lines[1] || '')]
        .filter(Boolean)
        .join('\n\n')
    );
    setTraText(
      [buildTitleBlock(titleLines[2] || ''), ...contentSlides.map(slide => slide.lines[2] || '')]
        .filter(Boolean)
        .join('\n\n')
    );
  };

  const handleStartEditingNew = () => {
    setEditorMode('edit');
    setId(Date.now().toString());
    setTitle('');
    setBg(backgrounds[0] || '');
    setTags([]);
    setMode('standard');
    setFontScale(1);
    setStandardText('');
    setHebText('');
    setTransText('');
    setTraText('');
    setSlides([
      { id: 'slide-title', label: 'Título', lines: ['', '-', '-'] }
    ]);
    setIsTableMode(true);
  };

  useEffect(() => {
    if (editorMode === 'edit') return; // Preservar estado si el operador está editando activamente

    if (!currentPresentation) {
      handleNew();
      return;
    }

    setId(currentPresentation.id);
    setTitle(currentPresentation.title);
    setBg(currentPresentation.background);
    setMode(currentPresentation.mode);
    setFontScale(currentPresentation.fontScale ?? 1);
    setSlides(currentPresentation.slides);
    setIsTableMode(true);

    const contentSlides = currentPresentation.slides.filter(slide => !isTitleSlide(slide));

    // Pre-computación para modo estándar
    const titleSlide = currentPresentation.slides.find(isTitleSlide);
    const titleLine = titleSlide?.lines[0];
    const titleBlock = titleSlide ? `> ${titleLine ?? ''}` : '';

    const parts = [
      titleBlock,
      ...contentSlides.map(slide => (slide.label ? `#${slide.label}\n` : '') + (slide.lines[0] || ''))
    ].filter(Boolean);
    setStandardText(parts.join('\n\n'));

    // Pre-computación para modo trilingüe
    const titleLines = titleSlide?.lines ?? ['', '', ''];
    const buildTitleBlock = (value: string) => (value.trim() ? `> ${value}` : '');

    setHebText(
      [buildTitleBlock(titleLines[0] || ''), ...contentSlides.map(slide => (slide.label ? `#${slide.label}\n` : '') + (slide.lines[0] || ''))]
        .filter(Boolean)
        .join('\n\n')
    );
    setTransText(
      [buildTitleBlock(titleLines[1] || ''), ...contentSlides.map(slide => slide.lines[1] || '')]
        .filter(Boolean)
        .join('\n\n')
    );
    setTraText(
      [buildTitleBlock(titleLines[2] || ''), ...contentSlides.map(slide => slide.lines[2] || '')]
        .filter(Boolean)
        .join('\n\n')
    );
  }, [currentPresentation, backgrounds, editorMode, handleNew]);

  const getStandardTextFromSlides = (slidesList: Slide[]): string => {
    const contentSlides = slidesList.filter(slide => !isTitleSlide(slide));
    const titleSlide = slidesList.find(isTitleSlide);
    const titleLine = titleSlide?.lines[0];
    const titleBlock = titleSlide ? `> ${titleLine ?? ''}` : '';

    const parts = [
      titleBlock,
      ...contentSlides.map(slide => {
        const tag = scriptureSlideToTag(slide);
        const content = slide.type === 'quiz' && slide.quizData
          ? slide.quizData.isResultsSlide && slide.quizData.resultProfiles
            ? serializeResultProfiles(slide.quizData.resultProfiles)
            : serializeQuizToText(slide.quizData)
          : tag || (slide.lines[0] || '');
        return (slide.label ? `#${slide.label}\n` : '') + content;
      })
    ].filter(Boolean);

    return parts.join('\n\n');
  };

  const getTrilingualTextFromSlides = (slidesList: Slide[], index: number): string => {
    const contentSlides = slidesList.filter(slide => !isTitleSlide(slide));
    const titleSlide = slidesList.find(isTitleSlide);
    const titleLine = titleSlide?.lines[index] ?? '';
    const titleBlock = titleLine.trim() || titleSlide ? `> ${titleLine}` : '';

    const parts = [
      titleBlock,
      ...contentSlides.map(slide => {
        const tag = scriptureSlideToTag(slide);
        const content = tag && index === 0 ? tag : (slide.lines[index] || '');
        return (index === 0 && slide.label ? `#${slide.label}\n` : '') + content;
      })
    ].filter(Boolean);

    return parts.join('\n\n');
  };

  const toggleEditMode = async () => {
    if (isTableMode) {
      if (slides.some((slide) => slide.type === 'pptx')) {
        alert('Las presentaciones con bloques PPTX deben editarse en vista Tabla.');
        return;
      }
      // De Tabla a Texto Rápido:
      if (mode === 'standard') {
        setStandardText(getStandardTextFromSlides(slides));
      } else {
        setHebText(getTrilingualTextFromSlides(slides, 0));
        setTransText(getTrilingualTextFromSlides(slides, 1));
        setTraText(getTrilingualTextFromSlides(slides, 2));
      }
      setIsTableMode(false);
    } else {
      // De Texto Rápido a Tabla:
      if (!await auditQuickEditor(translate('control:switchToTable', 'cambiar a la vista de tabla'))) return;
      const parsed = await buildSlidesForSave();
      const merged = parsed.slides.map((pSlide, idx) => {
        const existing = slides[idx] || slides.find(s => s.id === pSlide.id);
        return {
          ...pSlide,
          background: existing?.background || pSlide.background
        };
      });
      setSlides(merged);
      setMode(parsed.mode);
      setIsTableMode(true);
    }
  };

  const handleModeChange = async (newMode: 'standard' | 'trilingual') => {
    if (newMode === mode) return;

    if (!isTableMode && !await auditQuickEditor(translate('control:switchMode', 'cambiar al modo {{mode}}', { mode: newMode === 'trilingual' ? '3x' : '1x' }))) return;

    setMode(newMode);

    if (isTableMode) {
      const newSlides = slides.map(slide => {
        if (newMode === 'trilingual') {
          const l1 = slide.lines[1] !== undefined && slide.lines[1] !== '' ? slide.lines[1] : '-';
          const l2 = slide.lines[2] !== undefined && slide.lines[2] !== '' ? slide.lines[2] : '-';
          return {
            ...slide,
            lines: [slide.lines[0] || '', l1, l2]
          };
        } else {
          return {
            ...slide,
            lines: [slide.lines[0] || '', '-', '-']
          };
        }
      });
      setSlides(newSlides);
    } else {
      const parsed = await buildSlidesForSave();
      if (newMode === 'trilingual') {
        const mapped = parsed.slides.map(slide => {
          if (slide.type === 'tanaj' || slide.type === 'sefer' || slide.scriptureBook) {
            return slide;
          }
          return {
            ...slide,
            lines: [slide.lines[0] || '', slide.lines[1] || '-', slide.lines[2] || '-']
          };
        });
        setSlides(mapped);
        setHebText(getTrilingualTextFromSlides(mapped, 0));
        setTransText(getTrilingualTextFromSlides(mapped, 1));
        setTraText(getTrilingualTextFromSlides(mapped, 2));
      } else {
        const mapped = parsed.slides.map(slide => {
          return {
            ...slide,
            lines: [scriptureSlideToTag(slide) || slide.lines[0] || '', '-', '-']
          };
        });
        setSlides(mapped);
        setStandardText(getStandardTextFromSlides(mapped));
      }
    }
  };

  const handleAddSlide = () => {
    const randomSuffix = Math.random().toString(36).substring(2, 9);
    const newId = `slide-${slides.length}-${Date.now()}-${randomSuffix}`;
    const newLabel = (slides.length).toString();
    const newSlide: Slide = { id: newId, label: newLabel, lines: [] };
    newSlide.lines = ['', '-', '-'];
    setSlides([...slides, newSlide]);
  };

  /*
  // @ts-expect-error - Keep for future image slide functionality
  const _handleAddImageSlide = () => {
    const randomSuffix = Math.random().toString(36).substring(2, 9);
    const newId = `slide-img-${slides.length}-${Date.now()}-${randomSuffix}`;
    const newLabel = (slides.length).toString();
    const newSlide: Slide = { id: newId, label: newLabel, lines: [] };
    newSlide.lines = ['[IMAGE]', '-', '-'];
    setSlides([...slides, newSlide]);
  };
  */

  const handleAddMediaSlide = () => {
    const randomSuffix = Math.random().toString(36).substring(2, 9);
    const newId = `slide-video-${slides.length}-${Date.now()}-${randomSuffix}`;
    const newLabel = (slides.length).toString();
    const newSlide: Slide = {
      id: newId,
      label: newLabel,
      lines: [],
      type: 'media' as const,
      mediaSrc: '',
      mediaVolume: 0.8,
      mediaSpeed: 1.0,
      mediaLoop: true,
      mediaPresenterNav: true
    };
    newSlide.lines = ['[VIDEO - "" - 0.8 - 1.0 - 1 - 1]', '-', '-'];

    setSlides([...slides, newSlide]);
  };

  const handleAddQuizSlide = () => {
    const randomSuffix = Math.random().toString(36).substring(2, 9);
    const newId = `slide-quiz-${slides.length}-${Date.now()}-${randomSuffix}`;
    const newLabel = slides.length.toString();
    const quizData = makeDefaultQuizData();
    const newSlide: Slide = {
      id: newId,
      label: newLabel,
      lines: [serializeQuizToText(quizData), '-', '-'],
      type: 'quiz',
      quizData,
    };

    setSlides([...slides, newSlide]);
  };

  const handleAddPptxSlide = (pkg?: PptxPackageSummary) => {
    const randomSuffix = Math.random().toString(36).substring(2, 9);
    const newId = `slide-pptx-${slides.length}-${Date.now()}-${randomSuffix}`;
    const newLabel = slides.length.toString();
    if (!pkg) {
      setSlides([
        ...slides,
        {
          id: newId,
          label: newLabel,
          lines: [],
          type: 'pptx',
        },
      ]);
      return;
    }
    if (!pkg.firstStop || !pkg.lastStop) {
      alert('El paquete PPTX seleccionado no contiene paradas válidas.');
      return;
    }
    const newSlide: Slide = {
      id: newId,
      label: newLabel,
      lines: [],
      type: 'pptx',
      pptx: {
        packageId: pkg.packageId,
        range: {
          first: { ...pkg.firstStop },
          last: { ...pkg.lastStop },
        },
        excludedStops: [],
        playback: 'manual',
        background: { mode: 'none' },
      },
    };
    setSlides([...slides, newSlide]);
  };

  const handleChangeSlideType = (idx: number, newType: Slide['type']) => {
    const updated = [...slides];
    const slide = { ...updated[idx] };
    delete slide.pptx;

    if (newType === 'text') {
      delete slide.type;
      delete slide.quizData;
      delete slide.mediaSrc;
      delete slide.mediaVolume;
      delete slide.mediaSpeed;
      delete slide.mediaStart;
      delete slide.mediaEnd;
      delete slide.mediaPresenterNav;
      delete slide.scriptureBook;
      delete slide.scriptureChapter;
      delete slide.scriptureVerseStart;
      delete slide.scriptureVerseEnd;

      const cleanLine = (l: string) => {
        if (l.trim() === '[IMAGE]' || l.trim().startsWith('[VIDEO')) return '';
        return l;
      };
      const cleanLines = slide.lines.map(cleanLine);
      slide.lines = [
        cleanLines[0] || '',
        cleanLines[1] !== undefined ? cleanLines[1] : '-',
        cleanLines[2] !== undefined ? cleanLines[2] : '-'
      ];
    } else if (newType === 'media') {
      slide.type = 'media';
      delete slide.quizData;
      slide.mediaSrc = slide.mediaSrc || '';
      slide.mediaFit = slide.mediaFit ?? 'cover';
      slide.mediaPresenterNav = slide.mediaPresenterNav ?? true;
      slide.mediaShowBg = slide.mediaShowBg ?? true;
      slide.mediaLoop = slide.mediaLoop ?? true;
      slide.mediaVolume = slide.mediaVolume ?? 0.8;
      slide.mediaSpeed = slide.mediaSpeed ?? 1.0;
      slide.mediaStart = slide.mediaStart ?? undefined;
      slide.mediaEnd = slide.mediaEnd ?? undefined;

      delete slide.scriptureBook;
      delete slide.scriptureChapter;
      delete slide.scriptureVerseStart;
      delete slide.scriptureVerseEnd;

      slide.lines = [serializeMediaToText(slide)];
    } else if (newType === 'quiz') {
      const quizData = slide.quizData ?? makeDefaultQuizData();
      slide.type = 'quiz';
      slide.quizData = quizData;
      delete slide.mediaSrc;
      delete slide.mediaVolume;
      delete slide.mediaSpeed;
      delete slide.mediaStart;
      delete slide.mediaEnd;
      delete slide.mediaPresenterNav;
      delete slide.scriptureBook;
      delete slide.scriptureChapter;
      delete slide.scriptureVerseStart;
      delete slide.scriptureVerseEnd;
      slide.lines = [serializeQuizToText(quizData), '-', '-'];
    } else if (newType === 'tanaj' || newType === 'sefer') {
      slide.type = newType;
      delete slide.quizData;
    } else if (newType === 'pptx') {
      slide.type = 'pptx';
      delete slide.quizData;
      delete slide.mediaSrc;
      delete slide.mediaVolume;
      delete slide.mediaSpeed;
      delete slide.mediaStart;
      delete slide.mediaEnd;
      delete slide.mediaPresenterNav;
      delete slide.scriptureBook;
      delete slide.scriptureChapter;
      delete slide.scriptureVerseStart;
      delete slide.scriptureVerseEnd;
      slide.lines = [];
    }

    updated[idx] = slide;
    setSlides(updated);
  };

  const handleUpdateVideoParams = (
    idx: number,
    params: { mediaSrc?: string; mediaFit?: 'cover' | 'contain' | 'fill'; volume?: number; speed?: number; loop?: boolean; presenterNav?: boolean; mediaShowBg?: boolean; startTime?: number; endTime?: number }
  ) => {
    const updated = [...slides];
    const slide = { ...updated[idx] };
    if (slide.type === 'media') {
      if ('mediaSrc' in params) slide.mediaSrc = params.mediaSrc;
      if ('mediaFit' in params) slide.mediaFit = params.mediaFit;
      if ('volume' in params) slide.mediaVolume = params.volume;
      if ('speed' in params) slide.mediaSpeed = params.speed;
      if ('loop' in params) slide.mediaLoop = params.loop;
      if ('presenterNav' in params) slide.mediaPresenterNav = params.presenterNav;
      if ('mediaShowBg' in params) slide.mediaShowBg = params.mediaShowBg;
      if ('startTime' in params) slide.mediaStart = params.startTime;
      if ('endTime' in params) slide.mediaEnd = params.endTime;

      slide.lines = [serializeMediaToText(slide), '-', '-'];
    }

    updated[idx] = slide;
    setSlides(updated);
  };

  const handleUpdateImagePresenterNav = (idx: number, visible: boolean) => {
    const updated = [...slides];
    const slide = { ...updated[idx] };
    if (slide.lines[0]?.trim() === '[IMAGE]') {
      slide.mediaPresenterNav = visible;
      updated[idx] = slide;
      setSlides(updated);
    }
  };

  const handleUpdateQuizData = (idx: number, quizData: QuizData) => {
    const updated = [...slides];
    const slide = { ...updated[idx], type: 'quiz' as const, quizData };
    slide.lines = [
      quizData.isResultsSlide && quizData.resultProfiles
        ? serializeResultProfiles(quizData.resultProfiles)
        : serializeQuizToText(quizData),
      slide.lines[1] ?? '-',
      slide.lines[2] ?? '-',
    ];
    updated[idx] = slide;
    setSlides(updated);
  };

  const handleDeleteSlide = (idx: number) => {
    if (idx === 0) return; // Portada es indestructible
    const updated = slides.filter((_, i) => i !== idx);
    setSlides(updated);
  };

  const handleMoveUp = (idx: number) => {
    if (idx <= 1) return; // Portada fija, y la primera diapositiva de contenido no puede ir sobre portada
    const updated = [...slides];
    const temp = updated[idx];
    updated[idx] = updated[idx - 1];
    updated[idx - 1] = temp;
    setSlides(updated);
  };

  const handleMoveDown = (idx: number) => {
    if (idx === 0 || idx === slides.length - 1) return; // Portada fija, y la última no puede bajar más
    const updated = [...slides];
    const temp = updated[idx];
    updated[idx] = updated[idx + 1];
    updated[idx + 1] = temp;
    setSlides(updated);
  };

  const handleUpdateLabel = (idx: number, newLabel: string) => {
    const updated = [...slides];
    updated[idx] = { ...updated[idx], label: newLabel };
    setSlides(updated);
  };

  const handleUpdateScriptureSlide = (
    idx: number,
    payload: {
      scriptureBook: string;
      scriptureChapter: string;
      scriptureVerseStart: string;
      scriptureVerseEnd?: string;
      label: string;
    }
  ) => {
    const updated = [...slides];
    const slide = { ...updated[idx] };
    const nextKind = slide.type === 'tanaj' ? 'tanaj' : 'sefer';
    slide.type = nextKind;
    slide.scriptureBook = payload.scriptureBook;
    slide.scriptureChapter = payload.scriptureChapter;
    slide.scriptureVerseStart = payload.scriptureVerseStart;
    slide.scriptureVerseEnd = payload.scriptureVerseEnd || payload.scriptureVerseStart;
    slide.label = payload.label;
    updated[idx] = slide;
    setSlides(updated);
  };

  const handleUpdateScriptureVerseBackground = (idx: number, verse: string, bgValue: string) => {
    const updated = [...slides];
    const slide = { ...updated[idx] };
    const nextBackgrounds = { ...(slide.scriptureVerseBackgrounds ?? {}) };
    if (!bgValue || bgValue === 'Principal') {
      delete nextBackgrounds[verse];
    } else {
      nextBackgrounds[verse] = bgValue;
    }
    slide.scriptureVerseBackgrounds = nextBackgrounds;
    updated[idx] = slide;
    setSlides(updated);
  };

  const handleUpdateLine = (slideIdx: number, lineIdx: number, textValue: string) => {
    const updated = [...slides];
    const newLines = [...updated[slideIdx].lines];
    newLines[lineIdx] = textValue;
    updated[slideIdx] = { ...updated[slideIdx], lines: newLines };
    setSlides(updated);
  };

  const handleUpdateSlideBg = (idx: number, bgValue: string) => {
    const updated = [...slides];
    updated[idx] = { ...updated[idx], background: bgValue };
    setSlides(updated);
  };

  const handleMovePresentationUp = (idx: number) => {
    if (idx <= 0) return;
    const updated = [...presentations];
    const temp = updated[idx];
    updated[idx] = updated[idx - 1];
    updated[idx - 1] = temp;
    onImport(updated);
  };

  const handleMovePresentationDown = (idx: number) => {
    if (idx >= presentations.length - 1) return;
    const updated = [...presentations];
    const temp = updated[idx];
    updated[idx] = updated[idx + 1];
    updated[idx + 1] = temp;
    onImport(updated);
  };

  const handleDeletePresentation = (idx: number) => {
    const p = presentations[idx];
    if (window.confirm(translate("control:MenuPopup.permanentlyDeleteThePresentation", "¿Estás seguro de que deseas eliminar permanentemente la presentación \"{{value1}}\"?", { value1: p.title }))) {
      const updated = presentations.filter((_, i) => i !== idx);
      onImport(updated);
    }
  };

  const handleSortPresentationsAZ = () => {
    const cleanForSort = (str: string) =>
      (str || '')
        .replace(/[¡!¿?]/g, '')
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');

    const sorted = [...presentations].sort((a, b) =>
      cleanForSort(a.title).localeCompare(cleanForSort(b.title))
    );
    onImport(sorted);
  };

  const handleTransliterateRow = (idx: number) => {
    const updated = [...slides];
    const hebLine = updated[idx].lines[0] || '';
    const newLines = [...updated[idx].lines];
    newLines[1] = transliterateText(hebLine);
    updated[idx] = { ...updated[idx], lines: newLines };
    setSlides(updated);
  };

  const handleTransliterateAllTable = () => {
    const updated = slides.map(slide => {
      const hebLine = slide.lines[0] || '';
      const newLines = [...slide.lines];
      newLines[1] = transliterateText(hebLine);
      return { ...slide, lines: newLines };
    });
    setSlides(updated);
  };

  const handleTransliterate = () => {
    const paragraphs = hebText.split(/\n\n+/);
    const newTrans = paragraphs.map(p => {
      const lines = p.split('\n');
      if (lines[0].startsWith('#')) {
        return lines.slice(1).map(l => transliterateText(l)).join('\n');
      }
      return lines.map(l => transliterateText(l)).join('\n');
    }).join('\n\n');
    setTransText(newTrans);
  };

  const parseStandardSlides = (): Slide[] => {
    const parts = standardText.split(/\n\n+/);
    const titleLines: string[] = [];
    const contentParts: string[] = [];
    let hasTitleMarker = false;

    parts.forEach(part => {
      const lines = part.split('\n');
      const hasMarker = lines.some(line => line.startsWith('>'));
      if (hasMarker) hasTitleMarker = true;
      const titleMarkers = lines.filter(line => line.startsWith('>')).map(line => line.substring(1).trim());
      const con = lines.filter(line => !line.startsWith('>')).join('\n');
      if (titleMarkers.length > 0) titleLines.push(...titleMarkers);
      if (con.trim()) contentParts.push(con);
    });

    const titleSlide: Slide = {
      id: 'slide-title',
      label: 'Título',
      lines: [hasTitleMarker ? titleLines.join('\n') : (titleLines.join('\n') || title.trim()), '-', '-']
    };

    let autoId = 1;
    const parsed = contentParts
      .map((part, idx) => {
        const lines = part.split('\n');
        let label: string;
        let content = part;
        if (lines[0].startsWith('#')) {
          label = lines[0].substring(1).trim();
          content = lines.slice(1).join('\n');
        } else {
          label = autoId.toString();
          autoId++;
        }

        const videoData = parseMediaSlideString(content);
        const randomSuffix = Math.random().toString(36).substring(2, 9);
        const resultProfiles = parseResultProfiles(content);
        if (resultProfiles.length > 0) {
          return {
            id: `slide-${idx}-${Date.now()}-${randomSuffix}`,
            label,
            lines: [content.trim(), '-', '-'],
            type: 'quiz' as const,
            quizData: {
              question: '',
              options: [],
              timerSeconds: 30,
              randomize: false,
              multiSelect: false,
              isResultsSlide: true,
              resultProfiles,
            },
          };
        }

        if (looksLikeQuizBlock(content)) {
          const quiz = parseQuizBlock(content);
          if (quiz.ok) {
            if (quiz.warnings.length > 0) {
              console.warn('Quiz parse warnings', quiz.warnings);
            }
            return {
              id: `slide-${idx}-${Date.now()}-${randomSuffix}`,
              label,
              lines: [content.trim(), '-', '-'],
              type: 'quiz' as const,
              quizData: quiz.data,
            };
          }
        }

        if (videoData) {
          return {
            id: `slide-${idx}-${Date.now()}-${randomSuffix}`,
            label,
            lines: [content.trim(), '-', '-'],
            type: 'media' as const,
            mediaSrc: videoData.mediaSrc,
            mediaVolume: videoData.volume,
            mediaSpeed: videoData.speed,
            mediaLoop: videoData.loop,
            mediaStart: videoData.startTime,
            mediaEnd: videoData.endTime
          };
        }

        return { id: `slide-${idx}-${Date.now()}-${randomSuffix}`, label, lines: [content.trim(), '-', '-'] };
      })
      .filter(slide => slide.lines[0].length > 0);

    return [titleSlide, ...parsed];
  };

  const parseTrilingualSlides = (): Slide[] => {
    const getTitleAndContent = (text: string) => {
      const titleLines: string[] = [];
      const content: string[] = [];

      text.split(/\n\n+/).forEach(part => {
        const lines = part.split('\n');
        const titleMarkers = lines.filter(line => line.startsWith('>')).map(line => line.substring(1).trim());
        const body = lines.filter(line => !line.startsWith('>')).join('\n');
        if (titleMarkers.length > 0) titleLines.push(...titleMarkers);
        if (body.trim()) content.push(body);
      });

      return { title: titleLines.join('\n'), content };
    };

    const hebData = getTitleAndContent(hebText);
    const transData = getTitleAndContent(transText);
    const traData = getTitleAndContent(traText);
    const maxLen = Math.max(hebData.content.length, transData.content.length, traData.content.length);

    const rows = Array.from({ length: maxLen }, (_, i) => ({
      hebrew: hebData.content[i] || '',
      transliteration: transData.content[i] || '',
      translation: traData.content[i] || ''
    }));

    const titleSlide: Slide = {
      id: 'slide-title',
      label: 'Título',
      lines: [hebData.title || '', transData.title || '-', traData.title || '-']
    };

    let autoId = 1;
    const parsed = rows
      .map((row, idx) => {
        const lines = row.hebrew.split('\n');
        let label: string;
        let contentHeb = row.hebrew;

        if (lines[0].startsWith('#')) {
          label = lines[0].substring(1).trim();
          contentHeb = lines.slice(1).join('\n');
        } else {
          label = autoId.toString();
          autoId++;
        }

        const videoData = parseMediaSlideString(contentHeb) || parseMediaSlideString(row.transliteration) || parseMediaSlideString(row.translation);
        const randomSuffix = Math.random().toString(36).substring(2, 9);
        const resultProfiles = parseResultProfiles(contentHeb);
        if (resultProfiles.length > 0) {
          return {
            id: `slide-${idx}-${Date.now()}-${randomSuffix}`,
            label,
            lines: [contentHeb.trim(), '-', '-'],
            type: 'quiz' as const,
            quizData: {
              question: '',
              options: [],
              timerSeconds: 30,
              randomize: false,
              multiSelect: false,
              isResultsSlide: true,
              resultProfiles,
            },
          };
        }

        if (looksLikeQuizBlock(contentHeb)) {
          const quiz = parseQuizBlock(contentHeb);
          if (quiz.ok) {
            if (quiz.warnings.length > 0) {
              console.warn('Quiz parse warnings', quiz.warnings);
            }
            return {
              id: `slide-${idx}-${Date.now()}-${randomSuffix}`,
              label,
              lines: [contentHeb.trim(), '-', '-'],
              type: 'quiz' as const,
              quizData: quiz.data,
            };
          }
        }

        if (videoData) {
          return {
            id: `slide-${idx}-${Date.now()}-${randomSuffix}`,
            label,
            lines: [contentHeb.trim(), row.transliteration.trim() || '-', row.translation.trim() || '-'],
            type: 'media' as const,
            mediaSrc: videoData.mediaSrc,
            mediaVolume: videoData.volume,
            mediaSpeed: videoData.speed,
            mediaLoop: videoData.loop,
            mediaStart: videoData.startTime,
            mediaEnd: videoData.endTime
          };
        }

        return {
          id: `slide-${idx}-${Date.now()}-${randomSuffix}`,
          label,
          lines: [contentHeb.trim(), row.transliteration.trim() || '-', row.translation.trim() || '-']
        };
      })
      .filter(slide => slide.lines.some(line => line.trim().length > 0));

    return [titleSlide, ...parsed];
  };

  const parseSlides = (): Slide[] => {
    if (isTableMode) {
      return slides;
    }
    return mode === 'standard' ? parseStandardSlides() : parseTrilingualSlides();
  };

  const buildSlidesForSave = async (): Promise<{ slides: Slide[]; mode: 'standard' | 'trilingual' }> => {
    if (isTableMode) {
      const nextMode = slides.some((slide) => slide.type === 'tanaj' || slide.type === 'sefer' || slide.scriptureBook)
        ? 'trilingual'
        : mode;
      const normalizedSlides = slides.map(slide => {
        if (slide.type === 'pptx' && slide.pptx) {
          return {
            ...slide,
            lines: [],
          };
        }
        const firstLine = slide.type === 'media'
          ? serializeMediaToText(slide)
          : slide.type === 'quiz' && slide.quizData
            ? slide.quizData.isResultsSlide && slide.quizData.resultProfiles
              ? serializeResultProfiles(slide.quizData.resultProfiles)
              : serializeQuizToText(slide.quizData)
            : slide.lines[0] || '';
        return {
          ...slide,
          lines: [
            firstLine,
            slide.lines[1] !== undefined && slide.lines[1] !== '' ? slide.lines[1] : '-',
            slide.lines[2] !== undefined && slide.lines[2] !== '' ? slide.lines[2] : '-'
          ]
        };
      });
      return { slides: normalizedSlides, mode: nextMode };
    }

    if (mode === 'standard') {
      const parts = standardText.split(/\n\n+/);
      const titleLines: string[] = [];
      const contentParts: string[] = [];
      let hasTitleMarker = false;
      let hasScriptureSlides = false;

      parts.forEach((part) => {
        const lines = part.split('\n');
        const hasMarker = lines.some((line) => line.startsWith('>'));
        if (hasMarker) hasTitleMarker = true;
        const titleMarkers = lines.filter((line) => line.startsWith('>')).map((line) => line.substring(1).trim());
        const con = lines.filter((line) => !line.startsWith('>')).join('\n');
        if (titleMarkers.length > 0) titleLines.push(...titleMarkers);
        if (con.trim()) contentParts.push(con);
      });

      const titleSlide: Slide = {
        id: 'slide-title',
        label: 'Título',
        lines: [hasTitleMarker ? titleLines.join('\n') : (titleLines.join('\n') || title.trim()), '-', '-']
      };

      let autoId = 1;
      const parsed: Slide[] = [];
      for (const [idx, part] of contentParts.entries()) {
        const lines = part.split('\n');
        let label: string;
        let content = part;
        if (lines[0].startsWith('#')) {
          label = lines[0].substring(1).trim();
          content = lines.slice(1).join('\n');
        } else {
          label = autoId.toString();
          autoId++;
        }

        const randomSuffix = Math.random().toString(36).substring(2, 9);
        const resultProfiles = parseResultProfiles(content);
        if (resultProfiles.length > 0) {
          parsed.push({
            id: `slide-${idx}-${Date.now()}-${randomSuffix}`,
            label,
            lines: [content.trim(), '-', '-'],
            type: 'quiz',
            quizData: {
              question: '',
              options: [],
              timerSeconds: 30,
              randomize: false,
              multiSelect: false,
              isResultsSlide: true,
              resultProfiles,
            },
          });
          continue;
        }

        if (looksLikeQuizBlock(content)) {
          const quiz = parseQuizBlock(content);
          if (quiz.ok) {
            if (quiz.warnings.length > 0) {
              console.warn('Quiz parse warnings', quiz.warnings);
            }
            parsed.push({
              id: `slide-${idx}-${Date.now()}-${randomSuffix}`,
              label,
              lines: [content.trim(), '-', '-'],
              type: 'quiz',
              quizData: quiz.data,
            });
            continue;
          }
        }

        const scriptureSlides = await parseScriptureDirectiveFromText(content.trim());
        if (scriptureSlides) {
          hasScriptureSlides = true;
          parsed.push(...scriptureSlides);
          continue;
        }

        const videoData = parseMediaSlideString(content);
        if (videoData) {
          parsed.push({
            id: `slide-${idx}-${Date.now()}-${randomSuffix}`,
            label,
            lines: [content.trim(), '-', '-'],
            type: 'media' as const,
            mediaSrc: videoData.mediaSrc,
            mediaVolume: videoData.volume,
            mediaSpeed: videoData.speed,
            mediaLoop: videoData.loop,
            mediaStart: videoData.startTime,
            mediaEnd: videoData.endTime
          });
          continue;
        }

        parsed.push({ id: `slide-${idx}-${Date.now()}-${randomSuffix}`, label, lines: [content.trim(), '-', '-'] });
      }

      return { slides: [titleSlide, ...parsed.filter(slide => slide.lines[0].length > 0)], mode: hasScriptureSlides ? 'trilingual' : 'standard' };
    }

    const getTitleAndContent = (text: string) => {
      const titleLines: string[] = [];
      const content: string[] = [];

      text.split(/\n\n+/).forEach(part => {
        const lines = part.split('\n');
        const titleMarkers = lines.filter(line => line.startsWith('>')).map(line => line.substring(1).trim());
        const body = lines.filter(line => !line.startsWith('>')).join('\n');
        if (titleMarkers.length > 0) titleLines.push(...titleMarkers);
        if (body.trim()) content.push(body);
      });

      return { title: titleLines.join('\n'), content };
    };

    const hebData = getTitleAndContent(hebText);
    const transData = getTitleAndContent(transText);
    const traData = getTitleAndContent(traText);
    const maxLen = Math.max(hebData.content.length, transData.content.length, traData.content.length);

    const rows = Array.from({ length: maxLen }, (_, i) => ({
      hebrew: hebData.content[i] || '',
      transliteration: transData.content[i] || '',
      translation: traData.content[i] || ''
    }));

    const titleSlide: Slide = {
      id: 'slide-title',
      label: 'Título',
      lines: [hebData.title || '', transData.title || '-', traData.title || '-']
    };

    let autoId = 1;
    const parsed: Slide[] = [];
    for (const [idx, row] of rows.entries()) {
      const lines = row.hebrew.split('\n');
      let label: string;
      let contentHeb = row.hebrew;

      if (lines[0].startsWith('#')) {
        label = lines[0].substring(1).trim();
        contentHeb = lines.slice(1).join('\n');
      } else {
        label = autoId.toString();
        autoId++;
      }

      const randomSuffix = Math.random().toString(36).substring(2, 9);
      const resultProfiles = parseResultProfiles(contentHeb);
      if (resultProfiles.length > 0) {
        parsed.push({
          id: `slide-${idx}-${Date.now()}-${randomSuffix}`,
          label,
          lines: [contentHeb.trim(), '-', '-'],
          type: 'quiz',
          quizData: {
            question: '',
            options: [],
            timerSeconds: 30,
            randomize: false,
            multiSelect: false,
            isResultsSlide: true,
            resultProfiles,
          },
        });
        continue;
      }

      if (looksLikeQuizBlock(contentHeb)) {
        const quiz = parseQuizBlock(contentHeb);
        if (quiz.ok) {
          if (quiz.warnings.length > 0) {
            console.warn('Quiz parse warnings', quiz.warnings);
          }
          parsed.push({
            id: `slide-${idx}-${Date.now()}-${randomSuffix}`,
            label,
            lines: [contentHeb.trim(), '-', '-'],
            type: 'quiz',
            quizData: quiz.data,
          });
          continue;
        }
      }

      const scriptureSlides = await parseScriptureDirectiveFromText(contentHeb.trim());
      if (scriptureSlides) {
        parsed.push(...scriptureSlides);
        continue;
      }

      const videoData = parseMediaSlideString(contentHeb) || parseMediaSlideString(row.transliteration) || parseMediaSlideString(row.translation);
      if (videoData) {
        parsed.push({
          id: `slide-${idx}`,
          label,
          lines: [contentHeb.trim(), row.transliteration.trim() || '-', row.translation.trim() || '-'],
          type: 'media' as const,
          mediaSrc: videoData.mediaSrc,
          mediaVolume: videoData.volume,
          mediaSpeed: videoData.speed,
          mediaLoop: videoData.loop,
          mediaStart: videoData.startTime,
          mediaEnd: videoData.endTime
        });
        continue;
      }

      parsed.push({
        id: `slide-${idx}`,
        label,
        lines: [contentHeb.trim(), row.transliteration.trim() || '-', row.translation.trim() || '-']
      });
    }

    return { slides: [titleSlide, ...parsed.filter(slide => slide.lines.some(line => line.trim().length > 0))], mode: 'trilingual' };
  };

  const handleSave = async () => {
    if (isSavingPresentation) return;
    if (!title.trim()) {
      alert(translate("control:MenuPopup.pleaseEnterATitle", "Por favor, introduce un título."));
      return;
    }

    const isDefaultBg = bg === '' || bg === 'Principal' || bg === 'Anterior' || bg === 'Ignorar' || bg === 'No cambiar';
    const finalBg = isDefaultBg
      ? (currentPresentation?.background || backgrounds[0])
      : bg;

    if (!isTableMode && !await auditQuickEditor(translate('control:savePresentation', 'guardar la presentación'))) return;

    const parsed = await buildSlidesForSave();
    let slideIssues: ScriptureAuditIssue[];
    try {
      slideIssues = await auditSlideScriptureReferences(parsed.slides);
    } catch (error) {
      console.error('Error auditing saved scripture references', error);
      alert(translate("control:MenuPopup.cannotSaveThePresentationBecauseItsBiblicalReferencesCould", "No se puede guardar la presentación porque no fue posible comprobar sus citas bíblicas. Verifica que metadata.json esté disponible y vuelve a intentarlo."));
      return;
    }
    if (slideIssues.length > 0) {
      showScriptureAudit(translate('control:savePresentation', 'guardar la presentación'), slideIssues);
      return;
    }

    const missingPptxSlide = parsed.slides.find((s) => s.type === 'pptx' && !s.pptx);
    if (missingPptxSlide) {
      alert(translate("control:MenuPopup.pptxSlideRequiresPackage", "Selecciona o sube un archivo .pptx para la diapositiva «{{label}}» antes de guardar.", { label: missingPptxSlide.label || 'Presentación' }));
      return;
    }

    const draft = {
      id: id || currentPresentation?.id || Date.now().toString(),
      title,
      background: finalBg,
      tags: tags.length > 0 ? tags : undefined,
      mode: parsed.mode,
      fontScale,
      slides: parsed.slides
    };
    setIsSavingPresentation(true);
    try {
    const saved = await onSave(draft);
    if (saved === null) setEditorMode('list');
    else if (saved && !sameValue(saved, draft)) handleStartEditing(saved);
    } finally { setIsSavingPresentation(false); }
  };

  const textareaClass =
    'w-full min-h-80 md:min-h-96 max-h-[78vh] resize-y overflow-auto bg-gray-900 border border-gray-700 rounded-md p-3 text-[0.92rem] leading-relaxed text-white shadow-inner focus:outline-hidden focus:ring-1 focus:ring-yellow-500';

  const isScriptureRangeRoot = (slide: Slide) => (
    !!slide.scriptureBook &&
    !!slide.scriptureChapter &&
    !!slide.scriptureVerseStart &&
    !!slide.scriptureVerseEnd &&
    slide.scriptureVerseStart !== slide.scriptureVerseEnd
  );

  const getScriptureRangeRootIndex = (idx: number) => {
    const slide = slides[idx];
    if (!slide || !slide.scriptureBook || !slide.scriptureChapter || !slide.scriptureVerseStart) return -1;
    if (isScriptureRangeRoot(slide)) return idx;

    for (let i = idx - 1; i >= 0; i--) {
      const candidate = slides[i];
      if (!candidate.scriptureBook || !candidate.scriptureChapter || candidate.scriptureBook !== slide.scriptureBook || candidate.scriptureChapter !== slide.scriptureChapter) {
        break;
      }
      if (isScriptureRangeRoot(candidate)) return i;
    }

    return -1;
  };

  const getScriptureRangeEndIndex = (startIdx: number) => {
    const root = slides[startIdx];
    if (!root || !isScriptureRangeRoot(root)) return startIdx;

    let endIdx = startIdx;
    for (let i = startIdx + 1; i < slides.length; i++) {
      const candidate = slides[i];
      if (
        candidate.scriptureBook === root.scriptureBook &&
        candidate.scriptureChapter === root.scriptureChapter &&
        candidate.scriptureVerseStart &&
        candidate.scriptureVerseEnd &&
        candidate.scriptureVerseStart === candidate.scriptureVerseEnd
      ) {
        endIdx = i;
        continue;
      }
      break;
    }

    return endIdx;
  };

  return (
    <div inert={isSavingPresentation} id="section-menu-popup-container" className="flex h-full w-full flex-col bg-gray-800 text-white">
      {/* ── Menu Header ───────────────────────────────── */}
      <div id="section-menu-header" className={`flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3 md:flex-nowrap md:px-5 md:py-4 transition-colors ${isMediaMaster ? 'bg-red-950 border-red-800' : 'bg-gray-900 border-gray-700'}`}>
        <h2 className="flex w-full items-center gap-2 text-lg font-bold md:w-auto md:text-xl">
          <img
            src="/api/branding/logo.svg"
            alt={translate("control:MenuPopup.logo", "Logo")}
            className="h-7 w-7 cursor-pointer hover:opacity-85 active:scale-95 transition-all"
            onError={applyNeutralBrandingFallback}
            title={translate("control:MenuPopup.resetPresenterState", "Restablecer estado del presentador")}
            onClick={() => setShowResetConfirm(true)}
          />
          <span>{translate("control:MenuPopup.controlPanel", "Panel de Control")}</span>
        </h2>
        <div className="flex items-center gap-2">
          {/* Live Audio Inbox Portal Target */}
          <div id="live-audio-inbox-portal-target" className="relative flex items-center z-50"></div>

          {/* Music Controller Button */}
          <button
            type="button"
            onClick={() => setIsMusicPanelOpen(!isMusicPanelOpen)}
            className={`flex items-center justify-center p-2 text-xs font-semibold rounded border transition-all cursor-pointer ${isMusicPanelOpen
              ? 'bg-orange-600 border-orange-500 text-white font-bold'
              : audioState.volume === 0
                ? 'bg-red-600 border-red-500 text-white font-bold animate-pulse'
                : !audioState.isPlaying || !audioState.audioSrc
                  ? 'bg-gray-800 border-gray-700 hover:bg-gray-700 text-gray-300 hover:text-white'
                  : audioState.syncMode === 'unilateral'
                    ? 'bg-sky-600 border-sky-500 text-white font-bold'
                    : audioState.syncMode === 'bilateral'
                      ? 'bg-emerald-600 border-emerald-500 text-white font-bold'
                      : 'bg-orange-600 border-orange-500 text-white font-bold'
              }`}
            title={isMusicPanelOpen ? translate("control:MenuPopup.closeMusicPanel", "Cerrar panel de música") : translate("control:MenuPopup.openMusicAndSynchronizationPanel", "Abrir panel de música y sincronización")}
          >
            {audioState.volume === 0 ? (
              <div className="relative">
                <Music size={14} className="text-red-200" />
                <div className="absolute inset-0 flex items-center justify-center">
                  <span className="text-red-300 font-extrabold text-sm select-none pointer-events-none" style={{ transform: 'rotate(45deg)' }}>/</span>
                </div>
              </div>
            ) : audioState.syncMode === 'unilateral' && audioState.isPlaying ? (
              <div className="flex items-center gap-0.5">
                <Music size={13} />
                <ArrowUp size={10} className="stroke-3" />
              </div>
            ) : audioState.syncMode === 'bilateral' && audioState.isPlaying ? (
              <div className="flex items-center gap-0.5">
                <Music size={13} />
                <ArrowUpDown size={10} className="stroke-3" />
              </div>
            ) : (
              <Music size={14} />
            )}
          </button>

          {/* Toggle app mode button */}
          <button
            type="button"
            onClick={() => {
              if (onToggleAppMode) {
                onToggleAppMode(appMode === 'seferManual' ? 'slides' : 'seferManual');
              }
            }}
            className={`flex items-center justify-center p-2 text-xs font-semibold rounded border transition-all cursor-pointer ${appMode === 'seferManual'
              ? 'bg-yellow-600 border-yellow-500 text-white font-bold'
              : 'bg-gray-800 border-gray-700 hover:bg-gray-700 text-gray-300 hover:text-white'
              }`}
            title={appMode === 'seferManual' ? translate("control:MenuPopup.closeManualSefer", "Cerrar Sefer manual") : translate("control:MenuPopup.openManualSefer", "Abrir Sefer manual")}
          >
            <span className="text-sm leading-none">📜</span>
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            className="flex items-center justify-center p-2 text-xs font-semibold rounded-sm border border-gray-700 bg-gray-800 hover:bg-gray-700 hover:text-white transition-all cursor-pointer text-gray-300"
            title={isFullscreen ? translate("control:MenuPopup.exitFullScreen", "Salir de Pantalla Completa") : translate("control:MenuPopup.fullScreen", "Pantalla Completa")}
          >
            {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        </div>
      </div>

      {/* ── App Mode Wrapper ───────────────────────────────── */}
      <div id="section-app-mode-wrapper" className="flex-1 min-h-0 overflow-auto flex flex-col">
        {isMusicPanelOpen && (
          <AudioPanel
            audioState={audioState}
            onAudioStateChange={onAudioStateChange}
            autoduckState={autoduckState}
            onAutoduckStateChange={onAutoduckStateChange}
            audioSyncMaps={audioSyncMaps}
            availableAudioFiles={availableAudioFiles}
            presentations={presentations}
            currentPresentation={currentPresentation}
            onSelectPresentation={onSelectPresentation}
            handleOpenAudioEditor={handleOpenAudioEditor}
            dispatchAction={audioDispatchAction}
            estimatedPositionSec={audioEstimatedPositionSec}
            loop={audioLoop}
          />
        )}

        <div className="shrink-0 border-b border-gray-700 bg-gray-950/70 flex flex-col md:flex-row">
          {appMode === 'seferManual' && (
            <div className="min-w-0 flex-1">
              <SeferControlPanel controller={scriptureController} />
            </div>
          )}
          <div ref={setVoiceSuggestionsTarget} className="empty:hidden md:w-64 md:shrink-0" />
        </div>
        <div className="flex-1">
          {/* ── Visor Superior Panel ───────────────────────────────── */}
          <div id="section-viewer-top-panel" className="border-b border-gray-700 bg-gray-900/50 p-3 md:p-4">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-stretch">

              {/* ── Viewer Controls Left ───────────────────────────────── */}
              <div id="section-viewer-controls-left" className="flex flex-col gap-3 sm:flex-row sm:items-end lg:w-[420px] lg:flex-none">
                {/* Seleccionar Presentación */}
                <div className="flex-1 space-y-1.5 min-w-0">
                  <label className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">{translate("control:MenuPopup.selectPresentation", "Seleccionar Presentación")}</label>
                  <div className="flex gap-1.5">
                    <CustomSearchSelect
                      value={currentPresentation ? currentPresentation.id : 'new'}
                      onChange={(val) => {
                        if (val === 'new') {
                          handleStartEditingNew();
                        } else {
                          const p = presentations.find(presentation => presentation.id === val);
                          if (p) {
                            onSelectPresentation(p);
                          }
                        }
                      }}
                      options={[
                        { label: translate("control:MenuPopup.newPresentation", "-- Nueva Presentación --"), value: 'new' },
                        ...presentations.map(presentation => ({
                          label: presentation.title || translate("control:MenuPopup.untitled", "Sin Título"),
                          value: presentation.id
                        }))
                      ]}
                      placeholder={translate("control:MenuPopup.searchOrSelectAPresentation", "Busca o selecciona presentación...")}
                      className="flex-1"
                      dropdownWidthClass="w-[280px] md:w-[320px]"
                    />
                    {currentPresentation && (
                      <button
                        type="button"
                        onClick={() => handleStartEditing(currentPresentation)}
                        className="px-3 rounded-md border flex items-center justify-center bg-gray-700 border-gray-600 text-gray-300 hover:bg-gray-600 hover:text-white transition-colors cursor-pointer"
                        title={translate("control:MenuPopup.editActivePresentationContent", "Editar contenido de la presentación activa")}
                      >
                        <Pencil size={15} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Fondo */}
                <BackgroundSelector
                  activeBackground={activeBackground}
                  currentPresentation={currentPresentation}
                  backgrounds={backgrounds}
                  onSelectBackgroundOverride={onSelectBackgroundOverride}
                  backgroundLock={backgroundLock}
                  onToggleBackgroundLock={onToggleBackgroundLock}
                />
              </div>

              {/* ── Live Navigation ───────────────────────────────── */}
              <div id="section-live-navigation" className="flex-1 min-w-0 flex flex-col justify-center rounded-md bg-gray-900/60 border border-gray-700/60 p-2.5 sm:p-3 shadow-inner">
                {currentPresentation && currentPresentation.slides.length > 0 ? (
                  <div className="space-y-1.5 w-full">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[10px] font-bold uppercase tracking-wide text-gray-400 truncate">{translate("control:MenuPopup.liveNavigation", "Navegación en Directo")}</span>
                        <span className="hidden sm:inline text-[9px] text-gray-500 truncate">{translate("control:MenuPopup.clickToProject", "(Haz clic para proyectar)")}</span>
                      </div>
                      <span className="text-[11px] text-yellow-500 font-bold truncate">
                        {translate("control:MenuPopup.active", "Activa:")} {currentPresentation.slides[currentSlideIndex]?.label || 'Ninguna'}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 w-full">
                      <button
                        type="button"
                        onClick={() => {
                          const prevIdx = Math.max(currentSlideIndex - 1, 0);
                          onSelectSlide(prevIdx);
                          setTimeout(() => {
                            const btn = document.getElementById(`live-slide-btn-${prevIdx}`);
                            btn?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                          }, 50);
                        }}
                        disabled={currentSlideIndex <= 0}
                        className="flex-none w-5 self-stretch rounded-sm border border-gray-700 bg-gray-800 hover:bg-gray-700 disabled:opacity-30 disabled:hover:bg-gray-800 text-gray-400 hover:text-white transition-all cursor-pointer font-bold text-[11px] flex items-center justify-center min-h-[1.8rem]"
                        title={translate("control:MenuPopup.previous", "Anterior")}
                      >
                        {translate("control:MenuPopup.symbol", "<")}</button>

                      <div className="flex-1 flex flex-wrap gap-1.5 max-h-[4.2rem] overflow-y-auto pe-1 scrollbar-thin">
                        {currentPresentation.slides.map((slide, idx) => {
                          const isSelected = currentSlideIndex === idx;
                          const isRegisteredQuizQuestion = slide.type === 'quiz'
                            && slide.quizData
                            && !slide.quizData.isResultsSlide
                            && controllerAnswers.getSubmittedCount(slide.id) > 0;
                          return (
                            <button
                              id={`live-slide-btn-${idx}`}
                              key={slide.id}
                              onClick={() => onSelectSlide(idx)}
                              title={isRegisteredQuizQuestion ? translate("control:MenuPopup.questionRegisteredAndCounted", "Pregunta registrada y contabilizada") : undefined}
                              className={`min-w-[2.2rem] rounded border text-xs font-semibold transition-all px-2.5 py-1 select-none ${isSelected
                                ? isRegisteredQuizQuestion
                                  ? 'border-yellow-400 bg-emerald-600 text-white font-bold ring-1 ring-yellow-400 shadow-[0_0_8px_rgba(16,185,129,0.4)]'
                                  : 'border-yellow-500 bg-yellow-600 text-white font-bold shadow-[0_0_8px_rgba(234,179,8,0.3)]'
                                : isRegisteredQuizQuestion
                                  ? 'border-emerald-400 bg-emerald-700 hover:bg-emerald-600 text-white'
                                  : 'border-gray-600 bg-gray-700 hover:bg-gray-600 text-gray-300'
                                }`}
                            >
                              {slide.label}
                            </button>
                          );
                        })}
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          const nextIdx = Math.min(currentSlideIndex + 1, currentPresentation.slides.length - 1);
                          onSelectSlide(nextIdx);
                          setTimeout(() => {
                            const btn = document.getElementById(`live-slide-btn-${nextIdx}`);
                            btn?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                          }, 50);
                        }}
                        disabled={currentSlideIndex >= currentPresentation.slides.length - 1}
                        className="flex-none w-5 self-stretch rounded-sm border border-gray-700 bg-gray-800 hover:bg-gray-700 disabled:opacity-30 disabled:hover:bg-gray-800 text-gray-400 hover:text-white transition-all cursor-pointer font-bold text-[11px] flex items-center justify-center min-h-[1.8rem]"
                        title={translate("control:MenuPopup.next", "Siguiente")}
                      >
                        {translate("control:MenuPopup.symbol_62b67e", ">")}</button>
                    </div>

                    {/* ── PPTX Step Navigation ───────────────────────────────── */}
                    {activeSlide?.type === 'pptx' && activeSlide.pptx && (() => {
                      const pptxStepsForSlide = steps
                        .map((step, globalStepIndex) => ({ step, globalStepIndex }))
                        .filter(
                          (entry): entry is { step: Extract<PresentationStep, { type: 'pptx' }>; globalStepIndex: number } =>
                            entry.step.type === 'pptx' && entry.step.slideIndex === currentSlideIndex,
                        );
                      const manifestErr = pptxManifestErrors?.get(activeSlide.pptx.packageId);
                      const transport = pptxState?.slideId === activeSlide.id ? pptxState?.transport : null;
                      return (
                        <div
                          id="section-pptx-step-controls"
                          className="rounded-md border border-amber-900/50 bg-gray-950/60 p-2 space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-wide text-amber-300">
                            <span>Paradas PPTX</span>
                            <span className="font-mono text-[10px] text-gray-400">
                              {pptxState?.slideId === activeSlide.id
                                ? `Pág ${pptxState.stop.pageIndex + 1} · paso ${pptxState.stop.completedGroups}`
                                : 'Sin sincronizar'}
                            </span>
                          </div>
                          {transport && pptxState && emitCommand && (
                            <div className="flex flex-wrap items-center gap-2" onKeyDown={(event) => event.stopPropagation()}>
                              {(['PLAY', 'PAUSE', 'STOP'] as const).map((action) => (
                                <button key={action} type="button"
                                  disabled={action === 'PLAY' ? (transport.status === 'playing' && !transport.pendingPause) || transport.status === 'ended' : action === 'PAUSE' && (transport.status !== 'playing' || Boolean(transport.pendingPause))}
                                  className="rounded border border-gray-700 bg-gray-800 px-2 py-1 text-xs disabled:opacity-40"
                                  onClick={() => emitCommand({ command: 'PPTX_TRANSPORT', action, instanceId: pptxState.instanceId, expectedVersion: transport.version })}>
                                  {action === 'PLAY' ? translate('control:AudioPanel.play', 'Reproducir') : action === 'PAUSE'
                                    ? translate('control:AudioPanel.pause', 'Pausar') : translate('control:PptxTransport.stop', 'Detener')}
                                </button>
                              ))}
                              {transport.pendingPause && <span role="status" className="text-xs text-amber-200">
                                {translate('control:PptxTransport.pendingPause', 'Pausa al finalizar el movimiento')}
                              </span>}
                            </div>
                          )}
                          {manifestErr ? (
                            <div className="text-[11px] text-red-300 bg-red-950/30 border border-red-900/50 rounded-sm px-2 py-1">
                              {manifestErr.message}
                            </div>
                          ) : pptxStepsForSlide.length === 0 ? (
                            <div className="text-[11px] text-amber-200/80">
                              Verificando paradas del paquete PPTX…
                            </div>
                          ) : (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={!onSelectStep || currentStepIndex <= 0}
                                onClick={() => onSelectStep?.(Math.max(0, currentStepIndex - 1))}
                                className="flex-none px-2 py-1 rounded-sm border border-gray-700 bg-gray-800 hover:bg-gray-700 disabled:opacity-30 text-xs font-bold text-gray-200 cursor-pointer"
                                title="Parada anterior"
                              >
                                &lt;
                              </button>
                              <div className="flex-1 flex flex-wrap gap-1 max-h-20 overflow-y-auto">
                                {pptxStepsForSlide.map(({ step, globalStepIndex }) => {
                                  const isCurrentStep = globalStepIndex === currentStepIndex;
                                  return (
                                    <button
                                      key={`${step.slideIndex}-${step.stop.pageIndex}-${step.stop.completedGroups}`}
                                      type="button"
                                      onClick={() => onSelectStep?.(globalStepIndex)}
                                      className={`px-2 py-0.5 rounded border text-[11px] font-mono cursor-pointer transition-colors ${
                                        isCurrentStep
                                          ? 'border-amber-400 bg-amber-600 text-white font-bold'
                                          : 'border-gray-700 bg-gray-800 hover:bg-gray-700 text-gray-300'
                                      }`}
                                    >
                                      {step.stop.pageIndex + 1}.{step.stop.completedGroups}
                                    </button>
                                  );
                                })}
                              </div>
                              <button
                                type="button"
                                disabled={!onSelectStep || currentStepIndex >= steps.length - 1}
                                onClick={() => onSelectStep?.(Math.min(steps.length - 1, currentStepIndex + 1))}
                                className="flex-none px-2 py-1 rounded-sm border border-gray-700 bg-gray-800 hover:bg-gray-700 disabled:opacity-30 text-xs font-bold text-gray-200 cursor-pointer"
                                title="Siguiente parada"
                              >
                                &gt;
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {/* ── Sefer Control Panel Mini ───────────────────────────────── */}
                    {appMode !== 'seferManual' && isActiveScriptureSlide && scriptureState && (
                      <div id="section-sefer-control-mini" className="rounded-md border border-gray-800 bg-gray-950/50">
                        <SeferControlPanelMini controller={scriptureController} />
                      </div>
                    )}

                    {/* ── Video Player Controller ───────────────────────────────── */}
                    <MediaControls
                      activeSlide={activeSlide!}
                      videoState={videoState || null}
                      onVideoStateChange={onVideoStateChange || (() => { })}
                      autoduckState={autoduckState}
                      onAutoduckStateChange={onAutoduckStateChange}
                    />

                    {activeSlide?.type === 'quiz' && activeSlide.quizData && quizTimerState && (() => {
                      const optionCounts: Record<string, number> = {};
                      const slideAggregate = controllerAnswers.getSlideAggregate(activeSlide.id);
                      for (const opt of activeSlide.quizData.options) {
                        optionCounts[opt.id] = slideAggregate.optionCounts[opt.id] ?? 0;
                      }
                      const citaHits = slideAggregate.citaHits;
                      const citaMisses = slideAggregate.citaMisses;
                      return (
                        <QuizControllerView
                          slide={activeSlide}
                          quizData={activeSlide.quizData}
                          subslides={quizSubslides}
                          currentSubslideIndex={quizCurrentSubslideIndex}
                          onSubslideSelect={onQuizSubslideSelect}
                          timerState={quizTimerState}
                          onStartTimer={onQuizStartTimer}
                          onPauseTimer={onQuizPauseTimer}
                          onResumeTimer={onQuizResumeTimer}
                          onResetTimer={onQuizResetTimer}
                          onComplete={onQuizComplete}
                          presenterDemoSelection={quizPresenterDemoSelection}
                          onDemoSelect={onQuizDemoSelect}
                          submittedCount={controllerAnswers.getSubmittedCount(activeSlide.id)}
                          onPlayApplause={onQuizPlayApplause}
                          onPlayMal={onQuizPlayMal}
                          optionCounts={optionCounts}
                          citaHits={citaHits}
                          citaMisses={citaMisses}
                          onClearAnswers={() => handleClearQuizAnswers(activeSlide.id)}
                          rangeStats={controllerAnswers.calcRangeStats(activeSlide.quizData.resultProfiles || [])}
                          totalSessions={controllerAnswers.totalParticipants}
                          maxBaseCentipunts={effectiveQuizMaxBaseCentipunts}
                          registeredQuestionCount={recalculateResultSlideIds.length}
                          onRecalculateResults={handleRecalculateQuizResults}
                          renderMode="top"
                          onAdjustTimer={onQuizAdjustTimer}
                        />
                      );
                    })()}
                  </div>
                ) : (
                  <div className="text-center py-2 text-xs text-gray-500 italic">
                    {translate("control:MenuPopup.noActivePresentationToProject", "Ninguna presentación activa para proyectar")}</div>
                )}
              </div>

            </div>
          </div>

          <SlideVisualizer
            slide={activeSlide}
            appMode={appMode}
            scriptureState={resolvedScriptureState ? {
              ...scriptureState,
              ...resolvedScriptureState,
              verseStart: resolvedScriptureState.verseStart ?? resolvedScriptureState.verse,
            } : scriptureState}
            quizSubslide={activeSlide?.type === 'quiz' ? quizSubslides[quizCurrentSubslideIndex] : undefined}
            pptxState={pptxState}
            videoState={videoState}
            isMediaMaster={isMediaMaster}
            programAudioEnabled={programAudioEnabled}
            emitVideoTelemetry={emitVideoTelemetry}
            emitCommand={emitCommand}
            audioOutputId={audioOutputId}
          >
            {activeSlide?.type === 'quiz' && activeSlide.quizData && quizTimerState && (() => {
              const optionCounts: Record<string, number> = {};
              const slideAggregate = controllerAnswers.getSlideAggregate(activeSlide.id);
              for (const opt of activeSlide.quizData.options) {
                optionCounts[opt.id] = slideAggregate.optionCounts[opt.id] ?? 0;
              }
              const citaHits = slideAggregate.citaHits;
              const citaMisses = slideAggregate.citaMisses;
              return (
                <QuizControllerView
                  slide={activeSlide}
                  quizData={activeSlide.quizData}
                  subslides={quizSubslides}
                  currentSubslideIndex={quizCurrentSubslideIndex}
                  onSubslideSelect={onQuizSubslideSelect}
                  timerState={quizTimerState}
                  onStartTimer={onQuizStartTimer}
                  onPauseTimer={onQuizPauseTimer}
                  onResumeTimer={onQuizResumeTimer}
                  onResetTimer={onQuizResetTimer}
                  onComplete={onQuizComplete}
                  presenterDemoSelection={quizPresenterDemoSelection}
                  onDemoSelect={onQuizDemoSelect}
                  submittedCount={controllerAnswers.getSubmittedCount(activeSlide.id)}
                  onPlayApplause={onQuizPlayApplause}
                  onPlayMal={onQuizPlayMal}
                  optionCounts={optionCounts}
                  citaHits={citaHits}
                  citaMisses={citaMisses}
                  onClearAnswers={() => handleClearQuizAnswers(activeSlide.id)}
                  rangeStats={controllerAnswers.calcRangeStats(activeSlide.quizData.resultProfiles || [])}
                  totalSessions={controllerAnswers.totalParticipants}
                  maxBaseCentipunts={effectiveQuizMaxBaseCentipunts}
                  registeredQuestionCount={recalculateResultSlideIds.length}
                  onRecalculateResults={handleRecalculateQuizResults}
                  renderMode="bottom"
                  onAdjustTimer={onQuizAdjustTimer}
                />
              );
            })()}
          </SlideVisualizer>

          {/* ── Main Area ───────────────────────────────── */}
          <div id="section-main-area" className="flex-1 overflow-y-auto p-3 md:p-4">
            {editorMode === 'list' ? (
              /* ── Presentation Manager (List Mode) ───────────────────────────────── */
              <PresentationList
                presentations={presentations}
                currentPresentation={currentPresentation}
                onImport={onImport}
                onSelectPresentation={onSelectPresentation}
                onStartEditing={handleStartEditing}
                onStartEditingNew={handleStartEditingNew}
                onMovePresentationUp={handleMovePresentationUp}
                onMovePresentationDown={handleMovePresentationDown}
                onDeletePresentation={handleDeletePresentation}
                onSortPresentationsAZ={handleSortPresentationsAZ}
              />
            ) : (
              /* -- Presentation Editor (Edit Mode) --------------------------------- */
              <PresentationEditor
                id={id}
                title={title}
                setTitle={setTitle}
                bg={bg}
                setBg={setBg}
                tags={tags}
                setTags={setTags}
                availableTags={availableTags}
                backgrounds={backgrounds}
                slides={slides}
                setSlides={setSlides}
                mode={mode}
                fontScale={fontScale}
                setFontScale={setFontScale}
                isTableMode={isTableMode}
                setEditorMode={setEditorMode}
                currentPresentation={currentPresentation}
                currentSlideIndex={currentSlideIndex}
                videoState={videoState}
                videoDurations={videoDurations}
                expandedRows={expandedRows}
                setExpandedRows={setExpandedRows}
                standardText={standardText}
                setStandardText={setStandardText}
                hebText={hebText}
                setHebText={setHebText}
                transText={transText}
                setTransText={setTransText}
                traText={traText}
                setTraText={setTraText}
                textareaClass={textareaClass}
                handleModeChange={handleModeChange}
                toggleEditMode={toggleEditMode}
                handleSave={handleSave}
                handleTransliterateAllTable={handleTransliterateAllTable}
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

                handleAddSlide={handleAddSlide}
                handleAddMediaSlide={handleAddMediaSlide}
                handleAddQuizSlide={handleAddQuizSlide}
                handleAddPptxSlide={handleAddPptxSlide}
                handleTransliterate={handleTransliterate}
                pptxCatalog={pptxCatalog}
                pptxCatalogLoading={pptxCatalogLoading}
                onReloadPptxCatalog={() => {
                  void loadPptxCatalog();
                  onReloadPptxManifests?.();
                }}
              />)}
          </div>
        </div>
      </div>
      {showResetConfirm && (
        <div className="fixed inset-0 z-10000 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4">
          <div
            ref={resetDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="reset-dialog-title"
            aria-describedby="reset-dialog-description"
            className="bg-gray-900 border border-gray-700 rounded-lg max-w-sm w-full p-5 shadow-2xl space-y-4"
          >
            <h3 id="reset-dialog-title" className="text-base font-bold text-red-500 flex items-center gap-2">
              {translate("control:MenuPopup.resetApplication", "⚠️ ¿Restablecer aplicación?")}</h3>
            <p id="reset-dialog-description" className="text-xs text-gray-300 leading-relaxed font-sans">
              {translate("control:MenuPopup.thisClearsTheActivePresentationSTemporaryMemoryUnlocks", "Esto borrará la memoria temporal de la presentación activa, desbloqueará los fondos y reiniciará el presentador a la pantalla inicial en todos los dispositivos conectados.")}</p>
            <div className="flex justify-end gap-2 text-xs">
              <button
                ref={resetCancelButtonRef}
                type="button"
                onClick={() => setShowResetConfirm(false)}
                className="px-4 py-2 bg-gray-800 hover:bg-gray-700 text-gray-300 rounded-sm border border-gray-700 font-semibold cursor-pointer"
              >
                {translate("control:MenuPopup.cancel", "Cancelar")}</button>
              <button
                type="button"
                onClick={(e) => {
                  setShowResetConfirm(false);
                  if (onResetState) {
                    const hardRefresh = e.ctrlKey || e.metaKey || e.shiftKey || e.altKey; // Any modifier just in case
                    onResetState(true, hardRefresh);
                  }
                }}
                className="px-4 py-2 bg-red-900 hover:bg-red-800 text-white rounded-sm font-bold cursor-pointer"
                title={translate("control:MenuPopup.clearSessionIdDisconnectPwaAndResetEverything", "Borrar id de sesión, desconectar PWA y restablecer todo")}
              >
                {translate("control:MenuPopup.endSessionAndRestart", "Cerrar sesión y reiniciar")}</button>
              <button
                type="button"
                onClick={() => {
                  setShowResetConfirm(false);
                  if (onResetState) {
                    onResetState();
                  }
                }}
                className="px-4 py-2 bg-red-650 hover:bg-red-600 text-white rounded-sm font-bold cursor-pointer"
              >
                {translate("control:MenuPopup.yesReset", "Sí, restablecer")}</button>
            </div>
          </div>
        </div>
      )}

      {/* Stable participation; RTC is an optional sibling inside the owner. */}
      <ControlParticipationOwner
        key={controlSessionId}
        presentationSessionId={controlAuthorization?.presentationSessionId}
        scriptureState={scriptureState}
        voiceSuggestionsTarget={voiceSuggestionsTarget}
        onProjectScripture={(state, command) => {
          onToggleAppMode('seferManual');
          onProjectScripture?.(state, command);
        }}
        isControlAuthorized={controlAuthorization?.role === 'principal' || controlAuthorization?.role === 'delegated'}
        programAudioEnabled={programAudioEnabled}
        onProgramAudioEnabledChange={onProgramAudioEnabledChange}
        authorizationRequests={controlAuthorization?.pendingControls || []}
        onApproveRequest={onApproveControlRequest}
        onRejectRequest={onRejectControlRequest}
        wsSend={wsSend}
        subscribeToWsMessage={subscribeToWsMessage}
        wsStatus={wsStatus}
        controlSessionId={controlSessionId}
        controlState={controlAuthorization?.controlState}
        verificationCode={controlAuthorization?.verificationCode}
      />
    </div>
  );
};

export default MenuPopup;
