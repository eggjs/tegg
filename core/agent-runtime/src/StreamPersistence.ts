import { once } from 'node:events';
import { createReadStream, promises as fs } from 'node:fs';

import type { AgentMessage, StreamEvent } from '@eggjs/tegg-types/agent-runtime';
import { AgentNotFoundError } from '@eggjs/tegg-types/agent-runtime';

const MAX_BYTES = 512 * 1024;

/** Single producer. Both limits include the batch currently being written. */
class WriteQueue {
  private readonly pending: string[] = [];
  private active?: Promise<void>;
  private count = 0;
  private bytes = 0;
  failure?: Error;

  constructor(
    private readonly limit: number,
    private readonly write: (batch: string[]) => Promise<void>,
    private readonly onFailure: (error: Error) => void,
  ) {}

  async add(line: string): Promise<void> {
    const size = Buffer.byteLength(line);
    if (this.bytes + size > MAX_BYTES) await this.active;
    if (this.failure) throw this.failure;

    this.pending.push(line);
    this.count++;
    this.bytes += size;
    this.active ??= this.pump();
    // A single oversized item runs alone. Do not pull another item until it finishes.
    if (this.count >= this.limit || this.bytes >= MAX_BYTES) await this.drain();
  }

  private async pump(): Promise<void> {
    try {
      while (this.pending.length) {
        const batch = this.pending.splice(0, 128);
        await this.write(batch);
        this.count -= batch.length;
        for (const line of batch) this.bytes -= Buffer.byteLength(line);
      }
    } catch (err) {
      // An append may have partially succeeded. Never retry the batch.
      this.failure = err instanceof Error ? err : new Error(String(err));
      this.pending.length = 0;
      this.onFailure(this.failure);
    } finally {
      this.active = undefined;
    }
  }

  async drain(): Promise<void> {
    await this.active;
    if (this.failure) throw this.failure;
  }
}

/** Per-run writes. The replay cursor advances only after a complete append. */
export class StreamPersistence {
  private readonly messages: WriteQueue;
  private readonly events: WriteQueue;
  private nextSeq = 0;
  private writtenBytes = 0;
  private replayable = true;
  private historyStarted = false;
  private readonly pendingPath: string;
  private readonly onFailure: (error: Error) => void;
  failure?: Error;

  constructor(
    private readonly path: string,
    private readonly append: (messages: AgentMessage[]) => Promise<void>,
    private readonly publish: (event: StreamEvent) => void,
    abort: AbortController,
  ) {
    this.pendingPath = path + '.pending';
    this.onFailure = error => {
      this.failure ??= error;
      abort.abort();
    };
    this.messages = new WriteQueue(64, batch => append(batch.map(line => JSON.parse(line))), this.onFailure);
    this.events = new WriteQueue(256, async batch => {
      await this.writeEvents(batch.join(''));
      for (const line of batch) publish(JSON.parse(line));
    }, this.onFailure);
  }

  /** The owner can replay confirmed events while the public file is still hidden. */
  static async openReplay(path: string): Promise<ReturnType<typeof createReadStream>> {
    // A final rename or a failed rollback can race with a live reconnect.
    for (const name of [ path + '.pending', path ]) {
      const source = createReadStream(name);
      try {
        await once(source, 'open');
        return source;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    throw new AgentNotFoundError('Run event stream not found');
  }

  private async writeEvents(lines: string): Promise<void> {
    try {
      await fs.appendFile(this.pendingPath, lines);
      this.writtenBytes += Buffer.byteLength(lines);
    } catch (err) {
      // Do not expose a partial batch on subsequent file-only replays.
      try {
        await fs.truncate(this.pendingPath, this.writtenBytes);
      } catch {
        this.replayable = false;
      }
      throw err;
    }
  }

  async save(messages: AgentMessage[]): Promise<void> {
    // An event failure aborts further execution, but does not invalidate the
    // current committed message. Only a failed history append blocks it.
    if (this.messages.failure) throw this.messages.failure;
    if (!this.historyStarted) {
      // Keep the input and the first committed messages in one awaited append.
      try {
        await this.append(messages);
        this.historyStarted = true;
      } catch (err) {
        this.onFailure(err instanceof Error ? err : new Error(String(err)));
        throw this.failure;
      }
      return;
    }
    for (const message of messages) {
      await this.messages.add(JSON.stringify(message));
      if (this.failure) throw this.failure;
    }
  }

  async send(type: string, data: unknown): Promise<void> {
    if (this.failure) throw this.failure;
    const line = JSON.stringify({ seq: this.nextSeq + 1, type, data, ts: Date.now() });
    this.nextSeq++;
    await this.events.add(line + '\n');
  }

  async drain(): Promise<void> {
    await Promise.allSettled([ this.messages.drain(), this.events.drain() ]);
    if (this.failure) throw this.failure;
  }

  /** Called only after both queues have settled and the run status is known. */
  async finish(type: string, data: unknown, settled: () => Promise<void>): Promise<void> {
    const event = { seq: ++this.nextSeq, type, data, ts: Date.now() };
    let written = false;
    try {
      // A failed event batch leaves a gap, so no later event can be published.
      if (this.events.failure) return;
      await this.writeEvents(JSON.stringify(event) + '\n');
      written = true;
    } finally {
      await settled();
      // Publish only a confirmed prefix. File-only readers (including other
      // processes) cannot observe a pending batch or an early terminal event.
      try {
        if (this.replayable) await fs.rename(this.pendingPath, this.path);
        else await fs.unlink(this.pendingPath).catch(() => undefined);
      } finally {
        // A failed rename disables file replay, not the confirmed live event.
        if (written) this.publish(event);
      }
    }
  }
}
