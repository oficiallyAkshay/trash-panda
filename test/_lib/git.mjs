/** test/_lib/git.mjs — git in `cwd` with a pinned identity and no signing; returns its trimmed output. */

import { execFileSync } from "node:child_process";

export const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=test", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
