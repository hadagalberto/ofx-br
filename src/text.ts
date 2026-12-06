export interface LineCursor {
  scanned: number;
  line: number;
  lineStart: number;
}

/** Resolves 1-based positions in ascending order, counting CRLF as one break. */
export function advanceLineColumn(
  text: string,
  offset: number,
  cursor: LineCursor,
): { line: number; column: number } {
  const limit = Math.min(offset, text.length);
  for (let i = cursor.scanned; i < limit; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0a || code === 0x0d) {
      if (code === 0x0d || text.charCodeAt(i - 1) !== 0x0d) {
        cursor.line++;
      }
      cursor.lineStart = i + 1;
    }
  }
  cursor.scanned = limit;
  return { line: cursor.line, column: offset - cursor.lineStart + 1 };
}

export function offsetToLineColumn(text: string, offset: number): { line: number; column: number } {
  return advanceLineColumn(text, offset, { scanned: 0, line: 1, lineStart: 0 });
}

/** Quotes an input field for diagnostics without copying a potentially huge value. */
export function quoteField(text: string): string {
  const limit = 80;
  return JSON.stringify(text.length > limit ? `${text.slice(0, limit)}…` : text);
}
