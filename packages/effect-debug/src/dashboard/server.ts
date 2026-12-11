/**
 * Serves the live telemetry dashboard without a build step. The page is an `effect/ui` app: the
 * browser loads its modules as they are, and `effect` itself from the copy this server runs on,
 * through an import map. Nothing is bundled and nothing else is downloaded.
 */
import { Config, Effect, FileSystem, Option, Path } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { dashboardAttribute } from '../internal/dashboard.ts';
import { LiveTelemetry } from '../internal/liveTelemetryService.ts';

interface Asset {
  readonly body: Uint8Array;
  readonly gzip: Uint8Array | undefined;
  readonly contentType: string;
}

interface EffectPackage {
  readonly version: string;
  readonly dist: string;
  /** The URL under the dashboard of a bare specifier (`effect/Schema`, `#ui/dev`), if it has one. */
  readonly resolve: (specifier: string) => string | undefined;
}

const contentTypes: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};

const gzip = (body: Uint8Array) =>
  Effect.promise(async () => {
    const stream = new Blob([body as Uint8Array<ArrayBuffer>])
      .stream()
      .pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  });

/** The export target a browser should load, among Node's conditional exports. */
const browserTarget = (target: unknown): string | undefined => {
  if (typeof target === 'string') return target;
  if (typeof target !== 'object' || target === null) return undefined;
  for (const condition of ['browser', 'production', 'import', 'default']) {
    if (condition in target) {
      const resolved = browserTarget((target as Record<string, unknown>)[condition]);
      if (resolved !== undefined) return resolved;
    }
  }
  return undefined;
};

const PackageJson = (value: unknown) =>
  value as {
    readonly version: string;
    readonly exports: Readonly<Record<string, unknown>>;
    readonly imports?: Readonly<Record<string, unknown>>;
  };

/**
 * Reads the installed `effect`'s package.json and resolves its specifiers for the browser: the
 * export map's entries, its `./*` rule (`effect/ui/Command` → `dist/ui/Command.js`), and its
 * subpath imports (`#ui/dev`), with the `production` condition first, so the page gets the
 * framework without its development checks.
 */
const loadEffectPackage = (base: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entry = yield* path.fromFileUrl(new URL(import.meta.resolve('effect')));
    const dist = path.dirname(entry);
    const pkg = PackageJson(
      JSON.parse(yield* fs.readFileString(path.join(path.dirname(dist), 'package.json'))),
    );
    const prefix = `${base}/effect@${pkg.version}/`;
    const fromDist = (target: string | undefined) =>
      target?.startsWith('./dist/') === true ? prefix + target.slice('./dist/'.length) : undefined;

    const mapped = new Map<string, string>();
    for (const [key, target] of Object.entries(pkg.exports)) {
      if (key.includes('*')) continue;
      const url = fromDist(browserTarget(target));
      if (url !== undefined) mapped.set(`effect${key.slice(1)}`, url);
    }
    for (const [key, target] of Object.entries(pkg.imports ?? {})) {
      const url = fromDist(browserTarget(target));
      if (url !== undefined) mapped.set(key, url);
    }
    const files = new Set(
      (yield* fs.readDirectory(dist, { recursive: true })).map((file) =>
        file.split(path.sep).join('/'),
      ),
    );
    const resolve = (specifier: string) => {
      const url = mapped.get(specifier);
      if (url !== undefined || !specifier.startsWith('effect/')) return url;
      const file = `${specifier.slice('effect/'.length)}.js`;
      return files.has(file) ? prefix + file : undefined;
    };
    return { version: pkg.version, dist, resolve } satisfies EffectPackage;
  });

const staticImport =
  /^(?:import|export)\b[^;'"`]*?\bfrom\s*["']([^"']+)["']|^import\s*["']([^"']+)["']/gm;

/**
 * The URLs of every module `entries` statically import, through `resolve`, so the page can preload
 * them in parallel instead of discovering them one import level at a time.
 */
const moduleGraph = (
  entries: ReadonlyArray<string>,
  read: (url: string) => Effect.Effect<string | undefined>,
  resolve: (specifier: string, parent: string) => string | undefined,
) =>
  Effect.gen(function* () {
    const seen = new Set<string>();
    let frontier = [...entries];
    while (frontier.length > 0) {
      const next: Array<string> = [];
      for (const url of frontier) {
        if (seen.has(url)) continue;
        seen.add(url);
        const source = yield* read(url);
        if (source === undefined) continue;
        for (const match of source.matchAll(staticImport)) {
          const specifier = match[1] ?? match[2];
          if (specifier === undefined) continue;
          const resolved = resolve(specifier, url);
          if (resolved !== undefined && !seen.has(resolved)) next.push(resolved);
        }
      }
      frontier = next;
    }
    return [...seen];
  });

/** Only erasable syntax: the client's tsconfig sets `erasableSyntaxOnly`, so `tsc` agrees. */
const stripTypes = (source: string) =>
  Effect.tryPromise(async () => {
    // Node only, and only for the sources: `dist` serves JavaScript. Typed here, so the build
    // needs no Node types.
    const nodeModule: string = 'node:module';
    const { stripTypeScriptTypes } = (await import(nodeModule)) as {
      readonly stripTypeScriptTypes: (code: string) => string;
    };
    return stripTypeScriptTypes(source);
  }).pipe(Effect.tapError((error) => Effect.logWarning('Cannot serve a dashboard module', error)));

const html = (options: {
  readonly base: string;
  readonly imports: Readonly<Record<string, string>>;
  readonly preload: ReadonlyArray<string>;
}) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Effect live telemetry</title>
    <link rel="icon" href="data:," />
    <base href="${options.base}/" />
    <link rel="stylesheet" href="app/styles.css" />
    <script type="importmap">${JSON.stringify({ imports: options.imports }).replaceAll('<', '\\u003c')}</script>
${options.preload.map((url) => `    <link rel="modulepreload" href="${url}" />`).join('\n')}
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="app/main.js"></script>
  </body>
</html>`;

export interface DashboardOptions {
  readonly path: `/${string}`;
}

/** Registers the dashboard routes on the `HttpRouter`. */
export const addDashboardRoutes = ({ path: base }: DashboardOptions) =>
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    const telemetry = yield* LiveTelemetry;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const effectPackage = yield* loadEffectPackage(base);
    const appDirectory = path.resolve(
      yield* path.fromFileUrl(new URL('./client', import.meta.url)),
    );
    const serviceGraphFile = yield* Config.String('EFFECT_DEBUG_SERVICE_GRAPH').pipe(Config.option);
    const effectPrefix: `/${string}` = `${base}/effect@${effectPackage.version}/`;
    const appPrefix: `/${string}` = `${base}/app/`;
    const markDashboard = Effect.annotateCurrentSpan(dashboardAttribute, true);

    /** A file under `directory`, or nothing when `relative` escapes it or does not exist. */
    const fileIn = (directory: string, relative: string) => {
      const file = path.resolve(directory, relative);
      return file.startsWith(directory + path.sep) ? file : undefined;
    };

    /**
     * The client is TypeScript in the sources and JavaScript in `dist`. A browser only takes
     * JavaScript, so a `.ts` file is served with its types stripped, whether it was asked for by
     * name (`./api.ts`, as the sources import it) or as the `.js` the page asks for (`main.js`).
     */
    const readApp = (relative: string) =>
      Effect.gen(function* () {
        const file = fileIn(appDirectory, relative);
        if (file === undefined) return undefined;
        const typescript = file.endsWith('.js') ? `${file.slice(0, -'.js'.length)}.ts` : file;
        if (yield* fs.exists(file)) {
          const source = yield* fs.readFileString(file);
          return file.endsWith('.ts') ? yield* stripTypes(source) : source;
        }
        if (typescript !== file && (yield* fs.exists(typescript))) {
          return yield* stripTypes(yield* fs.readFileString(typescript));
        }
        return undefined;
      }).pipe(Effect.orElseSucceed(() => undefined));

    const readEffect = (relative: string) =>
      Effect.gen(function* () {
        const file = fileIn(effectPackage.dist, relative);
        return file === undefined ? undefined : yield* fs.readFile(file);
      }).pipe(Effect.orElseSucceed(() => undefined));

    const assets = new Map<string, Asset>();
    const asset = (url: string, load: Effect.Effect<Uint8Array | undefined>, cache: boolean) =>
      Effect.gen(function* () {
        const cached = assets.get(url);
        if (cached !== undefined) return cached;
        const body = yield* load;
        if (body === undefined) return undefined;
        const extension = url.slice(url.lastIndexOf('.'));
        const loaded: Asset = {
          body,
          gzip: body.byteLength > 1024 ? yield* gzip(body) : undefined,
          contentType: contentTypes[extension] ?? 'application/octet-stream',
        };
        if (cache) assets.set(url, loaded);
        return loaded;
      });

    const loadUrl = (url: string): Effect.Effect<Uint8Array | undefined> => {
      if (url.startsWith(effectPrefix)) return readEffect(url.slice(effectPrefix.length));
      if (url.startsWith(appPrefix)) {
        return readApp(url.slice(appPrefix.length)).pipe(
          Effect.map((source) =>
            source === undefined ? undefined : new TextEncoder().encode(source),
          ),
        );
      }
      return Effect.undefined;
    };

    /**
     * As the browser resolves it: a relative import is a URL next to its importer, as written,
     * and a bare one goes through the import map, which holds exactly the bare specifiers seen.
     */
    const imports: Record<string, string> = {};
    const resolveSpecifier = (specifier: string, parent: string) => {
      if (specifier.startsWith('.'))
        return new URL(specifier, `http://dashboard${parent}`).pathname;
      const url = effectPackage.resolve(specifier);
      if (url !== undefined) imports[specifier] = url;
      return url;
    };

    const preload = yield* moduleGraph(
      [`${appPrefix}main.js`],
      (url) =>
        loadUrl(url).pipe(
          Effect.map((body) => (body === undefined ? undefined : new TextDecoder().decode(body))),
        ),
      resolveSpecifier,
    );
    const page = html({ base, imports, preload });

    const respond = (load: (url: string) => Effect.Effect<Asset | undefined>, immutable: boolean) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, 'http://dashboard').pathname;
        const found = yield* load(url);
        if (found === undefined) return HttpServerResponse.empty({ status: 404 });
        const acceptsGzip = (request.headers['accept-encoding'] ?? '').includes('gzip');
        const headers = {
          'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
          vary: 'accept-encoding',
          ...(acceptsGzip && found.gzip !== undefined ? { 'content-encoding': 'gzip' } : {}),
        };
        return HttpServerResponse.uint8Array(
          acceptsGzip && found.gzip !== undefined ? found.gzip : found.body,
          { contentType: found.contentType, headers },
        );
      }).pipe(Effect.tap(() => markDashboard));

    yield* router.add(
      'GET',
      base,
      markDashboard.pipe(
        Effect.as(
          HttpServerResponse.html(page).pipe(
            HttpServerResponse.setHeaders({ 'cache-control': 'no-store' }),
          ),
        ),
      ),
    );
    yield* router.add(
      'GET',
      `${effectPrefix}*`,
      respond((url) => asset(url, loadUrl(url), true), true),
    );
    // Client files are read again on each request, so editing them only takes a reload.
    yield* router.add(
      'GET',
      `${appPrefix}*`,
      respond((url) => asset(url, loadUrl(url), false), false),
    );
    yield* router.add(
      'GET',
      `${base}/api/snapshot.json`,
      markDashboard.pipe(
        Effect.andThen(telemetry.snapshot),
        Effect.map((snapshot) =>
          HttpServerResponse.jsonUnsafe(snapshot, { headers: { 'cache-control': 'no-store' } }),
        ),
        // The dashboard keeps its last data and shows "Reconnecting" until the store answers.
        Effect.catchTag('TelemetryStoreError', (error) =>
          Effect.logWarning('Telemetry store unavailable', error.cause).pipe(
            Effect.as(HttpServerResponse.empty({ status: 503 })),
          ),
        ),
      ),
    );
    yield* router.add(
      'GET',
      `${base}/api/service-graph.json`,
      Effect.gen(function* () {
        yield* markDashboard;
        if (Option.isNone(serviceGraphFile)) return HttpServerResponse.jsonUnsafe(null);
        const graph = yield* fs.readFileString(serviceGraphFile.value).pipe(Effect.option);
        return Option.match(graph, {
          onNone: () => HttpServerResponse.jsonUnsafe(null),
          onSome: (text) =>
            HttpServerResponse.text(text, {
              contentType: 'application/json',
              headers: { 'cache-control': 'no-store' },
            }),
        });
      }),
    );
  });
