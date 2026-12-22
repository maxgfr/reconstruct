import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe(".releaserc.json header patterns", () => {
  const config = JSON.parse(readFileSync(new URL("../.releaserc.json", import.meta.url), "utf8")) as {
    plugins: [string, { parserOpts?: Record<string, string> }][];
  };
  const parsers = config.plugins.flatMap(([, options]) => (options.parserOpts ? [options.parserOpts] : []));

  it("reads a `!` after the type or its scope as breaking, and nowhere else", () => {
    expect(parsers).toHaveLength(2);
    for (const { headerPattern, breakingHeaderPattern } of parsers) {
      const read = (header: string) => [
        new RegExp(headerPattern as string).exec(header)?.slice(1, 3),
        new RegExp(breakingHeaderPattern as string).test(header),
      ];
      expect(read("feat: x")).toEqual([["feat", undefined], false]);
      expect(read("fix(core): x")).toEqual([["fix", "core"], false]);
      expect(read("feat!: x")).toEqual([["feat", undefined], true]);
      expect(read("fix(core)!: x")).toEqual([["fix", "core"], true]);
      expect(read("fix(parser): accept feat(api)!: in headers")).toEqual([["fix", "parser"], false]);
    }
  });
});
