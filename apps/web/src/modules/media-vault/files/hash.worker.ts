import { hashFile } from './hash';

self.onmessage = async (event: MessageEvent<File>) => {
  try {
    const digest = await hashFile(event.data, percent => self.postMessage({ percent }));
    self.postMessage({ digest });
  } catch {
    self.postMessage({ error: true });
  }
};
