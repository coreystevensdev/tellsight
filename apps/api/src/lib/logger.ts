import pino from 'pino';
import { env } from '../config.js';

const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
export type LogLevel = (typeof LEVELS)[number];

const defaultLevel: LogLevel = env.NODE_ENV === 'production' ? 'info' : 'debug';

// pino-http gets no serializers, so pino-std-serializers' defaults copy the
// whole header bag onto the record, session cookie and minted set-cookie pair
// included. Censored rather than dropped so a log still shows it was there.
export const redactConfig = {
  paths: [
    'req.headers.cookie',
    'req.headers.authorization',
    'res.headers["set-cookie"]',
  ],
  censor: '[redacted]',
};

function isQueryError(e: unknown): e is Error & { query: string; params: unknown[] } {
  return (
    e instanceof Error &&
    typeof (e as { query?: unknown }).query === 'string' &&
    Array.isArray((e as { params?: unknown }).params)
  );
}

// postgres.js fields that name where a failure happened without quoting a value.
// detail, where and internal_query can quote row values, so they are not here.
const pgIdentifierFields = ['code', 'constraint_name', 'table_name', 'column_name'] as const;

// drizzle's DrizzleQueryError writes every bound parameter into its message and
// keeps them on `params`, so a failed ai_summaries insert logs the summary text.
// Postgres's own `detail` quotes the conflicting key value. The SQL is
// parameterised and stays, it is what says which query failed.
export function serializeErr(err: unknown): unknown {
  const out = pino.stdSerializers.err(err as Error) as unknown;
  if (out === err || out === null || typeof out !== 'object') return out;

  const record = out as Record<string, unknown>;
  let e: unknown = err;
  for (let depth = 0; e instanceof Error && depth < 10; depth++) {
    if (isQueryError(e)) {
      const scrubbed = `Failed query: ${e.query}`;
      const raw = e.message;
      if (typeof record.message === 'string') record.message = record.message.replace(raw, () => scrubbed);
      if (typeof record.stack === 'string') record.stack = record.stack.replace(raw, () => scrubbed);

      // drizzle wraps the Postgres error as cause, and the stock serializer
      // skips cause, so its code would otherwise never reach the log.
      const pg = e.cause as Record<string, unknown> | undefined;
      for (const field of pgIdentifierFields) {
        if (typeof pg?.[field] === 'string' && record[field] === undefined) record[field] = pg[field];
      }
    }
    e = (e as { cause?: unknown }).cause;
  }
  delete record.params;
  delete record.detail;
  delete record.where;
  delete record.internal_query;
  return record;
}

export const logSerializers = { err: serializeErr };

export const logger = pino({
  level: env.LOG_LEVEL ?? defaultLevel,
  redact: redactConfig,
  serializers: logSerializers,
  ...(env.NODE_ENV !== 'production' && {
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'HH:MM:ss.l',
        ignore: 'pid,hostname',
      },
    },
  }),
});

export function createChildLogger(bindings: Record<string, unknown>) {
  return logger.child(bindings);
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (LEVELS as readonly string[]).includes(value);
}

// Children follow the root unless they were given a level of their own.
// createChildLogger never passes one, so raising verbosity here reaches the
// queue workers too, including children built long before the change.
//
// Single instance, so this changes everything. Behind a load balancer it would
// only reach whichever process served the request.
export function setLogLevel(level: LogLevel): LogLevel {
  const previous = logger.level as LogLevel;
  logger.level = level;
  return previous;
}
