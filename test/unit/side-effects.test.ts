/// <reference types="node" />
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";

it("refuses to report side effects with an unmeasured entry", () => {
  const dist = mkdtempSync(join(tmpdir(), "explorers-build-"));
  try {
    cpSync(new URL("../../dist/", import.meta.url), dist, { recursive: true });
    writeFileSync(join(dist, "extra.mjs"), 'console.log("imported");\n');
    const result = spawnSync(process.execPath, ["scripts/side-effects.ts", dist], {
      cwd: new URL("../../", import.meta.url),
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No side effects check for dist/extra.mjs");
    expect(result.stdout).toBe("");
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});
