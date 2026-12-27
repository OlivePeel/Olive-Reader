import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

console.log("Building Olive Reader Windows NSIS installer...");
const build = spawnSync(npmCmd, ["run", "tauri", "build", "--", "--bundles", "nsis"], {
  cwd: rootDir,
  stdio: "inherit",
  shell: process.platform === "win32",
});

if (build.status !== 0) {
  console.error(`Installer build failed with exit code ${build.status ?? 1}`);
  process.exit(build.status ?? 1);
}

const nsisDir = path.join(rootDir, "src-tauri", "target", "release", "bundle", "nsis");
if (!fs.existsSync(nsisDir)) {
  console.error(`NSIS output directory not found: ${nsisDir}`);
  process.exit(1);
}

const tauriConf = JSON.parse(
  fs.readFileSync(path.join(rootDir, "src-tauri", "tauri.conf.json"), "utf8"),
);
const version = tauriConf.version;

const setupCandidates = fs
  .readdirSync(nsisDir)
  .filter((name) => name.toLowerCase().endsWith("-setup.exe"));

const setupExe =
  setupCandidates.find((name) => name.includes(`_${version}_`)) ??
  setupCandidates
    .map((name) => ({
      name,
      mtimeMs: fs.statSync(path.join(nsisDir, name)).mtimeMs,
    }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0]?.name;

if (!setupExe) {
  console.error(`No *-setup.exe found in ${nsisDir}`);
  process.exit(1);
}

const sourcePath = path.join(nsisDir, setupExe);
const outDir = path.join(rootDir, "installer");
const destPath = path.join(outDir, "Olive-Reader-Setup.exe");

fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(sourcePath, destPath);

const bytes = fs.statSync(destPath).size;
const mb = (bytes / (1024 * 1024)).toFixed(2);
console.log(`Installer ready: ${destPath} (${mb} MB)`);
