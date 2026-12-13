import { countThreadSearchOccurrences } from "@cheche/shared/threadSearch";

export interface TerminalFindMatch {
  readonly row: number;
  /** Zero-based occurrence within the row, independent of wide-cell column widths. */
  readonly index: number;
  readonly ordinal: number;
  readonly total: number;
}

/** Keep cumulative counts per matching row. A dense log can contain millions of occurrences. */
export class TerminalFindIndex {
  readonly query: string;
  private readonly rows: Array<{ row: number; end: number }> = [];

  constructor(query: string, text: string, start: { readonly x: number; readonly y: number }) {
    this.query = query;
    let end = 0;
    let from = 0;
    let row = start.y;
    // Ghostty omits leading blanks on the first row. Reveal reads whole, soft-wrapped rows.
    while (from < text.length) {
      const newline = text.indexOf("\n", from);
      const until = newline < 0 ? text.length : newline;
      const line = text.slice(from, text.charCodeAt(until - 1) === 13 ? until - 1 : until);
      const count = countThreadSearchOccurrences(
        from === 0 ? " ".repeat(start.x) + line : line,
        query,
      );
      if (count > 0) {
        end += count;
        this.rows.push({ row, end });
      }
      row++;
      from = until + 1;
    }
  }

  private lowerBound(key: "row" | "end", value: number): number {
    let low = 0;
    let high = this.rows.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.rows[mid]![key] < value) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  step(current: TerminalFindMatch | null, forward: boolean): TerminalFindMatch | null {
    const total = this.rows.at(-1)?.end ?? 0;
    if (total === 0) return null;
    // New output may have removed the active occurrence. Step from its insertion point.
    const at = current ? this.lowerBound("row", current.row) : this.rows.length;
    const row = this.rows[at];
    const before = this.rows[at - 1]?.end ?? 0;
    const cursor =
      current && row?.row === current.row
        ? Math.min(row.end, before + current.index + (forward ? 1 : 0))
        : before;
    const ordinal = (cursor + (forward ? 0 : -1) + total) % total;
    const next = this.lowerBound("end", ordinal + 1);
    return {
      row: this.rows[next]!.row,
      index: ordinal - (this.rows[next - 1]?.end ?? 0),
      ordinal,
      total,
    };
  }
}
