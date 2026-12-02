# Sign in with Google

People who have a Google Workspace account can sign in to Helios with it, so they
have one password, Google's 2-step verification, and lose Helios access when their
Google account is suspended. People without a Google account keep a Helios password.

## How it decides who may sign in

- Helios links each person to their Google account by Google's own user id, the id
  it already keeps from the Admin directory. A Google sign-in reaches only that
  person's Helios account.
- Helios never creates an account from a Google sign-in, and never links one by
  matching an email address. A Google account with no link is refused.
- Personal Google accounts (gmail.com) are refused; only Google Workspace accounts
  can sign in.
- Nobody who is deactivated, suspended or deleted in Helios gets a session, whichever
  way they sign in.

## Turning it on

1. In the Google Cloud project that holds Helios's service account, open
   APIs & Services > OAuth consent screen. Choose **Internal** (only people in your
   organisation), give it a name and a support address, and save.
2. Open APIs & Services > Credentials > Create credentials > OAuth client ID.
   Choose **Web application**.
3. Under **Authorised redirect URIs** add the address people use for Helios followed
   by `/api/auth/callback/google`, for example
   `https://helios.example.com/api/auth/callback/google`.
4. Copy the client ID and secret into Helios's `.env`:
   ```
   GOOGLE_SIGNIN_CLIENT_ID=...
   GOOGLE_SIGNIN_CLIENT_SECRET=...
   ```
5. Restart the backend. The sign-in page now shows **Sign in with Google**.

The secret works like a password for this client: keep `.env` private, and create a
new secret in Google (and remove the old one) if it is ever exposed.

## Passwords that Helios sets

- A password an admin types in Add User must be changed at the person's first Helios
  sign-in; Helios refuses everything else until they choose their own. Google is told
  the same, so Gmail asks for a new password too.
- The setup link (Add User with "Send password setup link", or **Send Password Reset
  Link** in the person's panel) lets the person choose their password. For someone
  with a Google account, Helios sets the same password on Google, with no forced
  change, because nobody else has seen it. If Google refuses the password (its own
  rules), nothing changes and the link still works.
- Helios cannot copy a password from Google: Google never reveals one or reports a
  change. A password changed in Google later does not reach Helios. Sign in with
  Google removes the need for a separate Helios password.
