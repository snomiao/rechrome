import { temporaryDirectory } from "./temporary-directory.ts";

// One private temp root per Bun test process, including its CLI children.
// Keep it short for Unix domain sockets. Windows checks TEMP and TMP first.
const root = await temporaryDirectory("rt-");
process.env.TMPDIR = process.env.TEMP = process.env.TMP = root;
