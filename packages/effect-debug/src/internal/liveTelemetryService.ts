import { Context, Data, type Effect } from 'effect';
import type { LayerBuild } from '../ServiceMap.ts';

export interface LiveTelemetryLog {
  readonly id: string;
  readonly timestamp: number;
  readonly level: string;
  readonly message: string;
  readonly cause?: string;
  readonly annotations: Readonly<Record<string, string>>;
}

/** A log in the runtime-wide log list: with its trace and span, when written inside one. */
export interface LiveTelemetryLogRecord extends LiveTelemetryLog {
  readonly traceId?: string;
  readonly spanId?: string;
}

export interface LiveTelemetryEvent {
  readonly id: string;
  readonly timestamp: number;
  readonly name: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

/** Why a span failed. */
export interface SpanFailure {
  /**
   * `error`: an expected error, in the error channel (`Effect.fail`); `defect`: a die or a throw;
   * `interruption`: interrupted, nothing else.
   */
  readonly kind: 'error' | 'defect' | 'interruption';
  /** The error's `_tag`, for an `error` that has one: `OrderNotFound`… */
  readonly tag?: string;
  /** The cause, as `Cause.pretty` prints it (stack traces included), for an `error` or a `defect`. */
  readonly cause?: string;
}

export interface LiveTelemetrySpan {
  readonly phase: 'start' | 'end';
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly kind: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly durationMs?: number;
  readonly status?: 'success' | 'failure';
  readonly failure?: SpanFailure;
  readonly logs: ReadonlyArray<LiveTelemetryLog>;
  readonly events: ReadonlyArray<LiveTelemetryEvent>;
}

export interface LiveTelemetryTrace {
  readonly traceId: string;
  readonly rootSpanId: string;
  readonly name: string;
  readonly status: 'running' | 'success' | 'failure';
  readonly startedAt: number;
  readonly endedAt: number;
  readonly durationMs: number;
  readonly spans: ReadonlyArray<LiveTelemetrySpan>;
}

/** Every span name seen since the layer started: the runtime service graph's nodes. */
export interface LiveTelemetryOperation {
  readonly name: string;
  readonly kind: string;
  readonly calls: number;
  readonly failures: number;
  readonly totalDurationMs: number;
  readonly lastSeenAt: number;
}

/** A span named `from` that started a child span named `to`: the runtime service graph's edges. */
export interface LiveTelemetryCall {
  readonly from: string;
  readonly to: string;
  readonly calls: number;
}

/** What a `TelemetryStore` keeps and answers. */
export interface StoredSnapshot {
  readonly generatedAt: string;
  readonly activeTraces: ReadonlyArray<LiveTelemetryTrace>;
  readonly completedTraces: ReadonlyArray<LiveTelemetryTrace>;
  readonly operations: ReadonlyArray<LiveTelemetryOperation>;
  readonly calls: ReadonlyArray<LiveTelemetryCall>;
  /** The most recent logs, oldest first, those written outside any span included. */
  readonly logs: ReadonlyArray<LiveTelemetryLogRecord>;
}

/** What the dashboard and the MCP server read: the store's data and the layers built. */
export interface LiveTelemetrySnapshot extends StoredSnapshot {
  /** The layers built under `ServiceMap.observe`, none without it. */
  readonly layers: ReadonlyArray<LayerBuild>;
}

/** A telemetry store could not answer, such as a database that is down. */
export class TelemetryStoreError extends Data.TaggedError('TelemetryStoreError')<{
  readonly cause: unknown;
}> {}

/** Reads what the telemetry store retained: running traces and recently completed ones. */
export class LiveTelemetry extends Context.Service<
  LiveTelemetry,
  {
    readonly snapshot: Effect.Effect<LiveTelemetrySnapshot, TelemetryStoreError>;
    /** Whether the store keeps it across restarts: `TelemetryStore`'s `persistent`. */
    readonly persistent: boolean;
  }
>()('@slayers/effect-debug/LiveTelemetry') {}
