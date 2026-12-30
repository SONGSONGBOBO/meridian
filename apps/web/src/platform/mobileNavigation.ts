// Five touch targets fit a narrow phone. Keep frequently used destinations
// stable and put additional modules and settings in the bottom sheet.
export function mobileNavigation<T extends { id: string }>(
  items: T[],
  permissions?: { clipboard: boolean; downloads: boolean } | null,
) {
  const allowed = items.filter((item) => {
    if (item.id === 'downloads') return permissions?.downloads !== false;
    if (item.id === 'clipboard') return permissions?.clipboard !== false;
    return true;
  });
  if (allowed.length <= 5) return { visible: allowed, more: [] as T[] };
  const primary = items.some((item) => item.id === 'videos')
    ? ['files', 'videos', 'downloads', 'clipboard']
    : ['files', 'downloads', 'library', 'clipboard'];
  const visible = allowed.filter((item) => primary.includes(item.id));
  for (const item of allowed) {
    if (visible.length === 4) break;
    if (item.id !== 'settings' && !visible.includes(item)) visible.push(item);
  }
  return { visible, more: allowed.filter((item) => !visible.includes(item)) };
}
