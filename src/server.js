import { config, modes } from './config.js';
import { createApp } from './app.js';
import { startWorker } from './worker.js';

const app = createApp();
if (!config.disableWorker) startWorker();

app.listen(config.port, () => {
  console.log(`Nyquiste eSIM Store → ${config.baseUrl}`);
  console.log(`  Telnyx: ${modes.telnyx} · payments: ${modes.payments} · email: ${modes.email}`);
  if (config.isProd && !config.adminPassword) console.log('  ADMIN_PASSWORD is not set: the admin panel is disabled.');
});
