# LaWallet Plugins

> **Proposals: not implemented.** The documents in this directory specify
> features (Events, Badges, Commerce) built as _external_ services that
> interoperate over Nostr events and Lightning payments. None of them exists in
> LaWallet NWC.
>
> The plugin system that is implemented is the in-codebase one under
> `apps/web/plugins/`: see [PLUGINS.md](../PLUGINS.md). To add a wallet
> backend instead, see [FORKING.md](../FORKING.md).

---

## Overview

LaWallet can be extended through a plugin system that adds functionality without modifying the core application. Plugins are modular, opt-in features that enhance the LaWallet ecosystem.

## Proposed Plugin Architecture

```
LaWallet (core)
├── Plugin: Events
│   └── Create and manage community events with check-in
│
├── Plugin: Badges
│   └── Issue and verify Nostr badges for reputation
│
└── Plugin: Commerce
    └── Merchant directory with badge-based discounts
```

## Design Principles

1. **Non-invasive**: Plugins should not require changes to core LaWallet code
2. **Optional**: Users can enable/disable plugins as needed
3. **Interoperable**: Plugins communicate via Nostr events and Lightning payments
4. **Open**: Plugin specs are public, anyone can implement compatible services

## Proposed Plugins

| Plugin                    | Description                                                 | Status      | Document                     |
| ------------------------- | ----------------------------------------------------------- | ----------- | ---------------------------- |
| [Events](./EVENTS.md)     | Community event management with check-in and badge issuance | 📋 Proposal | [EVENTS.md](./EVENTS.md)     |
| [Badges](./BADGES.md)     | Nostr badge system for reputation and rewards               | 📋 Proposal | [BADGES.md](./BADGES.md)     |
| [Commerce](./COMMERCE.md) | Merchant directory with badge-based discounts               | 📋 Proposal | [COMMERCE.md](./COMMERCE.md) |

## How Plugins Would Work

### Integration Points

Plugins would integrate with LaWallet through:

1. **Nostr Events**: Using NIPs for badges (NIP-58), events, and custom kinds
2. **Lightning Payments**: Zaps for rewards, payments for services
3. **UI Components**: Embeddable components for the LaWallet interface
4. **API Endpoints**: REST/WebSocket endpoints for plugin functionality

### Data Flow Example

```
User attends event
    │
    ▼
Check-in via QR/NFC (Events Plugin)
    │
    ▼
Badge issued to user's Nostr pubkey (Badges Plugin)
    │
    ▼
User visits merchant, scans wallet QR
    │
    ▼
Merchant reads badges, applies discount (Commerce Plugin)
    │
    ▼
Payment via Lightning with discount applied
```

## Contributing

These plugins are proposed as community contributions. If you're interested in implementing any of these features:

1. Review the individual plugin documentation
2. Cut a branch from `main` and open a draft pull request that describes the
   approach (see [CONTRIBUTING.md](../../CONTRIBUTING.md#pull-request-process))
3. Implement it in that pull request

---

## Status Legend

| Icon | Meaning                    |
| ---- | -------------------------- |
| 📋   | Proposal - Not implemented |
| 🚧   | In Development             |
| ✅   | Implemented                |

---

_This documentation was created by [Claudio](https://github.com/claudiomolt) as a community contribution proposal._
