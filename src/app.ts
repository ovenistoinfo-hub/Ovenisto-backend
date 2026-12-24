/**
 * Express Application Configuration
 */

import express, { type Application, type Request, type Response } from 'express';
import { checkPaging } from './middleware/requestGuards.js';
import cors from 'cors';
import compression from 'compression';
import morgan from 'morgan';
import { env } from './config/env.js';
import { errorHandler } from './middleware/errorHandler.js';
import { ApiResponse } from './utils/ApiResponse.js';
import { prisma } from './config/database.js';
import routes from './routes/index.js';
import { isLocalOrigin } from './utils/origin.js';

const app: Application = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Basic hardening headers for a JSON API (no helmet dependency for four headers).
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// ============================================
// MIDDLEWARE
// ============================================

// CORS - Allow frontend to access API (supports exact origins, wildcards, and all *.vercel.app preview URLs)
const allowedOrigins = env.CORS_ORIGIN.split(',').map((o) => o.trim());

const corsMiddleware = (
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (e.g. mobile apps, curl, server-to-server)
      if (!origin) return callback(null, true);

      // Check exact match or localhost or *.vercel.app domain
      const isAllowed =
        allowedOrigins.includes(origin) ||
        origin.endsWith('.vercel.app') ||
        isLocalOrigin(origin);

      if (isAllowed) {
        return callback(null, true);
      }
      return callback(new Error(`CORS policy blocked request from origin: ${origin}`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Outlet-Id'],
    // The browser asks permission before each call to a new address. Remembered for 2 hours (Chrome's limit), or every
    // call pays the round trip twice.
    maxAge: 7200,
  })
);

// Safepay posts the customer's browser back to /api/payments/safepay/return from its own domain, and calls
// the webhook from its server. Neither needs CORS headers, and the origin check would reject Safepay's
// domain with a 500, so these two paths skip it. They check Safepay's signature instead.
app.use((req, res, next) => (req.path.startsWith('/api/payments/safepay/') ? next() : corsMiddleware(req, res, next)));

// gzip-compress all responses — shrinks large JSON list payloads (POS menu, orders)
// by ~70-85%, which matters most on slow restaurant tablet WiFi/4G.
app.use(compression());

// Request logging
if (env.NODE_ENV !== 'test') {
  app.use(morgan(env.NODE_ENV === 'development' ? 'dev' : 'combined'));
}

// Body parsing. The public, unauthenticated routes get a small limit (a website order is a few KB), so nobody
// can make the server parse 10 MB bodies for free; the first parser that runs wins.
app.use(['/api/website', '/api/self-order'], express.json({ limit: '100kb' }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ============================================
// ROUTES
// ============================================

// Health check endpoint (static — does NOT touch the DB, safe for uptime monitors)
app.get('/health', (_req: Request, res: Response) => {
  res.json(
    ApiResponse.success({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      environment: env.NODE_ENV,
    })
  );
});

// DB warm-up endpoint — runs a trivial query to wake Neon from scale-to-zero.
// The frontend fires this (fire-and-forget) when the Login page mounts, so the
// database wakes WHILE the user types credentials, hiding the ~3-10s cold-start.
// NOTE: deliberately NOT on a timer/cron — that would re-create the 24/7 compute burn
// we removed. It only runs on an actual user arriving at the login screen.
app.get('/health/db', async (_req: Request, res: Response) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json(ApiResponse.success({ status: 'db-ready' }));
  } catch {
    // Cold-start may still be in progress; report not-ready without erroring loudly.
    res.status(503).json(ApiResponse.success({ status: 'db-waking' }));
  }
});

// API routes
app.use('/api', checkPaging);
app.use('/api', routes);

// 404 handler
app.use((_req: Request, res: Response) => {
  res.status(404).json(ApiResponse.error('Endpoint not found'));
});

// Global error handler (must be last)
app.use(errorHandler);

export default app;
