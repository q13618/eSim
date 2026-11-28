// Background loops, run inside the web process: the job queue (provisioning,
// suspend, resume) and the periodic usage sync that drives billing.
import { setting } from './db.js';
import { runDueJobs, recoverJobs } from './jobs.js';
import { syncUsage } from './billing.js';

export function startWorker() {
  recoverJobs();

  const jobs = setInterval(() => {
    runDueJobs().catch((err) => console.error('[jobs]', err));
  }, 1000);

  let lastSync = 0;
  const usage = setInterval(() => {
    if (Date.now() - lastSync < setting('usage_sync_interval_sec') * 1000) return;
    lastSync = Date.now();
    syncUsage()
      .then((r) => { if (r.errors?.length) console.error('[sync]', r.errors.join(' | ')); })
      .catch((err) => console.error('[sync]', err));
  }, 5000);

  return () => { clearInterval(jobs); clearInterval(usage); };
}
