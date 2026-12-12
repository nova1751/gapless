/* MIT. Bounded, per-file XOR/MD5 worker; no URLs, credentials or filesystem APIs. */
(() => {
  let unavailable = false;
  const DEFAULT_CALL_TIMEOUT_MS = 10000;
  function create(hash, size, signal, callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS) {
    if (unavailable || signal?.aborted || typeof Worker !== 'function' || typeof globalThis.gaplessCacheWorkerSource !== 'string') return null;
    let worker, url;
    try {
      url = URL.createObjectURL(new Blob([globalThis.gaplessCacheWorkerSource], { type: 'text/javascript' }));
      worker = new Worker(url);
    } catch { unavailable = true; if (url) URL.revokeObjectURL(url); return null; }
    URL.revokeObjectURL(url);
    const pending = new Map(); let serial = 0, stopped = false;
    function dispose(reason = 'cache-worker-cancelled') {
      if (stopped) return;
      stopped = true; worker.terminate(); signal?.removeEventListener('abort', onAbort);
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(new Error(reason));
      }
      pending.clear();
    }
    const onAbort = () => dispose('cache-worker-cancelled');
    worker.onmessage = ({ data }) => {
      const item = pending.get(data.id); if (!item) return;
      clearTimeout(item.timer);
      pending.delete(data.id);
      if (data.error) item.reject(new Error(data.error)); else item.resolve(data.bytes ? new Uint8Array(data.bytes) : data);
    };
    worker.onerror = event => { event.preventDefault(); dispose('cache-worker-error'); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const call = (kind, extra = {}, transfer = []) => new Promise((resolve, reject) => {
      if (stopped || signal?.aborted) { reject(new Error('cache-worker-cancelled')); return; }
      const id = ++serial;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        unavailable = true;
        dispose('cache-worker-timeout');
      }, callTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { worker.postMessage({ id, kind, ...extra }, transfer); }
      catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    });
    return {
      transform(part) {
        // Never detach the reader's buffer: it may contain subsequent slices.
        const bytes = part.slice().buffer;
        return call('chunk', { bytes }, [bytes]);
      },
      validate(total) { return call('finish', { hash, size, total }); },
      dispose,
    };
  }
  globalThis.GaplessCacheWorker = { create };
})();
