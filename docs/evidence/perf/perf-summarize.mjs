// Build compact Markdown tables from collected raw JSON for the report.
import fs from 'node:fs';
import path from 'node:path';
import { SCRATCH } from './perf-common.mjs';

const read = (name) => JSON.parse(fs.readFileSync(path.join(SCRATCH, name), 'utf8'));
const env = read('perf-raw-env.json');
const frontend = read('perf-raw-frontend.json');
const cold = read('perf-raw-cold.json');
const coreJson = read('perf-raw-core-json.json');
const coreRaw = read('perf-raw-core-raw.json');
const writes = read('perf-raw-writes.json');
const scales = [500, 2000, 5000].map((n) => read(`perf-raw-scale-${n}.json`));
const out = [];
const line = (s = '') => out.push(s);
const table = (headers, rows) => {
  line(`| ${headers.join(' | ')} |`);
  line(`| ${headers.map(() => '---').join(' | ')} |`);
  for (const r of rows) line(`| ${r.join(' | ')} |`);
  line();
};
const num = (v, d = 2) => (v === null || v === undefined ? '—' : Number(v).toFixed(d));

line('## Env');
line(JSON.stringify({ hardware: env.hardware, software: env.software, binaries: env.binaries }, null, 2)); line();

line('## Cold summary');
line(JSON.stringify(cold.summary, null, 2)); line();
table(['kind', '#', 'port', 'wallReadyMs', 'readyMs', 'WS MB', 'Private MB', 'CPU s', 'threads'],
  cold.tests.map((t) => [t.kind, t.index, t.port ?? '', t.wallReadyMs, t.readyMs, t.processes.workingSetMB, t.processes.privateMB, t.processes.cpuSeconds, t.processes.threads]));

const testRow = (t) => [t.id, t.concurrency, t.samples, t.warmup, num(t.latencyMs.avg, 3), num(t.latencyMs.p50, 3), num(t.latencyMs.p95, 3), num(t.latencyMs.p99, 3), t.rps, `${t.errorCount}/${t.samples}`, `${num(t.errorRate * 100, 2)}%`, Math.round(t.avgBodyBytes), t.reusedSocketRate];
line('## Core JSON');
table(['endpoint', 'c', 'n', 'warm', 'avg ms', 'p50', 'p95', 'p99', 'RPS', 'errors', 'err rate', 'avg body B', 'reuse'], coreJson.tests.map(testRow));
line(`FAILURES core-json: ${JSON.stringify(coreJson.failures)}`); line();
line('Process core-json: ' + JSON.stringify(coreJson.process)); line();

line('## Core raw');
table(['endpoint', 'c', 'n', 'avg ms', 'p50', 'p95', 'p99', 'RPS', 'err', 'avg B', 'bytesTotal', 'MiB/s', 'MB/s dec', 'reuse'], coreRaw.tests.map((t) => [...testRow(t).slice(0, 9), testRow(t)[11], t.bytesTotal, t.throughputMiBps, t.throughputMBpsDecimal, t.reusedSocketRate]));
line('Sampler: ' + JSON.stringify(coreRaw.sampler)); line('Process: ' + JSON.stringify(coreRaw.process)); line();

line('## Scale');
for (const s of scales) {
  line(`### N=${s.meta.N}`);
  line('meta:' + JSON.stringify({ root: s.meta.root, data: s.meta.dataDir, seed: s.meta.seed, rootFileCount: s.meta.rootFileCount, rootDirectories: s.meta.rootDirectories, server: s.meta.server }));
  table(['endpoint', 'c', 'n', 'avg ms', 'p50', 'p95', 'p99', 'RPS', 'errors', 'avg body B', 'reuse'], s.tests.map(testRow));
  line('Process: ' + JSON.stringify(s.process) + ' failures=' + JSON.stringify(s.failures) + ' stop=' + JSON.stringify(s.stop)); line();
}

line('## Writes');
table(['endpoint', 'c', 'n', 'ok', 'errors', 'avg ms', 'p50', 'p95', 'p99', 'RPS', 'err rate', 'statuses'], writes.tests.map((t) => [t.id, t.concurrency, t.samples, t.okCount, t.errorCount, t.latencyMs.avg, t.latencyMs.p50, t.latencyMs.p95, t.latencyMs.p99, t.rps, `${(t.errorRate * 100).toFixed(2)}%`, JSON.stringify(t.statusCounts)]));
line('Error samples tags add/remove:');
for (const t of writes.tests.filter((t) => t.errorSamples)) line(`- ${t.id} c=${t.concurrency}: status=${JSON.stringify(t.statusCounts)} errorKinds=${JSON.stringify(t.errorKinds)} sample=${JSON.stringify(t.errorSamples)}`);
line();
line('Limit experiments:');
for (const e of writes.limitExperiments || []) line('- ' + JSON.stringify({ name: e.name, rel: e.rel, baseCount: e.baseCount, waveCount: e.waveCount, concurrency: e.concurrency, statusCounts: e.statusCounts, baseAddStatuses: e.baseAddStatuses, waveOk: e.waveOk, waveFailed: e.waveFailed, errorMessages: e.errorMessages, tagsBeforeWave: e.tagsBeforeWave, tagsAfterWave: e.tagsAfterWave, over20: e.over20, overStatus: e.overStatus, overBody: e.overBody, waveMs: e.waveMs }));
line('Tag audit: ' + JSON.stringify(writes.tagDbAudit)); line();
line('Queue rounds:');
for (const r of writes.queueRounds || []) {
  const { compactTimeline, ...rest } = r;
  line('- ' + JSON.stringify(rest));
  line('  timeline: ' + JSON.stringify(compactTimeline));
}
line('queueFinalActive=' + writes.queueFinalActive + ' settings=' + JSON.stringify(writes.queueFinalSettings));
line('duplicateCheckSetup=' + JSON.stringify(writes.duplicateCheckSetup));
line('SSE: ' + JSON.stringify(writes.sse));
line('Sampler writes: ' + JSON.stringify(writes.sampler));
line('Process writes: ' + JSON.stringify(writes.process));
line('failures writes: ' + JSON.stringify(writes.failures));
line();

line('## Frontend');
line(JSON.stringify({ total: frontend.total, byExt: frontend.byExt, largestJs: { ...frontend.largestJs, all: undefined }, largestCss: frontend.largestCss, indexHtml: { ...frontend.indexHtml, all: undefined } }, null, 2));
line();
line('Frontend all JS/CSS:');
for (const x of frontend.all.filter((a) => ['.js', '.css', '.html'].includes(a.ext))) line(`- ${x.name}: raw=${x.rawBytes} gzip6=${x.gzip6Bytes} gzip9=${x.gzip9Bytes} br5=${x.brotli5Bytes} br11=${x.brotli11Bytes}`);

const file = path.join(SCRATCH, 'perf-summary.md');
fs.writeFileSync(file, out.join('\n'));
console.log(file);
