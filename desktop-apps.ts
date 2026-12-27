// rechrome's two native programs: the tray icon (tray/) and the settings window (ui/). They aren't in the npm package:
// .github/workflows/desktop.yml builds them when they change, puts them into a GitHub release of their own, and writes
// into desktop-apps.json which files belong to this rechrome. `rech ui` and `rech tray show` fetch them when needed.
// Everything here runs with the rights of the user, so nothing is saved before its checksum is right, and where it comes
// from is no setting: rechrome reads .env.local files of every folder above it.
import { createHash, randomBytes } from "crypto";
import { existsSync } from "fs";
import { mkdir, open, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { join } from "path";
import { gunzipSync } from "node:zlib";
import committed from "./desktop-apps.json" with { type: "json" };

export const APP_NAMES = { "rechrome-tray": "tray icon", "rechrome-settings": "settings window" } as const;
export type AppName = keyof typeof APP_NAMES;
/** A gzipped program: its name in the release, and the checksum and size of the file as it is downloaded. */
export type AppFile = { asset: string; sha256: string; size: number };
/** `source`: the hash of what they were built from (scripts/desktop-apps.ts). `files`: by platform ("darwin-arm64"). */
export type DesktopApps = { tag: string; source: string; files: Record<string, Partial<Record<AppName, AppFile>>> };

export const desktopApps: DesktopApps = committed;
export const RELEASES = "https://github.com/snomiao/rechrome/releases/download";
/** So long nothing may arrive before a download counts as broken off. */
const SILENCE_MS = 30_000;

export type AppOptions = { apps?: DesktopApps; platform?: string; base?: string; silenceMs?: number; say?: (line: string) => void };

const here = () => `${process.platform}-${process.arch}`;
const fileName = (app: AppName, platform: string) => platform.startsWith("win32") ? `${app}.exe` : app;
/** Where a fetched program is, or would be. */
const placeOf = (app: AppName, dir: string, { apps = desktopApps, platform = here() }: AppOptions) => join(dir, apps.tag, fileName(app, platform));

/** Why this rechrome can't fetch `app` here; undefined when it can. "none": no build of it was published yet. */
export function whyNotFetched(app: AppName, { apps = desktopApps, platform = here() }: AppOptions = {}): string | undefined {
  if (!apps.tag) return "none";
  if (!apps.files[platform]?.[app]) return `There is no ready-made ${APP_NAMES[app]} for ${platform}.`;
  if (process.env.RECH_APP_DOWNLOAD === "0") return `The ${APP_NAMES[app]} isn't here yet, and RECH_APP_DOWNLOAD=0 forbids to download it.`;
}

/** The copy that was fetched for this rechrome. Needs no network. */
export function fetchedApp(app: AppName, dir: string, options: AppOptions = {}): string | undefined {
  if (!(options.apps ?? desktopApps).tag) return;
  const path = placeOf(app, dir, options);
  return existsSync(path) ? path : undefined;
}

/** Downloads `app` into `dir`/<tag>/ and returns its path. Two at once are harmless: each has its own file until the rename. */
export async function fetchApp(app: AppName, dir: string, options: AppOptions = {}): Promise<string> {
  const { apps = desktopApps, platform = here(), base = RELEASES, silenceMs = SILENCE_MS, say = console.log } = options;
  const problem = whyNotFetched(app, options);
  if (problem) throw new Error(problem === "none" ? `No ${APP_NAMES[app]} was published for this rechrome yet.` : problem);
  const file = apps.files[platform]![app]!;
  const url = `${base}/${apps.tag}/${file.asset}`;
  say(`Getting rechrome's ${APP_NAMES[app]} (${(file.size / 1e6).toFixed(1)} MB): ${url}`);
  const packed = await download(url, file.size, silenceMs).catch(error => {
    throw new Error(`Can't download rechrome's ${APP_NAMES[app]}: ${reason(error)}. Nothing was installed; try again later.`);
  });
  if (createHash("sha256").update(packed).digest("hex") !== file.sha256)
    throw new Error(`What came from ${url} isn't the file that belongs to this rechrome (its checksum is wrong). Nothing was installed.`);

  const path = placeOf(app, dir, options);
  const folder = join(dir, apps.tag);
  const temporary = join(folder, `.${app}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await mkdir(folder, { recursive: true });
    const out = await open(temporary, "wx", 0o755);
    try { await out.writeFile(gunzipSync(packed)); await out.sync(); } finally { await out.close(); }
    await rename(temporary, path).catch(error => {
      // Windows doesn't replace a program that runs: another command was faster, and has started the same one.
      if (!existsSync(path)) throw error;
    });
  } catch (error) {
    throw new Error(`Can't save rechrome's ${APP_NAMES[app]} in ${folder}: ${reason(error)}. Nothing was installed.`);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
  await removeOlder(app, dir, apps.tag, fileName(app, platform));
  return path;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\.$/, "");

async function download(url: string, size: number, silenceMs: number): Promise<Uint8Array> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitOn = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stop.abort(new Error(`nothing came for ${silenceMs / 1000} s`)), silenceMs);
  };
  waitOn();
  try {
    const answer = await fetch(url, { signal: stop.signal });
    if (!answer.ok || !answer.body) throw new Error(`the server answered ${answer.status} for ${url}`);
    const parts: Uint8Array[] = [];
    let got = 0;
    for await (const part of answer.body as unknown as AsyncIterable<Uint8Array>) {
      waitOn();
      if ((got += part.length) > size) throw new Error(`more came than the ${size} bytes that it has`);
      parts.push(part);
    }
    if (got < size) throw new Error(`only ${got} of ${size} bytes came`);
    return Buffer.concat(parts);
  } finally {
    clearTimeout(timer);
    stop.abort(); // ends what still comes
  }
}

/**
 * Removes the copies of `app` that belong to other versions of rechrome. One that runs goes on: Windows keeps its file, and
 * elsewhere it doesn't need it any more. Only this app's: the other one may not have been fetched for this version yet.
 */
async function removeOlder(app: AppName, dir: string, tag: string, name: string): Promise<void> {
  for (const other of await readdir(dir).catch(() => [] as string[])) {
    if (other === tag || !other.startsWith("desktop-")) continue;
    const folder = join(dir, other);
    await rm(join(folder, name), { force: true }).catch(() => {});
    for (const left of await readdir(folder).catch(() => [] as string[])) {
      // Left by a command that was killed. A young one may still be written.
      const path = join(folder, left);
      if (left.endsWith(".tmp") && Date.now() - (await stat(path).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs > 3_600_000) await rm(path, { force: true }).catch(() => {});
    }
    await rmdir(folder).catch(() => {}); // only when it is empty
  }
}
