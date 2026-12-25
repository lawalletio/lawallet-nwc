# Security policy

## Supported versions

Security fixes are made on `main` and ship in a new release. Releases are cut
from `main` only: there are no maintenance branches, so older releases do not
receive patches.

| Version                                                                            | Supported |
| ---------------------------------------------------------------------------------- | --------- |
| [Latest release](https://github.com/lawalletio/lawallet-nwc/releases/latest) (2.x) | Yes       |
| Any earlier release                                                                | No        |

If you run an instance, stay on the latest release. Each release's changes are
listed in [`docs/changelogs/`](./docs/changelogs/).

## Reporting a vulnerability

Report it privately by email to **security@lawallet.io**.

Do not open a public GitHub issue, pull request or discussion for a
vulnerability, and do not post details in a public chat. GitHub private
vulnerability reporting is not enabled on this repository, so email is the
only private channel.

### What to include

- The affected component: `apps/web`, `apps/listener`, `apps/cli`, a package,
  the Docker images, or a deployment template.
- The version or commit you tested, and how the instance was deployed (Docker
  Compose, Vercel, Umbrel, Start9, other).
- Steps to reproduce, or a proof of concept. A minimal request, script or
  Nostr event is the most useful form.
- What an attacker gains: funds, keys, another member's data, admin access,
  denial of service.
- Whether the issue is already public or known to anyone else.

Never include real secrets in a report: no `nsec`, NWC connection string,
`JWT_SECRET`, vault secret or database dump from a live instance. Reproduce
with test keys and test wallets. If you found the issue on an instance you do
not operate, stop at the minimum needed to show it and do not move funds or
read other people's data.

## What to expect

- The report goes to the project maintainers.
- A confirmed vulnerability is fixed on `main` and released as a new version.
  Operators receive it by upgrading.
- The project does not run a bug bounty and makes no commitment on response
  or fix times.

Please keep the details private until a release with the fix is out.
