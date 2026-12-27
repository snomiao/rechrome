// Mouse, keyboard, windows and permissions for guide-e2e-mac.ts, which builds and starts it. ONLY for disposable computers.
//   hands                          reads one JSON command per line, and answers each with one line
//   hands --may-control <bundle>   whether the program that started it may send Apple events there. Asks nobody, sends none.
// All places are in points, from the top left of the first screen.
import AppKit
import ApplicationServices

typealias Fields = [String: Any]
struct Problem: Error { let why: String }

func pause(_ seconds: Double) { Thread.sleep(forTimeInterval: seconds) }

// ---------- mouse and keyboard ----------

func mouse(_ type: CGEventType, _ at: CGPoint, from: CGPoint? = nil) throws {
  guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: at, mouseButton: .left) else { throw Problem(why: "macOS makes no mouse event") }
  if type != .mouseMoved { event.setIntegerValueField(.mouseEventClickState, value: 1) }
  if let from { event.setIntegerValueField(.mouseEventDeltaX, value: Int64(at.x - from.x)); event.setIntegerValueField(.mouseEventDeltaY, value: Int64(at.y - from.y)) }
  event.flags = []
  event.post(tap: .cghidEventTap)
}
func click(_ at: CGPoint) throws {
  try mouse(.mouseMoved, at); pause(0.25); try mouse(.leftMouseDown, at); pause(0.08); try mouse(.leftMouseUp, at)
}
func drag(_ start: CGPoint, _ end: CGPoint) throws {
  try mouse(.mouseMoved, start); pause(0.4); try mouse(.leftMouseDown, start)
  var last = start
  do {
    pause(0.3)
    func go(_ to: CGPoint) throws { try mouse(.leftMouseDragged, to, from: last); last = to }
    for i in 1...30 {
      let part = CGFloat(i) / 30
      try go(CGPoint(x: start.x + (end.x - start.x) * part, y: start.y + (end.y - start.y) * part)); pause(0.04)
    }
    // Chrome asks the page what it takes, which needs a moment and some more movement.
    for i in 0..<15 { try go(CGPoint(x: end.x + CGFloat(i % 3 * 3), y: end.y)); pause(0.1) }
    pause(0.5)
  } catch { try? mouse(.leftMouseUp, last); throw error }
  try mouse(.leftMouseUp, last)
}
func press(_ key: Int, command: Bool) throws {
  // Command goes down and up like on a keyboard. Without that, macOS takes it for held from then on, and a drag with Command held
  // means "move", which the window doesn't allow: the drop then has no effect.
  let steps: [(Int, Bool, Bool)] = command ? [(55, true, true), (key, true, true), (key, false, true), (55, false, false)] : [(key, true, false), (key, false, false)]
  for (code, isDown, withCommand) in steps {
    guard let event = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(code), keyDown: isDown) else { throw Problem(why: "macOS makes no key event") }
    event.flags = withCommand ? .maskCommand : []
    event.post(tap: .cghidEventTap); pause(0.06)
  }
}
func pointer() -> [Double] { let at = CGEvent(source: nil)?.location ?? .init(x: -1, y: -1); return [at.x, at.y] }

// ---------- windows ----------

/** Those on the screen, from front to back. */
func windows() -> [Fields] {
  let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Fields] ?? []
  return all.compactMap { window in
    guard let bounds = window[kCGWindowBounds as String] as? Fields, let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
    return ["pid": window[kCGWindowOwnerPID as String] ?? 0, "owner": window[kCGWindowOwnerName as String] ?? "", "layer": window[kCGWindowLayer as String] ?? 0,
            "alpha": window[kCGWindowAlpha as String] ?? 1, "rect": numbers(rect)]
  }
}
func numbers(_ rect: CGRect) -> [Double] { [rect.minX, rect.minY, rect.width, rect.height] }

func value(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var found: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, name as CFString, &found) == .success ? found : nil
}
func rect(_ position: Any?, _ size: Any?) -> CGRect? {
  guard let position = position as CFTypeRef?, let size = size as CFTypeRef?, CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
  var at = CGPoint.zero, big = CGSize.zero
  guard AXValueGetValue(position as! AXValue, .cgPoint, &at), AXValueGetValue(size as! AXValue, .cgSize, &big) else { return nil }
  return CGRect(origin: at, size: big)
}
func program(_ pid: pid_t) -> AXUIElement {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 5)
  return app
}
func windowsOf(_ pid: pid_t) throws -> [AXUIElement] {
  var found: CFTypeRef?
  let status = AXUIElementCopyAttributeValue(program(pid), kAXWindowsAttribute as CFString, &found)
  // -25212: it has none. -25211: no permission. -25204: it doesn't answer.
  if status != .success && status != .noValue { throw Problem(why: "the windows of process \(pid) can't be read (Accessibility: \(status.rawValue))") }
  return found as? [AXUIElement] ?? []
}
let attributes = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, "AXDOMIdentifier", kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute]
/** A window and everything in it. What is in pages only with `web`. */
func parts(_ window: AXUIElement, web: Bool) -> [Fields] {
  var all: [Fields] = [], open: [(AXUIElement, isTab: Bool, isWeb: Bool)] = [(window, false, false)]
  while let (element, isTab, isWeb) = open.popLast(), all.count < 5000 {
    var found: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(element, attributes as CFArray, [], &found) == .success, let values = found as? [Any], values.count == attributes.count else { continue }
    let role = values[0] as? String ?? "", isPage = isWeb || role == "AXWebArea"
    var part: Fields = ["role": role, "subrole": values[1] as? String ?? "", "title": values[2] as? String ?? "", "description": values[3] as? String ?? "",
                        "id": values[5] as? String ?? "", "inTabs": isTab, "inPage": isWeb]
    if let text = values[4] as? String { part["value"] = text } else if CFGetTypeID(values[4] as CFTypeRef) != AXValueGetTypeID(), let number = values[4] as? NSNumber { part["value"] = number }
    if let place = rect(values[6], values[7]) { part["rect"] = numbers(place) }
    all.append(part)
    if role == "AXWebArea" && !web { continue }
    for child in (values[8] as? [AXUIElement] ?? []).reversed() { open.append((child, isTab || role == "AXTabGroup", isPage)) }
  }
  return all
}
/** What a click at this place would reach. */
func at(_ place: CGPoint) -> Fields {
  let everything = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(everything, 5)
  var element: AXUIElement?, pid: pid_t = 0
  guard AXUIElementCopyElementAtPosition(everything, Float(place.x), Float(place.y), &element) == .success, let element, AXUIElementGetPid(element, &pid) == .success else { return ["pid": 0, "owner": "nothing"] }
  var answer: Fields = ["pid": Int(pid), "owner": NSRunningApplication(processIdentifier: pid)?.localizedName ?? "process \(pid)"]
  let isWindow = value(element, kAXRoleAttribute) as? String == kAXWindowRole
  if let owner = isWindow ? element : value(element, kAXWindowAttribute).map({ $0 as! AXUIElement }), let place = rect(value(owner, kAXPositionAttribute), value(owner, kAXSizeAttribute)) { answer["window"] = numbers(place) }
  return answer
}

// ---------- can this session show windows, and does it take the mouse? ----------

final class Target: NSView {
  var clicks = 0
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func mouseDown(with event: NSEvent) { clicks += 1 }
}
func handleEvents(_ seconds: Double) {
  let end = Date(timeIntervalSinceNow: seconds)
  while let event = NSApp.nextEvent(matching: .any, until: end, inMode: .default, dequeue: true) { NSApp.sendEvent(event) }
}
/** Opens a small blue window, takes a picture of the screen there, and clicks on it. */
func tryScreen(_ picture: String) throws -> Fields {
  guard let screen = NSScreen.screens.first else { throw Problem(why: "macOS names no screen") }
  let window = NSWindow(contentRect: NSRect(x: 60, y: screen.frame.height - 300, width: 200, height: 200), styleMask: .borderless, backing: .buffered, defer: false)
  let target = Target(); window.contentView = target
  window.isReleasedWhenClosed = false; window.level = .statusBar; window.backgroundColor = NSColor(srgbRed: 0.07, green: 0.13, blue: 0.87, alpha: 1)
  window.orderFrontRegardless(); handleEvents(1.5)
  defer { window.close(); handleEvents(0.2) }
  let middle = CGPoint(x: 160, y: 200)
  var answer: Fields = ["screen": numbers(screen.frame), "isListed": windows().contains { ($0["pid"] as? Int32 ?? 0) == getpid() }]
  let camera = Process(); camera.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  camera.arguments = ["-x", "-t", "png", "-R\(Int(middle.x) - 10),\(Int(middle.y) - 10),20,20", picture]
  try camera.run(); camera.waitUntilExit()
  if let data = FileManager.default.contents(atPath: picture), let image = NSBitmapImageRep(data: data), let color = image.colorAt(x: image.pixelsWide / 2, y: image.pixelsHigh / 2)?.usingColorSpace(.sRGB) {
    answer["color"] = [color.redComponent, color.greenComponent, color.blueComponent].map { Int($0 * 255) }
  }
  try mouse(.mouseMoved, CGPoint(x: 300, y: 260)); pause(0.3); answer["pointer"] = pointer()
  try click(middle); handleEvents(1); answer["clicks"] = target.clicks
  return answer
}

// ---------- commands ----------

func run(_ command: Fields) throws -> Any {
  // Without this, macOS doesn't tell which programs have started since.
  RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.01))
  func number(_ name: String) throws -> Double { guard let value = command[name] as? NSNumber else { throw Problem(why: "no \(name)") }; return value.doubleValue }
  func place(_ x: String, _ y: String) throws -> CGPoint { CGPoint(x: try number(x), y: try number(y)) }
  func pid() throws -> pid_t { pid_t(try number("pid")) }
  switch command["do"] as? String {
  case "permissions": return ["accessibility": AXIsProcessTrusted(), "pictures": CGPreflightScreenCaptureAccess(), "events": CGPreflightPostEventAccess()]
  case "tryScreen": return try tryScreen(command["picture"] as? String ?? "")
  case "windows": return windows()
  case "programs": return NSRunningApplication.runningApplications(withBundleIdentifier: command["bundle"] as? String ?? "").map { Int($0.processIdentifier) }
  case "titles": return try windowsOf(pid()).map { ["title": value($0, kAXTitleAttribute) as? String ?? "", "rect": rect(value($0, kAXPositionAttribute), value($0, kAXSizeAttribute)).map(numbers) ?? []] as Fields }
  case "parts":
    let all = try windowsOf(pid()), index = Int(try number("window"))
    return all.indices.contains(index) ? parts(all[index], web: command["web"] as? Bool ?? false) : []
  // Chrome tells what is on its pages only when somebody says that it is needed.
  case "readPages": return AXUIElementSetAttributeValue(program(try pid()), "AXEnhancedUserInterface" as CFString, kCFBooleanTrue).rawValue
  case "at": return at(try place("x", "y"))
  case "front":
    let id = try pid(), all = try windowsOf(id), index = Int(try number("window"))
    if all.indices.contains(index) { AXUIElementSetAttributeValue(all[index], kAXMainAttribute as CFString, kCFBooleanTrue); AXUIElementPerformAction(all[index], kAXRaiseAction as CFString) }
    AXUIElementSetAttributeValue(program(id), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    pause(0.4)
    return value(program(id), kAXFrontmostAttribute) as? Bool ?? false
  case "minimise": return try windowsOf(pid()).map { AXUIElementSetAttributeValue($0, kAXMinimizedAttribute as CFString, kCFBooleanTrue).rawValue }
  case "quit": return NSRunningApplication(processIdentifier: try pid())?.terminate() ?? false
  case "click": try click(place("x", "y")); return true
  case "drag": try drag(place("x", "y"), place("toX", "toY")); return true
  case "key": try press(Int(number("key")), command: command["command"] as? Bool ?? false); return true
  default: throw Problem(why: "unknown command")
  }
}

if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--may-control" {
  let target = NSAppleEventDescriptor(bundleIdentifier: CommandLine.arguments[2])
  print("may-control: \(AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false))")
  exit(0)
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.finishLaunching()
while let line = readLine() {
  var answer: Fields
  do {
    guard let command = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? Fields else { throw Problem(why: "no command") }
    answer = ["answer": try run(command)]
  } catch { answer = ["problem": (error as? Problem)?.why ?? "\(error)"] }
  let data = (try? JSONSerialization.data(withJSONObject: answer)) ?? Data(#"{"problem":"the answer is no JSON"}"#.utf8)
  FileHandle.standardOutput.write(data + Data("\n".utf8))
}
