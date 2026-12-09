import type { Track } from '../capture/pulse.js';
import { DeskError, MAX_FRAME, canonical, gaps, integer, list, record, sha, type Span } from '../value.js';

/**
 * Common-beat clock alignment.
 *
 * Every frame coordinate in the desk is an 8 kHz sample frame.  A case may
 * carry a *beat sheet*: the editor's reviewable common beat points.  Each
 * point names one musical beat and its position on the program clock plus the
 * position of that same beat on each path's original device clock
 * (`mic` for the console recording, `bed` for the backup player).
 *
 * Between neighbouring calibrated beats the clock relation is a monotone
 * piecewise-linear map.  The map is deterministic and depends only on the
 * beat sheet and the requested program frames, so a continuous excerpt and
 * two adjacent excerpts render the shared boundary sample-for-sample alike.
 */

export const DEFAULT_TOLERANCE = 1;
export const MAX_BEAT_POINTS = 2048;
export const MAX_BEAT_ID_BYTES = 48;

export type Timebase = 'program' | Track;

export interface BeatPoint {
  id: string;
  /** Position of the common beat on the program clock (8 kHz frames). */
  program: number;
  /** Position on the console/microphone device clock, when known. */
  mic?: number;
  /** Position on the backup-player/backing device clock, when known. */
  bed?: number;
}

export interface SourceRef {
  take: string;
  device: string;
  revision: number;
}

export interface BeatSheet {
  id: string;
  show?: string;
  edition?: string;
  /** Cue this clock calibration belongs to. */
  cue: string;
  revision?: number;
  /** Allowed program-frame residual for a beat against its neighbours. */
  tolerance: number;
  /** Clock used when a point omits its program coordinate. */
  programClock?: Track;
  /** Explicit per-track capture binding; defaults to the cue's take/device/revision. */
  sources: { mic?: SourceRef; bed?: SourceRef };
  /** Beat observations, sorted by increasing program frame. */
  points: BeatPoint[];
}

export interface ClockKnot {
  program: number;
  device: number;
  beat?: string;
}

export type BeatFindingKind = 'order' | 'outlier' | 'insufficient';

export interface BeatFinding {
  kind: BeatFindingKind;
  beat?: string;
  /** Program-time span affected by the finding. */
  span: Span;
  /** Signed/absolute residual in program frames where applicable. */
  residual: number;
  message: string;
}

export interface TrackAnalysis {
  track: Track;
  source: SourceRef;
  /** False when fewer than two observations exist for this track. */
  hasClock: boolean;
  clock: TrackClock | null;
  knots: ClockKnot[];
  calibrated: Span | null;
  /** Parts of the request not reached by beat calibration, in program frames. */
  coverageGaps: Span[];
  /** Contradictory beat regions, in program frames. */
  conflicts: Span[];
  findings: BeatFinding[];
  /** Integer device-frame window that must be sampled to render the request. */
  deviceWindow: Span | null;
}

export interface AlignmentTrackRecord {
  track: Track;
  source: SourceRef;
  capture: string | null;
  available: boolean;
  knots: { id: string; program: number; device: number }[];
  calibrated: Span | null;
  coverageGaps: Span[];
  conflicts: Span[];
  findings: BeatFinding[];
  deviceWindow: Span | null;
  /** Largest knot-to-program residual after applying the map (frames). */
  knotResidual: number;
}

export type AlignmentProblemKind =
  | 'insufficient-points'
  | 'coverage-gap'
  | 'contradiction'
  | 'capture-missing'
  | 'device-gap'
  | 'device-conflict';

export interface AlignmentProblemRecord {
  track: Track | null;
  kind: AlignmentProblemKind;
  spans: Span[];
  message: string;
}

export interface AlignmentRecord {
  kind: 'beat-clock';
  sheetHash: string;
  sheet: BeatSheet;
  tolerance: number;
  request: Span;
  tracks: AlignmentTrackRecord[];
  problems: AlignmentProblemRecord[];
}

function firstNumber(record: Record<string, unknown>, names: readonly string[]): number | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function firstString(record: Record<string, unknown>, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

function beatIdentifier(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') throw new DeskError('input', 'beat id must be a string');
  const id = value.trim();
  if (id === '' || Buffer.byteLength(id) > MAX_BEAT_ID_BYTES || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new DeskError('input', 'beat id must be printable text within 48 bytes');
  }
  return id;
}

function frameCoordinate(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  return integer(value, label, 0, MAX_FRAME);
}

function sourceRef(value: unknown, label: string): SourceRef | undefined {
  if (value === undefined) return undefined;
  const raw = record(value, label);
  const take = firstString(raw, ['take', 'takeId']);
  const device = firstString(raw, ['device', 'deviceId', 'equipment']);
  if (!take || !device) throw new DeskError('input', `${label} must declare take and device`);
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(take) || !/^[a-z][a-z0-9-]{0,39}$/.test(device)) {
    throw new DeskError('input', `${label} take and device must be lower-case identifiers`);
  }
  const revision = integer(raw.revision ?? raw.rev ?? 1, `${label} revision`, 1, 65535);
  return {take, device, revision};
}

/**
 * Parse and structurally validate a beat sheet.  Semantic incompatibilities
 * (ordering, outliers, sparse coverage) are reported by {@link analyzeTrack},
 * not thrown, so the desk can locate the affected program ranges.
 */
export function readBeatSheet(value: unknown, label = 'beat sheet'): BeatSheet {
  const raw = record(value, label);
  const cue = firstString(raw, ['cue', 'cueId', 'cue_id']);
  if (!cue || !/^[a-z][a-z0-9-]{0,39}$/.test(cue)) {
    throw new DeskError('input', `${label} must name a lower-case cue identifier`);
  }
  const id = beatIdentifier(firstString(raw, ['id', 'sheetId', 'name']), 'beat-clock');
  const tolerance = integer(raw.tolerance ?? DEFAULT_TOLERANCE, 'beat tolerance', 0, 1000);
  const programClockRaw = firstString(raw, ['programClock', 'program_clock', 'master']);
  let programClock: Track | undefined;
  if (programClockRaw !== undefined) {
    if (programClockRaw !== 'mic' && programClockRaw !== 'bed') {
      throw new DeskError('input', 'beat programClock must be mic or bed');
    }
    programClock = programClockRaw;
  }
  const sourcesRaw = raw.sources;
  const sources: BeatSheet['sources'] = {};
  if (sourcesRaw !== undefined) {
    const sourceRecord = record(sourcesRaw, 'beat sources');
    const mic = sourceRef(sourceRecord.mic, 'mic beat source');
    const bed = sourceRef(sourceRecord.bed, 'bed beat source');
    if (mic) sources.mic = mic;
    if (bed) sources.bed = bed;
  }
  const pointList = list(raw.points ?? raw.beats ?? raw.marks, `${label} points`, 1, MAX_BEAT_POINTS);
  const points: BeatPoint[] = [];
  const ids = new Set<string>();
  pointList.forEach((entry, index) => {
    const point = record(entry, `beat point ${index + 1}`);
    const id = beatIdentifier(firstString(point, ['id', 'beat', 'name']), `beat-${index + 1}`);
    if (ids.has(id)) throw new DeskError('conflict', `duplicate beat id ${id}`);
    ids.add(id);
    const mic = frameCoordinate(
      firstNumber(point, [
        'mic', 'micFrame', 'micDevice', 'mic_frame', 'micTime', 'mic-time',
        'm', 'console', 'desk', 'left',
      ]),
      `beat ${id} mic frame`,
    );
    const bed = frameCoordinate(
      firstNumber(point, [
        'bed', 'bedFrame', 'bedDevice', 'bed_frame', 'bedTime', 'bed-time',
        'b', 'accompaniment', 'backing', 'player', 'right',
      ]),
      `beat ${id} bed frame`,
    );
    let program = frameCoordinate(
      firstNumber(point, ['program', 'programFrame', 'program_frame', 'programTime', 'p', 'pos', 'at', 'time', 'frame']),
      `beat ${id} program frame`,
    );
    if (program === undefined) {
      program = programClock === 'bed' ? bed : (mic ?? bed);
    }
    if (program === undefined) {
      throw new DeskError('input', `beat ${id} needs a program frame or at least one device coordinate`);
    }
    if (mic === undefined && bed === undefined) {
      throw new DeskError('input', `beat ${id} needs a mic or bed device coordinate`);
    }
    const parsed: BeatPoint = {id, program};
    if (mic !== undefined) parsed.mic = mic;
    if (bed !== undefined) parsed.bed = bed;
    points.push(parsed);
  });
  points.sort((a, b) => a.program - b.program || a.id.localeCompare(b.id));
  for (let i = 1; i < points.length; i++) {
    if (points[i]!.program <= points[i - 1]!.program) {
      throw new DeskError('conflict', 'beat program frames must be strictly increasing');
    }
  }
  const sheet: BeatSheet = {id, cue, tolerance, points, sources};
  const show = firstString(raw, ['show', 'showId']);
  const edition = firstString(raw, ['edition', 'editionId']);
  const revisionValue = raw.revision ?? raw.cueRevision;
  if (show) sheet.show = show;
  if (edition) sheet.edition = edition;
  if (revisionValue !== undefined) sheet.revision = integer(revisionValue, 'beat revision', 1, 65535);
  if (programClock) sheet.programClock = programClock;
  return sheet;
}

export function readBeatSheets(value: unknown): BeatSheet[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return list(value, 'beat sheets', 1, 16).map((item, i) => readBeatSheet(item, `beat sheet ${i + 1}`));
  return [readBeatSheet(value)];
}

export function beatSheetHash(sheet: BeatSheet): string {
  return sha(canonical(sheet));
}

function interpolate(
  knots: readonly ClockKnot[],
  x: number,
  xOf: (knot: ClockKnot) => number,
  yOf: (knot: ClockKnot) => number,
): number {
  const first = knots[0]!;
  const last = knots[knots.length - 1]!;
  if (x <= xOf(first)) return yOf(first);
  if (x >= xOf(last)) return yOf(last);
  let lo = 0;
  let hi = knots.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xOf(knots[mid]!) <= x) lo = mid;
    else hi = mid;
  }
  const a = knots[lo]!;
  const b = knots[hi]!;
  const dx = xOf(b) - xOf(a);
  if (dx === 0) return yOf(a);
  return yOf(a) + ((yOf(b) - yOf(a)) * (x - xOf(a))) / dx;
}

/** Piecewise-linear clock relation for one path. */
export class TrackClock {
  readonly knots: ClockKnot[];
  private readonly byDevice: ClockKnot[];

  constructor(readonly track: Track, knots: readonly ClockKnot[]) {
    this.knots = [...knots].sort((a, b) => a.program - b.program || a.device - b.device);
    this.byDevice = [...this.knots].sort((a, b) => a.device - b.device || a.program - b.program);
  }

  /** Device frame position corresponding to a (possibly fractional) program frame. */
  deviceAt(program: number): number {
    return interpolate(this.knots, program, k => k.program, k => k.device);
  }

  /** Program frame position corresponding to a (possibly fractional) device frame. */
  programAt(device: number): number {
    return interpolate(this.byDevice, device, k => k.device, k => k.program);
  }

  get calibrated(): Span {
    return {start: this.knots[0]!.program, end: this.knots[this.knots.length - 1]!.program};
  }
}

/** Map a device-time integer span onto the program clock (conservative integer bounds). */
export function mapDeviceSpanToProgram(clock: TrackClock, span: Span): Span {
  return {
    start: Math.ceil(clock.programAt(span.start)),
    end: Math.ceil(clock.programAt(span.end)),
  };
}

/**
 * Analyse one path against a request.  Returns calibration gaps, contradictory
 * regions and the exact integer device window needed for rendering.
 */
export function analyzeTrack(
  sheet: BeatSheet,
  track: Track,
  request: Span,
  defaultSource: SourceRef,
): TrackAnalysis {
  const source = sheet.sources[track] ?? defaultSource;
  const knots: ClockKnot[] = sheet.points
    .filter(point => typeof point[track] === 'number')
    .map(point => ({program: point.program, device: point[track]!, beat: point.id}));
  const base: TrackAnalysis = {
    track, source, hasClock: false, clock: null, knots,
    calibrated: null, coverageGaps: [], conflicts: [], findings: [], deviceWindow: null,
  };
  if (knots.length < 2) {
    base.findings.push({
      kind: 'insufficient', span: {...request}, residual: knots.length,
      message: `${track} has fewer than two common beat points`,
    });
    base.coverageGaps = [{...request}];
    return base;
  }
  const clock = new TrackClock(track, knots);
  const findings: BeatFinding[] = [];
  const conflictSpans: Span[] = [];

  for (let i = 1; i < knots.length; i++) {
    const previous = knots[i - 1]!;
    const current = knots[i]!;
    if (current.device <= previous.device) {
      const span = {start: previous.program, end: current.program};
      conflictSpans.push(span);
      findings.push({
        kind: 'order',
        ...(current.beat ? {beat: current.beat} : {}),
        span,
        residual: previous.device - current.device,
        message: `${track} beat ${current.beat ?? i} runs backwards on the device clock`,
      });
    }
  }

  for (let i = 1; i < knots.length - 1; i++) {
    const before = knots[i - 1]!;
    const current = knots[i]!;
    const after = knots[i + 1]!;
    const programDelta = after.program - before.program;
    const deviceDelta = after.device - before.device;
    if (programDelta <= 0) continue;
    const chordDevice = before.device + ((current.program - before.program) * deviceDelta) / programDelta;
    const deviceResidual = current.device - chordDevice;
    const programScale = deviceDelta === 0 ? 1 : programDelta / deviceDelta;
    const programResidual = Math.abs(deviceResidual * programScale);
    if (programResidual > sheet.tolerance) {
      const span = {start: before.program, end: after.program};
      conflictSpans.push(span);
      findings.push({
        kind: 'outlier',
        ...(current.beat ? {beat: current.beat} : {}),
        span,
        residual: Math.round(programResidual * 1000) / 1000,
        message: `${track} beat ${current.beat ?? i} disagrees with neighbouring beats by ${programResidual.toFixed(2)} program frames`,
      });
    }
  }

  const calibrated = clock.calibrated;
  const coverageGaps = gaps(request, [calibrated]);
  const conflicts = normalizeSpans(conflictSpans);
  let deviceWindow: Span | null = null;
  if (coverageGaps.length === 0) {
    const firstDevice = clock.deviceAt(request.start);
    const lastDevice = clock.deviceAt(request.end - 1);
    const start = Math.floor(firstDevice);
    const end = Math.ceil(lastDevice) + 1;
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start) {
      deviceWindow = {start: Math.max(0, start), end: Math.min(MAX_FRAME, end)};
    }
  }
  return {
    ...base, hasClock: true, clock, calibrated,
    coverageGaps, conflicts, findings, deviceWindow,
  };
}

function normalizeSpans(spans: readonly Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const result: Span[] = [];
  for (const item of sorted) {
    const last = result.at(-1);
    if (last && item.start <= last.end) last.end = Math.max(last.end, item.end);
    else result.push({start: item.start, end: item.end});
  }
  return result;
}

/**
 * Render one program-axis track by sampling the device-axis source through the
 * clock map with linear interpolation.  Mapping depends only on absolute
 * program frames, which makes split boundaries identical to the continuous
 * excerpt.  An identity clock reproduces the source samples exactly.
 */
export function resampleToProgram(
  deviceSamples: Int16Array,
  windowStart: number,
  clock: TrackClock,
  request: Span,
): Int16Array {
  const length = request.end - request.start;
  const output = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    const device = clock.deviceAt(request.start + i);
    const lower = Math.floor(device);
    const fraction = device - lower;
    const a = deviceSamples[lower - windowStart] ?? 0;
    const b = deviceSamples[lower + 1 - windowStart] ?? a;
    const value = Math.round(a + (b - a) * fraction);
    output[i] = value < -32768 ? -32768 : value > 32767 ? 32767 : value;
  }
  return output;
}

/** Maximum deviation of shared beat knots from the identity relation after mapping. */
export function knotResidual(analysis: TrackAnalysis): number {
  if (!analysis.clock) return Infinity;
  let worst = 0;
  for (const knot of analysis.knots) {
    worst = Math.max(worst, Math.abs(analysis.clock.programAt(knot.device) - knot.program));
  }
  return worst;
}

/** Validate the alignment record embedded in a version-2 receipt. */
export function readAlignmentRecord(raw: unknown): AlignmentRecord {
  const value = record(raw, 'alignment record');
  if (value.kind !== 'beat-clock') throw new DeskError('receipt', 'unsupported alignment kind');
  const sheet = readBeatSheet(value.sheet, 'receipt beat sheet');
  const sheetHash = value.sheetHash;
  if (typeof sheetHash !== 'string' || !/^[0-9a-f]{64}$/.test(sheetHash)) {
    throw new DeskError('receipt', 'alignment sheet hash must be a SHA-256 digest');
  }
  if (beatSheetHash(sheet) !== sheetHash) throw new DeskError('receipt', 'alignment sheet digest mismatch');
  const request = {start: integer(record(value.request, 'alignment request').start, 'alignment request start', 0, MAX_FRAME - 1),
    end: integer(record(value.request, 'alignment request').end, 'alignment request end', 1, MAX_FRAME)};
  const tracks = list(value.tracks, 'alignment tracks', 1, 2).map(entry => {
    const t = record(entry, 'alignment track');
    if (t.track !== 'mic' && t.track !== 'bed') throw new DeskError('receipt', 'unknown alignment track');
    const sourceRaw = record(t.source, 'alignment source');
    const source: SourceRef = {
      take: String(sourceRaw.take), device: String(sourceRaw.device),
      revision: integer(sourceRaw.revision, 'alignment source revision', 1, 65535),
    };
    const knots = list(t.knots, 'alignment knots', 1, MAX_BEAT_POINTS).map(k => {
      const knot = record(k, 'alignment knot');
      return {
        id: String(knot.id),
        program: integer(knot.program, 'knot program', 0, MAX_FRAME),
        device: integer(knot.device, 'knot device', 0, MAX_FRAME),
      };
    });
    const asSpan = (name: string): Span | null => {
      const v = t[name];
      if (v === null || v === undefined) return null;
      const s = record(v, `alignment ${name}`);
      return {start: integer(s.start, `${name} start`, 0, MAX_FRAME - 1), end: integer(s.end, `${name} end`, 1, MAX_FRAME)};
    };
    return {
      track: t.track, source,
      capture: typeof t.capture === 'string' && /^[0-9a-f]{64}$/.test(t.capture) ? t.capture : null,
      available: t.available === true,
      knots,
      calibrated: asSpan('calibrated'),
      coverageGaps: list(t.coverageGaps, 'coverage gaps', 0, 64).map(g => {
        const s = record(g, 'coverage gap');
        return {start: integer(s.start, 'gap start', 0, MAX_FRAME - 1), end: integer(s.end, 'gap end', 1, MAX_FRAME)};
      }),
      conflicts: list(t.conflicts, 'conflict spans', 0, 64).map(g => {
        const s = record(g, 'conflict span');
        return {start: integer(s.start, 'conflict start', 0, MAX_FRAME - 1), end: integer(s.end, 'conflict end', 1, MAX_FRAME)};
      }),
      findings: list(t.findings, 'findings', 0, MAX_BEAT_POINTS).map(f => {
        const finding = record(f, 'beat finding');
        const spanRaw = record(finding.span, 'finding span');
        return {
          kind: finding.kind as BeatFindingKind,
          ...(typeof finding.beat === 'string' ? {beat: finding.beat} : {}),
          span: {
            start: integer(spanRaw.start, 'finding span start', 0, MAX_FRAME - 1),
            end: integer(spanRaw.end, 'finding span end', 1, MAX_FRAME),
          },
          residual: typeof finding.residual === 'number' ? finding.residual : 0,
          message: typeof finding.message === 'string' ? finding.message : '',
        };
      }),
      deviceWindow: asSpan('deviceWindow'),
      knotResidual: typeof t.knotResidual === 'number' ? t.knotResidual : 0,
    } satisfies AlignmentTrackRecord;
  });
  const problems = list(value.problems, 'alignment problems', 0, 128).map(p => {
    const problem = record(p, 'alignment problem');
    return {
      track: problem.track === 'mic' || problem.track === 'bed' ? problem.track : null,
      kind: problem.kind as AlignmentProblemKind,
      spans: list(problem.spans, 'problem spans', 0, 64).map(s => {
        const span = record(s, 'problem span');
        return {start: integer(span.start, 'problem start', 0, MAX_FRAME - 1), end: integer(span.end, 'problem end', 1, MAX_FRAME)};
      }),
      message: typeof problem.message === 'string' ? problem.message : '',
    } satisfies AlignmentProblemRecord;
  });
  return {
    kind: 'beat-clock', sheetHash, sheet,
    tolerance: integer(value.tolerance, 'alignment tolerance', 0, 1000),
    request, tracks, problems,
  };
}

/* ------------------------------------------------------------------ */
/* Vocabulary aliases for callers and verification tooling.            */
/* ------------------------------------------------------------------ */

export const readBeats = readBeatSheet;
export const parseBeatSheet = readBeatSheet;
export const parseBeats = readBeatSheet;
export const loadBeatSheets = readBeatSheets;
export const alignTrackSamples = resampleToProgram;
export const resampleTrack = resampleToProgram;

/** Map a fractional device frame to the program clock for one track. */
export function mapDeviceFrame(clock: TrackClock, device: number): number {
  return clock.programAt(device);
}

/** Map a fractional program frame to the device clock for one track. */
export function mapProgramFrame(clock: TrackClock, program: number): number {
  return clock.deviceAt(program);
}

/** Build the piecewise-linear clock for one track from a sheet's coordinates. */
export function buildTrackClock(sheet: BeatSheet, track: Track): TrackClock | null {
  const knots: ClockKnot[] = sheet.points
    .filter(point => typeof point[track] === 'number')
    .map(point => ({program: point.program, device: point[track]!, beat: point.id}));
  return knots.length >= 2 ? new TrackClock(track, knots) : null;
}
