# Microsoft Teams personal profile

This connector replies to text messages for one Microsoft Entra tenant in the public
Microsoft cloud. Start with the personal scope. It uses the Bot Connector REST API,
not a Teams incoming webhook, Graph, or a user account. For the shorter YAML setup,
environment variables and optional home delivery, see [Teams flags](docs/teams-flags.md).
No attachment downloads, meeting summaries, card actions or government cloud endpoints.

## Setup

1. Create a [single-tenant Azure Bot](https://learn.microsoft.com/en-us/azure/bot-service/bot-service-quickstart-registration?view=azure-bot-service-4.0).
   Enable its Microsoft Teams channel. Keep the application (client) ID and directory
   (tenant) ID. Supply the client secret **value**, not the secret ID, through the
   Persephone process environment. Keep it out of config, shell history, logs and
   `modelEnv`. Rotate it before expiry and restart Persephone after rotation.
2. Configure a **dedicated** HTTPS messaging endpoint ending in `/api/messages`.
   Microsoft must be able to reach it; a loopback address alone is insufficient.
   A trusted ingress must deliver **only** that POST path to
   `http://127.0.0.1:3978/api/messages` on this host. Preserve the Authorization
   and Content-Type headers and unmodified JSON. Disable request-body and header
   logging, redirects, and caching. Rate-limit requests and cap bodies at 256 KiB.
   Do not publish any other routes or forward traffic to the OMP Session Gateway,
   Tailscale Serve backend, or model service. Persephone does not create an ingress.
   If you cannot isolate the endpoint, leave this connector disabled.
3. Add a profile to `profiles` using the following shape. Replace all sample IDs
   and use an existing, absolute working directory on the machine running Persephone.
   Use the permitted user's **Entra object ID** in lowercase in `allow`, not a UPN,
   display name, or Teams `29:` identifier.

   ```json
   {
     "id": "teams-personal",
     "kind": "personal",
     "cwd": "/srv/persephone/teams",
     "access": "chat",
     "allow": ["33333333-3333-4333-a333-333333333333"],
     "direct": true,
     "rooms": [],
     "transport": {
       "type": "teams",
       "options": {
         "appId": "11111111-1111-4111-a111-111111111111",
         "tenantId": "22222222-2222-4222-a222-222222222222",
         "clientSecretEnv": "PERSEPHONE_TEAMS_CLIENT_SECRET",
         "port": 3978
       }
     }
   }
   ```

   The environment variable name and port shown are the defaults. Each additional
   instance needs its own port and bot registration. The bind address and path are fixed.
4. Configure the Teams app's bot ID as the Azure Bot's application ID. Include the
   `personal` bot scope, restrict installation to the intended users and install the
   app in Teams. Start Persephone and send a harmless DM from an allowed account.
   Verify the reply, then check that a non-allowed account gets no reply. Plain text
   messages and replies pass through Microsoft; never send OMP View or Control links.

## Group conversations

Enable `groupChat` or `team` in the app manifest only when needed. For the explicit
profile above, add the exact group chat
`conversation.id` or channel `channelData.channel.id` to `rooms`; the latter excludes
the per-thread `;messageid=…` suffix. Set `direct` to false to disable DMs. An allowed
sender must [mention the bot](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/channel-and-group-conversations)
in an allowed room. A typed name or markup is insufficient. Do not request permissions
to read every message. Everyone in the conversation can see replies, including people
outside `allow`. Use a DM for private content.

## Verification and troubleshooting

- The connector validates [Bot Connector authentication](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication?view=azure-bot-service-4.0)
  with Microsoft OpenID metadata and cached RS256 signing keys. Keep the host clock
  synchronized. Allow outbound HTTPS to `login.botframework.com`, `login.microsoftonline.com`
  and `smba.trafficmanager.net`. Replies use the [original activity's regional service URL](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-send-and-receive-messages?view=azure-bot-service-4.0).
- `curl http://127.0.0.1:3978/health` checks the local listener only. A missing or invalid
  bearer token at `/api/messages` returns 401. Check the registered application ID,
  ingress header forwarding, and connectivity to the signing-key service. A 403 can
  indicate a wrong tenant, service URL mismatch, or browser request. Do not bypass
  verification. The bearer token authenticates the connector, not each JSON field:
  the ingress must protect both header and body.
- A 200 acknowledges the webhook, not a guaranteed reply. Check the sender ID,
  room ID and mention, app installation, secret validity and the profile's access policy.
- Offline verification from the repository root: `bun test apps/persephone/test/teams.test.ts`.
  This exercises loopback requests with synthetic keys and mock Microsoft responses.
  It does not verify a live Azure or Teams deployment.
