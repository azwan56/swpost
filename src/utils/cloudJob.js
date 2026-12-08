// Background-resilient async cloud job client.
// Mobile browsers (iOS Safari / WeChat WebView) often suspend or abort long-lived
// synchronous HTTP fetches when the user switches tabs or switches to another app.
// By submitting a job (`POST /api/jobs`) and polling `GET /api/jobs/:id` with
// visibility/focus immediate wakeups, computation continues uninterrupted on ECS.

function createAbortError() {
  const err = new Error('任务已取消');
  err.name = 'AbortError';
  return err;
}

export async function runCloudJob(apiBase, type, payload, options = {}) {
  const {
    pollIntervalMs = 1100,
    maxPollIntervalMs = 2400,
    timeoutMs = 180000,
    signal = null,
    onJobCreated = null
  } = options;

  if (signal?.aborted) {
    throw createAbortError();
  }

  const normalizedBase = String(apiBase || '').replace(/\/$/, '');

  // 1. Enqueue job cleanly (<1s request)
  let submitRes;
  try {
    submitRes = await fetch(`${normalizedBase}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, payload }),
      signal: signal || undefined
    });
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      throw createAbortError();
    }
    throw new Error(`提交云端任务失败，请检查网络连接 (${err?.message || 'network error'})`);
  }

  const submitData = await submitRes.json().catch(() => ({}));
  if (!submitRes.ok || !submitData.jobId) {
    throw new Error(submitData.error || `提交云端任务失败 (${submitRes.status})`);
  }

  const { jobId } = submitData;
  if (typeof onJobCreated === 'function') {
    try {
      onJobCreated(jobId);
    } catch {
      // Ignore callback errors
    }
  }

  // 2. Poll until completion; tolerate transient network drops while backgrounded
  const startTime = Date.now();
  let currentDelay = pollIntervalMs;

  const waitWithWakeup = (ms) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError());
        return;
      }

      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onWakeup);
        }
        if (typeof window !== 'undefined') {
          window.removeEventListener('focus', onWakeup);
          window.removeEventListener('pageshow', onWakeup);
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const onWakeup = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        cleanup();
        resolve();
      };

      const onAbort = () => {
        cleanup();
        reject(createAbortError());
      };

      timer = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);

      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onWakeup);
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('focus', onWakeup);
        window.addEventListener('pageshow', onWakeup);
      }
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });

  while (true) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (Date.now() - startTime > timeoutMs) {
      throw new Error('云端运算超时，请稍后重试');
    }

    try {
      const pollRes = await fetch(`${normalizedBase}/api/jobs/${encodeURIComponent(jobId)}`, {
        method: 'GET',
        cache: 'no-store',
        signal: signal || undefined
      });

      if (pollRes.status === 404 || pollRes.status === 400) {
        const errBody = await pollRes.json().catch(() => ({}));
        throw new Error(errBody.error || '云端任务已过期或不存在，请重新提交');
      }

      if (pollRes.ok) {
        const jobData = await pollRes.json().catch(() => null);
        if (jobData?.status === 'done') {
          return jobData.result;
        }
        if (jobData?.status === 'failed') {
          throw new Error(jobData.error || '云端运算失败');
        }
        currentDelay = Math.min(maxPollIntervalMs, Math.round(currentDelay * 1.12));
      } else if (pollRes.status >= 500 && pollRes.status !== 502 && pollRes.status !== 503 && pollRes.status !== 504) {
        const errBody = await pollRes.json().catch(() => ({}));
        throw new Error(errBody.error || `云端任务查询失败 (${pollRes.status})`);
      }
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw createAbortError();
      }
      // Permanent errors (400/404/job failure) should bubble up immediately;
      // transient network suspensions on iOS/WeChat backgrounding wait and retry.
      const msg = String(err?.message || '');
      if (
        msg.includes('云端任务已过期') ||
        msg.includes('云端运算失败') ||
        msg.includes('不支持的云端任务')
      ) {
        throw err;
      }
      if (err instanceof TypeError || /load failed|failed to fetch|network/i.test(msg)) {
        // Suspended socket while backgrounded — wait briefly & retry (wakes immediately on visibilitychange)
        await waitWithWakeup(900);
        continue;
      }
      throw err;
    }

    await waitWithWakeup(currentDelay);
  }
}
