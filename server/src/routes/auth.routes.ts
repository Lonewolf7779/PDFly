import { Router, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { config } from '../config';
import { AppError } from '../errors';
import {
  authenticateToken,
  extractSessionToken,
  login,
  logout,
  publicUser,
  register,
} from '../accounts/service';
import { asyncHandler } from './pdf.routes';

const SESSION_COOKIE = 'pdfly_session';

const authLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please try again later.' },
});

function setSessionCookie(res: Response, token: string): void {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProduction,
    maxAge: config.sessionTtlMs,
    path: '/api',
  });
}

function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProduction,
    path: '/api',
  });
}

export const authRouter = Router();

authRouter.post(
  '/register',
  authLimiter,
  asyncHandler(async (req, res) => {
    const result = await register(req.body?.email, req.body?.password);
    setSessionCookie(res, result.token);
    res.status(201).json(result);
  }),
);

authRouter.post(
  '/login',
  authLimiter,
  asyncHandler(async (req, res) => {
    const result = await login(req.body?.email, req.body?.password);
    setSessionCookie(res, result.token);
    res.json(result);
  }),
);

authRouter.post(
  '/logout',
  asyncHandler(async (req, res) => {
    const token = extractSessionToken(req.header('authorization'), req.header('cookie'));
    await logout(token);
    clearSessionCookie(res);
    res.status(204).end();
  }),
);

authRouter.get(
  '/me',
  asyncHandler(async (req, res) => {
    const token = extractSessionToken(req.header('authorization'), req.header('cookie'));
    const user = await authenticateToken(token);
    if (!user) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    res.json({ user: publicUser(user) });
  }),
);
