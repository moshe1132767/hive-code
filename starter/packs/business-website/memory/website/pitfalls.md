# Pitfalls

From the ready-made company "business-website". Known when the pack was written; lessons from test runs are added below them, with a date.

- **Paths under /<repo>/.** A GitHub Pages project site lives at `<user>.github.io/<repo>/`. A link or a file path that starts with `/` points outside the site and breaks. The template uses relative paths only, and its tests fail on a path that starts with `/`.
- **Pages on a free account.** GitHub Free publishes Pages only from a public repository. The GO card says so before anything changes, and the repository becomes public only with that GO.
- **The first publish takes a few minutes.** Right after `pages.yml` finishes, the address can still answer 404 for a minute or two. Check again before telling the owner something failed.
- **Facts nobody said.** A draft that invents a year of founding, a number of clients, a price or a review is the most common mistake on a business site. `docs/content.md` is the only source, and a fact that is not there is a question to the owner.
- **Heavy photos.** A photo straight from a phone is 3 to 6 MB, and the page becomes slow on mobile data. Every image is resized to at most 1600 pixels wide and kept under 200 KB, and the tests check the size.
- **Contact details.** A phone number or an address on the site becomes public. Only the details the owner approved for publishing go on the page.
