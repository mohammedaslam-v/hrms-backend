import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { Application } from 'express';
import helmet from 'helmet';
import { env } from './config/env';
import { createContainer } from './container';
import { errorHandler, notFoundHandler } from './middlewares/error.middleware';
import { createApiRouter } from './routes';

export const createApp = (): Application => {
  const app = express();
  const container = createContainer();

  // Behind the Vite dev proxy (and any real proxy) req.ip must reflect the caller,
  // since it is written to the session and audit rows.
  app.set('trust proxy', 1);

  app.use(helmet());
  // credentials:true is required for the httpOnly refresh cookie to travel.
  app.use(cors({ origin: env.corsOrigin, credentials: true }));
  app.use(express.json({
    limit: "15mb",
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
    },
  }));
  app.use(express.urlencoded({ extended: true, limit: "15mb" }));
  app.use(cookieParser());

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', uptime: process.uptime() });
  });

  // Block automated script agents from calling the HRMS API
  app.use('/api/v1', (req, res, next) => {
    const userAgent = req.get('user-agent') || '';
    if (/^(python-requests|aiohttp|urllib|curl|wget|httpclient)/i.test(userAgent)) {
      res.status(403).json({
        success: false,
        message: 'Automated script requests are not permitted on this API.',
      });
      return;
    }
    next();
  });

  // Ordinary traffic starts the productivity check now and then (at most every
  // few minutes, in the background). The panels' trackers call every minute, so
  // it runs without a scheduler — Cloud Run has none that survives scale-to-zero.
  app.use('/api/v1', (_req, _res, next) => {
    container.productivityService.kick();
    container.profileController.kickPendingExits();
    next();
  });

  app.use('/api/v1', createApiRouter(container));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
};
