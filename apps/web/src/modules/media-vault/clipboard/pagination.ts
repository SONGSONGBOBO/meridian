export function clipboardPage(total: number, limit: number, requested: number) {
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(pages, Math.max(1, requested));
  return { page, pages, offset: (page - 1) * limit };
}
