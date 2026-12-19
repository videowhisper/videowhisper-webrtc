# VideoWhisper WebRTC Free Server

**Add live webcam broadcasting, private video calls, random matching and small
video conferences to your website.** This Node.js signaling server connects the
Free VideoWhisper browser apps and WordPress integrations, with account access,
room chat, plan limits and retry-safe usage statistics.

[Try the demos](https://consult.videowhisper.com/demo/) ·
[Free developer streaming account](https://webrtchost.com/hosting-plans/#Streaming-Only) ·
[Get setup help](https://consult.videowhisper.com/?department=Setup) ·
[Turnkey live sites](https://site2stream.com/live/)

Version **2026.11.11** · Node.js **22+** · **GPL-2.0-or-later**.
No front-end build is required for this server; the apps have their own source
and build instructions.

## Try the supported apps

### Video Conference — meet, share and invite

![Video Conference with a four-person gallery and chat](snapshots/video-conference.png)

*Current conference interface; the four fictional participants are AI-generated
marketing imagery, not a customer meeting.*

[Open Video Conference](https://demo.videowhisper.com/video-conference/) ·
[Conference source and PHP/WordPress editions](https://github.com/videowhisper/WebRTC-Video-Conference)

The Free edition supports up to four participants, camera/microphone and screen
sharing, chat, raised hands, host controls, public/private invitation links,
responsive panels and system/light/dark themes. Share the room's invite link so
participants join the same meeting. The signaling namespace is `/conference`;
roles and access are verified by the website callback, not the browser.

### Webcam Streaming — broadcast and watch

![Current webcam broadcasting interface](snapshots/webcam-broadcast-v2.png)

[Broadcast demo](https://demo.videowhisper.com/Webcam-Streaming-WebRTC/) ·
[App source](https://github.com/videowhisper/Webcam-Streaming-WebRTC)

Publish a webcam feed, share a playback URL and chat with viewers. The same app
includes dedicated broadcaster, viewer and room-chat views. Capacity depends on
peer bandwidth and account limits; this is peer-to-peer media rather than an SFU
or a packaged HLS/CDN distribution service.

### Private calls and random video chat

![Private two-way call interface](snapshots/webcam-call-v2.png)

[Private call demo](https://demo.videowhisper.com/Webcam-Streaming-WebRTC/?view=CallChat)

![Random videochat matching interface](snapshots/webcam-random-v2.png)

[Random chat demo](https://demo.videowhisper.com/Webcam-Streaming-WebRTC/?view=RandomChat)

Use a shared channel for a private call or a matching queue for RandomChat, with
camera controls, text chat and configurable filters. The three webcam screenshots
show the captured current app with AI-generated fictional video participants,
not customer sessions. The generated portraits are supplied as synthetic camera
feeds; the application renders the controls and full-frame video itself.

The established [PHP livestreaming](https://demo.videowhisper.com/vws-html5-livestreaming/)
and [PHP two-way call](https://demo.videowhisper.com/p2p-html5-videocall/)
integrations remain supported. For recording rather than live signaling, use
the separate [Webcam, Microphone & Screen Recorder](https://demo.videowhisper.com/webcam-microphone-screen-recorder/).

## Included in the Free server

- HTTPS and Socket.IO signaling for publishing, subscribing and peer negotiation.
- Legacy broadcast/playback, room/private calls, room chat and RandomChat queues.
- Opt-in conference v1, server-enforced roles, stream ownership, room limits,
  locks/removal, resynchronization and participant/session cleanup.
- Static test token, database account token and server-verified user/PIN access.
- MySQL accounts/plans, suspension and configured connection/media-profile limits.
- STUN/TURN configuration for browsers and optional native ICE diagnostics.
- Protected health/diagnostics, rate limiting and account-scoped statistics v2
  with a private durable outbox and transactional retry deduplication.

**Not included:** nginx integration, restreaming, scheduled playout, SFU media
forwarding or server-side recording. Optional-module compatibility hooks remain
for existing installations; no advanced implementation is hidden behind a Free
flag. A separate TURN service provides relay when peer connectivity requires it.

## Install and configure

1. Use Node.js 22 or newer and an HTTPS hostname. Clone this repository.
2. Install the locked core without native diagnostics:

   ```sh
   npm ci --omit=optional --ignore-scripts
   cp .env.example .env
   chmod 600 .env
   ```

3. Edit the private `.env`: set your TLS file prefix, API key and authentication.
   Generate independent random secrets locally, for example `openssl rand -hex 32`.
   The example contains no working credentials. Keep production mode enabled.
4. TLS uses `CERTIFICATE.key`, `.crt` and `.pem` (certificate/chain). The default
   listen address is loopback; review your trusted proxy or bind/firewall setup
   before external access. Configure a separate coturn service as needed.
5. For public apps, configure an account and its trusted `loginURL` callback.
   The server POSTs `{account,user,pin,token}` and expects `{login:true}` or denial.
   Verify identity and issue short-lived PINs on the website. Keep account tokens
   server-side; a shared token placed in browser config is visible to visitors.
6. For conferences, enable `CONFERENCE_ENABLED=1` and implement the additional
   expiring room/role claims in [the conference contract](docs/free-conference.md).
   The public conference PHP and WordPress hosts implement this integration.
7. Start with `npm start`, or install PM2 separately and use
   `pm2 start ecosystem.config.js --env production`. Run one signaling worker per
   account allocation. Preserve private configuration across updates.

The default `.env.example` disables database access. Set `DB_HOST`, `DB_PORT`,
`DB_NAME`, `DB_USER` and `DB_PASSWORD` for account/plan and durable statistics
storage; the database module creates its required tables. Use a dedicated
application database and inspect schema/backups before upgrades.

The optional `wrtc` package is used only for the server's ICE diagnostic, not for
browser signaling or media. A missing/unsupported native binary no longer stops
the server. Install optional dependencies only on a tested supported platform,
or set `WEBRTC_PROBE_DISABLED=1`. An unavailable probe requires a browser TURN
check; it does not certify connectivity. Existing operator-supplied
`WEBRTC_PROBE_MODULE` paths remain supported.

## Integrate and operate

### Account and room capacity

Set `roomParticipants` on an account plan to a positive integer to cap readers per
WebRTC broadcast and total participants per interactive room. A smaller host or
room limit still applies. Zero or an absent value keeps the previous room rules.
Changes apply on admission. Existing participants can leave normally.

The `connections` ceiling applies to authenticated sockets. With
`strictMediaConnections` enabled it also applies separately to the sum of
published streams and subscriptions across legacy WebRTC and Conference mesh.
A waiting subscription reserves a slot. One broadcast to two readers takes
three slots. Four people sharing one camera each in a full mesh need sixteen
slots. Screen shares consume additional capacity. Size the plan before enabling
this option. Socket checks and stream checks use separate counts so a user and
their media are never added together for this test. Each worker tracks its own
allocation.

### Signaling request limits and incident monitoring

The default inbound Socket.IO transport ceiling is 1 MiB (`VWS_SOCKET_MAX_BYTES`);
Express control JSON is limited to 100 KiB (`VWS_HTTP_JSON_MAX_BYTES`). Node's
request and header reception defaults for this app are 120 and 30 seconds
(`VWS_HTTP_REQUEST_TIMEOUT_MS`, `VWS_HTTP_HEADERS_TIMEOUT_MS`). These apply
only to this signaling service, not web-host uploads, RTP/WebRTC, RTMP or HLS.
The 1 MiB default has substantial headroom for SDP/ICE and room messages;
custom clients that send large data should use their host's upload path or an
explicit operator-reviewed override (64 KiB–16 MiB). A transport ceiling
applies before account authentication; per-plan quotas must stay beneath it.

`VW_RUNTIME_LIMITS_POLICY` logs the effective values once on startup;
`VW_RUNTIME_LIMITS` emits fixed-size aggregate counters every five minutes
and on graceful shutdown (accepted Engine.IO message-size buckets, HTTP
413/408/aborted responses, ping timeouts, recognized WS payload rejections,
other transport and handshake errors). No message text, account/socket ID,
URL, address or error detail is recorded. Pre-request HTTP parser/header
timeouts handled internally by Node may not pass through the observer; the
default Node error handling remains unchanged. Rotate the normal server log
and aggregate these markers privately; counters describe observations, not
confirmed attacks or unique clients.

| Endpoint | Access / purpose |
| --- | --- |
| `/` | Public version, available capabilities and ICE diagnostic |
| `/health` | `X-API-Key`; account, database, module and reporting health |
| `/connections`, `/channels`, `/stats`, `/status` | Operator diagnostics; API-key protection in production |
| `/update-accounts` | Protected account-cache refresh |
| `/api/stats/v2?hours=24` | Server-to-server `Authorization: Bearer ACCOUNT_TOKEN`, scoped to that account |

Keep API keys and account bearer tokens out of browser requests and public URLs.
Legacy query-key compatibility remains, but headers are preferable. See
[statistics semantics and limits](docs/statistics-v2.md): configured bitrates and
signaling durations are estimates, not measured traffic or proof of watched video.
Historical counters are preserved, not silently corrected. Abrupt termination
can lose active in-memory events/unfinished durations; durable batches retry
without double-counting.

## Test, package and update

```sh
npm test
npm run check
# Disposable loopback vws_fixture database only:
VWS_TEST_DB_PORT=3307 npm run check
npm run export:free -- /new/empty/free-source
npm run package:server
```

Tests cover legacy events, auth/denial, roles/capacity, signaling ownership,
cleanup, native-probe fallback, statistics/retries and public-source boundaries.
SQL/full HTTPS integration checks need the isolated fixture database. Real
browser media and TURN/device acceptance remain part of the release checklist.
Read [Free publishing and rollback](docs/free-publishing.md) before an upgrade.

Source publication does not upgrade any hosted server. Private configuration,
certificates, logs, media, internal development material and advanced modules are
excluded from the source export. Do not upload the repository wholesale.

## Hosting and help

[WebRTCHost](https://webrtchost.com/) provides developer and managed streaming
options. [Site2Stream live plans](https://site2stream.com/live/) combine hosting
and turnkey live-site setup. Check current service limits and availability on
the plan pages. Self-hosting does not require a VideoWhisper service account;
external streaming/TURN infrastructure and website integrations are your choice.

[Request a free consultation](https://consult.videowhisper.com/) for installation,
WordPress integration, access workflows, scaling or a custom build. Please use
[private support](SECURITY.md) for security reports. See [LICENSE](LICENSE) and
[notices](NOTICE.md).


### Opt-in account trials (lifecycle v1)

The CRM owns versioned enrollments, domain claims, renewals and notifications. New code does not enroll old accounts. Prepare the CRM's additive lifecycle tables, review the plan policy and clients, then separately approve CRM activation and this server's `VWS_LIFECYCLE_ENFORCE=1` deployment. The default is `0`; an absent ledger also retains legacy behavior. Never turn this flag on while legacy clients or domain ownership still need review.

The normal account cache includes active accounts only. Suspended lookup is exact, bounded and cached for 30 seconds; a helpful pause message requires the correct private account token or a successful account/user/PIN callback. Random credentials receive the generic authentication error. Enrolled domain-bound browser sessions require the callback's server-owned `site` URL. Legacy/static/private/conference authentication retains its existing proof requirements. Raw browser Origin is not domain proof. RTMP encoders use their existing server-side stream/PIN checks; they must not be replaced with browser-origin checks.

Successful admissions and ongoing accepted sockets update trusted epoch activity, at most once per minute per account. Dashboard visits and failed logins do not count. Deadlines are checked at admission and connected sockets are reviewed every minute; shared module caches refresh normally. Existing peer-to-peer media already negotiated outside the server cannot be certified terminated by a signaling disconnect. Optional RTMP/restream/scheduler modules receive the filtered cache on refresh; verify those module deployments and their refresh/stop behavior before activation.

Paid plan changes stop the previous trial policy. Manual/billing suspension remains independent and cannot be cleared by trial renewal. Keep CRM and server rollback flags off to return enrolled trial enforcement to legacy behavior; retain ledger/history and never drop customer tables as rollback. See the CRM release dossier for migration and notification review.

Explicit customer self-pauses use the independent `vws_lifecycle_controls` ledger, so ordinary account-property edits cannot erase them. They do not create a trial enrollment for a grandfathered account, cancel a subscription or clear another suspension reason. They survive disabling time-limit enforcement and a paid upgrade until the owner or administrator clears that specific pause. The compatible CRM keeps owner controls separate from automatic trial renewal.

### Free private call requests

Set `PRIVATE_CALLS_ENABLED=1` on a qualified local or staging server to expose the Free private-request events. The feature uses the existing user/PIN authentication and requires the WordPress or host login callback to return the verified site. The broadcaster opts in from an app-managed public stream. The server issues a pair-scoped private room after the performer closes public capture and unpublishes. The performer can explicitly return live after either participant ends the call.

Free call requests use the public WebRTC app and the existing signaling service. Managed billing and tips are separate private service functionality. For the browser and authorization checks, see the [local implementation report](../../wordpress/development/webcam-private-calls-20261124/REPORT.md).
