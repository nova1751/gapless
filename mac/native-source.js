/* MIT. Mac 3.1.12 native acquisition; only native writes UC/IDX. No Play. */
(() => {
  'use strict';
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const PARK_IDLE_MS = 900, FILL_COMPLETE_POLL_MS = 500;
  class NativeSource {
    constructor({ bridge, cache, valid, ensureGate, refresh, priority, trace, canPark = null }) {
      Object.assign(this, { bridge, cache, valid, ensureGate, refresh, priority, trace, canPark });
      this.parkTimer = null; this.needsPark = false;
      this.queue = new globalThis.WindowsNativeCacheQueue(this);
      this.active = null; this.retired = new Set(); this.serial = 0; this.fault = null;
      this.prefix = Date.now().toString(36);
      this.clearTimers = [];
      this.recentStops = [];
      this.stats = { batches: 0, reads: 0, hits: 0, refreshes: 0, failures: 0 };
    }
    owns(id) { return id != null && (id === this.active?.id || this.retired.has(id)); }
    observe(name, args) {
      return name.startsWith('audioplayer.') && this.owns(args?.[0]);
    }
    cancel() { this.queue.clear(); }
    park() {
      // Native keeps the last loaded item as its own current item even after Stop,
      // and answers macOS Control Center commands (seek/pause/play) on it, rewriting
      // Now Playing (paused, old position) for whatever track Web is playing. Replace
      // it with an empty item that never loads, so native has nothing to act on.
      // Its events are retired like a cache job and never reach the host UI.
      this.needsPark = false;
      const id = 'gp_park_' + this.prefix + '_' + (++this.serial);
      this.retired.add(id);
      if (this.retired.size > 256) this.retired.delete(this.retired.values().next().value);
      void this.bridge.raw('audioplayer.load', [id, { playId: id }], 1500).catch(() => {});
    }
    // Every native Load (job or park) rewrites macOS Now Playing as idle/paused,
    // measured at 0.15-0.65 s of visible Control Center flicker each. Back-to-back
    // jobs replace the stopped item anyway, so park once after the lane goes idle.
    schedulePark() {
      clearTimeout(this.parkTimer);
      this.parkTimer = setTimeout(() => {
        this.parkTimer = null;
        // A job may still be re-checking its index after Stop; try again once idle.
        if (this.active || this.queue.running || this.queue.queue.length) {
          if (this.needsPark) this.schedulePark();
          return;
        }
        // Never load an empty item over native's own playback after a restore.
        if (this.canPark && !this.canPark()) return;
        this.park();
      }, PARK_IDLE_MS);
    }
    cancelPark() { clearTimeout(this.parkTimer); this.parkTimer = null; }
    resetFault() {
      // A failed Stop leaves the old native writer unconfirmed. A toggle must
      // not silently reopen that lane; only the recoverable clear timeout can
      // be reset after all cleanup and clear barriers have finished.
      if (!this.active && !this.queue.running && !this.clearTimers.length
        && this.fault === 'native-only-cache-clear-timeout') {
        this.fault = null;
        this.trace('native-cache-fault-reset');
      }
    }
    async beginClear() {
      const timer = setTimeout(() => {
        // A later clear deadline must not turn an unconfirmed Stop into the
        // recoverable timeout that resetFault is allowed to release.
        if (this.fault !== 'native-only-cache-stop-failed') this.fault = 'native-only-cache-clear-timeout';
        this.finishClear();
      }, 10000);
      this.clearTimers.push(timer);
      await this.quiesce();
      // Observe recently written indexes without rewriting native cache. A
      // stable window is a bounded mitigation, never an atomic flush claim.
      const sources = this.recentStops.filter(item => performance.now() - item.at < 2000).map(item => item.source);
      if (!sources.length) { await delay(500); return; }
      const controller = new AbortController(), started = performance.now();
      const deadline = setTimeout(() => controller.abort(), 2000);
      let previous, stableAt = started;
      try {
        while (!controller.signal.aborted) {
          const stamp = await this.cache.indexStamp(sources, controller.signal), now = performance.now();
          if (stamp !== previous) { previous = stamp; stableAt = now; }
          if (now - started >= 500 && now - stableAt >= 250) {
            this.trace('native-cache-settled', { waitMs: Math.round(now - started) }); return;
          }
          await delay(50);
        }
        this.trace('native-cache-settle-timeout');
      } catch { this.trace('native-cache-settle-unavailable'); }
      finally {
        clearTimeout(deadline);
        const remaining = 500 - (performance.now() - started);
        if (remaining > 0) await delay(remaining);
      }
    }
    finishClear() { const timer = this.clearTimers.shift(); if (timer) clearTimeout(timer); }
    async quiesce() {
      this.cancel();
      const deadline = performance.now() + 4000;
      while (this.queue.running) {
        if (performance.now() > deadline) throw new Error('native-only-cache-stop-timeout');
        await delay(10);
      }
      // Keep the previous guarantee: no stopped job item survives a quiesce.
      if (this.parkTimer) { this.cancelPark(); this.park(); }
    }
    async batch({ source, position, signal, budgetMs, wantRange = null }) {
      if (this.fault) throw new Error(this.fault);
      const job = { id: source.songId + '_gp_cache_' + this.prefix + '_' + (++this.serial), signal, source };
      const check = () => {
        if (signal.aborted || !this.valid(source)) throw new Error('cancelled');
      };
      const pending = promise => this.cache.wait(promise, signal);
      let waiter, loaded = false;
      this.cancelPark();
      this.active = job;
      try {
        check(); await this.ensureGate(source); check();
        const refreshed = await pending(this.refresh(source)); check();
        if (refreshed.md5 !== source.md5 || refreshed.level !== source.level
          || Number(refreshed.fileSize) !== Number(source.size)) throw new Error('native-only-cache-source-changed');
        waiter = this.bridge.waitNative('audioplayer.onLoad', args => args[0] === job.id, 3000);
        void waiter.promise.catch(() => {});
        loaded = true;
        await pending(this.bridge.raw('audioplayer.load', [job.id, { ...refreshed, playId: job.id }], 2000));
        const result = await pending(waiter.promise); check(); waiter.cancel(); waiter = null;
        if (Number(result[1]?.code) !== 0) throw new Error('native-only-cache-load');
        const token = job.id + '|seek';
        waiter = this.bridge.waitNative('audioplayer.onSeek', args => args[0] === job.id && args[1] === token, 3000);
        void waiter.promise.catch(() => {});
        await pending(this.bridge.raw('audioplayer.seek', [job.id, token, position], 2000));
        const sought = await pending(waiter.promise); check();
        if (Number(sought[2]) !== 0) throw new Error('native-only-cache-seek');
        const until = performance.now() + budgetMs;
        let pollAt = performance.now() + FILL_COMPLETE_POLL_MS;
        while (performance.now() < until) {
          check(); await delay(20);
          // A background fill (no wanted range) may run long so one Load covers
          // the whole file; end it as soon as native has committed everything.
          if (!wantRange && performance.now() >= pollAt) {
            pollAt = performance.now() + FILL_COMPLETE_POLL_MS;
            const progress = await pending(this.cache.snapshotSource(source, signal)).catch(() => null); check();
            if (progress?.complete) break;
          }
        }
      } finally {
        waiter?.cancel();
        this.retired.add(job.id);
        if (this.retired.size > 256) this.retired.delete(this.retired.values().next().value);
        try {
          if (loaded) {
            this.recentStops = this.recentStops.filter(item => performance.now() - item.at < 2000);
            this.recentStops.push({ source: { songId: source.songId, md5: source.md5, level: source.level }, at: performance.now() });
            await this.bridge.raw('audioplayer.stop', [job.id], 1500);
            this.needsPark = true;
          }
        } catch (error) {
          this.fault = 'native-only-cache-stop-failed';
          throw new Error(this.fault);
        } finally {
          if (this.active === job) this.active = null;
          // This job cancelled any pending park. Re-arm it for the last stopped
          // item even if this job failed before its own Load.
          if (this.needsPark && this.fault !== 'native-only-cache-stop-failed') this.schedulePark();
        }
      }
      check();
      // Stop is followed by a verified committed index, never by an assumed
      // delay/percentage/file-length definition of valid audio bytes. Re-check
      // briefly if the desired interval has not yet flushed to disk.
      let coverage;
      for (const wait of wantRange ? [30, 60, 80] : [30]) {
        await delay(wait); check();
        coverage = await pending(this.cache.snapshotSource(source, signal)); check();
        if (!wantRange || (coverage && !globalThis.GaplessCacheCoverage.missing(coverage, wantRange[0], wantRange[1]).length)) break;
      }
      this.stats.batches++;
      this.trace('native-cache-batch', { id: String(source.songId), position, complete: !!coverage?.complete });
      return coverage;
    }
    async open(ref, info, signal) {
      const source = { ...info, _gpAccount: ref.account };
      let points, rate, committed;
      const read = async (start, end, requestSignal) => {
        const controller = new AbortController();
        const abort = () => controller.abort();
        if (requestSignal.aborted) abort();
        requestSignal.addEventListener('abort', abort, { once: true });
        let timedOut = false;
        const readDeadline = performance.now() + 8000;
        const timeout = setTimeout(() => { timedOut = true; abort(); }, 8000), inputSignal = controller.signal;
        let refreshedReads = 0, seekBatches = 0, lastGapStart = null, lastBatchOverheadMs = 0, lastCoveredBytes = 0;
        const coveredInRange = cov => {
          if (!cov) return 0;
          const miss = globalThis.GaplessCacheCoverage.missing(cov, start, end)
            .reduce((sum, [a, b]) => sum + Math.max(0, b - a), 0);
          return Math.max(0, (end - start) - miss);
        };
        try {
          for (;;) {
            if (inputSignal.aborted || !this.valid(source)) throw new Error('cancelled');
            if (this.fault) throw new Error(this.fault);
            if (this.clearTimers.length) { await delay(20); continue; }
            try {
              let coverage = committed?.generation === this.cache.generation ? committed
                : await this.cache.snapshotSource(source, inputSignal);
              let gaps = coverage ? globalThis.GaplessCacheCoverage.missing(coverage, start, end) : [[start, end]];
              if (gaps.length && committed && coverage === committed) {
                // Another reader or background fill may already have committed
                // this interval. Refresh before starting another native batch.
                coverage = await this.cache.snapshotSource(source, inputSignal);
                gaps = coverage ? globalThis.GaplessCacheCoverage.missing(coverage, start, end) : [[start, end]];
              }
              if (gaps.length) {
                const gapStart = gaps[0][0];
                const stalledOnGap = lastGapStart === gapStart;
                lastGapStart = gapStart;
                const coveredBefore = coveredInRange(coverage);
                const madeProgress = seekBatches > 0 && coveredBefore > lastCoveredBytes;
                lastCoveredBytes = coveredBefore;
                const position = points
                  ? (stalledOnGap
                    ? globalThis.GaplessCacheCoverage.seekIntoGap(gapStart, points, rate)
                    : globalThis.GaplessCacheCoverage.seekBefore(gapStart, points, rate))
                  : 0;
                const priority = this.priority(source);
                const budgets = priority >= 100
                  ? (madeProgress ? [900, 1400, 2200] : [900, 1800, 2600])
                  : [1200, 1800, 2500];
                const planned = budgets[Math.min(budgets.length - 1, seekBatches++)];
                const overheadReserve = Math.max(400, Math.min(1500, Math.round(lastBatchOverheadMs)));
                const remaining = Math.floor(readDeadline - performance.now() - overheadReserve);
                if (remaining < 250) throw new Error('native-only-cache-read-timeout');
                const budgetMs = Math.min(planned, remaining);
                const batchStarted = performance.now();
                try {
                  coverage = await this.queue.request({ source, position, signal: inputSignal,
                    priority, budgetMs, wantRange: [start, end] });
                } catch (error) {
                  if (['native-cache-preempted', 'native-cache-cleared'].includes(error.message)) {
                    lastGapStart = null; continue;
                  }
                  throw error;
                }
                const batchElapsed = performance.now() - batchStarted;
                lastBatchOverheadMs = Math.max(0, batchElapsed - budgetMs);
                gaps = coverage ? globalThis.GaplessCacheCoverage.missing(coverage, start, end) : [[start, end]];
                if (gaps.length) continue;
              } else this.stats.hits++;
              committed = coverage;
              const bytes = await this.cache.readReadyRange(source, start, end, inputSignal, coverage);
              if (inputSignal.aborted || !this.valid(source)) throw new Error('cancelled');
              this.stats.reads++;
              return bytes;
            } catch (error) {
              if (inputSignal.aborted || !this.valid(source)) throw new Error('cancelled');
              // Both index and audio may briefly disappear when native commits
              // a file. Refresh once within the original deadline; persistent
              // failures still restore native, without a second Web download.
              if (['native-only-cache-changed', 'native-only-cache-read-unavailable'].includes(error.message)
                && refreshedReads++ < 1) {
                this.stats.refreshes++;
                this.trace('native-cache-read-refresh', { id: String(source.songId), reason: error.message });
                committed = null; continue;
              }
              throw error;
            }
          }
        } catch (error) {
          // The shared cache deadline aborts this read too; that is a timeout,
          // not a cancel, so it must not unlock the generic Web fallback.
          if (requestSignal.reason === 'cache-timeout') throw new Error('native-only-cache-read-timeout');
          if (requestSignal.aborted || !this.valid(source)) throw new Error('cancelled');
          // Do not let the generic cache fallback create a second Web download
          // after native acquisition has already started.
          this.stats.failures++;
          if (timedOut) throw new Error('native-only-cache-read-timeout');
          throw new Error(error.message.startsWith('native-only-') ? error.message : 'native-only-cache-' + error.message);
        } finally { clearTimeout(timeout); requestSignal.removeEventListener('abort', abort); }
      };
      const size = Number(source.size);
      const hasDiskCoverage = (targetSeconds, runwaySeconds = 2) => {
        const cov = committed;
        if (!cov || cov.generation !== this.cache.generation || !points || !rate) return false;
        if (cov.complete) return true;
        const startSample = Math.max(0, Math.floor(targetSeconds * rate));
        const endSample = Math.min(points[points.length - 1].sample, Math.ceil((targetSeconds + runwaySeconds) * rate));
        const first = points.findIndex((p, i) => i + 1 < points.length && p.sample <= startSample && points[i + 1].sample > startSample);
        if (first < 0) return false;
        let last = first;
        while (last + 1 < points.length && points[last + 1].sample < endSample) last++;
        const byteStart = points[first].offset;
        const byteEnd = Math.min(size, points[Math.min(points.length - 1, last + 1)].offset + 16);
        return !globalThis.GaplessCacheCoverage.missing(cov, byteStart, byteEnd).length;
      };
      const end = Math.min(size, 32768), head = await read(0, end, signal);
      return { kind: 'native-source', partial: true, hasDiskCoverage,
        response: new Response(head, { status: 206, headers: { 'content-range': `bytes 0-${end - 1}/${size}`,
          'content-length': String(end) } }),
        setIndex: (index, spec) => { points = index; rate = spec.rate; }, seekRange: read,
        verifyParts: (parts, verifySignal) => this.cache.verifyParts(source, parts, verifySignal) };
    }
    status() { return { ...this.stats, ...this.queue.status(), pendingClears: this.clearTimers.length, fault: this.fault }; }
  }
  globalThis.GaplessMacNativeSource = NativeSource;
})();
