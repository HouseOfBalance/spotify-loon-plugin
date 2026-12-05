# Spotify Loon Plugin

A [Loon](https://loon.wtf) plugin that blocks Spotify advertising and unlocks the
premium-only UI features (on-demand playback, seeking, no forced shuffle, free selection).

> **This does not give you a premium subscription.** It patches the configuration the
> client receives so the UI and playback restrictions relax. Lyrics, downloads and
> very-high audio quality remain server-side and are not unlocked.

## Install

1. Open Loon → **Configuration** → **Plugin** → **+** → **Import from URL**.
2. Paste:
   ```
   https://raw.githubusercontent.com/HouseOfBalance/spotify-loon-plugin/refs/heads/main/Spotify.plugin
   ```
3. Enable the plugin and allow the MITM certificate.
4. Force-quit Spotify and log in again.

## What it does

| Layer | Mechanism | File |
| --- | --- | --- |
| Rules | REJECT QUIC, tracker and ad domains | `Spotify.plugin` |
| URL rewrite | Kill `pendragon`, `ads/`, `ad-logic/`, on-app-open ads, upsell offers | `Spotify.plugin` |
| Header rewrite | Strip `if-none-match` so the patched endpoints always return a full body | `Spotify.plugin` |
| Feed ads | Drop ad sections from home / scroll / search protobufs | `Scripts/Spotify/spot-ad-strip.js` |
| Config | Rewrite `bootstrap` / `customize` / `remote-config` / `nebula` protobufs to premium attributes | `Scripts/Spotify/spot-proto-ev3.js` |
| Event sink | Answer `gabo-receiver-service` with an empty 200 | `Scripts/Spotify/spot-gabo.js` |

`spot-proto-ev3.js` picks a built-in assignment snapshot based on the app version reported
in the `User-Agent`, replaces the server's assignment list with it, applies ~124 rules
(capping removal, upsell suppression, crossfade/automix) and then overwrites the account
attributes with premium values.

## Development

```bash
npm run check   # syntax check
npm test        # protobuf round-trip + plugin consistency tests
```

The test suite (`tests/harness.mjs`) runs every script inside a `vm` context with fake
Loon globals and an empty `$request`/`$response`/`$done`, builds synthetic protobuf
fixtures, and asserts on the output with an **independent** protobuf reader — so a bug in
the script cannot mask itself in the assertion.

## Notes and limitations

* Every script is best-effort: if the body does not match the expected shape it is passed
  through unchanged rather than corrupted.
* Very-high audio quality is not unlocked and cannot be, it is enforced server-side.
* Ad-blocking rules break when Spotify renames its fields; the tests catch layout
  regressions but not renames.
