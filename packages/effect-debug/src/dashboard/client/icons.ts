/** The Lucide icons the dashboard uses (ISC license), inlined as SVG view fragments. */
import type * as Html from 'effect/ui/html/Html';

type Shape =
  | readonly ['path', string]
  | readonly ['circle', number, number, number]
  | readonly ['rect', number, number, number, number, number];

const icons = {
  activity: [
    [
      'path',
      'M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2',
    ],
  ],
  check: [['path', 'M20 6 9 17l-5-5']],
  chevronDown: [['path', 'm6 9 6 6 6-6']],
  circleCheck: [
    ['circle', 12, 12, 10],
    ['path', 'm9 12 2 2 4-4'],
  ],
  circleX: [
    ['circle', 12, 12, 10],
    ['path', 'm15 9-6 6'],
    ['path', 'm9 9 6 6'],
  ],
  columns3: [
    ['rect', 3, 3, 18, 18, 2],
    ['path', 'M9 3v18M15 3v18'],
  ],
  copy: [
    ['rect', 8, 8, 14, 14, 2],
    ['path', 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'],
  ],
  eye: [
    [
      'path',
      'M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0',
    ],
    ['circle', 12, 12, 3],
  ],
  eyeOff: [
    [
      'path',
      'M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49',
    ],
    ['path', 'M14.084 14.158a3 3 0 0 1-4.242-4.242'],
    [
      'path',
      'M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143',
    ],
    ['path', 'm2 2 20 20'],
  ],
  gripVertical: [
    ['circle', 9, 12, 1],
    ['circle', 9, 5, 1],
    ['circle', 9, 19, 1],
    ['circle', 15, 12, 1],
    ['circle', 15, 5, 1],
    ['circle', 15, 19, 1],
  ],
  keyboard: [
    ['path', 'M10 8h.01M12 12h.01M14 8h.01M16 12h.01M18 8h.01M6 8h.01M7 16h10M8 12h.01'],
    ['rect', 2, 4, 20, 16, 2],
  ],
  loaderCircle: [['path', 'M21 12a9 9 0 1 1-6.219-8.56']],
  maximize: [['path', 'M15 3h6v6M21 3l-7 7M3 21l7-7M9 21H3v-6']],
  pause: [
    ['rect', 14, 4, 4, 16, 1],
    ['rect', 6, 4, 4, 16, 1],
  ],
  play: [
    ['path', 'M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z'],
  ],
  plus: [['path', 'M5 12h14M12 5v14']],
  rotateCcw: [['path', 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5']],
  search: [
    ['circle', 11, 11, 8],
    ['path', 'm21 21-4.3-4.3'],
  ],
  timer: [
    ['path', 'M10 2h4M12 14l3-3'],
    ['circle', 12, 14, 8],
  ],
  x: [['path', 'M18 6 6 18M6 6l12 12']],
  zoomIn: [
    ['circle', 11, 11, 8],
    ['path', 'm21 21-4.35-4.35M11 8v6M8 11h6'],
  ],
  zoomOut: [
    ['circle', 11, 11, 8],
    ['path', 'm21 21-4.35-4.35M8 11h6'],
  ],
} satisfies Record<string, ReadonlyArray<Shape>>;

export type IconName = keyof typeof icons;

/** A 24×24 Lucide icon drawn with the current text color, hidden from assistive technology. */
export const icon = <Msg>(
  h: Html.H<Msg>,
  name: IconName,
  options: { readonly size?: number; readonly className?: string; readonly label?: string } = {},
) => {
  const size = String(options.size ?? 16);
  const shapes: ReadonlyArray<Shape> = icons[name];
  return h.svg
    .class('icon', options.className)
    .attrs({
      viewBox: '0 0 24 24',
      width: size,
      height: size,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      ...(options.label === undefined
        ? { 'aria-hidden': 'true' }
        : { role: 'img', 'aria-label': options.label }),
    })
    .children(
      shapes.map((shape) => {
        switch (shape[0]) {
          case 'path':
            return h.path.attrs({ d: shape[1] });
          case 'circle':
            return h.circle.attrs({
              cx: String(shape[1]),
              cy: String(shape[2]),
              r: String(shape[3]),
            });
          case 'rect':
            return h.rect.attrs({
              x: String(shape[1]),
              y: String(shape[2]),
              width: String(shape[3]),
              height: String(shape[4]),
              rx: String(shape[5]),
            });
        }
      }),
    );
};
