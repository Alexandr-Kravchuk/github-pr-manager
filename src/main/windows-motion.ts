/**
 * Animations in a Windows remote desktop session.
 *
 * Windows keeps a second set of desktop settings for an RDP session
 * (`HKCU\Remote\<session>`) and turns the animations off in it, whatever the
 * user chose. Chromium reads that as `prefers-reduced-motion: reduce`, so
 * nothing in the app moved over RDP. The user's own choice stays in
 * `HKCU\Control Panel\Desktop`: while it allows animations, Chromium is told to.
 *
 * Kept free of `electron` imports so the decision is unit-testable.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";

export const FULL_MOTION_SWITCH = "force-prefers-no-reduced-motion";

/**
 * Whether `reg query` output for `UserPreferencesMask` allows animations: bit
 * 33 of the mask, what SPI_GETCLIENTAREAANIMATION reads. Null when it can't be told.
 */
export function animationsAllowed(regOutput: string): boolean | null {
  const hex = /UserPreferencesMask\s+REG_BINARY\s+([0-9a-f]+)/i.exec(regOutput)?.[1];
  if (!hex || hex.length < 10) return null;
  return (parseInt(hex.slice(8, 10), 16) & 0x02) !== 0;
}

function readOwnMask(): string {
  const reg = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
  return execFileSync(reg, ["query", "HKCU\\Control Panel\\Desktop", "/v", "UserPreferencesMask"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 2000,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/** True only when the user's own setting allows animations; else Chromium decides, as before. */
export function shouldForceMotion(platform: NodeJS.Platform, read: () => string = readOwnMask): boolean {
  if (platform !== "win32") return false;
  try {
    return animationsAllowed(read()) === true;
  } catch {
    return false;
  }
}
