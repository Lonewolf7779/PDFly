import request from 'supertest';
import {
  checkQuota,
  recordUsage,
  subjectKeyFor,
} from '../src/accounts/service';
import { createApp } from '../src/app';
import { config } from '../src/config';

const app = createApp();

describe('Accounts', () => {
  it('registers, authenticates and logs out', async () => {
    const email = `user-${Date.now()}@example.com`;
    const registered = await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'correct-horse-battery' })
      .expect(201);

    expect(registered.body.token).toBeTruthy();
    expect(registered.body.user.email).toBe(email);
    expect(registered.body.user.passwordHash).toBeUndefined();

    const token = registered.body.token as string;
    const me = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(me.body.user.id).toBe(registered.body.user.id);

    await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${token}`)
      .expect(204);
    await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`).expect(401);
  });

  it('rejects duplicate emails and incorrect credentials', async () => {
    const email = `duplicate-${Date.now()}@example.com`;
    await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'correct-horse-battery' })
      .expect(201);

    await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'correct-horse-battery' })
      .expect(409);
    await request(app)
      .post('/api/auth/login')
      .send({ email, password: 'wrong-password-here' })
      .expect(401);
  });

  it('enforces monthly quotas', async () => {
    const key = subjectKeyFor(null, `quota-${Date.now()}`);
    for (let index = 0; index < config.freeMonthlyJobQuota; index += 1) {
      await recordUsage(key, 1);
    }
    await expect(checkQuota(key)).rejects.toMatchObject({
      status: 429,
      code: 'QUOTA_EXCEEDED',
    });
  });

  it('sets and authenticates via XSS-safe httpOnly session cookies', async () => {
    const email = `cookie-${Date.now()}@example.com`;
    const registered = await request(app)
      .post('/api/auth/register')
      .send({ email, password: 'correct-horse-battery' })
      .expect(201);

    const setCookie = registered.headers['set-cookie'];
    const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
    expect(cookies.some((c: string) => c.includes('pdfly_session=') && c.includes('HttpOnly'))).toBe(true);

    const cookiePair = cookies[0].split(';')[0];
    const me = await request(app)
      .get('/api/auth/me')
      .set('Cookie', cookiePair)
      .expect(200);
    expect(me.body.user.email).toBe(email);

    await request(app)
      .post('/api/auth/logout')
      .set('Cookie', cookiePair)
      .expect(204);
    await request(app)
      .get('/api/auth/me')
      .set('Cookie', cookiePair)
      .expect(401);
  });
});
