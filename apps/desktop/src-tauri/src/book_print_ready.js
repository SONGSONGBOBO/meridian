// No text, form data, images or account information leave the original site.
// A document-level print must not start on a shell, dialog or login page.
(() => {
  const { origin, pathname } = location;
  const timing = globalThis.performance?.getEntriesByType?.('navigation')?.[0];
  if (timing?.responseStatus >= 400 || document.fonts?.status === 'loading') return false;
  // A public chapter can be readable while unrelated page resources load.
  const parsed =
    origin === 'https://chun18.com' &&
    document.readyState === 'interactive' &&
    timing?.responseStatus === 200 &&
    timing.domContentLoadedEventEnd > 0;
  if (!parsed && document.readyState !== 'complete') return false;
  const selector =
    origin === 'https://fanqienovel.com' && /^\/reader\/[0-9]{1,24}$/.test(pathname)
      ? '.muye-reader-content'
      : origin === 'https://chun18.com' && /^\/book\/[\w-]+\/[\w-]+\/[\w-]+$/.test(pathname)
        ? '#reader-content.reader-content'
        : '';
  if (!selector) return false;
  const body = document.querySelector(selector);
  if (!body || body.getBoundingClientRect().height < 32 || body.getAttribute('aria-busy') === 'true')
    return false;
  const paragraph = body.querySelector('p,section,.paragraph');
  if (!paragraph) return false;
  if (
    parsed &&
    (!paragraph.getClientRects().length ||
      !document.fonts?.check('20px ' + getComputedStyle(paragraph).fontFamily))
  )
    return false;
  for (const mask of document.querySelectorAll(
    'dialog[open],[aria-modal="true"],.chapter-item-lock,.reader-paywall,.vip-lock,.login-modal,.modal.show,.captcha-container,#challenge-stage,#challenge-form',
  )) {
    if (mask.getClientRects().length) return false;
  }
  return true;
})();
