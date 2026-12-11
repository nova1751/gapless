/* MIT. Reusable WebCodecs AudioDecoder probe & streaming PCM helper (safe fallback when unavailable). */
(() => {
  'use strict';

  const supportCache = new Map();

  function buildMinimalFlacDescription(bytes) {
    const a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (a.byteLength < 42) return null;
    if (a[0] !== 0x66 || a[1] !== 0x4c || a[2] !== 0x61 || a[3] !== 0x43) return null;
    if ((a[4] & 0x7f) !== 0 || ((a[5] << 16) | (a[6] << 8) | a[7]) !== 34) return null;
    const desc = new Uint8Array(42);
    desc.set(a.subarray(0, 42), 0);
    desc[4] = 0x80; // Mark STREAMINFO as last metadata block so giant PICTURE blocks are omitted.
    return desc;
  }

  async function isConfigSupported(config) {
    if (typeof globalThis.AudioDecoder !== 'function') return false;
    const key = `${config.codec}:${config.sampleRate}:${config.numberOfChannels}:${config.description ? config.description.byteLength : 0}`;
    if (supportCache.has(key)) return supportCache.get(key);
    try {
      const res = await globalThis.AudioDecoder.isConfigSupported(config);
      const ok = Boolean(res?.supported);
      supportCache.set(key, ok);
      return ok;
    } catch {
      supportCache.set(key, false);
      return false;
    }
  }

  function extractPlanes(audioData) {
    const channels = audioData.numberOfChannels;
    const frames = audioData.numberOfFrames;
    const out = [];
    if (frames === 0) {
      for (let c = 0; c < channels; c++) out.push(new Float32Array(0));
      return out;
    }
    try {
      for (let c = 0; c < channels; c++) {
        const plane = new Float32Array(frames);
        audioData.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
        out.push(plane);
      }
      return out;
    } catch {
      const interleaved = new Float32Array(frames * channels);
      audioData.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
      for (let c = 0; c < channels; c++) {
        const plane = new Float32Array(frames);
        for (let f = 0; f < frames; f++) plane[f] = interleaved[f * channels + c];
        out.push(plane);
      }
      return out;
    }
  }

  const DEFAULT_QUEUE_STALL_MS = 5000;

  function abortError(signal) {
    const reason = signal?.reason;
    if (reason instanceof Error) return reason;
    return new Error(typeof reason === 'string' && reason ? reason : 'cancelled');
  }

  /**
   * Create a streaming WebCodecs AudioDecoder session with gapless trimStart/trimEnd
   * windowing and abort/stall protection. Never touches PlaybackClock; invokes `onPcm(planes, frames)` only.
   */
  async function createSession({
    codec,
    sampleRate,
    channels,
    description,
    trimStart = 0,
    trimEnd = 0,
    signal,
    stallTimeoutMs = DEFAULT_QUEUE_STALL_MS,
    onPcm,
    onError,
  }) {
    if (signal?.aborted) throw abortError(signal);
    const config = {
      codec,
      sampleRate,
      numberOfChannels: channels,
      ...(description ? { description } : {}),
    };
    if (!(await isConfigSupported(config))) return null;
    if (signal?.aborted) throw abortError(signal);

    let trimStartRemaining = Math.max(0, trimStart);
    let trimEndWindow = [];
    let trimEndFrames = 0;
    let closed = false;
    let fatalError = null;

    const fail = (err) => {
      if (!fatalError) fatalError = err instanceof Error ? err : new Error(String(err));
      if (!closed) {
        closed = true;
        trimEndWindow = [];
        trimEndFrames = 0;
        try {
          if (decoder.state !== 'closed') decoder.close();
        } catch {}
        onError?.(fatalError);
      }
    };

    const slicePlanes = (planes, start, end) => planes.map((p) => p.subarray(start, end));

    const handlePlanes = (planes) => {
      if (closed || fatalError) return;
      let frames = planes[0]?.length ?? 0;
      if (frames === 0) return;
      let slice = planes;

      if (trimStartRemaining > 0) {
        if (frames <= trimStartRemaining) {
          trimStartRemaining -= frames;
          return;
        }
        slice = slicePlanes(slice, trimStartRemaining, frames);
        frames -= trimStartRemaining;
        trimStartRemaining = 0;
      }

      if (trimEnd > 0) {
        trimEndWindow.push(slice.map((p) => p.slice()));
        trimEndFrames += frames;
        while (trimEndFrames > trimEnd && trimEndWindow.length > 0) {
          const excess = trimEndFrames - trimEnd;
          const head = trimEndWindow[0];
          const headLen = head[0].length;
          if (headLen <= excess) {
            trimEndWindow.shift();
            trimEndFrames -= headLen;
            onPcm(head, headLen);
          } else {
            const emitPart = slicePlanes(head, 0, excess);
            trimEndWindow[0] = slicePlanes(head, excess, headLen).map((p) => p.slice());
            trimEndFrames -= excess;
            onPcm(emitPart, excess);
          }
        }
        return;
      }

      onPcm(slice, frames);
    };

    const decoder = new globalThis.AudioDecoder({
      output: (audioData) => {
        try {
          handlePlanes(extractPlanes(audioData));
        } catch (err) {
          fail(err);
        } finally {
          audioData.close();
        }
      },
      error: (err) => {
        fail(err);
      },
    });

    const onAbort = () => {
      if (!closed) {
        closed = true;
        trimEndWindow = [];
        trimEndFrames = 0;
        try {
          if (decoder.state !== 'closed') decoder.close();
        } catch {}
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      decoder.configure(config);
      if (fatalError) throw fatalError;
    } catch (err) {
      signal?.removeEventListener('abort', onAbort);
      onAbort();
      throw err;
    }

    const waitTick = (ms) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(abortError(signal));
        const onSig = () => {
          clearTimeout(timer);
          reject(abortError(signal));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onSig);
          resolve();
        }, ms);
        signal?.addEventListener('abort', onSig, { once: true });
      });

    return {
      async decodePackets(packets) {
        for (const pkt of packets) {
          if (signal?.aborted) throw abortError(signal);
          if (fatalError) throw fatalError;
          if (closed || decoder.state !== 'configured') break;
          const deadline = performance.now() + stallTimeoutMs;
          while (decoder.decodeQueueSize > 32 && !closed && !fatalError) {
            if (signal?.aborted) throw abortError(signal);
            const remaining = deadline - performance.now();
            if (remaining <= 0) {
              const err = new Error('decode-queue-timeout');
              fail(err);
              throw err;
            }
            await waitTick(Math.min(4, remaining));
          }
          if (signal?.aborted) throw abortError(signal);
          if (fatalError) throw fatalError;
          if (closed || decoder.state !== 'configured') break;
          decoder.decode(
            new globalThis.EncodedAudioChunk({
              type: 'key',
              timestamp: pkt.timestampUs,
              duration: pkt.durationUs,
              data: pkt.data,
            }),
          );
        }
        if (fatalError) throw fatalError;
      },
      async flush() {
        if (signal?.aborted) throw abortError(signal);
        if (fatalError) throw fatalError;
        if (closed) return;
        if (decoder.state === 'configured') {
          let timer;
          let onSig;
          try {
            await Promise.race([
              decoder.flush(),
              new Promise((_, reject) => {
                onSig = () => reject(abortError(signal));
                signal?.addEventListener('abort', onSig, { once: true });
                timer = setTimeout(() => reject(new Error('decode-flush-timeout')), stallTimeoutMs);
              }),
            ]);
          } catch (err) {
            const root = fatalError || err;
            fail(root);
            throw root;
          } finally {
            clearTimeout(timer);
            if (onSig) signal?.removeEventListener('abort', onSig);
          }
        }
        trimEndWindow = [];
        trimEndFrames = 0;
        if (fatalError) throw fatalError;
      },
      close() {
        signal?.removeEventListener('abort', onAbort);
        onAbort();
      },
    };
  }

  globalThis.GaplessWebCodecsDecoder = {
    buildMinimalFlacDescription,
    isConfigSupported,
    extractPlanes,
    createSession,
  };
})();
