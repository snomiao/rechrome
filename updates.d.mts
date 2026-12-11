// rustify updates template v3: types for updates.mjs. Copy beside it as
// `updates.d.mts` when the package's TypeScript imports updates.mjs.

export type Level = "off" | "notify" | "auto";
export type State = Record<string, string>;
export type GlobalInstall = { manager: "bun" | "npm" | "pnpm"; root: string };
type Env = Record<string, string | undefined>;
type Writable = { write(text: string): unknown };

export const TEMPLATE: string;
export const DAY: number;

export function envName(tool: string): string;
export function inCI(env?: Env): boolean;
export function level(tool: string, fallback?: Level, env?: Env): Level;
/** Whether a command line (without the program) is `upgrade`, as the JavaScript reads it (a leading `--` dropped). */
export function isUpgrade(args: string[]): boolean;
/** Whether the variable `name` reaches the background check and the package manager. */
export function passes(name: string): boolean;
/** `env` with only the variables that pass. */
export function childEnv(env?: Env): Record<string, string>;

/** A short id for the copy at `root` (FNV-1a of its real path), the same as update_check.rs's `copy_id`. */
export function copyId(root: string, platform?: string): string;
/** <cache>/<tool>/update-check-<copyId>.txt, or update-check.txt without `root`. */
export function stateFile(tool: string, env?: Env, platform?: string, root?: string | null): string;
export function readState(file: string): State;
export function writeState(file: string, state: State): void;
export function due(state: State, now?: number, interval?: number): boolean;

export function parseVersion(v: string): { core: string[]; pre: string[] } | null;
export function compareVersions(a: string, b: string): number;

export function findGlobalInstall(root: string | null | undefined, env?: Env, platform?: string): GlobalInstall | null;
export function installLabel(root: string | null | undefined, env?: Env, platform?: string): string;
export function installCommand(manager: GlobalInstall["manager"], spec: string): string;
export function canUpdate(install: GlobalInstall, platform?: string): boolean;
export function packageRoot(from: string | URL, name: string): string | null;
export function versionAt(root: string): string | null;
export function installedCopy(root: string | null | undefined): boolean;

export function check(options: {
  pkg: string;
  tool: string;
  current: string;
  root: string | null;
  auto?: boolean;
  env?: Env;
  now?: number;
  timeout?: number;
  fetchImpl?: typeof fetch;
}): Promise<State>;
export function noticeFor(options: { tool: string; current: string; state: State }): string | null;
export function spawnCheck(options: {
  runtime: string;
  script: string;
  pkg: string;
  tool: string;
  current: string;
  root: string;
  auto?: boolean;
  env?: Env;
}): void;

/** Call once at start: starts a background check when one is due, prints the notice at exit. */
export function onStart(options: {
  pkg: string;
  tool: string;
  from: string | URL;
  level?: Level;
  interval?: number;
  env?: Env;
}): void;

/**
 * For long-running processes: every `every` ms (an hour) starts the check detached when one is
 * due by `interval`, and hands each new notice to `onNotice`. Returns stop().
 */
export function watch(options: {
  pkg: string;
  tool: string;
  from: string | URL;
  level?: Level;
  interval?: number;
  every?: number;
  onNotice: (text: string) => void;
  env?: Env;
}): () => void;

/** `<tool> upgrade [--check] [--to <version>]`; resolves to the exit code. */
export function upgrade(options: {
  pkg: string;
  tool: string;
  current: string;
  root: string | null;
  args?: string[];
  env?: Env;
  out?: Writable;
  err?: Writable;
  fetchImpl?: typeof fetch;
  /** How long to wait for a background install that holds the install lock (ms; 5 minutes). */
  lockWait?: number;
}): Promise<number>;
