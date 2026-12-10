import { HttpServerRequest, HttpServerResponse } from 'effect/http';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { Cause, Effect, Exit, Logger, Metric, References, Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  httpErrorLogger,
  httpServerRequestCount,
  makeHttpSpanNameGenerator,
} from './HttpLogger.ts';

const AppHttpApi = HttpApi.make('app').add(
  HttpApiGroup.make('reminders')
    .add(HttpApiEndpoint.get('list', '/api/reminders', { success: Schema.String }))
    .add(
      HttpApiEndpoint.post('cancel', '/api/reminders/:reminderId/cancel', {
        params: { reminderId: Schema.String },
        success: Schema.String,
      }),
    ),
);

describe('makeHttpSpanNameGenerator', () => {
  const spanName = makeHttpSpanNameGenerator(AppHttpApi);

  it('uses declared route templates instead of concrete path parameters', () => {
    expect(
      spanName({
        method: 'POST',
        url: 'https://app.test/api/reminders/33333333-3333-4333-8333-333333333333/cancel',
      }),
    ).toBe('POST /api/reminders/:reminderId/cancel');
  });

  it('ignores query parameters when matching a route', () => {
    expect(
      spanName({ method: 'GET', url: 'https://app.test/api/reminders?status=scheduled' }),
    ).toBe('GET /api/reminders');
  });

  it('does not put unmatched concrete paths into span names', () => {
    expect(spanName({ method: 'GET', url: 'https://app.test/not-found/user-supplied-id' })).toBe(
      'GET <unmatched>',
    );
  });
});

const run = (httpApp: Effect.Effect<HttpServerResponse.HttpServerResponse, unknown>) => {
  const records: Array<{
    level: string;
    annotations: Record<string, unknown>;
  }> = [];
  const testLogger = Logger.make((options) => {
    records.push({
      level: options.logLevel.toUpperCase(),
      annotations: { ...options.fiber.getRef(References.CurrentLogAnnotations) },
    });
  });
  const request = HttpServerRequest.fromWeb(
    new Request('https://app.test/api/test?secret=redacted'),
  );

  return Effect.runPromiseExit(
    httpErrorLogger(httpApp).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      Effect.provide(Logger.layer([testLogger])),
    ),
  ).then((exit) => ({ exit, records }));
};

describe('httpErrorLogger', () => {
  it.each([200, 404])('does not log HTTP %s responses', async (status) => {
    const { exit, records } = await run(Effect.succeed(HttpServerResponse.empty({ status })));

    expect(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : undefined).toBe(
      true,
    );
    expect(records).toEqual([]);
  });

  it('logs explicit 500 responses without query parameters', async () => {
    const { exit, records } = await run(Effect.succeed(HttpServerResponse.empty({ status: 500 })));

    expect(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : undefined).toBe(
      true,
    );
    expect(records).toEqual([
      {
        level: 'ERROR',
        annotations: {
          'http.request.method': 'GET',
          'url.path': '/api/test',
          'http.response.status_code': 500,
        },
      },
    ]);
  });

  it('logs defects and preserves the failed exit', async () => {
    const { exit, records } = await run(Effect.die(new Error('unexpected failure')));

    expect(Exit.isFailure(exit)).toBe(true);
    expect(records).toEqual([
      {
        level: 'ERROR',
        annotations: {
          'http.request.method': 'GET',
          'url.path': '/api/test',
          'http.response.status_code': 500,
        },
      },
    ]);
  });
});

it.each(['/api/health', '/api/ready', '/api/ready?probe=1'])(
  'does not count synthetic probe %s as business traffic',
  async (path) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const count = Metric.withAttributes(httpServerRequestCount, {
          'http.request.method': 'GET',
          'http.route': '<unmatched>',
          'http.response.status_code': '200',
          'event.outcome': 'success',
        });
        const before = yield* Metric.value(count);
        yield* httpErrorLogger(Effect.succeed(HttpServerResponse.empty({ status: 200 }))).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request(`https://app.test${path}`)),
          ),
        );
        const after = yield* Metric.value(count);
        expect(after).toEqual(before);
      }),
    );
  },
);
