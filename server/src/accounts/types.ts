export interface User {
  id: string;
  email: string;
  passwordHash: string;
  plan: 'free';
  createdAt: number;
}

export interface Session {
  tokenHash: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
}

export interface UsageRecord {
  key: string;
  period: string;
  jobs: number;
  bytes: number;
  updatedAt: number;
}

export interface AccountStore {
  init(): Promise<void>;
  healthCheck(): Promise<boolean>;
  createUser(user: User): Promise<User>;
  getUserByEmail(email: string): Promise<User | null>;
  getUserById(id: string): Promise<User | null>;
  createSession(session: Session): Promise<void>;
  getSession(tokenHash: string): Promise<Session | null>;
  deleteSession(tokenHash: string): Promise<void>;
  getUsage(key: string, period: string): Promise<UsageRecord | null>;
  addUsage(
    key: string,
    period: string,
    jobs: number,
    bytes: number,
  ): Promise<UsageRecord>;
  reserveUsage(
    key: string,
    period: string,
    jobs: number,
    bytes: number,
    maxJobs: number,
    maxBytes: number,
  ): Promise<{ reserved: boolean; record: UsageRecord }>;
  releaseUsage(
    key: string,
    period: string,
    jobs: number,
    bytes: number,
  ): Promise<UsageRecord>;
  close(): Promise<void>;
}
