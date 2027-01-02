import { Pool, type PoolConfig } from 'pg';

export type DatabaseBackend = 'sqlite' | 'postgres';

export interface PgQueryResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount: number | null;
}

export interface PgClientLike extends PgQueryable {
  release: () => void;
}

export interface PgQueryable {
  query<R = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<PgQueryResult<R>>;
  connect?: () => Promise<PgClientLike>;
  end?: () => Promise<void>;
}

const DEFAULT_PG_HOST = '127.0.0.1';
const DEFAULT_PG_PORT = 54329;
const DEFAULT_PG_USER = 'saul';
const DEFAULT_PG_DB = 'saul';
const PLACEHOLDERS = new Set(['', 'replace-via-init-saul', 'changeme', 'replace-me']);

const PRIVATE_IPV4_RE = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/u;
const ALLOWED_LOCAL_PG_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  'postgres',
  'saul-postgres',
  'host.docker.internal',
]);

function usable(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return PLACEHOLDERS.has(trimmed) ? undefined : trimmed;
}

export function isAllowedPgHost(hostname: string, allowRemote = false): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host) return false;
  if (allowRemote) return true;
  return ALLOWED_LOCAL_PG_HOSTS.has(host) || PRIVATE_IPV4_RE.test(host);
}

/**
 * Redact embedded credentials from any postgres:// or postgresql:// URI so secrets never touch logs or errors.
 */
export function redactDatabaseUrl(raw: string): string {
  return String(raw ?? '').replace(/(postgres(?:ql)?:\/\/)([^@\s/]+)@/giu, '$1***@');
}

export function resolveDatabaseBackend(
  rawBackend?: string,
  env: NodeJS.ProcessEnv = process.env,
): DatabaseBackend {
  const candidate = (rawBackend ?? env.SAUL_DB_BACKEND ?? '').trim().toLowerCase();
  if (candidate === 'postgres' || candidate === 'postgresql' || candidate === 'pg') {
    return 'postgres';
  }
  return 'sqlite';
}

export interface ResolveDatabaseUrlOptions {
  defaultHost?: string;
  allowRemote?: boolean;
}

/**
 * Resolve and validate a PostgreSQL connection URL from explicit config or environment variables.
 * Enforces postgres/postgresql scheme and local/private host allowlist by default.
 */
export function resolveDatabaseUrl(
  rawUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: ResolveDatabaseUrlOptions = {},
): string | undefined {
  const allowRemote = opts.allowRemote ?? env.SAUL_POSTGRES_ALLOW_REMOTE === '1';
  let candidate = usable(rawUrl) ?? usable(env.SAUL_DATABASE_URL);

  if (!candidate) {
    const password = usable(env.SAUL_POSTGRES_PASSWORD);
    if (!password) return undefined;
    const user = usable(env.SAUL_POSTGRES_USER) ?? DEFAULT_PG_USER;
    const db = usable(env.SAUL_POSTGRES_DB) ?? DEFAULT_PG_DB;
    const host = usable(env.SAUL_POSTGRES_HOST) ?? opts.defaultHost ?? DEFAULT_PG_HOST;
    const rawPort = Number(env.SAUL_POSTGRES_PORT ?? DEFAULT_PG_PORT);
    const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : DEFAULT_PG_PORT;
    candidate = `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(db)}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return undefined;
  }
  if (!isAllowedPgHost(parsed.hostname, allowRemote)) {
    return undefined;
  }
  return parsed.toString();
}

export interface CreatePgPoolOptions {
  max?: number;
  idleTimeoutMs?: number;
  connectionTimeoutMs?: number;
  statementTimeoutMs?: number;
  allowExitOnIdle?: boolean;
}

export function createPgPool(databaseUrl: string, opts: CreatePgPoolOptions = {}): PgQueryable {
  const config: PoolConfig = {
    connectionString: databaseUrl,
    max: Math.max(1, Math.min(20, opts.max ?? 5)),
    idleTimeoutMillis: opts.idleTimeoutMs ?? 30_000,
    connectionTimeoutMillis: opts.connectionTimeoutMs ?? 5_000,
    statement_timeout: opts.statementTimeoutMs ?? 10_000,
    allowExitOnIdle: opts.allowExitOnIdle ?? true,
  };
  const pool = new Pool(config);
  // Prevent unhandled error events from crashing OpenClaw/Web UI when Postgres restarts transiently.
  pool.on('error', () => {
    // Callers handle query failures explicitly at the call boundary.
  });
  return {
    async query<R = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<PgQueryResult<R>> {
      const res = await pool.query(text, values ? [...values] : undefined);
      return { rows: res.rows as R[], rowCount: res.rowCount };
    },
    async connect(): Promise<PgClientLike> {
      const client = await pool.connect();
      return {
        async query<R = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<PgQueryResult<R>> {
          const res = await client.query(text, values ? [...values] : undefined);
          return { rows: res.rows as R[], rowCount: res.rowCount };
        },
        release(): void {
          client.release();
        },
      };
    },
    async end(): Promise<void> {
      await pool.end();
    },
  };
}
