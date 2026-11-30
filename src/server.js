import { createApp, config, resumePending } from './app.js';
import { telnyx } from './telnyx.js';

createApp().listen(config.port, () => {
  resumePending().catch((err) => console.error('[resume]', err));
  console.log(`Nyquiste eSIM → ${config.baseUrl}`);
  console.log(`  Telnyx: ${telnyx.mode} · email: ${config.resendKey ? 'resend' : 'console'}`);
  if (!config.sitePassword) console.log('  SITE_PASSWORD is not set: the site is closed.');
});
