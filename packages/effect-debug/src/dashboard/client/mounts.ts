/**
 * The DOM work `view` can't do: measuring the graph for its edges, animating its layout, panning
 * and fitting it, following the running span, and dragging the panel splitters. Each is a mount,
 * so it lives exactly as long as its element.
 */
import * as Effect from 'effect/Effect';
import * as Queue from 'effect/Queue';
import * as Schema from 'effect/Schema';
import * as Stream from 'effect/Stream';
import * as Mount from 'effect/ui/Mount';
import { type Box, centerScrollTop, fitScale } from './telemetry.ts';
import type { Measured } from './model.ts';

/** A critically-ish damped spring (stiffness 260, damping 24) sampled over 500 ms. */
export const springEasing = (() => {
  const points: Array<string> = [];
  let x = 0;
  let velocity = 0;
  const step = 1 / 600;
  for (let i = 0; i <= 300; i++) {
    if (i % 10 === 0) points.push(x.toFixed(4));
    velocity += (-260 * (x - 1) - 24 * velocity) * step;
    x += velocity * step;
  }
  points[points.length - 1] = '1';
  return `linear(${points.join(', ')})`;
})();

/** Runs `setup` with a queue to offer to, and its cleanup when the mount goes. */
const domStream = <A>(setup: (offer: (value: A) => void) => () => void) =>
  Stream.callback<A>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => setup((value) => Queue.offerUnsafe(queue, value))),
      (cleanup) => Effect.sync(cleanup),
    ),
  );

/** Runs `onArgs` after each commit that changed the mount's args (and once at the start). */
const withArgs = <Args, A>(
  changes: Stream.Stream<Args>,
  setup: (offer: (value: A) => void) => {
    readonly onArgs: (args: Args) => void;
    readonly cleanup: () => void;
  },
) =>
  Stream.callback<A>((queue) =>
    Effect.gen(function* () {
      const handle = yield* Effect.acquireRelease(
        Effect.sync(() => setup((value) => Queue.offerUnsafe(queue, value))),
        (acquired) => Effect.sync(acquired.cleanup),
      );
      yield* Stream.runForEach(changes, (args) => Effect.sync(() => handle.onArgs(args))).pipe(
        Effect.forkScoped,
      );
    }),
  );

const round = (value: number) => Math.round(value * 2) / 2;

const graphElements = (surface: HTMLElement) => [
  ...surface.querySelectorAll<HTMLElement>('[data-lane-group], [data-node-id]'),
];

const idOf = (element: HTMLElement) =>
  element.dataset.nodeId === undefined
    ? `lane:${element.dataset.laneGroup}`
    : `node:${element.dataset.nodeId}`;

/** Every node and lane box, in unscaled surface pixels, and the scale the surface is drawn at. */
const measureGraph = (surface: HTMLElement) => {
  const base = surface.getBoundingClientRect();
  const scaleX = base.width / Math.max(1, surface.offsetWidth) || 1;
  const scaleY = base.height / Math.max(1, surface.offsetHeight) || 1;
  const measured = new Map<string, Box>();
  for (const element of graphElements(surface)) {
    const rect = element.getBoundingClientRect();
    measured.set(idOf(element), {
      left: (rect.left - base.left) / scaleX,
      top: (rect.top - base.top) / scaleY,
      width: rect.width / scaleX,
      height: rect.height / scaleY,
    });
  }
  return { scale: scaleX, measured };
};

/**
 * Measures every node and lane of the graph surface in unscaled surface pixels, frame after
 * frame until 12 frames in a row agree (layout, zoom and drag animations included), and animates
 * a new layout from where things were to where they are (FLIP).
 */
export const GraphSurface = Mount.makeStream(
  'GraphSurface',
  {
    args: {
      layoutKey: Schema.String,
      scale: Schema.Finite,
      dragKey: Schema.String,
      reduceMotion: Schema.Boolean,
    },
  },
  (surface: HTMLElement, _args, changes) =>
    withArgs<{ readonly layoutKey: string; readonly reduceMotion: boolean }, Measured>(
      changes,
      (offer) => {
        let frame = 0;
        let stableFrames = 0;
        let signature = '';
        let layoutKey: string | undefined;
        let boxes = new Map<string, Box>();
        const flips = new WeakMap<Element, Animation>();

        const draw = () => {
          const { scale, measured } = measureGraph(surface);
          boxes = measured;
          const next = [scale.toFixed(3)]
            .concat(
              [...measured].map(
                ([id, box]) =>
                  `${id}:${round(box.left)},${round(box.top)},${round(box.width)},${round(box.height)}`,
              ),
            )
            .join('|');
          if (next === signature) stableFrames += 1;
          else {
            signature = next;
            stableFrames = 0;
            const nodes: Record<string, Box> = {};
            const lanes: Record<string, Box> = {};
            for (const [id, box] of measured) {
              if (id.startsWith('node:')) nodes[id.slice(5)] = box;
              else lanes[id.slice(5)] = box;
            }
            offer({ scale, nodes, lanes });
          }
          if (stableFrames < 12) frame = requestAnimationFrame(draw);
        };
        const requestDraw = () => {
          cancelAnimationFrame(frame);
          stableFrames = 0;
          frame = requestAnimationFrame(draw);
        };

        const flip = () => {
          const before = boxes;
          for (const element of graphElements(surface)) flips.get(element)?.cancel();
          const { measured } = measureGraph(surface);
          const deltaOf = (id: string) => {
            const first = before.get(id);
            const last = measured.get(id);
            return first && last
              ? { x: first.left - last.left, y: first.top - last.top }
              : undefined;
          };
          for (const element of graphElements(surface)) {
            let delta = deltaOf(idOf(element));
            if (delta === undefined) continue;
            const lane =
              element.dataset.nodeId === undefined
                ? null
                : element.closest<HTMLElement>('[data-lane-group]');
            const laneDelta = lane ? deltaOf(idOf(lane)) : undefined;
            if (laneDelta) delta = { x: delta.x - laneDelta.x, y: delta.y - laneDelta.y };
            if (Math.abs(delta.x) < 0.5 && Math.abs(delta.y) < 0.5) continue;
            flips.set(
              element,
              element.animate(
                [{ transform: `translate(${delta.x}px, ${delta.y}px)` }, { transform: 'none' }],
                { duration: 500, easing: springEasing },
              ),
            );
          }
        };

        const observer = new ResizeObserver(requestDraw);
        const observe = () => {
          observer.disconnect();
          observer.observe(surface);
          for (const element of graphElements(surface)) observer.observe(element);
        };
        return {
          onArgs: (args) => {
            if (layoutKey !== undefined && args.layoutKey !== layoutKey && !args.reduceMotion)
              flip();
            layoutKey = args.layoutKey;
            observe();
            requestDraw();
          },
          cleanup: () => {
            cancelAnimationFrame(frame);
            observer.disconnect();
          },
        };
      },
    ),
);

export type ViewportEvent =
  | { readonly _tag: 'Panned' }
  | { readonly _tag: 'Fitted'; readonly scale: number };

/**
 * The graph's scroll container: drag to pan, fit the surface on request (350 ms after asked, once
 * it rendered), and scroll a restored node into view.
 */
export const GraphViewport = Mount.makeStream(
  'GraphViewport',
  { args: { fitToken: Schema.String, revealToken: Schema.String } },
  (viewport: HTMLElement, _args, changes) =>
    withArgs<{ readonly fitToken: string; readonly revealToken: string }, ViewportEvent>(
      changes,
      (offer) => {
        let pan: { pointerId: number; x: number; y: number; left: number; top: number } | undefined;
        let fitTimer: ReturnType<typeof setTimeout> | undefined;
        let fitFrame = 0;
        let revealTimer: ReturnType<typeof setTimeout> | undefined;
        let fitToken = '';
        let revealToken = '';

        const down = (event: PointerEvent) => {
          if (event.button !== 0) return;
          const target = event.target as Element | null;
          if (target?.closest('button, input, a, [role="menuitem"], [data-no-pan]')) return;
          pan = {
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            left: viewport.scrollLeft,
            top: viewport.scrollTop,
          };
          viewport.setPointerCapture(event.pointerId);
          viewport.dataset.panning = '';
          offer({ _tag: 'Panned' });
        };
        const move = (event: PointerEvent) => {
          if (pan?.pointerId !== event.pointerId) return;
          viewport.scrollLeft = pan.left - (event.clientX - pan.x);
          viewport.scrollTop = pan.top - (event.clientY - pan.y);
        };
        const up = (event: PointerEvent) => {
          if (pan?.pointerId !== event.pointerId) return;
          pan = undefined;
          delete viewport.dataset.panning;
          if (viewport.hasPointerCapture(event.pointerId)) {
            viewport.releasePointerCapture(event.pointerId);
          }
        };
        viewport.addEventListener('pointerdown', down);
        viewport.addEventListener('pointermove', move);
        viewport.addEventListener('pointerup', up);
        viewport.addEventListener('pointercancel', up);

        const fit = () => {
          const surface = viewport.querySelector<HTMLElement>('[data-graph-surface]');
          if (!surface || surface.offsetWidth === 0 || surface.offsetHeight === 0) return;
          viewport.scrollLeft = 0;
          viewport.scrollTop = 0;
          offer({
            _tag: 'Fitted',
            scale: fitScale(
              viewport.clientWidth,
              viewport.clientHeight,
              surface.offsetWidth,
              surface.offsetHeight,
            ),
          });
        };
        const reveal = (nodeId: string) => {
          const node = viewport.querySelector(`[data-node-id="${CSS.escape(nodeId)}"]`);
          if (!node) return;
          const nodeRect = node.getBoundingClientRect();
          const viewportRect = viewport.getBoundingClientRect();
          viewport.scrollBy({
            behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
            left: nodeRect.left - viewportRect.left - viewportRect.width / 2 + nodeRect.width / 2,
            top: nodeRect.top - viewportRect.top - viewportRect.height / 2 + nodeRect.height / 2,
          });
        };

        return {
          onArgs: (args) => {
            if (args.fitToken !== fitToken) {
              fitToken = args.fitToken;
              clearTimeout(fitTimer);
              cancelAnimationFrame(fitFrame);
              if (fitToken !== '') {
                fitTimer = setTimeout(() => {
                  fitFrame = requestAnimationFrame(() => {
                    fitFrame = requestAnimationFrame(fit);
                  });
                }, 350);
              }
            }
            if (args.revealToken !== revealToken) {
              revealToken = args.revealToken;
              clearTimeout(revealTimer);
              const nodeId = revealToken.slice(0, revealToken.lastIndexOf('#'));
              if (nodeId !== '') revealTimer = setTimeout(() => reveal(nodeId), 80);
            }
          },
          cleanup: () => {
            clearTimeout(fitTimer);
            clearTimeout(revealTimer);
            cancelAnimationFrame(fitFrame);
            viewport.removeEventListener('pointerdown', down);
            viewport.removeEventListener('pointermove', move);
            viewport.removeEventListener('pointerup', up);
            viewport.removeEventListener('pointercancel', up);
          },
        };
      },
    ),
);

/** Keeps the running span centered in the span list while the replay moves on. */
export const FollowSpan = Mount.makeStream(
  'FollowSpan',
  { args: { spanId: Schema.String, reduceMotion: Schema.Boolean } },
  (scroller: HTMLElement, _args, changes) =>
    withArgs<{ readonly spanId: string; readonly reduceMotion: boolean }, never>(changes, () => {
      let frame = 0;
      let followed = '';
      return {
        onArgs: ({ spanId, reduceMotion }) => {
          if (spanId === followed) return;
          followed = spanId;
          cancelAnimationFrame(frame);
          if (spanId === '') return;
          frame = requestAnimationFrame(() => {
            const row = scroller.querySelector(`[data-span-id="${CSS.escape(spanId)}"]`);
            if (!row) return;
            scroller.scrollTo({
              behavior: reduceMotion ? 'auto' : 'smooth',
              top: centerScrollTop(
                scroller.scrollTop,
                row.getBoundingClientRect(),
                scroller.getBoundingClientRect(),
              ),
            });
          });
        },
        cleanup: () => cancelAnimationFrame(frame),
      };
    }),
);

/** A splitter between two panels: dragging it gives the first panel's share of the parent, in %. */
export const Splitter = Mount.makeStream(
  'Splitter',
  { args: { axis: Schema.Literals(['x', 'y']) } },
  (splitter: HTMLElement, { axis }) =>
    domStream<number>((offer) => {
      let pointerId: number | undefined;
      const down = (event: PointerEvent) => {
        if (event.button !== 0) return;
        pointerId = event.pointerId;
        splitter.setPointerCapture(event.pointerId);
        splitter.dataset.dragging = '';
        event.preventDefault();
      };
      const move = (event: PointerEvent) => {
        if (event.pointerId !== pointerId) return;
        const parent = splitter.parentElement?.getBoundingClientRect();
        if (!parent) return;
        offer(
          axis === 'x'
            ? ((event.clientX - parent.left) / parent.width) * 100
            : ((event.clientY - parent.top) / parent.height) * 100,
        );
      };
      const up = (event: PointerEvent) => {
        if (event.pointerId !== pointerId) return;
        pointerId = undefined;
        delete splitter.dataset.dragging;
      };
      splitter.addEventListener('pointerdown', down);
      splitter.addEventListener('pointermove', move);
      splitter.addEventListener('pointerup', up);
      splitter.addEventListener('pointercancel', up);
      return () => {
        splitter.removeEventListener('pointerdown', down);
        splitter.removeEventListener('pointermove', move);
        splitter.removeEventListener('pointerup', up);
        splitter.removeEventListener('pointercancel', up);
      };
    }),
);
