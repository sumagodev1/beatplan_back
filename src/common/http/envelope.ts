/** Return `paginated(data, nextCursor, hasMore)` from a controller to add the `pagination` block to the envelope. */
export class Paginated<T> {
  constructor(
    readonly data: T,
    readonly nextCursor: string | null,
    readonly hasMore: boolean,
    readonly page?: { page: number; pageSize: number; total: number },
  ) {}
}
export const paginated = <T>(data: T, nextCursor: string | null, hasMore: boolean) =>
  new Paginated(data, nextCursor, hasMore);

/** Page-based list (admin screens): nextCursor is the next page number as a string. */
export function paged<T>(items: T[], page: number, pageSize: number, total: number): Paginated<T[]> {
  const hasMore = page * pageSize < total;
  return new Paginated(items, hasMore ? String(page + 1) : null, hasMore, { page, pageSize, total });
}
