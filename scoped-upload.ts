import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm, realpath, stat, open, link, copyFile, readdir, rmdir } from 'node:fs/promises';
import { createReadStream, constants as fsConstants } from 'node:fs';
import { basename, join, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';

// The JSON envelope stays bounded independently of the size of the file it carries.
const PART_BYTES = 512 * 1024;
type Part = { id: string; index: number; last: boolean };
// Base64 (4/3) plus metadata. Bound JSON input before parsing, not just decoded bytes.
export const MAX_REQUEST_BYTES = 14 * 1024 * 1024;
export const UPLOAD_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'] as const;
const EXTENSION_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };
/**
 * How the file reaches the page. auto: the open file chooser, else the page's only file input.
 * chooser: the file chooser a previous `rech click` opened. into: a file input (hidden ones too),
 * or a button that opens a file chooser when clicked. drop: a drag-and-drop zone. paste: an editor
 * that takes pasted images (the target, else the focused element).
 */
export const UPLOAD_MODES = ['auto', 'chooser', 'into', 'drop', 'paste'] as const;
export type UploadMode = typeof UPLOAD_MODES[number];
/** hostDirs: opt-in, off by default. Lets a link holder upload a file that is already on the
 *  host, inside one of these directories (rech upload --host <path>). */
export type UploadPolicy = { maxBytes?: number; contentTypes?: string[]; hostDirs?: string[] };
export type UploadPayload = { name: string; contentType: string; data?: string; hostPath?: string; mode?: UploadMode; target?: string; part?: Part };
export type UploadResult = { status: number; stdout: string; stderr: string };
export type UploadAudit = { name: string | null; size: number | null; sha256: string | null; origin: string | null; result: string; mode?: UploadMode; hostPath?: string };

export function validateUploadPolicy(value: unknown): asserts value is UploadPolicy {
  const p = value as UploadPolicy;
  if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).some(k => !['maxBytes', 'contentTypes', 'hostDirs'].includes(k))
    || (p.maxBytes !== undefined && (!Number.isSafeInteger(p.maxBytes) || p.maxBytes < 1))
    || (p.contentTypes !== undefined && (!Array.isArray(p.contentTypes) || !p.contentTypes.length || p.contentTypes.some(t => !UPLOAD_TYPES.includes(t as any))))
    || (p.hostDirs !== undefined && (!Array.isArray(p.hostDirs) || !p.hostDirs.length || p.hostDirs.some(d => typeof d !== 'string' || !isAbsolute(d) || d.includes('\0') || d === sep))))
    throw new Error(`uploads must be an object with optional maxBytes (a positive byte count), contentTypes (${UPLOAD_TYPES.join(', ')}) and hostDirs (absolute directories, not /)`);
}

function validName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 128
    && name !== '.' && name !== '..' && !name.startsWith('-') && !/[\\/:\x00-\x1f\x7f]/.test(name);
}

/** A snapshot ref (e12, f1e3) or a selector, the targets `rech click` takes; never a host path. */
function validTarget(target: unknown): target is string {
  return typeof target === 'string' && target.length > 0 && target.length <= 512 && !/[\x00-\x1f\x7f]/.test(target);
}

function matchesType(bytes: Buffer, type: string): boolean {
  if (type === 'image/jpeg') return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (type === 'image/gif') return bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
  if (type === 'image/webp') return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (type === 'image/png') return bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR';
  if (type === 'image/svg+xml') {
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return false; }
    // Sniff only; never parse/render SVG or resolve XML entities on the host.
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) return false;
    text = text.trim().replace(/^<\?xml\s[^?]*\?>\s*/, '').replace(/^(?:<!--[\s\S]*?-->\s*)+/, '');
    return /^<svg(?:\s|\/?>)/.test(text) && /(?:<\/svg\s*>|\/>)\s*$/.test(text);
  }
  return false;
}

export const UPLOAD_USAGE = `Usage: rech upload <file> [how]   (the file is read on this machine; only its bytes are sent)
  (no flag)              the file chooser a click opened, else the page's only <input type=file>
  --into <ref|selector>  a file input (hidden ones too), or a button that opens a file chooser
  --drop <ref|selector>  a drag-and-drop zone
  --paste [ref|selector] an editor that takes pasted images (default: the focused element)
  --name <file>          read the bytes from stdin instead:  rech upload --name shot.png < shot.png
  --host <path>          a file already on the host (only where its listener allows that directory)
Types: ${UPLOAD_TYPES.join(', ')}. The host may configure a per-file limit. Get refs from rech snapshot.`;

/**
 * Client side of `rech upload`: read the file here (a path argument, or stdin with --name) and
 * send only its bytes and metadata. The host never sees a client path, and no payload field can
 * name a host file.
 */
type UploadSource = { args: string[]; upload: UploadPayload; path?: string };
function parseUpload(args: string[], stdin: AsyncIterable<Uint8Array> | null): UploadSource {
  const sessions = args.filter(a => /^-s=[a-zA-Z0-9_-]{1,64}$/.test(a));
  const options = args.filter(a => !sessions.includes(a));
  if (options.shift() !== 'upload') throw new Error('Expected upload command');
  const fields: Record<string, string> = {};
  let path: string | undefined, mode: UploadMode = 'auto', target: string | undefined;
  const setMode = (next: UploadMode) => { if (mode !== 'auto') throw new Error(`Pick one of --into, --drop, --paste.`); mode = next; };
  while (options.length) {
    const option = options.shift()!;
    const match = option.match(/^--(name|content-type|into|drop|paste|chooser|host)(?:=(.*))?$/);
    if (!match) {
      if (option.startsWith('-') || path !== undefined) throw new Error(path !== undefined ? `One file per upload; unexpected ${option}` : `Unknown option ${option}`);
      path = option;
      continue;
    }
    const [, flag, inline] = match;
    if (flag === 'chooser') { setMode('chooser'); continue; }
    // --paste's target is optional (the focused element); the others need a value.
    const value = inline ?? (flag === 'paste' && (!options[0] || options[0].startsWith('-')) ? '' : options.shift());
    if (value === undefined || (value === '' && flag !== 'paste') || value.startsWith('--')) throw new Error(`Missing value for --${flag}.`);
    if (flag === 'into' || flag === 'drop' || flag === 'paste') { setMode(flag); if (value) target = value; continue; }
    if (fields[flag] !== undefined) throw new Error(`--${flag} given twice`);
    fields[flag] = value;
  }
  if (target !== undefined && !validTarget(target)) throw new Error('Upload target must be a snapshot ref (e12) or a selector');
  if (fields.host !== undefined) {
    // A file on the host: send only its path; the host reads it if its listener allows that directory.
    if (path !== undefined || fields.name !== undefined) throw new Error('--host takes the host file instead of a local file or --name');
    if (!isAbsolute(fields.host)) throw new Error('--host needs an absolute path on the host');
    const hostName = basename(fields.host);
    if (!validName(hostName)) throw new Error('The host file name must be a plain name');
    const hostType = fields['content-type'] ?? EXTENSION_TYPES[hostName.toLowerCase().split('.').pop() ?? ''] ?? '';
    if (!UPLOAD_TYPES.includes(hostType as any)) throw new Error(`Upload content type must be one of ${UPLOAD_TYPES.join(', ')} (from the file extension, or --content-type)`);
    const upload: UploadPayload = { name: hostName, contentType: hostType, hostPath: fields.host };
    if (mode !== 'auto') upload.mode = mode;
    if (target !== undefined) upload.target = target;
    return { args: ['upload', ...sessions], upload };
  }
  if (path === undefined && !stdin) throw new Error(`upload needs a file.`);
  const name = fields.name ?? (path !== undefined ? basename(path) : undefined);
  if (!validName(name)) throw new Error(path !== undefined ? 'The file name must be a plain name; rename the file or pass --name' : 'Reading stdin needs --name with a plain filename (no path)');
  const contentType = fields['content-type'] ?? EXTENSION_TYPES[name.toLowerCase().split('.').pop() ?? ''] ?? '';
  if (!UPLOAD_TYPES.includes(contentType as any)) throw new Error(`Upload content type must be one of ${UPLOAD_TYPES.join(', ')} (from the file extension, or --content-type)`);
  const upload: UploadPayload = { name, contentType };
  if (mode !== 'auto') upload.mode = mode;
  if (target !== undefined) upload.target = target;
  return { args: ['upload', ...sessions], upload, path };
}

type OutgoingUpload = Pick<UploadSource, 'args' | 'upload'>;
async function* blocks(source: AsyncIterable<Uint8Array>) {
  let block = Buffer.allocUnsafe(PART_BYTES), used = 0;
  for await (const bytes of source) {
    for (let offset = 0; offset < bytes.length;) {
      const n = Math.min(bytes.length - offset, PART_BYTES - used);
      block.set(bytes.subarray(offset, offset + n), used);
      used += n; offset += n;
      if (used === PART_BYTES) { yield block; block = Buffer.allocUnsafe(PART_BYTES); used = 0; }
    }
  }
  if (used) yield block.subarray(0, used);
}

/** Backpressure extends from the host response to the local file or stdin reader. */
export async function* uploadParts(args: string[], stdin: AsyncIterable<Uint8Array> | null,
  openLocal: (path: string) => AsyncIterable<Uint8Array> = path => createReadStream(path)): AsyncGenerator<OutgoingUpload> {
  const parsed = parseUpload(args, stdin);
  const wire = (data: Buffer, part?: Part) => ({ args: parsed.args, upload: { ...parsed.upload, data: data.toString('base64'), ...(part && {part}) } });
  if (parsed.upload.hostPath) { yield {args: parsed.args, upload: parsed.upload}; return; }
  const id = randomBytes(16).toString('hex');
  let previous: Buffer | undefined, index = 0;
  for await (const bytes of blocks(parsed.path === undefined ? stdin! : openLocal(parsed.path))) {
    if (previous) yield wire(previous, {id, index: index++, last:false});
    previous = bytes;
  }
  if (!previous || (!index && !matchesType(previous, parsed.upload.contentType))) throw new Error('Upload bytes are not ' + parsed.upload.contentType);
  yield wire(previous, index ? {id, index, last:true} : undefined);
}

// Single-envelope callers keep their original wire format. The CLI uses uploadParts.
export async function prepareUpload(args: string[], stdin: AsyncIterable<Uint8Array> | null,
  readLocal = (path: string): Promise<Uint8Array> => Bun.file(path).bytes()): Promise<OutgoingUpload> {
  const parsed = parseUpload(args, stdin);
  if (parsed.upload.hostPath) return {args: parsed.args, upload: parsed.upload};
  const chunks: Buffer[] = [];
  const input = parsed.path === undefined ? stdin! : [await readLocal(parsed.path).catch((e: NodeJS.ErrnoException) => { throw Error(`Cannot read ${parsed.path}: ${e.code === "ENOENT" ? "no such file" : e.message}`); })];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  const bytes = Buffer.concat(chunks);
  if (!matchesType(bytes, parsed.upload.contentType)) throw new Error('Upload bytes are not ' + parsed.upload.contentType);
  return {args: parsed.args, upload: {...parsed.upload, data: bytes.toString('base64')}};
}

/** @deprecated stdin form only; kept for callers of the old name. */
export const prepareStdinUpload = (args: string[], input: AsyncIterable<Uint8Array>) => prepareUpload(args, input, () => Promise.reject(new Error('stdin only')));

/** What the `into` script returns after clicking a button that should open a file chooser. */
const CLICKED = 'rech-upload: clicked, filling the file chooser';

/** The locator a CLI target names, as playwright-cli resolves it: refs use the snapshot's aria-ref engine. */
const locatorFor = (target: string) => `page.locator(${JSON.stringify(/^(f\d+)?e\d+$/.test(target) ? `aria-ref=${target}` : target)})`;

/**
 * The run-code script that delivers a staged file for `into`, `drop`, `paste`, or the auto
 * fallback (`auto`: the page's only file input). Every value is embedded with JSON.stringify,
 * so neither the target nor the file name can inject code; `file` is a server-owned path.
 */
export function uploadScript(mode: Exclude<UploadMode, 'chooser'>, target: string | undefined, file: string, payload: Pick<UploadPayload, 'name' | 'contentType' | 'data'>): string {
  const fileJson = JSON.stringify(file);
  if (mode === 'auto') return `async page => {
  const inputs = page.locator('input[type=file]');
  const count = await inputs.count();
  if (count !== 1) throw new Error(count ? count + ' file inputs on this page: pick one with --into <ref>' : 'No file chooser is open and the page has no file input. Name the upload button: rech upload <file> --into <ref>');
  await inputs.setInputFiles(${fileJson});
  return "Set on the page's file input";
}`;
  if (mode === 'into') return `async page => {
  const target = ${locatorFor(target!)};
  if (await target.evaluate(el => el instanceof HTMLInputElement && el.type === 'file')) {
    await target.setInputFiles(${fileJson});
    return 'Set on the file input';
  }
  // Not an input: click it. playwright-cli takes the file chooser that opens as its modal state,
  // which the follow-up \`upload\` fills (see receiveUpload).
  await target.click();
  return ${JSON.stringify(CLICKED)};
}`;
  // Chromium can construct a disk-backed File from a staged path. A detached input transfers
  // that File into the event without a base64 string in the page, CDP message, or runner script.
  return `async page => {
    const input = await page.evaluateHandle(() => Object.assign(document.createElement('input'), {type: 'file'}));
    try {
      await input.setInputFiles(${fileJson});
      const transfer = await input.evaluateHandle(async (el, info) => {
        const dt = new DataTransfer();
        const original = el.files[0];
        // Finish streaming into the browser's blob store before removing the host staging file.
        const blob = await new Response(original.stream()).blob();
        dt.items.add(new File([blob], info.name, {type: info.contentType}));
        return dt;
      }, ${JSON.stringify({name:payload.name,contentType:payload.contentType})});
      try {
        ${mode === 'drop' ? `const target = ${locatorFor(target!)};
        for (const type of ['dragenter', 'dragover', 'drop']) await target.dispatchEvent(type, {dataTransfer: transfer});
        return 'Dropped onto the target';` : `${target ? `const target = ${locatorFor(target)}; await target.focus(); const element = await target.elementHandle();` : 'const element = await page.evaluateHandle(() => document.activeElement || document.body);'}
        const handled = await element.evaluate((el, dt) =>
          !el.dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true})), transfer);
        return handled ? 'Pasted; the page handled it' : 'Pasted, but nothing on the page handled the paste: try --drop or --into';`}
      } finally { await transfer.dispose(); }
    } finally { await input.dispose(); }
  }`;
}

export function currentPageOrigin(output: string): string {
  const current = output.split('\n').filter(line => /^- \d+: \(current\) /.test(line));
  const url = current.length === 1 ? current[0].match(/\]\((.*)\)(?: \[crashed\])?$/)?.[1] : undefined;
  if (!url) throw new Error('Could not determine the upload page origin');
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Uploads require an HTTP(S) page');
  return parsed.origin;
}

/**
 * What the client gets back: the original name for the staged file, never the private dir, and
 * without the echoed delivery script.
 */
function cleanOutput(text: string, path: string, dir: string, name: string): string {
  return text.replace(/### Ran Playwright code\n```js\n[\s\S]*?\n```\n*/g, '').replaceAll(path, name).replaceAll(dir, '<upload>');
}

/** No payload field is ever used as a host path. run() is a server-owned CLI runner,
 * not caller-supplied code. Audit records the selected origin immediately before upload.
 */
/**
 * A host file for `rech upload --host`: only when the listener lists hostDirs, and only a regular
 * file whose real path (symlinks resolved) is inside one of them.
 */
async function* hostFileBytes(path: string, hostDirs: string[] | undefined, limit: number): AsyncGenerator<Buffer> {
  if (!hostDirs?.length) throw new Error('Host-path uploads are off on this listener (the host can allow a directory: rech listener set <name> --host-upload-dir <dir>)');
  if (!isAbsolute(path) || path.includes('\0')) throw new Error('Host upload path must be absolute');
  const roots = (await Promise.all(hostDirs.map(d => realpath(d).catch(() => null)))).filter((r): r is string => !!r);
  const inside = (real: string) => roots.some(root => real.startsWith(root.endsWith(sep) ? root : root + sep));
  const resolveInside = async () => {
    let real: string;
    // One answer for "missing" and "outside", so a link holder can't probe which host paths exist.
    const refused = () => new Error('Host upload path is not an existing file in the listener\'s allowed directories');
    try { real = await realpath(path); } catch { throw refused(); }
    if (!inside(real)) throw refused();
    return real;
  };
  // Open once, then prove the opened file is the one an allowed path names now (same device and
  // inode), so swapping in a symlink between the check and the open can't reach outside. Read from
  // that descriptor only, at most limit + 1 bytes, so a file growing after the check can't either.
  const handle = await open(await resolveInside(), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Host upload path is not a regular file');
    const now = await stat(await resolveInside());
    if (now.dev !== info.dev || now.ino !== info.ino) throw new Error('Host upload file changed while it was being opened');
    if (info.size > limit) throw new Error("Upload is empty or exceeds maxBytes");
    let read = 0;
    for await (const block of handle.createReadStream({ autoClose:false })) {
      read += block.length;
      if (read > limit) throw new Error('Upload is empty or exceeds maxBytes');
      yield block;
    }
  } finally { await handle.close(); }
}

export async function readHostFile(path: string, dirs: string[] | undefined, limit: number) {
  const blocks: Buffer[] = [];
  for await (const b of hostFileBytes(path, dirs, limit)) blocks.push(b);
  return Buffer.concat(blocks);
}

// Keep the existing SVG checks across chunk boundaries without materializing an entire XML string.
class SvgSniff {
  private decoder = new TextDecoder('utf-8', {fatal:true});
  private prefix = '';
  private state: 'before'|'xml'|'comment'|'root'|'invalid' = 'before';
  private allowXml = true;
  private forbiddenTail = '';
  private ending = '';
  private scan(text: string) {
    const combined = this.forbiddenTail + text;
    if (/<!DOCTYPE|<!ENTITY/i.test(combined)) this.state = 'invalid';
    this.forbiddenTail = combined.slice(-8);
    this.ending = (this.ending + text.replace(/\s+/g,' ')).replace(/ +/g,' ').slice(-12);
    if (this.state === 'root' || this.state === 'invalid') return;
    this.prefix += text;
    while (this.prefix) {
      if (this.state === 'xml' || this.state === 'comment') {
        const end = this.state === 'xml' ? '?>' : '-->';
        const i = this.prefix.indexOf(end);
        if (i < 0) { this.prefix = this.prefix.slice(-(end.length - 1)); return; }
        this.prefix = this.prefix.slice(i + end.length);
        this.state = 'before'; this.allowXml = false;
      } else {
        this.prefix = this.prefix.trimStart();
        if (this.prefix.length < 6) return;
        if (this.allowXml && /^<\?xml\s/.test(this.prefix)) { this.state = 'xml'; this.prefix = this.prefix.slice(6); }
        else if (this.prefix.startsWith('<!--')) { this.state = 'comment'; this.prefix = this.prefix.slice(4); }
        else { this.state = /^<svg(?:\s|\/?>)/.test(this.prefix) ? 'root' : 'invalid'; this.prefix = ''; return; }
      }
    }
  }
  update(bytes: Uint8Array) { try { this.scan(this.decoder.decode(bytes, {stream:true})); } catch { this.state = 'invalid'; } }
  valid() {
    try { this.scan(this.decoder.decode()); } catch { return false; }
    return this.state === 'root' && /(?:<\/svg\s*>|\/>)\s*$/.test(this.ending);
  }
}

async function checkStagedFile(path: string, type: string) {
  const hash = createHash('sha256'), svg = type === 'image/svg+xml' ? new SvgSniff() : undefined;
  let size = 0, valid = false;
  for await (const block of createReadStream(path)) {
    if (!size && !svg) valid = matchesType(block, type);
    svg?.update(block); hash.update(block); size += block.length;
  }
  return {size, sha256:hash.digest('hex'), valid:svg ? svg.valid() : valid};
}

// Native file inputs may reopen the selected path much later, for example on form submit.
// Keep those files private to the browser session. Incomplete transfers and browser-owned
// paste/drop Blobs use the normal short-lived staging directory.
async function pinInputFile(directory: string, path: string) {
  const create = async () => {
    await mkdir(directory, {recursive:true, mode:0o700});
    return mkdtemp(join(directory, 'input-'));
  };
  const lease = await create().catch((error: NodeJS.ErrnoException) => {
    // A simultaneous sweep may have removed the last empty session directory.
    if (error.code !== 'ENOENT') throw error;
    return create();
  });
  const pinned = join(lease, basename(path));
  try {
    try { await link(path, pinned); }
    catch (error) {
      if (!['EXDEV','EPERM','ENOTSUP','EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await copyFile(path, pinned, fsConstants.COPYFILE_EXCL);
    }
    return {lease, pinned};
  } catch (error) {
    await rm(lease, {recursive:true,force:true});
    throw error;
  }
}

/** A disconnected session may have pending work. Leave it an hour before removing its private
 * selections. Each transfer gets a fresh directory, so a concurrent new selection survives. */
export async function reapInputFiles(root: string, sessionLive: (session: string) => Promise<boolean>, now = Date.now()) {
  const sessions = await readdir(root, {withFileTypes:true}).catch(() => []);
  for (const session of sessions) {
    if (!session.isDirectory() || !/^[0-9a-f]{8}(?:-[a-zA-Z0-9_-]{1,64})?$/.test(session.name)) continue;
    const directory = join(root, session.name);
    const items = await readdir(directory, {withFileTypes:true}).catch(() => []);
    const expired: string[] = [];
    for (const item of items) {
      if (!item.isDirectory() || !/^input-[a-zA-Z0-9]+$/.test(item.name)) continue;
      const path = join(directory, item.name);
      const info = await stat(path).catch(() => undefined);
      if (info && now - info.mtimeMs >= 3600000) expired.push(path);
    }
    if (expired.length && !(await sessionLive(session.name))) {
      for (const path of expired) await rm(path, {recursive:true,force:true});
      // Only an empty session directory can be removed here.
      await rmdir(directory).catch(() => {});
    }
  }
}

type UploadOptions = {
  policy: UploadPolicy | undefined; payload: unknown; args: string[]; stagingKey?: string; inputDirectory?: string;
  run: (args: string[]) => Promise<UploadResult>; audit: (event: UploadAudit) => void;
};
type Stage = { dir: string; descriptor: string; next: number; size: number; timer?: ReturnType<typeof setTimeout> };
const stages = new Map<string, Stage>();
const active = new Set<string>();
const STAGE_TTL_MS = 5 * 60_000;

export async function receiveUpload(options: UploadOptions): Promise<UploadResult> {
  const record: UploadAudit = { name: null, size: null, sha256: null, origin: null, result: 'rejected' };
  const p = options.payload as UploadPayload;
  let inputLease: string | undefined;
  let dir: string | undefined, key: string | undefined, intermediate = false;
  try {
    if (!options.policy) throw new Error('Uploads are disabled on this listener');
    validateUploadPolicy(options.policy);
    if (options.args.length !== 1 || options.args[0] !== 'upload') throw new Error('Upload takes file bytes, not host paths or CLI options');
    const fromHost = p?.hostPath !== undefined;
    if (!p || !validName(p.name) || typeof p.contentType !== 'string' || (fromHost ? p.data !== undefined || p.part !== undefined || typeof p.hostPath !== 'string' : typeof p.data !== 'string')
      || Object.keys(p).some(k => !['name', 'contentType', 'data', 'hostPath', 'mode', 'target', 'part'].includes(k))
      || (p.mode !== undefined && !UPLOAD_MODES.includes(p.mode)) || (p.target !== undefined && !validTarget(p.target))
      || ((p.mode === 'into' || p.mode === 'drop') && p.target === undefined) || ((p.mode === 'auto' || p.mode === 'chooser') && p.target !== undefined))
      throw new Error('Invalid upload payload');
    record.name = p.name;
    if (p.mode) record.mode = p.mode;
    if (!(options.policy.contentTypes ?? UPLOAD_TYPES).includes(p.contentType)) throw new Error('Upload content type is not allowed or does not match the bytes');
    const limit = options.policy.maxBytes ?? Infinity;
    const part = p.part;
    let stage: Stage | undefined;
    if (part !== undefined) {
      if (!options.stagingKey || !part || !/^[0-9a-f]{32}$/.test(part.id) || !Number.isSafeInteger(part.index) || part.index < 0 || typeof part.last !== 'boolean' || p.data!.length > 4 * Math.ceil(PART_BYTES / 3))
        throw new Error('Invalid upload part');
      const slot = JSON.stringify([options.stagingKey, part.id]);
      if (active.has(slot)) throw new Error('Upload part is already in progress');
      stage = stages.get(slot);
      if (part.index !== (stage?.next ?? 0)) throw new Error('Upload part is missing or out of order');
      if (!stage && stages.size + active.size >= 32) throw new Error('Too many concurrent uploads; retry shortly');
      active.add(slot); key = slot;
      if (stage?.timer) clearTimeout(stage.timer);
    }
    const descriptor = JSON.stringify([p.name, p.contentType, p.mode, p.target]);
    dir = stage?.dir ?? await mkdtemp(join(tmpdir(), 'rech-upload-'));
    const path = join(dir, p.name);
    if (stage && stage.descriptor !== descriptor) throw new Error('Upload metadata changed');
    let bytes: Buffer | undefined;
    if (fromHost) {
      record.hostPath = p.hostPath!.slice(0,512);
      if (basename(p.hostPath!) !== p.name) throw new Error("Host upload name must be the file's own name");
      await writeFile(path, hostFileBytes(p.hostPath!, options.policy.hostDirs, limit), { mode:0o600, flag:'wx' });
    } else {
      if (p.data!.length > 4 * Math.ceil(limit / 3) || /[^A-Za-z0-9+/=]/.test(p.data!)) throw new Error('Upload exceeds maxBytes or has invalid base64');
      bytes = Buffer.from(p.data!, 'base64');
      if (bytes.toString('base64') !== p.data) throw new Error('Upload is not canonical base64');
      const size = (stage?.size ?? 0) + bytes.length;
      if (!bytes.length || size > limit) throw new Error('Upload is empty or exceeds maxBytes');
      await writeFile(path, bytes, { mode:0o600, flag:stage ? 'a' : 'wx' });
      if (part && !part.last) {
        const saved: Stage = {dir,descriptor,next:part.index+1,size};
        const slot = key!;
        saved.timer = setTimeout(() => { stages.delete(slot); void rm(saved.dir,{recursive:true,force:true}).catch(() => {}); },STAGE_TTL_MS);
        saved.timer.unref();
        stages.set(slot,saved); intermediate = true; dir = undefined;
        return {status:0,stdout:'',stderr:''};
      }
    }
    const checked = await checkStagedFile(path, p.contentType);
    record.size = checked.size; record.sha256 = checked.sha256;
    if (!checked.valid || !record.size) throw new Error('Upload content type is not allowed or does not match the bytes');
    const tabs = await options.run(['tab-list']);
    if (tabs.status !== 0) throw new Error('Could not inspect the upload page');
    record.origin = currentPageOrigin(tabs.stdout);
    record.result = 'failed';
    const failed = (r: UploadResult) => r.status !== 0 || /^### Error\b/m.test(r.stdout);
    const mode = p.mode ?? 'auto';
    let browserPath = path;
    if (options.inputDirectory && mode !== 'paste' && mode !== 'drop') {
      const selection = await pinInputFile(options.inputDirectory, path);
      browserPath = selection.pinned;
      inputLease = selection.lease;
    }
    const script = async (mode: Exclude<UploadMode, 'chooser'>) => {
      const file = join(dir!, randomBytes(8).toString('hex') + '.js');
      await writeFile(file, uploadScript(mode, p.target, browserPath, p), { mode: 0o600, flag: 'wx' });
      return options.run(['run-code', '--filename', file]);
    };
    let result = mode === 'auto' || mode === 'chooser' ? await options.run(['upload', browserPath]) : await script(mode);
    // No chooser open: the page's only file input, the common case that needs no click at all.
    // The CLI's wording for "no file chooser is open" (older builds: "No file chooser visible").
    const noChooser = (r: UploadResult) => /No file chooser visible|only be used when there is related modal state/.test(r.stdout + r.stderr);
    if (mode === 'auto' && failed(result) && noChooser(result)) result = await script('auto');
    // Playwright may report a chooser modal before the click script's result gets printed.
    // Inspect its result and modal sections only; the echoed script also contains CLICKED.
    const clicked = result.stdout.match(/^### Result\r?\n(.*)$/m)?.[1]?.includes(CLICKED);
    const openChooser = /^### Modal state\r?\n- \[File chooser\]: can be handled by upload\s*$/m.test(result.stdout);
    if (mode === 'into' && !failed(result) && (clicked || openChooser)) {
      const filled = await options.run(['upload', browserPath]);
      result = noChooser(filled)
        ? { status: 1, stdout: '', stderr: `Clicking ${p.target} opened no file chooser. Point --into at the file input or the button that opens it (see rech snapshot).\n` }
        : filled;
    }
    record.result = failed(result) ? 'failed' : 'completed';
    if (record.result === 'completed') inputLease = undefined;
    return { ...result, status: record.result === 'completed' ? 0 : 1,
      stdout: cleanOutput(result.stdout, browserPath, dir, p.name), stderr: cleanOutput(result.stderr, browserPath, dir, p.name) };
  } catch (error) {
    return { status: 1, stdout: '', stderr: (error instanceof Error ? error.message : 'Upload failed') + '\n' };
  } finally {
    try {
      if (inputLease) await rm(inputLease, {recursive:true, force:true});
      if (dir) await rm(dir, {recursive:true, force:true});
    }
    finally { if (key) { active.delete(key); if (!intermediate) stages.delete(key); } if (!intermediate) options.audit(record); }
  }
}

export async function readRequestJson(req: Request): Promise<any> {
  const reader = req.body?.getReader();
  if (!reader) throw new Error('Empty request');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REQUEST_BYTES) throw new Error(`Request exceeds ${MAX_REQUEST_BYTES / 1024 / 1024} MiB`);
      chunks.push(value);
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
