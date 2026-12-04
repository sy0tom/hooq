import { describe, expect, test } from "bun:test";
import {
  AllowlistError,
  compileAllowlist,
  findUnsupportedSyntax,
} from "../../src/allowlist.ts";

describe("compileAllowlist", () => {
  test("denies everything when the list is empty", () => {
    const allowlist = compileAllowlist([], false);
    expect(allowlist.isAllowed("echo hello")).toBe(false);
  });

  test("allows everything when allowAll is true", () => {
    const allowlist = compileAllowlist([], true);
    expect(allowlist.isAllowed("rm -rf /tmp/x")).toBe(true);
  });

  test("requires the whole command to match", () => {
    const allowlist = compileAllowlist(["echo [a-z ]+"], false);
    expect(allowlist.isAllowed("echo hello")).toBe(true);
    expect(allowlist.isAllowed("echo hello; rm x")).toBe(false);
    expect(allowlist.isAllowed("xecho hello")).toBe(false);
    expect(allowlist.isAllowed("echo hello\nrm x")).toBe(false);
  });

  test("keeps alternation inside the anchors", () => {
    const allowlist = compileAllowlist(["echo a|echo b"], false);
    expect(allowlist.isAllowed("echo a")).toBe(true);
    expect(allowlist.isAllowed("echo a; rm x")).toBe(false);
    expect(allowlist.isAllowed("rm x; echo b")).toBe(false);
  });

  test("rejects patterns that escape the anchors with unbalanced groups", () => {
    expect(() => compileAllowlist(["echo a)|(.*"], false)).toThrow(
      AllowlistError,
    );
  });

  test("rejects invalid patterns", () => {
    expect(() => compileAllowlist(["[a-"], false)).toThrow(AllowlistError);
  });

  test("matches any of several patterns", () => {
    const allowlist = compileAllowlist(["echo [a-z]+", "sleep [0-9]+"], false);
    expect(allowlist.isAllowed("sleep 1")).toBe(true);
    expect(allowlist.size).toBe(2);
  });
});

describe("findUnsupportedSyntax", () => {
  test.each([
    ["a(?=b)", "lookaround"],
    ["a(?!b)", "lookaround"],
    ["(?<=a)b", "lookaround"],
    ["(?<!a)b", "lookaround"],
    ["(a)\\1", "backreference"],
    ["(?<x>a)\\k<x>", "named backreference"],
  ])("%p uses %p", (pattern, kind) => {
    expect(findUnsupportedSyntax(pattern)).toBe(kind);
  });

  test.each([
    "echo [a-z]+",
    "(?<name>a)b",
    "(?:a|b)",
    "\\(\\?=",
    "[(?=]",
    "a\\\\1",
  ])("%p is supported", (pattern) => {
    expect(findUnsupportedSyntax(pattern)).toBeNull();
  });
});
