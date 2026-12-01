# Scoutly Identity Pass

Identity Pass adds WebAuthn passkeys as an additional sign-in method for existing Scoutly accounts. It does not create a second Scoutly account or change the user's Firebase UID, subscription, credits, pipeline, or workspace.

## Security model

- Passkeys use WebAuthn public-key cryptography. The private key remains with the user's authenticator or password manager.
- Registration is only available to a user who is already signed in to an existing Scoutly account.
- Authentication requires a discoverable passkey and user verification (device biometrics, PIN, or the authenticator's equivalent).
- The server validates the challenge, origin, relying-party ID, signature, and signature counter before issuing a Firebase custom token for the same UID.
- IP address and user-agent context are HMAC-hashed for rate limiting and security telemetry. They are not treated as proof of identity and raw IP/user-agent values are not persisted.
- Challenges expire after five minutes and are consumed once. Login option issuance is rate-limited per hashed source IP.

## Database

Apply `supabase/app/004_identity_pass.sql` to the Scoutly app database. The tables are RLS-enabled and deny direct access to the browser roles. Only the server-side Supabase secret key can access them.

## Required Firebase Admin configuration

The passkey assertion is verified by the Scoutly server, but the current app session is Firebase Auth. To preserve the existing account and all entitlements, the server exchanges a verified passkey for a Firebase custom token with the same Firebase UID.

1. Open the Firebase project `gen-lang-client-0931227900` in Firebase Console.
2. Open Project settings, then Service accounts.
3. Generate a private key for a service account with permission to sign Firebase custom tokens. Keep the JSON private.
4. In Vercel, open the `scoutly` project, Settings, Environment Variables.
5. Add `FIREBASE_SERVICE_ACCOUNT_JSON` with the entire service-account JSON as the value. Enable Production and Preview as needed.
6. Redeploy the project after saving the variable.

Never add this JSON to the repository, a `VITE_*` variable, client-side code, or chat. The key must belong to the same Firebase project as the existing Scoutly Auth users.

## Optional relying-party configuration

Defaults are `scoutly.pro` and the production origins `https://scoutly.pro,https://www.scoutly.pro`.

- `IDENTITY_PASS_RP_ID`: relying-party ID (normally `scoutly.pro`).
- `IDENTITY_PASS_ORIGINS`: comma-separated exact allowed origins. Use the app's canonical production domains; add a custom domain only after verifying DNS and HTTPS.

For local development, the code defaults to RP ID `localhost` and origins `http://localhost:3000` and `http://localhost:5173`.

## User flow

1. User signs into an existing Scoutly account with the current password or Google method.
2. In Settings, the user selects **Ativar neste dispositivo** and confirms with their authenticator.
3. On future visits, the login page offers **Continuar com Identity Pass**.
4. The server verifies the passkey and signs the user into the same Firebase UID.
5. Users can remove a registered device from Settings. Password and Google login remain available as fallbacks.
