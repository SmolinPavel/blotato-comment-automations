# Live test on a real Instagram account

Tested against **Council AI**'s Instagram business account. It uses the Meta app
Council already has for publishing, with the "Instagram API with Instagram
Login" product.

## One-time Meta app setup (developers.facebook.com → the app)

1. **Permissions.** Under the Instagram use case, add
   `instagram_business_manage_comments` and `instagram_business_manage_messages`
   next to `instagram_business_basic`. In development mode they work for
   accounts with a role on the app, without App Review.
2. **Business login redirect URI:** `<PUBLIC_URL>/connect/instagram/callback`
3. **Webhooks** (Instagram → API setup with Instagram login → Configure webhooks):
   callback `<PUBLIC_URL>/webhooks/instagram`, verify token = `WEBHOOK_VERIFY_TOKEN`.
   Subscribe to the **comments** and **messages** fields.
4. **Roles → Instagram testers:** add the personal account you will comment
   from, and accept the invite in Instagram (Settings → Website permissions →
   Apps and websites → Tester invites). A dev-mode app only gets webhooks for
   activity by accounts with a role.
5. On the business account: Instagram app → Settings → Messages and story
   replies → Message controls → **Allow access to messages** (Connected tools).

## Run

```bash
ngrok http 3000                          # PUBLIC_URL = the https URL it prints
cp .env.example .env                     # fill in app id/secret, tokens, PUBLIC_URL
set -a; source .env; set +a; npm start
open "$PUBLIC_URL/connect/instagram?key=$ADMIN_TOKEN"   # log in as the business account
#   → returns {accountId, username, webhooks: {success: true}}
BASE_URL=http://localhost:3000 npm run seed -- --account <accountId> --link https://council.so
```

Then, from the tester account, comment **pricing** on any post. Expect a
"Sent you a DM!" reply and a DM asking for your email. Reply with something
that isn't an email (you get a re-prompt), then with an email (you get the link).
Inspect the run:

```bash
curl -H "authorization: Bearer $ADMIN_TOKEN" localhost:3000/api/automations/<id>/runs
curl -H "authorization: Bearer $ADMIN_TOKEN" localhost:3000/api/runs/<runId>
```

## Result (2026-11-30): passed end to end

Account: **@council.ai2** (Council AI). Commenter: **@psmolinp**, an Instagram
tester on the app. The server ran locally behind an ngrok tunnel on embedded
Postgres, with the real Instagram adapter.

Run timeline from `GET /api/runs/:id` (UTC):

| Time | Event | Detail |
| --- | --- | --- |
| 15:01:35 | `run_started` | "pricing" comment received by webhook |
| 15:01:36 | `step_done` reply_to_comment | "Sent you a DM!" posted under the comment |
| 15:01:38 | `step_done` send_dm | "Hey psmolinp! What's the best email…", sent as a **private reply** (`recipient: {comment_id}`) |
| 15:01:38 | `waiting_for_reply` | timeout 23h |
| 15:23:53 | `reply_rejected` attempt 1 | the reply was not an email |
| 15:23:55 | `reprompt_sent` | "Hmm, that doesn't look like an email address…", sent as a normal DM (messaging window now open) |
| 15:24:19 | `reply_accepted` | email extracted and saved to the contact |
| 15:24:21 | `step_done` send_dm | "Thanks! Here's our pricing: https://trycouncil.app" |
| 15:24:21 | `run_completed` | outcome `completed` |

All four sends succeeded on the first attempt. Ten webhooks arrived in total:

- 2 comment events: the user's comment, and **our own "Sent you a DM!" reply
  coming back as a comment**, which the router dropped as `ignored:own_comment`.
  This confirms the self-trigger loop the router guards against is real.
- 3 `is_echo` messages (Instagram's copies of the DMs we sent), dropped at
  normalization.
- The user's 2 DMs, plus events with no message id (read receipts), which were
  dropped.

One thing learned: on Instagram Login, the id a commenter arrives with
(`from.id`) is the same id their DMs come from (`sender.id`). Routing replies
therefore worked straight away. The fallback that stores the private reply's
`recipient_id` was harmless but not needed on this platform.
