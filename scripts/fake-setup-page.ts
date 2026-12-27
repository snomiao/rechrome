// For the tests: the extension's page that asks whether setup may have the token (setupRequest.ts in the fork), without a
// browser. It has the browser's own crypto, as the extension uses it.
import { createHash, webcrypto } from "crypto";
import { EXTENSION_ID } from "../onboard.ts";

const { subtle } = webcrypto;
export const ORIGIN = `chrome-extension://${EXTENSION_ID}`;
export const encode = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes as Uint8Array).toString("base64url");
export const sha = (...lines: string[]): Buffer<ArrayBuffer> => createHash("sha256").update(["rech-setup-1", ...lines].join("\n")).digest();
export const codeOf = (hash: Buffer) => String(hash.readUInt32BE(0) % 1_000_000).padStart(6, "0").replace(/^.../, "$& ");

/** What setup says about itself. */
export type Hello = { setup: string; computer: string; profile: string };
export async function newPage() {
  const keys = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]) as CryptoKeyPair;
  return { keys, key: encode(await subtle.exportKey("raw", keys.publicKey)) };
}
export type Page = Awaited<ReturnType<typeof newPage>>;

/** The answer after the click. */
export async function seal(page: Page, who: Hello, content: unknown) {
  const setupKey = await subtle.importKey("raw", Buffer.from(who.setup, "base64url"), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await subtle.importKey("raw", await subtle.deriveBits({ name: "ECDH", public: setupKey }, page.keys.privateKey, 256), "HKDF", false, ["deriveKey"]);
  const salt = sha(who.setup, page.key, who.computer, who.profile), info = Buffer.from("rech-setup-1 token");
  const key = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info }, shared, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  return { page: page.key, iv: encode(iv), sealed: encode(await subtle.encrypt({ name: "AES-GCM", iv }, key, Buffer.from(JSON.stringify(content)))) };
}
