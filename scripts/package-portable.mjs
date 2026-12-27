import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const releaseExeCandidates = [
  path.join(rootDir, "src-tauri", "target", "release", "OliveReader.exe"),
  path.join(rootDir, "src-tauri", "target", "release", "olive-reader.exe"),
];

const sourceExe = releaseExeCandidates.find((candidate) => fs.existsSync(candidate));

if (!sourceExe) {
  console.error("Release executable not found. Run `npm run tauri build -- --no-bundle` first.");
  console.error("Checked:", releaseExeCandidates.join(", "));
  process.exit(1);
}

const outDir = path.join(rootDir, "dist-portable", "Olive Reader");
const categories = ["Books", "Light Novels", "Manga", "Comics", "Documents"];
const dataDirs = [
  "cache/covers",
  "fonts",
  "dictionaries",
  "logs",
  "webview",
];

fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(sourceExe, path.join(outDir, "OliveReader.exe"));

for (const category of categories) {
  fs.mkdirSync(path.join(outDir, "library", category), { recursive: true });
}

for (const rel of dataDirs) {
  fs.mkdirSync(path.join(outDir, "data", rel), { recursive: true });
}

const readmeNote = [
  "Olive Reader Portable Folder",
  "===========================",
  "",
  "Place your books, light novels, manga, comics, and PDFs inside ./library/",
  "using the matching category subfolder (or add your own top-level folder).",
  "",
  "All settings, reading progress, SQLite database, cover cache, fonts,",
  "dictionaries, logs, and WebView2 state are stored inside ./data/.",
  "",
  "You can move this entire folder to any location or USB drive on Windows 10/11.",
  "",
].join("\r\n");

fs.writeFileSync(path.join(outDir, "PORTABLE.txt"), readmeNote, "utf8");

console.log(`Portable package created at: ${outDir}`);
