import { expect, test } from 'bun:test';
import { mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { dropParts, reapInputFiles, receiveUpload, type UploadAudit, type UploadPayload, type UploadResult } from './scoped-upload.ts';
import { pasteIntoPage } from "./editor-input.ts";
import { playwrightCliEnv } from './serve.ts';

// Opt-in real browser test. Use a built Playwright core CLI, not a rech listener.
// RECH_UPLOAD_TEST_CLI=/path/to/playwright-core/lib/tools/cli-client/cli.js bun test ./scoped-upload.browser.test.ts
// (the vendored vendor/playwright-cli/playwright-cli.js works too; PLAYWRIGHT_MCP_EXECUTABLE_PATH picks a browser binary).
// Creates its own headless Chromium profile; never attaches to the user's Chrome.
const report = (how: string) => `document.querySelector('output').textContent='${how} '+f.name+' '+f.size+' bytes '+(f.type||'untyped')`;
const PAGES: Record<string, string> = {
  // A button that opens a hidden input's file chooser (the common "pick an image" UI).
  '/chooser': `<button onclick="document.querySelector('input').click()">Choose icon</button><input type="file" hidden onchange="const f=this.files[0];${report('Uploaded')}">`,
  // A hidden file input nothing on the page opens.
  '/input': `<input id="avatar" type="file" style="display:none" onchange="const f=this.files[0];${report('Uploaded')}">`,
  '/drop': `<div id="zone" style="width:200px;height:100px" ondragover="event.preventDefault()" ondrop="event.preventDefault();const f=event.dataTransfer.files[0];${report('Dropped')}">Drop here</div>`,
  '/paste': `<div id="editor" contenteditable="true" onpaste="event.preventDefault();const f=event.clipboardData.files[0];${report('Pasted')}">Write here</div>`,
  // The common dropzone: dragenter shows a full-page overlay, which takes dragover and the drop.
  '/overlay': `<div id="zone" style="width:300px;height:150px">Drop files here</div><script>
    document.getElementById('zone').addEventListener('dragenter', () => {
      if (document.getElementById('overlay')) return;
      const o = Object.assign(document.createElement('div'), { id: 'overlay', textContent: 'Release to upload' });
      o.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.3)';
      o.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
      o.addEventListener('dragleave', () => o.remove());
      o.addEventListener('drop', e => { e.preventDefault(); o.remove();
        document.querySelector('output').textContent = 'Dropped ' + [...e.dataTransfer.files].map(f => f.name + ':' + f.size + ':' + f.type).join(','); });
      document.body.append(o);
    });</script>`,
  // Handles drop but never cancels dragover: a browser would not drop here.
  '/plain': `<div id="plain" style="width:200px;height:100px" ondrop="const f=event.dataTransfer.files[0];${report('Got drop')}">No drop here</div>`,
  // Cancels dragover but refuses this file type the way dropzone libraries do: dropEffect none.
  '/refuse': `<div id="pdfs" style="width:200px;height:100px" ondragover="event.preventDefault();event.dataTransfer.dropEffect=[...event.dataTransfer.items].every(i=>i.type==='application/pdf')?'copy':'none'">PDFs only</div>`,
};

test.skipIf(!process.env.RECH_UPLOAD_TEST_CLI)('file bytes reach a real isolated page: chooser, input, button, drop, paste', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rech-upload-browser-'));
  const session = 'up-' + randomBytes(4).toString('hex');
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req => new Response(`<title>Upload fixture</title>${PAGES[new URL(req.url).pathname] ?? ''}<output></output>`, { headers: { 'Content-Type': 'text/html' } }) });
  const origin = `http://127.0.0.1:${server.port}`;
  const run = async (args: string[]) => {
    const child = Bun.spawn(['node', process.env.RECH_UPLOAD_TEST_CLI!, `-s=${session}`, ...args], {
      cwd: root, env: playwrightCliEnv({ PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH, ...(process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH ? { PLAYWRIGHT_MCP_EXECUTABLE_PATH: process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH } : {}) }), stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
    });
    const timer = setTimeout(() => child.kill(), 30000);
    try {
      const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { status, stdout, stderr };
    } finally { clearTimeout(timer); }
  };
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
  const icon = { name: 'icon.svg', contentType: 'image/svg+xml', data: Buffer.from(svg).toString('base64') };
  const upload = async (extra: Partial<UploadPayload> = {}) => {
    const audits: UploadAudit[] = [];
    const result = await receiveUpload({ policy: {}, payload: { ...icon, ...extra }, args: ['upload'], run, audit: a => audits.push(a) });
    if (result.status !== 0) throw Error(result.stderr + result.stdout);
    expect(audits[0].origin).toBe(origin);
    expect(audits[0].result).toBe('completed');
    expect(result.stdout).not.toContain(icon.data);       // the echoed script never comes back
    return result;
  };
  const shows = async (text: string) => expect((await run(['snapshot'])).stdout).toContain(text);
  const ref = async (pattern: RegExp) => (await run(['snapshot'])).stdout.match(pattern)?.[1];
  try {
    const opened = await run(['open', `${origin}/chooser`, '--browser=chromium', `--profile=${join(root, 'browser')}`]);
    if (opened.status !== 0) throw Error(opened.stderr + opened.stdout);
    const button = await ref(/button "Choose icon" \[ref=((?:f\d+)?e\d+)\]/);
    expect(button).toBeDefined();

    // 1. The chooser a previous click opened (the original flow), under the file's own name.
    expect((await run(['click', button!])).status).toBe(0);
    await upload();
    await shows(`Uploaded icon.svg ${Buffer.byteLength(svg)} bytes`);

    // 2. --into the button: one command clicks it and fills the chooser it opens.
    await run(['goto', `${origin}/chooser`]);
    await upload({ mode: 'into', target: (await ref(/button "Choose icon" \[ref=((?:f\d+)?e\d+)\]/))! });
    await shows('Uploaded icon.svg');

    // 3. --into a hidden input by selector, and auto mode finding the page's only input.
    await run(['goto', `${origin}/input`]);
    await upload({ mode: 'into', target: '#avatar' });
    await shows('Uploaded icon.svg');
    await run(['goto', `${origin}/input`]);
    await upload();
    await shows('Uploaded icon.svg');

    // 4. Drag-and-drop and paste deliver a real File.
    await run(['goto', `${origin}/drop`]);
    await upload({ mode: 'drop', target: '#zone' });
    await shows('Dropped icon.svg');
    await run(['goto', `${origin}/paste`]);
    const pasted = await upload({ mode: 'paste', target: '#editor' });
    expect(pasted.stdout).toContain('the page handled it');
    await shows('Pasted icon.svg');

    // 5. Any file type: the page gets a File with the right name, size and type.
    const csvText = 'id,name\n1,alpha\n';
    const pdf = Buffer.from('%PDF-1.7\n%%EOF\n');
    await run(['goto', `${origin}/input`]);
    await upload({ name: 'report.csv', contentType: 'text/csv', data: Buffer.from(csvText).toString('base64'), mode: 'into', target: '#avatar' });
    await shows(`Uploaded report.csv ${csvText.length} bytes text/csv`);
    await run(['goto', `${origin}/drop`]);
    await upload({ name: 'doc.pdf', contentType: 'application/pdf', data: pdf.toString('base64'), mode: 'drop', target: '#zone' });
    await shows(`Dropped doc.pdf ${pdf.length} bytes application/pdf`);
    await run(['goto', `${origin}/paste`]);
    await upload({ name: 'db.dump', contentType: 'application/octet-stream', data: Buffer.from([0, 1, 2]).toString('base64'), mode: 'paste', target: '#editor' });
    await shows('Pasted db.dump 3 bytes application/octet-stream');

    // 6. rech drop: hover first and read the page's feedback; drop only where the hover is accepted.
    const drop = async (args: string[]) => {
      const audits: UploadAudit[] = [];
      let last: UploadResult | undefined;
      for await (const packet of dropParts(['drop', ...args])) {
        last = await receiveUpload({ policy: {}, stagingKey: session, payload: packet.upload, args: ['upload'], run, audit: a => audits.push(a) });
        if (last.status !== 0) break;
      }
      return { ...last!, audits };
    };
    const gif = Buffer.from('GIF89a' + 'x'.repeat(20));
    await writeFile(join(root, 'one.svg'), svg);
    await writeFile(join(root, 'two.gif'), gif);
    const both = [join(root, 'one.svg'), join(root, 'two.gif')];
    const page = async () => (await run(['eval', `() => document.querySelector('output').textContent + '|' + !!document.getElementById('overlay')`])).stdout;
    await run(['goto', `${origin}/overlay`]);
    const probe = await drop(['#zone', ...both, '--probe']);
    expect(probe.stderr).toBe('');
    expect(probe.status).toBe(0);
    expect(probe.stdout).toContain('Hover over div#overlay: droppable (dragover canceled, dropEffect copy)');
    expect(probe.stdout).toContain('Overlay: div#overlay appeared under the pointer and took the drag');
    expect(probe.stdout).toContain('added div#overlay "Release to upload"');
    expect(probe.stdout).toContain('Probe: left with dragleave, nothing dropped');
    expect(await page()).toContain('"|false"');                  // the overlay went away; nothing dropped
    expect(probe.audits.map(a => a.result)).toEqual(['probed', 'probed']);
    const dropped = await drop(['#zone', ...both]);
    expect(dropped.status).toBe(0);
    expect(dropped.stdout).toContain('Dropped 2 files onto div#overlay; the page handled it');
    await shows(`Dropped one.svg:${svg.length}:image/svg+xml,two.gif:${gif.length}:image/gif`);
    expect(dropped.audits.map(a => [a.name, a.result])).toEqual([['two.gif', 'completed'], ['one.svg', 'completed']]);
    await run(['goto', `${origin}/plain`]);
    const refused = await drop(['#plain', both[0]!]);
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain('Hover over div#plain: not droppable (dragover not canceled)');
    expect(refused.stdout).toContain('Feedback: nothing on the page changed while hovering');
    expect(refused.stdout).toContain('Not dropped');
    expect(await page()).toContain('"|false"');
    expect((await drop(['#plain', both[0]!, '--probe'])).status).toBe(1);
    const forced = await drop(['#plain', both[0]!, '--force']);
    expect(forced.status).toBe(0);
    expect(forced.stdout).toContain('Forced: dropping although the hover was not accepted');
    await shows(`Got drop one.svg ${svg.length} bytes`);
    await run(['goto', `${origin}/refuse`]);
    const wrongType = await drop(['#pdfs', both[0]!, '--probe']);
    expect(wrongType.status).toBe(1);
    expect(wrongType.stdout).toContain('Hover over div#pdfs: not droppable (dragover canceled, but dropEffect none)');
    await run(['goto', `${origin}/paste`]);   // the steps below use the paste editor
    // Editors can read a File after the command returns and the host removes its staged copy.
    // Cross Playwright's 50 MiB buffer threshold so this exercises its actual disk-file path.
    const largeSize = 52 * 1024 * 1024;
    const largePath = join(root, 'large.gif');
    const large = await open(largePath, 'wx');
    try {
      await large.write(Buffer.from('GIF89a'), 0, 6, 0);
      await large.write(Buffer.from('end'), 0, 3, largeSize - 3);
    } finally { await large.close(); }
    await run(['eval', `() => { document.querySelector('#editor').onpaste = e => {
      e.preventDefault(); window.received = e.clipboardData.files[0];
    }; }`]);
    const largePaste = await receiveUpload({
      policy: { hostDirs: [root] }, args: ['upload'], audit: () => {}, run,
      payload: {name:'large.gif',contentType:'image/gif',hostPath:largePath,mode:'paste',target:'#editor'},
    });
    expect(largePaste.status).toBe(0);
    const contents = await run(['eval', `async () => [window.received.size,
      await window.received.slice(0,6).text(), await window.received.slice(-3).text()].join('/')`]);
    expect(contents.stdout).toContain(largeSize + '/GIF89a/end');
    await run(['goto', origin + '/chooser']);
    const chooseLarge = await ref(/button "Choose icon" \[ref=((?:f\d+)?e\d+)\]/);
    await run(['click', chooseLarge!]);
    const chosen = await receiveUpload({
      policy: { hostDirs: [root] }, args: ['upload'], audit: () => {}, run,
      inputDirectory: join(root, 'browser-inputs', 'abcdef12'),
      payload: {name:'large.gif',contentType:'image/gif',hostPath:largePath,mode:'chooser'},
    });
    expect(chosen.status).toBe(0);
    const afterGrace = Date.now() + 2 * 3600000;
    await reapInputFiles(join(root,'browser-inputs'), async () => true, afterGrace);
    const chosenContents = await run(['eval', `async () => {
      const file = document.querySelector('input').files[0];
      return [file.size, await file.slice(0,6).text(), await file.slice(-3).text()].join('/');
    }`]);
    expect(chosenContents.stdout).toContain(largeSize + '/GIF89a/end');
    await reapInputFiles(join(root,'browser-inputs'), async () => false, afterGrace);
    expect(await readdir(join(root, 'browser-inputs'))).toEqual([]);
    await run(['goto', origin + '/paste']);
    // A Markdown-aware editor handles the page event; a plain textarea exercises Chrome's
    // insertion fallback. Neither path needs permission to read or write the system clipboard.
    await run(['eval', `() => { const el=document.querySelector('#editor'); el.focus(); el.onpaste=e=>{e.preventDefault();el.textContent=e.clipboardData.getData('text/markdown');}; }`]);
    const rich = await pasteIntoPage({command:'paste',values:['- editor fixture'],markdown:true,submit:false},run);
    expect(rich.status).toBe(0);
    await shows('editor fixture');
    await run(['eval', `() => { const el=document.createElement('textarea');document.body.append(el);el.focus(); }`]);
    expect((await pasteIntoPage({command:'paste',values:['- plain fixture'],markdown:false,submit:false},run)).status).toBe(0);
    await shows('plain fixture');
    expect((await run(['type','--','- Markdown bullet'])).status).toBe(0);
    await shows('Markdown bullet');

  } finally {
    await run(['close']);
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 180000);
