import { expect, test } from 'bun:test';
import { stat, readFile } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { prepareUpload, prepareStdinUpload, uploadScript, dropScript, dropParts, receiveUpload, readHostFile, validateUploadPolicy, currentPageOrigin, readRequestJson, MAX_REQUEST_BYTES, MAX_DROP_FILES, type UploadAudit, type UploadPayload } from './scoped-upload.ts';
import { authorizeProfileRequest, type Listener } from './listeners.ts';
const tenMiB = 10 * 1024 * 1024;
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>');
const payload = { name: 'app.svg', contentType: 'image/svg+xml', data: svg.toString('base64') };
const tabs = { status: 0, stdout: '- 0: (current) [Slack](https://api.slack.com/apps/ABC?secret=x#icon)', stderr: '' };
const listener: Listener = { name: 'qa', host: '127.0.0.1', port: 13779, profiles: ['qa'], key: 'x'.repeat(24) };
const body = (args: string[], upload: any = payload) => ({ args, upload, identity: { key: 'test', profile: 'qa' } });
async function* input(bytes = svg) { yield bytes; }

test('stdin client accepts metadata, never a caller path', async () => {
  expect(await prepareStdinUpload(['upload', '--name', 'app.svg', '-s=qa'], input())).toEqual({ args: ['upload', '-s=qa'], upload: payload });
  for (const args of [['upload', '/etc/passwd'], ['upload', '--name', '../app.svg'], ['upload', '--name', 'app.svg', '--name', 'again.svg'], ['upload', '--name', 'app.svg', '--filename=/etc/passwd']])
    await expect(prepareStdinUpload(args, input())).rejects.toThrow();
  await expect(prepareStdinUpload(['upload', '--name', 'app.png'], input())).rejects.toThrow('are not image/png');
  await expect(prepareStdinUpload(['upload', '--name', 'app.svg'], input(Buffer.alloc(tenMiB + 1)))).rejects.toThrow('not image/svg+xml');
});

test('a file path is read on the client: only its bytes, name and delivery mode are sent', async () => {
  const read = async (path: string) => { expect(path).toBe('./shots/app.svg'); return svg; };
  expect(await prepareUpload(['upload', './shots/app.svg', '-s=qa'], null, read)).toEqual({ args: ['upload', '-s=qa'], upload: payload });
  expect((await prepareUpload(['upload', './shots/app.svg', '--into', 'e12'], null, read)).upload).toEqual({ ...payload, mode: 'into', target: 'e12' });
  expect((await prepareUpload(['upload', './shots/app.svg', '--drop=.zone'], null, read)).upload).toEqual({ ...payload, mode: 'drop', target: '.zone' });
  expect((await prepareUpload(['upload', './shots/app.svg', '--paste'], null, read)).upload).toEqual({ ...payload, mode: 'paste' });
  expect((await prepareUpload(['upload', '--paste', 'e3', './shots/app.svg'], null, read)).upload).toEqual({ ...payload, mode: 'paste', target: 'e3' });
  for (const args of [['upload'], ['upload', './a.svg', './b.svg'], ['upload', './shots/app.svg', '--into'], ['upload', './shots/app.svg', '--into', 'e1', '--drop', 'e2'], ['upload', './shots/app.svg', '--config=x']])
    await expect(prepareUpload(args, null, read)).rejects.toThrow();
  await expect(prepareUpload(['upload', './missing.png'], null, () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOENT' })))).rejects.toThrow('no such file');
  // Formats by magic bytes, not by name alone.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), webp = Buffer.from('RIFF\0\0\0\0WEBPVP8 ');
  expect((await prepareUpload(['upload', 'x.jpg'], null, async () => jpeg)).upload.contentType).toBe('image/jpeg');
  expect((await prepareUpload(['upload', 'x.webp'], null, async () => webp)).upload.contentType).toBe('image/webp');
  await expect(prepareUpload(['upload', 'x.jpg'], null, async () => webp)).rejects.toThrow('are not image/jpeg');
});

test('delivery scripts embed the target and file as data, never as code', () => {
  const evil = `'); require('child_process').exec('x'); ('`;
  for (const mode of ['auto', 'into', 'drop', 'paste'] as const) {
    const code = uploadScript(mode, evil, '/tmp/rech-upload-x/app.svg', payload);
    if (mode !== 'auto') expect(code).toContain(JSON.stringify(evil));
    expect(new Function('return ' + code)).not.toThrow();   // still one well-formed function
  }
  expect(uploadScript('into', 'e12', '/f', payload)).toContain('page.locator("aria-ref=e12")');
  expect(uploadScript('into', 'input#avatar', '/f', payload)).toContain('page.locator("input#avatar")');
});

test('uploads default on, false turns them off; uploads never enable eval or host paths', () => {
  expect(authorizeProfileRequest(listener, body(['upload', '-s=qa']))).toBe('qa');
  expect(() => authorizeProfileRequest({ ...listener, uploads: false }, body(['upload']))).toThrow(/Uploads are off/);
  const enabled = { ...listener, uploads: {} };
  expect(authorizeProfileRequest(enabled, body(['upload', '-s=qa']))).toBe('qa');
  for (const l of [listener, enabled]) for (const args of [['eval', '() => 1'], ['upload', '/etc/passwd'], ['upload', '../secret'], ['upload', '--filename=/etc/passwd'], ['upload', '--config=evil']])
    expect(() => authorizeProfileRequest(l, body(args))).toThrow();
  expect(() => authorizeProfileRequest(enabled, body(['upload'], null))).toThrow();
  for (const p of [true, null, { directory: '/tmp' }, { maxBytes: 0 }, { maxBytes: Number.MAX_SAFE_INTEGER + 1 }, { contentTypes: ['text/html'] }])
    expect(() => validateUploadPolicy(p)).toThrow();
});

for (const failure of [false, true]) test(`private byte staging, origin audit and cleanup (${failure ? 'timeout/error' : 'success'})`, async () => {
  const audit: UploadAudit[] = [];
  let staged = '';
  const result = await receiveUpload({ policy: {}, payload, args: ['upload'], audit: r => audit.push(r), run: async args => {
    if (args[0] === 'tab-list') return tabs;
    staged = args[1];
    // The page sees the original name; the private random dir keeps it from naming any host file.
    expect(basename(staged)).toBe('app.svg');
    expect(basename(dirname(staged))).toMatch(/^rech-upload-/);
    expect(await readFile(staged)).toEqual(svg);
    if (process.platform !== 'win32') {
      expect((await stat(staged)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(staged))).mode & 0o777).toBe(0o700);
    }
    if (failure) throw new Error('Upload command timed out');
    return { status: 0, stdout: `uploaded ${staged}`, stderr: '' };
  } });
  expect(result.status).toBe(failure ? 1 : 0);
  expect(result.stdout).not.toContain('rech-upload-');
  expect(await Bun.file(staged).exists()).toBe(false);
  await expect(stat(dirname(staged))).rejects.toThrow();
  expect(audit).toHaveLength(1);
  expect(audit[0]).toEqual({ name: 'app.svg', size: svg.length, sha256: createHash('sha256').update(svg).digest('hex'), origin: 'https://api.slack.com', result: failure ? 'failed' : 'completed' });
});

test('auto mode falls back to the page\'s file input when no chooser is open; modes run their script', async () => {
  const calls: string[][] = [];
  const scripts: string[] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'tab-list') return tabs;
    if (args[0] === 'upload') return { status: 0, stdout: '### Error\nError: No file chooser visible', stderr: '' };
    scripts.push(await readFile(args[2], 'utf8'));
    return { status: 0, stdout: `### Ran Playwright code\n\`\`\`js\nawait (${scripts.at(-1)})(page);\n\`\`\`\n### Result\n"done"`, stderr: '' };
  };
  const auto = await receiveUpload({ policy: {}, payload, args: ['upload'], audit: () => {}, run });
  expect(auto.status).toBe(0);
  expect(calls.map(c => c[0])).toEqual(['tab-list', 'upload', 'run-code']);
  expect(scripts[0]).toContain("input[type=file]");
  // The echoed script (it can embed the file as base64) and the private dir never reach the client.
  expect(auto.stdout).not.toContain('Ran Playwright code');
  expect(auto.stdout).not.toContain('rech-upload-');
  const dropped = await receiveUpload({ policy: {}, payload: { ...payload, mode: 'drop', target: 'e7' }, args: ['upload'], audit: () => {}, run });
  expect(dropped.status).toBe(0);
  expect(scripts[1]).toContain('aria-ref=e7');
  expect(dropped.stdout).not.toContain(payload.data);
  // into/drop need a target; chooser/auto take none.
  for (const bad of [{ ...payload, mode: 'into' }, { ...payload, mode: 'drop' }, { ...payload, mode: 'chooser', target: 'e1' }, { ...payload, mode: 'eval' }])
    expect((await receiveUpload({ policy: {}, payload: bad, args: ['upload'], audit: () => {}, run: async () => { throw Error('must not run'); } })).status).toBe(1);
});

test('a native chooser can interrupt the click before Playwright returns its result', async () => {
  const calls: string[] = [];
  const result = await receiveUpload({
    policy: {}, args: ['upload'], payload: {...payload, mode:'into', target:'e7'}, audit: () => {},
    run: async args => {
      calls.push(args[0]!);
      if (args[0] === 'tab-list') return tabs;
      if (args[0] === 'run-code') return {status:0,stdout:'### Modal state\r\n- [File chooser]: can be handled by upload\r\n',stderr:''};
      return {status:0,stdout:'uploaded',stderr:''};
    },
  });
  expect(result.status).toBe(0);
  expect(calls).toEqual(['tab-list','run-code','upload']);
});

test('untrusted payloads cannot become host paths, types, or unbounded allocations', async () => {
  for (const p of [
    { ...payload, name: '../secret.svg' }, { ...payload, name: 'C:\\secret.svg' },
    { ...payload, name: 'x\nforged-log.svg' }, { ...payload, path: '/etc/passwd' },
    { ...payload, data: '@@@' }, { ...payload, data: 'YQ===' }, { ...payload, data: '' },
    { ...payload, contentType: 'image/png' }, { ...payload, contentType: 'text/html' },
    { ...payload, data: Buffer.from('<!DOCTYPE svg SYSTEM "file:///etc/passwd"><svg/>').toString('base64') },
    { ...payload, data: 'a'.repeat(4 * Math.ceil(tenMiB / 3) + 4) },
  ]) {
    let ran = false;
    const audit: UploadAudit[] = [];
    const result = await receiveUpload({ policy: {}, payload: p, args: ['upload'], audit: a => audit.push(a), run: async () => { ran = true; return tabs; } });
    expect(result.status).toBe(1);
    expect(ran).toBe(false);
    expect(audit).toHaveLength(1);
  }
  for (const policy of [undefined, { maxBytes: svg.length - 1 }, { contentTypes: ['image/png'] }]) {
    const result = await receiveUpload({ policy, payload, args: ['upload'], audit: () => {}, run: async () => { throw Error('must not run'); } });
    expect(result.status).toBe(1);
  }
});

test('origin requires exactly one selected HTTP(S) tab; credentials/query never enter audit', () => {
  expect(currentPageOrigin('- 0: (current) [x](https://user:secret@example.com:444/path?q=secret#hash)')).toBe('https://example.com:444');
  for (const text of ['No tabs', '- 0: (current) [x](file:///secret)', tabs.stdout + '\n' + tabs.stdout]) expect(() => currentPageOrigin(text)).toThrow();
});

test('JSON request size is bounded while streaming, even without Content-Length', async () => {
  const req = new Request('http://localhost/run', { method: 'POST', body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(MAX_REQUEST_BYTES + 1)); c.close(); } }), duplex: 'half' } as any);
  await expect(readRequestJson(req)).rejects.toThrow(`${MAX_REQUEST_BYTES / 1024 / 1024} MiB`);
  expect(await readRequestJson(new Request('http://localhost/run', { method: 'POST', body: '{"args":[]}' }))).toEqual({ args: [] });
});

test('PNG signature check and exact listener size boundary', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jI1sAAAAASUVORK5CYII=', 'base64');
  const prepared = await prepareStdinUpload(['upload', '--name=icon.png', '--content-type=image/png'], input(png));
  for (const limit of [png.length, png.length - 1]) {
    const result = await receiveUpload({ policy: { maxBytes: limit }, payload: prepared.upload, args: ['upload'], audit: () => {}, run: async args => args[0] === 'tab-list' ? tabs : { status: 0, stdout: 'uploaded', stderr: '' } });
    expect(result.status).toBe(limit === png.length ? 0 : 1);
  }
});

test('host-path uploads: off unless the listener lists the directory; never outside it', async () => {
  const { mkdtemp, writeFile, symlink, mkdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'rech-host-'));
  const allowed = join(root, 'allowed'); await mkdir(allowed);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jI1sAAAAASUVORK5CYII=', 'base64');
  await writeFile(join(allowed, 'a.png'), png);
  await writeFile(join(root, 'secret.png'), png);
  await symlink(join(root, 'secret.png'), join(allowed, 'link.png'));
  expect(await readHostFile(join(allowed, 'a.png'), [allowed], tenMiB)).toEqual(png);
  await expect(readHostFile(join(allowed, 'a.png'), undefined, tenMiB)).rejects.toThrow(/off on this listener/);
  await expect(readHostFile(join(root, 'secret.png'), [allowed], tenMiB)).rejects.toThrow(/not an existing file in the listener's allowed directories/);
  await expect(readHostFile(join(allowed, '..', 'secret.png'), [allowed], tenMiB)).rejects.toThrow(/not an existing file in the listener's allowed directories/);
  await expect(readHostFile(join(allowed, 'link.png'), [allowed], tenMiB)).rejects.toThrow(/not an existing file in the listener's allowed directories/);
  await expect(readHostFile(join(allowed, 'a.png'), [allowed], 10)).rejects.toThrow(/maxBytes/);
  // A missing path gets the same answer as one outside, so the link can't probe what exists.
  const missing = await readHostFile(join(root, 'nope.png'), [allowed], tenMiB).catch(e => e.message);
  const outside = await readHostFile(join(root, 'secret.png'), [allowed], tenMiB).catch(e => e.message);
  expect(missing).toBe(outside);
  expect(() => validateUploadPolicy({ hostDirs: ['/'] })).toThrow();
  expect(() => validateUploadPolicy({ hostDirs: ['relative'] })).toThrow();
});

test('--host drop and paste pass a disk-backed file to the browser', async () => {
  const { mkdtemp, writeFile, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const allowed = await mkdtemp(join(tmpdir(), 'rech-host-drop-'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jI1sAAAAASUVORK5CYII=', 'base64');
  await writeFile(join(allowed, 'a.png'), png);
  const tabs = { status: 0, stdout: '- 0: (current) [Page](https://example.com/)', stderr: '' };
  for (const mode of ['drop', 'paste'] as const) {
    let script = '';
    const result = await receiveUpload({
      policy: { hostDirs: [allowed] }, payload: { name: 'a.png', contentType: 'image/png', hostPath: join(allowed, 'a.png'), mode, target: '#zone' }, args: ['upload'], audit: () => {},
      run: async args => { if (args[0] === 'tab-list') return tabs; script = await readFile(args[2], 'utf8'); return { status: 0, stdout: 'ok', stderr: '' }; },
    });
    expect(result.status).toBe(0);
    expect(script).toContain('input.setInputFiles(');
    expect(script).not.toContain(png.toString('base64'));
    expect(script).not.toContain('data: undefined');
  }
});

test('the client sends only the host path for --host, never bytes', async () => {
  const { upload } = await prepareUpload(['upload', '--host', '/srv/shots/a.png'], null, () => Promise.reject(new Error('must not read locally')));
  expect(upload).toEqual({ name: 'a.png', contentType: 'image/png', hostPath: '/srv/shots/a.png' });
  await expect(prepareUpload(['upload', 'local.png', '--host', '/srv/a.png'], null)).rejects.toThrow();
});

test('streamed file parts stay ordered, scoped to the sender, and subject to the current policy', async () => {
  const id = 'f'.repeat(32);
  const first = svg.subarray(0, 5);
  const rest = svg.subarray(5);
  const delivered: Buffer[] = [];
  const send = (stagingKey: string, index: number, bytes: Buffer, last: boolean, maxBytes = svg.length) => receiveUpload({
    policy: { maxBytes }, stagingKey, args: ['upload'],
    payload: { ...payload, data: bytes.toString('base64'), part: { id, index, last } },
    audit: () => {}, run: async args => {
      if (args[0] === 'tab-list') return tabs;
      delivered.push(await readFile(args[1]!));
      return { status: 0, stdout: 'uploaded', stderr: '' };
    },
  });
  expect((await send('first device', 0, first, false)).status).toBe(0);
  expect((await send('other device', 1, rest, true)).status).toBe(1);
  expect((await send('first device', 2, rest, true)).status).toBe(1);
  expect((await send('first device', 1, rest, true, svg.length - 1)).stderr).toContain('maxBytes');
  expect(delivered).toHaveLength(0);
  expect((await send('first device', 0, first, false)).status).toBe(0);
  expect((await send('first device', 1, rest, true)).status).toBe(0);
  expect(delivered).toEqual([svg]);
});

// ---- rech drop ----------------------------------------------------------------------------------

const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
const files: Record<string, Buffer> = { './a.svg': svg, './b.gif': gif };
const openLocal = (path: string) => (async function* () { yield files[path]!; })();
const sizeOf = async (path: string) => { if (!files[path]) throw Object.assign(new Error('x'), { code: 'ENOENT' }); return files[path]!.length; };
const packets = async (args: string[]) => { const out = []; for await (const p of dropParts(args, openLocal, sizeOf)) out.push(p); return out; };

test('rech drop: each file goes over the upload path; several share one batch', async () => {
  const one = await packets(['drop', 'e5', './a.svg', '-s=qa']);
  expect(one).toEqual([{ args: ['upload', '-s=qa'], upload: { ...payload, name: 'a.svg', mode: 'drop', target: 'e5' } }]);
  const two = await packets(['drop', '#zone', './a.svg', '--path', './b.gif']);
  expect(two).toHaveLength(2);
  const id = two[0]!.upload.batch!.id;
  expect(id).toMatch(/^[0-9a-f]{32}$/);
  expect(two.map(p => p.upload.batch)).toEqual([{ id, file: 0, files: 2 }, { id, file: 1, files: 2 }]);
  expect(two.map(p => [p.upload.name, p.upload.contentType, p.upload.mode, p.upload.target])).toEqual([['a.svg', 'image/svg+xml', 'drop', '#zone'], ['b.gif', 'image/gif', 'drop', '#zone']]);
  expect(Buffer.from(two[1]!.upload.data!, 'base64')).toEqual(gif);
  expect((await packets(['drop', 'e5', './a.svg', '--force']))[0]!.upload.force).toBe(true);
  // A probe sends what the page would see while hovering: names, types, sizes, never bytes.
  const probe = await packets(['drop', 'e5', './a.svg', './b.gif', '--probe']);
  expect(probe.map(p => p.upload.data)).toEqual([undefined, undefined]);
  expect(probe.map(p => [p.upload.probe, p.upload.size])).toEqual([[true, svg.length], [true, gif.length]]);
  expect((await packets(['drop', 'e5', './a.svg', '--dry-run']))[0]!.upload.probe).toBe(true);
});

test('rech drop: arguments are checked before anything is sent', async () => {
  for (const [args, message] of [
    [['drop'], 'needs a target'], [['drop', 'e5'], 'at least one file'], [['drop', 'e5', './a.svg', '--probe', '--force'], 'Pick one'],
    [['drop', 'e5', './a.svg', '--into', 'e6'], 'Unknown option'], [['drop', 'e5', '--path'], 'Missing value'],
    [['drop', 'e5', ...Array(MAX_DROP_FILES + 1).fill('./a.svg')], `at most ${MAX_DROP_FILES}`],
    // Each file passes upload's own checks; a missing one stops the drop before the first is sent.
    [['drop', 'e5', './a.svg', './missing.png'], 'Cannot read ./missing.png: no such file'],
    [['drop', 'e5', './a.svg', './notes.exe'], 'content type'],
  ] as const) await expect(packets([...args])).rejects.toThrow(message);
});

test('drop scripts embed the target and files as data, hover before dropping, and can probe', () => {
  const evil = `'); require('child_process').exec('x'); ('`;
  const files = [{ path: '/tmp/rech-upload-x/a.svg', name: 'a.svg', contentType: 'image/svg+xml' }, { path: '/tmp/rech-upload-y/b.gif', name: evil, contentType: 'image/gif' }];
  for (const opts of [{}, { force: true }, { probe: true }]) {
    const code = dropScript(evil, opts.probe ? files.map(({ name, contentType }) => ({ name, contentType })) : files, opts);
    expect(code).toContain(JSON.stringify(evil));
    expect(new Function('return ' + code)).not.toThrow();
    expect(code.indexOf("'dragenter'")).toBeLessThan(code.indexOf("'drop')"));
    expect(code).toContain(JSON.stringify({ probe: !!opts.probe, force: !!(opts as any).force }));
    expect(code).toContain(opts.probe ? 'const paths = [];' : JSON.stringify(files.map(f => f.path)));
  }
  expect(() => dropScript('e1', [files[0]!, { name: 'b.gif', contentType: 'image/gif' }], {})).toThrow();
  // upload --drop is the same hover-first drop of one file.
  expect(uploadScript('drop', 'e7', '/f', payload)).toBe(dropScript('e7', [{ path: '/f', name: payload.name, contentType: payload.contentType }], {}));
});

test('a multi-file drop is held until its last file, then dropped together and audited per file', async () => {
  const calls: string[][] = [];
  let script = '';
  const audit: UploadAudit[] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'tab-list') return tabs;
    script = await readFile(args[2]!, 'utf8');
    return { status: 0, stdout: '### Ran Playwright code\n```js\nsecret script\n```\n### Result\n"Hover over div#zone: droppable (dragover canceled, dropEffect copy)\\nDropped 2 files onto div#zone; the page handled it"\n', stderr: '' };
  };
  const all = await packets(['drop', '#zone', './a.svg', './b.gif']);
  const send = (upload: UploadPayload, stagingKey = 'device') => receiveUpload({ policy: {}, stagingKey, payload: upload, args: ['upload'], audit: a => audit.push(a), run });
  const first = await send(all[0]!.upload);
  expect(first).toEqual({ status: 0, stdout: '', stderr: '' });
  expect(calls).toEqual([]);                      // nothing reaches the page before the last file
  expect(audit).toEqual([]);
  // Another sender can't add to (or finish) this batch.
  expect((await send(all[1]!.upload, 'other device')).status).toBe(1);
  const last = await send(all[1]!.upload);
  expect(last.status).toBe(0);
  expect(calls.map(c => c[0])).toEqual(['tab-list', 'run-code']);
  // The page gets both staged files in one drop; the client gets readable lines, not the script.
  const paths = JSON.parse(script.match(/const paths = (\[.*\]);/)![1]!) as string[];
  expect(paths.map(p => basename(p))).toEqual(['a.svg', 'b.gif']);
  expect(last.stdout).toContain('### Result\nHover over div#zone: droppable (dragover canceled, dropEffect copy)\nDropped 2 files onto div#zone; the page handled it');
  expect(last.stdout).not.toContain('secret script');
  for (const path of paths) await expect(stat(dirname(path))).rejects.toThrow();
  expect(audit.filter(a => a.result === 'completed').map(a => [a.name, a.size, a.mode, a.origin])).toEqual([
    ['b.gif', gif.length, 'drop', 'https://api.slack.com'], ['a.svg', svg.length, 'drop', 'https://api.slack.com']]);
});

test('a drop batch refuses files out of order or changed, and a failure discards what it holds', async () => {
  const run = async (args: string[]) => args[0] === 'tab-list' ? tabs : { status: 0, stdout: 'dropped', stderr: '' };
  const send = (upload: any) => receiveUpload({ policy: {}, stagingKey: 'device', payload: upload, args: ['upload'], audit: () => {}, run });
  const [a, b] = await packets(['drop', '#zone', './a.svg', './b.gif']);
  expect((await send(b!.upload)).stderr).toContain('missing, out of order');
  expect((await send(a!.upload)).status).toBe(0);
  expect((await send({ ...b!.upload, target: '#elsewhere' })).stderr).toContain('missing, out of order, or changed');
  expect((await send(b!.upload)).status).toBe(0);
  // A file that fails its checks ends the batch: the held first file is deleted, not dropped later.
  const [c, d] = await packets(['drop', '#zone', './a.svg', './b.gif']);
  const audit: UploadAudit[] = [];
  let ran = false;
  const strict = (upload: any) => receiveUpload({ policy: {}, stagingKey: 'device', payload: upload, args: ['upload'], audit: e => audit.push(e), run: async () => { ran = true; return tabs; } });
  expect((await strict(c!.upload)).status).toBe(0);
  expect((await strict({ ...d!.upload, data: svg.toString('base64') })).status).toBe(1);   // not a GIF
  expect(ran).toBe(false);
  expect(audit.map(e => [e.name, e.result])).toEqual([['a.svg', 'rejected'], ['b.gif', 'rejected']]);
  expect((await strict(d!.upload)).stderr).toContain('missing, out of order');            // the batch is gone
  // A batch, probe, force or size belongs to a drop.
  for (const bad of [{ ...payload, probe: true, size: 1 }, { ...payload, force: true }, { ...payload, size: 3 }, { ...payload, batch: c!.upload.batch },
    { ...payload, mode: 'drop', target: 'e1', probe: true, size: 1, force: true }, { ...payload, mode: 'drop', target: 'e1', probe: true },
    { ...payload, mode: 'drop', target: 'e1', batch: { ...c!.upload.batch!, files: MAX_DROP_FILES + 1 } }, { ...payload, mode: 'drop', target: 'e1', batch: { ...c!.upload.batch!, file: 2 } }])
    expect((await receiveUpload({ policy: {}, stagingKey: 'device', payload: bad, args: ['upload'], audit: () => {}, run: async () => { throw Error('must not run'); } })).stderr).toBe('Invalid upload payload\n');
});

test('a probe hovers with names, types and sizes only, under the listener\'s limits', async () => {
  const [probe] = await packets(['drop', 'e5', './a.svg', '--probe']);
  let script = '';
  const audit: UploadAudit[] = [];
  const run = (stdout: string) => async (args: string[]) => {
    if (args[0] === 'tab-list') return tabs;
    script = await readFile(args[2]!, 'utf8');
    return { status: 0, stdout, stderr: '' };
  };
  const ok = await receiveUpload({ policy: {}, payload: probe!.upload, args: ['upload'], audit: a => audit.push(a), run: run('### Result\n"Hover over div#zone: droppable\\nProbe: left with dragleave, nothing dropped"') });
  expect(ok.status).toBe(0);
  expect(ok.stdout).toContain('Probe: left with dragleave, nothing dropped');
  expect(script).toContain('const paths = [];');
  expect(script).toContain('"probe":true');
  expect(audit).toEqual([{ name: 'a.svg', size: svg.length, sha256: null, origin: 'https://api.slack.com', result: 'probed', mode: 'drop' }]);
  const no = await receiveUpload({ policy: {}, payload: probe!.upload, args: ['upload'], audit: () => {}, run: run('### Error\nError: Hover over div: not droppable (dragover not canceled)') });
  expect(no.status).toBe(1);
  expect(no.stdout).toContain('not droppable');
  for (const policy of [{ maxBytes: svg.length - 1 }, { contentTypes: ['image/png'] }])
    expect((await receiveUpload({ policy, payload: probe!.upload, args: ['upload'], audit: () => {}, run: async () => { throw Error('must not run'); } })).status).toBe(1);
  expect((await receiveUpload({ policy: {}, payload: { ...probe!.upload, size: 0 }, args: ['upload'], audit: () => {}, run: async () => { throw Error('must not run'); } })).stderr).toContain('empty');
});
