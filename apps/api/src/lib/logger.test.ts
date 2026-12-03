import { DrizzleQueryError } from 'drizzle-orm';
import pino from 'pino';
import { describe, it, expect, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(process.env, {
    DATABASE_URL: 'postgres://u:p@localhost:5432/db',
    DATABASE_ADMIN_URL: 'postgres://u:p@localhost:5432/db',
    REDIS_URL: 'redis://localhost:6379',
    CLAUDE_API_KEY: 'sk-ant-test',
    STRIPE_SECRET_KEY: 'sk_test_x',
    STRIPE_WEBHOOK_SECRET: 'whsec_x',
    STRIPE_PRICE_ID: 'price_x',
    GOOGLE_CLIENT_ID: 'gci',
    GOOGLE_CLIENT_SECRET: 'gcs',
    JWT_SECRET: 'j'.repeat(32),
    APP_URL: 'http://localhost:3000',
    NODE_ENV: 'development',
    EMAIL_FROM_ADDRESS: 'insights@kiln.test.local',
    EMAIL_MAILING_ADDRESS: '500 Test Ave, Denver, CO 80202',
  });
});

// Real pino, not a mock. The admin route's tests mock this module, so nothing
// there would notice if setLogLevel stopped moving the actual level.
const { logger, isLogLevel, setLogLevel, redactConfig, logSerializers } = await import('./logger.js');

const original = logger.level;
afterEach(() => {
  logger.level = original;
});

describe('isLogLevel', () => {
  it.each(['trace', 'debug', 'info', 'warn', 'error', 'fatal'])('accepts %s', (level) => {
    expect(isLogLevel(level)).toBe(true);
  });

  // 'verbose' and 'silly' are npm/winston levels. Someone will try them.
  it.each(['verbose', 'silly', 'INFO', '', null, undefined, 30, {}])('rejects %o', (value) => {
    expect(isLogLevel(value)).toBe(false);
  });
});

describe('setLogLevel', () => {
  it('moves the live level', () => {
    setLogLevel('warn');
    expect(logger.level).toBe('warn');
  });

  it('returns the level it replaced, so a caller can restore it', () => {
    setLogLevel('error');
    expect(setLogLevel('trace')).toBe('error');
  });

  it('actually suppresses a call below the new level', () => {
    setLogLevel('error');
    expect(logger.isLevelEnabled('info')).toBe(false);

    setLogLevel('debug');
    expect(logger.isLevelEnabled('info')).toBe(true);
  });

  // The whole point of the feature: the queue workers hold children built at
  // boot, and raising verbosity has to reach them or there is no reason to have
  // the route.
  it('reaches a child created before the change', () => {
    setLogLevel('error');
    const child = logger.child({ worker: 'digest' });

    setLogLevel('debug');

    expect(child.isLevelEnabled('debug')).toBe(true);
  });

  // The exception, and the reason createChildLogger must not start passing a
  // level: a child given its own level stops tracking the root for good.
  it('does not reach a child that was given its own level', () => {
    setLogLevel('info');
    const pinned = logger.child({ worker: 'noisy' }, { level: 'warn' });

    setLogLevel('debug');

    expect(pinned.isLevelEnabled('debug')).toBe(false);
  });
});

// pino-http gets no serializers of its own, so pino-std-serializers' defaults
// apply and they assign the whole header bag: `_req.headers = req.headers`
// (req.js) and `_res.headers = res.getHeaders()` (res.js). That puts the
// session cookie, the bearer and the minted set-cookie pair in every request
// log at info. These run the real redactConfig through real pino rather than
// asserting its shape, so dropping a path fails the test.
describe('redactConfig', () => {
  // Only the half a given test passes in is read back, so both branches are
  // typed as present rather than threading optionals through every assertion.
  interface LogRecord {
    req: { method?: string; url?: string; headers: Record<string, unknown> };
    res: { headers: Record<string, unknown> };
  }

  function emit(record: Record<string, unknown>): LogRecord {
    const written: string[] = [];
    const log = pino(
      { redact: redactConfig },
      { write: (chunk: string) => void written.push(chunk) },
    );
    log.info(record);
    return JSON.parse(written[0]!) as LogRecord;
  }

  it('censors the session cookie on the way in', () => {
    const out = emit({ req: { headers: { cookie: 'access_token=A.B.C; refresh_token=R' } } });

    expect(out.req.headers.cookie).toBe('[redacted]');
    expect(serialized(out)).not.toContain('access_token');
  });

  it('censors the authorization header', () => {
    const out = emit({ req: { headers: { authorization: 'Bearer secret-token' } } });

    expect(out.req.headers.authorization).toBe('[redacted]');
    expect(serialized(out)).not.toContain('secret-token');
  });

  // The response side matters as much as the request side: this is the only
  // place the freshly minted pair appears, on every login and every refresh.
  it('censors the minted set-cookie pair on the way out', () => {
    const out = emit({
      res: { headers: { 'set-cookie': ['access_token=NEW; HttpOnly', 'refresh_token=NEWR; HttpOnly'] } },
    });

    expect(out.res.headers['set-cookie']).toBe('[redacted]');
    expect(serialized(out)).not.toContain('NEWR');
  });

  // Redacting rather than removing: the log still shows a cookie was present,
  // and everything useful for debugging a request survives.
  it('leaves the rest of the request intact', () => {
    const out = emit({
      req: {
        method: 'POST',
        url: '/datasets',
        headers: { cookie: 'access_token=A', 'user-agent': 'curl/8', 'content-type': 'application/json' },
      },
    });

    expect(out.req.method).toBe('POST');
    expect(out.req.url).toBe('/datasets');
    expect(out.req.headers['user-agent']).toBe('curl/8');
    expect(out.req.headers['content-type']).toBe('application/json');
  });
});

// What drizzle actually throws when an insert fails: the message is
// `Failed query: <sql>\nparams: <every bound value>`, and the values are on
// `params` as well. The ai_summaries insert binds the summary text, so before
// this serializer a failed cache write logged the summary at warn.
describe('err serializer', () => {
  const summary = 'Revenue at Okafor Landscaping fell to $41,900 in May';
  const sql = 'insert into "ai_summaries" ("org_id", "dataset_id", "content") values ($1, $2, $3)';

  function emitErr(err: unknown): Record<string, unknown> {
    const written: string[] = [];
    const log = pino(
      { redact: redactConfig, serializers: logSerializers },
      { write: (chunk: string) => void written.push(chunk) },
    );
    log.warn({ err }, 'failed to cache AI summary');
    return JSON.parse(written[0]!) as Record<string, unknown>;
  }

  it('is the serializer the exported logger uses', () => {
    const installed = (logger as unknown as Record<symbol, Record<string, unknown>>)[
      pino.symbols.serializersSym
    ]!;
    expect(installed.err).toBe(logSerializers.err);
  });

  it('keeps the bound parameters out of a failed query', () => {
    const cause = Object.assign(new Error('value too long for type character varying(255)'), {
      code: '22001',
    });
    const out = emitErr(new DrizzleQueryError(sql, [7, 12, summary], cause));

    expect(serialized(out)).not.toContain('Okafor');
    expect(serialized(out)).not.toContain('41,900');
    const err = out.err as Record<string, unknown>;
    expect(err.params).toBeUndefined();
    expect(err.message).toContain(sql);
    expect(err.message).toContain('value too long');
    expect(err.stack).toContain('Failed query: insert into "ai_summaries"');
  });

  it('scrubs a query error that arrives as the cause of another', () => {
    const inner = new DrizzleQueryError(sql, [7, 12, summary], undefined);
    const out = emitErr(new Error('digest send failed', { cause: inner }));

    expect(serialized(out)).not.toContain('Okafor');
    expect((out.err as Record<string, unknown>).message).toContain('digest send failed');
  });

  // Postgres quotes the conflicting key in `detail`: Key (email)=(a@b.co)
  // already exists. The code and the constraint name say what happened.
  it('drops the postgres detail and keeps the code and constraint', () => {
    const pgError = Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), {
      code: '23505',
      constraint_name: 'users_email_key',
      detail: 'Key (email)=(dana@okafor-landscaping.com) already exists.',
    });
    const out = emitErr(pgError);
    const err = out.err as Record<string, unknown>;

    expect(serialized(out)).not.toContain('okafor-landscaping');
    expect(err.code).toBe('23505');
    expect(err.constraint_name).toBe('users_email_key');
  });

  // drizzle wraps the Postgres error as cause, which the stock serializer skips,
  // so before the lift every failed query logged without its code.
  it('lifts the code and constraint off a wrapped postgres error, not its detail', () => {
    const pgError = Object.assign(
      new Error('insert or update on table "ai_summaries" violates foreign key constraint "ai_summaries_dataset_id_fk"'),
      {
        code: '23503',
        constraint_name: 'ai_summaries_dataset_id_fk',
        table_name: 'ai_summaries',
        column_name: 'dataset_id',
        detail: 'Key (dataset_id)=(9184) is not present in table "datasets".',
      },
    );
    const out = emitErr(new DrizzleQueryError(sql, [7, 9184, summary], pgError));
    const err = out.err as Record<string, unknown>;

    expect(err.code).toBe('23503');
    expect(err.constraint_name).toBe('ai_summaries_dataset_id_fk');
    expect(err.table_name).toBe('ai_summaries');
    expect(err.column_name).toBe('dataset_id');
    expect(serialized(out)).not.toContain('9184');
    expect(serialized(out)).not.toContain('Okafor');
  });

  // A PL/pgSQL failure quotes the statement it was running, literals included.
  it('drops where and internal_query from a postgres error logged directly', () => {
    const pgError = Object.assign(new Error('division by zero'), {
      code: '22012',
      where: "SQL statement \"select 41900 / 0 from orgs where name = 'Okafor Landscaping'\"",
      internal_query: "select 41900 / 0 from orgs where name = 'Okafor Landscaping'",
    });
    const out = emitErr(pgError);

    expect((out.err as Record<string, unknown>).code).toBe('22012');
    expect(serialized(out)).not.toContain('Okafor');
  });

  it('leaves an ordinary error as the stock serializer writes it', () => {
    const plain = new Error('Redis connection refused');
    const out = emitErr(plain);
    const err = out.err as Record<string, unknown>;

    expect(err.type).toBe('Error');
    expect(err.message).toBe('Redis connection refused');
    expect(err.stack).toBe(plain.stack);
  });

  it('passes a non-error value through untouched', () => {
    expect(emitErr('timeout').err).toBe('timeout');
  });
});

function serialized(out: unknown): string {
  return JSON.stringify(out);
}
