export interface Checkpoint {
  id: string;
  offset: number;
  chunkBytes: number;
  result?: unknown;
}

export interface Transfer {
  open(): Promise<Checkpoint>;
  put(id: string, offset: number, bytes: Blob): Promise<Checkpoint>;
  finish(id: string): Promise<unknown>;
  reconnect(error: unknown, attempt: number): Promise<void>;
  progress(session: Checkpoint): void;
}

// On an ambiguous network failure ask for the durable offset again. Never
// advance from XHR progress or assume the last PUT was lost.
export async function transfer(file: Blob, io: Transfer, signal: AbortSignal) {
  let failures = 0;
  for (;;) {
    signal.throwIfAborted();
    try {
      let session = await io.open();
      if (!session.id || !Number.isSafeInteger(session.offset) || session.offset < 0 || session.offset > file.size ||
          !Number.isSafeInteger(session.chunkBytes) || session.chunkBytes <= 0) {
        throw new Error('服务器返回了无效的续传位置');
      }
      io.progress(session);
      if (session.result) return;
      while (session.offset < file.size) {
        signal.throwIfAborted();
        const { id, offset, chunkBytes } = session;
        const end = Math.min(file.size, offset + chunkBytes);
        const next = await io.put(id, offset, file.slice(offset, end, 'application/octet-stream'));
        if (next.id !== id || next.offset !== end || next.chunkBytes !== chunkBytes) {
          throw new Error('服务器未确认本次上传进度');
        }
        failures = 0;
        session = next;
        io.progress(session);
      }
      signal.throwIfAborted();
      await io.finish(session.id);
      return;
    } catch (error) {
      if (signal.aborted || ++failures > 3) throw error;
      await io.reconnect(error, failures);
    }
  }
}
