/* MIT. Coordinate native playback with the shared resources and clock. */
plugin.onLoad(async () => {
  'use strict';
  const bridge = window.gaplessWindowsBridge;
  // Host settings are persisted independently of Chromium's deferred localStorage flush.
  const enabledKey = 'gapless-player-windows.enabled.v1';
  let modeEnabled = false, savingConfig = false, configQueue = Promise.resolve();
  try {
    let timeout;
    const saved = await Promise.race([
      betterncm.app.readConfig(enabledKey, 'unset'),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('config-timeout')), 2000); }),
    ]).finally(() => clearTimeout(timeout));
    modeEnabled = saved === 'true' || (saved === 'unset' && plugin.getConfig('enabled', true) === true);
    plugin.setConfig('enabled', modeEnabled);
  } catch { modeEnabled = false; }
  if (bridge) {
    bridge.startupEnabled = modeEnabled;
    if (!modeEnabled) bridge.flushStartup?.(true);
  }

  const events = [];
  const retainedDiagnostics = [];
  let diagnosticState = () => null;
  let lastFallback;
  let flush;
  function trace(event, detail = {}) {
    const record = { at: Math.round(performance.now()), wallMs: Date.now(), event, ...detail };
    events.push(record);
    // Keep native handovers after noisy range/cache events rotate the main ring.
    if (/^(web-load-fallback|stream-output-fallback|restore|restored|native-load|claim-timeout)$/.test(event)) {
      retainedDiagnostics.push(record);
      if (retainedDiagnostics.length > 16) retainedDiagnostics.shift();
    }
    if (/^(web-load-fallback|stream-output-fallback|restore)$/.test(event)) {
      const safe = value => /^[a-z0-9:-]+$/.test(value || '') ? value : undefined;
      lastFallback = { event, at: Math.round(performance.now()), reason: safe(detail.reason),
        sourceError: safe(detail.sourceError), position: detail.position };
    }
    if (events.length > 180) events.shift();
    const health = /^(loaded|menu-mounted|bridge-unavailable|selector-unavailable|selector-connected|init-error|native-load|native-settings|web-load-fallback|stream-output-fallback|restore|restored|prepare-fallback|claim-timeout|claim-stale-seek-ignored|boundary|claimed|scheduled|stream-fully-scheduled|stream-seek-wait|stream-seek-ready|stream-seek-cancel|seek-old-buffer-drained|underrun-buffering|underrun-limit|load-timing|first-output-scheduled|host-stop-to-load|cache-cleared|native-preload-suppressed|native-cache-clear-result|native-cache-hit|native-cache-complete|native-cache-complete-fallback)$/.test(event);
    if (!gaplessWindowsBuild.diagnostics && !gaplessWindowsBuild.probe && !health) return;
    if (flush) return;
    flush = setTimeout(() => {
      flush = null;
      const recent = events.slice(-80);
      const records = [...retainedDiagnostics.filter(record => !recent.includes(record)), ...recent];
      let state;
      try { state = diagnosticState(); } catch { /* Diagnostics cannot block playback or the log. */ }
      if (state) records.push({ at: Math.round(performance.now()), wallMs: Date.now(), event: 'diagnostic-state', ...state });
      const safe = records.map(({ at, wallMs, event, id, from, to, reason, mode, enabled,
        owns, loading, capable, nextKnown, supportsRandom, codec, sourceError, version, client,
        rate, sourceRate, loadMs, leadSeconds, scheduledGapFrames, delayMs, blockers, memoryHit, waitMs, target, position, decodedSeconds, retainedPlaybackBytes, success, outputWallMs, pcmBytes, pcmCapacity,
        sourceKind, sourceInfoMs, resourceMs, bufferMs, contextMs, gateMs, firstOutputEstimateMs, stopToLoadMs,
        cursorSeconds, bufferedUntilSeconds, refillTargetSeconds, rangeStartSeconds, rangeEndSeconds }) => ({
        at, wallMs, event, id, from, to, mode, enabled, owns, loading, capable, nextKnown, supportsRandom,
        codec: /^[a-z0-9-]+$/i.test(codec || '') ? codec : undefined,
        sourceError: /^[a-z0-9:-]+$/.test(sourceError || '') ? sourceError : undefined,
        version: /^\d+(\.\d+)+$/.test(version || '') ? version : undefined,
        client: /^\d+(\.\d+)+$/.test(client || '') ? client : undefined,
        rate, sourceRate, loadMs, leadSeconds,
        scheduledGapFrames, delayMs, blockers, memoryHit, waitMs, target, position, decodedSeconds, retainedPlaybackBytes, success, outputWallMs, pcmBytes, pcmCapacity,
        sourceKind, sourceInfoMs, resourceMs, bufferMs, contextMs, gateMs, firstOutputEstimateMs, stopToLoadMs,
        cursorSeconds, bufferedUntilSeconds, refillTargetSeconds, rangeStartSeconds, rangeEndSeconds,
        reason: reason ? (/^[a-z0-9:-]+$/.test(reason) ? reason : 'unavailable') : undefined,
      }));
      void betterncm.fs.writeFile('C:\\betterncm\\gapless-windows.log',
        new Blob([JSON.stringify(safe, null, 2)])).catch(() => {});
    }, 200);
  }
  const report = error => trace('bridge-error', { kind: error.name });
  if (bridge) bridge.report = report;
  trace('loaded', { version: gaplessWindowsBuild.version, client: window.APP_CONF?.appver,
    probe: gaplessWindowsBuild.probe, nativeSource: gaplessWindowsBuild.nativeSource });
  if (gaplessWindowsBuild.probe && bridge?.hooked) { probeNative(bridge, trace); return; }

  function installPlayer() {
    if (!bridge?.hooked) { trace('bridge-unavailable'); return; }
    const source = WindowsSource;
    let native;
    try { native = source.connect(); } catch (error) { bridge.report(error); }
    if (!native) { trace('selector-unavailable'); return; }

    trace('selector-connected');
    // Temporary mode is a separate evaluation package until Windows output
    // alignment and system controls have independent device evidence.
    const temporaryBridge = !!gaplessWindowsBuild.temporaryBridge;
    const bridgeWindow = new globalThis.GaplessBridgeWindow();
    const enabled = () => modeEnabled;
    const seekReplies = [];
    const bufferedRecoverySeeks = new Set();
    let current, selected, claim, switchIn, restoring, handback, nativeGate;
    const gateKey = "gapless-windows-native-gain-v1";
    let revision = 0, seekRevision = 0, serial = 0, trackSeq = 0, customOutput = bridge.customOutput;
    let reportedSettings, hostStopAt;
    const getSnapshot = () => source.snapshot(native, current, enabled());
    diagnosticState = () => {
      const snap = getSnapshot();
      return { enabled: enabled(), owns: !!current?.owns, loading: !!current?.loading,
        id: source.trackId(current?.info), mode: snap?.mode, nextKnown: snap?.nextKnown,
        supportsRandom: native.supportsRandom === true };
    };
    const makeRef = (info, snap) => ({
      id: source.trackId(info), account: snap.account, level: snap.quality,
      duration: Number(info.songDuration) / 1000,
    });
    // Queue mode determines the next song, not the current Web Audio source.
    const sameEnvironment = (a, b) => b?.capable && !customOutput
      && a?.quality === b.quality && a?.account === b.account;
    const matchingBoundary = (candidate, snap) => {
      if (!candidate || !sameEnvironment(candidate.snapshot, snap)
        || candidate.snapshot.mode !== snap.mode) return null;
      const target = source.boundaryTarget(native, snap, candidate.snapshot.sourceId);
      return target?.key === candidate.boundaryKey ? target : null;
    };
    const nativeCache = new globalThis.WindowsNativeCache({ settings: () => native.read().setting, trace });
    const nativeSourceMode = !!gaplessWindowsBuild.nativeSource;
    let cacheClearing = false;
    let pendingCacheClears = 0;
    const sourceLeaseValid = () => !cacheClearing && enabled() && current?.owns && !!nativeGate && !nativeGate.releasing && !restoring && !handback;
    async function awaitCacheReady(signal) {
      const deadline = performance.now() + 4000;
      while (cacheClearing) {
        if (signal.aborted) throw new Error('cancelled');
        if (performance.now() >= deadline) throw new Error('native-only-cache-clear-pending');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    }
    const cacheSession = nativeSourceMode ? new globalThis.WindowsNativeCacheSession({ bridge, valid: sourceLeaseValid,
      snapshot: (info, signal) => nativeCache.snapshotSource(info, signal), trace }) : null;
    const cacheQueue = cacheSession ? new globalThis.WindowsNativeCacheQueue(cacheSession) : null;
    const nativeBytes = cacheQueue ? new globalThis.WindowsNativeByteSource({ cache: nativeCache, queue: cacheQueue,
      valid: sourceLeaseValid, awaitReady: awaitCacheReady }) : null;
    const CACHE_BACKFILL = true, CACHE_BACKFILL_HEARD_SECONDS = 30, CACHE_BACKFILL_BUDGET_MS = 8000;
    const FILL_WINDOW_MS = 20000;
    const UNDERRUN_LIMIT = 3, UNDERRUN_WINDOW_MS = 30000, SEEK_BUFFERING_GRACE_MS = 300;
    function markFillWindow(c) {
      if (c && c.fillWindowAt == null) c.fillWindowAt = performance.now();
    }
    const backfillPoints = entry => {
      const stream = entry?.stream;
      if (Array.isArray(stream?.seekPoints) && stream.seekPoints.length) return stream.seekPoints;
      if (typeof stream?.byteAt !== 'function') return null;
      if (stream.backfillPoints !== undefined) return stream.backfillPoints;
      const rate = entry.spec?.rate, size = Number(entry.source?.size ?? entry.source?.fileSize), duration = Number(entry.duration);
      const points = [];
      if (Number.isSafeInteger(rate) && rate > 0 && Number.isSafeInteger(size) && size > 0 && duration > 1) {
        const pad = 8192 + Math.round(size * 0.005);
        for (let t = 1; t < duration; t++) {
          const at = stream.byteAt(t);
          if (!Number.isSafeInteger(at) || at < 0) { points.length = 0; break; }
          const offset = Math.min(size - 1, at + pad), sample = Math.round(t * rate), last = points[points.length - 1];
          if (!last || (offset > last.offset && sample > last.sample)) points.push({ sample, offset });
        }
      }
      return (stream.backfillPoints = points.length ? points : null);
    };
    const backfillEligible = (entry, owner) => {
      if (!CACHE_BACKFILL || !nativeSourceMode || !entry || entry.source?.localKey) return false;
      if (entry.origin !== 'network' && entry.origin !== 'native-source') return false;
      if (!/^[a-f0-9]{32}$/i.test(globalThis.GaplessAudioResources.fingerprint(entry.source) || '') || !backfillPoints(entry)) return false;
      if (!owner) return true;
      if (owner.entry !== entry) return false;
      if (entry.origin === 'native-source') return true;
      return currentPlayed(owner) >= Math.min(CACHE_BACKFILL_HEARD_SECONDS, (owner.duration || 0) * 0.5);
    };
    const nativeFill = cacheQueue && globalThis.GaplessNativeCacheFill ? new globalThis.GaplessNativeCacheFill({
      cache: nativeCache,
      queue: cacheQueue,
      trace,
      points: backfillPoints,
      snapshot: () => {
        const c = current;
        if (!c) return null;
        return {
          owner: c,
          entry: c.entry,
          account: c.environment?.account,
          quality: c.environment?.quality,
          position: c.owns ? clock.position(c) : 0,
          next: selected?.entry || null,
        };
      },
      // Playing track: only native-source gaps. A heard network (MP3) track is
      // remembered at its end and filled in the next track's start window instead
      // of mid-track.
      eligible: (entry, owner) => owner ? entry?.origin === 'native-source' && backfillEligible(entry, owner)
        : backfillEligible(entry),
      nextEligible: entry => entry?.origin === 'native-source' && backfillEligible(entry),
      canStart: snap => performance.now() - (snap.owner?.fillWindowAt ?? -Infinity) < FILL_WINDOW_MS,
      budget: stalls => Math.min(10000, Math.round(CACHE_BACKFILL_BUDGET_MS * 1.25 ** stalls)),
      safe: snap => {
        const c = snap?.owner, entry = snap?.entry, p = snap?.position;
        return !!(current === c && sourceLeaseValid() && c.playing && !c.loading && !c.pendingStreamSeek && !c.claimed
          && !sliderActiveFor(c) && entry
          && (!entry.stream || entry.stream.done
            || globalThis.GaplessSeekRange.until(entry, Math.floor(p * entry.spec.rate))
              >= Math.min(entry.buffer.length, Math.ceil((p + 6) * entry.spec.rate)))
          && (c.duration - p > 15 || !!selected?.entry));
      },
    }) : null;
    function clearRetiredFills() { nativeFill?.clear(); }
    function rememberFill(c) {
      if (nativeFill && c?.entry && c.environment && backfillEligible(c.entry, c)) {
        nativeFill.remember(c.entry, c.environment.account, c.environment.quality);
      }
    }
    function cancelFill() { nativeFill?.cancel(); }
    function resetFillRetry(c) { if (c?.entry) nativeFill?.retry(c.entry); }
    function maybeFill() { nativeFill?.maybe(); }

    const resources = new globalThis.GaplessStreamingResources({
      trace,
      getPosition: entry => (current?.owns && current.entry === entry ? clock.position(current) : null),
      readCache: async (ref, info, signal, full) => {
        const canNativeIndex = nativeSourceMode && !full && !!nativeBytes && !!current?.owns && !restoring
          && info.audioFormat === 'flac' && /^[a-f0-9]{32}$/i.test(globalThis.GaplessAudioResources.fingerprint(info) || '');
        try {
          const complete = await nativeCache.read(ref, info, signal, full);
          if (complete) return complete;
        } catch (error) {
          // The shared 8 s deadline can expire during this complete-cache probe; for a
          // native-eligible FLAC that is a timeout, so do not let it unlock a CDN download.
          if (canNativeIndex && signal?.reason === 'cache-timeout') throw new Error('native-only-cache-read-timeout');
          if (signal?.aborted || error?.message === 'cancelled' || !canNativeIndex) throw error;
          trace('native-cache-complete-fallback', { id: ref.id, reason: error?.message || String(error) });
        }
        if (!nativeBytes) return null;
        if (canNativeIndex) {
          try {
            return await nativeBytes.open(info, signal, () => source.trackId(info) === source.trackId(current?.info)
              ? (current?.loading || current?.entry?.stream?.priorityTarget != null ? 100 : 60) : 30);
          } catch (error) {
            // The shared cache deadline is a timeout, not a cancel; keep it native.
            if (signal.reason === 'cache-timeout') throw new Error('native-only-cache-read-timeout');
            if (signal.aborted || /^native-cache-(preempted|cleared|cancelled)$/.test(error.message)) throw new Error('cancelled');
            // Do not silently start a second Web download after native acquisition.
            // Keep timeout reasons so the shared layer can retry them later.
            throw new Error(/-timeout$/.test(error.message)
              ? error.message.replace(/^(native-only-|native-)?/, 'native-only-') : 'native-only-cache-provider');
          }
        }
        if (nativeSourceMode && full && current?.owns && info.audioFormat === 'flac') {
          throw new Error('native-only-cache-index-required');
        }
        return null;
      }, exactSize: true, indexedReadAheadSeconds: 16, openLocal: source.openLocal, openLocalInput: source.openLocalInput,
      resolve: async () => { throw new Error('native-only-source'); }, acceptRate: () => true,
    });
    const preparedPairs = new Map();
    function readyForWeb(info, snap) {
      if (!allowsWeb(info, snap)) return false;
      try {
        const full = source.sourceInfo(info, snap.currentRow), ref = makeRef(full, snap);
        const prepared = preparedPairs.get(resources.requestKey(ref));
        return full.audioFormat === 'flac' || full.audioFormat === 'mp3'
          || /\.(?:flac|mp3)$/i.test(full.path || '')
          || (sameEnvironment(prepared, snap) && prepared.queue === snap.queue && !!resources.lookup(ref, full));
      } catch {
        // Still run handleLoad's old-owner teardown before forwarding native
        // Load when a local file disappears or its version cannot be read.
        return false;
      }
    }
    function bufferUnderrun(c) {
      if (!c.playing || !c.entry?.stream || c.entry.stream.done || c.entry.stream.error) return false;
      const now = performance.now();
      c.underrunAt = (c.underrunAt || []).filter(at => now - at < UNDERRUN_WINDOW_MS);
      if (c.underrunAt.length >= UNDERRUN_LIMIT) {
        trace('underrun-limit', { id: source.trackId(c.info), count: c.underrunAt.length });
        return false;
      }
      c.underrunAt.push(now);
      const at = clock.position(c);
      c.carriedSeekPlay = { pauseRevision: c.pauseRevision || 0 };
      clock.stop(c);
      c.offset = at;
      trace('underrun-buffering', { id: source.trackId(c.info), position: at });
      void seekWhenReady(c, null, token(c.id, 'underrun'), at, true, true, seekRevision);
      return true;
    }
    const clock = new globalThis.GaplessStreamingClock({
      resources, trace, scheduleAheadSeconds: 10,
      onState: (state, failedTrack) => {
        if (state === 'running') return;
        if (failedTrack && failedTrack !== current) {
          if (selected?.track === failedTrack) cancelCandidate();
          if (claim?.track === failedTrack) clearClaim();
          trace('candidate-output-cancelled', { reason: state });
          return;
        }
        clearClaim();
        const c = current;
        if (
          state === 'stream-failed'
          && c?.owns
          && c === failedTrack
          && !c.loading
          && !c.entry?.stream?.error
          && c.pendingStreamSeek
          && !c.pendingStreamSeek.finished
        ) {
          // The old pre-seek playback buffer drained while an uncached seek is preparing
          // its target range. Silence the drained node without aborting the active seek.
          if (c.pendingStreamSeek.intendPlay) {
            c.carriedSeekPlay = { pauseRevision: c.pauseRevision || 0 };
          }
          clock.stop(c);
          trace('seek-old-buffer-drained', { id: source.trackId(c.info), target: c.pendingStreamSeek.target });
          return;
        }
        if (
          state === 'stream-failed'
          && c?.owns
          && c === failedTrack
          && c.entry
          && !c.loading
          && !c.entry.stream?.error
          && !c.pendingStreamSeek
          && bufferUnderrun(c)
        ) return;
        if (c?.owns && !c.loading) void recover(c, 'output-' + state);
      },
      onEnded: track => {
        if (track === current && current.owns) {
          if (current.pendingStreamSeek) {
            if (current.pendingStreamSeek.intendPlay) {
              current.carriedSeekPlay = { pauseRevision: current.pauseRevision || 0 };
            }
            return;
          }
          boundary(current);
        }
      },
    });

    function visualSnapshot() {
      const c = current;
      const active = enabled() && c?.owns && !restoring && !claim && !document.hidden && bridge.audioDataEnabled
        && bridge.registrations.has('audioplayer.onAudioData');
      const ready = active && c.playing && c.node && clock.ctx && clock.outputTime() >= c.start;
      return { active, playing: !!ready, id: c?.id, serial: c?.id,
        revision, generation: clock.generation, buffer: active ? c.entry?.buffer : null,
        position: active ? clock.outputPosition(c) : 0 };
    }
    const visualPacketLengths = new Map();
    const visual = new globalThis.GaplessVisualPCM({ rate: 48000, channels: 2, packetFrames: 400, trace,
      snapshot: visualSnapshot, emit: (bytes, pts) => {
        visualPacketLengths.set(pts, bytes.byteLength);
        if (visualPacketLengths.size > 256) visualPacketLengths.delete(visualPacketLengths.keys().next().value);
        event('AudioData', [{ data: bytes.slice().buffer, pts }]);
      } });

    const visualRenderHooks = new Map();
    let lastVisualRender = null;
    function visualRenderPosition(fallback) {
      try {
        const c = current;
        if (!enabled() || !c?.owns || restoring || claim) {
          lastVisualRender = null;
          return fallback;
        }
        const same = lastVisualRender?.id === c.id;
        if (c.playing && clock.ctx && clock.outputTime() < c.start) {
          return same ? lastVisualRender.position : fallback;
        }
        const position = clock.outputPosition(c) * 1000;
        lastVisualRender = { id: c.id, position };
        return position;
      } catch {
        return fallback;
      }
    }

    let visualRequire, visualSdk;
    function getVisualSdk() {
      if (visualSdk) return visualSdk;
      try {
        if (!visualRequire && window.webpackJsonp?.push) {
          const key = 'gapless-visual-adapter';
          window.webpackJsonp.push([[], { [key]: (m, e, r) => { visualRequire = r; } }, [[key]]]);
          if (visualRequire) { delete visualRequire.m[key]; delete visualRequire.c[key]; }
        }
        for (const mod of Object.values(visualRequire?.c || {})) {
          visualSdk = [mod.exports, mod.exports?.b].find(s => typeof s?._AERenderMV === 'function' && typeof s?._AESetAudioData === 'function');
          if (visualSdk) return visualSdk;
        }
      } catch {}
      return null;
    }
    function prepareVisualClock() {
      const sdk = getVisualSdk();
      if (!sdk) return;
      for (const [name, index] of [
        ['_AERenderMV', 1],
        ['_AEWebSetPlaybackPosition', 0]
      ]) {
        const original = sdk[name], previous = visualRenderHooks.get(name);
        if (typeof original !== 'function' || original === previous?.wrapped) continue;
        const wrapped = function (...args) {
          args[index] = visualRenderPosition(args[index]);
          return original.apply(this, args);
        };
        sdk[name] = wrapped;
        visualRenderHooks.set(name, { sdk, original, wrapped });
      }

      // Windows retains the largest allocation; limit analysis to valid bytes.
      const name = '_AESetAudioData', original = sdk[name];
      if (typeof original === 'function' && original !== visualRenderHooks.get(name)?.wrapped) {
        const wrapped = function (address, pts, length) {
          const actual = current?.owns && visualPacketLengths.get(pts);
          return original.call(this, address, pts, actual || length);
        };
        sdk[name] = wrapped;
        visualRenderHooks.set(name, { sdk, original, wrapped });
      }
    }
    const event = (name, args) => bridge.emit('audioplayer.on' + name, args);
    const reply = (callback, ...args) => { if (typeof callback === 'function') queueMicrotask(() => {
      try { callback(...args); } catch (error) { bridge.report(error); }
    }); };
    const token = (id, action) => id + '|' + action + '|gapless' + ++serial;
    const currentPosition = c => c.owns ? clock.position(c)
      : c.nativePosition + (c.nativePlaying ? (performance.now() - c.progressAt) / 1000 : 0);
    const currentPlayed = c => c.nativeHeard + clock.heard(c);
    const stateEvent = (c, mark, value) => event('PlayState', [c.id, mark, value]);
    const instanceKeyOf = c => c ? `${c.instanceId}:${c.id}` : '';
    const clampTarget = (c, value) => {
      const n = Number(value) || 0;
      const max = Number.isFinite(c?.duration) && c.duration > 0.001 ? c.duration - 0.001 : Math.max(0, n);
      return Math.max(0, Math.min(n, max));
    };
    const latestSeekTarget = c => {
      if (!c) return null;
      if (c.pendingStreamSeek?.seekRevision === seekRevision && Number.isFinite(c.pendingStreamSeek.target)) {
        return c.pendingStreamSeek.target;
      }
      if (c.latestSeek?.seekRevision === seekRevision && Number.isFinite(c.latestSeek.target)) {
        return c.latestSeek.target;
      }
      if (restoring === c && c.recoverySeeks?.length) {
        const last = c.recoverySeeks[c.recoverySeeks.length - 1];
        if (Number.isFinite(last?.position)) return last.position;
      }
      if (restoring === c && Number.isFinite(c.recoveryPosition)) {
        return c.recoveryPosition;
      }
      return null;
    };
    const seekPlayIntent = c => !!(
      c?.playing
      || c?.pendingStreamSeek?.intendPlay
      || (c?.carriedSeekPlay && c.carriedSeekPlay.pauseRevision === (c.pauseRevision || 0))
      || c?.intent === true
    );
    let sliderInteracting = false, sliderReleaseUntil = 0, sliderInstanceKey = '', sliderDeferred = null, sliderDeferredTimer = null;
    const isProgressSlider = target => {
      const el = target?.nodeType === 1 ? target : target?.parentElement;
      return !!el?.closest?.('[aria-label="\u64ad\u653e\u8fdb\u5ea6\u8c03\u8282"]');
    };
    const cancelSliderDeferredTimer = () => {
      if (sliderDeferredTimer) { clearTimeout(sliderDeferredTimer); sliderDeferredTimer = null; }
    };
    const clearSliderInteraction = () => {
      sliderInteracting = false;
      sliderReleaseUntil = 0;
      sliderInstanceKey = '';
      sliderDeferred = null;
      cancelSliderDeferredTimer();
    };
    const sliderActiveFor = c => {
      if (!c) return false;
      const key = instanceKeyOf(c);
      if (!key || sliderInstanceKey !== key) return false;
      return sliderInteracting || performance.now() < sliderReleaseUntil;
    };
    const flushDeferredSliderProgress = expected => {
      if (!expected || restoring || claim) return;
      const c = current;
      if (!c || instanceKeyOf(c) !== expected.instanceKey || seekRevision !== expected.seekRevision || sliderActiveFor(c)) return;
      if (c.owns) {
        progress(c, true);
        if (!c.playing && !c.loading && !c.pendingStreamSeek) stateEvent(c, token(c.id, 'pause'), 2);
      } else if (!c.loading && !c.pendingNativeSeeks.size) {
        event('PlayProgress', [c.id, Number(currentPosition(c)).toFixed(3), '1.0000', true]);
        if (!c.nativePlaying) stateEvent(c, token(c.id, 'pause'), 2);
      }
    };
    const scheduleDeferredSliderFlush = () => {
      cancelSliderDeferredTimer();
      if (!sliderDeferred) return;
      const delay = Math.max(10, Math.ceil(sliderReleaseUntil - performance.now()) + 10);
      sliderDeferredTimer = setTimeout(() => {
        sliderDeferredTimer = null;
        const expected = sliderDeferred;
        sliderDeferred = null;
        flushDeferredSliderProgress(expected);
      }, delay);
    };
    const deferSliderProgress = c => {
      if (!c) return;
      sliderDeferred = { instanceKey: instanceKeyOf(c), seekRevision };
      if (!sliderInteracting && performance.now() < sliderReleaseUntil) scheduleDeferredSliderFlush();
    };
    const endSliderInteraction = () => {
      if (!sliderInteracting) return;
      sliderInteracting = false;
      sliderReleaseUntil = performance.now() + 250;
      if (sliderDeferred) scheduleDeferredSliderFlush();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pointerdown', e => {
        if (isProgressSlider(e.target) && current) {
          cancelSliderDeferredTimer();
          sliderDeferred = null;
          sliderInteracting = true;
          sliderReleaseUntil = 0;
          sliderInstanceKey = instanceKeyOf(current);
        }
      }, { capture: true });
      window.addEventListener('pointerup', endSliderInteraction, { capture: true });
      window.addEventListener('pointercancel', endSliderInteraction, { capture: true });
      window.addEventListener('blur', endSliderInteraction);
    }
    let lastProgress = 0;
    const progressSuppressed = c => !!(c.pendingStreamSeek || seekReplies.length || sliderActiveFor(c));
    const progress = (c, force = false) => {
      if (current !== c || !c.owns || (!c.playing && !force)) return;
      if (sliderActiveFor(c)) {
        if (force) deferSliderProgress(c);
        return;
      }
      if (!force && progressSuppressed(c)) return;
      lastProgress = performance.now();
      event('PlayProgress', [c.id, Number(clock.position(c)).toFixed(3), '1.0000', force]);
    };
    const loadInfo = c => ({ activeCode: 0, code: 0, errorCode: 0, errorString: '', duration: c.duration });
    function makeTrack(id, info) {
      return { id, instanceId: ++trackSeq, info, duration: Number(info?.songDuration) / 1000, pendingNativeSeeks: new Set(), nativePlaying: false, nativePosition: 0, progressAt: performance.now(),
        createdAt: performance.now(), prepareAttempts: 0, prepareAfter: 0, pauseRevision: 0, nativeReports: [], nativeHeard: 0, nativeAudioHeard: 0, nativeCarry: 0, nativeAudioCarry: 0, offset: 0, heard: 0, playing: false, owns: false };
    }
    async function requestEvent(command, args, name, matches) {
      const waiter = bridge.wait('audioplayer.on' + name, matches);
      try {
        const result = await Promise.all([bridge.request('audioplayer.' + command, args), waiter.promise]);
        return result[1];
      } finally { waiter.dispose(); }
    }
    function completeSeek(c, callback, mark, target, failed = false, requestSeekRevision = seekRevision, nativeResult = false) {
      seekReplies.push({ c, callback, mark, target, seekRevision: requestSeekRevision, failed, nativeResult });
      if (seekReplies.length === 1) deliverSeek();
    }
    function startSeekRange(c, target) {
      const entry = c.entry;
      c.seekRangeController?.abort();
      entry.stream.ensureController?.abort();
      entry.stream.priorityTarget = target;
      const controller = c.seekRangeController = new AbortController();
      void globalThis.GaplessSeekRange.prepare(resources, entry, target, controller.signal)
        .catch(error => {
          if (!controller.signal.aborted) {
            controller.failure = error;
            entry.stream.notifyProgress?.();
            trace('seek-range-unavailable', { reason: error.message });
          }
        })
        .finally(() => { if (c.seekRangeController === controller) entry.stream.priorityTarget = null; });
    }
    function cancelPendingSeek(c) {
      c?.seekRangeController?.abort();
      if (c?.entry?.stream) c.entry.stream.priorityTarget = null;
      const request = c?.pendingStreamSeek;
      if (!request || request.finished) return;
      request.finished = true; c.pendingStreamSeek = null;
      if (!request.resume) completeSeek(c, request.callback, request.mark, request.target, true, request.seekRevision);
    }
    async function seekWhenReady(c, callback, mark, target, resume = false, initialIntendPlay = undefined, reqSeekRevision = seekRevision) {
      const intendPlay = initialIntendPlay !== undefined ? !!initialIntendPlay : (resume ? c.intent !== false : seekPlayIntent(c));
      cancelPendingSeek(c);
      const request = c.pendingStreamSeek = {
        callback, mark, target, seekRevision: reqSeekRevision, intendPlay, finished: false, resume,
      };
      const began = performance.now(), entry = c.entry;
      startSeekRange(c, target);
      const valid = () => current === c && c.owns && enabled() && !restoring
        && c.entry === entry && c.pendingStreamSeek === request;
      const required = () => Math.min(entry.buffer.length, Math.ceil((target + seekBufferSeconds(entry, target)) * entry.spec.rate));
      let seekBufferingSent = false;
      const bufferingTimer = setTimeout(() => {
        if (!valid()) return;
        seekBufferingSent = true;
        event('Buffering', [c.id, 1]);
      }, SEEK_BUFFERING_GRACE_MS);
      trace('stream-seek-wait', { id: source.trackId(c.info), target });
      try {
        while (!entry.stream.done && globalThis.GaplessSeekRange.until(entry, Math.floor(target * entry.spec.rate)) < required()) {
          if (!valid()) throw new Error('cancelled');
          if (entry.stream.error) throw new Error('stream-seek-source-failed');
          if (c.seekRangeController?.failure) throw c.seekRangeController.failure;
          if (performance.now() - began > 10000) throw new Error('stream-seek-timeout');
          await (entry.stream.waitProgress ? entry.stream.waitProgress(30) : new Promise(resolve => setTimeout(resolve, 30)));
        }
        if (!valid() || entry.stream.error) throw new Error('cancelled');
        const shouldPlay = resume ? c.intent !== false : !!request.intendPlay;
        const wasPlaying = !!c.playing;
        c.carriedSeekPlay = null;
        if (c.playing) clock.seek(c, target);
        else {
          clock.stop(c); c.offset = target;
          if (shouldPlay) {
            clock.start(c, clock.ctx.currentTime + 0.01, target);
            markFillWindow(c);
            traceFirstOutput(c);
          }
        }
        c.pendingStreamSeek = null;
        request.finished = true;
        if (resume) {
          if (c.playing && c.intent !== false) { stateEvent(c, mark, 1); progress(c, true); }
        } else {
          if (!wasPlaying && c.playing) stateEvent(c, token(c.id, 'resume'), 1);
          completeSeek(c, callback, mark, target, false, request.seekRevision);
        }
        trace('stream-seek-ready', { id: source.trackId(c.info), target, waitMs: Math.round(performance.now() - began) });
      } catch (error) {
        if (!request.finished) {
          const recoverRequest = valid() && (!resume || c.intent !== false);
          const recoverPlay = resume ? c.intent !== false : !!request.intendPlay;
          request.finished = true;
          if (c.pendingStreamSeek === request) c.pendingStreamSeek = null;
          trace('stream-seek-cancel', { reason: error.message });
          if (recoverRequest) {
            try {
              await recover(c, resume ? 'resume-buffer-unavailable' : 'seek-buffer-unavailable',
                recoverPlay, target);
            } catch (failure) { trace('seek-recovery-failed', { reason: failure.message }); }
          }
          if (!resume) completeSeek(c, callback, mark, target,
            !recoverRequest || !c.recoverySucceeded, request.seekRevision, recoverRequest);
        }
      } finally {
        clearTimeout(bufferingTimer);
        if (seekBufferingSent) {
          seekBufferingSent = false;
          if (current === c) event('Buffering', [c.id, 0]);
        }
      }
    }
    function seekBufferSeconds(entry, target = 0) {
      if (entry?.origin !== 'native-source') return 0.5;
      // When local disk cache already covers the target window, subsequent
      // indexed intervals decode in tens of milliseconds; 0.5 s is ample
      // runway while avoiding a second serial interval fetch before sound.
      if (entry.stream?.hasDiskCoverage?.(target, 2)) return 0.5;
      return 1.5;
    }
    function deliverSeek() {
      const item = seekReplies[0];
      const { c } = item;
      reply(item.callback);
      // The Windows SDK attaches a temporary Seek listener after the RPC resolves.
      setTimeout(() => {
        try {
          const isCurrent = current === c;
          const restoringNow = isCurrent && restoring === c;
          const same = isCurrent && (c.owns || (item.nativeResult && c.recoverySucceeded && !restoring));
          const valid = !item.failed && same && !restoringNow && seekRevision === item.seekRevision;
          const reportPos = restoringNow
            ? (latestSeekTarget(c) ?? item.target)
            : isCurrent && !valid
              ? (latestSeekTarget(c) ?? currentPosition(c))
              : item.target;
          event('Seek', [c.id, item.mark, valid ? 0 : -1, reportPos]);
          if (restoringNow) {
            // Let recover() publish confirmed position and state after native settles.
          } else if (valid && c.owns && !claim) {
            progress(c, true);
            if (!c.playing && !c.loading && !c.pendingStreamSeek) {
              stateEvent(c, token(c.id, 'pause'), 2);
            }
          } else if (valid && !c.owns && item.nativeResult && c.recoverySucceeded && !c.pendingNativeSeeks.size) {
            if (sliderActiveFor(c)) deferSliderProgress(c);
            else event('PlayProgress', [c.id, Number(currentPosition(c)).toFixed(3), '1.0000', true]);
            if (!c.nativePlaying) stateEvent(c, token(c.id, 'pause'), 2);
          }
        } finally {
          seekReplies.shift();
          if (seekReplies.length) setTimeout(deliverSeek, 0);
        }
      }, 0);
    }
    function cancelCandidate() {
      if (!selected) return;
      selected.controller?.abort();
      clock.stop(selected.track);
      selected = null;
    }
    function clearClaim() {
      if (!claim) return;
      const previous = claim;
      claim = null;
      clearTimeout(previous.timer);
      clock.stop(previous.track);
    }
    let switchIdleTimer;
    const recentEntries = [];
    const recentLimitCount = 4, recentLimitBytes = 160 * 1024 * 1024;
    function clearRecent(keepRef = null) {
      for (let i = recentEntries.length - 1; i >= 0; i--) {
        const entry = recentEntries[i];
        if (keepRef && entry.requestKey === resources.requestKey({ ...keepRef, id: entry.id })
          && entry.requestedLevel === keepRef.level) continue;
        resources.unpin(entry);
        recentEntries.splice(i, 1);
      }
    }
    function evictOldestRecent() {
      const oldest = recentEntries.shift();
      if (!oldest) return false;
      resources.unpin(oldest);
      return true;
    }
    function rememberRecent(c) {
      const entry = c?.entry;
      if (!entry || entry.stream?.error
        || (entry.stream && !entry.stream.done && !entry.stream.indexed)
        || entry.size > 128 * 1024 * 1024) return;
      const existing = recentEntries.findIndex(item => item === entry || item.key === entry.key);
      if (existing >= 0) {
        const [found] = recentEntries.splice(existing, 1);
        if (found !== entry) { resources.unpin(found); resources.pin(entry); }
        recentEntries.push(entry);
      } else {
        recentEntries.push(entry);
        resources.pin(entry);
      }
      let total = recentEntries.reduce((sum, item) => sum + item.size, 0);
      while (recentEntries.length > recentLimitCount || (recentEntries.length > 1 && total > recentLimitBytes)) {
        const evicted = recentEntries.shift();
        total -= evicted.size;
        resources.unpin(evicted);
      }
    }
    function clearMemoryCache() {
      clearRetiredFills();
      resetFillRetry(current);
      cacheQueue?.clear();
      const c = current;
      cancelPendingSeek(c); cancelCandidate(); clearRecent();
      // Do not cancel an already audible boundary claim: its PCM is active.
      const active = claim?.track?.entry || (c?.owns ? c.entry : null);
      const ref = claim ? makeRef(claim.info, claim.snapshot) : c?.owns ? makeRef(c.info, c.environment || getSnapshot()) : null;
      resources.retain(ref ? [ref] : []);
      resources.clearCachedData(active);
      nativeCache.clear(); preparedPairs.clear();
      if (c) {
        c.prepareAttempts = 0;
        c.prepareAfter = performance.now() + Math.max(0, Math.min(5000, (c.duration - clock.position(c) - 4) * 1000));
      }
      trace('cache-cleared', { retainedPlaybackBytes: active?.size || 0 });
      return { encodedBytes: resources.songCache.bytes, retainedPlaybackBytes: active?.size || 0 };
    }
    bridge.cacheClearRequested = (args = []) => {
      // Only the default current-cache clear emits onclearcache on this client.
      // Clearing an explicitly named old directory was observed not to emit it.
      if (nativeSourceMode && !args[0]) {
        pendingCacheClears++;
        cacheClearing = true;
      }
      const result = clearMemoryCache();
      if (nativeSourceMode && !args[0]) {
        const stops = cacheSession.recentStops.filter(item => performance.now() - item.at < 2000);
        const settleStarted = performance.now();
        return nativeCache.settleStoppedWrites(stops).catch(async error => {
          // An unavailable property API must not remove the observation's
          // minimum grace period after a recent auxiliary Stop.
          const remaining = 500 - (performance.now() - settleStarted);
          if (stops.length && remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
          trace('native-cache-settle-failed', { reason: error.message });
          // Still forward the user's native clear. Keep acquisition blocked
          // until its real completion event, including on observation failure.
        }).then(() => result);
      }
      return result;
    };
    function abandon(keepWarm = false) {
      if (keepWarm) rememberFill(current); else clearRetiredFills();
      cancelFill();
      cacheQueue?.clear();
      clearTimeout(switchIdleTimer);
      // One recently heard buffer makes back/forward navigation responsive.
      // It remains inside the shared memory budget and is evicted before a
      // prefetch is allowed to fail for memory pressure.
      if (keepWarm) rememberRecent(current);
      else clearRecent();
      revision++;
      seekRevision++;
      cancelPendingSeek(current);
      cancelCandidate();
      clearClaim();
      visual.stop();
      clock.stop(current);
      if (!keepWarm) void clock.close().catch(bridge.report);
      if (nativeGate && !keepWarm) void releaseNativeGate().catch(bridge.report);
      current = null;
      restoring = null;
      clearSliderInteraction();
      if (!keepWarm) resources.retain([]);
      else switchIdleTimer = setTimeout(() => {
        if (current) return;
        clearRecent();
        resources.retain([]);
        void clock.close().catch(bridge.report);
        void releaseNativeGate().catch(bridge.report);
      }, 15000);
    }

    function schedule(c, candidate) {
      if (temporaryBridge && c.bridgeSide === 'head') return;
      if (c.pendingStreamSeek || !c.owns || !c.playing || !candidate?.entry || clock.ctx?.state !== 'running') return;
      // Keep the prepared file's version, rather than comparing two host rows
      // which may both omit file metadata. Recheck a queued local node without
      // putting synchronous filesystem calls on every 40 ms progress tick.
      if (!candidate.track || (candidate.entry.source.localKey
        && performance.now() >= (candidate.fileCheckAt || 0))) {
        candidate.fileCheckAt = performance.now() + 250;
        if (!source.same(candidate.entry.source, candidate.info)) {
          if (selected === candidate) cancelCandidate(); else clock.stop(candidate.track);
          c.prepareAttempts = 0; c.prepareAfter = performance.now() + 1000;
          trace('candidate-source-changed');
          return;
        }
      }
      if (candidate.track) return;
      if (!clock.matches(candidate.entry) || c.end - clock.ctx.currentTime < 0.08) return;
      const next = { ...makeTrack('', candidate.info), entry: candidate.entry, duration: candidate.entry.duration };
      clock.start(next, c.end, 0);
      candidate.track = next;
      trace('scheduled', { from: source.trackId(c.info), to: source.trackId(next.info),
        sourceRate: next.entry.spec.rate, decodedRate: next.entry.buffer.sampleRate,
        contextRate: clock.ctx.sampleRate, leadSeconds: c.end - clock.ctx.currentTime,
        scheduledGapFrames: Math.round((next.start - c.end) * clock.ctx.sampleRate) });
    }
    function boundary(c) {
      if (current !== c || c.endSent || !c.owns) return;
      c.endSent = true;
      const candidate = selected;
      selected = null;
      c.owns = false;
      visual.stop();
      const snap = getSnapshot();
      if (candidate?.track && snap?.id === c.id && snap.nextKnown
        && matchingBoundary(candidate, snap) && enabled()
        && source.same(candidate.entry.source, candidate.info)) {
        claim = candidate;
        claim.previous = c;
        claim.started = performance.now();
        const stamp = clock.ctx.getOutputTimestamp();
        trace('boundary', { from: source.trackId(c.info), to: source.trackId(candidate.info),
          outputWallMs: Math.round(performance.timeOrigin + stamp.performanceTime
            + 1000 * (candidate.track.start - stamp.contextTime)) });
        candidate.timer = setTimeout(() => {
          if (claim !== candidate) return;
          clearClaim();
          resources.retain([]);
          trace('claim-timeout');
          scheduleIdleRelease(c);
          const snap = getSnapshot();
          const target = matchingBoundary(candidate, snap);
          if (enabled() && current === c && target
            && snap.sourceId === source.trackId(candidate.info) && snap.id !== c.id && !snap.playing) {
            // Only retry the row already selected by the client's natural advance.
            Promise.resolve(native.select(target.row)).catch(bridge.report);
          }
        }, 2200);
      } else {
        rememberFill(c);
        clock.stop(candidate?.track);
        scheduleIdleRelease(c);
      }
      event('End', [c.id, { ...loadInfo(c), playedTime: currentPlayed(c) }]);
    }

    // Nothing took over after an End (e.g. end of the queue): release the idle output and
    // the native mute after the same grace as a manual switch, unless playback resumes.
    function scheduleIdleRelease(c) {
      clearTimeout(switchIdleTimer);
      switchIdleTimer = setTimeout(() => {
        if (current !== c || c.owns || c.loading || claim || restoring) return;
        void clock.close().catch(bridge.report);
        void releaseNativeGate().catch(bridge.report);
      }, 15000);
    }

    async function prepare(c, snap) {
      // Native acquisition reuses the host backend. Until Web owns output,
      // leave that backend playing normally; preparation would either fail its
      // lease or interrupt the audible native song. The next Load establishes
      // ownership through loadOwned before requesting native cache bytes.
      if (nativeSourceMode && !c.owns) return;
      if (selected && matchingBoundary(selected, snap)) return;
      const target = source.boundaryTarget(native, snap, snap.sourceId);
      if (!target) return;
      if (c.prepareKey !== target.key) {
        c.prepareKey = target.key; c.prepareAttempts = 0; c.prepareAfter = 0;
      }
      if (c.prepareAttempts >= 4 || performance.now() < c.prepareAfter) return;
      c.prepareAttempts++;
      cancelCandidate();
      const candidate = selected = { snapshot: snap, boundaryKey: target.key, track: null, entry: null, info: null, controller: new AbortController() };
      const stillCurrent = () => {
        if (current !== c || selected !== candidate || !enabled()) return false;
        const live = getSnapshot();
        return live?.id === c.id && live.sourceId === snap.sourceId && matchingBoundary(candidate, live);
      };
      try {
        let sourceTimer;
        const preload = await Promise.race([native.next(c.id), new Promise((_, reject) => {
          sourceTimer = setTimeout(() => reject(new Error('next-source-timeout')), 3500);
        })]).finally(() => clearTimeout(sourceTimer));
        if (!stillCurrent()) return;
        if (!source.acceptsCandidate(preload, target)) throw new Error('native-only-next-source');
        candidate.info = preload.info;
        candidate.row = preload.row;
        const currentInfo = source.sourceInfo(c.info, snap.currentRow);
        const nextInfo = source.sourceInfo(candidate.info, candidate.row);
        const firstRef = makeRef(currentInfo, snap), nextRef = makeRef(nextInfo, snap);
        resources.retain([firstRef, nextRef]);
        const entry = await resources.obtain(firstRef, currentInfo);
        if (!stillCurrent()) return;
        entry.stream?.updateSource?.(currentInfo);
        c.entry = entry;
        if (source.same(c.info, candidate.info)) candidate.entry = c.entry;
        else {
          for (;;) {
            try { candidate.entry = await resources.obtain(nextRef, nextInfo); break; }
            catch (error) {
              if (error.message !== 'native-only-memory' || !stillCurrent() || !evictOldestRecent()) throw error;
              resources.retain([firstRef, nextRef]); resources.resetFailures();
            }
          }
          candidate.entry?.stream?.updateSource?.(nextInfo);
        }
        if (!stillCurrent()) return;
        // Each entry has already passed its own decode/spec validation. Keep
        // different-rate candidates warm for the next Load; schedule() only
        // joins a matching output rate. Source bit depth/channels need not match
        // the preceding file after each has been decoded faithfully to PCM.
        if ((firstRef.duration > 0 && Math.abs(c.entry.duration - firstRef.duration) > 0.15)
          || (nextRef.duration > 0 && Math.abs(candidate.entry.duration - nextRef.duration) > 0.15)) throw new Error('native-only-duration');
        if (temporaryBridge && c.entry.spec.rate !== candidate.entry.spec.rate) throw new Error('native-only-sample-rate');
        c.duration = c.entry.duration;
        c.environment = snap;
        preparedPairs.set(resources.requestKey(firstRef), snap);
        preparedPairs.set(resources.requestKey(nextRef), snap);
        while (preparedPairs.size > 6) preparedPairs.delete(preparedPairs.keys().next().value);
        c.prepareAttempts = 0;
        trace('pair-ready', { rate: c.entry.spec.rate, devices: customOutput ? 'custom' : 'default' });
      } catch (error) {
        if (!stillCurrent()) return;
        candidate.entry = null;
        c.prepareAfter = performance.now() + Math.min(30000, 2000 * 2 ** Math.max(0, (c.prepareAttempts || 1) - 1));
        if (/^(native-only-|decode-)/.test(error.message)) c.prepareAttempts = 4;
        cancelCandidate();
        trace('prepare-fallback', { reason: /^[a-z0-9-]+$/.test(error.message) ? error.message : 'source-error' });
      }
    }

    async function takeOver(c, candidate) {
      if (c.pendingNativeSeeks.size || performance.now() - (c.lastSeek || -Infinity) < 400) return;
      if (temporaryBridge && !bridgeWindow.canEnter(c.duration, currentPosition(c))) return;
      const attempt = { c, revision, pauseMark: null };
      switchIn = attempt;
      const valid = () => current === c && switchIn === attempt && selected === candidate && revision === attempt.revision
        && !c.pendingNativeSeeks.size && enabled() && matchingBoundary(candidate, getSnapshot());
      let offset = 0;
      try {
        await clock.open(c.entry);
        if (!valid() || !c.nativePlaying || !getSnapshot().playing || performance.now() - c.lastSeek < 400) return;
        const nativeInfo = await bridge.request('audioplayer.getPlayedTime', [{ playId: c.id }], 800).catch(() => []);
        if (!valid() || !c.nativePlaying || !getSnapshot().playing) return;
        offset = currentPosition(c);
        if (offset < 0 || c.duration - offset < 0.5) return;
        const pauseMark = token(c.id, 'pause');
        attempt.pauseMark = pauseMark;
        await requestEvent('pause', [c.id, pauseMark], 'PlayState', args =>
          String(args[0]) === c.id && args[1] === pauseMark && Number(args[2]) === 2);
        if (!valid() || c.nativePlaying) throw new Error('takeover-cancelled');
        const reported = Number(nativeInfo[0]?.playedTime);
        c.nativeHeard = (Number.isFinite(reported) ? reported : 0) + c.nativeCarry;
        const audioReported = Number(nativeInfo[0]?.playedAudioTime);
        c.nativeAudioHeard = (Number.isFinite(audioReported) ? audioReported : reported || 0) + c.nativeAudioCarry;
        c.offset = Math.max(0, Math.min(currentPosition(c), c.duration - 0.12));
        if (Math.abs(c.offset - offset) > 0.35) c.offset = offset;
        c.nativeLoaded = true;
        c.owns = true;
        c.bridgeSide = 'tail';
        clock.start(c, clock.ctx.currentTime, c.offset);
        markFillWindow(c);
        schedule(c, candidate);
        stateEvent(c, token(c.id, 'resume'), 1);
        progress(c, true);
        prepareVisualClock();
        visual.sync();
        trace('takeover', { id: source.trackId(c.info), position: c.offset, playFade: candidate.snapshot.playFade });
      } catch (error) {
        if (current === c) {
          if (error.message !== 'takeover-cancelled') c.blocked = true;
          if (error.message === 'native-only-context-awaiting-gesture') c.awaitingGesture = true;
          if (c.owns) void recover(c, 'takeover-failed');
          else if (attempt.pauseMark && c.intent !== false && !c.nativePlaying) {
            bridge.call('audioplayer.play', [c.id, token(c.id, 'resume')]);
          }
        }
        trace('takeover-cancel', { reason: error.message });
      } finally {
        // Failed prewarming must not retain an idle audio device all song long.
        if (!current?.owns && !claim) await clock.close().catch(bridge.report);
        if (switchIn === attempt) switchIn = null;
      }
    }

    async function acquireNativeGate(c) {
      if (nativeGate && nativeGate.c !== c) throw new Error('native-output-busy');
      if (!nativeGate) {
        nativeGate = { c };
        try { localStorage.setItem(gateKey, String(clock.volume)); } catch {}
      }
      await bridge.request('audioplayer.setVolume', ['', '', 0], 1200);
    }
    async function releaseNativeGate() {
      const gate = nativeGate;
      if (!gate) return;
      if (gate.releasing) return gate.releasing;
      gate.releasing = (async () => {
        let confirmed = false;
        try {
          for (let n = 0; n < 3; n++) {
            const volume = clock.volume;
            await bridge.request('audioplayer.setVolume', ['', '', volume], 1200);
            if (volume === clock.volume) { confirmed = true; break; }
          }
        } finally {
          if (nativeGate === gate) nativeGate = null;
          if (confirmed) { try { localStorage.removeItem(gateKey); } catch {} }
          else bridge.call('audioplayer.setVolume', ['', '', clock.volume], () => {
            try { localStorage.removeItem(gateKey); } catch {}
          });
        }
      })();
      return gate.releasing;
    }
    async function prepareNative(c, force = false) {
      if (c.nativePreparing) return c.nativePreparing;
      if (c.nativeReady && !force) return;
      if (c.nativeReady && force) {
        // On Windows, loading the same playId again leaves getPlayedTime bound
        // to a retired instance. Re-anchor a retry through confirmed pause/Seek.
        if (c.nativePlaying) {
          const mark = token(c.id, 'align-pause');
          await requestEvent('pause', [c.id, mark], 'PlayState', a => String(a[0]) === c.id && a[1] === mark && Number(a[2]) === 2);
        }
        if (current !== c || !c.owns) throw new Error('handback-cancelled');
        c.nativeReports = [];
        return;
      }
      const valid = () => current === c && c.owns;
      c.nativePreparing = (async () => {
        if (!valid() || !source.same(c.entry?.source, c.info)) throw new Error('native-source-changed');
        c.internalLoad = true;
        const started = performance.now();
        try {
          const loaded = await requestEvent('load', [c.id, c.info], 'Load', a => String(a[0]) === c.id);
          if (!valid()) throw new Error('handback-cancelled');
          if (Number(loaded[1]?.code) !== 0) throw new Error('native-load-failed');
          await bridge.request('audioplayer.pause', [c.id, token(c.id, 'prepare-pause')]);
          if (!valid()) throw new Error('handback-cancelled');
          c.nativePlaying = false;
          c.nativeReports = [];
          c.nativeLoaded = true; c.nativeReady = true;
          trace('native-prepared', { elapsedMs: performance.now() - started });
        } finally { c.internalLoad = false; }
      })();
      try { await c.nativePreparing; } finally { c.nativePreparing = null; }
    }
    async function handBack(c, reason) {
      if (handback || restoring || switchIn || current !== c || !c.owns) return;
      if (!c.playing) { void recover(c, reason); return; }
      const tx = { c, revision, cancelled: false };
      handback = tx;
      const valid = () => current === c && c.owns && handback === tx && !tx.cancelled
        && revision === tx.revision && enabled() && sameEnvironment(c.environment, getSnapshot())
        && clock.ctx?.state === 'running';
      const check = () => { if (!valid()) throw new Error('handback-cancelled'); };
      tx.promise = (async () => {
        let committed = false, fallback = false;
        trace('handback-start', { reason, position: clock.outputPosition(c) });
        cancelCandidate();
        try {
          const result = await GaplessNativeHandback.run({ track: c, clock, valid, trace, native: {
            prepare: async force => { check(); await acquireNativeGate(c); check(); await prepareNative(c, force); check(); },
            mute: async () => { check(); await acquireNativeGate(c); },
            seek: async position => {
              check(); c.nativeReports = [];
              const mark = c.internalSeek = token(c.id, 'align-seek');
              try {
                const result = await requestEvent('seek', [c.id, mark, position], 'Seek', a => String(a[0]) === c.id && a[1] === mark);
                check();
                if (Number(result[2]) !== 0) throw new Error('native-seek-failed');
              } finally { c.internalSeek = null; }
            },
            play: async () => {
              check(); c.nativeReports = [];
              const mark = token(c.id, 'align-play');
              await requestEvent('play', [c.id, mark], 'PlayState', a => String(a[0]) === c.id && a[1] === mark && Number(a[2]) === 1);
              check();
            },
            reports: () => c.nativeReports,
            outputLeadMs: () => 0,
            unmute: releaseNativeGate,
          }});
          check();
          const heard = currentPlayed(c), audioHeard = c.nativeAudioHeard + clock.heard(c);
          const [counter] = await bridge.request('audioplayer.getPlayedTime', [{ playId: c.id }], 800);
          check();
          if (counter?.result) {
            c.nativeCarry = heard - Number(counter.playedTime);
            c.nativeAudioCarry = audioHeard - Number(counter.playedAudioTime);
          }
          const position = result.position + (performance.now() - result.at) / 1000;
          c.owns = false; c.bridgeSide = null; c.handbackRequested = false;
          c.nativePosition = position; c.progressAt = performance.now(); c.nativePlaying = true;
          c.bridgeNotBefore = performance.now() + 1000;
          clock.stop(c); await clock.close();
          resources.retain([makeRef(c.info, getSnapshot() || c.environment)]);
          committed = true;
          trace('handback-complete', { reason, position, alignmentErrorMs: result.error * 1000,
            switchWallMs: performance.timeOrigin + result.cutWall, activeNodes: clock.status().activeNodes });
        } catch (error) {
          fallback = error.message !== 'handback-cancelled';
          trace('handback-interrupted', { reason: error.message });
          if (current === c && c.owns) {
            // Cancel any queued Web mute before restoring the latest transport intent.
            clock.setOutput(true);
            try { await prepareNative(c, true); } catch { fallback = true; }
            c.handbackRequested = true;
          }
        } finally {
          await releaseNativeGate().catch(error => { trace('native-gain-restore-failed'); fallback = true; });
          if (handback === tx) handback = null;
          if (!committed && fallback && current === c && c.owns) void recover(c, 'handback-fallback');
        }
      })();
      await tx.promise;
    }

    async function recover(c, reason, playIntent, seekTarget) {
      if (current !== c) return;
      if (handback?.c === c) {
        const pending = handback; pending.cancelled = true; revision++;
        const existingSeek = c.pendingStreamSeek && !c.pendingStreamSeek.finished ? c.pendingStreamSeek : null;
        const incomingTarget = Number.isFinite(seekTarget) ? seekTarget : existingSeek?.target;
        const incomingPlay = playIntent ?? (existingSeek ? existingSeek.intendPlay : undefined);
        const prev = c.pendingRecovery;
        c.pendingRecovery = {
          reason,
          playIntent: incomingPlay !== undefined ? incomingPlay : prev?.playIntent,
          seekTarget: Number.isFinite(incomingTarget) ? incomingTarget : prev?.seekTarget,
          revision,
          seekRevision,
        };
        await pending.promise;
        if (current === c && c.owns && c.pendingRecovery) {
          const rec = c.pendingRecovery;
          c.pendingRecovery = null;
          return recover(
            c,
            rec.reason,
            revision === rec.revision ? rec.playIntent : undefined,
            seekRevision === rec.seekRevision ? rec.seekTarget : undefined,
          );
        }
        return;
      }
      c.pendingRecovery = null;
      const pendingSeek = c.pendingStreamSeek && !c.pendingStreamSeek.finished ? c.pendingStreamSeek : null;
      const adoptPendingSeek = Boolean(pendingSeek && !pendingSeek.resume && !Number.isFinite(seekTarget));
      const effectiveSeekTarget = Number.isFinite(seekTarget) ? seekTarget : pendingSeek?.target;
      const effectivePlayIntent = playIntent ?? (pendingSeek ? pendingSeek.intendPlay : undefined);
      c.firstOutputLoadAt = null;
      clearRetiredFills();
      cacheQueue?.clear();
      if (adoptPendingSeek) {
        c.seekRangeController?.abort();
        if (c.entry?.stream) c.entry.stream.priorityTarget = null;
        pendingSeek.finished = true;
        c.pendingStreamSeek = null;
      } else {
        cancelPendingSeek(c);
      }
      clearRecent();
      if (current === c && c.loading) {
        if (adoptPendingSeek) completeSeek(c, pendingSeek.callback, pendingSeek.mark, pendingSeek.target, true, pendingSeek.seekRevision);
        c.rejectLoadReason = reason; resources.retain([]); return;
      }
      if (restoring || current !== c || !c.owns) {
        if (adoptPendingSeek) completeSeek(c, pendingSeek.callback, pendingSeek.mark, pendingSeek.target, true, pendingSeek.seekRevision);
        return;
      }
      restoring = c;
      c.recoverySucceeded = false;
      const valid = () => current === c && restoring === c;
      // Controls may arrive during native preparation or gain restoration.
      // Install their queues before the first await and never overwrite them.
      c.recoverySeeks = adoptPendingSeek
        ? [{ callback: pendingSeek.callback, mark: pendingSeek.mark, position: pendingSeek.target, seekRevision: pendingSeek.seekRevision }]
        : [];
      const settledRecoverySeeks = [];
      c.queuedTransport = null;
      let desired = effectivePlayIntent ?? c.playing;
      try {
        if (c.nativePreparing) { try { await c.nativePreparing; } catch {} }
        if (!valid()) return;
        await releaseNativeGate().catch(bridge.report);
        if (!valid()) return;
        const safeOutputPos = () => {
          try { return clock.outputPosition(c); }
          catch { return currentPosition(c); }
        };
        const position = Number.isFinite(effectiveSeekTarget) ? clampTarget(c, effectiveSeekTarget)
          : c.playing && clock.ctx?.state === 'running' ? safeOutputPos() : currentPosition(c);
        desired = effectivePlayIntent ?? (c.playing || (c.carriedSeekPlay?.pauseRevision === (c.pauseRevision || 0)));
        c.carriedSeekPlay = null;
        c.recoveryPosition = position;
        const heardBefore = currentPlayed(c);
        const audioHeardBefore = c.nativeAudioHeard + clock.heard(c);
        cancelCandidate();
        visual.stop();
        clock.stop(c);
        void clock.close().catch(bridge.report);
        const retainCurrent = temporaryBridge && /^bridge-/.test(reason);
        resources.retain(retainCurrent ? [makeRef(c.info, getSnapshot() || c.environment)] : []);
        const sourceError = c.entry?.stream?.error;
        if (!retainCurrent) c.entry = null;
        c.owns = false;
        c.blocked = true;
        trace('restore', { reason, position, desired, sourceError });
        if (!c.nativeLoaded) {
          const loaded = await requestEvent('load', [c.id, c.info], 'Load',
            args => String(args[0]) === c.id);
          if (Number(loaded[1]?.code) !== 0) throw new Error('native-load-failed');
          c.nativeLoaded = true;
        }
        if (!valid()) return;
        const [baseline] = await bridge.request('audioplayer.getPlayedTime', [{ playId: c.id }]);
        if (!valid()) return;
        if (baseline?.result && Number.isFinite(Number(baseline.playedTime))) {
          c.nativeCarry = heardBefore - Number(baseline.playedTime);
          c.nativeAudioCarry = audioHeardBefore - Number(baseline.playedAudioTime ?? baseline.playedTime);
        }
        async function seekNative(position, mark, queuedSeek = null) {
          c.recoverySeekMark = queuedSeek ? null : mark;
          bufferedRecoverySeeks.add(mark);
          if (bufferedRecoverySeeks.size > 64) {
            bufferedRecoverySeeks.delete(bufferedRecoverySeeks.values().next().value);
          }
          const result = await requestEvent('seek', [c.id, mark, position], 'Seek',
            args => {
              const matched = String(args[0]) === c.id && String(args[1]) === mark;
              if (matched && queuedSeek) queuedSeek.nativeReported = true;
              return matched;
            });
          if (Number(result[2]) !== 0) throw new Error('native-seek-failed');
          return result;
        }
        let target = position;
        if ((position > 0 || Number.isFinite(effectiveSeekTarget)) && !c.recoverySeeks.length) {
          await seekNative(position, token(c.id, 'seek'));
        }
        let play = false;
        while (valid()) {
          const seek = c.recoverySeeks[0];
          if (seek) {
            const result = await seekNative(seek.position, seek.mark, seek);
            if (c.recoverySeeks[0] === seek) c.recoverySeeks.shift();
            const landed = Number.isFinite(Number(result?.[3])) ? Number(result[3]) : seek.position;
            settledRecoverySeeks.push({ ...seek, position: landed });
            target = landed;
            c.recoveryPosition = landed;
            continue;
          }
          const transport = c.queuedTransport;
          play = transport?.play ?? desired;
          if (c.nativePlaying !== play) {
            const action = play ? 'play' : 'pause';
            const mark = token(c.id, play ? 'resume' : 'pause');
            await requestEvent(action, [c.id, mark], 'PlayState',
              args => String(args[0]) === c.id && Number(args[2]) === (play ? 1 : 2));
          }
          if (c.queuedTransport === transport && !c.recoverySeeks.length) break;
        }
        if (!valid()) return;
        c.recoverySucceeded = true;
        c.nativePosition = target;
        c.progressAt = performance.now();
        if (sliderActiveFor(c)) deferSliderProgress(c);
        else event('PlayProgress', [c.id, Number(target).toFixed(3), '1.0000', true]);
        stateEvent(c, token(c.id, play ? 'resume' : 'pause'), play ? 1 : 2);
        c.bridgeSide = null;
        if (temporaryBridge && /^bridge-/.test(reason)) {
          c.handbackRequested = false;
          c.blocked = false;
          c.bridgeNotBefore = performance.now() + 1000;
        }
        trace('restored', { position: target, playing: play, handoff: 'sequential-unverified' });
      } catch (error) {
        trace('restore-failed', { reason: error.message });
        if (valid() && c.nativeLoaded && (c.queuedTransport?.play ?? desired)) {
          bridge.call('audioplayer.play', [c.id, token(c.id, 'resume')]);
        }
      }
      finally {
        const pending = c.recoverySeeks;
        c.recoverySeeks = [];
        c.recoverySeekMark = null;
        if (restoring === c) restoring = null;
        for (const seek of settledRecoverySeeks) {
          completeSeek(c, seek.callback, seek.mark, seek.position, !c.recoverySucceeded, seek.seekRevision, true);
        }
        for (const seek of pending) {
          completeSeek(c, seek.callback, seek.mark, seek.position, true, seek.seekRevision);
        }
      }
    }

    bridge.observe = (name, args) => {
      if (cacheSession?.observe(name, args)) return true;
      const c = current;
      if (name === 'storage.onclearcache') {
        // One result must not release the barrier for another clear that is
        // still settling or deleting. A missing result keeps reads blocked;
        // their existing deadline falls back to native instead of guessing.
        pendingCacheClears = Math.max(0, pendingCacheClears - 1);
        cacheClearing = pendingCacheClears > 0;
        nativeCache.clear(); trace('native-cache-clear-result', { success: !!args[0] }); return false;
      }
      if (name === 'audioplayer.onFetchPreloadInfo') {
        bridge.nativePreload.requested++;
        if (c?.owns && !restoring && !handback && args[0] && typeof args[0] === 'object') {
          bridge.nativePreload.suppressed++;
          bridge.call('audioplayer.setFetchPreloadInfoResult', [{ params: args[0], info: {}, code: 0, reason: 'gapless-web-owner' }]);
          trace('native-preload-suppressed'); return true;
        }
      }
      if (name === 'audioplayer.onAudioData' && c?.owns) return true;
      if (name === 'audioplayer.onVolume' && nativeGate) return true;
      if (name === 'audioplayer.onAudioDeviceChanged') {
        customOutput = true;
        if (c?.owns) void recover(c, 'device-changed');
      }
      if (name === 'audioplayer.onSeek' && bufferedRecoverySeeks.has(args[1])) {
        if (c && String(args[0]) === c.id) {
          c.nativeReports = [];
          c.pendingNativeSeeks.delete(args[1]);
          c.lastSeek = performance.now();
          if (Number(args[2]) === 0) {
            c.nativePosition = Number(args[3]);
            c.progressAt = performance.now();
          }
        }
        return true;
      }
      const playbackEvent = /^audioplayer\.(onPlayState|onPlayProgress|onEnd|onSeek|onBuffering)$/.test(name);
      if (!c) return false;
      if (String(args[0]) !== c.id) {
        if (c.owns || restoring === c || claim) return playbackEvent || name === 'audioplayer.onLoad';
        return !!(c.id && args[0] != null && playbackEvent);
      }
      // The UI already accepted this instance at the boundary. A second Load
      // notification triggers the SDK's autoplay and overwrites a user's pause.
      if (name === 'audioplayer.onLoad' && (restoring === c || c.internalLoad || c.owns)) return true;
      if (name === 'audioplayer.onPlayState') {
        c.nativePlaying = Number(args[2]) === 1;
        c.nativeReports = [];
        if (c.nativePlaying) {
          c.progressAt = performance.now();
          if (switchIn?.c !== c && !c.owns && !restoring) c.intent = true;
        }
        if (restoring === c) return true;
        if (switchIn?.c === c && switchIn.pauseMark === args[1] && !c.nativePlaying) return true;
      }
      if (name === 'audioplayer.onPlayProgress') {
        if (Number.isFinite(Number(args[1]))) {
          c.nativePosition = Number(args[1]);
          c.progressAt = performance.now();
          if (c.nativePlaying) {
            c.nativeReports.push({ position: c.nativePosition, at: c.progressAt });
            if (c.nativeReports.length > 20) c.nativeReports.shift();
          }
        }
        if (c.owns || restoring === c || c.pendingNativeSeeks.size) return true;
        if (sliderActiveFor(c)) { deferSliderProgress(c); return true; }
      }
      if (name === 'audioplayer.onSeek') {
        c.nativeReports = [];
        if (c.internalSeek === args[1]) return true;
        c.pendingNativeSeeks.delete(args[1]);
        c.lastSeek = performance.now();
        if (Number(args[2]) === 0 && (restoring === c || !c.latestNativeSeek || c.latestNativeSeek === args[1])) {
          c.nativePosition = Number(args[3]);
          c.progressAt = performance.now();
        }
        if (c.owns) return true;
        if (restoring === c && (args[1] === c.recoverySeekMark || c.recoverySeeks[0]?.mark !== args[1])) return true;
      }
      if (name === 'audioplayer.onEnd') {
        if (restoring === c || c.owns || c.endSent) return true;
        c.nativePlaying = false;
        c.endSent = true;
        cancelCandidate();
      }
      if (name === 'audioplayer.onBuffering' && (c.owns || restoring === c)) return true;
      return c.owns && playbackEvent;
    };

    function allowsWeb(info, snap) {
      return !temporaryBridge && enabled() && snap?.capable && !customOutput && source.valid(info)
        && !!snap.currentRow && source.trackId(info) === snap.sourceId;
    }
    async function prepareLoadBuffer(c, entry, check) {
      const began = performance.now(); let target;
      for (;;) {
        check();
        if (!entry.stream || entry.stream.done) return;
        if (entry.stream.error) throw new Error('native-only-seek-buffer');
        const currentTarget = c.offset;
        const required = Math.min(entry.buffer.length,
          Math.ceil((currentTarget + seekBufferSeconds(entry, currentTarget)) * entry.spec.rate));
        if (globalThis.GaplessSeekRange.until(entry, Math.floor(currentTarget * entry.spec.rate)) >= required) return;
        if (target !== currentTarget) { target = currentTarget; startSeekRange(c, target); }
        if (c.seekRangeController?.failure) throw c.seekRangeController.failure;
        if (performance.now() - began > 10000) throw new Error('native-only-seek-buffer');
        await (entry.stream.waitProgress ? entry.stream.waitProgress(30) : new Promise(resolve => setTimeout(resolve, 30)));
      }
    }
    function traceFirstOutput(c) {
      const loadAt = c.firstOutputLoadAt;
      c.firstOutputLoadAt = null;
      if (loadAt == null || !c.playing || !c.node || !Number.isFinite(c.start)) return;
      try {
        const estimate = clock.outputWallTime(c.start) - loadAt;
        if (Number.isFinite(estimate) && estimate >= 0)
          trace('first-output-scheduled', { id: source.trackId(c.info), firstOutputEstimateMs: Math.round(estimate) });
      } catch { /* An unavailable timestamp must not affect playback. */ }
    }

    async function loadOwned(c, args, callback, resume = false) {
      const loadStarted = performance.now();
      c.firstOutputLoadAt = loadStarted;
      let stageAt = loadStarted, gateMs = 0, bufferingSent = false;
      const operation = c.loadingToken = {};
      c.loading = true; c.owns = true;
      const valid = () => current === c && c.loadingToken === operation && !restoring;
      const check = () => {
        if (!valid()) throw new Error('cancelled');
        if (c.rejectLoadReason) throw new Error('native-only-load-interrupted');
        const snap = getSnapshot();
        if (!allowsWeb(c.info, snap) || snap.account !== c.environment.account || snap.quality !== c.environment.quality)
          throw new Error('native-only-settings');
      };
      try {
        if (resume) {
          const [count] = await bridge.request('audioplayer.getPlayedTime', [{ playId: c.id }], 800);
          check();
          c.nativeHeard = Number(count?.playedTime || 0) + c.nativeCarry;
          c.nativeAudioHeard = Number(count?.playedAudioTime || 0) + c.nativeAudioCarry;
        }
        const info = source.sourceInfo(c.info, c.environment.currentRow);
        const sourceInfoMs = Math.round(performance.now() - stageAt);
        stageAt = performance.now();
        const ref = makeRef(info, c.environment);
        clearRecent(ref);
        const cached = resources.lookup(ref, info);
        const memoryHit = !!cached;
        const priorRequests = cached?.acquisition?.nativeRequests ?? 0;
        if (!resume && !memoryHit) {
          // Immediately reset the host progress bar to 00:00 with 0% cache so
          // uncached track switches never appear stuck on the previous song.
          lastProgress = performance.now();
          event('PlayProgress', [c.id, Number(c.offset || 0).toFixed(3), '0.0000', true]);
          event('Buffering', [c.id, 1]);
          bufferingSent = true;
        }
        if (nativeSourceMode && !memoryHit) {
          if (nativeGate?.releasing) await nativeGate.releasing;
          check();
          if (nativeGate) nativeGate.c = c;
          else await acquireNativeGate(c);
          check();
        }
        gateMs += performance.now() - stageAt;
        stageAt = performance.now();
        resources.retain([ref]);
        let entry;
        for (;;) {
          try {
            let deadline;
            try { entry = await Promise.race([resources.obtain(ref, info), new Promise((_, reject) => {
              deadline = setTimeout(() => reject(new Error('native-only-start-deadline')), nativeSourceMode ? 8000 : 1000);
            })]); } finally { clearTimeout(deadline); }
            break;
          } catch (error) {
            check();
            if (error.message !== 'native-only-memory' || !evictOldestRecent()) throw error;
            resources.retain([ref]); resources.resetFailures();
          }
        }
        check();
        if (!source.same(entry.source, info)) throw new Error('native-only-source-identity');
        if (ref.duration > 0 && Math.abs(entry.duration - ref.duration) > 0.15) throw new Error('native-only-duration');
        entry.stream?.updateSource?.(info);
        const resourceMs = Math.round(performance.now() - stageAt);
        c.entry = entry; c.duration = entry.duration;
        // Overlap buffer readiness, audio output warmup, and native gate acquisition.
        let bufferMs = 0, contextMs = 0;
        const ensureGate = async () => {
          const started = performance.now();
          if (nativeGate?.releasing) await nativeGate.releasing;
          check();
          if (nativeGate && nativeGate.c !== c) nativeGate.c = c;
          check();
          if (!nativeGate) await acquireNativeGate(c);
          check();
          gateMs += performance.now() - started;
        };
        await Promise.all([
          (async () => {
            await ensureGate();
            const t = performance.now();
            await prepareLoadBuffer(c, entry, check);
            bufferMs += performance.now() - t;
          })(),
          (async () => { const t = performance.now(); await clock.open(entry); contextMs = Math.round(performance.now() - t); })(),
        ]);
        check();
        stageAt = performance.now();
        // Seek/transport may change while output initialization awaits native.
        // Commit only after the latest offset has playable PCM.
        await prepareLoadBuffer(c, entry, check);
        check();
        bufferMs += performance.now() - stageAt;
        const sourceKind = entry.origin === 'native-source'
          ? ((entry.acquisition?.nativeRequests ?? 0) > priorRequests ? 'native-fetch' : 'native-cache')
          : entry.origin;
        trace('load-timing', { id: source.trackId(c.info), sourceInfoMs, resourceMs,
          bufferMs: Math.round(bufferMs), contextMs, gateMs: Math.round(gateMs), sourceKind, memoryHit });
        c.loading = false; c.blocked = false; c.bridgeSide = null;
        if (bufferingSent) { bufferingSent = false; event('Buffering', [c.id, 0]); }
        prepareVisualClock(); visual.sync();
        reply(callback);
        queueMicrotask(() => {
          if (current !== c || !c.owns) return;
          if (resume) { stateEvent(c, args[1], c.playing ? 1 : 2); progress(c, true); }
          else event('Load', [c.id, loadInfo(c)]);
          if (current === c && c.owns && c.playing && !c.node && !c.pendingStreamSeek) {
            progress(c, true); clock.start(c, clock.ctx.currentTime + 0.01, c.offset);
            markFillWindow(c);
            traceFirstOutput(c);
            trace('web-start', { id: source.trackId(c.info), offset: c.offset });
          }
        });
        trace('web-loaded', { id: source.trackId(c.info), sourceRate: entry.spec.rate,
          decodedRate: entry.buffer.sampleRate, contextRate: clock.ctx.sampleRate, resume,
          memoryHit, loadMs: Math.round(performance.now() - loadStarted) });
      } catch (error) {
        if (bufferingSent) { bufferingSent = false; if (current === c) event('Buffering', [c.id, 0]); }
        c.seekRangeController?.abort();
        if (!valid()) { reply(callback); return; }
        c.firstOutputLoadAt = null;
        c.loading = false; c.owns = false; c.blocked = true;
        // Cancel the acquisition lane before any asynchronous output teardown
        // or unmuting; a timed-out native Load/Seek must not outlive ownership.
        clearRetiredFills(); cacheQueue?.clear(); cancelPendingSeek(c);
        resources.retain([]);
        clock.stop(c); await clock.close().catch(bridge.report);
        if (current !== c) { reply(callback); return; }
        await releaseNativeGate().catch(bridge.report);
        if (current !== c) { reply(callback); return; }
        resources.retain([]); c.entry = null;
        trace('web-load-fallback', { reason: /^[a-z0-9-]+$/.test(error.message) ? error.message : 'load-error', resume });
        if (resume && c.intent === false) { reply(callback); stateEvent(c, args[1], 2); }
        else {
          // A fresh load starts at 0, so an offset here is a seek already acknowledged
          // to the client during the Web load; carry it over to native.
          const seekTo = !resume && c.offset > 0 ? c.offset : 0;
          const loaded = seekTo ? bridge.wait('audioplayer.onLoad', a => String(a[0]) === c.id, 8000) : null;
          const seekBefore = c.latestNativeSeek;
          bridge.call(resume ? 'audioplayer.play' : 'audioplayer.load', args, callback);
          if (loaded) void seekAfterFallback(c, loaded, seekTo, seekBefore);
        }
      }
    }

    async function seekAfterFallback(c, loaded, target, seekBefore) {
      try {
        const [, info] = await loaded.promise;
        // A newer Seek already went to native (possibly from the onLoad handler itself).
        if (current !== c || c.owns || Number(info?.code) !== 0 || c.latestNativeSeek !== seekBefore) return;
        const mark = token(c.id, 'seek');
        bufferedRecoverySeeks.add(mark);
        await requestEvent('seek', [c.id, mark, target], 'Seek',
          a => String(a[0]) === c.id && String(a[1]) === mark);
      } catch (error) { trace('fallback-seek-failed', { reason: error.message }); }
      finally { loaded.dispose(); }
    }

    function handleLoad(args, callback, observedNative = false) {
      const receivedAt = performance.now();
      const [rawId, info] = args;
      const id = String(rawId);
      const incoming = claim;
      const stoppedAt = hostStopAt;
      hostStopAt = null;
      const snap = getSnapshot();
      if (incoming && id !== incoming.previous.id && enabled() && matchingBoundary(incoming, snap)
        && snap.sourceId === source.trackId(info) && source.same(incoming.track.entry?.source, info) && incoming.track.node
        && bridge.registrations.has('audioplayer.onLoad')) {
        claim = null;
        clearTimeout(incoming.timer);
        cancelFill(); rememberFill(incoming.previous);
        rememberRecent(incoming.previous);
        const c = current = incoming.track;
        c.id = id;
        c.info = info;
        try { c.entry?.stream?.updateSource?.(source.sourceInfo(info, snap.currentRow)); } catch {}
        c.owns = true;
        c.environment = incoming.snapshot;
        resources.retain([makeRef(info, snap)]);
        c.claimed = true;
        c.claimAt = performance.now();
        c.bridgeSide = 'head';
        markFillWindow(c);
        clearSliderInteraction();
        seekRevision++;
        prepareVisualClock();
        visual.sync();
        trace('claimed', { id: source.trackId(info), delayMs: performance.now() - incoming.started });
        reply(callback);
        queueMicrotask(() => {
          if (current === c) {
            event('Load', [id, loadInfo(c)]);
            progress(c, true);
          }
        });
        return true;
      }
      if (stoppedAt != null && !observedNative && !incoming && receivedAt - stoppedAt <= 10000)
        trace('host-stop-to-load', { id: source.trackId(info), stopToLoadMs: Math.round(receivedAt - stoppedAt) });
      const useWeb = !observedNative && readyForWeb(info, snap);
      abandon(useWeb);
      current = makeTrack(id, info);
      if (useWeb) {
        current.environment = snap;
        clock.setVolume(snap.volume);
        void loadOwned(current, args, callback);
        return true;
      }
      trace('native-load', { id: source.trackId(info), level: info?.level, codec: info?.audioFormat,
        valid: source.valid(info), reason: observedNative ? 'already-native' : 'not-prepared', pluginWaitMs: 0 });
      return false;
    }

    bridge.handle = (name, callback, args) => {
      const stopAt = name === 'audioplayer.stop' ? performance.now() : null;
      if (['audioplayer.load', 'audioplayer.seek', 'audioplayer.pause', 'audioplayer.stop'].includes(name)) cancelFill();
      if (name === 'audioplayer.setFetchPreloadInfoResult' && current?.owns && !restoring && !handback
        && args[0] && typeof args[0] === 'object') {
        bridge.nativePreload.lateResultsSuppressed++;
        bridge.call(name, [{ ...args[0], info: {}, code: 0, reason: 'gapless-web-owner' }], callback);
        return true;
      }
      if (name === 'audioplayer.enableAudioData') {
        bridge.audioDataEnabled = !!args[0];
        if (bridge.audioDataEnabled) visual.sync(); else visual.stop();
        return false;
      }
      if (name === 'audioplayer.load') return handleLoad(args, callback);
      const c = current;
      if (name === 'audioplayer.init' && args[0] === 'device') {
        customOutput = !!args[1];
        if (customOutput && c?.owns) void recover(c, 'device-selected');
        return false;
      }
      if (name === 'audioplayer.setVolume') {
        clock.setVolume(Number(args[2]));
        if (nativeGate || current?.owns) {
          try { localStorage.setItem(gateKey, String(clock.volume)); } catch {}
          reply(callback);
          event('Volume', [args[0] || '', args[1] || '', 0, clock.volume]);
          return true;
        }
        return false;
      }
      if (!c || !name.startsWith('audioplayer.')) return false;
      if (name === 'audioplayer.setPlaybackRate' && enabled() && c.owns && !restoring && !handback) {
        reply(callback);
        trace('native-audio-setting-bypassed', { setting: 'speed', effectiveRate: 1 });
        return true;
      }
      if (name === 'audioplayer.stop' && (!args[0] || String(args[0]) === c.id)) {
        if (claim?.previous === c) {
          trace('claim-cleanup-stop');
          return false;
        }
        if (!restoring) {
          rememberFill(c);
          // The host replays the current row with Stop -> Play and no new Load.
          // Keep its source identity and paused buffer until Play or another Load.
          let warmNext = null;
          try {
            if (selected?.info && matchingBoundary(selected, getSnapshot()))
              warmNext = makeRef(source.sourceInfo(selected.info, selected.row), selected.snapshot);
          } catch { /* Invalid next-file metadata must not skip current Stop. */ }
          revision++; seekRevision++; c.carriedSeekPlay = null; clearSliderInteraction();
          cancelPendingSeek(c); cancelCandidate(); visual.stop(); clock.stop(c);
          resources.retain([makeRef(c.info, c.environment || getSnapshot()), warmNext]);
          c.offset = 0; c.heard = 0; c.nativeHeard = 0; c.nativeAudioHeard = 0;
          hostStopAt = stopAt;
          c.firstOutputLoadAt = null;
          c.stopped = true; c.endSent = false; c.intent = false;
          c.prepareAttempts = 0; c.prepareAfter = 0;
          if (c.loading) c.ignoreAutoPlay = true;
          c.nativePosition = 0; c.nativePlaying = false;
        }
        return false;
      }
      // PlaybackInfo describes the native device, not a synthetic listened-time record.
      // Keep its original response instead of returning fabricated format information.
      if (name === 'audioplayer.getPlaybackInfo') return false;
      const query = name === 'audioplayer.getPlayedTime';
      const id = String(query ? args[0]?.playId : args[0]);
      const snapForControl = getSnapshot();
      const sourceControl = /^audioplayer\.(play|pause|seek)$/.test(name)
        && id === source.trackId(c.info) && snapForControl?.sourceId === id
        && (!snapForControl.id || snapForControl.id === c.id || snapForControl.id === id);
      const loadingControl = c.loading && !id && /^audioplayer\.(play|pause|seek)$/.test(name);
      if (id !== c.id && !sourceControl && !loadingControl) return false;
      const play = name === 'audioplayer.play', pause = name === 'audioplayer.pause', seek = name === 'audioplayer.seek';
      let reqSeekRev = seekRevision;
      let seekTargetVal;
      if (play || pause || seek) {
        if (seek && claim?.previous === c) {
          // Ignore a delayed seek for the already-ended predecessor so it does not kill the audible successor.
          trace('claim-stale-seek-ignored', { id: source.trackId(c.info) });
          completeSeek(c, callback, args[1], clampTarget(c, args[2]), true);
          return true;
        }
        if (play || seek) resetFillRetry(c);
        if (play) {
          c.replaying = !!c.stopped; c.stopped = false; hostStopAt = null;
          if (c.pendingStreamSeek) c.pendingStreamSeek.intendPlay = true;
        }
        if (pause) {
          c.firstOutputLoadAt = null;
          c.pauseRevision = (c.pauseRevision || 0) + 1;
          c.carriedSeekPlay = null;
          if (c.pendingStreamSeek) c.pendingStreamSeek.intendPlay = false;
          if (!sliderInteracting) sliderReleaseUntil = 0;
        }
        if (claim?.previous === c) clearClaim();
        revision++;
        if (!seek) c.intent = play;
        else {
          reqSeekRev = ++seekRevision;
          seekTargetVal = clampTarget(c, args[2]);
          c.latestSeek = { seekRevision: reqSeekRev, target: seekTargetVal };
          c.lastSeek = performance.now();
          clearSliderInteraction();
        }
      }
      if (restoring === c && (play || pause || seek)) {
        if (seek) c.recoverySeeks.push({ callback, mark: String(args[1]), position: seekTargetVal, seekRevision: reqSeekRev });
        else {
          c.queuedTransport = { play };
          reply(callback);
        }
        return true;
      }
      if (play && c.replaying && c.owns && !c.loading) {
        c.replaying = false;
        reply(callback);
        setTimeout(() => {
          if (current !== c || !c.owns) return;
          if (c.intent === false) c.ignoreAutoPlay = true;
          // The host clears playId on same-row replay. Re-announce this loaded
          // source before its normal autoplay to restore progress/queue control.
          event('Load', [c.id, loadInfo(c)]);
        }, 0);
        return true;
      }
      if (play && c.ignoreAutoPlay && !c.loading) {
        c.ignoreAutoPlay = false; c.intent = false;
        reply(callback);
        setTimeout(() => {
          if (current === c && c.intent === false && !c.playing) {
            // Native events alone do not finish the client's Load action, which
            // writes Playing afterwards. Use its normal pause action as the UI does.
            Promise.resolve(native.pause()).catch(bridge.report);
          }
        }, 0);
        return true;
      }
      if (!c.owns && play && !c.nativePlaying && c.nativePosition === 0 && !c.blocked
        && readyForWeb(c.info, getSnapshot())) {
        c.environment = getSnapshot(); c.offset = 0; c.playing = true;
        clock.setVolume(c.environment.volume);
        void loadOwned(c, args, callback, true);
        return true;
      }
      if (c.loading && (play || pause || seek)) {
        if (seek) {
          c.offset = seekTargetVal;
          completeSeek(c, callback, args[1], c.offset, false, reqSeekRev);
        } else {
          c.playing = play;
          c.ignoreAutoPlay = pause;
          reply(callback); queueMicrotask(() => { if (current === c) stateEvent(c, args[1], play ? 1 : 2); });
        }
        return true;
      }
      if (!c.owns) {
        if (query && (c.nativeCarry || c.nativeAudioCarry)) {
          void bridge.request(name, args).then(([data]) => reply(callback, data?.result ? {
            ...data, playedTime: Math.max(0, Number(data.playedTime) + c.nativeCarry),
            playedAudioTime: Math.max(0, Number(data.playedAudioTime) + c.nativeAudioCarry),
          } : data), () => reply(callback, { result: false }));
          return true;
        }
        if (seek) {
          const mark = args[1];
          c.latestNativeSeek = mark;
          c.pendingNativeSeeks.add(mark);
          setTimeout(() => {
            if (c.pendingNativeSeeks.delete(mark)) c.blocked = true;
          }, 3500);
        }
        return false;
      }
      if (query) {
        const played = currentPlayed(c);
        reply(callback, { result: true, playId: c.id, playedTime: played, playedAudioTime: c.nativeAudioHeard + clock.heard(c),
          playedPercent: 100 * clock.position(c) / c.duration });
        return true;
      }
      if (play || pause || seek) {
        const mark = args[1];
        if (play) {
          if (!c.playing && !c.pendingStreamSeek && c.entry?.stream && !c.entry.stream.done
            && globalThis.GaplessSeekRange.until(c.entry, Math.floor(c.offset * c.entry.spec.rate))
              < Math.min(c.entry.buffer.length, Math.ceil((c.offset + seekBufferSeconds(c.entry, c.offset)) * c.entry.spec.rate))) {
            // A paused position may have been evicted from bounded PCM. Refill
            // before opening its output, while retaining subsequent pause/seek.
            reply(callback);
            void seekWhenReady(c, null, mark, c.offset, true);
            return true;
          }
          if (!c.playing && !c.pendingStreamSeek) {
            progress(c, true); clock.start(c, clock.ctx.currentTime);
            markFillWindow(c);
            traceFirstOutput(c);
            trace('web-start', { id: source.trackId(c.info), offset: c.offset });
          }
          c.claimed = false;
          prepareVisualClock();
          visual.sync();
          reply(callback);
          queueMicrotask(() => { if (current === c) stateEvent(c, mark, 1); });
        } else if (pause) {
          if (temporaryBridge) c.handbackRequested = true;
          clock.stop(selected?.track);
          if (selected) selected.track = null;
          clock.stop(c);
          reply(callback);
          queueMicrotask(() => { if (current === c) stateEvent(c, mark, 2); });
        } else {
          clock.stop(selected?.track);
          if (selected) selected.track = null;
          if (temporaryBridge) c.handbackRequested = true;
          const intendPlay = seekPlayIntent(c);
          const wasPlaying = !!c.playing;
          const target = seekTargetVal;
          c.carriedSeekPlay = null;
          c.prepareAfter = 0; c.prepareAttempts = 0;
          c.entry?.stream?.ensureController?.abort();
          cancelPendingSeek(c);
          if (c.entry?.stream && !c.entry.stream.done
            && globalThis.GaplessSeekRange.until(c.entry, Math.floor(target * c.entry.spec.rate)) < Math.min(c.entry.buffer.length, Math.ceil((target + seekBufferSeconds(c.entry, target)) * c.entry.spec.rate))) {
            void seekWhenReady(c, callback, mark, target, false, intendPlay, reqSeekRev);
            return true;
          }
          // A new seek into an already filled sparse range still needs its
          // continuation; cancelling the previous request must not strand it.
          if (c.entry?.stream && !c.entry.stream.done && target * c.entry.spec.rate >= c.entry.stream.decodedFrames)
            startSeekRange(c, target);
          if (wasPlaying) clock.seek(c, target);
          else if (intendPlay) {
            clock.stop(c); c.offset = target;
            clock.start(c, clock.ctx.currentTime + 0.01, target);
            markFillWindow(c);
            traceFirstOutput(c);
            stateEvent(c, token(c.id, 'resume'), 1);
          } else { clock.stop(c); c.offset = target; }
          completeSeek(c, callback, mark, target, false, reqSeekRev);
        }
        return true;
      }
      return false;
    };

    setInterval(() => {
      try {
        const c = current;
        if (!c || restoring || c.loading || c.stopped) return;
        if (c.owns && c.entry?.stream?.error) { void recover(c, 'stream-failed'); return; }
        if (selected?.entry?.stream?.error) { cancelCandidate(); c.prepareAfter = performance.now() + 5000; }
        const snap = getSnapshot();
        if (claim) {
          const target = source.trackId(claim.info);
          const previous = source.trackId(claim.previous.info);
          if (!enabled() || !matchingBoundary(claim, snap)
            || (snap.sourceId !== previous && snap.sourceId !== target)) {
            clearClaim();
            resources.retain([]);
          }
          return;
        }
        if (c.endSent || !snap) return;
        const flags = JSON.stringify([snap.capable, snap.mode, !!customOutput, snap.playFade, snap.blockers, snap.nextKnown]);
        if (flags !== reportedSettings) {
          reportedSettings = flags;
          trace('native-settings', { capable: snap.capable, mode: snap.mode, customOutput: !!customOutput,
            playFade: snap.playFade, blockers: snap.blockers, nextKnown: snap.nextKnown });
        }
        clock.setVolume(snap.volume);
        if (!enabled() || !snap.capable || customOutput) {
          cancelCandidate();
          if (c.owns && !c.claimed) {
            void recover(c, 'native-settings');
          }
          if (!c.owns && !switchIn) resources.retain([]);
          return;
        }
        if (c.owns && !sameEnvironment(c.environment, snap)) {
          void recover(c, c.environment.account !== snap.account ? 'account-changed' : 'quality-changed');
          return;
        }
        // The host can publish its next row before issuing Stop/Load. Give
        // that transaction time to supersede this instance.
        if (c.owns && snap.sourceId && snap.sourceId !== source.trackId(c.info)) {
          cancelCandidate();
          if (c.rowMismatchSince == null) c.rowMismatchSince = performance.now();
          if (performance.now() - c.rowMismatchSince >= 1500) void recover(c, 'source-mismatch');
          return;
        }
        c.rowMismatchSince = null;
        // Random order can be absent or incomplete while the host updates its
        // queue. Drop the old reservation without interrupting this song.
        if (selected && (!snap.nextKnown || !matchingBoundary(selected, snap))) {
          cancelCandidate();
          if (c.owns) resources.retain([makeRef(c.info, c.environment)]);
          c.prepareAttempts = 0; c.prepareAfter = 0;
        }
        if (!c.owns && !snap.nextKnown) {
          if (!switchIn) resources.retain([]);
          return;
        }
        if (!source.valid(c.info) || c.blocked) return;
        if (c.owns) {
          if (handback) {
            if (c.playing && !progressSuppressed(c) && performance.now() - lastProgress > 250) progress(c);
            return;
          }
          if (temporaryBridge && c.handbackRequested && !c.claimed && !seekReplies.length) {
            void handBack(c, 'bridge-user-control');
            return;
          }
          if (c.claimed && performance.now() - (c.claimAt || 0) > 800) c.claimed = false;
          // Paused playback still has a valid authorized source and queue.
          // While playing, wait until the current track has a healthy 6 s
          // buffer ahead (or nears its end) so next-track preloading does not
          // contend with cold fetches, including on 192 kHz Hi-Res tracks.
          const currentPos = clock.position(c);
          const currentBufferedEnough = !c.playing || !c.entry?.stream || c.entry.stream.done || c.duration - currentPos <= 20
            || globalThis.GaplessSeekRange.until(c.entry, Math.floor(currentPos * c.entry.spec.rate))
              >= Math.min(c.entry.buffer.length, Math.ceil((currentPos + 6) * c.entry.spec.rate));
          if (!temporaryBridge && !c.claimed && snap.nextKnown && !selected && currentBufferedEnough) void prepare(c, snap);
          maybeFill(c);
          if (!c.playing || c.claimed) return;
          if (!progressSuppressed(c) && performance.now() - lastProgress > 50) progress(c);
          prepareVisualClock();
          visual.sync();
          if (temporaryBridge && c.bridgeSide === 'head') {
            if (!c.nativeReady && !c.nativePreparing && !c.nativePrepareFailed) {
              void prepareNative(c).catch(() => { c.nativePrepareFailed = true; });
            }
            if (bridgeWindow.shouldReturn(c.duration, clock.outputPosition(c))) void handBack(c, 'bridge-head-complete');
            return;
          }
          if (snap.nextKnown) schedule(c, selected);
        } else if (!temporaryBridge && !nativeSourceMode && enabled() && snap.nextKnown && c.nativePlaying && snap.playing) {
          // Prepare an authorized next source without waiting for a prior listen. Never interrupt
          // an already sounding native instance to chase Web ownership.
          if (!selected && c.prepareAttempts < 4 && performance.now() >= c.prepareAfter
            && performance.now() - c.createdAt >= 1500) {
            void prepare(c, snap);
          }
        } else if (temporaryBridge && !switchIn && !handback && c.nativePlaying && snap.playing) {
          if (!selected) void prepare(c, snap);
          else if (selected.entry && c.entry && !c.pendingNativeSeeks.size && performance.now() >= (c.bridgeNotBefore || 0) && c.duration - currentPosition(c) >= 0.5) void takeOver(c, selected);
        }
      } catch (error) { bridge.report(error); }
    }, 40);

    for (const name of ['pointerdown', 'keydown']) window.addEventListener(name, () => {
      if (current?.awaitingGesture) { current.awaitingGesture = false; current.blocked = false; }
    }, { capture: true });
    try {
      const saved = localStorage.getItem(gateKey), value = Number(saved);
      if (saved !== null && Number.isFinite(value) && value >= 0 && value <= 1)
        bridge.call('audioplayer.setVolume', ['', '', value], () => localStorage.removeItem(gateKey));
    } catch {}
    window.addEventListener('beforeunload', () => {
      clearRetiredFills(); cacheQueue?.close();
      if (nativeGate) bridge.call('audioplayer.setVolume', ['', '', clock.volume]);
    });
    if (bridge.load) {
      handleLoad(bridge.load, undefined, true);
      if (current && bridge.startupNativeId === current.id) current.blocked = true;
    }
    bridge.readyForStartup = true;
    bridge.flushStartup?.();
    // Supported FLAC starts from an initial PCM segment, not a whole-file decode.
    const publicStatus = {
      cacheStatus: () => ({ nativeSourceMode, clearing: cacheClearing, pendingClears: pendingCacheClears,
        ...(nativeFill?.status() || { filling: false, fillId: null, pendingPrevious: 0, retiredStalls: [] }),
        inFillWindow: current ? performance.now() - (current.fillWindowAt ?? -Infinity) < FILL_WINDOW_MS : false,
        queue: cacheQueue?.status() || null,
        session: cacheSession ? { ...cacheSession.stats } : null }),
      status: () => ({ version: gaplessWindowsBuild.version, available: true, nativeSourceMode, enabled: enabled(), savingConfig, owns: !!current?.owns, loading: !!current?.loading,
        lastFallback: lastFallback && { ...lastFallback },
        nativeAudioPolicy: enabled() ? 'gapless-priority' : 'native',
        suppressedNativeAudioSettings: enabled() && current?.owns ? getSnapshot()?.nativeAudioPreferences || [] : [],
        waitingForNextLoad: nativeSourceMode && enabled() && !!current && !current.owns && !current.loading,
        directWebLoad: !temporaryBridge, startupPolicy: 'stream-flac-native-fallback', nativePrepared: !!current?.nativeReady, handingBack: !!handback || !!restoring, nativeMuted: !!nativeGate, mode: temporaryBridge ? 'temporary-trial' : 'streaming-gapless', bridgeSide: current?.bridgeSide || null, visual: visual.status(), visualHooks: [...visualRenderHooks.keys()], clock: clock.status(), resources: resources.status(), nativeTransport: { ...bridge.nativeTransport }, nativePreload: { ...bridge.nativePreload } }),
      diagnostics: () => events.slice(),
      clearMemoryCache,
      enable(value) {
        const next = Boolean(value);
        const apply = async () => {
          savingConfig = true;
          try {
            if (!await betterncm.app.writeConfig(enabledKey, String(next))
              || await betterncm.app.readConfig(enabledKey, 'unset') !== String(next)) throw new Error('config-save-failed');
            modeEnabled = next;
            bridge.startupEnabled = next;
            plugin.setConfig('enabled', next);
            applyEnabled(next);
          } finally { savingConfig = false; }
        };
        configQueue = configQueue.catch(() => {}).then(apply);
        return configQueue;
      },
    };
    function applyEnabled(value) {
        if (!value) {
          clearSliderInteraction();
          clearRetiredFills(); cacheQueue?.clear();
          resources.songCache.clear();
          if (!(current?.owns && !current.loading)) cancelPendingSeek(current);
          preparedPairs.clear();
          clearRecent();
          if (current?.loading) { resources.retain([]); }
          else if (current?.owns) void recover(current, 'disabled');
          else { cancelCandidate(); resources.retain([]); void clock.close().catch(bridge.report); void releaseNativeGate().catch(bridge.report); }
          clearClaim();
        }
        if (value) {
          cacheSession?.resetFault();
          if (current) { current.blocked = false; current.prepareAttempts = 0; current.prepareAfter = 0; cancelCandidate(); }
        }
    }
    return publicStatus;
  }

  let controller;
  try { controller = installPlayer(); } catch (error) { trace('init-error', { kind: error.name }); }
  window.gaplessWindows = Object.freeze(controller || {
    status: () => ({ version: gaplessWindowsBuild.version, available: false, enabled: false }),
    diagnostics: () => events.slice(),
  });
  installGaplessSettings(window.gaplessWindows, plugin, report, () => trace('menu-mounted'));
});
