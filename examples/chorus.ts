import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { encodeCapture, type BlockInput } from '../src/capture/pulse.js';
import type { ClipRequest, Program } from '../src/stage/program.js';
import type { Authority, Rights } from '../src/stage/rights.js';
import type { BeatSheet } from '../src/stage/beats.js';
import { Desk } from '../src/stage/desk.js';
import { issue } from '../src/release/receipt.js';
import { retain, readPackage } from '../src/release/store.js';
import { command } from '../src/main.js';
import type { Span } from '../src/value.js';

/**
 * Synthetic recreation of the chorus live scenario from the task brief:
 *  - the console microphone and the backup-player accompaniment both carry the
 *    same musical beats;
 *  - the two device clocks start together but drift apart (the ending echo);
 *  - the beat sheet records reviewable common beat coordinates on the program
 *    clock and on each original device clock.
 *
 * Everything here is generated locally with deterministic arithmetic; no
 * external audio or network access is involved.
 */

export const chorus = {
  show: 'chorus-live',
  edition: 'dec-2026',
  cue: 'finale',
  title: '合成合唱终场',
  start: 800,
  end: 5800,
  beatStep: 500,
  drift: 1.002,
  anchor: 800,
} as const;

export const beatPrograms: readonly number[] = (() => {
  const values: number[] = [];
  for (let p = chorus.start; p <= chorus.end; p += chorus.beatStep) values.push(p);
  return values;
})();

/** Bed device frame corresponding to a program frame under the drift law. */
export function bedDeviceAt(program: number): number {
  return chorus.anchor + (program - chorus.anchor) * chorus.drift;
}

/** Program frame corresponding to a bed device frame. */
export function programAtBedDevice(device: number): number {
  return chorus.anchor + (device - chorus.anchor) / chorus.drift;
}

export const bedBeatDevices: readonly number[] = beatPrograms.map(p => Math.round(bedDeviceAt(p)));

function clamp16(value: number): number {
  return value < -32768 ? -32768 : value > 32767 ? 32767 : Math.round(value);
}

/** Shared program-domain musical content: a soft tone plus sharp beat pulses. */
export function programSample(program: number): number {
  const tone = Math.round(1300 * Math.sin((2 * Math.PI * 392 * program) / 8000));
  let pulse = 0;
  for (const beat of beatPrograms) {
    const delta = program - beat;
    if (delta >= -2 && delta < 40) pulse += Math.round(9000 * Math.exp(-Math.abs(delta) / 7));
  }
  return clamp16(tone + pulse);
}

/** The drifted player recording evaluates the same content on its own clock. */
export function bedSample(device: number): number {
  return programSample(programAtBedDevice(device));
}

function trackBlocks(track: 'mic' | 'bed', ranges: readonly Span[]): BlockInput[] {
  const blocks: BlockInput[] = [];
  for (const range of ranges) {
    let start = range.start;
    while (start < range.end) {
      const size = Math.min(2000, range.end - start);
      const samples = new Int16Array(size);
      for (let i = 0; i < size; i++) {
        const frame = start + i;
        samples[i] = track === 'mic' ? programSample(frame) : bedSample(frame);
      }
      blocks.push({track, start, samples, encoding: 'pcm'});
      start += size;
    }
  }
  return blocks;
}

export function chorusProgram(): Program {
  return {
    id: chorus.show,
    edition: chorus.edition,
    title: chorus.title,
    cues: [{
      id: chorus.cue,
      title: '终场合唱',
      take: 'chorus-take',
      device: 'console-desk',
      revision: 1,
      start: chorus.start,
      end: chorus.end,
      bedRequired: true,
      limits: {minRms: 100, maxPeak: 32768, maxClipped: 0},
    }],
  };
}

export function chorusRights(rulings?: readonly Authority[]): Rights {
  const allow = (
    id: string, outlet: Authority['outlet'], sound: Authority['sound'],
    patch: Partial<Authority> = {},
  ): Authority => ({
    id, cue: chorus.cue, revision: 1, outlet, sound, ruling: 'allow',
    start: chorus.start, end: chorus.end, ...patch,
  });
  const base: Authority[] = [
    allow('chorus-mix-radio', 'radio', 'mix'),
    allow('chorus-mic-radio', 'radio', 'mic'),
    allow('chorus-bed-radio', 'radio', 'bed'),
    allow('chorus-mix-archive', 'archive', 'mix'),
  ];
  return {show: chorus.show, edition: chorus.edition, rulings: [...(rulings ?? base)]};
}

export interface BeatSheetOptions {
  /** Move one bed marker far from its neighbours to create a contradiction. */
  badBeat?: boolean;
  /** Only keep beats from index first..last (calibration coverage window). */
  first?: number;
  last?: number;
  /** Override the tolerance in program frames. */
  tolerance?: number;
}

export function chorusBeatSheet(options: BeatSheetOptions = {}): BeatSheet {
  const first = options.first ?? 0;
  const last = options.last ?? beatPrograms.length - 1;
  const points = beatPrograms.slice(first, last + 1).map((program, offset) => {
    const index = first + offset;
    let bed = bedBeatDevices[index]!;
    if (options.badBeat && program === 2800) bed += 120;
    return {id: `beat-${index + 1}`, program, mic: program, bed};
  });
  return {
    id: 'chorus-clock-01',
    show: chorus.show,
    edition: chorus.edition,
    cue: chorus.cue,
    revision: 1,
    tolerance: options.tolerance ?? 1,
    sources: {
      mic: {take: 'chorus-take', device: 'console-desk', revision: 1},
      bed: {take: 'chorus-take', device: 'player-backup', revision: 1},
    },
    points,
  };
}

export function chorusRequest(patch: Partial<ClipRequest> = {}): ClipRequest {
  return {
    id: 'chorus-cut', cue: chorus.cue, sound: 'mix', outlet: 'radio',
    start: 1200, end: 4400, ...patch,
  };
}

export interface ChorusCaptureOptions {
  /** Omit a bed device interval (a dropout / 断音). */
  bedGap?: Span;
}

/** Two PUL1 recordings: console microphone file and backup-player bed file. */
export function chorusCaptures(options: ChorusCaptureOptions = {}): Buffer[] {
  const mic = encodeCapture({
    show: chorus.show, device: 'console-desk', take: 'chorus-take', revision: 1,
    blocks: trackBlocks('mic', [{start: chorus.start, end: chorus.end}]),
  });
  const bedEnd = chorus.end + 10;
  const bedRanges: Span[] = options.bedGap
    ? [{start: chorus.start, end: options.bedGap.start}, {start: options.bedGap.end, end: bedEnd}]
    : [{start: chorus.start, end: bedEnd}];
  const bed = encodeCapture({
    show: chorus.show, device: 'player-backup', take: 'chorus-take', revision: 1,
    blocks: trackBlocks('bed', bedRanges),
  });
  return [mic, bed];
}

export interface ChorusCasePaths {
  dir: string;
  caseFile: string;
  requestFile: string;
  beatsFile: string;
  store: string;
}

/** Write a complete case directory (captures, beat sheet, case and request). */
export async function writeChorusCase(dir: string, options: {
  sheet?: BeatSheet;
  rights?: Rights;
  request?: ClipRequest;
  captures?: Buffer[];
} = {}): Promise<ChorusCasePaths> {
  await mkdir(dir, {recursive: true, mode: 0o700});
  const captures = options.captures ?? chorusCaptures();
  await writeFile(join(dir, 'console-mic.pul'), captures[0]!);
  await writeFile(join(dir, 'player-bed.pul'), captures[1]!);
  const beatsFile = join(dir, 'beats.json');
  await writeFile(beatsFile, JSON.stringify(options.sheet ?? chorusBeatSheet(), null, 2));
  const requestFile = join(dir, 'request.json');
  await writeFile(requestFile, JSON.stringify(options.request ?? chorusRequest(), null, 2));
  const caseFile = join(dir, 'case.json');
  await writeFile(caseFile, JSON.stringify({
    program: chorusProgram(),
    rights: options.rights ?? chorusRights(),
    captures: ['console-mic.pul', 'player-bed.pul'],
    beatsFile: 'beats.json',
  }, null, 2));
  return {dir, caseFile, requestFile, beatsFile, store: join(dir, 'store')};
}

/** Detect short loud pulse clusters and return their absolute program frames. */
export function pulsePositions(samples: Int16Array, start: number, threshold = 5000): number[] {
  const positions: number[] = [];
  let open = false;
  let peakAt = -1;
  let peak = 0;
  const close = (): void => {
    if (open) positions.push(peakAt);
    open = false;
    peak = 0;
  };
  for (let i = 0; i < samples.length; i++) {
    const magnitude = Math.abs(samples[i]!);
    if (magnitude > threshold) {
      if (!open) { open = true; peak = 0; }
      if (magnitude > peak) { peak = magnitude; peakAt = start + i; }
    } else if (open) {
      close();
    }
  }
  close();
  return positions;
}

async function runChorusDemo(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'chorus-desk-'));
  try {
    const paths = await writeChorusCase(root);
    const desk = new Desk(chorusProgram(), chorusRights(), chorusCaptures(), chorusBeatSheet());

    const review = desk.assess(chorusRequest());
    if (!review.decision.accepted || !review.samples) {
      throw new Error(`clean chorus cut must be accepted: ${JSON.stringify(review.decision.reasons)}`);
    }
    const report = desk.alignmentReport(chorusRequest())!;
    console.log(JSON.stringify({
      scenario: 'chorus beat alignment',
      accepted: review.decision.accepted,
      reasons: review.decision.reasons,
      alignmentProblems: report.problems.length,
      tracks: report.tracks.map(t => ({
        track: t.track, source: t.source.device, points: t.knots.length,
        calibrated: t.calibrated, deviceWindow: t.deviceWindow,
        conflicts: t.conflicts, knotResidual: t.knotResidual,
      })),
      output: review.decision.output,
    }, null, 2));

    // Headline criterion: beat pulses in separately rendered paths line up within one program frame.
    const micOnly = desk.assess(chorusRequest({id: 'mic-only', sound: 'mic'})).samples!;
    const bedOnly = desk.assess(chorusRequest({id: 'bed-only', sound: 'bed'})).samples!;
    const micBeats = pulsePositions(micOnly, 1200);
    const bedBeats = pulsePositions(bedOnly, 1200);
    const offsets = micBeats.map((m, i) => Math.abs(m - (bedBeats[i] ?? m)));
    console.log(JSON.stringify({micBeats, bedBeats, maxBeatOffsetFrames: Math.max(...offsets)}, null, 2));
    if (Math.max(...offsets) > 1) throw new Error('aligned beats differ by more than one program frame');

    // Adjacent split boundary consistency.
    const continuous = issue(desk, chorusRequest({id: 'continuous'}));
    const left = issue(desk, chorusRequest({id: 'left', start: 1200, end: 2800}));
    const right = issue(desk, chorusRequest({id: 'right', start: 2800, end: 4400}));
    if (!('wav' in continuous) || !('wav' in left) || !('wav' in right)) throw new Error('split delivery failed');
    const joined = Buffer.concat([left.wav.subarray(44), right.wav.subarray(44)]);
    if (!joined.equals(continuous.wav.subarray(44))) {
      throw new Error('adjacent split boundary does not match the continuous excerpt');
    }
    console.log(JSON.stringify({boundary: {at: 2800, continuousFrames: continuous.wav.length - 44, splitFrames: [left.wav.length - 44, right.wav.length - 44], sampleExact: true}}, null, 2));

    // End-to-end CLI delivery and source re-verification.
    const delivered = await command('deliver', [paths.caseFile, paths.requestFile, paths.store]);
    if (delivered.denied) throw new Error('CLI delivery denied');
    const directory = (delivered.data as {directory: string}).directory;
    const verified = await command('verify', [directory, paths.caseFile]);
    if (!(verified.data as {sourceConfirmed: boolean}).sourceConfirmed) throw new Error('CLI source verification failed');
    const replayed = issue(desk, chorusRequest());
    if (!('receipt' in replayed)) throw new Error('replay delivery failed');
    const retainedAgain = await retain(paths.store, replayed);
    const onDisk = await readPackage(directory, desk);
    if (onDisk.uid !== replayed.receipt.uid || onDisk.version !== 2) {
      throw new Error('verified receipt is not the version-2 aligned delivery');
    }
    console.log(JSON.stringify({
      cli: {
        delivered: delivered.data,
        verified: verified.data,
        replayUid: replayed.receipt.uid,
        retainAgain: retainedAgain.status,
        receiptVersion: onDisk.version,
      },
    }, null, 2));
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runChorusDemo().catch(error => {
    console.error(JSON.stringify({kind: 'chorus-demo', error: error instanceof Error ? error.message : String(error)}));
    process.exitCode = 1;
  });
}
