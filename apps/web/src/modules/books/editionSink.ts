// Coalesce small XML/ZIP entries and split large sheets. Awaiting each
// acknowledged offset applies backpressure all the way to IndexedDB.
type Invoke = <T>(
  command: string,
  args: Record<string, unknown> | Uint8Array,
  options?: { headers: Record<string, string> },
) => Promise<T>;
const block = 512 * 1024;
export async function writeLocalEpub(title: string, open: () => ReadableStream<Uint8Array>, invoke: Invoke) {
  let id: string | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    id = await invoke<string | null>('begin_book_epub', { title });
    if (!id) return;
    let offset = 0,
      used = 0;
    const pending = new Uint8Array(block);
    async function send() {
      if (!used) return;
      const next = await invoke<number>('write_book_epub', used === block ? pending : pending.slice(0, used), {
        headers: { 'x-meridian-export': id!, 'x-meridian-offset': String(offset) },
      });
      if (next !== offset + used) throw new Error('本机导出进度不一致，已停止写入');
      offset = next;
      used = 0;
    }
    reader = open().getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      let i = 0;
      while (i < value.length) {
        const n = Math.min(block - used, value.length - i);
        pending.set(value.subarray(i, i + n), used);
        i += n;
        used += n;
        if (used === block) await send();
      }
    }
    await send();
    await invoke('finish_book_epub', { id, length: offset });
    id = null;
  } catch (e) {
    if (id) await invoke('finish_book_epub', { id, length: null }).catch(() => {});
    await reader?.cancel().catch(() => {});
    throw typeof e === 'string' ? new Error(e) : e;
  } finally {
    reader?.releaseLock();
  }
}
