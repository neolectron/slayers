import { Option, type Tracer } from 'effect';

/**
 * The debug tracers wrap the spans of the tracer they decorate. Stacked, each one sees the other's
 * wrappers: a parent it does not know, or a current span that is not its own. Each wrapper records
 * the span it decorates under this key, so a tracer can walk down to the span it created and hand
 * its delegate the span that delegate created.
 */
const SpanDelegate = Symbol.for('@slayers/effect-debug/SpanDelegate');

export interface DelegatingSpan {
  readonly [SpanDelegate]: Tracer.Span;
}

export const delegateKey: typeof SpanDelegate = SpanDelegate;

const delegateOf = (span: Tracer.AnySpan): Tracer.AnySpan | undefined =>
  SpanDelegate in span ? (span as DelegatingSpan)[SpanDelegate] : undefined;

/** The first span in `span`'s wrapper chain (itself included) that `owns` accepts. */
export const findOwnSpan = (
  span: Tracer.AnySpan,
  owns: (span: Tracer.AnySpan) => boolean,
): Tracer.AnySpan | undefined => {
  for (let current: Tracer.AnySpan | undefined = span; current; current = delegateOf(current)) {
    if (owns(current)) return current;
  }
  return undefined;
};

/** The options to give the decorated tracer: its own span as the parent, not our wrapper. */
export const optionsForDelegate = (
  options: Parameters<Tracer.Tracer['span']>[0],
): Parameters<Tracer.Tracer['span']>[0] => ({
  ...options,
  parent: Option.map(options.parent, (parent) => delegateOf(parent) ?? parent),
});
