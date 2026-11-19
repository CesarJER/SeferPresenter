import { useEffect, useRef, useState } from 'react';
import type { PptxBackgroundPolicy, PptxPackageManifest, PptxStop, PptxTransportState } from '../../types/pptx';
import { translate } from '../../i18n/runtime';
import { useUiTranslation } from '../../i18n/useUiTranslation';
import { createPptxOccurrenceAudio, createTimedPptxVisual, didSeekPptx, timedPositionMs, type NativeTimedPlayer } from './pptxTimedPlayer';

interface Props {
  player: NativeTimedPlayer;
  manifest: PptxPackageManifest;
  policy: PptxBackgroundPolicy;
  transport: PptxTransportState;
  stop: PptxStop;
  serverNow: () => number;
  onError: (error: unknown) => void;
  muted: boolean;
  onToggleMute: () => void;
}

export function PptxTimedPlayback({ player, manifest, policy, transport, stop, serverNow, onError, muted, onToggleMute }: Props) {
  useUiTranslation('control');
  const [limited, setLimited] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const runtime = useRef<{
    visual: ReturnType<typeof createTimedPptxVisual>;
    audio: ReturnType<typeof createPptxOccurrenceAudio>;
    lastTransport: PptxTransportState | null;
  } | null>(null);
  const linkedOccurrence = policy.mode === 'linked' ? policy.occurrenceId : null;

  useEffect(() => {
    if (!manifest.timing) return;
    try {
      const visual = createTimedPptxVisual(player, manifest.timing);
      const audio = createPptxOccurrenceAudio(manifest,
        linkedOccurrence ? { mode: 'linked', occurrenceId: linkedOccurrence } : { mode: 'none' }, setBlocked);
      runtime.current = { visual, audio, lastTransport: null };
      setBlocked(false);
      return () => { runtime.current = null; audio.dispose(); };
    } catch (error) {
      onError(error);
    }
  }, [linkedOccurrence, manifest, onError, player]);

  useEffect(() => {
    const instance = runtime.current;
    if (!instance) return;
    let frame = 0;
    const previous = instance.lastTransport;
    let recover = previous === null;
    let discontinuity = previous !== null && didSeekPptx(previous, transport);
    instance.lastTransport = transport;
    const render = () => {
      try {
        const now = serverNow();
        const position = timedPositionMs(transport, now);
        const playing = transport.status === 'playing' && position < transport.endPositionSec * 1000 &&
          now < (transport.pendingPause?.serverTimeMs ?? Infinity);
        setLimited(instance.visual.render(position, transport, stop, recover, playing));
        instance.audio.update(position, playing && !muted, discontinuity);
        recover = false;
        discontinuity = false;
        if (playing) frame = requestAnimationFrame(render);
      } catch (error) {
        instance.audio.dispose();
        onError(error);
      }
    };
    render();
    return () => cancelAnimationFrame(frame);
  }, [transport, stop, serverNow, onError, muted]);

  return (
    <div className="absolute bottom-2 start-2 z-20 flex flex-wrap gap-2 text-xs text-white">
      <button type="button" aria-pressed={muted} className="pointer-events-auto rounded bg-black/80 p-2" onClick={onToggleMute}>
        {muted ? translate('control:PptxTransport.unlock', 'Activar audio PPTX') : translate('control:PptxTransport.mute', 'Silenciar audio PPTX')}
      </button>
      {limited && <span role="status" className="rounded bg-black/80 p-2">
        {translate('control:PptxTransport.recovering', 'Pose intermedia recuperada. La reproducción continúa al terminar el movimiento.')}
      </span>}
      {blocked && !muted && <button type="button" className="pointer-events-auto rounded bg-black/80 p-2" onClick={() => runtime.current?.audio.unlock()}>
        {translate('control:PptxTransport.unlock', 'Activar audio PPTX')}
      </button>}
    </div>
  );
}
