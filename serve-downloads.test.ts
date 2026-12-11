import { expect, test } from "bun:test";
import { reportedDownloads, reportedFetches } from "./serve.ts";

test("downloads count only from the CLI's own ### Events section, in its output dir", () => {
  const cli = '### Result\nok\n### Events\n- Downloading file a.csv ...\n- Downloaded file a.csv to ".playwright-cli/download-a.csv"\n';
  expect(reportedDownloads(cli)).toEqual([{ name: "a.csv", rel: ".playwright-cli/download-a.csv" }]);
  // Page text elsewhere (console, snapshot, eval result) that looks like the line is ignored.
  expect(reportedDownloads('### Result\n- Downloaded file x to ".playwright-cli/x"\n')).toEqual([]);
  expect(reportedDownloads('- Downloaded file x to ".playwright-cli/x"\n')).toEqual([]);
  // In ### Events, but not in the CLI's output dir.
  expect(reportedDownloads('### Events\n- Downloaded file x to "profiles/qa/secret.txt"\n')).toEqual([]);
  // A later section ends the Events block.
  expect(reportedDownloads('### Events\n- New console entries: c.log\n### Snapshot\n- Downloaded file x to ".playwright-cli/x"\n')).toEqual([]);
});

test("fetch artifacts are the fetch tool's own marker line, in the CLI output dir", () => {
  const cli = '### Result\n- [Fetched file](.playwright-cli/fetch-report.xlsx)\n- rech-fetch saved .playwright-cli/fetch-report.xlsx (2048 bytes) from https://example.com/report.xlsx\n';
  expect(reportedFetches(cli)).toEqual([{ rel: ".playwright-cli/fetch-report.xlsx", size: 2048, url: "https://example.com/report.xlsx" }]);
  // Not in the CLI's output dir → ignored (never forward/delete an arbitrary path).
  expect(reportedFetches('- rech-fetch saved profiles/qa/secret.txt (1 bytes) from https://x/y')).toEqual([]);
  // A look-alike without the exact marker shape is ignored.
  expect(reportedFetches('- Downloaded file x to ".playwright-cli/x"')).toEqual([]);
  expect(reportedFetches('rech-fetch saved .playwright-cli/x (1 bytes) from https://x/y')).toEqual([]);
});
