// Says whether a module is the script that node was started with. Both sides are compared as real
// paths, so a script reached through a symbolic link or a linked folder still runs, instead of
// printing nothing and exiting 0. The first argument of `node -e` is not a script, so a path that
// does not exist is never one.
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function isMain(metaUrl, script = process.argv[1] ?? "") {
  return existsSync(script) && realpathSync(script) === realpathSync(fileURLToPath(metaUrl));
}
