#!/usr/bin/env node
// The `slayers-effect-graph` executable. Needs the optional peers `typescript` and
// `@effect/platform-node`.
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Effect } from 'effect';
import { run } from './Cli.ts';

run.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
