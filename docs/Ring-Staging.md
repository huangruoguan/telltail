# Ring and the household diary

## Existing AWS installation

The household uses one linked Ring account. A Telltail Google sign-in and the Ring owner’s device authorization are separate. Ordinary deployments preserve the link, camera and analysis mode. Keep an existing connection in place during UI tests.

1. When linking a new installation, the Ring owner selects Telltail under staging apps in the Ring Appstore and authorizes only the intended camera. The Telltail owner signs in with Google, checks both addresses and confirms **Connect Ring**. Completing the link does not start paid analysis.
2. In **Settings → Ring camera**, choose the shared device and save. Use **Refresh shared cameras** after changing access in Ring. The [camera list](../backend/ring.mjs) comes from Ring at link or refresh time and includes devices with both video and motion detection. A device withdrawal can clear a selection. The picker also allows **None**.
3. The status shows the latest accepted motion from the selected camera during a meal window, using receipts from the last 24 hours. This is evidence of event delivery only. With analysis off, a motion receipt creates no diary entry and causes no media request.
4. To analyze recordings, the owner separately chooses a [meal analysis mode](Analysis-Staging.md#separate-recording-approval). The current worker requires the selected camera to be uniquely named **Tuanz Cam**. If the camera or its authorization changes, check the saved selection and mode before you expect new results.

Anyone in the household can use the icon beside **Ring camera** to open Ring. On phones it requests `ring://`. Desktop browsers use the Ring website. Only the owner can use **Manage access in Ring** inside the picker to open the account integrations page. Neither link carries a camera ID or a timestamp.

## Share the household diary

- The household can have eight people, including the owner. In **Settings → Household**, the owner enters a person’s exact primary Gmail address, chooses **Review access**, checks the address and chooses **Share diary**. This reserves a place immediately, even before the person signs in. Telltail sends no email.
- Members sign in with Google. Everyone sees the same cat visits, meal plan, selected camera, AI usage and limits. Members can see only their own sharing address, open Ring, manage their own **Missed meals** and **Camera connection** notifications and sign out. Only the owner sees the list of members, other cameras, the **Meal watch** switch, **Household alerts**, the test button, **Other events** and individual check results.
- Each device starts with both alerts off. Turning on either uses one of the person’s five slots. Turning off the last alert frees the slot. Camera alerts include outage and recovery. Everyone sees the red camera alert on today’s Overview regardless of push settings.
- Choose **Stop sharing** next to a person, verify their email and choose **Remove access**. This removes only that person’s notification registrations and invalidates their sessions on the next request. An open screen can show previously loaded data until refresh. Sharing again requires a fresh login and a new notification opt-in.
- The server checks the signed, verified email and binds the member to a keyed identifier for that Google account. Membership stays encrypted with the household. The Ring account holder and the Telltail owner may be different people.

## Verify delivery

- **Offline.** Run `make web-test` for synthetic linking, signed delivery, revocation, role checks and recording safety tests. No account or paid request is needed. The [local sample diary](../README.md#try-the-local-preview) has invented cameras.
- **Emulator.** Use an isolated installation or an unlinked household in Ring’s **Test with Ring Emulator**. Keep analysis off. Use two synthetic cameras and select one. During a monitoring window, only motion on the selected camera should update the time in **Ring camera**. The emulator cannot share the one account slot with a real connection.
- **Existing real connection.** The owner can compare the saved camera and motion time with Ring. Use the [analysis guide](Analysis-Staging.md) to interpret processed events, coverage and costs. With automatic analysis enabled, eligible motion can incur charges even when the PWA is closed.

## Prepare staging

For a new AWS installation, see the [AWS guide](AWS-Staging.md). Use the existing staging stack outputs for the callback URLs. The credentials below belong in the server-side configuration. Never put them into the PWA.

## Register the draft

In the [Ring developer console](https://developer.amazon.com/ring/console/apps), use **Public Apps → Create New App**. Name it **Telltail** and select **Cameras and Doorbells** only. This includes livestream and video download in the same permission group as motion. Telltail uses motion and, when the owner enables analysis, recording downloads. The app never starts a livestream. Leave sensors and chimes off.

The developer account holder reviews the [agreement](https://developer.amazon.com/docs/ring/ring-appstore-schedule.html) before confirming. Ring displays credentials once. Store each value privately in a password manager. Do not paste them in chat, include them in screenshots or store them in the web directory. Leave the app unpublished. [Ring configuration](https://developer.amazon.com/docs/ring/configure.html)

| Console credential | Server variable |
| --- | --- |
| Client ID | `RING_CLIENT_ID` |
| Client Secret | `RING_CLIENT_SECRET` |
| HMAC Signature Key | `RING_HMAC_KEY` |

Complete the draft app information in Ring. Use Ring-initiated one-way linking. Append these paths to the same origin in **Account linking → Staging settings**. Leave production untouched.

| Field | Path |
| --- | --- |
| Account Link URL | `/ring/link` |
| App Homepage URL | `/` |
| Token Exchange URL | `/ring/token` |
| Webhook URL | `/ring/webhook` |
| Google authorized redirect URI, set in Google | `/auth/callback` |

## Local development only

This optional receiver handles linking and motion metadata. It has no analysis queue or OpenAI worker. It stores separate encrypted local state in `Local/ring-staging.sqlite`. The AWS version stores encrypted household and Ring state in [DynamoDB](Architecture.md#storage). Do not use the local receiver to replace AWS URLs on an active integration.

### Local macOS Keychain

The local launcher reads one Keychain item named **Telltail Ring Staging**. It uses the Node runtime bundled with ChatGPT on this Mac. The CSV is only needed for initial import. Keep a private recovery copy in a secure vault before removing the plaintext download.

- `./Tools/ring-staging --import "$HOME/Downloads/app-credentials.csv"` validates Ring’s three rows and compares the saved item against the export. It refuses to overwrite different credentials.
- `./Tools/ring-staging --check` loads the saved credentials, signs a synthetic event and verifies that the handler accepts it and rejects an altered copy. It uses an in-memory database and no network calls. Only a real delivery from Ring can verify that both sides use the same credentials.
- `./Tools/ring-staging --start` starts the local receiver once the HTTPS and Google settings below are ready. Use the environment or a private, owner-only `.env.staging` file for those settings and the database key. Leave the Ring fields out of this file. The launcher supplies them to the Node process. It never opens a public tunnel.

The local Keychain is separate from AWS Secrets Manager. Keep credentials out of client assets, source control, command arguments, screenshots and chat.

Use a dedicated staging origin. Set `PUBLIC_ORIGIN` to its HTTPS origin without a trailing slash. Use the Google web client ID and secret and a separate 32-byte base64 `TELLTAIL_KEY` as in the [sign-in instructions](../README.md#optional-local-google-sign-in). Set `TELLTAIL_OWNER_GOOGLE_EMAIL` to the Google account that manages this household. Keep the configured owner, Ring client ID and encryption key stable. Staging requests the OpenID email scope and checks the signed, verified email. The Ring owner can use a different email. Inject the three Ring credentials into the backend environment. No OpenAI key is required.

The single-process Node 24 staging entry point is `node backend/server.mjs --ring-staging`. It binds to loopback on `PORT`. Place only this staging service behind a TLS proxy that preserves the host, raw request body, content type and X-Signature. Limit inbound requests, disable caching of private responses and omit query strings, cookies, bodies, signature headers and tokens from logs. Never expose the sample server. Use durable private storage for the encrypted SQLite data and keep the key separate.
