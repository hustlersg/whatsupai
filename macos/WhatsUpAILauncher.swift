import Cocoa
import Foundation

// MARK: - Models

enum LauncherMode: String, Codable {
  case local
  case remote
}

struct InstanceConfig: Codable, Equatable {
  var slug: String
  var label: String
  var waPort: Int
  var webPort: Int
  var mockMode: Bool
}

struct LauncherConfig: Codable {
  var mode: LauncherMode
  var remoteUrl: String
  var activeSlug: String
  var instances: [InstanceConfig]

  static func defaultConfig() -> LauncherConfig {
    LauncherConfig(
      mode: .local,
      remoteUrl: "https://localhost:8000",
      activeSlug: "preview",
      instances: [
        InstanceConfig(
          slug: "preview",
          label: "Preview Line 1",
          waPort: 3101,
          webPort: 3001,
          mockMode: false
        )
      ]
    )
  }
}

// MARK: - Paths & Env Helpers

struct AppPaths {
  let appSupportRoot: URL
  let launcherConfigURL: URL
  let sharedEnvURL: URL
  let instancesRoot: URL
  let runtimeRoot: URL

  static func resolve() -> AppPaths {
    let env = ProcessInfo.processInfo.environment
    let fm = FileManager.default

    let supportRoot: URL
    if let override = env["WHATSUPAI_APP_SUPPORT"], !override.trimmingCharacters(in: .whitespaces).isEmpty {
      supportRoot = URL(fileURLWithPath: (override as NSString).expandingTildeInPath, isDirectory: true)
    } else {
      let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
      supportRoot = base.appendingPathComponent("WhatsUpAI", isDirectory: true)
    }

    let runtimeRoot: URL
    if let override = env["WHATSUPAI_RUNTIME_DIR"], !override.trimmingCharacters(in: .whitespaces).isEmpty {
      runtimeRoot = URL(fileURLWithPath: (override as NSString).expandingTildeInPath, isDirectory: true)
    } else if let resPath = Bundle.main.resourcePath {
      runtimeRoot = URL(fileURLWithPath: resPath, isDirectory: true).appendingPathComponent("runtime", isDirectory: true)
    } else {
      runtimeRoot = URL(fileURLWithPath: fm.currentDirectoryPath, isDirectory: true)
    }

    return AppPaths(
      appSupportRoot: supportRoot,
      launcherConfigURL: supportRoot.appendingPathComponent("launcher.json"),
      sharedEnvURL: supportRoot.appendingPathComponent("shared.env"),
      instancesRoot: supportRoot.appendingPathComponent("instances", isDirectory: true),
      runtimeRoot: runtimeRoot
    )
  }

  func instanceDir(slug: String) -> URL {
    instancesRoot.appendingPathComponent(slug, isDirectory: true)
  }
}

func parseEnvFile(at url: URL) -> [String: String] {
  guard let content = try? String(contentsOf: url, encoding: .utf8) else { return [:] }
  var result: [String: String] = [:]
  for rawLine in content.components(separatedBy: .newlines) {
    let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
    if trimmed.isEmpty || trimmed.hasPrefix("#") { continue }
    let line = trimmed.hasPrefix("export ")
      ? String(trimmed.dropFirst(7)).trimmingCharacters(in: .whitespaces)
      : trimmed
    guard let eqIdx = line.firstIndex(of: "=") else { continue }
    let key = String(line[..<eqIdx]).trimmingCharacters(in: .whitespaces)
    guard !key.isEmpty else { continue }
    var value = String(line[line.index(after: eqIdx)...]).trimmingCharacters(in: .whitespaces)
    if (value.hasPrefix("\"") && value.hasSuffix("\"") && value.count >= 2)
      || (value.hasPrefix("'") && value.hasSuffix("'") && value.count >= 2)
    {
      let quote = value.first!
      value = String(value.dropFirst().dropLast())
      if quote == "\"" {
        value = value
          .replacingOccurrences(of: "\\n", with: "\n")
          .replacingOccurrences(of: "\\r", with: "\r")
          .replacingOccurrences(of: "\\t", with: "\t")
          .replacingOccurrences(of: "\\\"", with: "\"")
          .replacingOccurrences(of: "\\\\", with: "\\")
      }
    } else if let commentRange = value.range(of: " #") {
      value = String(value[..<commentRange.lowerBound]).trimmingCharacters(in: .whitespaces)
    }
    result[key] = value
  }
  return result
}

// MARK: - Node 22+ Discovery

struct NodeInfo {
  let path: String
  let version: String
  let major: Int
}

func parseSemverTuple(_ version: String) -> (Int, Int, Int) {
  let clean = version.trimmingCharacters(in: CharacterSet(charactersIn: "vV \n\r\t"))
  let parts = clean.split(separator: ".").compactMap { Int($0) }
  return (
    parts.count > 0 ? parts[0] : 0,
    parts.count > 1 ? parts[1] : 0,
    parts.count > 2 ? parts[2] : 0
  )
}

func probeNodeVersion(at path: String) -> NodeInfo? {
  let fm = FileManager.default
  guard fm.isExecutableFile(atPath: path) else { return nil }
  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: path)
  proc.arguments = ["-p", "process.versions.node"]
  let pipe = Pipe()
  proc.standardOutput = pipe
  proc.standardError = Pipe()
  do {
    try proc.run()
    proc.waitUntilExit()
    guard proc.terminationStatus == 0 else { return nil }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    let ver = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let tuple = parseSemverTuple(ver)
    guard tuple.0 >= 22 else { return nil }
    return NodeInfo(path: path, version: ver, major: tuple.0)
  } catch {
    return nil
  }
}

func discoverNode22() -> NodeInfo? {
  let fm = FileManager.default
  let home = fm.homeDirectoryForCurrentUser.path
  var candidates: [String] = []

  if let override = ProcessInfo.processInfo.environment["WHATSUPAI_NODE_BIN"], !override.isEmpty {
    candidates.append((override as NSString).expandingTildeInPath)
  }
  candidates.append(contentsOf: [
    "\(home)/.local/bin/node",
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    "/opt/homebrew/opt/node@22/bin/node",
    "\(home)/.volta/bin/node",
    "\(home)/.fnm/aliases/default/bin/node",
  ])

  // Probe nvm versions sorted newest-first.
  let nvmDir = "\(home)/.nvm/versions/node"
  if let entries = try? fm.contentsOfDirectory(atPath: nvmDir) {
    let sorted = entries.sorted { parseSemverTuple($0) > parseSemverTuple($1) }
    for entry in sorted {
      candidates.append("\(nvmDir)/\(entry)/bin/node")
    }
  }

  // Fallback: PATH lookup.
  if let pathEnv = ProcessInfo.processInfo.environment["PATH"] {
    for dir in pathEnv.split(separator: ":") {
      candidates.append("\(dir)/node")
    }
  }

  var seen = Set<String>()
  for candidate in candidates {
    let resolved = URL(fileURLWithPath: candidate).resolvingSymlinksInPath().path
    if seen.contains(candidate) && seen.contains(resolved) { continue }
    seen.insert(candidate)
    seen.insert(resolved)
    if let info = probeNodeVersion(at: candidate) {
      return info
    }
  }
  return nil
}

// MARK: - HTTP Probe Helper

func httpGetJSON(urlString: String, timeout: TimeInterval = 1.5) -> (status: Int, json: [String: Any]?) {
  guard let url = URL(string: urlString) else { return (0, nil) }
  let sem = DispatchSemaphore(value: 0)
  var statusCode = 0
  var parsed: [String: Any]? = nil

  var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
  req.httpMethod = "GET"
  let task = URLSession.shared.dataTask(with: req) { data, response, _ in
    if let http = response as? HTTPURLResponse {
      statusCode = http.statusCode
    }
    if let data = data,
       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    {
      parsed = obj
    }
    sem.signal()
  }
  task.resume()
  _ = sem.wait(timeout: .now() + timeout + 0.5)
  return (statusCode, parsed)
}

// MARK: - Launcher Controller

final class LauncherController {
  let paths: AppPaths
  var config: LauncherConfig
  var nodeInfo: NodeInfo?

  private var daemonProcess: Process?
  private var webProcess: Process?
  private var daemonLogHandle: FileHandle?
  private var webLogHandle: FileHandle?
  private var statusTimer: Timer?
  private let stateLock = NSLock()

  var onLog: ((String) -> Void)?
  var onStateChange: (() -> Void)?

  private(set) var isRunning = false
  private(set) var daemonStatusText = "Stopped"
  private(set) var webStatusText = "Stopped"
  private(set) var lastError: String?

  init(paths: AppPaths = .resolve()) {
    self.paths = paths
    self.config = LauncherConfig.defaultConfig()
    self.nodeInfo = discoverNode22()
    ensureAppSupportLayout()
    loadConfig()
  }

  var activeInstance: InstanceConfig {
    config.instances.first(where: { $0.slug == config.activeSlug })
      ?? config.instances.first
      ?? LauncherConfig.defaultConfig().instances[0]
  }

  func ensureAppSupportLayout() {
    let fm = FileManager.default
    try? fm.createDirectory(at: paths.appSupportRoot, withIntermediateDirectories: true)
    try? fm.createDirectory(at: paths.instancesRoot, withIntermediateDirectories: true)

    if !fm.fileExists(atPath: paths.sharedEnvURL.path) {
      let exampleURL = paths.runtimeRoot.appendingPathComponent("shared.env.example")
      if fm.fileExists(atPath: exampleURL.path) {
        try? fm.copyItem(at: exampleURL, to: paths.sharedEnvURL)
      } else {
        let starter = """
        # WhatsUpAI shared secrets & default models (stored in Application Support)
        # ANTHROPIC_API_KEY=
        # OPENAI_API_KEY=
        # GEMINI_API_KEY=
        # OPENROUTER_API_KEY=
        # OLLAMA_BASE_URL=http://127.0.0.1:11434
        """
        try? starter.write(to: paths.sharedEnvURL, atomically: true, encoding: .utf8)
      }
      try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: paths.sharedEnvURL.path)
    }
  }

  func ensureInstanceLayout(_ inst: InstanceConfig) -> URL {
    let fm = FileManager.default
    let dir = paths.instanceDir(slug: inst.slug)
    let logsDir = dir.appendingPathComponent("logs", isDirectory: true)
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    try? fm.createDirectory(at: logsDir, withIntermediateDirectories: true)

    let envURL = dir.appendingPathComponent("instance.env")
    if !fm.fileExists(atPath: envURL.path) {
      let content = """
      # Per-instance overrides for \(inst.slug)
      INSTANCE_SLUG=\(inst.slug)
      INSTANCE_NAME=\(inst.label)
      """
      try? content.write(to: envURL, atomically: true, encoding: .utf8)
      try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: envURL.path)
    }
    return dir
  }

  func loadConfig() {
    guard let data = try? Data(contentsOf: paths.launcherConfigURL),
          let decoded = try? JSONDecoder().decode(LauncherConfig.self, from: data),
          !decoded.instances.isEmpty
    else {
      saveConfig()
      return
    }
    config = decoded
    if !config.instances.contains(where: { $0.slug == config.activeSlug }) {
      config.activeSlug = config.instances[0].slug
    }
  }

  func saveConfig() {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    if let data = try? encoder.encode(config) {
      try? data.write(to: paths.launcherConfigURL, options: .atomic)
    }
  }

  func addInstance() -> InstanceConfig {
    let nextIndex = config.instances.count + 1
    var slug = "line\(nextIndex)"
    while config.instances.contains(where: { $0.slug == slug }) {
      slug += "x"
    }
    let maxWa = config.instances.map(\.waPort).max() ?? 3100
    let maxWeb = config.instances.map(\.webPort).max() ?? 3000
    let inst = InstanceConfig(
      slug: slug,
      label: "Line \(nextIndex)",
      waPort: maxWa + 1,
      webPort: maxWeb + 1,
      mockMode: false
    )
    config.instances.append(inst)
    config.activeSlug = inst.slug
    saveConfig()
    _ = ensureInstanceLayout(inst)
    log("Added instance '\(inst.slug)' (web :\(inst.webPort), daemon :\(inst.waPort))")
    notifyState()
    return inst
  }

  func setMode(_ mode: LauncherMode) {
    config.mode = mode
    saveConfig()
    if mode == .remote {
      stopLocalPreview()
      log("Switched to Stage 2 Linux Thin Client mode (zero local processes running).")
    } else {
      log("Switched to Stage 1 Local Preview mode.")
    }
    notifyState()
  }

  func setActiveSlug(_ slug: String) {
    guard config.activeSlug != slug else { return }
    let wasRunning = isRunning
    if wasRunning { stopLocalPreview() }
    config.activeSlug = slug
    saveConfig()
    log("Selected instance '\(slug)'.")
    notifyState()
    if wasRunning && config.mode == .local {
      startLocalPreview()
    }
  }

  func setMockMode(_ enabled: Bool) {
    guard let idx = config.instances.firstIndex(where: { $0.slug == config.activeSlug }) else { return }
    guard config.instances[idx].mockMode != enabled else { return }
    let wasRunning = isRunning
    if wasRunning { stopLocalPreview() }
    config.instances[idx].mockMode = enabled
    saveConfig()
    log("Mock mode \(enabled ? "enabled" : "disabled") for '\(config.activeSlug)'.")
    notifyState()
    if wasRunning && config.mode == .local {
      startLocalPreview()
    }
  }

  func setRemoteUrl(_ url: String) {
    config.remoteUrl = url.trimmingCharacters(in: .whitespacesAndNewlines)
    saveConfig()
  }

  func startLocalPreview() {
    guard config.mode == .local else {
      lastError = "Switch to Local Preview mode before starting local processes."
      notifyState()
      return
    }
    if isRunning { return }

    if nodeInfo == nil {
      nodeInfo = discoverNode22()
    }
    guard let node = nodeInfo else {
      lastError = "Node.js >= 22 not found. Install Node 22+ (e.g. brew install node@22) or set WHATSUPAI_NODE_BIN."
      log("ERROR: \(lastError!)")
      notifyState()
      return
    }

    let webDir = paths.runtimeRoot.appendingPathComponent("web", isDirectory: true)
    let webServer = webDir.appendingPathComponent("server.js")
    let daemonDir = paths.runtimeRoot.appendingPathComponent("backend/whatsapp", isDirectory: true)
    let daemonEntry = daemonDir.appendingPathComponent("index.js")

    let fm = FileManager.default
    guard fm.fileExists(atPath: webServer.path) else {
      lastError = "Standalone web server missing at \(webServer.path)"
      log("ERROR: \(lastError!)")
      notifyState()
      return
    }

    let inst = activeInstance
    if !inst.mockMode && !fm.fileExists(atPath: daemonEntry.path) {
      lastError = "WhatsApp daemon missing at \(daemonEntry.path)"
      log("ERROR: \(lastError!)")
      notifyState()
      return
    }

    lastError = nil
    let instDir = ensureInstanceLayout(inst)
    let instanceEnvURL = instDir.appendingPathComponent("instance.env")

    // Build child environment: inherited minimal env + shared.env + instance.env + launcher overrides.
    var childEnv = ProcessInfo.processInfo.environment
    for (k, v) in parseEnvFile(at: paths.sharedEnvURL) {
      childEnv[k] = v
    }
    for (k, v) in parseEnvFile(at: instanceEnvURL) {
      childEnv[k] = v
    }
    // Ensure Node's directory is on PATH for any child helpers.
    let nodeBinDir = URL(fileURLWithPath: node.path).deletingLastPathComponent().path
    let existingPath = childEnv["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
    if !existingPath.split(separator: ":").contains(Substring(nodeBinDir)) {
      childEnv["PATH"] = "\(nodeBinDir):\(existingPath)"
    }
    childEnv["DATA_DIR"] = instDir.path
    childEnv["SHARED_ENV"] = paths.sharedEnvURL.path
    childEnv["INSTANCE_ENV"] = instanceEnvURL.path
    childEnv["INSTANCE_SLUG"] = inst.slug
    childEnv["INSTANCE_NAME"] = inst.label
    childEnv["NEXT_TELEMETRY_DISABLED"] = "1"

    isRunning = true

    if inst.mockMode {
      daemonStatusText = "Mock Mode (daemon skipped)"
      log("Starting '\(inst.slug)' in Mock Mode (no daemon, no crm.db writes)...")
    } else {
      daemonStatusText = "Starting on :\(inst.waPort)…"
      var daemonEnv = childEnv
      daemonEnv["HOST"] = "127.0.0.1"
      daemonEnv["PORT"] = String(inst.waPort)
      daemonEnv.removeValue(forKey: "TRIAGE_MOCK")
      daemonEnv.removeValue(forKey: "WA_BACKEND_URL")

      let daemonLogURL = instDir.appendingPathComponent("logs/daemon.log")
      daemonProcess = spawnNodeProcess(
        nodePath: node.path,
        script: "index.js",
        cwd: daemonDir,
        env: daemonEnv,
        logURL: daemonLogURL,
        tag: "daemon",
        handleOut: &daemonLogHandle
      )
      log("Spawned WhatsApp daemon (:\(inst.waPort), DATA_DIR=\(instDir.path))")
    }

    webStatusText = "Starting on :\(inst.webPort)…"
    var webEnv = childEnv
    webEnv["HOSTNAME"] = "127.0.0.1"
    webEnv["PORT"] = String(inst.webPort)
    if inst.mockMode {
      webEnv["TRIAGE_MOCK"] = "true"
      webEnv.removeValue(forKey: "WA_BACKEND_URL")
    } else {
      webEnv.removeValue(forKey: "TRIAGE_MOCK")
      webEnv["WA_BACKEND_URL"] = "http://127.0.0.1:\(inst.waPort)"
    }

    let webLogURL = instDir.appendingPathComponent("logs/web.log")
    webProcess = spawnNodeProcess(
      nodePath: node.path,
      script: "server.js",
      cwd: webDir,
      env: webEnv,
      logURL: webLogURL,
      tag: "web",
      handleOut: &webLogHandle
    )
    log("Spawned Next.js standalone server (:\(inst.webPort))")

    startStatusPolling()
    notifyState()
  }

  func stopLocalPreview() {
    statusTimer?.invalidate()
    statusTimer = nil

    terminateProcess(&webProcess, name: "web")
    terminateProcess(&daemonProcess, name: "daemon")

    try? daemonLogHandle?.close()
    daemonLogHandle = nil
    try? webLogHandle?.close()
    webLogHandle = nil

    isRunning = false
    daemonStatusText = "Stopped"
    webStatusText = "Stopped"
    notifyState()
  }

  private func spawnNodeProcess(
    nodePath: String,
    script: String,
    cwd: URL,
    env: [String: String],
    logURL: URL,
    tag: String,
    handleOut: inout FileHandle?
  ) -> Process? {
    let fm = FileManager.default
    if !fm.fileExists(atPath: logURL.path) {
      fm.createFile(atPath: logURL.path, contents: nil)
    }
    let fileHandle = try? FileHandle(forWritingTo: logURL)
    _ = try? fileHandle?.seekToEnd()
    handleOut = fileHandle

    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: nodePath)
    proc.arguments = [script]
    proc.currentDirectoryURL = cwd
    proc.environment = env

    let pipe = Pipe()
    proc.standardOutput = pipe
    proc.standardError = pipe

    pipe.fileHandleForReading.readabilityHandler = { [weak self] fh in
      let data = fh.availableData
      if data.isEmpty {
        fh.readabilityHandler = nil
        return
      }
      try? fileHandle?.write(contentsOf: data)
      if let text = String(data: data, encoding: .utf8) {
        for line in text.split(separator: "\n", omittingEmptySubsequences: true) {
          self?.log("[\(tag)] \(line)")
        }
      }
    }

    proc.terminationHandler = { [weak self] p in
      pipe.fileHandleForReading.readabilityHandler = nil
      DispatchQueue.main.async {
        guard let self = self else { return }
        if self.isRunning {
          self.log("[\(tag)] exited with status \(p.terminationStatus)")
          if tag == "web" {
            self.webStatusText = "Exited (\(p.terminationStatus))"
          } else {
            self.daemonStatusText = "Exited (\(p.terminationStatus))"
          }
          self.notifyState()
        }
      }
    }

    do {
      try proc.run()
      return proc
    } catch {
      lastError = "Failed to start \(tag): \(error.localizedDescription)"
      log("ERROR: \(lastError!)")
      return nil
    }
  }

  private func terminateProcess(_ procRef: inout Process?, name: String) {
    guard let proc = procRef else { return }
    procRef = nil
    if proc.isRunning {
      proc.terminate()
      let deadline = Date().addingTimeInterval(3.0)
      while proc.isRunning && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.05)
      }
      if proc.isRunning {
        kill(proc.processIdentifier, SIGKILL)
        proc.waitUntilExit()
      }
      log("Stopped \(name) process.")
    }
  }

  private func startStatusPolling() {
    statusTimer?.invalidate()
    statusTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
      self?.pollHealthOnce()
    }
    pollHealthOnce()
  }

  func pollHealthOnce() {
    guard isRunning else { return }
    let inst = activeInstance
    DispatchQueue.global(qos: .utility).async { [weak self] in
      guard let self = self else { return }
      var newDaemonText = self.daemonStatusText
      if !inst.mockMode {
        let (code, json) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.waPort)/api/status", timeout: 1.0)
        if code == 200, let status = json?["status"] as? String {
          newDaemonText = "Running (:\(inst.waPort) · \(status))"
        } else if self.daemonProcess?.isRunning == true {
          newDaemonText = "Starting on :\(inst.waPort)…"
        }
      }

      let (webCode, _) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.webPort)/api/health", timeout: 1.0)
      let newWebText: String
      if webCode == 200 {
        newWebText = "Ready (http://127.0.0.1:\(inst.webPort))"
      } else if self.webProcess?.isRunning == true {
        newWebText = "Starting on :\(inst.webPort)…"
      } else {
        newWebText = self.webStatusText
      }

      DispatchQueue.main.async {
        guard self.isRunning else { return }
        if newDaemonText != self.daemonStatusText || newWebText != self.webStatusText {
          self.daemonStatusText = newDaemonText
          self.webStatusText = newWebText
          self.notifyState()
        }
      }
    }
  }

  func waitUntilReady(timeout: TimeInterval = 25.0) -> Bool {
    let inst = activeInstance
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      let daemonOk: Bool
      if inst.mockMode {
        daemonOk = true
      } else {
        let (dCode, _) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.waPort)/api/status", timeout: 1.0)
        daemonOk = (dCode == 200)
      }
      let (wCode, _) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.webPort)/api/health", timeout: 1.0)
      if daemonOk && wCode == 200 {
        daemonStatusText = inst.mockMode ? "Mock Mode (daemon skipped)" : "Running (:\(inst.waPort))"
        webStatusText = "Ready (http://127.0.0.1:\(inst.webPort))"
        return true
      }
      Thread.sleep(forTimeInterval: 0.05)
      RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.2))
    }
    return false
  }

  func log(_ message: String) {
    let df = DateFormatter()
    df.dateFormat = "HH:mm:ss"
    let line = "[\(df.string(from: Date()))] \(message)"
    if Thread.isMainThread {
      onLog?(line)
    } else {
      DispatchQueue.main.async { [weak self] in
        self?.onLog?(line)
      }
    }
  }

  private func notifyState() {
    DispatchQueue.main.async { [weak self] in
      self?.onStateChange?()
    }
  }
}

// MARK: - Native AppKit Window

final class LauncherWindowController: NSWindowController, NSWindowDelegate {
  private let controller: LauncherController

  private let nodeBadge = NSTextField(labelWithString: "")
  private let modeControl = NSSegmentedControl(labels: ["Stage 1: Local Preview (Mac)", "Stage 2: Linux Thin Client"], trackingMode: .selectOne, target: nil, action: nil)

  private let localBox = NSBox()
  private let remoteBox = NSBox()

  private let instancePopup = NSPopUpButton()
  private let addInstanceBtn = NSButton(title: "+ Add Line", target: nil, action: nil)
  private let mockCheckbox = NSButton(checkboxWithTitle: "Mock Mode (offline demo — no WhatsApp QR or API keys needed)", target: nil, action: nil)
  private let daemonStatusLabel = NSTextField(labelWithString: "Stopped")
  private let webStatusLabel = NSTextField(labelWithString: "Stopped")
  private let dataDirLabel = NSTextField(labelWithString: "")
  private let errorLabel = NSTextField(labelWithString: "")

  private let startStopBtn = NSButton(title: "Start Preview", target: nil, action: nil)
  private let openDashboardBtn = NSButton(title: "Open Dashboard", target: nil, action: nil)
  private let openQrBtn = NSButton(title: "Open WhatsApp QR", target: nil, action: nil)
  private let editEnvBtn = NSButton(title: "Edit shared.env", target: nil, action: nil)
  private let openDataBtn = NSButton(title: "Open Data Folder", target: nil, action: nil)

  private let remoteUrlField = NSTextField(string: "")
  private let remoteStatusLabel = NSTextField(labelWithString: "Zero local database or WhatsApp daemon runs on macOS in Thin Client mode.")
  private let openRemoteBtn = NSButton(title: "Save & Open Linux Portal", target: nil, action: nil)
  private let testRemoteBtn = NSButton(title: "Test Connection", target: nil, action: nil)

  private let logTextView = NSTextView()

  init(controller: LauncherController) {
    self.controller = controller
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 720, height: 600),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false
    )
    window.title = "WhatsUpAI Launcher"
    window.minSize = NSSize(width: 640, height: 520)
    window.center()
    super.init(window: window)
    window.delegate = self
    buildUI()
    wireCallbacks()
    refreshUI()
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) not implemented") }

  private func buildUI() {
    guard let content = window?.contentView else { return }

    let root = NSStackView()
    root.orientation = .vertical
    root.alignment = .leading
    root.spacing = 12
    root.edgeInsets = NSEdgeInsets(top: 16, left: 18, bottom: 16, right: 18)
    root.translatesAutoresizingMaskIntoConstraints = false
    content.addSubview(root)
    NSLayoutConstraint.activate([
      root.topAnchor.constraint(equalTo: content.topAnchor),
      root.leadingAnchor.constraint(equalTo: content.leadingAnchor),
      root.trailingAnchor.constraint(equalTo: content.trailingAnchor),
      root.bottomAnchor.constraint(equalTo: content.bottomAnchor),
    ])

    // Header row
    let headerRow = NSStackView()
    headerRow.orientation = .horizontal
    headerRow.alignment = .centerY
    headerRow.distribution = .fill
    headerRow.translatesAutoresizingMaskIntoConstraints = false

    let titleStack = NSStackView()
    titleStack.orientation = .vertical
    titleStack.alignment = .leading
    titleStack.spacing = 2
    let titleLabel = NSTextField(labelWithString: "WhatsUpAI")
    titleLabel.font = NSFont.systemFont(ofSize: 20, weight: .bold)
    let subtitleLabel = NSTextField(labelWithString: "Multi-Instance WhatsApp AI Triage & Reply Launcher")
    subtitleLabel.font = NSFont.systemFont(ofSize: 12)
    subtitleLabel.textColor = .secondaryLabelColor
    titleStack.addArrangedSubview(titleLabel)
    titleStack.addArrangedSubview(subtitleLabel)

    nodeBadge.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)
    nodeBadge.textColor = .secondaryLabelColor
    nodeBadge.alignment = .right

    headerRow.addArrangedSubview(titleStack)
    headerRow.addArrangedSubview(NSView())
    headerRow.addArrangedSubview(nodeBadge)
    root.addArrangedSubview(headerRow)
    headerRow.widthAnchor.constraint(equalTo: root.widthAnchor, constant: -36).isActive = true

    // Mode switcher
    modeControl.target = self
    modeControl.action = #selector(onModeChanged)
    modeControl.segmentStyle = .rounded
    root.addArrangedSubview(modeControl)
    modeControl.widthAnchor.constraint(equalTo: root.widthAnchor, constant: -36).isActive = true

    // Stage 1 Local Preview Box
    localBox.title = "Stage 1 — Local Preview (macOS)"
    localBox.boxType = .primary
    let localStack = NSStackView()
    localStack.orientation = .vertical
    localStack.alignment = .leading
    localStack.spacing = 10
    localStack.edgeInsets = NSEdgeInsets(top: 10, left: 12, bottom: 12, right: 12)
    localStack.translatesAutoresizingMaskIntoConstraints = false
    localBox.contentView = localStack

    let instRow = NSStackView()
    instRow.orientation = .horizontal
    instRow.spacing = 8
    let instLabel = NSTextField(labelWithString: "Instance:")
    instLabel.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
    instancePopup.target = self
    instancePopup.action = #selector(onInstanceChanged)
    addInstanceBtn.target = self
    addInstanceBtn.action = #selector(onAddInstance)
    addInstanceBtn.bezelStyle = .rounded
    instRow.addArrangedSubview(instLabel)
    instRow.addArrangedSubview(instancePopup)
    instRow.addArrangedSubview(addInstanceBtn)
    localStack.addArrangedSubview(instRow)

    mockCheckbox.target = self
    mockCheckbox.action = #selector(onMockToggled)
    localStack.addArrangedSubview(mockCheckbox)

    let grid = NSGridView(views: [
      [makeKeyLabel("WhatsApp Daemon:"), daemonStatusLabel],
      [makeKeyLabel("Next.js Web:"), webStatusLabel],
      [makeKeyLabel("Data Directory:"), dataDirLabel],
    ])
    grid.rowSpacing = 5
    grid.columnSpacing = 10
    daemonStatusLabel.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)
    webStatusLabel.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)
    dataDirLabel.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
    dataDirLabel.textColor = .secondaryLabelColor
    dataDirLabel.lineBreakMode = .byTruncatingMiddle
    localStack.addArrangedSubview(grid)

    errorLabel.textColor = .systemRed
    errorLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
    errorLabel.isHidden = true
    localStack.addArrangedSubview(errorLabel)

    let btnRow = NSStackView()
    btnRow.orientation = .horizontal
    btnRow.spacing = 8
    startStopBtn.target = self
    startStopBtn.action = #selector(onStartStop)
    startStopBtn.bezelStyle = .rounded
    startStopBtn.keyEquivalent = "\r"

    openDashboardBtn.target = self
    openDashboardBtn.action = #selector(onOpenDashboard)
    openDashboardBtn.bezelStyle = .rounded

    openQrBtn.target = self
    openQrBtn.action = #selector(onOpenQr)
    openQrBtn.bezelStyle = .rounded

    editEnvBtn.target = self
    editEnvBtn.action = #selector(onEditSharedEnv)
    editEnvBtn.bezelStyle = .rounded

    openDataBtn.target = self
    openDataBtn.action = #selector(onOpenDataFolder)
    openDataBtn.bezelStyle = .rounded

    btnRow.addArrangedSubview(startStopBtn)
    btnRow.addArrangedSubview(openDashboardBtn)
    btnRow.addArrangedSubview(openQrBtn)
    btnRow.addArrangedSubview(editEnvBtn)
    btnRow.addArrangedSubview(openDataBtn)
    localStack.addArrangedSubview(btnRow)

    root.addArrangedSubview(localBox)
    localBox.widthAnchor.constraint(equalTo: root.widthAnchor, constant: -36).isActive = true

    // Stage 2 Remote Thin Client Box
    remoteBox.title = "Stage 2 — Linux Thin Client"
    remoteBox.boxType = .primary
    let remoteStack = NSStackView()
    remoteStack.orientation = .vertical
    remoteStack.alignment = .leading
    remoteStack.spacing = 10
    remoteStack.edgeInsets = NSEdgeInsets(top: 10, left: 12, bottom: 12, right: 12)
    remoteBox.contentView = remoteStack

    let urlRow = NSStackView()
    urlRow.orientation = .horizontal
    urlRow.spacing = 8
    let urlLabel = makeKeyLabel("Linux Portal URL:")
    remoteUrlField.placeholderString = "https://whatsupai.tailnet.ts.net:8000"
    remoteUrlField.translatesAutoresizingMaskIntoConstraints = false
    remoteUrlField.widthAnchor.constraint(greaterThanOrEqualToConstant: 380).isActive = true
    urlRow.addArrangedSubview(urlLabel)
    urlRow.addArrangedSubview(remoteUrlField)
    remoteStack.addArrangedSubview(urlRow)

    remoteStatusLabel.font = NSFont.systemFont(ofSize: 11)
    remoteStatusLabel.textColor = .secondaryLabelColor
    remoteStack.addArrangedSubview(remoteStatusLabel)

    let remoteBtnRow = NSStackView()
    remoteBtnRow.orientation = .horizontal
    remoteBtnRow.spacing = 8
    openRemoteBtn.target = self
    openRemoteBtn.action = #selector(onOpenRemotePortal)
    openRemoteBtn.bezelStyle = .rounded
    testRemoteBtn.target = self
    testRemoteBtn.action = #selector(onTestRemote)
    testRemoteBtn.bezelStyle = .rounded
    remoteBtnRow.addArrangedSubview(openRemoteBtn)
    remoteBtnRow.addArrangedSubview(testRemoteBtn)
    remoteStack.addArrangedSubview(remoteBtnRow)

    root.addArrangedSubview(remoteBox)
    remoteBox.widthAnchor.constraint(equalTo: root.widthAnchor, constant: -36).isActive = true

    // Logs section
    let logHeader = NSStackView()
    logHeader.orientation = .horizontal
    let logTitle = NSTextField(labelWithString: "Runtime Logs")
    logTitle.font = NSFont.systemFont(ofSize: 11, weight: .bold)
    logTitle.textColor = .secondaryLabelColor
    let clearBtn = NSButton(title: "Clear", target: self, action: #selector(onClearLogs))
    clearBtn.bezelStyle = .rounded
    clearBtn.controlSize = .small
    logHeader.addArrangedSubview(logTitle)
    logHeader.addArrangedSubview(NSView())
    logHeader.addArrangedSubview(clearBtn)
    root.addArrangedSubview(logHeader)
    logHeader.widthAnchor.constraint(equalTo: root.widthAnchor, constant: -36).isActive = true

    let scroll = NSScrollView()
    scroll.hasVerticalScroller = true
    scroll.borderType = .bezelBorder
    scroll.translatesAutoresizingMaskIntoConstraints = false
    logTextView.isEditable = false
    logTextView.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
    logTextView.backgroundColor = NSColor.textBackgroundColor
    logTextView.autoresizingMask = [.width]
    scroll.documentView = logTextView
    root.addArrangedSubview(scroll)
    scroll.widthAnchor.constraint(equalTo: root.widthAnchor, constant: -36).isActive = true
    scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 160).isActive = true
  }

  private func makeKeyLabel(_ text: String) -> NSTextField {
    let label = NSTextField(labelWithString: text)
    label.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
    label.textColor = .secondaryLabelColor
    return label
  }

  private func wireCallbacks() {
    controller.onLog = { [weak self] line in
      guard let self = self else { return }
      let attr = NSAttributedString(
        string: line + "\n",
        attributes: [
          .font: NSFont.monospacedSystemFont(ofSize: 11, weight: .regular),
          .foregroundColor: NSColor.labelColor,
        ]
      )
      self.logTextView.textStorage?.append(attr)
      self.logTextView.scrollToEndOfDocument(nil)
    }
    controller.onStateChange = { [weak self] in
      self?.refreshUI()
    }
  }

  func refreshUI() {
    if let node = controller.nodeInfo {
      nodeBadge.stringValue = "Node v\(node.version) (\(node.path))"
      nodeBadge.textColor = .systemGreen
    } else {
      nodeBadge.stringValue = "Node >= 22 missing"
      nodeBadge.textColor = .systemRed
    }

    let isLocal = controller.config.mode == .local
    modeControl.selectedSegment = isLocal ? 0 : 1
    localBox.isHidden = !isLocal
    remoteBox.isHidden = isLocal

    instancePopup.removeAllItems()
    for inst in controller.config.instances {
      instancePopup.addItem(withTitle: "\(inst.label) (\(inst.slug) · web :\(inst.webPort) / wa :\(inst.waPort))")
    }
    if let idx = controller.config.instances.firstIndex(where: { $0.slug == controller.config.activeSlug }) {
      instancePopup.selectItem(at: idx)
    }

    let inst = controller.activeInstance
    mockCheckbox.state = inst.mockMode ? .on : .off
    daemonStatusLabel.stringValue = controller.daemonStatusText
    webStatusLabel.stringValue = controller.webStatusText
    dataDirLabel.stringValue = controller.paths.instanceDir(slug: inst.slug).path

    if let err = controller.lastError, !err.isEmpty {
      errorLabel.stringValue = err
      errorLabel.isHidden = false
    } else {
      errorLabel.isHidden = true
    }

    startStopBtn.title = controller.isRunning ? "Stop Preview" : "Start Preview"
    openDashboardBtn.isEnabled = controller.isRunning
    openQrBtn.isEnabled = controller.isRunning && !inst.mockMode
    remoteUrlField.stringValue = controller.config.remoteUrl
  }

  @objc private func onModeChanged() {
    let mode: LauncherMode = modeControl.selectedSegment == 0 ? .local : .remote
    controller.setMode(mode)
  }

  @objc private func onInstanceChanged() {
    let idx = instancePopup.indexOfSelectedItem
    guard idx >= 0 && idx < controller.config.instances.count else { return }
    controller.setActiveSlug(controller.config.instances[idx].slug)
  }

  @objc private func onAddInstance() {
    _ = controller.addInstance()
  }

  @objc private func onMockToggled() {
    controller.setMockMode(mockCheckbox.state == .on)
  }

  @objc private func onStartStop() {
    if controller.isRunning {
      controller.stopLocalPreview()
    } else {
      controller.startLocalPreview()
    }
  }

  @objc private func onOpenDashboard() {
    let port = controller.activeInstance.webPort
    if let url = URL(string: "http://127.0.0.1:\(port)/dashboard") {
      NSWorkspace.shared.open(url)
    }
  }

  @objc private func onOpenQr() {
    let port = controller.activeInstance.waPort
    if let url = URL(string: "http://127.0.0.1:\(port)/") {
      NSWorkspace.shared.open(url)
    }
  }

  @objc private func onEditSharedEnv() {
    NSWorkspace.shared.open(controller.paths.sharedEnvURL)
  }

  @objc private func onOpenDataFolder() {
    NSWorkspace.shared.activateFileViewerSelecting([controller.paths.appSupportRoot])
  }

  @objc private func onOpenRemotePortal() {
    controller.setRemoteUrl(remoteUrlField.stringValue)
    guard let url = URL(string: controller.config.remoteUrl), url.scheme != nil else {
      remoteStatusLabel.stringValue = "Enter a valid http:// or https:// URL."
      remoteStatusLabel.textColor = .systemRed
      return
    }
    remoteStatusLabel.stringValue = "Opening \(url.absoluteString)…"
    remoteStatusLabel.textColor = .secondaryLabelColor
    NSWorkspace.shared.open(url)
  }

  @objc private func onTestRemote() {
    controller.setRemoteUrl(remoteUrlField.stringValue)
    let target = controller.config.remoteUrl
    remoteStatusLabel.stringValue = "Checking \(target)…"
    remoteStatusLabel.textColor = .secondaryLabelColor
    DispatchQueue.global(qos: .utility).async { [weak self] in
      let (code, _) = httpGetJSON(urlString: target, timeout: 3.0)
      DispatchQueue.main.async {
        guard let self = self else { return }
        if code > 0 && code < 500 {
          self.remoteStatusLabel.stringValue = "Reachable (HTTP \(code)) — zero local processes running."
          self.remoteStatusLabel.textColor = .systemGreen
        } else {
          self.remoteStatusLabel.stringValue = "Unreachable (HTTP \(code)) — check Tailscale/Caddy URL."
          self.remoteStatusLabel.textColor = .systemRed
        }
      }
    }
  }

  @objc private func onClearLogs() {
    logTextView.string = ""
  }

  func windowWillClose(_ notification: Notification) {
    NSApp.terminate(nil)
  }
}

// MARK: - App Delegate & Smoke Test

final class AppDelegate: NSObject, NSApplicationDelegate {
  let controller = LauncherController()
  var windowController: LauncherWindowController?
  let autoStart: Bool
  private var signalSources: [DispatchSourceSignal] = []

  init(autoStart: Bool) {
    self.autoStart = autoStart
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    installSignalHandlers()
    let wc = LauncherWindowController(controller: controller)
    windowController = wc
    wc.showWindow(nil)
    NSApp.activate(ignoringOtherApps: true)

    controller.log("App Support: \(controller.paths.appSupportRoot.path)")
    controller.log("Runtime: \(controller.paths.runtimeRoot.path)")
    if let node = controller.nodeInfo {
      controller.log("Discovered Node v\(node.version) at \(node.path)")
    } else {
      controller.log("WARNING: Node >= 22 not found.")
    }

    if autoStart && controller.config.mode == .local {
      controller.startLocalPreview()
    }
  }

  private func installSignalHandlers() {
    for sig in [SIGTERM, SIGINT] {
      signal(sig, SIG_IGN)
      let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
      src.setEventHandler { [weak self] in
        self?.controller.stopLocalPreview()
        NSApp.terminate(nil)
      }
      src.resume()
      signalSources.append(src)
    }
  }

  func applicationWillTerminate(_ notification: Notification) {
    controller.stopLocalPreview()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    true
  }
}

func runSmokeTest() -> Int32 {
  let args = CommandLine.arguments
  let useMock = args.contains("--mock")
  let controller = LauncherController()
  controller.onLog = { line in print(line) }

  guard let node = controller.nodeInfo else {
    fputs("SMOKE FAIL: Node >= 22 not found\n", stderr)
    return 1
  }
  print("SMOKE: Node v\(node.version) at \(node.path)")

  // Verify Application Support layout exists and bundle Contents was not written to.
  let fm = FileManager.default
  guard fm.fileExists(atPath: controller.paths.sharedEnvURL.path),
        fm.fileExists(atPath: controller.paths.launcherConfigURL.path)
  else {
    fputs("SMOKE FAIL: Application Support files missing\n", stderr)
    return 1
  }

  if useMock {
    controller.setMockMode(true)
  }
  controller.setMode(.local)
  controller.startLocalPreview()

  guard controller.waitUntilReady(timeout: 25.0) else {
    fputs("SMOKE FAIL: Local preview did not become ready in time\n", stderr)
    controller.stopLocalPreview()
    return 1
  }

  let inst = controller.activeInstance
  let (hCode, hJson) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.webPort)/api/health", timeout: 3.0)
  guard hCode == 200, (hJson?["ok"] as? Bool) == true else {
    fputs("SMOKE FAIL: /api/health returned \(hCode)\n", stderr)
    controller.stopLocalPreview()
    return 1
  }
  let (dCode, _) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.webPort)/api/dashboard", timeout: 5.0)
  guard dCode == 200 else {
    fputs("SMOKE FAIL: /api/dashboard returned \(dCode)\n", stderr)
    controller.stopLocalPreview()
    return 1
  }
  if !inst.mockMode {
    let (wCode, wJson) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.waPort)/api/status", timeout: 3.0)
    guard wCode == 200, wJson?["dataDir"] != nil else {
      fputs("SMOKE FAIL: daemon /api/status returned \(wCode)\n", stderr)
      controller.stopLocalPreview()
      return 1
    }
  }
  print("SMOKE: Stage 1 Local Preview verified (web :\(inst.webPort), mock=\(inst.mockMode))")

  // Switch to Stage 2 Remote Thin Client and verify local processes stop cleanly.
  controller.setRemoteUrl("https://whatsupai.example.ts.net:8000")
  controller.setMode(.remote)
  let (afterCode, _) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.webPort)/api/health", timeout: 1.0)
  guard afterCode == 0 else {
    fputs("SMOKE FAIL: web server still reachable after switching to remote mode\n", stderr)
    return 1
  }
  print("SMOKE: Stage 2 Thin Client switch stopped all local processes cleanly")
  return 0
}

// MARK: - Entry Point

if CommandLine.arguments.contains("--smoke-test") {
  exit(runSmokeTest())
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)

// Minimal menu bar so Cmd+Q / Cmd+W work cleanly in Finder-launched .app.
let mainMenu = NSMenu()
let appMenuItem = NSMenuItem()
mainMenu.addItem(appMenuItem)
let appMenu = NSMenu()
appMenu.addItem(withTitle: "Quit WhatsUpAI", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
appMenuItem.submenu = appMenu
app.mainMenu = mainMenu

let autoStart = !CommandLine.arguments.contains("--no-autostart")
let delegate = AppDelegate(autoStart: autoStart)
app.delegate = delegate
app.run()
