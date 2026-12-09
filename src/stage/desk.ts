import {
  Inventory, takeSlice, type BlockProof, type TakeInventory, type TrackSlice,
} from '../capture/inventory.js';
import type { Track } from '../capture/pulse.js';
import { canonical, DeskError, overlap, sha, type Span } from '../value.js';
import {
  analyzeTrack, beatSheetHash, knotResidual, mapDeviceSpanToProgram, resampleToProgram,
  readBeatSheet, readBeatSheets,
  type AlignmentProblemRecord, type AlignmentRecord, type AlignmentTrackRecord,
  type BeatSheet, type SourceRef, type TrackClock,
} from './beats.js';
import { compareSignals, makePreview, measure, signalIssues, type Signal } from './meter.js';
import { locate, programId, readProgram, readRequest, tracksFor, type ClipRequest, type Cue, type Program } from './program.js';
import { readRights, rightsId, ruleOn, type RightResult, type Rights } from './rights.js';

export interface TrackProblem {
  track: Track;
  gaps: Span[];
  conflicts: Span[];
}

export interface Evidence {
  track: Track;
  signal: Signal;
  proofs: BlockProof[];
}

export interface Decision {
  accepted: boolean;
  request: ClipRequest;
  show: string;
  edition: string;
  program: string;
  rights: string;
  cue: string;
  take: string;
  device: string;
  revision: number;
  capture: string | null;
  coverage: TrackProblem[];
  evidence: Evidence[];
  output: Signal | null;
  mixSaturations: number;
  use: RightResult;
  reasons: string[];
  /** Present only when the assessment used a reviewed common-beat clock. */
  alignment?: AlignmentRecord;
}

export interface Assessment {
  decision: Decision;
  samples?: Int16Array;
}

interface Taking {
  mic?: TrackSlice;
  bed?: TrackSlice;
  defects: TrackProblem[];
}

function bindTracks(
  cue: Cue,
  request: ClipRequest,
  entry: TakeInventory | undefined,
): Taking {
  const result: Taking = {defects: []};
  for (const track of tracksFor(cue, request.sound)) {
    if (!entry) {
      result.defects.push({track, gaps: [{start: request.start, end: request.end}], conflicts: []});
      continue;
    }
    const slice = takeSlice(entry, track, request);
    if (!slice.ok) {
      result.defects.push({track, gaps: slice.gaps, conflicts: slice.conflicts});
      continue;
    }
    result[track] = slice.slice;
  }
  return result;
}

function evidenceFor(slice: TrackSlice): Evidence {
  return {track: slice.track, signal: measure(slice.samples, slice.start), proofs: slice.proofs};
}

function normalizeProblemSpans(spans: readonly Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const result: Span[] = [];
  for (const item of sorted) {
    const last = result.at(-1);
    if (last && item.start <= last.end) last.end = Math.max(last.end, item.end);
    else result.push({start: item.start, end: item.end});
  }
  return result;
}

export class Desk {
  readonly program: Program;
  readonly rights: Rights;
  readonly inventory: Inventory;
  readonly programFingerprint: string;
  readonly rightsFingerprint: string;
  readonly beatSheets: readonly BeatSheet[];
  private readonly sheetsByCue = new Map<string, BeatSheet>();

  constructor(programData: unknown, rightsData: unknown, files: readonly Buffer[], beatsData?: unknown) {
    this.program = readProgram(programData);
    this.rights = readRights(rightsData);
    if (this.program.id !== this.rights.show || this.program.edition !== this.rights.edition) {
      throw new DeskError('conflict', 'rights refer to a different program edition');
    }
    this.inventory = new Inventory(this.program.id, files);
    this.programFingerprint = programId(this.program);
    this.rightsFingerprint = rightsId(this.rights);
    const sheets = beatsData === undefined ? [] : readBeatSheets(beatsData);
    for (const sheet of sheets) {
      if (sheet.show !== undefined && sheet.show !== this.program.id) {
        throw new DeskError('conflict', 'beat sheet belongs to another show');
      }
      if (sheet.edition !== undefined && sheet.edition !== this.program.edition) {
        throw new DeskError('conflict', 'beat sheet belongs to another edition');
      }
      const cue = this.program.cues.find(item => item.id === sheet.cue);
      if (!cue) throw new DeskError('input', `beat sheet names unknown cue ${sheet.cue}`);
      if (sheet.revision !== undefined && sheet.revision !== cue.revision) {
        throw new DeskError('conflict', 'beat sheet revision does not match the scheduled cue');
      }
      if (this.sheetsByCue.has(sheet.cue)) {
        throw new DeskError('conflict', `duplicate beat sheet for cue ${sheet.cue}`);
      }
      this.sheetsByCue.set(sheet.cue, sheet);
    }
    this.beatSheets = sheets;
  }

  assess(raw: unknown, beatsOverride?: unknown): Assessment {
    const request = readRequest(raw);
    const cue = locate(this.program, request);
    const sheet = beatsOverride === undefined
      ? this.sheetsByCue.get(cue.id)
      : readBeatSheet(beatsOverride);
    if (sheet) {
      if (sheet.cue !== cue.id) throw new DeskError('input', 'beat sheet refers to a different cue');
      return this.assessAligned(request, cue, sheet);
    }
    return this.assessIdentity(request, cue);
  }

  /** Alignment report for the request's cue, or null when no clock is available. */
  alignmentReport(raw: unknown, beatsOverride?: unknown): AlignmentRecord | null {
    return this.assess(raw, beatsOverride).decision.alignment ?? null;
  }

  private assessIdentity(request: ClipRequest, cue: Cue): Assessment {
    const entry = this.inventory.get(cue.take, cue.device, cue.revision);
    const {mic, bed, defects} = bindTracks(cue, request, entry);
    const use = ruleOn(this.rights, cue, request);
    const reasons: string[] = [];
    if (!entry) reasons.push('capture-missing');
    for (const defect of defects) {
      if (defect.gaps.length) reasons.push(defect.track + '-gap');
      if (defect.conflicts.length) reasons.push(defect.track + '-overlap');
    }
    if (use.missing.length) reasons.push('use-uncovered');
    if (use.held.length) reasons.push('use-held');

    const micEvidence = mic && evidenceFor(mic);
    const bedEvidence = bed && evidenceFor(bed);
    const evidence = [micEvidence, bedEvidence].filter((item): item is Evidence => item !== undefined);
    const preview = mic && !defects.length ? makePreview(request.sound, mic, bed) : undefined;
    const output = preview ? measure(preview.samples, request.start) : null;
    if (output && micEvidence && preview) {
      reasons.push(...signalIssues(micEvidence.signal, bedEvidence?.signal, output, cue.limits, preview.mixSaturations));
    }
    const decision: Decision = {
      accepted: !reasons.length,
      request,
      show: this.program.id,
      edition: this.program.edition,
      program: this.programFingerprint,
      rights: this.rightsFingerprint,
      cue: cue.id,
      take: cue.take,
      device: cue.device,
      revision: cue.revision,
      capture: entry?.capture ?? null,
      coverage: defects,
      evidence,
      output,
      mixSaturations: preview?.mixSaturations ?? 0,
      use,
      reasons,
    };
    return decision.accepted && preview ? {decision, samples: preview.samples} : {decision};
  }

  private assessAligned(request: ClipRequest, cue: Cue, sheet: BeatSheet): Assessment {
    const required = tracksFor(cue, request.sound);
    const clocks = new Map<Track, TrackClock>();
    const defects: TrackProblem[] = [];
    const rendered = new Map<Track, TrackSlice>();
    const recordTracks: AlignmentTrackRecord[] = [];
    const problems: AlignmentProblemRecord[] = [];
    let primaryCapture: string | null = null;

    for (const track of required) {
      const defaultSource: SourceRef = {take: cue.take, device: cue.device, revision: cue.revision};
      const analysis = analyzeTrack(sheet, track, request, defaultSource);
      if (analysis.clock) clocks.set(track, analysis.clock);
      const ref = analysis.source;
      const entry = this.inventory.get(ref.take, ref.device, ref.revision);
      const capture = entry?.capture ?? null;
      if (primaryCapture === null) primaryCapture = capture;

      const gaps: Span[] = [...analysis.coverageGaps];
      // Beat contradictions are calibrated over the whole sheet; only the part
      // overlapping this application range is an impact for this request.
      const conflicts: Span[] = analysis.conflicts
        .map(span => overlap(request, span))
        .filter((span): span is Span => span !== undefined);

      if (!entry) {
        gaps.push({start: request.start, end: request.end});
        problems.push({
          track, kind: 'capture-missing', spans: [{start: request.start, end: request.end}],
          message: `${track} source ${ref.take}/${ref.device}/${ref.revision} is not among the loaded recordings`,
        });
      } else if (!analysis.hasClock || !analysis.clock) {
        problems.push({
          track, kind: 'insufficient-points', spans: [{start: request.start, end: request.end}],
          message: analysis.findings[0]?.message ?? `${track} has insufficient common beat points`,
        });
      } else {
        if (analysis.coverageGaps.length > 0) {
          problems.push({
            track, kind: 'coverage-gap', spans: analysis.coverageGaps.map(item => ({...item})),
            message: `${track} beat calibration does not reach the whole request`,
          });
        }
        const requestConflicts = normalizeProblemSpans(conflicts);
        if (requestConflicts.length > 0) {
          conflicts.length = 0;
          conflicts.push(...requestConflicts);
          problems.push({
            track, kind: 'contradiction', spans: requestConflicts.map(item => ({...item})),
            message: `${track} common beat points are mutually contradictory`,
          });
        }
        if (analysis.deviceWindow) {
          const sliced = takeSlice(entry, track, analysis.deviceWindow);
          if (!sliced.ok) {
            for (const gap of sliced.gaps) {
              const mapped = mapDeviceSpanToProgram(analysis.clock, gap);
              gaps.push(mapped);
              problems.push({track, kind: 'device-gap', spans: [mapped], message: `${track} recording has a dropout in the mapped range`});
            }
            for (const conflict of sliced.conflicts) {
              const mapped = mapDeviceSpanToProgram(analysis.clock, conflict);
              conflicts.push(mapped);
              problems.push({track, kind: 'device-conflict', spans: [mapped], message: `${track} recording has overlapping blocks in the mapped range`});
            }
          } else {
            const samples = resampleToProgram(sliced.slice.samples, analysis.deviceWindow.start, analysis.clock, request);
            rendered.set(track, {...sliced.slice, start: request.start, end: request.end, samples});
          }
        }
      }

      const normalizedGaps = normalizeProblemSpans(gaps);
      const normalizedConflicts = normalizeProblemSpans(conflicts);
      if (normalizedGaps.length || normalizedConflicts.length) {
        defects.push({track, gaps: normalizedGaps, conflicts: normalizedConflicts});
      }
      recordTracks.push({
        track,
        source: {...ref},
        capture,
        available: !!entry,
        knots: analysis.knots.map(knot => ({id: knot.beat ?? 'beat', program: knot.program, device: knot.device})),
        calibrated: analysis.calibrated ? {...analysis.calibrated} : null,
        coverageGaps: analysis.coverageGaps.map(item => ({...item})),
        conflicts: normalizedConflicts.map(item => ({...item})),
        findings: analysis.findings.map(finding => ({...finding, span: {...finding.span}})),
        deviceWindow: analysis.deviceWindow ? {...analysis.deviceWindow} : null,
        knotResidual: analysis.clock ? knotResidual(analysis) : 0,
      });
    }

    const use = ruleOn(this.rights, cue, request, clocks);
    const reasons: string[] = [];
    for (const defect of defects) {
      if (defect.gaps.length) reasons.push(defect.track + '-gap');
      if (defect.conflicts.length) reasons.push(defect.track + '-overlap');
    }
    if (use.missing.length) reasons.push('use-uncovered');
    if (use.held.length) reasons.push('use-held');

    const micSlice = rendered.get('mic');
    const bedSlice = rendered.get('bed');
    const micEvidence = micSlice && evidenceFor(micSlice);
    const bedEvidence = bedSlice && evidenceFor(bedSlice);
    const evidence = [micEvidence, bedEvidence].filter((item): item is Evidence => item !== undefined);
    const preview = micSlice && !defects.length
      ? makePreview(request.sound, micSlice, bedSlice)
      : undefined;
    const output = preview ? measure(preview.samples, request.start) : null;
    if (output && micEvidence && preview) {
      reasons.push(...signalIssues(micEvidence.signal, bedEvidence?.signal, output, cue.limits, preview.mixSaturations));
    }

    const alignment: AlignmentRecord = {
      kind: 'beat-clock',
      sheetHash: beatSheetHash(sheet),
      sheet,
      tolerance: sheet.tolerance,
      request: {start: request.start, end: request.end},
      tracks: recordTracks,
      problems,
    };
    const decision: Decision = {
      accepted: !reasons.length,
      request,
      show: this.program.id,
      edition: this.program.edition,
      program: this.programFingerprint,
      rights: this.rightsFingerprint,
      cue: cue.id,
      take: cue.take,
      device: cue.device,
      revision: cue.revision,
      capture: primaryCapture,
      coverage: defects,
      evidence,
      output,
      mixSaturations: preview?.mixSaturations ?? 0,
      use,
      reasons,
      alignment,
    };
    return decision.accepted && preview ? {decision, samples: preview.samples} : {decision};
  }

  readInventory(): {
    clips: {cue: string; take: string; device: string; revision: number; available: boolean}[];
    captures: ReturnType<Inventory['summary']>;
    beats: {id: string; cue: string; points: number; tracks: Track[]; tolerance: number}[];
  } {
    return {
      clips: this.program.cues.map(cue => ({
        cue: cue.id, take: cue.take, device: cue.device, revision: cue.revision,
        available: !!this.inventory.get(cue.take, cue.device, cue.revision),
      })),
      captures: this.inventory.summary(),
      beats: this.beatSheets.map(sheet => {
        const tracks = new Set<Track>();
        for (const point of sheet.points) {
          if (point.mic !== undefined) tracks.add('mic');
          if (point.bed !== undefined) tracks.add('bed');
        }
        return {id: sheet.id, cue: sheet.cue, points: sheet.points.length, tracks: [...tracks], tolerance: sheet.tolerance};
      }),
    };
  }
}

export function decisionId(decision: Decision): string {
  return sha(canonical(decision));
}

export function compareDecisions(a: Decision, b: Decision): {
  releaseChanged: boolean;
  captureChanged: boolean;
  alignmentChanged: boolean;
  outputDelta: ReturnType<typeof compareSignals> | null;
  resolved: string[];
  introduced: string[];
} {
  if (a.show !== b.show || canonical(a.request) !== canonical(b.request)) {
    throw new DeskError('input', 'reassessment must address the same request and show');
  }
  return {
    releaseChanged: a.accepted !== b.accepted,
    captureChanged: a.capture !== b.capture,
    alignmentChanged: canonical(a.alignment ?? null) !== canonical(b.alignment ?? null),
    outputDelta: a.output && b.output ? compareSignals(a.output, b.output) : null,
    resolved: a.reasons.filter(issue => !b.reasons.includes(issue)),
    introduced: b.reasons.filter(issue => !a.reasons.includes(issue)),
  };
}
