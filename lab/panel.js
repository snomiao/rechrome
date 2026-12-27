// osascript -l JavaScript panel.js <folder> <status file> <events file> [--self-test]
ObjC.import('AppKit'); ObjC.import('Foundation');
function run(argv) {
  const [folder, status, events, test] = argv;
  const say = text => { const f = $.NSFileHandle.fileHandleForWritingAtPath(events); f.seekToEndOfFile; f.writeData($(`${new Date().toTimeString().slice(0, 8)} ${text}\n`).dataUsingEncoding($.NSUTF8StringEncoding)); f.closeFile; };
  $('').writeToFileAtomicallyEncodingError(events, true, $.NSUTF8StringEncoding, $());
  const app = $.NSApplication.sharedApplication; app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  const icon = $.NSWorkspace.sharedWorkspace.iconForFile(folder); icon.setSize($.NSMakeSize(72, 72));
  let label;
  ObjC.registerSubclass({ name: 'RechDragView', superclass: 'NSView', methods: {
    'acceptsFirstMouse:': { types: [ObjC.unwrap($.NSString.stringWithUTF8String($.NSView.instanceMethodSignatureForSelector('acceptsFirstMouse:').methodReturnType)) === 'B' ? 'bool' : 'char', ['id']], implementation: () => 1 },
    'mouseDown:': { types: ['void', ['id']], implementation: function (event) {
      try {
        const item = $.NSDraggingItem.alloc.initWithPasteboardWriter($.NSURL.fileURLWithPath(folder)), p = event.locationInWindow, f = this.superview.frame, at = { x: p.x - f.origin.x, y: p.y - f.origin.y };
        say(`mouse down at ${Math.round(at.x)},${Math.round(at.y)}`);
        item.setDraggingFrameContents($.NSMakeRect(at.x - 36, at.y - 36, 72, 72), icon);
        say('item ready'); if (test === '--self-test') return;
        this.beginDraggingSessionWithItemsEventSource($.NSArray.arrayWithObject(item), event, this); say('drag began');
      } catch (error) { say(`drag failed: ${error}`); } } },
    'draggingSession:sourceOperationMaskForDraggingContext:': { types: ['unsigned long', ['id', 'long']], implementation: () => Number(test) },
    'draggingSession:endedAtPoint:operation:': { types: ['void', ['id', '{CGPoint=dd}', 'unsigned long']], implementation: (_s, _p, operation) => { say(`dropped, operation ${operation}`); } },
    'tick:': { types: ['void', ['id']], implementation: () => {
      const text = $.NSString.stringWithContentsOfFileEncodingError(status, $.NSUTF8StringEncoding, $());
      if (!text.isNil()) { if (text.js.trim() === 'close') app.terminate($()); else label.setStringValue(text); } } },
  } });
  const w = 380, h = 300, screen = $.NSScreen.mainScreen.visibleFrame;
  const panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(screen.origin.x + screen.size.width - w - 40, screen.origin.y + 60, w, h), $.NSWindowStyleMaskTitled | $.NSWindowStyleMaskClosable | $.NSWindowStyleMaskNonactivatingPanel | $.NSWindowStyleMaskUtilityWindow, $.NSBackingStoreBuffered, false);
  panel.setTitle('rechrome 安装引导（测试）'); panel.setFloatingPanel(true); panel.setHidesOnDeactivate(false); panel.setLevel($.NSFloatingWindowLevel); panel.setReleasedWhenClosed(false);
  const text = (value, y, height, size) => { const t = $.NSTextField.wrappingLabelWithString(value); t.setFrame($.NSMakeRect(20, y, w - 40, height)); t.setFont($.NSFont.systemFontOfSize(size)); t.setSelectable(false); panel.contentView.addSubview(t); return t; };
  text('1. 在测试 Chrome 的扩展页右上角打开「开发者模式」\n2. 按住下面的文件夹，拖到扩展页里松开', 226, 56, 14);
  const view = $.RechDragView.alloc.initWithFrame($.NSMakeRect(20, 76, w - 40, 140)); view.setWantsLayer(true); view.layer.setBackgroundColor($.NSColor.colorWithSRGBRedGreenBlueAlpha(0.2, 0.5, 1, 0.12).CGColor); view.layer.setCornerRadius(10);
  const image = $.NSImageView.imageViewWithImage(icon); image.setFrame($.NSMakeRect((w - 40 - 72) / 2, 48, 72, 72)); image.unregisterDraggedTypes; view.addSubview(image);
  const name = $.NSTextField.labelWithString('extension'); name.setAlignment($.NSTextAlignmentCenter); name.setFrame($.NSMakeRect(0, 18, w - 40, 22)); name.setFont($.NSFont.boldSystemFontOfSize(14)); view.addSubview(name);
  // Clicks on the picture and the name belong to the view that drags.
  const cover = $.RechDragView.alloc.initWithFrame(view.bounds); view.addSubview(cover);
  panel.contentView.addSubview(view); label = text('正在等待…', 20, 44, 13);
  if (test === '--self-test') { const e = $.NSEvent.mouseEventWithTypeLocationModifierFlagsTimestampWindowNumberContextEventNumberClickCountPressure($.NSEventTypeLeftMouseDown, $.NSMakePoint(190, 140), 0, 0, panel.windowNumber, $(), 0, 1, 1); cover.mouseDown(e); cover.performSelectorWithObject('tick:', $()); say(`self-test ok, icon ${icon.isValid}`); return 'ok'; }
  $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(1, view, 'tick:', $(), true);
  $.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(app, 'terminate:', $.NSWindowWillCloseNotification, panel);
  panel.orderFrontRegardless; say('shown');
  if (test === '--begin') { $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(1)); cover.mouseDown($.NSEvent.mouseEventWithTypeLocationModifierFlagsTimestampWindowNumberContextEventNumberClickCountPressure($.NSEventTypeLeftMouseDown, $.NSMakePoint(190, 140), 0, $.NSProcessInfo.processInfo.systemUptime, panel.windowNumber, $(), 0, 1, 1)); } app.run;
}
