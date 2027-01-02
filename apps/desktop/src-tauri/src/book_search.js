// This fixed command is run only on an explicit click, on the already visible
// first-party search page. No resource loads, page traversal or form access.
(() => {
  const { origin, pathname } = location;
  if (
    !(
      (origin === 'https://fanqienovel.com' && /^\/search\/[^/]+\/?$/.test(pathname)) ||
      (origin === 'https://chun18.com' && /^\/search\/?$/.test(pathname))
    )
  )
    return [];
  const links = document.querySelectorAll('a[href]');
  const works = new Map();
  for (let i = 0; i < Math.min(links.length, 1200) && works.size < 60; i++) {
    const a = links[i];
    if (!a.getClientRects().length || a.closest('header,footer,nav,aside,[hidden],[aria-hidden="true"]'))
      continue;
    const raw = a.getAttribute('href');
    if (!raw || raw.length > 1024) continue;
    let u;
    try {
      u = new URL(raw, origin);
    } catch {
      continue;
    }
    if (u.origin !== origin || u.username || u.password) continue;
    if (
      origin === 'https://fanqienovel.com'
        ? !/^\/page\/[0-9]{1,24}\/?$/.test(u.pathname)
        : !/^\/book\/[\w-]{1,220}\/[\w-]{1,220}\/?$/.test(u.pathname)
    )
      continue;
    const address = origin + u.pathname.replace(/\/$/, '');
    const title = (
      a.getAttribute('title') ||
      a.querySelector('img[alt]')?.getAttribute('alt') ||
      a.querySelector('h2,h3,h4,.title,.book-name')?.innerText ||
      a.innerText ||
      ''
    )
      .trim()
      .split(/\r?\n/)[0]
      .slice(0, 120);
    if (!works.get(address)) works.set(address, title);
  }
  if (!works.size && origin === 'https://fanqienovel.com') {
    const shown = (selector) => document.querySelector(selector)?.getClientRects().length;
    if (shown('.muye-search-book-list .search-book-item')) return 'cards';
    if (shown('.muye-search-empty')) return 'empty';
    if (document.readyState !== 'complete' || shown('.muye-search .byte-spin')) return 'pending';
  }
  return Array.from(works);
})();
