# Conference v1 integration

The Free `/conference` Socket.IO namespace supports small mesh meetings of up
to four participants. It is isolated from existing default-namespace events.
Enable `CONFERENCE_ENABLED=1`. Conference clients must use account/user/PIN
authentication and a trusted server-side account `loginURL` callback; a static
or account token alone does not establish a conference role.

The server POSTs `{account, user, pin, token}` to the configured callback.
Verify the account token, expiring PIN, exact user/room, access key or membership,
and host entitlement on the website. Never derive roles from browser claims.
A successful response has this shape (values below are examples):

```json
{
  "login": true,
  "conference": {
    "version": 1,
    "room": "ExampleMeeting",
    "role": "guest",
    "maxParticipants": 4,
    "expires": 2000000000,
    "allowScreenShare": true
  }
}
```

Calculate `expires` dynamically as Unix seconds, in the future and no more than
one hour ahead; the literal example timestamp is not a usable credential. Issue
short-lived sessions and renew through the website. Roles are `host` or `guest`.
Use safe IDs matching the source validators (letters, digits, underscore and
hyphen; check the bounds in `modules/conference.cjs`). Account plans can impose
lower connection, bitrate, resolution and frame-rate limits.

Clients connect with `io(origin + '/conference', {auth:{account,user,pin}})`.
`conferenceReady` returns protocol version, expiry and ICE configuration.

| Client event | Purpose |
| --- | --- |
| `roomJoin({room, options})` | Join the authorized room; optional participant display name |
| `roomGetState({room})` | Resynchronize authoritative state/revision |
| `roomLeave({room})` | Leave and clean up owned streams |
| `roomPublish({room,stream,parameters})` | Camera or screen stream with bounded profile |
| `roomUnpublish({room,stream})` | Remove an owned stream |
| `messagePeer({...})` | Member-scoped offer/answer/ICE routing |
| `roomMessage({room,message})` | Bounded text chat |
| `roomAction({room,action,...})` | Participant updates and permitted host controls |

The server emits `roomUpdate` snapshots/deltas with revision and stable error
codes. Camera/screen IDs are `${room}:${user}:camera` and
`${room}:${user}:screen`. Host controls and membership/stream ownership are
enforced on the server. The public app is the reference client; see its tests
for exact payloads. Disconnect/leave/expiry removes owned streams and empty
rooms. Do not advertise an SFU, large meetings or server-side recording.

## Legacy applications

The default namespace retains `publish`, `subscribe`, `unpublish`,
`messagePeer`, `roomJoin`, `roomPublish`, `roomMessage` and RandomChat queue
events. Existing account/PIN and token integrations remain available. Legacy
rooms require account and user identity; use a trusted per-user callback for
public deployments rather than exposing a shared account secret.

The PHP and WordPress conference hosts already implement expiring session
tickets and callbacks. See [WebRTC-Video-Conference](https://github.com/videowhisper/WebRTC-Video-Conference)
for setup, invitations, private keys and website-level access policy.
