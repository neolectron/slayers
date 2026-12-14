/**
 * The dashboard in a real browser: headless Chrome over the DevTools protocol, driven with real
 * mouse and keyboard input, against a real HTTP server built from the package's layers. Skipped
 * when `google-chrome` is not installed.
 */
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeHttpServer } from '@effect/platform-node';
import { ConfigProvider, Context, Data, Effect, Fiber, Layer } from 'effect';
import { HttpRouter, HttpServer, HttpServerResponse } from 'effect/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Dashboard from '../Dashboard.ts';
import * as ServiceMap from '../ServiceMap.ts';

const chromeInstalled = spawnSync('google-chrome', ['--version']).status === 0;
const packageDirectory = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// --- A tiny Chrome DevTools Protocol driver -----------------------------------------------------

interface CdpMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: any;
  readonly result?: any;
}

const launchChrome = async () => {
  const profile = mkdtempSync(join(tmpdir(), 'effect-debug-chrome-'));
  const port = 9300 + Math.floor(Math.random() * 600);
  const chrome: ChildProcess = spawn(
    'google-chrome',
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--window-size=1400,900',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  let pageUrl: string | undefined;
  for (let attempt = 0; attempt < 100 && pageUrl === undefined; attempt++) {
    try {
      const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Array<{
        type: string;
        webSocketDebuggerUrl: string;
      }>;
      pageUrl = targets.find((target) => target.type === 'page')?.webSocketDebuggerUrl;
    } catch {
      await sleep(100);
    }
  }
  if (pageUrl === undefined) throw new Error('Chrome did not start');
  const socket = new WebSocket(pageUrl);
  await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));

  let nextId = 0;
  const pending = new Map<number, (message: CdpMessage) => void>();
  const listeners = new Set<(message: CdpMessage) => void>();
  const errors: Array<string> = [];
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as CdpMessage;
    if (message.id !== undefined) pending.get(message.id)?.(message);
    for (const listener of listeners) listener(message);
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails;
      errors.push(`exception: ${details.exception?.description ?? details.text}`);
    }
    if (message.method === 'Runtime.consoleAPICalled') {
      const text = message.params.args
        .map((arg: { value?: unknown; description?: string }) => arg.value ?? arg.description)
        .join(' ');
      // effect/ui logs an instance failure through the Effect logger, at console.log level.
      if (
        ['error', 'warning', 'assert'].includes(message.params.type) ||
        / (ERROR|WARN) /.test(text)
      ) {
        errors.push(`${message.params.type}: ${text}`);
      }
    }
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
      errors.push(`log: ${message.params.entry.text} ${message.params.entry.url ?? ''}`);
    }
  });
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<CdpMessage>((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async <A>(expression: string): Promise<A> => {
    const response = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (response.result.exceptionDetails) {
      throw new Error(`evaluate: ${response.result.exceptionDetails.exception?.description}`);
    }
    return response.result.result.value as A;
  };
  const pageState = () =>
    evaluate<string>(
      `JSON.stringify({ traces: [...document.querySelectorAll('[data-trace-id] .trace-name')].map((e) => e.textContent), mode: document.querySelector('[data-replay-mode]')?.dataset.replayMode, title: document.querySelector('[data-trace-title]')?.textContent, spans: [...document.querySelectorAll('[data-span-id]')].map((e) => e.textContent?.slice(0, 40)), lanes: [...document.querySelectorAll('[data-lane-group]')].map((l) => l.dataset.laneGroup + (l.classList.contains('dragging') ? '*' : '') + ':' + l.style.transform), stored: localStorage.getItem('slayers-effect-debug:lane-order') })`,
    ).catch((error: unknown) => String(error));
  const waitFor = async (expression: string, timeout = 5000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await evaluate<boolean>(`!!(${expression})`).catch(() => false)) return true;
      await sleep(40);
    }
    const state = await pageState();
    throw new Error(`Timed out waiting for ${expression}\npage: ${state}`);
  };
  const center = async (selector: string) => {
    if (!(await evaluate<boolean>(`!!document.querySelector(${JSON.stringify(selector)})`))) {
      throw new Error(`No element ${selector}\npage: ${await pageState()}`);
    }
    return centerOf(selector);
  };
  const centerOf = (selector: string) =>
    evaluate<{ x: number; y: number }>(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`,
    );
  const mouse = (type: string, x: number, y: number, buttons = 1) =>
    send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
  const hover = async (selector: string) => {
    const { x, y } = await center(selector);
    await mouse('mouseMoved', x, y, 0);
  };
  const click = async (selector: string) => {
    const { x, y } = await center(selector);
    await mouse('mouseMoved', x, y, 0);
    await mouse('mousePressed', x, y);
    await mouse('mouseReleased', x, y, 0);
    await sleep(50);
  };
  const press = async (key: string, modifiers = 0) => {
    const text = key.length === 1 ? key : '';
    const code =
      key === ' '
        ? 'Space'
        : key === '/'
          ? 'Slash'
          : key.length === 1
            ? `Key${key.toUpperCase()}`
            : key;
    const keyCode =
      key === ' '
        ? 32
        : key === '/'
          ? 191
          : key === 'Escape'
            ? 27
            : key.toUpperCase().charCodeAt(0);
    await send('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown',
      key,
      code,
      text: modifiers & 2 ? '' : text,
      modifiers,
      windowsVirtualKeyCode: keyCode,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      modifiers,
      windowsVirtualKeyCode: keyCode,
    });
    await sleep(50);
  };
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1400,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  return {
    send,
    evaluate,
    waitFor,
    pageState,
    center,
    mouse,
    hover,
    click,
    press,
    errors,
    on: (listener: (message: CdpMessage) => void) => listeners.add(listener),
    goto: async (url: string) => {
      await send('Page.navigate', { url });
      await waitFor(`document.querySelector('[data-ready]')`, 10_000);
    },
    close: async () => {
      socket.close();
      chrome.kill();
      await sleep(200);
      rmSync(profile, { recursive: true, force: true });
    },
  };
};

type Chrome = Awaited<ReturnType<typeof launchChrome>>;

/**
 * Serves the page with effect/ui's development checks on (`devOn.js`/`hotOn.js` in the import
 * map): a duplicate key or a missing service fails loudly here, where the shipped map hides it.
 */
const withDevelopmentChecks = async (chrome: Chrome, pageUrl: string) => {
  await chrome.send('Fetch.enable', {
    patterns: [{ urlPattern: pageUrl, requestStage: 'Response' }],
  });
  chrome.on((message) => {
    if (message.method !== 'Fetch.requestPaused') return;
    const { requestId } = message.params;
    void chrome.send('Fetch.getResponseBody', { requestId }).then((response) => {
      const body = Buffer.from(
        response.result.body,
        response.result.base64Encoded ? 'base64' : 'utf8',
      )
        .toString()
        .replaceAll('internal/devOff.js', 'internal/devOn.js')
        .replaceAll('internal/hotOff.js', 'internal/hotOn.js');
      return chrome.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'content-type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(body).toString('base64'),
      });
    });
  });
};

// --- The app under test -------------------------------------------------------------------------

class OrderNotFound extends Data.TaggedError('OrderNotFound') {}

const checkPolicy = Effect.logDebug('checking').pipe(Effect.withSpan('Policy.order:read'));

/** A real service: its layer builds before any request, so the dashboard knows it from the start. */
class OrderRepository extends Context.Service<
  OrderRepository,
  { readonly find: Effect.Effect<void> }
>()('test/OrderRepository') {
  static readonly layer = Layer.succeed(OrderRepository)({
    find: Effect.sleep('3 millis').pipe(
      Effect.andThen(Effect.void.pipe(Effect.withSpan('kysely.execute', { kind: 'client' }))),
      Effect.withSpan('OrderRepository.find'),
    ),
  });
}

const getOrder = Effect.gen(function* () {
  const orders = yield* OrderRepository;
  yield* Effect.logInfo('loading order');
  yield* Effect.all([checkPolicy, orders.find], { concurrency: 'unbounded' });
  yield* Effect.sleep('2 millis');
}).pipe(Effect.withSpan('Orders.get'));

const Routes = Layer.mergeAll(
  HttpRouter.add('GET', '/orders/:id', getOrder.pipe(Effect.as(HttpServerResponse.text('ok')))),
  HttpRouter.add(
    'GET',
    '/boom',
    Effect.fail(new OrderNotFound()).pipe(
      Effect.withSpan('Orders.boom'),
      Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 })),
    ),
  ),
);

// The dashboard does not look at NODE_ENV: it is served the same in production. Port 0: any free
// port for the debug server.
const Production = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ NODE_ENV: 'production', EFFECT_DEBUG_PORT: '0' }),
);

/** The app as a user writes it: launched, the dashboard provided, under `ServiceMap.observe`. */
const startServer = async () => {
  const ready = Promise.withResolvers<{ readonly url: string; readonly dashboard: string }>();
  const App = HttpRouter.serve(Routes, { disableLogger: true }).pipe(
    Layer.provide(OrderRepository.layer),
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: '127.0.0.1' })),
  );
  const Ready = Layer.effectDiscard(
    Effect.gen(function* () {
      const address = (yield* HttpServer.HttpServer).address;
      if (!('port' in address)) return yield* Effect.die('Expected an internet address');
      ready.resolve({
        url: `http://127.0.0.1:${address.port}`,
        dashboard: (yield* Dashboard.Server).url,
      });
    }),
  );
  const fiber = Layer.launch(Ready.pipe(Layer.provideMerge(App))).pipe(
    Effect.provide(Dashboard.layer),
    ServiceMap.observe,
    Effect.provide(Production),
    Effect.runFork,
  );
  fiber.addObserver((exit) => ready.reject(new Error(`The app stopped: ${String(exit)}`)));
  return { ...(await ready.promise), dispose: () => Effect.runPromise(Fiber.interrupt(fiber)) };
};

describe.skipIf(!chromeInstalled)('the dashboard in Chrome', () => {
  let server: Awaited<ReturnType<typeof startServer>>;
  let chrome: Chrome;

  beforeAll(async () => {
    server = await startServer();
    chrome = await launchChrome();
  }, 30_000);

  afterAll(async () => {
    await chrome?.close();
    await server?.dispose();
  });

  it('replays a trace over its service graph, answers the keyboard and remembers hidden nodes', async () => {
    const dashboard = `${server.dashboard}/`;
    await withDevelopmentChecks(chrome, dashboard);

    // Before any traffic: empty states, and effect/ui's development checks on.
    const startedAt = Date.now();
    await chrome.goto(dashboard);
    const mountedInMs = Date.now() - startedAt;
    expect(
      await chrome.evaluate(
        `document.querySelector('script[type=importmap]').textContent.includes('internal/devOn.js')`,
      ),
    ).toBe(true);
    expect(await chrome.evaluate(`document.querySelector('[data-trace-title]').textContent`)).toBe(
      'Waiting for the first root span',
    );
    expect(await chrome.evaluate(`document.body.textContent.includes('Waiting for spans')`)).toBe(
      true,
    );
    // Before any span, the eye shows the service whose layer was built at startup.
    await chrome.click('button[aria-label="Reveal every node discovered so far"]');
    await chrome.waitFor(
      `document.querySelector('[data-node-id="service:test/OrderRepository"][data-dormant]')`,
    );
    expect(
      await chrome.evaluate(
        `[...document.querySelectorAll('[data-node-id]')].map((n) => n.dataset.nodeId + ' ' + n.closest('[data-lane-group]').dataset.laneGroup)`,
      ),
    ).toEqual(['service:test/OrderRepository OrderRepository']);
    await chrome.click('button[aria-label="Show only the nodes of this trace"]');
    await chrome.waitFor(`!document.querySelector('[data-node-id]')`);

    // Traces appear as they complete, newest first. The first one shows at its end; each newer
    // one plays on its own.
    await fetch(`${server.url}/orders/1`);
    await chrome.waitFor(`document.querySelectorAll('[data-trace-id]').length === 1`);
    await chrome.waitFor(`document.querySelector('[data-replay-mode="replay.complete"]')`);
    await fetch(`${server.url}/orders/2`);
    await chrome.waitFor(`document.querySelectorAll('[data-trace-id]').length === 2`);
    await chrome.waitFor(`document.querySelector('[data-replay-mode="replay.playing"]')`);
    expect(await chrome.evaluate(`document.querySelector('[data-trace-title]').textContent`)).toBe(
      'GET /orders/2',
    );
    await fetch(`${server.url}/boom`);
    await chrome.waitFor(`document.querySelectorAll('[data-trace-id]').length === 3`);
    expect(
      await chrome.evaluate<Array<string>>(
        `[...document.querySelectorAll('[data-trace-id] .trace-name')].map((e) => e.textContent)`,
      ),
    ).toEqual(['GET /boom', 'GET /orders/2', 'GET /orders/1']);
    await chrome.waitFor(
      `document.querySelector('[data-trace-title]').textContent === 'GET /boom'`,
    );

    // A failed trace says where it broke: the callout names the span and its error, and opens its
    // cause; the row is marked origin. The anatomy bar splits the time by column.
    await chrome.waitFor(`document.querySelector('[data-error-origin]')`);
    expect(await chrome.evaluate(`document.querySelector('[data-error-origin]').textContent`)).toBe(
      'Failed in Orders.boomOrderNotFound',
    );
    await chrome.click('[data-error-origin]');
    await chrome.waitFor(`document.querySelector('[data-span-failure]')`);
    expect(
      await chrome.evaluate(`document.querySelector('[data-span-failure] .log-cause').textContent`),
    ).toContain('OrderNotFound');
    expect(
      await chrome.evaluate(
        `[...document.querySelectorAll('.span-row.origin [data-span-id]')].map((b) => b.querySelector('.mono').textContent)`,
      ),
    ).toEqual(['Orders.boom']);
    expect(
      await chrome.evaluate(
        `[...document.querySelectorAll('[data-anatomy-column]')].map((p) => p.dataset.anatomyColumn).sort()`,
      ),
    ).toEqual(['Handlers', 'Orders']);
    expect(
      await chrome.evaluate(
        `getComputedStyle(document.querySelector('[data-lane-group="Orders"] .lane-header')).borderTopColor === getComputedStyle(document.querySelector('[data-anatomy-column="Orders"]')).backgroundColor`,
      ),
    ).toBe(true);

    // A click replays a trace: its spans become graph nodes in their lanes, joined by edges.
    await chrome.click('[data-trace-id]:nth-child(3)');
    await chrome.hover('[data-trace-title]'); // leave the list: hovering a row previews it
    await chrome.waitFor(
      `document.querySelector('[data-trace-title]').textContent === 'GET /orders/1'`,
    );
    await chrome.waitFor(`document.querySelector('[data-replay-mode="replay.playing"]')`);
    await chrome.waitFor(`document.querySelectorAll('[data-node-id]').length === 5`);
    expect(
      await chrome.evaluate(
        `Object.fromEntries([...document.querySelectorAll('[data-lane-group]')].map((lane) => [lane.dataset.laneGroup, [...lane.querySelectorAll('[data-node-id]')].map((n) => n.dataset.nodeId)]))`,
      ),
    ).toEqual({
      // Lanes are the span names' dot paths; the server span, the HTTP handlers.
      Handlers: ['program:GET /orders/:id'],
      Orders: ['runtime:Orders'],
      Policy: ['runtime:Policy'],
      OrderRepository: ['service:test/OrderRepository'],
      kysely: ['runtime:kysely'],
    });
    await chrome.waitFor(`document.querySelectorAll('g[data-edge-from]').length === 4`);
    expect(
      await chrome.evaluate(
        `[...document.querySelectorAll('g[data-edge-from]')].map((g) => g.dataset.edgeFrom + ' -> ' + g.dataset.edgeTo + ' ' + /^M [\\d.-]+ [\\d.-]+ C /.test(g.querySelector('path').getAttribute('d'))).sort()`,
      ),
    ).toEqual([
      'program:GET /orders/:id -> runtime:Orders true',
      'runtime:Orders -> runtime:Policy true',
      // The span `OrderRepository.find` joined the service its layer built.
      'runtime:Orders -> service:test/OrderRepository true',
      'service:test/OrderRepository -> runtime:kysely true',
    ]);
    // The replay runs: a span runs, then every span and node ends successful.
    await chrome.waitFor(`document.querySelector('[data-span-replay-status="running"]')`);
    await chrome.waitFor(`document.querySelector('[data-replay-status="running"]')`);
    // Speed it up: 4×.
    await chrome.evaluate(
      `(() => { const s = document.querySelector('input[aria-label="Replay speed"]'); s.value = '4'; s.dispatchEvent(new Event('input', { bubbles: true })) })()`,
    );
    await chrome.waitFor(`document.querySelector('[data-replay-mode="replay.complete"]')`, 8000);
    expect(
      await chrome.evaluate(
        `[...new Set([...document.querySelectorAll('[data-node-id]')].map((n) => n.dataset.replayStatus))]`,
      ),
    ).toEqual(['success']);
    expect(
      await chrome.evaluate(
        `[...document.querySelectorAll('[data-timeline-marker-reached]')].every((m) => m.dataset.timelineMarkerReached === 'true')`,
      ),
    ).toBe(true);
    // Nodes shook as their spans ended; the shake over, none fades in again.
    await sleep(400);
    expect(
      await chrome.evaluate(
        `[...document.querySelectorAll('[data-node-id]')].map((n) => getComputedStyle(n).opacity)`,
      ),
    ).toEqual(['1', '1', '1', '1', '1']);

    // Auto-replay (R): the replay waits 500 ms, showing the countdown, then plays again.
    await chrome.press('r');
    await chrome.waitFor(
      `document.querySelector('button[aria-label="Disable auto-replay"][aria-pressed="true"]')`,
    );
    await chrome.waitFor(`document.querySelector('[data-loop-delay-state="waiting"]')`, 8000);
    await chrome.waitFor(`document.querySelector('[data-replay-mode="replay.playing"]')`, 2000);
    await chrome.press('r');
    await chrome.waitFor(`document.querySelector('[data-replay-mode="replay.complete"]')`, 8000);

    // A span with logs opens them; Escape closes them.
    await chrome.click('[data-span-id][aria-expanded]');
    await chrome.waitFor(`document.querySelector('[data-span-logs]')`);
    expect(
      await chrome.evaluate(`document.querySelector('[data-span-logs]').textContent`),
    ).toContain('loading order');
    await chrome.press('Escape');
    await chrome.waitFor(`!document.querySelector('[data-span-logs]')`);

    await chrome.evaluate(`document.activeElement.blur()`);
    // Keyboard: Space replays it again, Space pauses, `/` focuses the search, Ctrl+/ shows
    // the shortcuts, J previews the next trace.
    await chrome.press(' ');
    await chrome.waitFor(`document.querySelector('[data-replay-mode="replay.playing"]')`);
    await chrome.press(' ');
    await chrome.waitFor(`document.querySelector('[data-replay-mode="replay.paused"]')`);
    await chrome.press('/');
    await chrome.waitFor(`document.activeElement?.hasAttribute('data-search-input')`);
    await chrome.press('Escape');
    await chrome.evaluate(`document.activeElement.blur()`);
    await chrome.press('/', 2);
    await chrome.waitFor(`document.querySelector('#shortcuts:popover-open')`);
    await chrome.press('Escape');
    await chrome.waitFor(`!document.querySelector('#shortcuts:popover-open')`);
    await chrome.press('k');
    await chrome.waitFor(`document.activeElement?.dataset.traceId`);
    await chrome.waitFor(`document.querySelector('[data-replay-mode^="preview."]')`);
    await chrome.evaluate(`document.activeElement.blur()`);
    await chrome.waitFor(`document.querySelector('[data-replay-mode="replay.paused"]')`);

    // Searching keeps the matching nodes.
    await chrome.click('[data-search-input]');
    await chrome.send('Input.insertText', { text: 'kysely' });
    await chrome.waitFor(`document.querySelectorAll('[data-node-id]').length === 1`);
    expect(await chrome.evaluate(`document.querySelector('[data-node-id]').dataset.nodeId`)).toBe(
      'runtime:kysely',
    );
    await chrome.click('button[aria-label="Clear search"]');
    await chrome.waitFor(`document.querySelectorAll('[data-node-id]').length === 5`);

    // Hiding a node takes it off the graph, and a reload keeps it hidden.
    await chrome.click('button[aria-label="Hide Policy from the architecture"]');
    await chrome.waitFor(`document.querySelectorAll('[data-node-id]').length === 4`);
    expect(await chrome.evaluate(`localStorage.getItem('slayers-effect-debug:hidden')`)).toBe(
      '["runtime:Policy"]',
    );
    await chrome.goto(dashboard);
    await chrome.click('[data-trace-id]:nth-child(3)');
    await chrome.hover('[data-trace-title]');
    await chrome.waitFor(`document.querySelectorAll('[data-node-id]').length === 4`);
    expect(
      await chrome.evaluate(`!!document.querySelector('[data-node-id="runtime:Policy"]')`),
    ).toBe(false);
    // …until its span's eye brings it back.
    await chrome.click('button[aria-label="Show Policy.order:read in the architecture"]');
    await chrome.waitFor(`document.querySelector('[data-node-id="runtime:Policy"]')`);
    expect(await chrome.evaluate(`localStorage.getItem('slayers-effect-debug:hidden')`)).toBe(null);

    // On a slow CPU, with a replay re-rendering, pointer events reach the handle before the view
    // re-renders after the grab: the drag must survive that.
    await chrome.send('Emulation.setCPUThrottlingRate', { rate: 8 });
    // A lane dragged by its handle with the mouse lands where it is dropped, and stays there.
    // Restoring the node above re-lays the graph out with an animation: measure once it settles,
    // or a slow machine drops the lane where its target used to be.
    const settledCenters = async () => {
      let previous = '';
      for (let attempt = 0; attempt < 50; attempt++) {
        const centers = await Promise.all([
          chrome.center('[data-lane-handle="Handlers"]'),
          chrome.center('[data-lane-group="Policy"] .lane-header'),
        ]);
        const key = JSON.stringify(centers);
        if (key === previous) return centers;
        previous = key;
        await sleep(150);
      }
      throw new Error('The lanes never stopped moving');
    };
    // A new trace can re-lay the graph out between measuring the handle and pressing it: press
    // until the handle is held, as a person would grab it again.
    const grab = async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        const centers = await settledCenters();
        const [handle] = centers;
        await chrome.mouse('mouseMoved', handle.x, handle.y, 0);
        await chrome.mouse('mousePressed', handle.x, handle.y);
        const held = await chrome
          .waitFor(
            `document.querySelector('[data-lane-handle="Handlers"]')?.getAttribute('aria-pressed') === 'true'`,
            1500,
          )
          .catch(() => false);
        if (held) return centers;
        await chrome.mouse('mouseReleased', handle.x, handle.y, 0);
        await sleep(200);
      }
      throw new Error(`The lane handle was never grabbed\npage: ${await chrome.pageState()}`);
    };
    const [handle, target] = await grab();
    // One small move, then the release far away: the moves in between are lost, as a busy page
    // (a CI runner) coalesces them. The lane lands where it is let go.
    await chrome.mouse('mouseMoved', handle.x + 4, handle.y);
    await sleep(30);
    await chrome.mouse('mouseReleased', target.x, handle.y, 0);
    await chrome.waitFor(
      `[...document.querySelectorAll('[data-lane-group]')].map((l) => l.dataset.laneGroup).indexOf('Handlers') > 0`,
    );
    const stored = await chrome.evaluate<string>(
      `localStorage.getItem('slayers-effect-debug:lane-order')`,
    );
    expect(JSON.parse(stored).indexOf('Handlers')).toBeGreaterThan(0);
    await chrome.send('Emulation.setCPUThrottlingRate', { rate: 1 });

    // Reduced motion: a replay jumps to its end, and nothing shakes.
    await chrome.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await chrome.click('[data-trace-id]:nth-child(2)');
    await chrome.hover('[data-trace-title]');
    await chrome.waitFor(
      `document.querySelector('[data-trace-title]').textContent === 'GET /orders/2'`,
    );
    await chrome.waitFor(`document.querySelector('[data-replay-mode="replay.complete"]')`, 1000);
    expect(await chrome.evaluate(`document.querySelectorAll('[data-shaking]').length`)).toBe(0);

    // The eye reveals every node discovered so far: `GET /boom` ran in another trace, so its
    // handler shows faint under this trace, joined to Orders by the call seen then.
    const lanes = `Object.fromEntries([...document.querySelectorAll('[data-lane-group]')].map((lane) => [lane.dataset.laneGroup, [...lane.querySelectorAll('[data-node-id]')].map((n) => n.dataset.nodeId)]))`;
    await chrome.click('button[aria-label="Reveal every node discovered so far"]');
    await chrome.waitFor(`document.querySelectorAll('[data-node-id]').length === 6`);
    expect(
      await chrome.evaluate(
        `[...document.querySelectorAll('[data-dormant]')].map((n) => n.dataset.nodeId)`,
      ),
    ).toEqual(['program:GET /boom']);
    expect(await chrome.evaluate(lanes)).toMatchObject({
      Handlers: ['program:GET /orders/:id', 'program:GET /boom'],
    });
    expect(
      await chrome.evaluate(
        `[...document.querySelectorAll('[data-node-id="runtime:Orders"] [data-span-name]')].map((b) => b.textContent)`,
      ),
    ).toEqual(['boom()', 'get()']);
    await chrome.waitFor(
      `document.querySelector('g.edge.dormant[data-edge-from="program:GET /boom"][data-edge-to="runtime:Orders"]')`,
    );
    expect(await chrome.evaluate(`localStorage.getItem('slayers-effect-debug:reveal-all')`)).toBe(
      'true',
    );

    // Columns: a custom column gathers the spans matching its pattern, from anywhere.
    await chrome.click('button[aria-label="Group nodes into columns"]');
    await chrome.waitFor(`document.querySelector('#grouping-menu:popover-open')`);
    await chrome.click('[data-add-group-rule]');
    await chrome.click('[data-group-rule-lane="0"]');
    await chrome.send('Input.insertText', { text: 'Data' });
    await chrome.click('[data-group-rule-pattern="0"]');
    await chrome.send('Input.insertText', { text: '*Repository.*' });
    await chrome.click('[data-add-group-rule]');
    await chrome.click('[data-group-rule-lane="1"]');
    await chrome.send('Input.insertText', { text: 'Data' });
    await chrome.click('[data-group-rule-pattern="1"]');
    await chrome.send('Input.insertText', { text: 'KYSELY.*' });
    await chrome.waitFor(
      `document.querySelectorAll('[data-lane-group="Data"] [data-node-id]').length === 2`,
    );
    // Typing keeps the focus and every typed character in its field.
    expect(
      await chrome.evaluate(
        `[document.activeElement?.dataset.groupRulePattern, document.querySelector('[data-group-rule-pattern="0"]').value]`,
      ),
    ).toEqual(['1', '*Repository.*']);
    expect(
      JSON.parse(
        await chrome.evaluate<string>(`localStorage.getItem('slayers-effect-debug:grouping')`),
      ),
    ).toEqual({
      depth: 1,
      rules: [
        { lane: 'Data', pattern: '*Repository.*' },
        { lane: 'Data', pattern: 'KYSELY.*' },
      ],
    });
    await chrome.press('Escape');

    // A reload keeps the columns and the reveal; the eye then shows only the trace again.
    await chrome.goto(dashboard);
    await chrome.click('[data-trace-id]:nth-child(3)');
    await chrome.hover('[data-trace-title]');
    await chrome.waitFor(
      `document.querySelector('[data-trace-title]').textContent === 'GET /orders/1'`,
    );
    await chrome.waitFor(`document.querySelectorAll('[data-node-id]').length === 6`);
    expect(await chrome.evaluate(lanes)).toMatchObject({
      Data: ['service:test/OrderRepository', 'runtime:kysely'],
    });
    await chrome.click('button[aria-label="Show only the nodes of this trace"]');
    await chrome.waitFor(`document.querySelectorAll('[data-node-id]').length === 5`);
    expect(
      await chrome.evaluate(`document.querySelectorAll('[data-dormant], g.edge.dormant').length`),
    ).toBe(0);

    // Find a span (F): the others fade, their path stays; Enter selects the match.
    await chrome.send('Emulation.setEmulatedMedia', { features: [] });
    await chrome.evaluate(`document.activeElement?.blur()`);
    await chrome.press('f');
    await chrome.waitFor(`document.activeElement?.hasAttribute('data-span-search')`);
    await chrome.send('Input.insertText', { text: 'kysely' });
    await chrome.waitFor(`document.querySelectorAll('[data-span-match]').length === 1`);
    const rowNames = (selector: string) =>
      chrome.evaluate<Array<string>>(
        `[...document.querySelectorAll('${selector}')].map((row) => row.querySelector('[data-span-id] .truncate').textContent)`,
      );
    expect(await rowNames('.span-row.faded')).toEqual(['Policy.order:read']);
    expect(
      await chrome.evaluate(`document.querySelector('[data-span-search-count]').textContent`),
    ).toBe('1 match');
    await chrome.press('Enter');
    await chrome.waitFor(
      `document.querySelector('[data-selected-span] .strong')?.textContent === 'kysely.execute'`,
    );
    expect(
      await chrome.evaluate(`document.querySelector('[data-span-search-count]').textContent`),
    ).toBe('1 / 1');
    await chrome.press('Escape');
    await chrome.waitFor(`!document.querySelector('.span-row.faded')`);

    // Fold with the keyboard (←, →) or the chevron: a folded row says how many it hides.
    const rows = `document.querySelectorAll('[data-span-row]').length`;
    expect(await chrome.evaluate(rows)).toBe(5);
    await chrome.evaluate(
      `[...document.querySelectorAll('[data-span-id]')].find((b) => b.textContent.startsWith('Orders.get')).focus()`,
    );
    await chrome.press('ArrowLeft');
    await chrome.waitFor(`${rows} === 2`);
    expect(await chrome.evaluate(`document.querySelector('[data-fold-count]').textContent`)).toBe(
      '(+3)',
    );
    await chrome.press('ArrowRight');
    await chrome.waitFor(`${rows} === 5`);
    await chrome.click(
      '[data-fold-for]:not([aria-label^="Fold GET"]):not([aria-label^="Fold Orders.get"])',
    );
    await chrome.waitFor(`${rows} === 4`);
    expect(await rowNames('[data-span-row]')).not.toContain('kysely.execute');
    await chrome.click('[data-fold-for][aria-expanded="false"]');
    await chrome.waitFor(`${rows} === 5`);

    // The traces filter: each clause a chip, a typo a warning chip, × removes either.
    const traceNames = `[...document.querySelectorAll('[data-trace-id] .trace-name')].map((e) => e.textContent)`;
    await chrome.click('[data-trace-filter]');
    await chrome.send('Input.insertText', { text: 'status:error duration>=fast' });
    await chrome.waitFor(`document.querySelector('[data-filter-chip="warning"]')`);
    expect(await chrome.evaluate(traceNames)).toEqual(['GET /boom']);
    expect(
      await chrome.evaluate(
        `[...document.querySelectorAll('[data-filter-chip]')].map((c) => c.dataset.filterChip + ' ' + c.textContent)`,
      ),
    ).toEqual(['clause status is error', 'warning duration>=fast']);
    expect(await chrome.evaluate(`document.querySelector('[data-filter-count]').textContent`)).toBe(
      '1 of 3',
    );
    await chrome.click('[data-filter-chip="warning"] button');
    await chrome.waitFor(`!document.querySelector('[data-filter-chip="warning"]')`);
    expect(await chrome.evaluate(`document.querySelector('[data-trace-filter]').value`)).toBe(
      'status:error',
    );

    // Copy as prompt: the failure, its path, its cause and the MCP server, on the clipboard.
    await chrome.send('Browser.grantPermissions', {
      origin: new URL(dashboard).origin,
      permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
    });
    await chrome.click('[data-trace-id]');
    await chrome.hover('[data-trace-title]');
    await chrome.waitFor(
      `document.querySelector('[data-trace-title]').textContent === 'GET /boom'`,
    );
    await chrome.click('.trace-toolbar [data-copy-prompt]');
    await chrome.waitFor(
      `document.querySelector('.trace-toolbar [data-copy-prompt]').textContent === 'Copied'`,
    );
    const prompt = await chrome.evaluate<string>(`navigator.clipboard.readText()`);
    expect(prompt).toContain('Failed in: Orders.boom (OrderNotFound)');
    expect(prompt).toContain('Path: GET → Orders.boom');
    expect(prompt).toContain(`${new URL(dashboard).origin}/mcp`);
    await chrome.waitFor(
      `document.querySelector('.trace-toolbar [data-copy-prompt]').textContent === 'Copy prompt'`,
      3000,
    );
    await chrome.click('[data-filter-chip="clause"] button');
    await chrome.waitFor(`document.querySelectorAll('[data-trace-id]').length === 3`);

    // Revealed, the calls seen flow along the edges; under reduced motion they don't.
    await chrome.click('[data-trace-id]:nth-child(3)');
    await chrome.hover('[data-trace-title]');
    await chrome.click('button[aria-label="Reveal every node discovered so far"]');
    await chrome.waitFor(`document.querySelector('path.edge-flow[data-edge-traffic]')`);
    expect(
      await chrome.evaluate(
        `getComputedStyle(document.querySelector('path.edge-flow')).animationName`,
      ),
    ).toBe('edge-flow');
    await chrome.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await chrome.waitFor(`!document.querySelector('path.edge-flow')`);

    expect(chrome.errors).toEqual([]);
    expect(mountedInMs).toBeLessThan(5000);
  }, 60_000);
});

// --- The published package ----------------------------------------------------------------------

const consumerServer = `
import { createServer } from 'node:http';
import { NodeHttpServer, NodeRuntime } from '@effect/platform-node';
import { Dashboard, ServiceMap } from '@slayers/effect-debug';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServer, HttpServerResponse } from 'effect/http';

const Routes = HttpRouter.add(
  'GET',
  '/hello',
  Effect.succeed(HttpServerResponse.text('hi')).pipe(Effect.withSpan('Hello.say')),
);
const Main = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    console.log('PORT=' + server.address.port + ' DEBUG=' + (yield* Dashboard.Server).url);
  }),
);
HttpRouter.serve(Routes).pipe(
  Layer.merge(Main),
  Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: '127.0.0.1' })),
  Layer.launch,
  Effect.provide(Dashboard.layer),
  ServiceMap.observe,
  NodeRuntime.runMain,
);
`;

describe('the packed package', () => {
  let consumer: string;
  let child: ChildProcess | undefined;
  /** The dashboard's own server, and the app's. */
  let url: string;
  let appUrl: string;

  beforeAll(async () => {
    // What `npm publish` would ship: built, packed, unpacked next to its peer dependency.
    execFileSync('pnpm', ['run', 'build'], { cwd: packageDirectory, stdio: 'ignore' });
    consumer = mkdtempSync(join(tmpdir(), 'effect-debug-consumer-'));
    execFileSync('pnpm', ['pack', '--pack-destination', consumer], {
      cwd: packageDirectory,
      stdio: 'ignore',
    });
    const modules = join(consumer, 'node_modules');
    mkdirSync(join(modules, '@slayers', 'effect-debug'), { recursive: true });
    mkdirSync(join(modules, '@effect'), { recursive: true });
    execFileSync('sh', [
      '-c',
      `tar -xzf ${consumer}/*.tgz -C ${modules}/@slayers/effect-debug --strip-components 1`,
    ]);
    const installed = (name: string) => join(packageDirectory, 'node_modules', name);
    symlinkSync(installed('effect'), join(modules, 'effect'));
    symlinkSync(installed('@effect/platform-node'), join(modules, '@effect', 'platform-node'));
    writeFileSync(join(consumer, 'package.json'), '{ "type": "module" }');
    writeFileSync(join(consumer, 'server.js'), consumerServer);
    child = spawn('node', ['server.js'], {
      cwd: consumer,
      env: { ...process.env, NODE_ENV: 'production', EFFECT_DEBUG_PORT: '0' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    url = await new Promise<string>((resolve, reject) => {
      let output = '';
      child?.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        const found = /PORT=(\d+) DEBUG=(\S+)/.exec(output);
        if (found?.[1] !== undefined && found[2] !== undefined) {
          appUrl = `http://127.0.0.1:${found[1]}`;
          resolve(found[2]);
        }
      });
      child?.on('exit', (code) => reject(new Error(`The consumer server exited with ${code}`)));
    });
    // The port is known before the router serves: wait for it.
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await fetch(`${url}/`)).status === 200) break;
      await sleep(50);
    }
  }, 120_000);

  afterAll(() => {
    child?.kill();
    if (consumer !== undefined) rmSync(consumer, { recursive: true, force: true });
  });

  it('serves the dashboard from dist: JavaScript only, every module it preloads, its styles', async () => {
    const page = await (await fetch(`${url}/`)).text();
    const preloads = [...page.matchAll(/rel="modulepreload" href="([^"]+)"/g)].map(
      (match) => match[1],
    );
    const app = preloads.filter((href) => href?.includes('/app/'));
    expect(app.length).toBeGreaterThan(5);
    expect(app.every((href) => href?.endsWith('.js'))).toBe(true);
    for (const href of [...preloads, '/app/styles.css']) {
      const response = await fetch(url + href);
      expect(response.status, href).toBe(200);
    }
    const main = await (await fetch(`${url}/app/main.js`)).text();
    expect(main).toContain(`from './Dashboard.js'`);
  });

  it.skipIf(!chromeInstalled)(
    'mounts the dashboard from dist in Chrome',
    async () => {
      await fetch(`${appUrl}/hello`);
      const chrome = await launchChrome();
      try {
        await chrome.goto(`${url}/`);
        await chrome.waitFor(`document.querySelector('[data-trace-id]')`);
        await chrome.waitFor(`document.querySelector('[data-node-id="runtime:Hello"]')`);
        expect(chrome.errors).toEqual([]);
      } finally {
        await chrome.close();
      }
    },
    30_000,
  );
});
