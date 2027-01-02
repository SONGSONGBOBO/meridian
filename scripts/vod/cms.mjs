// Explicit, catalogue-only compatibility check. Only the supplied CMS host
// is requested. Never probe playback, follow play URLs or export host names.
import { isolated, save } from './fixtures.mjs';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
const { values: args } = parseArgs({
  options: {
    server: { type: 'string' },
    endpoint: { type: 'string' },
    label: { type: 'string' },
    keyword: { type: 'string', default: '劳工之爱情' },
  },
});
assert.match(args.label, /^[a-z0-9-]+$/);
const endpoint = new URL(args.endpoint);
assert.ok(
  args.server &&
    endpoint.protocol === 'https:' &&
    !endpoint.username &&
    !endpoint.password &&
    !endpoint.search &&
    !endpoint.hash,
);
const receipt = { when: new Date().toISOString(), id: args.label, scope: 'catalogue-only', results: [] };
await isolated(args.server, async ({ catalog, server, token }) => {
  const first = await catalog();
  async function call(path, body) {
    const response = await fetch(server() + '/api/vod/' + path, {
      method: 'POST',
      headers: {
        'X-Meridian-Workspace': first.workspaceId,
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw Error(response.status + ' ' + data.code + ' ' + data.message);
    return data;
  }
  for (const kind of ['cms', 'xml']) {
    const row = { kind };
    receipt.results.push(row);
    try {
      const config = { name: '目录适配 ' + kind, kind, url: endpoint.toString() };
      const check = await call('sources/check', { config });
      row.directory = true;
      row.confirmationCount = check.suggestedHosts.length;
      // Limit the disposable test to public origin names in this catalogue.
      // These are candidate filters in memory. No URLs from the response are fetched.
      config.hosts = check.suggestedHosts;
      let source = await call('sources', { config });
      const search = () =>
        call('search', { sourceId: source.id, version: source.version, page: 1, keyword: args.keyword });
      let query = await search();
      if (query.skipped && query.suggestedHosts?.length) {
        row.extraHosts = query.suggestedHosts.length;
        config.hosts = [...new Set([...config.hosts, ...query.suggestedHosts])].slice(0, 16);
        source = await call('sources', { config });
        query = await search();
      }
      row.matched = query.hits.filter((h) => h.title.includes(args.keyword)).length;
      row.shown = query.hits.length;
      row.unmatched = !!query.unmatched;
      row.skipped = query.skipped;
      assert.doesNotMatch(JSON.stringify(query), /:\/\/|[?&]token=/);
      const index = query.hits.findIndex((h) => h.title.includes(args.keyword));
      if (index >= 0) {
        const book = await call('open', { items: [{ batch: query.batch, index }] });
        assert.doesNotMatch(JSON.stringify(book), /:\/\/|[?&]token=/);
        row.episodeCount = book.episodes.length;
        row.episodeCandidates = book.episodes.filter((e) => e.lines > 0).length;
      }
    } catch (e) {
      row.error = e.message.replace(/https?:\/\/\S+|[0-9a-fA-F]{32,}/g, '[redacted]').slice(0, 112);
    }
    console.log(args.label, row);
    await save(args.label + '.json', receipt);
    await wait(1000);
  }
});
