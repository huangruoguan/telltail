# Ring connection test

The first test verifies that a motion event reaches Telltail from one authorized camera during the scheduled meal windows. It uses a separate staging database and shows just the latest eligible motion time. No analysis worker, video, audio, GPT request, visit or alert runs in this mode.

## Register the draft

In the [Ring developer console](https://developer.amazon.com/ring/console/apps), use **Public Apps → Create New App**. Name it **Telltail** and select **Cameras and Doorbells** only. This includes livestream and video download in the same permission group as motion. Motion delivery uses neither media API. The separate one-time recording check uses only the download API. Leave sensors and chimes off.

The developer account holder reviews the [agreement](https://developer.amazon.com/docs/ring/ring-appstore-schedule.html) before confirming. Ring displays credentials once. Store each value privately in a password manager. Do not paste them in chat, include them in screenshots or store them in the web directory. Leave the app unpublished. [Ring configuration](https://developer.amazon.com/docs/ring/configure.html)

| Console credential | Server variable |
| --- | --- |
| Client ID | `RING_CLIENT_ID` |
| Client Secret | `RING_CLIENT_SECRET` |
| HMAC Signature Key | `RING_HMAC_KEY` |

### Local macOS Keychain

The local launcher reads one Keychain item named **Telltail Ring Staging**. It uses the Node runtime bundled with ChatGPT on this Mac. The CSV is only needed for initial import. Keep a private recovery copy in a secure vault before removing the plaintext download.

- `./Tools/ring-staging --import "$HOME/Downloads/app-credentials.csv"` validates Ring’s three rows and compares the saved item against the export. It refuses to overwrite different credentials.
- `./Tools/ring-staging --check` loads the saved credentials, signs a synthetic event and verifies that the handler accepts it and rejects an altered copy. It uses an in-memory database and no network calls. Only a real delivery from Ring can verify that both sides use the same credentials.
- `./Tools/ring-staging --start` starts the local receiver once the HTTPS and Google settings below are ready. Use the environment or a private, owner-only `.env.staging` file for those settings and the database key. Leave the Ring fields out of this file. The launcher supplies them to the Node process. It never opens a public tunnel.

The local Keychain is separate from any future cloud secret store. Keep credentials out of client assets, source control, command arguments, screenshots and chat.

## Prepare staging

For AWS, use the [AWS staging guide](AWS-Staging.md). The local launcher and reverse proxy below are for separate local development.

Run `make web-check` to verify the local handlers with simulated providers. This needs no credentials. The remaining steps require a publicly reachable HTTPS staging service, a Google web client and the Ring draft. No service is provisioned by the test command.

Use a dedicated staging origin. Set `PUBLIC_ORIGIN` to its HTTPS origin without a trailing slash. Use the Google web client ID and secret and a separate 32-byte base64 `TELLTAIL_KEY` as in the [sign-in instructions](../README.md#optional-local-google-sign-in). Set `TELLTAIL_OWNER_GOOGLE_EMAIL` to the Google account that manages this household. Keep the configured owner, Ring client ID and encryption key stable. Staging requests the OpenID email scope and checks the signed, verified email. The Ring owner can use a different email. Inject the three Ring credentials into the backend environment. No OpenAI key is required.

The single-process Node 24 staging entry point is `node backend/server.mjs --ring-staging`. It binds to loopback on `PORT`. Place only this staging service behind a TLS proxy that preserves the host, raw request body, content type and X-Signature. Limit inbound requests, disable caching of private responses and omit query strings, cookies, bodies, signature headers and tokens from logs. Never expose the sample server. Use durable private storage for the encrypted SQLite data and keep the key separate.

Complete the draft app information in Ring. Use Ring-initiated one-way linking. Append these paths to the same origin in **Account linking → Staging settings**. Leave production untouched.

| Field | Path |
| --- | --- |
| Account Link URL | `/ring/link` |
| App Homepage URL | `/` |
| Token Exchange URL | `/ring/token` |
| Webhook URL | `/ring/webhook` |
| Google authorized redirect URI, set in Google | `/auth/callback` |

## Share the household diary

- Sign in as the configured owner. In **Settings → Household**, enter the other person’s exact primary Gmail address, choose **Review access**, check the address and choose **Share diary**. This enables access immediately. No invitation is sent.
- The other person signs in through Google on their own phone. Both accounts see the same diary. Either can change the two serving times, monitoring period and grace period. Only the owner can edit the profile, see Ring details, manage cameras or change sharing.
- **Stop sharing → Remove access** invalidates the member’s sessions on their next request. An open screen can show previously loaded data until refresh. Sharing again requires a fresh login.
- The server checks the signed, verified email and binds the member to a keyed identifier for that Google account. Membership stays encrypted with the household. The Ring account holder and the Telltail owner may be different people.

## Verify delivery

1. In **Test → Test with Ring Emulator**, create a virtual user, generate a location, add two virtual cameras and select **Link account**. [Ring Emulator instructions](https://developer.amazon.com/docs/ring/develop.html#test-with-ring-emulator)
2. Sign in to Telltail with the owner’s Google account. Check both addresses before confirming. Use **Settings → Feeding camera** to choose exactly one camera. A new connection has no selection. If discovery fails, select **Refresh shared cameras**.
3. In the emulator, trigger motion on each virtual camera during a monitoring window. Only the selected device should update the time on Overview. The open overview refreshes within about 30 seconds. Outside the window, neither camera should change it. For an immediate emulator check, temporarily adjust the staging schedule to include the present time, then restore 8 AM and 1 PM Pacific, with monitoring and grace each at 60 minutes.
4. Unlink the virtual account in Ring. Confirm that camera access disappears before switching to **Test with Ring account**. The primary location owner authorizes **Tuanz Cam** only. Repeat the check with a real event. Stop if an unexpected camera is shared. Manage consent in [Ring My Apps](https://account.ring.com/account/integrations).
5. Verify removal in Telltail when disconnecting. A signed integration removal clears the grant and camera binding. A signed device removal suspends that device until rediscovery and explicit selection. A 406 from a hosting network may require assistance from Ring. [Ring API reference](https://developer.amazon.com/docs/ring/api-documentation.html)

## Limits

- One process and one household. Pending grants and redirect handles are held in memory for up to ten minutes. Restart linking after a server restart. The server verifies the nonce against the account returned by Ring. Approval needs an authenticated Telltail owner session and an explicit same-origin confirmation.
- Linked credentials are encrypted separately from diary contents in `Local/ring-staging.sqlite`. Refreshing the shared cameras renews expiring tokens on demand. Background renewal and a hosted queue are still needed for unattended monitoring.
- Webhook verification uses the original bytes. The server checks event time, account, camera and applicable monitoring windows before recording a receipt. Encrypted receipts contain a timestamp and hashed identifiers for duplicate suppression. They expire after 24 hours and are pruned on startup and periodically while running. A receipt proves delivery only. No raw webhook or device video is saved.
- Motion notifications, page loads and background refreshes cannot request recordings or spend API credits.

## One-time hostname diagnostic

For a version 3 recording check with an unused hostname diagnostic, the owner can choose **Settings → Feeding camera → Review hostname check** for the uniquely selected **Tuanz Cam**. Confirm the event time. **Check hostname once** inspects only the initial response from Ring. It never reopens the recording check or changes the allowed hosts.

The server matches a signed motion against device history and commits a separate attempt flag. It requests a redirect for up to one second with audio disabled. It cancels the body even on a direct MP4 response. Only a syntactically valid DNS hostname from an absolute HTTPS 303 location can reach the owner's uncached response. The app never requests that destination or stores the hostname, signed link or response body. Ring may mark the event as accessed. Verify the hostname independently before considering a policy change.

## One-time duration diagnostic

The owner of a household with the completed version 4 recording and hostname markers can choose **Settings → Feeding camera → Review duration check** for the uniquely selected **Tuanz Cam**. Verify the event time before choosing **Check duration once**. The server chooses the diagnostic from the prior markers. Neither an older confirmation nor a client option can switch it to a track check.

This repeats the same request for up to five seconds with audio enabled. It uses the history, monitoring window and redirect restrictions below. After HTTP 200, Telltail cancels the stream without reading the media body, even on a match. It shows only the requested milliseconds and the reported `X-Media-Length` and `X-Media-Duration` values. Absent fields show **Missing**. Values outside the accepted decimal format or 0–900,000 ms range show **Invalid**. These fields report provider metadata. The diagnostic does not measure playback duration.

The attempt commits version 6 before the media request and cannot be retried. Ring may mark the event as accessed. The timing results never enter the stored household or diary. The diagnostic performs no playback, audio analysis or GPT request.

## One-time recording check

Only AWS staging offers this [check](../backend/recording-check.mjs). The local preview and Google-only server have no recording route. Use `node --test backend/test/{recording-check,ring-staging}.test.mjs` for simulated Ring responses and synthetic track headers.

The recording follow-up requires completed recording and hostname markers from version 3 or 5 and the selected camera to be the only device named **Tuanz Cam**. All checks in this release commit version 6 before the media request, including when the download fails. A fresh household gets a single attempt. Older confirmation buttons cannot authorize the new check. The owner sees the timing and track counts or a sanitized failure category. No provider error body, raw header or URL goes to the browser.

The track check requests at most 5,000 ms. Ring reported 5,050 ms for a 5,000 ms request during the duration diagnostic. Telltail allows up to 50 ms of extra duration in total for this check only. The reported interval must cover the entire request and stay within the matched recording and meal monitoring window, after tracking and account linking began. Telltail checks these limits before reading the stream. It rejects short, partial, malformed and conflicting responses. On HTTP 200 without duration headers it assumes the requested length and requires the exact start. The future analysis worker retains its strict duration check.

The [Ring media guide](https://developer.amazon.com/docs/ring/api-documentation.html#media-clips) describes redirects. The staging transport accepts a direct MP4 or one HTTP 303 from the authenticated video request. It requires the signed HTTPS path `/v1/download`. In addition to regional Ring and Amazon Vision download services, the only allowed Amazon device host is `download-us-east-1.prod.phoenix.devices.amazon.dev`. Other `amazon.dev` hosts, including regional variants and subdomains, are blocked. This local restriction uses Ring’s [download example](https://developer.amazon.com/docs/ring/api-documentation.html#download-flow). Ring does not guarantee a complete list of video hosts there. Unrecognized destinations fail closed.

The worker treats the signed URL as a secret. It rechecks the camera and sends a new GET with no bearer token, hardware ID, cookies, referrer or POST body. Both requests share the same timeout. The final response must pass all recording checks. No second redirect, automatic retry or persistent copy is allowed.

1. With the camera owner's permission, sign in as the Telltail owner. Open **Settings → Feeding camera**. Verify the saved selection is **Tuanz Cam**. If prompted, refresh the shared cameras and recheck the selection.
2. Choose **Review one-time recording check** and confirm the camera and event time. Canceling makes no Ring request. The check appears only for a qualifying motion between ten seconds and 24 hours old. A newer event or changed selection or schedule invalidates the previous review.
3. **Run once** starts the history lookup. A unique, matching record is required. If a download is authorized, the Lambda marks the attempt as used in the encrypted household record before contacting the media endpoint. From then on even an interrupted attempt counts. There is no automatic retry. [Ring history](https://developer.amazon.com/docs/ring/api-documentation.html#event-history) may indicate that the app accessed the recording.
4. Inspect the requested duration, Ring's reported duration if supplied, and the track counts. The check writes no diary entry. The response contains no footage and the browser cannot play it. Ring controls its original recording.

The signed webhook identifies the camera and instant to check. Following [Ring’s event matching instructions](https://developer.amazon.com/docs/ring/api-documentation.html#download-video-after-a-webhook-event), require exactly one motion record on the first history page for that camera whose time range contains the webhook timestamp. Multiple notifications can refer to one recording. Never assume their IDs are equal or choose the nearest recording. An expired grant, a changed selection, or an empty interval blocks the request. It requests up to five seconds starting at the motion timestamp and ending by the earlier of the recording end and monitoring end. It rejects partial responses and unexpected redirects. The temporary buffer has a 16 MiB limit. The worker clears its buffers on both success and error. An audio track alone cannot establish that eating sounds are audible. No GPT call is involved. Ring can return silent video even when audio is requested. [Ring media clips](https://developer.amazon.com/docs/ring/api-documentation.html#media-clips)
