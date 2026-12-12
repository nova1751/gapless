/* MIT. Publish the music clock and route system commands to its current owner. */
(() => {
  'use strict';
  class MacMediaSession {
    constructor({ snapshot, seek, cancelSeek, onSeekStart, onSeekIdle, transport, trace }) {
      this.snapshot = snapshot; this.seek = seek; this.transport = transport; this.trace = trace; this.media = navigator.mediaSession;
      this.cancelSeek = cancelSeek; this.onSeekStart = onSeekStart; this.onSeekIdle = onSeekIdle;
      this.supported = !!(this.media?.setActionHandler && this.media.setPositionState && globalThis.MediaMetadata);
      this.active = false; this.failed = false; this.generation = 0; this.positionAt = -Infinity;
      this.publishedPosition = null; this.publishedDuration = null; this.publishedPlaying = null;
      this.actions = ['play', 'pause', 'previoustrack', 'nexttrack', 'seekto'];
      this.coalescer = globalThis.GaplessMediaSeekCoalescer && new globalThis.GaplessMediaSeekCoalescer({
        onCommit: async (id, value, instanceKey, _generation, requestId) => {
          const s = this.snapshot();
          if (!this.active || !s?.owns || s.canSeek === false || s.id !== id) return false;
          if (s.instanceKey && instanceKey && s.instanceKey !== instanceKey) return false;
          return this.seek(id, value, instanceKey, requestId);
        },
        onCancelInFlight: (id, instanceKey, requestId) => this.cancelSeek?.(id, instanceKey, requestId),
        onOptimisticPosition: (instanceKey, value) => {
          if (instanceKey && Number.isFinite(value)) {
            this.onSeekStart?.(instanceKey);
            this.publishPosition(value);
          } else {
            this.onSeekIdle?.();
            this.sync(true);
          }
        },
        onTrace: (event, detail) => this.trace(event, detail),
      });
    }
    publishPosition(position, snapshot = null, effectivePlaying = this.playing, force = false) {
      if (!this.supported || this.failed || !this.active) return;
      const s = snapshot || this.snapshot();
      if (!s?.owns || !Number.isFinite(s.duration) || s.duration <= 0) return;
      const clamped = Math.max(0, Math.min(s.duration, position));
      const now = performance.now();
      const playingFlag = Boolean(effectivePlaying);
      if (
        !force &&
        this.positionAt !== -Infinity &&
        now - this.positionAt < 50 &&
        this.publishedDuration === s.duration &&
        this.publishedPlaying === playingFlag &&
        this.revision === s.revision &&
        Number.isFinite(this.publishedPosition) &&
        Math.abs(clamped - this.publishedPosition) < 0.02
      ) {
        return;
      }
      try {
        this.media.setPositionState({ duration: s.duration, playbackRate: 1,
          position: clamped });
        this.positionAt = now;
        this.publishedPosition = clamped;
        this.publishedDuration = s.duration;
        this.publishedPlaying = playingFlag;
        this.revision = s.revision;
      } catch (error) { this.fail(error); }
    }
    acquire() {
      // Chromium needs a persistent media element for the system session. This
      // unmuted, all-zero carrier never receives music or changes its gain.
      const bytes = new ArrayBuffer(44 + 8000 * 2 * 8), view = new DataView(bytes);
      const text = (at, value) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
      text(0, 'RIFF'); view.setUint32(4, bytes.byteLength - 8, true); text(8, 'WAVE');
      text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
      view.setUint16(22, 1, true); view.setUint32(24, 8000, true); view.setUint32(28, 16000, true);
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data');
      view.setUint32(40, bytes.byteLength - 44, true);
      this.url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
      this.audio = new Audio(this.url); this.audio.loop = true; this.active = true; this.generation++;
      this.key = ''; this.playing = null; this.revision = -1; this.positionAt = -Infinity;
      this.publishedPosition = null; this.publishedDuration = null; this.publishedPlaying = null;
      this.instanceKey = null; this.metadataInstanceKey = null; this.lastCanSeek = true;
      this.coalescer?.cancel();
      for (const action of this.actions) this.media.setActionHandler(action, detail => {
        this.trace('system-media-action', {
          action,
          fastSeek: action === 'seekto' ? Boolean(detail?.fastSeek) : undefined,
          seekTime: action === 'seekto' && Number.isFinite(detail?.seekTime) ? Number(detail.seekTime.toFixed(3)) : undefined,
        });
        if (action === 'seekto') this.requestSeek(detail?.seekTime, Boolean(detail?.fastSeek));
        else this.requestTransport(action);
      });
      this.trace('system-media-acquired');
    }
    requestTransport(action, source = 'media') {
      const s = this.snapshot(), now = performance.now();
      const group = ['play', 'pause', 'toggle'].includes(action) ? 'playback' : action;
      // One Control Center command reaches both the native hotkey bridge and
      // Chromium, measured 89-170 ms apart; 80 ms let a single Next skip twice.
      // Merge the other channel's copy within 1 s, but keep two quick presses
      // on the same channel (beyond 80 ms) as two commands.
      const last = this.lastTransport;
      if (last?.group === group
        && (now - last.at < 80 || (last.source !== source && now - last.at < 1000))) return true;
      const isPlaybackControl = group === 'playback';
      const ready = isPlaybackControl ? (s?.transportReady ?? s?.controlsReady) !== false : s?.controlsReady !== false;
      if (!this.active || !s?.owns || !ready) return false;
      this.lastTransport = { group, at: now, source };
      if (action === 'toggle') {
        const isPlaying = Boolean(s.playing || (s.canSeek !== false && s.seekPending && s.seekPlaying));
        action = isPlaying ? 'pause' : 'play';
      }
      if (action === 'nexttrack' || action === 'previoustrack') this.coalescer?.cancel();
      else if (action === 'pause') this.coalescer?.clearGrace();
      try {
        this.transport(s.id, action);
        this.sync(true);
      } catch (error) { this.trace('system-media-control-error', { action, reason: error.message }); }
      return true;
    }
    async prepare() {
      // Establish the carrier while native music still plays, before parking
      // that backend. Never stop music merely to initialize system controls.
      this.sync(true);
      if (this.ready) await this.ready;
    }
    clearSeekGrace() {
      this.coalescer?.clearGrace();
    }
    hasPendingSeek(instanceKey) {
      if (!this.active) return false;
      if (this.coalescer) return this.coalescer.activeFor(instanceKey);
      return Boolean(this.pendingSeek || this.seeking);
    }
    cancelSeekForExternal() {
      this.coalescer?.cancel();
      this.pendingSeek = null;
      this.onSeekIdle?.();
    }
    requestSeek(target, fastSeek = false) {
      const s = this.snapshot();
      if (!this.active || !s?.owns || s.controlsReady === false || s.canSeek === false || !Number.isFinite(target)) return;
      const instanceKey = s.instanceKey || s.id;
      if (this.instanceKey && this.instanceKey !== instanceKey) {
        this.coalescer?.cancel();
      }
      this.instanceKey = instanceKey;
      if (this.coalescer) {
        this.coalescer.request({ id: s.id, instanceKey, target, duration: s.duration, currentPosition: s.position, fastSeek });
        return;
      }
      const value = Math.max(0, Math.min(s.duration - 0.001, target)), now = performance.now();
      if (this.lastSeek?.id === s.id && now - this.lastSeek.at < 80
        && Math.abs(this.lastSeek.value - value) < 0.02) return;
      this.lastSeek = { id: s.id, value, at: now };
      if (Math.abs(s.position - value) < 0.02) { this.sync(true); return; }
      this.pendingSeek = { id: s.id, value, generation: this.generation };
      if (this.seeking) this.cancelSeek?.(s.id);
      void this.flushSeek();
    }
    async flushSeek() {
      if (this.seeking) return;
      this.seeking = true;
      try {
        while (this.pendingSeek) {
          const request = this.pendingSeek, s = this.snapshot(); this.pendingSeek = null;
          if (!this.active || !s?.owns || s.id !== request.id || request.generation !== this.generation) continue;
          try { await this.seek(request.id, request.value); }
          catch (error) {
            this.trace('system-media-seek-error', { reason: error.message });
            if (this.pendingSeek) continue;
            this.sync(true); continue;
          }
          const current = this.snapshot();
          if (!this.active || !current?.owns || current.id !== request.id || request.generation !== this.generation) continue;
          if (this.pendingSeek) continue;
          this.trace('system-media-seek', { id: request.id, position: request.value });
          this.sync(true);
        }
      } catch (error) {
        this.pendingSeek = null; this.trace('system-media-seek-error', { reason: error.message });
        this.sync(true);
      } finally { this.seeking = false; this.sync(true); }
    }
    sync(force = false) {
      if (!this.supported || this.failed) return;
      try {
        const s = this.snapshot();
        if (!s?.owns) { this.release(); return; }
        if (!this.active) { if (!s.playing || s.canAcquire === false) return; this.acquire(); }
        const instanceKey = s.instanceKey || s.id;
        const canSeek = s.canSeek !== false;
        const canSeekDropped = this.lastCanSeek !== false && !canSeek;
        this.lastCanSeek = canSeek;
        const instanceChanged = Boolean(this.instanceKey && this.instanceKey !== instanceKey);
        if (instanceChanged) this.coalescer?.cancel();
        if (!canSeek) {
          const hadPendingSeek = Boolean(this.coalescer?.active || this.pendingSeek || this.seeking);
          this.coalescer?.cancel();
          this.coalescer?.clearGrace();
          if (canSeekDropped && hadPendingSeek) force = true;
        }
        this.instanceKey = instanceKey;
        const m = s.metadata;
        if (m) {
          const key = JSON.stringify([s.id, m.songName, m.artistName, m.albumName, m.url]);
          if (key !== this.key) {
            this.key = key; this.positionAt = -Infinity;
            this.media.metadata = new MediaMetadata({ title: m.songName || '', artist: m.artistName || '',
              album: m.albumName || '', artwork: m.url ? [{ src: m.url }] : [] });
          }
          this.metadataInstanceKey = instanceKey;
        } else if (this.key && this.metadataInstanceKey !== instanceKey) {
          this.key = ''; this.positionAt = -Infinity;
          this.metadataInstanceKey = instanceKey;
          this.media.metadata = null;
        }
        // Only hold playbackState steady during an active seek when the player
        // still intends to play (never mask an explicit user pause or fallback).
        if (!s.playing && (!canSeek || (!s.seekPending && !this.coalescer?.active))) {
          this.coalescer?.clearGrace();
        }
        const effectivePlaying =
          s.playing ||
          Boolean(canSeek && s.seekPending && s.seekPlaying) ||
          Boolean(canSeek && this.playing && s.seekPending && this.coalescer?.inGrace(instanceKey));
        if (this.playing !== effectivePlaying) {
          this.playing = effectivePlaying; this.positionAt = -Infinity;
          const playEpoch = this.playEpoch = (this.playEpoch || 0) + 1;
          this.media.playbackState = effectivePlaying ? 'playing' : 'paused';
          if (effectivePlaying) {
            const generation = this.generation;
            this.ready = this.audio.play().catch(error => {
              if (this.active && generation === this.generation && playEpoch === this.playEpoch) this.fail(error);
            });
          } else this.audio.pause();
        }
        const coalescing = canSeek && Boolean(this.coalescer?.active);
        const anchorPosition = Number.isFinite(s.anchorPosition) ? s.anchorPosition : null;
        const basePosition =
          anchorPosition !== null
            ? anchorPosition
            : canSeek && Number.isFinite(s.seekTarget)
              ? s.seekTarget
              : s.position;
        const optimisticPosition =
          canSeek && this.coalescer
            ? this.coalescer.displayPosition(instanceKey, basePosition)
            : basePosition;
        const seeking = canSeek && (coalescing || !!this.pendingSeek || !!this.seeking || !!s.seekPending);
        const durationChanged =
          Number.isFinite(s.duration) && s.duration > 0 && this.publishedDuration !== s.duration;
        const now = performance.now();
        const expectedPosition =
          this.positionAt !== -Infinity && Number.isFinite(this.publishedPosition)
            ? this.publishedPosition +
              (this.publishedPlaying ? Math.max(0, now - this.positionAt) / 1000 : 0)
            : null;
        // Avoid periodic 1s setPositionState heartbeats during steady playback: macOS 26
        // Control Center resets active slider clicks/drags on incoming MPNowPlayingInfoCenter
        // position updates. Rely on playbackRate: 1 extrapolation and republish only on
        // state/revision/duration changes or real clock drift (>= 0.5 s) while the clock is advancing.
        const clockRunning = s.clockRunning !== undefined ? Boolean(s.clockRunning) : effectivePlaying;
        const positionChanged =
          Number.isFinite(optimisticPosition) &&
          Number.isFinite(this.publishedPosition) &&
          Math.abs(optimisticPosition - this.publishedPosition) >= 0.02;
        const midTrackFrozen =
          Number.isFinite(optimisticPosition) &&
          Number.isFinite(s.duration) &&
          optimisticPosition < s.duration - 0.05;
        const drifted =
          effectivePlaying &&
          clockRunning &&
          (positionChanged || midTrackFrozen) &&
          anchorPosition === null &&
          expectedPosition !== null &&
          Math.abs(optimisticPosition - expectedPosition) >= 0.5;
        if (
          seeking &&
          Number.isFinite(optimisticPosition) &&
          (force || this.positionAt === -Infinity || durationChanged)
        ) {
          this.publishPosition(optimisticPosition, s, effectivePlaying, false);
        } else if (
          !seeking &&
          (force ||
            s.revision !== this.revision ||
            this.positionAt === -Infinity ||
            durationChanged ||
            drifted)
        ) {
          this.publishPosition(optimisticPosition, s, effectivePlaying, force);
        }
      } catch (error) { this.fail(error); }
    }
    reassert(includeState = false) {
      // Repair the shared MPNowPlayingInfoCenter after the native player wrote its own
      // entry. Chromium de-duplicates unchanged sessions, so a 1 ms alternating nudge
      // forces it to push its full info dictionary (title, artwork, elapsed, rate) again.
      if (!this.supported || this.failed || !this.active) return;
      // Never fight an active Control Center drag. Queued and in-flight targets are
      // republished via displayPosition, so a native write cannot snap back to 0:00.
      if (this.coalescer?.scrub) return;
      try {
        const s = this.snapshot();
        if (!s?.owns || !Number.isFinite(s.duration) || s.duration <= 0) return;
        this.sync();
        if (!this.active) return;
        if (includeState && this.playing) {
          this.media.playbackState = 'paused';
          this.media.playbackState = 'playing';
        }
        const canSeek = s.canSeek !== false, instanceKey = s.instanceKey || s.id;
        const anchor = Number.isFinite(s.anchorPosition) ? s.anchorPosition
          : canSeek && Number.isFinite(s.seekTarget) ? s.seekTarget : s.position;
        const base = canSeek && this.coalescer ? this.coalescer.displayPosition(instanceKey, anchor) : anchor;
        if (!Number.isFinite(base)) return;
        let nudge = this.nudge = this.nudge > 0 ? -0.001 : 0.001;
        if (base + nudge < 0 || base + nudge > s.duration) nudge = this.nudge = -nudge;
        this.publishPosition(base + nudge, s, this.playing, true);
        this.trace('system-media-reassert', { state: includeState });
      } catch (error) { this.fail(error); }
    }
    fail(error) {
      this.release(); this.failed = true;
      // A display failure must not stop gapless music or start the native backend.
      this.trace('system-media-unavailable', { reason: error.name || error.message });
    }
    retry() { if (this.failed) { this.failed = false; this.sync(); } }
    release() {
      if (!this.active && !this.audio && !this.url) return;
      this.active = false; this.generation++; this.instanceKey = null; this.metadataInstanceKey = null;
      this.positionAt = -Infinity; this.publishedPosition = null; this.publishedDuration = null; this.publishedPlaying = null;
      this.coalescer?.cancel(); this.pendingSeek = null; this.lastSeek = null; this.ready = null;
      this.lastTransport = null;
      if (this.audio) {
        try { this.audio.pause(); this.audio.removeAttribute('src'); this.audio.load(); } catch { /* Element is being discarded. */ }
        this.audio = null;
      }
      this.onSeekIdle?.();
      if (this.url) URL.revokeObjectURL(this.url); this.url = null;
      for (const action of this.actions) try { this.media.setActionHandler(action, null); } catch { /* Partial acquire. */ }
      try { this.media.playbackState = 'none'; this.media.metadata = null; this.media.setPositionState(); }
      catch { /* The real native playback workflow republishes its own state. */ }
      this.trace('system-media-released');
    }
    status() { return { supported: this.supported, active: this.active, failed: this.failed,
      seekPending: Boolean(this.coalescer?.active || this.pendingSeek || this.seeking) }; }
  }
  globalThis.GaplessMacMediaSession = MacMediaSession;
})();
