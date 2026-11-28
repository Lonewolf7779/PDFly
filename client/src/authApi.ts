export type AuthUser = {
  id: string;
  email: string;
  plan: 'free';
  createdAt: number;
};

type AuthResponse = { user: AuthUser; token: string };

const TOKEN_KEY = 'pdfly-session-token';

export function getSessionToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function storeToken(token: string): void {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    /* storage unavailable */
  }
}

function clearToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable */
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
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) throw new Error(await readError(response, 'Authentication failed.'));
  const body = (await response.json()) as AuthResponse;
  storeToken(body.token);
  return body.user;
}

export function register(email: string, password: string): Promise<AuthUser> {
  return submit('register', email, password);
}

export function login(email: string, password: string): Promise<AuthUser> {
  return submit('login', email, password);
}

export async function fetchCurrentUser(): Promise<AuthUser | null> {
  const token = getSessionToken();
  if (!token) return null;
  const response = await fetch('/api/auth/me', {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (response.status === 401) {
    clearToken();
    return null;
  }
  if (!response.ok) return null;
  const body = (await response.json()) as { user: AuthUser };
  return body.user;
}

export async function logout(): Promise<void> {
  const token = getSessionToken();
  if (token) {
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => undefined);
  }
  clearToken();
}
