# The website

The business's website: plain HTML and CSS, with no dependencies and no build tools. It goes live on GitHub Pages.

| What | Command |
|---|---|
| Tests | `npm test` |
| Preview on this machine | `npm run preview`, then open 127.0.0.1:8080 |
| What gets published | `npm run build`, into `_site/` |

- What the site says about the business is in [docs/content.md](docs/content.md). Every fact there came from the owner.
- Screenshots of every change are in `docs/screens/`, and in the pull request that made it.
- Publishing is the workflow `pages.yml`, run by hand after the owner's approval.

Started from the Hive Code ready-made company "business-website".
