import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Desk } from '../src/stage/desk.js';
import { issue, parseReceipt, type Package } from '../src/release/receipt.js';
import { auditStore, readPackage, retain } from '../src/release/store.js';
import { command } from '../src/main.js';
import { canonical } from '../src/value.js';
import {
  TrackClock, beatSheetHash, mapDeviceSpanToProgram, readBeatSheet,
  type AlignmentRecord, type BeatSheet,
} from '../src/stage/beats.js';
import { encodeCapture, type BlockInput } from '../src/capture/pulse.js';
import type { ClipRequest, Program } from '../src/stage/program.js';
import type { Authority, Rights } from '../src/stage/rights.js';
import { reviewSlate } from '../src/stage/slate.js';
import {
  bedBeatDevices, chorus, chorusBeatSheet, chorusCaptures, chorusProgram, chorusRequest,
  chorusRights, pulsePositions, writeChorusCase,
} from '../examples/chorus.js';
import { capture, request, rights, solo, soloRequest, stage } from '../examples/sample.js';

async function scratch(t: {after(fn: () => Promise<void>): void}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'alignment-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

function acceptedPackage(desk: Desk, req: unknown): Package {
  const item = issue(desk, req);
  if (!('receipt' in item)) throw new Error('expected a delivered package');
  return item;
}

test('compatible common beats align both paths within one program frame and seal a v2 receipt', async t => {
  const sheet = chorusBeatSheet();
  const desk = new Desk(chorusProgram(), chorusRights(), chorusCaptures(), sheet);
  const req = chorusRequest();
  const result = desk.assess(req);
  assert.equal(result.decision.accepted, true, JSON.stringify(result.decision.reasons));
  assert.ok(result.samples);
  assert.equal(result.decision.alignment?.kind, 'beat-clock');
  assert.equal(result.decision.alignment?.sheetHash, beatSheetHash(sheet));
  assert.deepEqual(result.decision.reasons, []);

  // The headline criterion, measured on the separately rendered paths.
  const mic = desk.assess(chorusRequest({id: 'mic-only', sound: 'mic'})).samples!;
  const bed = desk.assess(chorusRequest({id: 'bed-only', sound: 'bed'})).samples!;
  const micBeats = pulsePositions(mic, 1200);
  const bedBeats = pulsePositions(bed, 1200);
  assert.deepEqual(micBeats, [1300, 1800, 2300, 2800, 3300, 3800, 4300]);
  assert.equal(bedBeats.length, micBeats.length);
  micBeats.forEach((frame, i) => {
    assert.ok(Math.abs(frame - bedBeats[i]!) <= 1, `beat ${i} offset ${Math.abs(frame - bedBeats[i]!)}`);
  });

  const item = acceptedPackage(desk, req);
  assert.equal(item.receipt.version, 2);
  assert.ok(item.receipt.alignment);
  assert.equal(item.receipt.alignment.tracks.length, 2);

  const root = await scratch(t);
  const retained = await retain(root, item);
  assert.equal(retained.status, 'written');
  const replayed = await readPackage(retained.directory, desk);
  assert.deepEqual(replayed, item.receipt);
  const standalone = await readPackage(retained.directory);
  assert.equal(standalone.uid, item.receipt.uid);
  assert.deepEqual((await auditStore(root)).verified, [item.receipt.uid]);

  const casePaths = await writeChorusCase(join(root, 'case'));
  const verified = await command('verify', [retained.directory, casePaths.caseFile]);
  assert.equal((verified.data as {sourceConfirmed: boolean}).sourceConfirmed, true);
  const review = await command('review', [casePaths.caseFile, casePaths.requestFile]);
  assert.equal(review.denied, false);
});

test('continuous excerpt and adjacent requests hear the identical shared boundary', () => {
  const desk = new Desk(chorusProgram(), chorusRights(), chorusCaptures(), chorusBeatSheet());
  const continuous = acceptedPackage(desk, chorusRequest({id: 'continuous', start: 1200, end: 4400}));
  const beatLeft = acceptedPackage(desk, chorusRequest({id: 'beat-left', start: 1200, end: 2800}));
  const beatRight = acceptedPackage(desk, chorusRequest({id: 'beat-right', start: 2800, end: 4400}));
  const midLeft = acceptedPackage(desk, chorusRequest({id: 'mid-left', start: 1200, end: 2000}));
  const midRight = acceptedPackage(desk, chorusRequest({id: 'mid-right', start: 2000, end: 4400}));

  const continuousPayload = continuous.wav.subarray(44);
  assert.equal(continuousPayload.length, 3200 * 2);
  const atBeat = Buffer.concat([beatLeft.wav.subarray(44), beatRight.wav.subarray(44)]);
  const offBeat = Buffer.concat([midLeft.wav.subarray(44), midRight.wav.subarray(44)]);
  assert.ok(atBeat.equals(continuousPayload), 'beat boundary must be sample-exact');
  assert.ok(offBeat.equals(continuousPayload), 'non-beat boundary must be sample-exact');
});

test('a middle dropout is mapped into program time, located and blocks delivery', () => {
  const desk = new Desk(
    chorusProgram(), chorusRights(),
    chorusCaptures({bedGap: {start: 2750, end: 2900}}),
    chorusBeatSheet(),
  );
  const result = desk.assess(chorusRequest());
  assert.equal(result.decision.accepted, false);
  assert.equal(result.samples, undefined);
  assert.ok(result.decision.reasons.includes('bed-gap'));
  const bed = result.decision.coverage.find(entry => entry.track === 'bed')!;
  assert.ok(
    bed.gaps.some(gap => gap.start < 2950 && gap.end > 2700),
    `dropout span not localized: ${JSON.stringify(bed.gaps)}`,
  );
  assert.ok(result.decision.alignment?.problems.some(p => p.kind === 'device-gap' && p.track === 'bed'));
  const delivered = issue(desk, chorusRequest());
  assert.ok('denied' in delivered);
});

test('contradictory beat points localize the affected range and distant cuts stay valid', () => {
  const desk = new Desk(
    chorusProgram(), chorusRights(), chorusCaptures(),
    chorusBeatSheet({badBeat: true}),
  );
  const blocked = desk.assess(chorusRequest());
  assert.equal(blocked.decision.accepted, false);
  const bed = blocked.decision.coverage.find(entry => entry.track === 'bed')!;
  assert.ok(
    bed.conflicts.some(span => span.start <= 2800 && span.end > 2800),
    `contradiction span not localized: ${JSON.stringify(bed.conflicts)}`,
  );
  assert.ok(blocked.decision.alignment?.problems.some(p => p.kind === 'contradiction'));

  const early = desk.assess(chorusRequest({id: 'early-cut', start: 1200, end: 1700}));
  assert.equal(early.decision.accepted, true, JSON.stringify(early.decision.reasons));
  const late = desk.assess(chorusRequest({id: 'late-cut', start: 3900, end: 4400}));
  assert.equal(late.decision.accepted, true, JSON.stringify(late.decision.reasons));
});

test('device-time authorizations convert through the clock and uncovering is located', () => {
  const fullRuling: Authority = {
    id: 'bed-device-full', cue: chorus.cue, revision: 1, outlet: 'radio', sound: 'bed',
    ruling: 'allow', clock: 'bed', start: chorus.start, end: bedBeatDevices.at(-1)!,
  };
  const fullDesk = new Desk(chorusProgram(), chorusRights([fullRuling]), chorusCaptures(), chorusBeatSheet());
  const full = fullDesk.assess(chorusRequest({id: 'bed-full', sound: 'bed'}));
  assert.equal(full.decision.accepted, true, JSON.stringify(full.decision.reasons));
  assert.deepEqual(full.decision.use.allowances, ['bed-device-full']);

  // Device interval ending at the bed knot for program frame 3300 converts to [800,3300).
  const partialRuling: Authority = {
    id: 'bed-device-part', cue: chorus.cue, revision: 1, outlet: 'radio', sound: 'bed',
    ruling: 'allow', clock: 'bed', start: chorus.start, end: bedBeatDevices[5]!,
  };
  const partialDesk = new Desk(
    chorusProgram(), chorusRights([partialRuling]), chorusCaptures(), chorusBeatSheet(),
  );
  const partial = partialDesk.assess(chorusRequest({id: 'bed-part', sound: 'bed'}));
  assert.equal(partial.decision.accepted, false);
  assert.deepEqual(partial.decision.reasons, ['use-uncovered']);
  assert.deepEqual(partial.decision.use.missing, [{start: 3300, end: 4400}]);
});

test('parts outside beat calibration have no public qualification but inner cuts pass', () => {
  const sheet = chorusBeatSheet({first: 2, last: 8}); // calibrated program span [1800, 4800]
  const desk = new Desk(chorusProgram(), chorusRights(), chorusCaptures(), sheet);
  const wide = desk.assess(chorusRequest({id: 'wide-cut', start: 1000, end: 5200}));
  assert.equal(wide.decision.accepted, false);
  assert.ok(wide.decision.reasons.includes('mic-gap'));
  assert.ok(wide.decision.reasons.includes('bed-gap'));
  const bed = wide.decision.coverage.find(entry => entry.track === 'bed')!;
  assert.deepEqual(bed.gaps, [{start: 1000, end: 1800}, {start: 4800, end: 5200}]);
  assert.ok(wide.decision.alignment?.problems.some(p => p.kind === 'coverage-gap'));

  const inside = desk.assess(chorusRequest({id: 'inside-cut', start: 2000, end: 4600}));
  assert.equal(inside.decision.accepted, true, JSON.stringify(inside.decision.reasons));
});

test('rendering reads only the mapped device window, so out-of-range sound cannot enter', () => {
  const fixture = hallDriftFixture(true);
  const desk = new Desk(fixture.program, fixture.rights, [fixture.wire], fixture.sheet);
  const result = desk.assess(fixture.request);
  assert.equal(result.decision.accepted, true, JSON.stringify(result.decision.reasons));
  assert.ok(result.samples);
  let peak = 0;
  let peakIndex = 0;
  result.samples.forEach((sample, i) => {
    if (Math.abs(sample) > peak) { peak = Math.abs(sample); peakIndex = i; }
  });
  // The extra 30000-amplitude marker lives at bed device frame 3950, outside the
  // mapped window for program [1300,3700); the visible pulses stay around 7000.
  assert.ok(peak < 20000, `unauthorized marker leaked with peak ${peak}`);
  assert.ok(fixture.request.start + peakIndex < fixture.request.end);
});

test('a slate applies the clock per request and groups contradiction reasons', () => {
  const desk = new Desk(
    chorusProgram(), chorusRights(), chorusCaptures(),
    chorusBeatSheet({badBeat: true}),
  );
  const slate = reviewSlate(desk, {id: 'chorus-slate', requests: [
    chorusRequest({id: 'blocked-cut'}),
    chorusRequest({id: 'early-cut', start: 1200, end: 1700}),
    chorusRequest({id: 'late-cut', start: 3900, end: 4400}),
  ]});
  assert.equal(slate.accepted, 2);
  assert.equal(slate.blocked, 1);
  assert.deepEqual(slate.byProblem, [{reason: 'bed-overlap', requests: ['blocked-cut']}]);
});

test('align command reports the clock and supports a beats-file override', async t => {
  const root = await scratch(t);
  const cleanCase = await writeChorusCase(join(root, 'clean'));
  const ok = await command('align', [cleanCase.caseFile, cleanCase.requestFile]);
  assert.equal(ok.denied, false);
  assert.equal((ok.data as AlignmentRecord).kind, 'beat-clock');

  const badCase = await writeChorusCase(join(root, 'bad'), {sheet: chorusBeatSheet({badBeat: true})});
  const bad = await command('align', [badCase.caseFile, badCase.requestFile]);
  assert.equal(bad.denied, true);
  assert.ok((bad.data as AlignmentRecord).problems.some(p => p.kind === 'contradiction'));

  // An explicit clean beats file overrides the bad sheet embedded in the case.
  const overridden = await command('review', [badCase.caseFile, badCase.requestFile, cleanCase.beatsFile]);
  assert.equal(overridden.denied, false);

  const plainDir = join(root, 'plain');
  await mkdir(plainDir, {recursive: true});
  await writeFile(join(plainDir, 'case.json'), JSON.stringify({program: stage, rights: rights(), captures: []}));
  await writeFile(join(plainDir, 'request.json'), JSON.stringify(request()));
  await assert.rejects(
    command('align', [join(plainDir, 'case.json'), join(plainDir, 'request.json')]),
    /no common beat sheet/,
  );
});

test('other programs reuse the same desk with a single two-track capture and case files', async t => {
  const fixture = hallDriftFixture(false);
  const desk = new Desk(fixture.program, fixture.rights, [fixture.wire], fixture.sheet);
  const result = desk.assess(fixture.request);
  assert.equal(result.decision.accepted, true, JSON.stringify(result.decision.reasons));
  const item = acceptedPackage(desk, fixture.request);
  assert.equal(item.receipt.version, 2);
  assert.equal(item.receipt.alignment?.sheet.cue, 'recital');

  const root = await scratch(t);
  const dir = join(root, 'hall');
  await mkdir(dir, {recursive: true});
  await writeFile(join(dir, 'hall.pul'), fixture.wire);
  await writeFile(join(dir, 'beats.json'), JSON.stringify(fixture.sheet));
  await writeFile(join(dir, 'case.json'), JSON.stringify({
    program: fixture.program, rights: fixture.rights, captures: ['hall.pul'], beatsFile: 'beats.json',
  }));
  await writeFile(join(dir, 'request.json'), JSON.stringify(fixture.request));
  const review = await command('review', [join(dir, 'case.json'), join(dir, 'request.json')]);
  assert.equal(review.denied, false);
  const delivered = await command('deliver', [join(dir, 'case.json'), join(dir, 'request.json'), join(root, 'store')]);
  assert.equal(delivered.denied, undefined);
  const directory = (delivered.data as {directory: string}).directory;
  const verified = await command('verify', [directory, join(dir, 'case.json')]);
  assert.equal((verified.data as {sourceConfirmed: boolean}).sourceConfirmed, true);
});

test('identity-only cases still issue and replay version-1 receipts', async t => {
  const desk = new Desk(stage, rights(), [capture(), solo()]);
  const item = acceptedPackage(desk, request());
  assert.equal(item.receipt.version, 1);
  assert.equal(item.receipt.alignment, undefined);
  const root = await scratch(t);
  const retained = await retain(root, item);
  const back = await readPackage(retained.directory, desk);
  assert.deepEqual(back, item.receipt);
  const parsed = parseReceipt(Buffer.from(canonical(item.receipt)));
  assert.equal(parsed.version, 1);
  assert.equal(parsed.alignment, undefined);
});

test('beat sheet parsing and clock mapping are strict and deterministic', () => {
  const sheet = readBeatSheet(chorusBeatSheet());
  assert.equal(sheet.points.length, 11);
  assert.equal(sheet.points[0]!.program, 800);
  assert.throws(() => readBeatSheet({id: 'x', cue: 'finale', points: []}), /1 to 2048/);
  assert.throws(() => readBeatSheet({cue: 'finale', points: [{program: 1000}]}), /mic or bed/);
  assert.throws(() => readBeatSheet({cue: 'Bad-Cue', points: chorusBeatSheet().points}), /lower-case/);

  const clock = new TrackClock('bed', sheet.points
    .filter(point => point.bed !== undefined)
    .map(point => ({program: point.program, device: point.bed!})));
  assert.equal(clock.deviceAt(2800), bedBeatDevices[4]);
  assert.deepEqual(mapDeviceSpanToProgram(clock, {start: bedBeatDevices[5]!, end: bedBeatDevices.at(-1)!}),
    {start: 3300, end: 5800});
});

test('one desk routes each cue to its own clock and keeps uncalibrated cues on identity', () => {
  // Identity beat clock for the sample duet cue; the solo cue has no sheet.
  const duetClock: BeatSheet = {
    id: 'duet-identity-clock', cue: 'duet', revision: 1, tolerance: 1, sources: {},
    points: [
      {id: 'b0', program: 800, mic: 800, bed: 800},
      {id: 'b1', program: 1200, mic: 1200, bed: 1200},
      {id: 'b2', program: 1600, mic: 1600, bed: 1600},
    ],
  };
  const desk = new Desk(stage, rights(), [capture(), solo()], [duetClock]);
  const duet = desk.assess(request());
  assert.equal(duet.decision.accepted, true, JSON.stringify(duet.decision.reasons));
  assert.equal(duet.decision.alignment?.sheet.cue, 'duet');
  const duetReceipt = acceptedPackage(desk, request());
  assert.equal(duetReceipt.receipt.version, 2);

  const soloAssessment = desk.assess(soloRequest());
  assert.equal(soloAssessment.decision.accepted, true, JSON.stringify(soloAssessment.decision.reasons));
  assert.equal(soloAssessment.decision.alignment, undefined);
  const soloReceipt = acceptedPackage(desk, soloRequest());
  assert.equal(soloReceipt.receipt.version, 1);
  assert.equal(soloReceipt.receipt.request.cue, 'solo');
});

interface HallFixture {
  program: Program;
  rights: Rights;
  wire: Buffer;
  sheet: BeatSheet;
  request: ClipRequest;
}

/** A second, unrelated program with one capture carrying both drifted tracks. */
function hallDriftFixture(withUnauthorizedMarker: boolean): HallFixture {
  const program: Program = {
    id: 'hall-b', edition: 'evening-2', title: '另一节目',
    cues: [{
      id: 'recital', title: '独奏重奏', take: 'recital-take', device: 'hall-desk', revision: 1,
      start: 1000, end: 4000, bedRequired: true,
      limits: {minRms: 0, maxPeak: 32768, maxClipped: 0},
    }],
  };
  const programs = [1000, 1750, 2500, 3250, 4000];
  const rate = 1.003;
  const anchor = 1000;
  const devices = programs.map(p => Math.round(anchor + (p - anchor) * rate));
  const tone = (p: number): number => Math.round(900 * Math.sin((2 * Math.PI * 261 * p) / 8000));
  const pulse = (p: number): number => {
    let sum = 0;
    for (const beat of programs) {
      const delta = p - beat;
      if (delta >= -2 && delta < 30) sum += Math.round(7000 * Math.exp(-Math.abs(delta) / 6));
    }
    return sum;
  };
  const micAt = (frame: number): number => {
    const value = tone(frame) + pulse(frame);
    return value < -32768 ? -32768 : value > 32767 ? 32767 : value;
  };
  const bedAt = (device: number): number => {
    const programPosition = anchor + (device - anchor) / rate;
    let value = micAt(programPosition);
    if (withUnauthorizedMarker && Math.abs(device - 3950) < 20) {
      value += 30000 * Math.exp(-Math.abs(device - 3950) / 4);
    }
    return value < -32768 ? -32768 : value > 32767 ? 32767 : Math.round(value);
  };
  const micBlocks: BlockInput[] = [
    {track: 'mic', start: 1000, samples: Int16Array.from({length: 1500}, (_, i) => micAt(1000 + i)), encoding: 'pcm'},
    {track: 'mic', start: 2500, samples: Int16Array.from({length: 1500}, (_, i) => micAt(2500 + i)), encoding: 'pcm'},
  ];
  const bedEnd = devices.at(-1)!;
  const bedBlocks: BlockInput[] = [
    {track: 'bed', start: 1000, samples: Int16Array.from({length: 1500}, (_, i) => bedAt(1000 + i)), encoding: 'pcm'},
    {track: 'bed', start: 2500, samples: Int16Array.from({length: bedEnd - 2500}, (_, i) => bedAt(2500 + i)), encoding: 'pcm'},
  ];
  const wire = encodeCapture({
    show: program.id, device: 'hall-desk', take: 'recital-take', revision: 1,
    blocks: [...micBlocks, ...bedBlocks],
  });
  const rights: Rights = {
    show: program.id, edition: program.edition,
    rulings: [{
      id: 'hall-mix-radio', cue: 'recital', revision: 1, outlet: 'radio', sound: 'mix',
      ruling: 'allow', start: 1000, end: 4000,
    }],
  };
  const sheet: BeatSheet = {
    id: 'hall-beats', show: program.id, edition: program.edition, cue: 'recital', revision: 1,
    tolerance: 1, sources: {},
    points: programs.map((p, i) => ({id: `h${i + 1}`, program: p, mic: p, bed: devices[i]!})),
  };
  const request: ClipRequest = {
    id: 'hall-cut', cue: 'recital', sound: 'mix', outlet: 'radio', start: 1300, end: 3700,
  };
  return {program, rights, wire, sheet, request};
}
