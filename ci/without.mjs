// Throwaway: takes one thing out, and the test has to notice. node ci/without.mjs <number>
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const all = [
  ["the extension isn't told that rech opens it again", "session-tabs.ts", "...(o.again ? { again: true } : {})", ""],
  ["the open takes a snapshot", "serve.ts", 'o.again ? "quiet" : o.resume ? "1" : undefined', 'o.again || o.resume ? "1" : undefined'],
  ["the current tab is another one", "serve.ts", "(now[current]!.isCurrent || await selectTab(target, current))", "true"],
  ["old refs are not refused", "serve.ts", String.raw`const usesRefs = filteredArgs.some((a, i) => i > 0 && /^(f\d+)?e\d+$|\baria-ref=/.test(a));`, "const usesRefs = false as boolean;"],
  ["nothing says that it was opened again", "serve.ts", "if (gone && goneFrom.get(namespacedSession) === gone) {", "if (false as boolean) {"],
  ["a command does not wait", "serve.ts", "waits for that`); await reload; }", "waits for that`); }"],
  ["it connects without the link", "serve.ts", "PLAYWRIGHT_MCP_EXTENSION_LINK: links?.forSession(env.PLAYWRIGHT_MCP_EXTENSION_TOKEN),", "PLAYWRIGHT_MCP_EXTENSION_LINK: o.again ? undefined : links?.forSession(env.PLAYWRIGHT_MCP_EXTENSION_TOKEN),"],
  ["what is lost is not said", "serve.ts", "what: [...more, ...(missing", "what: [...(missing"],
];
const [name, file, from, to] = all[Number(process.argv[2])];
const text = readFileSync(file, "utf8");
if (text.split(from).length !== 2) { console.log(`NOT OK ${name}: not in ${file} once`); process.exit(1); }
writeFileSync(file, text.replace(from, () => to));
const { status, stdout, stderr } = spawnSync("xvfb-run", ["-a", "bun", "test", "./session-tabs.browser.test.ts", "-t", "go on where they were"], { encoding: "utf8", env: { ...process.env, RECH_TEST_TAB_LEAK: "1" } });
const out = stdout + stderr, isNoticed = status !== 0 && /\n\(fail\) after an update/.test(out);
console.log(out.slice(-5000));
console.log(`${isNoticed ? "ok" : "NOT OK"} without: ${name}`);
process.exit(isNoticed ? 0 : 1);
