import type { PptxBackgroundPolicy, PptxMotion, PptxPackageManifest, PptxStop, PptxTransportState } from '../../types/pptx';
import { calcCurrentPositionSec } from '../../utils/audioTimeline';
import { comparePptxStops, isSamePptxStop } from '../../utils/pptxValidation';

export interface NativeTimedPlayer {
  seek: (page: number, groups?: number) => unknown;
  previewTransition: (page: number, progress: number) => boolean;
  renderTransition: (now: number) => unknown;
  render: (now: number) => unknown;
  runCommands: () => void;
  onStepComplete: () => void;
  scheduleAdvance: () => void;
  loop: () => void;
  step: number;
  stepStart: number | null;
  transition: { start: number; dur: number } | null;
}

export const timedPositionMs = (transport: PptxTransportState, now: number) =>
  1000 * Math.min(
    transport.pendingPause?.positionSec ?? transport.endPositionSec,
    calcCurrentPositionSec(
      { ...transport, playbackRate: 1, durationSec: transport.endPositionSec, loop: false },
      Math.max(now, transport.baseServerTimeMs),
    ),
  );

export const didSeekPptx = (previous: PptxTransportState, current: PptxTransportState) =>
  previous.version !== current.version &&
  (previous.baseServerTimeMs !== current.baseServerTimeMs || previous.basePositionSec !== current.basePositionSec) &&
  Math.abs(current.basePositionSec * 1000 - timedPositionMs(previous, current.baseServerTimeMs)) > 0.000001;

const beforeMotion = (motion: PptxMotion, previous: PptxStop | undefined): PptxStop =>
  motion.phase === 'group'
    ? { pageIndex: motion.target.pageIndex, completedGroups: motion.nativeGroupIndex! }
    : previous ?? motion.target;

// The pinned player supplies all visual interpolation. Only its scheduling and media side effects are replaced.
export function createTimedPptxVisual(player: NativeTimedPlayer, timing: NonNullable<PptxPackageManifest['timing']>) {
  for (const name of ['seek', 'previewTransition', 'renderTransition', 'render', 'runCommands', 'onStepComplete', 'scheduleAdvance', 'loop'] as const) {
    if (typeof player[name] !== 'function') throw new Error('Runtime PPTX temporizado incompatible');
  }
  const unschedule = () => {};
  player.loop = unschedule;
  player.scheduleAdvance = unschedule;
  player.onStepComplete = unschedule;
  player.runCommands = unschedule;

  let settled: PptxStop | null = null;
  let active: PptxMotion | null = null;
  let frozenAt: number | null = null;
  const settle = (stop: PptxStop) => {
    if (active || !settled || !isSamePptxStop(settled, stop)) player.seek(stop.pageIndex, stop.completedGroups);
    active = null;
    settled = stop;
    frozenAt = null;
  };
  return {
    render(positionMs: number, transport: PptxTransportState, selectedStop: PptxStop, recover: boolean, playing = true) {
      if (transport.status === 'idle') {
        settle(selectedStop);
        return false;
      }
      if (positionMs >= transport.endPositionSec * 1000 - 0.000001) {
        settle(transport.endStop);
        return false;
      }
      // The manifest lists every native motion in source order, even when a stop is filtered out.
      const motions = timing.motions;
      let lo = 0;
      let hi = motions.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const candidate = motions[mid];
        if (candidate.effectiveStartMs <= positionMs + 0.000001 && comparePptxStops(candidate.target, transport.endStop) <= 0) lo = mid + 1;
        else hi = mid;
      }
      const motion = motions[lo - 1];
      if (!motion || positionMs >= motion.effectiveStartMs + motion.durationMs - 0.000001) {
        settle(motion?.target ?? (motions[0] ? beforeMotion(motions[0], undefined) : selectedStop));
        return false;
      }
      const offset = Math.max(0, positionMs - motion.effectiveStartMs);
      if (!playing && offset <= 0.000001) {
        settle(beforeMotion(motion, motions[lo - 2]?.target));
        return false;
      }
      if (active !== motion) {
        const from = beforeMotion(motion, motions[lo - 2]?.target);
        player.seek(from.pageIndex, from.completedGroups);
        active = motion;
        frozenAt = recover && offset > 0.000001 ? offset : null;
        if (motion.phase === 'transition' && !player.previewTransition(motion.target.pageIndex, 0)) {
          throw new Error('No se pudo aplicar la transición nativa PPTX');
        }
      }
      const elapsed = frozenAt ?? offset;
      if (motion.phase === 'transition') {
        const transition = player.transition;
        if (!transition) throw new Error('Transición PPTX ausente');
        player.renderTransition(transition.start + transition.dur * elapsed / motion.durationMs);
      } else {
        // Render relative to the map instead of starting the player's independent RAF.
        player.step = motion.nativeGroupIndex!;
        player.stepStart = -elapsed;
        player.render(0);
      }
      return frozenAt !== null;
    },
  };
}

export function createPptxOccurrenceAudio(
  manifest: PptxPackageManifest,
  policy: PptxBackgroundPolicy,
  onBlocked: (blocked: boolean) => void,
  createAudio = (url: string) => new Audio(url),
) {
  const resources = new Map(manifest.resources.map((resource) => [resource.sha256, resource.url]));
  const sounds = manifest.audio.filter((occurrence) =>
    occurrence.timing && (occurrence.role === 'object' ||
      (policy.mode === 'linked' && policy.occurrenceId === occurrence.occurrenceId)),
  );
  const active = new Map<string, { audio: HTMLAudioElement; pending: boolean; blocked: boolean }>();
  let running = false;
  let reportedBlocked = false;
  let disposed = false;
  const report = () => {
    if (disposed) return;
    const blocked = running && [...active.values()].some((entry) => entry.blocked);
    if (blocked !== reportedBlocked) onBlocked(reportedBlocked = blocked);
  };
  const release = (id: string) => {
    const entry = active.get(id);
    if (!entry) return;
    active.delete(id);
    entry.audio.pause();
    entry.audio.removeAttribute('src');
    entry.audio.load();
  };
  const attemptPlay = (entry: { audio: HTMLAudioElement; pending: boolean; blocked: boolean }) => {
    if (!entry.audio.paused || entry.pending || entry.blocked) return;
    entry.pending = true;
    void entry.audio.play().catch(() => { entry.blocked = true; }).finally(() => {
      entry.pending = false;
      report();
    });
  };
  return {
    update(positionMs: number, playing: boolean, discontinuity: boolean) {
      const pauseOrResume = running !== playing;
      running = playing;
      const needed = new Set<string>();
      for (const occurrence of sounds) {
        const timing = occurrence.timing!;
        if (positionMs < timing.startMs || positionMs >= timing.endMs) continue;
        const id = occurrence.occurrenceId;
        const url = resources.get(occurrence.resourceSha256);
        if (!url) continue;
        needed.add(id);
        let entry = active.get(id);
        if (!entry && !playing) continue;
        const offset = (timing.resourceOffsetMs + positionMs - timing.startMs) / 1000;
        if (!entry) {
          const audio = createAudio(url);
          audio.volume = occurrence.volume;
          entry = { audio, pending: false, blocked: false };
          active.set(id, entry);
          audio.currentTime = offset;
        } else if (discontinuity || pauseOrResume || Math.abs(entry.audio.currentTime - offset) > 0.25) {
          if (!playing || discontinuity) entry.audio.pause();
          entry.audio.currentTime = offset;
        }
        if (playing) attemptPlay(entry);
        else entry.audio.pause();
      }
      for (const id of active.keys()) if (!needed.has(id)) release(id);
      report();
    },
    unlock() {
      if (!running) return;
      for (const entry of active.values()) {
        entry.blocked = false;
        attemptPlay(entry);
      }
    },
    dispose() {
      disposed = true;
      for (const id of active.keys()) release(id);
    },
  };
}
