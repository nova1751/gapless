/* MIT. Mac adapter for the shared clock and bounded resource pipeline.
 * NetEase supplies quality, authorization, queue and UI. No CSS, EQ or silence trimming.
 */
plugin.onConfig(tools => {
  const label = document.createElement('label');
  label.className = 'gm-gapless-setting';
  const checkbox = tools.makeCheckbox({ checked: window.gaplessMac?.status().enabled ?? true });
  checkbox.classList.add('bncm-plugins-switch');
  checkbox.setAttribute('aria-label', '无缝播放');
  checkbox.setAttribute('aria-checked', String(checkbox.checked));
  label.append(checkbox, ' 无缝播放');
  return label;
});
plugin.onLoad(() => {
  'use strict';
  const bridge = window.__gpMacBridge, Resources = globalThis.GaplessAudioResources;
  if (!bridge?.hooked || !Resources || !globalThis.GaplessPlaybackClock || window.gaplessMac) return;
  const QUALITY = { 128: 'standard', 192: 'higher', 320: 'exhigh', 999: 'lossless', 1999: 'hires' };
  const ALIGN_TOLERANCE = 0.025;
  // Only native writes UC/IDX (no host cache-write API exists). Uncached FLAC is
  // acquired once: native writes its cache in silent background jobs and Web Audio
  // reads the committed ranges (single download). Waits for missing ranges are
  // published as buffering while the transport stays "playing".
  const NATIVE_SOURCE_READS = true;
  // Native-first playback with a mid-song output handover is off: two independent
  // outputs cannot be sample-aligned, so the handover is audible.
  const NATIVE_FIRST_PLAYBACK = false;
  // Tracks streamed from the network (MP3, or FLAC when native reads are unavailable)
  // are backfilled into the native cache after they have actually been listened to.
  const CACHE_BACKFILL = true, CACHE_BACKFILL_HEARD_SECONDS = 30, CACHE_BACKFILL_BUDGET_MS = 8000;
  // Each native Load flickers Control Center (native writes its idle state). Start
  // background fills only in this window after a track starts, where Control Center
  // is already changing title/artwork, so nothing flickers mid-track.
  const FILL_WINDOW_MS = 20000;
  const log = [], seekReplies = [], managedNativeSeekTokens = new Set(), recoveryKey = 'gapless-mac-reload-v2', gateRecoveryKey = 'gapless-mac-native-output-v1';
  const S = { enabled: true, compatible: false, current: null, scheduled: null, claim: false,
    store: null, phase: 'native', epoch: 0, revision: 0, seekRevision: 0, serial: 0, queueVersion: 0,
    account: '', signature: '', selection: '', token: '', nativePosition: 0, nativeAt: performance.now(), nativePlaying: false,
    gestureAt: -Infinity, recovering: null, unsubscribe: null, starting: false, recoveryConsumed: false,
    nativeGate: null, nativeVolumeDirty: false, volumeLatencyMs: 2, savingConfig: false, lastFallback: null };
  const trace = (event, detail = {}) => {
    log.push({ at: Math.round(performance.now()), event, ...detail }); if (log.length > 180) log.shift();
  };
  const state = () => S.store?.getState();
  function findStore() {
    const root = document.getElementById('root')?._reactRootContainer?._internalRoot?.current;
    const queue = root ? [root] : [];
    for (let i = 0; i < queue.length && i < 5000; i++) {
      const f = queue[i]; if (f.memoizedProps?.store?.getState) return f.memoizedProps.store;
      if (f.child) queue.push(f.child); if (f.sibling) queue.push(f.sibling);
    }
    return null;
  }
  function webpackRequire() {
    if (S.require) return S.require;
    if (!window.webpackJsonp?.push) throw new Error('native-api-unavailable');
    let require; const key = `gapless-mac-${Date.now()}`;
    window.webpackJsonp.push([[key], { [key]: (m, e, r) => { require = r; } }, [[key]]]);
    if (!require?.c || !require?.m) throw new Error('native-api-unavailable');
    return S.require = require;
  }
  function nativeSourceResolver() {
    if (S.resolveNativeSource) return S.resolveNativeSource;
    const isResolver = fn => {
      const code = typeof fn === 'function' ? String(fn) : '';
      return code.includes('requestSoundQuality') && code.includes('getTrackFromCacheFast') && code.includes('isNextTrack');
    };
    const r = webpackRequire();
    let resolver = r.c[100]?.exports?.f;
    if (!isResolver(resolver)) {
      for (const mod of Object.values(r.c)) {
        try {
          const exp = mod?.exports;
          if (!exp || typeof exp !== 'object') continue;
          const found = Object.values(exp).find(isResolver);
          if (found) { resolver = found; break; }
        } catch {}
      }
    }
    if (!isResolver(resolver)) throw new Error('native-source-selector-unavailable');
    return S.resolveNativeSource = resolver;
  }
  function nativePlayer() {
    if (S.nativePlayer) return S.nativePlayer;
    for (const module of Object.values(webpackRequire().c)) {
      const player = module.exports?.AudioPlayer;
      if (player?.subscribePlayStatus && player?.seek && player?.pause) return S.nativePlayer = player;
    }
    throw new Error('native-player-unavailable');
  }
  function nativeQueueNext(mode, list, current) {
    // Use the client's actual selector for both shuffled and ordered queues.
    const isQueueResolver = fn => {
      const code = typeof fn === 'function' ? String(fn) : '';
      return code.includes('PlayRandom') && code.includes('randomOrder') && code.includes('displayOrder');
    };
    let resolver = S.resolveQueueNext;
    if (!resolver) {
      const r = webpackRequire();
      resolver = r.c[161]?.exports?.a;
      if (!isQueueResolver(resolver)) {
        for (const mod of Object.values(r.c)) {
          try {
            const exp = mod?.exports;
            if (!exp || typeof exp !== 'object') continue;
            const found = Object.values(exp).find(isQueueResolver);
            if (found) { resolver = found; break; }
          } catch {}
        }
      }
      if (isQueueResolver(resolver)) S.resolveQueueNext = resolver;
      else return null;
    }
    const order = mode === 'playRandom' ? 'randomOrder' : 'displayOrder';
    if (list.some(row => !Number.isFinite(row[order]))
      || new Set(list.map(row => row[order])).size !== list.length) return null;
    if ((mode === 'playOrder' || mode === 'playAi')
      && !list.some(row => row[order] > current[order])) return null;
    const selected = resolver(mode, list, current, 1);
    return list.includes(selected) ? selected : null;
  }
  function capabilityCheck() {
    try {
      // Keep the manager visible on newer clients, but only intercept the
      // native protocol/cache format actually verified on this Mac version.
      if (window.APP_CONF?.appver !== '3.1.12' || !state()?.playing || !state()?.playingList) return false;
      if (!['onSeek', 'onPlayState', 'onPlayProgress', 'onEnd'].every(n => bridge.registrations[`audioplayer.${n}`])) return false;
      nativePlayer(); nativeSourceResolver(); return true;
    } catch (error) { trace('capability-fallback', { reason: error.message }); return false; }
  }
  const quality = info => info?.soundQuality || QUALITY[state()?.playing?.resourcePlayingQuality] || info?.level;
  // Gapless takes priority over native-only processing. Keep saved preferences
  // intact for native playback; they must not silently disable the gapless switch.
  const nativeAudioPreferences = s => Object.entries({
    audioEffects: s?.audioEffect?.setting?.isOn || s?.assignedAudioEffect?.isOn
      || s?.assignedAudioEffect?.setting?.isOn || s?.playing?.audioEffect?.isOpen,
    loudness: s?.setting?.loudnessBalance, spatial: s?.setting?.systemSpatialSound,
    enhancement: s?.setting?.systemAudioEnhance, dolby: s?.setting?.listenDolby, fade: s?.setting?.playFade,
    speed: Number(s?.playing?.playingSpeed || 1) !== 1 || Number(s?.playing?.playingSpeedTrack || 1) !== 1,
  }).filter(([, value]) => value).map(([name]) => name);
  const allowed = info => {
    const s = state();
    return !!(S.enabled && S.compatible && s && (!info || (!info.freeTrialInfo
      && (info.audioType === 'track' || localSource.path(info))))
      && !s.playing?.isPlayingVideo && !s.playing?.resourceIsTryType);
  };
  const rowId = row => String(row.resourceId || row.trackId || row.id);
  const rows = () => state()?.playingList?.curPlayingList || [];
  const ref = c => c && ({ id: c.id, level: c.requestedLevel, account: c.account, duration: c.duration, row: c.row });
  const nativePosition = () => Math.max(0, S.nativePosition + (S.nativePlaying ? (performance.now() - S.nativeAt) / 1000 : 0));
  const recentEntries = [];
  const recentLimitCount = 4, recentLimitBytes = 160 * 1024 * 1024;
  const recentRefs = () => recentEntries.map(item => item.ref);
  function clearRecent(predicate = null) {
    for (let i = recentEntries.length - 1; i >= 0; i--) {
      if (predicate && !predicate(recentEntries[i])) continue;
      resources.unpin(recentEntries[i].entry);
      recentEntries.splice(i, 1);
    }
  }
  function evictOldestRecent() {
    const oldest = recentEntries.shift();
    if (!oldest) return false;
    resources.unpin(oldest.entry);
    return true;
  }
  function rememberRecent(c) {
    const entry = c?.entry;
    if (!entry || entry.stream?.error || entry.size > 128 * 1024 * 1024
      || entry.stream && !entry.stream.done && !entry.stream.indexed) return;
    const existing = recentEntries.findIndex(item => item.entry === entry || item.entry.key === entry.key);
    const nextItem = { entry, ref: ref(c) };
    if (existing >= 0) {
      const [found] = recentEntries.splice(existing, 1);
      if (found.entry !== entry) { resources.unpin(found.entry); resources.pin(entry); }
      recentEntries.push(nextItem);
    } else {
      recentEntries.push(nextItem);
      resources.pin(entry);
    }
    let total = recentEntries.reduce((sum, item) => sum + item.entry.size, 0);
    while (recentEntries.length > recentLimitCount || (recentEntries.length > 1 && total > recentLimitBytes)) {
      const evicted = recentEntries.shift();
      total -= evicted.entry.size;
      resources.unpin(evicted.entry);
    }
  }
  async function obtain(request, info) {
    const owner = S.current, epoch = S.epoch;
    for (;;) {
      try { return await resources.obtain(request, info); }
      catch (error) {
        if (error.message !== 'native-only-memory' || !evictOldestRecent()) throw error;
        if (S.current !== owner || S.epoch !== epoch) throw new Error('cancelled');
        resources.resetFailures();
        // Drop the unpinned old entry before retrying inside the same budget.
        resources.retain([request, ref(S.current), nextTrack(), ref(S.scheduled), ...recentRefs()]);
      }
    }
  }
  const nativeCache = globalThis.GaplessNativeCache && new globalThis.GaplessNativeCache({ trace,
    storage: () => {
      const r = webpackRequire();
      const fast = r.c[4]?.exports?.Storage;
      if (typeof fast?.getTrackFromCacheFast === 'function') return fast;
      for (const mod of Object.values(r.c)) {
        try {
          for (const value of [mod?.exports, mod?.exports?.default, mod?.exports?.Storage]) {
            if (typeof value?.getTrackFromCacheFast === 'function') return value;
          }
        } catch {}
      }
      return r(4).Storage;
    }, settings: () => state()?.setting,
    crypto: () => {
      const r = webpackRequire();
      const fast = [139,257,671].map(id => r.c[id]?.exports).find(x => x?.algo?.MD5?.create);
      if (fast) return fast;
      for (const mod of Object.values(r.c)) {
        try {
          for (const value of [mod?.exports, mod?.exports?.default]) {
            if (value?.algo?.MD5?.create && value?.lib?.WordArray?.create) return value;
          }
        } catch {}
      }
      return null;
    } });
  const localSource = new globalThis.GaplessMacLocalSource({
    fs: (method, args, signal) => nativeCache.nativeFs(method, args, signal),
    mount: (path, signal) => nativeCache.wait(betterncm.fs.mountFile(path), signal) });
  const normalizeSource = (info, row) => localSource.path(info) ? localSource.info(info, row) : Promise.resolve(info);
  const nativeSource = nativeCache && new globalThis.GaplessMacNativeSource({ bridge, cache: nativeCache, trace,
    canPark: () => S.enabled && Boolean(S.current?.owns) && ['owned', 'loading', 'claiming'].includes(S.phase),
    valid: source => {
      const c = S.current;
      return !!(c?.owns && !c.transitioning && S.phase !== 'restoring' && allowed(c.info) && source._gpAccount === S.account
        && (String(source.songId) === c.id && source.md5 === (c.info?.md5 || c.entry?.hash)
          || String(source.songId) === nextTrack()?.id || nativeFill.allows(source)));
    },
    ensureGate: async () => {
      const c = S.current, epoch = S.epoch;
      if (!c?.owns || !allowed(c.info)) throw new Error('cancelled');
      if (S.nativeGate?.releasing) await S.nativeGate.releasing;
      if (!validRecovery(c, epoch) || S.phase === 'restoring') throw new Error('cancelled');
      if (!S.nativeGate) await acquireNativeGate(c, epoch, 'native-cache-source');
      await S.nativeGate.ready;
      if (!validRecovery(c, epoch) || S.phase === 'restoring' || !allowed(c.info)) throw new Error('cancelled');
      clearTimeout(S.nativeGate.watchdog);
    },
    refresh: async source => {
      const c = S.current, row = rows().find(item => rowId(item) === String(source.songId));
      if (!row || !c) throw new Error('native-only-cache-source-selection');
      const result = await nativeSourceResolver()({ track: row, requestSoundQuality: c.requestedLevel, isNextTrack: true });
      if (!result?.canPlay || !result.playInfo?.musicurl || result.playInfo.freeTrialInfo)
        throw new Error('native-only-cache-rights');
      return result.playInfo;
    },
    priority: source => String(source.songId) !== S.current?.id ? 30
      : (S.current?.loading || S.current?.streamPreparation?.purpose === 'seek') ? 100 : 60 });
  const resources = new globalThis.GaplessStreamingResources({ trace, boundedIndexed: true,
    indexedReadAheadSeconds: 16,
    getPosition: entry => (S.current?.owns && S.current.entry === entry ? clock.position(S.current) : null),
    openLocalInput: (source, signal) => localSource.open(source, signal),
    readCache: nativeCache && (async (r, source, signal, full) => {
      const canNativeIndex = NATIVE_SOURCE_READS && !full && nativeSource && S.current?.owns && S.phase !== 'restoring'
        && allowed(S.current.info) && source.audioFormat === 'flac' && /^[a-f0-9]{32}$/i.test(source.md5 || '');
      try {
        const complete = await nativeCache.read(r, source, signal, full);
        if (complete) return complete;
      } catch (error) {
        // The shared 8 s deadline can expire during this complete-cache probe; for a
        // native-eligible FLAC that is a timeout, so do not let it unlock a CDN download.
        if (canNativeIndex && signal?.reason === 'cache-timeout') throw new Error('native-only-cache-read-timeout');
        if (signal?.aborted || error?.message === 'cancelled' || !canNativeIndex) throw error;
        trace('native-cache-complete-fallback', { id: r.id, reason: error?.message || String(error) });
      }
      if (canNativeIndex) return nativeSource.open(r, source, signal);
      if (NATIVE_SOURCE_READS && full && S.current?.owns && source.audioFormat === 'flac')
        throw new Error('native-only-cache-index-unavailable');
      return null;
    }), resolve: async (r, signal) => {
    if (!Object.values(QUALITY).includes(r.level)) throw new Error('native-only-quality');
    if (!r.row || rowId(r.row) !== r.id) throw new Error('native-only-source-selection');
    const result = await nativeSourceResolver()({ track: r.row, requestSoundQuality: r.level, isNextTrack: true });
    if (signal.aborted) throw new Error('cancelled');
    const info = result?.playInfo;
    if (result?.canPlay && localSource.path(info)) {
      const normalized = await localSource.info(info, r.row, signal);
      return { ...normalized, duration: normalized.songDuration / 1000, code: 200 };
    }
    if (!result?.canPlay || !info?.musicurl || info.freeTrialInfo) throw new Error('native-only-rights');
    return { ...info, url: info.musicurl, size: Number(info.fileSize),
      duration: Number(info.songDuration) / 1000, code: 200 };
  }, acceptRate: (r, rate) => {
    const c = S.current;
    return !!c && r.account === S.account && (rate >= 8000 && rate <= 192000);
  } });
  const streamControl = new globalThis.GaplessMacStreamControl(resources);
  const clock = new globalThis.GaplessStreamingClock({ resources, trace, scheduleAheadSeconds: 10,
    onState: (value, failedTrack) => {
      if (failedTrack && failedTrack !== S.current) {
        if (S.scheduled === failedTrack) cancelScheduled();
        trace('candidate-output-cancelled', { reason: value });
        return;
      }
      const c = S.current;
      if (
        value === 'stream-failed' &&
        c?.owns &&
        c === failedTrack &&
        !c.loading &&
        !c.entry?.stream?.error &&
        c.pendingOwnedSeek?.seekRevision === S.seekRevision &&
        c.streamPreparation?.purpose === 'seek'
      ) {
        // The old pre-seek playback buffer drained while an uncached seek is preparing
        // its target range. Silence the drained node without aborting the active seek.
        c.seekDrainedPlaying = true;
        clock.stop(c);
        trace('seek-old-buffer-drained', { id: c.id, target: c.pendingOwnedSeek.target });
        return;
      }
      if (
        value === 'stream-failed' && c?.owns && c === failedTrack && c.entry && !c.loading && !c.transitioning
        && !S.claim && S.phase === 'owned' && !c.entry.stream?.error && !hasActiveSeekFor(c) && bufferUnderrun(c)
      ) return;
      if (c?.owns && c.entry && !c.loading && value !== 'running') void restoreNative(`context-${value}`);
    },
    onEnded: c => { if (S.current === c && c.owns) boundary(c); } });
  // Playback caught up with a still-healthy download. Treat it like a Seek to the
  // current position: stay "playing", show buffering, resume in place when data
  // arrives. Download errors and repeated stalls still fall back to native.
  const UNDERRUN_LIMIT = 3, UNDERRUN_WINDOW_MS = 30000, SEEK_BUFFERING_GRACE_MS = 300;
  function bufferUnderrun(c) {
    if (!c.playing) return false;
    const now = performance.now();
    c.underrunAt = (c.underrunAt || []).filter(at => now - at < UNDERRUN_WINDOW_MS);
    if (c.underrunAt.length >= UNDERRUN_LIMIT) {
      trace('underrun-limit', { id: c.id, count: c.underrunAt.length });
      return false;
    }
    c.underrunAt.push(now);
    const at = clock.position(c);
    c.carriedSeekPlay = { pauseRevision: c.pauseRevision || 0 };
    trace('underrun-buffering', { id: c.id, position: at });
    void seekOwned(c, at, `${c.id}|seek|underrun-${S.seekRevision + 1}`).then(() => {
      if (S.current === c && c.owns) progress(c, true);
    }).catch(error => trace('underrun-recovery-failed', { id: c.id, reason: error?.message || String(error) }));
    return true;
  }
  const fillSnapshot = () => ({ owner: S.current, entry: S.current?.entry, account: S.account,
    quality: S.current?.requestedLevel, position: S.current?.owns ? clock.position(S.current) : 0,
    // The scheduled gapless successor: filling it now keeps the transition and its
    // whole playback free of native Loads.
    next: S.scheduled?.entry || null });
  // The native lane positions by absolute byte offsets: FLAC uses its seek table;
  // MP3 derives one from the demuxer's frame/TOC seek plan. Claimed offsets are
  // padded upward so a selected point always starts at or before the cache gap.
  const backfillPoints = entry => {
    const stream = entry?.stream;
    if (Array.isArray(stream?.seekPoints) && stream.seekPoints.length) return stream.seekPoints;
    if (typeof stream?.byteAt !== 'function') return null;
    if (stream.backfillPoints !== undefined) return stream.backfillPoints;
    const rate = entry.spec?.rate, size = Number(entry.source?.size), duration = Number(entry.duration);
    const points = [];
    if (Number.isSafeInteger(rate) && rate > 0 && Number.isSafeInteger(size) && size > 0 && duration > 1) {
      const pad = 8192 + Math.round(size * 0.005);
      for (let t = 1; t < duration; t++) {
        const at = stream.byteAt(t);
        if (!Number.isSafeInteger(at) || at < 0) { points.length = 0; break; }
        const offset = Math.min(size - 1, at + pad), sample = Math.round(t * rate), last = points.at(-1);
        if (!last || (offset > last.offset && sample > last.sample)) points.push({ sample, offset });
      }
    }
    return (stream.backfillPoints = points.length ? points : null);
  };
  const backfillEligible = (entry, owner) => {
    if (!CACHE_BACKFILL || !entry || entry.source?.localKey) return false;
    if (entry.origin !== 'network' && entry.origin !== 'native-source') return false;
    if (!/^[a-f0-9]{32}$/i.test(entry.source?.md5 || '') || !backfillPoints(entry)) return false;
    if (!owner) return true;
    if (owner.entry !== entry) return false;
    // Native-source entries are already being written by native; filling their
    // remaining gaps is not a second download, so keep the original eager fill.
    if (entry.origin === 'native-source') return true;
    return clock.heard(owner) >= Math.min(CACHE_BACKFILL_HEARD_SECONDS, (owner.duration || 0) * 0.5);
  };
  const nativeFill = new globalThis.GaplessNativeCacheFill({ cache: nativeCache, queue: nativeSource.queue,
    snapshot: fillSnapshot, trace, points: backfillPoints,
    // Playing track: only native-source gaps. A heard network (MP3) track is
    // remembered at its end and filled in the next track's start window instead
    // of at the 30 s mark mid-track.
    eligible: (entry, owner) => owner ? entry?.origin === 'native-source' && backfillEligible(entry, owner)
      : backfillEligible(entry),
    // Only a native-source successor: native is already its source, so no second download.
    nextEligible: entry => entry?.origin === 'native-source' && backfillEligible(entry),
    canStart: snapshot => performance.now() - (snapshot.owner?.fillWindowAt ?? -Infinity) < FILL_WINDOW_MS,
    // A fill job ends early once native has committed the whole file.
    budget: stalls => Math.min(1.5 * CACHE_BACKFILL_BUDGET_MS, CACHE_BACKFILL_BUDGET_MS * 1.25 ** stalls),
    safe: snapshot => {
      const c = snapshot?.owner, entry = snapshot?.entry, p = snapshot?.position;
      // Foreground always wins: never while seeking/dragging or below 6 s of buffer.
      return !!(c?.owns && c.playing && !c.loading && !c.transitioning && !c.streamPreparation && !S.claim
        && S.phase === 'owned' && allowed(c.info) && S.nativeGate && !S.nativeGate.releasing
        && !nativeSource.clearTimers.length && !nativeSource.fault && entry
        && !hasActiveSeekFor(c) && !sliderActiveFor(c)
        && (!entry.stream || entry.stream.done
          || globalThis.GaplessSeekRange.until(entry, Math.floor(p * entry.spec.rate))
            >= Math.min(entry.buffer.length, Math.ceil((p + 6) * entry.spec.rate)))
        && (c.duration - p > 15 || !!S.scheduled?.entry));
    } });
  const rememberForBackfill = c => {
    if (c?.owns && c.entry && backfillEligible(c.entry, c)) nativeFill.remember(c.entry, c.account, c.requestedLevel);
  };
  bridge.cacheClearRequested = async () => {
    clearRecent(); nativeFill.clear(); localSource.clear();
    streamControl.cancel(S.current, 'cache-clear'); cancelScheduled();
    const active = S.current?.owns ? S.current.entry : null;
    resources.retain(active ? [ref(S.current)] : []);
    resources.clearCachedData(active); nativeCache?.clear();
    trace('cache-cleared');
    try { await nativeSource?.beginClear(); }
    catch (error) {
      // A slow auxiliary lane only delays the user's clear. Handing music back
      // to native would not stop that writer, so keep playback where it is.
      trace('native-cache-clear-prepare-failed', { reason: error.message });
    }
  };
  const position = () => S.current?.owns ? clock.position(S.current) : nativePosition();
  const instanceKeyOf = c => c ? `${c.serial || 0}:${S.epoch}:${c.id}` : '';
  const hasActiveSeekFor = c => Boolean(
    c && (c.pendingOwnedSeek?.seekRevision === S.seekRevision || media?.hasPendingSeek?.(instanceKeyOf(c))),
  );
  const isNativeSeekActive = c => Boolean(
    c && !c.owns && (S.phase === 'native' || S.phase === 'warming')
    && c.latestNativeSeek?.seekRevision === S.seekRevision
    && (c.nativeSeekTokens?.size || c.latestNativeSeek.pendingLoad),
  );
  const hasActiveNativeSeekSettle = c => Boolean(
    c && !c.owns && c.nativeSeekSettle
    && c.nativeSeekSettle.seekRevision === S.seekRevision
    && performance.now() < c.nativeSeekSettle.until,
  );
  const isStalePostSeekNativeProgress = (c, reportedPos) => {
    if (!hasActiveNativeSeekSettle(c) || !Number.isFinite(reportedPos)) return false;
    const settle = c.nativeSeekSettle;
    const elapsed = S.nativePlaying ? Math.max(0, (performance.now() - settle.at) / 1000) : 0;
    const expected = settle.target + elapsed;
    return Math.abs(reportedPos - expected) > 1.25;
  };
  const effectiveNativePlaying = c => {
    if (!c || c.owns) return false;
    if (c.userPausedNativeRevision === S.revision) return false;
    if (S.nativePlaying) return true;
    const pauseRev = c.pauseRevision || 0;
    if ((c.awaitingForwardedNativeLoad || c.nativeLoadPlayPending)
      && c.loadIntent && c.pauseAfterClaimRevision !== S.revision) return true;
    if (c.awaitingNativePlayState && c.awaitingNativePlayState.revision === S.revision
      && performance.now() < c.awaitingNativePlayState.until
      && c.pauseAfterClaimRevision !== S.revision) return true;
    if (isNativeSeekActive(c) && c.latestNativeSeek.playing && c.latestNativeSeek.pauseRevision === pauseRev) return true;
    if (hasActiveNativeSeekSettle(c) && c.nativeSeekSettle.playing && c.nativeSeekSettle.pauseRevision === pauseRev) return true;
    return false;
  };
  const resolveForwardedNativeLoad = (c, ok) => {
    const waiters = c?.forwardedLoadWaiters;
    if (!waiters?.length) return;
    c.forwardedLoadWaiters = null;
    for (const resolve of waiters) resolve(ok);
  };
  const effectiveOwnedPlaying = c => !!(
    c?.playing
    || (c?.pendingOwnedSeek?.seekRevision === S.seekRevision && c.pendingOwnedSeek.playing)
    || (hasActiveSeekFor(c) && c?.carriedSeekPlay && c.carriedSeekPlay.pauseRevision === (c.pauseRevision || 0))
    || c?.resumingPlay
    || ((c?.loading || c?.transitioning || c?.awaitingLoadPlay) && c?.loadIntent)
  );
  const latestSeekTarget = c => {
    if (!c) return null;
    if (c.pendingOwnedSeek?.seekRevision === S.seekRevision && Number.isFinite(c.pendingOwnedSeek.target)) {
      return c.pendingOwnedSeek.target;
    }
    if (c.latestNativeSeek?.seekRevision === S.seekRevision && Number.isFinite(c.latestNativeSeek.target)) {
      return c.latestNativeSeek.target;
    }
    if (c.recoverySeekRevision === S.seekRevision && Number.isFinite(c.recoveryPosition)) {
      return c.recoveryPosition;
    }
    return null;
  };
  let sliderInteracting = false, sliderReleaseUntil = 0, sliderInstanceKey = '', sliderDeferred = null, sliderDeferredTimer = null;
  const isProgressSlider = target => {
    const el = target?.nodeType === 1 ? target : target?.parentElement;
    return !!el?.closest?.('[aria-label="\u64ad\u653e\u8fdb\u5ea6\u8c03\u8282"]');
  };
  const cancelSliderDeferredTimer = () => {
    if (sliderDeferredTimer) { clearTimeout(sliderDeferredTimer); sliderDeferredTimer = null; }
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
    sliderDeferred = { instanceKey: instanceKeyOf(c), seekRevision: S.seekRevision };
    if (!sliderInteracting && performance.now() < sliderReleaseUntil) {
      scheduleDeferredSliderFlush();
    }
  };
  const flushDeferredSliderProgress = expected => {
    if (!expected || S.phase === 'restoring') return;
    const c = S.current;
    if (!c || instanceKeyOf(c) !== expected.instanceKey || S.seekRevision !== expected.seekRevision || sliderActiveFor(c)) return;
    if (c.owns && !S.claim) {
      progress(c, true);
      if (!effectiveOwnedPlaying(c)) emitState(c, 2);
    } else if (!c.owns && S.phase === 'native') {
      bridge.emit('audioplayer.onPlayProgress', [c.id, nativePosition().toFixed(3), '1.0000', true]);
      if (!effectiveNativePlaying(c)) emitState(c, 2);
    }
  };
  const endSliderInteraction = () => {
    if (!sliderInteracting) return;
    sliderInteracting = false;
    sliderReleaseUntil = performance.now() + 250;
    if (sliderDeferred) scheduleDeferredSliderFlush();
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
  if (typeof window !== 'undefined') {
    window.addEventListener('pointerdown', e => {
      if (isProgressSlider(e.target) && S.current) {
        cancelSliderDeferredTimer();
        sliderDeferred = null;
        sliderInteracting = true;
        sliderReleaseUntil = 0;
        sliderInstanceKey = instanceKeyOf(S.current);
      }
    }, { capture: true });
    window.addEventListener('pointerup', endSliderInteraction, { capture: true });
    window.addEventListener('pointercancel', endSliderInteraction, { capture: true });
    window.addEventListener('blur', endSliderInteraction);
  }
  const media = globalThis.GaplessMacMediaSession && new globalThis.GaplessMacMediaSession({ trace,
    seek: (id, value, expectedInstance, requestId) => {
      reconcile(); const c = S.current;
      if (!c || c.id !== id) return false;
      if (expectedInstance && instanceKeyOf(c) !== expectedInstance) return false;
      if (c.owns) {
        return seekOwned(c, value, `${id}|seek|system-${S.seekRevision + 1}`, requestId).then(() => {
          if (S.current === c && c.owns) {
            progress(c, true);
            if (!effectiveOwnedPlaying(c)) emitState(c, 2);
          }
        });
      }
      if (S.phase === 'native' || S.phase === 'warming') return seekNativeSystem(c, value);
      return false;
    },
    cancelSeek: (id, expectedInstance, requestId) => {
      const c = S.current;
      if (!c || c.id !== id || (expectedInstance && instanceKeyOf(c) !== expectedInstance)) return;
      if (requestId) {
        if (c.pendingOwnedSeek?.requestId === requestId) {
          if (c.pendingOwnedSeek.playing && c.pendingOwnedSeek.pauseRevision === (c.pauseRevision || 0)) {
            c.carriedSeekPlay = { pauseRevision: c.pauseRevision || 0 };
          }
          S.seekRevision++;
          if (c.streamPreparation?.purpose === 'seek' && c.streamPreparation.requestId === requestId) {
            streamControl.cancel(c, 'superseded');
          }
        }
      } else if (c.streamPreparation?.purpose === 'seek') {
        S.seekRevision++;
        streamControl.cancel(c, 'superseded');
      }
    },
    onSeekStart: expectedInstance => {
      const c = S.current;
      if (!c || (expectedInstance && instanceKeyOf(c) !== expectedInstance)) return;
      if (c.owns) {
        cancelScheduled();
        if (effectiveOwnedPlaying(c)) {
          c.carriedSeekPlay = { pauseRevision: c.pauseRevision || 0 };
        }
      } else if (S.phase === 'native' || S.phase === 'warming') {
        c.seekStableAt = Math.max(c.seekStableAt || 0, performance.now() + 600);
        if (S.starting) S.seekRevision++;
      }
    },
    onSeekIdle: () => {
      if (S.current && !hasActiveSeekFor(S.current)) S.current.carriedSeekPlay = null;
      reconcile();
      scheduleNext();
    },
    transport: (id, action) => {
      reconcile(); const c = S.current;
      if (!c || c.id !== id) return;
      if (S.phase === 'restoring') {
        if (action === 'play' || action === 'pause') {
          const command = action === 'play' ? 'audioplayer.play' : 'audioplayer.pause';
          bridge.handle({ command, params: [c.id, `${c.id}|system-${action}|${S.revision + 1}`], systemMedia: true });
        }
        trace('system-media-control', { id, action, phase: S.phase });
        return;
      }
      if (action === 'nexttrack' || action === 'previoustrack') {
        // Reuse NetEase's queue policy, including manual previous/next in
        // single-track repeat. Do not address the parked native track.
        S.store.dispatch({ type: 'playingList/jump2Track', payload: {
          flag: action === 'nexttrack' ? 1 : -1, type: 'call', triggerScene: 'miniPlayer', assignedResourceId: c.id } });
      } else {
        const effectivePlaying = c.owns ? effectiveOwnedPlaying(c) : effectiveNativePlaying(c);
        if ((action === 'play') !== effectivePlaying) {
          if (c.owns) {
            const command = action === 'play' ? 'audioplayer.play' : 'audioplayer.pause';
            bridge.handle({ command, params: [c.id, `${c.id}|system-${action}|${S.revision + 1}`] });
          } else S.store.dispatch({ type: `playing/${action === 'play' ? 'resume' : 'pause'}`, payload: { triggerScene: 'miniPlayer' } });
        }
      }
      trace('system-media-control', { id, action });
    },
    snapshot: () => {
    const c = S.current;
    const preparing = ['warming', 'pausing'].includes(S.phase) && c?.takeoverPlaying && S.nativePlaying;
    // Once acquired, retain the system session across native fallback and
    // disabling gapless. Chromium teardown disables shared macOS commands;
    // the carrier now mirrors native playback without carrying music.
    if (!c || (!S.enabled && !media?.active)) return { owns: false };
    if (!c.mediaMetadata) {
      const row = c.row || rows().find(r => rowId(r) === c.id);
      if (row) c.mediaMetadata = webpackRequire()(22).e(row);
    }
    const latestPendingSeek = c.pendingOwnedSeek?.seekRevision === S.seekRevision ? c.pendingOwnedSeek : null;
    const nativeSeeking = isNativeSeekActive(c);
    const nativePlayingEffective = effectiveNativePlaying(c);
    return { owns: true,
      controlsReady: S.phase !== 'pausing' && S.phase !== 'restoring',
      transportReady: S.phase !== 'pausing',
      canSeek: Boolean(
        (c.owns && S.phase !== 'pausing' && S.phase !== 'restoring') ||
        (!c.owns && (S.phase === 'native' || S.phase === 'warming') && Number.isFinite(c.duration) && c.duration > 0),
      ),
      instanceKey: instanceKeyOf(c),
      canAcquire: S.enabled && ((c.owns && S.phase !== 'restoring') || preparing),
      seekPending: !!(latestPendingSeek || c.streamPreparation?.purpose === 'seek' || nativeSeeking),
      seekPlaying: c.owns ? Boolean(latestPendingSeek?.playing) : Boolean(nativeSeeking && nativePlayingEffective),
      seekTarget: latestPendingSeek ? latestPendingSeek.target : (nativeSeeking ? c.latestNativeSeek.target : null),
      anchorPosition: S.phase === 'restoring' && Number.isFinite(c.recoveryPosition)
        ? c.recoveryPosition
        : (latestPendingSeek ? latestPendingSeek.target : (nativeSeeking ? c.latestNativeSeek.target : null)),
      id: c.id, playing: S.phase === 'restoring' ? !!c.recoveryPlaying : S.phase === 'pausing' ? !!c.takeoverPlaying
        : c.owns ? effectiveOwnedPlaying(c) : nativePlayingEffective,
      clockRunning: c.owns
        ? Boolean(S.phase === 'owned' && c.playing && c.node)
        : Boolean((S.phase === 'native' || S.phase === 'warming') && S.nativePlaying && !nativeSeeking && !hasActiveNativeSeekSettle(c)),
      duration: c.duration,
      position: c.owns ? clock.position(c) : nativePosition(), revision: S.revision, metadata: c.mediaMetadata };
  } });
  // Native visual effects consume stereo s16le at 48 kHz with millisecond
  // timestamps. This copy is for their existing renderer, never the music graph.
  const hexByte = Array.from({ length: 256 }, (_, value) => value.toString(16).padStart(2, '0'));
  function visualSnapshot() {
    const c = S.current;
    const active = S.enabled && c?.owns && !c.loading && !S.claim && S.phase === 'owned'
      && bridge.audioDataEnabled && !!bridge.registrations['audioplayer.onAudioData'] && !document.hidden;
    // A replaced node may still be waiting in the output pipeline. Do not
    // analyze its new Seek position before those samples reach the device.
    const ready = active && c.playing && c.node && clock.outputTime() >= c.start;
    return { active, playing: !!ready, id: c?.id, serial: c?.serial,
      revision: S.revision, generation: clock.generation, buffer: active ? c.entry?.buffer : null,
      position: active ? clock.outputPosition(c) : 0 };
  }
  const visual = new globalThis.GaplessVisualPCM({ rate: 48000, channels: 2, packetFrames: 400, trace,
    snapshot: visualSnapshot, emit: (bytes, pts) => {
      const encoded = new Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) encoded[i] = hexByte[bytes[i]];
      bridge.emit('audioplayer.onAudioData', [{ data: encoded.join(''), pts }]);
    } });
  const visualRenderHooks = new Map();
  let lastVisualRender = null;
  function visualRenderPosition(fallback) {
    try {
      const s = visualSnapshot();
      if (!s.active) { lastVisualRender = null; return fallback; }
      const same = lastVisualRender?.id === s.id && lastVisualRender.serial === s.serial;
      if (S.current.playing && !s.playing) return same ? lastVisualRender.position : fallback;
      const position = s.position * 1000;
      lastVisualRender = { id: s.id, serial: s.serial, position };
      return position;
    } catch { return fallback; } // A display clock must never interrupt audio.
  }
  function prepareVisualClock() {
    // Keep the original 30 fps renderer and its animation parameters. Only its
    // time argument changes: the 150 ms UI heartbeat is not an audio clock.
    const r = webpackRequire();
    let sdk = r.c[42]?.exports?.b;
    if (typeof sdk?._AERenderMV !== 'function') {
      for (const mod of Object.values(r.c)) {
        try {
          sdk = [mod?.exports, mod?.exports?.b].find(s => typeof s?._AERenderMV === 'function' && typeof s?._AESetAudioData === 'function');
          if (sdk) break;
        } catch {}
      }
    }
    if (!sdk) return;
    for (const [name, index] of [['_AERenderMV', 1], ['_AEWebSetPlaybackPosition', 0]]) {
      const original = sdk[name], previous = visualRenderHooks.get(name);
      if (typeof original !== 'function' || original === previous?.wrapped) continue;
      const wrapped = function (...args) {
        args[index] = visualRenderPosition(args[index]);
        return original.apply(this, args);
      };
      sdk[name] = wrapped; visualRenderHooks.set(name, { sdk, original, wrapped });
    }
  }
  function checkLocalVersion(entry) {
    if (!entry?.source?.localKey) return true;
    if (entry.stream?.error) return false;
    if (performance.now() - (entry.localCheckedAt || -Infinity) < 1000) return true;
    if (!entry.localChecking) {
      entry.localChecking = true;
      void localSource.validate(entry.source).then(() => {
        entry.localCheckedAt = performance.now(); scheduleNext();
      }).catch(() => {
        entry.stream.error = 'local-file-changed';
        if (S.scheduled?.entry === entry) cancelScheduled();
        if (S.current?.owns && S.current.entry === entry) void restoreNative('local-file-changed');
      }).finally(() => { entry.localChecking = false; });
    }
    return false;
  }
  function nextTrack(c = S.current) {
    const s = state(); if (!c || !allowed(c.info)) return null;
    const mode = s.playing.playingMode;
    if (!['playOrder', 'playCycle', 'playOneCycle', 'playRandom', 'playAi'].includes(mode)) return null;
    const list = [...rows()].sort((a, b) => Number(a.displayOrder) - Number(b.displayOrder));
    // Duplicate track IDs cannot be tied to an occurrence by this version's native Load protocol.
    const matches = list.filter(row => rowId(row) === c.id);
    if (matches.length !== 1) return null;
    const row = mode === 'playOneCycle' ? matches[0] : nativeQueueNext(mode, list, matches[0]);
    if (!row || !['track', 'localTrack', 'downloadTrack'].includes(row.resourceType)
      || list.filter(item => rowId(item) === rowId(row)).length !== 1) return null;
    const id = rowId(row), duration = localSource.duration(row) / 1000;
    // Ordering determines the selected occurrence, not its source identity.
    // Renumbering unrelated rows must not revoke an otherwise valid schedule.
    const context = item => [item.resourceId, item.trackId, item.id, item.resourceType,
      item.scene, item.href, item.fromInfo, item.localTrack, item.track];
    let key;
    try { key = JSON.stringify([S.account, c.requestedLevel, context(matches[0]), context(row)]); }
    catch { return null; }
    return { id, level: c.requestedLevel, account: S.account, duration, row, queueVersion: S.queueVersion,
      occurrence: String(row.id), key };
  }
  function cancelScheduled() { clock.stop(S.scheduled); S.scheduled = null; }
  function stopCurrent(reason = 'cancelled') {
    nativeFill.cancel();
    streamControl.cancel(S.current, reason, reason === 'pause');
    cancelScheduled(); clock.stop(S.current);
  }
  function emitState(c, value, token = S.token || c.id) {
    if (value === 2) nativePlayer().isCallPaused = true;
    bridge.emit('audioplayer.onPlayState', [c.id, token, value]);
    media?.sync(true);
  }
  function progress(c, force = false) {
    if (S.current !== c || !c.owns || S.claim || (!c.playing && !force)) return;
    if (sliderActiveFor(c)) {
      if (force) deferSliderProgress(c);
      return;
    }
    if (!force && (c.pendingOwnedSeek || c.streamPreparation?.purpose === 'seek' || seekReplies.length)) return;
    bridge.emit('audioplayer.onPlayProgress', [c.id, clock.position(c).toFixed(3), '1.0000', force]);
    media?.sync(force);
  }
  function boundary(c) {
    if (S.current !== c || !c.owns || c.endSent) return;
    if (hasActiveSeekFor(c)) {
      cancelScheduled();
      if (c.playing) c.carriedSeekPlay = { pauseRevision: c.pauseRevision || 0 };
      return;
    }
    const candidate = S.scheduled;
    c.endSent = true;
    if (candidate && candidate.clockGeneration === clock.generation && candidate.queueVersion === S.queueVersion) {
      rememberRecent(c);
      rememberForBackfill(c);
      clock.stop(c); S.scheduled = null; S.current = candidate; S.claim = true;
      candidate.claimFrom = { id: c.id, info: c.info, requestedLevel: c.requestedLevel };
      S.phase = 'claiming'; candidate.claimAt = performance.now(); candidate.fillWindowAt = candidate.claimAt;
      trace('transition', { from: c.id, to: candidate.id, scheduledGapFrames: Math.round((candidate.start - c.end) * clock.ctx.sampleRate) });
    } else {
      cancelScheduled(); S.claim = false; c.claimFrom = null; c.playing = false; c.loadIntent = true;
      c.transitioning = !!nextTrack() || state()?.playing?.playingMode === 'playRandom'; S.phase = 'owned';
    }
    media?.sync(true);
    bridge.emit('audioplayer.onEnd', [c.id, { code: 0, errorCode: 0, errorString: '', playedTime: clock.heard(c) }]);
  }
  function reconcile() {
    const c = S.current;
    if (c?.owns && c.playing && c.end && clock.ctx?.currentTime >= c.end) boundary(c);
  }
  function updateEnvironment() {
    reconcile();
    const s = state(); if (!s) return;
    if (!S.compatible) {
      S.compatible = capabilityCheck();
      if (S.compatible) { trace('capabilities', { compatible: true }); queueMicrotask(consumeRecovery); }
    }
    const account = String(s.host?.uid || s.user?.profile?.userId || 'anonymous');
    const signature = JSON.stringify([s.playing?.playingMode, rows().map(r => [r.id, rowId(r), r.displayOrder, r.randomOrder])]);
    if (signature !== S.signature) {
      nativeFill.clear();
      S.signature = signature; S.queueVersion++;
      const candidate = S.scheduled, c = S.current, next = nextTrack();
      // Unrelated row updates do not change the audible next occurrence. Keep
      // its already scheduled nodes instead of rebuilding them at the boundary.
      const keep = !!(candidate && c?.owns && account === S.account
        && candidate.selectionKey === next?.key && candidate.clockGeneration === clock.generation
        && !candidate.entry?.stream?.error && clock.matches(candidate.entry)
        && Math.abs(candidate.start - c.end) <= 1 / clock.ctx.sampleRate);
      if (keep) candidate.queueVersion = S.queueVersion;
      else cancelScheduled();
      const keepClaim = !!(S.claim && c?.claimFrom && account === S.account
        && c.selectionKey === nextTrack(c.claimFrom)?.key && !c.entry?.stream?.error
        && c.clockGeneration === clock.generation && clock.matches(c.entry));
      if (keepClaim) c.queueVersion = S.queueVersion;
      trace('queue-changed', { queueVersion: S.queueVersion, scheduledRetained: keep, claimRetained: keepClaim });
      if (S.claim && !keepClaim) void restoreNative('queue-during-claim');
    }
    if (S.account && account !== S.account) { nativeFill.clear(); S.epoch++; resources.resetFailures(); void restoreNative('account-changed'); }
    S.account = account;
    const c = S.current;
    if (c && !c.owns && !c.entry && !c.preparing && !c.blocked && !c.uncachedNative && allowed(c.info)) {
      c.account = account; void prepareCurrent(c);
    }
    const selection = JSON.stringify(s.setting?.quantity || null);
    const selectionChanged = S.selection && selection !== S.selection;
    S.selection = selection;
    if (recentEntries.length) clearRecent(item => item.ref.account !== account || item.ref.level !== c?.requestedLevel || selectionChanged);
    if (c?.owns && (selectionChanged || !allowed(c.info) || c.account !== account)) {
      nativeFill.clear();
      if (selectionChanged) {
        c.restoreSelection = true; c.row ||= rows().find(r => rowId(r) === c.id); resources.resetFailures();
      }
      void restoreNative('native-settings');
    }
    refreshLyrics(c);
  }
  function refreshLyrics(c) {
    if (!c?.needsLyrics || S.current !== c || S.claim || String(state()?.playing?.resourceTrackId) !== c.id) return;
    const s = state();
    if (String(s.playing?.onlineResourceId) !== c.id || !s.playing?.curPlaying || !s.playing?.resourceDuration) return;
    c.needsLyrics = false;
    if (!(s['page:vinylPage']?.pageState === 'opened' || s.setting?.showLyric || s.app?.isMiniMode)) return;
    // Lyrics never drive playback progress; the audio clock is the sole source.
    Promise.resolve(S.store.dispatch({ type: 'async:lyric/fetchLyric', payload: { force: true } }))
      .catch(error => trace('native-lyric-error', { reason: error.message }));
  }
  function answerLoad(msg, c, syncAfter = false) {
    const epoch = S.epoch;
    queueMicrotask(() => {
      if (S.current !== c || S.epoch !== epoch) { bridge.dispatch(msg.seq, [c.id, { code: -1 }]); return; }
      const args = [c.id, { code: 0, duration: c.duration }];
      if (msg.seq) {
        c.sdkLoadPlayPending = true;
        bridge.dispatch(msg.seq, args); bridge.emit('audioplayer.onLoad', args);
        if (c.pendingSdkLoad === msg) c.pendingSdkLoad = null;
        if (syncAfter && c.owns && !S.claim) progress(c, true);
        releaseLoadPlayGuard(c, epoch);
      } else {
        // A saved snapshot has no pending SDK Load. Do not complete an
        // unrelated subscriber or consume the user's first manual Play.
        c.awaitingLoadPlay = false; c.sdkLoadPlayPending = false;
        emitState(c, c.playing ? 1 : 2); progress(c, true);
      }
      c.needsLyrics = true; refreshLyrics(c);
    });
  }
  function releaseLoadPlayGuard(c, epoch) {
    const revision = S.revision;
    // The SDK's Load callback calls Play synchronously. This guard applies to
    // that automatic Play only, never to a later manual resume or async Play.
    setTimeout(() => {
      if (validRecovery(c, epoch) && S.revision === revision) {
        if (c.pauseAfterClaimRevision === revision) c.pauseAfterClaimRevision = null;
        c.nativeLoadPlayPending = false;
        c.sdkLoadPlayPending = false;
        if (c.awaitingLoadPlay) {
          c.awaitingLoadPlay = false;
          media?.sync(true);
        }
      }
    }, 0);
  }
  function answerNativeLoad(msg, c, code) {
    const epoch = S.epoch;
    queueMicrotask(() => {
      if (!validRecovery(c, epoch)) { bridge.dispatch(msg.seq, [c.id, { code: -1 }]); return; }
      const args = [c.id, { code, duration: c.duration }];
      if (!msg.seq) return;
      if (code === 0) c.nativeLoadPlayPending = true;
      bridge.dispatch(msg.seq, args); bridge.emit('audioplayer.onLoad', args);
      if (c.pendingSdkLoad === msg) c.pendingSdkLoad = null;
      releaseLoadPlayGuard(c, epoch);
    });
  }
  function scheduleNext() {
    reconcile(); const c = S.current;
    if (!c?.owns || c.loading || !c.playing || S.claim || S.phase !== 'owned') return;
    if (hasActiveSeekFor(c) || c.streamPreparation?.purpose === 'seek') { cancelScheduled(); return; }
    const next = nextTrack();
    if (S.scheduled && (S.scheduled.selectionKey !== next?.key
      || S.scheduled.clockGeneration !== clock.generation
      || Math.abs(S.scheduled.start - c.end) > 1 / clock.ctx.sampleRate)) cancelScheduled();
    if (!next || S.scheduled) return;
    const entry = resources.lookup(next);
    if ((!entry?.hash && !entry?.source?.localKey) || entry.stream?.error) return;
    if (entry.source.localKey && !checkLocalVersion(entry)) return;
    resources.ensure?.(entry, 0);
    if (!streamControl.ready(entry, 0)) return;
    if (entry.spec.rate !== clock.ctx?.sampleRate) {
      if (c.rateBoundary !== next.key) {
        c.rateBoundary = next.key;
        trace('sample-rate-boundary', { from: c.id, to: next.id,
          currentRate: clock.ctx?.sampleRate, nextRate: entry.spec.rate });
      }
      return;
    }
    if (!clock.matches(entry)) return;
    const lead = c.end - clock.ctx.currentTime;
    if (lead < 0.08) { if (!c.missed) { c.missed = true; trace('missed-schedule', { id: c.id, lead }); } return; }
    const candidate = { id: next.id, requestedLevel: next.level, account: next.account, row: next.row,
      selectionKey: next.key, queueVersion: S.queueVersion, info: null, entry, level: entry.level,
      duration: entry.duration, offset: 0, heard: 0, owns: true, serial: ++S.serial };
    clock.start(candidate, c.end, 0); S.scheduled = candidate;
    trace('scheduled', { from: c.id, to: candidate.id, leadSeconds: lead,
      sourceRate: entry.spec.rate, decodedRate: entry.buffer.sampleRate, contextRate: clock.ctx.sampleRate, scheduledGapFrames: 0 });
  }
  function prefetch() {
    const c = S.current;
    const next = c && !c.blocked
      && ['native', 'owned', 'warming', 'pausing', 'loading'].includes(S.phase) ? nextTrack() : null;
    resources.retain([S.current?.blocked && !S.current.owns ? null : ref(S.current), next, ref(S.scheduled), ...recentRefs()]);
    // Prepare a trusted next source while paused too. While playing, wait until
    // the current track has a healthy 6 s buffer ahead (or nears its end) so
    // next-track preloading does not contend with cold fetches.
    const currentPos = c?.owns ? clock.position(c) : 0;
    const currentBufferedEnough = !c?.owns || !c.playing || !c.entry?.stream || c.entry.stream.done
      || c.duration - currentPos <= 20
      || globalThis.GaplessSeekRange.until(c.entry, Math.floor(currentPos * c.entry.spec.rate))
        >= Math.min(c.entry.buffer.length, Math.ceil((currentPos + 6) * c.entry.spec.rate));
    if (!S.enabled || !c?.entry || !next || ['restoring', 'warming', 'pausing'].includes(S.phase)
      || !currentBufferedEnough
      || resources.lookup(next) || resources.jobs.has(resources.requestKey(next))
      // One attempt per host Load (which resets failures): a mid-song retry after the
      // shared backoff is another auxiliary native Load and Control Center flicker.
      || resources.failures.has(resources.requestKey(next))) return;
    const epoch = S.epoch, queueVersion = S.queueVersion;
    obtain(next).then(() => {
      if (S.epoch === epoch && S.queueVersion === queueVersion) { void takeover(); scheduleNext(); }
    }).catch(error => {
      const key = resources.requestKey(next), failure = resources.failures.get(key);
      if (!failure?.logged && error.message !== 'cancelled') {
        trace('prefetch-fallback', { id: next.id, reason: error.message }); if (failure) failure.logged = true;
      }
    });
  }
  async function prepareLoadPosition(c, epoch) {
    for (;;) {
      const target = c.offset || 0;
      const valid = () => validRecovery(c, epoch) && allowed(c.info) && S.phase !== 'restoring';
      try {
        await streamControl.prepare(c, target, () => valid() && target === (c.offset || 0), { purpose: 'load' });
      } catch (error) {
        if (!error.cancelled || !valid() || (target === (c.offset || 0) && error.kind !== 'cache-clear')) throw error;
        continue;
      }
      if (!valid()) throw globalThis.GaplessMacStreamControl.failure('stale');
      if (target === (c.offset || 0)) return;
    }
  }
  function recordLoadOutput(c) {
    if (!Number.isFinite(c.loadAt)) return;
    const loadAt = c.loadAt; c.loadAt = null;
    c.fillWindowAt = performance.now();
    try {
      trace('web-start', { id: c.id,
        loadToScheduledOutputMs: Math.round(clock.outputWallTime(c.start) - loadAt) });
    } catch { trace('web-start-timing-unavailable', { id: c.id }); }
  }
  async function loadOwned(msg, c) {
    if (c.webLoadRunning) return;
    c.webLoadRunning = true;
    if (msg.command === 'audioplayer.load' && msg.seq) c.pendingSdkLoad = msg;
    const epoch = S.epoch, handoffSeekRev = S.seekRevision, loadAt = performance.now(), timings = {};
    let bufferingSent = false, loadWorkCancelled = false;
    c.loadAt = c.pauseAfterClaimRevision != null || msg.resumeExisting && !c.playing ? null : loadAt;
    try {
      if (msg.resumeExisting) {
        const [count] = await bridge.raw('audioplayer.getPlayedTime', [{ playId: c.id }]);
        if (!validRecovery(c, epoch)) throw new Error('cancelled');
        if (Number(count?.result) === 1) c.heard = Number(count.playedAudioTime) + (c.nativeHeardBase || 0);
      }
      // A native fallback may evict an unpinned entry while c still references
      // it. Reacquire through the resource owner so budget/pins stay accounted.
      const normalized = await normalizeSource(c.info, c.row);
      if (!validRecovery(c, epoch)) throw new Error('cancelled');
      const isLocal = !!localSource.path(c.info);
      const warmEntry = resources.lookup(ref(c), normalized);
      const memoryHit = !!(warmEntry && (warmEntry.origin !== 'native-source' || warmEntry.stream?.done));
      // For uncached online tracks (no complete local .uc! file yet), let NetEase's native
      // C++ engine start playback and write its disk cache at full speed without blind
      // load->seek->stop stalls; tick() upgrades seamlessly via takeover() once complete.
      if (NATIVE_FIRST_PLAYBACK && !memoryHit && !isLocal && nativeCache && !c.restoreSnapshot && !(c.offset > 0 && !msg.resumeExisting)) {
        const checkController = new AbortController();
        const checkTimer = setTimeout(() => checkController.abort(), 1500);
        let diskComplete = false;
        try {
          diskComplete = await nativeCache.hasComplete(ref(c), normalized, checkController.signal);
        } catch {
          diskComplete = false;
        } finally {
          clearTimeout(checkTimer);
        }
        if (!validRecovery(c, epoch) || !allowed(c.info)) throw new Error('cancelled');
        if (!diskComplete && !(c.offset > 0 && !msg.resumeExisting)) {
          try { await nativeSource?.quiesce(); }
          catch (err) { trace('native-source-quiesce-error', { reason: err.message }); }
          if (!validRecovery(c, epoch)) { bridge.dispatch(msg.seq, [c.id, { code: -1 }]); return; }
          await releaseNativeGate().catch(err => trace('native-volume-restore-error', { reason: err.message }));
          if (!validRecovery(c, epoch)) { bridge.dispatch(msg.seq, [c.id, { code: -1 }]); return; }
          await syncNativeVolume().catch(err => trace('native-volume-restore-error', { reason: err.message }));
          if (!validRecovery(c, epoch)) { bridge.dispatch(msg.seq, [c.id, { code: -1 }]); return; }
          await clock.close().catch(err => trace('clock-close-error', { reason: err.message }));
          if (!validRecovery(c, epoch)) { bridge.dispatch(msg.seq, [c.id, { code: -1 }]); return; }
          if (S.nativeVolumeDirty) {
            const vol = clock.volume;
            bridge.callNative('audioplayer.setVolume', ['', '', vol], () => {
              if (clock.volume === vol) S.nativeVolumeDirty = false;
              try { localStorage.removeItem(gateRecoveryKey); } catch { /* Optional crash recovery. */ }
            });
          }
          const handoffSeekTarget = (S.seekRevision !== handoffSeekRev || (!msg.resumeExisting && c.offset > 0))
            ? c.offset : null;
          const explicitPauseDuringLoad = c.pauseAfterClaimRevision === S.revision;
          const pausedResumeCheck = Boolean(msg.resumeExisting && (!c.loadIntent || explicitPauseDuringLoad));
          c.owns = false; c.loading = false; c.loadingResume = false; c.awaitingLoadPlay = false;
          c.transitioning = false; c.blocked = false; c.entry = null; S.phase = 'native';
          c.uncachedNative = true; c.uncachedCheckAt = performance.now() + 2000;
          if (msg.resumeExisting) {
            if (c.pendingSdkLoad === msg) c.pendingSdkLoad = null;
            let seekOk = true;
            if (handoffSeekTarget !== null && Number.isFinite(handoffSeekTarget)) {
              const expectedSeekRev = S.seekRevision + 1;
              seekOk = await seekNativeSystem(c, handoffSeekTarget);
              if (!validRecovery(c, epoch) || c.owns || S.phase !== 'native') {
                bridge.dispatch(msg.seq, [c.id, { code: -1 }]); return;
              }
              if (S.seekRevision !== expectedSeekRev) seekOk = false;
            }
            const pausedAfterSeek = Boolean(pausedResumeCheck || !c.loadIntent || c.pauseAfterClaimRevision === S.revision);
            if (!seekOk || pausedAfterSeek || S.nativePlaying) {
              ack(msg);
              if (!S.nativePlaying) emitState(c, 2, S.token);
            } else {
              c.awaitingNativePlayState = { revision: S.revision, until: performance.now() + 4000 };
              bridge.nativePost({ method: msg.method || 'call', command: msg.command, params: msg.params, seq: msg.seq });
            }
          } else {
            // Keep pendingSdkLoad armed until native audioplayer.onLoad arrives so any
            // Pause before onLoad suppresses the SDK's automatic Load->Play, and a manual
            // Play before onLoad is never swallowed prematurely.
            c.awaitingForwardedNativeLoad = true;
            c.forwardedLoadWaiters = [];
            if (handoffSeekTarget !== null && handoffSeekTarget > 0) {
              c.pendingNativeHandoffSeek = { target: handoffSeekTarget, seekRevision: S.seekRevision, epoch };
              c.latestNativeSeek = {
                token: '',
                seekRevision: S.seekRevision,
                target: handoffSeekTarget,
                playing: Boolean(c.loadIntent && !explicitPauseDuringLoad),
                pauseRevision: c.pauseRevision || 0,
                pendingLoad: true,
              };
            }
            bridge.nativePost({ method: msg.method || 'call', command: msg.command, params: msg.params, seq: msg.seq });
          }
          media?.sync(true);
          trace('uncached-native-first', { id: c.id, level: c.requestedLevel, resumeExisting: !!msg.resumeExisting,
            handoffSeekTarget });
          return;
        }
      }
      if (!msg.resumeExisting && !memoryHit) {
        bridge.emit('audioplayer.onPlayProgress', [c.id, Number(c.offset || 0).toFixed(3), '0.0000', true]);
        bridge.emit('audioplayer.onBuffering', [c.id, 1]);
        bufferingSent = true;
      }
      let stageAt = performance.now();
      c.entry = await obtain(ref(c), normalized);
      timings.sourceMs = Math.round(performance.now() - stageAt);
      if (c.entry.source.localKey) await localSource.validate(c.entry.source);
      else if (!c.entry.hash || c.entry.hash !== Resources.fingerprint(c.info) || c.entry.level !== c.info.level)
        throw new Error('native-only-source-identity');
      if (!validRecovery(c, epoch) || !allowed(c.info)) throw new Error('cancelled');
      c.duration = c.entry.duration; c.level = c.entry.level;
      // Overlap native gate handshake, buffer readiness, and audio output warmup.
      const ensureGate = async () => {
        const started = performance.now();
        if (S.nativeGate?.releasing) await S.nativeGate.releasing;
        if (loadWorkCancelled || !validRecovery(c, epoch) || !allowed(c.info) || S.phase === 'restoring') throw new Error('cancelled');
        if (!S.nativeGate) await acquireNativeGate(c, epoch, 'continuous-web');
        else { S.nativeGate.c = c; S.nativeGate.epoch = epoch; await S.nativeGate.ready; }
        if (loadWorkCancelled || !validRecovery(c, epoch) || !allowed(c.info) || S.phase === 'restoring') throw new Error('cancelled');
        clearTimeout(S.nativeGate?.watchdog);
        timings.gateMs = Math.round(performance.now() - started);
      };
      await Promise.all([
        (async () => {
          await ensureGate();
          const t = performance.now();
          await prepareLoadPosition(c, epoch);
          if (c.entry.source.localKey) await localSource.validate(c.entry.source);
          if (!validRecovery(c, epoch) || !allowed(c.info)) throw new Error('cancelled');
          timings.bufferMs = Math.round(performance.now() - t);
        })(),
        (async () => {
          const t = performance.now();
          await clock.open(c.entry);
          timings.contextMs = Math.round(performance.now() - t);
        })(),
      ]);
      if (!validRecovery(c, epoch) || !allowed(c.info) || S.phase === 'restoring') throw new Error('cancelled');
      // A Seek can arrive while the context/gain handshake is awaiting native.
      // Recheck the latest requested offset before committing any Web output.
      await prepareLoadPosition(c, epoch);
      if (c.entry.source.localKey) await localSource.validate(c.entry.source);
      if (!validRecovery(c, epoch) || !allowed(c.info) || S.phase === 'restoring') throw new Error('cancelled');
      if (!msg.resumeExisting && c.loadIntent && !c.playing) c.awaitingLoadPlay = true;
      clock.setOutput(true); c.loading = false; c.loadingResume = false; c.transitioning = false; c.blocked = false; S.phase = 'owned';
      if (bufferingSent) { bufferingSent = false; bridge.emit('audioplayer.onBuffering', [c.id, 0]); }
      if (c.playing) {
        c.awaitingLoadPlay = false;
        clock.start(c, clock.ctx.currentTime + 0.01, c.offset); recordLoadOutput(c);
      }
      if (msg.resumeExisting) {
        c.awaitingLoadPlay = false;
        ack(msg); emitState(c, c.playing ? 1 : 2, S.token); progress(c, true);
      } else answerLoad(msg, c);
      media?.sync(true); prefetch(); scheduleNext();
      trace('web-loaded', { id: c.id, origin: c.entry.origin, rate: c.entry.spec.rate,
        memoryHit, ...timings, loadMs: Math.round(performance.now() - loadAt) });
    } catch (error) {
      loadWorkCancelled = true;
      // c is the failed/obsolete track object, so stop its private refill even
      // when a newer load has already replaced it. Do this before the recovery
      // validity check; otherwise an abandoned range request can keep running.
      streamControl.cancel(c, 'cancelled');
      if (bufferingSent) {
        bufferingSent = false;
        if (validRecovery(c, epoch)) bridge.emit('audioplayer.onBuffering', [c.id, 0]);
      }
      if (!validRecovery(c, epoch)) { bridge.dispatch(msg.seq, [c.id, { code: -1 }]); return; }
      if (error.message === 'native-only-context-awaiting-gesture' && allowed(c.info)) {
        // A cold autoplay request must not sound natively while Web waits for
        // user activation. Keep the original Load pending and resume on input.
        c.pendingWebLoad = msg; c.awaitingGesture = true;
        trace('web-start-awaiting-gesture', { id: c.id }); return;
      }
      c.loading = false; c.loadingResume = false; c.awaitingLoadPlay = false; c.playing = c.loadIntent;
      trace('web-load-fallback', { id: c.id, reason: error.message });
      // Reuse the exact authorized Native Load, never substitute a lower quality.
      await restoreNative(`web-load-${error.message}`);
      if (validRecovery(c, epoch)) {
        if (msg.resumeExisting) ack(msg);
        else answerNativeLoad(msg, c, c.recoverySucceeded ? 0 : -1);
      }
    } finally { c.webLoadRunning = false; }
  }
  function settlePendingWebLoad(c, code = -1, nativeResult = false) {
    const msg = c?.pendingWebLoad; if (!msg) return;
    c.pendingWebLoad = null; c.awaitingGesture = false;
    if (msg.resumeExisting) ack(msg);
    else if (nativeResult) answerNativeLoad(msg, c, code);
    else bridge.dispatch(msg.seq, [c.id, { code }]);
  }
  async function prepareCurrent(c) {
    if (c.preparing || c.uncachedNative || !S.enabled || c.blocked || !allowed(c.info)) return; c.preparing = true;
    const epoch = S.epoch;
    try {
      const normalized = await normalizeSource(c.info, c.row);
      if (!validRecovery(c, epoch)) return;
      const isLocal = !!localSource.path(c.info);
      const warmEntry = resources.lookup(ref(c), normalized);
      const memoryHit = !!(warmEntry && (warmEntry.origin !== 'native-source' || warmEntry.stream?.done));
      if (NATIVE_FIRST_PLAYBACK && !memoryHit && !isLocal && nativeCache) {
        const checkController = new AbortController();
        const checkTimer = setTimeout(() => checkController.abort(), 1500);
        let diskComplete = false;
        try {
          diskComplete = await nativeCache.hasComplete(ref(c), normalized, checkController.signal);
        } catch {
          diskComplete = false;
        } finally {
          clearTimeout(checkTimer);
        }
        if (!validRecovery(c, epoch) || !allowed(c.info) || c.blocked || c.owns) return;
        if (!diskComplete) {
          c.uncachedNative = true;
          c.uncachedCheckAt = performance.now() + 2000;
          return;
        }
      }
      const entry = await obtain(ref(c), normalized);
      if (S.current !== c || S.epoch !== epoch || !allowed(c.info) || c.blocked) return;
      c.entry = entry; c.duration = entry.duration; c.level = entry.level;
      await takeover(); prefetch();
    } catch (error) {
      const failure = resources.failures.get(resources.requestKey(ref(c)));
      if (failure?.permanent) c.blocked = true;
      if (S.current === c && error.message !== 'cancelled' && !failure?.logged) {
        trace('native-fallback', { id: c.id, reason: error.message }); if (failure) failure.logged = true;
      }
    }
    finally { c.preparing = false; }
  }
  async function eventCall(command, params, event, predicate, timeout = 5000) {
    const waiter = bridge.waitNative(event, predicate, timeout);
    // Attach both rejection handlers before issuing the call to avoid orphaned event promises.
    try { const results = await Promise.all([bridge.raw(command, params, timeout), waiter.promise]); return results[1]; }
    finally { waiter.cancel(); }
  }
  async function waitUntil(wallTime, valid) {
    while (performance.now() < wallTime) {
      if (!valid()) throw new Error('handoff-cancelled');
      await new Promise(resolve => setTimeout(resolve, Math.min(10, Math.max(1, wallTime - performance.now()))));
    }
    if (!valid()) throw new Error('handoff-cancelled');
  }
  const nativeClockPosition = c => {
    const n = c.nativeClock;
    return n ? n.position + (n.playing ? Math.max(0, performance.now() - n.at) / 1000 : 0) : NaN;
  };
  async function readNativeClock(c) {
    const [count] = await bridge.raw('audioplayer.getPlayedTime', [{ playId: c.id }]);
    if (Number(count?.result) !== 1 || !Number.isFinite(Number(count.playedAudioTime)))
      throw new Error('native-listening-time-unavailable');
    const at = performance.now();
    // Progress delivery and the listened-frame counter are quantized. Fit the
    // continuous segment from several reports instead of snapping Web to the
    // phase of whichever report happened to arrive immediately before the cut.
    const reports = (c.nativeReports || []).filter(x => at - x.at < 1500);
    if (reports.length < 3) throw new Error('native-to-web-clock-not-stable');
    const offsets = reports.map(x => x.position - x.at / 1000).sort((a,b) => a-b);
    const offset = offsets[Math.floor(offsets.length / 2)];
    const deviations = offsets.map(x => Math.abs(x-offset)).sort((a,b) => a-b);
    if (deviations[Math.floor(deviations.length / 2)] > 0.015) throw new Error('native-to-web-clock-not-stable');
    return { count, at, position: at / 1000 + offset };
  }
  function primeNativeBridge(c, reading) {
    // Starting at currentTime can miss a render callback already in flight.
    // Schedule ahead, and advance the source offset to that future output time.
    const at = clock.ctx.currentTime + 0.08;
    const offset = reading.position + (clock.outputWallTime(at) - reading.at) / 1000;
    if (offset >= c.duration - 0.15) throw new Error('native-to-web-too-late');
    clock.start(c, at, offset);
  }
  function nativeOutputControlLead() {
    // Native gain selects PCM at the host mixer, not at the later device
    // timestamp. On this supported client a render buffer separates the two;
    // audio capture verified that using only RPC latency leaves a ~22 ms gap.
    const latency = Number(clock.ctx?.baseLatency);
    if (!(latency > 0 && latency <= 0.1)) throw new Error('native-output-control-latency-unavailable');
    return latency * 1000 + S.volumeLatencyMs;
  }
  async function takeover() {
    const c = S.current;
    if (!c?.entry) return;
    const remaining = c.duration - nativePosition();
    if (c.blocked || c.owns || c.awaitingGesture
      || !S.nativePlaying || !allowed(c.info) || c.nativeSeekTokens?.size
      || hasActiveNativeSeekSettle(c)
      || media?.hasPendingSeek?.(instanceKeyOf(c))
      || performance.now() < Math.max(c.seekStableAt || 0, c.bridgeNotBefore || 0)
      || S.starting || S.phase !== 'native' || remaining < 0.5) return;
    const epoch = S.epoch, revision = S.revision, seekRevision = S.seekRevision, queueVersion = S.queueVersion;
    const valid = () => S.current === c && S.epoch === epoch && S.revision === revision
      && S.seekRevision === seekRevision && !c.nativeSeekTokens?.size
      && !media?.hasPendingSeek?.(instanceKeyOf(c))
      && S.queueVersion === queueVersion && allowed(c.info) && !c.blocked;
    S.starting = true; c.takeoverPlaying = true;
    let pauseIssued = false;
    try {
      await streamControl.prepare(c, nativePosition(), valid, { purpose: 'takeover', ahead: 3 });
      await clock.open(c.entry);
      if (!valid() || !S.nativePlaying || c.duration - nativePosition() < 0.3) return;
      S.phase = 'warming';
      await media?.prepare();
      if (!valid() || !S.nativePlaying) return;
      // Render silently ahead of the output device while native remains audible.
      // Compensate the render/output delay, rather than replaying the old position.
      clock.setOutput(false);
      const outputDelay = Math.max(0, clock.ctx.currentTime - clock.outputTime());
      let reading = await readNativeClock(c);
      if (!valid() || !S.nativePlaying) return;
      primeNativeBridge(c, reading);
      c.nativeReady = true;
      const warmUntil = clock.outputWallTime(c.start + 0.04);
      await waitUntil(warmUntil, () => valid() && S.nativePlaying);
      reading = await readNativeClock(c);
      if (!valid() || !S.nativePlaying) return;
      let error = reading.position - clock.outputPosition(c);
      if (Math.abs(error) > 0.004) {
        // A late native progress report can change the clock estimate. Re-prime
        // silently once; do not stop the native music to perform this correction.
        primeNativeBridge(c, reading);
        await waitUntil(clock.outputWallTime(c.start + 0.04), () => valid() && S.nativePlaying);
        reading = await readNativeClock(c);
        if (!valid() || !S.nativePlaying) return;
        error = reading.position - clock.outputPosition(c);
      }
      if (Math.abs(error) > ALIGN_TOLERANCE) throw new Error('native-to-web-not-aligned');
      const nativeTime = reading.count, nativeReadAt = reading.at;
      if (!valid() || !S.nativePlaying) return;
      if (Number(nativeTime?.result) !== 1 || !Number.isFinite(Number(nativeTime.playedAudioTime))) throw new Error('native-listening-time-unavailable');
      const cutAt = clock.ctx.currentTime + 0.04;
      const cutWall = clock.outputWallTime(cutAt);
      clock.setOutput(true, cutAt);
      const controlLeadMs = nativeOutputControlLead();
      await waitUntil(cutWall - controlLeadMs, () => valid() && S.nativePlaying);
      S.phase = 'pausing';
      // Native pause acknowledges before its fade has finished. Select Web
      // output first; park native while muted so that fade cannot mix with Web.
      await acquireNativeGate(c, epoch, 'takeover');
      if (!valid() || !c.takeoverPlaying) return;
      pauseIssued = true;
      const started = performance.now(), token = `${c.id}|pause|gapless-${epoch}`;
      await eventCall('audioplayer.pause', [c.id, token], 'audioplayer.onPlayState',
        a => String(a[0]) === c.id && a[1] === token && Number(a[2]) === 2);
      const pausedAt = bridge.eventAt['audioplayer.onPlayState'];
      if (!valid() || !c.takeoverPlaying) return;
      if (S.nativeGate?.c !== c || S.nativeGate.epoch !== epoch) throw new Error('native-takeover-gate-lost');
      c.heard = Number(nativeTime.playedAudioTime) + (c.nativeHeardBase || 0)
        + Math.max(0, (performance.now() - nativeReadAt) / 1000) - Math.max(0, clock.ctx.currentTime - c.start);
      c.owns = true; S.phase = 'owned';
      // Keep the parked backend muted throughout Web playback. Restoring gain
      // on its pause acknowledgement would revive residual native output.
      clearTimeout(S.nativeGate?.watchdog);
      S.token = `${c.id}|resume|gapless-${epoch}`;
      emitState(c, 1); bridge.emit('audioplayer.onBuffering', [c.id, 0]);
      trace('takeover', { id: c.id, position: clock.outputPosition(c), remainingSeconds: c.duration - clock.outputPosition(c),
        alignmentErrorMs: error * 1000, outputDelayMs: outputDelay * 1000, pauseAcknowledged: true,
        nativeOutputControlLeadMs: controlLeadMs, pauseAcknowledgementMs: pausedAt - started,
        switchTimingErrorMs: pausedAt - cutWall });
      scheduleNext();
    } catch (error) {
      if (validRecovery(c, epoch)) {
        if (error.message === 'native-only-context-awaiting-gesture') {
          c.awaitingGesture = true; trace('awaiting-gesture', { id: c.id });
        } else if (error.message !== 'handoff-cancelled') {
          c.bridgeNotBefore = performance.now() + 1000;
          trace('takeover-fallback', { id: c.id, reason: error.message });
        }
      }
    } finally {
      if (validRecovery(c, epoch) && !c.owns) {
        clock.setOutput(false); clock.stop(c);
        while (c.takeoverSeek) {
          const pending = c.takeoverSeek; await pending;
          if (c.takeoverSeek === pending) c.takeoverSeek = null;
        }
        if (validRecovery(c, epoch)) {
          S.phase = 'native';
          await releaseNativeGate().catch(error => trace('native-volume-restore-error', { reason: error.message }));
          if (pauseIssued && c.takeoverPlaying) await bridge.raw('audioplayer.play',
            [c.id, `${c.id}|resume|cancelled-takeover-${epoch}`]).catch(() => {});
        }
      }
      try {
        if (S.nativeGate?.c === c && !c.owns)
          await releaseNativeGate().catch(error => trace('native-volume-restore-error', { reason: error.message }));
        // Failed/cancelled prewarming must not leave a silent output device
        // running throughout native playback. Keep starting locked until close.
        if (!S.current?.owns) { await clock.close(); media?.sync(true); }
      } catch (error) {
        trace('takeover-cleanup-error', { id: c.id, reason: error.message });
      } finally { S.starting = false; }
    }
  }
  function validRecovery(c, epoch) { return S.current === c && S.epoch === epoch; }
  async function releaseNativeGate() {
    const gate = S.nativeGate;
    if (!gate) return;
    if (gate.releasing) return gate.releasing;
    clearTimeout(gate.watchdog);
    gate.releasing = (async () => {
      let confirmed = false;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const volume = clock.volume, started = performance.now();
          await bridge.raw('audioplayer.setVolume', ['', '', volume], 1500);
          S.volumeLatencyMs = Math.max(0, Math.min(30, performance.now() - started));
          if (volume === clock.volume) { confirmed = true; break; }
        }
      } finally {
        if (S.nativeGate === gate) S.nativeGate = null;
        if (confirmed) {
          S.nativeVolumeDirty = false;
          try { localStorage.removeItem(gateRecoveryKey); } catch { /* Optional crash recovery. */ }
        } else {
          // An acknowledgement failure must not keep intercepting user volume.
          // Reissue the original gain and retain the crash journal until it succeeds.
          S.nativeVolumeDirty = false;
          bridge.callNative('audioplayer.setVolume', ['', '', clock.volume], () => {
            try { localStorage.removeItem(gateRecoveryKey); } catch { /* Optional crash recovery. */ }
          });
        }
      }
    })();
    return gate.releasing;
  }
  async function syncNativeVolume() {
    if (!S.nativeVolumeDirty || S.nativeGate) return;
    let confirmed = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const volume = clock.volume;
      await bridge.raw('audioplayer.setVolume', ['', '', volume], 1500);
      if (volume === clock.volume) { confirmed = true; break; }
    }
    S.nativeVolumeDirty = false;
    if (confirmed) {
      try { localStorage.removeItem(gateRecoveryKey); } catch { /* Optional crash recovery. */ }
    } else {
      bridge.callNative('audioplayer.setVolume', ['', '', clock.volume], () => {
        try { localStorage.removeItem(gateRecoveryKey); } catch { /* Optional crash recovery. */ }
      });
    }
  }
  async function acquireNativeGate(c, epoch, purpose = 'handoff') {
    if (S.nativeGate) throw new Error('native-output-gate-busy');
    const gate = S.nativeGate = { c, epoch, purpose };
    try { localStorage.setItem(gateRecoveryKey, String(clock.volume)); } catch { /* Navigation also restores gain. */ }
    // This is an output selector, not a new volume setting: user volume is
    // retained in clock.volume and restored on every success/cancel/error path.
    gate.watchdog = setTimeout(() => {
      if (S.nativeGate !== gate) return;
      if (validRecovery(gate.c, gate.epoch) && gate.c.owns) void restoreNative('native-gate-timeout');
      else void releaseNativeGate().catch(error => trace('native-volume-restore-error', { reason: error.message }));
    }, 3000);
    gate.ready = bridge.raw('audioplayer.setVolume', ['', '', 0]);
    await gate.ready;
  }
  async function restoreNative(reason, playIntent, seekTarget) {
    clearRecent(); nativeFill.clear();
    reconcile(); const c = S.current;
    if (!c?.owns) return S.recovering;
    if (S.phase === 'restoring') return S.recovering;
    const latestOwned = c.pendingOwnedSeek?.seekRevision === S.seekRevision ? c.pendingOwnedSeek : null;
    const requested = seekTarget ?? latestOwned?.target;
    const audiblePosition = () => {
      try { return clock.outputPosition(c); }
      catch { return clock.position(c); }
    };
    const epoch = S.epoch, target = Number.isFinite(requested)
      ? Math.max(0, Math.min(c.duration - 0.001, requested)) : audiblePosition();
    let desired = playIntent ?? (c.playing || !!c.resumingPlay || !!latestOwned?.playing);
    c.carriedSeekPlay = null;
    c.seekDrainedPlaying = false;
    c.recoveryRevision = S.revision;
    c.recoverySeekRevision = S.seekRevision;
    c.recoveryPosition = target; c.recoveryPlaying = desired; c.recoveryHeard = clock.heard(c);
    S.lastFallback = { at: Math.round(performance.now()), id: c.id,
      reason: /^[a-z0-9-]+$/.test(reason) ? reason : 'source-error', position: target,
      next: S.scheduled?.id || nextTrack()?.id || null, sourceRate: c.entry?.spec.rate,
      streamError: c.entry?.stream?.error || null };
    c.recoverySucceeded = false; c.blocked = true; c.loading = false; c.resumingPlay = false; c.awaitingLoadPlay = false; S.claim = false;
    S.phase = 'restoring'; stopCurrent(); visual.stop(); trace('restore-start', { id: c.id, reason, position: target });
    // Native takes output back: give its mini player the latest held track info.
    replayNowPlaying();
    const run = async () => {
      try {
        try { await nativeSource?.quiesce(); }
        catch (error) { trace('native-source-quiesce-error', { reason: error.message }); }
        if (!validRecovery(c, epoch)) return;
        await releaseNativeGate();
        if (!validRecovery(c, epoch)) return;
        await syncNativeVolume().catch(err => trace('native-volume-restore-error', { reason: err.message }));
        if (!validRecovery(c, epoch)) return;
        // The SDK's play workflow installs an onLoad auto-play callback. A raw
        // load does not; its first Play may be real user intent.
        // Direct startup restoration may precede the SDK's first Load, which
        // is also when it registers onLoad. Reconstruct through the SDK when
        // the current row already matches; otherwise use its selection flow.
        // An intercepted SDK Load still owns the client's Load subscriber.
        // Calling SDK play again would overwrite it, leaving the original
        // model workflow (and its progress loading gate) pending forever.
        // Reuse that exact authorized payload and complete the original Load
        // once native transport has restored the latest playback intent.
        const pendingSdkLoad = !!c.pendingSdkLoad;
        if (pendingSdkLoad && !c.info) throw new Error('native-recovery-pending-load-info-unavailable');
        const needsSelection = !pendingSdkLoad
          && (!c.info || c.restoreSelection || !bridge.registrations['audioplayer.onLoad']);
        trace('recovery-load-route', { id: c.id, pendingSdkLoad, sdkSelection: needsSelection });
        c.recoverySelecting = !!needsSelection;
        // Native local Load may notify again after the reconstruction RPC has
        // settled. Those replies still belong to recovery, not a new SDK Play.
        c.suppressRecoveryLoad = !needsSelection;
        c.ignoreSelectionPlay = !!needsSelection;
        if (needsSelection) {
          if (!c.row || (rows().length && rows().filter(r => rowId(r) === c.id).length !== 1)) throw new Error('native-recovery-selection-unavailable');
          const loaded = bridge.waitNative('audioplayer.onLoad', a => String(a[0]) === c.id && Number(a[1]?.code) === 0, 8000);
          const completed = loaded.promise;
          try {
            if (String(state()?.playing?.curPlaying?.resourceId) === c.id) {
              const player = nativePlayer(), code = String(player.play || '');
              if (!c.info || !code.includes('overwriteRegisterCall') || !code.includes('audioplayer.load'))
                throw new Error('native-recovery-sdk-load-unavailable');
              // Reconstruct only the same track's backend. The model's same-row
              // selection shortcuts to Resume; force-selection instead publishes
              // a late Playing state and its saved Seek after recovery finishes.
              c.recoverySdkLoad = true;
              c.ignoreSelectionPlay = false;
              await Promise.all([completed, player.play({ ...c.info, songId: c.id })]);
            } else {
              S.store.dispatch({ type: 'playing/playOneTrackInPlayingList', payload: {
                item: c.row, switchType: 'call', flag: 1, triggerScene: 'playingList' } });
              await completed;
            }
          } finally { loaded.cancel(); }
          c.info = bridge.loads.get(c.id);
          if (!c.info) throw new Error('native-recovery-info-unavailable');
        } else {
          await eventCall('audioplayer.load', [c.id, c.info], 'audioplayer.onLoad', a => String(a[0]) === c.id && Number(a[1]?.code) === 0);
        }
        if (!validRecovery(c, epoch)) return;
        c.restoreSelection = false;
        // Stop the native load workflow first; then seek; only then restore the latest transport intent.
        let token = `${c.id}|pause|restore-${epoch}`;
        // NetEase acknowledges pause by RPC; a freshly loaded, already paused backend emits no new state event.
        await bridge.raw('audioplayer.pause', [c.id, token]);
        if (!validRecovery(c, epoch)) return;
        let settled = false;
        for (let attempt = 0; attempt < 8 && !settled; attempt++) {
          const revision = S.revision;
          token = `${c.id}|seek|restore-${epoch}-${attempt}`;
          await eventCall('audioplayer.seek', [c.id, token, c.recoveryPosition], 'audioplayer.onSeek', a => String(a[0]) === c.id && a[1] === token && Number(a[2]) === 0);
          if (!validRecovery(c, epoch)) return;
          if (S.revision !== revision) continue;
          await syncNativeVolume().catch(err => trace('native-volume-restore-error', { reason: err.message }));
          if (!validRecovery(c, epoch)) return;
          if (S.revision !== revision) continue;
          desired = c.recoveryPlaying;
          token = `${c.id}|${desired ? 'resume' : 'pause'}|restore-${epoch}-${attempt}`;
          if (desired) await eventCall('audioplayer.play', [c.id, token], 'audioplayer.onPlayState', a => String(a[0]) === c.id && a[1] === token && Number(a[2]) === 1);
          else await bridge.raw('audioplayer.pause', [c.id, token]);
          if (!validRecovery(c, epoch)) return;
          settled = S.revision === revision;
        }
        if (!settled) throw new Error('native-recovery-controls-busy');
        if (S.nativeVolumeDirty) {
          const vol = clock.volume;
          bridge.callNative('audioplayer.setVolume', ['', '', vol], () => {
            if (clock.volume === vol) S.nativeVolumeDirty = false;
            try { localStorage.removeItem(gateRecoveryKey); } catch { /* Optional crash recovery. */ }
          });
        }
        stopCurrent(); c.owns = false; c.bridgeSide = null; c.nativeSegment = null; S.phase = 'native';
        S.nativePosition = c.recoveryPosition; S.nativeAt = performance.now(); S.nativePlaying = desired;
        c.suppressPausedNativeProgress = !desired;
        c.recoverySucceeded = true;
        c.nativeHeardBase = c.recoveryHeard;
        if (c.recoveryPosition > 0) {
          c.nativeSeekSettle = {
            target: c.recoveryPosition,
            at: performance.now(),
            until: performance.now() + 1500,
            seekRevision: S.seekRevision,
            playing: Boolean(desired),
            pauseRevision: c.pauseRevision || 0,
          };
        }
        if (!validRecovery(c, epoch)) return;
        if (sliderActiveFor(c)) deferSliderProgress(c);
        else bridge.emit('audioplayer.onPlayProgress', [c.id, c.recoveryPosition.toFixed(3), '1.0000', true]);
        emitState(c, desired ? 1 : 2, token);
        media?.sync(true);
        trace('restored-native', { id: c.id, reason, position: c.recoveryPosition, playing: desired, confirmed: true });
        if (reason === 'page-reload' && S.enabled) {
          c.blocked = false; c.requestedLevel = quality(c.info); void prepareCurrent(c);
        }
      } catch (error) {
        if (!validRecovery(c, epoch)) return;
        stopCurrent();
        await releaseNativeGate().catch(err => trace('native-volume-restore-error', { reason: err.message }));
        if (!validRecovery(c, epoch)) return;
        let fallbackPosition, fallbackRevision;
        // A timeout does not prove the old native instance is gone. Seek that
        // same ID before restoring transport, while recovery events are still
        // isolated from SDK Seek listeners. New controls supersede this target.
        for (let attempt = 0; attempt < 3; attempt++) {
          const revision = S.revision, target = c.recoveryPosition;
          if (!Number.isFinite(target) || target <= 0) break;
          try {
            const mark = `${c.id}|seek|restore-${epoch}-fallback-${attempt}`;
            const result = await eventCall('audioplayer.seek', [c.id, mark, target], 'audioplayer.onSeek',
              a => String(a[0]) === c.id && a[1] === mark);
            if (!validRecovery(c, epoch)) return;
            if (Number(result[2]) !== 0) break;
            if (S.revision === revision) { fallbackPosition = Number(result[3]); fallbackRevision = revision; break; }
          } catch { break; }
        }
        if (!validRecovery(c, epoch)) return;
        if (S.nativeVolumeDirty) {
          const vol = clock.volume;
          bridge.callNative('audioplayer.setVolume', ['', '', vol], () => {
            if (clock.volume === vol) S.nativeVolumeDirty = false;
            try { localStorage.removeItem(gateRecoveryKey); } catch { /* Optional crash recovery. */ }
          });
        }
        c.owns = false; S.phase = 'native';
        if (Number.isFinite(fallbackPosition) && S.revision === fallbackRevision) {
          S.nativePosition = fallbackPosition; S.nativeAt = performance.now();
        }
        // Even a failed seek/load acknowledgement must leave the real backend in an explicit state.
        desired = c.recoveryPlaying;
        await bridge.raw(`audioplayer.${desired ? 'play' : 'pause'}`, [c.id, `${c.id}|${desired ? 'resume' : 'pause'}|recovery-fallback-${epoch}`]).catch(() => {});
        const canRestorePausedSelection = () => validRecovery(c, epoch) && !c.recoveryPlaying && !S.nativePlaying
          && S.revision === c.recoveryRevision && c.recoverySelecting && !c.recoverySdkLoad && c.row;
        if (canRestorePausedSelection()) {
          // A failed model selection can leave its loading action pending even
          // though native audio is paused. Use the client's own paused restore
          // workflow; do not patch its loading flag or stop the real backend.
          try {
            await S.store.dispatch({ type: 'playing/stop', payload: {
              nativePlayerStop: false, reason: 'call', nativePlayId: c.id, triggerScene: 'native' } });
            if (canRestorePausedSelection()) {
              await S.store.dispatch({ type: 'playing/setPlaying', payload: {
                trackIn: c.row, playingState: 1, noAddToHistory: true, fromType: 'restore', triggerScene: 'native' } });
              trace('native-paused-selection-restored', { id: c.id });
            }
          } catch { trace('native-paused-selection-restore-error', { id: c.id }); }
        }
        if (validRecovery(c, epoch) && Number.isFinite(fallbackPosition) && S.revision === fallbackRevision) {
          if (sliderActiveFor(c)) deferSliderProgress(c);
          else bridge.emit('audioplayer.onPlayProgress', [c.id, fallbackPosition, 1, true]);
        }
        trace('recovery-error', { id: c.id, reason: error.message, nativeFallbackIssued: true });
      } finally {
        // A late/duplicate callback from this SDK-only reconstruction cannot
        // auto-play after success or timeout. A new real Load clears the flag.
        if (c.recoverySdkLoad) c.suppressRecoveryLoad = true;
        c.recoverySelecting = false;
        c.recoverySdkLoad = false;
        c.ignoreSelectionPlay = false;
        if (S.nativeGate?.c === c && (!validRecovery(c, epoch) || !c.owns)) {
          await releaseNativeGate().catch(err => trace('native-volume-restore-error', { reason: err.message }));
        }
        if (validRecovery(c, epoch)) {
          resources.retain([ref(c)]);
          if (!c.owns) await clock.close().catch(err => trace('clock-close-error', { reason: err.message }));
          if (validRecovery(c, epoch)) settlePendingWebLoad(c, c.recoverySucceeded ? 0 : -1, true);
          else settlePendingWebLoad(c, -1, false);
        } else if (S.current === c && S.phase === 'restoring') {
          // Account or epoch changed mid-recovery on the same track object: never stay stuck in restoring.
          c.owns = false;
          S.phase = 'native';
          await clock.close().catch(err => trace('clock-close-error', { reason: err.message }));
          settlePendingWebLoad(c, -1, false);
        } else {
          settlePendingWebLoad(c, -1, false);
        }
      }
    };
    const recoveringPromise = S.recovering = run();
    try { await recoveringPromise; }
    finally { if (S.recovering === recoveringPromise) S.recovering = null; }
  }
  bridge.shouldSuppressNative = (command, args) => {
    if (nativeSource?.observe(command, args)) return true;
    const c = S.current;
    if (command === 'audioplayer.onAudioData' && c?.owns) return true;
    if (command === 'audioplayer.onVolume' && (S.nativeGate || c?.owns)) return true;
    if (command === 'audioplayer.onLoad' && String(args?.[0]) === c?.id && c.suppressRecoveryLoad) return true;
    if (command === 'audioplayer.onLoad' && c?.owns && S.phase !== 'restoring') return true;
    // Raw recovery loads only reconstruct the parked backend. Native waiters
    // already observed this event; forwarding it re-enters the SDK auto-play
    // workflow. Queue selection still needs its SDK Load callback to finish.
    if (command === 'audioplayer.onLoad' && c?.owns && S.phase === 'restoring' && !c.recoverySelecting) return true;
    if (command === 'winhelper.onHotkey') {
      const action = { play_pause: 'toggle', play: 'play', pause: 'pause', next: 'nexttrack', prev: 'previoustrack' }[args[0]];
      if (action && media?.requestTransport(action, 'hotkey')) return true;
    }
    // Parked-backend events, including old track IDs, cannot replace owned
    // state/progress or complete an owned Seek. Raw waiters observe them first.
    if (c?.owns && /^audioplayer\.(onPlayState|onPlayProgress|onEnd|onSeek|onBuffering)$/.test(command)) return true;
    if (command === 'audioplayer.onSeek' && managedNativeSeekTokens.has(args?.[1])) return true;
    if (String(args?.[0]) === c?.id && command === 'audioplayer.onSeek'
      && (c.nativeSeekBuffered?.has(args[1]) || c.nativeSeekHandled?.has(args[1]))) return true;
    if (String(args?.[0]) === c?.id && command === 'audioplayer.onPlayProgress'
      && (c.nativeSeekTokens?.size || isStalePostSeekNativeProgress(c, Number(args?.[1])))) return true;
    if (String(args?.[0]) === c?.id && !c.owns && command === 'audioplayer.onPlayState'
      && (Number(args?.[2]) === 0 || Number(args?.[2]) === 2)
      && (isNativeSeekActive(c) || hasActiveNativeSeekSettle(c))
      && effectiveNativePlaying(c)) return true;
    if (String(args?.[0]) === c?.id && command === 'audioplayer.onPlayProgress'
      && c.suppressPausedNativeProgress && !S.nativePlaying) return true;
    if (String(args?.[0]) === c?.id && command === 'audioplayer.onPlayProgress'
      && sliderActiveFor(c)) {
      deferSliderProgress(c);
      return true;
    }
    return !!c && (c.owns || S.phase === 'pausing') && String(args?.[0]) === c.id
      && /^audioplayer\.(onPlayState|onPlayProgress|onEnd|onSeek|onBuffering)$/.test(command);
  };
  // NetEase's native player also writes MPNowPlayingInfoCenter (title/elapsed/rate/state)
  // for every playId it handles, including our parked backend and native cache jobs.
  // While Web owns output, those writes clobber the Chromium session (paused, 0:00, no
  // title). Without periodic heartbeats nothing repairs it, so re-assert once after
  // native activity settles.
  let mediaReassertTimer = null, mediaReassertFollowUp = null, nativeClobberedState = false, lastImmediateReassert = -Infinity;
  const scheduleMediaReassert = () => {
    if (!media?.active) return;
    clearTimeout(mediaReassertTimer);
    clearTimeout(mediaReassertFollowUp);
    mediaReassertTimer = setTimeout(() => {
      mediaReassertTimer = null;
      const includeState = nativeClobberedState;
      nativeClobberedState = false;
      media?.reassert(includeState);
      // Native may write once more after its own asynchronous Stop/Pause completes.
      mediaReassertFollowUp = setTimeout(() => { mediaReassertFollowUp = null; media?.reassert(includeState); }, 1000);
    }, 250);
  };
  // Measured on macOS 26 (MediaRemote probe): each player.setCurrentPlay/setInfo/
  // setCover/setLikeMark forwarded to native flips system Now Playing to paused
  // within ~30 ms, because native reports its own idle backend. While Chromium's
  // MediaSession publishes the Web Audio track, hold them (acked, so the client's
  // await resolves) and replay the latest of each when native takes output back.
  bridge.handleNowPlaying = msg => {
    const held = S.heldNowPlaying ||= new Map();
    held.delete(msg.command); held.set(msg.command, msg.params);
    const c = S.current;
    const webOutput = S.enabled && Boolean(media?.active) && !['native', 'warming', 'pausing', 'restoring'].includes(S.phase)
      && Boolean(S.claim || c?.owns);
    if (!webOutput) return false;
    ack(msg); trace('native-now-playing-held', { command: msg.command });
    return true;
  };
  function replayNowPlaying() {
    const held = S.heldNowPlaying;
    if (!held) return;
    for (const command of ['player.setCurrentPlay', 'player.setInfo', 'player.setCover', 'player.setLikeMark']) {
      if (held.has(command)) void bridge.raw(command, held.get(command), 1500).catch(() => {});
    }
  }
  bridge.onNativeEvent = (command, args) => {
    if (command === 'storage.onclearcache') { nativeSource?.finishClear(); nativeCache?.clear(); return; }
    if (media?.active && /^audioplayer\.(onLoad|onPlayState|onPlayProgress|onSeek|onEnd|onBuffering)$/.test(command)) {
      const cur = S.current, foreign = !cur || String(args?.[0]) !== cur.id;
      // A background cache job's Load registers a new native item (paused, 0:00, no title).
      // Progress from a foreign item while Web owns output means native acted on a hidden
      // item (e.g. a Control Center seek during an active cache job) and rewrote Now
      // Playing as paused; repair the state too, not just the position.
      // Our own hidden cache/park jobs are routine and never played. Repair only the
      // position for them: the paused->playing state toggle is itself a visible pause
      // blip in Control Center (seen four times right after each gapless transition
      // while the following track was being pre-cached).
      const backgroundJob = foreign && Boolean(nativeSource?.owns(args?.[0]));
      const nonPlaying = !backgroundJob && ((command === 'audioplayer.onPlayState' && Number(args?.[2]) !== 1)
        || (command === 'audioplayer.onLoad' && foreign)
        || (command === 'audioplayer.onPlayProgress' && foreign && Boolean(cur?.owns)));
      if (command !== 'audioplayer.onPlayProgress' && command !== 'audioplayer.onBuffering') {
        trace('native-event', { command: command.slice(12), id: String(args?.[0] ?? ''), state: command === 'audioplayer.onPlayState' ? Number(args?.[2]) : undefined,
          code: command === 'audioplayer.onSeek' ? Number(args?.[2]) : undefined, phase: S.phase });
      }
      // Native seeks into an uncached range report the pre-seek position and a paused
      // state while buffering; those writes are what pull Control Center back.
      const nativeSeekWindow = !foreign && !cur.owns && (isNativeSeekActive(cur) || hasActiveNativeSeekSettle(cur));
      if (foreign || cur.owns || S.phase === 'pausing' || S.phase === 'warming' || nativeSeekWindow) {
        if (nonPlaying) nativeClobberedState = true;
        const jobWrite = backgroundJob && command !== 'audioplayer.onPlayProgress';
        if ((nonPlaying || jobWrite || command === 'audioplayer.onSeek') && performance.now() - lastImmediateReassert > 100) {
          // Native writes Now Playing on the same main-thread turn that delivers this
          // event; repair right after it instead of leaving a visible paused blip.
          lastImmediateReassert = performance.now();
          const includeState = nonPlaying;
          setTimeout(() => media?.reassert(includeState), 0);
          // A hidden job's own write was measured ~80 ms after its onLoad event.
          // A position-only republish restores playing without a state toggle.
          if (jobWrite) setTimeout(() => media?.reassert(false), 120);
        }
        scheduleMediaReassert();
      }
    }
    if (nativeSource?.observe(command, args)) return;
    if (command === 'audioplayer.onVolume' && !S.nativeGate && !S.current?.owns) {
      S.nativeVolumeDirty = false;
      clock.setVolume(Number(args[3]));
    }
    const c = S.current; if (!c || String(args[0]) !== c.id) return;
    // Arm only within the native Load callback turn. A user Play while the
    // backend is still loading must update recovery intent instead of being eaten.
    if (command === 'audioplayer.onLoad' && c.recoverySdkLoad && S.phase === 'restoring'
      && Number(args[1]?.code) === 0) c.ignoreSelectionPlay = true;
    if (command === 'audioplayer.onLoad' && !c.owns && c.awaitingForwardedNativeLoad) {
      c.awaitingForwardedNativeLoad = false;
      c.pendingSdkLoad = null;
      if (Number(args[1]?.code) === 0) {
        c.nativeLoadPlayPending = true;
        releaseLoadPlayGuard(c, S.epoch);
        resolveForwardedNativeLoad(c, true);
        const handoff = c.pendingNativeHandoffSeek;
        c.pendingNativeHandoffSeek = null;
        if (handoff && handoff.epoch === S.epoch && handoff.seekRevision === S.seekRevision && handoff.target > 0) {
          queueMicrotask(() => {
            if (S.current === c && S.epoch === handoff.epoch && !c.owns
              && (S.phase === 'native' || S.phase === 'warming')
              && S.seekRevision === handoff.seekRevision) {
              void seekNativeSystem(c, handoff.target);
            }
          });
        }
      } else {
        c.loadIntent = false;
        c.nativeLoadPlayPending = false;
        c.awaitingNativePlayState = null;
        c.pendingNativeHandoffSeek = null;
        if (c.latestNativeSeek?.pendingLoad) c.latestNativeSeek = null;
        resolveForwardedNativeLoad(c, false);
        media?.sync(true);
      }
    }
    if (command === 'audioplayer.onPlayProgress') {
      const pos = Number(args[1]);
      if (!c.owns && isStalePostSeekNativeProgress(c, pos)) return;
      if (!c.owns && hasActiveNativeSeekSettle(c)) c.nativeSeekSettle = null;
      c.nativeClock = { position: pos, at: performance.now(), playing: !!c.nativeClock?.playing };
    } else if (command === 'audioplayer.onPlayState') {
      c.nativeClock = { position: Number.isFinite(nativeClockPosition(c)) ? nativeClockPosition(c) : nativePosition(),
        at: performance.now(), playing: Number(args[2]) === 1 };
    } else if (command === 'audioplayer.onSeek' && Number(args[2]) === 0) {
      if (!c.expiredNativeSeekTokens?.has(args[1]) && (!c.latestNativeSeek || c.latestNativeSeek.token === args[1])) {
        c.nativeClock = { position: Number(args[3]), at: performance.now(), playing: !!c.nativeClock?.playing };
      }
    }
    if (c.owns) return;
    if (command === 'audioplayer.onPlayProgress') {
      S.nativePosition = Number(args[1]); S.nativeAt = performance.now();
      if (S.nativePlaying) {
        c.nativeReports ||= [];
        c.nativeReports.push({ position: S.nativePosition, at: S.nativeAt });
        c.nativeReports = c.nativeReports.filter(x => S.nativeAt - x.at < 1500).slice(-16);
      }
    }
    else if (command === 'audioplayer.onPlayState') {
      const stateCode = Number(args[2]);
      const nowPlaying = stateCode === 1;
      if (nowPlaying) {
        c.awaitingNativePlayState = null;
        c.userPausedNativeRevision = null;
        if (c.nativeSeekSettle) c.nativeSeekSettle.playing = false;
      } else if (stateCode === 3 || stateCode === 4) {
        c.awaitingNativePlayState = null;
        c.nativeSeekSettle = null;
      }
      S.nativePosition = nativePosition(); S.nativeAt = performance.now(); S.nativePlaying = nowPlaying;
      c.nativeReports = [];
      S.token = args[1]; if (S.phase === 'native') void takeover();
    } else if (command === 'audioplayer.onSeek') {
      c.nativeReports = [];
      c.nativeSeekTokens?.delete(args[1]);
      const isLatestToken = !c.expiredNativeSeekTokens?.has(args[1])
        && (!c.latestNativeSeek || c.latestNativeSeek.token === args[1]);
      c.seekStableAt = performance.now() + 600;
      if (isLatestToken && Number(args[2]) === 0) {
        const landed = Number.isFinite(Number(args[3])) ? Number(args[3]) : (c.latestNativeSeek?.target ?? nativePosition());
        const pauseRev = c.pauseRevision || 0;
        c.nativeSeekSettle = {
          target: landed,
          at: performance.now(),
          until: performance.now() + 1500,
          seekRevision: c.latestNativeSeek?.seekRevision ?? S.seekRevision,
          playing: Boolean(c.latestNativeSeek?.playing && c.latestNativeSeek.pauseRevision === pauseRev),
          pauseRevision: pauseRev,
        };
        S.nativePosition = landed; S.nativeAt = performance.now();
      }
    }
  };
  bridge.onError = error => { trace('bridge-error', { reason: error.message }); void restoreNative('bridge-error'); };
  function ack(msg, args = []) { queueMicrotask(() => bridge.dispatch(msg.seq, args)); }
  function startAsyncResume(c, token) {
    const revision = S.revision, seekRevision = S.seekRevision, epoch = S.epoch;
    c.loadIntent = true; c.resumingPlay = true; c.resumeToken = token;
    const valid = () => S.current === c && c.owns && S.enabled && S.phase !== 'restoring'
      && S.revision === revision && S.epoch === epoch;
    void (async () => {
      if (c.entry?.source.localKey) await localSource.validate(c.entry.source);
      if (!valid()) throw globalThis.GaplessMacStreamControl.failure('stale');
      if (S.seekRevision !== seekRevision) {
        if (c.pendingOwnedSeek?.seekRevision === S.seekRevision) {
          c.pendingOwnedSeek.playing = true;
          c.pendingOwnedSeek.pauseRevision = c.pauseRevision || 0;
        }
        throw globalThis.GaplessMacStreamControl.failure('superseded');
      }
      await streamControl.prepare(c, c.offset, () => valid() && S.seekRevision === seekRevision, { purpose: 'resume' });
    })().then(() => {
      if (!valid() || !c.loadIntent || S.seekRevision !== seekRevision) throw globalThis.GaplessMacStreamControl.failure('stale');
      c.resumingPlay = false; c.resumeToken = null;
      cancelScheduled(); clock.start(c, clock.ctx.currentTime + 0.01, c.offset); recordLoadOutput(c);
      emitState(c, 1, token); prefetch(); scheduleNext();
    }).catch(error => {
      if (S.current === c && S.revision === revision) {
        const supersededBySeek = error.kind === 'superseded' && c.pendingOwnedSeek?.seekRevision === S.seekRevision;
        if (!supersededBySeek) { c.resumingPlay = false; c.resumeToken = null; }
      }
      if (!error.cancelled && valid() && S.seekRevision === seekRevision)
        void restoreNative('resume-buffer-unavailable', true);
    });
  }
  function addBoundedToken(set, token, limit = 64) {
    set.add(token);
    if (set.size > limit) set.delete(set.values().next().value);
  }
  async function seekNativeSystem(c, value) {
    if (!c || c.owns || S.current !== c || (S.phase !== 'native' && S.phase !== 'warming')
      || !Number.isFinite(Number(value))) return false;
    const epoch = S.epoch;
    const intendedPlaying = effectiveNativePlaying(c);
    const pauseRev = c.pauseRevision || 0;
    const prevRev = S.revision;
    S.revision++;
    if (c.pauseAfterClaimRevision === prevRev && !intendedPlaying) c.pauseAfterClaimRevision = S.revision;
    if (c.userPausedNativeRevision === prevRev) c.userPausedNativeRevision = S.revision;
    if (c.awaitingNativePlayState?.revision === prevRev) c.awaitingNativePlayState.revision = S.revision;
    const seekRev = ++S.seekRevision;
    const offset = Math.max(0, Math.min(c.duration - 0.001, Number(value)));
    const seekToken = `${c.id}|seek|system-native-${seekRev}`;
    c.pendingNativeHandoffSeek = null;
    c.nativeSeekSettle = null;
    c.latestNativeSeek = {
      token: seekToken,
      seekRevision: seekRev,
      target: offset,
      playing: intendedPlaying,
      pauseRevision: pauseRev,
      pendingLoad: Boolean(c.awaitingForwardedNativeLoad),
    };
    c.seekStableAt = performance.now() + 600;
    if (!sliderActiveFor(c)) bridge.emit('audioplayer.onPlayProgress', [c.id, offset.toFixed(3), '1.0000', true]);
    media?.sync(true);
    if (c.awaitingForwardedNativeLoad) {
      const loaded = await new Promise(resolve => {
        c.forwardedLoadWaiters ||= [];
        const timer = setTimeout(() => resolve(false), 5000);
        c.forwardedLoadWaiters.push(ok => { clearTimeout(timer); resolve(ok); });
      });
      if (!loaded || S.current !== c || S.epoch !== epoch || c.owns
        || (S.phase !== 'native' && S.phase !== 'warming') || S.seekRevision !== seekRev) {
        return false;
      }
      if (c.latestNativeSeek?.token === seekToken) c.latestNativeSeek.pendingLoad = false;
    }
    c.nativeSeekTokens ||= new Set(); c.nativeSeekTokens.add(seekToken);
    c.nativeSeekHandled ||= new Set(); addBoundedToken(c.nativeSeekHandled, seekToken);
    addBoundedToken(managedNativeSeekTokens, seekToken, 128);
    c.seekStableAt = performance.now() + 600;
    media?.sync(true);
    const run = (async () => {
      try {
        const args = await eventCall(
          'audioplayer.seek',
          [c.id, seekToken, offset],
          'audioplayer.onSeek',
          a => String(a[0]) === c.id && a[1] === seekToken,
          10000,
        );
        c.nativeSeekTokens.delete(seekToken);
        if (S.current !== c || S.epoch !== epoch || c.owns) return false;
        const code = Number(args[2]);
        const landed = Number.isFinite(Number(args[3])) ? Number(args[3]) : offset;
        if (code === 0) {
          if (S.seekRevision === seekRev) {
            S.nativePosition = landed;
            S.nativeAt = performance.now();
            c.seekStableAt = performance.now() + 600;
            c.nativeSeekSettle = {
              target: landed,
              at: performance.now(),
              until: performance.now() + 1500,
              seekRevision: seekRev,
              playing: Boolean(c.latestNativeSeek?.playing && c.latestNativeSeek.pauseRevision === (c.pauseRevision || 0)),
              pauseRevision: c.pauseRevision || 0,
            };
            if (sliderActiveFor(c)) deferSliderProgress(c);
            else bridge.emit('audioplayer.onPlayProgress', [c.id, landed.toFixed(3), '1.0000', true]);
            media?.sync(true);
          }
          return true;
        }
        return false;
      } catch (error) {
        c.nativeSeekTokens.delete(seekToken);
        c.expiredNativeSeekTokens ||= new Set();
        addBoundedToken(c.expiredNativeSeekTokens, seekToken);
        if (c.latestNativeSeek?.token === seekToken) c.latestNativeSeek = { ...c.latestNativeSeek, expired: true };
        trace('native-system-seek-error', { id: c.id, reason: error.message });
        return false;
      }
    })();
    c.takeoverSeek = run;
    try {
      return await run;
    } finally {
      if (c.takeoverSeek === run) c.takeoverSeek = null;
    }
  }
  async function seekOwned(c, value, token, requestId = 0) {
    if (!Number.isFinite(Number(value))) throw new Error('invalid-seek');
    const seekRevision = ++S.seekRevision, epoch = S.epoch;
    const offset = Math.max(0, Math.min(c.duration - 0.001, Number(value)));
    const pauseRev = c.pauseRevision || 0;
    const carriedPlay = Boolean(c.carriedSeekPlay && c.carriedSeekPlay.pauseRevision === pauseRev);
    c.carriedSeekPlay = null;
    const prevPlay = Boolean(c.pendingOwnedSeek?.playing && c.pendingOwnedSeek.pauseRevision === pauseRev);
    const intendPlay = !!(c.playing || carriedPlay || prevPlay || c.resumingPlay || ((c.loading || c.awaitingLoadPlay) && c.loadIntent));
    const request = c.pendingOwnedSeek = { seekRevision, target: offset, playing: intendPlay, requestId, pauseRevision: pauseRev };
    let bufferingTimer = null;
    try {
      nativeFill.cancel(); nativeFill.retry(c.entry); cancelScheduled(); S.token = token;
      if (c.loading) {
        S.revision++;
        if (c.pauseAfterClaimRevision != null && c.loadIntent === false) c.pauseAfterClaimRevision = S.revision;
        c.offset = offset;
      } else {
        const valid = () => S.current === c && c.owns && S.enabled && S.phase !== 'restoring'
          && S.epoch === epoch && S.seekRevision === seekRevision;
        // Optimistically anchor host progress at the target while preparing an uncached seek
        // so NetEase's UI slider does not snap back to the pre-seek position.
        const targetReady = streamControl.ready(c.entry, offset);
        if (!targetReady && !sliderActiveFor(c)) {
          bridge.emit('audioplayer.onPlayProgress', [c.id, offset.toFixed(3), '1.0000', true]);
          media?.sync(true);
        }
        if (!targetReady) {
          // "Ready" only covers decoded memory, so a complete disk cache also lands
          // here and normally prepares in tens of ms. Keep the pre-seek audio and
          // switch seamlessly; only a target still missing after the grace period
          // goes silent and shows buffering while the transport stays "playing".
          bufferingTimer = setTimeout(() => {
            bufferingTimer = null;
            if (c.pendingOwnedSeek !== request || !valid()) return;
            if (!c.seekBuffering) bridge.emit('audioplayer.onBuffering', [c.id, 1]);
            c.seekBuffering = true;
            if (request.playing && c.playing && c.node) {
              c.seekDrainedPlaying = true;
              clock.stop(c);
            }
            trace('seek-buffering', { id: c.id, target: offset, afterMs: SEEK_BUFFERING_GRACE_MS });
          }, SEEK_BUFFERING_GRACE_MS);
        }
        try {
          if (c.entry?.source.localKey) await localSource.validate(c.entry.source);
          if (!valid()) throw globalThis.GaplessMacStreamControl.failure('stale');
          await streamControl.prepare(c, offset, valid, { purpose: 'seek', requestId });
          if (!valid()) throw globalThis.GaplessMacStreamControl.failure('stale');
        } catch (error) {
          if (error.cancelled || !valid()) {
            if (c.seekDrainedPlaying) {
              if (valid()) {
                c.seekDrainedPlaying = false;
                if (request.playing && request.pauseRevision === (c.pauseRevision || 0)) {
                  await restoreNative('seek-cancelled-after-underrun', true, offset);
                  if (validRecovery(c, epoch) && c.recoverySucceeded) return offset;
                }
              } else if (
                S.current === c && c.owns && S.epoch === epoch && S.seekRevision !== seekRevision
                && request.playing && request.pauseRevision === (c.pauseRevision || 0)
              ) {
                c.carriedSeekPlay = { pauseRevision: c.pauseRevision || 0 };
                queueMicrotask(() => {
                  if (
                    S.current === c && S.epoch === epoch && c.owns && S.phase === 'owned'
                    && c.seekDrainedPlaying && !c.playing && !c.node && !c.pendingOwnedSeek
                    && !media?.hasPendingSeek?.(instanceKeyOf(c))
                    && request.pauseRevision === (c.pauseRevision || 0)
                  ) {
                    c.seekDrainedPlaying = false;
                    void restoreNative('seek-cancelled-after-underrun', true, offset);
                  }
                });
              }
            }
            throw error;
          }
          c.seekDrainedPlaying = false;
          await restoreNative('seek-buffer-unavailable', request.playing, offset);
          if (!validRecovery(c, epoch) || !c.recoverySucceeded) throw error;
          return offset;
        }
        // Commit the seek: invalidate any older async Play now that Seek has succeeded.
        S.revision++;
        if (c.pauseAfterClaimRevision != null && c.loadIntent === false) c.pauseAfterClaimRevision = S.revision;
        c.resumingPlay = false; c.resumeToken = null;
        c.seekDrainedPlaying = false;
        // An old sounding node may end while target data is being prepared, or Play
        // may arrive mid-buffering. Keep the Seek's latest transport intent.
        cancelScheduled();
        const wasPlaying = !!c.playing;
        if (request.playing && (!c.node || !c.playing)) {
          clock.start(c, clock.ctx.currentTime + 0.01, offset);
          if (!wasPlaying) emitState(c, 1, S.token);
        } else {
          clock.seek(c, offset);
        }
      }
      c.endSent = false; c.missed = false;
      trace('seek', { id: c.id, position: offset });
      return offset;
    } finally {
      clearTimeout(bufferingTimer);
      if (c.pendingOwnedSeek === request) {
        c.pendingOwnedSeek = null;
        // Only the latest Seek clears buffering, whether or not its own target was ready.
        if (c.seekBuffering) { c.seekBuffering = false; if (S.current === c) bridge.emit('audioplayer.onBuffering', [c.id, 0]); }
        if (c.resumingPlay && !c.playing && S.current === c && c.owns && S.phase === 'owned'
          && !c.streamPreparation && clock.ctx?.state === 'running') {
          startAsyncResume(c, c.resumeToken || S.token || c.id);
        }
        reconcile();
        scheduleNext();
      }
    }
  }
  function completeSeek(msg, c, token, offset, code = 0, context) {
    seekReplies.push({
      msg, c, token, offset, code,
      epoch: context?.epoch ?? S.epoch,
      seekRevision: context?.seekRevision,
    });
    if (seekReplies.length === 1) replyNextSeek();
  }
  function replyNextSeek() {
    const request = seekReplies[0]; if (!request) return;
    ack(request.msg);
    // Serialize acknowledgements: this SDK subscribes after RPC and does not
    // filter Seek notifications by token. Every accepted request must complete.
    setTimeout(() => {
      try {
        const { c, token, offset, code, epoch, seekRevision } = request;
        const valid = S.current === c && S.epoch === epoch;
        const latest = valid && (seekRevision === undefined || seekRevision === S.seekRevision);
        const restoringNow = valid && S.phase === 'restoring';
        const fallbackPos = restoringNow && Number.isFinite(c.recoveryPosition)
          ? c.recoveryPosition
          : valid && !latest
            ? (latestSeekTarget(c) ?? position())
            : offset;
        bridge.emit('audioplayer.onSeek', [c.id, token, latest && !restoringNow ? code : -1, fallbackPos]);
        const current = S.current;
        if (restoringNow) {
          // Let restoreNative() publish progress and state once native confirms.
        } else if (latest && current?.owns && !S.claim) {
          progress(current, true);
          // BetterNCM infers playing from large progress jumps. A paused Seek is
          // still paused; publish its real state once, without paused heartbeats.
          if (!current.playing && !current.resumingPlay && !(current.loading && current.loadIntent) && !current.awaitingLoadPlay) {
            emitState(current, 2);
          }
        } else if (valid && !current?.owns && !c.nativeSeekTokens?.size) {
          if (sliderActiveFor(c)) deferSliderProgress(c);
          else bridge.emit('audioplayer.onPlayProgress', [c.id, nativePosition().toFixed(3), '1.0000', true]);
          if (!effectiveNativePlaying(c)) emitState(c, 2);
          media?.sync(true);
        }
      } catch (error) { bridge.onError(error); }
      finally { seekReplies.shift(); replyNextSeek(); }
    }, 0);
  }
  bridge.handle = msg => {
    reconcile(); const p = msg.params || []; let c = S.current;
    if (msg.command === 'audioplayer.load') {
      const id = String(p[0]), info = p[1], level = quality(info);
      if (c?.id === id) c.suppressRecoveryLoad = false;
      trace('native-load', { id, phase: S.phase, current: c?.id, epoch: S.epoch });
      if (S.phase === 'restoring' && c?.id === id) { c.info = info; return false; }
      const localClaim = c?.entry?.source.localKey && localSource.matches(c.entry.source, info);
      if (S.claim && c?.id === id && allowed(info) && c.requestedLevel === level && clock.matches(c.entry)
        && (!c.playing || !!c.node)
        && (localClaim || c.level === info?.level && c.entry?.hash
          && Resources.fingerprint({ ...info, url: info?.musicurl }) === c.entry.hash)) {
        if (localClaim) {
          const epoch = S.epoch; c.info = info; c.pendingSdkLoad = msg;
          const settleLocalClaimFailure = () => {
            reconcile();
            if (!validRecovery(c, epoch) || c.endSent) {
              if (c.pendingSdkLoad === msg) c.pendingSdkLoad = null;
              bridge.dispatch(msg.seq, [id, { code: -1 }]);
              return;
            }
            if (!c.owns && S.phase === 'native' && !S.recovering) {
              answerNativeLoad(msg, c, c.recoverySucceeded ? 0 : -1);
              return;
            }
            const pendingRecovery = (S.phase === 'restoring' || S.recovering)
              ? Promise.resolve(S.recovering)
              : restoreNative('local-claim-source-changed');
            void pendingRecovery.then(() => {
              if (validRecovery(c, epoch)) answerNativeLoad(msg, c, c.recoverySucceeded ? 0 : -1);
              else {
                if (c.pendingSdkLoad === msg) c.pendingSdkLoad = null;
                bridge.dispatch(msg.seq, [id, { code: -1 }]);
              }
            });
          };
          void normalizeSource(info, c.row).then(normalized => {
            reconcile();
            if (!validRecovery(c, epoch) || c.endSent) {
              if (c.pendingSdkLoad === msg) c.pendingSdkLoad = null;
              bridge.dispatch(msg.seq, [id, { code: -1 }]); return;
            }
            if (!S.claim) {
              if (S.phase === 'restoring' || S.recovering || (!c.owns && S.phase === 'native')) {
                settleLocalClaimFailure(); return;
              }
              if (c.pendingSdkLoad === msg) c.pendingSdkLoad = null;
              bridge.dispatch(msg.seq, [id, { code: -1 }]); return;
            }
            if (c.playing && (!c.node || c.clockGeneration !== clock.generation)) {
              settleLocalClaimFailure(); return;
            }
            if (Resources.localIdentity(normalized) !== c.entry.identity) {
              settleLocalClaimFailure(); return;
            }
            S.claim = false; c.claimFrom = null; S.phase = 'owned';
            if (!c.playing) c.pauseAfterClaimRevision = S.revision;
            trace('claimed', { id, position: clock.position(c), claimDelayMs: performance.now() - c.claimAt, local: true });
            answerLoad(msg, c, true); prefetch(); scheduleNext();
          }).catch(settleLocalClaimFailure);
          return true;
        }
        c.info = info; S.claim = false; c.claimFrom = null; S.phase = 'owned';
        if (!c.playing) c.pauseAfterClaimRevision = S.revision;
        trace('claimed', { id, position: clock.position(c), claimDelayMs: performance.now() - c.claimAt });
        answerLoad(msg, c, true);
        prefetch(); scheduleNext();
        return true;
      }
      if (S.claim) trace('claim-rejected', { expected: c?.id, received: id, reason: 'native-source-or-queue-changed' });
      const snapshot = c?.restoreSnapshot && c.id === id ? {
        position: c.recoverySucceeded === false && c.recoveryRevision === S.revision ? c.recoveryPosition : position(),
        heard: c.recoverySucceeded === false && c.recoveryRevision === S.revision ? c.recoveryHeard : clock.heard(c),
        playing: c.recoverySucceeded === false && c.recoveryRevision === S.revision ? c.recoveryPlaying : !!c.playing,
      } : null;
      const prevId = c?.id;
      const wasPlaying = c?.owns ? !!(c.playing || c.transitioning && c.loadIntent) : effectiveNativePlaying(c);
      const switchedTrack = Boolean(prevId && prevId !== id);
      if (c?.entry && c.id !== id) {
        rememberForBackfill(c);
        if (allowed(info)) rememberRecent(c); else clearRecent();
      }
      resolveForwardedNativeLoad(c, false);
      settlePendingWebLoad(c);
      nativeSource?.cancel();
      S.epoch++; S.revision++; stopCurrent(); S.claim = false; S.phase = 'native';
      S.nativePlaying = false; S.nativePosition = 0; S.nativeAt = performance.now();
      S.current = c = { id, info, requestedLevel: level, account: S.account, duration: Number(info?.songDuration) / 1000,
        row: rows().filter(item => rowId(item) === id).length === 1 ? rows().find(item => rowId(item) === id) : null,
        serial: ++S.serial, offset: snapshot?.position || 0, heard: snapshot?.heard || 0, owns: false, playing: false,
        loadRevision: S.revision, blocked: !!msg.startupNativeFallback };
      // Adopt a matching cached source synchronously. Waiting for native play
      // before the async preparation would let a store update evict both warm
      // buffers between Load and play, especially when selecting the same track.
      const cached = allowed(info) && !localSource.path(info) && resources.lookup(ref(c), info);
      if (cached) { c.entry = cached; c.duration = cached.duration; c.level = cached.level; }
      resources.resetFailures(); resources.retain([ref(c), nextTrack(), ...recentRefs()]);
      if (allowed(info) && !msg.observedNative) {
        c.owns = true; c.loading = true; c.playing = !!snapshot?.playing;
        c.loadIntent = snapshot ? snapshot.playing : (wasPlaying || switchedTrack); S.phase = 'loading';
        if (snapshot && !snapshot.playing && performance.now() - S.gestureAt >= 1500)
          c.pauseAfterClaimRevision = S.revision;
        media?.sync(true);
        void loadOwned(msg, c); return true;
      }
      void releaseNativeGate().catch(error => trace('native-volume-restore-error', { reason: error.message }));
      if (allowed(info)) void prepareCurrent(c);
      return false;
    }
    if (msg.command === 'audioplayer.setVolume') {
      clock.setVolume(Number(p[2]));
      if (S.nativeGate || c?.owns) {
        S.nativeVolumeDirty = true;
        try { localStorage.setItem(gateRecoveryKey, String(clock.volume)); } catch { /* Optional crash recovery. */ }
        ack(msg); bridge.emit('audioplayer.onVolume', [p[0] || '', p[1] || '', 0, clock.volume]); return true;
      }
      return false;
    }
    if (S.phase === 'restoring' && /^audioplayer\.(stop|unload)$/.test(msg.command)) {
      trace('recovery-native-cleanup', { command: msg.command, id: String(p[0] || '') }); ack(msg); return true;
    }
    if (S.phase === 'restoring' && c && /^audioplayer\.(play|pause|seek)$/.test(msg.command)
      && (!p[0] || String(p[0]) === c.id)) {
      const selectionPlay = !msg.systemMedia && c.ignoreSelectionPlay && msg.command === 'audioplayer.play';
      let seekRev, seekTarget;
      if (selectionPlay) c.ignoreSelectionPlay = false;
      else {
        S.revision++;
        if (msg.command.endsWith('seek')) {
          seekRev = ++S.seekRevision;
          if (Number.isFinite(Number(p[2]))) c.recoveryPosition = Math.max(0, Math.min(c.duration - 0.001, Number(p[2])));
          c.recoverySeekRevision = seekRev;
          if (c.pauseAfterClaimRevision != null && !c.recoveryPlaying) c.pauseAfterClaimRevision = S.revision;
          seekTarget = c.recoveryPosition;
          media?.sync(true);
        } else {
          c.recoveryPlaying = msg.command.endsWith('play');
          if (c.recoveryPlaying) c.pauseAfterClaimRevision = null;
          else if (c.pendingSdkLoad || c.pendingWebLoad || c.nativeLoadPlayPending) c.pauseAfterClaimRevision = S.revision;
        }
        c.recoveryRevision = S.revision;
      }
      // SDK-only reconstruction must settle before our final Seek/Pause. Its
      // automatic Play is acknowledged without reaching the real audio backend.
      if (selectionPlay && c.recoverySdkLoad) { ack(msg); return true; }
      const epoch = S.epoch, token = p[1] || c.id;
      Promise.resolve(S.recovering).finally(() => {
        if (msg.command.endsWith('seek')) {
          completeSeek(msg, c, token, seekTarget,
            validRecovery(c, epoch) && c.recoverySucceeded ? 0 : -1, { epoch, seekRevision: seekRev });
          return;
        }
        ack(msg);
        if (selectionPlay) setTimeout(() => {
          if (validRecovery(c, epoch) && c.suppressPausedNativeProgress && !S.nativePlaying) emitState(c, 2, token);
        }, 0);
      });
      return true;
    }
    if (!c?.owns && c?.nativeHeardBase && msg.command === 'audioplayer.getPlayedTime') {
      const requested = String(p[0]?.playId || p[0] || '');
      if (requested && requested !== c.id) return false;
      void bridge.raw(msg.command, p).then(args => {
        const result = args[0];
        if (Number(result?.result) === 1) ack(msg, [{ ...result,
          playedTime: Number(result.playedTime) + c.nativeHeardBase,
          playedAudioTime: Number(result.playedAudioTime) + c.nativeHeardBase }]);
        else ack(msg, args);
      }).catch(() => ack(msg, [{ result: 0 }]));
      return true;
    }
    if (!c?.owns && c?.nativeLoadPlayPending && msg.command === 'audioplayer.play'
      && (!p[0] || String(p[0]) === c.id)) {
      c.nativeLoadPlayPending = false;
      if (S.nativePlaying || c.pauseAfterClaimRevision === S.revision || !S.enabled && c.suppressPausedNativeProgress) {
        // Recovery already restored transport. Completing the SDK Load must
        // not send a second native Play and retrigger its playback envelope.
        c.pauseAfterClaimRevision = null; ack(msg); emitState(c, S.nativePlaying ? 1 : 2, p[1] || c.id); return true;
      }
      c.loadIntent = true;
      c.userPausedNativeRevision = null;
      c.awaitingNativePlayState = { revision: S.revision, until: performance.now() + 4000 };
      return false;
    }
    if (!c?.owns && !c?.blocked && !c?.uncachedNative && c?.info && S.phase === 'native' && !S.nativePlaying && !S.starting
      && allowed(c.info) && msg.command === 'audioplayer.play' && (!p[0] || String(p[0]) === c.id)) {
      // A confirmed paused native source need not start just to hand it off.
      // Resume directly into Web at its saved position and listening-time base.
      S.revision++; S.token = p[1] || c.id; c.offset = nativePosition();
      c.owns = true; c.loading = true; c.loadingResume = true; c.playing = true; c.loadIntent = true; S.phase = 'loading';
      void loadOwned({ ...msg, resumeExisting: true }, c); return true;
    }
    if (!c?.owns) {
      if (/^audioplayer\.(play|pause|seek|stop|unload)$/.test(msg.command)) {
        const prevRev = S.revision;
        const intendedBefore = c ? effectiveNativePlaying(c) : false;
        S.revision++;
        if (c) {
          c.suppressPausedNativeProgress = false;
          if (msg.command === 'audioplayer.pause') {
            c.pauseRevision = (c.pauseRevision || 0) + 1;
            c.loadIntent = false;
            c.userPausedNativeRevision = S.revision;
            c.awaitingNativePlayState = null;
            if (c.latestNativeSeek) {
              c.latestNativeSeek.playing = false;
              c.latestNativeSeek.pauseRevision = c.pauseRevision;
            }
            if (c.nativeSeekSettle) {
              c.nativeSeekSettle.playing = false;
              c.nativeSeekSettle.pauseRevision = c.pauseRevision;
            }
            if (c.pendingSdkLoad || c.pendingWebLoad || c.nativeLoadPlayPending) c.pauseAfterClaimRevision = S.revision;
            media?.clearSeekGrace?.();
            media?.sync(true);
          } else if (msg.command === 'audioplayer.play') {
            c.loadIntent = true;
            c.pauseAfterClaimRevision = null;
            c.userPausedNativeRevision = null;
            if (!S.nativePlaying) c.awaitingNativePlayState = { revision: S.revision, until: performance.now() + 4000 };
            if (c.latestNativeSeek) {
              c.latestNativeSeek.playing = true;
              c.latestNativeSeek.pauseRevision = c.pauseRevision || 0;
            }
            media?.sync(true);
          } else if (msg.command === 'audioplayer.seek') {
            if (c.pauseAfterClaimRevision === prevRev && !intendedBefore) c.pauseAfterClaimRevision = S.revision;
            if (c.userPausedNativeRevision === prevRev) c.userPausedNativeRevision = S.revision;
            if (c.awaitingNativePlayState?.revision === prevRev) c.awaitingNativePlayState.revision = S.revision;
          }
        }
        if (c && S.enabled && S.compatible && allowed(c.info) && msg.command === 'audioplayer.seek'
          && (!p[0] || String(p[0]) === c.id)) {
          clearSliderInteraction();
          media?.cancelSeekForExternal?.();
          // Defer output handoff until native Seek settles; keep decoded sources
          // so a user Seek does not disable gapless for the remainder of a track.
          const seekToken = p[1] || c.id, epoch = S.epoch, seekRev = ++S.seekRevision;
          const reqTarget = Number.isFinite(Number(p[2])) ? Math.max(0, Math.min(c.duration - 0.001, Number(p[2]))) : nativePosition();
          c.pendingNativeHandoffSeek = null;
          c.nativeSeekSettle = null;
          c.latestNativeSeek = {
            token: seekToken,
            seekRevision: seekRev,
            target: reqTarget,
            playing: intendedBefore,
            pauseRevision: c.pauseRevision || 0,
          };
          c.nativeSeekTokens ||= new Set(); c.nativeSeekTokens.add(seekToken);
          c.nativeSeekHandled ||= new Set(); addBoundedToken(c.nativeSeekHandled, seekToken);
          addBoundedToken(managedNativeSeekTokens, seekToken, 128);
          c.seekStableAt = performance.now() + 600;
          bridge.emit('audioplayer.onPlayProgress', [c.id, reqTarget.toFixed(3), '1.0000', true]);
          media?.sync(true);
          setTimeout(() => {
            if (S.current === c && S.epoch === epoch && c.nativeSeekTokens.delete(seekToken)) {
              c.expiredNativeSeekTokens ||= new Set();
              addBoundedToken(c.expiredNativeSeekTokens, seekToken);
              if (c.latestNativeSeek?.token === seekToken) c.latestNativeSeek = { ...c.latestNativeSeek, expired: true };
              c.seekStableAt = performance.now() + 600;
              trace('native-user-seek-timeout', { id: c.id });
            }
          }, 10000);
          // Buffer completion until its RPC finishes, then use the same
          // serialized SDK reply as an owned Seek. Never lose its event.
          c.nativeSeekBuffered ||= new Set(); c.nativeSeekBuffered.add(seekToken);
          c.takeoverSeek = eventCall('audioplayer.seek', p, 'audioplayer.onSeek',
            a => String(a[0]) === c.id && a[1] === seekToken, 10000).then(args => {
            c.nativeSeekBuffered.delete(seekToken);
            completeSeek(msg, c, seekToken, Number(args[3]), Number(args[2]), { epoch, seekRevision: seekRev });
          }).catch(error => {
            c.nativeSeekBuffered.delete(seekToken); c.nativeSeekTokens.delete(seekToken);
            trace('native-user-seek-error', { id: c.id, reason: error.message });
            completeSeek(msg, c, seekToken, nativePosition(), -1, { epoch, seekRevision: seekRev });
          });
          trace('native-user-seek', { id: c.id, takeoverDeferred: true });
          return true;
        }
        if (c && msg.command === 'audioplayer.seek' && (!p[0] || String(p[0]) === c.id)) {
          clearSliderInteraction();
          media?.cancelSeekForExternal?.();
          const seekRev = ++S.seekRevision;
          const reqTarget = Number.isFinite(Number(p[2])) ? Math.max(0, Math.min(c.duration - 0.001, Number(p[2]))) : nativePosition();
          c.nativeSeekSettle = null;
          c.latestNativeSeek = {
            token: p[1] || c.id,
            seekRevision: seekRev,
            target: reqTarget,
            playing: intendedBefore,
            pauseRevision: c.pauseRevision || 0,
          };
          media?.sync(true);
        }
        if (['warming', 'pausing'].includes(S.phase) && c && (!p[0] || String(p[0]) === c.id)) {
          if (msg.command.endsWith('pause') || /\.(stop|unload)$/.test(msg.command)) c.takeoverPlaying = false;
          else if (msg.command.endsWith('play')) c.takeoverPlaying = true;
        }
      }
      return false;
    }
    if (msg.command === 'audioplayer.setPlaybackRate' && S.enabled && S.phase !== 'restoring') {
      // Gapless output uses the source clock at 1x; a native-only rate request
      // must not hand playback back or alter the parked backend.
      ack(msg); trace('native-audio-setting-bypassed', { setting: 'speed', effectiveRate: 1 }); return true;
    }
    const trackCommand = /^audioplayer\.(play|pause|seek|stop|unload)$/.test(msg.command);
    const matches = !p[0] || String(p[0]) === c.id;
    const globalPause = msg.command === 'audioplayer.pause' && S.claim && performance.now() - S.gestureAt < 1500;
    const claimCleanup = S.claim && /^audioplayer\.(stop|unload)$/.test(msg.command)
      && (!p[0] || (c.claimFrom && String(p[0]) === c.claimFrom.id));
    if (claimCleanup || (trackCommand && !matches && !globalPause)) {
      // An old SDK cleanup command must not pause the parked native backend or the new Web Audio instance.
      trace('stale-control', { command: msg.command, id: String(p[0] || ''), current: c.id });
      if (msg.command === 'audioplayer.seek') {
        completeSeek(msg, { id: String(p[0]) }, p[1] || String(p[0]), Number(p[2]) || 0, -1);
      } else ack(msg);
      return true;
    }
    if (msg.command === 'audioplayer.play') {
      if (!c.loading && c.sdkLoadPlayPending && c.pauseAfterClaimRevision === S.revision) {
        c.awaitingLoadPlay = false; c.sdkLoadPlayPending = false;
        c.pauseAfterClaimRevision = null; ack(msg);
        const epoch = S.epoch, token = p[1] || c.id;
        setTimeout(() => { if (validRecovery(c, epoch) && !c.playing) emitState(c, 2, token); }, 0);
        return true;
      }
      c.pauseAfterClaimRevision = null;
      c.sdkLoadPlayPending = false;
      c.restoreSnapshot = false;
      S.revision++; const token = p[1] || c.id; S.token = token;
      if (c.loading) { c.playing = true; c.loadIntent = true; ack(msg); return true; }
      c.transitioning = false;
      c.awaitingLoadPlay = false;
      if (clock.ctx?.state !== 'running') {
        c.resumingPlay = false; c.resumeToken = null;
        // The parked native instance is not ready to receive this Play. Restore
        // in order and carry the requested intent through that transaction.
        ack(msg); void restoreNative('play-context-unavailable', true); return true;
      }
      if (c.pendingOwnedSeek?.seekRevision === S.seekRevision) {
        // Carry the new Play intent into the in-flight Seek instead of aborting it or
        // starting playback from the stale pre-seek offset.
        c.pendingOwnedSeek.playing = true;
        c.pendingOwnedSeek.pauseRevision = c.pauseRevision || 0;
        c.loadIntent = true;
        media?.sync(true);
        ack(msg); return true;
      }
      if (!c.playing && (c.entry?.source.localKey || !streamControl.ready(c.entry, c.offset))) {
        startAsyncResume(c, token);
        ack(msg); return true;
      }
      c.resumingPlay = false; c.resumeToken = null;
      if (!c.playing) {
        cancelScheduled(); clock.start(c, clock.ctx.currentTime + 0.01, c.offset);
        recordLoadOutput(c);
      }
      emitState(c, 1, token); ack(msg); trace('play', { id: c.id }); prefetch(); scheduleNext(); return true;
    }
    if (msg.command === 'audioplayer.pause') {
      const suppressLateAutoPlay = !!(S.claim || c.pendingSdkLoad || c.pendingWebLoad || c.sdkLoadPlayPending || (c.loading && !c.loadingResume));
      const activeSeek = c.pendingOwnedSeek?.seekRevision === S.seekRevision ? c.pendingOwnedSeek : null;
      c.pauseRevision = (c.pauseRevision || 0) + 1;
      c.carriedSeekPlay = null;
      c.seekDrainedPlaying = false;
      c.restoreSnapshot = false; c.loadAt = null;
      c.loadIntent = false; c.transitioning = false; c.awaitingLoadPlay = false; c.resumingPlay = false; c.resumeToken = null;
      if (activeSeek) {
        activeSeek.playing = false;
        activeSeek.pauseRevision = c.pauseRevision;
      } else if (c.pendingOwnedSeek) {
        c.pendingOwnedSeek.playing = false;
      }
      if (!sliderInteracting) sliderReleaseUntil = 0;
      media?.clearSeekGrace?.();
      S.revision++; S.token = p[1] || c.id;
      if (suppressLateAutoPlay) c.pauseAfterClaimRevision = S.revision;
      else c.pauseAfterClaimRevision = null;
      stopCurrent('pause');
      if (activeSeek) {
        if (sliderActiveFor(c)) deferSliderProgress(c);
        else bridge.emit('audioplayer.onPlayProgress', [c.id, activeSeek.target.toFixed(3), '1.0000', true]);
      } else {
        progress(c, true);
      }
      emitState(c, 2, S.token); ack(msg);
      trace('pause', { id: c.id, position: activeSeek ? activeSeek.target : clock.position(c) }); return true;
    }
    if (msg.command === 'audioplayer.seek') {
      if (!Number.isFinite(Number(p[2]))) return false;
      const token = p[1] || c.id;
      c.restoreSnapshot = false;
      clearSliderInteraction();
      media?.cancelSeekForExternal?.();
      const context = { epoch: S.epoch, seekRevision: S.seekRevision + 1 };
      void seekOwned(c, p[2], token).then(offset => completeSeek(msg, c, token, offset, 0, context))
        .catch(() => completeSeek(msg, c, token, S.current === c ? position() : Number(p[2]), -1, context));
      return true;
    }
    if (/^audioplayer\.(stop|unload)$/.test(msg.command)) {
      rememberForBackfill(c);
      const intent = c.playing || c.loadIntent;
      c.carriedSeekPlay = null;
      c.seekDrainedPlaying = false;
      c.restoreSnapshot = false;
      c.awaitingLoadPlay = false; c.resumingPlay = false; c.resumeToken = null; c.sdkLoadPlayPending = false;
      clearSliderInteraction();
      settlePendingWebLoad(c);
      c.entry?.stream?.ensureController?.abort();
      nativeSource?.cancel();
      S.epoch++; S.revision++; stopCurrent(); c.loading = false;
      c.transitioning = true; c.loadIntent = !!intent; S.phase = 'owned'; ack(msg); return true;
    }
    if (msg.command === 'audioplayer.getPlayedTime') {
      const requested = String(p[0]?.playId || p[0] || '').split('_')[0];
      if (requested && requested !== c.id) return false;
      // macOS SDK returns cumulative listened seconds in both fields, independent of seek position.
      const heard = clock.heard(c);
      ack(msg, [{ result: 1, playedTime: heard, playedAudioTime: heard }]); return true;
    }
    if (msg.command === 'audioplayer.getPlaybackInfo') {
      // Device format belongs to the native device API; never invent it from an AudioBuffer.
      return false;
    }
    return false;
  };
  function tick() {
    try {
      if (!S.store) initializeStore();
      reconcile(); updateEnvironment();
      bridge.flushStartup(); consumeRecovery();
      if (S.claim && performance.now() - S.current.claimAt > 3000) void restoreNative('unclaimed-next');
      if (S.current?.owns && !S.current.transitioning && S.current.entry?.stream?.error) { void restoreNative('stream-source-failed'); return; }
      if (S.scheduled?.entry?.stream?.error) cancelScheduled();
      if (S.current?.owns && !S.claim) progress(S.current);
      if (
        S.current?.uncachedNative &&
        !S.current.owns &&
        S.phase === 'native' &&
        !S.current.preparing &&
        !S.current.uncachedChecking &&
        !S.current.entry &&
        !S.current.blocked &&
        S.enabled &&
        S.compatible &&
        allowed(S.current.info) &&
        nativeCache &&
        performance.now() >= (S.current.uncachedCheckAt || 0)
      ) {
        const targetTrack = S.current, checkEpoch = S.epoch;
        targetTrack.uncachedChecking = true;
        targetTrack.uncachedCheckAt = performance.now() + 2000;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1500);
        void nativeCache.hasComplete(ref(targetTrack), targetTrack.info, controller.signal).then(complete => {
          if (S.current !== targetTrack || S.epoch !== checkEpoch || targetTrack.owns || !targetTrack.uncachedNative) return;
          if (!complete) return;
          targetTrack.uncachedNative = false;
          // Discard any stale partial native-source entry so prepareCurrent opens the complete .uc! directly.
          const stale = resources.lookup(ref(targetTrack), targetTrack.info);
          if (stale && stale.origin === 'native-source' && !stale.stream?.done) {
            stale.discardOnUnpin = true;
            if (!stale.pins) resources.entries.delete(stale.key);
          }
          trace('uncached-disk-complete', { id: targetTrack.id, level: targetTrack.requestedLevel });
          void prepareCurrent(targetTrack);
        }).catch(() => {}).finally(() => {
          clearTimeout(timer);
          targetTrack.uncachedChecking = false;
        });
      }
      void takeover(); scheduleNext(); prefetch();
      checkLocalVersion(S.current?.entry); checkLocalVersion(S.scheduled?.entry);
      if (CACHE_BACKFILL) nativeFill.maybe();
      media?.sync();
      try { prepareVisualClock(); visual.sync(); }
      catch (error) { visual.stop(); trace('visual-clock-error', { reason: error.message }); }
    } catch (error) { bridge.onError(error); }
  }
  function initializeStore() {
    S.store ||= findStore(); if (!S.store || S.unsubscribe) return;
    S.compatible = capabilityCheck(); updateEnvironment();
    S.unsubscribe = S.store.subscribe(() => {
      try { updateEnvironment(); scheduleNext(); prefetch(); } catch (error) { bridge.onError(error); }
    });
    clock.setVolume(Number(state()?.playing?.playingVolume ?? clock.volume));
    if (S.current && !S.current.owns && !S.current.entry && !S.current.uncachedNative && allowed(S.current.info)) {
      S.current.account = S.account; void prepareCurrent(S.current);
    }
    trace('capabilities', { compatible: S.compatible });
    consumeRecovery();
  }
  initializeStore();
  try {
    const saved = localStorage.getItem(gateRecoveryKey), value = Number(saved);
    if (saved !== null && Number.isFinite(value) && value >= 0 && value <= 1) {
      clock.setVolume(value);
      bridge.callNative('audioplayer.setVolume', ['', '', value], () => localStorage.removeItem(gateRecoveryKey));
    }
  } catch { /* Do not block native startup for optional gain recovery. */ }
  clock.setVolume(Number(bridge.events['audioplayer.onVolume']?.[3] ?? state()?.playing?.playingVolume ?? 1));
  const initial = bridge.calls.filter(call => call.command === 'audioplayer.load').at(-1);
  if (initial) {
    bridge.handle({ ...initial, observedNative: true });
    const e = bridge.events['audioplayer.onPlayProgress'];
    if (e && String(e[0]) === S.current.id) {
      S.nativePosition = Number(e[1]); S.nativeAt = bridge.eventAt['audioplayer.onPlayProgress'] || performance.now();
    }
    const play = bridge.events['audioplayer.onPlayState'];
    S.nativePlaying = Number(play?.[2]) === 1; S.token = play?.[1] || '';
  }
  bridge.calls.length = 0;
  const timer = setInterval(tick, 150);
  const gesture = () => {
    S.gestureAt = performance.now();
    media?.retry();
    const c = S.current;
    if (c?.owns && c.loading && c.pendingWebLoad && !c.webLoadRunning && S.phase === 'loading' && allowed(c.info)) {
      const msg = c.pendingWebLoad; c.pendingWebLoad = null; c.awaitingGesture = false;
      void loadOwned(msg, c); return;
    }
    if (S.current) S.current.awaitingGesture = false;
    if (clock.ctx?.state === 'suspended') void clock.ctx.resume().then(() => takeover()).catch(() => {});
    if (!S.current?.owns) void takeover();
  };
  window.addEventListener('pointerdown', gesture, true); window.addEventListener('keydown', gesture, true);
  async function disable() {
    clearRecent(); nativeFill.clear(); localSource.clear();
    S.enabled = false; visual.stop(); resources.stop(); await restoreNative('disabled');
    resources.retain([]); await clock.close(); if (S.current) S.current.entry = null; trace('disabled');
  }
  const hostFetch = window.fetch.bind(window);
  document.addEventListener('click', event => {
    const button = event.target.closest?.('.bncm-plugins-switch');
    if (button?.getAttribute('aria-label') !== '无缝播放' || typeof BETTERNCM_API_PATH !== 'string'
      || typeof BETTERNCM_API_KEY !== 'string') return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (S.savingConfig) return;
    S.savingConfig = true;
    const on = button.getAttribute('aria-checked') !== 'true'; button.disabled = true;
    // Persist through the same host endpoint; this isolated switch does not need a page reload.
    // That keeps the native backend playing when the plugin is no longer injected on future loads.
    void (async () => {
      try {
        if (!on) await disable();
        const response = await hostFetch(BETTERNCM_API_PATH + '/internal/plugins/enabled', {
          method: 'POST', headers: { BETTERNCM_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ slug: 'gapless-player-mac', enabled: on }),
        });
        if (!response.ok) throw new Error(`host-switch-${response.status}`);
        if (on) {
          S.enabled = true; resources.enabled = true; nativeSource?.resetFault();
          if (S.current) { S.current.blocked = false; void prepareCurrent(S.current); }
        }
        button.setAttribute('aria-checked', String(on)); trace('enabled-changed', { enabled: on });
      } catch (error) {
        trace('host-switch-error', { reason: error.message });
        if (!on) {
          S.enabled = true; resources.enabled = true;
          if (S.current) { S.current.blocked = false; void prepareCurrent(S.current); }
        }
      } finally { S.savingConfig = false; button.disabled = false; }
    })();
  }, true);
  function persistRecovery() {
    const c = S.current; if (!c || !S.enabled) return;
    const row = c.row || rows().find(r => rowId(r) === c.id);
    const pendingRecovery = S.phase === 'restoring'
      || c.recoverySucceeded === false && c.recoveryRevision === S.revision;
    try { sessionStorage.setItem(recoveryKey, JSON.stringify({ id: c.id, info: c.info,
      row, position: pendingRecovery ? c.recoveryPosition : position(),
      playing: pendingRecovery ? c.recoveryPlaying : c.owns ? c.playing : S.nativePlaying,
      heard: pendingRecovery ? c.recoveryHeard : c.owns ? clock.heard(c) : c.nativeHeardBase || 0,
      account: S.account, at: Date.now() })); } catch { /* Optional host recovery. */ }
  }
  window.addEventListener('beforeunload', () => {
    persistRecovery(); clearRecent(); clearInterval(timer); S.unsubscribe?.(); resources.stop();
    nativeFill.clear(); nativeSource?.cancel();
    media?.release(); visual.stop();
    for (const [name, hook] of visualRenderHooks) if (hook.sdk[name] === hook.wrapped) hook.sdk[name] = hook.original;
    // The native gain is never left at the rehearsal value across navigation.
    if (S.nativeGate) bridge.callNative('audioplayer.setVolume', ['', '', clock.volume]);
    // Recovery is driven by the next page, rather than a multi-stage asynchronous unload callback.
    stopCurrent(); void clock.close();
  });
  function consumeRecovery() {
    if (S.recoveryConsumed || !S.compatible) return;
    if (bridge.startup.phase === 'waiting' && bridge.startup.held > bridge.startup.released) return;
    S.recoveryConsumed = true;
    try {
    const saved = JSON.parse(sessionStorage.getItem(recoveryKey) || 'null'); sessionStorage.removeItem(recoveryKey);
    // A hidden window can delay initialization beyond 30 seconds. Retain its
    // one-shot snapshot only while no new instance or native control supersedes
    // it; an old saved intent must never overwrite newer playback.
    const untouchedStartup = !S.current && S.revision === 0
      && Object.values(bridge.nativeTransport).every(count => count === 0);
    const age = saved && Date.now() - saved.at;
    const unchangedLoad = S.current?.loadRevision === S.revision;
    if (saved && Number.isFinite(age) && age >= 0 && (untouchedStartup || age < 30000 && unchangedLoad) && saved.account === S.account
      && (!S.current || S.current.id === saved.id)) {
      const info = saved.info || bridge.loads.get(saved.id);
      if (info && saved.row) {
        if (!rows().length) S.store.dispatch({ type: 'playingList/restoreCurPlayingList' });
        const current = S.current;
        if (current?.owns && current.loading && S.phase === 'loading') {
          // An intercepted fresh Load is authoritative for the source. Only
          // restore intent when no newer user control superseded this Load.
          if (current.loadRevision === S.revision) {
            current.offset = Math.max(0, Math.min(current.duration - 0.001, saved.position));
            current.heard = saved.heard || 0; current.playing = !!saved.playing; current.loadIntent = !!saved.playing;
            if (!saved.playing) current.pauseAfterClaimRevision = S.revision;
            trace('startup-web-intent', { id: current.id, position: current.offset, playing: current.playing });
          }
          return;
        }
        stopCurrent(); S.epoch++;
        S.current = { id: saved.id, info, requestedLevel: quality(info), account: S.account,
          duration: Number(info.songDuration) / 1000, serial: ++S.serial, offset: saved.position,
          heard: saved.heard || 0, playing: !!saved.playing, loadIntent: !!saved.playing,
          owns: true, loading: true, row: saved.row, restoreSnapshot: true };
        if (allowed(info) && !S.nativePlaying) {
          S.phase = 'loading';
          trace('startup-web-restore', { id: saved.id, position: saved.position, playing: !!saved.playing });
          void loadOwned({ seq: null, command: 'audioplayer.load', params: [saved.id, info] }, S.current);
        } else {
          S.current.restoreSelection = true; S.current.loading = false;
          void restoreNative('page-reload');
        }
      }
    }
    } catch (error) { trace('reload-recovery-error', { reason: error.message }); }
  }
  window.gaplessMac = {
    version: gaplessMacBuild.version, status: () => {
      reconcile(); const c = S.current;
      return { enabled: S.enabled, savingConfig: S.savingConfig, compatible: S.compatible, id: c?.id, phase: S.phase,
        ownsPlayback: !!c?.owns, playing: c?.owns ? !!c.playing : S.nativePlaying,
        playbackMode: 'continuous-web', loading: !!c?.loading, nativeOutputGated: !!S.nativeGate,
        startup: { ...bridge.startup }, awaitingGesture: !!c?.awaitingGesture,
        nativeTransport: { ...bridge.nativeTransport },
        seekPending: !!c?.nativeSeekTokens?.size, seekSettling: performance.now() < (c?.seekStableAt || 0),
        position: position(), duration: c?.duration, requestedLevel: c?.requestedLevel, actualLevel: c?.level || c?.info?.level,
        sourceRate: c?.entry?.spec.rate, decodedRate: c?.entry?.buffer.sampleRate, ...clock.status(),
        sourceBits: c?.entry?.spec.bits, sourceChannels: c?.entry?.spec.channels,
        nativeAudioPolicy: S.enabled ? 'gapless-priority' : 'native',
        suppressedNativeAudioSettings: c?.owns && S.enabled ? nativeAudioPreferences(state()) : [],
        resourceOrigin: c?.entry?.origin || null,
        next: nextTrack()?.id, scheduled: S.scheduled?.id, claiming: S.claim,
        memory: resources.status(), mode: state()?.playing?.playingMode, nativeAllowed: allowed(c?.info),
        lastFallback: S.lastFallback && { ...S.lastFallback },
        nativeCacheSource: nativeSource?.status(),
        nativeCacheFill: nativeFill.status(), recentId: recentEntries.at(-1)?.entry.id, localSource: !!c?.entry?.source.localKey,
        queueVersion: S.queueVersion, loadEpoch: S.epoch, controlRevision: S.revision,
        systemMedia: media?.status(), visualization: { ...visual.status(), renderClock: visualRenderHooks.size ? 'output' : 'pending',
          renderClockHooks: [...visualRenderHooks.keys()] } };
    }, trace: () => [...log], disable, restoreNative,
  };
  bridge.readyForStartup = () => !!(S.enabled && S.compatible && S.store && !S.recovering);
  bridge.flushStartup(); consumeRecovery();
  trace('ready', { compatible: S.compatible, appVersion: window.APP_CONF?.appver });
});
