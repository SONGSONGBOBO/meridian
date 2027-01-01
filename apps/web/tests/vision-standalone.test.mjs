import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  STANDALONE_TOKEN_KEYS,
  parseStandaloneTokenFromUrl,
  readStandaloneStoredToken,
  rememberedStandalonePreference,
  writeStandaloneStoredToken,
} from '../src/vision-standalone/session.ts';
import {
  VISION_THEME_STORAGE_KEY,
  parseVisionTheme,
  readVisionTheme,
  resolveVisionTheme,
  writeVisionTheme,
} from '../src/vision-standalone/theme.ts';

class MemoryStorage {
  constructor(initial = {}) {
    this.values = new Map(Object.entries(initial));
  }

  getItem(key) {
    return this.values.has(key) ? this.values.get(key) : null;
  }

  setItem(key, value) {
    this.values.set(key, String(value));
  }

  removeItem(key) {
    this.values.delete(key);
  }
}

test('standalone token entry accepts root and /vision URLs and preserves the path', () => {
  const vision = parseStandaloneTokenFromUrl(
    'http://127.0.0.1:9001/vision?token=abc%20123&remember=0&project=2#note',
  );
  assert.equal(vision.token, 'abc 123');
  assert.equal(vision.remember, false);
  assert.equal(vision.hadToken, true);
  assert.equal(vision.cleanUrl, 'http://127.0.0.1:9001/vision?project=2#note');

  const root = parseStandaloneTokenFromUrl('http://127.0.0.1:9001/?token=local-secret');
  assert.equal(root.token, 'local-secret');
  assert.equal(root.remember, true);
  assert.equal(root.hadToken, true);
  assert.equal(root.cleanUrl, 'http://127.0.0.1:9001/');

  const untouched = 'http://127.0.0.1:9001/vision';
  assert.deepEqual(parseStandaloneTokenFromUrl(untouched), {
    token: null,
    remember: true,
    hadToken: false,
    cleanUrl: untouched,
  });

  const empty = parseStandaloneTokenFromUrl(
    'http://127.0.0.1:9001/vision?token=&remember=0&keep=1',
  );
  assert.equal(empty.token, null);
  assert.equal(empty.hadToken, false);
  assert.equal(empty.cleanUrl, 'http://127.0.0.1:9001/vision?keep=1');
});

test('standalone token storage is isolated, respects remember, and clears cleanly', () => {
  const local = new MemoryStorage();
  const session = new MemoryStorage();

  writeStandaloneStoredToken('remembered-token', true, local, session);
  assert.equal(local.getItem(STANDALONE_TOKEN_KEYS.token), 'remembered-token');
  assert.equal(session.getItem(STANDALONE_TOKEN_KEYS.sessionToken), null);
  assert.deepEqual(readStandaloneStoredToken(local, session), {
    token: 'remembered-token',
    remember: true,
  });

  writeStandaloneStoredToken('session-token', false, local, session);
  assert.equal(local.getItem(STANDALONE_TOKEN_KEYS.token), null);
  assert.equal(session.getItem(STANDALONE_TOKEN_KEYS.sessionToken), 'session-token');
  assert.equal(rememberedStandalonePreference(local), false);
  assert.deepEqual(readStandaloneStoredToken(local, session), {
    token: 'session-token',
    remember: false,
  });

  writeStandaloneStoredToken('', false, local, session);
  assert.equal(local.getItem(STANDALONE_TOKEN_KEYS.token), null);
  assert.equal(session.getItem(STANDALONE_TOKEN_KEYS.sessionToken), null);
  assert.deepEqual(readStandaloneStoredToken(local, session), {
    token: '',
    remember: false,
  });

  const throwing = {
    getItem() {
      throw new Error('storage disabled');
    },
    setItem() {
      throw new Error('storage disabled');
    },
    removeItem() {
      throw new Error('storage disabled');
    },
  };
  assert.equal(rememberedStandalonePreference(throwing), true);
  assert.deepEqual(readStandaloneStoredToken(throwing, throwing), {
    token: '',
    remember: true,
  });
});

test('standalone theme accepts valid modes, falls back to system, and resolves consistently', () => {
  assert.equal(parseVisionTheme('dark'), 'dark');
  assert.equal(parseVisionTheme('light'), 'light');
  assert.equal(parseVisionTheme('system'), 'system');
  assert.equal(parseVisionTheme('sepia'), 'system');
  assert.equal(parseVisionTheme(null), 'system');

  assert.equal(resolveVisionTheme('system', true), 'dark');
  assert.equal(resolveVisionTheme('system', false), 'light');
  assert.equal(resolveVisionTheme('light', true), 'light');
  assert.equal(resolveVisionTheme('dark', false), 'dark');

  const storage = new MemoryStorage();
  assert.equal(readVisionTheme(storage), 'system');
  writeVisionTheme('dark', storage);
  assert.equal(storage.getItem(VISION_THEME_STORAGE_KEY), 'dark');
  assert.equal(readVisionTheme(storage), 'dark');
  assert.equal(readVisionTheme(null), 'system');
});

test('standalone entry uses VisionPage, toast, theme, auth, and no host shell or router', async () => {
  const [main, app, css] = await Promise.all([
    readFile(new URL('../src/vision-main.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/vision-standalone/StandaloneApp.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/vision-standalone/vision-standalone.css', import.meta.url), 'utf8'),
  ]);

  assert.match(main, /applyInitialStandaloneTheme\(\)/);
  assert.match(main, /<StandaloneApp \/>/);
  assert.match(main, /document\.title = 'Meridian Vision'/);
  assert.doesNotMatch(main, /AppShell|router|lib\/api/);

  assert.match(app, /<VisionPage \/>/);
  assert.match(app, /<Toaster/);
  assert.match(app, /<ThemeSwitch/);
  assert.match(app, /<AuthScreen/);
  assert.match(app, /<FailureScreen/);
  assert.match(app, /<BootScreen/);
  assert.doesNotMatch(app, /AppShell|BrowserRouter|react-router|\/modules\/files|\/pages\/|\/lib\/api/);

  assert.match(css, /\.vision-standalone-main--ready \.vision-page/);
  assert.match(css, /\.vision-theme-switch/);
  assert.match(css, /@media \(max-width: 767px\)/);
});

test('standalone runtime handles only local system endpoint and shares pinned workspace client', async () => {
  const [runtime, session, visionApi, hostApi, http] = await Promise.all([
    readFile(new URL('../src/vision-standalone/runtime.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/vision-standalone/session.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/vision/api.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/lib/http.ts', import.meta.url), 'utf8'),
  ]);

  assert.match(runtime, /request<StandaloneSystemInfo>\('\/api\/system'/);
  assert.match(runtime, /pinWorkspace\(info\.workspaceId\)/);
  assert.match(runtime, /get_runtime/);
  assert.match(session, /meridian\.vision\.access_token/);
  assert.doesNotMatch(
    runtime,
    /\/api\/(?:pair|overview|events|sharing|files|groups|media|settings|library|downloads|clipboard)/,
  );
  assert.doesNotMatch(runtime, /initRuntime\(/);

  assert.match(visionApi, /from '\.\.\/\.\.\/lib\/http'/);
  assert.doesNotMatch(visionApi, /lib\/api/);
  assert.match(hostApi, /export \{ ApiError, apiUrl, errorMessage, request, toQuery \} from '\.\/http'/);
  assert.match(hostApi, /pinWorkspace\(system\.workspaceId\)/);
  assert.match(http, /if \(pinnedWorkspace && options\.method && options\.method !== 'GET'\)/);
  assert.match(http, /headers\.set\('X-Meridian-Workspace', pinnedWorkspace\)/);
});

test('vision feature sources no longer import host API or router', async () => {
  const paths = [
    '../src/modules/vision/VisionPage.tsx',
    '../src/modules/vision/api.ts',
    '../src/modules/vision/annotation/AnnotationWorkspace.tsx',
    '../src/modules/vision/assist/AssistTools.tsx',
    '../src/modules/vision/training/TrainingPanel.tsx',
    '../src/modules/vision/recognition/RecognitionPanel.tsx',
    '../src/modules/vision/actions/ActionPanel.tsx',
  ];
  const sources = await Promise.all(
    paths.map((path) => readFile(new URL(path, import.meta.url), 'utf8')),
  );
  for (const source of sources) {
    assert.doesNotMatch(source, /from ['"](?:\.\.\/)+lib\/api['"]/);
    assert.doesNotMatch(source, /from ['"]react-router/);
  }
});
