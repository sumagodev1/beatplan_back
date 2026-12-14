/** Return `paginated(data, nextCursor, hasMore)` from a controller to add the `pagination` block to the envelope. */
export class Paginated<T> {
  constructor(
    readonly data: T,
    readonly nextCursor: string | null,
    readonly hasMore: boolean,
  ) {}
}
export const paginated = <T>(data: T, nextCursor: string | null, hasMore: boolean) =>
  new Paginated(data, nextCursor, hasMore);
