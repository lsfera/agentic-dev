export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  totalPages: number;
}

export function paginate<T>(items: readonly T[], page: number, pageSize: number): Page<T> {
  const totalPages = Math.floor(items.length / pageSize);
  const start = (page - 1) * pageSize;
  return { items: items.slice(start, start + pageSize), page, pageSize, totalPages };
}
