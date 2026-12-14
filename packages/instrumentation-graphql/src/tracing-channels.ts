/*
 * Copyright The OpenTelemetry Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { tracingChannel } from 'diagnostics_channel';
import type { TracingChannelSubscribers } from 'diagnostics_channel';
import { context, createContextKey, diag, trace } from '@opentelemetry/api';
import type {
  Context,
  ContextManagementToken,
  Span,
  Tracer,
} from '@opentelemetry/api';
import type * as graphqlTypes from 'graphql';
import { SpanNames } from './enum';
import { Maybe, OtelGraphQLData } from './internal-types';
import { GraphQLInstrumentationParsedConfig } from './types';
import {
  endSpan,
  getResolveSpan,
  handleResolveSpanError,
  handleResolveSpanSuccess,
  updateParseSpan,
  updateValidateSpan,
} from './utils';

// Channel names that graphql >= 17 publishes (see graphql-js `src/diagnostics.ts`).
// They are hardcoded, so that this module never imports graphql. Older versions
// of graphql never publish on them, so the subscribers stay inert there.
const GRAPHQL_CHANNEL_PARSE = 'graphql:parse';
const GRAPHQL_CHANNEL_VALIDATE = 'graphql:validate';
const GRAPHQL_CHANNEL_EXECUTE_ROOT_SELECTION_SET =
  'graphql:execute:rootSelectionSet';
const GRAPHQL_CHANNEL_RESOLVE = 'graphql:resolve';
const GRAPHQL_CHANNELS = [
  GRAPHQL_CHANNEL_PARSE,
  GRAPHQL_CHANNEL_VALIDATE,
  GRAPHQL_CHANNEL_EXECUTE_ROOT_SELECTION_SET,
  GRAPHQL_CHANNEL_RESOLVE,
];

interface TracedPayload {
  error?: unknown;
  result?: unknown;
}

/** The payload of the sync-only `graphql:parse` channel. */
interface GraphQLParsePayload extends TracedPayload {
  source: string | graphqlTypes.Source;
  result?: graphqlTypes.DocumentNode;
}

/** The payload of the sync-only `graphql:validate` channel. */
interface GraphQLValidatePayload extends TracedPayload {
  schema: graphqlTypes.GraphQLSchema;
  document: graphqlTypes.DocumentNode;
  result?: ReadonlyArray<graphqlTypes.GraphQLError>;
}

/** The payload of the `graphql:execute:rootSelectionSet` channel. */
interface GraphQLExecuteRootSelectionSetPayload extends TracedPayload {
  schema: graphqlTypes.GraphQLSchema;
  document: graphqlTypes.DocumentNode;
  operation: graphqlTypes.OperationDefinitionNode;
  rawVariableValues: Maybe<{ readonly [variable: string]: unknown }>;
  operationName: string | undefined;
  operationType: string;
}

/** The payload of the `graphql:resolve` channel. */
interface GraphQLResolvePayload extends TracedPayload {
  fieldName: string;
  alias: string;
  parentType: string;
  fieldType: string;
  args: { [key: string]: unknown };
  isDefaultResolver: boolean;
  fieldPath: string;
}

const EXECUTION_STATE_KEY = createContextKey(
  'OpenTelemetry GraphQL execution state'
);

// `Symbol.for` keys, so that all the copies of this module share them.
const REGISTRY_KEY = Symbol.for(
  'opentelemetry.instrumentation-graphql.tracing-channels'
);
const BINDING_KEY = Symbol.for('opentelemetry.instrumentation-graphql.binding');

interface SpanBinding {
  span: Span;
  context: Context;
  shouldEndSpan: boolean;
}

interface TracingChannelLifecycle<TPayload extends TracedPayload> {
  /**
   * Returns the span of the traced call and the context to make active while
   * the call runs synchronously. Return `undefined` to leave the call untraced
   * and the active context untouched.
   */
  getSpan: (payload: TPayload) => SpanBinding | undefined;
  /**
   * Called once when the traced call completes, sync or async. It must end the
   * span when `shouldEndSpan` is true.
   */
  onComplete: (span: Span, payload: TPayload, shouldEndSpan: boolean) => void;
}

/** The handlers of one enabled instrumentation. */
export interface ChannelOwner {
  lifecycles: { [channel: string]: TracingChannelLifecycle<any> };
  wantsChannel(channel: string): boolean;
}

interface PayloadBinding {
  token: ContextManagementToken;
  complete(): void;
}

type BoundPayload = TracedPayload & { [BINDING_KEY]?: PayloadBinding };

/**
 * The state of the process. Only the first enabled owner gets the events.
 *
 * Each subscriber attaches a context in `start` and disposes it in `end`, and
 * `end` handlers run in subscription order, not in reverse. With two
 * subscribers the second dispose restores the context of the first, which
 * then leaks into the caller. So each channel has a single subscriber, shared
 * by all the instances and all the copies of this module.
 */
interface ChannelRegistry {
  owners: ChannelOwner[];
  unsubscribes: Map<string, () => void>;
  inFlight: number;
  warned: boolean;
}

function getRegistry(): ChannelRegistry {
  const global = globalThis as { [REGISTRY_KEY]?: ChannelRegistry };
  global[REGISTRY_KEY] ??= {
    owners: [],
    unsubscribes: new Map(),
    inFlight: 0,
    warned: false,
  };
  return global[REGISTRY_KEY];
}

export function addChannelOwner(owner: ChannelOwner): void {
  const registry = getRegistry();
  if (!registry.owners.includes(owner)) {
    registry.owners.push(owner);
  }
  if (registry.owners.length > 1 && !registry.warned) {
    registry.warned = true;
    diag.warn(
      '@opentelemetry/instrumentation-graphql: more than one instance is enabled. Only the first one creates the spans of graphql 17.'
    );
  }
  syncSubscriptions(registry);
}

export function removeChannelOwner(owner: ChannelOwner): void {
  const registry = getRegistry();
  registry.owners = registry.owners.filter(other => other !== owner);
  syncSubscriptions(registry);
}

/** Updates the subscriptions after a change of the config of the owner. */
export function updateChannelSubscriptions(): void {
  syncSubscriptions(getRegistry());
}

/**
 * Subscribes to the channels that the owner wants. A channel is unsubscribed
 * only when no traced call is in flight, so that each call completes. graphql
 * traces each resolver call while `graphql:resolve` has a subscriber, so an
 * unused channel does not stay subscribed.
 */
function syncSubscriptions(registry: ChannelRegistry): void {
  const owner = registry.owners[0];
  for (const channel of GRAPHQL_CHANNELS) {
    const wanted = owner?.wantsChannel(channel) ?? false;
    const unsubscribe = registry.unsubscribes.get(channel);
    if (wanted && !unsubscribe) {
      registry.unsubscribes.set(channel, subscribe(registry, channel));
    } else if (!wanted && unsubscribe && registry.inFlight === 0) {
      unsubscribe();
      registry.unsubscribes.delete(channel);
    }
  }
}

/** Runs a channel callback, so that an error in it never breaks the traced call. */
function safeChannelCallback(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    diag.error('@opentelemetry/instrumentation-graphql: channel handler', err);
  }
}

/**
 * Subscribes to a tracing channel and binds a span of the owner to each traced call.
 *
 * The context of the span is made active with `context.attach()` in `start`
 * and restored with `token.dispose()` in `end`. Both events are published
 * synchronously around the traced function, so the synchronous part of the
 * call, and each promise continuation that it creates, run in that context.
 * The caller gets its own context back when the function returns.
 *
 * `start.bindStore()` would be the native way to do this, but the OpenTelemetry
 * context managers do not expose their `AsyncLocalStorage`.
 */
function subscribe(registry: ChannelRegistry, channel: string): () => void {
  const complete = (payload: BoundPayload) => {
    const binding = payload[BINDING_KEY];
    if (!binding) {
      return;
    }
    payload[BINDING_KEY] = undefined;
    safeChannelCallback(() => binding.complete());
    registry.inFlight--;
    if (registry.inFlight === 0) {
      syncSubscriptions(registry);
    }
  };

  const subscribers: TracingChannelSubscribers<BoundPayload> = {
    start(payload) {
      safeChannelCallback(() => {
        const owner = registry.owners[0];
        if (!owner?.wantsChannel(channel)) {
          return;
        }
        const lifecycle = owner.lifecycles[channel];
        const binding = lifecycle.getSpan(payload);
        if (!binding) {
          return;
        }
        payload[BINDING_KEY] = {
          token: context.attach(binding.context),
          complete: () =>
            lifecycle.onComplete(binding.span, payload, binding.shouldEndSpan),
        };
        registry.inFlight++;
      });
    },
    end(payload) {
      safeChannelCallback(() => payload[BINDING_KEY]?.token.dispose());
      // A sync completion sets `error` or `result` before `end`. Otherwise the
      // call returned a promise, and `asyncEnd` completes it.
      if ('error' in payload || 'result' in payload) {
        complete(payload);
      }
    },
    asyncStart() {},
    asyncEnd(payload) {
      complete(payload);
    },
    error() {},
  };

  const tracing = tracingChannel<unknown, BoundPayload>(channel);
  tracing.subscribe(subscribers);
  return () => tracing.unsubscribe(subscribers);
}

export interface GraphQLTracingChannelsHost {
  tracer(): Tracer;
  getConfig(): GraphQLInstrumentationParsedConfig;
  createExecuteSpan(
    operation: graphqlTypes.OperationDefinitionNode,
    document: graphqlTypes.DocumentNode,
    variableValues: Maybe<{ readonly [key: string]: unknown }>
  ): Span;
  /** Runs the response hook and ends the span. */
  endExecuteSpan(span: Span, result: unknown): void;
}

export function createChannelOwner(
  host: GraphQLTracingChannelsHost
): ChannelOwner {
  return {
    lifecycles: {
      [GRAPHQL_CHANNEL_PARSE]: parseLifecycle(host),
      [GRAPHQL_CHANNEL_VALIDATE]: validateLifecycle(host),
      [GRAPHQL_CHANNEL_EXECUTE_ROOT_SELECTION_SET]:
        executeRootSelectionSetLifecycle(host),
      [GRAPHQL_CHANNEL_RESOLVE]: resolveLifecycle(host),
    },
    wantsChannel(channel) {
      const config = host.getConfig();
      return (
        channel !== GRAPHQL_CHANNEL_RESOLVE ||
        (!config.ignoreResolveSpans && config.depth !== 0)
      );
    },
  };
}

function startSpanInContext(
  tracer: Tracer,
  name: string
): { span: Span; context: Context } {
  const span = tracer.startSpan(name);
  return { span, context: trace.setSpan(context.active(), span) };
}

function parseLifecycle(
  host: GraphQLTracingChannelsHost
): TracingChannelLifecycle<GraphQLParsePayload> {
  return {
    getSpan: () => ({
      ...startSpanInContext(host.tracer(), SpanNames.PARSE),
      shouldEndSpan: true,
    }),
    onComplete: (span, payload) => {
      if ('error' in payload) {
        endSpan(span, payload.error as Error);
        return;
      }
      updateParseSpan(span, payload.result, host.getConfig().allowValues);
      endSpan(span);
    },
  };
}

function validateLifecycle(
  host: GraphQLTracingChannelsHost
): TracingChannelLifecycle<GraphQLValidatePayload> {
  return {
    getSpan: () => ({
      ...startSpanInContext(host.tracer(), SpanNames.VALIDATE),
      shouldEndSpan: true,
    }),
    onComplete: (span, payload) => {
      updateValidateSpan(span, payload.document, payload.result);
      endSpan(span, payload.error as Error | undefined);
    },
  };
}

function executeRootSelectionSetLifecycle(
  host: GraphQLTracingChannelsHost
): TracingChannelLifecycle<GraphQLExecuteRootSelectionSetPayload> {
  return {
    getSpan: payload => {
      const span = host.createExecuteSpan(
        payload.operation,
        payload.document,
        payload.rawVariableValues
      );
      const state: OtelGraphQLData = {
        source: payload.document,
        span,
        fields: {},
      };
      return {
        span,
        context: trace
          .setSpan(context.active(), span)
          .setValue(EXECUTION_STATE_KEY, state),
        shouldEndSpan: true,
      };
    },
    onComplete: (span, payload) => {
      if ('error' in payload) {
        endSpan(span, payload.error as Error);
        return;
      }
      host.endExecuteSpan(span, payload.result);
    },
  };
}

function resolveLifecycle(
  host: GraphQLTracingChannelsHost
): TracingChannelLifecycle<GraphQLResolvePayload> {
  return {
    getSpan: payload => {
      const activeContext = context.active();
      const state = activeContext.getValue(EXECUTION_STATE_KEY) as
        | OtelGraphQLData
        | undefined;
      if (!state) {
        return undefined;
      }
      const config = host.getConfig();
      // The channel payload does not carry the source object, so a field
      // that uses the default resolver is always treated as trivial.
      if (config.ignoreTrivialResolveSpans && payload.isDefaultResolver) {
        return undefined;
      }

      const responsePath = payload.fieldPath.split('.');
      const path = config.mergeItems
        ? responsePath.map(key => (isListIndex(key) ? '*' : key))
        : responsePath;
      const { span, shouldEndSpan } = getResolveSpan(
        host.tracer(),
        config,
        state,
        {
          fieldName: payload.fieldName,
          fieldType: payload.fieldType,
          parentName: payload.parentType,
        },
        path
      );
      return {
        span,
        context: trace.setSpan(activeContext, span),
        shouldEndSpan,
      };
    },
    onComplete: (span, payload, shouldEndSpan) => {
      if ('error' in payload) {
        handleResolveSpanError(span, payload.error, shouldEndSpan);
      } else {
        handleResolveSpanSuccess(span, shouldEndSpan);
      }
    },
  };
}

// A response key is a GraphQL name, which cannot start with a digit, so a
// numeric segment of a response path is always a list index.
function isListIndex(key: string): boolean {
  return /^\d+$/.test(key);
}
