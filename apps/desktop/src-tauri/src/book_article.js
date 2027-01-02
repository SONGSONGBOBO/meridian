// Renders only visible paragraphs on a confirmed public page. No HTML,
// script, font files, raw glyphs, clipboard or account details are returned.
// PAGE_NUMBER is replaced only with a checked unsigned integer by the host.
(() => {
  // prettier-ignore
  const index = Number(/*PAGE_NUMBER*/0);
  const fan =
    location.origin === 'https://fanqienovel.com' && /^\/reader\/[0-9]{1,24}$/.test(location.pathname);
  const red =
    location.origin === 'https://chun18.com' && /^\/book\/[\w-]+\/[\w-]+\/[\w-]+$/.test(location.pathname);
  if (!(fan || red) || location.search || location.hash) return { state: 'blocked' };
  const navigation = performance.getEntriesByType('navigation')[0];
  const status = navigation?.responseStatus;
  if (status === 403) return { state: 'denied' };
  if (status === 429) return { state: 'limited' };
  if (status >= 400) return { state: 'blocked' };
  // Chun's ancillary resources can still be loading long after its DOM and
  // typeface are complete. Require a successful navigation and completed
  // DOMContentLoaded handlers before considering this faster path.
  const parsed =
    red && status === 200 && document.readyState === 'interactive' && navigation?.domContentLoadedEventEnd > 0;
  if ((!parsed && document.readyState !== 'complete') || document.fonts?.status === 'loading')
    return { state: 'loading' };
  const shown = (el) => {
    const style = getComputedStyle(el);
    return (
      el.getClientRects().length > 0 &&
      style.visibility === 'visible' &&
      style.display !== 'none' &&
      Number(style.opacity) > 0 &&
      !el.closest('[aria-hidden="true"],[hidden]')
    );
  };
  if (
    document.querySelector('#challenge-form,.reader-paywall,.vip-lock,.chapter-item-lock,[data-locked="1"]') ||
    Array.from(
      document.querySelectorAll(
        'dialog[open],[aria-modal="true"],.login-modal,.modal.show,.captcha-container,#challenge-stage,.cf-turnstile,iframe[src^="https://challenges.cloudflare.com/"]',
      ),
    ).some(shown)
  )
    return { state: 'blocked' };
  const title = document.querySelector(fan ? '.muye-reader-title' : '.chapter-title');
  const root = document.querySelector(fan ? '.muye-reader-content' : '#reader-content.reader-content');
  if (/^(403|429|访问受限|访问过于频繁|Just a moment|Access denied|Forbidden)/i.test(document.title.trim()))
    return { state: 'blocked' };
  if (!root || !title || root.getAttribute('aria-busy') === 'true') return { state: 'loading' };
  if (!shown(root) || !shown(title)) return { state: 'unavailable' };
  const nodes = root.querySelectorAll('p,h1,h2,h3,h4,h5,h6');
  if (
    !nodes.length ||
    nodes.length > 8192 ||
    root.querySelector(
      'iframe,form,.read-more,.login-required,.vip,[hidden],img,picture,svg,audio,video,canvas,object,embed',
    )
  )
    return { state: 'unavailable' };
  const rows = [];
  let characters = 0,
    layoutCheck = 0;
  for (const p of nodes) {
    if (!p.textContent?.trim()) continue;
    if (!shown(p)) return { state: 'incomplete' };
    const text = p.innerText.trim();
    if (!text) continue;
    if (
      /登录后[可查阅]|试读结束|请先登录|购买本章|本章为付费章节|请完成验证码|请完成安全验证|订阅后继续阅读|扫码下载APP免费读/.test(
        text,
      )
    )
      return { state: 'blocked' };
    const length = Array.from(text.replace(/\s/gu, '')).length;
    layoutCheck = (Math.imul(layoutCheck, 16777619) ^ length) >>> 0;
    characters += length;
    if (characters > 160000) return { state: 'oversized' };
    rows.push({ text, family: getComputedStyle(p).fontFamily, heading: p.tagName !== 'P' });
  }
  if (!rows.length) return { state: 'unavailable' };
  if (Array.from(root.innerText.replace(/\s/gu, '')).length !== characters) return { state: 'incomplete' };
  // Require the actual article's primary webfont. An unloaded font must
  // not be silently replaced by the OS fallback and exported as tofu.
  const families = new Set(
    Array.from(document.fonts || [])
      .filter((f) => f.status === 'loaded')
      .map((f) => f.family.replace(/["']/g, '').toLowerCase()),
  );
  for (const { family, text } of rows) {
    const first = family.split(',')[0].trim().replace(/["']/g, '').toLowerCase();
    if (!families.has(first) || !document.fonts.check('36px ' + family, text)) return { state: 'fonts' };
  }
  // Standard browser typesetting into a single, bounded raster page. Keep one
  // sheet's lines at a time. Never decode or reconstruct custom glyph maps.
  const width = 960,
    font = 38,
    unit = 60,
    columns = 23,
    per = 22,
    pad = 24;
  let line = 0;
  const part = [];
  for (const row of rows) {
    for (const paragraph of row.text.split(/\r?\n/)) {
      if (!paragraph.trim()) continue;
      const chars = Array.from(paragraph.trim());
      for (let start = 0; start < chars.length; ) {
        const indent = !row.heading && start === 0 ? 2 : 0;
        let end = Math.min(chars.length, start + columns - indent);
        if (end < chars.length && /[。，；、！？：）”’》〉…]/u.test(chars[end])) end++;
        if (end < chars.length && /[（“‘《〈]/u.test(chars[end - 1])) end--;
        if (Math.floor(line / per) === index)
          part.push({
            text: chars.slice(start, end).join(''),
            family: row.family,
            indent,
            heading: row.heading,
          });
        start = end;
        line++;
      }
    }
  }
  const pages = Math.ceil(line / per);
  if (!part.length || pages > 160) return { state: 'oversized' };
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = part.length * unit + pad * 2;
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  if (!ctx) return { state: 'unavailable' };
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, canvas.height);
  ctx.fillStyle = '#181a20';
  ctx.textBaseline = 'middle';
  part.forEach((row, i) => {
    ctx.font = (row.heading ? 'bold ' : '') + font + 'px ' + row.family;
    ctx.textAlign = row.heading ? 'center' : 'left';
    const left = pad + row.indent * font;
    ctx.fillText(row.text, row.heading ? width / 2 : left, pad + unit * (i + 0.5), width - pad - left);
  });
  // Use neutral grey values representable exactly by a 4-bit PNG. This
  // removes coloured fringes on mobile and compresses well with lossless PNG.
  const pixels = ctx.getImageData(0, 0, width, canvas.height);
  const data = pixels.data;
  let ink = 0;
  for (let i = 0; i < data.length; i += 4) {
    const gray = (data[i] * 54 + data[i + 1] * 183 + data[i + 2] * 19) >> 8;
    const value = gray >= 240 ? 255 : Math.min(238, Math.floor((gray + 17) / 34) * 34);
    data[i] = data[i + 1] = data[i + 2] = value;
    if (value < 128) ink++;
  }
  if (ink < 4 || ink > width * canvas.height * 0.6) return { state: 'incomplete' };
  ctx.putImageData(pixels, 0, 0);
  const image = canvas.toDataURL('image/png');
  if (!image.startsWith('data:image/png;base64,') || image.length > 1800000) return { state: 'oversized' };
  return {
    state: 'page',
    title: title.innerText.trim().slice(0, 220),
    characters,
    layoutCheck: String(layoutCheck),
    paragraphs: rows.length,
    pages,
    index,
    width,
    height: canvas.height,
    image,
  };
})();
