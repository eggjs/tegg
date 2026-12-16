import assert from 'node:assert';
import type { EventEmitter } from 'node:events';
import fsSync, { promises as fs } from 'node:fs';
import { setTimeout } from 'node:timers/promises';

import type {
  RunRecord,
  CreateRunInput,
  AgentMessage,
  SDKAssistantMessage,
  SDKResultMessage,
  StreamEvent,
} from '@eggjs/tegg-types/agent-runtime';
import {
  RunStatus,
  AgentObjectType,
  AgentNotFoundError,
  AgentConflictError,
  AgentTimeoutError,
} from '@eggjs/tegg-types/agent-runtime';

import { AgentRuntime } from '../src/AgentRuntime';
import type { AgentExecutor, AgentRuntimeOptions } from '../src/AgentRuntime';
import { OSSAgentStore } from '../src/OSSAgentStore';
import type { SSEWriter } from '../src/SSEWriter';
import { MapStorageClient } from './helpers';

class MockSSEWriter implements SSEWriter {
  events: Array<{ event: string; data: unknown }> = [];
  comments: string[] = [];
  closed = false;
  private closeCallbacks: Array<() => void> = [];

  writeEvent(event: string, data: unknown): void {
    this.events.push({ event, data });
  }

  writeComment(text: string): void {
    this.comments.push(text);
  }

  end(): void {
    this.closed = true;
  }

  onClose(callback: () => void): void {
    this.closeCallbacks.push(callback);
  }

  simulateClose(): void {
    this.closed = true;
    for (const cb of this.closeCallbacks) cb();
  }
}

async function waitForRunStatus(
  agentStore: OSSAgentStore,
  runId: string,
  expectedStatus: RunStatus,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const run = await agentStore.getRun(runId);
    if (run.status === expectedStatus) return;
    await setTimeout(10);
  }
  throw new Error(`Run ${runId} did not reach status '${expectedStatus}' within ${timeoutMs}ms`);
}

function createSlowExecRun(chunks: AgentMessage[], onYielded?: () => void): AgentExecutor['execRun'] {
  return async function* (_input: CreateRunInput, signal?: AbortSignal): AsyncGenerator<AgentMessage> {
    for (const chunk of chunks) {
      yield chunk;
    }
    onYielded?.();
    await new Promise<void>((resolve, reject) => {
      const timer = globalThis.setTimeout(resolve, 5000);
      if (signal) {
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          },
          { once: true },
        );
      }
    });
  };
}

function createBlockingExecRun(
  resolveRef: { resolve?: () => void },
  chunks: AgentMessage[],
): AgentExecutor['execRun'] {
  return async function* (_input: CreateRunInput, signal?: AbortSignal): AsyncGenerator<AgentMessage> {
    await new Promise<void>((resolve, reject) => {
      resolveRef.resolve = resolve;
      if (signal) {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }
    });
    for (const chunk of chunks) {
      yield chunk;
    }
  };
}

describe('test/AgentRuntime.test.ts', () => {
  let runtime: AgentRuntime;
  let store: OSSAgentStore;
  let executor: AgentExecutor;

  beforeEach(() => {
    store = new OSSAgentStore({ client: new MapStorageClient() });
    executor = {
      async* execRun(input: CreateRunInput): AsyncGenerator<AgentMessage> {
        const messages = input.input.messages;
        yield {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `Hello ${messages.length} messages` }],
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          usage: { input_tokens: 10, output_tokens: 5 },
        } as SDKResultMessage;
      },
    };
    runtime = new AgentRuntime({
      executor,
      store,
      logger: {
        info() {
          /* noop */
        },
        error() {
          /* noop */
        },
      } as unknown as AgentRuntimeOptions['logger'],
    });
  });

  afterEach(async () => {
    await runtime.destroy();
  });

  describe('createThread', () => {
    it('should create a thread and return ThreadObject', async () => {
      const result = await runtime.createThread();
      assert(result.id.startsWith('thread_'));
      assert.equal(result.object, AgentObjectType.Thread);
      assert(typeof result.createdAt === 'number');
      // Unix seconds
      assert(result.createdAt <= Math.floor(Date.now() / 1000));
      assert(typeof result.metadata === 'object');
    });
  });

  describe('getThread', () => {
    it('should get a thread by id', async () => {
      const created = await runtime.createThread();

      const result = await runtime.getThread(created.id);
      assert.equal(result.id, created.id);
      assert.equal(result.object, AgentObjectType.Thread);
      assert(Array.isArray(result.messages));
    });

    it('should throw AgentNotFoundError for non-existent thread', async () => {
      await assert.rejects(
        () => runtime.getThread('thread_xxx'),
        (err: unknown) => {
          assert(err instanceof AgentNotFoundError);
          assert.equal(err.status, 404);
          return true;
        },
      );
    });
  });

  describe('syncRun', () => {
    it('should collect all chunks and return completed RunObject', async () => {
      const result = await runtime.syncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      assert(result.id.startsWith('run_'));
      assert.equal(result.object, AgentObjectType.ThreadRun);
      assert.equal(result.status, RunStatus.Completed);
      assert(result.threadId);
      assert(result.threadId.startsWith('thread_'));
      assert.equal(result.usage!.promptTokens, 10);
      assert.equal(result.usage!.completionTokens, 5);
      assert.equal(result.usage!.totalTokens, 15);
      assert(result.startedAt! >= result.createdAt, 'startedAt should be >= createdAt');
    });

    it('should pass metadata through to store and return it', async () => {
      const meta = { user_id: 'u_1', trace: 'xyz' };
      const result = await runtime.syncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
        metadata: meta,
      });
      assert.deepStrictEqual(result.metadata, meta);

      const run = await store.getRun(result.id);
      assert.deepStrictEqual(run.metadata, meta);
    });

    it('should store the run in the store', async () => {
      const result = await runtime.syncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      const run = await store.getRun(result.id);
      assert.equal(run.status, RunStatus.Completed);
      assert(run.completedAt);
    });

    it('should append messages to thread when threadId provided', async () => {
      const thread = await runtime.createThread();

      await runtime.syncRun({
        threadId: thread.id,
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });

      const updated = await runtime.getThread(thread.id);
      // Should have: user input message + assistant message + result message
      assert.equal(updated.messages.length, 2);
      assert.equal(updated.messages[0].type, 'user');
      assert.equal(updated.messages[1].type, 'assistant');
    });

    it('should auto-create thread and append messages when threadId not provided', async () => {
      const result = await runtime.syncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      assert(result.threadId);
      assert(result.threadId.startsWith('thread_'));

      const thread = await runtime.getThread(result.threadId);
      assert.equal(thread.messages.length, 2);
      assert.equal(thread.messages[0].type, 'user');
      assert.equal(thread.messages[1].type, 'assistant');
    });

    it('should set isResume=false when no threadId provided (auto-create)', async () => {
      let capturedInput: CreateRunInput | undefined;
      executor.execRun = async function* (input: CreateRunInput): AsyncGenerator<AgentMessage> {
        capturedInput = input;
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } };
      };

      await runtime.syncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      assert.equal(capturedInput!.isResume, false);
    });

    it('should set isResume=false when threadId provided but thread has no messages', async () => {
      let capturedInput: CreateRunInput | undefined;
      executor.execRun = async function* (input: CreateRunInput): AsyncGenerator<AgentMessage> {
        capturedInput = input;
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } };
      };

      const thread = await runtime.createThread();
      await runtime.syncRun({
        threadId: thread.id,
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      assert.equal(capturedInput!.isResume, false);
    });

    it('should set isResume=true when threadId provided and thread has messages', async () => {
      let capturedInput: CreateRunInput | undefined;
      executor.execRun = async function* (input: CreateRunInput): AsyncGenerator<AgentMessage> {
        capturedInput = input;
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } };
      };

      // First run creates thread with messages
      const result = await runtime.syncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });

      // Second run on the same thread — now it has history
      await runtime.syncRun({
        threadId: result.threadId,
        input: { messages: [{ role: 'user', content: 'Hello again' }] },
      });
      assert.equal(capturedInput!.isResume, true);
    });

    it('should use store.hasMessages without loading the full thread', async () => {
      let hasMessagesCalls = 0;
      let getThreadCalls = 0;
      const originalHasMessages = store.hasMessages.bind(store);
      const originalGetThread = store.getThread.bind(store);
      store.hasMessages = async threadId => {
        hasMessagesCalls++;
        return await originalHasMessages(threadId);
      };
      store.getThread = async (threadId, options) => {
        getThreadCalls++;
        return await originalGetThread(threadId, options);
      };

      const thread = await runtime.createThread();
      await runtime.syncRun({
        threadId: thread.id,
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });

      assert.equal(hasMessagesCalls, 1);
      assert.equal(getThreadCalls, 0);
    });

    it('should fall back to getThread when store.hasMessages is unavailable', async () => {
      let getThreadCalls = 0;
      const originalGetThread = store.getThread.bind(store);
      Object.defineProperty(store, 'hasMessages', {
        configurable: true,
        value: undefined,
      });
      store.getThread = async (threadId, options) => {
        getThreadCalls++;
        return await originalGetThread(threadId, options);
      };

      const thread = await runtime.createThread();
      await runtime.syncRun({
        threadId: thread.id,
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });

      assert.equal(getThreadCalls, 1);
    });

    it('should not throw when store.updateRun fails in catch block', async () => {
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        throw new Error('exec failed');
      };

      let callCount = 0;
      const origUpdateRun = store.updateRun.bind(store);
      store.updateRun = async (runId: string, updates: Partial<RunRecord>) => {
        callCount++;
        if (callCount === 2) {
          throw new Error('store down');
        }
        return origUpdateRun(runId, updates);
      };

      await assert.rejects(
        () => runtime.syncRun({ input: { messages: [{ role: 'user', content: 'Hi' }] } }),
        (err: unknown) => {
          assert(err instanceof Error);
          assert.equal(err.message, 'exec failed');
          return true;
        },
      );
    });

    it('should persist the partial transcript and mark Failed when execRun throws after committing', async () => {
      const thread = await runtime.createThread();
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } };
        throw new Error('stream terminated');
      };

      await assert.rejects(
        () => runtime.syncRun({ threadId: thread.id, input: { messages: [{ role: 'user', content: 'Hi' }] } }),
        (err: unknown) => {
          assert(err instanceof Error);
          assert.equal(err.message, 'stream terminated');
          return true;
        },
      );

      // The failed turn must not vanish: user + committed assistant are persisted.
      const persisted = await store.getThread(thread.id);
      assert.equal(persisted.messages.length, 2);
      assert.equal(persisted.messages[0].type, 'user');
      assert.equal(persisted.messages[1].type, 'assistant');
    });

    it('should not duplicate thread messages when updateRun fails after a successful append', async () => {
      const thread = await runtime.createThread();
      // Executor finishes normally (commits), so the success path appends, then
      // the completing updateRun throws — routing into the catch block.
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } };
        yield {
          type: 'result',
          subtype: 'success',
          usage: { input_tokens: 1, output_tokens: 1 },
        } as SDKResultMessage;
      };
      // Fail the 2nd updateRun (1=rb.start, 2=rb.complete) — i.e. right after
      // the success-path appendMessages has already written the transcript.
      let calls = 0;
      const origUpdateRun = store.updateRun.bind(store);
      store.updateRun = async (runId: string, updates: Partial<RunRecord>) => {
        calls++;
        if (calls === 2) throw new Error('updateRun failed');
        return origUpdateRun(runId, updates);
      };

      await assert.rejects(
        () => runtime.syncRun({ threadId: thread.id, input: { messages: [{ role: 'user', content: 'Hi' }] } }),
      );

      // Messages must be appended exactly once — the catch-block persist must be
      // a no-op because the success path already persisted (no duplicate history).
      const persisted = await store.getThread(thread.id);
      assert.equal(persisted.messages.length, 2);
      assert.equal(persisted.messages[0].type, 'user');
      assert.equal(persisted.messages[1].type, 'assistant');
    });

    it('should persist the full transcript on success even when the run never commits', async () => {
      // Regression: the success-path flush must NOT be gated on task.committed.
      // A run that finishes normally but never flips committed (here a custom
      // isSessionCommitted that always returns false; equally a system-only run)
      // must still persist its transcript, matching the pre-incremental
      // behaviour where the success path appended unconditionally — otherwise
      // the thread is silently left empty and the next run's isResume is wrong.
      const thread = await runtime.createThread();
      executor.isSessionCommitted = () => false;
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } };
        yield {
          type: 'result',
          subtype: 'success',
          usage: { input_tokens: 1, output_tokens: 1 },
        } as SDKResultMessage;
      };

      const result = await runtime.syncRun({
        threadId: thread.id,
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      assert.equal(result.status, RunStatus.Completed);

      const persisted = await store.getThread(thread.id);
      assert.equal(persisted.messages.length, 2, 'transcript must be persisted on success regardless of commit');
      assert.equal(persisted.messages[0].type, 'user');
      assert.equal(persisted.messages[1].type, 'assistant');
    });
  });

  describe('asyncRun', () => {
    it('should return queued status immediately with auto-created threadId', async () => {
      const result = await runtime.asyncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      assert(result.id.startsWith('run_'));
      assert.equal(result.object, AgentObjectType.ThreadRun);
      assert.equal(result.status, RunStatus.Queued);
      assert(result.threadId);
      assert(result.threadId.startsWith('thread_'));
    });

    it('should complete the run in the background', async () => {
      const result = await runtime.asyncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });

      await runtime.waitForPendingTasks();

      const run = await store.getRun(result.id);
      assert.equal(run.status, RunStatus.Completed);
    });

    it('should auto-create thread and append messages when threadId not provided', async () => {
      const result = await runtime.asyncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      assert(result.threadId);

      await runtime.waitForPendingTasks();

      const thread = await store.getThread(result.threadId);
      assert.equal(thread.messages.length, 2);
      assert.equal(thread.messages[0].type, 'user');
      assert.equal(thread.messages[1].type, 'assistant');
    });

    it('should pass metadata through to store and return it', async () => {
      const meta = { session: 'sess_1' };
      const result = await runtime.asyncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
        metadata: meta,
      });
      assert.deepStrictEqual(result.metadata, meta);

      await runtime.waitForPendingTasks();

      const run = await store.getRun(result.id);
      assert.deepStrictEqual(run.metadata, meta);
    });

    it('should persist the partial transcript and mark Failed when execRun throws after committing', async () => {
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } };
        throw new Error('stream terminated');
      };

      const result = await runtime.asyncRun({ input: { messages: [{ role: 'user', content: 'Hi' }] } });
      await runtime.waitForPendingTasks();

      const run = await store.getRun(result.id);
      assert.equal(run.status, RunStatus.Failed);

      const thread = await store.getThread(result.threadId!);
      assert.equal(thread.messages.length, 2);
      assert.equal(thread.messages[0].type, 'user');
      assert.equal(thread.messages[1].type, 'assistant');
    });
  });

  describe('synchronous stream compatibility', () => {
    const input: CreateRunInput = { input: { messages: [{ role: 'user', content: 'Hi' }] } };

    function checkMode(mode: 'omitted' | 'disabled' | 'declined') {
      const run = async (writer: SSEWriter) => {
        if (mode === 'omitted') return runtime.streamRun(input, writer);
        let settled = false;
        await runtime.streamRun(input, writer, {
          asyncPersistence: mode === 'declined' ? () => false : false,
          onPersistenceSettled() {
            settled = true;
          },
        });
        assert(!settled, 'a synchronous run must not settle an async queue');
      };

      it(`awaits and retries a rejected history append on the next message (${mode})`, async () => {
        const writer = new MockSSEWriter();
        const calls: string[][] = [];
        let firstFinished = false;
        const original = executor.execRun;
        executor.execRun = async function* (request, signal) {
          for await (const msg of original(request, signal)) {
            yield msg;
            assert(firstFinished, 'the executor advanced before the first write finished');
          }
        };
        store.appendMessages = async (_, messages) => {
          calls.push(messages.map(m => m.type));
          if (calls.length === 1) {
            // Release the failed append after live subscription. A timer can
            // fire between the legacy reader's initial EOF and its done check.
            const { runBuffers } = runtime as unknown as { runBuffers: Map<string, { emitter: EventEmitter }> };
            const [ buffer ] = runBuffers.values();
            if (!buffer.emitter.listenerCount('event')) {
              await new Promise<void>(resolve => buffer.emitter.once('newListener', () => resolve()));
            }
            firstFinished = true;
            throw new Error('first append failed');
          }
        };
        await run(writer);
        assert.deepStrictEqual(calls, [[ 'user', 'assistant' ], [ 'user', 'assistant', 'result' ]]);
        assert.equal(writer.events[writer.events.length - 1].event, 'done');
      });

      it(`preserves the error event if the done append fails (${mode})`, async () => {
        const writer = new MockSSEWriter();
        const append = fsSync.appendFileSync;
        let failures = 0;
        fsSync.appendFileSync = (path, data, options) => {
          if (String(data).includes('"type":"done"')) {
            failures++;
            throw new Error('terminal append failed');
          }
          return append(path, data, options);
        };
        try {
          await run(writer);
        } finally {
          fsSync.appendFileSync = append;
        }
        assert.equal(failures, 1);
        assert.deepStrictEqual(writer.events.map(e => e.event), [ 'run_created', 'assistant', 'result', 'error' ]);
        const { runId, message } = (writer.events[3].data as StreamEvent).data as { runId: string; message: string };
        assert.equal(message, 'terminal append failed');
        assert.equal((await store.getRun(runId)).status, RunStatus.Completed);
      });

      it(`does not add a second transition after a rejected completion write (${mode})`, async () => {
        const writer = new MockSSEWriter();
        const update = store.updateRun.bind(store);
        const transitions: RunStatus[] = [];
        store.updateRun = async (id, changes) => {
          if (changes.status) transitions.push(changes.status);
          if (changes.status === RunStatus.Completed) throw new Error('completion failed');
          await update(id, changes);
        };
        await run(writer);
        assert.deepStrictEqual(transitions, [ RunStatus.InProgress, RunStatus.Completed ]);
        assert.equal(writer.events[writer.events.length - 1].event, 'error');
      });
    }

    checkMode('omitted');
    checkMode('disabled');
    checkMode('declined');
  });

  describe('async stream persistence', () => {
    const input: CreateRunInput = { input: { messages: [{ role: 'user', content: 'Hi' }] } };
    const message = (id: number) => ({
      type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: String(id) }] },
    }) as SDKAssistantMessage;

    function gate() {
      let release!: () => void;
      const wait = new Promise<void>(resolve => {
        release = resolve;
      });
      return { wait, release };
    }

    it('awaits the first append, then merges subsequent writes and settles before done', async () => {
      const first = gate();
      const second = gate();
      const started = gate();
      const yielded = gate();
      let count = 0;
      executor.execRun = async function* () {
        for (let i = 0; i < 6; i++) {
          count++;
          yield message(i);
        }
        yielded.release();
      };
      const batches: AgentMessage[][] = [];
      store.appendMessages = async (_, batch) => {
        batches.push(batch);
        started.release();
        if (batches.length === 1) await first.wait;
        if (batches.length === 2) await second.wait;
      };
      const writer = new MockSSEWriter();
      let settled = 0;
      const streaming = runtime.streamRun(input, writer, {
        asyncPersistence: true,
        async onPersistenceSettled(id) {
          assert.equal((await store.getRun(id)).status, RunStatus.Completed);
          assert(!writer.events.some(e => e.event === 'done'));
          settled++;
        },
      });
      await started.wait;
      assert.equal(count, 1);
      assert.equal(writer.events[0].event, 'run_created');
      first.release();
      await yielded.wait;
      assert.equal(batches.length, 2);
      assert.equal(settled, 0);
      second.release();
      await streaming;
      assert.deepStrictEqual(batches.map(batch => batch.length), [ 2, 1, 4 ]);
      assert.deepStrictEqual(batches.flat().slice(1), Array.from({ length: 6 }, (_, i) => message(i)));
      assert.equal(settled, 1);
      assert.equal(writer.events[writer.events.length - 1]?.event, 'done');
    });

    it('bounds in-flight messages and serializes oversized items', async () => {
      for (const large of [ false, true ]) {
        const blocked = gate();
        const started = gate();
        let count = 0;
        let writes = 0;
        executor.execRun = async function* () {
          for (let i = 0; i < 70; i++) {
            count++;
            yield large && i === 1 ? { ...message(i), padding: 'x'.repeat(524288) } : message(i);
          }
        };
        store.appendMessages = async () => {
          if (++writes === 2) {
            started.release();
            await blocked.wait;
          }
        };
        const stream = runtime.streamRun(input, new MockSSEWriter(), { asyncPersistence: true });
        await started.wait;
        await setTimeout(20);
        assert.equal(count, large ? 2 : 65);
        blocked.release();
        await stream;
        assert.equal(count, 70);
      }
    });

    it('does not retry ambiguous writes and fails the run', async () => {
      const original = executor.execRun;
      for (const failAt of [ 1, 2 ]) {
        let abortedOnExit = false;
        executor.execRun = async function* (request, signal) {
          try {
            yield* original(request, signal);
          } finally {
            abortedOnExit = signal?.aborted === true;
          }
        };
        let calls = 0;
        store.appendMessages = async () => {
          if (++calls === failAt) throw new Error('ambiguous append');
        };
        let runId = '';
        const writer = new MockSSEWriter();
        await runtime.streamRun(input, writer, {
          asyncPersistence: true,
          onPersistenceSettled(id) {
            runId = id;
          },
        });
        assert.equal(calls, failAt);
        if (failAt === 1) assert(abortedOnExit, 'notify the executor before closing its iterator');
        assert.equal((await store.getRun(runId)).status, RunStatus.Failed);
        assert.equal(writer.events[writer.events.length - 1]?.event, 'error');
      }
    });

    it('keeps uncommitted failure history empty and forces it only on success', async () => {
      executor.isSessionCommitted = () => false;
      const batches: AgentMessage[][] = [];
      store.appendMessages = async (_, batch) => {
        batches.push(batch);
      };
      executor.execRun = async function* () {
        yield message(1);
        throw new Error('executor failed');
      };
      await runtime.streamRun(input, new MockSSEWriter(), { asyncPersistence: true });
      assert.equal(batches.length, 0);
      executor.execRun = async function* () {
        yield message(2);
      };
      await runtime.streamRun(input, new MockSSEWriter(), { asyncPersistence: true });
      assert.equal(batches.length, 1);
      assert.deepStrictEqual(batches[0].slice(1), [ message(2) ]);
    });

    it('waits for outstanding writes on cancellation and shutdown', async () => {
      for (const shutdown of [ false, true ]) {
        const blocked = gate();
        const started = gate();
        const writer = new MockSSEWriter();
        let calls = 0;
        let runId = '';
        store.appendMessages = async () => {
          if (++calls === 2) {
            started.release();
            await blocked.wait;
          }
        };
        let settled = 0;
        const streaming = runtime.streamRun(input, writer, {
          asyncPersistence(id) {
            runId = id;
            return true;
          },
          onPersistenceSettled() {
            settled++;
          },
        });
        await started.wait;
        const stopping = shutdown ? runtime.destroy() : runtime.cancelRun(runId);
        await setTimeout(10);
        assert.equal(settled, 0);
        blocked.release();
        await Promise.all([ streaming, stopping ]);
        assert.equal(settled, 1);
        assert.equal((await store.getRun(runId)).status, RunStatus.Cancelled);
        assert.equal(writer.events[writer.events.length - 1]?.event, 'error');
      }
    });

    it('stops waiting for a commit before settling a run cancelled during startup', async () => {
      const original = fs.appendFile;
      const started = gate();
      const blocked = gate();
      const settling = gate();
      const released = gate();
      let runId = '';
      let executed = false;
      executor.execRun = async function* () {
        executed = true;
        yield message(1);
      };
      const owner = new AgentRuntime({
        executor, store, logger: console as unknown as AgentRuntimeOptions['logger'], cancelCommitTimeoutMs: 150,
      });
      fs.appendFile = async (path, data, options) => {
        started.release();
        await blocked.wait;
        await original(path, data, options);
      };
      try {
        const stream = owner.streamRun(input, new MockSSEWriter(), {
          asyncPersistence(id) {
            runId = id;
            return true;
          },
          async onPersistenceSettled() {
            settling.release();
            await released.wait;
          },
        });
        await started.wait;
        let finished = false;
        const cancel = owner.cancelRun(runId).finally(() => {
          finished = true;
        });
        await waitForRunStatus(store, runId, RunStatus.Cancelling);
        blocked.release();
        await settling.wait;
        await setTimeout(200);
        const returnedEarly = finished;
        released.release();
        const [ result ] = await Promise.all([ cancel, stream ]);
        assert(!returnedEarly);
        assert(!executed);
        assert.equal(result.status, RunStatus.Cancelled);
      } finally {
        blocked.release();
        released.release();
        fs.appendFile = original;
        await owner.destroy();
      }
    });

    it('rejects settlement waits on the same task but allows status reads', async () => {
      const errors: unknown[] = [];
      let status: RunStatus | undefined;
      await runtime.streamRun(input, new MockSSEWriter(), {
        asyncPersistence: true,
        async onPersistenceSettled(id) {
          status = (await runtime.getRun(id)).status;
          for (const wait of [
            () => runtime.waitForPendingTasks(),
            () => runtime.getRunStream(id, new MockSSEWriter()),
            () => runtime.cancelRun(id),
            () => runtime.destroy(),
          ]) {
            try {
              await wait();
            } catch (error) {
              errors.push(error);
            }
          }
        },
      });
      assert.equal(status, RunStatus.Completed);
      assert.equal(errors.length, 4);
      for (const error of errors) assert(error instanceof AgentConflictError);
      await runtime.waitForPendingTasks();
    });

    it('keeps the file private until settlement, including during a live reconnect', async () => {
      const other = new AgentRuntime({ executor, store, logger: console as unknown as AgentRuntimeOptions['logger'] });
      const settling = gate();
      const released = gate();
      const writer = new MockSSEWriter();
      let runId = '';
      const stream = runtime.streamRun(input, writer, {
        asyncPersistence: true,
        async onPersistenceSettled(id) {
          runId = id;
          settling.release();
          await released.wait;
        },
      });
      try {
        await settling.wait;
        await assert.rejects(other.getRunStream(runId, new MockSSEWriter()), AgentNotFoundError);
        const live = new MockSSEWriter();
        const reconnect = runtime.getRunStream(runId, live);
        released.release();
        await Promise.all([ stream, reconnect ]);
        const replay = new MockSSEWriter();
        await other.getRunStream(runId, replay);
        assert.deepStrictEqual(live.events, writer.events);
        assert.deepStrictEqual(replay.events, writer.events);
      } finally {
        released.release();
        await stream;
      }
    });

    it('refuses file replay if an unconfirmed append cannot be rolled back', async () => {
      const original = fs.appendFile;
      const truncate = fs.truncate;
      const unlink = fs.unlink;
      let duringCleanup: unknown;
      let runId = '';
      fs.appendFile = async (path, data, options) => {
        await original(path, data, options);
        if (String(data).includes('"type":"assistant"')) throw new Error('ambiguous append');
      };
      fs.truncate = async () => {
        throw new Error('rollback failed');
      };
      fs.unlink = async path => {
        await unlink(path);
        // The pending file is already gone but the owner still has a buffer.
        try {
          await runtime.getRunStream(runId, new MockSSEWriter());
        } catch (error) {
          duringCleanup = error;
        }
      };
      try {
        const writer = new MockSSEWriter();
        await runtime.streamRun(input, writer, {
          asyncPersistence: true,
          onPersistenceSettled(id) {
            runId = id;
          },
        });
        await runtime.waitForPendingTasks();
        assert.deepStrictEqual(writer.events.map(e => e.event), [ 'run_created' ]);
        await assert.rejects(runtime.getRunStream(runId, new MockSSEWriter()), AgentNotFoundError);
      } finally {
        fs.unlink = unlink;
        fs.truncate = truncate;
        fs.appendFile = original;
      }
      assert(duringCleanup instanceof AgentNotFoundError);
    });

    it('stops the watchdog before draining an uncommitted executor', async () => {
      const original = fs.appendFile;
      const blocked = gate();
      const exited = gate();
      executor.isSessionCommitted = () => false;
      executor.execRun = async function* () {
        yield message(1);
        exited.release();
      };
      const owner = new AgentRuntime({
        executor, store, logger: console as unknown as AgentRuntimeOptions['logger'], cancelCommitTimeoutMs: 150,
      });
      let runId = '';
      fs.appendFile = async (path, data, options) => {
        if (String(data).includes('"type":"assistant"')) await blocked.wait;
        await original(path, data, options);
      };
      try {
        const stream = owner.streamRun(input, new MockSSEWriter(), {
          asyncPersistence(id) {
            runId = id;
            return true;
          },
        });
        await exited.wait;
        const cancel = owner.cancelRun(runId);
        await waitForRunStatus(store, runId, RunStatus.Cancelling);
        await setTimeout(200);
        blocked.release();
        const [ result ] = await Promise.all([ cancel, stream ]);
        assert.equal(result.status, RunStatus.Cancelled);
      } finally {
        blocked.release();
        fs.appendFile = original;
        await owner.destroy();
      }
    });

    it('delivers a confirmed terminal event if publishing the replay file fails', async () => {
      const original = fs.rename;
      fs.rename = async () => {
        throw new Error('cannot publish');
      };
      try {
        const writer = new MockSSEWriter();
        await runtime.streamRun(input, writer, { asyncPersistence: true });
        const { runId } = (writer.events[0].data as StreamEvent).data as { runId: string };
        await runtime.waitForPendingTasks();
        assert.equal(writer.events[writer.events.length - 1].event, 'done');
        assert.equal((await store.getRun(runId)).status, RunStatus.Completed);
        await assert.rejects(runtime.getRunStream(runId, new MockSSEWriter()), AgentNotFoundError);
      } finally {
        fs.rename = original;
      }
    });

    it('prevents two settlement callbacks from waiting on each other', async () => {
      const both = gate();
      const ids: string[] = [];
      const errors: unknown[] = [];
      const run = () => runtime.streamRun({ input: { messages: [] } }, new MockSSEWriter(), {
        asyncPersistence: true,
        async onPersistenceSettled(id) {
          ids.push(id);
          if (ids.length === 2) both.release();
          await both.wait;
          try {
            await runtime.getRunStream(ids.find(other => other !== id)!, new MockSSEWriter());
          } catch (error) {
            errors.push(error);
          }
        },
      });
      await Promise.all([ run(), run() ]);
      assert.equal(errors.length, 2);
      for (const error of errors) assert(error instanceof AgentConflictError);
    });

    it('observes a commit before a large event waits for disk', async () => {
      const started = gate();
      const blocked = gate();
      const original = fs.appendFile;
      let checked = false;
      executor.isSessionCommitted = () => {
        checked = true;
        return true;
      };
      executor.execRun = async function* () {
        yield { ...message(0), padding: 'x'.repeat(524288) };
      };
      fs.appendFile = async (path, data, options) => {
        if (String(data).length > 524288) {
          started.release();
          await blocked.wait;
        }
        await original(path, data, options);
      };
      try {
        const stream = runtime.streamRun(input, new MockSSEWriter(), { asyncPersistence: true });
        await started.wait;
        assert(checked);
        blocked.release();
        await stream;
      } finally {
        blocked.release();
        fs.appendFile = original;
      }
    });

    it('records a failed history append even if cancellation was already requested', async () => {
      for (const failAt of [ 1, 2 ]) {
        const started = gate();
        const blocked = gate();
        let calls = 0;
        let runId = '';
        store.appendMessages = async () => {
          if (++calls !== failAt) return;
          started.release();
          await blocked.wait;
          throw new Error('append failed during cancellation');
        };
        const stream = runtime.streamRun(input, new MockSSEWriter(), {
          asyncPersistence(id) {
            runId = id;
            return true;
          },
        });
        await started.wait;
        const cancelling = runtime.cancelRun(runId);
        await waitForRunStatus(store, runId, RunStatus.Cancelling);
        blocked.release();
        const cancelled = await cancelling;
        await stream;
        assert.equal(cancelled.status, RunStatus.Failed);
        assert.equal((await store.getRun(runId)).lastError?.message, 'append failed during cancellation');
      }
    });

    it('publishes a written terminal event even when the settlement callback rejects', async () => {
      let runId = '';
      const writer = new MockSSEWriter();
      await runtime.streamRun(input, writer, {
        asyncPersistence: true,
        async onPersistenceSettled(id) {
          runId = id;
          throw new Error('callback failed');
        },
      });
      const replay = new MockSSEWriter();
      await runtime.getRunStream(runId, replay);
      assert.equal(writer.events[writer.events.length - 1].event, 'done');
      assert.deepStrictEqual(replay.events, writer.events);
    });

    it('replays only confirmed events and catches up after disconnect without duplicates', async () => {
      const original = fs.appendFile;
      const blocked = gate();
      const started = gate();
      let runId = '';
      let writes = 0;
      fs.appendFile = async (path, data, options) => {
        await original(path, data, options);
        if (++writes === 2) {
          started.release();
          await blocked.wait;
        }
      };
      try {
        const initial = new MockSSEWriter();
        const stream = runtime.streamRun(input, initial, {
          asyncPersistence(id) {
            runId = id;
            return true;
          },
        });
        await started.wait;
        initial.simulateClose();
        const next = new MockSSEWriter();
        const resumed = runtime.getRunStream(runId, next, 1);
        await setTimeout(10);
        assert.equal(next.events.length, 0);
        const full = new MockSSEWriter();
        const replay = runtime.getRunStream(runId, full);
        blocked.release();
        await Promise.all([ stream, resumed, replay ]);
        const seqs = (writer: MockSSEWriter) => writer.events.map(e => (e.data as StreamEvent).seq);
        assert.deepStrictEqual(seqs(initial), [ 1 ]);
        assert.deepStrictEqual(seqs(next), [ 2, 3, 4 ]);
        assert.deepStrictEqual(seqs(full), [ 1, 2, 3, 4 ]);
        assert.deepStrictEqual(full.events.slice(1), next.events);
      } finally {
        blocked.release();
        fs.appendFile = original;
      }
    });

    it('saves the committed tail exactly once if its event append fails under backpressure', async () => {
      const original = fs.appendFile;
      const batches: AgentMessage[][] = [];
      let runId = '';
      const large = { ...message(2), padding: 'x'.repeat(524288) };
      executor.execRun = async function* () {
        yield message(1);
        yield large;
        yield message(3);
      };
      store.appendMessages = async (_, batch) => {
        batches.push(batch);
      };
      fs.appendFile = async (path, data, options) => {
        if (String(data).length > 524288) throw new Error('event disk full');
        await original(path, data, options);
      };
      try {
        const writer = new MockSSEWriter();
        await runtime.streamRun(input, writer, {
          asyncPersistence: true,
          onPersistenceSettled(id) {
            runId = id;
          },
        });
        assert.equal((await store.getRun(runId)).status, RunStatus.Failed);
        assert.deepStrictEqual(writer.events.map(e => e.event), [ 'run_created', 'assistant' ]);
        assert.deepStrictEqual(batches.map(batch => batch.length), [ 2, 1 ]);
        assert.deepStrictEqual(batches[1][0], large);
      } finally {
        fs.appendFile = original;
      }
    });

    it('does not publish a failed event batch or change a completed run if done fails', async () => {
      const original = fs.appendFile;
      try {
        for (const failType of [ 'run_created', 'assistant', 'done' ]) {
          let runId = '';
          let settled = 0;
          fs.appendFile = async (path, data, options) => {
            await original(path, data, options);
            if (JSON.parse(String(data).split('\n')[0]).type === failType) throw new Error('disk error');
          };
          const writer = new MockSSEWriter();
          await runtime.streamRun(input, writer, {
            asyncPersistence: true,
            onPersistenceSettled(id) {
              runId = id;
              settled++;
            },
          });
          assert.equal(settled, 1);
          assert.equal((await store.getRun(runId)).status, failType === 'done' ? RunStatus.Completed : RunStatus.Failed);
          assert(!writer.events.some(e => e.event === 'done' || e.event === failType));
          const replay = new MockSSEWriter();
          await runtime.getRunStream(runId, replay);
          assert.deepStrictEqual(replay.events, writer.events);
        }
      } finally {
        fs.appendFile = original;
      }
    });
  });

  describe('streamRun', () => {
    it('should emit StreamEvent sequence: run_created, message events, done', async () => {
      const writer = new MockSSEWriter();
      await runtime.streamRun({ input: { messages: [{ role: 'user', content: 'Hi' }] } }, writer);

      const eventTypes = writer.events.map(e => e.event);
      assert(eventTypes.includes('run_created'), 'should have run_created event');
      assert(eventTypes.includes('done'), 'should have done event');
      assert(writer.closed, 'writer should be closed');

      // Verify order: run_created comes first, done comes last
      const createdIdx = eventTypes.indexOf('run_created');
      const doneIdx = eventTypes.indexOf('done');
      assert(createdIdx === 0, 'run_created should be first');
      assert(doneIdx === eventTypes.length - 1, 'done should be last');

      // Verify StreamEvent format: { seq, type, data, ts }
      for (const ev of writer.events) {
        const streamEvent = ev.data as StreamEvent;
        assert(typeof streamEvent.seq === 'number', 'seq should be a number');
        assert(typeof streamEvent.type === 'string', 'type should be a string');
        assert(typeof streamEvent.ts === 'number', 'ts should be a number');
        assert('data' in streamEvent, 'should have data field');
      }

      // Verify sequential seq numbers
      const seqs = writer.events.map(e => (e.data as StreamEvent).seq);
      for (let i = 1; i < seqs.length; i++) {
        assert(seqs[i] === seqs[i - 1] + 1, `seq should be sequential: ${seqs[i]} after ${seqs[i - 1]}`);
      }

      // Verify run_created data has runId and threadId
      const runCreatedEvent = writer.events[0].data as StreamEvent;
      assert((runCreatedEvent.data as any).runId, 'run_created should have runId');
      assert((runCreatedEvent.data as any).threadId, 'run_created should have threadId');

      // Verify messages persisted to thread
      const threadId = (runCreatedEvent.data as any).threadId;
      const thread = await runtime.getThread(threadId);
      assert.equal(thread.messages.length, 2);
      assert.equal(thread.messages[0].type, 'user');
      assert.equal(thread.messages[1].type, 'assistant');
    });

    it('should continue background execution on client disconnect', async () => {
      let resolveYielded!: () => void;
      const yieldedPromise = new Promise<void>(r => {
        resolveYielded = r;
      });

      executor.execRun = async function* (
        _input: CreateRunInput,
        signal?: AbortSignal,
      ): AsyncGenerator<AgentMessage> {
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'start' }] } };
        resolveYielded();
        // Simulate more work after client disconnects
        await setTimeout(50);
        if (!signal?.aborted) {
          yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: ' end' }] } };
        }
      };

      const writer = new MockSSEWriter();
      const streamPromise = runtime.streamRun(
        { input: { messages: [{ role: 'user', content: 'Hi' }] } },
        writer,
      );

      // Wait for first chunk to be yielded, then give the writer time to receive it
      await yieldedPromise;
      await setTimeout(50);
      writer.simulateClose();
      await streamPromise;

      // Writer should have received at least run_created before disconnect
      assert(writer.events.length >= 1, 'should have at least run_created event');

      // Background task should complete — wait for it
      await runtime.waitForPendingTasks();

      // Verify the run completed in the store (not cancelled)
      const runCreatedEvent = writer.events[0].data as StreamEvent;
      const runId = (runCreatedEvent.data as any).runId;
      const run = await runtime.getRun(runId);
      assert.equal(run.status, RunStatus.Completed, 'run should complete despite client disconnect');
    });

    it('should forward SDK message types as event types', async () => {
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        yield { type: 'system', subtype: 'init', session_id: 'sess-1' };
        yield { type: 'stream_event', event: { type: 'content_block_delta' } };
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] } };
      };

      const writer = new MockSSEWriter();
      await runtime.streamRun({ input: { messages: [{ role: 'user', content: 'Hi' }] } }, writer);

      const eventTypes = writer.events.map(e => e.event);
      assert(eventTypes.includes('system'), 'should forward system event');
      assert(eventTypes.includes('stream_event'), 'should forward stream_event');
      assert(eventTypes.includes('assistant'), 'should forward assistant event');
    });

    it('should forward thinking_tokens without persisting them', async () => {
      const thinkingTokens: AgentMessage = {
        type: 'system',
        subtype: 'thinking_tokens',
        estimated_tokens: 1,
        estimated_tokens_delta: 1,
      };
      const assistant: SDKAssistantMessage = {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'complete reasoning' },
            { type: 'text', text: 'Hello' },
          ],
        },
      };
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        yield { type: 'system', subtype: 'init', session_id: 'sess-1' };
        yield thinkingTokens;
        yield assistant;
      };

      const writer = new MockSSEWriter();
      await runtime.streamRun({ input: { messages: [{ role: 'user', content: 'Hi' }] } }, writer);

      const thinkingEvent = writer.events.find(event => {
        if (event.event !== 'system') return false;
        const streamEvent = event.data as StreamEvent;
        return (streamEvent.data as AgentMessage).subtype === 'thinking_tokens';
      });
      assert.ok(thinkingEvent, 'should forward thinking_tokens over SSE');
      assert.deepStrictEqual((thinkingEvent.data as StreamEvent).data, thinkingTokens);

      const runCreated = writer.events[0].data as StreamEvent;
      const threadId = (runCreated.data as { threadId: string }).threadId;
      const thread = await runtime.getThread(threadId);
      assert.equal(
        thread.messages.some(message =>
          message.type === 'system' && message.subtype === 'thinking_tokens',
        ),
        false,
      );
      const persistedAssistant = thread.messages.find(
        (message): message is SDKAssistantMessage => message.type === 'assistant',
      );
      assert.ok(persistedAssistant);
      assert.deepStrictEqual(persistedAssistant.message, assistant.message);
    });

    it('should pass through SDK message directly as event data', async () => {
      const sdkMsg: AgentMessage = {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'raw hello' }] },
      };
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        yield sdkMsg;
      };

      const writer = new MockSSEWriter();
      await runtime.streamRun({ input: { messages: [{ role: 'user', content: 'Hi' }] } }, writer);

      const assistantEvent = writer.events.find(e => e.event === 'assistant');
      assert.ok(assistantEvent);
      const streamEvent = assistantEvent.data as StreamEvent;
      assert.deepStrictEqual(streamEvent.data, sdkMsg, 'should pass SDK message directly as data');
    });

    it('should use "message" as default event type when type is not set', async () => {
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        yield { type: '', message: { content: 'Hello' } } as unknown as AgentMessage;
      };

      const writer = new MockSSEWriter();
      await runtime.streamRun({ input: { messages: [{ role: 'user', content: 'Hi' }] } }, writer);

      const eventTypes = writer.events.map(e => e.event);
      assert(eventTypes.includes('message'), 'should fallback to "message" for empty type');
    });

    it('should emit error event when execRun throws', async () => {
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        throw new Error('model unavailable');
      };

      const writer = new MockSSEWriter();
      await runtime.streamRun({ input: { messages: [{ role: 'user', content: 'Hi' }] } }, writer);

      const errorEvent = writer.events.find(e => e.event === 'error');
      assert.ok(errorEvent, 'should have error event');
      const streamEvent = errorEvent.data as StreamEvent;
      assert.equal((streamEvent.data as any).message, 'model unavailable');
      assert(writer.closed);

      // Verify run is marked as failed in store
      const runCreatedEvent = writer.events[0].data as StreamEvent;
      const runId = (runCreatedEvent.data as any).runId;
      const run = await runtime.getRun(runId);
      assert.equal(run.status, RunStatus.Failed);
    });

    it('should persist the partial transcript when execRun throws after committing', async () => {
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } };
        throw new Error('stream terminated');
      };

      const writer = new MockSSEWriter();
      await runtime.streamRun({ input: { messages: [{ role: 'user', content: 'Hi' }] } }, writer);

      const runCreatedEvent = writer.events[0].data as StreamEvent;
      const runId = (runCreatedEvent.data as any).runId;
      const threadId = (runCreatedEvent.data as any).threadId;

      const run = await runtime.getRun(runId);
      assert.equal(run.status, RunStatus.Failed);

      // The failed turn must not vanish from thread history.
      const thread = await runtime.getThread(threadId);
      assert.equal(thread.messages.length, 2);
      assert.equal(thread.messages[0].type, 'user');
      assert.equal(thread.messages[1].type, 'assistant');
    });

    it('should persist usage to store on completion', async () => {
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        yield { type: 'assistant', message: { content: 'Hi' } };
        yield {
          type: 'result',
          subtype: 'success',
          usage: { input_tokens: 10, output_tokens: 8 },
        } as SDKResultMessage;
      };

      const writer = new MockSSEWriter();
      await runtime.streamRun({ input: { messages: [{ role: 'user', content: 'Hi' }] } }, writer);

      const runCreatedEvent = writer.events[0].data as StreamEvent;
      const runId = (runCreatedEvent.data as any).runId;
      const run = await runtime.getRun(runId);
      assert.equal(run.status, RunStatus.Completed);
      assert.equal(run.usage!.promptTokens, 10);
      assert.equal(run.usage!.completionTokens, 8);
      assert.equal(run.usage!.totalTokens, 18);
    });
  });

  describe('getRunStream', () => {
    it('should replay all events on reconnect with lastSeq=0', async () => {
      const writer1 = new MockSSEWriter();
      await runtime.streamRun({ input: { messages: [{ role: 'user', content: 'Hi' }] } }, writer1);

      // Get runId from the first event
      const runCreatedEvent = writer1.events[0].data as StreamEvent;
      const runId = (runCreatedEvent.data as any).runId;

      // Reconnect and get all events
      const writer2 = new MockSSEWriter();
      await runtime.getRunStream(runId, writer2, 0);

      // Should get the same events
      assert.equal(writer2.events.length, writer1.events.length);
      for (let i = 0; i < writer1.events.length; i++) {
        const se1 = writer1.events[i].data as StreamEvent;
        const se2 = writer2.events[i].data as StreamEvent;
        assert.equal(se1.seq, se2.seq);
        assert.equal(se1.type, se2.type);
      }
    });

    it('should replay only events after lastSeq', async () => {
      const writer1 = new MockSSEWriter();
      await runtime.streamRun({ input: { messages: [{ role: 'user', content: 'Hi' }] } }, writer1);

      const runCreatedEvent = writer1.events[0].data as StreamEvent;
      const runId = (runCreatedEvent.data as any).runId;
      const totalEvents = writer1.events.length;

      // Reconnect from seq 2 (skip first 2 events)
      const writer2 = new MockSSEWriter();
      await runtime.getRunStream(runId, writer2, 2);

      assert.equal(writer2.events.length, totalEvents - 2);
      const firstReplayedSeq = (writer2.events[0].data as StreamEvent).seq;
      assert.equal(firstReplayedSeq, 3);
    });

    it('should throw AgentNotFoundError for unknown runId', async () => {
      const writer = new MockSSEWriter();
      await assert.rejects(
        () => runtime.getRunStream('run_nonexistent', writer),
        (err: unknown) => {
          assert(err instanceof AgentNotFoundError);
          return true;
        },
      );
    });

    it('should stream real-time events during reconnect to running task', async () => {
      let resolveExec!: () => void;
      const execPromise = new Promise<void>(r => {
        resolveExec = r;
      });

      executor.execRun = async function* (
        _input: CreateRunInput,
        signal?: AbortSignal,
      ): AsyncGenerator<AgentMessage> {
        yield { type: 'assistant', message: { content: 'chunk1' } };
        // Wait for reconnect to happen
        await execPromise;
        if (!signal?.aborted) {
          yield { type: 'assistant', message: { content: 'chunk2' } };
        }
      };

      // Start streaming and disconnect immediately after first events
      const writer1 = new MockSSEWriter();
      const streamPromise = runtime.streamRun(
        { input: { messages: [{ role: 'user', content: 'Hi' }] } },
        writer1,
      );

      // Wait a bit for the first chunk to be buffered
      await setTimeout(50);
      writer1.simulateClose();
      await streamPromise;

      const runId = ((writer1.events[0].data as StreamEvent).data as any).runId;

      // Reconnect — should get replayed events then real-time
      const writer2 = new MockSSEWriter();
      const reconnectPromise = runtime.getRunStream(runId, writer2, 0);

      // Let the background task continue
      await setTimeout(20);
      resolveExec();

      await runtime.waitForPendingTasks();
      // Give streamEventsToWriter time to process the final events
      await setTimeout(20);

      // Close writer2 to end reconnect
      writer2.simulateClose();
      await reconnectPromise;

      // writer2 should have received all events including chunk2 and done
      const eventTypes = writer2.events.map(e => e.event);
      assert(eventTypes.includes('done'), 'reconnected stream should receive done event');
    });
  });

  describe('getRun', () => {
    it('should get a run by id', async () => {
      const syncResult = await runtime.syncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });

      const result = await runtime.getRun(syncResult.id);
      assert.equal(result.id, syncResult.id);
      assert.equal(result.object, AgentObjectType.ThreadRun);
      assert.equal(result.status, RunStatus.Completed);
      assert(typeof result.createdAt === 'number');
    });

    it('should return metadata from getRun', async () => {
      const meta = { source: 'api' };
      const syncResult = await runtime.syncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
        metadata: meta,
      });

      const result = await runtime.getRun(syncResult.id);
      assert.deepStrictEqual(result.metadata, meta);
    });
  });

  describe('getLatestRunId', () => {
    it('should resolve the most recent run id for a thread', async () => {
      const created = await runtime.createThread();
      const run = await runtime.syncRun({
        threadId: created.id,
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });

      // latestRunId is recorded in the background; drain before asserting.
      await store.awaitPendingWrites();
      const result = await runtime.getLatestRunId(created.id);
      assert.deepStrictEqual(result, { threadId: created.id, runId: run.id });
    });

    it('should return runId null for a thread with no run', async () => {
      const created = await runtime.createThread();
      const result = await runtime.getLatestRunId(created.id);
      assert.deepStrictEqual(result, { threadId: created.id, runId: null });
    });

    it('should reject for a non-existent thread', async () => {
      await assert.rejects(() => runtime.getLatestRunId('thread_non_existent'));
    });
  });

  describe('cancelRun', () => {
    it('should cancel a run', async () => {
      executor.execRun = createSlowExecRun([
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'start' }] } },
      ]);

      const result = await runtime.asyncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });

      await waitForRunStatus(store, result.id, RunStatus.InProgress);

      const cancelResult = await runtime.cancelRun(result.id);
      assert.equal(cancelResult.id, result.id);
      assert.equal(cancelResult.object, AgentObjectType.ThreadRun);
      assert.equal(cancelResult.status, RunStatus.Cancelled);

      const run = await store.getRun(result.id);
      assert.equal(run.status, RunStatus.Cancelled);
      assert(run.cancelledAt);
    });

    it('should write cancelling then cancelled to store', async () => {
      executor.execRun = createSlowExecRun([
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'start' }] } },
      ]);

      const statusHistory: string[] = [];
      const origUpdateRun = store.updateRun.bind(store);
      store.updateRun = async (runId: string, updates: Partial<RunRecord>) => {
        if (updates.status) {
          statusHistory.push(updates.status);
        }
        return origUpdateRun(runId, updates);
      };

      const asyncResult = await runtime.asyncRun({
        input: { messages: [{ role: 'user', content: 'Hello' }] },
      });

      await waitForRunStatus(store, asyncResult.id, RunStatus.InProgress);
      statusHistory.length = 0;

      await runtime.cancelRun(asyncResult.id);

      const cancellingIdx = statusHistory.indexOf(RunStatus.Cancelling);
      const cancelledIdx = statusHistory.indexOf(RunStatus.Cancelled);
      assert(cancellingIdx >= 0, 'cancelling should have been written');
      assert(cancelledIdx > cancellingIdx, 'cancelled should come after cancelling');
    });

    it('should throw AgentConflictError when cancelling a completed run', async () => {
      const result = await runtime.syncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      assert.equal(result.status, RunStatus.Completed);

      await assert.rejects(
        () => runtime.cancelRun(result.id),
        (err: unknown) => {
          assert(err instanceof AgentConflictError);
          return true;
        },
      );
    });

    it('should not overwrite cancelling status with completed (cross-worker scenario)', async () => {
      const resolveRef: { resolve?: () => void } = {};
      executor.execRun = createBlockingExecRun(resolveRef, [
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
        {
          type: 'result',
          subtype: 'success',
          usage: { input_tokens: 1, output_tokens: 1 },
        } as SDKResultMessage,
      ]);

      const result = await runtime.asyncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });

      await waitForRunStatus(store, result.id, RunStatus.InProgress);

      await store.updateRun(result.id, { status: RunStatus.Cancelling });

      resolveRef.resolve!();
      await runtime.waitForPendingTasks();

      const run = await store.getRun(result.id);
      assert.equal(run.status, RunStatus.Cancelling);
    });

    it('should hold until the executor commits before aborting and persisting', async () => {
      // Simulates the Claude Code SDK startup window: the executor emits a
      // non-committing `system/init` right away and then a committing
      // `assistant` message later. cancelRun is called in between and must
      // wait for the assistant chunk before it aborts, otherwise it would
      // persist a user message against a session file that does not yet
      // exist on disk.
      let resolveGate!: () => void;
      const gate = new Promise<void>(r => { resolveGate = r; });
      executor.execRun = async function* (_input: CreateRunInput, signal?: AbortSignal): AsyncGenerator<AgentMessage> {
        yield { type: 'system', subtype: 'init' } as AgentMessage;
        await gate;
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'now committed' }] } };
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      };

      const thread = await runtime.createThread();
      const result = await runtime.asyncRun({
        threadId: thread.id,
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      await waitForRunStatus(store, result.id, RunStatus.InProgress);

      // Give the executor time to yield the first system message; the task
      // must still be considered uncommitted because type === 'system'.
      await setTimeout(30);

      const cancelPromise = runtime.cancelRun(result.id);
      let cancelResolved = false;
      cancelPromise.then(() => { cancelResolved = true; }, () => { cancelResolved = true; });

      // Hold for a bit — cancel should not resolve while we are blocked in
      // the gate, because no committing message has been yielded yet.
      await setTimeout(100);
      assert.equal(cancelResolved, false, 'cancelRun must block until executor commits');

      // Release the gate so the executor yields a non-system message.
      resolveGate();
      const cancelled = await cancelPromise;
      assert.equal(cancelled.status, RunStatus.Cancelled);

      // Thread should contain both the user input and the partial assistant
      // reply — i.e. it is in sync with what the SDK jsonl would contain.
      const updated = await runtime.getThread(thread.id);
      assert.equal(updated.messages.length, 2);
      assert.equal(updated.messages[0].type, 'user');
      assert.equal(updated.messages[1].type, 'assistant');
    });

    it('should fail the run and leave the thread empty when cancel waits past the commit timeout', async () => {
      // Rebuild the runtime with a short commit timeout so the watchdog
      // fires before the blocking executor ever yields.
      await runtime.destroy();
      const resolveRef: { resolve?: () => void } = {};
      executor.execRun = createBlockingExecRun(resolveRef, []);
      runtime = new AgentRuntime({
        executor,
        store,
        logger: { info() { /* noop */ }, error() { /* noop */ } } as unknown as AgentRuntimeOptions['logger'],
        cancelCommitTimeoutMs: 50,
      });

      const thread = await runtime.createThread();
      const result = await runtime.asyncRun({
        threadId: thread.id,
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      await waitForRunStatus(store, result.id, RunStatus.InProgress);

      await assert.rejects(
        () => runtime.cancelRun(result.id),
        (err: unknown) => {
          assert(err instanceof AgentTimeoutError, `expected AgentTimeoutError, got ${err}`);
          return true;
        },
      );

      const persisted = await store.getRun(result.id);
      assert.equal(persisted.status, RunStatus.Failed);

      const updated = await runtime.getThread(thread.id);
      assert.equal(updated.messages.length, 0, 'thread must stay empty when executor never committed');

      // Unblock the executor so runtime.destroy() in afterEach completes cleanly.
      resolveRef.resolve?.();
    });

    it('should not overwrite watchdog-set Failed with Completed when executor finishes naturally without committing', async () => {
      // Regression test for a TOCTOU race on the commit-timeout path:
      //   1. cancelRun's watchdog fires at cancelCommitTimeoutMs and writes Failed.
      //   2. The executor does not listen to the abort signal and finishes
      //      naturally (no committing message ever yielded).
      //   3. asyncRun's IIFE then enters its post-loop status check; without
      //      the Failed/Expired guard it would fall through to rb.complete()
      //      and overwrite the watchdog-set Failed with Completed.
      await runtime.destroy();
      let resolveGate!: () => void;
      const gate = new Promise<void>(r => { resolveGate = r; });
      executor = {
        async* execRun(): AsyncGenerator<AgentMessage> {
          yield { type: 'system', subtype: 'init' } as AgentMessage;
          // Intentionally does NOT listen to the abort signal — simulates an
          // executor that keeps running to natural completion after the
          // runtime has already declared the run Failed.
          await gate;
        },
      };
      runtime = new AgentRuntime({
        executor,
        store,
        logger: { info() { /* noop */ }, error() { /* noop */ } } as unknown as AgentRuntimeOptions['logger'],
        cancelCommitTimeoutMs: 50,
      });

      const thread = await runtime.createThread();
      const result = await runtime.asyncRun({
        threadId: thread.id,
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      await waitForRunStatus(store, result.id, RunStatus.InProgress);

      const cancelPromise = runtime.cancelRun(result.id);

      // Wait well past the 50ms watchdog so Failed has definitely been
      // written, then release the gate to let the executor finish naturally.
      await setTimeout(150);
      resolveGate();

      await assert.rejects(
        cancelPromise,
        (err: unknown) => {
          assert(err instanceof AgentTimeoutError, `expected AgentTimeoutError, got ${err}`);
          return true;
        },
      );

      const persisted = await store.getRun(result.id);
      assert.equal(
        persisted.status,
        RunStatus.Failed,
        'watchdog-set Failed must not be overwritten by post-loop rb.complete',
      );

      const updated = await runtime.getThread(thread.id);
      assert.equal(updated.messages.length, 0, 'thread must stay empty when executor never committed');
    });

    it('should not hold cancelRun when the executor has already committed', async () => {
      executor.execRun = createSlowExecRun([
        { type: 'system', subtype: 'init' } as AgentMessage,
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'committed' }] } },
      ]);

      const result = await runtime.asyncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      await waitForRunStatus(store, result.id, RunStatus.InProgress);
      // Wait long enough for the assistant chunk to land and mark committed.
      await setTimeout(50);

      const start = Date.now();
      const cancelled = await runtime.cancelRun(result.id);
      const elapsed = Date.now() - start;
      assert.equal(cancelled.status, RunStatus.Cancelled);
      assert(elapsed < 1000, `cancelRun should return quickly when already committed, took ${elapsed}ms`);
    });

    it('should consult a custom isSessionCommitted hook instead of the default heuristic', async () => {
      // The executor yields three assistant messages; the hook treats only
      // the third as committing. cancelRun must wait for the third.
      const decisions: Array<{ text: string; committed: boolean }> = [];
      let resolveGate!: () => void;
      const gate = new Promise<void>(r => { resolveGate = r; });
      executor.execRun = async function* (_input: CreateRunInput, signal?: AbortSignal): AsyncGenerator<AgentMessage> {
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'first' }] } };
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'second' }] } };
        await gate;
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'committed' }] } };
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      };
      executor.isSessionCommitted = (msg: AgentMessage) => {
        const text = ((msg as { message?: { content?: Array<{ text?: string }> } }).message?.content?.[0]?.text) ?? '';
        const committed = text === 'committed';
        decisions.push({ text, committed });
        return committed;
      };

      const result = await runtime.asyncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      await waitForRunStatus(store, result.id, RunStatus.InProgress);
      // Let the first two non-committing chunks land before cancelling.
      await setTimeout(30);

      const cancelPromise = runtime.cancelRun(result.id);
      let cancelResolved = false;
      cancelPromise.then(() => { cancelResolved = true; }, () => { cancelResolved = true; });

      await setTimeout(80);
      assert.equal(cancelResolved, false, 'cancelRun must wait for the hook to accept a message as committed');

      resolveGate();
      const cancelled = await cancelPromise;
      assert.equal(cancelled.status, RunStatus.Cancelled);
      assert(decisions.some(d => d.committed), 'hook must have observed the committing chunk');
    });

    it('should not overwrite terminal state when run completes during cancellation (TOCTOU)', async () => {
      const resolveRef: { resolve?: () => void } = {};
      executor.execRun = createBlockingExecRun(resolveRef, [
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
        {
          type: 'result',
          subtype: 'success',
          usage: { input_tokens: 1, output_tokens: 1 },
        } as SDKResultMessage,
      ]);

      const result = await runtime.asyncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      await waitForRunStatus(store, result.id, RunStatus.InProgress);

      const origUpdateRun = store.updateRun.bind(store);
      store.updateRun = async (runId: string, updates: Partial<RunRecord>) => {
        await origUpdateRun(runId, updates);
        if (updates.status === RunStatus.Cancelling) {
          await origUpdateRun(runId, { status: RunStatus.Completed, completedAt: Math.floor(Date.now() / 1000) });
          store.updateRun = origUpdateRun;
        }
      };

      resolveRef.resolve!();

      const cancelResult = await runtime.cancelRun(result.id);
      assert.equal(cancelResult.status, RunStatus.Completed);
    });
  });

  describe('abort message persistence', () => {
    // Rationale: when an executor supports resuming from a session file
    // (e.g. Claude CLI session), aborts leave partial state in that session.
    // If the thread is NOT updated with the same partial state, any
    // subsequent resume request diverges from the executor's view of history
    // and can fail at executor startup. These tests pin down that abort
    // writes the same messages to the thread that the executor has already
    // observed.

    async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
      const start = Date.now();
      while (!cond()) {
        if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout');
        await setTimeout(10);
      }
    }

    it('syncRun: should persist user + partial assistant messages when aborted via signal', async () => {
      let yielded = false;
      executor.execRun = createSlowExecRun(
        [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } }],
        () => { yielded = true; },
      );

      const thread = await runtime.createThread();
      const ac = new AbortController();
      const syncPromise = runtime.syncRun(
        { threadId: thread.id, input: { messages: [{ role: 'user', content: 'Hi' }] } },
        ac.signal,
      );

      await waitUntil(() => yielded);
      ac.abort();
      const result = await syncPromise;
      assert.equal(result.threadId, thread.id);

      const updated = await runtime.getThread(thread.id);
      assert.equal(updated.messages.length, 2);
      assert.equal(updated.messages[0].type, 'user');
      assert.equal(updated.messages[1].type, 'assistant');
      assert.deepStrictEqual(
        (updated.messages[1].message as { content: unknown }).content,
        [{ type: 'text', text: 'partial' }],
      );
    });

    it('syncRun: should NOT persist the user message when aborted before the executor commits', async () => {
      // When an external signal aborts before the executor has yielded any
      // non-system message, the executor's underlying session (e.g. the
      // Claude Code SDK jsonl file) was never created on disk. Persisting
      // the user message to the thread in that state would cause the next
      // run to diverge from a session that does not exist, so the thread
      // must be left empty instead.
      const resolveRef: { resolve?: () => void } = {};
      executor.execRun = createBlockingExecRun(resolveRef, [
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'never' }] } },
      ]);

      const thread = await runtime.createThread();
      const ac = new AbortController();
      const syncPromise = runtime.syncRun(
        { threadId: thread.id, input: { messages: [{ role: 'user', content: 'Hi' }] } },
        ac.signal,
      );

      // Give syncRun time to enter the await on the executor
      await setTimeout(20);
      ac.abort();
      await syncPromise;

      const updated = await runtime.getThread(thread.id);
      assert.equal(updated.messages.length, 0);
    });

    it('asyncRun: should persist user + partial assistant messages when aborted via cancelRun', async () => {
      let yielded = false;
      executor.execRun = createSlowExecRun(
        [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } }],
        () => { yielded = true; },
      );

      const thread = await runtime.createThread();
      const result = await runtime.asyncRun({
        threadId: thread.id,
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });

      await waitUntil(() => yielded);
      await runtime.cancelRun(result.id);

      const updated = await runtime.getThread(thread.id);
      assert.equal(updated.messages.length, 2);
      assert.equal(updated.messages[0].type, 'user');
      assert.equal(updated.messages[1].type, 'assistant');
    });

    it('streamRun: should persist user + partial assistant messages when aborted via cancelRun', async () => {
      let yielded = false;
      executor.execRun = createSlowExecRun(
        [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } }],
        () => { yielded = true; },
      );

      const thread = await runtime.createThread();
      const writer = new MockSSEWriter();
      const streamPromise = runtime.streamRun(
        { threadId: thread.id, input: { messages: [{ role: 'user', content: 'Hi' }] } },
        writer,
      );

      await waitUntil(() => yielded);
      // Wait for run_created event to land so we can read the runId
      await waitUntil(() => writer.events.some(e => e.event === 'run_created'));
      const runCreated = writer.events.find(e => e.event === 'run_created')!;
      const runId = ((runCreated.data as StreamEvent).data as { runId: string }).runId;

      await runtime.cancelRun(runId);
      writer.simulateClose();
      await streamPromise;

      const updated = await runtime.getThread(thread.id);
      assert.equal(updated.messages.length, 2);
      assert.equal(updated.messages[0].type, 'user');
      assert.equal(updated.messages[1].type, 'assistant');
    });

    it('should set isResume=true on the next run after an abort (regression: abort+continue)', async () => {
      // Reproduces the bug: user aborts turn N, then sends turn N+1. Before the fix, turn N's
      // messages were never persisted, so the second call's isResume depended only on earlier
      // completed turns — and any divergence from the executor's session caused subsequent
      // resume attempts to fail.
      let yielded = false;
      executor.execRun = createSlowExecRun(
        [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } }],
        () => { yielded = true; },
      );

      const thread = await runtime.createThread();
      const ac = new AbortController();
      const firstPromise = runtime.syncRun(
        { threadId: thread.id, input: { messages: [{ role: 'user', content: 'Hi' }] } },
        ac.signal,
      );
      await waitUntil(() => yielded);
      ac.abort();
      await firstPromise;

      let capturedInput: CreateRunInput | undefined;
      executor.execRun = async function* (input: CreateRunInput): AsyncGenerator<AgentMessage> {
        capturedInput = input;
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } };
      };
      const secondResult = await runtime.syncRun({
        threadId: thread.id,
        input: { messages: [{ role: 'user', content: 'continue' }] },
      });
      assert.equal(capturedInput!.isResume, true);
      assert.equal(capturedInput!.input.messages[0].content, 'continue');
      assert.equal(secondResult.status, RunStatus.Completed);
    });

    it('syncRun: should finalise run status to Cancelled when aborted via external signal (no cancelRun)', async () => {
      let yielded = false;
      executor.execRun = createSlowExecRun(
        [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } }],
        () => { yielded = true; },
      );

      const thread = await runtime.createThread();
      const ac = new AbortController();
      const syncPromise = runtime.syncRun(
        { threadId: thread.id, input: { messages: [{ role: 'user', content: 'Hi' }] } },
        ac.signal,
      );
      await waitUntil(() => yielded);
      ac.abort();
      const snapshot = await syncPromise;

      // Snapshot reflects the live store state after finalisation
      assert.equal(snapshot.status, RunStatus.Cancelled);
      const persisted = await store.getRun(snapshot.id);
      assert.equal(persisted.status, RunStatus.Cancelled);
      assert(persisted.cancelledAt);
    });

    it('asyncRun: should finalise run status to Cancelled when destroy() aborts in-flight runs', async () => {
      const resolveRef: { resolve?: () => void } = {};
      executor.execRun = createBlockingExecRun(resolveRef, [
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'never' }] } },
      ]);

      const result = await runtime.asyncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      await waitForRunStatus(store, result.id, RunStatus.InProgress);

      await runtime.destroy();

      const persisted = await store.getRun(result.id);
      assert.equal(persisted.status, RunStatus.Cancelled);
    });

    it('should preserve cancelling → cancelled ordering when cancelRun drives the abort', async () => {
      // Regression guard for the finaliseAbortedRun addition: our in-branch
      // finaliser must NOT write when cancelRun has already set `cancelling`,
      // otherwise cancelRun's own `cancel()` transition would throw.
      executor.execRun = createSlowExecRun([
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } },
      ]);

      const statusHistory: string[] = [];
      const origUpdateRun = store.updateRun.bind(store);
      store.updateRun = async (runId: string, updates: Partial<RunRecord>) => {
        if (updates.status) statusHistory.push(updates.status);
        return origUpdateRun(runId, updates);
      };

      const asyncResult = await runtime.asyncRun({
        input: { messages: [{ role: 'user', content: 'Hi' }] },
      });
      await waitForRunStatus(store, asyncResult.id, RunStatus.InProgress);
      statusHistory.length = 0;

      await runtime.cancelRun(asyncResult.id);

      const cancellingWrites = statusHistory.filter(s => s === RunStatus.Cancelling).length;
      const cancelledWrites = statusHistory.filter(s => s === RunStatus.Cancelled).length;
      assert.equal(cancellingWrites, 1, 'cancelling should be written exactly once (by cancelRun)');
      assert.equal(cancelledWrites, 1, 'cancelled should be written exactly once (by cancelRun)');
    });

    it('should swallow store.appendMessages errors during abort cleanup', async () => {
      let yielded = false;
      executor.execRun = createSlowExecRun(
        [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } }],
        () => { yielded = true; },
      );

      const thread = await runtime.createThread();
      const origAppend = store.appendMessages.bind(store);
      store.appendMessages = async () => {
        throw new Error('store down');
      };

      const ac = new AbortController();
      const syncPromise = runtime.syncRun(
        { threadId: thread.id, input: { messages: [{ role: 'user', content: 'Hi' }] } },
        ac.signal,
      );
      await waitUntil(() => yielded);
      ac.abort();
      // Should resolve with a snapshot instead of rejecting
      const result = await syncPromise;
      assert(result.id.startsWith('run_'));

      // Thread append failed — state is empty, but the abort path completed cleanly
      store.appendMessages = origAppend;
    });
  });

  describe('incremental mirror (messages persisted as produced)', () => {
    function makeRuntime(): AgentRuntime {
      return new AgentRuntime({
        executor,
        store,
        logger: { info() { /* noop */ }, error() { /* noop */ } } as unknown as AgentRuntimeOptions['logger'],
      });
    }

    async function waitUntil(cond: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
      const start = Date.now();
      while (!(await cond())) {
        if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout');
        await setTimeout(10);
      }
    }

    it('makes a running turn visible to readers before it completes', async () => {
      let resolveGate!: () => void;
      const gate = new Promise<void>(r => { resolveGate = r; });
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } };
        await gate;
        yield {
          type: 'result',
          subtype: 'success',
          usage: { input_tokens: 1, output_tokens: 1 },
        } as SDKResultMessage;
      };

      const incrementalRuntime = makeRuntime();
      try {
        const thread = await incrementalRuntime.createThread();
        const run = await incrementalRuntime.asyncRun({
          threadId: thread.id,
          input: { messages: [{ role: 'user', content: 'Hi' }] },
        });

        // While the run is still in flight (gate not released), the user +
        // committed assistant message must already be mirrored to the thread.
        await waitUntil(async () => (await store.getThread(thread.id)).messages.length === 2);
        const mid = await store.getRun(run.id);
        assert.equal(mid.status, RunStatus.InProgress, 'run should still be running when partial is visible');
        const midThread = await store.getThread(thread.id);
        assert.equal(midThread.messages[0].type, 'user');
        assert.equal(midThread.messages[1].type, 'assistant');

        // Let the turn finish; the final transcript must not duplicate anything.
        resolveGate();
        await incrementalRuntime.waitForPendingTasks();
        const done = await store.getRun(run.id);
        assert.equal(done.status, RunStatus.Completed);
        const finalThread = await store.getThread(thread.id);
        assert.equal(finalThread.messages.length, 2, 'no duplicate messages after completion');
        assert.equal(finalThread.messages[0].type, 'user');
        assert.equal(finalThread.messages[1].type, 'assistant');
      } finally {
        resolveGate();
        await incrementalRuntime.destroy();
      }
    });

    it('keeps the commit gate: nothing is mirrored when aborted before commit', async () => {
      // Executor blocks before yielding any (committing) message.
      const resolveRef: { resolve?: () => void } = {};
      executor.execRun = createBlockingExecRun(resolveRef, [
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'never' }] } },
      ]);

      const incrementalRuntime = makeRuntime();
      try {
        const thread = await incrementalRuntime.createThread();
        const ac = new AbortController();
        const syncPromise = incrementalRuntime.syncRun(
          { threadId: thread.id, input: { messages: [{ role: 'user', content: 'Hi' }] } },
          ac.signal,
        );

        // Give syncRun time to enter the await on the (never-committing) executor.
        await setTimeout(20);
        ac.abort();
        await syncPromise;

        const persisted = await store.getThread(thread.id);
        assert.equal(persisted.messages.length, 0, 'thread must stay empty when executor never committed');
      } finally {
        resolveRef.resolve?.();
        await incrementalRuntime.destroy();
      }
    });

    it('marks the run cancelled when an external abort lands while the executor ends naturally', async () => {
      // Closes the post-loop window: the executor commits, then ignores the
      // abort signal and ends naturally right after an external abort fires.
      // The loop exits without a top-of-loop re-check, so the post-loop abort
      // re-check must catch it — otherwise the run is wrongly marked Completed
      // (an external signal does not write a terminal store status).
      let resolveGate!: () => void;
      const gate = new Promise<void>(r => { resolveGate = r; });
      executor.execRun = async function* (): AsyncGenerator<AgentMessage> {
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } };
        await gate; // ignores the abort signal, then returns (ends naturally)
      };

      const incrementalRuntime = makeRuntime();
      try {
        const thread = await incrementalRuntime.createThread();
        const ac = new AbortController();
        const syncPromise = incrementalRuntime.syncRun(
          { threadId: thread.id, input: { messages: [{ role: 'user', content: 'Hi' }] } },
          ac.signal,
        );

        // Wait until the assistant message is incrementally mirrored (committed),
        // then abort and let the executor finish without observing the signal.
        await waitUntil(async () => (await store.getThread(thread.id)).messages.length === 2);
        ac.abort();
        resolveGate();

        const result = await syncPromise;
        assert.equal(result.status, RunStatus.Cancelled, 'late external abort must not be marked Completed');
      } finally {
        resolveGate();
        await incrementalRuntime.destroy();
      }
    });
  });
});
