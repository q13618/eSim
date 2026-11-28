import express from 'express';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { context } from './auth.js';
import { stripe, handleStripeWebhook } from './payments.js';
import { router as publicRoutes } from './routes/public.js';
import { router as accountRoutes } from './routes/account.js';
import { router as adminRoutes } from './routes/admin.js';
import { layout, tr } from './views/ui.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Stripe needs the raw body to verify the signature, so this goes before the parsers.
  app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
    if (!stripe || !config.stripeWebhookSecret) return res.status(404).end();
    try {
      await handleStripeWebhook(req.body, req.headers['stripe-signature']);
      res.json({ received: true });
    } catch (err) {
      console.error('[stripe webhook]', err.message);
      res.status(400).send('Webhook error');
    }
  });

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'no-referrer', // order and sign-in URLs carry secrets
      'Cache-Control': 'no-store',
    });
    next();
  });
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url)), { setHeaders: (res) => res.set('Cache-Control', 'public, max-age=300') }));
  app.use(express.urlencoded({ extended: false, limit: '50kb' }));
  app.use(context);

  app.get('/healthz', (req, res) => res.json({ ok: true }));
  app.use('/', publicRoutes);
  app.use('/account', accountRoutes);
  app.use('/admin', adminRoutes);

  app.use((req, res) => {
    const t = tr(req);
    res.status(404).send(layout(req, {
      title: t('页面不存在', 'Not found'),
      body: `<div class="card narrow"><h1>${t('页面不存在', 'Page not found')}</h1><a class="btn" href="/">${t('返回首页', 'Back to home')}</a></div>`,
    }));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error('[error]', req.method, req.path, err);
    const t = tr(req);
    res.status(500).send(layout(req, {
      title: t('出错了', 'Something went wrong'),
      body: `<div class="card narrow"><h1>${t('出错了', 'Something went wrong')}</h1><p>${t('请稍后再试。如果已付款，款项不会丢失。', 'Please try again shortly. If you already paid, your payment is not lost.')}</p></div>`,
    }));
  });

  return app;
}
