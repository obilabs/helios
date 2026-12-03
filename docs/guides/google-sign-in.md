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

In Helios, open **Settings > Security > Sign in with Google**. The card links to the
right pages of the Google Cloud project that holds Helios's service account and
shows the address to register. In short:

1. **Google Auth Platform.** If Google asks you to get started, give the app a name
   and a support address and choose **Internal**, so only people in your
   organisation can use it.
2. **Create an OAuth client** of type **Web application**. Under **Authorised
   redirect URIs** add the address the card shows, for example
   `https://helios.example.com/api/auth/callback/google`.
3. Google then shows the client ID and secret with a **Download JSON** button.
   Download the file.
4. **Upload the file** on the card. Sign in with Google is on at once; the sign-in
   page shows the Google button. Nothing to copy between boxes, and no restart.

Helios stores the secret encrypted and never shows it again. To turn it off, use
**Turn off Sign in with Google** on the card; passwords keep working.

The secret works like a password for this client. If it is ever exposed, create a
new secret in Google, download the file again and upload it.

### Setting it in the server's settings file instead

`GOOGLE_SIGNIN_CLIENT_ID` and `GOOGLE_SIGNIN_CLIENT_SECRET` in `.env` also turn it on
(restart the backend after changing them). A client uploaded in Settings takes
precedence.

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
