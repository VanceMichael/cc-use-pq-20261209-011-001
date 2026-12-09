/**
 * Alignment facade.  The beat-clock engine lives in ./beats.js; this module
 * re-exports it under the alignment-oriented names used across the desk and
 * offers a small high-level helper for callers that only want a report.
 */
export {
  DEFAULT_TOLERANCE,
  MAX_BEAT_POINTS,
  readBeatSheet,
  readBeatSheets,
  beatSheetHash,
  TrackClock,
  analyzeTrack,
  mapDeviceSpanToProgram,
  resampleToProgram,
  knotResidual,
  readAlignmentRecord,
  readBeats,
  parseBeatSheet,
  parseBeats,
  loadBeatSheets,
  alignTrackSamples,
  resampleTrack,
  mapDeviceFrame,
  mapProgramFrame,
  buildTrackClock,
} from './beats.js';
export type {
  Timebase,
  BeatPoint,
  SourceRef,
  BeatSheet,
  ClockKnot,
  BeatFinding,
  BeatFindingKind,
  TrackAnalysis,
  AlignmentTrackRecord,
  AlignmentProblemKind,
  AlignmentProblemRecord,
  AlignmentRecord,
} from './beats.js';

import { readBeatSheet, readBeatSheets, analyzeTrack, type BeatSheet, type AlignmentRecord } from './beats.js';
import type { ClipRequest, Cue } from './program.js';
import type { Span } from '../value.js';
import type { Track } from '../capture/pulse.js';

/** Alias for readers that think of the document as an alignment specification. */
export const readAlignmentSheet = readBeatSheet;

/** Build the per-track analyses for a request against one beat sheet. */
export function analyzeAlignment(
  sheet: BeatSheet,
  request: Span,
  tracks: readonly Track[],
  cue: Cue,
): Map<Track, ReturnType<typeof analyzeTrack>> {
  const defaultSource = {take: cue.take, device: cue.device, revision: cue.revision};
  const result = new Map<Track, ReturnType<typeof analyzeTrack>>();
  for (const track of tracks) result.set(track, analyzeTrack(sheet, track, request, defaultSource));
  return result;
}

export type { ClipRequest };
