// Report a fixed status only. Never return markup, page text, form values,
// referral parameters, account identifiers or challenge data.
(chapterReady) => {
  const { origin, pathname } = location;
  const fan = origin === 'https://fanqienovel.com';
  const red = origin === 'https://chun18.com';
  if (!fan && !red) return 'failed';

  const code = globalThis.performance?.getEntriesByType?.('navigation')?.[0]?.responseStatus || 0;
  const visible = (element) => {
    if (!element?.getClientRects().length || element.closest('[hidden],[aria-hidden="true"]')) return false;
    const css = getComputedStyle(element);
    return css.visibility === 'visible' && css.display !== 'none' && Number(css.opacity) > 0;
  };
  if (code === 429) return 'limited';
  if (code === 401) return 'login';
  if (document.readyState === 'loading') return 'loading';
  // Keep an interactive verification screen visible so the reader can
  // complete the site's own flow. Do not treat a bare denial as a login.
  if (
    Array.from(
      document.querySelectorAll(
        '#challenge-form,#challenge-stage,.captcha-container,.cf-turnstile,iframe[src^="https://challenges.cloudflare.com/"]',
      ),
    ).some(visible)
  )
    return 'verify';
  if (code === 403 && Array.from(document.querySelectorAll('form, [role="dialog"]')).some(visible))
    return 'verify';
  if (code === 403 || (!code && /^(403\b|Access denied\b|Forbidden\b|拒绝访问)/i.test(document.title.trim())))
    return 'denied';
  if (code >= 400) return 'failed';
  if (document.readyState !== 'complete' && !chapterReady) return 'loading';
  if (Array.from(document.querySelectorAll('.login-modal.show,.login-required')).some(visible)) return 'login';
  const chapter = fan
    ? /^\/reader\/[0-9]{1,24}\/?$/.test(pathname)
    : /^\/book\/[\w-]+\/[\w-]+\/(?!catalog\/?$)[\w-]+\/?$/.test(pathname);
  if (chapter) {
    if (document.fonts?.status === 'loading') return 'loading';
    return chapterReady ? 'ready' : 'incomplete';
  }
  const work = fan ? /^\/page\/[0-9]{1,24}\/?$/.test(pathname) : /^\/book\/[\w-]+\/[\w-]+\/?$/.test(pathname);
  if (work && !visible(document.querySelector(fan ? '.info-name h1' : 'h1.book-title'))) return 'incomplete';
  if (!document.body?.childElementCount) return 'incomplete';
  return 'ready';
};
