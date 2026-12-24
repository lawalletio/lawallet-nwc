---
description: Prepare a release — preview the next version, write the changelog and social image, then hand over the dispatch command
---

Bump: $ARGUMENTS (`patch`, `minor` or `major`). The full procedure is
`docs/RELEASING.md`; follow it, this is the checklist.

1. From an up-to-date `main`: `pnpm release $ARGUMENTS --dry` — prints the
   next version and the merged PR list. It dispatches nothing and writes
   nothing.
2. On a branch (`/start-work`), write `docs/changelogs/v<next>.md`: a
   narrative Summary and themed Highlights. This text becomes the GitHub
   release body and the update note users see on their node, so never leave
   the scaffold.
3. Social image: copy the previous `docs/changelogs/assets/v<prev>.json` to
   `v<next>.json` (three-word `headline`, one-line `tagline`, exactly six
   `cards`), render it with `pnpm release:image <next>` and embed it under the
   changelog's title with the raw `main` URL, as the previous release does.
4. `pnpm docs:check` and `STRICT_EXTERNAL_PACKAGES=1 pnpm deploy:check` (the
   release workflow runs the same gate and stops if it fails).
5. Open the PR with the changelog and the image. Stop here.

Do not dispatch. After the changelog PR is merged, the release is one command
that a person runs: `pnpm release $ARGUMENTS` (it needs a `gh` login with the
`workflow` scope). It publishes images and notifies the app stores, so it is
never run without an explicit instruction in this conversation.
