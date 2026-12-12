/* MIT. Bounded native disk fill; metadata only, foreground output always wins. */
(() => {
  'use strict';
  class NativeCacheFill {
    constructor({ cache, queue, snapshot, safe, trace, eligible = null, budget = null, points = null,
      canStart = null, nextEligible = null }) {
      Object.assign(this, { cache, queue, snapshot, safe, trace });
      // canStart(snapshot) gates only new jobs (e.g. a per-track start window);
      // a running job is still governed by safe().
      this.canStart = canStart || (() => true);
      // nextEligible(entry) selects whether snapshot.next (the queued next track) may be filled.
      this.nextEligible = nextEligible || (() => false);
      // eligible(entry, owner?) selects which decoded entries may be backfilled;
      // the default keeps the original native-source-only behaviour.
      this.eligible = eligible || (entry => entry?.origin === 'native-source');
      this.budget = budget || (stalls => Math.min(2000, 500 * 2 ** stalls));
      // points(entry) returns ascending absolute { sample, offset } positions for native seeks.
      this.points = points || (entry => entry?.stream?.seekPoints);
      this.retired = []; this.states = new WeakMap(); this.job = null; this.after = 0;
    }
    state(entry) {
      if (!this.states.has(entry)) this.states.set(entry, { stalls: 0, retryAt: 0, complete: false });
      return this.states.get(entry);
    }
    remember(entry, account, quality) {
      const points = this.points(entry);
      if (!this.eligible(entry) || !Array.isArray(points) || !points.length || points.length > 65536) return;
      const state = this.state(entry); if (state.complete) return;
      const key = String(entry.source.songId) + ':' + entry.hash;
      this.retired = this.retired.filter(item => item.key !== key);
      this.retired.push({ key, source: { ...entry.source, songId: entry.source.songId ?? entry.id, _gpAccount: account },
        points: points.map(point => ({ sample: point.sample, offset: point.offset })), rate: entry.spec.rate,
        account, quality, generation: this.cache.generation, expires: performance.now() + 600000, state: { ...state } });
      while (this.retired.length > 2) this.retired.shift();
    }
    allows(source) {
      const s = this.snapshot();
      return this.retired.some(item => item.generation === this.cache.generation && item.expires > performance.now()
        && item.account === s?.account && item.quality === s?.quality
        && String(item.source.songId) === String(source.songId) && item.source.md5 === source.md5
        && item.source.level === source.level && Number(item.source.size) === Number(source.size));
    }
    cancel() { this.job?.controller.abort(); }
    clear() { this.cancel(); this.retired.length = 0; this.states = new WeakMap(); }
    retry(entry) { if (entry) { const s = this.state(entry); s.stalls = 0; s.retryAt = 0; } }
    defer(owner) {
      owner.state.stalls = Math.min(6, owner.state.stalls + 1);
      owner.state.retryAt = performance.now() + Math.min(30000, 1000 * 2 ** (owner.state.stalls - 1));
      this.trace('native-cache-fill-wait', { id: String(owner.source.songId), attempts: owner.state.stalls, suspended: owner.state.stalls >= 6 });
    }
    maybe() {
      const s = this.snapshot();
      if (!s || !this.safe(s)) { this.cancel(); return; }
      const foreground = s.owner, entry = s.entry;
      this.retired = this.retired.filter(item => !item.state.complete && item.generation === this.cache.generation
        && item.expires > performance.now() && item.account === s.account && item.quality === s.quality
        && !(String(item.source.songId) === String(entry.source.songId ?? entry.id) && item.source.md5 === entry.source.md5));
      if (this.job || performance.now() < this.after || this.queue.running || this.queue.queue.length) return;
      if (!this.canStart(s)) return;
      const live = (target, allowed) => {
        const points = allowed ? this.points(target) : null;
        return { entry: target, source: { ...target.source, songId: target.source.songId ?? target.id, _gpAccount: s.account },
          points: Array.isArray(points) && points.length ? points : null, rate: target.spec.rate, state: this.state(target) };
      };
      const current = live(entry, this.eligible(entry, foreground));
      const nextEntry = s.next && s.next !== entry ? s.next : null;
      const next = nextEntry ? live(nextEntry, this.nextEligible(nextEntry)) : null;
      const eligible = owner => !!owner && (!owner.entry || !!owner.points)
        && !owner.state.complete && owner.state.stalls < 6 && performance.now() >= owner.state.retryAt;
      // Playback first, then the gapless successor, then tracks already heard.
      const owner = [current, next, ...this.retired].find(eligible);
      if (!owner) return;
      const kind = owner === current ? 'current' : owner === next ? 'next' : 'retired';
      const job = this.job = { controller: new AbortController(), owner };
      const signal = job.controller.signal, generation = this.cache.generation;
      const valid = () => {
        const now = this.snapshot();
        return !signal.aborted && now?.owner === foreground && this.safe(now) && generation === this.cache.generation
          && (owner === current || (owner === next && now.next === nextEntry) || this.retired.includes(owner));
      };
      const budgetMs = this.budget(owner.state.stalls);
      const timer = setTimeout(() => { if (valid()) this.defer(owner); job.controller.abort(); }, Math.max(8000, budgetMs + 6000));
      void (async () => {
        try {
          const coverage = await this.cache.snapshotSource(owner.source, signal);
          if (!valid()) return;
          if (coverage?.complete) { owner.state.complete = true; return; }
          const gap = coverage ? globalThis.GaplessCacheCoverage.missing(coverage)[0] : [0, owner.source.size];
          if (!gap) return;
          const target = owner.state.stalls >= 1 && globalThis.GaplessCacheCoverage.seekIntoGap
            ? globalThis.GaplessCacheCoverage.seekIntoGap(gap[0], owner.points, owner.rate)
            : globalThis.GaplessCacheCoverage.seekBefore(gap[0], owner.points, owner.rate);
          const result = await this.queue.request({ source: owner.source, position: target, signal,
            priority: globalThis.WindowsNativeCachePriority.fill, budgetMs });
          if (!valid()) return;
          const covered = value => value?.ranges.reduce((sum, [start, end]) => sum + end - start, 0) || 0;
          if (result?.complete || covered(result) > covered(coverage)) { owner.state.stalls = 0; owner.state.retryAt = 0; }
          else this.defer(owner);
          if (result?.complete) {
            owner.state.complete = true;
            this.trace('native-cache-complete', { id: String(owner.source.songId), target: kind });
          } else this.trace('native-cache-fill-progress', { id: String(owner.source.songId), target: kind,
            beforeBytes: covered(coverage), afterBytes: covered(result), position: target });
        } catch (error) {
          if (valid() && !/^native-cache-(preempted|cleared|cancelled)$/.test(error.message)) this.defer(owner);
        } finally { clearTimeout(timer); if (this.job === job) this.job = null; this.after = performance.now() + 500; }
      })();
    }
    status() { return { filling: !!this.job, fillId: this.job ? String(this.job.owner.source.songId) : null,
      pendingPrevious: this.retired.length, retiredStalls: this.retired.map(item => item.state.stalls) }; }
  }
  globalThis.GaplessNativeCacheFill = NativeCacheFill;
})();
