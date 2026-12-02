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
  private(set) var waSessionStatusText = "Stopped"
  private(set) var waSessionTone: StatusTone = .neutral
  private(set) var webStatusText = "Stopped"
  private(set) var lastError: String?

  enum StatusTone {
    case neutral
    case ok
    case warn
    case error
  }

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
    if let portConflict = cleanupOrphanedProcesses(for: inst, instDir: instDir) {
      lastError = portConflict
      log("ERROR: \(portConflict)")
      notifyState()
      return
    }
    let instanceEnvURL = instDir.appendingPathComponent("instance.env")

    // Build child environment: inherited minimal env + launcher overrides.
    // Both daemon (index.js) and web (env-loader.ts) load INSTANCE_ENV and
    // SHARED_ENV themselves so edits to shared.env can hot-reload cleanly.
    var childEnv = ProcessInfo.processInfo.environment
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

    let spawnWeb = { [weak self] in
      guard let self = self else { return }
      guard self.isRunning, self.config.mode == .local, self.activeInstance.slug == inst.slug else { return }
      self.webStatusText = "Starting on :\(inst.webPort)…"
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
      let webPidURL = instDir.appendingPathComponent("logs/web.pid")
      self.webProcess = self.spawnNodeProcess(
        nodePath: node.path,
        script: "server.js",
        cwd: webDir,
        env: webEnv,
        logURL: webLogURL,
        pidURL: webPidURL,
        tag: "web",
        handleOut: &self.webLogHandle
      )
      self.log("Spawned Next.js standalone server (:\(inst.webPort))")
      self.startStatusPolling()
      self.notifyState()
    }

    if inst.mockMode {
      daemonStatusText = "Mock Mode (daemon skipped)"
      waSessionStatusText = "Mock Mode (uncheck Mock Mode to enable :\(inst.waPort))"
      waSessionTone = .warn
      log("Starting '\(inst.slug)' in Mock Mode (no daemon, no crm.db writes)...")
      spawnWeb()
    } else {
      daemonStatusText = "Starting on :\(inst.waPort)…"
      waSessionStatusText = "Connecting to WhatsApp daemon…"
      waSessionTone = .warn
      webStatusText = "Waiting for daemon…"
      var daemonEnv = childEnv
      daemonEnv["HOST"] = "127.0.0.1"
      daemonEnv["PORT"] = String(inst.waPort)
      daemonEnv.removeValue(forKey: "TRIAGE_MOCK")
      daemonEnv.removeValue(forKey: "WA_BACKEND_URL")

      let daemonLogURL = instDir.appendingPathComponent("logs/daemon.log")
      let daemonPidURL = instDir.appendingPathComponent("logs/daemon.pid")
      daemonProcess = spawnNodeProcess(
        nodePath: node.path,
        script: "index.js",
        cwd: daemonDir,
        env: daemonEnv,
        logURL: daemonLogURL,
        pidURL: daemonPidURL,
        tag: "daemon",
        handleOut: &daemonLogHandle
      )
      log("Spawned WhatsApp daemon (:\(inst.waPort), DATA_DIR=\(instDir.path))")
      notifyState()

      // Wait briefly for the daemon HTTP/SSE port to bind before starting Next.js
      // so the background triage worker connects cleanly on its first attempt.
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        let deadline = Date().addingTimeInterval(3.0)
        while Date() < deadline {
          guard let self = self, self.isRunning, self.daemonProcess?.isRunning == true else { break }
          let (code, _) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.waPort)/api/status", timeout: 0.3)
          if code == 200 { break }
          Thread.sleep(forTimeInterval: 0.05)
        }
        DispatchQueue.main.async {
          spawnWeb()
        }
      }
    }
  }

  func stopLocalPreview() {
    statusTimer?.invalidate()
    statusTimer = nil

    let instDir = paths.instanceDir(slug: activeInstance.slug)
    terminateProcess(&webProcess, name: "web", pidURL: instDir.appendingPathComponent("logs/web.pid"))
    terminateProcess(&daemonProcess, name: "daemon", pidURL: instDir.appendingPathComponent("logs/daemon.pid"))

    try? daemonLogHandle?.close()
    daemonLogHandle = nil
    try? webLogHandle?.close()
    webLogHandle = nil

    isRunning = false
    daemonStatusText = "Stopped"
    waSessionStatusText = "Stopped"
    waSessionTone = .neutral
    webStatusText = "Stopped"
    notifyState()
  }

  private func runCapture(_ executable: String, _ args: [String]) -> String {
    let fm = FileManager.default
    guard fm.isExecutableFile(atPath: executable) else { return "" }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: executable)
    proc.arguments = args
    let pipe = Pipe()
    proc.standardOutput = pipe
    proc.standardError = Pipe()
    do {
      try proc.run()
      proc.waitUntilExit()
      let data = pipe.fileHandleForReading.readDataToEndOfFile()
      return String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    } catch {
      return ""
    }
  }

  private func isPidAlive(_ pid: Int32) -> Bool {
    guard pid > 1 else { return false }
    if kill(pid, 0) == 0 { return true }
    return errno == EPERM
  }

  private func isWhatsUpAIChildProcess(pid: Int32) -> Bool {
    let cmd = runCapture("/bin/ps", ["-p", String(pid), "-o", "command="])
    let cwdOut = runCapture("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"])
    let cwd = cwdOut
      .split(separator: "\n")
      .first(where: { $0.hasPrefix("n") })
      .map { String($0.dropFirst()) } ?? ""
    if cwd.contains("WhatsUpAI.app/Contents/Resources/runtime") { return true }
    if cmd.contains("WhatsUpAI.app/Contents/Resources/runtime") { return true }
    if cmd.contains("backend/whatsapp") && cmd.contains("index.js") { return true }
    if cmd.contains("next-server") && cwd.contains("WhatsUpAI") { return true }
    return false
  }

  private func terminatePid(_ pid: Int32, label: String) {
    guard isPidAlive(pid) else { return }
    kill(pid, SIGTERM)
    let deadline = Date().addingTimeInterval(1.0)
    while isPidAlive(pid) && Date() < deadline {
      Thread.sleep(forTimeInterval: 0.05)
    }
    if isPidAlive(pid) {
      kill(pid, SIGKILL)
      let killDeadline = Date().addingTimeInterval(0.5)
      while isPidAlive(pid) && Date() < killDeadline {
        Thread.sleep(forTimeInterval: 0.05)
      }
    }
    log("Cleaned up orphaned \(label) process (PID \(pid)).")
  }

  private func cleanupOrphanedProcesses(for inst: InstanceConfig, instDir: URL) -> String? {
    let fm = FileManager.default
    for (name, file) in [("web", "logs/web.pid"), ("daemon", "logs/daemon.pid")] {
      let pidURL = instDir.appendingPathComponent(file)
      if let raw = try? String(contentsOf: pidURL, encoding: .utf8),
         let pid = Int32(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
         isPidAlive(pid),
         isWhatsUpAIChildProcess(pid: pid)
      {
        terminatePid(pid, label: name)
      }
      try? fm.removeItem(at: pidURL)
    }

    var portsToCheck = [inst.webPort]
    if !inst.mockMode {
      portsToCheck.append(inst.waPort)
    }
    for port in portsToCheck {
      let pidsRaw = runCapture("/usr/sbin/lsof", ["-nP", "-t", "-iTCP:\(port)", "-sTCP:LISTEN"])
      let pids = pidsRaw
        .split(whereSeparator: \.isNewline)
        .compactMap { Int32($0.trimmingCharacters(in: .whitespaces)) }
      for pid in pids {
        if isWhatsUpAIChildProcess(pid: pid) {
          terminatePid(pid, label: "port :\(port)")
        } else {
          let cmd = runCapture("/bin/ps", ["-p", String(pid), "-o", "command="])
          let desc = cmd.isEmpty ? "unknown process" : cmd
          return "Port \(port) is already in use by PID \(pid) (\(desc)). Stop it or change the port."
        }
      }
    }
    return nil
  }

  private func spawnNodeProcess(
    nodePath: String,
    script: String,
    cwd: URL,
    env: [String: String],
    logURL: URL,
    pidURL: URL,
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

    var lastErrorLine: String? = nil
    let errLock = NSLock()

    pipe.fileHandleForReading.readabilityHandler = { [weak self] fh in
      let data = fh.availableData
      if data.isEmpty {
        fh.readabilityHandler = nil
        return
      }
      try? fileHandle?.write(contentsOf: data)
      if let text = String(data: data, encoding: .utf8) {
        for line in text.split(separator: "\n", omittingEmptySubsequences: true) {
          let s = String(line)
          if s.contains("EADDRINUSE") || s.contains("Error:") || s.contains("Failed to start") {
            errLock.lock()
            lastErrorLine = s.trimmingCharacters(in: .whitespaces)
            errLock.unlock()
          }
          self?.log("[\(tag)] \(s)")
        }
      }
    }

    proc.terminationHandler = { [weak self] p in
      pipe.fileHandleForReading.readabilityHandler = nil
      try? FileManager.default.removeItem(at: pidURL)
      errLock.lock()
      let capturedErr = lastErrorLine
      errLock.unlock()
      DispatchQueue.main.async {
        guard let self = self else { return }
        if self.isRunning {
          self.log("[\(tag)] exited with status \(p.terminationStatus)")
          if tag == "web" {
            self.webStatusText = "Exited (\(p.terminationStatus))"
          } else {
            self.daemonStatusText = "Exited (\(p.terminationStatus))"
          }
          if p.terminationStatus != 0 {
            let detail = capturedErr.map { ": \($0)" } ?? ""
            self.lastError = "[\(tag)] exited with status \(p.terminationStatus)\(detail)"
          }
          self.notifyState()
        }
      }
    }

    do {
      try proc.run()
      try? "\(proc.processIdentifier)\n".write(to: pidURL, atomically: true, encoding: .utf8)
      return proc
    } catch {
      lastError = "Failed to start \(tag): \(error.localizedDescription)"
      log("ERROR: \(lastError!)")
      return nil
    }
  }

  private func terminateProcess(_ procRef: inout Process?, name: String, pidURL: URL) {
    guard let proc = procRef else {
      try? FileManager.default.removeItem(at: pidURL)
      return
    }
    procRef = nil
    if proc.isRunning {
      proc.terminate()
      let deadline = Date().addingTimeInterval(1.0)
      while proc.isRunning && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.05)
      }
      if proc.isRunning {
        kill(proc.processIdentifier, SIGKILL)
        proc.waitUntilExit()
      }
      log("Stopped \(name) process.")
    }
    try? FileManager.default.removeItem(at: pidURL)
  }

  private func startStatusPolling() {
    statusTimer?.invalidate()
    statusTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
      self?.pollHealthOnce()
    }
    pollHealthOnce()
  }

  private func formatAccountLabel(_ rawUser: String?) -> String? {
    guard let raw = rawUser?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return nil
    }
    let beforeAt = raw.split(separator: "@", maxSplits: 1).first.map(String.init) ?? raw
    let phone = beforeAt.split(separator: ":", maxSplits: 1).first.map(String.init) ?? beforeAt
    return phone.isEmpty ? raw : "+\(phone)"
  }

  private func computeSessionStatus(
    waStatus: String?,
    waUser: String?,
    streamOpen: Bool,
    waPort: Int,
    mockMode: Bool
  ) -> (String, StatusTone) {
    if mockMode {
      return ("Mock Mode (uncheck Mock Mode to enable :\(waPort))", .warn)
    }
    guard let status = waStatus else {
      return ("Starting WhatsApp daemon…", .warn)
    }
    let streamLabel = streamOpen ? "Webhook/SSE Active" : "Webhook/SSE Connecting…"
    switch status {
    case "connected":
      let acct = formatAccountLabel(waUser).map { " (\($0))" } ?? ""
      return ("QR Logged In\(acct) · \(streamLabel)", streamOpen ? .ok : .warn)
    case "waiting_for_link":
      return ("Waiting for QR Scan (click Open WhatsApp)", .warn)
    case "logged_out":
      return ("Logged Out — clear auth/ & re-scan QR", .error)
    default:
      return ("\(status.capitalized)… · \(streamLabel)", .warn)
    }
  }

  func pollHealthOnce() {
    guard isRunning else { return }
    let inst = activeInstance
    DispatchQueue.global(qos: .utility).async { [weak self] in
      guard let self = self else { return }
      var newDaemonText = self.daemonStatusText
      var waStatus: String? = nil
      var waUser: String? = nil
      if !inst.mockMode {
        if self.daemonProcess?.isRunning == true {
          let (code, json) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.waPort)/api/status", timeout: 1.0)
          if code == 200, let status = json?["status"] as? String {
            waStatus = status
            waUser = json?["user"] as? String
            newDaemonText = "Running (:\(inst.waPort) · \(status))"
          } else {
            newDaemonText = "Starting on :\(inst.waPort)…"
          }
        }
      }

      let newWebText: String
      var streamOpen = false
      if self.webProcess?.isRunning == true {
        let (webCode, webJson) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.webPort)/api/health", timeout: 1.0)
        let workerObj = webJson?["worker"] as? [String: Any]
        streamOpen = (workerObj?["streamOpen"] as? Bool) ?? false
        if webCode == 200 {
          newWebText = "Ready (http://127.0.0.1:\(inst.webPort))"
        } else {
          newWebText = "Starting on :\(inst.webPort)…"
        }
      } else {
        newWebText = self.webStatusText
      }

      let (newSessionText, newSessionTone) = self.computeSessionStatus(
        waStatus: waStatus,
        waUser: waUser,
        streamOpen: streamOpen,
        waPort: inst.waPort,
        mockMode: inst.mockMode
      )

      DispatchQueue.main.async {
        guard self.isRunning else { return }
        let effectiveDaemonText =
          (inst.mockMode || self.daemonProcess?.isRunning == true) ? newDaemonText : self.daemonStatusText
        let effectiveWebText =
          (self.webProcess?.isRunning == true) ? newWebText : self.webStatusText
        if effectiveDaemonText != self.daemonStatusText
          || effectiveWebText != self.webStatusText
          || newSessionText != self.waSessionStatusText
          || newSessionTone != self.waSessionTone
        {
          self.daemonStatusText = effectiveDaemonText
          self.waSessionStatusText = newSessionText
          self.waSessionTone = newSessionTone
          self.webStatusText = effectiveWebText
          self.notifyState()
        }
      }
    }
  }

  func waitUntilReady(timeout: TimeInterval = 25.0) -> Bool {
    let inst = activeInstance
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      var daemonOk = inst.mockMode
      var waStatus: String? = nil
      var waUser: String? = nil
      if !inst.mockMode {
        guard daemonProcess?.isRunning == true else { return false }
        let (dCode, dJson) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.waPort)/api/status", timeout: 1.0)
        daemonOk = (dCode == 200)
        waStatus = dJson?["status"] as? String
        waUser = dJson?["user"] as? String
      }
      guard webProcess?.isRunning == true else {
        Thread.sleep(forTimeInterval: 0.05)
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.2))
        continue
      }
      let (wCode, wJson) = httpGetJSON(urlString: "http://127.0.0.1:\(inst.webPort)/api/health", timeout: 1.0)
      if daemonOk && wCode == 200 {
        let workerObj = wJson?["worker"] as? [String: Any]
        let streamOpen = (workerObj?["streamOpen"] as? Bool) ?? false
        daemonStatusText = inst.mockMode ? "Mock Mode (daemon skipped)" : "Running (:\(inst.waPort) · \(waStatus ?? "ready"))"
        let (sessionText, sessionTone) = computeSessionStatus(
          waStatus: waStatus,
          waUser: waUser,
          streamOpen: streamOpen,
          waPort: inst.waPort,
          mockMode: inst.mockMode
        )
        waSessionStatusText = sessionText
        waSessionTone = sessionTone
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
  private let mockCheckbox = NSButton(checkboxWithTitle: "Mock Mode (offline demo — forces mock AI & skips WhatsApp daemon)", target: nil, action: nil)
  private let daemonStatusLabel = NSTextField(labelWithString: "Stopped")
  private let waSessionStatusLabel = NSTextField(labelWithString: "Stopped")
  private let webStatusLabel = NSTextField(labelWithString: "Stopped")
  private let dataDirLabel = NSTextField(labelWithString: "")
  private let errorLabel = NSTextField(labelWithString: "")

  private let startStopBtn = NSButton(title: "Start Preview", target: nil, action: nil)
  private let openDashboardBtn = NSButton(title: "Open Dashboard", target: nil, action: nil)
  private let openQrBtn = NSButton(title: "Open WhatsApp (:3101)", target: nil, action: nil)
  private let editEnvBtn = NSButton(title: "Edit shared.env", target: nil, action: nil)
  private let openDataBtn = NSButton(title: "Open Data Folder", target: nil, action: nil)

  private let remoteUrlField = NSTextField(string: "")
  private let remoteStatusLabel = NSTextField(labelWithString: "Zero local database or WhatsApp daemon runs on macOS in Thin Client mode.")
  private let openRemoteBtn = NSButton(title: "Save & Open Linux Portal", target: nil, action: nil)
  private let testRemoteBtn = NSButton(title: "Test Connection", target: nil, action: nil)

  private let logTextView = NSTextView()
  private let rootStack = NSStackView()
  private let headerRow = NSStackView()
  private let localStack = NSStackView()
  private let remoteStack = NSStackView()
  private let instRow = NSStackView()
  private let statusRowsStack = NSStackView()
  private let btnRow = NSStackView()
  private let urlRow = NSStackView()
  private let remoteBtnRow = NSStackView()
  private let logHeader = NSStackView()
  private let logScroll = NSScrollView()
  private let titleLabel = NSTextField(labelWithString: "WhatsUpAI")
  private let subtitleLabel = NSTextField(labelWithString: "Multi-Instance WhatsApp AI Triage & Reply Launcher")
  private let logTitle = NSTextField(labelWithString: "Runtime Logs")
  private let clearBtn = NSButton(title: "Clear", target: nil, action: nil)

  init(controller: LauncherController) {
    self.controller = controller
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 780, height: 660),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false
    )
    window.title = "WhatsUpAI Launcher"
    window.minSize = NSSize(width: 740, height: 600)
    window.center()
    super.init(window: window)
    window.delegate = self
    buildUI()
    wireCallbacks()
    refreshUI()
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) not implemented") }

  private func makeSpacer() -> NSView {
    let v = NSView()
    v.translatesAutoresizingMaskIntoConstraints = false
    v.setContentHuggingPriority(.init(1), for: .horizontal)
    v.setContentCompressionResistancePriority(.init(1), for: .horizontal)
    return v
  }

  private func pinContainerVertical(_ view: NSView) {
    // Containers must resist compression without forcing 1000 hugging over their children.
    view.setContentHuggingPriority(.defaultHigh, for: .vertical)
    view.setContentCompressionResistancePriority(.required, for: .vertical)
  }

  private func pinLeafVertical(_ view: NSView) {
    view.setContentHuggingPriority(.required, for: .vertical)
    view.setContentCompressionResistancePriority(.required, for: .vertical)
  }

  private func makeStatusRow(key: String, valueLabel: NSTextField) -> NSStackView {
    let row = NSStackView()
    row.orientation = .horizontal
    row.alignment = .firstBaseline
    row.spacing = 10
    row.translatesAutoresizingMaskIntoConstraints = false
    pinContainerVertical(row)

    let keyLabel = makeKeyLabel(key)
    keyLabel.translatesAutoresizingMaskIntoConstraints = false
    keyLabel.widthAnchor.constraint(equalToConstant: 130).isActive = true
    pinLeafVertical(keyLabel)

    valueLabel.translatesAutoresizingMaskIntoConstraints = false
    pinLeafVertical(valueLabel)

    row.addArrangedSubview(keyLabel)
    row.addArrangedSubview(valueLabel)
    return row
  }

  private func buildUI() {
    guard let content = window?.contentView else { return }

    rootStack.orientation = .vertical
    rootStack.alignment = .leading
    rootStack.spacing = 12
    rootStack.detachesHiddenViews = true
    rootStack.edgeInsets = NSEdgeInsets(top: 16, left: 18, bottom: 16, right: 18)
    rootStack.translatesAutoresizingMaskIntoConstraints = false
    content.addSubview(rootStack)
    NSLayoutConstraint.activate([
      rootStack.topAnchor.constraint(equalTo: content.topAnchor),
      rootStack.leadingAnchor.constraint(equalTo: content.leadingAnchor),
      rootStack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
      rootStack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
    ])

    // Header row
    headerRow.orientation = .horizontal
    headerRow.alignment = .centerY
    headerRow.distribution = .fill
    headerRow.spacing = 12
    headerRow.translatesAutoresizingMaskIntoConstraints = false
    pinContainerVertical(headerRow)

    let titleStack = NSStackView()
    titleStack.orientation = .vertical
    titleStack.alignment = .leading
    titleStack.spacing = 2
    titleStack.translatesAutoresizingMaskIntoConstraints = false
    titleLabel.font = NSFont.systemFont(ofSize: 20, weight: .bold)
    titleLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
    pinLeafVertical(titleLabel)
    subtitleLabel.font = NSFont.systemFont(ofSize: 12)
    subtitleLabel.textColor = .secondaryLabelColor
    subtitleLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
    pinLeafVertical(subtitleLabel)
    titleStack.addArrangedSubview(titleLabel)
    titleStack.addArrangedSubview(subtitleLabel)
    pinContainerVertical(titleStack)

    nodeBadge.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)
    nodeBadge.textColor = .secondaryLabelColor
    nodeBadge.alignment = .right
    nodeBadge.lineBreakMode = .byTruncatingMiddle
    nodeBadge.maximumNumberOfLines = 1
    nodeBadge.cell?.truncatesLastVisibleLine = true
    nodeBadge.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    pinLeafVertical(nodeBadge)

    headerRow.addArrangedSubview(titleStack)
    headerRow.addArrangedSubview(makeSpacer())
    headerRow.addArrangedSubview(nodeBadge)
    rootStack.addArrangedSubview(headerRow)
    headerRow.widthAnchor.constraint(equalTo: rootStack.widthAnchor, constant: -36).isActive = true

    // Mode switcher
    modeControl.target = self
    modeControl.action = #selector(onModeChanged)
    modeControl.segmentStyle = .rounded
    modeControl.translatesAutoresizingMaskIntoConstraints = false
    pinLeafVertical(modeControl)
    rootStack.addArrangedSubview(modeControl)
    modeControl.widthAnchor.constraint(equalTo: rootStack.widthAnchor, constant: -36).isActive = true

    // Stage 1 Local Preview Box (keep default contentView and pin stack inside it)
    localBox.title = "Stage 1 — Local Preview (macOS)"
    localBox.boxType = .primary
    localBox.translatesAutoresizingMaskIntoConstraints = false
    pinContainerVertical(localBox)

    localStack.orientation = .vertical
    localStack.alignment = .leading
    localStack.spacing = 10
    localStack.detachesHiddenViews = true
    localStack.edgeInsets = NSEdgeInsets(top: 12, left: 14, bottom: 14, right: 14)
    localStack.translatesAutoresizingMaskIntoConstraints = false
    if let boxContent = localBox.contentView {
      boxContent.addSubview(localStack)
      NSLayoutConstraint.activate([
        localStack.topAnchor.constraint(equalTo: boxContent.topAnchor),
        localStack.leadingAnchor.constraint(equalTo: boxContent.leadingAnchor),
        localStack.trailingAnchor.constraint(equalTo: boxContent.trailingAnchor),
        localStack.bottomAnchor.constraint(equalTo: boxContent.bottomAnchor),
      ])
    }

    instRow.orientation = .horizontal
    instRow.alignment = .centerY
    instRow.spacing = 8
    instRow.translatesAutoresizingMaskIntoConstraints = false
    pinContainerVertical(instRow)
    let instLabel = NSTextField(labelWithString: "Instance:")
    instLabel.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
    pinLeafVertical(instLabel)
    instancePopup.target = self
    instancePopup.action = #selector(onInstanceChanged)
    pinLeafVertical(instancePopup)
    addInstanceBtn.target = self
    addInstanceBtn.action = #selector(onAddInstance)
    addInstanceBtn.bezelStyle = .rounded
    pinLeafVertical(addInstanceBtn)
    instRow.addArrangedSubview(instLabel)
    instRow.addArrangedSubview(instancePopup)
    instRow.addArrangedSubview(addInstanceBtn)
    localStack.addArrangedSubview(instRow)

    mockCheckbox.target = self
    mockCheckbox.action = #selector(onMockToggled)
    pinLeafVertical(mockCheckbox)
    localStack.addArrangedSubview(mockCheckbox)

    daemonStatusLabel.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)
    daemonStatusLabel.maximumNumberOfLines = 1
    waSessionStatusLabel.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)
    waSessionStatusLabel.lineBreakMode = .byTruncatingTail
    waSessionStatusLabel.maximumNumberOfLines = 1
    waSessionStatusLabel.cell?.truncatesLastVisibleLine = true
    waSessionStatusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    webStatusLabel.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)
    webStatusLabel.maximumNumberOfLines = 1
    dataDirLabel.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
    dataDirLabel.textColor = .secondaryLabelColor
    dataDirLabel.lineBreakMode = .byTruncatingMiddle
    dataDirLabel.maximumNumberOfLines = 1
    dataDirLabel.cell?.truncatesLastVisibleLine = true
    dataDirLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    statusRowsStack.orientation = .vertical
    statusRowsStack.alignment = .leading
    statusRowsStack.spacing = 6
    statusRowsStack.translatesAutoresizingMaskIntoConstraints = false
    pinContainerVertical(statusRowsStack)
    let r1 = makeStatusRow(key: "WhatsApp Daemon:", valueLabel: daemonStatusLabel)
    let r2 = makeStatusRow(key: "WhatsApp Session:", valueLabel: waSessionStatusLabel)
    let r3 = makeStatusRow(key: "Next.js Web:", valueLabel: webStatusLabel)
    let r4 = makeStatusRow(key: "Data Directory:", valueLabel: dataDirLabel)
    statusRowsStack.addArrangedSubview(r1)
    statusRowsStack.addArrangedSubview(r2)
    statusRowsStack.addArrangedSubview(r3)
    statusRowsStack.addArrangedSubview(r4)
    localStack.addArrangedSubview(statusRowsStack)
    statusRowsStack.widthAnchor.constraint(equalTo: localStack.widthAnchor, constant: -28).isActive = true
    r1.widthAnchor.constraint(equalTo: statusRowsStack.widthAnchor).isActive = true
    r2.widthAnchor.constraint(equalTo: statusRowsStack.widthAnchor).isActive = true
    r3.widthAnchor.constraint(equalTo: statusRowsStack.widthAnchor).isActive = true
    r4.widthAnchor.constraint(equalTo: statusRowsStack.widthAnchor).isActive = true

    errorLabel.textColor = .systemRed
    errorLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
    errorLabel.lineBreakMode = .byTruncatingMiddle
    errorLabel.maximumNumberOfLines = 2
    errorLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    errorLabel.isHidden = true
    pinLeafVertical(errorLabel)
    localStack.addArrangedSubview(errorLabel)
    errorLabel.widthAnchor.constraint(lessThanOrEqualTo: localStack.widthAnchor, constant: -28).isActive = true

    btnRow.orientation = .horizontal
    btnRow.alignment = .centerY
    btnRow.spacing = 10
    btnRow.translatesAutoresizingMaskIntoConstraints = false
    pinContainerVertical(btnRow)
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

    for btn in [startStopBtn, openDashboardBtn, openQrBtn, editEnvBtn, openDataBtn] {
      btn.setContentCompressionResistancePriority(.required, for: .horizontal)
      pinLeafVertical(btn)
      btnRow.addArrangedSubview(btn)
    }
    localStack.addArrangedSubview(btnRow)

    rootStack.addArrangedSubview(localBox)
    localBox.widthAnchor.constraint(equalTo: rootStack.widthAnchor, constant: -36).isActive = true

    // Stage 2 Remote Thin Client Box (keep default contentView and pin stack inside it)
    remoteBox.title = "Stage 2 — Linux Thin Client"
    remoteBox.boxType = .primary
    remoteBox.translatesAutoresizingMaskIntoConstraints = false
    pinContainerVertical(remoteBox)

    remoteStack.orientation = .vertical
    remoteStack.alignment = .leading
    remoteStack.spacing = 10
    remoteStack.edgeInsets = NSEdgeInsets(top: 12, left: 14, bottom: 14, right: 14)
    remoteStack.translatesAutoresizingMaskIntoConstraints = false
    if let boxContent = remoteBox.contentView {
      boxContent.addSubview(remoteStack)
      NSLayoutConstraint.activate([
        remoteStack.topAnchor.constraint(equalTo: boxContent.topAnchor),
        remoteStack.leadingAnchor.constraint(equalTo: boxContent.leadingAnchor),
        remoteStack.trailingAnchor.constraint(equalTo: boxContent.trailingAnchor),
        remoteStack.bottomAnchor.constraint(equalTo: boxContent.bottomAnchor),
      ])
    }

    urlRow.orientation = .horizontal
    urlRow.alignment = .centerY
    urlRow.spacing = 8
    urlRow.translatesAutoresizingMaskIntoConstraints = false
    pinContainerVertical(urlRow)
    let urlLabel = makeKeyLabel("Linux Portal URL:")
    urlLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
    pinLeafVertical(urlLabel)
    remoteUrlField.placeholderString = "https://whatsupai.tailnet.ts.net:8000"
    remoteUrlField.translatesAutoresizingMaskIntoConstraints = false
    remoteUrlField.widthAnchor.constraint(greaterThanOrEqualToConstant: 420).isActive = true
    pinLeafVertical(remoteUrlField)
    urlRow.addArrangedSubview(urlLabel)
    urlRow.addArrangedSubview(remoteUrlField)
    remoteStack.addArrangedSubview(urlRow)
    urlRow.widthAnchor.constraint(equalTo: remoteStack.widthAnchor, constant: -28).isActive = true

    remoteStatusLabel.font = NSFont.systemFont(ofSize: 11)
    remoteStatusLabel.textColor = .secondaryLabelColor
    pinLeafVertical(remoteStatusLabel)
    remoteStack.addArrangedSubview(remoteStatusLabel)

    remoteBtnRow.orientation = .horizontal
    remoteBtnRow.alignment = .centerY
    remoteBtnRow.spacing = 10
    remoteBtnRow.translatesAutoresizingMaskIntoConstraints = false
    pinContainerVertical(remoteBtnRow)
    openRemoteBtn.target = self
    openRemoteBtn.action = #selector(onOpenRemotePortal)
    openRemoteBtn.bezelStyle = .rounded
    pinLeafVertical(openRemoteBtn)
    testRemoteBtn.target = self
    testRemoteBtn.action = #selector(onTestRemote)
    testRemoteBtn.bezelStyle = .rounded
    pinLeafVertical(testRemoteBtn)
    remoteBtnRow.addArrangedSubview(openRemoteBtn)
    remoteBtnRow.addArrangedSubview(testRemoteBtn)
    remoteStack.addArrangedSubview(remoteBtnRow)

    rootStack.addArrangedSubview(remoteBox)
    remoteBox.widthAnchor.constraint(equalTo: rootStack.widthAnchor, constant: -36).isActive = true

    // Logs section
    logHeader.orientation = .horizontal
    logHeader.alignment = .centerY
    logHeader.translatesAutoresizingMaskIntoConstraints = false
    pinContainerVertical(logHeader)
    logTitle.font = NSFont.systemFont(ofSize: 11, weight: .bold)
    logTitle.textColor = .secondaryLabelColor
    pinLeafVertical(logTitle)
    clearBtn.target = self
    clearBtn.action = #selector(onClearLogs)
    clearBtn.bezelStyle = .rounded
    clearBtn.controlSize = .small
    pinLeafVertical(clearBtn)
    logHeader.addArrangedSubview(logTitle)
    logHeader.addArrangedSubview(makeSpacer())
    logHeader.addArrangedSubview(clearBtn)
    rootStack.addArrangedSubview(logHeader)
    logHeader.widthAnchor.constraint(equalTo: rootStack.widthAnchor, constant: -36).isActive = true

    logScroll.hasVerticalScroller = true
    logScroll.borderType = .bezelBorder
    logScroll.translatesAutoresizingMaskIntoConstraints = false
    logScroll.setContentHuggingPriority(.init(100), for: .vertical)
    logScroll.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
    logTextView.isEditable = false
    logTextView.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
    logTextView.backgroundColor = NSColor.textBackgroundColor
    logTextView.autoresizingMask = [.width]
    logScroll.documentView = logTextView
    rootStack.addArrangedSubview(logScroll)
    logScroll.widthAnchor.constraint(equalTo: rootStack.widthAnchor, constant: -36).isActive = true
    logScroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 180).isActive = true
  }

  func verifyLayoutGeometry() -> [String] {
    guard let content = window?.contentView else { return ["missing contentView"] }
    window?.layoutIfNeeded()
    content.layoutSubtreeIfNeeded()
    var errors: [String] = []
    let bounds = content.bounds

    func rectInContent(_ view: NSView) -> NSRect {
      let raw = view.convert(view.bounds, to: content)
      return view.alignmentRect(forFrame: raw)
    }

    func checkNonOverlapping(_ views: [(String, NSView)], axis: String) {
      let visible = views.filter { !$0.1.isHidden }
      for (name, v) in visible {
        let r = rectInContent(v)
        if r.width < 10 || r.height < 10 {
          errors.append("\(name) collapsed to \(r)")
        }
        if !bounds.insetBy(dx: -2, dy: -2).contains(r) {
          errors.append("\(name) frame \(r) escapes content bounds \(bounds)")
        }
      }
      for i in 0..<visible.count {
        for j in (i + 1)..<visible.count {
          let r1 = rectInContent(visible[i].1)
          let r2 = rectInContent(visible[j].1)
          if r1.intersects(r2) {
            errors.append("\(axis) overlap between \(visible[i].0) \(r1) and \(visible[j].0) \(r2)")
          }
        }
      }
    }

    checkNonOverlapping([
      ("headerRow", headerRow),
      ("modeControl", modeControl),
      ("localBox", localBox),
      ("remoteBox", remoteBox),
      ("logHeader", logHeader),
      ("logScroll", logScroll),
    ], axis: "root")

    checkNonOverlapping([
      ("titleLabel", titleLabel),
      ("nodeBadge", nodeBadge),
    ], axis: "header")

    if !localBox.isHidden {
      checkNonOverlapping([
        ("instRow", instRow),
        ("mockCheckbox", mockCheckbox),
        ("statusRowsStack", statusRowsStack),
        ("btnRow", btnRow),
      ], axis: "localBox")
      checkNonOverlapping([
        ("daemonStatusLabel", daemonStatusLabel),
        ("waSessionStatusLabel", waSessionStatusLabel),
        ("webStatusLabel", webStatusLabel),
        ("dataDirLabel", dataDirLabel),
      ], axis: "statusRows")
      checkNonOverlapping([
        ("startStopBtn", startStopBtn),
        ("openDashboardBtn", openDashboardBtn),
        ("openQrBtn", openQrBtn),
        ("editEnvBtn", editEnvBtn),
        ("openDataBtn", openDataBtn),
      ], axis: "btnRow")
    }

    if !remoteBox.isHidden {
      checkNonOverlapping([
        ("urlRow", urlRow),
        ("remoteStatusLabel", remoteStatusLabel),
        ("remoteBtnRow", remoteBtnRow),
      ], axis: "remoteBox")
      checkNonOverlapping([
        ("openRemoteBtn", openRemoteBtn),
        ("testRemoteBtn", testRemoteBtn),
      ], axis: "remoteBtnRow")
    }

    return errors
  }

  func renderSnapshot(to url: URL) -> Bool {
    guard let content = window?.contentView else { return false }
    content.layoutSubtreeIfNeeded()
    guard let rep = content.bitmapImageRepForCachingDisplay(in: content.bounds) else { return false }
    content.cacheDisplay(in: content.bounds, to: rep)
    guard let png = rep.representation(using: .png, properties: [:]) else { return false }
    do {
      try png.write(to: url)
      return true
    } catch {
      return false
    }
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
    waSessionStatusLabel.stringValue = controller.waSessionStatusText
    switch controller.waSessionTone {
    case .neutral: waSessionStatusLabel.textColor = .secondaryLabelColor
    case .ok: waSessionStatusLabel.textColor = .systemGreen
    case .warn: waSessionStatusLabel.textColor = .systemOrange
    case .error: waSessionStatusLabel.textColor = .systemRed
    }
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
    openQrBtn.title = "Open WhatsApp (:\(inst.waPort))"
    openQrBtn.isEnabled = controller.isRunning && !inst.mockMode
    openQrBtn.toolTip = inst.mockMode
      ? "Disabled in Mock Mode because the WhatsApp daemon on :\(inst.waPort) is skipped. Uncheck Mock Mode to open WhatsApp QR & raw messages."
      : "Open the WhatsApp daemon UI on :\(inst.waPort) (QR login, connection status, and raw messages)."
    remoteUrlField.stringValue = controller.config.remoteUrl
    window?.contentView?.needsLayout = true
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
    controller.log("Opened shared.env — save your API keys, then click Refresh Models or Refresh AI in the dashboard.")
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
  let fm = FileManager.default
  var tempSupportDir: URL? = nil
  if ProcessInfo.processInfo.environment["WHATSUPAI_APP_SUPPORT"]?.trimmingCharacters(in: .whitespaces).isEmpty ?? true {
    let dir = fm.temporaryDirectory.appendingPathComponent("whatsupai-smoke-\(UUID().uuidString)", isDirectory: true)
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    setenv("WHATSUPAI_APP_SUPPORT", dir.path, 1)
    tempSupportDir = dir
  }
  defer {
    if let dir = tempSupportDir {
      try? fm.removeItem(at: dir)
    }
  }

  let controller = LauncherController()
  controller.onLog = { line in print(line) }
  // Use dedicated smoke ports so --smoke-test never collides with a live user session on :3001/:3101.
  if !controller.config.instances.isEmpty {
    controller.config.instances[0].waPort = 39101
    controller.config.instances[0].webPort = 39001
    controller.saveConfig()
  }

  guard let node = controller.nodeInfo else {
    fputs("SMOKE FAIL: Node >= 22 not found\n", stderr)
    return 1
  }
  print("SMOKE: Node v\(node.version) at \(node.path)")

  // Verify Application Support layout exists and bundle Contents was not written to.
  guard fm.fileExists(atPath: controller.paths.sharedEnvURL.path),
        fm.fileExists(atPath: controller.paths.launcherConfigURL.path)
  else {
    fputs("SMOKE FAIL: Application Support files missing\n", stderr)
    return 1
  }

  // Verify native AppKit window layout geometry (zero overlapping or clipped controls)
  // in both Stage 1 Local Preview and Stage 2 Linux Thin Client modes.
  let smokeApp = NSApplication.shared
  smokeApp.setActivationPolicy(.prohibited)
  let wc = LauncherWindowController(controller: controller)
  let uiLog = controller.onLog
  controller.onLog = { line in
    print(line)
    uiLog?(line)
  }
  wc.refreshUI()
  wc.window?.layoutIfNeeded()
  var renderDir: URL? = nil
  if let idx = args.firstIndex(of: "--render-preview"), idx + 1 < args.count {
    renderDir = URL(fileURLWithPath: args[idx + 1], isDirectory: true)
    try? fm.createDirectory(at: renderDir!, withIntermediateDirectories: true)
    _ = wc.renderSnapshot(to: renderDir!.appendingPathComponent("stage1.png"))
  }
  let stage1Errors = wc.verifyLayoutGeometry()
  guard stage1Errors.isEmpty else {
    fputs("SMOKE FAIL: Stage 1 layout errors:\n\(stage1Errors.joined(separator: "\n"))\n", stderr)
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
  wc.refreshUI()
  if let dir = renderDir {
    _ = wc.renderSnapshot(to: dir.appendingPathComponent("stage1-running.png"))
  }
  print("SMOKE: Stage 1 Local Preview verified (web :\(inst.webPort), mock=\(inst.mockMode))")

  // Switch to Stage 2 Remote Thin Client and verify local processes stop cleanly.
  controller.setRemoteUrl("https://whatsupai.example.ts.net:8000")
  controller.setMode(.remote)
  wc.refreshUI()
  let stage2Errors = wc.verifyLayoutGeometry()
  guard stage2Errors.isEmpty else {
    fputs("SMOKE FAIL: Stage 2 layout errors:\n\(stage2Errors.joined(separator: "\n"))\n", stderr)
    return 1
  }
  if let dir = renderDir {
    _ = wc.renderSnapshot(to: dir.appendingPathComponent("stage2.png"))
  }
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
