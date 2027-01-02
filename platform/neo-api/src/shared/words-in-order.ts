/**
 * True when every pattern is found after the one before it. A single `first[\s\S]*second[\s\S]*third` pattern gives
 * the same answer, but tries every pair again, and a long message of repeated words then stops the server for minutes.
 * Each pattern starts and ends at a whole word, and no two of them share a word.
 */
export function inOrder(text: string, ...patterns: RegExp[]): boolean {
  let rest = text;
  return patterns.every((pattern) => {
    const found = pattern.exec(rest);
    if (found) rest = rest.slice(found.index + found[0].length);
    return found !== null;
  });
}

/** The same within one line, as `first.*second` reads it. */
export function inOrderOnOneLine(text: string, ...patterns: RegExp[]): boolean {
  return text.split(/[\n\r\u2028\u2029]/).some((line) => inOrder(line, ...patterns));
}
