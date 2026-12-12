/* MIT. Reusable MediaSession fastSeek coalescer & optimistic position guard. */
(() => {
  'use strict';

  const DEFAULT_FAST_SEEK_COMMIT_MS = 180;
  const DEFAULT_DUPLICATE_WINDOW_MS = 80;
  const DEFAULT_SEEK_TOLERANCE = 0.02;
  const DEFAULT_GRACE_MS = 180;
  const DEFAULT_TIMER_COMMIT_DEDUP_MS = 250;
  const DEFAULT_TIMER_COMMIT_POSITION_TOLERANCE = 0.25;

  class MediaSeekCoalescer {
    constructor(options = {}) {
      this.fastSeekCommitMs = options.fastSeekCommitMs ?? DEFAULT_FAST_SEEK_COMMIT_MS;
      this.duplicateWindowMs = options.duplicateWindowMs ?? DEFAULT_DUPLICATE_WINDOW_MS;
      this.tolerance = options.tolerance ?? DEFAULT_SEEK_TOLERANCE;
      this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
      this.timerCommitDedupMs = options.timerCommitDedupMs ?? DEFAULT_TIMER_COMMIT_DEDUP_MS;
      this.timerCommitPositionTolerance =
        options.timerCommitPositionTolerance ?? DEFAULT_TIMER_COMMIT_POSITION_TOLERANCE;
      this.now = options.now ?? (() => performance.now());
      this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
      this.clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));
      this.onCommit = options.onCommit;
      this.onCancelInFlight = options.onCancelInFlight;
      this.onOptimisticPosition = options.onOptimisticPosition;
      this.onTrace = options.onTrace ?? (() => {});

      this.generation = 0;
      this.flushGen = 0;
      this.requestSeq = 0;
      this.scrub = null;
      this.scrubTimer = null;
      this.pending = null;
      this.seeking = false;
      this.inFlight = null;
      this.lastRequest = null;
      this.timerCommit = null;
      this.graceUntil = -Infinity;
      this.graceInstance = null;
    }

    get active() {
      return Boolean(this.scrub || this.pending || this.seeking);
    }

    activeFor(instanceKey) {
      if (!instanceKey) return this.active;
      return Boolean(
        (this.scrub && this.scrub.instanceKey === instanceKey) ||
        (this.pending && this.pending.instanceKey === instanceKey) ||
        (this.seeking && this.inFlight && this.inFlight.instanceKey === instanceKey),
      );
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
        this.timerCommit = null;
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
          this.enqueueCommit(committed.id, committed.instanceKey, committed.value, gen, true);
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

      // Only deduplicate a trailing release (fastSeek=false) that directly completes an
      // earlier 180ms fastSeek timer commit for the exact same gesture & target with no
      // newer seek queued behind it. If that timer commit is still in flight, stash the
      // release so it retries once if the in-flight commit fails/cancels. Once playback has
      // moved away from the timer-committed target, a discrete click back to that target is
      // a fresh seek and must NOT be swallowed.
      if (
        !hadScrub &&
        !this.pending &&
        this.timerCommit &&
        this.timerCommit.instanceKey === instanceKey &&
        Math.abs(this.timerCommit.value - value) < this.tolerance
      ) {
        if (!this.timerCommit.done) {
          this.timerCommit.deferredRelease = { id, instanceKey, value, generation: this.generation };
          this.onOptimisticPosition?.(instanceKey, value);
          return false;
        }
        const nearTimerTarget =
          !Number.isFinite(currentPosition) ||
          Math.abs(currentPosition - this.timerCommit.value) < this.timerCommitPositionTolerance;
        if (now - this.timerCommit.doneAt < this.timerCommitDedupMs && nearTimerTarget) {
          this.timerCommit = null;
          this.onOptimisticPosition?.(null, null);
          return false;
        }
      }
      this.timerCommit = null;

      if (!hadScrub && !this.seeking && !this.pending && Math.abs(currentPosition - value) < this.tolerance) {
        this.onOptimisticPosition?.(null, null);
        return false;
      }

      this.onOptimisticPosition?.(instanceKey, value);
      this.enqueueCommit(id, instanceKey, value, this.generation, false);
      return true;
    }

    enqueueCommit(id, instanceKey, value, generation, fromTimer = false) {
      const requestId = ++this.requestSeq;
      const prevInFlight = this.inFlight;
      if (fromTimer) {
        this.timerCommit = {
          id,
          instanceKey,
          value,
          requestId,
          done: false,
          doneAt: -Infinity,
          deferredRelease: null,
        };
      }
      this.pending = { id, instanceKey, value, generation, requestId };
      this.graceInstance = instanceKey;
      this.graceUntil = this.now() + this.graceMs;
      if (this.seeking && this.flushGen === generation && prevInFlight) {
        this.onCancelInFlight?.(prevInFlight.id, prevInFlight.instanceKey, prevInFlight.requestId);
      }
      void this.flush(generation);
      return requestId;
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
          let failed = false;
          try {
            const committed = await this.onCommit?.(
              request.id,
              request.value,
              request.instanceKey,
              request.generation,
              request.requestId,
            );
            if (committed === false) failed = true;
          } catch (error) {
            failed = true;
            if (this.generation === generation) {
              this.onTrace('system-media-seek-error', { reason: error?.message || String(error) });
            }
          } finally {
            if (this.inFlight === request) this.inFlight = null;
          }
          if (this.timerCommit?.requestId === request.requestId) {
            const tc = this.timerCommit;
            if (failed) {
              this.timerCommit = null;
              if (tc.deferredRelease && this.generation === generation && !this.pending) {
                const retry = tc.deferredRelease;
                this.pending = {
                  id: retry.id,
                  instanceKey: retry.instanceKey,
                  value: retry.value,
                  generation,
                  requestId: ++this.requestSeq,
                };
              }
            } else if (tc.deferredRelease) {
              // Deferred release already satisfied by this succeeded commit.
              this.timerCommit = null;
            } else {
              tc.done = true;
              tc.doneAt = this.now();
            }
          }
          if (this.generation !== generation) return;
          if (this.pending) continue;
          if (!failed) {
            this.onTrace('system-media-seek', { id: request.id, position: request.value });
          }
        }
      } finally {
        if (this.flushGen === generation) {
          this.seeking = false;
          this.inFlight = null;
          if (!this.scrub && !this.pending) {
            this.onOptimisticPosition?.(null, null);
          }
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
      this.timerCommit = null;
      this.clearGrace();
      if (prevInFlight) {
        try {
          this.onCancelInFlight?.(prevInFlight.id, prevInFlight.instanceKey, prevInFlight.requestId);
        } catch {}
      }
    }
  }

  globalThis.GaplessMediaSeekCoalescer = MediaSeekCoalescer;
})();
