# pdf.js

Mozilla's PDF.js, version 6.5.438, unchanged: from the npm package
[pdfjs-dist](https://www.npmjs.com/package/pdfjs-dist) (Apache-2.0; see
LICENSE, and wasm/LICENSE_* for the image decoders).

The page loads it only on the device sending a PDF, to draw the PDF's first
page as a small preview, which is encrypted and sent with the clip. Other
devices show the picture and never run this code. It is served from this
site, like the page: nothing is fetched from anywhere else.

What's here, from the package:

- `pdf.min.mjs`, `pdf.worker.min.mjs`: from `build/`.
- `cmaps/`, `standard_fonts/`: as in the package, fetched only when a PDF
  needs them (CMaps: mostly Chinese, Japanese and Korean text).
- `wasm/`: the image decoders and their plain-JavaScript fallbacks, without
  QuickJS (for scripts in PDF forms, which are never run here).

To update: replace these files with the same ones from a newer pdfjs-dist,
and change the version above and in `index.html` (`PDFJS`).
