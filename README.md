# Pocket Reader

An ebook reader with a wooden bookshelf, real page turns and Kyutai's Pocket TTS reading aloud
(the same engine and files as Redub). Everything runs on the phone.

- Add books: ＋ (EPUB, PDF, Microsoft Reader LIT, TXT, HTML). A LIT book whose pages are encrypted (Microsoft's copy protection) is refused with a message.
- Pinch the bookshelf with two fingers to make the books bigger or smaller (remembered); books still open at their normal size.
- Long-press a spine for details: title, author, section, cover and spine pictures, delete.
- The shelf is safe from Android clearing the web view's storage (it does, now and then: it is a browser's storage): a copy of the shelf (books' details and places, sections, settings, pronunciations) is kept in the app's own folder, saved a moment after every change, and the shelf is put back from it by itself if it is ever found empty. Only uninstalling the app removes that folder, so keep a backup (below) too.
- Back up the whole library: ⋮ → Back up library… makes one zip (book files, cover and spine pictures, sections, reading places, settings and Pocket TTS voices; not the Pocket TTS model) and lets you save it anywhere the phone offers: the phone itself, Google Drive, Dropbox, OneDrive… ⋮ → Restore library from a backup… adds it to your shelf (on this phone or a new one, or a friend's backup): only new books, sections and voices are added. A book you already have (the same title by the same author) is skipped, nothing of yours is replaced, and a friend's settings never replace yours.
- A new book's own cover is used for its spine too. Book details → Find a cover online searches Google Books and Open Library (by title and author, or your own words) and sets the choice as the cover, the spine or both.
- Pronunciations (⋮, or Voices → Pronunciations…): a word the voice says wrongly and a sounds-like spelling ("Raistlin" → "Rast-lin"). Hear it as it is, your way, or in a sentence from the book until it sounds right; Read aloud and audiobooks then say it your way. The book still shows its own spelling.
- PDF pictures are kept: a page that is only a picture, and photos, drawings, diagrams and maps among the text, each put between the paragraphs it sits between. A diagram's labels (printed around it as text) go into its picture and out of the text, its caption stays under it, and pictures that belong together (panels A and B, two views sharing a label) are one picture. Nothing is drawn or saved when the book is added: only where each picture is in the PDF is noted, and the reader draws it from the PDF when its page comes up (the next few pages' too), reading only the parts of the file it needs (pdfpictures.js). A big illustrated book (a 2,176-page, 224 MB medical dictionary with 1,300 figures) goes in in about two minutes, takes no extra space, and shows a picture about half a second after turning to it. A picture in one column of a two-column page goes with that column's text, next to its caption. Specks (bullets, ornaments), logos repeated on every page and the page images of scanned books are left out. PDFs are read in reading order even when the PDF stores its text out of order (paragraphs drawn bottom up or out of place, two columns stored across the page or right column first); a page stored in order is left as it is.
- Pocket TTS (reading aloud, voice cloning): if it isn't in the app yet, Voices offers Download Pocket TTS (fetched straight from Google Drive, carries on after a dropped connection) or importing the files yourself. The app uses the internet only for this download and the cover search.
- Sections: ⋮ → Sections. Tag a book with a section and it moves onto that shelf.
- Search: ⌕, by title, author or section.
- Reading: tap a spine. Tap the page edges or drag a corner to turn. The middle shows and hides the bars.
  ☰ contents, Aa text size and paper colour. Your place is saved as you read.
- Reading aloud: ⋮ → Voices first: import Pocket TTS's model.safetensors and tokenizer.json (and voices),
  or a Redub models backup zip. Clone a voice there too. Then ▶ Read aloud in a book; long-press a sentence
  to read from there. It carries on in the background, with a notification.

Voice cloning cleans the recording first with DeepFilterNet 3 (app/src/main/assets/www/deepfilter,
the official ONNX export, MIT / Apache-2.0, github.com/Rikorose/DeepFilterNet): Full, Gentle or Off.

PDFs are read with Mozilla's pdf.js (app/src/main/assets/www/vendor/pdfjs, Apache-2.0) and turned into
flowing text (pdfbook.js): words back into lines and paragraphs, running heads and page numbers left out,
words broken across lines joined, chapters from the PDF's bookmarks or its "Chapter 3" headings. The first
page becomes the cover, and pages that are only a picture are kept as pictures. Scanned books need a text
layer (an OCR'd, "searchable" PDF); a PDF that is only pictures of pages is turned away with a message.
