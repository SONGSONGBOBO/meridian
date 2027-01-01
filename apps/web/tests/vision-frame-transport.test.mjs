import test from 'node:test';
import assert from 'node:assert/strict';
import { frameOptions, legacyFrame } from '../src/modules/vision/frameTransport.ts';

test('JPEG metadata never carries a frame, image path or stale OCR selection in a URL', () => {
  const options = {
    backend: 'auto', ocr: true, confidence: 0.4, modelId: ' job ',
    roi: { x: 0.2, y: 0.3, w: 0.3, h: 0.5, frame: 'secret' },
    imageId: 'stale', frame: 'secret', path: 'private',
  };
  assert.deepEqual(frameOptions(options), {
    backend: 'auto', ocr: true, confidence: 0.4, modelId: 'job',
    roi: { x: 0.2, y: 0.3, w: 0.3, h: 0.5 },
  });
  assert.deepEqual(frameOptions({ ...options, ocr: false }), {
    backend: 'auto', ocr: false, confidence: 0.4, modelId: 'job',
  });
  assert.deepEqual(frameOptions({ ocr: true, modelId: '', confidence: 0 }), { ocr: true, confidence: 0 });
});

test('a cancelled legacy frame never starts conversion', async () => {
  await assert.rejects(legacyFrame(new Blob(), AbortSignal.abort()), { name: 'AbortError' });
});
