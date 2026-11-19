import { estimateTimelinePositionSec } from '../audio-timeline-sync.mjs'
import { comparePptxStops, isSamePptxStop } from './contract.mjs'

export const positionOfPptxStop = (timing, stop) =>
  timing.stops.find((item) => isSamePptxStop(item.stop, stop))?.positionMs / 1000

export const pptxPositionSec = (transport, now) => Math.min(
  transport.pendingPause?.positionSec ?? transport.endPositionSec,
  estimateTimelinePositionSec(transport, Math.max(now, transport.baseServerTimeMs)),
)

export const reanchorPptx = (transport, status, position, now) => ({
  ...transport,
  status,
  basePositionSec: position,
  baseServerTimeMs: now,
  pendingPause: null,
  version: transport.version + 1,
})

// A pause covers the whole native automatic chain, including delays inside it.
export const pptxPausePosition = (timing, position, endStop) => {
  const ms = position * 1000
  const next = timing.stops.find((item) => item.positionMs > ms + 0.000001)
  if (!next || comparePptxStops(next.stop, endStop) > 0) return position
  const previous = timing.stops[timing.stops.indexOf(next) - 1]?.stop
  const firstMotion = timing.motions.find((motion) =>
    (!previous || comparePptxStops(motion.target, previous) > 0) &&
    comparePptxStops(motion.target, next.stop) <= 0 &&
    (motion.durationMs > 0 || motion.phase === 'group'),
  )
  return firstMotion && firstMotion.effectiveStartMs <= ms + 0.000001 ? next.positionMs / 1000 : position
}
