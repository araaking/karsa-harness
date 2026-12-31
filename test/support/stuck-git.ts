// A stand-in for `git`, for tests only: the real one (KARSA_TEST_GIT), except that `add` never ends once it has
// done its work.

import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const { status } = spawnSync(process.env.KARSA_TEST_GIT!, args, { stdio: "inherit" });
if (args.includes("add")) setTimeout(() => {}, 60_000);
else process.exit(status ?? 1);
