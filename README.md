# Library Reader

An Obsidian plugin that turns a vault full of PDFs into a reading room. You find a book from the keyboard and read it in Obsidian's PDF viewer. Its note opens in Obsidian's own editor beside it, in the same source-note format CORE uses. You can search the text of one book or the whole library, gather books into project folders, and keep a front page of what's new, what you're reading and what needs fixing.

It is built for large personal libraries: thousands of PDFs (plus EPUBs, documents, images and audio) in folders, usually one folder per author.

Desktop only, because it reads files directly. It is plain JavaScript with no build step and no dependencies.

## Getting started

1. **Open your library folder as an Obsidian vault**, so the folder that holds your books is the vault root. The Reading Room is its own vault, separate from CORE.
2. **Install the plugin.** Copy this folder (`main.js`, `styles.css`, `manifest.json`) to `<vault>/.obsidian/plugins/library-reader/`.
3. **Enable it** in **Settings → Community plugins**.
4. **Keep "Automatically update internal links" on** (Settings → Files and links). A note finds its book through a link, so when you rename or move a book in Obsidian, the link has to follow it.
5. **Leave out folders that aren't books**, such as a folder of templates, under **Folders left out of the library**.
6. **Optional:** install the **Archivo** font. The desks use it for book titles, and fall back to Helvetica or Arial without it.

On first start, the plugin opens:
- the **Library** panel in the left sidebar
- the **Reference desk** as a tab

### Coming from version 0.2

Version 0.2 kept notes as `<book>.notes.md` files in a folder outside the vault, edited in a panel of their own. That panel is gone. On first start, 0.3 remembers the old folder under **Settings → Library Reader → Old notes folder**.

**Convert** (or the command *Convert old notes*) makes a source note in the vault for each old note whose book is in the library and has no source note yet. It keeps the old note's text and its `created`, `tags`, `description` and other keys of your own. It drops `pdf`, `size` and `hash`, which the new format doesn't use.

The old files are only read, never changed or deleted. A report listing what was converted and what was skipped goes in the notes folder. Try it on a copy of the vault first if you have many notes.

## Source notes

Each book has one Markdown note inside the vault, in CORE's format:

```markdown
---
title: "The Human Condition"
author:
  - "Arendt, Hannah"
type: Paper
file: "[[Arendt, Hannah. The Human Condition.pdf]]"
Article:
project:
Topics:
tags:
bibliography:
created: 2026-12-03
---

![[Arendt, Hannah. The Human Condition.pdf]]

> labour, work and action (p. 7)
claim: action is the only activity that goes on directly between people
```

- **Where notes go.** A new note goes beside its book, as in CORE: `Arendt, Hannah/Arendt, Hannah. The Human Condition.md`. Notes already in the notes folder (`_Notes` by default) still work.
- **How a note finds its book.** Through its `file:` property, or the first PDF it embeds. Any note in the vault that points at a book counts as that book's note, wherever it is.
- **Alt+N** opens the current book's note beside it, PDF on the left and note on the right, with the cursor at the end, ready to type. The note is made the first time. Pressed in the note, Alt+N goes back to the book. **Shift+Enter** in the library and **Annotate side by side** in a book's menu do the same.
- **Make note** (the pencil in a library PDF's header) does the same in one click: it makes `<Book>.md` beside the PDF, in CORE's source-note format with `title` and `author` read from the file name, and opens the two side by side. If the note already exists the button reads **Open note** and just opens it.
- **The book's embed** at the top of the note is hidden while the note sits beside its book, so the PDF isn't shown twice.
- **Quoting.** Select text in the PDF, right-click, and choose **Copy text to note**. It goes into the note as `> text (p. N)`. Broken lines are joined, hyphenated words mended and ligatures fixed. If the dictat or kodex plugins are enabled, **Search dictat** and **Search kodex** appear in the same menu.
- **Alt+G** inserts `(p. N) ` with the page the PDF beside the note is showing.
- **Marks.** A line starting with `claim:`, `move:`, `situation:`, `evidence:`, `use:`, `quarrel:` or `dull:` is a mark. The library and the desks show how many marks each book's note has.
- **Descriptions.** A `description:` key in a note's frontmatter is shown under the book on the reference desk.

## Projects

A project is a folder in the projects folder (`_Projects` by default) with a desk page inside it, `_<Title>Desk.md`:

```markdown
---
type: project
title: "Workshop annotations"
status: active
created: 2026-12-03
---

# Workshop annotations

## Aim
## Key questions
## Key ideas
## Working files
## Notes
```

- **+ new project** on the reference desk asks for a name and makes the folder and its page.
- **Moving books in.** Right-click a book (in the library, on a desk, or in the file explorer) and choose **Move to a project…**. The PDF moves into the project's folder, and its note moves with it and gets `project:` set. The book stays in the catalogue, since the projects folder is part of the library.
- **The project desk** shows the project's aim and the rest of its page as notes. The side column has boxes for **Key questions** and **Key ideas** (type and press Enter to add one; × removes it), and **Working files**: everything in the folder, plus any file the page links to.
  - Source notes open beside their PDF.
  - **+ add sources** makes a source note beside every PDF in the folder that has none.
  - **+ new note** makes a plain note in the folder.
  - **+ link a file** links a file from elsewhere in the vault under *Working files*.
- **mark done** hides a project from the reference desk; **reopen** brings it back.
- A lone page in the projects folder, with no folder of its own, shows with a **make desk** link that gives it one.

## The Reference desk

A front page for the library, opened as a tab with **Alt+D** or the ribbon button. It has CORE's AAAAARG look: a black bar with a ghost wordmark, and a fixed white page whatever the Obsidian theme.

- **The black bar:**
  - **Desk**, **Library**, **Text search** and **Noted** go to those views.
  - **Scripts ▾** lists the desk scripts in `_Code/Desk Scripts`.
  - **Ask** opens a new Claude chat, filled in but not sent, with the desk's background. On the reference desk that is your open projects and newest books; on a project desk, the project's books and page. It ends at "My question:" for you to finish. It opens in the Web viewer in the right sidebar if that core plugin is on, otherwise in the Claude app.
  - **Tweak** opens the Reading Room's own project in Claude, for asking for changes to the plugin. Set its id under **Claude project id** first.
  - On the right, a catalogue search box. Press Enter to run the search in the Library panel.
- **Newest**, the wide left column: the twelve most recently added books, grouped by day (*today*, *yesterday*, *thursday*…). Each shows its title, author and year, then its description if one is available, otherwise the folder, size and marks. The description comes from the note's `description:`, or from the PDF's own Subject metadata. Only small parts of each PDF are read, so even very large files are quick.
- **The right column**, in order:
  - **backup** and **+ new project**, as yellow links. Hover over backup to see when the last backup ran.
  - **Projects:** one box per open project, with its books and when it last changed.
  - **Recently opened:** the last six books you opened.
  - **Recent annotations:** the newest quotation or mark in each of your five most recently written notes. Click one to open the book with its note beside it.
  - **New requests:** a running list of books you want to get, kept as a Markdown checklist (default `New requests.md`). Type a title in the box and press Enter to add it. Tick items off in the file when they arrive.
  - **Needs fixing:** books that need attention, in four lists:

    | List | What it means |
    |---|---|
    | **Needs OCR** | PDFs with no text layer (scans), found by the text index |
    | **Too large** | Files bigger than a size you choose (100 MB by default) |
    | **Missing author** | No author could be read from the file name |
    | **Won't open** | PDFs the text reader couldn't read |

    **export** writes every flagged book to one Markdown file (default `Library fixes.md`). It contains a checklist per list, plus a block of full file paths, one per line, ready to paste into an OCR or compression script.

## Desk scripts

**Scripts ▾** lists the `.js` files in `<scripts folder>/Desk Scripts` (default `_Code/Desk Scripts`). Each script is a CommonJS module exporting `run(ctx)`. A `// name:` line and a `// description:` line near the top give its menu entry and tooltip.

`ctx` holds:
- `app`, `plugin` and `obsidian`
- `project`: the project desk's page, when the script is run from one
- `h`, a set of helpers:
  - dates: `day` and `clock`
  - names: `parseName` and `cleanName`
  - PDF text: `cleanPdfText` and `pdfBlock`
  - marks: `MARK_RE` and `readNote`
  - page sections: the `md*` helpers
  - dialogs: `pick`, `pickLabel` and `ask`
  - the library: `catalog`, `book`, `noteFor`, `makeBookNote`, `annotate`, `projects` and `openProject`

CORE's scripts that need pieces, the Massline or the calendar won't work here. Copy across only the ones that work on sources.

## Backup

The **backup** link (or the *Back up the library* command) keeps a copy of the whole vault in the backup folder, `I:\My Drive\_ReadingRoom` by default. Set it under **Settings → Library Reader → Backup folder**; it must be outside the vault.

- **The first backup** reads every file, so it is long. If the folder already holds a copy made by hand, files of the same size are left alone.
- **Later backups** copy only what changed. Renames and moves, whether made in Obsidian or elsewhere, are carried over as renames and moves, so Google Drive doesn't upload them again.
- **Large deletions are checked first.** If a backup would delete more than 25 files (or 5% of the library) from the copy, it asks before going ahead.
- **Files in the copy that no backup put there are never touched.**
- **The log.** Each backup adds what it did to a log in `_Backups` and starts a new one. Renames made in Obsidian are listed there as they happen.

## The Library panel

- **Catalogue.** Built from Obsidian's own file list, so even ~10,000 files load in well under a second. It skips:
  - system and temporary files (`desktop.ini`, `thumbs.db`, `.partial`, `.crdownload`, `.tmp`, `~$` lock files, Google Docs stubs)
  - dot-folders
  - the notes, scripts and backup-log folders
  - project pages and source notes
  - the requests and fixes files
  - any folders you leave out
- **File names.** Authors and titles are read from file names. The main convention is `Author, First. Title (Edition)`, for example:
  ```
  Arendt, Hannah. The Human Condition.pdf
  ```
  These are understood too:
  - `Author - Title`
  - surname-first names followed by a code or year (`Heidegger, Martin GA34 …`)
  - a leading year (`1807 Phenomenology of Spirit`)

  Abbreviations such as *Vol.*, *Ed.* and *Trans.* aren't mistaken for the end of an author's name.
- **Search.** Instant, with every word required to match the author, title or path. Accents and case are ignored, so `hegel phanomenologie` finds *Phänomenologie*. Matches in the author and title rank above matches only in the path, and more words in the author rank higher.
- **Views.** Search, Folders (with breadcrumbs), Pinned, Recent and Noted (most recently written notes first). A ✎ marks books that have notes, a ★ marks pinned books, and each row shows the note's marks.
- **Opening.** Enter opens the book in the main area and keeps the keyboard in the list. Shift+Enter opens it with its note beside it. Files Obsidian can't display open in their default program. Right-click a row for more options.

## Text search

- Finds a phrase in **This book**, the **Author** folder (the open book's author, subfolders included) or the **Whole library**. Accents and case are ignored, with options for whole word and regular expression.
- Each hit shows its page number and 20 words on each side (configurable). Library results are grouped by book, with a count per book.
- **Enter** or a click jumps to the page in the viewer and highlights the term. **Up** and **Down** move between hits, and **Esc** returns to the book.
- Text is read per page with pdf.js. Line-end hyphenation is rejoined (`phenom-` + `enology`), and loose accents from TeX-made PDFs are recombined (`F¨ur` → `Für`).
- Scans with no text layer are flagged rather than silently returning nothing.
- **The library index.** Whole-library search uses an index built in the background: press **Build index** in the panel or run the command.
  - It saves each book as it finishes, so it can be paused and resumed, and it resumes on the next start if it was running when Obsidian closed.
  - Pinned, recent and noted books are read first.
  - A book is read again only if its size or modification time changes.
  - Allow a few hours and a few GB of local storage for a library of ~10,000 books.

## Keyboard

Global hotkeys (defaults; rebind them in **Settings → Hotkeys**):

| Key | Action |
|---|---|
| Alt+L | Focus the library search |
| Alt+D | Open the Reference desk |
| Alt+N | Open the book's note beside it, or go back to the book |
| Alt+G | In a note: insert `(p. N) ` with the PDF's current page |
| Alt+F | Text search (Ctrl+Shift+F belongs to Obsidian's own search) |
| Alt+R | Show Rogetta (or your own web reference page); press again to go back to the book |

In the Library panel:

| Key | Action |
|---|---|
| `/` | Focus search |
| Up, Down, PageUp, PageDown | Move in the list |
| Enter / Shift+Enter | Open here / open with its note beside it |
| Esc | Clear the search box |
| Alt+1 … Alt+5 | Search, Folders, Pinned, Recent, Noted |
| Alt+P | Pin or unpin |
| Right or Enter / Left or Backspace | In Folders with an empty box: enter a folder / go up |

These commands have no default key but can be given one:
- annotate side by side
- start a new project
- move the current book into a project
- back up the library
- ask Claude from the desk
- convert old notes
- pin or unpin the current book
- open it in the default program
- rescan the library
- build or pause the text index
- export the fixes list
- open the requests list

## Web reference

**Alt+R** keeps one web page you consult often in the right sidebar. By default it opens [Rogetta](https://gmleuning.github.io/Rogetta/), but any dictionary, thesaurus or translation page works: change the address in settings. It uses Obsidian's Web viewer core plugin, which must be enabled. If a web tab at that address is already open, it is reused.

## Settings

**Settings → Library Reader**:

- **Library and notes:**
  - notes folder (`_Notes`)
  - folders left out
  - rows shown (400)
  - books kept in Recent (200)
  - recent books under an empty search (50)
  - open the Library panel on start
  - old notes folder, with **Convert**
- **Projects, scripts and Claude:** projects folder (`_Projects`), scripts folder (`_Code`), Claude project id for Tweak.
- **Text search:**
  - result cap (500)
  - words of context (20)
  - largest PDF to index (400 MB)
  - index status, with Build/Pause and Clear
- **Reference desk:**
  - open on start
  - requests file
  - fixes file
  - the size above which books count as too large (100 MB)
- **Backup:** backup folder, backup log folder (`_Backups`), **Back up now**.
- **Web reference:** the address Alt+R opens (Rogetta by default).
- **Appearance of the side panels:** fonts for book titles and the interface, sizes, row spacing, and colours for the accent, pin and search highlight.
  - Colours left unset follow your Obsidian theme.
  - The desks keep their fixed white look.
  - Every setting has a reset button.

## Where things are stored

| What | Where |
|---|---|
| Source notes | `<book>.md` beside the book (older ones stay in `_Notes/…`) |
| Projects | `_Projects/<Title>/_<Title>Desk.md`, with the project's books and notes |
| Desk scripts | `_Code/Desk Scripts/*.js` |
| Backup logs | `_Backups/` |
| Requests and fixes lists | Markdown files in the vault (paths set in settings) |
| Pins, recents, settings, cached descriptions | `data.json` in the plugin folder |
| What the last backup copied | `backup-manifest.json` in the plugin folder |
| Text index | Obsidian's local IndexedDB (gzip-compressed page text) |

## Limits

- **A book renamed or moved outside Obsidian** (in Explorer, say) loses its note's link, because Obsidian doesn't see the change. Rename and move books inside Obsidian, or fix the note's `file:` link by hand.
- **The text index.** The first build is long, and the index is large.
- **Whole-library search** reads every indexed book on each query, so results stream in rather than arriving instantly. A Stop button ends a search early.
- **"Newest"** uses each file's creation date, which is when it was copied into the library.
- **PDF highlights** are not saved by the plugin; quotations go into the note instead.
- **Undocumented Obsidian internals.** Three features rely on them and fall back quietly if those change:
  - **The PDF's current page.** Without it, Alt+G reports no page and quotations come without `(p. N)`.
  - **The PDF right-click menu.** If Obsidian's menu can't be extended, the plugin shows a small menu of its own instead.
  - **Highlighting the term after a jump.** Without it, the jump still lands on the right page.

## For developers

All the code is in `main.js`, in this order:

- **Filename parsing:** `parseName`.
- **Helpers:**
  - names and times: `cleanName` and `agoText`
  - PDF text: `cleanPdfText` and `pdfBlock`
  - marks: `MARK_RE` and `readNote`
  - page sections: `mdSection`, `mdSectionBody`, `mdSetSection`, `mdAppendLine` and `mdBullets`
  - the 0.2 notes reader, for conversion: `splitNote`, `fmGet` and `fmBlocks`
- **Text search:** `pageText`, `buildMatcher`, `findInPage` and `windowAround`, plus `TextIndex` for extraction and IndexedDB.
- **Modals and desk builders:**
  - modals: `PickModal`/`pick`, `AskModal`/`ask` and `FileSuggest`
  - desk builders: `yellowLinks`, `sideBox`, `boxItem` and `topBar`
- **Views:** `LibraryView`, `TextSearchView`, `ReferenceDeskView` and `ProjectDeskView`.
- **Backup engine:** the `bk*` functions, from CORE.
- **Settings:** `LibrarySettingTab`.
- **The plugin class:**
  - catalogue and commands
  - source notes: `pdfOf`, `rebuildNotes`, `makeBookNote`, `annotate`, and the PDF right-click menu
  - conversion of 0.2 notes
  - projects
  - Ask and Tweak
  - desk scripts
  - backup
  - opening books

`styles.css` has two parts:
- **The side panels** use only Obsidian theme variables and `--lr-*` variables, which the plugin sets on `<body>` from the Appearance settings.
- **The desks** (`.lr-aaa`) are CORE's AAAAARG stylesheet with the `core-` prefix renamed to `lr-`.

The pure functions are exported as `module.exports.__test`, so they can be tested under plain Node with a stub `obsidian` module.

After editing, reload the plugin with the Obsidian CLI (from PowerShell on Windows):

```powershell
obsidian vault=<your vault> plugin:reload id=library-reader
obsidian vault=<your vault> dev:errors
```
