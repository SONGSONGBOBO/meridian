'use strict';
// Builds an isolated QA share tree. Only writes below .scratch/qa-*.
const fs = require('node:fs');
const path = require('node:path');
const { SCRATCH, QA, resetDir, rel } = require('./qa-lib.cjs');

const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function write(file, data, mtime) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  if (mtime) fs.utimesSync(file, mtime, mtime);
}

function buildFixtures({ shareDir = QA('qa-share'), emptyDownloads = true } = {}) {
  const root = resetDir(shareDir);
  const D = (t) => new Date(t);
  fs.mkdirSync(path.join(root, 'Downloads'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Docs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Media'), { recursive: true });
  fs.mkdirSync(path.join(root, '预览'), { recursive: true });

  // Root files: distinct sizes and mtimes for sort checks.
  write(path.join(root, 'file1.txt'), '1'.repeat(10), D('2024-01-02T00:00:00Z'));
  write(path.join(root, 'file2.txt'), '2'.repeat(30), D('2024-01-04T00:00:00Z'));
  write(path.join(root, 'file3.txt'), '3'.repeat(20), D('2024-01-01T00:00:00Z'));
  write(path.join(root, 'file10.txt'), 'A'.repeat(40), D('2024-01-03T00:00:00Z'));
  write(path.join(root, '报告 2026.txt'), '你好，世界\n', D('2024-01-05T00:00:00Z'));
  write(path.join(root, 'range.bin'), Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 256)), D('2024-01-06T00:00:00Z'));
  write(path.join(root, 'empty.bin'), Buffer.alloc(0), D('2024-01-07T00:00:00Z'));
  write(path.join(root, 'archive.zip'), 'PK-not-a-real-zip-QA', D('2024-01-08T00:00:00Z'));
  write(path.join(root, 'unsafe.html'), '<!doctype html><html><body><script>window.__qaXss=1;alert(1)</script><h1>unsafe html</h1></body></html>', D('2024-01-09T00:00:00Z'));
  write(path.join(root, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script><rect width="10" height="10" fill="red"/></svg>', D('2024-01-10T00:00:00Z'));
  write(path.join(root, 'script.js'), 'alert("qa");\n', D('2024-01-11T00:00:00Z'));
  write(path.join(root, '程序.exe'), 'MZ-QA-NOT-A-REAL-PE\n', D('2024-01-12T00:00:00Z'));
  write(path.join(root, 'noext'), 'plain file without extension\n', D('2024-01-13T00:00:00Z'));
  write(path.join(root, 'image.png'), Buffer.from(PNG_1X1_BASE64, 'base64'), D('2024-01-14T00:00:00Z'));
  write(path.join(root, 'clip.mp4'), fs.readFileSync(QA('qa-media', 'source4s.mp4')), D('2024-01-15T00:00:00Z'));
  write(path.join(root, 'doc.pdf'), '%PDF-1.4\n% QA minimal fixture -- not a fully rendered PDF\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', D('2024-01-16T00:00:00Z'));
  write(path.join(root, 'search-needle-root.txt'), 'needle root\n');

  write(path.join(root, 'Docs', 'notes.md'), '# QA notes\nsearchable QA-NEEDLE-DOC\n');
  write(path.join(root, 'Docs', 'readme.txt'), 'docs readme\n');
  write(path.join(root, 'Docs', 'sub', 'guide-needle.txt'), 'needle inside sub/guide\n');
  write(path.join(root, 'Docs', 'sub', 'deeper', 'leaf.txt'), 'leaf\n');
  write(path.join(root, 'Media', 'hello.txt'), 'hello world from Media\n');
  write(path.join(root, 'Media', 'zeta.txt'), 'zeta in Media\n');

  // Preview folder: a copy of a real 4s H.264/AAC mp4 and a real PNG.
  write(path.join(root, '预览', '图片.png'), Buffer.from(PNG_1X1_BASE64, 'base64'));
  write(path.join(root, '预览', '片段.mp4'), fs.readFileSync(QA('qa-media', 'source4s.mp4')));
  write(path.join(root, '预览', '文档.txt'), '预览文本内容 MERIDIAN-PREVIEW-TEXT\n');
  write(path.join(root, '预览', 'report.pdf'), fs.readFileSync(path.join(root, 'doc.pdf')));
  write(path.join(root, '预览', 'unsafe.html'), fs.readFileSync(path.join(root, 'unsafe.html')));
  write(path.join(root, '预览', 'vector.svg'), fs.readFileSync(path.join(root, 'vector.svg')));

  // Search depth boundary: depth 8 is searched, depth 9 is not.
  let d8 = path.join(root, 'deep');
  for (let i = 1; i <= 8; i++) { d8 = path.join(d8, String(i)); write(path.join(d8, `needle-depth-${i}.txt`), `depth ${i}\n`); }
  write(path.join(d8, '9', 'needle-depth-9.txt'), 'depth 9 should not be found\n');

  if (emptyDownloads) {
    const dl = path.join(root, 'Downloads');
    const four = fs.readFileSync(QA('qa-media', 'source4s.mp4'));
    const ninetyFive = fs.readFileSync(QA('qa-media', 'medium95.mp4'));
    // High: same [source-id], including a completely different title and different case.
    write(path.join(dl, 'Old Cut [alpha1].mp4'), four);
    write(path.join(dl, '完全不同标题 [ALPHA1].mp4'), four);
    // Medium: title + ffprobe duration (95s parsed vs 95s actual), with and without author prefix / trailing bracket.
    write(path.join(dl, 'Demo clip beta.mp4'), ninetyFive);
    write(path.join(dl, 'Meridian Demo - Demo clip beta [clip].mp4'), ninetyFive);
    write(path.join(dl, 'Meridian Demo - Demo clip gamma.mp4'), ninetyFive);
    // Same title, clearly different runtime -> must be excluded.
    write(path.join(dl, 'Demo clip epsilon.mp4'), four);
    write(path.join(dl, 'Demo clip epsilon.txt'), 'same title but not media -> ignored\n');
    // Low: parsed duration unknown (URL contains no-duration), and unprobeable media file.
    write(path.join(dl, 'Demo clip no-duration.mp4'), four);
    write(path.join(dl, 'Demo clip delta.mp4'), 'not media at all\n');
    write(path.join(dl, 'Demo clip delta.txt'), 'not media -> ignored\n');
    // Ignored: temp files and nested files only.
    write(path.join(dl, 'Demo clip zeta.mp4.part'), four);
    write(path.join(dl, 'Nested', 'Demo clip zeta.mp4'), ninetyFive);
  }
  return root;
}

if (require.main === module) {
  const root = buildFixtures();
  console.log('fixtures built at ' + rel(root));
}
module.exports = { buildFixtures, PNG_1X1_BASE64 };
