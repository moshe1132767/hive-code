# The business website

A static site: plain HTML and CSS, no dependencies and no build tools. It goes live on GitHub Pages, from `main`, only after the owner's GO.

## Commands

- Tests: `npm test` (CI runs the same, as the check `site-checks`)
- Preview: `npm run preview`, serves 127.0.0.1:8080
- What gets published: `npm run build`, into `_site/`

## Rules

- Every fact on the site comes from `docs/content.md`, and every fact there came from the owner. A missing fact is a question to the owner, never a guess.
- Paths are relative (`styles.css`, `images/shop.jpg`), never starting with `/`. On GitHub Pages the site lives under `/<repo>/`.
- Nothing loads from another site (fonts, scripts, analytics, embeds) without the owner's approval.
- Images: the owner's own, at most 1600 pixels wide, under 200 KB, with `alt` text in the site's language.
- `lang` and `dir` on every page: `rtl` for Hebrew and Arabic. The CSS uses logical properties.
- Every pull request has phone (390) and desktop (1280) screenshots, saved under `docs/screens/` and shown in its description.
- The company's skill `business-website` has the whole way of working.
