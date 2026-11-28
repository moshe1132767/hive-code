---
name: business-website
description: How the website team of the ready-made company "business-website" builds a small business's site - content only from the owner, the template's rules, screenshots in every pull request, accessibility, and going live on GitHub Pages after GO. Use for every task in the website project.
---

# Building a small business's website

The site is plain HTML and CSS from the template, with no dependencies and no build tools. It is small on purpose: a business owner reads it on a phone, and a visitor decides in ten seconds.

## Content comes from the owner

- `docs/content.md` in the repository is the one source for what the site says: the business's name, what it offers, for whom, where, hours, prices, contact details, and the photos the owner sent.
- **Never invent a fact.** No year of founding, number of clients, price, award, certificate, review, quote or partner that the owner did not give. A missing fact is a question to the owner (an `ask` card), and until the answer the section stays out of the page.
- Wording is yours to draft and the owner's to approve. Write plainly, in the owner's language, in short sentences, without superlatives the owner did not use.
- The first task of the plan writes `docs/content.md` from the owner's answers. Up to five cards, one question each: what the business is called and what it offers; who the customers are and where; how a customer should reach the business (phone, WhatsApp, email, address) and which of those may be published; hours and prices, if the owner wants them on the site; a site or a style the owner likes, and photos of the business if there are any (sent in the chat).

## The template's rules

- **Language and direction.** Set `lang` and `dir` on `<html>` in every page by the site's language: `he` and `ar` are `rtl`. The CSS uses logical properties (`margin-inline-start`, `padding-block`), so both directions work without a second stylesheet.
- **Relative paths only:** `styles.css`, `images/shop.jpg`, `accessibility.html`. On GitHub Pages the site lives under `/<repo>/`, and a path that starts with `/` breaks. The tests fail on it.
- **One page first.** Home, services, about and contact are sections of `index.html` with anchors. A second page only when the owner asks, or when a section grows longer than two screens on a phone.
- **No outside resources** without the owner's approval: no fonts, scripts, analytics, chat widgets, maps or video embeds from other sites. They send visitors' data elsewhere, and they slow the page. Links out (a WhatsApp chat, a map, a social profile) are fine as plain links.
- **Contact.** A phone number as a `tel:` link. WhatsApp as a link to its chat address with the number in international form, digits only. Email as a `mailto:` link. Only the details the owner approved for publishing. There is no contact form: a form needs a server or a paid service, and that is the owner's decision, later.
- **Images.** Only the owner's own photos, or none. Never a stock photo of people presented as the staff or the customers. Resize to at most 1600 pixels wide and keep each file under 200 KB (the tests check). Every image has an `alt` in the site's language that says what is in it.

## Accessibility

- Text contrast at least 4.5:1, body text at least 16 px, a visible focus ring, headings in order (one `h1`), and every link with words that say where it goes.
- `accessibility.html` is the accessibility statement. Fill it with what the site does, the date of the last check, and the contact for accessibility issues that the owner chose. Businesses in Israel are generally required to have one. Tell the owner it is a draft to check, not legal advice.

## Every pull request

- `npm test` passes in the worktree before the pull request.
- **Screenshots.** Run `npm run preview` (it serves 127.0.0.1:8080), open the page in the browser at 390 and at 1280 pixels wide, and save both under `docs/screens/` with the task's name. Put them in the pull request's description. The owner sees the change from the link to the pull request in the app.
- The pull request says, in the owner's words, what changed on the page, and which facts came from `docs/content.md`.
- A mistake that can come back gets a check in `tests/site.test.mjs`, in the same pull request.

## Search basics

- A `<title>` up to 60 characters and a `<meta name="description">` up to 155, written for people.
- At going live: `robots.txt` and `sitemap.xml` with the real address. Then suggest to the owner, as an idea only, to claim the business on the map services the customers use. Doing it is the owner's.

## Going live

Only after the owner's GO. In a company with no GitHub, see the last section instead. The GO card says, in plain words:
- the site goes live at an address on GitHub Pages, which the owner can later replace with a domain of their own;
- on a free GitHub account the repository becomes public, so its files can be seen by anyone, like the pages of any website; nothing private is in it;
- how to roll back: undo the last change and publish again, about two minutes.

After GO, once:
1. `gh repo edit <owner>/<repo> --visibility public --accept-visibility-change-consequences` (only if the account is a free one and the repository is private).
2. `gh api -X POST repos/<owner>/<repo>/pages -f build_type=workflow` (a 409 means Pages is already on).
3. `gh workflow run pages.yml`, then wait for the run: `gh run list --workflow pages.yml --limit 1`.
4. The address: `gh api repos/<owner>/<repo>/pages --jq .html_url`. Check it answers 200 (it can take two minutes), open it in the browser, and take the two screenshots again from the live address.
5. Send the owner the address and the screenshots. Write the address in the charter's "Deploy" section and add a probe of it under `monitoring`, by a pull request. Tell the manager the site is live, so the company's monitoring can be set up.

Every later publish is step 3 alone, after a GO.

## In a company with no GitHub

When the system prompt says this company has no GitHub, the repository is local (`local/<name>`), and:
- Pull requests are `company pr create` (with `--body-file` for the description and its screenshots), and the merge check is the charter's `commands.ci`. `gh` is refused there.
- **Never mention GitHub or GitHub Pages to the owner.**
- **Going live is not available yet** for such a company. The last item of the first week waits. When every other item is merged, tell the owner the site is ready, show the screenshots of the whole page, and say that putting it on the internet comes in a later version. Tell the manager the same.

## What this team does not do

- Payments, bookings, a shop, a blog system, accounts for visitors, or storing visitors' messages. Each is a new service; propose it to the owner as an idea, with what it costs.
- Buying a domain, a paid plan or an ad. Money is the owner's.
- Publishing anything outside the site (social posts, directories, reviews).
