# Upgrading Helios

This page is for anyone running Helios, and for anyone (person or coding agent)
changing it. It says which upgrades are supported, how to do one, and what a
change to Helios must not break.

## Where Helios is today

**Helios has no versioned release yet.** The `edge` image is the tip of `main`.
It is for testing.

- There is **no supported upgrade route between `edge` builds**, and none from
  any pre-1.0 build to v1.0.0. Schema changes before 1.0.0 are our development
  path and are folded into the 1.0.0 baseline.
- **v1.0.0 is a clean install.** If you are trying Helios now, expect to
  reinstall at 1.0.0.

Everything below describes how upgrades work from v1.0.0 onward.

## What a version number promises

| Release | Example | Contains | Schema | Safe for production |
|---------|---------|----------|--------|---------------------|
| Patch | 1.2.**3** | Fixes and dependency security updates | Additive only | Yes. Take these promptly. |
| Minor | 1.**3**.0 | New features | Additive only | Yes |
| Major | **2**.0.0 | May remove or rename things | Flattened baseline plus one upgrade step | Yes, one major at a time |

"Additive" means new tables and new nullable columns. Within a major, nothing is
renamed, dropped or narrowed.

Every release ships only finished features. See [RELEASING.md](RELEASING.md).

## Supported upgrade paths

- **Within a major: any earlier release to any later release.** 1.0.0 straight
  to 1.4.2 is supported. You do not need to stop at each version in between.
- **To the next major: from the last minor of your current major.** Upgrade to
  the latest 1.x first, then to 2.0.0.
- **Skipping a major is not supported.** 1.x to 3.0.0 goes through 2.x. The
  upgrade stops with a message naming the version to install first; it does not
  guess.
- **Downgrading** is supported one release back within a major, because the
  schema only ever gains things. It is not supported across a major. Restore
  your backup instead.

## How to upgrade

Pin the version you run. Do not run production on `edge` or `latest`.

1. **Read the notes** for every version between yours and the target, in
   [Upgrade notes](#upgrade-notes) below.
2. **Back up the database.**
   ```bash
   docker compose exec -T postgres pg_dump -U "${DB_USER:-postgres}" "${DB_NAME:-helios}" > helios-backup-$(date +%F).sql
   ```
   Keep the file somewhere other than the server.
3. **Set the version** in `.env`:
   ```bash
   HELIOS_VERSION=1.4.2
   ```
4. **Pull and restart.**
   ```bash
   docker compose pull
   docker compose up -d
   ```
5. **Check it.** The backend applies any new migrations when it starts. If one
   fails, the backend stops and says which. It does not start half-migrated.
   ```bash
   docker compose logs backend | tail -50
   ```
   Then sign in and open Users and Settings.

   If the browser shows **502 Bad Gateway** for more than a minute after the
   restart, the proxy is still pointing at the old containers. Restart it:
   ```bash
   docker compose restart nginx
   ```
   Installs that use the proxy configuration shipped from this release on
   follow the new containers by themselves, within about half a minute.

If the upgrade fails: set `HELIOS_VERSION` back, `docker compose up -d`, and if
the database was changed by a major upgrade, restore the backup.

## What we test before a release is tagged

The release gate is in [RELEASING.md](RELEASING.md#the-release-gate). In short, a
version is not tagged until the candidate image has shown that:

1. a fresh install and an upgraded install end up with the same schema, and
   existing data survives;
2. an account created on the old version can still sign in after the upgrade,
   and the core flows work on the upgraded database;
3. the calls between Helios and other ObiLabs products still work;
4. the whole test suite passes on the exact commit being tagged.

RELEASING.md says which of these run automatically today and which are still
done by hand.

## Rules for changes to Helios

These apply to every pull request, including ones written by a coding agent.

**Database**

- Helios's schema is `backend/database/init.sql`, applied once after the
  `@obilabs/core` schema. Before 1.0.0 a change is made to that file
  (regenerate it with `scripts/build-init-sql.mjs`; CI checks it is current).
  From 1.0.0 every schema change is a new numbered file in
  `backend/database/migrations/`. Never edit a migration that has merged.
- Helios never changes a table from `@obilabs/core`; it adds its own tables
  and side tables beside them.
- Migrations are additive and safe to run twice (`IF NOT EXISTS`,
  `ADD COLUMN IF NOT EXISTS`). No renames, drops or type narrowing inside a
  major.
- SQL in `backend/src` must match the schema a fresh install produces. CI checks
  this (`backend/database/tests/check-sql-against-schema.mjs`).
- A change that rewrites existing rows says so at the top of the migration, and
  the pull request says how it was tested against rows in the old form.

**Dependencies**

- A dependency major that touches sign-in, sessions, stored data or the
  database driver is a migration. Test it against a database created by the
  previous build, with an existing account, before merging. Passing unit tests
  is not enough: they run against a fresh schema.
- Keep `better-auth` and `@better-auth/passkey` on the same version.
- Record a pin and the reason for it in `CLAUDE.md` under version requirements.
- The Node version is set in five places that must agree: `backend/package.json`
  (`engines`), the four Dockerfiles, and the CI workflows.

**Between products**

- Do not change the shape of a call another ObiLabs product makes to Helios, or
  one Helios makes to it, inside a major. Add a field; do not rename or remove
  one.

**Every user-visible upgrade effect gets a line in the notes below**, in the same
pull request.

## Upgrade notes

Newest first. Before 1.0.0 these are for people testing `edge` builds.

### Unreleased (will be part of 1.0.0)

- **The Google and Microsoft relays read an address in one way, and send what
  they read.** Applies to `/api/v1/google/*` and `/api/v1/microsoft/graph/*`.
  Most ordinary calls from GAM, PSGSuite, scripts and the Developer Console need
  no change.
  - An address needs one plain reading. These answer 400 `refused_shape`: a
    backslash, a dot segment, a doubled slash, an encoded slash or control
    character, an encoded letter in a fixed word, `X-HTTP-Method-Override` and
    similar, and a body that is a list.
  - Google: write the path as Google documents it, letter case included.
    Microsoft: letter case does not matter, and the path is sent as Microsoft
    writes it.
  - A change goes on when its path is on the list in
    `backend/src/middleware/relay-families.ts`; others answer 400
    `refused_shape`. Reads are not limited to the list. Not passed on:
    Google Vault, Cloud Identity and batches, and in Microsoft Graph
    `$batch`, Conditional Access and the rest of `identity`, `identityGovernance`,
    `security`, `education`, and Intune beyond devices, configurations and
    compliance policies. Use the vendor's admin center for those.
  - A role assignment, an app assignment or a permission grant named by its own
    id is read first and held to the rule as its holder's. Remove a group member
    with `DELETE /groups/{id}/members/{member}/$ref`.
  - The rule for whom an administrator may act on (only an owner acts on an
    owner) covers every account a call names, in the path or the body: data
    transfers, licences, group members, roles, devices, Teams members and
    notifications too. It covers reads of backup codes, app passwords,
    connected apps and sign-in methods.
  - A Gmail call for `me`, a Calendar call for `primary` or `users/me`, and a
    Drive call, without `X-Impersonate-User`, act as the account Helios connects
    to Google with. When that account belongs to an owner, only an owner can make
    them. A script of another administrator names the person instead: with
    `X-Impersonate-User`, or in the path for Gmail and Calendar.
  - Microsoft files and sites: a change in a drive, or a copy or move to one
    (`parentReference`), is read as its owner's when it is someone's OneDrive. Use
    `/sites/{id}` rather than `/sites/{host}:/{path}`, and
    `/drives/{id}/items/{id}` rather than a sharing link (`/shares`).
    Use `/users/{id}` for someone's mail, not `/admin/exchange/mailboxes`.
  - An account named by an address, or that Helios has not synced, is read from
    Google or Microsoft before it is changed, and the change is sent to its id
    where the vendor takes one. A synced account named by its id is not read, so
    a script that makes many changes is quicker with ids. The audit entry has
    the address you wrote and, in `sent_path` and `account_ids`, what was sent.
    When that read fails the answer is 502 `lookup_failed`; when the address is
    another account's now than the one Helios has for it, 409 `address_moved`:
    run a directory sync, or use the id. Nothing was changed in either case.
  - One call names at most 200 accounts, Microsoft's own limit for adding Teams
    members. Send a longer list in several calls; more answers 400 `refused_shape`.
  - Google reads of a person's mail, calendar (events, sharing and free/busy
    times) and files follow the same rule: an owner's are for an owner. A file
    read, copied, shared, changed or deleted by its id is its owner's, whoever it
    is shared with. Vault (`v1/matters`) is for an owner. Read as before:
    shared drives and what is in them (for a list, send `corpora=drive` and
    `driveId`), shared calendars, rooms and holidays, and the directory. A calendar
    is named by its address or `primary`.
  - Microsoft reads of a person's mail, calendar, contacts, chats, tasks,
    notebooks and files follow it too. A drive, a OneDrive site, a sharing link,
    a chat or a Planner plan is read first to see whose it is, for a change as
    well; a chat is everybody's who is in it. When Microsoft does not say, and
    where a call covers many people at once (`/chats`, `/chats/getAllMessages`,
    `/communications/onlineMeetings`, `/admin/exchange/mailboxes`, `/copilot`,
    eDiscovery, virtual events, and `POST /search/query` over mail or files), only
    an owner can make it. Profiles, groups, licences and sign-in activity, group
    and Teams content, shared mailboxes and SharePoint sites are read as before.
    So are backup policies and restore points, cross-tenant migration jobs, cloud
    licensing, Copilot settings and usage reports, Teams templates and Planner
    rosters. Backup browse and restore sessions, approvals, message traces and the
    Copilot package catalog are for an owner.
  - Microsoft takes an id in brackets too, after a collection or a type name:
    `/users('{id}')` and `/users/microsoft.graph.user('{id}')` are read as
    `/users/{id}`. Brackets that do not hold one id answer 400 `refused_shape`.
  - `getSchedule`, `getMailTips` and `findMeetingTimes` ask the rule about each
    person they name, by any address the person has in Microsoft 365. A change
    notification (`/subscriptions`) is its resource's: the person's, the drive's
    or the chat's.
  - Devices: a change to a Microsoft Entra, Intune or ChromeOS device is held to
    the rule as its registered or annotated user's, or the most recent one's. So
    are reads of local administrator passwords, BitLocker keys and FileVault keys;
    for a device of nobody, those are for an owner.
  - When Google or Microsoft asks to wait (429) while Helios reads an account, the
    answer is that 429 with its `Retry-After`. The look-ups of one call share
    fifteen seconds and end at the first that fails; after that the answer is 502
    `lookup_failed`.
  - Suspending, archiving or deleting the account Helios connects to Google with,
    or taking its administrator role (`makeAdmin`), answers 409 `protected_admin`;
    the last owner or administrator 409
    `last_owner` or `last_admin`, as on Helios's own screens.
  - A relayed Microsoft read of a few fields (`$select=id`) no longer empties the
    other fields in Helios's copy, and a list beneath a person (messages, groups)
    is no longer kept as people.
  - A query or a body with the character U+0000 answers 400 `refused_shape`.
- **A person's email address changes together with their Google Workspace and
  Microsoft 365 accounts**, in Edit User or with the new
  `PUT /organization/users/{person_id}/email` (`{ email }`). The accounts change
  first, then Helios.
  - For a person with a linked account the first call changes nothing and answers
    409 `account_confirmation_required`, with what happens to each account. Send
    `details.confirm_email_change` back unchanged as `confirm_email_change`. When
    an account or address is different by then, the question is asked again. It needs
    `accounts:write` as well as `people:write`.
  - The reply has each account's outcome. When one account changed and another did
    not, the answer is 502 `partially_applied`; when the first account did not
    change, Helios keeps the old address (409 `vendor_refused`, or 502
    `outcome_unknown` when it did not confirm the change). Send the same address again to
    finish: an account that has it already is left alone. The person's details list
    what is left in `email_change_unfinished` (`source`: `google_workspace`,
    `microsoft_365`, or `helios` for the address they sign in to Helios with), also
    when a sync brought the new address first.
  - Refused, with nothing changed: an address that belongs to anyone else in
    Helios or to another account, alias or group at Google or Microsoft (409
    `email_held`); a domain that is not verified there (409 `domain_not_verified`);
    the Google admin account Helios connects with (409 `protected_admin`); a
    Microsoft account from an on-premises Active Directory, or a guest, when it is
    the person's only account (409 `account_not_changeable`). Next to a Google account
    such a Microsoft account stays as it is, and the reply says so.
  - The address a person signs in to Helios with changes too, when the caller has
    `accounts:write`.
  - `PUT /organization/users/{person_id}` no longer changes `email`: a different
    address is refused (409 `email_changes_separately`). `PUT /me/profile` refuses
    `email` (400 `email_not_editable`).
  - Use this route, not the Google or Microsoft 365 relay, to change a person's
    address: the relays answer 409 `use_person_email` to a call that gives a
    person's account another sign-in or main address, whichever id or address
    names the account. That covers `primaryEmail` and the primary entry of
    `emails` at Google, and `userPrincipalName`, `mail` and `identities` at
    Microsoft, also when an account is restored under a new name, a guest is
    made a member, or a guest is invited again at another address. The account
    is read first: a call that repeats the address it has at Google or Microsoft
    goes on, and so does one for an account that is nobody's in Helios. For the
    account Helios connects to Google with, that takes an owner.
  - For an hour after an account's change is confirmed, a directory sync that still
    lists its old address keeps the new one. A rename back made in the vendor's own
    console within that hour reaches Helios with the first sync after it.
  - A stored first password, or a connected app without a Google account id, goes
    with the person to the new address. One that is not known to be theirs is
    removed, unless someone else has that address now; `removed_entries` in the
    audit result has the counts.
  - Audit actions: `person.email.update.requested` and `person.email.update`.
- **An offboarding asked for by a paired MTP follows the rules of an offboarding
  in Helios.** The shape of requests and replies has not changed.
  - The person, and the person who gets the Drive files, are found by the Google
    account linked to them in Helios. An address that belongs to another account
    at Google is answered with 502 `workspace_error`; run a directory sync.
  - The target rule is asked before anything is changed, as the admin who made
    the pairing. A refusal is 403 with the kind `target_refused`.
  - `delete` with `transfer_drive_to` deletes the account when Google confirms
    the transfer within about 13 seconds. Otherwise the account is suspended,
    and the reply is 502 `drive_transfer_failed` with a `message` that says so.
    MTP shows such a reply as "Offboard returned 502"; the reason is in the
    reply and in the Helios audit log. Follow the transfer in the Developer
    Console (`gw transfer status <id>`); when it is complete, ask for the deletion
    again without `transfer_drive_to`, or delete the person in Helios with "Delete
    in Google".
  - `suspend` and `delete` also suspend the account when Google refused the
    transfer or it failed. The reply is 502 `drive_transfer_failed`, and its
    message says whether the account was suspended. A `transfer_drive_to` that
    names nobody Helios can use still changes nothing.
  - After the transfer, and once more right before a deletion is sent, the
    pairing, the person and the target rule are checked again. If the pairing was
    revoked (403 `revoked`), the person was made active or removed, or may not be
    offboarded any more (403 `target_refused`), the account is not changed.
  - A pairing acts as the admin who made it. When that admin is suspended or
    deleted, the pairing can offboard no one Helios has as a person, and the reply
    says so: make a new pairing.
- **"Delete now" and an MTP `delete` first look at the account's transfers at
  Google**, whoever asked for them. While one is unfinished, or when the list
  cannot be read within five seconds, the account is suspended and not deleted,
  and the reply says why. A transfer that failed does not hold the deletion back.
  - The list needs the optional Google permission "Hand over Drive and Calendar".
    Without it, an offboarding that hands over no files or calendar still deletes
    the account, and its result, log and security event say that transfers started
    outside Helios could not be looked at. For a paired MTP the audit log says so.
    One that was to hand something over suspends the account: grant the permission.
  - Without it, Helios also looks at its own records. When they show that Helios
    started a transfer from the account and not that it completed or failed, the
    account is suspended and not deleted, and the reply names the transfer. The
    same goes for records that cannot be read. Grant the permission, or use
    "Delete in Google" on the person.
  - Every transfer Helios asks for is now in the audit log before Google is asked
    (`data_transfer.create.requested`, or the relay's row), with its number once
    Google gives it. One started through the relay before this version has no
    number on record, so it counts as unfinished.
- **Restoring a person restores their Microsoft 365 account too, and says how it
  went at each provider.**
  - Microsoft keeps a deleted account for 30 days. Helios restores it with the new
    optional application permission `User.DeleteRestore.All`: add it to the app
    registration and grant admin consent. Without it the rest is restored, and the
    result says what is missing. Testing the connection lists it under
    `details.missing_permissions`.
  - When Google no longer has the account (after 20 days), a restore changes
    nothing until you choose. The reply is 409 `new_google_account_needed`; send
    `if_google_gone` with `new_account` (Helios makes a new account from its
    snapshot) or `without` (the person has no Google account). A new account is
    not a restore: the mail, files and calendar of the old one do not come back.
    The question, the result and the audit log say so. A script that relied on the
    account being made without asking has to send `new_account`.
  - When another Google account has the person's address, it is not linked
    without asking either: 409 `google_address_taken` names it, and
    `if_google_gone` takes `link_existing` (link that account) or `without`. When
    it is linked to another person in Helios, `google_account_linked_elsewhere`
    offers `without` alone. The choices are in `details.choices`. Restored without
    it, the next sync links that account while both have the same address.
  - When someone else in Helios has the person's address now, the reply is 409
    `address_in_use` before anything is made or changed.
  - After Microsoft's 30 days the account is gone. Helios keeps no copy of it,
    says so and unlinks it. `helios m365 users create` in the Developer Console
    makes a new one.
  - A restore waits 30 seconds at most for Microsoft. Whatever Microsoft answers,
    Helios looks at the account before it says how it stands; what it could not
    see is "not confirmed" and can be tried again.
  - The restore notices on `GET /organization/users/{id}/details` have `provider`
    and `outcome` (`restored`, `new_account`, `linked_existing`, `not_deleted`,
    `not_possible`, `failed`). An account that was suspended before it was deleted comes back
    suspended, and its notice says so. New codes: `google_restored`,
    `google_account_gone`, `microsoft_restored`, `microsoft_not_deleted`.
  - A Microsoft 365 account that was not restored can be restored later, from the
    Connections tab of the person or with the same restore call. `details` has
    `microsoft_365_restorable`; it is false when the person has another Microsoft
    365 account.
- **Suspending or deleting someone whose Microsoft 365 account Helios has as
  deleted looks at Microsoft first.** An account that is there after all is linked
  again and suspended or deleted. When Microsoft does not answer, or is not
  connected, the reply says so and the step is not done.
- **A deletion that was done already, or whose answer was lost, is looked at
  again.** "Delete now" for an account Microsoft 365 has already deleted counts as
  done, and the reply and the log say when it was deleted. When Google or Microsoft
  does not answer a deletion, Helios asks for the account again; when that is not
  answered either, the reply says that the deletion is not confirmed.
- **Making someone active says what it stopped, and what each provider did.**
  - Making someone active cancels an offboarding that is under way or waits for its
    next try, whatever the providers answer. `PATCH /organization/users/{id}/status`
    has `cancelled_offboardings`, the ids of the offboardings it cancelled. The
    Users page and the person's panel say so too, and restoring a person adds the
    notice `offboarding_cancelled`.
    `offboarding_cancelled` in the reply is true when it stopped any, also one
    that was asked for at once and has no scheduled action.
  - A deletion that was already sent to Google or Microsoft cannot be stopped.
    The offboarding is then not said to be cancelled: the reply has
    `offboarding_deletion_sent`, a restore or an edit of the person leaves a notice
    of that name, and the screens say it. What the offboarding had not begun, such
    as the deletion at the other provider, is not done.
  - When one provider makes the account active and the other refuses, the reply is
    still 502. Its message says which one did it, and that account's state is
    recorded.
  - An offboarding planned for a later time that has not begun stays. The reply
    (`planned_offboardings`, each with `id` and `scheduled_for`) and the screens
    say so with its date. If the person is to stay, cancel it under Scheduled
    Actions.
  - Restoring a deleted person cancels an offboarding that has begun once the
    restore is done, and leaves a planned one. The person's details carry the
    notice `offboarding_planned`, and the screens show it: its date, and that it is
    cancelled under Scheduled Actions.
  - Activating or suspending several people on the Users page lists who was not
    changed, and why.
- **"Delete now" for someone with only a Microsoft 365 account deletes the
  person in Helios too**, once Microsoft has deleted the account. Someone whose
  Google link is marked deleted, or is not an account id, is looked up at Google
  first, by that id and by their address, and is kept while Google has an account
  for them or does not answer. The reply names the account.
- **A template that something still needs is not deleted.** `DELETE` on an
  onboarding or offboarding template answers 409 `template_in_use`, and
  `details.waiting` lists the scheduled offboardings and the undecided requests
  that need it. A scheduled offboarding whose template no longer exists fails at
  once with that reason.
- **A scheduled action that was in progress when Helios stopped is taken up
  again**, about ten minutes later. An offboarding goes on with the steps it had
  not done, as its next try. Any other action, an offboarding without tries
  left, and one that nobody wrote to for more than seven days, is marked failed
  with the reason. An offboarding in progress can also be cancelled under Scheduled
  Actions (`DELETE /lifecycle/scheduled-actions/{id}`); it stops before its next
  suspension or deletion. Once a deletion was sent it cannot be cancelled (400
  `invalid_state`).
  - This includes offboardings left in progress before this update: one of the
    last seven days goes on after the first start, and deletes the account when
    that was asked for. Before you update, look under Scheduled Actions for one
    in progress. If that person is to stay, end it in the database first:
    `UPDATE scheduled_user_actions SET status = 'cancelled' WHERE id = '<id>';`
- **Mail delegates: smaller changes.**
  - A delegate whose Google Workspace account is suspended is not added by
    Helios; restore the account first. `POST /organization/delegations` and a
    block answer 409 `delegate_suspended`. The mail settings of a person, an
    offboarding and a migration do the rest and name the delegate, with the
    reason, among what was not done. A call to Gmail through the Developer
    Console or the API proxy goes to Google as it is.
  - `GET /organization/users/validate-delegate` and its assistant tool are
    removed. `POST /organization/delegations` makes the check when it adds one.
  - `GET /organization/delegations` answers much sooner in a large organization.
    A mailbox Google does not answer for within 10 seconds is listed in `errors`
    as not checked. The page counts only the mailboxes that were checked, and
    says that a delegate was added or removed also when the list could not be
    read.
  - A migration that makes a mailbox for several people gives each access at
    their linked account's address, and its results say who was not given access
    and why.
- **Assistant (MCP) tools take only text or a number as an id**, and refuse an
  input named `__proto__`.
- **An offboarding with "delete now" deletes the account only when everything it
  was asked to keep is confirmed**, at Google and at Microsoft 365.
  - The steps that keep something: the Drive transfer (or a stored setting to
    archive the files or keep them for a number of days), the calendar transfer,
    archiving the mailbox, the group on a released address, and a Vault hold.
    One that failed, was skipped, left something undone or is not confirmed (a
    transfer Google has not reported as finished, for example) leaves the account
    in place.
  - A transfer is finished when Google says so of the transfer as a whole and of
    each application in it (Drive, Calendar). An answer that does not list the
    applications does not confirm it.
  - Helios waits up to 120 seconds for a transfer
    (`HELIOS_TRANSFER_POLL_WINDOW_MS`, in milliseconds). A large Drive takes
    longer, so a transfer together with "delete now" often ends with the person
    suspended and the offboarding failed. Helios does not look at the transfer
    again: follow it in the Developer Console (`gw transfer status <id>`), then
    delete the person with "Delete in Google".
  - The account is then suspended, whatever `account_action` says.
    `delete_account` and `m365_offboard` are failed steps, and the reply, the log
    and the scheduled action name the step that held them back, and how to
    delete the account once it is safe.
  - The licences stay with an account that is held back, whatever
    `license_action` says.
  - Someone with only a Microsoft 365 account has no Google files to transfer, so
    an offboarding that asks for a transfer does not delete their account. The
    same goes for a released address with a group on it.
  - With nothing asked to be kept, "delete now" looks at the account's transfers
    first (see above) and then deletes. Deleting a person outside an offboarding has
    not changed.
- **`preserve_with_vault` and "delete now" cannot be combined** (400
  `invalid_request`). Google does not delete an account that is on hold, and a
  hold keeps nothing of a deleted account. Hold and suspend, or transfer and
  delete. A stored action that has both can be read, corrected and run; the run
  places the hold and does not delete.
- **A scheduled offboarding that is tried again does not repeat what is done.**
  Steps an earlier try did are skipped, and the log says so. Everything is done
  again when the settings changed in between, and everything on an account when
  the person was linked to another one at that provider.
- **A scheduled offboarding stops when the person is back.** The action is
  cancelled with the reason, and its log has a `stop_offboarding` row.
  - Made active or restored in Helios, also by a scheduled action: an offboarding
    that is under way or waits for its next try is cancelled. One planned for a
    later time stays, and runs on its day unless you cancel it.
  - Removed from Helios with `google_action` `keep` (or with no Google account
    linked): every offboarding still to be done is cancelled, a planned one too.
  - A run also checks this itself, before its first step, after it waited for a
    transfer, and before it suspends or deletes; for a deletion at Google once more
    after the account was read for the last time. It then also asks whether the
    person may still be offboarded by whoever asked for it, and whether they are
    still linked to the same accounts. If not, it stops with the reason, is marked
    failed and is not tried again. The same goes when it finds the person active
    again after it had suspended them, in Helios or in Google as of the last sync.
- **`config` and `config_overrides` cannot be sent together** to
  `POST /lifecycle/offboard` (400 `invalid_request`). `config_overrides` goes
  with `template_id`.
- **The new owner of the Drive files is found by their linked account.** Someone
  Helios has no linked account for is looked up by address, as before. If Google
  answers with another account than the linked one, no transfer is asked for.
- **The log of an offboarding:** `preserve_vault` comes before `suspend_account`
  and `m365_offboard`. Every row of a scheduled run has `settings` (a short text
  that stands for the settings of that try), `google_account_id` and
  `microsoft_account_id` in its `details`, and its try in `retry_attempt`. The
  `suspend_account` and `add_to_offboarded_group` rows have the `snapshot_id` of
  the snapshot the run took.
- **Restoring someone whose Google account is gone for good uses the snapshot
  from before they were offboarded**, so they get back the groups, licences and
  org unit they had then. If they came back in between and were offboarded
  again, it is the snapshot from before the second offboarding. The address is
  the last one the account had.
- **Email settings, mail delegations and signatures act on the person's linked
  Google Workspace account.** Helios reads the account's primary address from
  Google in the same request. People who are not linked need a directory sync or
  a link from their Connections tab first.
  - `GET` and `POST /organization/users/{id}/email-settings`: 409 `not_linked`
    when the person has no linked account, 502 when Google does not answer for it
    or no longer has it. An account that also belongs to someone you may not
    change is refused (403), for reading too.
  - The mail settings of the admin account Helios connects with can be read, not
    changed (409 `protected_admin`). Change them in Gmail.
  - A delegate is someone in Helios with a linked account, and is added by the
    primary address of that account; an owner may be one. Otherwise adding is
    refused: 409 `delegate_not_linked`, 404 when Google has no such account, or
    409 `account_mismatch` when the address is another account's at Google than
    the one the person is linked to. This goes for `POST /organization/delegations`,
    `add_delegates`, `delegate_to` of the block and the delegate of an offboarding.
    A block with such a delegate changes nothing. Removing a delegate is as before.
  - `POST` and `DELETE /organization/delegations` answer with the primary address
    of the mailbox and, when adding, of the delegate. A mailbox that belongs to
    nobody in Helios is still accepted when Google has an account with that address.
  - `GET /organization/delegations` lists mailboxes by their primary address.
    `mailboxes_checked` counts the ones that were read; the others are in `errors`,
    with the reason, and the Email Delegations page shows them. The mailboxes of
    people you may not change are among those.
  - A signature is not deployed for a person with no linked account; the
    signature status says so.
- **The API reference and the assistant tools are complete in the
  published image.** `/api/v1/docs` and `/api/v1/openapi.json` showed no
  endpoints there, and `GET /api/v1/mcp/tools` listed no tools. Who may use them
  has not changed.
- **Most assistant (MCP) tools have a new name, and no two share one.** Several
  tools had the same name before, and only the first of them could be called.
  A name now says what the tool does and to what, for example
  `helios_list_microsoft_groups`, `helios_delete_signature_template` and
  `helios_delete_bulk_template`. 37 of the 250 old names are still in use. Five
  of those now read something else: `helios_list_groups`, `helios_get_group`,
  `helios_list_licenses` and `helios_get_license` read Helios's own list, not
  Microsoft 365's, and `helios_list_cost_centers` the cost centres, not the data
  quality report. Read the list again (`GET /api/v1/mcp/tools`), and change any
  saved prompt or script that names a tool. A tool also refuses a call without
  an input it needs, and one whose id is the address of something else.
- **A linked Google Workspace or Microsoft 365 account is looked up before it
  is saved.** Run a directory sync after the upgrade: Helios then also knows
  each account by its aliases and proxy addresses.
  - `google_workspace_id` and `microsoft_365_id` on `POST` and
    `PUT /organization/users` take the platform's own id (a number at Google, an
    object id at Microsoft); anything else is 400. Helios asks the platform for
    that account: 404 `account_not_found` when it has none, 409
    `not_configured` when it is not connected, 502 when it does not answer.
    Nothing is saved then.
  - An account that belongs to, or has an address of, someone you may not change
    is refused (403), as is your own for someone else. So is the admin account
    Helios connects to Google with (409 `protected_admin`).
  - When the account's address is not the person's, or it also has an address of
    another person in Helios, the reply is 409 `account_confirmation_required`
    and names the account. Send the request again with that address in
    `confirm_google_workspace_email` or `confirm_microsoft_365_email`.
  - An account that is suspended at the platform is confirmed the same way
    (`account_suspended` in `details`), and suspends the person in Helios too, when
    creating them as well. The only active owner stays active, and a suspended
    Microsoft 365 account changes nothing for someone who has a Google account.
    A person who was suspended with their former account stays suspended when the
    link is corrected to an active one: `notices` in
    `GET /organization/users/{id}/details` says so (`still_suspended`). Activate
    them if they should have access.
  - The same request corrects a link: it replaces the account a person has, and
    moves an account from someone else, a deleted person included. The same rules
    apply to that person and to everyone the replaced account names. It is always
    409 `account_confirmation_required` first, with the account that is let go
    (`replaces`) and the people it is taken from (`taken_from`). Send those back
    as well: `confirm_link_changes`, as it is in the reply's `details`. The audit
    log has the old and the new id (`person.linked_account.update`). When a link
    changed in the meantime the reply is 409 (`account_linked_elsewhere` or
    `already_linked`) and nothing is saved.
  - `null`, or the id the person already has, changes nothing and asks nothing. A
    link cannot be cleared.
  - Both fields need `admin:full`, also when creating a person (`null` does not).
    One request cannot both give an id and ask for a new account there.
  - Administrators can link an account, or a different one, from a person's
    Connections tab.
- **These act on the linked account by its id**: block, status, delete, restore,
  data transfer, Google licences and group members. Where Google takes only an
  address, Helios reads the account's primary address first.
  - When what Helios has on record is not an account id, no change is sent to
    Google or Microsoft: a suspend, restore or bulk row fails and says so, and a
    delete is 409 `not_linked` unless `google_action` is `keep`. The same goes for
    keeping Helios's value of a field that differs (409), and for a password
    chosen from a setup link (409 `not_linked`; the link still works afterwards).
    Link the right account from the person's Connections tab.
  - `POST /organization/users/{id}/block` refuses the admin account Helios
    connects with (409 `protected_admin`) and changes nothing. When Google does
    not answer for the account, the person is blocked in Helios and the Google
    steps are listed as failed.
  - `to_person_id` of `POST /organization/users/{id}/transfer`, and
    `data_transfer.transfer_to` of the block, name another person in the
    organization, with a linked Google account; an outside address is 404. A
    transfer from a person with no linked Google account is 400. The
    new manager in `reassign-reports`, and in `reassign_reports` when suspending
    or deleting, is a person in the organization. Either may be an owner.
  - Each report that moves is someone you may change, in `reassign_reports` too:
    otherwise the reply is 403, names the report, and nothing changes. An owner
    has to move a report who is an owner.
  - `POST /google-workspace/users` checks `person_id` before Google makes the
    account: 404 when there is no such person, 409 `already_linked` when they
    have an account.
- **A directory sync leaves an account alone when its addresses belong to two
  people, or when it had been deleted and its person has another one by now.** The
  reply of `POST /google-workspace/sync-now` lists such accounts in `not_linked`,
  and Settings shows them after "Sync Now". A scheduled sync and the Microsoft 365
  sync write them to the server log only. Link each one from the person's
  Connections tab.
- **A request that cannot be read or carried out says why in the usual error
  shape.**
  - A name in an address is read once. Encode it once
    (`person%40example.com`); a value encoded twice names nobody and answers
    404. A malformed value answers 400 or 404.
  - The paths under `/organization/users/{person_id}`, and
    `/organization/admins/promote` and `/demote`, take the person's Helios id.
    An address or another id answers 400 (`invalid_id`), not 500.
  - The sign-in paths (`/api/auth/*` and `/api/v1/auth/*`) answer 400
    (`invalid_request`) to a method, `Host` or `X-Forwarded-Proto` header they
    cannot read.
- **Offboarding settings that are not carried out can no longer be turned on**,
  and a run that has one says it was not done. They are: archiving or timed
  deletion of Drive files, archiving the mailbox, stopping forwarding after a
  number of days, an offboarding signature, removal from Shared Drives, revoking
  app passwords, wiping mobile devices, suspending on the last day, deleting the
  account after a number of days, and notification email.
  - A template that has one still opens and saves, and the setting can be
    cleared. A run records the step as skipped with the reason, and `errors` in
    the reply has the reason; the other steps run as before. Turning one on
    through the API is refused with 400 `setting_not_available`, in a template,
    a run or a scheduled action.
  - **Check your templates**: "Suspend on last day" was the default for a
    template made through the API, and the account is not suspended by it. Choose
    "Suspend immediately" and schedule the offboarding for the last day.
  - A template made through the API without these fields starts with all of them
    off, and with `account_action` `suspend_immediately`.
  - `delete_account` with `delete_immediately` is carried out.
  - "To a specific person" with nobody chosen, for Drive files or mail, stops the
    run before its first step. Meetings are transferred only to the person who
    gets the Drive files; with another choice they stay in the account and the
    result says so.
  - A setting with a value Helios does not know is refused with 400, and a stored
    one stops the run before its first step.
  - `config` in `POST /api/v1/lifecycle/offboard` takes
    `email_auto_reply_enabled`, `email_delegate_enabled`,
    `calendar_transfer_to_manager` and the `email_release_*` settings, as a
    template does. With `email_delegate_enabled` on, a password reset no longer
    asks for a new password at the next sign-in, as in a template.
  - In the developer console, `gw offboard` with both `--forward` and
    `--vacation` now sets both. Before, the auto-reply was left out.
  - The template editor says that Timeline Actions are not done by an
    offboarding you start or schedule. That has not changed.
- **An offboarding step that was only partly done is reported as failed**: an app
  whose access could not be revoked, a calendar event that could not be
  cancelled or declined, or was not reached in time, or a snapshot without the
  group memberships or the licence list. The run then answers 207. An install
  that did not give Helios the optional Licences permission in Google is not
  failed for it: the snapshot is done, and the log and `errors` say that
  licences were not recorded.
- A scheduled offboarding is not tried again when the only trouble is a step
  that was partly done (see above), when only the linked account is missing at
  Google, or when the offboarding policy cannot be used. It is marked failed,
  with what is left to do. When another step failed outright it is tried again,
  as before.
- An assistant (MCP) tool that only reads, or that takes no body, refuses an
  argument it does not have and names the ones it takes.
- **An identifier that names more than one person is checked against each of
  them.** An address can be one person's in Helios and also an alias, sign-in
  name or proxy address of someone else's Google Workspace or Microsoft 365
  account. An action that names a person by such an address, the Google and
  Microsoft proxies included, now needs the right to act on everyone it names;
  otherwise it is refused with 403 (`owner_only`, `admin_only` or
  `target_refused`), or with 409 when it would take the last owner's or last
  administrator's access away. The message says when the refusal is about
  someone else who has the address, without saying who. Name the person by
  their id to act on that person alone. A deleted person still counts as named
  by their address, so an address that was used again names both. An id is read
  the same in capitals, in braces or without hyphens.
- **Fewer `/api/v1/bulk/sync` routes; use the bulk operations routes.**
  `POST /bulk/sync/suspend`, `/bulk/sync/move-ou` and `/bulk/sync/group-members`
  and `GET /bulk/sync/estimate` are removed, and the assistant (MCP) tools made
  from them with them. No screen used them. Send the same changes to
  `POST /bulk/execute`: `user_suspend`; `user_update` with
  `organizational_unit`; `group_membership_add` or `group_membership_remove`.
  `GET /bulk/status/{id}` says what became of each row, and
  `POST /bulk/preview` gives an estimate.
  - `POST /bulk/sync/users` stays, and works one row at a time: a row that is
    refused, or that Google does not accept, changes nothing. It answers
    `total_items`, `success_count`, `failure_count` and `results`, one entry for
    each row with `email`, `success` and either `person_id` and
    `google_workspace` (`updated`, `not linked` or `not sent`) or `error`; it no
    longer answers `local_results`, `google_workspace_results` or
    `estimated_time`. Google is changed only for a person with a linked account.
    A `google_workspace_id` that is not that account, or a `manager_email` with
    no account to set it on, fails the row. `sync_to_google_workspace: false`
    changes Helios only. It takes at most 100 rows (400 above that; use
    `POST /bulk/execute`), and each row has an audit entry
    (`bulk_operation.user_update`), as a queued row has.
  - A row's `error`, here and in `GET /bulk/status/{id}`, no longer repeats
    Google's or the database's own words: they are in the server log. When
    Google took a change that Helios could not save, the row says so.
- **The AI model server's address is checked when Helios connects.** Addresses
  on this machine and on your own network keep working, over http and https.
  - The name in the address is looked up when the settings are saved and again
    at every call, and Helios connects to the address it checked. Link-local
    addresses and the addresses a hosting platform keeps for its own metadata
    service are refused in every form, also when a name resolves to one. The
    message says what to enter instead. This applies to an address saved
    earlier too. The ports the Fetch standard blocks (mail and the like) are
    refused when saving as well.
  - Redirects are not followed. If your model server answers with one, enter
    the address it points to (often the `https://` one).
  - Calls to the model server do not go through an outbound proxy: Helios has
    to reach the server directly.
  - Answers must not be compressed. Helios asks for plain text, and says so when
    the model server or a proxy in front of it compresses anyway.
  - An answer larger than 32 MB is not read to the end; the call fails and says so.
  - When the model server answers 429, the chat answers 429 `rate_limited`.
  - `GET /ai/models?endpoint=` needs `admin:full`, as the connection test does.
    Without `endpoint` it still needs `settings:read` and asks the saved server.
  - `POST /ai/test-tools` answers `supports_tools`, `test_result` and `details`;
    `raw_response` is gone. The connection test, the tool test and the usage log
    say what an error from the model server means and no longer repeat its text.
  - A refused address is still 400 `validation_failed`; `message` now holds the
    reason, and saving names the field `primary_endpoint_url` or
    `fallback_endpoint_url` (it was `endpoint_url`).
- **`password_setup_method` is `admin_set` or `email_link`.** Creating a person
  with any other value is 400. Left out, it is `admin_set`, as before.
- **An offboarding acts on the person's linked account.** Every Google
  Workspace and Microsoft 365 step uses the account that is linked to the
  person in Helios, found by its unique id. Where Google takes only an address
  (mail, calendar, Vault, adding a group member), the run uses the primary
  address Google gives for that account at that moment.
  - With no linked account, nothing is done at that provider. Each step the
    settings ask for is recorded as skipped with the reason in the log, and
    `errors` in the reply names those steps. The run is then not a success: it
    answers 207 with `succeeded: false`, and a scheduled one ends as failed and
    is not repeated. The person's Helios account is still suspended, as its own
    step, `suspend_helios_account`. If someone has an account that is not linked
    yet, run a sync first.
  - Deleting at once deletes the person in Helios together with their Google
    Workspace account, or with their Microsoft 365 account when that is the only
    one. When neither was deleted, the person is kept in Helios and the reply
    says so (`delete_helios_account`).
  - A linked Microsoft 365 account while Helios has no working Microsoft 365
    connection is recorded as skipped with the reason, and is not a success
    either.
  - If the linked account no longer exists at Google, the step
    `resolve_account` fails and the Google steps are skipped with the reason. If
    it no longer exists at Microsoft, `m365_offboard` fails with the reason. The
    other provider's steps still run.
  - If Google does not answer when the run starts, the run stops before its
    first step and can be tried again.
  - The Google admin Helios connects with is recognised by its account id, for
    suspending, deleting and offboarding. If Google cannot confirm which account
    is meant, the action is refused.
  - `POST /api/v1/lifecycle/offboard` with `config` runs at once: with
    `scheduled_for` as well it answers 400 and stores nothing. Schedule with
    `person_id` and `template_id`.
  - `platform_hint` in a run's settings (`platformHint` in earlier builds) is
    gone: which provider's steps run follows from the linked accounts. Sent in a
    request or stored with a scheduled action, it has no effect.
  - A scheduled action checks, when it runs, that the person who scheduled it
    still holds the permission for it. If not, it fails once with the reason,
    does nothing and is not tried again.
- **The organization routes and the setup link use snake_case field names**:
  first-run setup, sync settings, people, licences, mail and delegation.
  Permissions do not change. A request that still uses an old name is refused
  with 400 and the new name in the message. Paths are under
  `/api/v1/organization`.
  - `POST /setup` takes `setup_token` (or the header, as before),
    `organization_name`, `organization_domain`, `admin_email`,
    `admin_password`, `admin_first_name` and `admin_last_name`, and answers
    `signed_in`. `GET /setup/status` answers `is_setup_complete`,
    `has_organization` and `has_admin`.
  - `GET /users` and `/users/details` take `include_deleted`.
    `/users/stats` answers `by_role` and `by_employee_type`.
  - Creating and changing a person: `first_name`, `last_name`,
    `organizational_unit`, `employee_id`, `start_date`, `end_date`,
    `work_phone_extension`, `preferred_language`, `google_workspace_id`,
    `microsoft_365_id`, `github_username`, `slack_user_id`,
    `jumpcloud_user_id` and `associate_id`; creating also
    takes `alternate_email`, `password_setup_method`, `expiry_hours`,
    `create_in_google`, `create_in_microsoft`, `change_password_at_next_login`,
    `license_id` and `secondary_emails`; changing also takes `is_active` and
    `account_purpose`.
  - Deleting a person and `PATCH /users/{person_id}/status`: `google_action`
    and `reassign_reports`, which holds `target_manager_id` or `assignments` of
    `report_id` and `new_manager_id`; `/users/{person_id}/reassign-reports`
    takes the same and answers `total_reports` and `reassigned_count`. The
    status reply has `person_id` and `is_active`. A restore answers
    `snapshot_id`, `taken_at` and `google_workspace_id` when the Google account
    was made again, and a refusal has `days_since_deleted` and `past_window`.
  - `/users/{person_id}/block` takes `delegate_to`, `email_forwarding` (with
    `forward_to` and `auto_reply`) and `data_transfer` (with `transfer_to`).
    Its reply, and the step names in `failed_steps`, are snake_case too.
  - `/users/{person_id}/transfer` takes `to_person_id` (it was `toUserId`) and
    answers `transfer_id`, `source_email` and `target_email`.
  - `/users/{person_id}/email-settings` takes `add_delegates`,
    `remove_delegates`, `forward_to`, `restrict_to_contacts` and
    `restrict_to_domain`; it answers `person_id`, `delegate_count`,
    `max_delegates`, `email_address` and `verification_status`. `/delegations`
    takes `delegate_email` and answers `mailboxes_checked`.
  - `/users/{person_id}/google-license` takes `sku_id` and `product_id` and
    answers them with `sku_name`. `/users/{person_id}/reset-password` answers
    `email_state`. The activity and group lists of a person are snake_case.
  - `/sync-status` answers `last_sync`, `platform_account_count` (it was
    `userCount`), `server_time` and, under `schedule`, `interval_seconds`,
    `auto_sync_enabled` and `next_sync_at`.
  - `/sync-settings` takes and answers `interval_seconds`,
    `auto_sync_enabled`, `deletion_default` and `field_ownership`, whose fields
    are now `job_title`, `mobile_phone` and `work_phone` beside `department`,
    `manager` and `location`. <!-- vocabulary-allow: the ownership field's own name -->
    `/field-drift` answers `person_id`, `first_name`,
    `last_name`, `helios_value`, `platform_value`, `detected_at` and
    `last_seen_at`.
  - `/auth/verify-setup-token` answers `first_name` and `last_name`;
    `/auth/setup-password` answers `google_password_set`. The sign-in library's
    own routes (`/api/auth/*`) do not change.
  - `GET /stats` (and
    `/api/v1/google-workspace/organization-stats/{organization_id}`) answers the
    names of `GET /api/v1/dashboard/stats`: `person_count` (it was
    `totalUsers`), `suspended_count` (`suspendedUsers`, and `disabledUsers` for
    Microsoft 365), `admin_count` (`adminUsers`), `last_synced_at` (`lastSync`)
    and, under `helios`, `active_count` (`activeUsers`).
  - **Save the sync settings again after upgrading** (Settings > Advanced), if
    they were ever saved. They are stored under the new names, and a stored set
    that does not hold exactly the known settings is not used. Until it is
    saved again:
    - nothing syncs. A manual sync (`/api/v1/google-workspace/sync-now`,
      `/api/v1/modules/google-workspace/sync`, `/api/v1/microsoft/sync`)
      answers 409 `sync_settings_need_saving`, and connecting or enabling
      Google Workspace answers `sync_triggered: false`;
    - deleting a person keeps their Google account, unless the request names a
      `google_action`;
    - `/sync-settings`, and `schedule` in `/sync-status`, answer
      `needs_saving: true` with every setting null (it is `false` otherwise);
    - `PUT /sync-settings` takes only a complete set, with an owner for each of
      the six fields. A partial one is refused with 400 and what is missing.

    The Advanced page says so and asks for each setting; the log names what
    could not be read. An organization that never saved these settings keeps
    the defaults.
  - Field differences recorded under an old field name are closed by the next
    Google sync.
  - A snapshot of a Google account taken by an earlier build has its licences
    under the old names. Restoring a person from it makes the account and its
    group memberships again, but not the licence, and the restore notice says
    so. Assign the licence by hand.
  - The CSV file of Add User has the columns of the bulk upload: `email`,
    `first_name`, `last_name`, `role`, `department` and `job_title_name`. A
    file with an old column name is refused with the new name.
  - The assistant (MCP) tools made from these routes take the same new argument
    names, also for what was in the path (`person_id`).
- **An offboarding names one person.** `POST /api/v1/lifecycle/offboard` reads
  `person_id`, and `person_id`, `person_email` and `email` inside `config` and
  `config_overrides`: all that are sent must be the same person, or the answer
  is 400 `target_mismatch`. The same goes for `PUT
  /api/v1/lifecycle/scheduled-actions/{id}`. Changing or approving a scheduled
  action now needs the right to act on its person, as scheduling it does. A
  scheduled offboarding is checked again when it runs; one whose stored
  settings name someone else fails with the reason, does nothing and is not
  tried again. Forwarding, delegate, manager and transfer fields are not
  affected.
- **Google Workspace, Microsoft 365, the modules and the licences use snake_case
  field names.** Permissions do not change, and neither does what Helios sends
  to Google or Microsoft. A request that still uses an old name is refused with
  400 and the new name in the message. Paths are under `/api/v1`.
  - **After updating, run a Microsoft 365 sync.** Helios keeps the licences of
    each Microsoft account under new names. Until the first sync,
    `GET /microsoft/users/{id}/licenses` answers 409 `sync_required` for an
    account that has licences, and a licence shows no service plans.
  - **A saved migration plan must be saved again.** The Migration page and
    `GET /microsoft/migration/plan` then show a new plan made from the accounts,
    with `saved_plan_outdated: true`, and the page says so. The import CSV, the
    scope CSV and provisioning answer 409 `outdated_plan` until a plan is saved
    ("Save this plan" on the page). Choices made in the old plan are not carried
    over: anyone left out, or sent to another destination, is back at the
    default. The page cannot change a destination; until it can, make those
    choices with `PUT /microsoft/migration/plan` (a target without
    `target_google_email` is left out) instead of saving the default.
  - What Helios keeps with a Google group (`metadata`) gets the new names at the
    next group sync. The settings kept for the Google Workspace module get them
    when it is set up, enabled or configured again; the connection itself keeps
    working. Until then `config` in `GET /modules` and `/modules/{id}` holds
    only `domain` and the counts of the last sync. `config` now answers only
    the settings Helios knows.
  - `/google-workspace` requests: `organization_id` (also in the paths),
    `organization_name`, `admin_email`, `service_account`, `clear_credentials`,
    `first_name`, `last_name`, `org_unit_path`, `building_id` and
    `resource_type`. `POST /google-workspace/users` takes `person_id` (it was
    `heliosUserId`).
  - `/google-workspace/module-status/{organization_id}` answers `is_enabled`,
    `is_configured`, `has_credentials`, `platform_account_count` (it was
    `userCount`), `last_sync`, `sync_status` and, in `configuration`,
    `admin_email`, `project_id` and `client_email`. An organizational unit also
    has `platform_account_count`: it counts Google accounts, not people.
  - Groups have `member_count` and `is_admin_created`; units have `parent_path`
    and `block_inheritance`; buildings and calendar resources have
    `building_id`, `building_name`, `floor_names`, `resource_name`,
    `resource_email`, `resource_type` and the others. Their fields are now a
    list written by Helios, no longer Google's own record,
    and the `features` of a room are a list of names.
  - `/google-workspace/permissions` answers `without_it`, `opt_in`,
    `checked_at`, `apis_off`, `project_id` and `enable_apis_link`. The other
    replies follow (`sync_triggered`, `delegation_info`, `google_workspace_id`,
    `helios_group_id`, `cleared_credentials`).
  - `/microsoft/connect` and `/microsoft/test`: `client_id` and `client_secret`.
    `/microsoft/status` answers `is_configured`, `is_active`, `sync_status`,
    `last_sync_at` and `sync_error`.
  - `/microsoft/groups`: `display_name`, `mail_nickname`, `security_enabled`,
    `mail_enabled`, `group_types` and `is_assignable_to_role`. Creating one
    answers the group in the same names. Members take `microsoft_account_id`
    (it was `userId`).
  - `/microsoft/users/{id}/licenses`: `sku_ids`, and `sku_id` in the path. A
    licence of an account has `sku_id` and `disabled_plans`.
  - `/microsoft/users/{id}`, `/microsoft/groups/{id}` and
    `/organization/licenses/{id}` no longer answer `raw_data`, Microsoft's own
    record. A user has `is_guest_account`, `creation_type` and
    `external_user_state` instead; a licence has `applies_to`,
    `capability_status`, `seats_suspended` and `seats_in_warning`.
  - `/microsoft/migration`: a plan has `organization_id`, `generated_at` and
    `targets`, each with `source_microsoft_365_id`, `source_upn`,
    `source_email`, `source_name`, `target_google_email`, `target_exists`,
    `destination_type` and `source_mailbox_purpose`. The check answers
    `missing_destination` and `ready_count`; a dry run answers `would_create`;
    the status takes `max_pages` and answers `by_user`, `by_name`,
    `window_start`, `window_end` and `pages_fetched`.
  - `/modules`: `is_available`, `is_enabled` and `enabled_at`. Test and
    configure take `service_account` and `admin_email`; the settings in
    `config` are `admin_email`, `project_id` and `client_email`. A sync answers
    `platform_accounts_created`, `platform_accounts_updated`,
    `platform_accounts_removed`, `groups_created`, `groups_updated`,
    `org_units_created`, `platform_account_count` and `group_count`.
  - Assistant (MCP) tools: the arguments of the tools for setting up and
    testing Google Workspace and Microsoft 365, creating a Google Workspace
    user, listing buildings and calendar resources, turning a module on or off,
    a Microsoft user's licences and the people who hold a licence are renamed
    the same way.
  - Not changed: the Google proxy (`/google/*`) and the Microsoft Graph relay
    pass on Google's and Microsoft's own field names.
- **The people directory, My Profile, the organization chart and the signed-in
  person's preferences use snake_case field names.** Permissions do not change.
  A request that still uses an old name is refused with 400 and the new name in
  the message. Paths are under `/api/v1`.
  - `GET /people`: `sortBy`, `sortOrder`, `newJoinersOnly` and `hasMedia` are now
    `sort_by`, `sort_order`, `new_joiners_only` and `has_media`, and the sort
    value `startDate` is now `start_date`. A person in the lists has
    `first_name`, `last_name`, `full_name`, `has_media`, `has_voice_intro`,
    `has_video_intro`, `interest_count`, `expertise_count` and `is_new_joiner`.
    `/people/{id}` also has `current_status`, `start_date`, `fun_facts`,
    `expertise_topics` (each with `skill_level`), `profile_completeness` and,
    under `media`, `has_name_pronunciation`.
  - A recording (`/people/{id}/media/{type}` and `/me/media`) has `media_type`,
    `file_name`, `duration_seconds`, `presigned_url` and `created_at`; an upload
    answers `media_id` and `presigned_url`; `/me/media/constraints` answers
    `max_duration_seconds`, `max_size_bytes` and `allowed_mime_types`.
  - `/me/profile`: requests and replies have `first_name`, `last_name`,
    `professional_designation`, `current_status` and `preferred_language`. The
    reply also has `start_date`, `profile_completeness`, `profile_updated_at`,
    `created_at`, `fun_facts` (each with `display_order`) and
    `expertise_topics`. `POST /me/expertise` takes `skill_level`.
  - `/me/team` answers `direct_reports`. `/me/groups` answers `group_type`,
    `external_id`, `external_url`, `created_at`, `membership_source`,
    `joined_at` and `member_count`.
  - `/me/view-preference` takes `view_preference` and `from_view`.
  - `GET /organization/org-chart`: a node has `person_id` (it was `userId`),
    `direct_reports` and `total_reports`. `stats` has `person_count` (it was
    `totalUsers`), `max_depth` and `avg_span`, and an empty chart says
    `is_empty`. `/organization/users/{person_id}/direct-reports` answers
    `person_id` and `direct_reports_count`.
  - `POST /user/change-password` takes `person_id` (it was `userId`),
    `current_password` and `new_password`, and answers `signed_out`.
    `/user/password-status` answers `must_change_password`; `/user/me` answers
    `first_name`, `last_name` and `created_at`.
  - Stored preferences: the chosen view and the dashboard widgets are kept as
    `view_preference` and `dashboard_widgets`. What an earlier build stored
    under the old names is not read: an administrator starts in the admin view
    until they switch again.
  - The assistant (MCP) tools made from these routes take the same new argument
    names, also for what was in the path (`person_id`).
- **The lifecycle routes use snake_case field names**: onboarding and
  offboarding templates, runs, scheduled actions, logs and the dashboards.
  Permissions do not change. A request that still uses an old name is refused
  with 400 and the new name in the message. Paths are under
  `/api/v1/lifecycle`.
  - **Before updating**, let scheduled onboardings and offboardings that are
    due run, or cancel them and schedule them again on the new build. An
    onboarding an earlier build scheduled from a template or with its own
    settings, and an offboarding scheduled with its own `configOverrides`, fail
    with a message that names the old field, and nothing is done for that
    person. An offboarding scheduled with only a template runs as before.
  - Onboarding templates that add people to shared drives: send
    `shared_drive_access` again through the API
    (`PUT /onboarding-templates/{id}`), each entry with `drive_id`, `drive_name`
    and `role`; no screen has this setting. Until then an onboarding from that
    template stops before its first step and says so, and the template cannot be
    saved from the screen.
  - An offboarding policy saved under the setting `offboarding.policy` needs the
    new names (`target_org_unit_path`, `offboarded_group_email`,
    `auto_reply_template`, `auto_reply_subject`, `delete_after_days`,
    `cancel_future_events`). With an old name in it, an offboarding stops before
    its first step.
  - The step that releases a leaver's address does not read the record an
    earlier build wrote. Running it again for such an account fails with
    nothing changed; finish that release in Google.
  - `/onboarding-templates`: every field is snake_case (`google_license_sku`,
    `google_org_unit_path`, `group_ids`, `default_job_title`,
    `default_manager_id`, `send_welcome_email`, `is_active`, `is_default` and
    the others). An entry of `shared_drive_access` has `drive_id` and
    `drive_name`.
  - `/offboarding-templates`: every field is snake_case (`drive_action`,
    `email_action`, `account_action`, `delete_after_days` and the others).
    `driveTransferToUserId`, `emailForwardToUserId` and
    `calendarTransferToUserId` are now `drive_transfer_to_person_id`,
    `email_forward_to_person_id` and `calendar_transfer_to_person_id`.
  - `POST /onboard`: `template_id`, `first_name`, `last_name`,
    `personal_email`, `department_id`, `scheduled_for` and `config_overrides`.
  - `POST /offboard`: `person_id` (it was `userId`), `template_id`,
    `scheduled_for`, `last_day` and `config_overrides`; in `config`,
    `person_email` (it was `userEmail`) and the other settings in snake_case.
  - A run answers `steps_completed`, `steps_failed` and `steps_skipped`; an
    onboarding also `person_id`, `google_workspace_id` (they were `userId` and
    `googleUserId`) and `welcome_email`.
  - `/scheduled-actions`, `/logs` and `/actions/{id}/summary` answer snake_case
    fields. The person is `person_id` (it was `userId`), in a log also
    `person_email`, and in the activity feed `person_display_name`. The filters
    are `action_type`, `person_id`, `action_id`, `from_date` and `to_date`. The
    `details` of new log entries are snake_case; older entries keep theirs.
  - `/dashboard`, `/dashboard/metrics` and `/dashboard/manager`: the blocks and
    figures are snake_case (`active_onboardings`, `overdue_tasks`,
    `pending_requests`, `team_onboardings`, `my_tasks`, `upcoming_starts` and
    the others).
  - Assistant (MCP) tools: the arguments of the onboarding, offboarding,
    scheduled action and lifecycle log tools are renamed the same way.
- **The security routes use snake_case field names**: two-factor status,
  connected apps, the app register, sign-in activity, Mail Search, external
  sharing, initial passwords and the Google sign-in settings. Permissions and
  stored data do not change. A request that still uses an old name is refused
  with 400 and the new name in the message. Paths are under `/api/v1`.
  - `GET /organization/security/oauth-apps`: `riskLevel`, `sortBy` and
    `sortOrder` are now `risk_level`, `sort_by` and `sort_order`, and the sort
    values `userCount` and `lastSeen` are now `person_count` and `last_seen_at`.
    An app has `client_id`, `display_name`, `risk_level`, `person_count`,
    `first_seen_at` and `last_seen_at`. A person's app also has `native_app` and
    `last_time_used`. Revoking an app from everyone answers `revoked_count`,
    `failed_count` and `not_revoked`; a sync answers `apps_found`,
    `tokens_processed` and `processed_person_count`.
  - `/organization/security/2fa-status` and `/unified-2fa` list the `people` (it
    was `users`). The other fields are snake_case (`not_enrolled`,
    `is_enrolled_2sv`, `is_enrolled`, `two_factor`, `any_enrolled` and the
    others), and `/users/{email}/security` answers `connected_apps`.
  - `GET /organization/security/app-access/summary`: every field is snake_case
    (`by_org_unit`, `policy_check`, `blocked_attempts`, `app_decisions` and the
    others). A blocked attempt has `person_email` (it was `user`).
  - `/login-activity/map` and `/stats`: `loginCount`, `uniqueUsers` and
    `suspiciousCount` are now `login_count`, `person_count` and
    `suspicious_count`; the totals are `total_logins_7d`,
    `suspicious_logins_7d`, `unique_countries_7d` and `logins_24h`.
  - `/email-security/searches`: `searchBy`, `dateFrom`, `dateTo` and `matchIds`
    are now `search_by`, `date_from`, `date_to` and `match_ids`, and the
    `search_by` value `messageId` is now `message_id`. A search and its copies
    answer snake_case fields. `/email-security/status` answers `scope_granted`.
  - `/external-sharing`: `folderId`, `sharedDriveId`, `maxFiles`, `fileId`,
    `permissionId`, `ownerEmail` and `riskLevel` are now `folder_id`,
    `shared_drive_id`, `max_files`, `file_id`, `permission_id`, `owner_email` and
    `risk_level`, also inside the `shares` of a bulk removal. Shares, counts and
    results answer snake_case fields.
  - `/initial-passwords`: `includeCleared`, `createdAt` and `previouslyRevealed`
    are now `include_cleared`, `created_at` and `previously_revealed`.
    `/settings/google-sign-in` answers `client_id`, `redirect_uri`, `project_id`
    and `updated_at`.
  - The assistant (MCP) tools made from these routes take the same new argument
    names, also for what was in the path (`client_id`, `file_id`).
  - Not changed: the details stored with an audit or security event keep the
    names they were written with.
- **Bulk operations use snake_case names**: the CSV columns, the requests and
  replies, and the live progress messages. Permissions do not change. A request
  that still uses an old name is refused with 400 and the new name in the
  message. Paths are under `/api/v1/bulk`.
  - CSV columns: `firstName` (also read as `given_name`), `lastName`
    (`family_name`) and `organizationalUnit` (`orgUnitPath`, `org_unit_path`)
    are now `first_name`, `last_name` and `organizational_unit`. The files for
    group membership have `group_email` and `person_email` (they were
    `groupEmail` and `userEmail`). Write the names exactly so. A file with an
    old column, or another spelling of a new one (`First Name`), is refused as
    a whole: the message names each such column and the name to use. Download
    the template again from the Bulk Operations page, or rename the columns in
    the files you keep.
  - Requests: `operation_type`, `operation_name`, `template_data` and
    `sync_to_google_workspace`.
  - Rows sent as JSON (`items` and `template_data`): `first_name`, `last_name`,
    `organizational_unit`, `manager_email`, `google_workspace_id`,
    `person_id`, `person_email`, `group_id`, `group_email`, `group_name` and
    `member_type`.
  - Replies: an operation has `operation_type`, `total_items`,
    `processed_items`, `success_count`, `failure_count`, `created_at` and the
    others; starting one answers `bulk_operation_id`. An upload's `meta` has
    `total_rows`, `valid_rows` and `error_rows`. The stored result of a row has
    `person_id`, `group_id` and `google_workspace`.
  - Socket.IO: `bulk:subscribe`, `bulk:unsubscribe` and `bulk:status` take
    `operation_id`. Progress, completed and failed messages have
    `bulk_operation_id`, `organization_id`, `total_items`, `processed_items`,
    `success_count` and `failure_count`; the organization-wide ones have
    `operation_id`. Event names do not change.
  - Assistant tools: the arguments of the bulk ones change as above (for
    example `operation_type`).
  - Let running bulk operations finish before updating. One still waiting in
    the queue from an earlier build does not run. A template saved by an
    earlier build with old column names loads, but running it is refused with
    the new name in the message: delete it and save it again.
- **Email signatures and open tracking use snake_case field names.**
  Permissions, stored data and the values do not change. A request that still
  uses an old name is refused with 400 and the new name in the message. Paths
  are under `/api/v1`.
  - `/settings/tracking`: `userTrackingEnabled`, `campaignTrackingEnabled`,
    `retentionDays`, `showUserDashboard` and `excludeBots` are now
    `user_tracking_enabled`, `campaign_tracking_enabled`, `retention_days`,
    `show_user_dashboard` and `exclude_bots`.
  - `POST /signatures/templates/preview` takes `person_id` (it was `user_id`)
    and answers `plain_text`, `merge_fields_used`, `missing_fields`,
    `tracking_enabled` and `tracking_info`. `POST /signatures/templates/validate`
    answers `merge_fields`, `invalid_fields` and `is_valid`. A merge field has
    `display_name` and `database_column`.
  - `GET /signatures/users/{user_id}` answers `person_id`, `person_email` and
    `person_name` (they were `user_id`, `user_email` and `user_name`).
  - `/signatures/v2/assignments`: replies are snake_case (`template_id`,
    `assignment_type`, `target_id`, `is_active` and the others). The number of
    people a rule reaches is `affected_person_count`, and a preview answers
    `people` and `count` (it was `users`).
  - `/signatures/sync`: replies are snake_case (`sync_status`, `sync_error`,
    `last_synced_at` and the others). A person is `person_id` and
    `person_email`; the counts are `person_count`, `success_count`,
    `failure_count` and `skipped_count`.
  - `/signatures/campaigns`: replies are snake_case, the same names the requests
    already used. Launching answers `queued_person_count`; people reached are
    `enrolled_person_count`.
  - `/tracking` and `/admin/tracking`: replies are snake_case (`this_week`,
    `peak_hours`, `avg_opens`, `by_device`, `total_opens`, `unique_opens` and
    the others). Counts of people are `active_person_count`,
    `tracked_person_count` and, per department, `person_count` and
    `avg_opens_per_person`.
  - Not changed: the addresses in mail already sent (`/api/t/...` and
    `/a/...`), and the merge fields in signature templates (`{{first_name}}`
    and the others).
- **The dashboard, the AI assistant, help and group scenarios use snake_case
  field names.** Permissions and stored data do not change. A request that still
  uses an old name is refused with 400 and the new name in the message. All
  paths below are under `/api/v1`.
  - `GET /dashboard/stats`: each platform answers `person_count` (it was
    `totalUsers`), `suspended_count` (`suspendedUsers`, and `disabledUsers` for
    Microsoft 365), `admin_count` (`adminUsers`) and `last_synced_at`
    (`lastSync`). Google adds `recently_deleted` and `inactive_30d`, and the
    `helios` part answers `guest_count` and `orphaned_count` (`guestUsers`,
    `orphanedUsers`). The Microsoft 365 licenses answer `provider_total`,
    `sku_name` and `last_synced_at` (it was `reportDate`). `security.twoFactor`
    and `security.oauthApps` are now `two_factor` (`not_enrolled`, `by_source`)
    and `connected_apps` (`total_apps`, `total_grants`, and `top_apps` with
    `display_name` and `person_count`). `lifecycle` answers `scheduled_actions`
    and `pending_offboarding`.
  - `GET /dashboard/activity` answers `person_id` (it was `userId`), `actor_id`,
    `actor_email`, `actor_name`, `organization_id`, `ip_address`, `user_agent`
    and `created_at` (it was `timestamp`). What an event holds in `metadata` is
    as it was recorded.
  - `/dashboard/widgets`: `widgetId` and `isVisible` are now `widget_id` and
    `is_visible`, in the reply and in each item of `widgets`.
  - `/ai/config`: every field is snake_case (`primary_endpoint_url`,
    `primary_api_key`, `primary_model`, `is_enabled`, `mcp_enabled`, `ai_role`
    and the others), in the reply and in the request. `/ai/test-connection` and
    `/ai/test-tools` take `api_key`; they answer `model_info` (with
    `response_time`), `supports_tools` and `test_result`.
  - `POST /ai/chat` takes `session_id`, `page_context` and `include_history`,
    and answers `session_id`, `endpoint_used` and a `usage` with
    `prompt_tokens`, `completion_tokens` and `total_tokens`. `/ai/models`
    answers `size_formatted`, `modified_at`, `parameter_size` and
    `estimated_tool_support`; `/ai/usage` answers `total_requests`,
    `total_tokens`, `avg_latency_ms`, `error_rate`, `by_day` and `by_model`.
  - `/help`: the `subContext` a page's help may be asked with is now
    `sub_context`. Replies answer `total_found`, `matched_on` and `related_ids`.
  - `/group-scenarios`: a scenario is sent and answered with snake_case fields
    (`base_key`, `user_story`, `what_happens`, `outside_senders_see`,
    `members_see`, `member_delivery`, `suggested_aliases`, `manual_steps`,
    `email_checklist`, `accepts_external_mail` and the others). The status
    answers `google_configured` and `settings_scope`, and creating a group
    answers `scenario_key`, `manual_steps` and `email_checklist`. Google's own
    setting names inside `settings` (`whoCanPostMessage` and the others) stay.
- **Media files, custom fields, API keys, the audit log, email settings and
  training use snake_case field names**, and so does `GET /health`. Permissions
  do not change. A request that still uses an old name is refused with 400 and
  the new name in the message. Paths below are under `/api/v1` unless they say
  otherwise.
  - `/media-files`: the `folderId`, `deleteFile` and `parentPath` a request may
    carry are now `folder_id`, `delete_file` and `parent_path`. Files, folders,
    settings, setup and status answer snake_case fields (`public_url`,
    `mime_type`, `size_bytes`, `is_configured`, `asset_count` and the others).
    `GET /a/_health` answers `key_count`.
  - `/organization/custom-fields`: a definition is sent and answered with its
    snake_case fields (`field_key`, `field_label`, `field_type`,
    `field_category`, `is_required` and the others). Deleting one answers
    `field_key`; saving a person's values answers `person_id` (it was `userId`).
  - `/organization/api-keys`: `expiresInDays`, `expiresAt`, `serviceConfig`,
    `vendorConfig` and `rateLimitConfig` are now `expires_in_days`,
    `expires_at`, `service_config`, `vendor_config` and `rate_limit_config`, and
    `ipWhitelist` is now `allowed_ips`. A key is created and changed with
    `key_type` and `scopes` (they were `type` and `permissions`; the values are
    the same), the list is filtered with `key_type`, and `/details` no longer
    repeats the type (it is on the key itself). The fields inside a
    configuration are snake_case too (`vendor_name`, `requires_actor`, `allowed_actors`,
    `service_name`, `requests_per_minute` and the others), and a configuration
    must be an object that holds only known fields. `allowed_actors`
    is a list of email addresses; leave it out to allow any actor. A key made
    before this change that has a configuration is refused with 403
    `outdated_configuration`: revoke it and create it again. `/details` lists
    these keys' fields in `outdated_configuration`, and the API keys screen
    marks the key "Create Again".
  - `/organization/audit-logs` and its `/export`: the filters `actorId`,
    `actorType`, `startDate`, `endDate`, `providerName` and `ticketReference`
    are now `actor_id`, `actor_type`, `start_date`, `end_date`, `provider_name`
    and `ticket_reference`. `POST .../console` takes `duration_ms`,
    `result_status`, `result_count` and `error_message`.
  - `/settings/email/queue`: `ratePerMinute` is now `rate_per_minute`. The
    queue, a retry and `/settings/email/attempts` answer snake_case fields
    (`to_email`, `next_attempt_at`, `last_error`, `to_address`, `attempted_at`
    and the others). The provider's own settings in `config` keep their names.
  - `/training`: `POST /assign` takes `person_id` (required), `content_id`,
    `due_date` and `request_id`; progress takes `progress_percent` and `time_spent_seconds`;
    an acknowledgement takes `signature_data`; a quiz option's `isCorrect` is
    now `is_correct` (save the questions of an existing quiz again). A progress
    record answers `person_id` (it was `user_id`). `GET /content/{id}` answers
    a quiz's questions with `is_correct`, `correct_answer` and `explanation`
    for people who manage training (`admin:full`); for everyone else it answers
    the questions and the options only. A question with no correct option
    scores no points. Content stats and a person's summary answer `total_assigned`, `not_started`,
    `in_progress`, `avg_score` and `avg_time_seconds`.
  - `GET /health` (not under `/api/v1`): `platformSetup`, `auditWriteFailures`
    and `requestId` are now `platform_setup`, `audit_write_failures` and
    `request_id`.
- **The reference data API uses snake_case field names** (departments,
  locations, cost centers, job titles, data quality and entity labels). Values,
  permissions and stored data do not change. A request that still uses an old
  name is refused with 400 and the new name in the message. All paths below are
  under `/api/v1/organization`.
  - `POST /departments` and `PUT /departments/{id}`: `orgUnitId`,
    `orgUnitPath` and `autoSyncToOu` are now `org_unit_id`, `org_unit_path` and
    `auto_sync_to_ou`.
  - `POST /locations` and `PUT /locations/{id}`: `parentId`, `addressLine1`,
    `addressLine2` and `postalCode` are now `parent_id`, `address_line1`,
    `address_line2` and `postal_code`. `stateProvince` keeps its name for now.
  - `POST /cost-centers` and `PUT /cost-centers/{id}`: `budgetAmount`,
    `budgetCurrency` and `fiscalYear` are now `budget_amount`,
    `budget_currency` and `fiscal_year` (checked, still not stored).
  - `PUT` on a department, location, cost center or job title: `isActive` is
    now `is_active`.
  - An empty parent or department may be sent as null (`parent_id`,
    `department_id`). `PUT` with a null `parent_id` makes a department or
    location top-level; leaving the field out keeps the parent.
  - `GET /locations/tree`: `parentId`, `isActive` and `userCount` are now
    `parent_id`, `is_active` and `person_count`.
  - `GET /locations/{id}/users` and `/cost-centers/{id}/users`: `firstName` and
    `lastName` are now `first_name` and `last_name`.
  - `POST /data-quality/resolve-orphan` and `/data-quality/auto-import`:
    `entityType`, `orphanedValue` and `targetId` are now `entity_type`,
    `orphaned_value` and `target_id`, also in `details.fields`. In
    `GET /data-quality/report`, `costCenters` is now `cost_centers`. An orphaned
    value's `userCount` and `suggestedMatch` are now `person_count` and
    `suggested_match`.
  - `GET /labels/with-availability` and `/labels/available-entities/detailed`:
    `providedBy` is now `provided_by`.
- **Google Workspace licences are stored by the Google sync, with the date of
  each seat total.** Opening the Licenses page or the dashboard no longer calls
  Google. Start from an empty database, then run a Google sync: until it has
  run, the Licenses page says the licences have not been synced yet.
  - The sync stores the assignments per licence in `platform_licenses`, and
    removes a licence Google no longer reports. No new Google permission is
    needed: it uses **Licences** and, for seat totals, **Usage reports**, both
    optional and both already in the list Helios asks for.
  - `seat_count` for a Google licence is the total in Google's customer usage
    report, which is a few days behind. The report's date is in the new field
    (and column) `seat_count_reported_on`, shown as "as of" that date. Google
    lists a total for G Suite Basic, G Suite Business, Enterprise Plus
    (formerly G Suite Enterprise) and Vault only; for every other licence, and
    when the report says 0 for a licence people hold, `seat_count` is `null`,
    shown as "Not reported by Google". Only a licence somebody holds is listed.
  - Before, when Google refused or did not answer, the page and
    `GET /api/v1/organization/licenses` listed five to eight standard editions
    the workspace may not have had. Now the last stored licences stay, and
    the reply's new `google_workspace_sync` (`{ status, last_synced_at, error }`,
    `null` when Google is not connected) says how the last licence sync went.
    The outcome is stored in `gw_credentials` (`licenses_sync_status`,
    `licenses_sync_error`, `licenses_last_synced_at`).
  - A Google licence's `id` is now the stored row's id (was
    `gw-<productId>-<skuId>`), and `last_synced_at` is always set. The
    `licenseId` when creating a user takes that `id`, or the `external_id`
    (`productId/skuId`); one that is not found is reported in the reply.
    `GET /organization/licenses/{id}` answers 404 for an id that is not a
    stored licence (was 500 for one that was not a UUID).
  - `GET /api/v1/dashboard/stats`: `google.licenses` is `{ used, total,
    seat_count_reported_on, sku_name, seats_assigned, admin_limit, sync }`.
    `used` counts licence assignments (was: people with a Google account),
    `total` is Google's own total or `null`, and the limit entered in Settings
    is `admin_limit`, no longer answered as the total. `providerTotal` and
    `reportDate` are gone from it.
  - `GET /api/v1/organization/stats` and
    `/google-workspace/organization-stats/{organization_id}` no longer answer
    `google.licenses`.
  - Google Vault licences are read under Google's product id `Google-Vault`
    (was the Education product's id), so they are listed, and a person's Vault
    licence can be assigned and removed. Education and archived user licences
    show Google's names. Licence names are Google's full names, for example
    "Google Workspace Business Plus".
  - Disconnecting Google Workspace removes its licences from Helios. If they
    could not be removed, `POST /google-workspace/disconnect/{organizationId}`
    answers 502 `partially_applied` and says so; the rest is disconnected.
  - The licence banner can now appear for Google when no limit is entered, from
    the total Google reports (before: only from the entered limit).
  - A person's Google licences, and the snapshot taken of them, now include the
    Education and Archived User products.
  - When Google answers 404, the list of who holds a licence
    (`GET /organization/licenses/{productId}/{skuId}/users`) and the read of a
    person's Workspace licences now fail. They used to answer "none".
  - Keeping a leaver's data with Vault is no longer skipped when the Vault
    licences could not be read; Google then decides.
  - `google.licenses` on `GET /api/v1/dashboard/stats` is `null` when the stored
    licences could not be read, and the card says so.
  - The console's licence list prints "not reported" where it printed "N/A".
  - `seats_available` is never negative, enforced by the database. For Microsoft
    365 it is 0 when more seats are assigned than the tenant has (was a negative
    number); for Google it is `null` then, because its total is days old.
- **The synced copies of Google and Microsoft users, the Microsoft connection
  and the groups API use the shared names.** Values and permissions do not
  change. Start from an empty database: a database from an earlier build keeps
  the old column names.
  - The groups API moved from `/api/v1/organization/access-groups` to
    `/api/v1/organization/groups` (every route below it too; methods, bodies
    and replies are the same). The old address answers 404 `not_found` with the
    new one in the message. New audit entries of its requests are named
    `organization.groups.*` (was `organization.access_groups.*`); entries
    written before keep their names.
  - `POST /api/v1/microsoft/connect` and `/microsoft/test`: the body field
    `tenantId` is now `microsoft_tenant_id` (Microsoft's Directory (tenant) ID),
    and so is `details.tenantId` in the reply. The old name (or `tenant_id`) is
    refused with 400.
  - `GET /api/v1/microsoft/users`, `/microsoft/users/{id}`, the members of
    `/microsoft/groups/{id}`, `GET /api/v1/modules/google-workspace/users` and
    `GET /api/v1/google-workspace/cached-users/{organizationId}`: `job_title`
    is now `job_title_name`.
  - Schema: `gw_synced_users.job_title` and `ms_synced_users.job_title` are now
    `job_title_name`, `ms_credentials.tenant_id` is now `microsoft_tenant_id`,
    and `ms_synced_users.manager_id`, which nothing filled or read, is gone.
  - Developer Console: `--mobilePhone` on `m365 users update` is now
    `--mobile-phone`; a command with the old flag is refused.
  - The feature flag `security.audit_log` is `security.audit_logs`. A stored
    override of the old key no longer applies (it is ignored, not an error).
    An audit log export is recorded as `audit_logs.export` on the target type
    `audit_logs` (was `audit_log.export`, `audit_log`), and a review of an entry
    (`audit_review.update`) carries that target type too.
  - In the Google permission status, the permission group `audit_log` is now
    `audit_logs` (`features[].id` and `missingPermissions`).
  - The Google Workspace module's stored `config`, as the module list shows it:
    the scheduled sync now writes `platform_account_count` (was `user_count`).
  - The assistant's Microsoft 365 user query reads the synced copy; before, it
    named a table Helios does not have and always failed.
- **The group an offboarding leaves on a released address is named by the
  template and set up as a quiet mail catcher.** The offboarding template has a
  new field, `email_release_group_name`, a
  pattern with `{{full_name}}`, `{{first_name}}` and `{{last_name}}`; empty
  means the default `{{full_name}} (offboarded)`, which replaces the old
  `Former: <name>` wording; Google's refused characters `=`, `<`, `>` are
  refused in the pattern and dropped from a filled name. After adding the
  member, the step sets the group through the Groups Settings API (the
  optional `apps.groups.settings` scope and the Groups Settings API must be
  enabled), eight settings in all: anyone can post, not in the global address
  list, discoverable by members only, invited only, conversations and member
  list visible to members, no message moderation, and suspected spam posted
  rather than held (the member's own mailbox spam filter still applies).
  Each setting and whether Google took it is in the step's details; one not
  taken is listed in plain words in the run's messages, shown as a warning on
  the step, and does not fail the step. A scheduled action that completes with
  such lines now keeps them (`errorMessage` on a `completed` action, shown as
  "Not done by this run"); before, they were dropped. Whether the step already
  ran is read from its own log record (by the Google account id), never from
  the address prefix: a re-run after a partial run finishes the group, member
  and settings from that record; after a finished release it changes nothing;
  a group on the old address with a description the step did not write is
  left alone and the step fails. The record is written as soon as Google
  accepts the rename (status `pending`, settled with the outcome on the same
  row). An account renamed in Google after a finished release is released as
  new; one renamed while its newest release is unfinished is refused until
  that release is finished. A finished release without a group never adds a
  group later; the run lists that as not done. The step stays optional, and
  deleting a user still does only the delete. Start from an empty database: a
  database from an earlier build has no `email_release_group_name` column.
- **A person's job title is `job_title_name` everywhere** (the title's text;
  Helios uses the job title with that name, and adds it to Job Titles if it is
  missing, as before). Values, permissions and behaviour do not change, except
  that a scheduled onboarding now uses the job title and the department given
  when it was scheduled (before, it always used the template's job title and
  dropped a department sent outside `config_overrides`). The old names are
  refused with 400, not ignored. Start from an empty database: a database from
  an earlier build keeps the old column names.
  - `POST /api/v1/organization/users` and `PUT /api/v1/organization/users/{id}`:
    the body field `jobTitle` is now `job_title_name`, and so is the create
    reply's `job_title`. `POST /api/v1/google-workspace/users`: the body field
    `jobTitle` is now `job_title_name`.
  - `GET /api/v1/organization/users/export` (JSON), `/users/google-only` and a
    person's Google Workspace details (`google`): `job_title` is now
    `job_title_name`. The CSV export's header is unchanged.
  - `GET /api/v1/people`, `/people/search`, `/people/new`,
    `/people/by-skill/{topic}` and `/people/{id}` (also its `manager`),
    `GET /api/v1/me/profile` (`profile`) and `GET /api/v1/me/team` (manager,
    peers and direct reports): `jobTitle` is now `job_title_name`.
  - `GET /api/v1/organization/org-chart` (every node) and
    `GET /api/v1/organization/users/{id}/direct-reports`: `title` is now
    `job_title_name`. `GET /api/v1/organization/cost-centers/{id}/users`,
    `/organization/locations/{id}/users` and the people a group rule matches
    (`POST /api/v1/organization/groups/{id}/evaluate`): `jobTitle` is
    now `job_title_name`.
  - Lifecycle requests (`/api/v1/lifecycle/requests`): the body field and the
    replies' `job_title` are now `job_title_name` (also on the HR and manager
    dashboards' onboardings). Schema: `user_requests.job_title` is now
    `user_requests.job_title_name`.
  - `POST /api/v1/lifecycle/onboard`: `jobTitle` (in the body and in
    `config_overrides`) is now `job_title_name`. A scheduled onboarding takes it
    as one that runs now does: `config_overrides` first, then the body, then the
    template's default job title (an empty value falls back to the template).
    A department sent in the body (`department_id`) now reaches a scheduled
    onboarding too. `PUT /api/v1/lifecycle/scheduled-actions/{id}` takes
    `job_title_name` in `config_overrides` and refuses the old job title and
    manager names there; both routes also refuse `default_job_title` in
    `config_overrides` (it is the template's field, not an override). A scheduled onboarding stores the title as `job_title_name`;
    onboardings scheduled on an earlier build need to be scheduled again.
  - Bulk operations: the CSV column `jobTitle` (`title` and `job_title` were
    also read) is now `job_title_name`, in the templates too. A file with one
    of the old job title columns (in any capitalisation, `Title` and
    `Job Title` included) is refused with 400 `validation_failed`, and a row
    that still names the old field fails. The Add User screen's CSV reads
    `job_title_name` (or `position`) and refuses a file with one of the old
    columns.
  - Schema: the `person_directory` and `org_chart_members` views' `job_title`
    and the column `get_org_hierarchy()` returns are now `job_title_name`. The
    OpenAPI document's `User` and `UserInput`: `jobTitle` is now
    `job_title_name`.
  - Developer Console: `--jobTitle` (and `--title` on `gw users update`) is now
    `--job-title`; a command with an old flag is refused. `get user` and
    `users get` now show the job title (they always showed "-").
  - Not renamed, because the names are stored in your data and wait on their
    own decision: the group rule field `job_title`, the automation rule fact
    `jobTitle`, the sync field-ownership key `jobTitle`, the signature value
    `{{job_title}}`, the workflow variable `{{user.jobTitle}}`, the profile
    privacy field `job_title`, and the onboarding template's `default_job_title`.
- **The person someone reports to is `reports_to_id` everywhere**, with
  `reports_to_name` beside it where a reply shows the name. Values, permissions
  and behaviour do not change, except that a scheduled onboarding now uses the
  manager picked in the wizard (before, it always used the template's). The
  old names are refused with 400, not ignored. Start from an empty database: a
  database from an earlier build keeps the old column.
  - `POST /api/v1/organization/users` and `PUT /api/v1/organization/users/{id}`:
    the body field `reportingManagerId` (and, on `PUT`, `managerId`) is now
    `reports_to_id`.
  - `PUT /api/v1/organization/users/{id}/manager`: the body field `managerId`
    is now `reports_to_id`, and the reply's `reporting_manager_id` is now
    `reports_to_id`. `GET /api/v1/organization/org-chart`: each node's
    `managerId` is now `reports_to_id`.
  - `GET /api/v1/people/{id}`: `reportingManagerId` is now `reports_to_id`.
  - Lifecycle requests (`/api/v1/lifecycle/requests`): the body field and the
    list filter `manager_id` are now `reports_to_id`, and the replies'
    `manager_name` is now `reports_to_name` (also on the HR dashboard's
    onboardings). Schema: `user_requests.manager_id` is now
    `user_requests.reports_to_id`.
  - `POST /api/v1/lifecycle/onboard`: `managerId` (in the body and in
    `config_overrides`) is now `reports_to_id`; a scheduled onboarding takes it
    from either place, `config_overrides` first. A scheduled onboarding stores it
    as `reports_to_id`; onboardings scheduled on an earlier build need to be
    scheduled again. The raw offboarding settings' `managerId` (never read) is
    now `reports_to_id`.
  - Not renamed, because the names are stored in saved data and wait on their
    own decision: the automation rule fact `managerId`, the group rule field
    `manager_id`, and Microsoft 365's own `manager_id` in the synced copy of
    its users.
- **The telemetry settings use the names shared by every ObiLabs product.**
  `HELIOS_TELEMETRY_ENABLED` is now `TELEMETRY_USAGE_ENABLED` and
  `HELIOS_TELEMETRY_URL` is now `TELEMETRY_URL`. The old names are no longer
  read. `TELEMETRY_USAGE_ENABLED=true` opts in to the usage report, as before.
  **`HELIOS_TELEMETRY_ENABLED=false` no longer turns the alive ping off**, and
  `TELEMETRY_USAGE_ENABLED=false` does not either: it controls the usage report
  only. To send nothing at all (no alive ping, no usage report, no licence
  check), set `TELEMETRY_ENABLED=false`. Rename the lines in your `.env`; if you
  set `HELIOS_TELEMETRY_URL`, set `TELEMETRY_URL` instead, or reports go to the
  default ObiLabs address. The start-up log prints where the alive ping is sent.

- **Everyone who is not staff is a contact; a guest is a contact whose Google
  Workspace or Microsoft 365 account the vendor reports as a guest.** Whether an
  account is a guest is now stored on that account, exactly as the vendor
  reports it, and staff or contact is core's `person_type`. Start from an empty
  database: a database from an earlier build keeps the old view columns.
  - **The filing rule.** After a directory sync writes an account, the person is
    filed from their live Google Workspace and Microsoft 365 accounts: any
    account that is not a guest account makes them staff; guest accounts only
    make them a contact. A person with no live account (made in Helios, or whose
    accounts were removed) keeps their filing. So a person created from a guest
    account is a contact, and a person who is staff through another, non-guest
    account stays staff (their guest account still shows on their profile). The
    fact clears on the next sync when the vendor stops reporting a guest, and
    goes with the account when the account is removed or the platform
    disconnected. This also applies to people who have both a Google and a
    Microsoft account (before, Microsoft filing skipped them), and a contact
    added by bulk import with a member Google account becomes staff on the next
    sync.
  - **Google Workspace guests** are read from the Directory API's `isGuestUser`
    (absent means not a guest). This is built from Google's documentation and
    has not yet been checked against a tenant that has a Workspace guest. No
    Google scope is added.
  - **Schema.** New: `platform_accounts.is_guest_account` (boolean, default
    false). Removed: `helios_person_details.is_guest`, `guest_expires_at`,
    `guest_invited_by` and `guest_invited_at` (nothing wrote an expiry or an
    inviter; people previously marked as guests by hand become plain contacts).
    `person_directory` and `org_chart_members`: `user_type` and `is_guest` are
    removed; `person_type` (core), `has_guest_account`,
    `google_workspace_is_guest_account` and `microsoft_365_is_guest_account` are
    added (the last two are null when the person has no account on that
    platform).
  - **Query parameters** on `GET /api/v1/organization/users`, `/users/details`,
    `/users/count` and `/users/export`: `userType` is now `person_type`
    (`staff` or `contact`) and `guestOnly` is now `has_guest_account` (`true` or
    `false`). The values `guest` and `local` are gone; any other value is refused
    with 400 instead of listing nobody. The export defaults to staff and is named
    `users-staff-…`, `users-guests-…` or `users-contacts-…`.
  - **Replies.** `GET /users/details` and `/users/{id}/details`: `user_type`,
    `is_guest`, `guest_expires_at`, `guest_invited_by` and `guest_invited_at`
    are removed; `has_guest_account`, `google_workspace_is_guest_account` and
    `microsoft_365_is_guest_account` are added. The dashboard's count of
    guests (`guest_count`) now counts contacts with a guest account (it counted
    people marked as guests by hand); its local user count counts staff only.
  - **Group rules.** The rule field `user_type` is now `person_type` and
    `has_guest_account` (compared as `true`/`false`). A saved rule that uses
    `user_type` fails with an error when evaluated and must be re-created.
  - **Automation rules.** The fact `userType` is now `personType` (`staff`,
    `contact`) and `hasGuestAccount` (boolean). A rule naming a fact that does
    not exist is refused when validated and fails with an error when tested or
    evaluated; a saved rule using `userType` or the values `local`/`guest` must
    be re-created.
  - **Bulk import** (create user): the item field `userType` is refused; send
    `person_type` (`staff`, the default, or `contact`).
  - **Screens.** Users has Staff, Guests (contacts with a guest account) and
    Contacts (contacts without one) tabs; the Guests tab shows which vendor
    reports the guest account in place of the always-empty Expires column and
    has no Expired tab. A person's profile shows "Account type: Guest" under
    the Google Workspace or Microsoft 365 account the vendor reports as a
    guest. People pickers, offboarding and the people directory list staff
    only. The Developer Console's `users list --type` takes `staff`, `contact`
    or `guest`.
  - **MTP.** The poll's staff count (`person_type = 'staff'`) can change after
    the first sync on this build. It goes down for Google Workspace guests and
    for people whose only accounts are guest accounts, who are now contacts. It
    goes up for a contact who has a Google Workspace or Microsoft 365 account
    the vendor does not report as a guest, who is now staff. Its shape and
    names do not change.
  - **Only person accounts file anyone.** An account marked as a shared
    mailbox, service or resource does not make its owner staff or a contact;
    a migration's shared-mailbox destination is marked a shared mailbox and
    stays a contact.
  - **The retired query parameters `userType` and `guestOnly` answer 400.**

- **A person's department, cost center and employment type, a department's
  parent and an onboarding template's department use the shared vocabulary
  names.** Values, permissions and behaviour do not change; only the names do.
  A script that sends or reads one of these needs the new name; an old name in
  a request body or query string is now ignored, as any unknown field is (a
  write saves nothing for that field, a filter does not filter):
  - `POST /api/v1/organization/users`: the body fields `departmentId`,
    `costCenter` and `employeeType` are now `department_id`, `cost_center_name`
    and `employment_type_name`. `PUT /api/v1/organization/users/{id}`:
    `costCenter` and `employeeType` are now `cost_center_name` and
    `employment_type_name`. The two `_name` fields take the entry's name, as
    before (an entry with that name is used, or made).
  - `GET /api/v1/me/profile`: `profile.employeeType` is now
    `profile.employment_type_name`. `GET /api/v1/people/{id}`: `employeeType`
    is now `employment_type_name`.
  - `POST` and `PUT /api/v1/organization/departments`: the body field
    `parentDepartmentId` is now `parent_id` (the name the department reply
    already used).
  - `POST` and `PUT /api/v1/organization/cost-centers` and
    `/api/v1/organization/job-titles`: the optional body field `departmentId`
    is now `department_id` (still checked to be an id and not stored, as
    before).
  - Onboarding templates (`/api/v1/lifecycle/onboarding-templates`): the reply
    and body field `departmentId` is now `department_id`, and the list filter
    `?departmentId=` is now `?department_id=`.
  - Database: the `person_directory` and `org_chart_members` view columns
    `employee_type` and `cost_center` (the entry names) are now
    `employment_type_name` and `cost_center_name`. Saved group rules keep
    their field names `employee_type` and `cost_center` and match the renamed
    columns.
  - Not renamed yet (stored in saved data): the rule fact names `departmentId`,
    `locationId`, `costCenter` and `employeeType` in saved automation rules,
    and the group rule field names above.
- **Counts use the shared names inside Helios; no reply, column or parameter
  changes.** The count of Google Workspace or Microsoft 365 accounts Helios has
  synced is named `platform_account_count` where it is read from the database
  (was `user_count`) in `GET /api/v1/organization/sync-status`, the Google org
  unit list and the AI assistant's sync-status tool. The directory lists in
  Settings (departments, locations, cost centers) carry their `person_count`
  under that name to the screen (was `user_count`). The replies keep their
  `userCount` field, the MTP poll keeps `user_count`, `active_user_count` and
  `suspended_user_count` (its contract is frozen), and nothing stored changes.
- **A person's phones and photo have one name each: `mobile_phone`, `work_phone`
  and `photo_url`** (the shared vocabulary, and the names of the `people`
  columns, which do not change). Values and who may see or change them do not
  change; only the field names do. A script that sends or reads one of these
  needs the new name; a body that still sends the old name is ignored for that
  field, as any unknown field is:
  - `POST /api/v1/organization/users` and `PUT /api/v1/organization/users/{id}`:
    the body fields `mobilePhone`, `workPhone` and `avatarUrl` are now
    `mobile_phone`, `work_phone` and `photo_url`. `workPhoneExtension` is
    unchanged.
  - `GET /api/v1/me/profile`: `profile.avatarUrl`, `profile.mobilePhone` and
    `profile.workPhone` are now `photo_url`, `mobile_phone` and `work_phone`;
    `PUT /api/v1/me/profile` takes `mobile_phone` and `work_phone`.
  - `GET /api/v1/me/team`: `avatarUrl` on the manager, peers and direct reports
    is now `photo_url`.
  - `GET /api/v1/people`, `/people/search`, `/people/new`, `/people/by-skill/{topic}`
    and `/people/{id}`: `avatarUrl` is now `photo_url`; on `/people/{id}`,
    `mobilePhone` and `workPhone` are now `mobile_phone` and `work_phone`.
  - `GET /api/v1/organization/org-chart` (every node) and
    `GET /api/v1/organization/users/{id}/direct-reports`: `photoUrl` is now
    `photo_url`.
  - `POST /api/v1/google-workspace/users`: the body field `mobilePhone` is now
    `mobile_phone`.
  - Bulk import (`user_create` CSV): the phone columns are read as `mobile_phone`
    and `work_phone` only. Bulk create does not store phones (as before), so
    nothing imported changes.
  - The OpenAPI document's shared `User` schema: `photoUrl` is now `photo_url`.
  - Browser: the Users list's Work Phone column id changed from `workPhone` to
    `work_phone`, so the column shows again once if it was hidden through
    "Edit Columns" before the upgrade.
  - Not renamed here, because each is a name stored in your data: the sync
    field-ownership keys `mobilePhone` and `workPhone` (Settings, and open
    field differences) and the `{{photoUrl}}` value that a signature template
    rendered by the signature scheduler can use.

- **Microsoft 365 licences live in `platform_licenses`, filled by sync only.**
  The `ms_licenses` table is gone (nothing is carried over before 1.0.0: the
  next Microsoft 365 sync fills the new table). The database refuses any write
  to `platform_licenses` that is not a sync of the row's own platform, and a
  licence the tenant no longer has is removed by the next sync (before, it
  stayed on the Licenses page for good).
  - The licence replies use the shared names. A licence is `{ id, source,
    external_id, name, sku_code, seat_unit, seat_count, seats_assigned,
    seats_available, last_synced_at }`: `source` is `microsoft_365` or
    `google_workspace` (was `provider`: `microsoft` / `google`),
    `external_id` is the Microsoft skuId or, for Google, `productId/skuId`
    (was `skuId`), `name` was `displayName` / `display_name`, `sku_code` was
    `sku_part_number`, and the seat fields were `totalUnits` /
    `consumedUnits` / `availableUnits` (`total_units`, ...). A seat number the
    vendor does not report is `null` (was `-1`, shown as N/A).
  - `GET /api/v1/organization/licenses` adds `features` to each licence, and
    its `summary` is `{ total, google_workspace, microsoft_365 }` (was
    `totalLicenses`, `googleLicenses`, `microsoftLicenses`). When the stored
    licences cannot be read it answers 500 `internal_error`; before, it left
    the Microsoft licences out and answered 200. `GET
    /organization/licenses/{id}` answers the same fields plus `service_plans`
    and `raw_data`.
  - `GET /api/v1/microsoft/licenses` answers the same licence fields, and
    `GET /api/v1/microsoft/users/{id}/licenses` answers `{ id, external_id,
    sku_code, name }` per licence.
  - The Microsoft 365 licence in an onboarding template, and the `licenseId`
    when creating a user, may now also be the SKU's part number (for example
    `ENTERPRISEPACK`), as the template editor's hint already said; before,
    only the licence id or the skuId matched.
  - The Licenses page shows Seats, Assigned and Available, when each licence
    was last synced, and "Not reported" where the vendor gives no number. A
    failed read shows the error only, not an empty list.
- **OAuth apps are now "connected apps"** (the shared vocabulary's name). Before
  1.0.0 the schema is a clean slate: the table is renamed, not copied, so a
  database made before this change keeps the old names until it is rebuilt.
  - Table `oauth_apps` is `connected_apps`; its column `user_count` is
    `person_count`. Its index `idx_oauth_apps_user_count` is
    `idx_connected_apps_person_count`, and `idx_oauth_apps_org`,
    `idx_oauth_apps_risk`, the constraints `oauth_apps_pkey`,
    `oauth_apps_org_client_unique`, `oauth_apps_organization_id_fkey`,
    `oauth_apps_risk_level_check` and the trigger `update_oauth_apps_updated_at`
    take the `connected_apps` prefix. The function
    `update_oauth_app_user_count()` and its trigger on `user_oauth_tokens` are
    `update_connected_app_person_count()` and
    `trigger_update_connected_app_person_count`.
  - The feature flag `security.oauth_apps` is `security.connected_apps`. A
    stored override of the old key no longer applies (it is ignored, not an
    error): the screen follows its default until the flag is set again.
  - The screen's title, its menu entry and its empty state read "Connected
    apps" (the dashboard quick action already did); so do the console's `list
    tokens` output and help.
  - No path changes: the list is still `GET
    /api/v1/organization/security/oauth-apps` (its field names are in the note
    on the security routes above); the screen stays at
    `/admin/security/oauth-apps`, and the sync is still recorded as
    `organization.security.oauth_apps.sync.create`.
- **"Last sign-in" has one name, `last_sign_in_at`** (the shared vocabulary).
  The value and its meaning do not change; only the field and column names do.
  A script that reads one of these replies needs the new name:
  - `GET /api/v1/organization/users/export` (JSON and CSV source rows):
    `last_login` is now `last_sign_in_at`. The CSV column header is unchanged.
  - `GET /api/v1/organization/admins`: `last_login` is now `last_sign_in_at`.
  - `GET /api/v1/login-activity/map`: each country's `lastLogin` is now
    `last_sign_in_at`.
  - `GET /api/v1/organization/security/2fa-status`: each user's `lastLogin` is now
    `last_sign_in_at`.
  - The `google` block of `GET /api/v1/organization/users/details` and
    `GET /api/v1/organization/users/{id}`, and `GET /api/v1/organization/users/google-only`:
    `last_login_at` is now `last_sign_in_at`.
  - Database: the `login_activity_by_country` view's `last_login` column is now
    `last_sign_in_at`.
  - Browser: the Users list column id changed from `lastLogin` to
    `last_sign_in_at`, so a column hidden through "Edit Columns" before the
    upgrade shows again once.

- **The last older reply bodies answer the core shapes**: the signature asset
  proxy (`/a/_health`, `/a/{token}`), the error every route falls back to, the
  setup check on `/api/v1`, and the rate limits. Statuses do not change. The
  MTP surface (`/api/v1/mtp/*`) keeps its bodies, with fixed text in place of
  the error's own.
  - `GET /a/_health` answers `{ "data": { "service", "cache" } }`. An asset
    refusal is `{ "error": { "code", "message" } }`: `not_found` (404),
    `forbidden` (403), `unavailable` (503), `internal_error` (500) and
    `rate_limited` (429, seconds to wait in `details.retry_after` and the
    `Retry-After` header). A served image is unchanged.
  - Every rate limit (the app-wide limit, the password-change limit and the
    sign-in limits) answers 429 `{ "error": { "code": "rate_limited",
    "message" } }`. The code was `RATE_LIMIT_EXCEEDED` on the password-change
    and sign-in limits. The sign-in page now shows the limit's message.
  - Before setup is finished, `/api/v1` answers 503 `setup_required`, with
    `details.setup_url`; a failed setup check is 500 `internal_error`.
  - The error every route falls back to answers `invalid_json` (400, a body
    that is not JSON), `payload_too_large` (413), or the usual code for its
    status, always with fixed text. It no longer sends the error's message,
    a stack trace or `requestId`: the request id is in the `X-Request-ID`
    header.
  - The OpenAPI document's shared `Error` schema is core's error shape, and
    `SuccessResponse` and the new `ListResponse` describe `{ "data" }` and
    `{ "data", "next_cursor" }`.
  - In the front end, `api()` no longer reads an older `{ "success": false }`
    body: a reply without `data` is refused as `bad_reply`.
  - `/health` and `/api/t/health` are probes and keep their bodies.

- **Security, security events, modules, MCP, Mail Search and help answer the core reply shapes**:
  `/api/v1/organization/security/*`, `/api/v1/organization/security-events/*`,
  `/api/v1/modules/*`, `/api/v1/mcp/*`, `/api/v1/email-security/*` and
  `/api/v1/help/*`. Statuses and who is refused do not change, except that an
  id that is not a UUID is now 400 `invalid_id` on
  `PATCH /organization/security-events/{id}/acknowledge` and
  `GET /modules/{id}` (both were 500) and on
  `/email-security/searches/{id}` and its `/trash` and `/restore` (were 404),
  and list paging (below).
  - One item, a report or a write answers `{ "data": ... }`; `success`, the
    top-level `message` and MCP's `meta` are gone. The 2FA reports, the app
    register summary, help articles and search, and the MCP description stay
    one object inside `data`. Revoking an app from everyone answers
    `{ "data": { "complete", "revoked_count", "failed_count", "not_revoked" } }`,
    where `not_revoked` lists the people who still hold it; the reasons stay in
    the audit log. A token sync answers its counts with `complete`. The
    module sync answers its counts in `data` with `success`; when it did not
    finish, `error` is a fixed sentence and the module's sync status keeps the
    reason. The connection test answers `{ "data": { "connected": true,
    "details" } }`, or 400 `connection_failed` with Helios's explanation.
  - A refusal is `{ "error": { "code", "message", "details"? } }`:
    `validation_failed` (missing fields named in `details.fields`, never their
    values), `invalid_id`, `not_found`, `not_configured` (Google Workspace not
    connected, for the token sync and the module sync), `already_enabled`,
    `already_disabled`, `connection_failed`, `audit_failed`, `revoke_failed`,
    `tool_failed` (an MCP tool whose API call was refused: the API's message,
    and its status in `details.status`), Mail Search's own codes as before, and
    `internal_error`.
  - `GET /organization/security/oauth-apps`, `/oauth-apps/{client_id}/users`,
    `/users/{email}/oauth-tokens`, `/organization/security-events`,
    `/modules`, `/modules/google-workspace/users`, `/email-security/searches`
    and `/mcp/tools` answer `{ "data": [...], "next_cursor" }`
    and take `limit` (1 to 500) and `cursor` instead of `offset`.
    `/mcp/resources` answers in the same shape as one fixed page. The default
    page is 100, 50 for connected apps, 25 for Mail Search and 500 for MCP
    tools. Rows that sort the same keep one order between pages. A `limit`
    outside 1 to 500, or a cursor this server did not issue, is now 400
    (before, it was ignored). The totals that came with some lists
    (`summary` and `pagination` on connected apps, `unacknowledgedCount` on
    security events, `total` on synced users and MCP tools) are gone; read the
    list to its end, or read `?acknowledged=false` for the unacknowledged
    events. A person's tokens are the list itself (they were in
    `data.tokens`).
  - The help search `limit` is a whole number up to 20 (default 5).
  - A server error answers fixed text. These routes no longer include what
    the database or Google said, and no longer write those details to the
    server log.
  - The OAuth Apps, Security Events, Mail Search and app register screens, the
    help panel and the person panel's security tab now say when a read failed
    or was refused, instead of showing an empty list, zero counts or a
    connected state. OAuth Apps counts every app, not only the first page.
    The console's `get 2fa` reads the person's enrolment (it always said
    "No").
- **Labels, custom fields, the dashboard, training and the AI assistant answer
  the core reply shapes**: `/api/v1/organization/labels/*`,
  `/api/v1/organization/custom-fields/*`, `/api/v1/dashboard/*`,
  `/api/v1/training/*` and `/api/v1/ai/*`. Statuses and who is refused do not
  change, except that an id that is not a UUID is now 400 `invalid_id` (it was
  500) on `/organization/custom-fields/user/{user_id}` (GET and PUT),
  `/training/content/{id}` (GET, PUT, DELETE, and its `/questions` and
  `/stats`), `/training/questions/{id}` (PUT, DELETE),
  `/training/progress/{content_id}/*` and `/training/users/{user_id}/summary`,
  and list paging (below). The id is checked after the permission, so a
  person without it is still refused first.
  - One item or a write answers `{ "data": ... }`; `success`, `meta` and the
    top-level `message` are gone. Saving or resetting labels answers the
    labels. Deleting training content or a question answers
    `{ "data": { "deleted": true, "id" } }`, and a custom field definition
    `{ "data": { "deleted": true, "field_key" } }`. Saving the dashboard
    layout or the AI configuration answers `{ "data": { "updated": true } }`.
    `GET /ai/status` answers `available: false` when nothing is configured
    (the field was missing).
  - A refusal is `{ "error": { "code", "message", "details"? } }`:
    `validation_failed` (the field in `details.fields`), `invalid_id`,
    `not_found`, `no_organization`, `no_user`, `forbidden` (the permission in
    `details.permission`), and `internal_error`. The assistant's chat adds
    `not_configured` (500, as before), `rate_limited` (429) and
    `upstream_unreachable` (502); model discovery adds `upstream_unreachable`
    and `upstream_error` (502).
  - Lists answer `{ "data": [...], "next_cursor" }` and take `limit` (1 to
    500) and `cursor`: `GET /organization/labels/available-entities`,
    `/organization/custom-fields/definitions` (and `/category/{category}`),
    `/organization/custom-fields/signature-fields` and `/available-defaults`,
    `/dashboard/activity` (default 10, as before) and `/dashboard/alerts`,
    `/training/content` (default 50, as before; `offset` and `total` are
    gone), `/training/content/{id}/questions`, `/training/my-progress` and
    `/ai/models`. The default page is otherwise 100. Rows that sort the same
    keep one order between pages. A `limit` outside 1 to 500, or a cursor this
    server did not issue, is 400 (before, it was ignored).
    `/training/my-progress` is now the person's own assignments, each with
    the item's description, link and "required" flag; its `summary` is gone
    (read `/training/users/{your id}/summary`). `/ai/models` is the model
    list; the `endpoint` it echoed is gone. Dashboard stats, the dashboard
    layout, label maps and AI usage figures stay one reply.
  - A server error answers fixed text. These routes, and the assistant's tool
    calls, no longer include what the database or the model server said, and
    no longer write those details to the server log.
  - Screens: the Training Content page and the AI Assistant settings now say
    when their data could not be read (before, an empty list or a blank
    form), and say why a save, delete or stats read was refused. The
    onboarding portal now shows the person's training (it read a key the
    reply never had), starts and completes it by the training item, and
    shows no percentage or "All Done!" when tasks or training could not be
    read.
- **Signatures, media and tracking: follow-up fixes.**
  - A campaign change that the campaign's state or fields do not allow now
    answers 400 or 409 with a code instead of 500: `validation_failed` (an end
    date before the start, or a template not in the organization; `details`
    names the field), `invalid_status` (for example launching a finished
    campaign), `campaign_active` (delete an active campaign: cancel it first),
    `campaign_ended` (resume a campaign whose end date has passed) and
    `assignment_exists`. A 500 now means a real failure only.
  - `DELETE /api/v1/signatures/campaigns/{id}/assignments/{assignmentId}`
    removes the assignment only when it belongs to that campaign; otherwise
    404.
  - A signature, campaign, assignment, template or person id in a path that is
    not a UUID answers 400 `invalid_id` (before, 500), and so does a `folderId`
    that is not a UUID on the media file list and upload.
  - `GET /api/v1/signatures/v2/assignments/targets` is removed (it was never
    reachable); `GET /api/v1/signatures/v2/assignments/targets/{type}` stays.
  - Why a person's signature was not synced is now one of a few fixed
    sentences, in the deployment list, the person panel and the `sync_failed`
    refusal. A reason stored by an earlier build is shown as "The signature
    could not be synced."; the next sync replaces it.
  - `POST /api/v1/signatures/sync/retry` now queues everyone whose last sync
    failed or ended in error, however many (before, the first 1000 marked
    failed, and none in error).
  - Email tracking figures that cannot be read answer 500 and the screen says
    so; before, a failed read showed zeros.
  - With no media storage set up, the first upload (from Media Files, the
    asset picker or a campaign banner) sets up MinIO when it is available, as
    opening Media Files does; before, it answered 409 until Media Files was
    opened. Google Drive set up without an assets location still answers 409.
  - An upload into a folder that is not in the media storage location answers
    409 `folder_outside_storage`; nothing is stored. Creating a folder on
    Google Drive storage works again (it answered 500).
  - Every `/a/` answer, including the health check and the rate limit's 429,
    carries the asset headers.
  - In the campaign editor, pressing Save or Launch again after a failed step
    updates the campaign already created instead of creating a second one.
- **Automation, bulk operations, group scenarios and data quality answer the core reply shapes**:
  `/api/v1/automation/*`, `/api/v1/bulk/*`, `/api/v1/group-scenarios/*` and
  `/api/v1/organization/data-quality/*`. Statuses and who is refused do not
  change, except that an id that is not a UUID is now 400 `invalid_id` (it
  was 500) on `/automation/conditions/{id}` (and its `/usage`),
  `/automation/rules/{id}` (and its `/test`), `/automation/user-facts/{userId}`,
  `/bulk/status/{id}` and `/bulk/templates/{id}`, and list paging (below).
  - One item or a write answers `{ "data": ... }`; `success` and the
    top-level `message` are gone. A single condition, rule, validation result
    or set of facts is `data` itself (it was wrapped, as in
    `data.condition`); creating or updating a condition or rule answers
    `{ "data": { "condition" | "rule", "validation" } }`. Deleting a
    condition, rule or bulk template answers `{ "data": { "deleted": true,
    "id" } }`; deleting a group scenario still answers 204.
  - A refusal is `{ "error": { "code", "message", "details"? } }`:
    `validation_failed` (the field in `details.fields`, never the value),
    `invalid_id`, `not_found`, `already_exists` (a condition or rule name in
    use), `in_use` (a condition a rule still uses), `csv_invalid` (a file that
    could not be read as CSV, its problems in `details.errors`),
    `not_implemented` (resolving a cost centre orphan) and `internal_error`.
    Group scenario codes are now lower case: `VALIDATION_ERROR` is
    `validation_failed` (the problems in `details.fields`), and the others
    keep their words (`SETTINGS_SCOPE_NOT_AUTHORISED` is
    `settings_scope_not_authorised`). The scenarios flag being off answers
    404 `not_found`.
  - `POST /bulk/upload` answers `{ "data": { "valid", "rows", "errors",
    "meta", "headers" } }` (was `success`, `data`, `errors`, `meta`), still
    200 whether or not every row passed. `POST /bulk/sync/users` answers
    its counts and results inside `data`. Creating a group from a scenario
    still answers 201 when Google's read-back matched and 207 when it did
    not; the 207 body is `{ "data": ... }` with `outcome` `partial` or
    `mismatch` (it had a top-level `error`).
  - `GET /automation/conditions`, `/automation/conditions/{id}/usage`,
    `/automation/rules`, `/bulk/history`, `/bulk/templates`,
    `/group-scenarios` and `/organization/data-quality/orphans` answer
    `{ "data": [...], "next_cursor" }` and take `limit` (1 to 500) and
    `cursor`. The default page is 100, and 50 for `/bulk/history` (as
    before). Bulk templates were not paged before. Rows that sort the same
    keep one order between pages. A `limit` outside 1 to 500, or a cursor this
    server did not issue, is now 400 (before, it was ignored). The fact
    catalogue (`GET /automation/facts`) is one reply, not a list.
  - A server error answers fixed text. These routes no longer include what
    the database or Google said, and no longer write those details to the
    server log. Bulk operations and data quality refusals for a submitted
    field no longer repeat the submitted value.
  - The Rules Engine page now says when its conditions or rules could not be
    read (before, it showed an empty list), and says when turning a rule on
    or off was refused.

- **Media library: unused routes removed, and `/a/` serves only images from
  the assets location.**
  - Removed (no screen called them): `POST /api/v1/media-files` (register a
    file by its storage path), `GET` and `PUT /api/v1/media-files/{id}`,
    `PUT /api/v1/media-files/settings`, `DELETE /api/v1/media-files/folders/{id}`,
    `GET /api/v1/tracking/my-stats/summary` and
    `GET /api/v1/admin/tracking/user/{id}/stats`. Each now answers 404. Files
    are added with `POST /api/v1/media-files/upload`. `GET /media-files/settings`
    now needs only `settings:read` (before, `signatures:read` was also checked).
  - `/a/{token}` serves PNG, JPEG, GIF and WebP only, and decides the type
    from the file itself, not from the stored type. Anything else answers 404.
    SVG and icon files are no longer accepted for upload or served; the
    default upload list is PNG, JPEG, GIF and WebP, and an upload is checked
    against its content as well as its declared type.
  - `/a/{token}` serves a file only from the assets location: for Google
    Drive, the Helios Assets Shared Drive or the assets root folder (checked
    against Drive before the file is read); for MinIO, the media uploads in
    the public bucket. Every answer carries `X-Content-Type-Options: nosniff`
    and a restrictive `Content-Security-Policy`; images also carry
    `Content-Disposition: inline`.
  - Google Drive uploads made without a folder now go to the Helios Assets
    Shared Drive. Before, such an upload could land in the connected admin's
    own My Drive, and its link now answers 404. To restore one, move the file
    (do not copy it) into the Helios Assets Shared Drive in Google Drive.
  - An upload is refused with 409 `not_configured` until media storage is set
    up (Media Files, storage setup): Google Drive needs the Helios Assets
    Shared Drive or an assets root folder, MinIO needs its setup finished.
    Nothing is stored. Before, such an upload was stored where its link never
    worked.
  - A MinIO upload's stored name now ends in `.png`, `.jpg`, `.gif` or `.webp`,
    from the file's type, not from the uploaded file name. Earlier MinIO
    uploads took that ending from the file name (the text after its last dot,
    or the whole name when it had no dot); where it held a space or a
    character other than a plain letter, digit, hyphen or underscore, `/a/`
    no longer serves the file and its link answers 404. Upload such a file again and use the new link.
  - Uploads now record who made them (`createdBy`); before, it was always empty.
  - The asset cache starts empty after the upgrade (new key prefix); the first
    request for each image reads it from storage again.
- **A domain change that would leave no administrator able to sign in is
  refused.** `PUT /api/v1/organization/settings` answers 409
  `would_lock_out_admins` when, with the new domain, no active owner or
  administrator could sign in: each one signs in with Google and has no Google
  Workspace address on the new domain (Google sign-in admits only the
  organization's domain). Give an owner or administrator a password first, or
  check the domain. A personal email service (`gmail.com`, `outlook.com`,
  `yahoo.com`, `icloud.com`, `proton.me` and the others in core's list) is
  refused as the organization's domain with 400 `validation_failed`; a name
  with non-Latin letters is entered in its `xn--` form. Only the Google
  sign-in rule Helios added for the old domain is replaced; a rule an
  administrator made for it stays. Two saves at the same moment now run one
  after the other; a save whose domain was changed by another save in between
  is 409 `conflict`. People already signed in under the old domain stay signed
  in until their session ends or is ended; new Google sign-ins from the old
  domain are refused at once.
- **The media library and email tracking API answer in the `@obilabs/core`
  shapes**: `/api/v1/media-files/*`, `/api/v1/tracking/my-stats*`,
  `/api/v1/admin/tracking/*` and `/api/v1/settings/tracking`. Statuses and
  who is refused do not change, except for list paging (below). The public
  addresses in sent mail, the asset links under `/a/` and the tracking pixel
  under `/api/t/`, do not change at all.
  - One item or a write answers `{ "data": ... }`; `success` and the
    top-level `message` are gone. A refusal is `{ "error": { "code",
    "message", "details"? } }`: `forbidden`, `validation_failed` (the field
    in `details.fields`, never the value), `not_found`, `file_type_not_allowed`
    (`details.allowed_types`), `file_too_large` (`details.max_size_mb`),
    `folder_exists`, `folder_not_empty` (`details.contains` is `subfolders` or
    `assets`) and `internal_error`. The tracking settings code
    `VALIDATION_ERROR` is now `validation_failed`, and `INTERNAL_ERROR` is
    `internal_error`.
  - Deleting a file or a folder answers `{ "data": { "deleted": true, "id" } }`.
    Registering or uploading a file and creating a folder still answer 201.
    `GET /media-files/folders` answers the whole folder tree as `{ "data": [...] }`.
  - `GET /media-files`, `/tracking/my-stats/daily`,
    `/admin/tracking/peak-hours` and `/admin/tracking/inactive-users` answer
    `{ "data": [...], "next_cursor" }` and take `limit` (1 to 500, default
    100) and `cursor`. On `/media-files`, `offset` and the totals are gone,
    and the default page is 100 files (it was 50). Inactive people are no
    longer cut at 50. A `limit` outside 1 to 500, or a cursor this server
    did not issue, is now 400 (before, it was ignored).
  - A server error answers fixed text. A failed upload, settings save or
    storage setup no longer includes what storage, Google or the database
    said, and these routes no longer write those details to the server log.
  - The Media Files page now creates a new folder inside the selected folder
    (before, every new folder was made at the top).
- **The organization's domain is checked when it is changed.** `PUT
  /api/v1/organization/settings` accepts `domain` only as a plain domain name
  (`example.com`): it is trimmed and lower-cased, and an address, a link
  (`https://...` or a path) or anything else that is not a domain name is 400
  `validation_failed` with `domain` in `details.fields`. A change is recorded
  in the audit log (`settings.organization_domain.update`, old and new value).
  Google sign-in matches the organization's domain, so a change now also
  replaces the Google sign-in rule: the old domain's rule is removed and the
  new domain's is added in the same save (before, the old rule stayed and the
  new one waited for a restart). Saving the same domain again changes nothing.
- **Google Workspace setup needs the admin email.** `POST
  /api/v1/google-workspace/setup` without `adminEmail` is 400
  `validation_failed`; Helios no longer stores a guessed `admin@<domain>`.
  With no admin saved, Vault preservation and the directory read fail as not
  configured instead of acting as a guessed address.
- **A refused email-settings request is in the audit log.** `GET` and `POST
  /api/v1/organization/users/{id}/email-settings` refused because the
  person's address is outside the workspace's domains, empty or malformed
  (403 `impersonation_refused`), or because Google Workspace is not
  configured (409 `not_configured`), now write one audit row
  (`settings.email.read` or `settings.email.update`, outcome blocked or
  failure) with the person as the target.
- **The signatures API answers in the `@obilabs/core` shapes**:
  `/api/v1/signatures/*`, including `/signatures/v2/assignments/*`,
  `/signatures/sync/*` and `/signatures/campaigns/*`. Statuses and who is
  refused do not change, except for list paging (below). Media files and
  email tracking follow in the entry above.
  - One item or a write answers `{ "data": ... }`; `success`, the top-level
    `message` and `pagination` are gone. A refusal is `{ "error": { "code",
    "message", "details"? } }`: `unauthorized` (a session with no
    organization), `forbidden`, `validation_failed` (the field in
    `details.fields`, never the value), `not_found`, `name_taken` (a template
    name already used), `template_in_use` (`details.usage_count`),
    `template_in_campaign` (`details.campaign_count`), `sync_failed` (one
    person's signature was not deployed; `details` names the person and the
    status), `not_deleted` and `internal_error`.
  - Deletes answer `{ "data": { "deleted": true, "id" } }`. Creating a
    template, a first template assignment, an assignment rule, a campaign or
    a campaign assignment still answers 201 with the row.
  - `POST /signatures/campaigns/{id}/launch` answers `{ "data": { "campaign",
    "queuedUsers" } }`; pause, resume and cancel answer the campaign.
    `GET /signatures/v2/assignments/user/{id}/effective` and
    `GET /signatures/sync/users/{id}` answer `{ "data": null }` when there is
    nothing yet. Deploy and retry answer the counts only.
  - `GET /signatures/templates`, `/signatures/merge-fields/list`,
    `/signatures/assignments`, `/signatures/v2/assignments`,
    `/signatures/v2/assignments/effective/all`,
    `/signatures/v2/assignments/targets/{type}`, `/signatures/sync/users`,
    `/signatures/campaigns`, and a campaign's `assignments`,
    `affected-users`, `opens-by-day` and `geo-distribution` answer
    `{ "data": [...], "next_cursor" }` and take `limit` (1 to 500, default
    100) and `cursor`. `page` and `per_page` are gone, and so are the totals.
    A `limit` outside 1 to 500, or a cursor this server did not issue, is now
    400 (before, it was ignored).
  - A server error answers fixed text. It no longer includes what Google or
    the database said, and those details are no longer written to the server
    log. A campaign change its state does not allow is still 500; its message
    now says what to check (for example, only a draft or scheduled campaign
    can be launched).
- **Google Workspace calls act as the admin saved in settings.**
  `GET /api/v1/google-workspace/users` is removed: no screen used it. Helios'
  synced copy is at `/cached-users/{org}`; a live read goes through the
  Google proxy
  (`/api/v1/google/admin/directory/v1/users?customer=my_customer`).
  `POST /api/v1/google-workspace/test-connection` accepts `adminEmail` only
  in one of the workspace's verified domains; any other is 403
  `impersonation_refused` (the code the Google proxy uses), and nothing is
  sent to Google. With no admin email or domain saved it is 409
  `not_configured`; Helios no longer guesses `admin@<domain>`.
  `GET /api/v1/google-workspace/calendar/acl/{org}/{id}` is removed: no
  screen used it. Read a calendar's sharing through the Google proxy
  (`/api/v1/google/calendar/v3/calendars/{id}/acl`).
- **Mail delegation checks the mailbox's domain.** `POST` and `DELETE
  /api/v1/organization/delegations` accept a `mailbox` only in one of the
  workspace's verified domains; any other is 403 `impersonation_refused` and
  nothing is sent to Google. An added `delegateEmail` outside those domains
  is 400 `delegate_outside_workspace` (Gmail would refuse it anyway); in
  `POST /api/v1/organization/users/{id}/email-settings` such a delegate is
  reported as failed in `results.delegatesAdded` without asking Google.
  Removing a delegate is not checked. A workspace's domains are the primary
  domain plus those Google lists as verified (a domain added but not yet
  verified in Google Admin does not count), read again when Google Workspace
  is set up or disconnected.
- **Acting as one person in Google Workspace checks that person's domain.**
  Every change or read Helios makes as a person (email forwarding, vacation
  replies, mail delegates, signatures, offboarding mail steps, Drive transfer
  and sharing clean-up, mail search, calendar clean-up) now requires the
  person's address to be in one of the workspace's verified domains, or to
  be the saved admin. Any other address is refused before anything is sent
  to Google. `GET` and `POST /api/v1/organization/users/{id}/email-settings`
  answer 403 `impersonation_refused` for such a person (409 `not_configured`
  when Google Workspace is not set up); elsewhere the person's item is
  reported as failed. An address with more than one `@` is refused. When
  Google cannot list the workspace's domains, only the primary domain counts
  for 30 seconds before Helios asks again (was 10 minutes).
- **The `organization_domains` table is removed.** Nothing wrote to it.
  Sign in with Google accepts a hosted domain only when it is the
  organization's domain (`organizations.domain`), and only that domain gets
  the Google sign-in rule. People on a workspace's secondary domain did not
  sign in with Google before this change either.
- **The Microsoft 365 API, the licence overview and workspaces answer in the
  `@obilabs/core` shapes**: `/api/v1/microsoft/*`,
  `/api/v1/organization/licenses/*`, `/api/v1/organization/workspaces/*`, and
  the Microsoft Graph proxy's own refusals (`/api/v1/microsoft/graph/*`).
  Statuses and who is refused do not change, except for list paging (below).
  - One item or a write answers `{ "data": ... }`; `success`, `meta` and the
    top-level `message` are gone. A refusal is `{ "error": { "code",
    "message", "details"? } }`: `no_organization`, `validation_failed` (the
    field in `details.fields`, never the value), `not_configured`,
    `connection_failed` (Microsoft refused the credentials; the reason for
    people in `message`), `group_not_manageable`, `not_found` and
    `internal_error`. The old upper-case codes (`VALIDATION_ERROR`,
    `NOT_FOUND`, `INTERNAL_ERROR`, `UNAUTHORIZED`) are gone.
  - `POST /microsoft/test` answers `{ "data": { "message", "details" } }`;
    `POST /microsoft/connect` `{ "data": { "connected": true, "details" } }`;
    `POST /microsoft/sync` `{ "data": { "started": true } }` (the sync still
    runs in the background); `DELETE /microsoft/disconnect` `{ "data": {
    "disconnected": true } }`.
  - Group and licence writes answer what changed: `{ "data": { "updated" |
    "deleted": true, "id" } }`, `{ "data": { "added" | "removed": true,
    "groupId", "userId" } }`, `{ "data": { "assigned": true, "userId",
    "skuIds" } }`, `{ "data": { "removed": true, "userId", "skuId" } }`.
    Creating a group still answers 200 with the group Microsoft created.
    Adding a workspace member answers `{ "data": { "added": true,
    "workspaceId", "userId", "role" } }`; creating a workspace is still 201.
  - `GET /microsoft/users`, `/microsoft/groups`, `/microsoft/licenses`,
    `/microsoft/users/{id}/licenses`,
    `/organization/licenses/{productId}/{skuId}/users` and
    `GET /organization/workspaces` answer `{ "data": [...], "next_cursor" }`
    and take `limit` (1 to 500, default 100) and `cursor`. The licence users
    reply no longer repeats `productId`, `skuId` and `count`. A `limit`
    outside 1 to 500, or a cursor this server did not issue, is now 400
    (before, it was ignored).
  - `GET /organization/licenses` stays one object, `{ "data": { "licenses",
    "summary" } }`; a group (`GET /microsoft/groups/{id}`) and a workspace
    (`GET /organization/workspaces/{id}`) keep their members inside `data`.
  - A server error answers fixed text. It no longer includes what Microsoft,
    Google or the database said (for example "Failed to create group: ..."),
    and those details are no longer written to the server log either.
  - The Microsoft Graph proxy's refusals: `not_configured` (400),
    `system_group` (409), `refused_shape` (400). Microsoft's own answers,
    including its errors, still pass through as Microsoft sent them. When
    Microsoft sent nothing (for example the token request failed), the proxy
    answers in the core shape with fixed text instead of the caught error's
    text.

- **The Google Workspace API answers in the `@obilabs/core` shapes**:
  `/api/v1/google-workspace/*`, `/api/v1/settings/google-sign-in`,
  `/api/v1/external-sharing/*`, `/api/v1/organization/relay/*`, and the
  Google API proxy's own refusals (`/api/v1/google/*`). Statuses and who is
  refused do not change, except for list paging (below).
  - One item or a write answers `{ "data": ... }`; `success` and the
    top-level `message` are gone. A refusal is `{ "error": { "code",
    "message", "details"? } }`, for example `validation_failed` (field names
    in `details.fields`, never the values), `no_organization`,
    `organization_mismatch`, `organization_not_found`, `setup_failed`,
    `fields_required`, `not_configured`, `not_connected`, `sync_failed`,
    `system_group`, `google_refused`, `file_required`,
    `invalid_client_file`, `scan_failed`, `invalid_risk_level`,
    `lookup_failed`, `revoke_failed` and `too_many_shares`.
  - A Google Workspace result keeps the status it had: 409
    `not_configured`, 404 `not_found`, 400 `invalid_request`, otherwise 502
    `upstream_error`. The message is the explanation written for people
    (the connection tests no longer send the raw cause beside it).
  - `POST /google-workspace/sync-now` answers `{ "data": { "message",
    "stats" } }`, or 502 `sync_failed` naming the cause, as before.
    Disable, enable and disconnect answer `{ "data": { "disabled" |
    "enabled" | "disconnected": true, ... } }`. `GET
    /google-workspace/delegation-info` moved its fields into `data`.
  - `GET /google-workspace/cached-users/{org}`, `/org-units/{org}`,
    `/groups/{org}`, `/groups/{id}/members`, `/resources/buildings/{org}`,
    `/resources/calendars/{org}` and
    `GET /organization/relay/rules` answer `{ "data": [...], "next_cursor" }`
    and take `limit` (1 to 500, default 100) and `cursor`. `count` and the
    wrapping objects (`users`, `orgUnits`, `groups`, `members`, `buildings`,
    `resources`) are gone. A `limit` outside 1 to 500, or a cursor
    this server did not issue, is now 400 (before, it was ignored).
  - External sharing: scan answers `{ "data": { "shares", "summary" } }`,
    summary `{ "data": <summary> }`, a risk level `{ "data": { "shares",
    "truncated", "accountsNotScanned" } }` (one scan's findings, not a paged
    list; `count` is gone), a revoke `{ "data": { "revoked": true, "fileId",
    "permissionId" } }`. A bulk revoke is still always 200: `{ "data": {
    "succeeded", "successCount", "failureCount", "results" } }`.
  - The Google proxy's refusals: `relay_denied` (403, the reason in
    `details.reason`), `not_configured` (400), `impersonation_refused` (403),
    `system_group` (409), `refused_shape` (400). Google's own answers,
    including its errors, still pass through as Google sent them. When Google
    sent nothing (for example the token request failed), the proxy answers
    in the core shape with fixed text instead of the caught error's text.
  - A server error no longer echoes anything caught; it is logged.

- **A person's media follows their profile settings**:
  `GET /api/v1/people/{id}/media/{type}` answers only for an active person
  in your organization, and a voice or video intro only when that person's
  visibility setting for it lets you see it (the same rule that sets
  `hasVoiceIntro` and `hasVideoIntro` on their profile; you always see your
  own). Otherwise it is 404 `not_found`, as when there is no media. An id
  that is not a UUID is 400 `invalid_id` there and on
  `/organization/users/{id}/direct-reports` (before, 404 and 500).
  `PUT /api/v1/me/fun-facts/reorder` is removed: no screen used it, and
  `PUT /me/fun-facts/{id}` answered its requests.

- **My Profile, the People directory and the org chart answer in the
  `@obilabs/core` shapes**: `/api/v1/me/*`, `/api/v1/people/*`,
  `/api/v1/organization/org-chart`, `/organization/users/{id}/manager` and
  `/organization/users/{id}/direct-reports`. Statuses and who is refused do
  not change, except for list paging (below); who may see what is unchanged
  (the org chart and direct reports are still open to every signed-in
  account, /me and /people to employees, setting a manager needs
  `people:write`).
  - One item or a write answers `{ "data": ... }`; `success` and the
    top-level `message` are gone. A profile save and a privacy save
    answer `{ "data": { "updated": true } }`; a delete
    answers `{ "data": { "deleted": true, "id" } }` (media: `mediaType`).
    A refusal is `{ "error": { "code", "message", "details"? } }`, for
    example `no_fields`, `validation_failed` (field names in
    `details.fields`), `fields_required`, `already_exists`,
    `invalid_media_type`, `file_required`, `invalid_media`, `upload_failed`,
    `invalid_view_preference`, `invalid_settings`, `query_too_short`,
    `topic_too_short`, `invalid_id`, `no_organization`, `invalid_person`,
    `reports_to_loop` and `own_manager`.
  - `GET /people`, `/people/search`, `/people/new`, `/people/by-skill/{topic}`,
    `/me/groups` and `/organization/users/{id}/direct-reports` answer
    `{ "data": [...], "next_cursor" }` and take `limit` and `cursor` (the
    directory defaults to 20, search, new joiners and by skill to 10, the
    others to 100; at most 500). `offset`, `pagination` and `total` are gone,
    so the People page shows how many are loaded and a "Load More" button.
    A `limit` outside 1 to 500, or not a number, is now 400 (before, a
    non-number was a 500 and there was no upper bound).
  - `GET /people/by-skill/{topic}` lists each person once, at their best
    matching level (its old query, `SELECT DISTINCT` ordered by an
    expression outside the select list, is one Postgres refuses).
  - A server error no longer echoes the database's text, and a failed media
    upload no longer echoes the storage service's error (still 400, now
    `upload_failed` with fixed text); both are logged.

- **The sign-in and self-service API answers in the `@obilabs/core` shapes**:
  `/api/v1/auth/verify-setup-token`, `/auth/setup-password`, `/auth/methods`,
  `/auth/two-factor/status`, `/user/me`, `/user/change-password`,
  `/user/password-status`, `/user-preferences`, `/initial-passwords` and
  `/login-activity`. Statuses and who is refused do not change, except for
  list paging (below). Cookies, the forced-password-change header and the
  attempt limits are unchanged.
  - One item or a write answers `{ "data": ... }`; `success` and the
    top-level `message` are gone. A refusal is `{ "error": { "code",
    "message", "details"? } }` with a stable code, for example
    `invalid_token`, `token_required`, `validation_failed` (field names in
    `details.fields`), `google_sign_in_account`, `google_refused_password`,
    `wrong_password`, `same_password`, `password_too_short`,
    `own_password_only`, `fields_required`, `password_cleared`,
    `no_organization`, `invalid_preferences` and `invalid_widgets`.
  - The 2FA status is `{ "data": { "enabled" } }` (it was a top-level
    `enabled`). A password change is `{ "data": { "signedOut": true,
    "message" } }`. A login sync is `{ "data": { "succeeded", "fetched",
    "stored", "errors", "unread", ... } }`, still 200 when Google refused;
    the audit log reads `succeeded: false` as a failure.
  - `GET /login-activity` and `GET /initial-passwords` answer
    `{ "data": [...], "next_cursor" }` and take `limit` and `cursor`
    (login activity defaults to 50, initial passwords to 100; at most 500);
    `offset` and `total` are gone. A `limit` outside 1 to 500, or not a
    number, is now 400 (on login activity it was a 500).
  - A server error no longer echoes the database's text (initial passwords
    and preferences did); it is logged.

- **The rest of the lifecycle API answers in the `@obilabs/core` shapes**:
  `POST /api/v1/lifecycle/onboard` and `/offboard`, `/scheduled-actions`,
  `/logs`, `/actions/{id}/summary`, `/tasks` and `/dashboard...`. Statuses and
  who is refused do not change, except for list paging and the status filter
  (below), and one refusal: a session with no organization is now refused 401
  on `GET`, `PUT`, `DELETE /scheduled-actions/{id}`, its `/approve` and
  `/reject`, and `GET /actions/{id}/summary`, like every other lifecycle
  route. The logs and the summary of an action are read within the session's
  organization only.
  - A run answers `{ "data": { "succeeded", "steps_completed", "steps_failed",
    "steps_skipped", "errors", ... } }`: 200 (offboard) or 201 (onboard) when
    every step went, 207 when any did not or the run was refused before its
    first step, as before. `success` and the top-level `errors` are gone; the
    reasons are `data.errors`. A scheduled run answers the scheduled action
    (201, no `message`). The audit log reads the new body, so a 207 is still
    recorded as a failure or partial.
  - Lists answer `{ "data": [...], "next_cursor" }` and take `limit` and
    `cursor` instead of `offset`; `total` is gone. Defaults: scheduled
    actions, logs and tasks 50, recent errors 10, team onboardings 20,
    actions awaiting approval and overdue tasks 100. A `limit` outside 1 to
    500, or not a number, is now 400 (it was accepted, or a 500).
  - Steps on a scheduled action or task answer the item alone (no
    `message`). One that is in the wrong state is `invalid_state` with
    `details.status`, and a task removed meanwhile is `task_not_found`, both
    with the statuses they had (400; changing a scheduled action that is no
    longer pending stays 500).
  - Dashboards answer `{ "data": {...} }` with the objects they had.
  - A server error no longer echoes the database's text; it is logged.
- **The lifecycle request list takes several statuses**, as a comma list
  (`status=approved,in_progress`) or repeated. The Active and Completed tabs
  of the Requests page sent a comma list, which matched no request. The
  request list and `GET /lifecycle/tasks/my` refuse a status that is not one
  of theirs with 400 `invalid_status` (it matched nothing, and on the request
  list a comma list was one unknown value).
- **The training records read (`GET /api/v1/training/v1/records`) treats a
  `limit` or `offset` that is not a whole number as absent** (limit 100, at
  most 500; offset 0). Such a value used to fail the read with 500
  `read_failed`.
- **Updating a lifecycle request takes only its updatable fields**
  (`PATCH /api/v1/lifecycle/requests/{id}`): `email`, `first_name`,
  `last_name`, `personal_email`, `start_date`, `end_date`, `template_id`,
  `job_title_name`, `department_id`, `reports_to_id` (named `job_title` and
  `manager_id` until the job title and reports-to renames above), `location`
  and `metadata`. Any
  other key is refused with 400 `invalid_field` (`details.fields`,
  `details.allowed`) and nothing is changed. A request's status changes only
  through approve, reject and cancel.
- **Lifecycle templates and requests answer in the `@obilabs/core` shapes**
  (`/api/v1/lifecycle/onboarding-templates`, `/offboarding-templates`,
  `/requests` and `/templates/{id}/preview-tasks`): `{ "data": ... }` for one
  item or a write, `{ "data": [...], "next_cursor" }` for a list, and
  `{ "error": { "code", "message", "details"? } }` for a refusal. Statuses
  and who is refused do not change, with two exceptions: deleting a template
  answers 204 with no body (it was 200 with a message), and a requests `limit`
  above 500 or not a number is 400 (it was accepted, or a 500).
  - Lists take `limit` (1 to 500; templates default to 100, requests to 50)
    and `cursor` (from `next_cursor`). The requests list no longer takes
    `offset` or answers `total`; `GET /lifecycle/requests/counts` has the
    counts.
  - Approve, reject and cancel answer the request alone (no `message`). A
    request that is missing or in the wrong state is 400 `request_not_found`
    or `invalid_state` (`details.status`); a bad template timeline is 400
    `invalid_timeline`.
  - A server error no longer echoes the database's text; it is logged.
- **The MTP surface is matched case-insensitively**, as Express routes it: an
  API key refusal on `/api/v1/MTP/...` keeps the MTP body, and an MTP pairing
  key there is left to the MTP middleware. A pairing key on a path that only
  begins with `mtp` (such as `/api/v1/mtpx`) is refused 403 `wrong_key_type`
  like any other path off the MTP surface.
- **Refusals that every route shares answer in the `@obilabs/core` error
  shape**, `{ "error": { "code", "message", "details"? } }`, on every route,
  including routes whose other replies have not moved yet. Statuses do not
  change, and nobody is refused who was let through before. The codes are
  stable:
  - no session, or an account that may no longer sign in: 401 `unauthorized`;
  - a missing permission (a session or an API key): 403 `forbidden`, with the
    permission in `details.permission` (it was `requiredPermission`);
  - the target rule: `owner_only`, `admin_only`, `target_refused`,
    `own_account` (403), `not_found` (404), `last_owner`, `last_admin` (409);
  - a password that must be changed: 403 `password_change_required` (it was
    `PASSWORD_CHANGE_REQUIRED`; the `X-Helios-Password-Change-Required` header
    is unchanged);
  - CSRF: 403 `csrf_failed`;
  - API keys: 400 `two_credentials`, 401 `api_key_invalid`,
    `api_key_revoked`, `api_key_expired` (`details.expires_at`), 403
    `wrong_key_type`, `outdated_permissions` (`details.outdated_permissions`,
    it was `outdatedPermissions`), `address_not_allowed`, `actor_not_allowed`,
    400 `actor_required` (`details.required_headers`);
  - the organization router's role checks: 403 `forbidden`, 400 `own_role`,
    `self_delete`, `role_not_allowed`;
  - the API proxies' administrator gate and the employee-only routes: 403
    `forbidden`.

  The old `success`, top-level `error` string, `code`, `kind` and
  `requiredPermission` fields are gone from these bodies. Scripts that read
  them should read `error.code` and `error.message`. The MTP routes
  (`/api/v1/mtp/*`) keep their published bodies.
- **One API path: `/api/v1`.** Every route was served twice, at `/api/...` and
  at `/api/v1/...`; the unversioned copy is gone and answers 404. Only the
  sign-in library (`/api/auth/*`), the tracking pixel (`/api/t/*`) and the
  signature asset proxy (`/a/*`) stay outside `/api/v1`, so links in sent
  email keep working. The Google and Microsoft Graph proxies move to
  `/api/v1/google/*` and `/api/v1/microsoft/graph/*`, and the API docs to
  `/api/v1/docs` and `/api/v1/openapi.json`. Scripts or integrations that call
  `/api/...` without `v1` must add it. The Microsoft Graph proxy still takes a
  signed-in session only and refuses an API key, now with 403; whether keys
  may use it is a later decision.
- **Departments, locations, cost centers, job titles, the audit log, feature
  flags and email settings answer in the `@obilabs/core` shapes.** A reply is
  `{ "data": ... }`, a list adds `next_cursor` and takes `limit` (1 to 500,
  100 by default) and `cursor` in place of `offset`, and an error is
  `{ "error": { "code", "message" } }`. Items carry core's snake_case fields;
  Helios's own figures (people counts, a department's Google org unit, a
  location's kind and city) moved to `GET .../details` on each list. A delete
  answers 204 with no body, as does marking an audit entry reviewed.
  `GET /api/v1/organization/feature-flags` lists features (`feature_key`,
  `is_enabled`, ...) instead of a key-to-on/off map. `GET /api/v1/settings/email`
  answers 404 until email is set up; the form's provider fields are at
  `GET /api/v1/settings/email/config`. Scripts that read these routes need
  updating; paths, methods and request bodies are unchanged.
- **Groups and API keys answer in the `@obilabs/core` shapes**, like the lists
  above. `GET /api/v1/organization/groups/:id` is the group alone; its
  members are `GET .../:id/members` (a paged list), and each member's address
  and Google role are on `GET .../:id/members/details`. A group's type, link
  and sync time are on `GET .../groups/details`, and its rule logic is
  on the group. Deleting a group, a rule or a member answers 204; adding a
  member answers 201 (200 when the person was already a member). An API key is
  core's key item (`key_type`, `scopes`, `allowed_ips`, ...); creating or
  renewing one answers 201 with the item and the full key once, revoking one
  answers 200 with the revoked key, and status, type, relay patterns and
  configuration are on `GET .../api-keys/details`.
- **API key scopes are core permission names.** Creating or changing a key
  with any other name is refused with 400 `invalid_scope`, and a stored name
  that is not a permission grants nothing. API keys made before this need to
  be re-created.
- **The person routes Helios serves itself answer in the `@obilabs/core`
  shapes.** Under `/api/v1/organization/users`: `count`, `stats`, and per
  person `status`, `reset-password`, `role`, `block`, `transfer`,
  `reassign-reports`, `email-settings` and
  `google-license` answer `{ data }` with no `success` beside it; a `message`
  they sent moves inside `data` (reset link, transfer, reassigning reports) or
  is dropped (status, block, email settings). `snapshots`, `activity` and
  `groups` are lists, `{ data, next_cursor }`, paged with `limit` (1 to 500)
  and `cursor`; their `meta` and the `offset` parameter of `activity` are gone.
  Errors are `{ error: { code, message, details? } }`: a blocked account is
  code `account_blocked`, a person with direct reports `has_direct_reports`
  (the people in `details.orphans`), a licence Google refuses
  `automatic_licensing` or `google_refused` (`details.googleStatus`), and a
  block whose Google steps failed lists them in `details.failedSteps`.
  `export` still downloads a file. Permission and target-rule refusals are
  unchanged.
- **Listing, reading, creating, changing, deleting and restoring people answer
  core's person item.** `GET /api/v1/organization/users` is a paged list,
  `{ data, next_cursor }`, with `limit` (1 to 500, 100 by default; more is a
  400) and `cursor`; its filters (`status`, `userType`, `platform`, `purpose`,
  `search`, ...) are unchanged. `GET`, `POST`, `PUT` and `DELETE
  .../users/:id` and `PATCH .../users/:id/restore` answer `{ data: person }`.
  Items carry core's snake_case fields (`first_name`, `job_title_name`,
  `reports_to_id`, `deleted_at`, ...); the camelCase fields, `success`,
  `message`, `meta`, `providerStatus`, `warnings`, `google` and `recreated`
  are gone. Helios's own fields (status, role, platforms, Google and Microsoft
  365 links, sign-in time, org unit, ...) are on `GET .../users/details`, a
  list with the same filters and paging, and on `GET .../users/:id/details`,
  which also has the alternate address and `notices`: what the latest
  create, delete or restore of that person left for the admin (a first Google
  password that can be revealed once, a Microsoft 365 sign-in name that differs
  from the address, a snapshot not taken, a restore in Helios only or from a
  snapshot), kept for a day. Google accounts that no person holds
  yet are no longer mixed into the list: they are on
  `GET .../users/google-only`. Request bodies are unchanged.
  Creating a person answers 201, or 202 when the setup email is waiting in the
  outgoing queue. When the person was saved but a step that was asked for was
  not done (a Google licence, a group, a Microsoft 365 account or licence, the
  setup email, or a change Google or Microsoft 365 refused on update), the
  reply is 502 `partially_applied` with `details.person_id` and
  `details.failed_steps` (create) or `details.warnings` (update). Google
  refusing a delete is 502 `upstream_error`; a restore Google cannot complete
  is 409 with `google_account_linked_elsewhere`, `google_state_unknown`,
  `new_google_account_needed`, `past_restore_window`, `recreate_failed` or `google_refused`, and restoring
  someone who is not deleted is 400 `not_deleted`. The `?organizationId=`
  query parameter these routes and `count`, `stats` and `export` accepted
  when the session had no organization is gone: such a request answers 401.
- **The organization and settings routes answer in the `@obilabs/core`
  shapes.** `GET /api/v1/organization/current` (signed in) and
  `PUT /api/v1/organization/settings` answer with core's organization item
  (`domain`, `timezone`, `setup_completed_at`, ...; `is_setup_complete` is
  gone, read `setup_completed_at`). Setup, field differences, sync settings and
  status, stats, administrators, delegations and licence limits answer
  `{ data }` with no `success` or `message` beside it, and their errors are
  `{ error: { code, message } }`. Permission refusals are unchanged. The
  `/organization/users` routes follow in a later release.
- **The audit log moves onto `@obilabs/core`.** Every audit row is a row of
  core's append-only, hash-chained `audit_logs`, written through one database
  function (`helios_audit_write`). `activity_logs`, `security_audit_logs`, the
  `audit_logs_unified` view and `bulk_operation_audit` are gone, with no copy
  (the log starts empty, like people). The actor is core's: a person
  (`account`), an API key (`api_key`), an outside firm through a vendor or MTP
  pairing key (`provider`, with the person the firm reported), or `system`.
  Names are read when the log is read, so an erased person reads "Deleted
  user". Request id, browser, ticket and error are kept under
  `changes_after._audit`. A proxied Google or Microsoft Graph call is two rows
  (`<api>.<method>.requested` before it is sent, then the outcome) that share
  one request id; the outcome keeps the answer's size, not the answer.
  Flagging an entry or marking it reviewed
  (`PATCH /api/v1/organization/audit-logs/{id}/review`, needs `audit:read` and
  `security:write`) adds to the entry's review history in
  `helios_audit_reviews` (append-only), never the entry, and writes an
  `audit_review.update` row; nobody reviews an entry about themselves (403).
  A request that sends both a session cookie and an API key is refused with
  400. Rows that mention an erased person show their details redacted. The
  export is recorded (`audit_logs.export`) and capped at 50,000 rows
  (`X-Export-Truncated` says when). A database made by an earlier build of
  this change is refused at start-up; start from an empty one. The list
  and export serve core's audit item fields; the filters are `actorType`
  (`account` / `api_key` / `provider` / `system`), `outcome` (`success` /
  `failure` / `partial` / `blocked`), `providerName`, `actorId` and `review`.
  `/integrity` and `scripts/verify-audit-chain` use core's
  `verify_audit_logs_chain()` and answer in core's shape (`ok`, `checked_rows`,
  `first_break_*`); `fromSeq` and `legacyTimezone` are gone.
- **Groups move onto `@obilabs/core`.** Groups, their members and their rules
  are core groups; Helios keeps its own details (group type, the Google URL,
  member roles, rule options) beside them. Groups start empty, like people.
  Membership types are `assigned` and `dynamic` (was `static`), rule logic is
  `and` / `or`, and the refresh interval is in minutes. A member is assigned,
  dynamic (added by a rule) or synced (from Google Workspace or Microsoft
  365). A change to a Google group's members in Helios is made in Google first
  and recorded as synced; a group sync replaces the synced members only and
  leaves members added by hand or by a rule alone. The "sync to Google"
  action on a group now reads the group's members from Google. Microsoft 365
  groups are kept as groups too and are still changed from their Microsoft
  365 page; the Groups routes answer 409 for them. Every member added or
  removed, by any route, sync or proxy call, is written to the audit log; a
  removal keeps the removed row. Rules are refused on a Google or Microsoft
  365 group. Group names are unique (any case); a group from Google or
  Microsoft 365 whose name is taken gets its address added to the name.
  My Groups and a person's Groups tab show `role` and `membershipSource` in
  place of `memberType`, and `source` in place of `platform`. Relay rules name
  a group as `groupId`: the `relay_rules.access_group_id` column is now
  `group_id`, so an existing edge database is rebuilt rather than upgraded.
  Rules are applied when Apply rules is pressed; the refresh interval is
  stored but Helios does not yet re-apply rules on a schedule. Adding,
  changing or deleting a rule, changing the membership type and applying
  rules are refused when the rules would add or remove someone the caller
  may not act on, and need `groups:delete` when they would remove anyone; the
  rule and membership-type changes are in the audit log. Removing a member
  through the Google Workspace and Microsoft 365 group routes needs
  `groups:delete`, as on the Groups page. Mail-forwarding groups are system
  groups: only Helios changes their members. A member role set in Helios is
  sent to Google. The Microsoft Graph proxy does not pass on `$batch`,
  `members@odata.bind` / `owners@odata.bind` on a group, or a change
  addressed by key in parentheses; use the per-member calls.
- **Google and Microsoft lists are read to the end.** Offboarding's "remove
  from all groups" step and blocking a user read every page of the user's
  groups, and the step fails, naming the groups, when the list cannot be read
  or a removal fails (a block answers 502 with `groupsRemoved` in
  `failedSteps` and the groups in `data.groupsNotRemoved`). User snapshots,
  `GET /api/v1/google-workspace/users`, buildings, rooms and equipment and a
  calendar's sharing list return every entry. The Google Workspace module
  sync lists users across all of the account's domains, not only the primary
  one, and stores each group's member count from Google. A login activity
  pull that stops at its page limit records the part it did not read in the
  new `login_activity_pull_state` table and reads it on the next pull; the
  manual pull answers with that part as `unread`. `GET
  /api/v1/external-sharing/risk/:level` says when its scan stopped short
  (`truncated`, `accounts_not_scanned`). The connection tests no longer report
  a user, admin or group count (it came from a sample of one to five).
- **People, accounts and the directory move onto `@obilabs/core`.** Helios
  now keeps people, their Helios accounts, roles, sessions, locations and
  lists in the shared core schema (0.8.0), applied at start-up together with
  Helios's own schema (`backend/database/init.sql`). There is no upgrade path
  from an earlier database: start with an empty one. A backend pointed at an
  older Helios database refuses to start and says so. Before 1.0.0 nothing is
  carried over (see "Where Helios is today").
- **A person and a Helios account are separate.** Directory sync (Google
  Workspace, Microsoft 365) creates people and their platform accounts, never
  a Helios account. A Helios account is made by an administrator (Add user, or
  first-run setup for the owner), or at a person's first Sign in with Google
  when their Google account is in the synced directory, is a person's own
  account, is active, and the person is not deleted. Such an account holds the
  member role only; an administrator grants any other role. Google sign-in
  matches the Google user id recorded by the sync, never the email.
- **Access follows the directory.** Suspending or deleting a person's Google
  Workspace or Microsoft 365 account, or deleting the person in Helios,
  suspends their Helios account and ends their sessions at once. Each reason
  for a suspension is kept on its own: an administrator's block, an
  administrator's deactivation (deactivate, suspend or stage, offboarding,
  bulk and scheduled suspensions), each platform account, and the person's
  deletion. Lifting one never lifts another; the account comes back only when
  none remains, and an invited account comes back invited. Restoring a
  deleted person lifts the deletion only; a Google Workspace or Microsoft 365
  account becoming active again lifts that platform's suspension only. When a
  person has a Google Workspace account, the directory sync follows Google for
  their state; disabling them in Microsoft 365 alone does not suspend their
  Helios account.
- **"Set active" does not unblock.** Setting a blocked account active answers
  409 (`code: account_blocked`); send `unblock: true` with the status change
  (administrators only) to lift the block. The user panel asks before doing so.
  "Set active" lifts an administrator's deactivation, and a platform
  suspension only when that platform account is no longer suspended or deleted.
- **Sign in with Google follows the setting.** Turning Sign in with Google on
  (the client saved in Settings, or set in the environment) adds Google as the
  organization's sign-in method for its domains at once and at every start-up,
  not only at first-run setup; a domain added later is included. Accounts made
  from then on for an address in those domains sign in with Google: Add user
  and onboarding make them active with no Helios password and send no setup
  link, and an invited one becomes active at its first Google sign-in.
  Accounts made before Google sign-in was turned on keep signing in with their
  password. A Google sign-in is accepted only for a Google Workspace domain of
  the organization. Removing or moving a person's Google account, a change of
  its Google id, and Disconnect Google end the sessions that Google sign-in
  made.
- **Changing your password signs you out everywhere**, this browser too; sign
  in again with the new password.
- **Locations are one level.** A location can no longer sit under another
  location.
- **`DEFAULT_ADMIN_EMAIL`, `DEFAULT_ADMIN_PASSWORD` and `DEFAULT_ORG_NAME` are
  no longer read.** The first owner is made by the first-run setup page.
  `npm run db:migrate` is replaced by `npm run db:schema`.

- **One way to sign in: the session cookie.** `POST /api/v1/auth/login` and
  `GET /api/v1/auth/verify` are gone (they answer 404), and an
  `Authorization: Bearer` access token no longer signs anyone in, on the API or
  on the live-progress socket. People sign in on the sign-in page as before.
  A script that used `/auth/login` signs in with
  `POST /api/auth/sign-in/email` and keeps the session cookie (see
  `scripts/lib/helios-sign-in.sh`), or uses an API key in `X-API-Key`.
  First-run setup now ends signed in by the same cookie. An `Authorization`
  header no longer exempts a cookie request from the CSRF check.
  `JWT_EXPIRES_IN` and `REFRESH_TOKEN_EXPIRES_IN` are no longer read; remove
  them if you set them. `JWT_SECRET` is still required: it signs the session
  cookie unless `BETTER_AUTH_SECRET` is set.
- **MCP answers as the person asking.** `/api/v1/mcp/tools/*` and
  `/api/v1/mcp/resources/*` run the API's own routes for the signed-in caller,
  so they return what that person gets from the API and nothing more. The
  `helios://organization` resource now reads the current organization (it
  pointed at a route that did not exist).
- **Sign-in attempts are limited on every way in.** Ten refused attempts per
  15 minutes per address, and ten per account, across email and password,
  Sign in with Google, two-factor codes, passkeys and set-password links. The
  limit is a wait (429 with `Retry-After`), never a disabled account, and it
  applies in development too. Successful sign-ins are not counted.
- **Signing out takes effect at once.** The session cookie no longer carries a
  cached copy of the session, so a signed-out or ended session stops working
  on the next request, and an open live-progress socket closes when its
  session ends or the person loses access.
- **Block reports Google failures.** `POST /organization/users/:id/block`
  answers 502 with `failedSteps` when a Google Workspace step does not
  complete (the account is still blocked in Helios), instead of reporting
  success.
- **Permission names come from `@obilabs/core`.** API key scopes are the
  Helios permission names in the shared core package (it replaces
  `@obilabs/api-scopes`): `people:read`/`write`/`delete` instead of `users:*`,
  `mtp:read` instead of `mtp:poll`, `people:offboard` instead of
  `mtp:offboard`, `training:write` and `training:read` instead of
  `write:training-completions` and `read:training`. A key, MTP pairing or
  training key made before this holds the old names: it is refused on every
  request with `kind: "outdated_permissions"` (an MTP pairing with
  `kind: "invalid_key"`) and a message naming the old names, the key list
  shows them as `outdatedPermissions`, and renewing such a key is refused.
  Revoke it and issue a new one (an MTP pairing needs a new handshake).
  Creating or changing a key refuses a permission name Helios does not have.
- **Audit action names follow the shared form.** New audit entries are named
  `<thing>.<verb>` with words joined by `_`: `auth.sign_in.success` (was
  `auth.login.success`), `auth.two_factor.*` (was `auth.mfa.*`), `api_key.*`,
  `person.*` and `account.*` (was `user.*`), `group_member.*`,
  `organization.groups.*` (was `organization.access-groups.*`). Entries
  written before keep their names; filter on both when searching across the
  change.
- **The old `audit_logs` table is removed, with its rows** (migration 132).
  The rows are deleted, not moved: export the table first if you want to keep
  them. This is part of the clean start before 1.0.0. That table is the only
  record of past password changes, and of adding or changing a person or
  making or removing an administrator before those were also written to the
  audit log in August 2026. The Audit log page never read it; it shows
  `security_audit_logs`. From this version a password change, and making or
  removing an administrator, is written to the audit log in the same
  transaction as the change: if the entry cannot be written, the change does
  not happen and the request fails.
- **API key scopes use the shared names.** Scopes are now written
  `resource:action`, the same list Aegis uses (`users:read`, `groups:write`,
  `admin:full`), instead of `read:users`. Keys made before this keep their old
  strings, which no longer match: delete them and issue new ones. A key needs
  `admin:full` (not `admin`) to use the Google and Microsoft API proxies as an
  administrator. The "Read/Write Organization" choices are gone; no API checked
  them. MTP pairing keys (`mtp:poll`, `mtp:offboard`) and training keys
  (`write:training-completions`, `read:training`) are unchanged.
- **The IT Assets page is gone, and the media file API has moved.** IT Assets
  showed sample devices and saved nothing. The media file library (images
  used in signatures) is now at `/admin/media-files`, its API at
  `/api/v1/media-files` (was `/api/v1/assets`), and its feature flag is
  `media.files` (was `assets.media_files`; turn it on again if you had it on).
  Migration 131 removes tables and columns nothing used; none held data a
  screen showed.
- **Bulk Add to Groups and Remove from Groups work.** They used an old groups
  table and failed for every row. They now change the groups on the Groups
  page, and a Google Workspace group in Google first.

- **A free install now sends a daily install count.** Once a day it sends
  its random install ID and the Helios version, nothing else, so installs
  can be counted. It is skipped when a licence key is set. Set
  `TELEMETRY_ENABLED=false` to turn it off; that also skips the licence check and the opt-in
  usage report. An old `HELIOS_TELEMETRY_ENABLED=false` line does not turn it
  off: that name is no longer read (see the telemetry settings entry above).
  See Privacy & Telemetry in the README.

- **My Account, in the menu under your initials, holds your password and
  two-factor authentication.** It replaces the menu's Change Password item
  and has the same parts as My Account in Aegis: Profile, Change password, and
  Two-factor authentication (an authenticator app, and passkeys). These used to
  be only in Personal settings, which is experimental and off in releases.
  Turning on two-factor authentication now asks for your password.
- **If you run your own copy of `nginx/nginx.conf` or `nginx/nginx.prod.conf`,
  add the three `proxy_buffer_*` lines from the bundled file.** Turning on
  two-factor authentication, and signing in with a code, answer with several
  cookies at once; the default nginx header buffer refused that answer, so the
  browser showed an error while the server had finished. Installs that mount
  the bundled file get the change with the upgrade.
- **Two-factor status is read from where the sign-in library records it.**
  My Account, the dashboard's two-factor figures and the Developer Console's
  two-factor commands counted Helios sign-ins as not enrolled. No stored data
  changes.
- **Two-factor sign-in asks for the code on the web page only.** Passkey and
  Sign in with Google do not ask for the authenticator code: a passkey is
  already a strong sign-in on its own, and Google sign-in uses Google's own
  2-Step Verification. On the code step, "Use a backup code" signs you in with
  one of your saved backup codes instead.
- **`POST /api/v1/auth/login` issues no token for an account with two-factor
  sign-in on.** It answers 403 and asks the person to sign in on the web page.
  Scripts that sign in this way need an account without two-factor. The route
  also refuses further attempts, with 429, after 10 refused attempts in 15
  minutes from one address or for one account; correct sign-ins do not count.
- **Changing your password signs you out on your other devices.** The device
  you changed it on stays signed in. Five refused attempts (a wrong current
  password) in 15 minutes pause the form for 15 minutes.
- **The audit log records two-factor and passkey activity**: turning
  two-factor on and off, each code or backup code check with its result, and
  adding, removing and signing in with a passkey. Codes are never stored.
  The password step of a two-factor sign-in is recorded as
  `auth.mfa.challenge` (code requested), not as a completed sign-in.
- **Two-factor setup shows the key as text** under the QR code ("Can't scan?
  Enter this key"), for an authenticator app on the same device.
- **The Audit log page shows "Partial" as its own result.** An action where
  some of the work happened and some did not (an offboarding with a failed
  step) was listed as Success beside its error text. It is now listed as
  Partial, and the Result filter has a Partial choice. Migration 128 replaces
  the `audit_logs_unified` view; no stored rows change, and rows already
  recorded as partial show as Partial after the upgrade. Anything that reads
  the view or `GET /api/v1/audit-logs` can now see `result: "partial"`.
- **Offboarding a person who has never opened Google Calendar no longer
  reports a failed step.** Google answers "must be signed up for Google
  Calendar" for an account that has no calendar yet (typically one created
  minutes ago). The "cancel future events" step is now recorded as skipped,
  with that reason, since there are no events to cancel. Other calendar
  errors are still failures.
- **A finished offboarding with notes is headed "Offboarding Initiated", not
  "Completed With Failures".** A run in which no step failed but the server
  added a note (for example a step that is not available yet) now lists the
  notes under "Not done by this run".
- **Signature template cards count the people who have the template, and a
  template in use cannot be deleted.** The "users" figure on a template card
  and the check before deleting a template read a table nothing writes, so the
  figure was always 0 and the check never refused. Both now read what the sync
  deployed. Deleting a template that is someone's current signature is refused
  with what to do: remove its assignments, run a sync, then delete.
- **An offboarding that could not start says so, on the screen and in the
  audit log.** When the server refuses an offboarding before its first step
  (for example the template hands the calendar to the person's manager and the
  person has none), the wizard used to show "Offboarding Initiated ... has run"
  with zero steps and no reason, and the audit log recorded the request as a
  success. The wizard now stays on the last step and shows the reason. In the
  audit log such a request is a failure with the reason; a run where some steps
  completed and some failed is recorded as partial. Offboarding requests are also
  recorded with the person's address, so searching the audit log for the
  address finds them. Existing rows are not rewritten. The API answer is
  unchanged (207 with `success: false`).
- **`gw transfer all` in the Developer Console works again.** It sent a fixed
  list of application ids that included one for classic Google Sites, and
  Google refused the whole transfer with "[404] Application Id not found". It
  now asks Google which applications the account can transfer and sends those
  (usually Drive and Calendar), and prints their names. The Sites and Groups
  ids are gone from the API's transfer list as well: a request naming `sites`
  or `groups` is refused by name instead of being sent. `gw transfer drive` and
  `gw transfer calendar` are unchanged.
- **Unassigning a signature removes it from Gmail at the next sync.** A
  person whose signature assignment was removed kept the signature in Gmail:
  the sync marked them skipped and changed nothing. The sync now clears the
  Gmail signature for such a person, once, and only when its own record says
  Helios deployed it. Signatures left behind by earlier builds are not
  touched; clear those in Gmail, or assign and unassign again.
- **Saves made of several steps run as one transaction on one database
  connection.** First-run setup, the directory syncs, saving dashboard
  widgets, renewing an API key and setting up Drive storage each began a
  transaction and then ran their statements through the connection pool, which
  can give each statement a different connection when other requests arrive at
  the same moment. First-run setup could then fail with a server error. Each
  now runs on one connection and commits or rolls back as a whole. No action
  is needed.
- **The person panel's Signature tab shows the real sync state.** It showed
  "Pending" and "Last synced: Never" after a successful deploy, because it read
  a table nothing writes. It now reads the state the sync records.
- **Access follows core roles and their permissions.** Every route asks for
  a permission (`requirePermission`), and a session holds the permissions of
  its roles. Helios has five built-in roles, synced at start-up:
  - **Owner** and **Administrator**: everything (`admin:full`).
  - **Technician**: everything a reader sees, and edits profiles, group
    membership and lifecycle requests and tasks. Not passwords, setup links or
    initial passwords, mailbox delegation or forwarding, data transfers,
    licences, suspensions, offboarding, bulk changes, onboarding and
    offboarding templates, linking a Google Workspace or Microsoft 365
    account, an account's purpose, or acting as another user.
  - **Reader**: a named list of reads; not the audit log, API keys, settings
    or other people's mail. A read added by a later core release is not
    granted until Helios names it.
  - **Member**: their own profile and the staff pages (everyone holds it).

  A role is changed on the person (Users, the person's Settings tab, User
  Role). A new account starts as a member. The `manager` role is gone, and so
  is the rule that let a manager change their direct reports' status; a
  person's line manager is still used for lifecycle tasks and the org chart.
  The screens show only what the signed-in person's permissions allow.
  The AI assistant's data tools (Google and Microsoft users, groups, sync
  status) are offered only to people who hold the same read, and a
  conversation is read back only by the person who had it. A module's
  settings are shown only with `settings:read`. Resolving an orphaned
  department, location or cost center (it changes everyone holding the value)
  is for administrators.
- **Owners and administrators are protected.** Only an owner acts on an
  owner (edit, suspend, delete, offboard, reset a password or initial
  password, change a role, link an outside account, change their licences or
  group membership, change their mailbox, act as them or change their account
  through the Google or Microsoft proxy, a bulk row); only an owner or
  administrator acts on an administrator. The person is recognised by any
  address Helios knows for them: the Helios address, and the Google
  Workspace or Microsoft 365 address, id and aliases from the last sync. An
  API key is held to the rule of the account that made it. A scheduled
  action is checked again when it runs, as the person who scheduled it. The last active owner and
  the last active administrator (owners count) cannot be suspended, blocked,
  deleted, demoted or offboarded.
- **A sync never suspends the only owner.** When Google Workspace or
  Microsoft 365 reports the only active owner suspended, Helios keeps the
  Helios account active and records a critical security event ("Only owner
  kept active"). Deleting that owner's person is refused. To recover an owner
  who is locked out: another owner signs in and fixes the account; with no
  other owner, an administrator is made owner by core's recovery account; with
  neither, the operator resets it from the server shell. To let a sync
  suspend an owner, first make another person an owner.
- **Signature permissions are role permissions.** The separate signature
  permission levels (Designer, Campaign manager, Helpdesk, Viewer) and the
  Permissions tab are removed with their tables and functions; there is no
  upgrade path for stored grants. Who may change, deploy or remove signatures
  is now `signatures:write` and `signatures:delete` on a role; anyone with
  `signatures:read` sees them.
- **Outgoing email goes through a queue, and a failed send is tried again.**
  Password setup links, welcome emails and lifecycle notifications used to get
  one attempt; a failure was only recorded. Each email is now a job in a queue
  and is retried with a growing wait (from 30 seconds up to an hour) until it is
  sent or reaches its limit, after which it shows as "Not sent: gave up" in
  Settings > Email, Outgoing queue, with Retry and Cancel for an admin. The same
  panel has a Pause sending switch and a limit per minute (30 unless changed;
  migration 127 adds both to the email settings). The queue is pg-boss, which
  creates its own `pgboss` schema in the Helios database the first time the
  backend starts; nothing has to be set up. A queued job holds what the email
  is for, never its text: the message, and a setup link's token, are made when
  it is sent. When an email cannot be sent at once, the screen now says it has
  not been sent yet and why, instead of reporting it sent or failed; resetting
  a password then answers 202 rather than 200. An email that waits because
  email is not set up is not retried on its own: set up email, then press Retry.
- **A restored person goes back into the org unit they were in.** Restoring a
  deleted Google person put them in the top org unit whenever Helios held no
  org unit for them, so they lost the settings their own unit applies. The
  restore now uses the org unit recorded in the snapshot Helios takes just
  before a deletion, then the one Helios holds, and the top unit only when
  neither says. People restored before this build are not moved: check their
  org unit in the person panel.
- **Restore works for a person whose Google account was never deleted.** A
  person can be deleted in Helios while Google keeps the account: deleted with
  "keep" or "suspend", or marked deleted by an earlier build's sync. Restore
  then failed with "Google can no longer restore this account", because Google
  had no deleted account to bring back. Restore now checks Google: if the
  account is there, the person is restored in Helios only (active, or suspended
  if Google reports the account suspended) and the result says that nothing was
  changed in Google. If Google has no account at all, the refusal says so. If
  Google cannot be reached for that check, nothing is changed. This is the way
  back for people an earlier build's sync marked deleted by mistake (see the
  sync note below): restore them from the Deleted tab.
- **A person's panel shows their manager.** The panel showed "-" on the
  overview and "No Manager" in the edit form for a person whose manager was
  stored, because it looked for the manager under a different field name than
  the one the API returns. Nothing stored was wrong and no migration is needed.
  The manager's field was `reportingManagerId` at that point and has since
  become `reports_to_id` (see the reports-to entry above); `PUT
  /organization/users/:id` no longer accepts `managerId` or
  `reportingManagerId`.
- **A group created on the Groups page shows in the list at once.** The
  create succeeded in Google, but Helios then read Google's groups list, which
  can take a few minutes to include a new group, so the group was missing
  until a later "Sync Groups". Helios now adds the group from Google's answer
  to the create. A sync also keeps a group added in the last 10 minutes even
  if Google's list does not show it yet, so a group deleted in Google within
  10 minutes of being added stays in the list until the next sync after that.
  No migration.
- **Signature tracking events older than the retention period are now
  removed.** The nightly job (3am) failed on every run and removed nothing.
  The first run after upgrading removes every signature tracking event older
  than the retention period, which is 90 days unless a different period was
  saved in the email tracking settings panel (an experimental feature). Open
  counts for dates before that period then read zero. Events inside the
  period are kept. No migration.
- **Create Group offers a Helios-only group with rule-based membership.**
  Rule-based (dynamic) membership is set on a group's Rules tab, which shows
  only for groups that exist in Helios alone, and no screen could create one.
  Create Group now has a "Helios only (rule-based membership)" choice: it needs
  a name, no email address, and creates nothing in Google Workspace or
  Microsoft 365. The new group opens with its Rules tab. Rules set the group's
  members in Helios only; they do not change membership of any Google or
  Microsoft 365 group. No migration.
- **Signatures > Permissions opens.** The tab showed "Failed to fetch users"
  on every install. It now lists each active person with their signature
  level, shows the counts, and lets an admin grant, change and remove a level.
  Changing a person's level moves the "Granted" date to the day of the change.
  No migration.
- **The Google sync no longer marks people deleted just because they were
  missing from one read.** It now reads every page of the directory (it read
  only the first 500 people), leaves alone anyone linked to Google in the last
  10 minutes, and marks a person deleted only when Google answers "not found"
  for their account. A person the sync marked deleted comes back on a later
  sync if Google lists them again; a person an admin deleted stays deleted.
  Migration 125 adds `organization_users.deleted_reason` for this. People that
  earlier builds marked deleted by mistake are not changed by the upgrade and
  stay deleted in Helios.
- **The Users list's row menu stays on screen.** For a person near the bottom
  of the window the menu opened below the visible area and could not be
  reached. It now opens above the row when there is no room below.
- **The Security Events page records more admin actions.** It now also gets
  an event when a person is deleted (saying whether their Google account was
  deleted, suspended or kept), when an onboarding or offboarding run finishes,
  when an external share is revoked, when a group is created from the Groups
  page, and when a mail delegation is added or removed. Group events now name
  the group and the member. Expect the "unacknowledged" count to rise faster
  than before. Actions taken before the upgrade are not added.
- **Group and mail delegation changes are named in the audit log.** Creating,
  editing or deleting a group, adding or removing a group member, and adding
  or removing a mail delegate each write two rows: the request (for example
  `group.member.add.requested`) and the outcome (`group.member.add`), naming
  the group and the member, or the mailbox and the delegate. If the request
  row cannot be written, the change is refused and nothing is changed. The
  general row for a request under `/organization` is now named after what was
  changed and how (`organization.delegations.create`,
  `organization.access-groups.members.delete`); these were all stored as
  `organization.read` or `organization.update`. Rows already in the log keep
  the name they were written with, so a saved filter on the old names only
  finds the older rows.
- **A person just created in Google shows "Setting up in Google" for a few
  seconds.** Google refuses changes to a brand-new account for a short while
  (measured: up to about 6 seconds). For 15 seconds after Helios creates the
  account, Suspend, Restore, Offboard and Delete are paused in the Users list's
  row menu and the person's panel, with the reason shown; adding them to groups
  is not paused. A licence chosen at create, and the licence step of Full
  Onboarding, now wait for Google to finish (up to 20 seconds) instead of
  failing, and the onboarding log records the wait.
- **A change that fails is no longer sent again on its own.** Earlier builds
  repeated any failed change (create, suspend, delete, removing a share and so
  on) once, about a second later, without saying so. If the second attempt
  worked, the screen could show an error for something that had in fact
  happened. Now the error is shown and nothing more is sent; try again when
  ready. Reading data is still retried once.
- **Password setup links are stored and sent differently; links already sent
  keep working.** Helios now keeps only a SHA-256 hash of each link's token.
  Migration 126 adds `password_setup_tokens.token_hash`, converts the links
  already there and clears the old `token` column, which is no longer
  written. New links carry the token after `#`
  (`/setup-password#token=...`), a part of the address a browser does not
  send to a server; the setup page still accepts the older `?token=` form.
  An organization's own `password_setup` email template needs no change. A
  link is refused, with the reason, for a person who is suspended, blocked or
  deleted. Sending a new link cancels the earlier ones the person has not
  used, and so does deleting the person. Helios now records which admin sent
  each link. Choosing a password no longer returns a sign-in token: the
  person signs in on the sign-in page, where the setup page already sent
  them. For anything that calls the API directly: `POST
  /api/v1/auth/setup-password` no longer returns `user`, `organization` or
  `tokens`, and `GET /api/v1/auth/verify-setup-token?token=` is replaced by
  `POST /api/v1/auth/verify-setup-token` with the token in the body.
- **Suspending, blocking, deleting or offboarding a person signs them out of
  Helios.** Earlier builds refused only a new sign-in, so a person who was
  already signed in could carry on until their session ran out. Now every
  request checks that the person may still be signed in, and their sessions
  are removed when an admin suspends, blocks, deletes or offboards them (bulk
  suspend included). A person the Google sync marks suspended or deleted is
  refused within 30 seconds. A screen they already have open stops loading
  data straight away; reloading it shows the sign-in page once the browser's
  own copy of the session has run out, five minutes at most. API keys do not
  belong to a person and are not affected: a key keeps working until it is
  revoked, whoever created it.
- **Suspend and Restore reach Google straight after a person is created.** A
  person added with a Google account is now saved together with that account,
  so a suspend made seconds later also suspends them in Google. Earlier builds
  could change Helios only in that moment, leaving the Google account active.
  A Restore that Google refuses from the Users list's row menu now shows the
  reason; earlier builds showed nothing. When Google is still setting up a new
  account, the message says so and nothing changes; try again a minute later.
- **Removing a share on External Sharing is recorded.** Each removal, single or
  bulk, now writes two entries to the Audit Log: one before the share is
  removed and one with the outcome. Both name the admin, the file and who lost
  access (as Google describes the share at that moment). Earlier builds left
  only a generic request entry with no file or person. If the first entry
  cannot be written, the share is not removed and the page says so.
- **Full Onboarding sends its welcome email when email is set up.** The
  welcome step used to be recorded as skipped ("Helios does not send email
  yet") on every install. With Settings > Email configured and a personal
  address given, the new person now gets the account setup email: a link, good
  for 48 hours, to set their own password (the same one for Google, when they
  have a Google account). A password is never emailed, so the subject and body
  saved on an onboarding template are not sent. The step is recorded as sent
  only when the email provider accepted the message; otherwise as failed with
  the provider's reason (the onboarding then reports that step as not
  finished), or as skipped because email is not set up or no personal address
  was given. The result screen shows the same outcome.
- **Offboarding's "release the address" removes the old address from the
  renamed account every time.** After the rename Helios read the account to see
  whether Google still held the old address as an alias; a read made that soon
  can be out of date, and when it showed no alias the removal was skipped, so
  the group that should take over the address could not be created. Helios now
  always asks Google to remove the alias, then waits (up to about two minutes,
  inside the request) until Google no longer lists it before creating the
  group. The step's log entry records whether the address was confirmed free.
- **`gw transfer drive`, `gw transfer calendar` and `gw transfer all` work.**
  The console sent Google the two email addresses, and Google's Data Transfer
  API accepts only account ids ("Invalid oldOwnerUserId"). The commands now look
  both accounts up first; if either is not found, nothing is started and the
  address is named.
- **`gw forwarding set` and `gw forwarding disable` work.** Turning a
  mailbox's forwarding on or off from the console was refused by Google
  ("insufficient authentication scopes"): Helios asked for the basic Gmail
  settings permission only, and Google needs the sharing one for that change.
  Both belong to "Mail settings", so there is nothing new to authorise.
- **A new person is created in Google first.** When Add User (or a console
  create command) asks for a Google Workspace account, Helios now asks Google
  before saving the person. If Google refuses (for example a domain it does not
  know, or an address already taken there), nothing is created and the form
  shows Google's reason; earlier builds saved the person in Helios anyway and
  reported the Google failure as a warning. The console's `create user`,
  `gw users create` and `helios users create` now use the same route as Add
  User. Microsoft 365 creation is unchanged (it still runs after the Helios
  person is saved).
- **Full Onboarding also creates the Google account first.** When Google
  Workspace is set up, onboarding (from the page or a scheduled onboarding) now
  asks Google before saving the person, and stops with Google's reason if Google
  refuses: no Helios person, groups, licence or stored first password. Earlier
  builds saved the person in Helios and carried on. An address Helios already
  has is refused before Google is asked. With Google Workspace not set up,
  onboarding creates the person in Helios only, as before.
- **The API Relay card says what the relay is doing.** Settings > Security >
  API Relay Access showed "Enforcement is INACTIVE" whenever the two switches
  were not both on, including when the global switch was on, the relay toggle
  was off, and every request was therefore refused. It now names the three
  states: off (requests pass through, for administrators only), enforcement on
  with the relay off (every request is refused), and both on (only requests
  that match an allow rule pass). `GET /api/v1/organization/relay/config`
  reports the same as `state` (`off`, `refusing`, `enforcing`).
- **API Relay rules for org units and domains now match.** With enforcement
  on, a rule for `admin.directory.orgunits` or `admin.directory.domains` (two
  of the presets in Settings > Security > API Relay Access) never matched a
  request, because Google's paths for them start with `customer/<id>/`. They
  match now, so requests those rules allow go through. A rule written for
  `admin.directory.customer` no longer covers org units, domains, schemas,
  roles or the other collections under `customer/<id>/`; name the collection
  instead (`admin.directory.orgunits`).
- **The API proxy is for administrators.** `/api/google/...` and
  `/api/microsoft/graph/...` (used by the Developer Console and by API keys)
  now require an administrator: a signed-in person must have an administrator
  role, and an API key must have been issued with the `admin` permission. With
  API Relay enforcement on, a key without `admin` can still make the calls the
  relay rules and its own permissions allow, as before; with enforcement off it
  is refused. Anyone else gets a 403, and the refused call is in the audit log.
  The Developer Console is unchanged for administrators. Keys made in
  Settings > Advanced do not carry the `admin` permission (the form does not
  offer it), so a script that used one against the proxy now gets a 403. A key
  with it can be created through the API: `POST /api/v1/organization/api-keys`
  with `"permissions": ["admin"]`.
- **Audit records hide passwords and other secrets.** The Google and Microsoft
  proxies' stored request and response bodies, console commands (a value given
  with `--password=` and similar flags) and the request copy on the security log
  now pass through one redaction step before they are written. Migration 124
  applies the same rules to `activity_logs` rows written by earlier builds;
  `--password=auto` and flags such as `changePasswordAtNextLogin` are kept. The
  security log is hash-chained and is not changed, so a password typed into a
  console command before this upgrade can remain there: change any such password.
- **Custom profile fields, blocking a person, and task reminders work again.**
  Settings can define custom profile fields (label, category, where they show,
  options) and start from a ready-made list; Block in a person's panel records
  when, by whom and why; task reminder and overdue emails are sent once.
  Migration 122 adds the field settings to `custom_field_definitions` (existing
  fields keep their name, options and description) and the ready-made list;
  migration 123 adds the block and reminder columns. The ready-made list leaves
  out pronouns, bio, interests, time zone and location, which every person
  already has.
- **Signature permission levels and rule-based groups work again.** Signatures >
  Permissions can give a person the Designer, Campaign Manager or Helpdesk level
  without making them an admin; every grant, change and removal is recorded.
  A Helios group can take its members from rules (department, location, job
  title, reports to, org unit and others). Migration 120 adds the level columns,
  the change history and the level functions to `signature_permissions`;
  migration 121 adds the rule columns to `access_groups`, `dynamic_group_rules`
  and `access_group_members`. Existing groups stay as they are (members added by
  hand), and nobody gains a signature level from the upgrade. Rules accept only
  the listed fields and operators.
- **Sign-in changes.** A password an admin sets in Add User (or the onboarding
  temporary password) must now be changed at the person's first Helios sign-in;
  Helios refuses everything else until they do. The setup link sets the chosen
  password on the person's Google account too. **Send Password Reset Link** in a
  person's panel now emails them a setup link (to their personal address) instead
  of pointing to the Google console. **Sign in with Google** is set up in Settings > Security by uploading the
  OAuth client file Google offers for download (or with `GOOGLE_SIGNIN_CLIENT_ID`
  and `GOOGLE_SIGNIN_CLIENT_SECRET`; see `docs/guides/google-sign-in.md`). A deactivated, suspended or deleted person can
  no longer get a session by any sign-in method. Migration 117 adds
  `organization_users.must_change_password`; migration 118 links each person with a
  Google account to it for Google sign-in. Migration 119 adds `google_sign_in_settings`. People who existed before the upgrade
  are not asked to change their password.
- **Mail Search rebuilt; it moves copies to Trash instead of deleting them.**
  The old page could not search (it had no mail permission) and its delete
  would have removed messages permanently. Mail Search now finds a named message
  in every mailbox, shows headers only, and moves chosen copies to Trash (Gmail
  keeps them 30 days) or back; every search and move is in the audit log. Its
  Google permission, `gmail.modify`, is opt-in: it is unticked on the setup
  screen and shown as "optional, not chosen" in Settings until you add it. It
  is a preview feature (Settings > Advanced > Features). Migration 116 adds
  `mail_search_jobs` and `mail_search_matches`. See `docs/guides/mail-search.md`.
- **New Settings > Email screen; Helios can send email.** Admins choose the
  provider Helios sends through (Gmail Relay, Gmail SMTP, Resend, Amazon SES,
  SendGrid or Custom SMTP), set the sender, send a test email to themselves,
  and see the emails Helios tried to send in the last 90 days and whether each
  one went. Password setup links from Add User and lifecycle notifications use
  it. Until it is set up nothing is sent, and Add User still says "The password
  setup email was NOT sent". Provider passwords and keys are stored encrypted
  with `EMAIL_ENCRYPTION_KEY` and are never shown again. If `SMTP_HOST` and the
  other `SMTP_*` values are set, they are imported once, on the first start
  after upgrading, as the "Custom SMTP" provider; after that the `SMTP_*`
  variables are not read and can be removed. Check the imported settings with
  "Send test email". Helios now uses the shared `@obilabs/email` package, the
  same one Aegis uses (migration 115 adds `email_settings` and
  `email_attempts`; the unused `smtp_settings` table is removed by migration 131).
- **Onboarding: licence assigned, manager and groups lists fixed, welcome email
  honest.** Onboarding now assigns the Google licence set in the template (it
  was saved but never applied). The manager list and the group lists in New User
  Onboarding and the template editor were always empty (they called routes that
  do not exist); they now list your people and groups. Helios cannot send email
  yet: the welcome email step is now recorded as skipped instead of "sent", and
  the result screen says to give the new person their sign-in details yourself.
  Also fixed: signature Resync in the user panel, campaign banner upload, the
  signature preview's person list, groups in the header search, and the email
  tracking settings routes. Onboarding also sends the manager to Google and keeps
  the first password encrypted so you can reveal it once from the person's page
  (Settings > Reveal Initial Password).
- **Offboarding with "release the address" now suspends the account.** After the
  rename, the suspend looked up the old address and left the account active.
  The group on the old address is now only reported as created when it exists,
  and the auto-reply's {{first_name}}, {{last_name}}, {{company_name}} and
  {{manager_email}} are filled in. If you offboarded someone with "release the
  address" before upgrading, check in Google that the renamed account is
  suspended and that the old address has a group.
- **Group sync keeps group ids.** "Sync Groups" used to delete and re-create every
  Google group with a new id, which emptied onboarding templates' groups and
  removed API relay rules tied to groups. Open each onboarding template and save
  it once: groups that no longer exist are named and dropped. Re-create any API
  relay rule that targeted a group.
- **Send Password Reset Email** now says Helios cannot send it yet (it reported
  "sent" without sending).
- **Google APIs by feature.** Migration `114_google_api_status.sql` adds one
  table. A permission granted in domain-wide delegation does nothing while its
  Google API is off in the service account's Cloud project, and the token check
  cannot tell. The permission check now also makes one small read per API (at
  most one record, discarded) and records whether Google says the API is turned
  off. Settings > Google Workspace shows a feature as off when its API is off,
  with one link that turns on every API that is off. The connect screen has the
  same link for the ticked features. The permissions endpoint adds `apisOff`,
  `projectId` and `enableApisLink`, and each feature's `api`.
- **Google permissions by feature.** Migration `113_google_scope_grants.sql`
  adds one table. Helios's Google permissions are now grouped into the
  features that need them. Only **Connect and sync** (users, groups, group
  members, org units, domains) is required; every other feature asks Google
  only for its own scopes, so leaving one out at setup turns off that feature
  and nothing else. The scope contract moves to v2 (`REQUIRED_SCOPES` is those
  five scopes; v1 was 17). No install existed, so nobody re-authorises. The
  connect screen lists every feature ticked by default, with what it does and
  what is lost without it. Helios now checks which scopes Google granted (one
  token exchange per scope, no data read) after connecting, once a day and on
  request; Settings > Google Workspace shows the result and the scopes to add.
  New admin-only endpoints: `GET /api/v1/google-workspace/permissions` and
  `POST /api/v1/google-workspace/permissions/check`.
- **App register: reads the setting for unconfigured apps (preview).** Migration
  `112_app_access_policy_state.sql` adds one table. With the
  `security.app_register` flag on, the hourly app access pull also reads
  Google's setting for third-party apps no admin has configured, from the
  Cloud Identity Policy API. This needs a new **optional** read-only scope,
  `https://www.googleapis.com/auth/cloud-identity.policies.readonly`, and the
  Cloud Identity API turned on in the service account's Google Cloud project.
  Nothing else needs it and existing scopes are unchanged: without it the
  register keeps working from Google's admin log and says how to add the scope.
  The scope is now in the delegation list on the connect screen and in the
  setup guide.
- **App register, first part (preview).** Migration
  `111_app_access_events.sql` adds two tables. The backend now reads Google's
  report events about third-party app access, at most once an hour beside the
  login pull: access requests, sign-ins Google refused, an admin's access
  decision on an app, and changes to the setting for unconfigured apps. The
  first read covers the last 180 days; later reads re-read 7 days. It uses the
  existing `admin.reports.audit.readonly` scope. Admins can read the result at
  `GET /api/v1/organization/security/app-access/summary`. The screens are
  behind the `security.app_register` preview flag. A help guide, "Configure app
  access to safeguard your workspace", is added.
- **Connected apps are rated by the permissions they hold.** An app's level on
  the OAuth Apps page now comes only from the permissions people granted it,
  using Google's published classes where Google publishes one and a stated
  Helios default otherwise (`backend/src/lib/oauth-access-level.ts`). The
  app's name no longer affects it, and the level reflects every person's
  grant, not the last one synced. The permissions listed for an app are now
  the ones people currently grant it, the same list the level comes from.
  Expect levels to change on the first token sync after upgrading: an app
  that only signs people in becomes low, and an app holding a permission
  Helios does not know shows as unknown for you to review.
- **Revoking a connected app is recorded in the audit log.** Each revoke now
  writes two entries: `security.bulk.revoke.requested` (or
  `security.token.revoke.requested` for one person) before the revoke, and
  `security.bulk.revoke` / `security.token.revoke` afterwards with the real
  outcome (success, partial or failure) and how many people were revoked. Both
  entries name the app by its client ID and share one request ID. If the first
  entry cannot be written, the revoke is refused and nothing changes. When a
  revoke from all users fails for some people, the OAuth Apps page now says how
  many could not be revoked. Nothing to do.
- **Login data is collected by the backend.** The Home "Login Locations" block
  now reads only what is stored; opening Home no longer asks Google. The
  backend pulls login events right after Google is connected, at start-up, and
  with the scheduled sync, at most once an hour. The first pull covers the last
  7 days, so the 7-day figure fills without anyone opening Home. The refresh
  icon still pulls immediately. If the service account lacks the
  `admin.reports.audit.readonly` scope, the backend logs one warning per start
  and the block stays empty; the directory sync is not affected.
- **Login locations are looked up locally.** The country and state/province
  of each sign-in now come from a database file on your own server
  (`/app/data/geoip/` in the backend data volume); login IP addresses are not
  sent to any outside service. The backend downloads the file (about 60 MB)
  on first start after the upgrade and refreshes it monthly; that download
  carries no login data. Nothing else to do. To turn the download off, set
  `GEOIP_DATABASE_AUTO_DOWNLOAD=false` and place the file yourself (see
  `docs/guides/login-locations.md`). Until a file is present, sign-ins are
  still counted and the block says locations are unavailable. Migration
  `110_login_locations_local_only.sql` clears the location of sign-ins that
  were located by the outside service used before, including the city,
  network provider and time zone it stored, and the next login pull works
  out their country and state/province again from the local database. City,
  network provider and time zone are no longer kept for any sign-in. Sign-ins
  from private addresses, labelled "Private Network" before, now have no
  location, like new ones. The refill needs the location database file: if
  the download is turned off or fails, those sign-ins stay without a location
  until the file is in place, and an address the file does not cover stays
  without one. Allow about 120 MB more memory for the backend.
  Login pulls now read every page of Google's report (up to 20 pages of 1,000
  events), so a busy workspace's first 7-day pull is no longer cut short.
- **The Login Locations map shows a real world outline.** The placeholder
  shapes are replaced by a Natural Earth outline built into Helios, so each
  marker now sits on its country. Nothing to do; no map service is called.
- **Home shows the cards that need action.** Recently deleted (restorable for
  20 days), inactive for 30 days, failed syncs, scheduled actions and pending
  offboarding now have real counts and are on by default; before, choosing them
  showed nothing. The 2FA card leads with how many people are without 2FA.
  Microsoft 365 cards appear once Microsoft 365 is connected. Local and guest
  user counts and the sync cards are off by default (the header shows sync
  state). This changes the default only: if you saved your own card choice,
  it is kept; add the new cards from **Customize Dashboard**. Quick Actions
  now includes onboarding, offboarding and connected apps when those features
  are on.
- **Last login and onboarding departments.** Signing in through the
  sign-in form now records the time, so the Users list and Roles & Admins stop
  showing "Never" for people who use it; earlier form sign-ins were not
  recorded and stay "Never" until that person next signs in. The onboarding
  pages load departments again. (The Home "Login Locations" change from the
  same release is described in the entry above.)
- **Node.js 22.** Images and CI moved from Node 20. Only matters if you build
  from source or run the backend outside Docker.
- **Sign-in library updated** to its 1.7 line. Migration
  `103_auth_library_schema.sql` adds the tables and columns it needs and
  re-keys existing password records. It runs on start-up. An `edge` install
  from before this change keeps its users.
- **Proxy follows recreated containers.** `nginx/nginx.conf` and
  `nginx/nginx.prod.conf` now re-resolve the backend and frontend, so an image
  upgrade no longer leaves the proxy answering 502 until it is restarted. If
  you keep your own copy of the proxy configuration, copy the `resolver` line
  and the two `upstream` blocks. Needs nginx 1.27.3 or later (the compose file
  uses 1.30). The proxy reads this file when it
  starts, so restart it once after the upgrade that brings the change in:
  `docker compose restart nginx`.
- **Audit log hash, version 3.** Migration `105_security_audit_hash_v3.sql`
  changes how new audit rows are hashed so that any text can be recorded.
  Existing rows are kept as they are and still verify. It runs on start-up.
  `GET /health` gains `auditWriteFailures`, which should read 0. See
  `docs/features/AUDIT-LOG-INTEGRITY.md`.
- **A command for each row of a CSV file.** The Developer Console has `csv load`,
  `csv preview` and `csv run`. The file is read in the browser and is not
  uploaded or stored. See `docs/guides/console-csv.md`.
- **More settings in `.env` now take effect.** Usage reporting
  (`HELIOS_TELEMETRY_ENABLED`, since renamed `TELEMETRY_USAGE_ENABLED`, off
  unless you set it to `true`), the licence
  key and its server address, the log level, and the intervals and on/off
  switches for scheduled actions, signature sync and campaigns were documented
  in `.env.example` but never passed to the backend, so changing them did
  nothing. They are passed now, with the same defaults as before. **Check your
  `.env` before upgrading:** a value you set earlier and forgot, for example
  `TELEMETRY_USAGE_ENABLED=true` or a job switched off, starts to apply.
- **Licence changes Google refuses.** When Google refuses to assign or remove
  one person's licence because automatic licensing is on, Helios now says so
  for both wordings Google uses, names the right place in the Admin console
  (Menu > Billing > License settings), and answers `409` with
  `"reason": "automatic_licensing"`. Other refusals keep Google's own status
  where it is a 4xx; they were all `502` before. If you script against
  `PUT` or `DELETE /api/v1/organization/users/{id}/google-license` and check for
  `502`, check for a non-2xx status. See `docs/guides/licences.md`.
- **The user list and Home counts follow Google again.** Four fixes. A person
  deleted in Google from the Developer Console stayed listed as active in
  Helios. Looking up deleted accounts (as `gw users undelete` does) copied
  Google's deleted accounts into Helios as active people. A call to the Google
  route that asked for only some fields of each user cleared the stored link
  between each person and their Google account, which made the Home counts
  wrong. And an install that connected Google after it started (every new
  install) synced once and then not again until its next restart. After
  upgrading, run `gw sync users` once in the Developer Console, or wait for the
  next scheduled sync: it restores the links and marks people who are no longer
  in Google as deleted.
- **Accounts an admin creates can sign in.** An account created by an admin with
  a password, or one whose owner set a password from an emailed link, was
  refused by the sign-in form with "Invalid email or password". Migration 108
  repairs the accounts already affected and keeps new ones right. No action
  needed.
- **One address setting, and the visitor's real address.** `PUBLIC_URL` is now
  the single setting for the address people use; `FRONTEND_URL`, `APP_URL` and
  the passkey settings follow it when empty. Several settings in `.env` were
  never passed to the backend (`APP_URL`, `TRUSTED_ORIGINS`, `PASSKEY_RP_ID`,
  `PASSKEY_ORIGIN`, `SMTP_*`); they are now. **Before upgrading, open `.env`:**
  if `APP_URL`, `PASSKEY_RP_ID` or `PASSKEY_ORIGIN` still hold the old example
  values (`http://localhost:80`, `localhost`), empty them, and set `PUBLIC_URL`
  if people reach Helios at anything other than `localhost`. Also new:
  `TRUST_PROXY` (default `1`). With your own proxy or tunnel in front, set it to
  `2`, or the audit log, the rate limit and API-key address rules see the
  proxy's address and not the visitor's. An install reached over plain http at
  an IP address could accept a password and then show the sign-in form again;
  it now signs in, and logs a warning that the connection is not encrypted.
  See `docs/guides/domain-and-https.md`.
- **Image links and uploads.** Three fixes. A public image link that ends in a
  file name (the form Helios gives out) returned the application page, not the
  image; this is a proxy change, so restart the proxy once after upgrading:
  `docker compose restart nginx`. If you keep your own copy of the proxy
  configuration, change `location /a/` to `location ^~ /a/`. Uploads were
  refused when no list of allowed file types had been saved; the default image
  types now apply. Saving one asset setting no longer resets the others to
  their defaults: if you chose built-in storage and later changed another asset
  setting, check Settings to confirm the storage choice is still the one you want.
- **Signatures follow profile changes.** Migration
  `107_signature_requeue_on_profile_change.sql` queues a user's deployed
  signature again when their name, job title, department or contact details
  change. It runs on start-up; the regular signature sync does the rest.
- **Assistant prompt.** Settings shows the built-in prompt as the starting point
  for a custom one and has a "Reset to default" button. A custom prompt saved
  before this change is used as written; add the line `{{commands}}` to it if
  you want the current console command list filled in.
- **One audit entry per request.** A change made through `/api/v1` was
  recorded twice in the audit log. It is now recorded once. Existing entries are
  left as they are.
- **Google client libraries updated** to their current majors.
- **Upload handling, mail sending and routing libraries updated** to their
  current majors. No configuration change.
- **My Profile > Fun Facts & Interests: the three Add buttons work.** Adding a
  fun fact, an interest or an "ask me about" topic failed every time.
  Migration 129 relaxes one unused required column and adds two unique indexes
  (one row per person per interest, and per topic). Nothing to do.
- **A refused request no longer replaces the whole app with "Something went
  wrong".** Several screens put the server's error on the page as it came;
  when the error was the `{ code, message }` form the page could not draw it.
  They now show its message. Seen at Person panel > Reveal Initial Password
  when none is stored.
- **Users page.** Advanced Filters (department, role, created, last sign-in,
  where the account lives) now filter the list. The export holds the people
  the list shows for the same tab: deleted people are exported only from the
  Deleted tab, where before the All tab's file included them. The Actions
  menu's Activate / Suspend / Delete Selected items, which only showed a
  warning, are gone: tick rows and use the bar above the table. The Guests and
  Contacts tabs no longer offer "Add Guest" / "Add Contact", which opened the
  staff forms and created a member of staff; both are filed by the directory
  sync. The row menu offers Offboard only for a person with a Google account.
- **Settings > Organization has no "Upload Logo".** The button was connected
  to nothing; Helios does not store a logo.
- **Settings > Roles & Admins shows the three built-in roles with their
  counts.** The former "Role Management" block looked like an editor, but its
  permission tags were enforced by nothing and Create Role and Assign Users
  did nothing. Administrators are granted and removed in the section above,
  as before.
- **Signature campaigns list.** A campaign now lists with its template, how
  many assignments it has, its dates and how many people it has reached,
  where before those read blank, "Invalid Date" and 0/0. The buttons match
  what the server supports: Launch a draft, Pause, Resume, Cancel campaign,
  and Delete (not while a campaign is active). The status filter lists Draft,
  Scheduled, Active, Paused, Completed and Cancelled.
- **My Profile > Change Photo, for a person who is not an administrator.** The
  picker no longer offers Upload, which the server refuses for them; it says
  that an administrator adds files and lets them choose from what is there.
- **Removing someone as an administrator applies to sessions they already have
  open**, from their next request, instead of when the session is next
  refreshed.
