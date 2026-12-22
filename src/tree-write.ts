import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

// Every file the engine writes or deletes belongs to one output tree. A
// symbolic link inside that tree can point anywhere, and the filesystem follows
// it: writing `SUMMARY.md` through a link to `../repo/notes.md` replaced the
// user's notes. So a path is resolved before it is touched, and one that leaves
// the tree is refused. The tree itself may be reached through a link.

function leaves(root: string, real: string): boolean {
  const rel = relative(root, real);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** The first link on the way to `rel` that leads outside the tree (or nowhere), or undefined when the path stays inside. */
function escapingLink(outDir: string, rel: string): string | undefined {
  let root: string;
  try {
    root = realpathSync(outDir);
  } catch {
    return undefined; // no tree yet, so no link in it
  }
  let at = root;
  for (const part of rel.split(/[\\/]/)) {
    const next = join(at, part);
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        at = next;
        continue;
      }
    } catch {
      return undefined; // nothing there: the rest is created inside `at`
    }
    try {
      at = realpathSync(next);
    } catch {
      return next; // dangling: a write would create its target
    }
    if (leaves(root, at)) return next;
  }
  return undefined;
}

/** Whether `rel` is a path of the tree that the filesystem also resolves inside it. */
export function staysInTree(outDir: string, rel: string): boolean {
  return rel !== "" && !isAbsolute(rel) && !rel.split(/[\\/]/).includes("..") && escapingLink(outDir, rel) === undefined;
}

/** Throw unless every path stays in the tree. Call it before the first write, so a refusal changes nothing. */
export function assertInTree(outDir: string, rels: Iterable<string>): void {
  for (const rel of rels) {
    if (staysInTree(outDir, rel)) continue;
    const link = escapingLink(outDir, rel);
    throw new Error(
      `refusing to write ${join(outDir, rel)}: it is outside the output directory` +
        (link ? ` (${link} is a symbolic link) — remove the link, or choose another --out` : ""),
    );
  }
}

/** Write one text file of the tree, creating its directory. */
export function writeInTree(outDir: string, rel: string, content: string): void {
  assertInTree(outDir, [rel]);
  const dest = join(outDir, rel);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, content, "utf8");
}
