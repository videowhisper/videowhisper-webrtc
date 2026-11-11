# Security and deployment

Report a suspected security problem privately through
[VideoWhisper support](https://consult.videowhisper.com/?department=Support).
Do not post credentials, private room links, recordings or customer data in
public issues. Include the server version and a minimal synthetic reproduction.

Keep `.env`, keys, certificates, usage spool and account databases outside public
web roots. Use production mode, unique random tokens/API keys and short-lived
user/PIN callbacks for public apps. Treat a token delivered to a browser as
visible to that user. Review callback trust, account limits, TURN abuse and demo
quotas before exposing a service.

Use one signaling worker per account allocation. Review the publishing checklist
and preserve configuration, historical statistics, and durable pending batches
when upgrading or rolling back. Never delete a pending batch to hide an alert.
