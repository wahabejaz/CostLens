/**
 * Splits a shell-style CLI argument string into an argv array without invoking a shell,
 * preserving Windows path backslashes (only escaping quotes, whitespace, or backslashes
 * where applicable).
 */
export function parseCliArgs(rawInput: string): string[] {
  const args: string[] = [];
  let current = '';
  let quoteChar: '"' | "'" | null = null;
  const trimmed = rawInput.trim();

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = i + 1 < trimmed.length ? trimmed[i + 1] : '';

    if (ch === '\\' && quoteChar !== "'") {
      if (quoteChar === '"') {
        if (next === '"' || next === '\\') {
          current += next;
          i++;
          continue;
        }
        current += ch;
        continue;
      }
      if (next === '"' || next === "'" || next === '\\' || /\s/.test(next)) {
        current += next;
        i++;
        continue;
      }
      current += ch;
      continue;
    }

    if (quoteChar) {
      if (ch === quoteChar) {
        quoteChar = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
      continue;
    }

    current += ch;
  }

  if (current.length > 0) {
    args.push(current);
  }
  return args;
}
