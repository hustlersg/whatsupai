import CryptoKit
import Foundation

// WhatsUpAI built-in self-updater, ticket U1: pure logic only (no UI, no install).
// - SemVer 2.0.0 parsing/precedence
// - GitHub Releases client with bounded Link pagination (injectable transport)
// - Ed25519 signed-manifest verification (CryptoKit)
// - .sha256 file parsing and streaming file hashing

// MARK: - Embedded trust root

/// Raw 32-byte Ed25519 public key (base64). The matching private key lives only in the
/// GitHub Actions secret WHATSUPAI_UPDATE_SIGNING_KEY. Deliberately NOT overridable via
/// environment variables in production; tests inject a key through an explicit parameter.
let whatsUpAIUpdatePublicKeyBase64 = "/TIsIEUatQJ4WRMOY7f/HkoUiJdmZWGONOhGuV/IsqQ="

/// Key ID assumed for manifests that do not carry a `keyId` (all manifests signed before key rotation existed).
let whatsUpAIUpdateDefaultKeyId = "2026-12-ed25519-1"

/// Trusted keyring (keyId -> raw Ed25519 public key, base64). Rotation = add the new key here, ship it in a
/// release, then start signing with it; old keys stay until no supported build still needs them.
let whatsUpAIUpdatePublicKeys: [String: String] = [whatsUpAIUpdateDefaultKeyId: whatsUpAIUpdatePublicKeyBase64]

let whatsUpAIUpdateDefaultRepo = "hustlersg/whatsupai"
let whatsUpAIUpdateBundleId = "com.whatsupai.launcher"
let whatsUpAIUpdateDmgName = "WhatsUpAI-macOS.dmg"
let whatsUpAIUpdateMaxPages = 5
let whatsUpAIUpdatePerPage = 30

// MARK: - SemVer 2.0.0

struct SemVer: Comparable, Equatable, CustomStringConvertible {
  let major: String
  let minor: String
  let patch: String
  /// Dot-separated pre-release identifiers; empty for a stable release. Build metadata is dropped.
  let prerelease: [String]

  var isPrerelease: Bool { !prerelease.isEmpty }

  var description: String {
    let core = "\(major).\(minor).\(patch)"
    return prerelease.isEmpty ? core : core + "-" + prerelease.joined(separator: ".")
  }

  /// Accepts an optional leading "v", `major.minor.patch`, optional `-prerelease`, optional `+build`.
  init?(_ raw: String) {
    var s = raw
    if s.hasPrefix("v") { s.removeFirst() }
    if let plus = s.firstIndex(of: "+") {
      let build = s[s.index(after: plus)...]
      guard SemVer.validIdentifiers(build, numericLeadingZeroAllowed: true) else { return nil }
      s = String(s[..<plus])
    }
    var pre: [String] = []
    if let dash = s.firstIndex(of: "-") {
      let preText = s[s.index(after: dash)...]
      guard SemVer.validIdentifiers(preText, numericLeadingZeroAllowed: false) else { return nil }
      pre = preText.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
      s = String(s[..<dash])
    }
    let core = s.split(separator: ".", omittingEmptySubsequences: false)
    guard core.count == 3 else { return nil }
    var nums: [String] = []
    for part in core {
      guard SemVer.isNumeric(part), !(part.count > 1 && part.hasPrefix("0")) else { return nil }
      nums.append(String(part))
    }
    major = nums[0]
    minor = nums[1]
    patch = nums[2]
    prerelease = pre
  }

  private static func isNumeric(_ s: Substring) -> Bool {
    !s.isEmpty && s.utf8.allSatisfy { $0 >= 0x30 && $0 <= 0x39 }
  }

  private static func validIdentifiers(_ text: Substring, numericLeadingZeroAllowed: Bool) -> Bool {
    let parts = text.split(separator: ".", omittingEmptySubsequences: false)
    if parts.isEmpty { return false }
    for p in parts {
      if p.isEmpty { return false }
      let ok = p.utf8.allSatisfy {
        ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x5A) || ($0 >= 0x61 && $0 <= 0x7A) || $0 == 0x2D
      }
      if !ok { return false }
      if !numericLeadingZeroAllowed, isNumeric(p), p.count > 1, p.hasPrefix("0") { return false }
    }
    return true
  }

  private static func numericLess(_ a: String, _ b: String) -> Bool {
    a.count == b.count ? a < b : a.count < b.count
  }

  static func < (a: SemVer, b: SemVer) -> Bool {
    if a.major != b.major { return numericLess(a.major, b.major) }
    if a.minor != b.minor { return numericLess(a.minor, b.minor) }
    if a.patch != b.patch { return numericLess(a.patch, b.patch) }
    // A stable release has higher precedence than any of its pre-releases.
    if a.prerelease.isEmpty || b.prerelease.isEmpty {
      return !a.prerelease.isEmpty && b.prerelease.isEmpty
    }
    for (x, y) in zip(a.prerelease, b.prerelease) {
      if x == y { continue }
      let xn = isNumeric(Substring(x)), yn = isNumeric(Substring(y))
      if xn && yn { return numericLess(x, y) }
      if xn != yn { return xn }
      return x < y  // alphanumeric compared lexically (ASCII)
    }
    return a.prerelease.count < b.prerelease.count  // fewer fields < more fields
  }
}

// MARK: - Models

struct ReleaseAsset: Codable, Equatable {
  let name: String
  let browserDownloadUrl: String
  let size: Int?

  enum CodingKeys: String, CodingKey {
    case name
    case browserDownloadUrl = "browser_download_url"
    case size
  }
}

struct GitHubRelease: Codable, Equatable {
  let tagName: String
  let name: String?
  let htmlUrl: String
  let draft: Bool
  let prerelease: Bool
  let body: String?
  let assets: [ReleaseAsset]

  enum CodingKeys: String, CodingKey {
    case tagName = "tag_name"
    case name
    case htmlUrl = "html_url"
    case draft
    case prerelease
    case body
    case assets
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    tagName = try c.decode(String.self, forKey: .tagName)
    name = try c.decodeIfPresent(String.self, forKey: .name)
    htmlUrl = try c.decodeIfPresent(String.self, forKey: .htmlUrl) ?? ""
    draft = try c.decodeIfPresent(Bool.self, forKey: .draft) ?? false
    prerelease = try c.decodeIfPresent(Bool.self, forKey: .prerelease) ?? false
    body = try c.decodeIfPresent(String.self, forKey: .body)
    assets = try c.decodeIfPresent([ReleaseAsset].self, forKey: .assets) ?? []
  }
}

struct UpdateManifest: Codable, Equatable {
  let schemaVersion: Int
  let tag: String
  let bundleId: String
  let dmgName: String
  let dmgSha256: String
  let createdAt: String
  /// Identifies the keyring entry that signed this manifest. Absent on manifests that predate rotation support.
  let keyId: String?
}

enum UpdateCheckOutcome {
  case updateAvailable(
    release: GitHubRelease, version: SemVer, signed: Bool,
    dmgAsset: ReleaseAsset, shaAsset: ReleaseAsset,
    manifestAsset: ReleaseAsset?, sigAsset: ReleaseAsset?)
  case upToDate(currentTag: String, incompleteScan: Bool)
  case rateLimited(String)
  case offline(String)
  case error(String)
}

enum UpdateVerifyError: Error, Equatable {
  case badPublicKey
  case unknownKeyId(String)
  case keyIdMismatch(expected: String, actual: String)
  case badSignatureEncoding
  case signatureMismatch
  case malformedManifest
  case unsupportedSchema(Int)
  case tagMismatch(expected: String, actual: String)
  case bundleIdMismatch(expected: String, actual: String)
  case dmgNameMismatch(expected: String, actual: String)
  case sha256Mismatch(expected: String, actual: String)
}

// MARK: - Transport

struct UpdateHTTPResponse {
  let status: Int
  /// Header names lowercased.
  let headers: [String: String]
  let body: Data
}

/// Synchronous by design: callers run the check on a background queue, never the main thread.
protocol UpdateTransport {
  func get(_ url: URL) throws -> UpdateHTTPResponse
  /// Downloads `url` into the file `dest` (ticket U3). Throws `UpdateInstallError.download` on non-200.
  func download(_ url: URL, to dest: URL) throws
}

extension UpdateTransport {
  /// Default: in-memory GET then write. `URLSessionUpdateTransport` overrides with a streaming download.
  func download(_ url: URL, to dest: URL) throws {
    let r = try get(url)
    guard r.status == 200 else {
      throw UpdateInstallError.download("HTTP \(r.status) for \(url.lastPathComponent)")
    }
    try r.body.write(to: dest)
  }
}

final class URLSessionUpdateTransport: UpdateTransport {
  private let session: URLSession

  init(timeout: TimeInterval = 15, resourceTimeout: TimeInterval? = nil) {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = timeout
    cfg.timeoutIntervalForResource = resourceTimeout ?? timeout * 2
    session = URLSession(configuration: cfg)
  }

  func download(_ url: URL, to dest: URL) throws {
    var req = URLRequest(url: url)
    req.setValue("application/octet-stream", forHTTPHeaderField: "Accept")
    req.setValue("WhatsUpAI-Updater", forHTTPHeaderField: "User-Agent")
    let sem = DispatchSemaphore(value: 0)
    var failure: Error?
    let task = session.downloadTask(with: req) { tmp, response, error in
      defer { sem.signal() }
      if let error = error { failure = error; return }
      guard let http = response as? HTTPURLResponse, let tmp = tmp else {
        failure = UpdateInstallError.download("No response for \(url.lastPathComponent)")
        return
      }
      guard http.statusCode == 200 else {
        failure = UpdateInstallError.download("HTTP \(http.statusCode) for \(url.lastPathComponent)")
        return
      }
      do {
        try? FileManager.default.removeItem(at: dest)
        try FileManager.default.moveItem(at: tmp, to: dest)
      } catch {
        failure = error
      }
    }
    task.resume()
    sem.wait()
    if let failure = failure { throw failure }
  }

  func get(_ url: URL) throws -> UpdateHTTPResponse {
    var req = URLRequest(url: url)
    req.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
    req.setValue("2022-11-28", forHTTPHeaderField: "X-GitHub-Api-Version")
    req.setValue("WhatsUpAI-Updater", forHTTPHeaderField: "User-Agent")
    let sem = DispatchSemaphore(value: 0)
    var result: Result<UpdateHTTPResponse, Error> = .failure(URLError(.unknown))
    let task = session.dataTask(with: req) { data, response, error in
      if let error = error {
        result = .failure(error)
      } else if let http = response as? HTTPURLResponse {
        var headers: [String: String] = [:]
        for (k, v) in http.allHeaderFields {
          if let ks = k as? String, let vs = v as? String { headers[ks.lowercased()] = vs }
        }
        result = .success(UpdateHTTPResponse(status: http.statusCode, headers: headers, body: data ?? Data()))
      }
      sem.signal()
    }
    task.resume()
    sem.wait()
    return try result.get()
  }
}

// MARK: - Release check

/// Extracts the `rel="next"` URL from a GitHub `Link` header.
func parseNextLink(_ header: String?) -> URL? {
  guard let header = header else { return nil }
  guard let re = try? NSRegularExpression(pattern: "<([^>]+)>\\s*;\\s*rel=\"next\"") else { return nil }
  let range = NSRange(header.startIndex..., in: header)
  guard let m = re.firstMatch(in: header, range: range),
        let r = Range(m.range(at: 1), in: header),
        let url = URL(string: String(header[r]))
  else { return nil }
  // Only ever follow pagination within the GitHub API over TLS.
  guard url.scheme == "https", url.host == "api.github.com" else { return nil }
  return url
}

private func isOfflineError(_ error: Error) -> Bool {
  guard let e = error as? URLError else { return false }
  switch e.code {
  case .notConnectedToInternet, .networkConnectionLost, .cannotFindHost, .cannotConnectToHost,
       .dnsLookupFailed, .timedOut, .internationalRoamingOff, .dataNotAllowed:
    return true
  default:
    return false
  }
}

func checkForUpdates(
  runningTag: String,
  includePrereleases: Bool,
  repo: String = whatsUpAIUpdateDefaultRepo,
  transport: UpdateTransport = URLSessionUpdateTransport()
) -> UpdateCheckOutcome {
  guard let running = SemVer(runningTag) else {
    return .error("Cannot parse running version '\(runningTag)'.")
  }
  guard var next = URL(string: "https://api.github.com/repos/\(repo)/releases?per_page=\(whatsUpAIUpdatePerPage)") else {
    return .error("Invalid repository '\(repo)'.")
  }

  var best: (release: GitHubRelease, version: SemVer, dmg: ReleaseAsset, sha: ReleaseAsset)?
  var incomplete = false
  var pageIndex = 0

  while true {
    pageIndex += 1
    let response: UpdateHTTPResponse
    do {
      response = try transport.get(next)
    } catch {
      return isOfflineError(error) ? .offline(error.localizedDescription) : .error(error.localizedDescription)
    }

    if response.status == 429 || (response.status == 403 && (response.headers["x-ratelimit-remaining"] == "0" || response.headers["retry-after"] != nil)) {
      var msg = "GitHub API rate limit reached."
      if let reset = response.headers["x-ratelimit-reset"], let ts = TimeInterval(reset) {
        msg += " Resets at \(Date(timeIntervalSince1970: ts))."
      }
      return .rateLimited(msg)
    }
    guard response.status == 200 else {
      return .error("GitHub returned HTTP \(response.status).")
    }

    let releases: [GitHubRelease]
    do {
      releases = try JSONDecoder().decode([GitHubRelease].self, from: response.body)
    } catch {
      return .error("Unexpected GitHub response: \(error.localizedDescription)")
    }

    for rel in releases {
      if rel.draft { continue }
      guard let ver = SemVer(rel.tagName) else { continue }
      if !includePrereleases && (rel.prerelease || ver.isPrerelease) { continue }
      guard let dmg = rel.assets.first(where: { $0.name == whatsUpAIUpdateDmgName }),
            let sha = rel.assets.first(where: { $0.name == whatsUpAIUpdateDmgName + ".sha256" })
      else { continue }
      if best == nil || ver > best!.version { best = (rel, ver, dmg, sha) }
    }

    if let link = parseNextLink(response.headers["link"]) {
      if pageIndex >= whatsUpAIUpdateMaxPages { incomplete = true; break }
      next = link
    } else {
      break
    }
  }

  guard let b = best, b.version > running else {
    return .upToDate(currentTag: runningTag, incompleteScan: incomplete)
  }
  let manifest = b.release.assets.first { $0.name == whatsUpAIUpdateDmgName + ".manifest.json" }
  let sig = b.release.assets.first { $0.name == whatsUpAIUpdateDmgName + ".manifest.json.sig" }
  let signed = manifest != nil && sig != nil
  return .updateAvailable(
    release: b.release, version: b.version, signed: signed,
    dmgAsset: b.dmg, shaAsset: b.sha,
    manifestAsset: manifest, sigAsset: sig)
}

// MARK: - Update coordinator (ticket U2)

/// Runs release checks off the main thread and delivers the outcome on the main thread.
/// Production uses `URLSessionUpdateTransport`; tests inject `MockUpdateTransport`.
final class UpdateCoordinator {
  let runningTag: String
  let repo: String
  private let transport: UpdateTransport
  private let includePrereleases: () -> Bool
  private let queue = DispatchQueue(label: "whatsupai.updater.check", qos: .utility)

  /// Main-thread only.
  private(set) var isChecking = false
  /// A manual check requested while another check was in flight; runs as soon as that one finishes.
  private var pendingManualRecheck = false
  /// Both callbacks are invoked on the main thread.
  var onChecking: ((Bool) -> Void)?
  var onOutcome: ((UpdateCheckOutcome, _ passive: Bool) -> Void)?

  init(
    runningTag: String,
    repo: String = whatsUpAIUpdateDefaultRepo,
    transport: UpdateTransport = URLSessionUpdateTransport(),
    includePrereleases: @escaping () -> Bool
  ) {
    self.runningTag = runningTag
    self.repo = repo
    self.transport = transport
    self.includePrereleases = includePrereleases
  }

  /// Must be called on the main thread. A passive request during an in-flight check is absorbed; a manual
  /// request is queued and runs right after the in-flight check finishes (the user asked explicitly).
  func check(passive: Bool) {
    guard !isChecking else {
      if !passive { pendingManualRecheck = true }
      return
    }
    isChecking = true
    onChecking?(passive)
    let tag = runningTag, repo = repo, transport = transport
    let prereleases = includePrereleases()
    queue.async { [weak self] in
      let outcome = checkForUpdates(runningTag: tag, includePrereleases: prereleases, repo: repo, transport: transport)
      DispatchQueue.main.async {
        guard let self = self else { return }
        self.isChecking = false
        self.onOutcome?(outcome, passive)
        if self.pendingManualRecheck {
          self.pendingManualRecheck = false
          self.check(passive: false)
        }
      }
    }
  }
}

// MARK: - Verification

/// Verifies the Ed25519 signature over the exact manifest bytes (before any JSON parsing), then checks that the
/// manifest's `keyId` (default `whatsUpAIUpdateDefaultKeyId`) names the key that actually verified it.
/// `publicKeyBase64` pins a single key under the default key ID (tests only); otherwise `keyring` is used.
func verifySignedManifest(
  manifestData: Data,
  signatureBase64: String,
  expectedTag: String,
  expectedBundleId: String,
  expectedDmgName: String,
  actualDmgSha256: String,
  publicKeyBase64: String? = nil,
  keyring: [String: String] = whatsUpAIUpdatePublicKeys
) -> Result<UpdateManifest, UpdateVerifyError> {
  let candidates: [String: String] = publicKeyBase64.map { [whatsUpAIUpdateDefaultKeyId: $0] } ?? keyring
  var keys: [(id: String, key: Curve25519.Signing.PublicKey)] = []
  for id in candidates.keys.sorted() {
    if let b64 = candidates[id], let bytes = Data(base64Encoded: b64),
       let key = try? Curve25519.Signing.PublicKey(rawRepresentation: bytes) {
      keys.append((id, key))
    } else if publicKeyBase64 != nil {
      return .failure(.badPublicKey)
    }
  }
  guard !keys.isEmpty else { return .failure(.badPublicKey) }
  guard let sig = Data(base64Encoded: signatureBase64.trimmingCharacters(in: .whitespacesAndNewlines)),
        sig.count == 64
  else { return .failure(.badSignatureEncoding) }
  guard let signer = keys.first(where: { $0.key.isValidSignature(sig, for: manifestData) }) else {
    return .failure(.signatureMismatch)
  }
  guard let manifest = try? JSONDecoder().decode(UpdateManifest.self, from: manifestData) else {
    return .failure(.malformedManifest)
  }
  let claimedKeyId = manifest.keyId ?? whatsUpAIUpdateDefaultKeyId
  guard candidates[claimedKeyId] != nil else { return .failure(.unknownKeyId(claimedKeyId)) }
  guard claimedKeyId == signer.id else {
    return .failure(.keyIdMismatch(expected: signer.id, actual: claimedKeyId))
  }
  guard manifest.schemaVersion == 1 else { return .failure(.unsupportedSchema(manifest.schemaVersion)) }
  guard manifest.tag == expectedTag else {
    return .failure(.tagMismatch(expected: expectedTag, actual: manifest.tag))
  }
  guard manifest.bundleId == expectedBundleId else {
    return .failure(.bundleIdMismatch(expected: expectedBundleId, actual: manifest.bundleId))
  }
  guard manifest.dmgName == expectedDmgName else {
    return .failure(.dmgNameMismatch(expected: expectedDmgName, actual: manifest.dmgName))
  }
  guard manifest.dmgSha256.lowercased() == actualDmgSha256.lowercased() else {
    return .failure(.sha256Mismatch(expected: actualDmgSha256, actual: manifest.dmgSha256))
  }
  return .success(manifest)
}

/// Parses `shasum -a 256` output ("<64 hex>  <filename>") and returns the lowercase digest.
func parseSha256File(_ text: String) -> String? {
  guard let token = text.split(whereSeparator: { $0 == " " || $0 == "\t" || $0 == "\n" || $0 == "\r" }).first else {
    return nil
  }
  let s = token.lowercased()
  guard s.count == 64, s.utf8.allSatisfy({ ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }) else {
    return nil
  }
  return s
}

func sha256Hex(ofFileAt url: URL) throws -> String {
  let handle = try FileHandle(forReadingFrom: url)
  defer { try? handle.close() }
  var hasher = SHA256()
  while true {
    let chunk = try handle.read(upToCount: 1 << 20) ?? Data()
    if chunk.isEmpty { break }
    hasher.update(data: chunk)
  }
  return hasher.finalize().map { String(format: "%02x", $0) }.joined()
}

// MARK: - Self tests (--test-updater-u1)

final class MockUpdateTransport: UpdateTransport {
  var responses: [String: UpdateHTTPResponse] = [:]
  var fallback: ((URL) -> UpdateHTTPResponse)?
  var error: Error?
  private(set) var requested: [String] = []

  func get(_ url: URL) throws -> UpdateHTTPResponse {
    requested.append(url.absoluteString)
    if let error = error { throw error }
    if let r = responses[url.absoluteString] { return r }
    if let f = fallback { return f(url) }
    return UpdateHTTPResponse(status: 404, headers: [:], body: Data())
  }
}

func mockRelease(_ tag: String, draft: Bool = false, prerelease: Bool = false, assets: [String]? = nil) -> [String: Any] {
  let names = assets ?? [
    "WhatsUpAI-macOS.dmg", "WhatsUpAI-macOS.dmg.sha256",
  ]
  return [
    "tag_name": tag,
    "name": "WhatsUpAI \(tag)",
    "html_url": "https://github.com/hustlersg/whatsupai/releases/tag/\(tag)",
    "draft": draft,
    "prerelease": prerelease,
    "assets": names.map { ["name": $0, "browser_download_url": "https://github.com/hustlersg/whatsupai/releases/download/\(tag)/\($0)", "size": 1] as [String: Any] },
  ]
}

func mockPage(_ releases: [[String: Any]], link: String? = nil) -> UpdateHTTPResponse {
  let body = (try? JSONSerialization.data(withJSONObject: releases)) ?? Data()
  var headers: [String: String] = [:]
  if let link = link { headers["link"] = link }
  return UpdateHTTPResponse(status: 200, headers: headers, body: body)
}

let mockFirstPage = "https://api.github.com/repos/hustlersg/whatsupai/releases?per_page=30"

func mockTransport(_ releases: [[String: Any]]) -> MockUpdateTransport {
  let t = MockUpdateTransport()
  t.responses[mockFirstPage] = mockPage(releases)
  return t
}

func runUpdaterU1SelfTestsDetailed() -> (checks: Int, failures: [String]) {
  var checks = 0
  var failures: [String] = []
  func expect(_ cond: Bool, _ label: String) {
    checks += 1
    if !cond { failures.append(label) }
  }
  func sv(_ s: String) -> SemVer { SemVer(s)! }

  // --- SemVer precedence ---
  expect(sv("0.2.0") > sv("0.2.0-rc.2"), "0.2.0 > 0.2.0-rc.2")
  expect(sv("0.2.0-rc.2") > sv("0.2.0-rc.1"), "0.2.0-rc.2 > 0.2.0-rc.1")
  expect(sv("v0.2.0+build-1") == sv("0.2.0"), "+build metadata ignored / leading v accepted")
  expect(!(sv("0.2.0+build-1") > sv("0.2.0")) && !(sv("0.2.0") > sv("0.2.0+build-1")), "+build-1 neither greater nor less")
  expect(sv("0.2.0-rc.10") > sv("0.2.0-rc.2"), "numeric identifiers compare numerically")
  expect(sv("1.0.0-1") < sv("1.0.0-alpha"), "numeric < alphanumeric")
  expect(sv("1.0.0-alpha") < sv("1.0.0-alpha.1"), "fewer fields < more fields")
  // Worked example from the SemVer 2.0.0 spec section 11.
  let specOrder = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"]
  var specOK = true
  for i in 0..<(specOrder.count - 1) where !(sv(specOrder[i]) < sv(specOrder[i + 1])) { specOK = false }
  expect(specOK, "SemVer 2.0.0 section 11 ordering example")
  expect(sv("0.10.0") > sv("0.9.9"), "minor compared numerically")
  expect(sv("999999999999999999999.0.0") > sv("9.0.0"), "large core identifiers compare numerically")
  expect(sv("1.0.0-999999999999999999999") > sv("1.0.0-9"), "large prerelease identifiers compare numerically")
  expect(SemVer("1.2") == nil && SemVer("") == nil && SemVer("abc") == nil && SemVer("1.2.3-") == nil, "invalid SemVer rejected")
  expect(sv("0.2.0-dev").isPrerelease && !sv("0.2.0").isPrerelease, "isPrerelease")

  // --- Legacy launcher.json decoding (no includePrereleases) ---
  let legacy = """
  {"mode":"remote","remoteUrl":"https://portal.example.com","activeSlug":"sales","instances":[{"slug":"sales","label":"Sales","waPort":3102,"webPort":3002,"mockMode":true}]}
  """
  if let cfg = try? JSONDecoder().decode(LauncherConfig.self, from: Data(legacy.utf8)) {
    expect(cfg.remoteUrl == "https://portal.example.com", "legacy config keeps remoteUrl")
    expect(cfg.activeSlug == "sales", "legacy config keeps activeSlug")
    expect(cfg.instances.count == 1 && cfg.instances[0].slug == "sales" && cfg.instances[0].waPort == 3102, "legacy config keeps instances")
    expect(cfg.includePrereleases == nil, "legacy config has nil includePrereleases")
    expect(cfg.effectiveIncludePrereleases(runningTag: "v0.2.0-rc.1") == true, "default channel ON for -rc build")
    expect(cfg.effectiveIncludePrereleases(runningTag: "v0.2.0") == false, "default channel OFF for stable build")
    var off = cfg
    off.includePrereleases = false
    expect(off.effectiveIncludePrereleases(runningTag: "v0.2.0-rc.1") == false, "explicit OFF overrides rc default")
    if let data = try? JSONEncoder().encode(off), let back = try? JSONDecoder().decode(LauncherConfig.self, from: data) {
      expect(back.includePrereleases == false && back.remoteUrl == cfg.remoteUrl, "includePrereleases round-trips")
    } else {
      expect(false, "LauncherConfig re-encode round trip")
    }
  } else {
    expect(false, "legacy launcher.json decodes without includePrereleases")
  }

  // --- Channel toggle ---
  let channelReleases = [mockRelease("v0.3.0-rc.1", prerelease: true), mockRelease("v0.2.0")]
  switch checkForUpdates(runningTag: "v0.2.0", includePrereleases: false, transport: mockTransport(channelReleases)) {
  case .upToDate: expect(true, "channel OFF: stable 0.2.0 sees no update")
  default: expect(false, "channel OFF: stable 0.2.0 sees no update")
  }
  switch checkForUpdates(runningTag: "v0.2.0", includePrereleases: true, transport: mockTransport(channelReleases)) {
  case .updateAvailable(_, let v, _, _, _, _, _): expect(v == sv("0.3.0-rc.1"), "channel ON: offers 0.3.0-rc.1")
  default: expect(false, "channel ON: offers 0.3.0-rc.1")
  }
  switch checkForUpdates(runningTag: "v0.2.0-rc.1", includePrereleases: false, transport: mockTransport(channelReleases)) {
  case .updateAvailable(_, let v, _, _, _, _, _): expect(v == sv("0.2.0"), "channel OFF: rc.1 build is offered stable 0.2.0")
  default: expect(false, "channel OFF: rc.1 build is offered stable 0.2.0")
  }
  // Tag with a SemVer pre-release but GitHub prerelease=false must still be excluded when OFF.
  switch checkForUpdates(runningTag: "v0.2.0", includePrereleases: false, transport: mockTransport([mockRelease("v0.3.0-rc.1", prerelease: false)])) {
  case .upToDate: expect(true, "channel OFF: -rc tag excluded even if not flagged prerelease")
  default: expect(false, "channel OFF: -rc tag excluded even if not flagged prerelease")
  }

  // --- Draft skipping ---
  switch checkForUpdates(runningTag: "v0.2.0", includePrereleases: true, transport: mockTransport([mockRelease("v0.9.0", draft: true), mockRelease("v0.2.1")])) {
  case .updateAvailable(let r, _, _, _, _, _, _): expect(r.tagName == "v0.2.1", "draft v0.9.0 skipped")
  default: expect(false, "draft v0.9.0 skipped")
  }

  // --- Missing .sha256 skipped ---
  let noSha = mockRelease("v0.5.0", assets: ["WhatsUpAI-macOS.dmg"])
  switch checkForUpdates(runningTag: "v0.2.0", includePrereleases: true, transport: mockTransport([noSha, mockRelease("v0.2.1")])) {
  case .updateAvailable(let r, _, _, _, _, _, _): expect(r.tagName == "v0.2.1", "release without .sha256 skipped")
  default: expect(false, "release without .sha256 skipped")
  }
  switch checkForUpdates(runningTag: "v0.2.0", includePrereleases: true, transport: mockTransport([noSha])) {
  case .upToDate: expect(true, "only incomplete release -> up to date")
  default: expect(false, "only incomplete release -> up to date")
  }

  // --- Signed flag ---
  let signedAssets = ["WhatsUpAI-macOS.dmg", "WhatsUpAI-macOS.dmg.sha256", "WhatsUpAI-macOS.dmg.manifest.json", "WhatsUpAI-macOS.dmg.manifest.json.sig"]
  switch checkForUpdates(runningTag: "v0.2.0", includePrereleases: false, transport: mockTransport([mockRelease("v0.3.0", assets: signedAssets)])) {
  case .updateAvailable(_, _, let signed, _, _, let m, let s): expect(signed && m != nil && s != nil, "manifest + sig present -> signed")
  default: expect(false, "manifest + sig present -> signed")
  }
  let halfSigned = ["WhatsUpAI-macOS.dmg", "WhatsUpAI-macOS.dmg.sha256", "WhatsUpAI-macOS.dmg.manifest.json"]
  switch checkForUpdates(runningTag: "v0.2.0", includePrereleases: false, transport: mockTransport([mockRelease("v0.3.0", assets: halfSigned)])) {
  case .updateAvailable(_, _, let signed, _, _, let m, let s): expect(!signed && m != nil && s == nil, "manifest without sig -> unsigned")
  default: expect(false, "manifest without sig -> unsigned")
  }
  switch checkForUpdates(runningTag: "v0.2.0", includePrereleases: false, transport: mockTransport([mockRelease("v0.3.0")])) {
  case .updateAvailable(_, _, let signed, _, _, _, _): expect(!signed, "no manifest -> unsigned")
  default: expect(false, "no manifest -> unsigned")
  }

  // --- Bounded Link pagination ---
  let page2URL = "https://api.github.com/repositories/1/releases?per_page=30&page=2"
  let pager = MockUpdateTransport()
  pager.responses[mockFirstPage] = mockPage([mockRelease("v0.2.1")], link: "<\(page2URL)>; rel=\"next\", <https://api.github.com/repositories/1/releases?per_page=30&page=2>; rel=\"last\"")
  pager.responses[page2URL] = mockPage([mockRelease("v0.4.0")])
  switch checkForUpdates(runningTag: "v0.2.0", includePrereleases: false, transport: pager) {
  case .updateAvailable(let r, _, _, _, _, _, _):
    expect(r.tagName == "v0.4.0", "pagination: newest release on page 2 found")
    expect(pager.requested == [mockFirstPage, page2URL], "pagination: exactly 2 requests following rel=next")
  default: expect(false, "pagination: newest release on page 2 found")
  }
  let endless = MockUpdateTransport()
  endless.fallback = { url in
    mockPage([mockRelease("v0.1.0")], link: "<https://api.github.com/repositories/1/releases?per_page=30&page=\(url.absoluteString.count)>; rel=\"next\"")
  }
  switch checkForUpdates(runningTag: "v0.2.0", includePrereleases: false, transport: endless) {
  case .upToDate(_, let incomplete):
    expect(incomplete, "pagination cap: incompleteScan true")
    expect(endless.requested.count == whatsUpAIUpdateMaxPages, "pagination cap: exactly \(whatsUpAIUpdateMaxPages) requests")
  default: expect(false, "pagination cap: upToDate with incompleteScan")
  }
  let offHost = MockUpdateTransport()
  offHost.responses[mockFirstPage] = mockPage([], link: "<https://evil.example.com/releases?page=2>; rel=\"next\"")
  _ = checkForUpdates(runningTag: "v0.2.0", includePrereleases: false, transport: offHost)
  expect(offHost.requested.count == 1, "pagination never follows non-api.github.com links")

  // --- Rate limit / offline / error outcomes ---
  let limited = MockUpdateTransport()
  limited.responses[mockFirstPage] = UpdateHTTPResponse(status: 403, headers: ["x-ratelimit-remaining": "0"], body: Data())
  if case .rateLimited = checkForUpdates(runningTag: "v0.2.0", includePrereleases: false, transport: limited) { expect(true, "403 + remaining 0 -> rateLimited") } else { expect(false, "403 + remaining 0 -> rateLimited") }
  let offline = MockUpdateTransport()
  offline.error = URLError(.notConnectedToInternet)
  if case .offline = checkForUpdates(runningTag: "v0.2.0", includePrereleases: false, transport: offline) { expect(true, "URLError notConnected -> offline") } else { expect(false, "URLError notConnected -> offline") }
  if case .error = checkForUpdates(runningTag: "v0.2.0", includePrereleases: false, transport: MockUpdateTransport()) { expect(true, "HTTP 404 -> error") } else { expect(false, "HTTP 404 -> error") }

  // --- Ed25519 manifest verification (test key injected explicitly) ---
  let priv = Curve25519.Signing.PrivateKey()
  let pubB64 = priv.publicKey.rawRepresentation.base64EncodedString()
  let otherPubB64 = Curve25519.Signing.PrivateKey().publicKey.rawRepresentation.base64EncodedString()
  let goodSha = String(repeating: "ab", count: 32)
  let manifestJSON = """
  {"schemaVersion":1,"tag":"v0.2.0","bundleId":"com.whatsupai.launcher","dmgName":"WhatsUpAI-macOS.dmg","dmgSha256":"\(goodSha)","createdAt":"2026-12-03T00:00:00.000Z"}
  """
  let manifestData = Data(manifestJSON.utf8)
  let sigB64 = ((try? priv.signature(for: manifestData)) ?? Data()).base64EncodedString()
  func verify(_ data: Data = manifestData, sig: String = sigB64, tag: String = "v0.2.0", bundle: String = "com.whatsupai.launcher", sha: String = goodSha, pub: String = pubB64) -> Result<UpdateManifest, UpdateVerifyError> {
    verifySignedManifest(manifestData: data, signatureBase64: sig, expectedTag: tag, expectedBundleId: bundle, expectedDmgName: "WhatsUpAI-macOS.dmg", actualDmgSha256: sha, publicKeyBase64: pub)
  }
  if case .success(let m) = verify() { expect(m.tag == "v0.2.0" && m.dmgSha256 == goodSha, "valid manifest verifies") } else { expect(false, "valid manifest verifies") }
  var tampered = manifestData
  tampered[tampered.count / 2] ^= 0x01
  if case .failure(.signatureMismatch) = verify(tampered) { expect(true, "tampered manifest rejected") } else { expect(false, "tampered manifest rejected") }
  if case .failure(.tagMismatch) = verify(tag: "v0.2.1") { expect(true, "wrong tag rejected") } else { expect(false, "wrong tag rejected") }
  if case .failure(.bundleIdMismatch) = verify(bundle: "com.evil.app") { expect(true, "wrong bundleId rejected") } else { expect(false, "wrong bundleId rejected") }
  if case .failure(.sha256Mismatch) = verify(sha: String(repeating: "cd", count: 32)) { expect(true, "wrong dmgSha256 rejected") } else { expect(false, "wrong dmgSha256 rejected") }
  if case .failure(.signatureMismatch) = verify(pub: otherPubB64) { expect(true, "wrong public key rejected") } else { expect(false, "wrong public key rejected") }
  if case .failure(.badSignatureEncoding) = verify(sig: "not-base64!") { expect(true, "garbage signature rejected") } else { expect(false, "garbage signature rejected") }
  if case .failure(.badPublicKey) = verify(pub: "AAAA") { expect(true, "short public key rejected") } else { expect(false, "short public key rejected") }
  expect(Data(base64Encoded: whatsUpAIUpdatePublicKeyBase64)?.count == 32
    && (try? Curve25519.Signing.PublicKey(rawRepresentation: Data(base64Encoded: whatsUpAIUpdatePublicKeyBase64)!)) != nil,
    "embedded production public key is a valid 32-byte Ed25519 key")

  // --- keyId rotation (Q7): keyring path ---
  func signedManifest(_ priv: Curve25519.Signing.PrivateKey, keyId: String?) -> Data {
    var json = """
    {"schemaVersion":1,"tag":"v0.2.0","bundleId":"com.whatsupai.launcher","dmgName":"WhatsUpAI-macOS.dmg","dmgSha256":"\(goodSha)","createdAt":"2026-12-03T00:00:00.000Z"
    """
    if let keyId = keyId { json += ",\"keyId\":\"\(keyId)\"" }
    json += "}"
    return Data(json.utf8)
  }
  func sig(_ priv: Curve25519.Signing.PrivateKey, _ data: Data) -> String {
    ((try? priv.signature(for: data)) ?? Data()).base64EncodedString()
  }
  func verifyRing(_ data: Data, _ s: String, ring: [String: String]) -> Result<UpdateManifest, UpdateVerifyError> {
    verifySignedManifest(manifestData: data, signatureBase64: s, expectedTag: "v0.2.0", expectedBundleId: "com.whatsupai.launcher",
      expectedDmgName: "WhatsUpAI-macOS.dmg", actualDmgSha256: goodSha, publicKeyBase64: nil, keyring: ring)
  }
  let key1 = priv, key2 = Curve25519.Signing.PrivateKey()
  let otherKey = Curve25519.Signing.PrivateKey()
  let ring1: [String: String] = [whatsUpAIUpdateDefaultKeyId: pubB64]
  // Legacy manifest (no keyId) verifies against the keyring under the default key ID.
  if case .success(let m) = verifyRing(manifestData, sigB64, ring: ring1) {
    expect(m.keyId == nil, "legacy manifest keeps keyId nil after decode")
  } else { expect(false, "legacy manifest verifies via keyring default key") }
  // Rotation: new key signs, manifest names the new keyId, both keys are trusted.
  let rotated = signedManifest(key2, keyId: "2026-12-ed25519-2")
  let ring2: [String: String] = [whatsUpAIUpdateDefaultKeyId: pubB64, "2026-12-ed25519-2": key2.publicKey.rawRepresentation.base64EncodedString()]
  if case .success(let m) = verifyRing(rotated, sig(key2, rotated), ring: ring2) {
    expect(m.keyId == "2026-12-ed25519-2", "rotated manifest decodes with its keyId")
  } else { expect(false, "rotated key manifest verifies against two-key keyring") }
  // Old key still verifies after rotation (keyring holds both).
  if case .success = verifyRing(manifestData, sigB64, ring: ring2) { expect(true, "old key still trusted after rotation") } else { expect(false, "old key still trusted after rotation") }
  // Manifest naming an unknown keyId is rejected even though the signature is valid.
  if case .failure(.unknownKeyId) = verifyRing(signedManifest(key1, keyId: "9999-unknown"), sig(key1, signedManifest(key1, keyId: "9999-unknown")), ring: ring1) {
    expect(true, "unknown keyId rejected")
  } else { expect(false, "unknown keyId rejected") }
  // Signature from a known key but keyId claims a different known key -> mismatch.
  let claims2 = signedManifest(key1, keyId: "2026-12-ed25519-2")
  if case .failure(.keyIdMismatch) = verifyRing(claims2, sig(key1, claims2), ring: ring2) {
    expect(true, "keyId mismatch with signing key rejected")
  } else { expect(false, "keyId mismatch with signing key rejected") }
  // Signature from an untrusted key -> signatureMismatch (keyring path).
  if case .failure(.signatureMismatch) = verifyRing(manifestData, sig(otherKey, manifestData), ring: ring1) { expect(true, "untrusted keyring signature rejected") } else { expect(false, "untrusted keyring signature rejected") }

  // --- sha256 helpers (literal: SHA-256("abc") from FIPS 180-2 appendix B.1) ---
  let abcDigest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  expect(parseSha256File("\(abcDigest.uppercased())  WhatsUpAI-macOS.dmg\n") == abcDigest, "parseSha256File shasum format")
  expect(parseSha256File("not-a-digest  x.dmg") == nil && parseSha256File("") == nil, "parseSha256File rejects garbage")
  let tempDir = ProcessInfo.processInfo.environment["TMPDIR"].map { URL(fileURLWithPath: $0, isDirectory: true) } ?? FileManager.default.temporaryDirectory
  let tmp = tempDir.appendingPathComponent("whatsupai-u1-\(UUID().uuidString).bin")
  defer { try? FileManager.default.removeItem(at: tmp) }
  if (try? Data("abc".utf8).write(to: tmp)) != nil {
    expect((try? sha256Hex(ofFileAt: tmp)) == abcDigest, "sha256Hex(ofFileAt:) matches FIPS literal for 'abc'")
  } else {
    expect(false, "write temp file for sha256Hex")
  }

  return (checks, failures)
}

func runUpdaterU1SelfTests() -> [String] {
  runUpdaterU1SelfTestsDetailed().failures
}

// MARK: - Recoverable installer (U3)

enum UpdateInstallError: LocalizedError {
  case message(String)
  case download(String)

  var errorDescription: String? {
    switch self {
    case .message(let text): return text
    case .download(let text): return "Download failed: \(text)"
    }
  }
}

func preflightInstallTarget(bundleURL: URL) throws {
  let path = bundleURL.standardizedFileURL.path
  guard bundleURL.pathExtension == "app" else {
    throw UpdateInstallError.message("The installation target is not an .app bundle.")
  }
  // Check these before resolving aliases: translocated and mounted applications need actionable advice.
  guard !path.contains("/AppTranslocation/") else {
    throw UpdateInstallError.message("Move WhatsUpAI.app to /Applications and relaunch it before updating (App Translocation).")
  }
  guard !path.hasPrefix("/Volumes/") else {
    throw UpdateInstallError.message("Drag WhatsUpAI.app to /Applications first, then relaunch it before updating.")
  }
  // Only the .app bundle itself may be a symlink; living under a symlinked parent directory is fine.
  if (try? bundleURL.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true {
    throw UpdateInstallError.message("Cannot update an app reached through a symbolic link. Open the original WhatsUpAI.app instead.")
  }
  if (try? bundleURL.resourceValues(forKeys: [.volumeIsReadOnlyKey]).volumeIsReadOnly) == true {
    throw UpdateInstallError.message("This volume is read-only. Drag WhatsUpAI.app to /Applications first and relaunch it.")
  }
}

private struct UpdateCommandResult {
  let status: Int32
  let output: Data
  let error: Data
}

private func runUpdateCommand(_ executable: String, _ arguments: [String]) throws -> UpdateCommandResult {
  let process = Process()
  process.executableURL = URL(fileURLWithPath: executable)
  process.arguments = arguments
  let stdout = Pipe(), stderr = Pipe()
  process.standardOutput = stdout
  process.standardError = stderr
  try process.run()
  let group = DispatchGroup()
  var errorData = Data()
  group.enter()
  DispatchQueue.global().async {
    errorData = stderr.fileHandleForReading.readDataToEndOfFile()
    group.leave()
  }
  let output = stdout.fileHandleForReading.readDataToEndOfFile()
  process.waitUntilExit()
  group.wait()
  return UpdateCommandResult(status: process.terminationStatus, output: output, error: errorData)
}

private func updateCommandError(_ result: UpdateCommandResult) -> String {
  String(data: result.error, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "exit \(result.status)"
}

protocol UpdateDiskMounter {
  func attach(_ dmg: URL) throws -> URL
  func detach(_ mount: URL)
}

struct HdiutilUpdateMounter: UpdateDiskMounter {
  func attach(_ dmg: URL) throws -> URL {
    let result = try runUpdateCommand("/usr/bin/hdiutil", ["attach", dmg.path, "-nobrowse", "-readonly", "-plist"])
    guard result.status == 0 else {
      throw UpdateInstallError.message("Could not mount update DMG: \(updateCommandError(result))")
    }
    let plist = (try? PropertyListSerialization.propertyList(from: result.output, options: [], format: nil)) as? [String: Any]
    let entities = plist?["system-entities"] as? [[String: Any]] ?? []
    if let path = entities.compactMap({ $0["mount-point"] as? String }).first {
      return URL(fileURLWithPath: path, isDirectory: true)
    }
    // An attached image may have device nodes even when it has no mount point.
    for device in entities.compactMap({ $0["dev-entry"] as? String }).reversed() {
      _ = try? runUpdateCommand("/usr/bin/hdiutil", ["detach", device, "-quiet"])
    }
    throw UpdateInstallError.message("Mounted DMG did not provide a mount point.")
  }

  func detach(_ mount: URL) {
    let result = try? runUpdateCommand("/usr/bin/hdiutil", ["detach", mount.path, "-quiet"])
    if result?.status != 0 {
      _ = try? runUpdateCommand("/usr/bin/hdiutil", ["detach", mount.path, "-force", "-quiet"])
    }
  }
}

private func verifyUpdateBundle(_ app: URL, expectedTag: String) throws {
  let fm = FileManager.default
  guard fm.isExecutableFile(atPath: app.appendingPathComponent("Contents/MacOS/WhatsUpAI").path) else {
    throw UpdateInstallError.message("The update app is missing its executable.")
  }
  let infoURL = app.appendingPathComponent("Contents/Info.plist")
  guard let data = try? Data(contentsOf: infoURL),
        let info = (try? PropertyListSerialization.propertyList(from: data, options: [], format: nil)) as? [String: Any],
        info["CFBundleIdentifier"] as? String == whatsUpAIUpdateBundleId,
        info["WhatsUpAIReleaseTag"] as? String == expectedTag else {
    throw UpdateInstallError.message("Update app bundle identifier or release tag does not match the release.")
  }
  let result = try runUpdateCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", app.path])
  guard result.status == 0 else {
    throw UpdateInstallError.message("Update app signature verification failed: \(updateCommandError(result))")
  }
}

struct PendingUpdateBackup: Codable, Equatable {
  let backupPath: String
  let expectedTag: String
}

/// Written by the detached swap helper and read+cleared on the next launch, so a failed relaunch
/// (or an install that never handed off) surfaces to the user instead of vanishing silently.
struct PendingUpdateResult: Codable, Equatable {
  let status: String
  let reason: String
  let targetTag: String
}

let pendingUpdateResultFile = ".pending-update-result.json"


/// Marker state at launch. `retained` keeps the backup until the new version proves healthy;
/// `mismatched` needs user action because no running version will ever clean it up automatically.
enum PendingBackupState: Equatable {
  case none
  /// Marker existed but its backup is gone; the stale marker was removed so updates stay possible.
  case staleMarkerRemoved
  case retained(PendingUpdateBackup)
  case mismatched(PendingUpdateBackup)
}

func readPendingUpdateBackup(appSupportRoot: URL) -> PendingUpdateBackup? {
  let marker = appSupportRoot.appendingPathComponent(".pending-update-backup.json")
  guard let data = try? Data(contentsOf: marker) else { return nil }
  return try? JSONDecoder().decode(PendingUpdateBackup.self, from: data)
}

/// Removes the backup directory and its marker. The marker is always removed, so a backup the user
/// discards can never block future updates even if the directory itself cannot be deleted.
func discardPendingBackup(appSupportRoot: URL, backup: PendingUpdateBackup) throws {
  try? FileManager.default.removeItem(at: URL(fileURLWithPath: backup.backupPath))
  try FileManager.default.removeItem(at: appSupportRoot.appendingPathComponent(".pending-update-backup.json"))
}

func inspectPendingBackup(appSupportRoot: URL, runningTag: String) throws -> PendingBackupState {
  let marker = appSupportRoot.appendingPathComponent(".pending-update-backup.json")
  guard FileManager.default.fileExists(atPath: marker.path) else { return .none }
  guard let pending = readPendingUpdateBackup(appSupportRoot: appSupportRoot) else {
    // Unreadable marker: remove it. Never lock updates behind a corrupt file.
    try? FileManager.default.removeItem(at: marker)
    return .staleMarkerRemoved
  }
  guard FileManager.default.fileExists(atPath: pending.backupPath) else {
    try? FileManager.default.removeItem(at: marker)
    return .staleMarkerRemoved
  }
  return pending.expectedTag == runningTag ? .retained(pending) : .mismatched(pending)
}

/// Reads and consumes the pending update result file; a corrupt file is also removed so it cannot linger.
func readPendingUpdateResult(appSupportRoot: URL) -> PendingUpdateResult? {
  let file = appSupportRoot.appendingPathComponent(pendingUpdateResultFile)
  guard let data = try? Data(contentsOf: file) else { return nil }
  try? FileManager.default.removeItem(at: file)
  return try? JSONDecoder().decode(PendingUpdateResult.self, from: data)
}

func cleanupPendingBackupIfNeeded(appSupportRoot: URL, runningTag: String) throws {
  let marker = appSupportRoot.appendingPathComponent(".pending-update-backup.json")
  guard FileManager.default.fileExists(atPath: marker.path) else { return }
  let pending = try JSONDecoder().decode(PendingUpdateBackup.self, from: Data(contentsOf: marker))
  guard pending.expectedTag == runningTag else { return }
  let backup = URL(fileURLWithPath: pending.backupPath)
  if FileManager.default.fileExists(atPath: backup.path) {
    try FileManager.default.removeItem(at: backup)
  }
  try FileManager.default.removeItem(at: marker)
}

private func updateShellQuote(_ value: String) -> String {
  "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

/// AppleScript receives a single literal; shell paths inside it are independently shell-quoted.
func updateAdminAppleScript(_ shellCommand: String) -> String {
  let escaped = shellCommand.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
  return "do shell script \"\(escaped)\" with administrator privileges"
}

struct UpdateSwapSpec {
  let oldPID: Int32
  let target: URL
  let staged: URL
  let backup: URL
  let failed: URL
  let marker: URL
  let workDir: URL
  let mount: URL
  let admin: Bool
  /// Detached helper writes a PendingUpdateResult here after the app quits; read+cleared on next launch.
  var resultFile = URL(fileURLWithPath: "/dev/null")
  /// Release tag being installed; embedded verbatim in the helper's result reports.
  var targetTag = ""
  /// Detached helper appends progress lines here (appSupportRoot/logs/updater.log in production).
  var updateLog: URL?
  /// Seconds the helper waits for the running app to quit before cancelling the update.
  var adminWaitSeconds: Int?
  var relaunchCommand = "/usr/bin/open -n \"$TARGET\""
  var osascriptPath = "/usr/bin/osascript"
}

func updateAdminSwapCommand(_ spec: UpdateSwapSpec) -> String {
  let target = updateShellQuote(spec.target.path), staged = updateShellQuote(spec.staged.path)
  let backup = updateShellQuote(spec.backup.path), new = updateShellQuote(spec.target.path + ".new")
  // Never overwrite a previous recovery artifact. Keep the backup user-removable on startup.
  let owner = "\(getuid()):\(getgid())"
  return "test ! -e \(backup) && test ! -e \(new) && /bin/mv \(target) \(backup) && { /bin/cp -a \(staged) \(new) && /bin/chmod -R a+rX \(new) && /usr/sbin/chown -R \(owner) \(backup) && /bin/mv \(new) \(target) || { /bin/rm -rf \(new); /bin/mv \(backup) \(target); exit 1; }; }"
}

func updateAdminRollbackCommand(_ spec: UpdateSwapSpec) -> String {
  let target = updateShellQuote(spec.target.path), backup = updateShellQuote(spec.backup.path)
  let failed = updateShellQuote(spec.failed.path)
  return "test ! -e \(failed) && /bin/mv \(target) \(failed) && { /bin/mv \(backup) \(target) || { /bin/mv \(failed) \(target); exit 1; }; } && /bin/rm -rf \(failed)"
}

func updateSwapScript(_ spec: UpdateSwapSpec) -> String {
  let swap = updateShellQuote(updateAdminAppleScript(updateAdminSwapCommand(spec)))
  let rollback = updateShellQuote(updateAdminAppleScript(updateAdminRollbackCommand(spec)))
  let osa = updateShellQuote(spec.osascriptPath)
  let adminSwap = "\(osa) -e \(swap)"
  let adminRollback = "\(osa) -e \(rollback)"
  let adminTimeout = spec.adminWaitSeconds.map { String($0) } ?? "15"
  // Result JSON payloads are encoded in Swift (never shell-escaped inside the script) and single-quoted here.
  let resultTimeout = updateShellQuote(updateSwapResultJSON(
    status: "failed",
    reason: "The running app did not quit within \(adminTimeout) seconds; the update was cancelled and nothing was changed.",
    targetTag: spec.targetTag))
  let resultAdminSwap = updateShellQuote(updateSwapResultJSON(
    status: "failed",
    reason: "The authorization prompt was cancelled or the privileged swap failed; your previous version is still running.",
    targetTag: spec.targetTag))
  let resultMove = updateShellQuote(updateSwapResultJSON(
    status: "failed",
    reason: "Could not move the app aside to start the update; nothing was changed.",
    targetTag: spec.targetTag))
  let resultStagedMove = updateShellQuote(updateSwapResultJSON(
    status: "failed",
    reason: "Could not install the staged update; your previous version was restored.",
    targetTag: spec.targetTag))
  let resultRollback = updateShellQuote(updateSwapResultJSON(
    status: "rolled-back",
    reason: "The new version failed to relaunch; your previous version was restored. The update can be retried.",
    targetTag: spec.targetTag))
  let resultLog = updateShellQuote(spec.updateLog?.path ?? "/dev/null")
  return """
  #!/bin/sh
  trap '' HUP INT
  OLD_PID=\(spec.oldPID)
  TARGET=\(updateShellQuote(spec.target.path))
  STAGED=\(updateShellQuote(spec.staged.path))
  BACKUP=\(updateShellQuote(spec.backup.path))
  FAILED=\(updateShellQuote(spec.failed.path))
  MARKER=\(updateShellQuote(spec.marker.path))
  WORK=\(updateShellQuote(spec.workDir.path))
  MOUNT=\(updateShellQuote(spec.mount.path))
  RESULT=\(updateShellQuote(spec.resultFile.path))
  TARGET_TAG=\(updateShellQuote(spec.targetTag))
  ADMIN_WAIT=\(adminTimeout)
  relaunch() ( \(spec.relaunchCommand) )
  cleanup() {
    /usr/bin/hdiutil detach "$MOUNT" -quiet >/dev/null 2>&1 || true
    /bin/rm -rf "$WORK"
  }
  # $1: pre-encoded result JSON (status/reason/targetTag)
  report() { printf '%s' "$1" > "$RESULT" 2>/dev/null || true; }
  log() { printf '[%s] %s\n' "$(/bin/date '+%H:%M:%S')" "$1" >> \(resultLog) 2>/dev/null || true; }
  log "swap helper started: waiting up to ${ADMIN_WAIT}s for pid $OLD_PID to exit"
  i=0
  while kill -0 "$OLD_PID" 2>/dev/null; do
    if [ "$i" -ge $((ADMIN_WAIT * 10)) ]; then
      log "timed out waiting for pid $OLD_PID; update cancelled"
      report \(resultTimeout)
      /bin/rm -rf "$STAGED"
      /bin/rm -f "$MARKER"
      cleanup
      exit 1
    fi
    /bin/sleep 0.1
    i=$((i + 1))
  done
  log "old process exited; performing \(spec.admin ? "privileged" : "user") swap"
  if [ \(spec.admin ? "1" : "0") = 1 ]; then
    if ! \(adminSwap); then
      log "privileged swap failed or cancelled"
      report \(resultAdminSwap)
      /bin/rm -f "$MARKER"
      cleanup
      relaunch || true
      exit 1
    fi
  else
    if [ -e "$BACKUP" ] || ! /bin/mv "$TARGET" "$BACKUP"; then
      log "could not move the running app aside"
      report \(resultMove)
      /bin/rm -rf "$STAGED"
      /bin/rm -f "$MARKER"
      cleanup
      relaunch || true
      exit 1
    fi
    if ! /bin/mv "$STAGED" "$TARGET"; then
      log "staged install failed; restoring previous app"
      report \(resultStagedMove)
      if /bin/mv "$BACKUP" "$TARGET"; then /bin/rm -f "$MARKER"; fi
      /bin/rm -rf "$STAGED"
      cleanup
      relaunch || true
      exit 1
    fi
  fi
  cleanup
  log "swap complete; relaunching"
  if relaunch; then log "relaunch succeeded"; exit 0; fi
  log "relaunch failed; attempting rollback"
  if [ \(spec.admin ? "1" : "0") = 1 ]; then
    if \(adminRollback); then
      log "rollback via privileged command succeeded"
      report \(resultRollback)
      /bin/rm -f "$MARKER"
    fi
  else
    if [ ! -e "$FAILED" ] && /bin/mv "$TARGET" "$FAILED"; then
      if /bin/mv "$BACKUP" "$TARGET"; then
        log "rollback to previous version succeeded"
        report \(resultRollback)
        /bin/rm -rf "$FAILED"
        /bin/rm -f "$MARKER"
      else
        /bin/mv "$FAILED" "$TARGET" || true
      fi
    fi
  fi
  relaunch || true
  log "exiting after failed relaunch"
  exit 1
  """
}

/// Single-quoted JSON literal for the swap helper's result reports (built in Swift, shell-safe by construction).
func updateSwapResultJSON(status: String, reason: String, targetTag: String) -> String {
  let payload: [String: String] = ["status": status, "reason": reason, "targetTag": targetTag]
  if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
     let text = String(data: data, encoding: .utf8) {
    return text
  }
  return "{\"status\":\"failed\",\"reason\":\"Update failed\",\"targetTag\":\"\"}"
}

func cleanupOrphanedStagingBundles(near target: URL) {
  let fm = FileManager.default
  let parent = target.deletingLastPathComponent()
  guard let entries = try? fm.contentsOfDirectory(at: parent, includingPropertiesForKeys: nil) else { return }
  for entry in entries where entry.lastPathComponent.hasPrefix(".WhatsUpAI.app.staging-") {
    try? fm.removeItem(at: entry)
  }
}

private func acquireCrossProcessInstallLock(at lockURL: URL) throws -> Int32 {
  let fm = FileManager.default
  try fm.createDirectory(at: lockURL.deletingLastPathComponent(), withIntermediateDirectories: true)
  for attempt in 0..<2 {
    let fd = Darwin.open(lockURL.path, O_CREAT | O_EXCL | O_WRONLY, 0o600)
    if fd >= 0 {
      let pidText = "\(getpid())\n"
      _ = pidText.withCString { Darwin.write(fd, $0, strlen($0)) }
      return fd
    }
    if errno == EEXIST && attempt == 0 {
      if let raw = try? String(contentsOf: lockURL, encoding: .utf8),
         let pid = Int32(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
         pid > 1,
         (Darwin.kill(pid, 0) == 0 || errno == EPERM) {
        throw UpdateInstallError.message("Another WhatsUpAI update installation (PID \(pid)) is already in progress.")
      }
      try? fm.removeItem(at: lockURL)
      continue
    }
    throw UpdateInstallError.message("An update installation is already in progress.")
  }
  throw UpdateInstallError.message("An update installation is already in progress.")
}

final class UpdateInstaller {
  private static let lock = NSLock()
  private static var installing = false
  let target: URL
  let appSupportRoot: URL
  let transport: UpdateTransport
  let publicKeyBase64: String?
  let keyring: [String: String]
  let mounter: UpdateDiskMounter
  let oldPID: Int32
  let forceAdmin: Bool?
  let relaunchCommand: String
  let osascriptPath: String
  let spawnHelper: Bool
  let adminWaitSeconds: Int?

  init(target: URL, appSupportRoot: URL, transport: UpdateTransport = URLSessionUpdateTransport(timeout: 30, resourceTimeout: 1800),
       publicKeyBase64: String? = nil, keyring: [String: String] = whatsUpAIUpdatePublicKeys,
       mounter: UpdateDiskMounter = HdiutilUpdateMounter(),
       oldPID: Int32 = getpid(), forceAdmin: Bool? = nil, relaunchCommand: String = "/usr/bin/open -n \"$TARGET\"",
       osascriptPath: String = "/usr/bin/osascript", spawnHelper: Bool = true, adminWaitSeconds: Int? = nil) {
    self.target = target; self.appSupportRoot = appSupportRoot; self.transport = transport
    self.publicKeyBase64 = publicKeyBase64; self.keyring = keyring; self.mounter = mounter; self.oldPID = oldPID
    self.forceAdmin = forceAdmin; self.relaunchCommand = relaunchCommand; self.osascriptPath = osascriptPath
    self.spawnHelper = spawnHelper; self.adminWaitSeconds = adminWaitSeconds
  }

  /// Runs on a background queue. Returns the helper script URL after handing off ownership.
  func install(release: GitHubRelease, progress: (String) -> Void, stopPreview: () -> Void) throws -> URL {
    UpdateInstaller.lock.lock()
    guard !UpdateInstaller.installing else {
      UpdateInstaller.lock.unlock()
      throw UpdateInstallError.message("An update installation is already in progress.")
    }
    UpdateInstaller.installing = true
    UpdateInstaller.lock.unlock()
    defer { UpdateInstaller.lock.lock(); UpdateInstaller.installing = false; UpdateInstaller.lock.unlock() }
    let lockFile = appSupportRoot.appendingPathComponent(".update-install.lock")
    let lockFD = try acquireCrossProcessInstallLock(at: lockFile)
    defer {
      Darwin.close(lockFD)
      try? FileManager.default.removeItem(at: lockFile)
    }
    try preflightInstallTarget(bundleURL: target)
    let fm = FileManager.default
    guard fm.fileExists(atPath: target.path) else { throw UpdateInstallError.message("The app to update no longer exists.") }
    let temporaryRoot = ProcessInfo.processInfo.environment["TMPDIR"].map { URL(fileURLWithPath: $0, isDirectory: true) } ?? fm.temporaryDirectory
    let work = temporaryRoot.appendingPathComponent("whatsupai-update-\(UUID().uuidString)", isDirectory: true)
    try fm.createDirectory(at: work, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    var mount: URL?
    var staged: URL?
    var markerWritten = false
    var handedOff = false
    let marker = appSupportRoot.appendingPathComponent(".pending-update-backup.json")
    defer {
      if let mount = mount { mounter.detach(mount) }
      if !handedOff {
        if let staged = staged { try? fm.removeItem(at: staged) }
        if markerWritten { try? fm.removeItem(at: marker) }
        try? fm.removeItem(at: work)
      }
    }
    let names = [whatsUpAIUpdateDmgName, whatsUpAIUpdateDmgName + ".sha256", whatsUpAIUpdateDmgName + ".manifest.json", whatsUpAIUpdateDmgName + ".manifest.json.sig"]
    progress("Downloading…")
    for name in names {
      guard let asset = release.assets.first(where: { $0.name == name }),
            let url = URL(string: asset.browserDownloadUrl), url.scheme == "https", url.host != nil else {
        throw UpdateInstallError.download("Missing or invalid asset \(name).")
      }
      try transport.download(url, to: work.appendingPathComponent(name))
    }
    let dmg = work.appendingPathComponent(names[0])
    let actual = try sha256Hex(ofFileAt: dmg)
    let shaText = try String(contentsOf: work.appendingPathComponent(names[1]), encoding: .utf8)
    guard parseSha256File(shaText) == actual else { throw UpdateInstallError.message("DMG SHA-256 checksum does not match.") }
    progress("Verifying signature…")
    let manifest = try Data(contentsOf: work.appendingPathComponent(names[2]))
    let signature = try String(contentsOf: work.appendingPathComponent(names[3]), encoding: .utf8)
    if case .failure(let error) = verifySignedManifest(manifestData: manifest, signatureBase64: signature,
      expectedTag: release.tagName, expectedBundleId: whatsUpAIUpdateBundleId, expectedDmgName: whatsUpAIUpdateDmgName,
      actualDmgSha256: actual, publicKeyBase64: publicKeyBase64, keyring: keyring) {
      throw UpdateInstallError.message("Signed update manifest rejected: \(error)")
    }
    progress("Mounting DMG…")
    let attached = try mounter.attach(dmg)
    mount = attached
    let source = attached.appendingPathComponent("WhatsUpAI.app", isDirectory: true)
    try verifyUpdateBundle(source, expectedTag: release.tagName)
    let parent = target.deletingLastPathComponent()
    let admin = forceAdmin ?? !(fm.isWritableFile(atPath: target.path) && fm.isWritableFile(atPath: parent.path))
    let suffix = "\(getpid())-\(UUID().uuidString)"
    let stage = (admin ? work : parent).appendingPathComponent(".WhatsUpAI.app.staging-\(suffix)")
    staged = stage
    let copy = try runUpdateCommand("/bin/cp", ["-a", source.path, stage.path])
    guard copy.status == 0 else { throw UpdateInstallError.message("Could not stage update: \(updateCommandError(copy))") }
    try verifyUpdateBundle(stage, expectedTag: release.tagName)
    let backup = (admin ? appSupportRoot : parent).appendingPathComponent(".WhatsUpAI.app.backup-\(suffix)")
    let failed = parent.appendingPathComponent(".WhatsUpAI.app.failed-\(suffix)")
    // Do not overwrite an unresolved recovery marker — unless its backup is already gone, in which case the
    // marker is stale and is removed here so a missing backup can never permanently lock out future updates.
    if fm.fileExists(atPath: marker.path) {
      if let pending = try? JSONDecoder().decode(PendingUpdateBackup.self, from: Data(contentsOf: marker)),
         !fm.fileExists(atPath: pending.backupPath) {
        try? fm.removeItem(at: marker)
      } else {
        throw UpdateInstallError.message("A previous update backup is still pending; resolve it before updating again.")
      }
    }
    progress("Installing & relaunching…")
    try fm.createDirectory(at: appSupportRoot, withIntermediateDirectories: true)
    let markerTemp = appSupportRoot.appendingPathComponent(".pending-update-backup-\(UUID().uuidString).tmp")
    defer { try? fm.removeItem(at: markerTemp) }
    try JSONEncoder().encode(PendingUpdateBackup(backupPath: backup.path, expectedTag: release.tagName)).write(to: markerTemp)
    try fm.moveItem(at: markerTemp, to: marker)
    markerWritten = true
    let logsDir = appSupportRoot.appendingPathComponent("logs", isDirectory: true)
    try? fm.createDirectory(at: logsDir, withIntermediateDirectories: true)
    let updateLog = logsDir.appendingPathComponent("updater.log")
    if !fm.fileExists(atPath: updateLog.path) {
      _ = fm.createFile(atPath: updateLog.path, contents: nil)
    }
    let resultFile = appSupportRoot.appendingPathComponent(pendingUpdateResultFile)
    let spec = UpdateSwapSpec(oldPID: oldPID, target: target, staged: stage, backup: backup, failed: failed,
                              marker: marker, workDir: work, mount: attached, admin: admin,
                              resultFile: resultFile, targetTag: release.tagName, updateLog: updateLog,
                              adminWaitSeconds: adminWaitSeconds,
                              relaunchCommand: relaunchCommand, osascriptPath: osascriptPath)
    let script = work.appendingPathComponent("swap.sh")
    try Data(updateSwapScript(spec).utf8).write(to: script)
    stopPreview()
    if spawnHelper {
      let helper = Process()
      helper.executableURL = URL(fileURLWithPath: "/bin/sh")
      helper.arguments = [script.path]
      helper.standardInput = FileHandle.nullDevice
      let logHandle = FileHandle(forWritingAtPath: updateLog.path)
      _ = try? logHandle?.seekToEnd()
      helper.standardOutput = logHandle ?? FileHandle.nullDevice
      helper.standardError = logHandle ?? FileHandle.nullDevice
      try helper.run()
      try? logHandle?.close()
    }
    handedOff = true
    return script
  }
}

// MARK: - U3 integration tests

final class U3FolderMounter: UpdateDiskMounter {
  let root: URL
  var attaches = 0
  var detaches = 0
  init(_ root: URL) { self.root = root }
  func attach(_ dmg: URL) throws -> URL { attaches += 1; return root }
  func detach(_ mount: URL) { detaches += 1 }
}

private final class U3RealMounter: UpdateDiskMounter {
  private let real = HdiutilUpdateMounter()
  private(set) var mounted: URL?
  func attach(_ dmg: URL) throws -> URL {
    let url = try real.attach(dmg)
    mounted = url
    return url
  }
  func detach(_ mount: URL) { real.detach(mount) }
}

func runUpdaterU3SelfTests() -> (checks: Int, failures: [String], notes: [String]) {
  let fm = FileManager.default
  let temporaryRoot = ProcessInfo.processInfo.environment["TMPDIR"].map { URL(fileURLWithPath: $0, isDirectory: true) } ?? fm.temporaryDirectory
  let root = temporaryRoot.resolvingSymlinksInPath().appendingPathComponent("whatsupai-u3-\(UUID().uuidString)", isDirectory: true)
  var checks = 0, failures: [String] = [], notes: [String] = []
  func expect(_ condition: Bool, _ label: String) { checks += 1; if !condition { failures.append(label) } }
  defer { try? fm.removeItem(at: root) }
  do {
    try fm.createDirectory(at: root, withIntermediateDirectories: true)
    for (path, expected) in [
      ("/Volumes/WhatsUpAI/WhatsUpAI.app", "/Applications"),
      ("/private/var/folders/test/AppTranslocation/abc/WhatsUpAI.app", "/Applications"),
      (root.appendingPathComponent("not-an-app").path, ".app"),
    ] {
      do { try preflightInstallTarget(bundleURL: URL(fileURLWithPath: path)); expect(false, "preflight rejects \(path)") }
      catch { expect(error.localizedDescription.contains(expected), "preflight rejects \(path) with guidance: \(error)") }
    }
    let linkTarget = root.appendingPathComponent("original.app")
    try fm.createDirectory(at: linkTarget, withIntermediateDirectories: true)
    let link = root.appendingPathComponent("linked.app")
    try fm.createSymbolicLink(at: link, withDestinationURL: linkTarget)
    do { try preflightInstallTarget(bundleURL: link); expect(false, "symlink rejected") }
    catch { expect(error.localizedDescription.contains("symbolic link"), "symlink rejected with guidance") }
    // Living under a symlinked parent directory is fine; only the .app bundle itself must be real.
    let realParent = root.appendingPathComponent("preflight-real-parent", isDirectory: true)
    try fm.createDirectory(at: realParent.appendingPathComponent("WhatsUpAI.app"), withIntermediateDirectories: true)
    let linkedParent = root.appendingPathComponent("preflight-linked-parent", isDirectory: true)
    try fm.createSymbolicLink(at: linkedParent, withDestinationURL: realParent)
    do { try preflightInstallTarget(bundleURL: linkedParent.appendingPathComponent("WhatsUpAI.app")); expect(true, "app under a symlinked parent passes preflight") }
    catch { expect(false, "app under a symlinked parent passes preflight: \(error)") }

    func makeApp(_ app: URL, tag: String, bundleID: String = whatsUpAIUpdateBundleId, sign: Bool = true) throws {
      let macos = app.appendingPathComponent("Contents/MacOS", isDirectory: true)
      try fm.createDirectory(at: macos, withIntermediateDirectories: true)
      try fm.copyItem(atPath: "/usr/bin/true", toPath: macos.appendingPathComponent("WhatsUpAI").path)
      let plist: [String: Any] = ["CFBundleExecutable": "WhatsUpAI", "CFBundleIdentifier": bundleID,
                                  "CFBundlePackageType": "APPL", "WhatsUpAIReleaseTag": tag]
      try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0).write(to: app.appendingPathComponent("Contents/Info.plist"))
      if sign {
        let result = try runUpdateCommand("/usr/bin/codesign", ["--force", "--sign", "-", "--deep", app.path])
        guard result.status == 0 else { throw UpdateInstallError.message("fixture codesign: \(updateCommandError(result))") }
      }
    }
    func tag(_ app: URL) -> String? {
      guard let data = try? Data(contentsOf: app.appendingPathComponent("Contents/Info.plist")),
            let info = (try? PropertyListSerialization.propertyList(from: data, options: [], format: nil)) as? [String: Any] else { return nil }
      return info["WhatsUpAIReleaseTag"] as? String
    }
    let tagNew = "v0.2.0", tagOld = "v0.1.0"
    let image = root.appendingPathComponent("image", isDirectory: true)
    try makeApp(image.appendingPathComponent("WhatsUpAI.app"), tag: tagNew)
    let key = Curve25519.Signing.PrivateKey()
    let names = [whatsUpAIUpdateDmgName, whatsUpAIUpdateDmgName + ".sha256", whatsUpAIUpdateDmgName + ".manifest.json", whatsUpAIUpdateDmgName + ".manifest.json.sig"]
    func fixture(_ dmg: Data, manifestTag: String = "v0.2.0", signer: Curve25519.Signing.PrivateKey? = nil, keyId: String? = nil) throws -> (GitHubRelease, MockUpdateTransport) {
      let release = try JSONDecoder().decode(GitHubRelease.self, from: JSONSerialization.data(withJSONObject: mockRelease(tagNew, assets: names)))
      let digest = SHA256.hash(data: dmg).map { String(format: "%02x", $0) }.joined()
      let manifest = try JSONEncoder().encode(UpdateManifest(schemaVersion: 1, tag: manifestTag, bundleId: whatsUpAIUpdateBundleId, dmgName: whatsUpAIUpdateDmgName, dmgSha256: digest, createdAt: "2026-12-03T00:00:00Z", keyId: keyId))
      let signature = try (signer ?? key).signature(for: manifest).base64EncodedString()
      let payloads = [dmg, Data("\(digest)  \(names[0])\n".utf8), manifest, Data(signature.utf8)]
      let transport = MockUpdateTransport()
      for (asset, data) in zip(release.assets, payloads) { transport.responses[asset.browserDownloadUrl] = UpdateHTTPResponse(status: 200, headers: [:], body: data) }
      return (release, transport)
    }
    func workspace(_ name: String) throws -> (URL, URL) {
      let dir = root.appendingPathComponent(name, isDirectory: true)
      let support = dir.appendingPathComponent("support", isDirectory: true)
      try fm.createDirectory(at: support, withIntermediateDirectories: true)
      let target = dir.appendingPathComponent("WhatsUpAI.app")
      try makeApp(target, tag: tagOld)
      return (target, support)
    }
    func helper(_ script: URL) throws -> Int32 { try runUpdateCommand("/bin/sh", [script.path]).status }
    let pub = key.publicKey.rawRepresentation.base64EncodedString()
    let mockDmg = Data("test image bytes".utf8)
    let markerCommand = "/usr/libexec/PlistBuddy -c 'Print :WhatsUpAIReleaseTag' \"$TARGET/Contents/Info.plist\" >> " + updateShellQuote(root.appendingPathComponent("relaunch.log").path)

    do {
      let (target, support) = try workspace("happy ' $HOME")
      let (release, transport) = try fixture(mockDmg)
      let mounter = U3FolderMounter(image)
      let installer = UpdateInstaller(target: target, appSupportRoot: support, transport: transport, publicKeyBase64: pub, mounter: mounter, oldPID: 99999999, relaunchCommand: markerCommand, spawnHelper: false)
      var progress: [String] = [], stops = 0, busyRejected = false
      let script = try installer.install(release: release, progress: { text in
        progress.append(text)
        if text == "Downloading…" {
          do { _ = try installer.install(release: release, progress: { _ in }, stopPreview: {} ) }
          catch { busyRejected = error.localizedDescription.contains("already in progress") }
        }
      }, stopPreview: { stops += 1 })
      expect(busyRejected, "concurrent installation rejected")
      expect(progress == ["Downloading…", "Verifying signature…", "Mounting DMG…", "Installing & relaunching…"] && stops == 1, "progress order and stop after verification")
      expect(mounter.attaches == 1 && mounter.detaches == 1, "mount detached after staging")
      let marker = support.appendingPathComponent(".pending-update-backup.json")
      let pending = try JSONDecoder().decode(PendingUpdateBackup.self, from: Data(contentsOf: marker))
      expect(try helper(script) == 0, "direct helper succeeds")
      let signed = try runUpdateCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", target.path]).status == 0
      expect(tag(target) == tagNew && signed, "installed app has new tag and valid signature")
      expect(tag(URL(fileURLWithPath: pending.backupPath)) == tagOld, "old app preserved as backup")
      try cleanupPendingBackupIfNeeded(appSupportRoot: support, runningTag: tagOld)
      expect(fm.fileExists(atPath: pending.backupPath), "wrong running tag preserves backup")
      try cleanupPendingBackupIfNeeded(appSupportRoot: support, runningTag: tagNew)
      expect(!fm.fileExists(atPath: pending.backupPath) && !fm.fileExists(atPath: marker.path), "matching running tag removes backup and marker")
    }
    do {
      let (target, support) = try workspace("detached-helper")
      let (release, transport) = try fixture(mockDmg)
      let dummy = Process()
      dummy.executableURL = URL(fileURLWithPath: "/bin/sleep")
      dummy.arguments = ["3"]
      try dummy.run()
      let installer = UpdateInstaller(target: target, appSupportRoot: support, transport: transport, publicKeyBase64: pub, mounter: U3FolderMounter(image), oldPID: dummy.processIdentifier, relaunchCommand: markerCommand)
      _ = try installer.install(release: release, progress: { _ in }, stopPreview: {})
      expect(tag(target) == tagOld, "detached helper waits for old process")
      dummy.waitUntilExit()
      let deadline = Date().addingTimeInterval(10)
      while tag(target) != tagNew && Date() < deadline { Thread.sleep(forTimeInterval: 0.1) }
      expect(tag(target) == tagNew, "detached helper performs swap after process exits")
      try cleanupPendingBackupIfNeeded(appSupportRoot: support, runningTag: tagNew)
    }
    for variant in ["sha", "manifest", "signer", "tag", "bundle", "unsigned"] {
      let (target, support) = try workspace("negative-\(variant)")
      let (release, transport) = try fixture(mockDmg, manifestTag: variant == "tag" ? "v9.0.0" : tagNew, signer: variant == "signer" ? Curve25519.Signing.PrivateKey() : nil)
      if variant == "sha" { transport.responses[release.assets[1].browserDownloadUrl] = UpdateHTTPResponse(status: 200, headers: [:], body: Data("bad checksum".utf8)) }
      if variant == "manifest" { transport.responses[release.assets[2].browserDownloadUrl] = UpdateHTTPResponse(status: 200, headers: [:], body: Data("tampered".utf8)) }
      var folder = image
      if variant == "bundle" || variant == "unsigned" {
        folder = root.appendingPathComponent("image-\(variant)")
        try makeApp(folder.appendingPathComponent("WhatsUpAI.app"), tag: tagNew, bundleID: variant == "bundle" ? "com.example.wrong" : whatsUpAIUpdateBundleId, sign: variant != "unsigned")
      }
      let mounter = U3FolderMounter(folder)
      let installer = UpdateInstaller(target: target, appSupportRoot: support, transport: transport, publicKeyBase64: pub, mounter: mounter, oldPID: 99999999, spawnHelper: false)
      var stopped = false, rejected = false
      do { _ = try installer.install(release: release, progress: { _ in }, stopPreview: { stopped = true }) }
      catch { rejected = true }
      expect(rejected && !stopped && tag(target) == tagOld, "\(variant) rejected before stop and swap")
      if variant == "bundle" || variant == "unsigned" {
        expect(mounter.attaches == 1 && mounter.detaches == 1, "\(variant) detaches after rejection")
      } else { expect(mounter.attaches == 0, "\(variant) rejected before mount") }
    }
    // --- Pending backup marker reconciliation ---
    do {
      let inspectRoot = root.appendingPathComponent("inspect-support", isDirectory: true)
      try fm.createDirectory(at: inspectRoot, withIntermediateDirectories: true)
      expect(try inspectPendingBackup(appSupportRoot: inspectRoot, runningTag: tagNew) == .none, "no marker -> .none")
      let markerURL = inspectRoot.appendingPathComponent(".pending-update-backup.json")
      let bakApp = inspectRoot.appendingPathComponent("bak.app")
      try makeApp(bakApp, tag: tagOld)
      try JSONEncoder().encode(PendingUpdateBackup(backupPath: bakApp.path, expectedTag: tagNew)).write(to: markerURL)
      expect(try inspectPendingBackup(appSupportRoot: inspectRoot, runningTag: tagNew) == .retained(PendingUpdateBackup(backupPath: bakApp.path, expectedTag: tagNew)), "matching running tag -> retained")
      expect(try inspectPendingBackup(appSupportRoot: inspectRoot, runningTag: "v0.0.9") == .mismatched(PendingUpdateBackup(backupPath: bakApp.path, expectedTag: tagNew)), "other running tag -> mismatched")
      try fm.removeItem(at: bakApp)
      expect(try inspectPendingBackup(appSupportRoot: inspectRoot, runningTag: tagNew) == .staleMarkerRemoved && !fm.fileExists(atPath: markerURL.path), "missing backup -> stale marker removed")
      try Data("not json".utf8).write(to: markerURL)
      expect(try inspectPendingBackup(appSupportRoot: inspectRoot, runningTag: tagNew) == .staleMarkerRemoved, "corrupt marker removed instead of blocking")
    }
    // Installer: a stale marker (backup already gone) is cleared and the install proceeds.
    do {
      let (target, support) = try workspace("stale-marker")
      let (release, transport) = try fixture(mockDmg)
      let staleMarker = support.appendingPathComponent(".pending-update-backup.json")
      try JSONEncoder().encode(PendingUpdateBackup(backupPath: support.appendingPathComponent("gone.app").path, expectedTag: tagNew)).write(to: staleMarker)
      let installer = UpdateInstaller(target: target, appSupportRoot: support, transport: transport, publicKeyBase64: pub, mounter: U3FolderMounter(image), oldPID: 99999999, relaunchCommand: markerCommand, spawnHelper: false)
      let script = try installer.install(release: release, progress: { _ in }, stopPreview: {})
      expect(try helper(script) == 0 && tag(target) == tagNew, "stale marker (missing backup) does not block install")
      try cleanupPendingBackupIfNeeded(appSupportRoot: support, runningTag: tagNew)
    }
    // Installer: a marker whose backup still exists still blocks, naming the pending backup.
    do {
      let (target, support) = try workspace("live-marker")
      let (release, transport) = try fixture(mockDmg)
      let keptBackup = support.appendingPathComponent("kept-backup.app")
      try makeApp(keptBackup, tag: tagOld)
      try JSONEncoder().encode(PendingUpdateBackup(backupPath: keptBackup.path, expectedTag: tagOld)).write(to: support.appendingPathComponent(".pending-update-backup.json"))
      let installer = UpdateInstaller(target: target, appSupportRoot: support, transport: transport, publicKeyBase64: pub, mounter: U3FolderMounter(image), oldPID: 99999999, relaunchCommand: markerCommand, spawnHelper: false)
      var message = ""
      do { _ = try installer.install(release: release, progress: { _ in }, stopPreview: {}) }
      catch { message = error.localizedDescription }
      expect(message.contains("previous update backup") && tag(target) == tagOld && fm.fileExists(atPath: keptBackup.path), "live backup marker still blocks install: \(message)")
      try? fm.removeItem(at: keptBackup)
    }

    for variant in ["swap", "relaunch", "admin"] {
      let (target, support) = try workspace("rollback-\(variant)")
      let (release, transport) = try fixture(mockDmg)
      let fakeOSA = root.appendingPathComponent("fake-osascript")
      try Data("#!/bin/sh\nexit 1\n".utf8).write(to: fakeOSA)
      try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: fakeOSA.path)
      let relaunch = variant == "relaunch" ? "[ \"$(/usr/libexec/PlistBuddy -c 'Print :WhatsUpAIReleaseTag' \"$TARGET/Contents/Info.plist\")\" = 'v0.1.0' ]" : "true"
      let installer = UpdateInstaller(target: target, appSupportRoot: support, transport: transport, publicKeyBase64: pub, mounter: U3FolderMounter(image), oldPID: 99999999, forceAdmin: variant == "admin", relaunchCommand: relaunch, osascriptPath: fakeOSA.path, spawnHelper: false)
      let script = try installer.install(release: release, progress: { _ in }, stopPreview: {})
      if variant == "swap" {
        let staged = try fm.contentsOfDirectory(at: target.deletingLastPathComponent(), includingPropertiesForKeys: nil).first { $0.lastPathComponent.hasPrefix(".WhatsUpAI.app.staging-") }!
        try fm.removeItem(at: staged)
      }
      expect(try helper(script) != 0 && tag(target) == tagOld, "\(variant) failure preserves or restores old app")
      expect(!fm.fileExists(atPath: support.appendingPathComponent(".pending-update-backup.json").path), "\(variant) failure clears marker")
      let resultFile = support.appendingPathComponent(pendingUpdateResultFile)
      let result = try JSONDecoder().decode(PendingUpdateResult.self, from: Data(contentsOf: resultFile))
      let expectedStatus = variant == "relaunch" ? "rolled-back" : "failed"
      let expectedReason = variant == "swap" ? "restored" : (variant == "relaunch" ? "restored" : "cancelled")
      expect(result.status == expectedStatus && result.reason.contains(expectedReason) && result.targetTag == tagNew,
        "\(variant) reports result (status \(result.status), tag \(result.targetTag))")
      try fm.removeItem(at: resultFile)
    }
    let tricky = root.appendingPathComponent("path ' \" $HOME")
    let spec = UpdateSwapSpec(oldPID: 1, target: tricky.appendingPathComponent("WhatsUpAI.app"), staged: tricky.appendingPathComponent("stage"), backup: tricky.appendingPathComponent("backup"), failed: tricky.appendingPathComponent("failed"), marker: tricky.appendingPathComponent("marker"), workDir: tricky, mount: tricky, admin: true)
    let admin = updateAdminSwapCommand(spec), apple = updateAdminAppleScript(admin)
    expect(admin.contains("'\\''") && apple.contains("with administrator privileges") && !apple.contains("open -n"), "admin command quotes paths and does not elevate relaunch")

    // --- Q5: 4-level quoting round trip (Swift -> shell -> AppleScript -> POSIX shell), no execution ---
    do {
      let trickyRT = root.appendingPathComponent("rt '\" $HOME; /usr/bin/touch PWNED-should-not-run", isDirectory: true)
      try fm.createDirectory(at: trickyRT, withIntermediateDirectories: true)
      let rtSpec = UpdateSwapSpec(oldPID: 1, target: trickyRT.appendingPathComponent("WhatsUpAI.app"), staged: trickyRT.appendingPathComponent("stage"), backup: trickyRT.appendingPathComponent("backup"), failed: trickyRT.appendingPathComponent("failed"), marker: trickyRT.appendingPathComponent("marker"), workDir: trickyRT, mount: trickyRT, admin: true)
      let rtCmd = updateAdminSwapCommand(rtSpec)
      let rtApple = updateAdminAppleScript(rtCmd)
      // Decode the exact AppleScript string literal via /usr/bin/osascript -e (a bare literal is only
      // evaluated, never executed), then compare byte-for-byte with the POSIX shell command.
      let inner = String(rtApple.dropFirst("do shell script ".count).dropLast(" with administrator privileges".count))
      let decoded = try runUpdateCommand("/usr/bin/osascript", ["-e", inner])
      let decodedText = String(data: decoded.output, encoding: .utf8)?.trimmingCharacters(in: .newlines) ?? "\(decoded.status)"
      expect(decoded.status == 0 && decodedText == rtCmd, "AppleScript literal decodes byte-for-byte via /usr/bin/osascript")
      expect(!fm.fileExists(atPath: root.appendingPathComponent("PWNED-should-not-run").path), "decoding never executes the payload")
    }

    // --- Q1: elevated osascript success path. The shim strips the admin suffix, decodes the AppleScript
    // literal with /usr/bin/osascript, and runs the extracted command as the current user. ---
    do {
      let (target, support) = try workspace("admin-shim")
      let (release, transport) = try fixture(mockDmg)
      let evalLog = root.appendingPathComponent("admin-shim-eval.log")
      let shim = root.appendingPathComponent("shim-osascript")
      let shimBody = """
      #!/bin/sh
      payload="$2"
      case "$payload" in
        *" with administrator privileges") payload="${payload%" with administrator privileges"}" ;;
      esac
      printf '%s\n' "$payload" >> \(updateShellQuote(evalLog.path))
      inner="${payload#do shell script }"
      inner="${inner%" with administrator privileges"}"
      cmd="$(/usr/bin/osascript -e "$inner")" || exit 1
      /bin/sh -c "$cmd"
      """
      try Data(shimBody.utf8).write(to: shim)
      try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: shim.path)
      let installer = UpdateInstaller(target: target, appSupportRoot: support, transport: transport, publicKeyBase64: pub,
        mounter: U3FolderMounter(image), oldPID: 99999999, forceAdmin: true, relaunchCommand: markerCommand,
        osascriptPath: shim.path, spawnHelper: false)
      let script = try installer.install(release: release, progress: { _ in }, stopPreview: {})
      expect(try helper(script) == 0, "elevated swap via evaluating shim succeeds")
      expect(tag(target) == tagNew, "shimmed admin swap installs \(tagNew)")
      expect((try runUpdateCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", target.path])).status == 0, "shimmed admin swap passes codesign")
      let pending = try JSONDecoder().decode(PendingUpdateBackup.self, from: Data(contentsOf: support.appendingPathComponent(".pending-update-backup.json")))
      let backupApp = URL(fileURLWithPath: pending.backupPath)
      expect(tag(backupApp) == tagOld, "backup holds \(tagOld) after admin swap")
      expect((try runUpdateCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", backupApp.path])).status == 0, "backup still passes codesign")
      // The helper saw the AppleScript byte-exactly through the swap script's shell quoting layer.
      let recorded = try String(contentsOf: evalLog, encoding: .utf8).split(separator: "\n").map(String.init)
      expect(recorded.count == 1 && recorded[0].hasPrefix("do shell script \"") && recorded[0].hasSuffix("\""), "shim received the exact AppleScript payload")
      expect(recorded[0].contains(updateShellQuote(target.path)) && recorded[0].contains(updateShellQuote(backupApp.path)), "payload carries the exact quoted paths")
      // The updater log captured helper progress.
      let updateLog = try String(contentsOf: support.appendingPathComponent("logs/updater.log"), encoding: .utf8)
      expect(updateLog.contains("swap helper started") && updateLog.contains("relaunch succeeded"), "detached helper wrote updater.log")
      expect(!fm.fileExists(atPath: support.appendingPathComponent(pendingUpdateResultFile).path), "successful swap writes no result file")
      // Rollback: run updateAdminRollbackCommand directly as the current user.
      let rollbackSpec = UpdateSwapSpec(oldPID: 1, target: target, staged: target, backup: backupApp,
        failed: support.appendingPathComponent("rollfailed.app"), marker: support.appendingPathComponent(".pending-update-backup.json"),
        workDir: support, mount: support, admin: true)
      let rb = try runUpdateCommand("/bin/sh", ["-c", updateAdminRollbackCommand(rollbackSpec)])
      expect(rb.status == 0 && tag(target) == tagOld, "rollback command restores \(tagOld)")
      expect((try runUpdateCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", target.path])).status == 0, "restored app passes codesign")
      expect(!fm.fileExists(atPath: rollbackSpec.failed.path), "rollback removes the failed directory")
      try cleanupPendingBackupIfNeeded(appSupportRoot: support, runningTag: tagNew)
    }

    // --- Q3: timeout while the old process refuses to exit ---
    do {
      let (target, support) = try workspace("timeout")
      let (release, transport) = try fixture(mockDmg)
      let dummy = Process()
      dummy.executableURL = URL(fileURLWithPath: "/bin/sleep")
      dummy.arguments = ["10"]
      try dummy.run()
      let installer = UpdateInstaller(target: target, appSupportRoot: support, transport: transport, publicKeyBase64: pub,
        mounter: U3FolderMounter(image), oldPID: dummy.processIdentifier, relaunchCommand: markerCommand,
        spawnHelper: false, adminWaitSeconds: 1)
      let script = try installer.install(release: release, progress: { _ in }, stopPreview: {})
      expect(try helper(script) != 0, "timeout exits nonzero")
      dummy.terminate()
      expect(tag(target) == tagOld && !fm.fileExists(atPath: support.appendingPathComponent(".pending-update-backup.json").path), "timeout leaves the old app and clears the marker")
      let result = try JSONDecoder().decode(PendingUpdateResult.self, from: Data(contentsOf: support.appendingPathComponent(pendingUpdateResultFile)))
      expect(result.status == "failed" && result.reason.contains("did not quit") && result.targetTag == tagNew, "timeout reports a failed result")
      try fm.removeItem(at: support.appendingPathComponent(pendingUpdateResultFile))
    }

    // --- F1: UpdateInstaller production keyring path (publicKeyBase64 == nil) accepts rotated keyId ---
    do {
      let (target, support) = try workspace("keyring-rotation")
      let rotatedKey = Curve25519.Signing.PrivateKey()
      let rotatedPub = rotatedKey.publicKey.rawRepresentation.base64EncodedString()
      let ring = [whatsUpAIUpdateDefaultKeyId: pub, "2027-01-ed25519-2": rotatedPub]
      let (release, transport) = try fixture(mockDmg, signer: rotatedKey, keyId: "2027-01-ed25519-2")
      let installer = UpdateInstaller(target: target, appSupportRoot: support, transport: transport,
        publicKeyBase64: nil, keyring: ring, mounter: U3FolderMounter(image), oldPID: 99999999,
        relaunchCommand: markerCommand, spawnHelper: false)
      let script = try installer.install(release: release, progress: { _ in }, stopPreview: {})
      expect(try helper(script) == 0 && tag(target) == tagNew, "UpdateInstaller installs with rotated keyId via keyring")
      try cleanupPendingBackupIfNeeded(appSupportRoot: support, runningTag: tagNew)
    }

    // --- Q2: updateSwapResultJSON escapes newlines/tabs/quotes cleanly ---
    do {
      let raw = updateSwapResultJSON(status: "failed", reason: "line1\nline2\t\"quoted\"", targetTag: "v0.2.0\nodd")
      let decoded = try JSONDecoder().decode(PendingUpdateResult.self, from: Data(raw.utf8))
      expect(decoded.reason == "line1\nline2\t\"quoted\"" && decoded.targetTag == "v0.2.0\nodd", "updateSwapResultJSON preserves control chars as valid JSON")
    }

    // --- Q7 & Q8: cross-process O_EXCL lock + orphaned staging cleanup ---
    do {
      let (target, support) = try workspace("lock-and-staging")
      let (release, transport) = try fixture(mockDmg)
      let lockURL = support.appendingPathComponent(".update-install.lock")
      let sleeper = Process()
      sleeper.executableURL = URL(fileURLWithPath: "/bin/sleep")
      sleeper.arguments = ["5"]
      try sleeper.run()
      try Data("\(sleeper.processIdentifier)\n".utf8).write(to: lockURL)
      let installer = UpdateInstaller(target: target, appSupportRoot: support, transport: transport,
        publicKeyBase64: pub, mounter: U3FolderMounter(image), oldPID: 99999999, relaunchCommand: markerCommand, spawnHelper: false)
      var liveBlocked = false
      do { _ = try installer.install(release: release, progress: { _ in }, stopPreview: {}) }
      catch { liveBlocked = error.localizedDescription.contains("already in progress") }
      sleeper.terminate()
      sleeper.waitUntilExit()
      expect(liveBlocked, "cross-process lock blocks concurrent install while holder PID is alive")
      // Stale lock (dead PID) is reclaimed automatically.
      try Data("99999999\n".utf8).write(to: lockURL)
      let orphan = target.deletingLastPathComponent().appendingPathComponent(".WhatsUpAI.app.staging-stale-123")
      try fm.createDirectory(at: orphan, withIntermediateDirectories: true)
      cleanupOrphanedStagingBundles(near: target)
      expect(!fm.fileExists(atPath: orphan.path), "cleanupOrphanedStagingBundles removes stale staging dirs")
      let script = try installer.install(release: release, progress: { _ in }, stopPreview: {})
      expect(try helper(script) == 0 && tag(target) == tagNew, "stale cross-process lock is reclaimed cleanly")
      try cleanupPendingBackupIfNeeded(appSupportRoot: support, runningTag: tagNew)
    }

    // The actual hdiutil seam is mandatory when the platform permits disk images.
    let dmg = root.appendingPathComponent("real.dmg")
    let create = try runUpdateCommand("/usr/bin/hdiutil", ["create", "-volname", "WhatsUpAI U3", "-srcfolder", image.path, "-ov", "-format", "UDZO", dmg.path])
    if create.status != 0 && updateCommandError(create).contains("Device not configured") {
      notes.append("hdiutil create: Device not configured (sandbox); run --test-updater-u3 outside sandbox for real DMG swap")
    } else if create.status != 0 {
      expect(false, "real DMG creation: \(updateCommandError(create))")
    } else {
      let (target, support) = try workspace("real-dmg")
      let (release, transport) = try fixture(Data(contentsOf: dmg))
      let mounter = U3RealMounter()
      let dummy = Process()
      dummy.executableURL = URL(fileURLWithPath: "/bin/sleep")
      dummy.arguments = ["3"]
      try dummy.run()
      let installer = UpdateInstaller(target: target, appSupportRoot: support, transport: transport, publicKeyBase64: pub, mounter: mounter, oldPID: dummy.processIdentifier, relaunchCommand: markerCommand)
      _ = try installer.install(release: release, progress: { _ in }, stopPreview: {})
      dummy.waitUntilExit()
      let deadline = Date().addingTimeInterval(10)
      while tag(target) != tagNew && Date() < deadline { Thread.sleep(forTimeInterval: 0.1) }
      expect(tag(target) == tagNew, "real mounted DMG installs after old process exits")
      expect((try runUpdateCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", target.path])).status == 0, "real DMG installed bundle passes codesign")
      let info = try runUpdateCommand("/usr/bin/hdiutil", ["info", "-plist"])
      let infoText = String(data: info.output, encoding: .utf8) ?? ""
      expect(info.status == 0 && mounter.mounted != nil && !infoText.contains(mounter.mounted!.path), "real DMG detached after install")
      try cleanupPendingBackupIfNeeded(appSupportRoot: support, runningTag: tagNew)
      expect(!fm.fileExists(atPath: support.appendingPathComponent(".pending-update-backup.json").path), "real DMG backup cleaned on startup")
    }
  } catch {
    failures.append("test setup or execution: \(error)")
  }
  return (checks, failures, notes)
}
