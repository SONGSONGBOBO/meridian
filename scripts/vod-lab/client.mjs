import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';

export const work = resolve(import.meta.dirname, '../../.scratch/vod-lab');
export const dir = process.env.MERIDIAN_VOD_TEST_APP_DIR
  ? resolve(process.env.MERIDIAN_VOD_TEST_APP_DIR)
  : join(work, 'Meridian-VOD');
export const out = join(work, 'evidence');
const ext = process.platform === 'win32' ? '.exe' : '';
export async function report(file, data) {
  await mkdir(out, { recursive: true });
  await writeFile(join(out, file), JSON.stringify(data, null, 2) + '\n');
}
export async function withLab(fn) {
  const cmd = join(dir, 'Meridian-VOD' + ext);
  const child = spawn(cmd, [], { cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let base, failed;
  child.stdout.on('data', (data) => {
    base ||= String(data).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  });
  child.on('error', (error) => {
    failed = error;
  });
  try {
    for (let i = 0; i < 150 && !base; i++) {
      if (failed) throw failed;
      assert.equal(child.exitCode, null, 'test process exited');
      await wait(60);
    }
    assert.ok(base, 'loopback VOD service did not start');
    const html = await (await fetch(base)).text();
    const nonce = html.match(/name="meridian-vod" content="([a-z0-9]{32})"/)?.[1];
    assert.ok(nonce, 'missing verification session');
    const request = (path, body, headers = {}) =>
      fetch(base + '/api/' + path, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(55000),
        headers: {
          'content-type': 'application/json',
          'x-meridian-vod': nonce,
          origin: base,
          ...headers,
        },
        body: JSON.stringify(body),
      });
    async function api(path, body) {
      const res = await request(path, body);
      if (res.status === 204) return;
      const data = await res.json();
      if (!res.ok)
        throw Object.assign(Error(path + ' ' + res.status + ' ' + data.message), { code: data.code });
      return data;
    }
    await fn({ base, request, api });
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit').catch(() => {});
      child.kill();
      await Promise.race([exit, wait(2500, undefined, { ref: false })]);
    }
  }
}
