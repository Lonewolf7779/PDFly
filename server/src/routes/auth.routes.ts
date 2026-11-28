import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { config } from '../config';
import { AppError } from '../errors';
import {
  authenticateToken,
  bearerToken,
  login,
  logout,
  publicUser,
  register,
} from '../accounts/service';
import { asyncHandler } from './pdf.routes';

const authLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please try again later.' },
});

export const authRouter = Router();

authRouter.post(
  '/register',
  authLimiter,
  asyncHandler(async (req, res) => {
    const result = await register(req.body?.email, req.body?.password);
    res.status(201).json(result);
  }),
);

authRouter.post(
  '/login',
  authLimiter,
  asyncHandler(async (req, res) => {
    res.json(await login(req.body?.email, req.body?.password));
  }),
);

authRouter.post(
  '/logout',
  asyncHandler(async (req, res) => {
    await logout(bearerToken(req.header('authorization')));
    res.status(204).end();
  }),
);

authRouter.get(
  '/me',
  asyncHandler(async (req, res) => {
    const user = await authenticateToken(bearerToken(req.header('authorization')));
    if (!user) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    res.json({ user: publicUser(user) });
  }),
);
