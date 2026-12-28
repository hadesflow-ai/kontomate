# Security

KontoMate keeps people's financial data, so security reports matter a lot to us.

## Reporting a vulnerability

Please **don't open a public issue.** Use GitHub's private reporting instead: [Report a vulnerability](https://github.com/hadesflow-ai/kontomate/security/advisories/new). If that isn't possible, write to support@kontomate.com with "Security" in the subject.

Include what you found, how to reproduce it, and which version you tested. We answer within a few days and will tell you when a fix is released. We're happy to credit you.

## Supported versions

Only the latest release gets fixes. KontoMate updates itself on Windows and Linux (AppImage); on macOS and with the .deb, download the new version.

## What KontoMate is designed to protect

- The local server listens only on 127.0.0.1 and needs a token that is new at every start. It is a file in the data folder, which the bridge for your AI apps (MCP) reads too.
- Bank, platform and AI keys are encrypted with the operating system's key store and never written to backups or exports. Where there is no key store (some Linux systems, `npm run serve`), they stay unencrypted in the data folder, and the app says so.
- Platform keys that can trade or withdraw are refused for Binance, Kraken, Coinbase and Bybit, which report a key's rights. Trading 212 and eToro don't, so KontoMate can't check those keys: create them read-only (KontoMate only ever calls their read endpoints). An Interactive Brokers Flex token can only read.
- The optional app lock protects the app's window and its local API, not the files on disk: anyone who can read your user account's files can read the data folder. Use your system's disk encryption for that.
- *Delete all data* first writes a backup kept apart from the daily rotation (the newest 3), so it can be restored, unless you choose to delete the backups too. With the app lock on it also needs the lock password.
