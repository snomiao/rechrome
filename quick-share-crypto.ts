// A public invitation carries the host's public key. Only that host and this requester
// can read the request or the eventual connection URL, even when the invitation is forwarded.
export type Identity = { privateKey: JsonWebKey; publicKey: string };
export type Box = { iv: string; data: string };

function encode(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)))).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function decode(text: string): Uint8Array<ArrayBuffer> {
  if (typeof text !== "string" || text.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(text)) throw Error("Invalid request encoding.");
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
}
export async function makeIdentity(): Promise<Identity> {
  const keys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  return { privateKey: await crypto.subtle.exportKey("jwk", keys.privateKey), publicKey: encode(await crypto.subtle.exportKey("raw", keys.publicKey)) };
}
export async function exchangeKey(own: Identity, peer: string, invitation: string): Promise<CryptoKey> {
  const params = { name: "ECDH", namedCurve: "P-256" };
  const key = await crypto.subtle.importKey("jwk", own.privateKey, params, false, ["deriveBits"]);
  const bytes = decode(peer);
  if (bytes.length !== 65 || bytes[0] !== 4 || encode(bytes) !== peer) throw Error("Invalid requester key.");
  const pub = await crypto.subtle.importKey("raw", bytes, params, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, key, 256);
  const source = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode(invitation),
    info: new TextEncoder().encode("rechrome/quick-share/v1") }, source, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
export async function seal(key: CryptoKey, purpose: string, value: unknown): Promise<Box> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(purpose) }, key, new TextEncoder().encode(JSON.stringify(value)));
  return { iv: encode(iv), data: encode(data) };
}
export async function unseal(key: CryptoKey, purpose: string, box: Box): Promise<any> {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode(box.iv), additionalData: new TextEncoder().encode(purpose) }, key, decode(box.data));
  return JSON.parse(new TextDecoder().decode(plain));
}
