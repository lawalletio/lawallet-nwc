# Courtesy NWC wallets

This file used to describe a standalone multi-provider "courtesy NWC proxy"
service. That service was never built and is not part of this repository.

What exists instead is courtesy wallet provisioning through LNCurl, inside the
web app (`apps/web/lib/lncurl.ts`, `apps/web/lib/wallet/lncurl-wallet.ts`):

- Published: <https://docs.lawallet.io/docs/architecture/nwc-proxy>
- Source: [`apps/docs/content/docs/architecture/nwc-proxy.mdx`](../../apps/docs/content/docs/architecture/nwc-proxy.mdx)

The operator-run forwarding mode for Lightning addresses (`PROXY_ALIAS`) is a
different feature: see [LUD16-PROXY.md](./LUD16-PROXY.md).

Edit the source file; do not add content here.
