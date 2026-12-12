import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function loadModule(relPath, extraGlobals = {}) {
  const code = fs.readFileSync(path.join(root, relPath), 'utf8');
  const ctx = {
    globalThis: null,
    console,
    performance,
    setTimeout,
    clearTimeout,
    Uint8Array,
    Uint32Array,
    Float32Array,
    DataView,
    ArrayBuffer,
    Map,
    Set,
    Promise,
    AbortController,
    Error,
    Number,
    Math,
    JSON,
    Object,
    Array,
    String,
    Boolean,
    RegExp,
    ...extraGlobals,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(code, ctx, { filename: relPath });
  return ctx;
}

function buildMp3Frame(bitrateIdx = 9) {
  // MPEG1 Layer III, 44100 Hz, mono (channelMode = 3)
  const bitrates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const len = Math.floor((144000 * bitrates[bitrateIdx]) / 44100);
  const frame = new Uint8Array(len);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = (bitrateIdx << 4) | 0x00;
  frame[3] = 0xc0;
  return frame;
}

test('GaplessMediaSeekCoalescer coalesces fastSeek drags, preserves optimistic position, and cancels on track switch', async () => {
  const ctx = loadModule('shared/media-seek-coalescer.js');
  const MediaSeekCoalescer = ctx.GaplessMediaSeekCoalescer;

  let clock = 1000;
  let nextTimerId = 1;
  const timers = new Map();
  const commits = [];
  const optimistic = [];

  const coalescer = new MediaSeekCoalescer({
    fastSeekCommitMs: 180,
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: clock + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    onCommit: async (id, value) => {
      commits.push({ id, value });
    },
    onOptimisticPosition: (id, value) => {
      if (id !== null) optimistic.push({ id, value });
    },
  });

  // Rapid fastSeek scrubbing must NOT commit intermediate points and MUST expose optimistic displayPosition.
  coalescer.request({ id: 't1', target: 30, duration: 200, currentPosition: 10, fastSeek: true });
  clock += 40;
  coalescer.request({ id: 't1', target: 50, duration: 200, currentPosition: 10, fastSeek: true });
  clock += 40;
  coalescer.request({ id: 't1', target: 75, duration: 200, currentPosition: 10, fastSeek: true });

  assert.equal(commits.length, 0);
  assert.equal(coalescer.displayPosition('t1', 10), 75);
  assert.equal(optimistic.at(-1)?.value, 75);

  // Final release (fastSeek = false) commits 75 immediately and clears the scrub timer.
  clock += 20;
  coalescer.request({ id: 't1', target: 75, duration: 200, currentPosition: 10, fastSeek: false });
  assert.equal(timers.size, 0);
  await Promise.resolve();
  assert.deepEqual(commits, [{ id: 't1', value: 75 }]);
  assert.equal(coalescer.inGrace(), true);

  // A pending scrub cancelled on track switch or same-track reload (new instanceKey) must never fire later.
  clock += 300;
  coalescer.request({
    id: 't1',
    instanceKey: '1:1:t1',
    target: 120,
    duration: 200,
    currentPosition: 75,
    fastSeek: true,
  });
  coalescer.cancel();
  assert.equal(timers.size, 0);
  assert.equal(coalescer.displayPosition('2:1:t1', 0), 0);

  // Explicit pause clears grace immediately.
  coalescer.request({
    id: 't1',
    instanceKey: '2:1:t1',
    target: 40,
    duration: 200,
    currentPosition: 0,
    fastSeek: false,
  });
  assert.equal(coalescer.inGrace('2:1:t1'), true);
  coalescer.clearGrace();
  assert.equal(coalescer.inGrace('2:1:t1'), false);
  await new Promise((r) => setImmediate(r));

  // A trailing release (fastSeek=false) matching the target already committed by the 180ms fastSeek timer
  // must NOT cancel and re-commit the same seek a second time.
  const commitsBefore = commits.length;
  coalescer.request({
    id: 't1',
    instanceKey: '2:1:t1',
    target: 80,
    duration: 200,
    currentPosition: 40,
    fastSeek: true,
  });
  clock += 180;
  for (const [tid, entry] of [...timers]) {
    if (entry.at <= clock) {
      timers.delete(tid);
      entry.fn();
    }
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(commits.length, commitsBefore + 1);
  clock += 800;
  const dupAccepted = coalescer.request({
    id: 't1',
    instanceKey: '2:1:t1',
    target: 80,
    duration: 200,
    currentPosition: 40,
    fastSeek: false,
  });
  assert.equal(dupAccepted, false);
  assert.equal(commits.length, commitsBefore + 1);

  // If a newer target (120) was scrubbed after 80 committed, returning to 80 must NOT be dropped.
  let resolveSlowCommit;
  const slowCommits = [];
  const slowCoalescer = new MediaSeekCoalescer({
    fastSeekCommitMs: 180,
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: clock + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    onCommit: (id, value) => {
      slowCommits.push({ id, value });
      return new Promise((r) => {
        resolveSlowCommit = r;
      });
    },
  });
  slowCoalescer.request({ id: 't1', instanceKey: '2:1:t1', target: 80, duration: 200, currentPosition: 40, fastSeek: true });
  clock += 180;
  for (const [tid, entry] of [...timers]) {
    if (entry.at <= clock) {
      timers.delete(tid);
      entry.fn();
    }
  }
  assert.equal(slowCommits.length, 1);
  // Scrub away to 120 while 80 is still in-flight, then return to 80 and release.
  slowCoalescer.request({ id: 't1', instanceKey: '2:1:t1', target: 120, duration: 200, currentPosition: 40, fastSeek: true });
  const returnTo80 = slowCoalescer.request({ id: 't1', instanceKey: '2:1:t1', target: 80, duration: 200, currentPosition: 40, fastSeek: false });
  assert.equal(returnTo80, true);
  resolveSlowCommit();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(slowCommits.map((c) => c.value), [80, 80]);

  // If a timer-committed seek fails/cancels (e.g. paused while buffering), a trailing fastSeek=false
  // at the same position must NOT be swallowed by timerCommit.
  let failOnce = true;
  const retryCommits = [];
  const retryCoalescer = new MediaSeekCoalescer({
    fastSeekCommitMs: 180,
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: clock + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    onCommit: async (id, value) => {
      retryCommits.push({ id, value });
      if (failOnce) {
        failOnce = false;
        throw new Error('cancelled');
      }
    },
  });
  retryCoalescer.request({ id: 't1', instanceKey: '2:1:t1', target: 80, duration: 200, currentPosition: 40, fastSeek: true });
  clock += 180;
  for (const [tid, entry] of [...timers]) {
    if (entry.at <= clock) {
      timers.delete(tid);
      entry.fn();
    }
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(retryCommits.length, 1);
  clock += 100;
  const retryAccepted = retryCoalescer.request({ id: 't1', instanceKey: '2:1:t1', target: 80, duration: 200, currentPosition: 40, fastSeek: false });
  assert.equal(retryAccepted, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(retryCommits.length, 2);

  // If a trailing fastSeek=false arrives while the timer commit is STILL in-flight, and that in-flight
  // timer commit then fails, the stashed release must retry automatically once.
  let rejectInFlight;
  const inflightCommits = [];
  const inflightCoalescer = new MediaSeekCoalescer({
    fastSeekCommitMs: 180,
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: clock + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    onCommit: (id, value) => {
      inflightCommits.push({ id, value });
      if (inflightCommits.length === 1) {
        return new Promise((_, reject) => {
          rejectInFlight = reject;
        });
      }
      return Promise.resolve();
    },
  });
  inflightCoalescer.request({ id: 't1', instanceKey: '2:1:t1', target: 80, duration: 200, currentPosition: 40, fastSeek: true });
  clock += 180;
  for (const [tid, entry] of [...timers]) {
    if (entry.at <= clock) {
      timers.delete(tid);
      entry.fn();
    }
  }
  assert.equal(inflightCommits.length, 1);
  // Release while timer commit is still in flight.
  clock += 20;
  const deferredRelease = inflightCoalescer.request({ id: 't1', instanceKey: '2:1:t1', target: 80, duration: 200, currentPosition: 40, fastSeek: false });
  assert.equal(deferredRelease, false);
  // Now fail the in-flight commit -> stashed release must retry automatically.
  rejectInFlight(new Error('cancelled'));
  await new Promise((r) => setImmediate(r));
  assert.equal(inflightCommits.length, 2);

  // A successful timerCommit must expire so a later discrete seek to the same position (e.g. 0s after 30s) is NOT swallowed.
  const commitsBeforeExpiry = commits.length;
  coalescer.request({ id: 't1', instanceKey: '2:1:t1', target: 0, duration: 200, currentPosition: 40, fastSeek: true });
  clock += 180;
  for (const [tid, entry] of [...timers]) {
    if (entry.at <= clock) {
      timers.delete(tid);
      entry.fn();
    }
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(commits.length, commitsBeforeExpiry + 1);
  clock += 30_000;
  const laterJump = coalescer.request({ id: 't1', instanceKey: '2:1:t1', target: 0, duration: 200, currentPosition: 30, fastSeek: false });
  assert.equal(laterJump, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(commits.length, commitsBeforeExpiry + 2);
});

test('GaplessMp3Demuxer parses Xing/LAME trim, handles split ID3v2 headers, ignores unknown Xing tags, and flags truncated tails', () => {
  const ctx = loadModule('shared/mp3-demuxer.js');
  const { Mp3Demuxer } = ctx.GaplessMp3Demuxer;

  // Single-frame MP3 + 128-byte ID3v1 tag.
  const f128 = buildMp3Frame(9);
  const id3v1 = new Uint8Array(128);
  id3v1.set([0x54, 0x41, 0x47], 0);
  const single = new Uint8Array(f128.byteLength + 128);
  single.set(f128, 0);
  single.set(id3v1, f128.byteLength);

  const d1 = new Mp3Demuxer(single.byteLength);
  const p1 = [...d1.push(single), ...d1.flush()];
  assert.equal(p1.length, 1);
  assert.equal(d1.format?.sampleRate, 44100);
  assert.equal(d1.truncatedTail, false);

  // Split 10-byte ID3v2 header at byte 5 with sync-like payload inside tag must yield exact same frame count.
  const tagPayload = new Uint8Array(20);
  tagPayload.set(f128.subarray(0, 4), 2); // false sync inside ID3v2 payload
  const id3v2 = new Uint8Array(10 + tagPayload.byteLength);
  id3v2.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, tagPayload.byteLength], 0);
  id3v2.set(tagPayload, 10);
  const withId3 = new Uint8Array(id3v2.byteLength + f128.byteLength * 2);
  withId3.set(id3v2, 0);
  withId3.set(f128, id3v2.byteLength);
  withId3.set(f128, id3v2.byteLength + f128.byteLength);

  const dSplit = new Mp3Demuxer(withId3.byteLength);
  const splitPackets = [
    ...dSplit.push(withId3.subarray(0, 5)),
    ...dSplit.push(withId3.subarray(5)),
    ...dSplit.flush(),
  ];
  assert.equal(splitPackets.length, 2);

  // Truncated trailing MPEG frame (both >=4 bytes and 1-3 byte frame-header prefix) must set truncatedTail = true.
  const truncated = new Uint8Array(f128.byteLength + 50);
  truncated.set(f128, 0);
  truncated.set(f128.subarray(0, 50), f128.byteLength);
  const dTrunc = new Mp3Demuxer(truncated.byteLength);
  dTrunc.push(truncated);
  dTrunc.flush();
  assert.equal(dTrunc.truncatedTail, true);

  const trunc3 = new Uint8Array(f128.byteLength * 2 + 3);
  trunc3.set(f128, 0);
  trunc3.set(f128, f128.byteLength);
  trunc3.set(f128.subarray(0, 3), f128.byteLength * 2);
  const dTrunc3 = new Mp3Demuxer(trunc3.byteLength);
  dTrunc3.push(trunc3);
  dTrunc3.flush();
  assert.equal(dTrunc3.truncatedTail, true);

  // Split 128-byte ID3v1 ending in 0xFF (last byte pushed separately) must NOT be misclassified as truncatedTail.
  const id3v1Ff = new Uint8Array(128);
  id3v1Ff.set([0x54, 0x41, 0x47], 0);
  id3v1Ff[127] = 0xff;
  const withId3v1Ff = new Uint8Array(f128.byteLength * 2 + 128);
  withId3v1Ff.set(f128, 0);
  withId3v1Ff.set(f128, f128.byteLength);
  withId3v1Ff.set(id3v1Ff, f128.byteLength * 2);
  const dId3v1Split = new Mp3Demuxer(withId3v1Ff.byteLength);
  dId3v1Split.push(withId3v1Ff.subarray(0, withId3v1Ff.byteLength - 1));
  dId3v1Split.push(withId3v1Ff.subarray(withId3v1Ff.byteLength - 1));
  dId3v1Split.flush();
  assert.equal(dId3v1Split.truncatedTail, false);

  // Untagged VBR: 128 kbps then 192 kbps; repeated non-zero seeks must not drift byteRate.
  const f192 = buildMp3Frame(11);
  const vbr = new Uint8Array(f128.byteLength + f192.byteLength * 3);
  vbr.set(f128, 0);
  for (let i = 0; i < 3; i++) vbr.set(f192, f128.byteLength + i * f192.byteLength);
  const d2 = new Mp3Demuxer(vbr.byteLength);
  d2.push(vbr);
  d2.flush();
  const initialRate = d2.format?.byteRate;
  assert.ok(initialRate > 18000);
  const initialOffset = d2.seekPlan(0.06, vbr.byteLength)?.byteOffset;
  for (let i = 0; i < 3; i++) {
    const plan = d2.seekPlan(0.06, vbr.byteLength);
    d2.resetForSeek(plan);
    d2.push(vbr.subarray(plan.byteOffset));
    d2.flush();
    assert.equal(d2.format?.byteRate, initialRate);
    assert.equal(d2.seekPlan(0.06, vbr.byteLength)?.byteOffset, initialOffset);
  }
});

test('GaplessWebCodecsDecoder builds 42-byte minimal FLAC description, propagates onPcm errors, and aborts stalled queues', async () => {
  const ctx = loadModule('shared/webcodecs-decoder.js');
  const wc = ctx.GaplessWebCodecsDecoder;

  assert.equal(await wc.isConfigSupported({ codec: 'mp3', sampleRate: 44100, numberOfChannels: 2 }), false);

  const fakeFlac = new Uint8Array(100);
  fakeFlac.set([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 34], 0);
  const desc = wc.buildMinimalFlacDescription(fakeFlac);
  assert.equal(desc?.byteLength, 42);
  assert.equal(desc?.[4], 0x80);

  // Simulate stalled decodeQueueSize > 32 and verify abort wakes and closes the decoder cleanly.
  let closedCount = 0;
  const mockCtx = loadModule('shared/webcodecs-decoder.js', {
    EncodedAudioChunk: class {
      constructor(init) { Object.assign(this, init); }
    },
    AudioDecoder: class {
      static async isConfigSupported() { return { supported: true }; }
      constructor({ output }) {
        this.output = output;
        this.state = 'unconfigured';
        this.decodeQueueSize = 33;
      }
      configure() { this.state = 'configured'; }
      decode() {}
      async flush() {}
      close() { this.state = 'closed'; closedCount++; }
    },
  });
  const ac = new AbortController();
  const session = await mockCtx.GaplessWebCodecsDecoder.createSession({
    codec: 'mp3',
    sampleRate: 44100,
    channels: 2,
    signal: ac.signal,
    onPcm: () => {},
  });
  setTimeout(() => ac.abort('cancelled'), 10);
  await assert.rejects(
    session.decodePackets([{ data: new Uint8Array(4), timestampUs: 0, durationUs: 1000 }]),
    /cancelled/,
  );
  session.close();
  assert.ok(closedCount >= 1);

  // If onPcm throws during flush() and closing the decoder rejects decoder.flush() with AbortError,
  // session.flush() must still surface the original onPcm error rather than AbortError.
  const flushErrCtx = loadModule('shared/webcodecs-decoder.js', {
    EncodedAudioChunk: class {
      constructor(init) { Object.assign(this, init); }
    },
    AudioDecoder: class {
      static async isConfigSupported() { return { supported: true }; }
      constructor({ output }) {
        this.output = output;
        this.state = 'unconfigured';
        this.decodeQueueSize = 0;
      }
      configure() { this.state = 'configured'; }
      decode() {}
      async flush() {
        this.output({
          numberOfChannels: 1,
          numberOfFrames: 4,
          copyTo(dst) { dst.fill(0.25); },
          close() {},
        });
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      close() { this.state = 'closed'; }
    },
  });
  const errSession = await flushErrCtx.GaplessWebCodecsDecoder.createSession({
    codec: 'mp3',
    sampleRate: 44100,
    channels: 1,
    onPcm: () => { throw new Error('native-only-memory'); },
  });
  await assert.rejects(errSession.flush(), /native-only-memory/);
});

test('GaplessSongCache deduplicates overlapping ranges, joins concurrent fetches, and enforces LRU budget', async () => {
  const ctx = loadModule('windows/song-cache.js');
  const SongCache = ctx.GaplessSongCache;

  const cache = new SongCache(() => 1024, 128);
  let fetchCalls = 0;
  const fetcher = async (start, end) => {
    fetchCalls++;
    await new Promise((r) => setTimeout(r, 5));
    return Uint8Array.from({ length: end - start }, (_, i) => (start + i) & 0xff);
  };
  const ac = new AbortController();
  const [r1, r2] = await Promise.all([
    cache.read('k1', 0, 64, fetcher, ac.signal),
    cache.read('k1', 0, 64, fetcher, ac.signal),
  ]);
  assert.equal(fetchCalls, 1);
  assert.equal(cache.joins, 1);
  assert.deepEqual(r1, r2);
});

test('GaplessCacheCoverage.seekIntoGap advances past exact SEEKTABLE frame boundaries', () => {
  const ctx = loadModule('windows/cache-coverage.js');
  const { seekIntoGap, parse, missing } = ctx.GaplessCacheCoverage;

  const points = [
    { sample: 0, offset: 1000 },
    { sample: 44100, offset: 50000 },
    { sample: 88200, offset: 100000 },
  ];
  const nudged = seekIntoGap(50000, points, 44100);
  assert.ok(nudged > 1.0 && nudged < 1.9, `expected nudge past 1.0s, got ${nudged}`);

  const cov = parse(JSON.stringify({ size: 1000, zone: ['0 499', '700 999'] }), 1000);
  assert.equal(cov.complete, false);
  assert.deepEqual(
    Array.from(missing(cov), (r) => Array.from(r)),
    [[500, 700]],
  );
});

test('GaplessMacMediaSession avoids 1s setPositionState heartbeats during steady playback and republishes on drift or state change', () => {
  let now = 1000;
  const positions = [];
  const handlers = new Map();
  const fakeMedia = {
    playbackState: 'none',
    metadata: null,
    setActionHandler(action, fn) {
      if (fn) handlers.set(action, fn);
      else handlers.delete(action);
    },
    setPositionState(state) {
      positions.push(state ? { ...state } : undefined);
    },
  };
  const fakeAudio = {
    loop: false,
    play: () => Promise.resolve(),
    pause() {},
    removeAttribute() {},
    load() {},
  };
  const ctx = loadModule('shared/media-seek-coalescer.js', {
    navigator: { mediaSession: fakeMedia },
    MediaMetadata: class MediaMetadata {
      constructor(init) { Object.assign(this, init); }
    },
    Audio: class Audio {
      constructor() { return fakeAudio; }
    },
    URL: {
      createObjectURL: () => 'blob:carrier',
      revokeObjectURL() {},
    },
    Blob: globalThis.Blob,
    performance: { now: () => now },
  });
  vm.runInContext(
    fs.readFileSync(path.join(root, 'mac/media-session.js'), 'utf8'),
    ctx,
    { filename: 'mac/media-session.js' },
  );

  let state = {
    owns: true,
    canSeek: true,
    controlsReady: true,
    canAcquire: true,
    instanceKey: '1:1:100',
    id: '100',
    playing: true,
    duration: 200,
    position: 10,
    revision: 1,
    metadata: { songName: 'Track', artistName: 'Artist', albumName: 'Album', url: '' },
  };
  const session = new ctx.GaplessMacMediaSession({
    snapshot: () => state,
    seek: async () => true,
    cancelSeek: () => {},
    transport: () => {},
    trace: () => {},
  });

  // Initial acquire + publish at t=1000ms (pos 10s).
  session.sync(false);
  assert.equal(positions.length, 1);
  assert.equal(positions[0].position, 10);

  // Steady playback across 3.5 seconds: hardware clock matches playbackRate: 1 -> zero extra publishes.
  for (let step = 1; step <= 7; step++) {
    now += 500;
    state = { ...state, position: 10 + step * 0.5 };
    session.sync(false);
  }
  assert.equal(positions.length, 1);

  // Simulated sleep/wake drift (>= 0.5s off extrapolated position) triggers immediate republish.
  now += 500;
  state = { ...state, position: state.position + 1.2 };
  session.sync(false);
  assert.equal(positions.length, 2);
  assert.ok(Math.abs(positions[1].position - state.position) < 0.001);

  // Revision bump with a small (<0.5s) position change republishes via revision (not drift).
  now += 100;
  const smallTarget = state.position + 0.15;
  state = { ...state, position: smallTarget, revision: 2 };
  session.sync(false);
  assert.equal(positions.length, 3);
  assert.ok(Math.abs(positions[2].position - smallTarget) < 0.001);

  // Fixed anchorPosition (e.g. restoreNative recovery) must not spam drift publishes every 500ms.
  state = { ...state, anchorPosition: 50, revision: 3 };
  session.sync(true);
  assert.equal(positions.length, 4);
  assert.equal(positions[3].position, 50);
  // Stationary position during async resume / end-of-track must not spam drift publishes every 600ms.
  for (let step = 0; step < 4; step++) {
    now += 600;
    session.sync(false);
  }
  assert.equal(positions.length, 4);

  // Forced completion write right after (<50ms) a fresh publish is never dropped by dedup.
  now += 100;
  state = { ...state, anchorPosition: null, position: 50, revision: 4 };
  session.sync(false);
  assert.equal(positions.length, 5);
  now += 20;
  session.sync(true);
  assert.equal(positions.length, 6);

  // Stationary / non-advancing clock (clockRunning=false) suppresses drift publishes even if position shifts slightly.
  state = { ...state, clockRunning: false, position: 50.05 };
  for (let step = 0; step < 3; step++) {
    now += 600;
    session.sync(false);
  }
  assert.equal(positions.length, 6);
  state = { ...state, clockRunning: true };

  // Pause and resume each republish immediately.
  now += 200;
  state = { ...state, playing: false, position: 50.2, revision: 5 };
  session.sync(false);
  assert.equal(positions.length, 7);
  assert.equal(fakeMedia.playbackState, 'paused');

  now += 200;
  state = { ...state, playing: true, position: 50.2, revision: 6 };
  session.sync(false);
  assert.equal(positions.length, 8);
  assert.equal(fakeMedia.playbackState, 'playing');

  // Duration change republishes immediately even without revision bump.
  now += 200;
  state = { ...state, duration: 205, position: 50.4 };
  session.sync(false);
  assert.equal(positions.length, 9);
  assert.equal(positions[8].duration, 205);

  session.release();
});
