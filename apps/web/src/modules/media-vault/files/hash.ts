// LAN Safari may be on HTTP. Do not require a secure context or buffer the
// entire video for SubtleCrypto.digest.
import { createSHA256 } from 'hash-wasm';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export async function hashFile(file: Blob, progress: (percent: number) => void) {
  // WebKit can spend seconds per hundred MB on the pure JS path. Keep
  // that path for webviews whose CSP or runtime disables WebAssembly.
  const native = await createSHA256().catch(() => null);
  const hash = native ?? sha256.create();
  const slice = 4 * 1024 * 1024;
  let last = -1;
  for (let start = 0; start < file.size; start += slice) {
    const end = Math.min(start + slice, file.size);
    hash.update(new Uint8Array(await file.slice(start, end).arrayBuffer()));
    const percent = Math.floor(end * 100 / file.size);
    if (last !== percent) progress(last = percent);
  }
  const digest = hash.digest();
  return typeof digest === 'string' ? digest : bytesToHex(digest);
}
