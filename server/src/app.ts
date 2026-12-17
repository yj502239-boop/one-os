import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import { RESOURCES } from './core/resources';
import { buildResourceRouter, type EventEmitter } from './core/crud';
import { errorHandler, notFound } from './http/errors';
import { authRouter } from './modules/auth/routes';
import { emitEvent } from './modules/automation/engine';
import { createAccountingRouter } from './modules/accounting/routes';
import { createPayrollRouter } from './modules/payroll/routes';
import { createHrRouter } from './modules/hr/routes';
import { createInventoryRouter } from './modules/inventory/routes';
import { createPurchasingRouters } from './modules/purchasing/routes';
import { createSalesRouters } from './modules/sales/routes';
import { createInvoicingRouters } from './modules/invoicing/routes';
import { createDocumentsRouter } from './modules/documents/routes';
import { createAutomationRouter } from './modules/automation/routes';
import { createNotificationsRouter } from './modules/notifications/routes';
import { createReportsRouter } from './modules/reports/routes';
import { createAiRouter } from './modules/ai/routes';
import { createCompanyRouter } from './modules/company/routes';
import { createPlatformRouter } from './modules/platform/routes';
import { openapiSpec } from './docs/openapi';

export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: config.isProd
        ? {
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: ["'self'"],
              styleSrc: ["'self'", "'unsafe-inline'"],
              imgSrc: ["'self'", 'data:', 'blob:'],
              connectSrc: ["'self'"],
              fontSrc: ["'self'", 'data:'],
              objectSrc: ["'none'"],
              frameAncestors: ["'none'"],
            },
          }
        : false,
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.use(express.json({ limit: '6mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));
  app.use(cookieParser());

  // Global API rate limit (auth endpoints have a stricter limiter below).
  const limiterEnabled = process.env.RATE_LIMIT_DISABLED !== 'true';
  if (limiterEnabled) {
    app.use(
      '/api',
      rateLimit({
        windowMs: 60_000,
        limit: Number(process.env.RATE_LIMIT_PER_MINUTE || 600),
        standardHeaders: 'draft-7',
        legacyHeaders: false,
      }),
    );
    app.use(
      ['/api/auth/login', '/api/auth/register', '/api/auth/mfa/verify', '/api/auth/change-password'],
      rateLimit({
        windowMs: 15 * 60_000,
        limit: Number(process.env.AUTH_RATE_LIMIT_PER_15MIN || 50),
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        message: { error: 'Too many attempts, please try again later', code: 'rate_limited' },
      }),
    );
  }

  const emit: EventEmitter = async (companyId, event, data, ctx) => {
    await emitEvent(companyId, event, data, ctx);
  };

  // ---- Health + docs --------------------------------------------------------
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', name: config.appName, tagline: config.tagline, time: new Date().toISOString() });
  });
  app.get('/api/docs/openapi.json', (_req, res) => res.json(openapiSpec));
  app.get('/api/docs', (_req, res) => {
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>ONE OS API Docs</title>
<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;color:#0f172a}
h1{font-size:1.4rem}code{background:#f1f5f9;padding:2px 6px;border-radius:4px}
pre{background:#0f172a;color:#e2e8f0;padding:1rem;border-radius:8px;overflow:auto;font-size:12px}</style></head>
<body><h1>${config.appName} — API Documentation</h1>
<p>${config.tagline}</p>
<p>Machine-readable OpenAPI 3 spec: <a href="/api/docs/openapi.json">/api/docs/openapi.json</a>.</p>
<p>Authenticate via <code>POST /api/auth/login</code> (cookie <code>oneos_session</code> or <code>Authorization: Bearer &lt;token&gt;</code>).</p>
<pre>${JSON.stringify({ openapi: openapiSpec.openapi, info: openapiSpec.info, pathCount: Object.keys(openapiSpec.paths).length }, null, 2)}</pre>
</body></html>`);
  });

  // ---- Auth -----------------------------------------------------------------
  app.use('/api/auth', authRouter);

  // ---- Business modules -----------------------------------------------------
  const invoicing = createInvoicingRouters(emit);
  const sales = createSalesRouters(emit);
  const purchasing = createPurchasingRouters(emit);

  app.use('/api/reports', createReportsRouter());
  app.use('/api/accounting', createAccountingRouter(emit));
  app.use('/api/payroll', createPayrollRouter(emit));
  app.use('/api/hr', createHrRouter(emit));
  app.use('/api/inventory', createInventoryRouter(emit));
  app.use('/api/purchasing/purchase-orders', purchasing.purchaseOrders);
  app.use('/api/sales/quotes', sales.quotes);
  app.use('/api/sales/orders', sales.salesOrders);
  app.use('/api/invoicing/invoices', invoicing.invoices);
  app.use('/api/invoicing/payments', invoicing.payments);
  app.use('/api/documents', createDocumentsRouter());
  app.use('/api/automation', createAutomationRouter());
  app.use('/api/notifications', createNotificationsRouter());
  app.use('/api/ai', createAiRouter());
  app.use('/api/company', createCompanyRouter());
  app.use('/api/platform', createPlatformRouter());

  // ---- Generic tenant-scoped resources --------------------------------------
  for (const spec of RESOURCES) {
    app.use(`/api/${spec.name}`, buildResourceRouter(spec, emit));
  }

  // ---- API 404 --------------------------------------------------------------
  app.use('/api', (_req, _res, next) => next(notFound('Endpoint not found')));

  // ---- Static PWA frontend ---------------------------------------------------
  const publicDir = config.publicDir;
  const indexHtml = path.join(publicDir, 'index.html');
  app.use(
    express.static(publicDir, {
      index: false,
      maxAge: '1h',
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('manifest.webmanifest') || filePath.endsWith('sw.js')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    }),
  );
  app.get('*', (req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api/')) return next();
    if (fs.existsSync(indexHtml)) {
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile(indexHtml);
    }
    return res
      .status(200)
      .type('html')
      .send(
        `<!doctype html><html><head><meta charset="utf-8"><title>ONE OS</title></head><body style="font-family:system-ui;padding:2rem">
        <h1>ONE OS</h1><p>${config.tagline}</p><p>Frontend build not found. Run <code>npm run build</code> to build the client, or use the Vite dev server.</p>
        <p>API health: <a href="/api/health">/api/health</a></p></body></html>`,
      );
  });

  app.use(errorHandler);
  return app;
}
