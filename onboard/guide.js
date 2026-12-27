// The window in which `rech setup` shows on a Mac how to load the extension. Setup starts it (onboard.ts) and decides
// everything: this only draws state.json, opens the Extensions page, holds the folder to drag, and writes what has happened
// to events.jsonl. It has no text of its own. It is a script for Apple's osascript (JXA), so there is nothing to build or sign:
//
//   osascript -l JavaScript guide.js <folder below ~/.rechrome/onboard> <setup's process id> [--self-test | --hidden]
//     (for the tests: --self-test only builds the window, --hidden also runs it. Neither shows it, asks a Chrome, or copies anything)
//   osascript -l JavaScript guide.js --at-screen            exit code 0: there is a screen to show it on
//   osascript -l JavaScript guide.js --open-page <address> <Chrome's file name> <the window's process id> [--hidden]
//
// JXA ends without a word when it gets JavaScript's null where an object belongs: always $() instead.
ObjC.import('Foundation'); ObjC.import('stdlib');

const PAGE = 'chrome://extensions/', STATUS_PAGE = 'chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/status.html';
const WIDE = 440, HIGH = 420, GAP = 16, UTF8 = 4;

// ---------- without a window ----------

/** Runs what waits for the main loop as well, or macOS doesn't tell which programs have started since. */
function nap(seconds) {
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.01));
  $.NSThread.sleepForTimeInterval(seconds);
}

/** 0: this runs in the session that is on the screen. 3: in none that has one, as over SSH. 4: somebody else's is on the screen. */
function atScreen() {
  ObjC.import('Security'); ObjC.import('CoreGraphics');
  ObjC.bindFunction('SessionGetInfo', ['int', ['unsigned int', 'unsigned int*', 'unsigned int*']]);
  ObjC.bindFunction('CGSessionCopyCurrentDictionary', ['id', []]);
  const id = Ref(), attributes = Ref();
  if ($.SessionGetInfo(0xffffffff, id, attributes) !== 0 || !(attributes[0] & 0x10)) return 3; // sessionHasGraphicAccess
  const session = $.CGSessionCopyCurrentDictionary();
  if (session.isNil()) return 3;
  return session.objectForKey('kCGSSessionOnConsoleKey').js ? 0 : 4;
}

/** Chrome's windows on the screen, from front to back. Their places need no permission. */
function chromeWindows(program) {
  ObjC.import('AppKit'); ObjC.import('CoreGraphics');
  const isChrome = {}, all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || []; // on the screen, not the desktop
  return all.filter(window => {
    const pid = window.kCGWindowOwnerPID, { Width, Height } = window.kCGWindowBounds;
    if (window.kCGWindowLayer !== 0 || Width < 300 || Height < 200) return false;
    if (!(pid in isChrome)) {
      const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
      isChrome[pid] = !app.isNil() && !app.executableURL.isNil() && app.executableURL.lastPathComponent.js === program;
    }
    return isChrome[pid];
  }).map(({ kCGWindowOwnerPID: pid, kCGWindowBounds: b }) => ({ pid, left: b.X, top: b.Y, right: b.X + b.Width, bottom: b.Y + b.Height }));
}

/**
 * The processes of the Chromes that run, the one in front first. Not only those with a window on the screen: it may be minimised, or
 * on another desktop. Without those that can't have one (headless): they might not answer.
 */
function chromeProcesses(program) {
  ObjC.import('AppKit');
  const running = $.NSWorkspace.sharedWorkspace.runningApplications.js.filter(app => !app.executableURL.isNil() && app.executableURL.lastPathComponent.js === program
    && Number(app.activationPolicy) !== 2); // NSApplicationActivationPolicyProhibited
  return [...new Set([...chromeWindows(program).map(window => window.pid), ...running.map(app => Number(app.processIdentifier))])];
}

/**
 * Sends the tab with setup's page on to the Extensions page. `chromes`: how to reach the running ones, the one in front first. Each is asked by
 * its process: another Chrome of the same name may run with other data. Returns what is written to setup.
 */
function sendOn(chromes, address, wait, now = Date.now) {
  let last = "setup's page was not found in Chrome", isByHand = false;
  for (const end = now() + 20_000; now() < end; wait(0.25)) {
    isByHand = false;
    let running = [];
    // When a Chrome runs already, the one that was started for setup's page only hands over the address: it is gone while this asks for it.
    try { running = chromes(); } catch (error) { last = String(error); }
    for (const open of running) {
      try {
        const chrome = open(), windows = chrome.windows.id(), newest = Math.max(...windows.map(Number)); // Chrome counts them up
        for (const id of windows) {
          // By its id: the tabs around it come and go.
          const tabs = chrome.windows.byId(id).tabs, urls = tabs.url(), at = urls.indexOf(address);
          // While macOS was asking, the person may have done in setup's window what its page says. Only that counts, and only when
          // setup's page doesn't come any more: another window may show the Extensions page of another profile.
          if (Number(id) === newest && urls.some(url => String(url).startsWith(PAGE))) isByHand = true;
          if (at < 0) continue;
          const tab = tabs.byId(tabs.id()[at]);
          if (tab.url() !== address) continue;
          tab.url = PAGE;
          for (let j = 0; j < 40; j++, wait(0.25)) if (String(tab.url()).startsWith(PAGE) && !tab.loading()) return { event: 'pageOpened' };
          return { event: 'pageFailed', why: 'the page did not change' };
        }
      } catch (error) {
        // The person said no, now or earlier. macOS doesn't ask again, and neither does this.
        if (error.errorNumber === -1743) return { event: 'pageFailed', why: 'macOS does not let this program control Chrome (-1743)', reason: 'notAllowed' };
        if (error.errorNumber === -1712) return { event: 'pageFailed', why: 'Chrome did not answer (-1712)' }; // that took two minutes
        last = String(error); // it is still starting, or a window has just closed
      }
    }
  }
  return isByHand ? { event: 'pageOpened', byHand: true } : { event: 'pageFailed', why: last };
}

/** The file name of the Chrome that setup names. Nothing else is started. */
function programOf(wanted) {
  const name = String(wanted.chrome).split('/').pop();
  if (!/^Google Chrome( for Testing)?$/.test(name)) throw new Error('not Chrome');
  return name;
}

/**
 * Opens the Extensions page. Chrome drops chrome:// addresses from its command line. So it opens a page of setup's in a new window of
 * the right profile, and that very tab is then sent on. A program of its own does it (`startHelper`, sendOn): macOS may ask whether that
 * is allowed, and holds it up meanwhile. The person can do without it, so whatever comes late must not disturb what they do by hand.
 */
function pageOpener({ start, startHelper, copy, report, problem, place }) {
  let helper, program, age = 0, isReported = false, hasGoneOn = false, wasOn = false;
  const isOn = state => !!state.steps[0].done; // Developer mode
  const end = () => { if (helper?.isRunning()) helper.end(); helper = undefined; };
  const failed = (more, state) => {
    if (isReported) return problem('openPage', more.why);
    isReported = true;
    // Then the path may be on the clipboard, and what to do about the page is no news.
    const isPast = hasGoneOn || (isOn(state) && !wasOn);
    if (!isPast) copy(PAGE);
    report('pageFailed', isPast ? { ...more, isPast } : more);
  };
  return {
    end,
    /** The person has copied the path, or let the folder go somewhere. */
    goneOn() { hasGoneOn = true; },
    /** At the start, and with the button: also again, once the window has said that it doesn't get anywhere. */
    open(state) {
      hasGoneOn = false;
      if (!state.page || (helper && !isReported)) return;
      end();
      age = 0; isReported = false; wasOn = isOn(state);
      try {
        const { args, chrome } = state.page, address = args[args.length - 1];
        program = programOf(state.page);
        if (!/^http:\/\/127\.0\.0\.1:\d+\/[\w/-]+$/.test(address)) throw new Error("not setup's page");
        start(chrome, args);
        helper = startHelper(address, program);
      } catch (error) { failed({ why: String(error) }, state); }
    },
    /** Every second. */
    follow(state) {
      if (!helper) return;
      // The folder is loaded: nobody needs that page any more, and the question may stay unanswered.
      if (!state.page || typeof state.close === 'number') return end();
      if (helper.isRunning()) {
        // Its question may be on the screen, or behind another window.
        if (++age === 45) failed({ why: 'macOS may still be asking, or Chrome does not answer', reason: 'notAllowed' }, state);
        return;
      }
      const ended = helper;
      helper = undefined;
      let result;
      try { result = JSON.parse(ended.output()); } catch { /* it has crashed */ }
      const { event, ...more } = result || { why: `the program that opens the page ended with ${ended.code()}: ${String(ended.errors?.() ?? '').trim().slice(0, 300)}`.replace(/: $/, '') };
      place(program);
      if (event === 'pageOpened') report(event, more); else failed(more, state);
    },
  };
}

/**
 * Where the window goes, so that it doesn't cover what the person needs: beside Chrome's window, else in a corner below, and
 * there not over the middle of the page if that can be. All from the top left. `area`: the screen without menu bar and Dock.
 */
function spot(chrome, area, wide, high) {
  const y = area.bottom - high - GAP, right = area.right - wide - GAP, left = area.left + GAP;
  if (!chrome) return { x: right, y };
  if (area.right - chrome.right >= wide + 2 * GAP) return { x: chrome.right + GAP, y };
  if (chrome.left - area.left >= wide + 2 * GAP) return { x: chrome.left - wide - GAP, y };
  const third = (chrome.right - chrome.left) / 3, covers = x => Math.max(0, Math.min(x + wide, chrome.right - third) - Math.max(x, chrome.left + third));
  return { x: covers(left) < covers(right) ? left : right, y };
}

// ---------- the window ----------

function showWindow(folder, setup, mode) {
  const files = $.NSFileManager.defaultManager, home = $.NSProcessInfo.processInfo.environment.objectForKey('HOME').js;
  const clean = path => $(String(path)).stringByStandardizingPath.js;
  const root = clean(`${home}/.rechrome`), run = clean(folder), pid = $.NSProcessInfo.processInfo.processIdentifier;
  if (run.slice(0, run.lastIndexOf('/')) !== `${root}/onboard` || !/^\d+$/.test(setup)) return $.exit(2);
  // The only folder that this window lets anybody drag.
  const extension = `${root}/extension`;

  const isThere = path => files.fileExistsAtPath(path);
  const add = (path, line) => {
    if (!isThere(path)) $.NSData.data.writeToFileAtomically(path, false);
    const to = $.NSFileHandle.fileHandleForWritingAtPath(path);
    if (to.isNil()) return;
    to.seekToEndOfFile; to.writeData($(`${line}\n`).dataUsingEncoding(UTF8)); to.closeFile;
  };
  const report = (event, more = {}) => { try { if (isThere(run)) add(`${run}/events.jsonl`, JSON.stringify({ event, ...more })); } catch { /* setup is gone */ } };
  // An error that changes nothing for the person, for setup's log. Each only once: some would come every second.
  const told = new Set();
  const problem = (at, error) => { const why = String(error); if (told.size < 20 && !told.has(`${at} ${why}`)) { told.add(`${at} ${why}`); report('problem', { at, why }); } };
  const guarded = (at, what) => { try { return what(); } catch (error) { problem(at, error); } };
  // When setup doesn't listen any more, the window writes how it ended into that log itself.
  const logEnd = text => { try { if (isThere(`${root}/logs`)) add(`${root}/logs/setup.log`, `[${new Date().toISOString()}] window ${pid}: ${text}`); } catch { /* no log then */ } };
  const readState = () => {
    try { const text = $.NSString.stringWithContentsOfFileEncodingError(`${run}/state.json`, UTF8, $()); return text.isNil() ? undefined : JSON.parse(text.js); } catch { return undefined; }
  };

  try {
    // First of all, so that setup knows whose end to look for. It answers with the texts in this language.
    report('started', { lang: $.NSLocale.preferredLanguages.objectAtIndex(0).js, pid });
    ObjC.bindFunction('getppid', ['int', []]);
    // Not what getppid says now: setup may have ended while this was loading.
    const isAlone = () => $.getppid() !== Number(setup);
    const tooLate = () => { logEnd('came too late: setup is gone'); if (isThere(run)) files.removeItemAtPathError(run, $()); $.exit(4); };
    ObjC.import('AppKit'); ObjC.import('CoreGraphics');
    let current;
    for (let i = 0; i < 40; i++) { current = readState(); if (current?.lang || isAlone()) break; $.NSThread.sleepForTimeInterval(0.1); }
    if (isAlone()) return tooLate();
    if (!current) throw new Error('setup has written nothing');
    let silent = 0, left, isOver = false, isClosed = false, end = 'closed, as setup said', hasStatusPage = false, placed;

    const app = $.NSApplication.sharedApplication;
    app.setActivationPolicy($.NSApplicationActivationPolicyAccessory); // no icon in the Dock

    // ---------- other programs ----------

    const start = (program, args, hasOutput) => {
      const task = $.NSTask.alloc.init, nowhere = $.NSFileHandle.fileHandleWithNullDevice, pipe = hasOutput && $.NSPipe.pipe, errors = hasOutput && $.NSPipe.pipe;
      task.setLaunchPath(program); task.setArguments($(args.map(String)));
      task.setStandardInput(nowhere); task.setStandardOutput(pipe || nowhere); task.setStandardError(errors || nowhere);
      task.launch;
      return {
        isRunning: () => !!task.isRunning, end: () => { task.terminate; }, code: () => task.terminationStatus,
        output: () => $.NSString.alloc.initWithDataEncoding(pipe.fileHandleForReading.readDataToEndOfFile, UTF8).js,
        errors: () => $.NSString.alloc.initWithDataEncoding(errors.fileHandleForReading.readDataToEndOfFile, UTF8).js,
      };
    };
    const copy = text => {
      if (mode) return report('copied', { text }); // the tests leave the clipboard alone
      const board = $.NSPasteboard.generalPasteboard; board.clearContents; board.setStringForType(text, $.NSPasteboardTypeString);
    };
    const opener = pageOpener({
      start, report, problem,
      startHelper: (address, program) => {
        const me = $.NSProcessInfo.processInfo.arguments.js.map(arg => arg.js).find(arg => /guide\.js$/.test(arg));
        return start('/usr/bin/osascript', ['-l', 'JavaScript', me, '--open-page', address, program, pid, ...(mode ? ['--hidden'] : [])], true);
      },
      copy: text => guarded('copyPage', () => copy(text)),
      place: program => guarded('place', () => place(chromeWindows(program)[0])),
    });

    // The extension's own page, in the profile that has it. By itself only when it comes without the other page: then the folder is loaded.
    const openStatusPage = () => {
      const wanted = current.statusPage;
      if (!wanted) return;
      hasStatusPage = true;
      const args = [...wanted.args];
      programOf(wanted);
      const address = args.pop();
      // With "?setup=", it asks the person whether setup may use the profile.
      if (!address.startsWith(STATUS_PAGE) || !/^(\?setup=\d{1,5}\.[\w-]{43})?$/.test(address.slice(STATUS_PAGE.length)) || !args.length || !args.every(arg => /^--(profile-directory|user-data-dir)=/.test(arg))) return;
      start(wanted.chrome, [...args, address]);
    };

    // ---------- what the person does ----------

    const icon = $.NSWorkspace.sharedWorkspace.iconForFile(extension); icon.setSize($.NSMakeSize(72, 72));
    const folderUrl = () => $.NSURL.fileURLWithPathIsDirectory(extension, true);
    const pressed = id => {
      if (id === 'copyPath') { opener.goneOn(); copy(extension); } // first: setup then says that it is copied
      report('button', { id });
      if (id === 'openPage') opener.open(current); else if (id === 'statusPage') openStatusPage();
    };
    // Its methods are called by macOS. NSDraggingSource can't be named among the protocols, and it works without.
    // Objective-C's BOOL is a bool on Apple's processors and a char on Intel's. With the wrong one macOS refuses the class, so ask it.
    const isBool = ObjC.unwrap($.NSString.stringWithUTF8String($.NSView.instanceMethodSignatureForSelector('acceptsFirstMouse:').methodReturnType)) === 'B';
    const acceptsFirstMouse = { types: [isBool ? 'bool' : 'char', ['id']], implementation: () => isBool ? true : 1 };
    ObjC.registerSubclass({ name: 'RechromeGuideFolder', superclass: 'NSView', methods: {
      'acceptsFirstMouse:': acceptsFirstMouse,
      'mouseDown:': { types: ['void', ['id']], implementation: function (event) {
        try {
          if (clean(current.drag.path) !== extension) return;
          // Not convertPoint:fromView:, which ends the script. This view fills the box, and the box is in the window's content.
          const at = event.locationInWindow, box = this.superview.frame, item = $.NSDraggingItem.alloc.initWithPasteboardWriter(folderUrl());
          item.setDraggingFrameContents($.NSMakeRect(at.x - box.origin.x - 36, at.y - box.origin.y - 36, 72, 72), icon);
          if (!mode) this.beginDraggingSessionWithItemsEventSource($.NSArray.arrayWithObject(item), event, this);
        } catch (error) { report('dragFailed', { why: String(error) }); }
      } },
      // Not "Move" and not "Generic", which can mean it: let go over a folder of the Finder, that would take the extension away
      // from where Chrome looks for it.
      'draggingSession:sourceOperationMaskForDraggingContext:': { types: ['unsigned long', ['id', 'long']], implementation: () => $.NSDragOperationCopy | $.NSDragOperationLink },
      'draggingSession:endedAtPoint:operation:': { types: ['void', ['id', '{CGPoint=dd}', 'unsigned long']], implementation: (_session, _point, operation) => {
        if (Number(operation)) opener.goneOn();
        report('dragged', { effect: ['None', 'Copy', 'Link'][Number(operation)] || String(operation) });
      } },
      'pressed:': { types: ['void', ['id']], implementation: button => { guarded('button', () => pressed(current.buttons[Number(button.tag)].id)); } },
      'tick:': { types: ['void', ['id']], implementation: () => { guarded('tick', tick); } },
      'closed:': { types: ['void', ['id']], implementation: () => {
        if (isClosed) return; // the end of the program closes the window once more
        isClosed = true;
        opener.end();
        if (!isOver && !isAlone()) report('closed', { by: 'person' });
        else { logEnd(end); if (isThere(run)) files.removeItemAtPathError(run, $()); }
        app.terminate($());
      } },
    } });
    // The first click counts, although this program is never the active one.
    ObjC.registerSubclass({ name: 'RechromeGuideButton', superclass: 'NSButton', methods: { 'acceptsFirstMouse:': acceptsFirstMouse } });

    // ---------- drawing: all places are from the top left ----------

    // It never takes the focus: what the person types goes on to Chrome.
    const panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, WIDE, HIGH),
      $.NSWindowStyleMaskTitled | $.NSWindowStyleMaskClosable | $.NSWindowStyleMaskNonactivatingPanel | $.NSWindowStyleMaskUtilityWindow, $.NSBackingStoreBuffered, false);
    panel.setFloatingPanel(true); panel.setBecomesKeyOnlyIfNeeded(true); panel.setHidesOnDeactivate(false); panel.setReleasedWhenClosed(false);
    panel.setLevel($.NSFloatingWindowLevel); panel.setCollectionBehavior(1 | 256); // on every desktop, and beside a Chrome in full screen
    const put = (view, into, high, x, y, wide, tall) => { view.setFrame($.NSMakeRect(x, high - y - tall, wide, tall)); into.addSubview(view); return view; };
    const labels = [];
    const label = (into, high, x, y, wide, tall, size, isBold) => {
      const field = $.NSTextField.wrappingLabelWithString('');
      field.setFont(isBold ? $.NSFont.boldSystemFontOfSize(size) : $.NSFont.systemFontOfSize(size));
      field.setSelectable(false); field.cell.setTruncatesLastVisibleLine(true);
      labels.push(field);
      return put(field, into, high, x, y, wide, tall);
    };
    const content = panel.contentView;
    const who = label(content, HIGH, 18, 14, 404, 20, 13), steps = [label(content, HIGH, 18, 42, 404, 40, 14), label(content, HIGH, 18, 88, 404, 52, 14)];
    const box = put($.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, 1, 1)), content, HIGH, 18, 146, 404, 116);
    box.setWantsLayer(true); box.layer.setBackgroundColor($.NSColor.colorWithSRGBRedGreenBlueAlpha(0.2, 0.5, 1, 0.14).CGColor); box.layer.setCornerRadius(10);
    const picture = put($.NSImageView.imageViewWithImage(icon), box, 116, 24, 22, 72, 72); picture.unregisterDraggedTypes;
    const name = label(box, 116, 116, 22, 276, 24, 17, true), hint = label(box, 116, 116, 52, 276, 54, 13);
    const cover = put($.RechromeGuideFolder.alloc.initWithFrame(box.bounds), box, 116, 0, 0, 404, 116); // over the picture and the texts: all of it can be dragged
    const buttons = [0, 1, 2].map(i => {
      const button = put($.RechromeGuideButton.alloc.initWithFrame($.NSMakeRect(0, 0, 1, 1)), content, HIGH, 18, 272, 128, 32);
      button.setBezelStyle(1); button.setTag(i); button.setTarget(cover); button.setAction('pressed:');
      return button;
    });
    const note = label(content, HIGH, 18, 314, 404, 96, 13);

    const draw = state => {
      panel.setTitle(String(state.title)); who.setStringValue(String(state.profile)); name.setStringValue(String(state.drag.label)); hint.setStringValue(String(state.drag.hint));
      steps.forEach((step, i) => {
        const { text, done } = state.steps[i];
        step.setStringValue(`${done ? '✓ ' : ''}${text}`); step.setTextColor(done ? $.NSColor.systemGreenColor : $.NSColor.labelColor);
      });
      note.setStringValue(String(state.note.text));
      note.setTextColor(state.note.kind === 'good' ? $.NSColor.systemGreenColor : state.note.kind === 'bad' ? $.NSColor.systemRedColor : $.NSColor.secondaryLabelColor);
      // Each as wide as its text needs, and an equal part of what is left: macOS versions differ in how much that is.
      const count = state.buttons.length, used = buttons.slice(0, count);
      buttons.forEach((button, i) => { button.setHidden(i >= count); });
      used.forEach((button, i) => { button.setTitle(String(state.buttons[i].text)); });
      const needs = used.map(button => button.fittingSize.width), space = 404 - 10 * (count - 1);
      const more = (space - needs.reduce((sum, need) => sum + need, 0)) / Math.max(1, count);
      let left = 18;
      used.forEach((button, i) => { button.setFrame($.NSMakeRect(left, HIGH - 272 - 32, needs[i] + more, 32)); left += needs[i] + more + 10; });
    };
    // Beside Chrome's window. Not again once the person has moved it.
    const place = chrome => {
      const { size } = panel.frame, at = panel.frame.origin;
      if (placed && (Math.abs(at.x - placed.x) > 1 || Math.abs(at.y - placed.y) > 1)) return;
      const screens = $.NSScreen.screens.js, first = screens[0].frame.size.height; // macOS counts from the bottom of the first screen
      const areaOf = screen => { const { origin, size } = screen.visibleFrame; return { left: origin.x, top: first - origin.y - size.height, right: origin.x + size.width, bottom: first - origin.y }; };
      const x = chrome && (chrome.left + chrome.right) / 2, y = chrome && (chrome.top + chrome.bottom) / 2;
      const areas = screens.map(areaOf), area = (chrome && areas.find(a => x >= a.left && x < a.right && y >= a.top && y < a.bottom)) || areas[0];
      const to = spot(chrome, area, size.width, size.height);
      placed = { x: Math.round(to.x), y: Math.round(first - to.y - size.height) };
      panel.setFrameOrigin($.NSMakePoint(placed.x, placed.y));
    };

    const tick = () => {
      const state = readState();
      if (state && state.beat !== current.beat) { silent = 0; current = state; guarded('draw', () => draw(state)); } else silent++;
      opener.follow(current);
      if (typeof current.close === 'number') {
        isOver = true;
        left = left === undefined ? current.close : left - 1;
        if (left <= 0) panel.close;
      }
      // Setup is gone: after Ctrl+C at once, because it has started this program. Else counted here and not by the clock, which
      // also goes on while the computer sleeps.
      else if (silent >= 15 || !isThere(run) || isAlone()) { isOver = true; end = 'closed: setup is gone'; panel.close; }
      else if (current.statusPage && !current.page && !hasStatusPage) openStatusPage();
    };

    draw(current); place();
    if (mode === '--self-test') { // everything but the window itself
      cover.mouseDown($.NSEvent.mouseEventWithTypeLocationModifierFlagsTimestampWindowNumberContextEventNumberClickCountPressure($.NSEventTypeLeftMouseDown, $.NSMakePoint(100, 200), 0, 0, panel.windowNumber, $(), 0, 1, 1));
      const board = $.NSPasteboard.pasteboardWithUniqueName; board.clearContents; board.writeObjects($.NSArray.arrayWithObject(folderUrl()));
      const path = $.NSURL.URLWithString(board.stringForType('public.file-url')).path.js;
      board.releaseGlobally;
      const cut = labels.filter(field => field.cell.cellSizeForBounds($.NSMakeRect(0, 0, field.frame.size.width, 1e4)).height > field.frame.size.height).map(field => field.stringValue.js);
      const shown = buttons.filter(button => !button.isHidden), tight = shown.filter(button => button.fittingSize.width > button.frame.size.width).map(button => button.title.js);
      report('shown', { path, step: steps[0].stringValue.js, buttons: shown.map(button => button.title.js), cut, tight, isVisible: !!panel.isVisible, windows: Array.isArray(chromeWindows('Google Chrome')), finders: chromeProcesses('Finder').length });
      return $.exit(0);
    }
    // It took so long that setup went on without it: then it must not open anything any more.
    if (!isThere(run) || isAlone()) return tooLate();
    $.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(cover, 'closed:', $.NSWindowWillCloseNotification, panel);
    $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(1, cover, 'tick:', $(), true);
    if (!mode) panel.orderFrontRegardless;
    report('shown');
    if (!isAlone()) opener.open(current);
    app.run;
  } catch (error) {
    if (isThere(run)) report('failed', { why: String(error) }); else logEnd(`failed: ${error}`);
    $.exit(1);
  }
}

function run(argv) {
  if (argv[0] === '--at-screen') return $.exit(atScreen());
  if (argv[0] === '--open-page') {
    const [, address, program, parent, mode] = argv;
    ObjC.bindFunction('getppid', ['int', []]);
    const wait = seconds => { if ($.getppid() !== Number(parent)) $.exit(4); nap(seconds); }; // the window is gone
    return JSON.stringify(sendOn(() => mode ? [] : chromeProcesses(program).map(pid => () => Application(pid)), address, wait));
  }
  return showWindow(argv[0] || '', argv[1] || '', argv[2]);
}
