// How `rech setup` gets the extension's token when it can't read Chrome's folder: it opens the extension's status page with
// a request in the address, and a click on "Allow" there sends the token (setupRequest.ts in the fork's packages/extension).
//
//   setup ── opens status.html?setup=<port>.<hash> ──▶ page
//         ◀── POST /handover/hello  { page } ─────────        the page's public key
//         ── { setup, computer, profile } ──────────▶        the page checks them with the hash, and shows the code
//         ◀── POST /handover/answer { page, iv, sealed } ─    after the click
//
// - `ps` and Chrome's history show the address, so nothing in it is secret. The hash commits setup to its key and to the
//   names it will say. Without the names, a program could vary them until its own page shows the terminal's code.
// - One key pair answers one page. Whoever knows setup's key can search for a second page key that gives a code of their
//   choice, in seconds. So another page key ends the pair, and setup goes on with a new one at a new address.
// - The code is for the person, to tell two requests apart. A program of the same user can't be kept out: it can change
//   the extension's files.
// - The keys are only in memory. What happens between two `await`s can't be interrupted, so nothing below waits once it
//   has read the request.
import { createDecipheriv, createECDH, createHash, hkdfSync } from "crypto";
import { EXTENSION_ID, STATUS_PAGE } from "./onboard.ts";

const PROTOCOL = "rech-setup-1";
const ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const MAX_BYTES = 4096;
/** Somebody who keeps asking can end each of them. */
export const MAX_ADDRESSES = 5;
const NAME_LENGTH = 64;
// Control, zero-width and direction characters, half characters, and every space but the usual one. The page has the same
// list and refuses what is in it. Unassigned characters are not in it: which those are, Bun and Chrome may see differently.
const NOT_IN_NAMES = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/gu;

/** A name as the page accepts it. Call it before hashing: the page doesn't shorten anything, or the codes would differ. */
export function cleanName(name: string): string {
  const clean = name.replace(/\s+/g, " ").replace(NOT_IN_NAMES, "").trim();
  return [...clean].slice(0, NAME_LENGTH).join("").trim() || "unknown";
}

const hash = (...parts: string[]) => createHash("sha256").update([PROTOCOL, ...parts].join("\n")).digest();

/** Bytes of exactly this length, in the one spelling that base64url has for them. */
function decode(text: unknown, length?: number): Buffer | undefined {
  if (typeof text !== "string") return;
  const bytes = Buffer.from(text, "base64url");
  return bytes.toString("base64url") === text && (length === undefined || bytes.length === length) ? bytes : undefined;
}

type Pair = { publicKey: string; secretWith(page: Buffer): Buffer; page?: string };
function newPair(): Pair {
  const ecdh = createECDH("prime256v1");
  return { publicKey: ecdh.generateKeys("base64url"), secretWith: page => ecdh.computeSecret(page) };
}

export type HandoverOptions = {
  /** Of the server on 127.0.0.1 that passes `/handover/*` on to `handle`. */
  port: number;
  computer: string;
  profile: string;
  /** A page has asked, and shows this code. To print. */
  onCode(code: string): void;
  /** Another page has asked, so the last address and its code are void. To open. Without one, there were too many. */
  onNewAddress(address: string | undefined): void;
};
export type Handover = ReturnType<typeof createHandover>;

export function createHandover({ port, onCode, onNewAddress, ...who }: HandoverOptions) {
  const computer = cleanName(who.computer), profile = cleanName(who.profile);
  let pair: Pair | undefined = newPair();
  let addresses = 1;
  let token: string | undefined;

  const address = () => pair && `${STATUS_PAGE}?setup=${port}.${hash(pair.publicKey, computer, profile).toString("base64url")}`;
  const transcript = (page: string) => hash(pair!.publicKey, page, computer, profile);
  const reply = (status: number, body?: object) => new Response(body ? JSON.stringify(body) : null, {
    status,
    // The user may have limited the extension's access to sites. Then Chrome asks for this header.
    headers: { "Access-Control-Allow-Origin": ORIGIN, "Cache-Control": "no-store", "Content-Type": "application/json" },
  });

  function hello(page: unknown): Response {
    const bytes = decode(page, 65);
    if (!bytes) return reply(400);
    try { pair!.secretWith(bytes); } catch { return reply(400); } // not a point of the curve
    const key = page as string;
    if (pair!.page !== undefined && pair!.page !== key) {
      pair = addresses++ < MAX_ADDRESSES ? newPair() : undefined;
      onNewAddress(address());
      return reply(410);
    }
    if (pair!.page === undefined) {
      pair!.page = key;
      const code = String(transcript(key).readUInt32BE(0) % 1_000_000).padStart(6, "0");
      onCode(`${code.slice(0, 3)} ${code.slice(3)}`);
    }
    return reply(200, { setup: pair!.publicKey, computer, profile });
  }

  function answer(o: { page?: unknown; iv?: unknown; sealed?: unknown }): Response {
    if (pair!.page === undefined || o.page !== pair!.page) return reply(410); // it belongs to an address from before
    const iv = decode(o.iv, 12), sealed = decode(o.sealed);
    if (!iv || !sealed || sealed.length <= 16) return reply(400);
    try {
      const key = Buffer.from(hkdfSync("sha256", pair!.secretWith(decode(pair!.page)!), transcript(pair!.page), `${PROTOCOL} token`, 32));
      const decipher = createDecipheriv("aes-256-gcm", key, iv).setAuthTag(sealed.subarray(-16));
      const text = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString();
      const value = JSON.parse(text)?.token;
      if (typeof value !== "string" || !/^[\w-]{43}$/.test(value)) return reply(400);
      token = value;
    } catch { return reply(400); }
    pair = undefined;
    return reply(204);
  }

  return {
    /** The one to open now. None once the token is here, after `close`, or after too many pages. */
    get address() { return address(); },
    async handle(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.host !== `127.0.0.1:${port}` || request.headers.get("Origin") !== ORIGIN) return new Response(null, { status: 403 });
      if (url.pathname !== "/handover/hello" && url.pathname !== "/handover/answer") return reply(404);
      if (request.method !== "POST") return reply(405);
      if (Number(request.headers.get("Content-Length")) > MAX_BYTES) return reply(413);
      let body: any;
      try {
        const bytes = await request.arrayBuffer();
        if (bytes.byteLength > MAX_BYTES) return reply(413);
        body = JSON.parse(new TextDecoder().decode(bytes));
      } catch { return reply(400); }
      if (!body || typeof body !== "object") return reply(400);
      if (!pair) return reply(410);
      return url.pathname === "/handover/hello" ? hello(body.page) : answer(body);
    },
    /** Gives the token once. */
    take() { const value = token; token = undefined; return value; },
    close() { pair = undefined; token = undefined; },
  };
}
