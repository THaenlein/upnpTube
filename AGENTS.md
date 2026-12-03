# AGENTS.md

## What this is

Node.js ESM CLI (`"type": "module"`). Discovers DLNA/UPnP `MediaRenderer` devices over SSDP, creates one YouTube Cast Receiver per device, resolves audio with `yt-dlp`, then proxies HTTPS audio over HTTP so the renderer can play it.

Flow: `index.js` (SSDP lifecycle) → `ssdp.js` (UDP 1900 discovery/notifications) → `renderer.js` (bridges `upnp-mediarenderer-client` and the `yt-cast-receiver` 2.x `Player` contract) → `dataStore.js` (per-renderer persistence) + `dial.js` (DIAL screenId workaround) → `yt-dlp` + an in-process HTTP proxy.

## Commands

```bash
npm install                  # no git dependency; yt-cast-receiver is upstream 2.1.0 (ESM)
node index.js                # normal start; index.js runs on import, there is no separate entrypoint
npm link && upnpTube        # install the bin alias
podman build -t upnp-tube . # Linux only; pulls node:26-alpine and installs yt-dlp from PyPI
podman run --rm --network=host --hostname "$(hostname)" --name upnp-tube upnp-tube
```

- Runtime prerequisites: `yt-dlp` and `ffmpeg` on `PATH` (`yt-dlp` falls back to `youtube-dl`), UDP 1900 multicast access, and inbound TCP `3000+index` / `8000+index` reachable from renderers.
- No tests, lint, typecheck, CI, or build step. `npm test` is a placeholder that exits 1. Verification requires a real DLNA renderer and the YouTube app on the same LAN.
- `.nvmrc` pins Node 26; `engines` requires `>=22`. The Docker image is `node:26-alpine` with `yt-dlp` from PyPI in `/opt/yt-dlp`; the entrypoint refreshes it on every start before launching node.

## Gotchas

- `Dockerfile` builds the local build context: `node:26-alpine` + `apk add ffmpeg python3` and `yt-dlp` from PyPI in `/opt/yt-dlp`, then `npm ci --omit=dev --ignore-scripts`, then copies `index.js renderer.js ssdp.js dataStore.js dial.js`. The entrypoint refreshes `yt-dlp` on start (best-effort) before launching node. No remote clone, so local changes are picked up by `podman build`.
- Host networking is mandatory: SSDP needs UDP 1900 multicast. Rootless Podman 6 with `--network=host` shares the host network namespace, so the container sees host interfaces and can bind UDP 1900; bridge networking breaks discovery. `compose.yaml` sets `network_mode: host` for the same reason.
- Proxy URLs use the local IPv4 address in the renderer's subnet (`localAddressFor` in `renderer.js`), not `os.hostname()`, which normally resolves only on the host itself.
- DIAL/SSDP must advertise only the LAN address. `peer-dial`/`peer-ssdp` binds every non-internal IPv4 interface by default, including Docker bridges and Tailscale, so senders can poll an address they cannot reach. The YouTube app's ~10s DIAL liveness poll then misses, and it sends `loungeStatus` followed by `remoteDisconnected` with `SCREEN_APP_STOPPED`, ending the cast. `renderer.js` passes `bindToAddresses: [localAddressFor(rendererHost)]` to `YouTubeCastReceiver`; a healthy cast logs `DIAL screenId ...` about every 10s while playing and no `remoteDisconnected`. The DIAL response must also include the paired `screenId` via `additionalData`, or the sender treats the app as stopped. Upstream 2.1.0 does not expose that value, so `dial.js` wraps `@patrickkfkan/peer-dial`'s `Server` and `dataStore.js` supplies the screenId saved under `mdxContext.<theme>`; retest this on hardware after changing either.
- yt-cast-receiver 2.x distinguishes implicit and explicit disconnects itself from `connectionEventDetails.ui` in `loungeStatus`. `renderer.js` sets `resetPlayerOnDisconnectPolicy: ALL_EXPLICITLY_DISCONNECTED` so a locked phone (implicit) keeps playing and an explicit stop ends the cast. Do not replace this with the default `ALL_DISCONNECTED`, and do not reintroduce the old `_handleCmd` patch.
- Each renderer has its own `RendererDataStore` (`dataStore.js`) under `~/.upnptube/<sanitized identity>`. Upstream's default store is shared, which would merge `app.pid`, `screenId` and settings for receivers on the same host. The store sanitizes the network-supplied renderer ID so it cannot escape the data directory.
- The renderer never sees the signed googlevideo URL. `serveStream` maps a short random token (8 bytes, hex) to it because the Panasonic soundbar truncates request URIs at 1024 bytes; the truncated URL loses the signature and Google answers 403. The proxy also remuxes YouTube's fragmented MP4 to ADTS AAC (`audio/aac`) with ffmpeg, because the Panasonic cannot play fragmented MP4. Streamed output has no length, so renderers report duration 0.
- googlevideo URLs are locked to the client IP, so `serveStream` connects with the address family (4 or 6) recorded in the URL's `ip` parameter. A freshly signed URL, including every redirect target, returns 403 or 503 until it reaches the serving edge, so `followMediaRedirects` retries a few times before `Renderer.openStream` resolves a fresh one with `yt-dlp`; a rejected redirect target is retried via the original URL, because the target can stay 403 while the original becomes usable. `doPlay` opens the upstream before `client.load` and hands the open response to `serveStream`, because the soundbar goes STOPPED if the URL stays silent for a few seconds; if preparation fails, `serveStream` still flushes `200 audio/aac` headers before retrying. Opening waits at most `MEDIA_CONNECT_TIMEOUT` (10s) and a silent stream is cut after `MEDIA_IDLE_TIMEOUT` (15s), so stalls show up in the log (`Upstream ended`, `Media stream failed`, `Media stream closed`) instead of hanging.
- `yt-cast-receiver` 2.1.0 is ESM-only and this package is `"type": "module"`. `package.json` overrides `query-string` to `^9.5.1` and `uuid` to `^11.1.1` to clear advisories; re-run `npm audit --omit=dev` after dependency changes.
- Per-renderer ports are derived deterministically from the renderer identity: cast receiver `3000+index`, proxy `8000+index`, with `index` hashed into 50-99. The same device keeps the same port across restarts because the YouTube app caches DIAL names by address; a retired port stays reserved until its old servers close before it can be reused.
- Renderers are keyed by their UPnP UDN (the `uuid:` prefix of `USN`), not by `LOCATION`; a re-announcement refreshes the existing renderer, and a changed `LOCATION` updates its client in place. Removal (`byebye` or stale prune) calls `Renderer.dispose()`, which stops the cast receiver, closes the proxy, and frees its ports. Skipping that leaks a DIAL server, so the same physical device appears again on every re-announcement.
- Some renderers (e.g. Panasonic ALL3 / Qualcomm AllPlay) serve `dmr.xml` over HTTP but never send SSDP. `EXTRA_RENDERERS` (comma- or newline-separated description URLs) creates pinned renderers keyed by `configured:<url>`; if the same device is later seen over SSDP, the entry is adopted under its UDN instead of duplicated. Pinned renderers are never pruned.
- `Renderer` implements the `yt-cast-receiver` 2.x `Player` API through `doPlay`, `doPause`, `doResume`, `doStop`, `doSeek`, `doSetVolume`, `doGetVolume`, `doGetPosition`, `doGetDuration`. Return `true`/`false` (or the value the contract asks for) and do not call `notify*`; the base class sends state to senders. `doGetVolume` returns `{ level, muted: false }` because `upnp-mediarenderer-client` has no mute control.
- `getAudioUrl` passes `videoId` as an argument to `child_process.execFile` (no shell), so it does not need shell quoting. Keep it that way.
- `ssdp.js` is a hand-written UDP implementation because `node-ssdp` missed notifications outside active searches. It binds UDP 1900 and listens on `239.255.255.250`.
