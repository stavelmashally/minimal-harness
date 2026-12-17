import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { list } from "tar";
import type { SandboxBackend } from "../sandbox/sandbox.ts";

// Hash the archived bytes. A background command can change a file after tar reads it.
export async function snapshot(backend: SandboxBackend, dir: string) {
  const archive = join(dir, "workspace.tar.gz");
  await pipeline(backend.archive(), createWriteStream(archive));
  const rows: { path: string; size: number; hash: string }[] = [];
  await list({
    file: archive,
    strict: true,
    async onEntry(entry) {
      if (entry.type !== "File") return;
      const hash = createHash("sha256");
      for await (const chunk of entry.body) hash.update(chunk);
      rows.push({
        path: entry.path.replace(/^\.\//, ""),
        size: entry.size,
        hash: hash.digest("hex"),
      });
    },
  });
  rows.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const lines = rows.map(
    (row) => [JSON.stringify(row.path).slice(1, -1), row.size, row.hash].join("\t") + "\n",
  );
  await writeFile(join(dir, "files.tsv"), lines.join(""));
}
