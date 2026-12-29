// Helps somebody load the extension into a Chrome profile, which nobody but them can do: Chrome wants Developer mode on,
// and a folder on its Extensions page. `rech setup` uses it.
//
//   setup ── state.json ──▶ window (onboard/guide.ps1, onboard/guide.js) ── events.jsonl ──▶ setup
//
// - All decisions are here, from what Chrome has written down about the profile. The window only draws what it is told,
//   opens the page, and holds the folder to drag. So everything but that can be tested without a desktop.
// - Both files are in a folder of their own, ~/.rechrome/onboard/<random>. On Windows the window comes from a task at the
//   user's screen, so it has no other connection to setup. No token or key ever goes in there.
// - Setup writes the state every second, also when nothing is new. A window that hears nothing for 15 s closes itself:
//   after Ctrl+C, nothing else would.
// - Chrome writes its settings up to 10 s late. So a step that is done may not be ticked yet, and nothing here waits for a
//   tick: the folder can always be dragged.
// - What the window says, each step, and how it ended go to ~/.rechrome/logs/setup.log. The window has no terminal of its own,
//   and it may crash without a word: so it says its process id first, and setup looks every second whether that still runs.
//
// Windows and macOS have a window. Elsewhere, and when it can't open, the guide in the browser does it (createSetupGuide).
import { randomBytes } from "crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { windowsGuideTaskCommand, type WindowsDesktopSession } from "./daemon-manager.ts";
import { chromeSettings, hasDeveloperMode } from "./extension-update.ts";
import { compareVersions } from "./peer-version.ts";
import { redactSecrets } from "./secret.ts";

// With the manifest `key` field set, Chrome derives this ID deterministically from the key (not the path),
// so we can locate the extension by ID even when the on-disk path differs from what Chrome stored.
export const EXTENSION_ID = "mmlmfjhmonkocbjadbfplnigmagldckm";

// ---------- what Chrome has written down ----------

/**
 * What is at a path. "blocked": the system doesn't let us look, as macOS without Full Disk Access. existsSync says false for that too.
 */
export function pathState(path: string): "there" | "missing" | "blocked" {
  try { statSync(path); return "there"; } catch (error) { return isRefused(error) ? "blocked" : "missing"; }
}
export const isRefused = (error: unknown): boolean => ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException | null)?.code ?? "");

/** What Chrome recorded about an extension in a profile. */
export type ExtensionRecord = {
  path?: string;
  state?: number; // 0 = explicitly disabled
  disable_reasons?: number | number[]; // newer versions have only this
  last_update_time?: string; // when it was loaded or reloaded, in microseconds since 1601
  service_worker_registration_info?: { version?: string }; // of the worker that Chrome runs
};
export type ExtensionProgress = {
  /** False when Chrome's files can't be read, or Chrome is just writing them. */
  isReadable: boolean;
  /** Undefined when it can't be seen. That is not "off". */
  devMode: boolean | undefined;
  /** The folder that the extension was loaded from. */
  path?: string;
  isOurs: boolean;
  enabled: boolean;
  /** Chrome has turned it off itself, for want of Developer mode (UNSUPPORTED). */
  isHeldBack?: boolean;
  /** In milliseconds. NaN when Chrome doesn't say. */
  loadedAt: number;
  /** The version that Chrome runs, by its own record. After a new load that can be wrong for a while. */
  worker?: string;
};

/** Chrome may keep unpacked extensions in either file; Secure Preferences wins when both have the same one. */
export function extensionRecords(folder: string, { preferences, secure } = chromeSettings(folder)): Record<string, ExtensionRecord> {
  return { ...preferences?.extensions?.settings, ...secure?.extensions?.settings };
}

export function isEnabled({ state, disable_reasons: reasons }: ExtensionRecord): boolean {
  return state !== 0 && !(Array.isArray(reasons) ? reasons.length : reasons);
}

/**
 * Chrome's reason for an unpacked extension that it turned off because Developer mode was off. After it has reset its protected
 * settings, that stays although the mode is on: then the extension's own switch does nothing, and only Developer mode's does.
 */
const UNSUPPORTED = 1 << 24;
export const isHeldBack = ({ disable_reasons: reasons }: ExtensionRecord): boolean => [reasons ?? 0].flat().some(reason => !!(reason & UNSUPPORTED));

/** Whether both lead to the same folder. Windows doesn't care about case, and Chrome writes it as it was given. */
// "native", because only that knows the short names of Windows (RUNNER~1).
export function isSameFolder(a: string, b: string, platform = process.platform): boolean {
  const real = (path: string) => { try { path = realpathSync.native(path); } catch { /* it is gone */ } return platform === "win32" ? path.toLowerCase() : path; };
  return real(a) === real(b);
}

export function extensionProgress(userDataDir: string, profileDir: string, wantedPath: string): ExtensionProgress {
  const folder = join(userDataDir, profileDir), settings = chromeSettings(folder);
  const record = extensionRecords(folder, settings)[EXTENSION_ID];
  const path = typeof record?.path === "string" && record.path ? record.path : undefined;
  return {
    isReadable: !!(settings.preferences || settings.secure) && (!settings.isBroken || !!path),
    devMode: hasDeveloperMode(folder, settings),
    path,
    isOurs: !!path && isSameFolder(path, wantedPath),
    enabled: !!path && isEnabled(record!),
    isHeldBack: !!path && isHeldBack(record!),
    loadedAt: Number(record?.last_update_time) / 1000 - 11_644_473_600_000,
    worker: record?.service_worker_registration_info?.version,
  };
}

/** Whether Chrome runs what was in the folder before. `changedAt`: when its files last changed. */
export function isBehind({ worker, loadedAt }: Pick<ExtensionProgress, "worker" | "loadedAt">, version: string | undefined, changedAt: number): boolean {
  return (!!worker && worker !== version) || loadedAt < changedAt;
}

/** From 0.2.6 on, the extension can reload itself for a newer version, and the daemon has it do that. */
export const canReloadItself = (worker: string | undefined): boolean => !!worker && (compareVersions(worker, "0.2.6") ?? -1) >= 0;

/** Whether setup has a window of its own there. */
export const hasWindow = (platform: NodeJS.Platform = process.platform): boolean => platform === "win32" || platform === "darwin";

/** Whether setup needs somebody at the screen: "must" to go on at all, "may" when what is there works as well. */
export function guideNeed({ progress, isOld, wanted, hasSomebody, platform = process.platform }: {
  progress: ExtensionProgress; isOld: boolean; wanted: string | undefined; hasSomebody: boolean; platform?: NodeJS.Platform;
}): "must" | "may" | "no" {
  if (!progress.path || !progress.enabled) return "must";
  if (progress.isOurs && !isOld) return "no";
  if (!hasWindow(platform)) return "may"; // the guide in the browser, which setup doesn't wait for
  if (!hasSomebody) return "no";
  // `renewWorker` waits for that at the end. For new files of the same version, nothing reloads it.
  return progress.isOurs && progress.worker !== wanted && canReloadItself(progress.worker) ? "no" : "may";
}

// ---------- the next step ----------

export type Step = "openPage" | "developerMode" | "drag" | "otherFolder" | "switchOn" | "developerModeAgain" | "dragAgain" | "token" | "statusPage" | "allow" | "done" | "cannotSee";
export type Facts = ExtensionProgress & {
  /** The Extensions page was opened, or the person was told how. */
  isPageOpen: boolean;
  /** The person says that Developer mode is on. Chrome may not have written it down yet. */
  saysItIsOn?: boolean;
  /** Chrome runs the old version, and the folder was not loaded again since. */
  isOld?: boolean;
  /** False while setup can't find the extension's token. The extension makes it by itself. */
  hasToken?: boolean;
  /** It should be there by now (TOKEN_MS). */
  isTokenLate?: boolean;
  /** Setup may not read Chrome's folder, or a part of it. So only the token tells for sure that the extension is there, and the person has to allow it. */
  isBlocked?: boolean;
};

/**
 * Whether Developer mode has to go off and on again. Not while it is seen as off: then the person only has to turn it on, be it
 * that they have just turned it off, as they were told.
 */
export const needsModeAgain = ({ isOurs, isHeldBack, devMode, saysItIsOn }: Pick<Facts, "isOurs" | "isHeldBack" | "devMode" | "saysItIsOn">): boolean =>
  isOurs && !!isHeldBack && (devMode !== false || !!saysItIsOn);

export function nextStep(facts: Facts): Step {
  if (facts.isReadable && facts.isOurs && facts.enabled && !facts.isOld) return facts.hasToken !== false ? "done" : facts.isBlocked ? "allow" : facts.isTokenLate ? "statusPage" : "token";
  if (facts.isBlocked && facts.hasToken) return "done";
  if (!facts.isPageOpen) return "openPage";
  if (!facts.isReadable) return "cannotSee";
  if (needsModeAgain(facts)) return "developerModeAgain";
  if (facts.devMode === false && !facts.saysItIsOn) return "developerMode";
  if (!facts.path) return "drag";
  if (!facts.isOurs) return "otherFolder";
  return facts.enabled ? "dragAgain" : "switchOn";
}

// ---------- the texts ----------

export type Lang = "en" | "zh" | "ja";
const PAGE = "chrome://extensions/";
/**
 * For how long setup waits for the token of an extension that is there. From 0.3.1 on, the extension makes it right after it was
 * loaded, and Chrome then has it on the disk 6 to 10 s later (measured with 148). It is late when the extension is older, or the
 * disk can't be read.
 */
export const TOKEN_MS = 15_000;
/**
 * Tells whether the token is late. To be asked at every look, with the id of an extension that has no token, else with undefined:
 * an extension that was away has a new token to make, and gets the whole time for it.
 */
export function tokenWait(now: () => number = Date.now): (extensionId: string | undefined) => boolean {
  let waitsFor: string | undefined, since = 0;
  return extensionId => {
    if (extensionId !== waitsFor) { waitsFor = extensionId; since = now(); }
    return extensionId !== undefined && now() - since >= TOKEN_MS;
  };
}
/** An older extension only makes its token when a page of its own opens, and this one does nothing else. */
export const STATUS_PAGE = `chrome-extension://${EXTENSION_ID}/status.html`;
export const ONBOARD_TEXT = {
  en: {
    title: "rechrome setup",
    profile: (name: string) => `Chrome profile: ${name}`,
    developerMode: "1. Turn on Developer mode, at the top right of the Extensions page",
    drag: "2. Drag the folder below onto that page",
    dragAgain: "2. Drag the folder below onto that page once more: Chrome still runs the old version",
    switchOn: "2. The extension is there, but switched off. Switch it on, on that page",
    developerModeAgain: "2. The extension is there, but Chrome holds it back. Turn Developer mode off and on again, at the top right",
    otherFolder: (path: string) => `2. Drag the folder below onto that page too. Chrome uses another one: ${path}`,
    dragHere: "Hold here, drag it onto the Extensions page, and let go",
    openPage: "Extensions page", copyPath: "Copy path", isOn: "It is on",
    opening: "Opening the Extensions page…",
    waiting: "A step is ticked once Chrome has saved it. This can take 10 seconds.",
    notLoaded: "Nothing was loaded yet. Press F5 on the Extensions page, then drag the folder to its middle and let go.",
    reload: "Developer mode is on now. Press F5 on the Extensions page, then drag the folder again.",
    notOn: "Nothing was loaded: Developer mode is off. If Chrome shows a list of files, go back, turn it on, and drag the folder again.",
    pageFailed: `The page didn't open. Paste this into Chrome's address bar and press Enter: ${PAGE}`,
    cannotSee: "Chrome's settings can't be read right now, so nothing is ticked here. You can do both steps anyway.",
    allow: "Setup may not read Chrome's folder, so nothing is ticked here. Do both steps. Then press the button for the extension's page, and Allow there if it shows the same code as the terminal. If Chrome says that the page is blocked, the folder isn't loaded yet: load it, and press the button again.",
    thenAllow: "Once the folder is loaded, press the button for the extension's page, and Allow there.",
    allowOpens: "Loaded. Now a page of the extension opens in Chrome. Press Allow there if it shows the same code as the terminal. If none opens, press the button.",
    copied: "Copied. If you can't drag: at chrome://extensions/, press Load unpacked, paste the path, and choose the folder.",
    optional: "You can also close this window: setup goes on with what is there.",
    token: "Loaded. Setup now connects by itself, which takes a few seconds. You don't have to copy anything.",
    statusPage: "Loaded. Now a page of the extension opens in Chrome, which setup needs to connect. You don't have to copy anything from it. If none opens, press the button.",
    openStatusPage: "Open the extension's page", allowPage: "Extension's page",
    done: "Done. You don't have to copy anything. This window closes by itself.",
    pageTitle: "Open Chrome's Extensions page",
    pageHelp: "Click the address bar, paste this address, and press Enter:",
    pageCopy: "Copy", pageCopied: "Copied",
  },
  zh: {
    title: "rechrome 安装引导",
    profile: (name: string) => `Chrome 配置：${name}`,
    developerMode: "1. 打开扩展页右上角的「开发者模式」",
    drag: "2. 把下面的文件夹拖进扩展页",
    dragAgain: "2. 把下面的文件夹再拖进扩展页一次：Chrome 还在用旧版",
    switchOn: "2. 扩展已加载，但被关闭了。请在扩展页打开它的开关",
    developerModeAgain: "2. 扩展已加载，但被 Chrome 停用了。请把右上角的「开发者模式」关闭，再重新打开",
    otherFolder: (path: string) => `2. 把下面的文件夹也拖进扩展页。Chrome 用的是另一个：${path}`,
    dragHere: "按住这里，拖到扩展页里松开",
    openPage: "打开扩展页", copyPath: "复制路径", isOn: "已经打开了",
    opening: "正在打开扩展页…",
    waiting: "Chrome 保存后，步骤前会出现对勾，最多需要 10 秒。",
    notLoaded: "还没有加载。请在扩展页按 F5 刷新，再把文件夹拖到页面中间松开。",
    reload: "开发者模式已经打开。请在扩展页按 F5 刷新，再拖一次文件夹。",
    notOn: "没有加载：开发者模式还没打开。如果 Chrome 显示的是文件列表，请返回，打开开发者模式，再拖一次。",
    pageFailed: `扩展页没有打开。请把这个地址粘贴到 Chrome 的地址栏并回车：${PAGE}`,
    cannotSee: "现在读不到 Chrome 的设置，所以这里不会打勾。两个步骤照样可以做。",
    allow: "安装程序无权读取 Chrome 的文件夹，所以这里不会打勾。请做完两个步骤，再按「扩展的页面」按钮。如果那里显示的代码和终端里的一样，请点 Allow。如果 Chrome 说页面被屏蔽，说明文件夹还没有加载：请先加载，再按一次按钮。",
    thenAllow: "加载文件夹后，请按「扩展的页面」按钮，并在那里点 Allow。",
    allowOpens: "已加载。接下来 Chrome 会打开扩展自己的页面。如果那里显示的代码和终端里的一样，请点 Allow。如果没有打开，请按下面的按钮。",
    copied: "已复制。如果不能拖：在 chrome://extensions/ 点左上角的「加载未打包的扩展程序」，粘贴路径，选择这个文件夹。",
    optional: "也可以直接关掉这个窗口，安装会用现有的扩展继续。",
    token: "已加载。接下来会自动连接，需要几秒钟。不用复制任何内容。",
    statusPage: "已加载。接下来 Chrome 会打开扩展自己的页面，安装需要它才能连接。不用从里面复制任何内容。如果没有打开，请按下面的按钮。",
    openStatusPage: "打开扩展自己的页面", allowPage: "扩展的页面",
    done: "完成。不用复制任何内容，这个窗口会自动关闭。",
    pageTitle: "打开 Chrome 的扩展页",
    pageHelp: "点击地址栏，粘贴这个地址，然后回车：",
    pageCopy: "复制", pageCopied: "已复制",
  },
  ja: {
    title: "rechrome セットアップ",
    profile: (name: string) => `Chrome プロファイル：${name}`,
    developerMode: "1. 拡張機能ページの右上にある「デベロッパー モード」をオンにする",
    drag: "2. 下のフォルダーを拡張機能ページにドラッグする",
    dragAgain: "2. 下のフォルダーをもう一度ドラッグする：Chrome はまだ古いバージョンを使っています",
    switchOn: "2. 拡張機能はありますが、オフになっています。拡張機能ページでオンにする",
    developerModeAgain: "2. 拡張機能はありますが、Chrome が止めています。右上の「デベロッパー モード」をオフにして、もう一度オンにする",
    otherFolder: (path: string) => `2. 下のフォルダーも拡張機能ページにドラッグする。Chrome は別のフォルダーを使っています：${path}`,
    dragHere: "ここを押したまま、拡張機能ページまでドラッグして離す",
    openPage: "拡張機能を開く", copyPath: "パスをコピー", isOn: "オンにした",
    opening: "拡張機能ページを開いています…",
    waiting: "Chrome が保存すると、チェックが付きます。10 秒ほどかかることがあります。",
    notLoaded: "まだ読み込まれていません。拡張機能ページで F5 キーを押し、フォルダーをページの中央までドラッグして離してください。",
    reload: "デベロッパー モードがオンになりました。拡張機能ページで F5 キーを押してから、もう一度フォルダーをドラッグしてください。",
    notOn: "読み込まれていません：デベロッパー モードがオフです。ファイルの一覧が表示されたら、前のページに戻り、オンにしてから、もう一度ドラッグしてください。",
    pageFailed: `ページが開きませんでした。Chrome のアドレスバーに貼り付けて Enter を押してください：${PAGE}`,
    cannotSee: "いまは Chrome の設定を読めないため、チェックが付きません。どちらの手順もそのまま進められます。",
    allow: "Chrome のフォルダーを読む権限がないため、チェックが付きません。両方の手順のあと、「拡張機能のページ」ボタンを押してください。ターミナルと同じコードが表示されたら、そこで Allow を押してください。ページがブロックされたら、フォルダーがまだ読み込まれていません。読み込んでから、もう一度ボタンを押してください。",
    thenAllow: "フォルダーを読み込んだら、「拡張機能のページ」ボタンを押し、そこで Allow を押してください。",
    allowOpens: "読み込まれました。次に、拡張機能のページが Chrome で開きます。ターミナルと同じコードが表示されたら、Allow を押してください。開かないときは、下のボタンを押してください。",
    copied: "コピーしました。ドラッグできないときは、chrome://extensions/ で「パッケージ化されていない拡張機能を読み込む」を押し、パスを貼り付けてフォルダーを選んでください。",
    optional: "このウィンドウを閉じてもかまいません。セットアップは今の拡張機能で続きます。",
    token: "読み込まれました。このあと自動で接続します。数秒かかります。何もコピーする必要はありません。",
    statusPage: "読み込まれました。次に、接続に必要な拡張機能のページが Chrome で開きます。そこから何もコピーする必要はありません。開かないときは、下のボタンを押してください。",
    openStatusPage: "拡張機能のページを開く", allowPage: "拡張機能のページ",
    done: "完了しました。何もコピーする必要はありません。このウィンドウは自動で閉じます。",
    pageTitle: "Chrome の拡張機能ページを開く",
    pageHelp: "アドレスバーをクリックし、このアドレスを貼り付けて Enter を押してください：",
    pageCopy: "コピー", pageCopied: "コピーしました",
  },
};

/** What is different on a Mac. */
export const MAC_TEXT = {
  en: {
    opening: "Opening the Extensions page… If macOS asks whether Google Chrome may be controlled, allow it: that is how the page gets there.",
    notLoaded: "Nothing was loaded yet. Press Cmd+R on the Extensions page, then drag the folder to its middle and let go.",
    reload: "Developer mode is on now. Press Cmd+R on the Extensions page, then drag the folder again.",
    notOn: "Nothing was loaded: Developer mode is off. If Chrome shows a list of files in a new tab, close that tab, turn it on, and drag the folder again.",
    copied: "Copied. If you can't drag: at chrome://extensions/, press Load unpacked, then Cmd+Shift+G, paste the path, press Enter, and choose the folder.",
    notAllowed: `macOS doesn't let setup open the page. Paste this into Chrome's address bar and press Enter: ${PAGE}\nTo let setup do it: System Settings > Privacy & Security > Automation.`,
  },
  zh: {
    opening: "正在打开扩展页… 如果 macOS 询问是否允许控制 Google Chrome，请点「允许」，这样才能打开扩展页。",
    notLoaded: "还没有加载。请在扩展页按 Cmd+R 刷新，再把文件夹拖到页面中间松开。",
    reload: "开发者模式已经打开。请在扩展页按 Cmd+R 刷新，再拖一次文件夹。",
    notOn: "没有加载：开发者模式还没打开。如果 Chrome 在新标签页里显示文件列表，请关掉那个标签页，打开开发者模式，再拖一次。",
    copied: "已复制。如果不能拖：在 chrome://extensions/ 点左上角的「加载未打包的扩展程序」，按 Cmd+Shift+G，粘贴路径并回车，选择这个文件夹。",
    notAllowed: `macOS 不允许安装程序打开扩展页。请把这个地址粘贴到 Chrome 的地址栏并回车：${PAGE}\n想让安装程序来打开：系统设置 > 隐私与安全性 > 自动化。`,
  },
  ja: {
    opening: "拡張機能ページを開いています… Google Chrome の制御を許可するか macOS に聞かれたら、許可してください。ページを開くために必要です。",
    notLoaded: "まだ読み込まれていません。拡張機能ページで Cmd+R を押し、フォルダーをページの中央までドラッグして離してください。",
    reload: "デベロッパー モードがオンになりました。拡張機能ページで Cmd+R を押してから、もう一度フォルダーをドラッグしてください。",
    notOn: "読み込まれていません：デベロッパー モードがオフです。新しいタブにファイルの一覧が表示されたら、そのタブを閉じ、オンにしてから、もう一度ドラッグしてください。",
    copied: "コピーしました。ドラッグできないときは、chrome://extensions/ で「パッケージ化されていない拡張機能を読み込む」を押し、Cmd+Shift+G を押してパスを貼り付け、Enter を押してフォルダーを選んでください。",
    notAllowed: `macOS がページを開くことを許可していません。Chrome のアドレスバーに貼り付けて Enter を押してください：${PAGE}\n許可するには：システム設定 > プライバシーとセキュリティ > オートメーション`,
  },
};
/** What the window says in this system. */
export const textFor = (lang: Lang, platform: NodeJS.Platform = process.platform) =>
  ({ notAllowed: ONBOARD_TEXT[lang].pageFailed, ...ONBOARD_TEXT[lang], ...(platform === "darwin" ? MAC_TEXT[lang] : {}) });

/** A long path without its middle: a step in the window has room for about 60 letters of it, and its end tells which folder it is. */
export function shortPath(path: string, room = 60): string {
  const width = (letters: string[]) => letters.reduce((sum, letter) => sum + (letter > "\u2e7f" ? 2 : 1), 0); // Chinese and Japanese are wide
  const start = [...path];
  if (width(start) <= room) return path;
  const end = [.../(?:[\\/][^\\/]+){0,2}[\\/]?$/.exec(path)![0]];
  start.length -= end.length;
  while (width(end) > room - 12) end.shift();
  while (width(start) + width(end) >= room) start.pop();
  return `${start.join("")}…${end.join("")}`;
}

/** From a language of the system or a browser ("zh-CN", "ja,en;q=0.8"). */
export function langOf(tag: string | null | undefined): Lang {
  const first = tag?.trim().slice(0, 2).toLowerCase();
  return first === "zh" || first === "ja" ? first : "en";
}

/** The page that the window opens in the right profile, and then sends to the Extensions page. If that fails, it says what to do. */
export function buildOpenPageHtml(id: string, lang: Lang): string {
  const text = ONBOARD_TEXT[lang];
  // No field to type in: the window takes the first one in Chrome's window for the address bar.
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8">
<title>${text.pageTitle} ${id}</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 640px; margin: 80px auto; padding: 0 20px; color: #222; line-height: 1.6; }
  code { background: #e8eaed; padding: 6px 10px; border-radius: 4px; font-size: 1.2em; user-select: all; }
  button { background: #1a73e8; color: white; border: none; padding: 8px 16px; margin-left: 8px; border-radius: 6px; cursor: pointer; font: inherit; }
</style>
</head>
<body>
<h1>${text.pageTitle}</h1>
<p>${text.pageHelp}</p>
<p><code>${PAGE}</code><button type="button" id="copy">${text.pageCopy}</button></p>
<script>
  document.getElementById('copy').addEventListener('click', async event => {
    await navigator.clipboard.writeText('${PAGE}');
    event.target.textContent = '${text.pageCopied}';
  });
</script>
</body>
</html>`;
}

/** The status page, also with a request for its token (token-handover.ts). */
const EXTENSION_PAGE = new RegExp(`^${STATUS_PAGE.replaceAll(".", "\\.")}(\\?setup=\\d{1,5}\\.[\\w-]{43})?$`);

/**
 * What Chrome is started with, to open `url` in a window of this profile. Throws when it has no such profile: Chrome would make
 * a new one. `isKnown`: it has it, although setup may not look. No chrome:// address: Chrome drops those from its command line,
 * and shows an empty tab on Windows.
 */
export function chromePageArguments(userDataDir: string, profileDir: string, url: string, isKnown = false): string[] {
  const isName = /^[^\\/:*?"<>|]+$/.test(profileDir) && !/^\.+$/.test(profileDir), folder = isName ? pathState(join(userDataDir, profileDir)) : "missing";
  if (folder === "missing" || (folder === "blocked" && !isKnown)) throw new Error(`Chrome has no profile folder "${profileDir}"${folder === "blocked" ? " that setup knows of" : ""}`);
  if (EXTENSION_PAGE.test(url)) return [`--profile-directory=${profileDir}`, url];
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[\w/-]+$/.test(url)) throw new Error("Not a page of this setup");
  return [`--profile-directory=${profileDir}`, "--new-window", url];
}

/**
 * Opens a page in Chrome, or says where to open it. Over SSH on Windows (session 0), Chrome would start on nobody's screen, and find
 * the profile in use. `remote`: this computer's name, when setup must not start Chrome for another reason.
 */
export async function openAtScreen(o: { sessionId: number | undefined; remote?: string; profile: string; address: string; open: () => unknown; say: (text: string) => void }): Promise<void> {
  if (o.sessionId === 0 || o.remote) o.say(`At the screen of ${o.remote ?? "this computer"}, open this in Chrome, in the profile ${o.profile}: ${o.address}`);
  else await o.open();
}

// ---------- the log ----------

export type SetupLog = { path: string; write(text: string): void };
const LOG_MAX_BYTES = 256 * 1024;

/** One file for all setups, beside the daemon's. When it is full, its older half goes. */
export function setupLog(logDir: string): SetupLog {
  const path = join(logDir, "setup.log");
  return {
    path,
    write(text) {
      // An error's text can have anything in it. The extension's token has 43 characters, its id only 32.
      const safe = redactSecrets(text).replace(/[^\s"'<>(){}:;,\\/]+@[\w.-]+/g, "(address)").replace(/[\w-]{33,}/g, "…").replace(/\s*[\r\n]\s*/g, " ").slice(0, 600);
      try {
        mkdirSync(logDir, { recursive: true });
        if (existsSync(path) && statSync(path).size >= LOG_MAX_BYTES) {
          const old = readFileSync(path), half = old.subarray(-LOG_MAX_BYTES / 2);
          writeFileSync(path, half.subarray(half.indexOf("\n") + 1));
        }
        appendFileSync(path, `[${new Date().toISOString()}] setup ${process.pid}: ${safe}\n`, { mode: 0o600 });
      } catch { /* setup goes on without a log */ }
    },
  };
}

// ---------- the window ----------

/** What the window shows. */
export type WindowState = {
  /** Another one each time, so that the window knows that setup is still there. */
  beat: number;
  /** Null until the window has said what the system speaks. It waits for that. */
  lang: Lang | null;
  title: string;
  profile: string;
  steps: { text: string; done: boolean }[];
  drag: { path: string; label: string; hint: string };
  note: { text: string; kind: "info" | "good" | "bad" };
  buttons: { id: "openPage" | "copyPath" | "isOn" | "statusPage"; text: string }[];
  /** Opened when the window comes up, and with the button. `id` is in its title. */
  page?: OpenPage;
  /** STATUS_PAGE, when the token is late: opened once as soon as it is here, and with its button. Beside `page`, only with the button. */
  statusPage?: Omit<OpenPage, "id">;
  /** Set at the end: the window closes after this many seconds, and deletes its folder. */
  close?: number;
};
export type OpenPage = { id: string; chrome: string; args: string[] };
export type WindowEvent = { event: string; lang?: string; id?: string; effect?: string; why?: string; reason?: string; pid?: number; [more: string]: unknown };
export type View = {
  write(state: WindowState): void;
  /** What has happened since the last call. */
  events(): WindowEvent[];
  /** Whether the window's process still runs. */
  isAlive(pid: number): boolean;
  /** The window is up and doesn't need what started it any more. */
  isShown(): void;
  /** `leave`: the window deletes the folder when it closes. */
  end(how: "leave" | "remove"): void;
};

/** The two files. `forget` takes away what started the window. */
export function fileView(dir: string, forget: () => void = () => {}): View {
  let read = 0, isForgotten = false;
  const once = () => { if (!isForgotten) { isForgotten = true; forget(); } };
  return {
    write(state) {
      const next = join(dir, "state.json.new");
      // In one step, so the window never reads half of it. Windows may refuse while it is being read: the next second is soon enough.
      try { writeFileSync(next, JSON.stringify(state), { mode: 0o600 }); renameSync(next, join(dir, "state.json")); } catch { /* the window waits 15 s */ }
    },
    events() {
      let text: Buffer;
      try { text = readFileSync(join(dir, "events.jsonl")); } catch { return []; }
      const end = text.lastIndexOf("\n") + 1; // the last line may be only half there
      const lines = text.subarray(read, end).toString("utf8").split("\n");
      read = Math.max(read, end);
      return lines.flatMap(line => { try { const event = JSON.parse(line); return typeof event?.event === "string" ? [event] : []; } catch { return []; } });
    },
    isAlive(pid) {
      try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    },
    isShown: once,
    end(how) {
      once();
      if (how === "remove") try { rmSync(dir, { recursive: true, force: true }); } catch { /* the next setup deletes it */ }
    },
  };
}

/** A new folder for a window, below ~/.rechrome/onboard. Those of windows that are long gone are deleted. */
export function newViewFolder(rechDir: string, now = Date.now()): string {
  const all = join(rechDir, "onboard");
  mkdirSync(all, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(all)) {
    try { if (now - statSync(join(all, name)).mtimeMs > 24 * 3600_000) rmSync(join(all, name), { recursive: true, force: true }); } catch { /* in use */ }
  }
  const dir = join(all, randomBytes(8).toString("hex"));
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

type Run = (command: string[]) => Promise<{ code: number; stderr: string }>;
const runHidden: Run = async command => {
  const proc = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "pipe", windowsHide: true, timeout: 30_000 });
  const stderr = await new Response(proc.stderr).text();
  return { code: await proc.exited, stderr };
};

/** Opens the window on Windows, or says why it can't. `session`: undefined when nobody could tell. */
export async function openWindowsView(rechDir: string, session: WindowsDesktopSession | undefined, run: Run = runHidden): Promise<View | string> {
  if (!session) return "Setup can't tell who is signed in at this computer's screen, so it opens no window there.";
  if (!session.desktopSessionIds.length) return "Nobody is signed in at the screen of this computer.";
  const dir = newViewFolder(rechDir), task = `Rechrome Guide-${dir.slice(-16)}`, system = join(process.env.SystemRoot || "C:\\Windows", "System32");
  const view = fileView(dir, () => { void run([join(system, "schtasks.exe"), "/Delete", "/TN", task, "/F"]).catch(() => {}); });
  const script = join(import.meta.dir, "onboard", "guide.ps1");
  const { code, stderr } = await run([join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoProfile", "-NonInteractive", "-Command",
    windowsGuideTaskCommand({ task, script, dir, userSid: session.userSid })]).catch(error => ({ code: 1, stderr: String(error) }));
  if (code === 0) return view;
  view.end("remove");
  return `The guide's window could not be started: ${stderr.trim().split("\n")[0]?.trim().slice(0, 300) || `PowerShell exited with ${code}`}`;
}

type Started = { pid: number; exited: Promise<number>; signal: () => string | number | null; kill: () => void };
/** In a process group of its own: Ctrl+C would end it before it can tidy up. It sees by itself when setup is gone. */
const startApart = (command: string[], errors: string): Started => {
  const proc = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: Bun.file(errors), detached: true });
  proc.unref();
  return { pid: proc.pid, exited: proc.exited, signal: () => proc.signalCode, kill: () => proc.kill() };
};

/**
 * Opens the window on a Mac, or says why it can't. Started by setup itself: so its permissions are those of the terminal, and how it
 * ended goes to the log.
 */
export async function openMacView(rechDir: string, log?: SetupLog, run: Run = runHidden, start = startApart): Promise<View | string> {
  const command = ["/usr/bin/osascript", "-l", "JavaScript", join(import.meta.dir, "onboard", "guide.js")];
  const failed = (why: string) => `The guide's window could not be started: ${why.trim().split("\n")[0]!.slice(0, 300)}`;
  const { code, stderr } = await run([...command, "--at-screen"]).catch(error => ({ code: 1, stderr: String(error) }));
  if (code === 3) return "Setup runs outside of your session at the screen of this Mac (over SSH, for example), so it can't open a window there. If you can, run `rech setup` in Terminal on that Mac.";
  if (code === 4) return "Somebody else's session is on the screen of this Mac, so setup can't open a window there.";
  if (code !== 0) return failed(stderr || `osascript exited with ${code}`);
  const dir = newViewFolder(rechDir), errors = join(dir, "errors.txt"), view = fileView(dir);
  let proc: Started, hasEnded = false, isKilled = false;
  try { proc = start([...command, dir, String(process.pid)], errors); } catch (error) { view.end("remove"); return failed(String(error)); }
  void proc.exited.then(exitCode => {
    hasEnded = true;
    if (isKilled) return;
    let said = "";
    try { said = readFileSync(errors, "utf8").trim(); } catch { /* it has said nothing */ }
    log?.write(`window: process ${proc.pid} ended with ${proc.signal() ?? `exit code ${exitCode}`}${exitCode && said ? `: ${said}` : ""}`);
  }, () => {});
  return {
    ...view,
    end(how) {
      if (how === "remove" && !hasEnded) { isKilled = true; proc.kill(); }
      view.end(how);
    },
  };
}

// ---------- the loop ----------

const SHOWN_MS = 20_000;
/** When its process runs already: a slow computer may take this long to load what it draws with. */
const SLOW_MS = 60_000;
/** Chrome has written everything down by then. */
const SAVED_MS = 12_000;
/** For how long the last look counts while Chrome is writing its files. */
const REREAD_MS = 5_000;
/** For how long the window says what to do with the copied path when nothing can be ticked. */
const COPIED_MS = 60_000;
/** For how long an optional window stays when nobody does anything. */
const PATIENCE_MS = 3 * 60_000;

export type OnboardResult = { how: "done" | "closed" | "gone" | "notShown" | "stopped" | "ignored"; why?: string };
export type Onboarding = {
  facts: () => ExtensionProgress;
  view: View;
  profile: string;
  /** The extension's folder. */
  folder: string;
  page?: OpenPage;
  /** Chrome has the folder, but runs the old version: only a new load counts. */
  again?: boolean;
  /** Setup can do without it: the window closes when nobody does anything. */
  optional?: boolean;
  /** Whether setup has the extension's token. Until then the window stays, and opens `statusPage` when it is late. */
  hasToken?: () => boolean;
  statusPage?: Omit<OpenPage, "id">;
  /**
   * Setup may not read Chrome's folder: the window gets a button for the page on which the person allows setup to have the token.
   * `page`: the one to open now, or none when setup takes no more of them. `onOpen`: the window opens it.
   */
  allow?: { page: () => Omit<OpenPage, "id"> | undefined; onOpen: () => void };
  /** Each new step, for the terminal. */
  say?: (text: string) => void;
  log?: SetupLog;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
};

/** Sleeps, but not longer than until `signal`. */
export const sleepUntil = (ms: number, signal?: AbortSignal): Promise<void> => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", done);
});

/** Leads through the steps until the extension is loaded, the person closes the window, or `signal`. */
export async function runOnboarding(o: Onboarding): Promise<OnboardResult> {
  const { view, now = Date.now, sleep = sleepUntil, say = () => {} } = o, en = textFor("en", o.platform);
  const start = now();
  let beat = 0, lang: Lang | null = null, isShown = false, said = "";
  let isPageOpen = !o.page, pageProblem: "pageFailed" | "notAllowed" | undefined, saysItIsOn = false, isClosed = false;
  let hasCopied = false, copiedAt = 0, lastStep: Step | undefined, lastMove = start;
  const isTokenLate = tokenWait(now);
  let droppedAt: number | undefined, nothingCame: "notLoaded" | "notOn" | "reload" | undefined;
  let seen = o.facts(), seenAt = start;
  // An unreadable look has no time, and must not pass for an older one.
  let first = seen.isReadable ? seen.loadedAt : undefined;
  let why: string | undefined, pid: number | undefined, hasFailed = false;
  for (;; await sleep(1000, o.signal)) {
    // Before its events are read: the last thing that it wrote may be that it was closed.
    const isGone = pid !== undefined && !view.isAlive(pid);
    for (const event of view.events()) {
      o.log?.write(`window: ${JSON.stringify(event)}`);
      if (event.event !== "problem") lastMove = now(); // only for the log, and nobody did that
      if (event.event === "started" && Number.isSafeInteger(event.pid) && event.pid! > 0) pid = event.pid;
      if (typeof event.lang === "string") lang = langOf(event.lang);
      if (event.event === "shown") { isShown = true; view.isShown(); }
      else if (event.event === "pageOpened") { isPageOpen = true; pageProblem = undefined; hasCopied = false; }
      else if (event.event === "pageFailed") {
        isPageOpen = true;
        // Else the person has got further meanwhile without it, and the window has left the clipboard alone.
        if (!event.isPast) {
          const problem = event.reason === "notAllowed" ? "notAllowed" : "pageFailed";
          if (pageProblem !== problem) say(en[problem]);
          pageProblem = problem;
          hasCopied = false;
        }
      }
      else if (event.event === "dragged" && event.effect !== "None") { droppedAt = now(); nothingCame = pageProblem = undefined; hasCopied = false; }
      else if (event.event === "button" && event.id === "isOn") { saysItIsOn = true; nothingCame = undefined; hasCopied = false; }
      else if (event.event === "button" && event.id === "copyPath") {
        hasCopied = true;
        copiedAt = now();
        if (o.allow && !seen.isReadable) pageProblem = undefined; // it is for that page, so the person is there
      }
      else if (event.event === "button" && event.id === "openPage") hasCopied = false;
      else if (event.event === "button" && event.id === "statusPage") o.allow?.onOpen();
      else if (event.event === "closed") isClosed = true;
      else if (event.event === "failed") { why = typeof event.why === "string" ? event.why.split("\n")[0]!.slice(0, 300) : undefined; isClosed = hasFailed = true; }
    }
    // No tick tells that it worked, so what comes next has to be said again.
    if (o.allow && now() - copiedAt > COPIED_MS) hasCopied = false;
    if (isGone && !isClosed) o.log?.write(`window: process ${pid} ended without a word`);
    const looked = o.facts();
    if (looked.isReadable) first ??= looked.loadedAt;
    if (looked.isReadable || now() - seenAt > REREAD_MS) { seen = looked; if (looked.isReadable) seenAt = now(); }
    if (droppedAt !== undefined && now() - droppedAt > SAVED_MS) {
      droppedAt = undefined;
      if (!o.allow || seen.isReadable) nothingCame = seen.devMode === false ? "notOn" : "notLoaded";
      saysItIsOn = false;
    }
    if (seen.devMode) {
      saysItIsOn = false;
      // A drop that the page doesn't take leaves it counting: until it is loaded again, it takes no other one (DragWrapper in Chrome).
      if (nothingCame === "notOn") nothingCame = "reload";
    }
    const facts: Facts = { ...seen, isPageOpen, saysItIsOn, hasToken: o.hasToken?.(), isBlocked: !!o.allow, isOld: o.again && !(seen.loadedAt !== first && !Number.isNaN(seen.loadedAt)) };
    let step = nextStep(facts);
    if (isTokenLate(step === "token" ? EXTENSION_ID : undefined)) step = nextStep({ ...facts, isTokenLate: true });
    if (step === "allow" && step !== lastStep) o.allow?.onOpen();
    if (step !== lastStep) { lastStep = step; lastMove = now(); o.log?.write(`step: ${step}`); }

    const text = textFor(lang ?? "en", o.platform), isDone = step === "done", isWaiting = step === "token" || step === "statusPage" || step === "allow", isLoaded = isDone || isWaiting;
    const isUnseen = !!o.allow && step === "cannotSee", allowPage = isUnseen || step === "allow" ? o.allow?.page() : undefined;
    const ownPage = step === "statusPage" ? o.statusPage : allowPage;
    // Nothing else tells what comes after this: no step gets ticked.
    const withAllow = (what: string) => isUnseen ? `${what}\n${text.thenAllow}` : what;
    const load = step === "otherFolder" ? text.otherFolder(shortPath(seen.path!)) : text[step === "switchOn" || step === "developerModeAgain" || step === "dragAgain" ? step : o.again ? "dragAgain" : "drag"];
    const note = isDone ? { text: text.done, kind: "good" as const }
      : isWaiting ? { text: text[step === "allow" ? "allowOpens" : step as "token" | "statusPage"], kind: "info" as const }
      : hasCopied ? { text: withAllow(text.copied), kind: "info" as const }
      : pageProblem ? { text: withAllow(text[pageProblem]), kind: "bad" as const }
      : nothingCame && step !== "developerModeAgain" ? { text: text[nothingCame], kind: "bad" as const }
      : { text: step === "openPage" ? text.opening : step === "cannotSee" ? text[isUnseen ? "allow" : "cannotSee"] : o.optional ? `${text.waiting}\n${text.optional}` : text.waiting, kind: "info" as const };
    const state: WindowState = {
      beat: ++beat, lang, title: text.title, profile: text.profile(o.profile),
      steps: [
        { text: text.developerMode, done: isLoaded || !!seen.devMode || saysItIsOn },
        { text: load, done: isLoaded },
      ],
      drag: { path: o.folder, label: "extension", hint: text.dragHere },
      note,
      buttons: isWaiting ? (ownPage ? [{ id: "statusPage", text: step === "allow" ? text.allowPage : text.openStatusPage }] : []) : [
        ...(o.page ? [{ id: "openPage" as const, text: text.openPage }] : []),
        { id: "copyPath", text: text.copyPath },
        ...(step === "developerMode" ? [{ id: "isOn" as const, text: text.isOn }] : []),
        ...(allowPage ? [{ id: "statusPage" as const, text: text.allowPage }] : []),
      ],
      ...(isWaiting ? (ownPage ? { statusPage: ownPage } : {}) : { ...(o.page ? { page: o.page } : {}), ...(allowPage ? { statusPage: allowPage } : {}) }),
    };
    const isOver = isDone || !!o.signal?.aborted;
    if (isClosed || isGone || (!isShown && (isOver || now() - start > (pid === undefined ? SHOWN_MS : SLOW_MS)))) {
      view.end("remove");
      return isDone ? { how: "done" } : isOver ? { how: "stopped" } : !isClosed ? { how: isGone ? "gone" : "notShown" } : { how: !isShown ? "notShown" : hasFailed ? "gone" : "closed", ...(why ? { why } : {}) };
    }
    if (o.optional && isShown && !isOver && now() - lastMove > PATIENCE_MS) {
      view.write({ ...state, close: 0 });
      view.end("leave");
      return { how: "ignored" };
    }
    view.write(isOver ? { ...state, close: isDone ? 8 : 0 } : state);
    if (isOver) { view.end("leave"); return { how: isDone ? "done" : "stopped" }; }
    // Over SSH, somebody may read it out to the person at the screen.
    if (isShown && step !== "openPage" && step !== said) {
      said = step;
      say((step === "otherFolder" ? en.otherFolder(seen.path!) : en[isUnseen ? "allow" : step === "allow" ? "allowOpens" : step]).replace(/^\d\. /, ""));
    }
  }
}

/**
 * Shows whoever sits at the computer what to do, in the window where there is one, else in the browser. Returns when nobody
 * needs to be waited for any more: the extension is there, the window was closed, or only the browser's guide is open.
 */
export async function showTheWay(o: Omit<Onboarding, "view" | "say"> & {
  /** Undefined where there is none. */
  openWindow?: () => Promise<View | string>;
  openWebGuide: () => Promise<void>;
  /** Undefined when it doesn't stay open. */
  guideUrl?: string;
  say: (text: string) => void;
}): Promise<OnboardResult["how"] | "webGuide"> {
  const webGuide = async (): Promise<"webGuide"> => { await o.openWebGuide(); return "webGuide"; };
  if (!o.openWindow) return webGuide();
  o.log?.write(`opens the window${o.again ? ", to load the extension again" : ""}${o.optional ? ", optional" : ""}`);
  const view = await o.openWindow();
  if (typeof view === "string") { o.log?.write(`end: no window: ${view}`); o.say(view); return webGuide(); }
  if (o.optional) o.say("A window opens at the screen. Setup can do without what it asks for: it also goes on when somebody closes the window, or nobody uses it for 3 minutes.");
  const { how, why } = await runOnboarding({ ...o, view, say: text => o.say(`On the screen: ${text}`) });
  o.log?.write(`end: ${how}${why ? `: ${why}` : ""}`);
  if (how === "gone") {
    o.say(`The guide's window is gone${why ? ` after an error: ${why.replace(/\.$/, "")}.` : " without a word: it crashed, or something ended it."}${o.log ? ` Log: ${o.log.path}` : ""}`);
    return webGuide();
  }
  if (how === "notShown") {
    o.say(`The guide's window did not open${why ? `: ${why}` : "."}`);
    return webGuide();
  }
  if (how === "closed") o.say(`The guide's window was closed. Setup goes on.${o.guideUrl ? ` The same guide in the browser: ${o.guideUrl}` : ""}`);
  if (how === "ignored") o.say("Nobody used the guide's window. Setup goes on with the extension that Chrome has.");
  return how;
}

/** What setup knows about whoever may sit at the screen. */
export type Person = {
  /** Can be asked for something that setup could also do without. */
  isThere: boolean;
  /** Has loaded the folder once more, to have Chrome run the new version. */
  hasLoadedAgain: boolean;
  /** Didn't want to, so isn't asked again. */
  hasDeclined: boolean;
};
export function afterGuide(person: Person, how: OnboardResult["how"] | "webGuide", { again, optional }: { again: boolean; optional: boolean }): Person {
  return {
    isThere: how === "done" || (how !== "ignored" && person.isThere),
    hasLoadedAgain: person.hasLoadedAgain || (how === "done" && again),
    hasDeclined: person.hasDeclined || (how === "closed" && optional),
  };
}

// ---------- after the setup: does Chrome run the new version? ----------

/**
 * The version that runs in a profile, from what the daemon says about its link (`extensionLinks` in /ping). Without a link
 * it may still name the version that is to come ("0.3.0 follows: …").
 */
export function runningVersion(link: string | null | undefined): string | undefined {
  return /^(\d[\w.-]*)(?:,|$)/.exec(link ?? "")?.[1];
}

/** Longer than the daemon takes from one look to the next (30 s in serve.ts), and the extension to come back with its link. */
const ITSELF_MS = 45_000;
/** The daemon only waits for a session to end or to rest (extension-update.ts). */
const WAITS_FOR_SESSION = / follows: .*(is in use|would (end|lose)|It comes once)/;

/** `running`: undefined when the extension has no link even while a session is open. `link`: what the daemon says about it now. */
export function workerStep({ running, link, wanted, hasAsked, waitedMs }: {
  running: string | undefined; link?: string | null; wanted: string; hasAsked: boolean; waitedMs: number;
}): "current" | "wait" | "byItself" | "dragAgain" | "giveUp" {
  if (running && (compareVersions(running, wanted) ?? -1) >= 0) return "current";
  if (running && WAITS_FOR_SESSION.test(link ?? "")) return "byItself";
  if (running && waitedMs < ITSELF_MS) return "wait";
  if (running && / follows soon$/.test(link ?? "")) return "byItself";
  return hasAsked ? "giveUp" : "dragAgain";
}

/** Chrome can go on running a worker from its cache, although it has loaded the new folder. Loading it once more helps. */
export async function renewWorker(o: {
  /** From /ping. Undefined when the daemon has no links at all: then nobody can tell. */
  links: () => Promise<Record<string, string | null> | undefined>;
  /** What the daemon said while setup tried the connection. */
  seen?: string | null;
  profile: string;
  wanted: string;
  /** The folder was dragged for this already. */
  hasAsked: boolean;
  /** Nobody may be there. */
  canAsk: boolean;
  /** Whether the folder was loaded once more. */
  ask: () => Promise<boolean>;
  /**
   * Opens a session, which gives the extension its link, and returns what the daemon says about it before the session is closed:
   * Chrome unloads a profile with its last tab, and the link is gone again. Undefined when no session opens.
   */
  linkInSession: () => Promise<string | null | undefined>;
  say: (text: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<"current" | "unknown" | "byItself" | "giveUp"> {
  const { now = Date.now, sleep = sleepUntil } = o;
  let { hasAsked } = o, running = runningVersion(o.seen), since = now(), hasLooked = false, hasSaid = false;
  if (running && workerStep({ running, wanted: o.wanted, hasAsked, waitedMs: 0 }) === "current") return "current";
  for (;; await sleep(1000)) {
    const links = await o.links();
    if (!links) return "unknown";
    let link: string | null | undefined = links[o.profile];
    // No link says nothing about the version: Chrome may just be closed. An extension from before 0.2.6 has none in a session either.
    if (!runningVersion(link) && !hasLooked && (!running || now() - since >= ITSELF_MS)) {
      hasLooked = true;
      link = await o.linkInSession();
      if (link === undefined) {
        o.say("Setup can't tell which version of the extension Chrome runs. `rech status` says it once a session is open.");
        return "unknown";
      }
    }
    running = runningVersion(link) ?? running;
    const step = workerStep({ running, link, wanted: o.wanted, hasAsked, waitedMs: now() - since });
    if (step === "current") return step;
    if (step === "wait") {
      if (!hasSaid) o.say(`Chrome still runs version ${running} of the extension. Waiting for it to reload itself…`);
      hasSaid = true;
      continue;
    }
    if (step === "byItself") {
      o.say(`Chrome still runs version ${running} of the extension. The new one comes by itself, once no session needs the old one. \`rech status\` says how far it is.`);
      return step;
    }
    if (step === "dragAgain" && o.canAsk) {
      hasAsked = true;
      o.say(`Chrome ${running ? "still runs" : "may still run"} an old version of the extension.`);
      if (await o.ask()) {
        running = undefined;
        hasLooked = false;
        since = now();
        continue;
      }
    }
    o.say(`Chrome ${running ? `still runs version ${running}` : "may still run an old version"} of the extension in this profile. If commands fail there, press Reload at chrome://extensions. \`rech status\` says which version runs.`);
    return "giveUp";
  }
}

/** Asks in the terminal. readline clears the line before it waits for the answer, so the question's last line has to come from it. */
export function askInTerminal(rl: { question(query: string, answered: (answer: string) => void): void }, question: string): Promise<string> {
  const line = question.lastIndexOf("\n") + 1;
  process.stdout.write(question.slice(0, line));
  return new Promise(resolve => rl.question(question.slice(line), resolve));
}
