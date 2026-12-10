import { FindMyWay, HttpMiddleware, HttpServerError, HttpServerRequest } from 'effect/http';
import * as HttpApi from 'effect/http-api/HttpApi';
import type * as HttpApiGroup from 'effect/http-api/HttpApiGroup';
import { Context, Effect, Exit, Metric, Option } from 'effect';

/** Requests handled, by method, route template, status code and outcome. */
export const httpServerRequestCount = Metric.counter('http.server.request.count', {
  description: 'Number of HTTP requests handled by the server',
  incremental: true,
});

/** Request duration, with the same attributes as `httpServerRequestCount`. */
export const httpServerRequestDuration = Metric.timer('http.server.request.duration', {
  description: 'Duration of HTTP requests handled by the server',
});

const isPathInput = (path: string): path is FindMyWay.PathInput =>
  path === '*' || path.startsWith('/');

/**
 * Names server spans after the declared route template (`GET /users/:id`) instead of the concrete
 * path, so span names stay low-cardinality and never carry identifiers. Pass the result to
 * `HttpMiddleware.SpanNameGenerator`.
 */
export const makeHttpSpanNameGenerator = <
  Id extends string,
  Groups extends HttpApiGroup.Constraint,
>(
  api: HttpApi.HttpApi<Id, Groups>,
) => {
  const routes = FindMyWay.make<string>();

  HttpApi.reflect(api, {
    onGroup() {},
    onEndpoint({ endpoint }) {
      if (isPathInput(endpoint.path)) routes.on(endpoint.method, endpoint.path, endpoint.path);
    },
  });
  return (request: { readonly method: string; readonly url: string }) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const matched =
      routes.find(request.method, pathname) ??
      (request.method === 'HEAD' ? routes.find('GET', pathname) : undefined);
    return `${request.method} ${matched?.handler ?? '<unmatched>'}`;
  };
};

export interface HttpErrorLoggerOptions {
  /** Paths whose requests are not counted in the metrics, such as health probes. */
  readonly unmeteredPaths?: ReadonlyArray<string>;
}

/**
 * A replacement for `HttpMiddleware.logger`: it stays silent for responses below 500, logs 5xx
 * responses and defects once with their cause (the path, never the query string), and records
 * `httpServerRequestCount` and `httpServerRequestDuration` for every request but `OPTIONS`.
 */
export const makeHttpErrorLogger =
  ({
    unmeteredPaths = ['/health', '/ready', '/api/health', '/api/ready'],
  }: HttpErrorLoggerOptions = {}): typeof HttpMiddleware.logger =>
  (httpApp) =>
    Effect.withFiber((fiber) => {
      const request = Context.getUnsafe(fiber.context, HttpServerRequest.HttpServerRequest);

      return Effect.flatMap(Effect.timed(Effect.exit(httpApp)), ([duration, exit]) => {
        const response = HttpServerError.exitResponse(exit);
        const pathname = new URL(request.originalUrl, 'http://localhost').pathname;
        const currentSpan = fiber.cache.span;
        const spanRoute =
          currentSpan?._tag === 'Span' ? currentSpan.attributes.get('http.route') : undefined;
        const route = typeof spanRoute === 'string' ? spanRoute : '<unmatched>';
        const attributes = {
          'http.request.method': request.method,
          'http.route': route,
          'http.response.status_code': String(response.status),
          'event.outcome': response.status < 400 ? 'success' : 'error',
        };
        const recordMetrics =
          request.method === 'OPTIONS' || unmeteredPaths.includes(pathname)
            ? Effect.void
            : Effect.all(
                [
                  Metric.update(Metric.withAttributes(httpServerRequestCount, attributes), 1),
                  Metric.update(
                    Metric.withAttributes(httpServerRequestDuration, attributes),
                    duration,
                  ),
                ],
                { discard: true },
              );

        if (response.status < 500) return Effect.andThen(recordMetrics, exit);

        const log = Exit.isFailure(exit)
          ? Option.match(HttpServerError.causeResponseStripped(exit.cause)[1], {
              onNone: () => Effect.logError('HTTP request failed'),
              onSome: (cause) => Effect.logError(cause),
            })
          : Effect.logError('HTTP request failed');

        return recordMetrics.pipe(
          Effect.andThen(
            log.pipe(
              Effect.annotateLogs({
                'http.request.method': request.method,
                'url.path': pathname,
                'http.response.status_code': response.status,
              }),
            ),
          ),
          Effect.andThen(exit),
        );
      });
    });

/** `makeHttpErrorLogger()` with its defaults. */
export const httpErrorLogger = makeHttpErrorLogger();
