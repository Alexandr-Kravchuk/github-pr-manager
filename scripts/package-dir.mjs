// `npm run package:dir`: electron-builder --dir, signed on macOS by an identity
// of the release's own team when the machine has one.
//
// Why: the keychain item "PR Dashboard Safe Storage" (the key that decrypts the
// stored Jira/Upsource tokens) has a partition list. "Always Allow" adds the
// app's `teamid:` there — or, for a signature with no Team ID, its `cdhash:`,
// which changes on every build. With no Developer ID in the keychain,
// electron-builder falls back to the first non-Apple certificate it finds (on
// one machine a self-signed "AI Voice Editor Code Signing"), so every local
// build asked for the login keychain password again. An "Apple Development"
// certificate of the release team signs with `teamid:<RELEASE_TEAM_ID>`, the
// partition the installed release already holds: one more "Always Allow" for
// the new signature, then no prompt across rebuilds.
//
// Nothing changes when CSC_NAME, CSC_LINK or CSC_IDENTITY_AUTO_DISCOVERY is set,
// off macOS, with a Developer ID Application identity (electron-builder picks
// it itself), or with no such Apple Development identity. The release
// (scripts/release-mac.sh) does not go through this script.
import { execFileSync, spawnSync } from "node:child_process";
import process from "node:process";
import { pathToFileURL } from "node:url";

/** The Team ID the release is signed with (Developer ID Application: CREATIO EMEA LTD). */
export const RELEASE_TEAM_ID = "CEXMT7WP8F";

/** Identity names from `security find-identity -v -p codesigning` output. */
export function identityNames(findIdentityOutput) {
  const names = [];
  for (const line of findIdentityOutput.split("\n")) {
    const m = /^\s*\d+\)\s+[0-9A-F]{40}\s+"(.+)"\s*$/.exec(line);
    if (m) names.push(m[1]);
  }
  return names;
}

/**
 * The identity to sign a local build with, or null to leave the choice to
 * electron-builder. `teamOf(name)` returns the certificate's subject OU.
 */
export function pickLocalIdentity(names, teamOf, teamId = RELEASE_TEAM_ID) {
  if (names.some((n) => n.startsWith("Developer ID Application:"))) return null;
  for (const name of names) {
    if (!name.startsWith("Apple Development:")) continue;
    let team = null;
    try {
      team = teamOf(name);
    } catch {
      team = null;
    }
    if (team === teamId) return name;
  }
  return null;
}

function certificateTeam(name) {
  const pem = execFileSync("security", ["find-certificate", "-c", name, "-p"], { encoding: "utf8" });
  const subject = execFileSync("openssl", ["x509", "-noout", "-subject"], { input: pem, encoding: "utf8" });
  const m = /OU\s*=\s*([A-Z0-9]+)/.exec(subject);
  return m ? m[1] : null;
}

function localIdentity() {
  if (process.platform !== "darwin") return null;
  const env = process.env;
  if (env.CSC_NAME || env.CSC_LINK || env.CSC_IDENTITY_AUTO_DISCOVERY) return null;
  try {
    const out = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
    return pickLocalIdentity(identityNames(out), certificateTeam);
  } catch {
    return null;
  }
}

function main() {
  const identity = localIdentity();
  const env = { ...process.env };
  if (identity) {
    env.CSC_NAME = identity;
    console.log(`[package-dir] signing with "${identity}" (team ${RELEASE_TEAM_ID}), so the keychain keeps "Always Allow" across builds`);
  }
  const r = spawnSync("npx", ["--no-install", "electron-builder", "--dir", ...process.argv.slice(2)], {
    stdio: "inherit",
    env,
    shell: process.platform === "win32",
  });
  process.exit(r.status ?? 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
