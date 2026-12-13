import type { TelemetryEntry } from '../TelemetryStore.ts';
import type { Sink } from './capture.ts';

/**
 * What `@slayers/tail-sampling` decided for a trace, set on its root span. Read by name, so this
 * package does not depend on that one.
 */
export const decisionAttribute = 'tail_sampling.decision';

/**
 * `record`, forgetting the traces `@slayers/tail-sampling` drops: the store keeps what the
 * exporter keeps. A dropped trace's later entries (a fiber that outlives its root) are not recorded.
 */
export const followTailSampling = (record: Sink): Sink => {
  const dropped = new Set<string>();
  return (entry: TelemetryEntry) => {
    if (entry.traceId !== undefined && dropped.has(entry.traceId)) return;
    record(entry);
    if (entry._tag !== 'SpanEnded' || entry.attributes[decisionAttribute] !== 'drop') return;
    dropped.add(entry.traceId);
    // Keep the most recent ones: a set, in insertion order.
    if (dropped.size > 10_000) {
      const [oldest] = dropped;
      if (oldest !== undefined) dropped.delete(oldest);
    }
    record({ _tag: 'TraceDiscarded', at: entry.at, traceId: entry.traceId });
  };
};
