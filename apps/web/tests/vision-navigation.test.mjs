import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mobileNavigation } from '../src/platform/mobileNavigation.ts';

test('registry tolerates an undefined compile-time vision global', async () => {
  const previous = globalThis.__VISION__;
  Object.assign(globalThis, {
    __DOWNLOADS__: true,
    __LIBRARY__: true,
    __CLIPBOARD__: true,
    __BOOKS__: true,
    __VIDEOS__: true,
  });
  delete globalThis.__VISION__;
  try {
    const registry = await import('../src/platform/registry.ts?vision=unset');
    assert.equal(
      registry.MEDIA_VAULT_MODULE.navItems.some((item) => item.id === 'vision'),
      false,
    );
    assert.equal(registry.visionVisible({ visionEnabled: true, localAccess: true }), false);
    assert.equal(
      registry.primaryNav({ visionEnabled: true }).some((item) => item.id === 'vision'),
      false,
    );
  } finally {
    if (previous === undefined) delete globalThis.__VISION__;
    else globalThis.__VISION__ = previous;
  }
});

test('vision navigation is compiled for regular web builds and gated by local server capability', async () => {
  Object.assign(globalThis, {
    __DOWNLOADS__: true,
    __LIBRARY__: true,
    __CLIPBOARD__: true,
    __BOOKS__: true,
    __VIDEOS__: true,
    __VISION__: true,
  });
  const registry = await import('../src/platform/registry.ts?vision=enabled');
  const vision = registry.MEDIA_VAULT_MODULE.navItems.find((item) => item.id === 'vision');
  assert.ok(vision);
  assert.equal(vision.label, '视觉训练');
  assert.equal(vision.shortLabel, '视觉');
  assert.equal(vision.to, '/vision');
  assert.equal(registry.visionVisible({ visionEnabled: true, localAccess: true }), true);
  assert.equal(registry.visionVisible({ visionEnabled: true, localAccess: false }), false);
  assert.equal(registry.visionVisible({ visionEnabled: false, localAccess: true }), false);
  assert.equal(registry.visionVisible({ visionEnabled: true }), false);

  const enabledNav = registry.primaryNav({ visionEnabled: true });
  assert.equal(enabledNav.some((item) => item.id === 'vision' && item.to === '/vision'), true);
  assert.equal(
    registry.primaryNav({ visionEnabled: false }).some((item) => item.id === 'vision'),
    false,
  );
  assert.equal(registry.findNavItem('/vision', { visionEnabled: true }).id, 'vision');
  assert.equal(registry.findNavItem('/vision', { visionEnabled: false }).id, 'files');
  assert.equal(
    registry.findNavItem('/vision', { visionEnabled: true }).shortLabel,
    '视觉',
  );

  const mobile = mobileNavigation(enabledNav);
  assert.equal(
    [...mobile.visible, ...mobile.more].some((item) => item.id === 'vision'),
    true,
  );
  assert.equal(mobile.more.some((item) => item.id === 'vision'), true);
  assert.deepEqual(
    mobileNavigation([{ id: 'files' }, { id: 'vision' }]).visible.map((item) => item.id),
    ['files', 'vision'],
  );

  globalThis.__VISION__ = false;
  const compiledOut = await import('../src/platform/registry.ts?vision=disabled');
  assert.equal(
    compiledOut.MEDIA_VAULT_MODULE.navItems.some((item) => item.id === 'vision'),
    false,
  );
  assert.equal(compiledOut.visionVisible({ visionEnabled: true, localAccess: true }), false);
  assert.equal(
    compiledOut.primaryNav({ visionEnabled: true }).some((item) => item.id === 'vision'),
    false,
  );
});

test('router, shell and command palette use the lazy vision entry without new polling', async () => {
  const [router, shell, sidebar, mobile, palette, viteConfig, featureTypes] =
    await Promise.all([
      readFile(new URL('../src/app/router.tsx', import.meta.url), 'utf8'),
      readFile(new URL('../src/platform/shell/AppShell.tsx', import.meta.url), 'utf8'),
      readFile(new URL('../src/platform/shell/Sidebar.tsx', import.meta.url), 'utf8'),
      readFile(new URL('../src/platform/shell/MobileNav.tsx', import.meta.url), 'utf8'),
      readFile(new URL('../src/platform/shell/CommandPalette.tsx', import.meta.url), 'utf8'),
      readFile(new URL('../vite.config.ts', import.meta.url), 'utf8'),
      readFile(new URL('../src/features.d.ts', import.meta.url), 'utf8'),
    ]);

  assert.match(
    router,
    /const VisionPage = __VISION__ \? lazy\(\(\) => import\('\.\.\/modules\/vision\/VisionPage'\)\) : null;/,
  );
  assert.match(router, /visionVisible/);
  assert.match(router, /VisionPage && visionEnabled/);
  assert.match(router, /path="vision"/);
  assert.match(router, /<VisionPage \/>/);
  assert.match(shell, /visionVisible\(system\)/);
  assert.match(shell, /findNavItem\(location\.pathname, \{ visionEnabled \}\)/);
  assert.match(shell, /<Sidebar[\s\S]*?visionEnabled=\{visionEnabled\}/);
  assert.match(shell, /<MobileNav[^>]*visionEnabled=\{visionEnabled\}/);
  assert.match(sidebar, /item\.id !== 'vision' \|\| visionEnabled/);
  assert.match(mobile, /primaryNav\(\{ visionEnabled \}\)/);
  assert.match(palette, /primaryNav\(\{ visionEnabled \}\)/);
  assert.match(viteConfig, /__VISION__/);
  assert.match(viteConfig, /regularWebBuild \|\| features\.includes\('vision'\)/);
  assert.match(featureTypes, /declare const __VISION__: boolean;/);
});
