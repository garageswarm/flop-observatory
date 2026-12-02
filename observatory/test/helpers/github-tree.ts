// Every entry under a folder, at any depth, for test/check-workflows.test.ts: the .github folder
// must hold the check workflows and nothing else (the outside review's G16_6). A file GitHub
// reads outside .github/workflows, such as .github/dependabot.yml (a timer that opens pull
// requests) or an action under .github/actions, is listed like any other.
// - A folder is listed with a slash at its end, then everything in it.
// - A link is listed by its own name and never followed, so a link to a folder lists nothing under it.
// - The list is sorted, so two folders that hold the same entries give the same list.
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Every entry under `dir`, relative to it, sorted: folders end with a slash, links are not followed. */
export function treeOf(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const path = rel === "" ? name : `${rel}/${name}`;
      if (lstatSync(join(dir, path)).isDirectory()) {
        out.push(`${path}/`);
        walk(path);
      } else out.push(path);
    }
  };
  walk("");
  return out.sort();
}
