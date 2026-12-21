// node scripts/make-icon.mjs — refresh the runtime PNGs after editing
// build/icon.svg. electron-builder uses the SVG directly for ICNS and ICO.
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runIconsTool } from "app-builder-lib/out/toolsets/icons.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const outDir = await mkdtemp(join(tmpdir(), "prd-icons-"));
try {
  await runIconsTool({ inputFile: join(root, "build/icon.svg"), outputFormat: "set", outDir });
  await copyFile(join(outDir, "512x512.png"), join(root, "build/icon.png"));
  await copyFile(join(outDir, "128x128.png"), join(root, "src/renderer/src/assets/logo.png"));
} finally {
  await rm(outDir, { recursive: true, force: true });
}
