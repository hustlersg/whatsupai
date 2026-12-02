#!/usr/bin/env node
// Sign (or verify) the WhatsUpAI update manifest for a release .dmg.
//
// Sign:
//   WHATSUPAI_UPDATE_SIGNING_KEY="$(cat key.pem)" \
//   node macos/sign-manifest.mjs --tag v0.2.0 --dmg dist/WhatsUpAI-macOS.dmg --out-dir dist \
//     [--bundle-id com.whatsupai.launcher] [--require-key]
//
// Verify (cross-check in tests):
//   node macos/sign-manifest.mjs --verify --manifest m.json --sig m.json.sig \
//     --pub-b64 <base64 raw 32-byte key> --dmg x.dmg --tag v0.2.0 [--bundle-id com.whatsupai.launcher]
//
// Signature is Ed25519 over the exact UTF-8 bytes of <dmgName>.manifest.json,
// written as base64 of the raw 64-byte signature to <dmgName>.manifest.json.sig.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_BUNDLE_ID = "com.whatsupai.launcher";
const FLAGS = new Set(["verify", "require-key"]);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`Unexpected argument: ${a}`);
    const key = a.slice(2);
    if (FLAGS.has(key)) {
      args[key] = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    args[key] = value;
  }
  return args;
}

function need(args, names) {
  for (const n of names) {
    if (!args[n]) throw new Error(`Missing required --${n}`);
  }
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// Ed25519 SPKI DER prefix + 32 raw bytes.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function publicKeyFromRawB64(b64) {
  const raw = Buffer.from(b64, "base64");
  if (raw.length !== 32) throw new Error(`Public key must be 32 raw bytes, got ${raw.length}`);
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

function sign(args) {
  need(args, ["tag", "dmg", "out-dir"]);
  const pem = (process.env.WHATSUPAI_UPDATE_SIGNING_KEY ?? "").trim();
  if (!pem) {
    const msg = "WHATSUPAI_UPDATE_SIGNING_KEY is not set (configure it in GitHub Settings -> Secrets and variables -> Actions).";
    if (args["require-key"]) {
      console.error(`ERROR: ${msg} (--require-key was passed)`);
      return 1;
    }
    console.warn(`WARNING: ${msg} Skipping manifest signing; the updater will fall back to Open Release Page.`);
    return 0;
  }

  const privateKey = crypto.createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== "ed25519") {
    console.error(`ERROR: signing key must be Ed25519, got ${privateKey.asymmetricKeyType}`);
    return 1;
  }

  const dmgName = path.basename(args.dmg);
  const manifest = {
    schemaVersion: 1,
    keyId: args["key-id"] || "2026-12-ed25519-1",
    tag: args.tag,
    bundleId: args["bundle-id"] || DEFAULT_BUNDLE_ID,
    dmgName,
    dmgSha256: sha256File(args.dmg),
    createdAt: new Date().toISOString(),
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  const signature = crypto.sign(null, manifestBytes, privateKey);

  fs.mkdirSync(args["out-dir"], { recursive: true });
  const manifestPath = path.join(args["out-dir"], `${dmgName}.manifest.json`);
  const sigPath = `${manifestPath}.sig`;
  fs.writeFileSync(manifestPath, manifestBytes);
  fs.writeFileSync(sigPath, signature.toString("base64") + "\n");
  console.log(`Signed manifest: ${manifestPath}`);
  console.log(`Signature:       ${sigPath}`);
  return 0;
}

function verify(args) {
  need(args, ["manifest", "sig", "pub-b64", "dmg", "tag"]);
  const fail = (why) => {
    console.error(`VERIFY FAIL: ${why}`);
    return 1;
  };

  const manifestBytes = fs.readFileSync(args.manifest);
  const sig = Buffer.from(fs.readFileSync(args.sig, "utf8").trim(), "base64");
  if (sig.length !== 64) return fail(`signature must be 64 raw bytes, got ${sig.length}`);

  const publicKey = publicKeyFromRawB64(args["pub-b64"]);
  if (!crypto.verify(null, manifestBytes, publicKey, sig)) return fail("Ed25519 signature mismatch");

  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch (e) {
    return fail(`manifest is not valid JSON: ${e.message}`);
  }
  if (manifest.schemaVersion !== 1) return fail(`schemaVersion ${manifest.schemaVersion} !== 1`);
  if (manifest.tag !== args.tag) return fail(`tag ${manifest.tag} !== ${args.tag}`);
  const bundleId = args["bundle-id"] || DEFAULT_BUNDLE_ID;
  if (manifest.bundleId !== bundleId) return fail(`bundleId ${manifest.bundleId} !== ${bundleId}`);
  const dmgName = path.basename(args.dmg);
  if (manifest.dmgName !== dmgName) return fail(`dmgName ${manifest.dmgName} !== ${dmgName}`);
  const actual = sha256File(args.dmg);
  if (manifest.dmgSha256 !== actual) return fail(`dmgSha256 ${manifest.dmgSha256} !== ${actual}`);

  console.log("VERIFY OK");
  return 0;
}

try {
  const args = parseArgs(process.argv.slice(2));
  process.exit(args.verify ? verify(args) : sign(args));
} catch (e) {
  console.error(`ERROR: ${e.message}`);
  process.exit(1);
}
