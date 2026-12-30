import { execFileSync } from "node:child_process";
import { globSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";
import manifest from "../../package.json" with { type: "json" };

it("ships both lookup skills where Pi and OMP discover them", () => {
  const cwd = resolve(import.meta.dirname, "../..");
  const output = execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
    cwd,
    encoding: "utf8",
  });
  const packages = JSON.parse(output) as Record<string, { files: { path: string }[] }>;
  const packed = Object.values(packages).flatMap(({ files }) => files.map((file) => file.path));
  const skills = globSync("skills/*/SKILL.md", { cwd });

  expect(skills).toEqual(
    expect.arrayContaining([
      "skills/explorers-balance/SKILL.md",
      "skills/explorers-transaction/SKILL.md",
    ]),
  );
  expect(packed).toEqual(expect.arrayContaining(skills));
  expect(manifest.pi.skills).toContain("./skills");
});
