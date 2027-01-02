let diffCountFormat: Intl.NumberFormat | undefined;

export function formatDiffCount(count: number): string {
  return (diffCountFormat ??= new Intl.NumberFormat()).format(count);
}
