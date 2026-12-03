import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, FileX2, Loader2, ShieldAlert } from 'lucide-react';
import type { Slide } from '../../types/presentation';
import type { PptxPackageManifest, PptxProjectionState, PptxStop } from '../../types/pptx';
import {
  checkPptxBlockCompatibility,
  isPptxStopInRange,
  isSamePptxStop,
  validatePptxBlockDataValue,
  validatePptxProjectionStateValue,
} from '../../utils/pptxValidation';
import { fetchPublicPptxManifest } from './pptxPackagesApi';
import { PptxTimedPlayback } from './PptxTimedPlayback';
import type { NativeTimedPlayer } from './pptxTimedPlayer';

export type PptxHostStatus =
  | 'loading'
  | 'ready'
  | 'unavailable'
  | 'missing'
  | 'incompatible'
  | 'error';

export interface PptxIframePlayerHandle {
  seek: (pageIndex: number, completedGroups?: number) => unknown;
  destroy?: () => void;
  fit?: () => void;
  stopSounds?: () => void;
  previewTransition?: (pageIndex: number, progress: number) => boolean;
  renderTransition?: (now: number) => unknown;
  render?: (now: number) => unknown;
  step?: number;
  stepStart?: number | null;
  transition?: { start: number; dur: number } | null;
  data?: {
    slides?: Array<{
      timing?: {
        main?: Array<{
          delay?: number;
          behaviours?: Array<{ begin?: number; dur?: number }>;
        }>;
      };
    }>;
  };
}

interface PptxIframeWindow extends Window {
  pptxPlayer?: PptxIframePlayerHandle;
}

export interface PptxSlideHostProps {
  slide: Slide;
  pptxState?: PptxProjectionState | null;
  isPreview?: boolean;
  requireProjectionState?: boolean;
  className?: string;
  serverNow?: () => number;
}

interface HostFailureState {
  status: Exclude<PptxHostStatus, 'loading' | 'ready'>;
  title: string;
  detail: string;
}

const muteAndPauseDocumentMedia = (doc: Document) => {
  const mediaElements = doc.querySelectorAll('video, audio');
  mediaElements.forEach((node) => {
    const media = node as HTMLMediaElement;
    try {
      media.autoplay = false;
      media.muted = true;
      media.volume = 0;
      media.pause();
    } catch {
      // Ignore media elements blocked by platform policies.
    }
  });
};

const hardenPassiveDocument = (doc: Document, win: PptxIframeWindow) => {
  const player = win.pptxPlayer;
  if (!player || typeof player.seek !== 'function' || typeof player.destroy !== 'function') {
    throw new Error('El paquete PPTX no expone un visor pasivo válido');
  }
  const deck = doc.querySelector('.pp-deck');
  if (!deck) {
    throw new Error('El paquete PPTX no contiene una estructura .pp-deck válida');
  }

  // Detach all native keyboard, mouse, touch, wheel, and hash navigation listeners.
  player.destroy();
  player.stopSounds?.();
  muteAndPauseDocumentMedia(doc);

  // Neutralize any accidental focusable elements inside the passive document.
  const focusables = doc.querySelectorAll('a, button, input, select, textarea, [tabindex]');
  focusables.forEach((el) => {
    el.setAttribute('tabindex', '-1');
  });
};

const PptxSlideHost: React.FC<PptxSlideHostProps> = ({
  slide,
  pptxState = null,
  isPreview = false,
  requireProjectionState = false,
  className = '',
  serverNow = Date.now,
}) => {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const attemptIdRef = useRef(0);
  const lastAppliedStopKeyRef = useRef<string | null>(null);
  const lastSettledStopRef = useRef<PptxStop | null>(null);
  const manualRafRef = useRef<number>(0);

  const [manifest, setManifest] = useState<PptxPackageManifest | null>(null);
  const [manifestError, setManifestError] = useState<HostFailureState | null>(null);
  const [iframeLoadedKey, setIframeLoadedKey] = useState<string | null>(null);
  const [runtimeFailure, setRuntimeFailure] = useState<HostFailureState | null>(null);
  const [timedMuted, setTimedMuted] = useState(false);

  const blockValidation = useMemo(() => {
    if (slide.type !== 'pptx' || !slide.pptx) {
      return { ok: false as const, errors: ['Bloque PPTX no configurado'] };
    }
    const errors: string[] = [];
    const ok = validatePptxBlockDataValue(slide.pptx, 'slide.pptx', errors);
    return ok ? { ok: true as const, errors: [] as string[] } : { ok: false as const, errors };
  }, [slide]);

  const validBlock = blockValidation.ok ? slide.pptx! : null;
  const packageId = validBlock?.packageId ?? null;
  const timed = !isPreview && validBlock?.playback === 'timed' && pptxState?.slideId === slide.id ? pptxState.transport : null;
  const pptxStateErrors = useMemo(() => {
    if (pptxState === null || pptxState === undefined) return [] as string[];
    const errors: string[] = [];
    validatePptxProjectionStateValue(pptxState, 'pptxState', errors);
    return errors;
  }, [pptxState]);
  const hasStateFailure = Boolean(!validBlock || pptxStateErrors.length > 0);

  const stateCheck = useMemo<{ failure: HostFailureState | null; resolvedStop: PptxStop | null }>(() => {
    if (!validBlock) {
      return {
        failure: {
          status: 'incompatible',
          title: 'Bloque PPTX incompatible',
          detail: blockValidation.errors[0] || 'Metadatos PPTX inválidos',
        },
        resolvedStop: null,
      };
    }

    if (pptxState !== null && pptxState !== undefined) {
      if (pptxStateErrors.length > 0) {
        return {
          failure: {
            status: 'incompatible',
            title: 'Estado PPTX incompatible',
            detail: pptxStateErrors[0] || 'Estado de proyección inválido',
          },
          resolvedStop: null,
        };
      }
      if (pptxState.slideId === slide.id && pptxState.packageId === validBlock.packageId) {
        if (!isPptxStopInRange(pptxState.stop, validBlock.range) || validBlock.excludedStops.some((s) => isSamePptxStop(s, pptxState.stop))) {
          return {
            failure: {
              status: 'incompatible',
              title: 'Parada PPTX fuera de rango',
              detail: `La parada ${pptxState.stop.pageIndex}:${pptxState.stop.completedGroups} no pertenece al bloque`,
            },
            resolvedStop: null,
          };
        }
        return { failure: null, resolvedStop: pptxState.stop };
      }
      if (requireProjectionState) {
        return {
          failure: null,
          resolvedStop: null,
        };
      }
    } else if (requireProjectionState) {
      return {
        failure: null,
        resolvedStop: null,
      };
    }

    return {
      failure: null,
      resolvedStop: validBlock.range.first,
    };
  }, [validBlock, blockValidation, pptxState, pptxStateErrors, slide.id, requireProjectionState]);

  const effectiveInstanceId = useMemo(() => {
    if (
      pptxState &&
      validBlock &&
      pptxState.slideId === slide.id &&
      pptxState.packageId === validBlock.packageId
    ) {
      return pptxState.instanceId;
    }
    return isPreview ? `preview:${slide.id}` : `local:${slide.id}`;
  }, [pptxState, validBlock, slide.id, isPreview]);

  const iframeInstanceKey = packageId ? `${packageId}:${effectiveInstanceId}` : '';
  const onTimedError = useCallback((error: unknown) => {
    setRuntimeFailure({ status: 'error', title: 'Error en reproducción PPTX', detail: error instanceof Error ? error.message : 'Error en el motor temporizado' });
  }, []);

  useEffect(() => {
    if (manualRafRef.current) {
      cancelAnimationFrame(manualRafRef.current);
      manualRafRef.current = 0;
    }
    lastAppliedStopKeyRef.current = null;
    lastSettledStopRef.current = null;
    setRuntimeFailure(null);
    setIframeLoadedKey(null);
  }, [iframeInstanceKey]);

  useEffect(() => () => {
    if (manualRafRef.current) {
      cancelAnimationFrame(manualRafRef.current);
      manualRafRef.current = 0;
    }
  }, []);

  useEffect(() => {
    if (!packageId || hasStateFailure) {
      lastAppliedStopKeyRef.current = null;
      setManifest(null);
      setManifestError(null);
      return;
    }

    const requestToken = ++attemptIdRef.current;
    const controller = new AbortController();
    lastAppliedStopKeyRef.current = null;
    setManifest(null);
    setManifestError(null);
    setRuntimeFailure(null);
    setIframeLoadedKey(null);

    fetchPublicPptxManifest(packageId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted || attemptIdRef.current !== requestToken) return;
        if (!result.ok) {
          const status: HostFailureState['status'] =
            result.status === 503 || result.code === 'PPTX_MODULE_UNAVAILABLE'
              ? 'unavailable'
              : result.status === 404
                ? 'missing'
                : 'error';
          setManifest(null);
          setManifestError({
            status,
            title:
              status === 'unavailable'
                ? 'Módulo PPTX no disponible'
                : status === 'missing'
                  ? 'Paquete PPTX ausente'
                  : 'Paquete PPTX con error',
            detail: result.message,
          });
          return;
        }

        setManifest(result.manifest);
        setManifestError(null);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || attemptIdRef.current !== requestToken) return;
        setManifest(null);
        setManifestError({
          status: 'error',
          title: 'Error cargando paquete PPTX',
          detail: err instanceof Error ? err.message : 'Fallo de red verificando el paquete PPTX',
        });
      });

    return () => {
      controller.abort();
    };
  }, [packageId, hasStateFailure]);

  const applyStopToIframe = useCallback(
    (iframe: HTMLIFrameElement, stop: PptxStop, options?: { animate?: boolean }) => {
      if (manualRafRef.current) {
        cancelAnimationFrame(manualRafRef.current);
        manualRafRef.current = 0;
      }
      const win = iframe.contentWindow as PptxIframeWindow | null;
      const doc = iframe.contentDocument;
      if (!win || !doc) {
        setRuntimeFailure({
          status: 'error',
          title: 'Aislamiento PPTX bloqueado',
          detail: 'No se pudo acceder al contexto pasivo del documento PPTX',
        });
        return false;
      }

      const settleImmediate = () => {
        win.pptxPlayer!.seek(stop.pageIndex, stop.completedGroups);
        win.pptxPlayer!.stopSounds?.();
        muteAndPauseDocumentMedia(doc);
        win.pptxPlayer!.fit?.();
        lastSettledStopRef.current = stop;
        setRuntimeFailure(null);
      };

      try {
        hardenPassiveDocument(doc, win);
        const player = win.pptxPlayer!;
        const from = lastSettledStopRef.current;
        const canAnimate =
          Boolean(options?.animate) &&
          !isPreview &&
          Boolean(from) &&
          typeof player.render === 'function' &&
          (from!.pageIndex !== stop.pageIndex || stop.completedGroups > from!.completedGroups) &&
          !(from!.pageIndex === stop.pageIndex && stop.completedGroups === from!.completedGroups);

        if (!canAnimate || !from) {
          settleImmediate();
          return true;
        }

        const getGroupDurationMs = (pageIdx: number, groupIdx: number) => {
          const group = player.data?.slides?.[pageIdx]?.timing?.main?.[groupIdx];
          if (!group?.behaviours?.length) return 400;
          let maxEnd = 0;
          for (const b of group.behaviours) {
            const begin = Number.isFinite(b.begin) ? Number(b.begin) : 0;
            const dur = Number.isFinite(b.dur) ? Number(b.dur) : 0;
            if (begin + dur > maxEnd) maxEnd = begin + dur;
          }
          return Math.min(Math.max(maxEnd, 1), 8000);
        };

        type Phase =
          | { kind: 'transition'; durMs: number }
          | { kind: 'group'; groupIndex: number; durMs: number };

        const phases: Phase[] = [];
        let startGroup = 0;

        if (from.pageIndex !== stop.pageIndex) {
          if (
            typeof player.previewTransition === 'function' &&
            typeof player.renderTransition === 'function' &&
            player.previewTransition(stop.pageIndex, 0) &&
            player.transition &&
            player.transition.dur > 0
          ) {
            phases.push({ kind: 'transition', durMs: Math.min(player.transition.dur, 4000) });
          } else {
            player.seek(stop.pageIndex, 0);
          }
          startGroup = 0;
        } else {
          player.seek(stop.pageIndex, from.completedGroups);
          startGroup = from.completedGroups;
        }

        for (let g = startGroup; g < stop.completedGroups; g += 1) {
          phases.push({ kind: 'group', groupIndex: g, durMs: getGroupDurationMs(stop.pageIndex, g) });
        }

        if (phases.length === 0) {
          settleImmediate();
          return true;
        }

        win.pptxPlayer!.fit?.();
        setRuntimeFailure(null);

        let phaseIdx = 0;
        let phaseStart = performance.now();

        const stepFrame = (now: number) => {
          const phase = phases[phaseIdx];
          if (!phase) {
            manualRafRef.current = 0;
            settleImmediate();
            return;
          }
          const elapsed = Math.max(0, now - phaseStart);
          if (phase.kind === 'transition') {
            const tr = player.transition;
            if (tr && typeof player.renderTransition === 'function') {
              const progress = Math.min(1, elapsed / phase.durMs);
              player.renderTransition(tr.start + tr.dur * progress);
            }
          } else {
            player.step = phase.groupIndex;
            player.stepStart = -Math.min(elapsed, phase.durMs);
            player.render!(0);
          }

          if (elapsed >= phase.durMs) {
            if (phase.kind === 'transition') {
              player.seek(stop.pageIndex, 0);
            }
            phaseIdx += 1;
            phaseStart = now;
          }

          if (phaseIdx < phases.length) {
            manualRafRef.current = requestAnimationFrame(stepFrame);
          } else {
            manualRafRef.current = 0;
            settleImmediate();
          }
        };

        manualRafRef.current = requestAnimationFrame(stepFrame);
        return true;
      } catch (err) {
        setRuntimeFailure({
          status: 'error',
          title: 'Error en visor PPTX',
          detail: err instanceof Error ? err.message : 'Fallo inicializando la diapositiva PPTX',
        });
        return false;
      }
    },
    [isPreview],
  );

  const targetStopKey =
    iframeInstanceKey && stateCheck.resolvedStop
      ? `${iframeInstanceKey}:${stateCheck.resolvedStop.pageIndex}:${stateCheck.resolvedStop.completedGroups}:${pptxState?.operationId ?? ''}`
      : '';

  const handleIframeLoad = useCallback(() => {
    const iframe = iframeRef.current;
    if (!iframe || !stateCheck.resolvedStop || !iframeInstanceKey) return;
    const applied = applyStopToIframe(iframe, stateCheck.resolvedStop);
    if (applied) {
      lastAppliedStopKeyRef.current = targetStopKey;
      setIframeLoadedKey(iframeInstanceKey);
    }
  }, [applyStopToIframe, iframeInstanceKey, stateCheck.resolvedStop, targetStopKey]);

  const handleIframeError = useCallback(() => {
    setRuntimeFailure({
      status: 'error',
      title: 'Error cargando contenido PPTX',
      detail: 'No se pudo cargar el documento de proyección del paquete PPTX',
    });
  }, []);

  useEffect(() => {
    if (timed) return;
    if (!iframeInstanceKey || iframeLoadedKey !== iframeInstanceKey) return;
    if (!stateCheck.resolvedStop || !iframeRef.current) return;
    if (targetStopKey && lastAppliedStopKeyRef.current === targetStopKey) return;
    const applied = applyStopToIframe(iframeRef.current, stateCheck.resolvedStop, { animate: true });
    if (applied) {
      lastAppliedStopKeyRef.current = targetStopKey;
    }
  }, [
    applyStopToIframe,
    iframeInstanceKey,
    iframeLoadedKey,
    stateCheck.resolvedStop,
    targetStopKey,
    timed,
  ]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const iframe = iframeRef.current;
      const win = iframe?.contentWindow as PptxIframeWindow | null;
      win?.pptxPlayer?.fit?.();
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [iframeLoadedKey]);

  const activeFailure: HostFailureState | null = useMemo(() => {
    if (stateCheck.failure) return stateCheck.failure;
    if (manifest && validBlock) {
      const compat = checkPptxBlockCompatibility(validBlock, manifest);
      if (!compat.ok) return { status: 'incompatible', title: 'Paquete PPTX incompatible', detail: compat.message || 'Rango inválido' };
    }
    if (manifestError) return manifestError;
    if (runtimeFailure) return runtimeFailure;
    if (manifest && requireProjectionState && !stateCheck.resolvedStop) {
      return {
        status: 'incompatible',
        title: 'Estado PPTX no sincronizado',
        detail: 'No hay una coordenada de proyección activa válida para este bloque PPTX',
      };
    }
    if (
      manifest &&
      stateCheck.resolvedStop &&
      !manifest.stops.some(
        (stop) =>
          stop.pageIndex === stateCheck.resolvedStop!.pageIndex &&
          stop.completedGroups === stateCheck.resolvedStop!.completedGroups,
      )
    ) {
      return {
        status: 'incompatible',
        title: 'Parada PPTX inexistente',
        detail: `La parada ${stateCheck.resolvedStop.pageIndex}:${stateCheck.resolvedStop.completedGroups} no existe en el manifiesto`,
      };
    }
    return null;
  }, [stateCheck.failure, stateCheck.resolvedStop, manifestError, runtimeFailure, requireProjectionState, manifest, validBlock]);

  const isFrameReady = Boolean(
    !activeFailure &&
      manifest &&
      stateCheck.resolvedStop &&
      iframeInstanceKey &&
      iframeLoadedKey === iframeInstanceKey,
  );

  const hostStatus: PptxHostStatus = activeFailure
    ? activeFailure.status
    : isFrameReady
      ? 'ready'
      : 'loading';

  const iframeSrc = useMemo(() => {
    if (!manifest || !packageId || activeFailure) return null;
    const entry = manifest.entryPath.replace(/^\/+/, '');
    return `/pptx/packages/${encodeURIComponent(packageId)}/${entry}`;
  }, [manifest, packageId, activeFailure]);
  const player = isFrameReady && timed ? (iframeRef.current?.contentWindow as PptxIframeWindow | null)?.pptxPlayer : null;

  return (
    <div
      ref={containerRef}
      data-pptx-host="true"
      data-pptx-status={hostStatus}
      data-pptx-package-id={packageId ?? ''}
      data-pptx-instance-id={effectiveInstanceId}
      data-pptx-stop={
        stateCheck.resolvedStop
          ? `${stateCheck.resolvedStop.pageIndex}:${stateCheck.resolvedStop.completedGroups}`
          : ''
      }
      onKeyDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      className={`relative w-full h-full overflow-hidden bg-black select-none ${className}`}
    >
      {iframeSrc && (
        <iframe
          key={`iframe:${iframeInstanceKey}`}
          ref={iframeRef}
          src={iframeSrc}
          title={slide.label ? `PPTX ${slide.label}` : 'Proyección PPTX'}
          sandbox="allow-scripts allow-same-origin"
          tabIndex={-1}
          aria-hidden="true"
          onFocus={(e) => e.currentTarget.blur()}
          onLoad={handleIframeLoad}
          onError={handleIframeError}
          className={`absolute inset-0 w-full h-full border-0 transition-opacity duration-150 ${
            isFrameReady ? 'opacity-100' : 'opacity-0'
          }`}
        />
      )}
      {player && timed && manifest && validBlock && stateCheck.resolvedStop && (
        <PptxTimedPlayback key={`timed:${iframeInstanceKey}`} player={player as NativeTimedPlayer} manifest={manifest}
          transport={timed} stop={stateCheck.resolvedStop} policy={validBlock.background} serverNow={serverNow} onError={onTimedError}
          muted={timedMuted} onToggleMute={() => setTimedMuted((muted) => !muted)} />
      )}

      {/* Passive shield blocking any click, touch, selection, drag, or context menu inside the iframe */}
      <div
        data-pptx-shield="true"
        aria-hidden="true"
        className="absolute inset-0 z-10 pointer-events-auto bg-transparent"
        onContextMenu={(e) => e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => e.stopPropagation()}
      />

      {hostStatus === 'loading' && (
        <div
          role="status"
          className={`absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-gray-950/90 text-gray-200 ${
            isPreview ? 'p-3 text-xs' : 'p-6 text-sm'
          }`}
        >
          <Loader2 className={`${isPreview ? 'w-5 h-5' : 'w-8 h-8'} animate-spin text-yellow-400`} />
          <span className="font-semibold">Cargando presentación PPTX…</span>
        </div>
      )}

      {activeFailure && (
        <div
          role="alert"
          className={`absolute inset-0 z-20 flex flex-col items-center justify-center text-center bg-gray-950/95 border border-red-900/60 text-red-100 ${
            isPreview ? 'p-3 gap-1.5' : 'p-8 gap-3'
          }`}
        >
          {activeFailure.status === 'missing' ? (
            <FileX2 className={isPreview ? 'w-5 h-5 text-red-400' : 'w-10 h-10 text-red-400'} />
          ) : activeFailure.status === 'unavailable' ? (
            <ShieldAlert className={isPreview ? 'w-5 h-5 text-amber-400' : 'w-10 h-10 text-amber-400'} />
          ) : (
            <AlertTriangle className={isPreview ? 'w-5 h-5 text-red-400' : 'w-10 h-10 text-red-400'} />
          )}
          <div className={isPreview ? 'text-xs font-bold' : 'text-lg font-bold'}>
            {activeFailure.title}
          </div>
          <div className={`${isPreview ? 'text-[11px]' : 'text-sm'} text-gray-300 max-w-md`}>
            {activeFailure.detail}
          </div>
        </div>
      )}
    </div>
  );
};

export default PptxSlideHost;
