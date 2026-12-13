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
import { ConfigProvider, Data, Effect, Layer, ManagedRuntime } from 'effect';
import { HttpRouter, HttpServer, HttpServerResponse } from 'effect/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LiveTelemetryHttpLayer, LiveTelemetryLayer } from '../LiveTelemetry.ts';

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
      `JSON.stringify({ traces: [...document.querySelectorAll('[data-trace-id] .mono')].map((e) => e.textContent), mode: document.querySelector('[data-replay-mode]')?.dataset.replayMode, title: document.querySelector('[data-trace-title]')?.textContent, spans: [...document.querySelectorAll('[data-span-id]')].map((e) => e.textContent?.slice(0, 40)), lanes: [...document.querySelectorAll('[data-lane-group]')].map((l) => l.dataset.laneGroup + (l.classList.contains('dragging') ? '*' : '') + ':' + l.style.transform), stored: localStorage.getItem('slayers-effect-debug:lane-order') })`,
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
const findOrder = Effect.sleep('3 millis').pipe(
  Effect.andThen(Effect.void.pipe(Effect.withSpan('kysely.execute', { kind: 'client' }))),
  Effect.withSpan('OrderRepository.find'),
);
const getOrder = Effect.gen(function* () {
  yield* Effect.logInfo('loading order');
  yield* Effect.all([checkPolicy, findOrder], { concurrency: 'unbounded' });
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
  LiveTelemetryHttpLayer,
);

// The dashboard does not look at NODE_ENV: it is served the same in production.
const Production = ConfigProvider.layer(ConfigProvider.fromUnknown({ NODE_ENV: 'production' }));

const startServer = async () => {
  const runtime = ManagedRuntime.make(
    HttpRouter.serve(Routes, { disableLogger: true }).pipe(
      Layer.provide(LiveTelemetryLayer),
      Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: '127.0.0.1' })),
      Layer.provide(Production),
    ),
  );
  const address = await runtime.runPromise(
    Effect.gen(function* () {
      return (yield* HttpServer.HttpServer).address;
    }),
  );
  if (!('port' in address)) throw new Error('Expected an internet address');
  return { url: `http://127.0.0.1:${address.port}`, dispose: () => runtime.dispose() };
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
    const dashboard = `${server.url}/_debug/telemetry`;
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
        `[...document.querySelectorAll('[data-trace-id] .mono')].map((e) => e.textContent)`,
      ),
    ).toEqual(['GET /boom', 'GET /orders/2', 'GET /orders/1']);
    await chrome.waitFor(
      `document.querySelector('[data-trace-title]').textContent === 'GET /boom'`,
    );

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
      http: ['program:GET /orders/:id'],
      service: ['runtime:Orders'],
      authorization: ['runtime:Policy'],
      repository: ['runtime:OrderRepository'],
      infrastructure: ['runtime:kysely'],
    });
    await chrome.waitFor(`document.querySelectorAll('g[data-edge-from]').length === 4`);
    expect(
      await chrome.evaluate(
        `[...document.querySelectorAll('g[data-edge-from]')].map((g) => g.dataset.edgeFrom + ' -> ' + g.dataset.edgeTo + ' ' + /^M [\\d.-]+ [\\d.-]+ C /.test(g.querySelector('path').getAttribute('d'))).sort()`,
      ),
    ).toEqual([
      'program:GET /orders/:id -> runtime:Orders true',
      'runtime:OrderRepository -> runtime:kysely true',
      'runtime:Orders -> runtime:OrderRepository true',
      'runtime:Orders -> runtime:Policy true',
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
          chrome.center('[data-lane-handle="http"]'),
          chrome.center('[data-lane-group="authorization"] .lane-header'),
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
            `document.querySelector('[data-lane-handle="http"]')?.getAttribute('aria-pressed') === 'true'`,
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
      `[...document.querySelectorAll('[data-lane-group]')].map((l) => l.dataset.laneGroup).indexOf('http') > 0`,
    );
    const stored = await chrome.evaluate<string>(
      `localStorage.getItem('slayers-effect-debug:lane-order')`,
    );
    expect(JSON.parse(stored).indexOf('http')).toBeGreaterThan(0);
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

    expect(chrome.errors).toEqual([]);
    expect(mountedInMs).toBeLessThan(5000);
  }, 60_000);
});

// --- The published package ----------------------------------------------------------------------

const consumerServer = `
import { createServer } from 'node:http';
import { NodeHttpServer, NodeRuntime } from '@effect/platform-node';
import { LiveTelemetry } from '@slayers/effect-debug';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServer, HttpServerResponse } from 'effect/http';

const Routes = Layer.mergeAll(
  HttpRouter.add('GET', '/hello', Effect.succeed(HttpServerResponse.text('hi')).pipe(Effect.withSpan('Hello.say'))),
  LiveTelemetry.LiveTelemetryHttpLayer,
);
const Main = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    console.log('PORT=' + server.address.port);
  }),
);
HttpRouter.serve(Routes).pipe(
  Layer.merge(Main),
  Layer.provide(LiveTelemetry.LiveTelemetryLayer),
  Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: '127.0.0.1' })),
  Layer.launch,
  NodeRuntime.runMain,
);
`;

describe('the packed package', () => {
  let consumer: string;
  let child: ChildProcess | undefined;
  let url: string;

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
      env: { ...process.env, NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    url = await new Promise<string>((resolve, reject) => {
      let output = '';
      child?.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        const port = /PORT=(\d+)/.exec(output)?.[1];
        if (port !== undefined) resolve(`http://127.0.0.1:${port}`);
      });
      child?.on('exit', (code) => reject(new Error(`The consumer server exited with ${code}`)));
    });
    // The port is known before the router serves: wait for it.
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await fetch(`${url}/_debug/telemetry`)).status === 200) break;
      await sleep(50);
    }
  }, 120_000);

  afterAll(() => {
    child?.kill();
    if (consumer !== undefined) rmSync(consumer, { recursive: true, force: true });
  });

  it('serves the dashboard from dist: JavaScript only, every module it preloads, its styles', async () => {
    const page = await (await fetch(`${url}/_debug/telemetry`)).text();
    const preloads = [...page.matchAll(/rel="modulepreload" href="([^"]+)"/g)].map(
      (match) => match[1],
    );
    const app = preloads.filter((href) => href?.includes('/app/'));
    expect(app.length).toBeGreaterThan(5);
    expect(app.every((href) => href?.endsWith('.js'))).toBe(true);
    for (const href of [...preloads, '/_debug/telemetry/app/styles.css']) {
      const response = await fetch(url + href);
      expect(response.status, href).toBe(200);
    }
    const main = await (await fetch(`${url}/_debug/telemetry/app/main.js`)).text();
    expect(main).toContain(`from './Dashboard.js'`);
  });

  it.skipIf(!chromeInstalled)(
    'mounts the dashboard from dist in Chrome',
    async () => {
      await fetch(`${url}/hello`);
      const chrome = await launchChrome();
      try {
        await chrome.goto(`${url}/_debug/telemetry`);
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
