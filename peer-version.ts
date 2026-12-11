// Which rechrome a peer runs. Every connection between rechrome's own programs (the CLI, the `rech
// serve` daemon, the client daemon, a WebRTC bridge, the share and settings pages, a signal relay)
// starts with a message that can carry two fields:
//   protocol  an integer, raised whenever behaviour on the wire changes incompatibly;
//   version   the rechrome version, for display.
// Both are optional: a peer that sends neither predates them and is treated exactly as before.
// rs/src/peer.rs is the native binary's copy of what a CLI does with them. No Node imports: the
// share and settings pages bundle this.

/** The protocol between rechrome's programs. Raise it when they stop understanding older ones. */
export const PROTOCOL = 1;

export type PeerVersion = { version?: string; protocol?: number };

/** What this program sends: its version and the protocol it speaks. */
export const versionFields = (version: string): { version: string; protocol: number } => ({ version, protocol: PROTOCOL });

const VERSION_TEXT = /^[0-9A-Za-z.+-]{1,64}$/;

/** The version fields of a message, where well-formed (anything else counts as not sent). */
export function peerVersionOf(message: unknown): PeerVersion {
  if (!message || typeof message !== "object" || Array.isArray(message)) return {};
  const { version, protocol } = message as { version?: unknown; protocol?: unknown };
  return {
    ...(typeof version === "string" && VERSION_TEXT.test(version) ? { version } : {}),
    ...(Number.isSafeInteger(protocol) && (protocol as number) > 0 ? { protocol: protocol as number } : {}),
  };
}

const RELEASE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** A released version's parts; null for anything else, such as a checkout's 0.0.0-semantically-released. */
function release(version: string): { core: string[]; pre: string[] } | null {
  const m = RELEASE.exec(version);
  if (!m || (m[1] === "0" && m[2] === "0" && m[3] === "0")) return null;
  return { core: [m[1]!, m[2]!, m[3]!], pre: m[4] ? m[4].split(".") : [] };
}

/** Digits compared as the numbers they write, of any length. */
function compareDigits(a: string, b: string): number {
  const x = a.replace(/^0+(?=\d)/, ""), y = b.replace(/^0+(?=\d)/, "");
  if (x.length !== y.length) return x.length < y.length ? -1 : 1;
  return x === y ? 0 : x < y ? -1 : 1;
}

/** Semantic-version order of two releases (-1, 0, 1); null when either is not a release. */
export function compareVersions(a: string, b: string): number | null {
  const x = release(a), y = release(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    const c = compareDigits(x.core[i]!, y.core[i]!);
    if (c) return c;
  }
  // A pre-release comes before its release; then identifier by identifier, numbers before words.
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]!, q = y.pre[i]!;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    const c = pn && qn ? compareDigits(p, q) : pn ? -1 : qn ? 1 : p === q ? 0 : p < q ? -1 : 1;
    if (c) return c;
  }
  return x.pre.length === y.pre.length ? 0 : x.pre.length < y.pre.length ? -1 : 1;
}

/**
 * How a peer's rechrome stands to ours: -1 older, 1 newer, 0 the same or unknown. A protocol other
 * than ours decides it, else the versions do (a checkout's version compares with nothing).
 */
export function versionOrder(peer: PeerVersion, ours: string): number {
  if (peer.protocol !== undefined && peer.protocol !== PROTOCOL) return peer.protocol < PROTOCOL ? -1 : 1;
  return peer.version ? compareVersions(peer.version, ours) ?? 0 : 0;
}

/** True when the peer says it runs an older rechrome (or protocol) than `ours`. */
export const isOlder = (peer: PeerVersion, ours: string): boolean => versionOrder(peer, ours) < 0;

/** Where the daemon a CLI talks to runs: on this machine (with the command that restarts it), or
 *  elsewhere (`where` follows "the rech daemon": "at 100.64.0.5:13776"). */
export type DaemonPlace = { local: true; restart: string } | { local: false; where: string };

/**
 * The line a CLI prints (once) when the daemon it talks to runs another rechrome: which one runs
 * what, and how to bring them in line. null when there is nothing to say: the same version, or a
 * daemon that sent none.
 */
export function daemonVersionNotice(daemon: PeerVersion, ours: string, place: DaemonPlace): string | null {
  if (!daemon.version) return null;
  const order = versionOrder(daemon, ours);
  if (!order) return null;
  const who = place.local ? "this machine's rech daemon" : `the rech daemon ${place.where}`;
  const fix = order > 0 ? "Update this rech: rech upgrade."
    : place.local ? `Restart it to run the version installed here: ${place.restart} (Chrome is not touched).`
    : "Ask its owner to update it: rech upgrade, then restart its daemon.";
  const protocols = daemon.protocol !== undefined && daemon.protocol !== PROTOCOL
    ? ` They speak different protocols (${daemon.protocol} and ${PROTOCOL}), so some commands may fail until then.` : "";
  return `[rech] ${who} runs rechrome ${daemon.version}, ${order < 0 ? "older" : "newer"} than this rech (${ours}). ${fix}${protocols}`;
}

/** A relay's minimum (P3): why it refuses this hello, or null to admit it. Pages (the share and
 *  settings pages, served by the site that runs the relay) carry no release version of their own. */
export function belowMinimum(hello: unknown, minimum: string | undefined): string | null {
  const min = minimum?.trim();
  if (!min || !release(min)) return null;
  const peer = peerVersionOf(hello);
  const page = !!hello && typeof hello === "object" && typeof (hello as { page?: unknown }).page === "string";
  // A checkout (0.0.0-…) is a developer's own build: let it through.
  if (peer.version && !release(peer.version) && /^0\.0\.0-/.test(peer.version)) return null;
  if (!peer.version && page) return null;
  if (peer.version && (compareVersions(peer.version, min) ?? -1) >= 0) return null;
  const reason = peer.version
    ? `rechrome ${peer.version} is older than this signal server allows (${min}); update it: rech upgrade`
    : `this signal server needs rechrome ${min} or newer; update it: rech upgrade`;
  return closeReason(reason);
}

/** A WebSocket close reason: at most 123 bytes of UTF-8. */
export function closeReason(text: string): string {
  let out = text;
  while (new TextEncoder().encode(out).length > 123) out = out.slice(0, -1);
  return out;
}

/** The close code of a hello refused for its version (as HTTP's 426 Upgrade Required). */
export const UPGRADE_REQUIRED = 4426;
