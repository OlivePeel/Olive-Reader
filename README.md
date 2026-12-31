<div align="center">
  <img src="src-tauri/icons/128x128@2x.png" alt="Olive Reader" width="84" height="84" />
  <h1>Olive Reader</h1>
  <p>A calm, all-in-one desktop reader for books, light novels, manga, comics, and documents on Windows.</p>
  <p>
    <a href="https://github.com/OlivePeel/Olive-Reader/releases/download/v1.4.0/Olive-Reader-Setup.exe"><strong>Download Olive Reader for Windows (v1.4.0)</strong></a>
  </p>
  <p>
    <a href="https://github.com/OlivePeel/Olive-Reader/releases/tag/v1.4.0">View v1.4.0 Release Notes</a>
  </p>
</div>

---

## Install on Windows (10 / 11)

1. Click **[Olive-Reader-Setup.exe](https://github.com/OlivePeel/Olive-Reader/releases/download/v1.4.0/Olive-Reader-Setup.exe)** to download the installer.
2. Run **Olive-Reader-Setup.exe** and **choose the folder** where you want Olive Reader installed. Everything stays neatly inside that folder.
   - If Windows shows *"Windows protected your PC"* (common for new independent apps), click **More info**, then **Run anyway**.
   - To update later, run a newer **Olive-Reader-Setup.exe** over your existing installation. It removes old application files and runtime caches while keeping your `library/` folder, reading progress, shelves, bookmarks, and settings.
3. Open **Olive Reader** from the Start Menu or your desktop shortcut.

---

## What You Can Read

- **Books & Light Novels:** EPUB 2/3, TXT, and Markdown
- **Manga & Comics:** CBZ, CBR, CB7, and folders of images

---

## Highlights

- **Made to Feel Like a Real Book:** Open-book two-page spread, single-page, or continuous scroll modes with four warm paper-and-ink themes (*Parchment & Olive*, *Aged Sepia*, *Candlelight Dusk*, and *Midnight Ink*).
- **Manga & Comic Friendly:** Left-to-right (default) or right-to-left reading, full-height edge-to-edge auto-sizing, automatic wide-spread detection, persisted spread offset (`O`), smooth scroll-wheel zoom with live percentage and magnetic snap-to-fit catch, click-and-drag panning, square magnifying loupe (`L`), vertical webtoon scroll, auto-hiding top bar with a 3-column chapter switcher, hover bottom progress bar with live page/spread thumbnail previews, seamless previous/next chapter navigation, and lossless right-click image copy.
- **Suwayomi Integration:** Optional built-in portable Suwayomi-Server (kept inside `./data/suwayomi/`) or external server support with All Sources browsing and parallel search, per-series and batch **Check for New Chapters** (Updates tab), a background Downloads queue, automatic library rescan on completion, and automatic page-cache cleanup.
- **AniList Tracking:** Built-in one-click AniList sign-in (stored portably in `./data/anilist.json`), a sidebar AniList manager, per-series linking and **Auto-Update** toggle (in Series view, the AniList modal, and the reader Book Info drawer), and automatic background chapter sync.
- **Simple Organization:** Default library folders (*Books*, *Light Novels*, *Manga*, *Comics*, *Documents*), custom folders with editable names and icons, custom shelves with drag-and-drop and bulk management, and **Recently Read** default sorting across both books and series with remembered sort preferences.
- **Series Management & Rotating Covers:** Bulk-edit all volumes in a series (name, library folder, author, reading status, tags, shelves) and pick one or multiple chapter/novel thumbnails that swap on each load.
- **Use Folders You Already Have:** Copy files into your library or link existing folders on your PC without moving or copying anything.
- **Quick Progress Catch-Up:** Mark finished volumes in a series or set how far into a book you are when adding new books, plus completion rate, series progress, folder breakdown, and format stats.
- **Precision Bookmarks & Search:** Bookmark a sentence, custom text selection, or whole page, plus inline footnote popups, in-book search, and exportable bookmarks.
- **Easy Backups:** Everything—your books, progress, shelves, bookmarks, fonts, and settings—stays neatly inside one portable folder you can copy to a USB drive or another PC.

---

## Build from Source

Prerequisites: Node.js 22+, Rust/Cargo (MSVC toolchain), and Windows 10/11 with WebView2 runtime.

```powershell
npm install
npm run tauri dev
```

### Verification

```powershell
npm run typecheck
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
cargo check --manifest-path src-tauri/Cargo.toml --all-targets
```

### Build the Windows Installer

```powershell
npm run build:installer
```

This builds the NSIS setup wizard and copies it to `installer/Olive-Reader-Setup.exe` locally (gitignored) for uploading to GitHub Releases.
