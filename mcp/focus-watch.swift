// focus-watch: gives macOS focus back when an automated Chrome takes it.
//
// focus-guard.mjs blocks the CDP commands that raise Chrome, but Chrome also
// activates itself for things no client asked for: a "Leave site?" dialog, a
// page calling window.open, or a separate Chrome launched by another tool (the
// Playwright MCP). All of them end in one macOS event, "application activated",
// so this watcher handles that event instead of each cause.
//
// Automated = started with --remote-debugging-port or --remote-debugging-pipe.
// A person's own Chrome has neither flag and is never touched. An automated
// Chrome may keep the front when a person put it there: a mouse click or
// Cmd-Tab just before the activation, or a hand-off (automation-chrome-focus
// touches the hand-off file).
//
// Built by install.sh with swiftc; run by launchd as
// com.local.automation-chrome-focus-watch. Needs no privacy permission.

import AppKit

let handoffFile = NSHomeDirectory() + "/.cursor/mcp-wrappers/focus-handoff"
let handoffSeconds: TimeInterval = 10 // only the raise itself; coming back later is a click
let clickSeconds: TimeInterval = 0.4
let cmdTabSeconds: TimeInterval = 0.25

let clock = ISO8601DateFormatter()
clock.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

func log(_ message: String) {
  FileHandle.standardError.write(Data("[focus-watch \(clock.string(from: Date()))] \(message)\n".utf8))
}

/// The process's full argument list, read from the kernel (no `ps` subprocess).
func commandLine(_ pid: pid_t) -> String {
  var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
  var size = 0
  guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > 0 else { return "" }
  var buffer = [UInt8](repeating: 0, count: size)
  guard sysctl(&mib, 3, &buffer, &size, nil, 0) == 0 else { return "" }
  return String(decoding: buffer.prefix(size).map { $0 == 0 ? 32 : $0 }, as: UTF8.self)
}

/// The command line of an automated Chrome; nil for every other app.
func automatedChrome(_ app: NSRunningApplication) -> String? {
  guard app.bundleIdentifier?.lowercased().contains("chrom") == true else { return nil }
  let command = commandLine(app.processIdentifier)
  return command.contains("--remote-debugging-port") || command.contains("--remote-debugging-pipe") ? command : nil
}

/// Why a person, not a script, brought the app forward; nil when nobody did.
func raisedByPerson() -> String? {
  // hidSystemState counts hardware input only, never clicks sent over CDP.
  func since(_ type: CGEventType) -> TimeInterval {
    CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: type)
  }
  if min(since(.leftMouseDown), since(.leftMouseUp)) < clickSeconds { return "click" }
  if since(.flagsChanged) < cmdTabSeconds { return "Cmd-Tab" }
  let modified = (try? FileManager.default.attributesOfItem(atPath: handoffFile))?[.modificationDate] as? Date
  if let modified, Date().timeIntervalSince(modified) < handoffSeconds { return "hand-off" }
  return nil
}

let workspace = NSWorkspace.shared
var previous: NSRunningApplication?
if let front = workspace.frontmostApplication, automatedChrome(front) == nil { previous = front }

func activated(_ app: NSRunningApplication) {
  guard let command = automatedChrome(app) else {
    previous = app
    return
  }
  if let reason = raisedByPerson() {
    log("allowed pid \(app.processIdentifier) (\(reason))")
    return
  }
  // Hide it too, or its window could stay on top of other apps without focus.
  // Not the stealth Chrome: nothing emulates focus there, so hiding would stop
  // its pages from rendering. (hide() returns false even when it works.)
  if !command.contains("CursorStealth") { app.hide() }
  let returned = previous?.activate() ?? false
  log("sent back pid \(app.processIdentifier), focus to \(previous?.localizedName ?? "unknown") (\(returned ? "ok" : "refused"))")
}

let observer = workspace.notificationCenter.addObserver(
  forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
) { note in
  if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication { activated(app) }
}

log("watching, front app \(previous?.localizedName ?? "unknown")")
let application = NSApplication.shared
application.setActivationPolicy(.prohibited)
application.run()
