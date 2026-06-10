/**
 * tests/unit/parseSearchTerms.test.ts — global-search query tokenization
 */

import { describe, it, expect } from "vitest";
import { parseSearchTerms } from "../../src/services/searchService.js";

describe("parseSearchTerms", () => {
  it("returns a single term for one word", () => {
    expect(parseSearchTerms("corphardware")).toEqual(["corphardware"]);
  });

  it("splits space-separated words into multiple terms", () => {
    expect(parseSearchTerms("corphardware metro")).toEqual(["corphardware", "metro"]);
  });

  it("collapses runs of whitespace and trims edges", () => {
    expect(parseSearchTerms("  corphardware    metro  ")).toEqual(["corphardware", "metro"]);
    expect(parseSearchTerms("a\tb\nc")).toEqual(["a", "b", "c"]);
  });

  it("keeps a double-quoted phrase as one term", () => {
    expect(parseSearchTerms('"example co"')).toEqual(["example co"]);
  });

  it("mixes quoted phrases and bare words", () => {
    expect(parseSearchTerms('"example co" metro')).toEqual(["example co", "metro"]);
    expect(parseSearchTerms('metro "example co" sw01')).toEqual([
      "metro",
      "example co",
      "sw01",
    ]);
  });

  it("tolerates an unterminated opening quote (rest becomes one phrase)", () => {
    expect(parseSearchTerms('metro "example co')).toEqual(["metro", "example co"]);
  });

  it("drops empty quoted phrases", () => {
    expect(parseSearchTerms('"" metro')).toEqual(["metro"]);
    expect(parseSearchTerms('metro ""')).toEqual(["metro"]);
  });

  it("returns an empty array for empty / whitespace-only / quotes-only input", () => {
    expect(parseSearchTerms("")).toEqual([]);
    expect(parseSearchTerms("   ")).toEqual([]);
    expect(parseSearchTerms('""')).toEqual([]);
    expect(parseSearchTerms('"')).toEqual([]);
  });

  it("preserves internal punctuation within a term", () => {
    expect(parseSearchTerms("10.1.1.0/24")).toEqual(["10.1.1.0/24"]);
    expect(parseSearchTerms("aa:bb:cc:dd:ee:ff")).toEqual(["aa:bb:cc:dd:ee:ff"]);
  });
});
