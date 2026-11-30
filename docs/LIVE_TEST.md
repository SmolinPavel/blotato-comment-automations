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

## Result

_(fill in after the run: screenshots of the reply and DMs, and the run timeline)_
