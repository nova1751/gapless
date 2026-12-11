/* MIT. Reusable MediaSession fastSeek coalescer & optimistic position guard. */
(() => {
  'use strict';

  const DEFAULT_FAST_SEEK_COMMIT_MS = 180;
  const DEFAULT_DUPLICATE_WINDOW_MS = 80;
  const DEFAULT_SEEK_TOLERANCE = 0.02;
  const DEFAULT_GRACE_MS = 180;

  class MediaSeekCoalescer {
    constructor(options = {}) {
      this.fastSeekCommitMs = options.fastSeekCommitMs ?? DEFAULT_FAST_SEEK_COMMIT_MS;
      this.duplicateWindowMs = options.duplicateWindowMs ?? DEFAULT_DUPLICATE_WINDOW_MS;
      this.tolerance = options.tolerance ?? DEFAULT_SEEK_TOLERANCE;
      this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
      this.now = options.now ?? (() => performance.now());
      this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
      this.clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));
      this.onCommit = options.onCommit;
      this.onCancelInFlight = options.onCancelInFlight;
      this.onOptimisticPosition = options.onOptimisticPosition;
      this.onTrace = options.onTrace ?? (() => {});

      this.generation = 0;
      this.flushGen = 0;
      this.scrub = null;
      this.scrubTimer = null;
      this.pending = null;
      this.seeking = false;
      this.inFlight = null;
      this.lastRequest = null;
      this.graceUntil = -Infinity;
      this.graceInstance = null;
    }

    get active() {
      return Boolean(this.scrub || this.pending || this.seeking);
    }

    inGrace(instanceKey) {
      if (instanceKey && this.graceInstance !== instanceKey) return false;
      return this.now() < this.graceUntil;
    }

    clearGrace() {
      this.graceUntil = -Infinity;
      this.graceInstance = null;
    }

    /**
     * Return the optimistic seek position while scrubbing or committing a seek
     * for `instanceKey`, preventing the system Control Center slider from snapping
     * back to the pre-seek position.
     */
    displayPosition(instanceKey, fallbackPosition) {
      if (this.scrub && this.scrub.instanceKey === instanceKey) return this.scrub.value;
      if (this.pending && this.pending.instanceKey === instanceKey) return this.pending.value;
      if (this.seeking && this.inFlight && this.inFlight.instanceKey === instanceKey) {
        return this.inFlight.value;
      }
      return fallbackPosition;
    }

    request({ id, instanceKey = id, target, duration, currentPosition, fastSeek = false }) {
      if (!id || !instanceKey || !Number.isFinite(target) || !Number.isFinite(duration) || duration <= 0) {
        return false;
      }
      const value = Math.max(0, Math.min(duration - 0.001, target));
      const now = this.now();

      // macOS Control Center can deliver the exact same drag target twice in rapid succession.
      if (
        this.lastRequest &&
        this.lastRequest.instanceKey === instanceKey &&
        this.lastRequest.fastSeek === Boolean(fastSeek) &&
        now - this.lastRequest.at < this.duplicateWindowMs &&
        Math.abs(this.lastRequest.value - value) < this.tolerance
      ) {
        return false;
      }
      this.lastRequest = { instanceKey, value, fastSeek: Boolean(fastSeek), at: now };

      if (fastSeek) {
        this.scrub = { id, instanceKey, value, generation: this.generation };
        if (this.scrubTimer !== null) {
          this.clearTimer(this.scrubTimer);
          this.scrubTimer = null;
        }
        this.onOptimisticPosition?.(instanceKey, value);
        const gen = this.generation;
        this.scrubTimer = this.setTimer(() => {
          this.scrubTimer = null;
          if (!this.scrub || this.scrub.generation !== gen) return;
          const committed = this.scrub;
          this.scrub = null;
          this.enqueueCommit(committed.id, committed.instanceKey, committed.value, gen);
        }, this.fastSeekCommitMs);
        return true;
      }

      // Final release / discrete seek: clear any pending scrub timer and commit immediately.
      if (this.scrubTimer !== null) {
        this.clearTimer(this.scrubTimer);
        this.scrubTimer = null;
      }
      const hadScrub = this.scrub?.instanceKey === instanceKey;
      this.scrub = null;

      if (!hadScrub && !this.seeking && !this.pending && Math.abs(currentPosition - value) < this.tolerance) {
        this.onOptimisticPosition?.(instanceKey, value);
        return false;
      }

      this.onOptimisticPosition?.(instanceKey, value);
      this.enqueueCommit(id, instanceKey, value, this.generation);
      return true;
    }

    enqueueCommit(id, instanceKey, value, generation) {
      this.pending = { id, instanceKey, value, generation };
      this.graceInstance = instanceKey;
      this.graceUntil = this.now() + this.graceMs;
      if (this.seeking && this.flushGen === generation) this.onCancelInFlight?.(id, instanceKey);
      void this.flush(generation);
    }

    async flush(generation) {
      if (this.seeking && this.flushGen === generation) return;
      this.seeking = true;
      this.flushGen = generation;
      try {
        while (this.pending && this.generation === generation) {
          const request = this.pending;
          this.pending = null;
          if (request.generation !== generation) continue;
          this.inFlight = request;
          try {
            await this.onCommit?.(request.id, request.value, request.instanceKey, request.generation);
          } catch (error) {
            if (this.generation !== generation) return;
            this.onTrace('system-media-seek-error', { reason: error?.message || String(error) });
            if (this.pending) continue;
          } finally {
            if (this.inFlight === request) this.inFlight = null;
          }
          if (this.generation !== generation) return;
          if (this.pending) continue;
          this.onTrace('system-media-seek', { id: request.id, position: request.value });
        }
      } finally {
        if (this.flushGen === generation) {
          this.seeking = false;
          this.inFlight = null;
          this.onOptimisticPosition?.(null, null);
        }
      }
    }

    /** Invalidate all pending scrubs and queued seeks (on track switch, transport skip, or release). */
    cancel() {
      const prevInFlight = this.inFlight;
      this.generation++;
      if (this.scrubTimer !== null) {
        this.clearTimer(this.scrubTimer);
        this.scrubTimer = null;
      }
      this.scrub = null;
      this.pending = null;
      this.inFlight = null;
      this.seeking = false;
      this.lastRequest = null;
      this.clearGrace();
      if (prevInFlight) {
        try {
          this.onCancelInFlight?.(prevInFlight.id, prevInFlight.instanceKey);
        } catch {}
      }
    }
  }

  globalThis.GaplessMediaSeekCoalescer = MediaSeekCoalescer;
})();
