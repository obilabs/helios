# Mail Search

Mail Search finds one message in every mailbox and lets an administrator move
the copies to Trash. It is for spam and phishing that reached several people:
you name the message once, Helios finds every copy, and you remove them in one
step.

## What it does, and what it does not

- **Finds a message you name**, by sender (an address or a whole domain), by
  subject, or by its Message-ID header, optionally within a date range. Helios
  searches every active mailbox; suspended and archived accounts are skipped.
- **Shows headers only:** sender, subject, date and the mailbox each copy is in.
  Message bodies and attachments are never read, shown or stored.
- **Moves copies to Trash, or back.** Gmail keeps a message in Trash for 30 days
  and then removes it. Until then a copy can be moved back with "Move back", and
  the person can also find it in their own Trash.
- **Never deletes permanently.** Permanent delete would need Google's widest mail
  permission, which Helios does not ask for.
- **Only copies a search found can be moved.** Each search is kept as a record,
  and the Trash and Move back buttons act on the copies in that record only.
- **Everything is recorded.** Each search, each move to Trash and each move back
  is written to the audit log (who, when, what was searched, which mailboxes,
  sender, subject and the reason you give) before it happens. If the audit log
  cannot be written, nothing is searched or moved.

## Turning it on

Mail Search is the only Helios feature that reaches people's mail, so its
Google permission is **never granted by default**. The setup screen leaves it
unticked, and Settings > Google Workspace lists it as "optional, not chosen"
rather than as a problem.

1. In Settings > Advanced > Features, switch on **Mail Search** (it is a preview
   feature until it has been tested on more workspaces).
2. In Google Admin, go to Security > Access and data control > API controls >
   Manage domain-wide delegation, edit Helios's client, and add
   `https://www.googleapis.com/auth/gmail.modify` to its scopes. Keep the
   scopes that are already there.
3. Open Mail Search. Google can take a few minutes to apply the change; the page
   says when the permission is still missing.

`gmail.modify` is the narrowest Google permission that can move a message to
Trash. Google does not offer a search-only permission that can also trash.

To turn Mail Search off again, remove that scope from Helios's client in Google.

## Limits

- Helios lists up to 50 copies per mailbox for one search. When a mailbox has
  more, the results say so; narrow the search with dates or the Message-ID.
- A mailbox that cannot be searched (for example a temporary Google error) is
  counted, and the result is marked incomplete. Run the search again before
  relying on it.
- People without Gmail (no licence, or Gmail turned off for them) are skipped.
