// Stand-in for the cleanup script: records its arguments in $HOME and exits 0.
// It writes only when called with a command, so a plain `node --test` run,
// which loads every file under test/, never writes into the real home folder.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
if (args.length) writeFileSync(join(process.env.HOME, "probe-marker"), args.join(" "));
