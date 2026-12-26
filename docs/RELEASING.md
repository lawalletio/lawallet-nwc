# Releasing

Releases are cut by the **Release** workflow
(`.github/workflows/release.yml`) — one dispatch, no local steps:

```bash
pnpm release minor    # or: pnpm release patch / pnpm release major
# equivalent: gh workflow run release.yml -f bump=minor
# or: GitHub → Actions → Release → Run workflow
```

Needs a `gh` login whose token carries the `workflow` scope; without it the
dispatch is rejected and nothing is released.

The workflow, in order:

1. **Gates** — `lint` + `typecheck` + `test` + `build` + `docs:check` on `main`,
   then `deploy:check` with `STRICT_EXTERNAL_PACKAGES=1`. A release never ships
   red.

   The strict pass is the one that blocks on **external** packages. It fetches
   the live Umbrel and StartOS manifests and fails if they haven't adopted a
   runtime secret the app now requires, so a tag-only bump can't ship an
   install that crash-loops (v2.1.0 did exactly that on Umbrel).

   It blocks only on packages **we can merge into** —
   `lawalletio/umbrel-app-store` and `lawalletio/lawallet-startos`. For those,
   "not adopted yet" means we forgot. `Start9-Community/lawallet-startos` is a
   third-party registry whose PRs the Start9 Community merges, so it warns and
   never blocks: gating our releases on someone else's review queue would mean
   we could not ship at all. Check it before dispatching:

   ```bash
   STRICT_EXTERNAL_PACKAGES=1 pnpm deploy:check
   ```

2. **Version bump** (`scripts/release.mjs`) — lockstep across the platform
   packages: root, `@lawallet-nwc/web`, `@lawallet-nwc/cli`,
   `@lawallet-nwc/listener`. The base is the higher of the root `package.json`
   version and the latest `v*` tag, so the two can never drift apart again.
   (`packages/shared|openapi|sdk` are versioned independently and untouched.)
3. **Changelog** — `docs/changelogs/v<version>.md`. If the file already exists
   the workflow leaves it alone; otherwise it scaffolds the house format
   pre-filled with every merged PR since the last tag.
4. **Commit + tag** — `chore(release): vX.Y.Z` pushed to `main` with the
   `vX.Y.Z` tag by the github-actions bot.
5. **GitHub Release** — created with `docs/changelogs/v<version>.md` as the
   release body, verbatim.

## Write the changelog before you dispatch

The changelog is not just documentation — it is the source of the release notes
users read on their node:

```
docs/changelogs/vX.Y.Z.md
  └─ GitHub Release body            (release.yml, --notes-file)
       └─ Umbrel "update available" note   (umbrel-app-store reads the
                                            release body at dispatch time and
                                            writes it into umbrel-app.yml)
```

So a scaffold left unedited ships to every Umbrel node as a raw list of commit
subjects. That is what happened to v2.6.0 — its `## Summary` is still an empty
HTML comment, and the live Umbrel manifest shows five bare PR lines.

**Write the narrative Summary + themed Highlights and merge them to `main`
before dispatching the release.** Generate the raw material with:

```bash
pnpm release minor --dry   # next version + PR list; dispatches nothing, writes nothing
```

Then create `docs/changelogs/v<next>.md` from it in a normal PR. Because the
workflow only scaffolds when the file is absent, your version is what ships.

The `--dry` numbers come from your checkout while the workflow recomputes them
from `main`, so preview from an up-to-date `main` if you want them to match.

### Every release gets a social image

Each changelog opens with a 2400×1350 card (see `v2.8.0.md`). The image is
also what the admin What's New dialog shows above the notes. Create it in the
same PR as the changelog:

1. Write `docs/changelogs/assets/v<next>.json`: a three-word `headline` (the
   last word takes the Lightning accent), a one-line `tagline`, and exactly six
   `cards` (`dot`: `green` | `yellow` | `red`, a short `title`, one line of
   `text`). The dot names are kept for old files but no longer colours: they
   map to three strengths of the one Lightning tone (full, light, white), per
   the brand kit. Copy the previous release's file as a starting point.
2. Render it: `pnpm release:image <next>` writes `v<next>.png` next to the JSON.
   The look lives in `scripts/release-image/template.html`.
3. Put it under the title of `v<next>.md`, with a raw `main` URL so it renders
   on GitHub, Umbrel and in the app:

   ```md
   ![LaWallet v<next> — <headline>](https://raw.githubusercontent.com/lawalletio/lawallet-nwc/main/docs/changelogs/assets/v<next>.png)
   ```

### Start9 release notes are handwritten

The Start9 auto-bump only rewrites the version in
`lawalletio/lawallet-startos`; it keeps whatever `releaseNotes` are in
`startos/versions/current.ts`. Before dispatching, open a PR there with the new
notes in all five locales. If `Start9-Community/lawallet-startos` moved
`@start9labs/start-sdk` (or anything under `startos/`), port it in the same
PR: the overlay refuses to run while Community's SDK is newer.

## Versioning policy

Pre-1.0 semantics: **minor** for feature releases (the normal case),
**patch** for fix-only follow-ups, **major** reserved for 1.0.

## After the release

Confirm the downstream packages picked it up — `docker-publish.yml` dispatches
both after the images are pushed, and each opens (and self-merges) its own
package bump:

| Target             | Repo                                | Expect                                                                                                      |
| ------------------ | ----------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Umbrel (Edge)      | `lawalletio/umbrel-app-store`       | `lawallet-nwc-edge`: `version:` + both image tags bumped, `releaseNotes` matching the changelog             |
| Umbrel (official)  | `getumbrel/umbrel-apps`             | `Update LaWallet NWC to <v>` PR for `lawallet-nwc` from the fork, digest-pinned; Umbrel reviews and merges  |
| Start9 (sideload)  | `lawalletio/lawallet-startos`       | `<version>:0` in `startos/versions/current.ts`, five-locale `releaseNotes`, a signed `.s9pk` on the release |
| Start9 (Community) | `Start9-Community/lawallet-startos` | PR opened by the sideload Release workflow; they review and merge. Advisory in `deploy:check`.              |

`Start9-Community/lawallet-startos` is **not** a pull-mirror and is **not**
dispatched as a self-merge. Registry builds are made only from that fork.
Both tracks share `id: lawallet-nwc` and the same `main` + `db` layout, so
`:0` (sideload) and `:1` (registry) of the same version are interchangeable
after `2.7.0:1`. `2.7.0:1` itself was a one-off converge revision; future
auto-bumps reset to `:0` and open a Community PR.

If the changelog needed a fix after tagging, edit it and update the GitHub
Release body too (`gh release edit vX.Y.Z --notes-file …`) — the Umbrel note is
already written by then and only refreshes on the next release.
