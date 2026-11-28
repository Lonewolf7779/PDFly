export type AuthUser = {
  id: string;
  email: string;
  plan: 'free';
  createdAt: number;
};

type AuthResponse = { user: AuthUser; token: string };

const SESSION_HINT_KEY = 'pdfly-has-session';
const LEGACY_TOKEN_KEY = 'pdfly-session-token';

// Backwards-compatible helper (no longer stores raw bearer secrets in localStorage)
export function getSessionToken(): string | null {
  return null;
}

function setSessionHint(active: boolean): void {
  try {
    localStorage.removeItem(LEGACY_TOKEN_KEY);
    if (active) localStorage.setItem(SESSION_HINT_KEY, '1');
    else localStorage.removeItem(SESSION_HINT_KEY);
  } catch {
    /* storage unavailable */
  }
}

function hasSessionHint(): boolean {
  try {
    return localStorage.getItem(SESSION_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

async function readError(response: Response, fallback: string): Promise<string> {
  const payload = (await response.json().catch(() => null)) as { error?: string } | null;
  return payload?.error ?? fallback;
}

async function submit(
  path: 'register' | 'login',
  email: string,
  password: string,
): Promise<AuthUser> {
  const response = await fetch(`/api/auth/${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) throw new Error(await readError(response, 'Authentication failed.'));
  const body = (await response.json()) as AuthResponse;
  setSessionHint(true);
  return body.user;
}

export function register(email: string, password: string): Promise<AuthUser> {
  return submit('register', email, password);
}

export function login(email: string, password: string): Promise<AuthUser> {
  return submit('login', email, password);
}

export async function fetchCurrentUser(): Promise<AuthUser | null> {
  if (!hasSessionHint()) return null;
  const response = await fetch('/api/auth/me', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (response.status === 401) {
    setSessionHint(false);
    return null;
  }
  if (!response.ok) return null;
  const body = (await response.json()) as { user: AuthUser };
  return body.user;
}

export async function logout(): Promise<void> {
  await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'same-origin',
  }).catch(() => undefined);
  setSessionHint(false);
}
