# 📚 Google Workspace Integration Setup Guide

## Overview

This guide walks you through setting up Google Workspace integration with Helios using YOUR organization's Google Cloud service account. This ensures complete security and data isolation.

**Time Required:** ~15 minutes
**Difficulty:** Intermediate
**Prerequisites:** Google Workspace Super Admin access

## Why Organization-Owned Service Accounts?

Each organization MUST use their own service account for:
- **Security:** Your data remains completely isolated
- **Control:** You maintain full control over access
- **Compliance:** Meet regulatory requirements (GDPR, SOC2, etc.)
- **Auditability:** Clear audit trail of all API access

## Step 1: Create Your Google Cloud Project

### 1.1 Access Google Cloud Console
1. Go to [Google Cloud Console](https://console.cloud.google.com)
2. Sign in with your Google Workspace admin account

### 1.2 Create New Project
1. Click the project dropdown at the top
2. Click **"New Project"**
3. Enter project details:
   - **Project Name:** `YourCompany-Helios-Integration`
   - **Organization:** Select your organization
4. Click **"Create"**
5. Wait for project creation (~30 seconds)

### 1.3 Enable Required APIs
A permission granted in Step 3 does nothing while its Google API is turned off
in this project: the feature fails even though the permission is there. Turn
them all on at once with this link (pick your project if Google asks, then
click **Enable**):

https://console.cloud.google.com/flows/enableapi?apiid=admin.googleapis.com,cloudidentity.googleapis.com,licensing.googleapis.com,gmail.googleapis.com,drive.googleapis.com,calendar-json.googleapis.com,groupssettings.googleapis.com,vault.googleapis.com

The Helios setup screen shows the same link with your project filled in, for
only the features you keep ticked. The APIs, and the features that need them:

| API | Features |
|---|---|
| **Admin SDK API** | Connect and sync, connected apps and sign-out, activity and audit log, usage reports, Drive and Calendar hand-over (data transfer), mobile devices, rooms and equipment, custom user attributes, read-only API relay |
| **Cloud Identity API** | App access setting |
| **Enterprise License Manager API** | Licences |
| **Gmail API** | Mail settings |
| **Google Drive API** | Drive sharing |
| **Google Calendar API** | Calendars |
| **Groups Settings API** | Group settings |
| **Google Vault API** | Vault holds |

After connecting, Settings > Google Workspace checks each API (one small read
per API, nothing stored) and shows any that are off, with a link to turn them on.

> **Source of truth:** the `api` of each feature in `PERMISSION_FEATURES`
> ([`backend/src/config/google-scopes.ts`](../../backend/src/config/google-scopes.ts)).

## Step 2: Create Service Account

### 2.1 Navigate to Service Accounts
1. Go to **"IAM & Admin"** > **"Service Accounts"**
2. Click **"+ CREATE SERVICE ACCOUNT"**

### 2.2 Configure Service Account
1. **Service account details:**
   - **Name:** `Helios Integration Service Account`
   - **ID:** `helios-integration` (auto-generated is fine)
   - **Description:** `Service account for Helios platform integration`
2. Click **"Create and Continue"**

### 2.3 Skip Optional Steps
1. **Grant this service account access:** Skip (click "Continue")
2. **Grant users access:** Skip (click "Done")

### 2.4 Create JSON Key
1. Click on the newly created service account
2. Go to **"Keys"** tab
3. Click **"Add Key"** > **"Create new key"**
4. Select **"JSON"** format
5. Click **"Create"**
6. **SAVE THE DOWNLOADED FILE** - You'll need this for Helios

> **Use JSON, not P12** — Helios consumes the JSON service-account key.
>
> ⚠️ **If "Create key" is greyed out or fails with a policy error,** your Google
> Cloud organization blocks key creation by default under the **"Secure by
> Default"** org policy `iam.disableServiceAccountKeyCreation`. This is common on
> newer organizations. See **Troubleshooting → "Service account key creation is
> disabled"** below for the one-time override, then return here and create the key.

### 2.5 Note the Client ID
1. Go back to the **"Details"** tab
2. Copy the **"Unique ID"** (this is your Client ID)
3. You'll need this for Domain-Wide Delegation setup

## Step 3: Configure Domain-Wide Delegation

> **Fastest path — use the Helios wizard's pre-filled link.** When you reach the
> connect wizard (Step 4), its **"Authorize API scopes"** step has a **Copy
> scopes** button and an **"Open pre-filled authorization"** link that opens the
> Admin console's Domain-Wide Delegation page with your Client ID **and the
> scopes for every feature you left ticked already filled in** — you just click **Authorize**. The manual steps
> below are the fallback (or use them if you prefer to authorize before opening
> Helios).
>
> Field gotchas with the pre-filled link: if nothing opens, your browser blocked
> the pop-up — copy the link and open it directly. Google may prompt you to
> re-enter your admin password first. Delegation changes take a few minutes to
> propagate, so if **Test Connection** fails right after authorizing, wait a
> minute and retry. (See Troubleshooting below.)

### 3.1 Access Google Admin Console
1. Go to [Google Admin Console](https://admin.google.com)
2. Sign in with your Super Admin account

### 3.2 Navigate to API Controls
1. Go to **"Security"** > **"Access and data control"** > **"API controls"**
2. Click **"Manage Domain-Wide Delegation"**

### 3.3 Add Service Account
1. Click **"Add new"**
2. Enter details:
   - **Client ID:** Paste the Unique ID from Step 2.5
   - **OAuth Scopes:** Paste the full list below (one per line). Helios asks for
     every feature by default except the opt-in Mail Search, so one paste makes
     everything else work. The Helios setup screen shows the same list grouped
     by feature, with every feature but Mail Search ticked, and fills in
     Google's page for you.

     Only **Connect and sync** is required. You can leave any other feature out:
     Helios asks Google for each feature's scopes on their own, so a feature you
     leave out stops working and nothing else does. After connecting, Settings >
     Google Workspace shows which features Google granted and the exact scopes
     to add for any that are off. You can add them in Google at any time.
     ```
     https://www.googleapis.com/auth/admin.directory.user
     https://www.googleapis.com/auth/admin.directory.group
     https://www.googleapis.com/auth/admin.directory.group.member
     https://www.googleapis.com/auth/admin.directory.orgunit
     https://www.googleapis.com/auth/admin.directory.domain
     https://www.googleapis.com/auth/admin.directory.user.security
     https://www.googleapis.com/auth/admin.reports.audit.readonly
     https://www.googleapis.com/auth/cloud-identity.policies.readonly
     https://www.googleapis.com/auth/admin.reports.usage.readonly
     https://www.googleapis.com/auth/apps.licensing
     https://www.googleapis.com/auth/gmail.settings.basic
     https://www.googleapis.com/auth/gmail.settings.sharing
     https://www.googleapis.com/auth/admin.datatransfer
     https://www.googleapis.com/auth/drive
     https://www.googleapis.com/auth/drive.file
     https://www.googleapis.com/auth/drive.readonly
     https://www.googleapis.com/auth/calendar
     https://www.googleapis.com/auth/admin.directory.device.mobile
     https://www.googleapis.com/auth/admin.directory.resource.calendar.readonly
     https://www.googleapis.com/auth/admin.directory.resource.calendar
     https://www.googleapis.com/auth/apps.groups.settings
     https://www.googleapis.com/auth/ediscovery
     https://www.googleapis.com/auth/admin.directory.userschema
     https://www.googleapis.com/auth/admin.directory.user.readonly
     https://www.googleapis.com/auth/admin.directory.group.readonly
     https://www.googleapis.com/auth/admin.directory.orgunit.readonly
     https://www.googleapis.com/auth/admin.directory.domain.readonly
     ```

     | Feature | What Helios does with it | Without it | Scopes |
     |---|---|---|---|
     | Connect and sync (required) | Users, groups, group members, org units and domains. | Helios cannot connect. | `admin.directory.user`, `admin.directory.group`, `admin.directory.group.member`, `admin.directory.orgunit`, `admin.directory.domain` |
     | Connected apps and sign-out | Lists connected third-party apps, removes their access, signs people out, backup codes and app passwords. | No connected apps list; offboarding cannot remove app access or sign the person out. | `admin.directory.user.security` |
     | Activity and audit log | Google's admin and sign-in logs: activity feed, sign-in history, app access requests and decisions. | No activity feed or sign-in history; the app register cannot show requests or decisions. | `admin.reports.audit.readonly` |
     | App access setting | Reads Google's setting for unconfigured third-party apps. | The app register sees only changes to that setting, not the setting itself. | `cloud-identity.policies.readonly` |
     | Usage reports | Licence totals: how many licences you have, for the editions Google reports a total for. | Licence totals are not shown. | `admin.reports.usage.readonly` |
     | Licences | Reads, assigns and removes Google Workspace licences. | No licence view; onboarding cannot assign licences, and the snapshot an offboarding takes has no licence list. | `apps.licensing` |
     | Mail settings | Signatures, forwarding, out-of-office replies and mailbox delegation. | No signature management; offboarding cannot forward mail or delegate the mailbox. | `gmail.settings.basic`, `gmail.settings.sharing` |
     | Hand over Drive and Calendar | Transfers a departing person's Drive files and calendars. | Offboarding cannot hand over Drive files or calendars. | `admin.datatransfer` |
     | Drive sharing | Finds and removes sharing outside your organisation; stores files Helios creates. | No external sharing audit and no bulk removal of sharing. | `drive`, `drive.file`, `drive.readonly` |
     | Calendars | Manages people's calendars and their sharing. | Lifecycle actions cannot change calendars or calendar sharing. | `calendar` |
     | Mobile devices | Lets the Google API proxy read and act on synced phones and tablets. No page lists them, and offboarding does not block or wipe them. | The Google API proxy cannot reach mobile devices. | `admin.directory.device.mobile` |
     | Rooms and equipment | Buildings, meeting rooms and equipment. | No rooms and equipment page. | `admin.directory.resource.calendar.readonly`, `admin.directory.resource.calendar` |
     | Group settings | Applies a group's settings when it is created from a scenario. | Groups are created with Google's default settings. | `apps.groups.settings` |
     | Vault holds | Places a Vault hold before an account is deleted (Business Plus and above). | Offboarding cannot place a Vault hold. | `ediscovery` |
     | Custom user attributes | Adds Helios fields to the Google user record. | Helios-specific fields stay in Helios only. | `admin.directory.userschema` |
     | Read-only API relay | Lets the API relay use read-only access for reads. | The API relay cannot narrow reads to read-only. | `admin.directory.user.readonly`, `admin.directory.group.readonly`, `admin.directory.orgunit.readonly`, `admin.directory.domain.readonly` |
     | Mail Search (optional, off by default) | Finds a message you name in every mailbox and moves copies to Trash or back. Headers only; never permanent delete. | Mail Search cannot run. | `gmail.modify` |

     **Mail Search is opt-in.** It is the only feature that reaches people's
     mail, so it is not in the list above and the setup screen leaves it
     unticked. To turn it on later, add this scope to Helios's client:
     ```
     https://www.googleapis.com/auth/gmail.modify
     ```
     See [mail-search.md](mail-search.md).

     > **Source of truth:** `PERMISSION_FEATURES` in
     > [`backend/src/config/google-scopes.ts`](../../backend/src/config/google-scopes.ts).
     > A test fails if the list above and that file drift apart.
     >
     > Whoever controls the server Helios runs on controls this access to your
     > Google Workspace. Keep it private.
3. Click **"Authorize"**

## Step 4: Configure in Helios

The four screens are described one by one in [install.md](install.md), step 9.
In short:

1. Sign in to Helios as an administrator.
2. Go to **Settings**. On the **Google Workspace** tab, click **Enable**.
3. **Upload Service Account:** choose the JSON file downloaded in Step 2.4.
4. **Configure Domain:** enter your Workspace domain and the address of a super
   admin.
5. **Test Connection:** press **Test Connection** and wait for **Connection
   Verified!**
6. **Complete Setup:** check the summary and press **Complete Setup**.

The first sync starts by itself.

## Step 5: Verify Setup

1. Go to **Users**. Your Google Workspace users appear within a minute or two.
2. To sync again at any time, run `gw sync all` in the Developer Console.

## Troubleshooting

### Common Issues and Solutions

#### ❌ "Invalid grant" Error
**Cause:** Domain-Wide Delegation not properly configured
**Solution:**
1. Verify Client ID in Google Admin Console matches service account
2. Ensure all OAuth scopes are added exactly as shown
3. Confirm admin email is a Super Admin account

#### ❌ "Unauthorized client" Error
**Cause:** OAuth scopes missing or incorrect
**Solution:**
1. Go back to Google Admin Console
2. Edit the Domain-Wide Delegation entry
3. Add the scopes Settings > Google Workspace lists as missing (or every scope
   from Step 3.3). A feature whose scopes are missing stays off and the rest keep
   working; **Check now** there confirms what Google granted
4. Re-authorize

#### ❌ "Connection failed" Error
**Cause:** Service account file invalid or wrong admin email
**Solution:**
1. Verify JSON file is from YOUR Google Cloud project
2. Confirm admin email has Super Admin privileges
3. Re-download service account key if needed

#### ❌ "0 users synced"
**Cause:** Permissions issue or wrong domain
**Solution:**
1. Verify Domain-Wide Delegation is authorized
2. Check admin email belongs to the correct domain
3. Ensure Admin SDK API is enabled in Google Cloud

#### ❌ "Service account key creation is disabled" (can't download the JSON key)
**Cause:** Your Google Cloud **organization** enforces the org policy
`iam.disableServiceAccountKeyCreation` (Google's **"Secure by Default"** posture),
which blocks service-account key creation org-wide. Newer Google organizations
have this enabled by default, so **Step 2.4** fails before you ever reach Helios.
**Solution:** an **Organization Policy Administrator** (`roles/orgpolicy.policyAdmin`)
adds a one-time exception:
1. Google Cloud Console → **IAM & Admin** → **Organization Policies**
2. Search **"Disable service account key creation"**
   (`constraints/iam.disableServiceAccountKeyCreation`)
3. **Manage policy** → **Override parent's policy**
4. **Add a rule** → set **Enforcement: Off**
   *(the console rejects an empty override with "At least one rule is required" —
   you must add a rule, not just flip the top toggle)*
5. **Set policy**, then wait ~1 minute for it to propagate
6. Return to the service account → **Keys** → **Add key** → **Create new key** →
   **JSON**
7. For security, re-tighten the policy afterward — or scope the exception to only
   the project that holds this service account, rather than the whole org.

#### ❌ Pre-filled Domain-Wide Delegation link won't open or won't authorize
**Cause:** browser pop-up blocking, a password re-check, or propagation delay.
**Solution:**
- **Nothing opened:** your browser blocked the pop-up — copy the link and paste it
  into the address bar of the same tab.
- **Asked for your password:** Google re-verifies your identity before authorizing
  delegation. Re-enter your admin password and continue.
- **Authorized, but Test Connection still fails:** delegation changes take a few
  minutes to propagate. Wait a minute and click **Test Connection** again.

## Security Best Practices

### DO ✅
- Create service account in YOUR organization's Google Cloud project
- Keep service account JSON file secure
- Regularly rotate service account keys (every 90 days)
- Monitor API usage in Google Cloud Console
- Use a dedicated service account for Helios only

### DON'T ❌
- Share service accounts between organizations
- Use personal Google accounts for service accounts
- Store service account files in version control
- Share your service account with vendors or partners
- Use the same service account for multiple applications

## Sync Configuration Options

### Automatic Sync Intervals
Available in **Settings** > **Advanced**:
- Every 5 minutes (for critical changes)
- Every 15 minutes (recommended)
- Every 30 minutes
- Every 1 hour
- Every 2 hours
- Every 4 hours
- Every 8 hours
- Once per day

### Conflict Resolution
Configure how to handle data conflicts:
- **Platform Wins:** Google Workspace data overwrites local
- **Local Wins:** Local changes override Google Workspace
- **Manual:** Ask for each conflict

## Support and Help

### Getting Help
- **Documentation:** Check this guide first
- **Logs:** Review sync logs in Settings > Advanced
- **Support:** Contact your Helios administrator

### Useful Links
- [Google Cloud Console](https://console.cloud.google.com)
- [Google Admin Console](https://admin.google.com)
- [Google Workspace Admin SDK Documentation](https://developers.google.com/admin-sdk)
- [Domain-Wide Delegation Guide](https://developers.google.com/admin-sdk/directory/v1/guides/delegation)

## Checklist

Before marking setup as complete, verify:

- [ ] Google Cloud project created
- [ ] Service account created with JSON key downloaded
- [ ] Admin SDK API enabled
- [ ] Domain-Wide Delegation configured with Client ID
- [ ] OAuth scopes added and authorized (all of Step 3.3, or at least Connect and sync)
- [ ] Service account uploaded to Helios
- [ ] Test connection successful
- [ ] Initial sync completed
- [ ] Users visible in Directory
- [ ] Automatic sync interval configured

---

**Remember:** Your service account provides full access to your Google Workspace directory. Keep it secure and never share it with other organizations.