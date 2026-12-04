export class AllowlistError extends Error {}

export type Allowlist = {
  readonly allowAll: boolean;
  readonly size: number;
  isAllowed(command: string): boolean;
};

/**
 * Rust の `regex` クレートが対応していない構文を探す。
 * 見つかった構文の名前を返し、なければ null を返す。
 */
export function findUnsupportedSyntax(pattern: string): string | null {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!inClass && next !== undefined && next >= "1" && next <= "9") {
        return "backreference";
      }
      if (!inClass && next === "k" && pattern[i + 2] === "<") {
        return "named backreference";
      }
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(" && pattern[i + 1] === "?") {
      const rest = pattern.slice(i + 2, i + 4);
      if (
        rest.startsWith("=") ||
        rest.startsWith("!") ||
        rest === "<=" ||
        rest === "<!"
      ) {
        return "lookaround";
      }
    }
  }
  return null;
}

function compilePattern(pattern: string, index: number): RegExp {
  const unsupported = findUnsupportedSyntax(pattern);
  if (unsupported !== null) {
    throw new AllowlistError(
      `allowlist[${index}]: ${unsupported} is not supported`,
    );
  }
  // 単体でコンパイルできることを先に確かめる。`a)|(b` のような括弧の閉じ忘れが
  // `^(?:a)|(b)$` になり、全体一致を外れるのを防ぐため。
  try {
    new RegExp(pattern, "u");
  } catch (error) {
    throw new AllowlistError(
      `allowlist[${index}]: ${(error as Error).message}`,
    );
  }
  return new RegExp(`^(?:${pattern})$`, "u");
}

export function compileAllowlist(
  patterns: readonly string[],
  allowAll: boolean,
): Allowlist {
  const regexps = patterns.map(compilePattern);
  return {
    allowAll,
    size: regexps.length,
    isAllowed: (command) =>
      allowAll || regexps.some((regexp) => regexp.test(command)),
  };
}
