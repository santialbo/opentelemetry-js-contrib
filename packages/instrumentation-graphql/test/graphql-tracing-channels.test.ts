/*
 * Copyright The OpenTelemetry Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  TracerProvider,
  InMemorySpanExporter,
  ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  Span,
  SpanStatusCode,
  context,
  createContextKey,
  trace,
} from '@opentelemetry/api';
import { isWrapped } from '@opentelemetry/instrumentation';
import * as assert from 'assert';
import * as path from 'path';
import { tracingChannel } from 'diagnostics_channel';
import { GraphQLInstrumentation } from '../src';
import { SpanNames } from '../src/enum';
import { AttributeNames } from '../src/enums/AttributeNames';
import { GraphQLInstrumentationConfig } from '../src/types';
import { assertResolveSpan } from './helper';

const instrumentation = new GraphQLInstrumentation();
instrumentation.disable();

// now graphql can be required
import * as graphql from './graphql17';
import type { ExecutionResult, GraphQLSchema } from 'graphql17';

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
});
instrumentation.setTracerProvider(provider);
const testTracer = provider.getTracer('test');

interface Book {
  id: number;
  name: string;
  authorId: number;
}

const books: Book[] = [
  { id: 0, name: 'First Book', authorId: 0 },
  { id: 1, name: 'Second Book', authorId: 1 },
];
const authors = [{ name: 'Ann' }, { name: 'Bob' }];

const tick = () => new Promise(resolve => setTimeout(resolve, 1));

// Creates a span with the active context, like another instrumentation (pg, http) does.
function startChildSpan(name: string) {
  testTracer.startSpan(name).end();
}

function buildSchema(): GraphQLSchema {
  const Author = new graphql.GraphQLObjectType({
    name: 'Author',
    fields: {
      name: { type: graphql.GraphQLString },
    },
  });
  const BookType = new graphql.GraphQLObjectType<Book>({
    name: 'Book',
    fields: {
      id: { type: graphql.GraphQLInt },
      name: { type: graphql.GraphQLString },
      author: {
        type: Author,
        async resolve(book) {
          startChildSpan('author before await');
          await tick();
          startChildSpan('author after await');
          return authors[book.authorId];
        },
      },
    },
  });
  return new graphql.GraphQLSchema({
    query: new graphql.GraphQLObjectType({
      name: 'Query',
      fields: {
        books: {
          type: new graphql.GraphQLList(BookType),
          async resolve() {
            await tick();
            return books;
          },
        },
        book: {
          type: BookType,
          args: {
            id: { type: new graphql.GraphQLNonNull(graphql.GraphQLInt) },
          },
          resolve(_source, { id }) {
            return books[id];
          },
        },
        hello: {
          type: graphql.GraphQLString,
          resolve() {
            startChildSpan('hello child');
            return 'world';
          },
        },
        failSync: {
          type: graphql.GraphQLString,
          resolve() {
            throw new Error('sync failure');
          },
        },
        failAsync: {
          type: graphql.GraphQLString,
          async resolve() {
            await tick();
            throw new Error('async failure');
          },
        },
      },
    }),
    mutation: new graphql.GraphQLObjectType({
      name: 'Mutation',
      fields: {
        addBook: {
          type: BookType,
          args: { name: { type: graphql.GraphQLString } },
          resolve(_source, { name }) {
            return { id: 2, name, authorId: 0 };
          },
        },
      },
    }),
  });
}

const schema = buildSchema();

const sourceBooks = `
  query Books {
    books {
      name
      author {
        name
      }
    }
  }
`;

function getSpans(name: string): ReadableSpan[] {
  return exporter.getFinishedSpans().filter(span => span.name === name);
}

function getSpan(name: string): ReadableSpan {
  const spans = getSpans(name);
  assert.strictEqual(spans.length, 1, `expected one span named "${name}"`);
  return spans[0];
}

// graphql 17 returns objects with a null prototype.
function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function spanId(span: ReadableSpan): string {
  return span.spanContext().spanId;
}

function parentId(span: ReadableSpan): string | undefined {
  return span.parentSpanContext?.spanId;
}

describe('graphql 17 with tracing channels', () => {
  const contextManager = new AsyncLocalStorageContextManager();

  function create(config: GraphQLInstrumentationConfig = {}) {
    instrumentation.setConfig(config);
    instrumentation.enable();
  }

  before(() => {
    context.setGlobalContextManager(contextManager);
  });

  after(() => {
    context.disable();
  });

  afterEach(() => {
    instrumentation.disable();
    exporter.reset();
  });

  it('does not patch graphql 17', () => {
    create();
    assert.ok(graphql.version.startsWith('17.'));
    assert.strictEqual(isWrapped(graphql.execute), false);
    assert.strictEqual(isWrapped(graphql.parse), false);
    assert.strictEqual(isWrapped(graphql.validate), false);
  });

  describe('when a query has nested async resolvers', () => {
    let result: ExecutionResult;

    beforeEach(async () => {
      create();
      result = (await graphql.graphql({
        schema,
        source: sourceBooks,
      })) as ExecutionResult;
    });

    it('returns the result', () => {
      assert.deepStrictEqual(plain(result), {
        data: {
          books: [
            { name: 'First Book', author: { name: 'Ann' } },
            { name: 'Second Book', author: { name: 'Bob' } },
          ],
        },
      });
    });

    it('creates the parse span', () => {
      const parseSpan = getSpan(SpanNames.PARSE);
      assert.strictEqual(
        parseSpan.attributes[AttributeNames.SOURCE],
        sourceBooks
      );
      assert.strictEqual(parentId(parseSpan), undefined);
    });

    it('creates the validate span', () => {
      const validateSpan = getSpan(SpanNames.VALIDATE);
      assert.deepStrictEqual(validateSpan.events, []);
      assert.strictEqual(parentId(validateSpan), undefined);
    });

    it('creates the execute span', () => {
      const executeSpan = getSpan('query Books');
      assert.deepStrictEqual(executeSpan.attributes, {
        [AttributeNames.OPERATION_TYPE]: 'query',
        [AttributeNames.OPERATION_NAME]: 'Books',
        [AttributeNames.SOURCE]: sourceBooks,
      });
      assert.strictEqual(executeSpan.status.code, SpanStatusCode.UNSET);
      assert.strictEqual(parentId(executeSpan), undefined);
    });

    it('creates the resolver spans as a tree of the response path', () => {
      const executeSpan = getSpan('query Books');
      const booksSpan = getSpan(`${SpanNames.RESOLVE} books`);
      assertResolveSpan(
        booksSpan,
        'books',
        'books',
        '[Book]',
        undefined,
        'Query',
        spanId(executeSpan)
      );
      for (const index of [0, 1]) {
        const nameSpan = getSpan(`${SpanNames.RESOLVE} books.${index}.name`);
        assertResolveSpan(
          nameSpan,
          'name',
          `books.${index}.name`,
          'String',
          undefined,
          'Book',
          spanId(booksSpan)
        );
        const authorSpan = getSpan(
          `${SpanNames.RESOLVE} books.${index}.author`
        );
        assertResolveSpan(
          authorSpan,
          'author',
          `books.${index}.author`,
          'Author',
          undefined,
          'Book',
          spanId(booksSpan)
        );
        assertResolveSpan(
          getSpan(`${SpanNames.RESOLVE} books.${index}.author.name`),
          'name',
          `books.${index}.author.name`,
          'String',
          undefined,
          'Author',
          spanId(authorSpan)
        );
      }
    });

    it('makes the resolver span the parent of the spans that the resolver creates', () => {
      const authorSpanIds = getSpans(`${SpanNames.RESOLVE} books.0.author`)
        .concat(getSpans(`${SpanNames.RESOLVE} books.1.author`))
        .map(spanId);
      const beforeAwait = getSpans('author before await');
      const afterAwait = getSpans('author after await');
      assert.strictEqual(beforeAwait.length, 2);
      assert.strictEqual(afterAwait.length, 2);
      assert.deepStrictEqual(beforeAwait.map(parentId), authorSpanIds);
      assert.deepStrictEqual(afterAwait.map(parentId), authorSpanIds);
    });

    it('puts all the spans of the operation in one trace', () => {
      const traceIds = new Set(
        exporter
          .getFinishedSpans()
          .filter(span => span.name !== SpanNames.PARSE)
          .filter(span => span.name !== SpanNames.VALIDATE)
          .map(span => span.spanContext().traceId)
      );
      assert.strictEqual(traceIds.size, 1);
    });
  });

  it('makes the active span the parent of the parse, validate and execute spans', async () => {
    create();
    const parent = testTracer.startSpan('parent');
    await context.with(trace.setSpan(context.active(), parent), () =>
      graphql.graphql({ schema, source: '{ hello }' })
    );
    parent.end();
    const parentSpanId = parent.spanContext().spanId;
    assert.strictEqual(parentId(getSpan(SpanNames.PARSE)), parentSpanId);
    assert.strictEqual(parentId(getSpan(SpanNames.VALIDATE)), parentSpanId);
    assert.strictEqual(parentId(getSpan('query')), parentSpanId);
  });

  describe('context propagation', () => {
    it('restores the context of the caller when execute returns', async () => {
      create();
      const key = createContextKey('caller');
      await context.with(context.active().setValue(key, 'caller'), async () => {
        const promise = graphql.execute({
          schema,
          document: graphql.parse(sourceBooks),
        });
        assert.strictEqual(context.active().getValue(key), 'caller');
        assert.strictEqual(trace.getActiveSpan(), undefined);
        await promise;
        assert.strictEqual(context.active().getValue(key), 'caller');
        assert.strictEqual(trace.getActiveSpan(), undefined);
      });
    });

    it('restores the context of the caller when parse throws', () => {
      create();
      assert.throws(() => graphql.parse('{ bad'), graphql.GraphQLError);
      assert.strictEqual(trace.getActiveSpan(), undefined);
      const parseSpan = getSpan(SpanNames.PARSE);
      assert.strictEqual(parseSpan.events[0].name, 'exception');
      assert.strictEqual(
        parseSpan.events[0].attributes?.['exception.type'],
        'GraphQLError'
      );
    });

    it('makes the resolver span the parent of a span created in a sync resolver', () => {
      create();
      graphql.graphqlSync({ schema, source: '{ hello }' });
      assert.strictEqual(
        parentId(getSpan('hello child')),
        spanId(getSpan(`${SpanNames.RESOLVE} hello`))
      );
      assert.strictEqual(trace.getActiveSpan(), undefined);
    });

    it('keeps the parents of concurrent executions apart', async () => {
      create();
      const operations = ['First', 'Second', 'Third'];
      await Promise.all(
        operations.map(name =>
          graphql.graphql({
            schema,
            source: `query ${name} { books { author { name } } }`,
          })
        )
      );
      const executeSpanIds = new Set<string>();
      for (const name of operations) {
        const executeSpan = getSpan(`query ${name}`);
        executeSpanIds.add(spanId(executeSpan));
        const booksSpan = exporter
          .getFinishedSpans()
          .find(
            span =>
              span.name === `${SpanNames.RESOLVE} books` &&
              parentId(span) === spanId(executeSpan)
          );
        assert.ok(booksSpan, `no books span for ${name}`);
        const authorSpans = exporter
          .getFinishedSpans()
          .filter(span => parentId(span) === spanId(booksSpan));
        assert.deepStrictEqual(authorSpans.map(span => span.name).sort(), [
          `${SpanNames.RESOLVE} books.0.author`,
          `${SpanNames.RESOLVE} books.1.author`,
        ]);
        for (const authorSpan of authorSpans) {
          const children = exporter
            .getFinishedSpans()
            .filter(span => parentId(span) === spanId(authorSpan))
            .map(span => span.name)
            .sort();
          assert.deepStrictEqual(children, [
            'author after await',
            'author before await',
            `${authorSpan.name}.name`,
          ]);
          assert.strictEqual(
            authorSpan.spanContext().traceId,
            executeSpan.spanContext().traceId
          );
        }
      }
      assert.strictEqual(executeSpanIds.size, 3);
      assert.strictEqual(getSpans(`${SpanNames.RESOLVE} books`).length, 3);
    });
  });

  describe('execution paths that do not call execute', () => {
    it('creates the spans for graphqlSync', () => {
      create();
      const result = graphql.graphqlSync({ schema, source: '{ hello }' });
      assert.deepStrictEqual(plain(result), { data: { hello: 'world' } });
      const executeSpan = getSpan('query');
      assert.strictEqual(
        executeSpan.attributes[AttributeNames.SOURCE],
        '{ hello }'
      );
      assert.strictEqual(
        parentId(getSpan(`${SpanNames.RESOLVE} hello`)),
        spanId(executeSpan)
      );
    });

    it('creates the spans for experimentalExecuteRootSelectionSet, as Apollo Server 6 calls it', async () => {
      create();
      const validatedArgs = graphql.validateExecutionArgs({
        schema,
        document: graphql.parse(sourceBooks),
      });
      assert.ok('schema' in validatedArgs);
      const result =
        await graphql.experimentalExecuteRootSelectionSet(validatedArgs);
      assert.ok('data' in result);
      const executeSpan = getSpan('query Books');
      assert.strictEqual(
        parentId(getSpan(`${SpanNames.RESOLVE} books`)),
        spanId(executeSpan)
      );
      assert.strictEqual(
        getSpans(`${SpanNames.RESOLVE} books.0.author.name`).length,
        1
      );
    });
  });

  describe('when an operation has variables and values', () => {
    const source = `
      mutation AddBook($name: String) {
        addBook(name: $name) {
          id
        }
      }
    `;

    it('does not add the values when allowValues is false', async () => {
      create();
      await graphql.graphql({
        schema,
        source,
        variableValues: { name: 'Secret' },
      });
      const executeSpan = getSpan('mutation AddBook');
      assert.strictEqual(
        executeSpan.attributes[`${AttributeNames.VARIABLES}name`],
        undefined
      );
      assert.strictEqual(
        executeSpan.attributes[AttributeNames.OPERATION_TYPE],
        'mutation'
      );
    });

    it('adds the variables and keeps the literals when allowValues is true', async () => {
      create({ allowValues: true });
      await graphql.graphql({
        schema,
        source: '{ book(id: 1) { name } }',
      });
      await graphql.graphql({
        schema,
        source,
        variableValues: { name: 'Public' },
      });
      assert.strictEqual(
        getSpan('query').attributes[AttributeNames.SOURCE],
        '{ book(id: 1) { name } }'
      );
      assert.strictEqual(
        getSpan('mutation AddBook').attributes[
          `${AttributeNames.VARIABLES}name`
        ],
        'Public'
      );
    });

    it('replaces the literals when allowValues is false', async () => {
      create();
      await graphql.graphql({
        schema,
        source: '{ book(id: 1) { name } }',
      });
      assert.strictEqual(
        getSpan('query').attributes[AttributeNames.SOURCE],
        '{ book(id: *) { name } }'
      );
    });
  });

  describe('resolver span options', () => {
    it('creates no resolver span when depth is 0, and parents child spans to the execute span', () => {
      create({ depth: 0 });
      graphql.graphqlSync({ schema, source: '{ hello }' });
      assert.deepStrictEqual(getSpans(`${SpanNames.RESOLVE} hello`), []);
      assert.strictEqual(
        parentId(getSpan('hello child')),
        spanId(getSpan('query'))
      );
    });

    it('creates the resolver spans up to the depth, and parents deeper spans to the last one', async () => {
      create({ depth: 2 });
      await graphql.graphql({ schema, source: sourceBooks });
      const names = exporter
        .getFinishedSpans()
        .map(span => span.name)
        .filter(name => name.startsWith(SpanNames.RESOLVE))
        .sort();
      assert.deepStrictEqual(names, [`${SpanNames.RESOLVE} books`]);
      const booksSpan = getSpan(`${SpanNames.RESOLVE} books`);
      assert.deepStrictEqual(getSpans('author after await').map(parentId), [
        spanId(booksSpan),
        spanId(booksSpan),
      ]);
    });

    it('merges the list items when mergeItems is true', async () => {
      create({ mergeItems: true });
      await graphql.graphql({ schema, source: sourceBooks });
      const booksSpan = getSpan(`${SpanNames.RESOLVE} books`);
      const authorSpan = getSpan(`${SpanNames.RESOLVE} books.*.author`);
      assertResolveSpan(
        getSpan(`${SpanNames.RESOLVE} books.*.name`),
        'name',
        'books.*.name',
        'String',
        undefined,
        'Book',
        spanId(booksSpan)
      );
      assert.strictEqual(parentId(authorSpan), spanId(booksSpan));
      assert.strictEqual(
        parentId(getSpan(`${SpanNames.RESOLVE} books.*.author.name`)),
        spanId(authorSpan)
      );
      assert.strictEqual(exporter.getFinishedSpans().length, 11);
    });

    it('creates no resolver span when ignoreResolveSpans is true', async () => {
      create({ ignoreResolveSpans: true });
      await graphql.graphql({ schema, source: sourceBooks });
      assert.deepStrictEqual(
        exporter
          .getFinishedSpans()
          .map(span => span.name)
          .sort(),
        [
          'author after await',
          'author after await',
          'author before await',
          'author before await',
          SpanNames.PARSE,
          SpanNames.VALIDATE,
          'query Books',
        ].sort()
      );
      const executeSpanId = spanId(getSpan('query Books'));
      assert.deepStrictEqual(getSpans('author after await').map(parentId), [
        executeSpanId,
        executeSpanId,
      ]);
    });

    it('puts all the resolver spans under the execute span when flatResolveSpans is true', async () => {
      create({ flatResolveSpans: true });
      await graphql.graphql({ schema, source: sourceBooks });
      const executeSpanId = spanId(getSpan('query Books'));
      const resolveSpans = exporter
        .getFinishedSpans()
        .filter(span => span.name.startsWith(SpanNames.RESOLVE));
      assert.strictEqual(resolveSpans.length, 7);
      for (const span of resolveSpans) {
        assert.strictEqual(parentId(span), executeSpanId);
      }
    });

    describe('when ignoreTrivialResolveSpans is true', () => {
      const trivialSchema = () =>
        graphql.buildSchema(`
          type Query {
            hello: String
          }
        `);

      it('creates a span for a resolver that the schema defines', async () => {
        create({ ignoreTrivialResolveSpans: true });
        await graphql.graphql({ schema, source: sourceBooks });
        assert.strictEqual(getSpans(`${SpanNames.RESOLVE} books`).length, 1);
        assert.strictEqual(
          getSpans(`${SpanNames.RESOLVE} books.0.author`).length,
          1
        );
        assert.deepStrictEqual(
          getSpans(`${SpanNames.RESOLVE} books.0.name`),
          []
        );
        assert.deepStrictEqual(
          getSpans(`${SpanNames.RESOLVE} books.0.author.name`),
          []
        );
      });

      it('creates no span for a property', async () => {
        create({ ignoreTrivialResolveSpans: true });
        await graphql.graphql({
          schema: trivialSchema(),
          source: '{ hello }',
          rootValue: { hello: 'world' },
        });
        assert.deepStrictEqual(getSpans(`${SpanNames.RESOLVE} hello`), []);
      });

      // The channel payload has no source object, so the instrumentation cannot
      // see that the property is a function. graphql 16 creates a span here.
      it('creates no span for a function property', async () => {
        create({ ignoreTrivialResolveSpans: true });
        await graphql.graphql({
          schema: trivialSchema(),
          source: '{ hello }',
          rootValue: { hello: () => 'world' },
        });
        assert.deepStrictEqual(getSpans(`${SpanNames.RESOLVE} hello`), []);
      });
    });
  });

  describe('responseHook', () => {
    it('calls the hook with the result before the execute span ends', async () => {
      const calls: unknown[] = [];
      create({
        responseHook: (span: Span, data: ExecutionResult) => {
          calls.push(data);
          span.setAttribute('graphql_data', JSON.stringify(data));
        },
      });
      const result = await graphql.graphql({ schema, source: '{ hello }' });
      assert.deepStrictEqual(calls, [result]);
      assert.strictEqual(
        getSpan('query').attributes['graphql_data'],
        '{"data":{"hello":"world"}}'
      );
    });

    it('ends the execute span when the hook throws', async () => {
      create({
        responseHook: () => {
          throw new Error('hook failure');
        },
      });
      const result = await graphql.graphql({ schema, source: '{ hello }' });
      assert.deepStrictEqual(plain(result), { data: { hello: 'world' } });
      assert.strictEqual(getSpans('query').length, 1);
    });
  });

  describe('errors', () => {
    it('records the validation errors on the validate span', async () => {
      create();
      const result = await graphql.graphql({
        schema,
        source: '{ book(id: "a") { name } }',
      });
      assert.strictEqual(result.errors?.length, 1);
      const validateSpan = getSpan(SpanNames.VALIDATE);
      assert.strictEqual(validateSpan.events[0].name, 'exception');
      assert.strictEqual(
        validateSpan.events[0].attributes?.['exception.type'],
        AttributeNames.ERROR_VALIDATION_NAME
      );
      assert.deepStrictEqual(getSpans('query'), []);
    });

    it('records the error of a sync resolver', () => {
      create();
      const result = graphql.graphqlSync({ schema, source: '{ failSync }' });
      assert.strictEqual(result.errors?.[0].message, 'sync failure');
      const resolveSpan = getSpan(`${SpanNames.RESOLVE} failSync`);
      assert.deepStrictEqual(resolveSpan.status, {
        code: SpanStatusCode.ERROR,
        message: 'sync failure',
      });
      assert.strictEqual(
        resolveSpan.events[0].attributes?.['exception.message'],
        'sync failure'
      );
    });

    it('records the error of an async resolver', async () => {
      create();
      const result = await graphql.graphql({ schema, source: '{ failAsync }' });
      assert.strictEqual(result.errors?.[0].message, 'async failure');
      const resolveSpan = getSpan(`${SpanNames.RESOLVE} failAsync`);
      assert.deepStrictEqual(resolveSpan.status, {
        code: SpanStatusCode.ERROR,
        message: 'async failure',
      });
      assert.ok(getSpan('query').endTime);
    });

    it('records the error when the root selection set throws', async () => {
      create();
      const controller = new AbortController();
      const validatedArgs = graphql.validateExecutionArgs({
        schema,
        document: graphql.parse('{ hello }'),
        abortSignal: controller.signal,
      });
      assert.ok('schema' in validatedArgs);
      controller.abort(new Error('aborted by test'));
      assert.throws(
        () => graphql.experimentalExecuteRootSelectionSet(validatedArgs),
        /aborted by test/
      );
      const executeSpan = getSpan('query');
      assert.strictEqual(
        executeSpan.events[0].attributes?.['exception.message'],
        'aborted by test'
      );
      assert.strictEqual(trace.getActiveSpan(), undefined);
    });
  });

  it('subscribes to graphql:resolve only when resolver spans can exist', async () => {
    const resolveChannel = tracingChannel('graphql:resolve');
    create();
    assert.strictEqual(resolveChannel.hasSubscribers, true);
    instrumentation.setConfig({ ignoreResolveSpans: true });
    assert.strictEqual(resolveChannel.hasSubscribers, false);
    await graphql.graphql({ schema, source: '{ hello }' });
    assert.deepStrictEqual(getSpans(`${SpanNames.RESOLVE} hello`), []);
    assert.strictEqual(getSpans('query').length, 1);
    instrumentation.setConfig({ depth: 0 });
    assert.strictEqual(resolveChannel.hasSubscribers, false);
    instrumentation.setConfig({});
    assert.strictEqual(resolveChannel.hasSubscribers, true);
    instrumentation.disable();
    assert.strictEqual(resolveChannel.hasSubscribers, false);
    assert.strictEqual(tracingChannel('graphql:parse').hasSubscribers, false);
  });

  it('can be disabled before it is enabled', () => {
    const disabledInstrumentation = new GraphQLInstrumentation({
      enabled: false,
    });
    disabledInstrumentation.disable();
    assert.strictEqual(tracingChannel('graphql:parse').hasSubscribers, false);
  });

  it('creates no resolver span without a context manager', async () => {
    context.disable();
    try {
      create();
      await graphql.graphql({ schema, source: '{ hello }' });
      assert.deepStrictEqual(
        exporter
          .getFinishedSpans()
          .map(span => span.name)
          .sort(),
        ['hello child', 'query', SpanNames.PARSE, SpanNames.VALIDATE].sort()
      );
    } finally {
      context.setGlobalContextManager(contextManager);
    }
  });

  describe('with more than one subscriber', () => {
    const otherExporter = new InMemorySpanExporter();
    const otherProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: otherExporter })],
    });
    const others: GraphQLInstrumentation[] = [];

    function createOther(
      Instrumentation: typeof GraphQLInstrumentation = GraphQLInstrumentation
    ): GraphQLInstrumentation {
      const other = new Instrumentation();
      other.setTracerProvider(otherProvider);
      others.push(other);
      return other;
    }

    // Loads a second copy of the instrumentation, as a dual CJS and ESM install does.
    function loadOtherCopy(): typeof GraphQLInstrumentation {
      const srcDir = path.join(__dirname, '..', 'src') + path.sep;
      const cached = Object.keys(require.cache).filter(key =>
        key.startsWith(srcDir)
      );
      const saved = cached.map(key => [key, require.cache[key]] as const);
      cached.forEach(key => delete require.cache[key]);
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const copy = require('../src').GraphQLInstrumentation;
        assert.notStrictEqual(copy, GraphQLInstrumentation);
        return copy;
      } finally {
        saved.forEach(([key, module]) => (require.cache[key] = module));
      }
    }

    afterEach(() => {
      others.splice(0).forEach(other => other.disable());
      otherExporter.reset();
    });

    async function assertOneSetOfSpans() {
      const parent = testTracer.startSpan('parent');
      await context.with(trace.setSpan(context.active(), parent), async () => {
        graphql.parse('{ hello }');
        assert.strictEqual(trace.getActiveSpan(), parent);
        await graphql.graphql({ schema, source: sourceBooks });
        assert.strictEqual(trace.getActiveSpan(), parent);
      });
      parent.end();
      assert.strictEqual(trace.getActiveSpan(), undefined);
      assert.strictEqual(getSpans(SpanNames.PARSE).length, 2);
      assert.strictEqual(getSpans('query Books').length, 1);
      assert.strictEqual(getSpans(`${SpanNames.RESOLVE} books`).length, 1);
      assert.deepStrictEqual(otherExporter.getFinishedSpans(), []);
      for (const name of [SpanNames.PARSE, 'query Books']) {
        for (const span of getSpans(name)) {
          assert.strictEqual(parentId(span), parent.spanContext().spanId);
        }
      }
    }

    it('creates one set of spans when two instances are enabled', async () => {
      create();
      createOther();
      await assertOneSetOfSpans();
    });

    it('creates one set of spans when two copies of the module are enabled', async () => {
      create();
      createOther(loadOtherCopy());
      await assertOneSetOfSpans();
    });

    it('passes the channels to the next enabled instance when the first is disabled', async () => {
      create();
      createOther();
      await graphql.graphql({ schema, source: '{ hello }' });
      assert.strictEqual(getSpans('query').length, 1);
      assert.deepStrictEqual(otherExporter.getFinishedSpans(), []);
      exporter.reset();
      instrumentation.disable();
      await graphql.graphql({ schema, source: '{ hello }' });
      assert.deepStrictEqual(
        exporter.getFinishedSpans().map(span => span.name),
        ['hello child']
      );
      assert.deepStrictEqual(
        otherExporter
          .getFinishedSpans()
          .map(span => span.name)
          .sort(),
        [
          SpanNames.PARSE,
          SpanNames.VALIDATE,
          `${SpanNames.RESOLVE} hello`,
          'query',
        ].sort()
      );
    });
  });

  it('ends the spans of an execution that is in flight when it is disabled', async () => {
    create();
    const promise = graphql.execute({
      schema,
      document: graphql.parse('query Books { books { name } }'),
    });
    instrumentation.disable();
    await promise;
    assert.strictEqual(getSpans('query Books').length, 1);
    assert.strictEqual(getSpans(`${SpanNames.RESOLVE} books`).length, 1);
    assert.strictEqual(trace.getActiveSpan(), undefined);
    assert.strictEqual(tracingChannel('graphql:resolve').hasSubscribers, false);
    await graphql.graphql({ schema, source: '{ hello }' });
    assert.strictEqual(getSpans('query').length, 0);
  });

  it('adds no graphql.source attribute to the resolver spans', async () => {
    create();
    await graphql.graphql({ schema, source: '{ book(id: 0) { name } }' });
    assert.strictEqual(
      getSpan(`${SpanNames.RESOLVE} book`).attributes[AttributeNames.SOURCE],
      undefined
    );
    assert.strictEqual(
      getSpan(`${SpanNames.RESOLVE} book.name`).attributes[
        AttributeNames.SOURCE
      ],
      undefined
    );
  });

  it('creates no span after the instrumentation is disabled', async () => {
    create();
    instrumentation.disable();
    await graphql.graphql({ schema, source: '{ hello }' });
    assert.deepStrictEqual(
      exporter.getFinishedSpans().map(span => span.name),
      ['hello child']
    );
  });
});
