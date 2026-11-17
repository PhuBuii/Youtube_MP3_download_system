// Copies the FFmpeg.wasm runtime into public/ffmpeg so it is served as static files:
//   - @ffmpeg/core:   ffmpeg-core.js + ffmpeg-core.wasm
//   - @ffmpeg/ffmpeg: the internal worker (worker.js + const.js + errors.js)
// The worker must be static (passed via classWorkerURL): when the Vite dev server
// serves it from node_modules it injects /@vite/client into the nested worker,
// which crashes silently and makes ffmpeg.load() hang forever.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");
const destDir = path.resolve(frontendDir, "public", "ffmpeg");

/** Walk up from frontend/ looking for node_modules/<name> (works with npm workspaces). */
function findPackageDir(name) {
  let dir = frontendDir;
  while (true) {
    const candidate = path.join(dir, "node_modules", ...name.split("/"));
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  console.log(`Copied: ${path.relative(frontendDir, to)}`);
}

const coreDir = findPackageDir("@ffmpeg/core");
const ffmpegDir = findPackageDir("@ffmpeg/ffmpeg");
if (!coreDir || !ffmpegDir) {
  // Exit 0 so npm install can finish; the script runs again on the next install.
  console.log("[Notice] @ffmpeg packages not installed yet. Skipping copy step.");
  process.exit(0);
}

const coreSource = ["dist/esm", "dist/umd", "dist"]
  .map((sub) => path.join(coreDir, sub))
  .find((dir) => fs.existsSync(path.join(dir, "ffmpeg-core.js")));
if (!coreSource) {
  console.warn("[Warning] ffmpeg-core.js not found in @ffmpeg/core. Skipping.");
  process.exit(0);
}

for (const file of fs.readdirSync(coreSource)) {
  if (file.startsWith("ffmpeg-core.") && /\.(js|wasm)$/.test(file)) {
    copy(path.join(coreSource, file), path.join(destDir, file));
  }
}

for (const file of ["worker.js", "const.js", "errors.js"]) {
  copy(path.join(ffmpegDir, "dist", "esm", file), path.join(destDir, "esm", file));
}

console.log("FFmpeg runtime files copied successfully.");
