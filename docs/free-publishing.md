# Free server verification and publishing

Owner: VideoWhisper. Audience: developers self-hosting the Free WebRTC demos.
The source is GPL-2.0-or-later. This repository includes no nginx, restream or
schedule implementation, credentials, deployment records or customer media.
Conditional optional-module hooks remain for compatibility with installed
integrations; their names are not a claim that paid modules are included.

## Before a source update

Use mysql2 3.25.0 or a reviewed later fix for CVE-2026-139877. Verify the installed driver and the lockfile together. Run the synthetic database and HTTPS fixtures before changing the pinned core or a hosted deployment. Do not rely on the database SQL mode to protect older driver versions.

Keep the reviewed Engine.IO, WebSocket and process-launch dependency pins in every source export and deployment lockfile. Engine.IO 6.6.13 resolves both December 2026 DoS advisories. Verify the installed versions and audit as well as the lockfile. Exercise valid polling, WebSocket upgrade, authentication and the disposable SQL/HTTPS runtime before promotion. Preserve newer tested pins when reconciling pending source changes.

1. Preserve existing changes and use a separate clean publication checkout.
   Run `npm ci --omit=optional --ignore-scripts` on Node 22 or newer. Native
   `wrtc` is optional and used only for server-side ICE diagnostics; missing or
   ABI-incompatible builds do not prevent browser signaling. Set
   `WEBRTC_PROBE_DISABLED=1` to disable that diagnostic deliberately. An unavailable
   probe is reported as unavailable, not proof that TURN is working or broken.
2. Run `npm run check`. It checks syntax, authentication, conference roles,
   capacity, signaling, legacy broadcast/room/private/RandomChat behavior,
   cleanup, statistics, optional-probe fallback, source allowlist and audit.
   Set `VWS_TEST_DB_PORT` to run the MySQL and complete HTTPS runtime fixtures.
   These fixtures use only a disposable loopback database named `vws_fixture`,
   root with an empty test password and synthetic account IDs. Never point
   them at a production database or port. They clean up their own fixture rows.
3. Review the exact source export: `npm run export:free -- /new/empty/path`.
   The manifest records each file hash; a nonempty destination is rejected.
   The allowlist excludes private configuration, premium modules, editor files,
   runtime state and internal development documents. Inspect the staged diff
   and run a separate secret scan before committing explicit paths.
4. Verify a clean exported/committed tree installs and passes tests on supported
   Linux/Node targets without optional dependencies or private files. Review the
   README, image captions, license, supported apps, service disclosure and demo
   links. Keep version/package metadata consistent. Publishing needs the owner's
   authorization; a successful test is not publication permission.

## Before a production update

Source publication does not authorize a production update. Review account and
callback compatibility, TLS, TURN, single-worker capacity and disk/spool access.
Back up the exact runtime, dependencies, configuration, PM2 settings and database
schema/data. Use a separate loopback canary with synthetic credentials and no
duplicate commercial jobs. Preserve installed private modules and configuration.
Review historical tracked configuration/history separately; ignore rules do not
remove earlier commits. Never force-rewrite public history as routine packaging.

Use `npm run package:server` for the minimal runtime artifact and review its
manifest. It deliberately omits source docs/tests/images and optional modules.
Deploy only reviewed files after approval; do not sync the repository or use
upload-on-save. Restart only the signaling process, which interrupts sockets.
Keep the previous runtime/dependency snapshot for rollback without overwriting
new statistics or durable pending batches.

## Acceptance checklist

- Valid certificate, protected health and accurate version/module flags.
- Known-good legacy broadcast/playback, private calls, RandomChat, chat,
  reconnect, participant leave and cleanup.
- Two/four-person conference, authorized/denied host controls, public/private
  invitation joins, screen-share end and session expiry.
- Real decoded media and TURN-only connectivity on the chosen browsers/devices;
  synthetic signaling tests alone cannot prove camera or Internet delivery.
- SQL migration, retry deduplication, outage/replay, graceful shutdown and private
  bounded statistics spool. Verify historical totals remain unchanged.
- Demo quotas/cleanup, privacy/terms links, explicit capture consent and rollback.

Use [statistics semantics](statistics-v2.md) for counter interpretation. Media is
peer-to-peer, optionally relayed by a separate TURN service. Configured bitrate
and signaling durations are estimates, not measured bandwidth or watched time.
