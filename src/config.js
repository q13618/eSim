// Environment configuration. Every external integration falls back to a
// built-in mock when its key is missing, so the whole flow runs locally.
const env = process.env;

export const config = {
  port: Number(env.PORT || 3000),
  baseUrl: (env.BASE_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, ''),
  dbPath: env.DATABASE_PATH || 'data/store.db',
  isProd: env.NODE_ENV === 'production',
  // Admin: in production a password must be set explicitly; in dev it defaults to "admin".
  adminPassword: env.ADMIN_PASSWORD || (env.NODE_ENV === 'production' ? '' : 'admin'),

  telnyxKey: env.TELNYX_API_KEY || '',
  telnyxConnectionId: env.TELNYX_MOBILE_VOICE_CONNECTION_ID || '',
  telnyxSimGroupId: env.TELNYX_SIM_CARD_GROUP_ID || '',

  stripeKey: env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || '',

  resendKey: env.RESEND_API_KEY || '',
  mailFrom: env.MAIL_FROM || 'Nyquiste eSIM <esim@example.com>',

  disableWorker: env.DISABLE_WORKER === '1',
};

export const modes = {
  telnyx: config.telnyxKey ? 'live' : 'mock',
  payments: config.stripeKey ? 'stripe' : 'mock',
  email: config.resendKey ? 'resend' : 'log',
};
