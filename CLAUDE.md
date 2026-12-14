<!-- OPENSPEC:START -->
# OpenSpec Instructions

These instructions are for AI assistants working in this project.

Always open `@/openspec/AGENTS.md` when the request:
- Mentions planning or proposals (words like proposal, spec, change, plan)
- Introduces new capabilities, breaking changes, architecture shifts, or big performance/security work
- Sounds ambiguous and you need the authoritative spec before coding

Use `@/openspec/AGENTS.md` to learn:
- How to create and apply change proposals
- Spec format and conventions
- Project structure and guidelines

Keep this managed block so 'openspec update' can refresh the instructions.

<!-- OPENSPEC:END -->

# 🤖 CLAUDE.md - AI Development Instructions for Helios Client Portal

**Project:** Helios Client Portal - Single Organization Management System
**Purpose:** Self-hosted/SaaS portal for individual organizations to manage their workspace
**Status:** 85% Complete - Core functionality working, needs Google Workspace integration completion
**Architecture:** Single-tenant (one organization per installation)

## Commits and identity

These are org-wide standing rules (canonical: the private `obilabs/north-star` repo,
`PRINCIPLES.md` → Engineering). They are repeated here because this is where an agent
working in Helios looks.

- Commit as `Michael Agu <36439190+openmoto@users.noreply.github.com>` (or your own
  GitHub noreply address). Never a personal webmail address: GitHub push protection
  and the shared hygiene workflow reject it.
- **No AI co-author trailers** (`Co-authored-by: Claude …`) and no "Generated with
  Claude Code" lines in commits or PR bodies. AI is a tool, not a per-commit author;
  AI-assisted development is disclosed once, in the README. `.claude/settings.json`
  in this repo turns that attribution off — keep it committed.
- Work on a branch and land it through a pull request. Never commit to, force-push or
  `git branch -f` `main`.
- This is a public repository: commit messages, PR titles and PR bodies use routine
  engineering wording. Never narrate a security finding in public; the reasoning
  lives in the private north-star repo.

## Upgrades and releases

Read `docs/UPGRADING.md` ("Rules for changes to Helios") before changing the
schema, a dependency, or anything another ObiLabs product calls. In short:

- Schema changes are new, additive, re-runnable migration files. No renames or
  drops inside a major. Never edit a merged migration.
- A dependency major that touches sign-in, sessions or stored data is a
  migration: test it against a database from the previous build with an existing
  account, not only against a fresh one.
- Anything an admin would notice after upgrading gets a line in the upgrade
  notes in `docs/UPGRADING.md`, in the same PR.
- Merging to `main` publishes `edge`, not a release. A version is tagged only
  through the gate in `docs/RELEASING.md`.

## 🎯 CRITICAL: This is NOT Multi-Tenant

**IMPORTANT:** This is the CLIENT PORTAL for single organizations.
- ❌ NO tenant switching
- ❌ NO multi-tenant features
- ❌ NO platform owner roles
- ✅ ONE organization per installation
- ✅ Organization admins and users only
- ✅ Self-service for end users

## ⚠️ Common Pitfall: "Tenant" vs "Organization" Terminology

**CRITICAL:** You may see some older code or comments mentioning "tenant". **Ignore these - they are legacy artifacts.**

### Use This (Correct):
- ✅ `organization`, `organizationId`, `organization_id`
- ✅ Database table: `organizations`
- ✅ Foreign keys: `organization_id`
- ✅ Variables: `organizationId`, `orgId`

### Never Use This (Legacy):
- ❌ `tenant`, `tenantId`, `tenant_id`
- ❌ Database table: `tenants` (doesn't exist!)
- ❌ Any multi-tenant terminology

The codebase previously experimented with multi-tenant architecture but was changed to single-organization design. Some variable names still reference "tenant" but they actually work with the `organizations` table.

**If you see a file referencing a `tenants` table, it's broken dead code that should be deleted.**

## ⚠️ REQUIRED READING: Agent Development Rules

**Before making any changes, read `AGENT-RULES.md`** which contains:
- Correct database table and column names
- Google Workspace API scope requirements
- Test environment configuration
- Common mistakes to avoid

**Critical points:**
- Use `modules` table, NOT `available_modules`
- Use `slug` column, NOT `module_key`
- Use full OAuth scopes, NOT readonly versions
- Always trigger initial sync when enabling integrations

## 📁 Project Structure

```
helios/
├── CLAUDE.md                    ← THIS FILE
├── README.md                    ← Project overview
├── PROJECT-TRACKER.md           ← Progress tracking
├── ARCHITECTURE.md              ← System architecture
├── DESIGN-SYSTEM.md             ← UI/UX design system
├── docker-compose.yml           ← Local development
├── .env.example                 ← Configuration template
│
├── docs/                        ← Organized documentation
│   ├── guides/                 ← Setup and user guides
│   ├── architecture/           ← Technical architecture
│   ├── features/               ← Feature documentation
│   └── archive/                ← Historical notes
│
├── frontend/                    ← React TypeScript application
│   ├── src/
│   │   ├── components/         ← Reusable components
│   │   ├── pages/             ← Page components
│   │   ├── contexts/          ← React contexts
│   │   ├── services/          ← API service layer
│   │   └── config/            ← Configuration
│   └── package.json
│
├── backend/                     ← Node.js Express API
│   ├── src/
│   │   ├── routes/            ← API endpoints
│   │   ├── services/          ← Business logic
│   │   ├── middleware/        ← Auth, validation
│   │   └── database/          ← DB connection & migrations
│   └── package.json
│
└── database/                    ← PostgreSQL migrations
    ├── README.md               ← Database documentation
    └── migrations/             ← Schema migrations (001-024)
```

## 🏗️ Database Schema (Single Organization)

```sql
-- Core tables for single organization
organizations (              -- Single record per installation
  id, name, domain,
  settings, created_at
)

organization_users (          -- Users within the organization
  id, email, password_hash,
  first_name, last_name,
  role, is_active
)

organization_settings (       -- Organization configuration
  id, organization_id,
  google_workspace_enabled,
  microsoft_365_enabled,
  settings
)

modules (                     -- Available integration modules
  id, name, slug,
  is_enabled, config
)

-- Google Workspace specific (when module enabled)
gw_credentials (
  id, organization_id,
  service_account_key,
  admin_email, domain
)

gw_synced_users (            -- Cached from Google Workspace
  id, organization_id,
  email, name, department,
  last_sync_at
)
```

## 🎨 UI/UX Requirements

### Professional Business Application
- Clean, modern interface inspired by JumpCloud
- Collapsible sidebar navigation
- Responsive design for desktop, tablet, mobile
- Professional color scheme (purple primary, neutral grays)
- NO developer/technical aesthetics
- **IMPORTANT:** Follow DESIGN-SYSTEM.md for all UI components

### Design System
**All new components and updates MUST follow the design system documented in `DESIGN-SYSTEM.md`**

Key design principles:
- ✅ **Lucide React icons** (16px, monochrome, stroke-based)
- ✅ **Purple primary color** (#8b5cf6) for interactive elements
- ✅ **Subtle neutral grays** for structure and text
- ✅ **NO emojis** in production UI
- ✅ **Consistent spacing** using defined scale (4px-48px)
- ✅ **Professional typography** (11px-28px scale)
- ✅ **48px fixed table row heights**
- ✅ **Subtle hover states** (#f9fafb backgrounds)

**Before making UI changes:**
1. Read DESIGN-SYSTEM.md
2. Use Lucide icons, not emojis
3. Apply color palette from design system
4. Use consistent spacing and typography scales
5. Test responsive breakpoints

### Key Pages
1. **Setup Flow** (First time only)
   - Organization creation
   - Admin account setup
   - Module selection

2. **Dashboard** (Main view)
   - Organization statistics
   - Quick actions
   - Recent activity
   - Module status cards

3. **Settings** (Configuration)
   - Modules tab (enable/disable integrations)
   - Organization tab (name, domain, branding)
   - Users tab (manage organization users)
   - Security tab (passwords, 2FA, sessions)
   - Advanced tab (sync settings, API keys)

4. **Directory** (When Google Workspace enabled)
   - Users list (synced from Google)
   - Groups management
   - Organizational units

## 🔌 Module System

### Google Workspace Module
```typescript
interface GoogleWorkspaceModule {
  enabled: boolean;
  configured: boolean;
  credentials: {
    serviceAccountKey: JSON;
    adminEmail: string;
    domain: string;
  };
  syncSettings: {
    autoSync: boolean;
    interval: number;
    conflictResolution: 'platform_wins' | 'google_wins';
  };
}
```

### Module Activation Flow
1. Click "Enable Google Workspace" in Settings > Modules
2. Configuration wizard appears
3. Upload service account JSON
4. Enter admin email for delegation
5. Test connection
6. Configure sync settings
7. Initial sync runs
8. Module shows as active

## 🔒 Security Requirements

### Authentication
- Email/password for organization users
- JWT tokens (8 hour expiry)
- Refresh tokens (7 day expiry)
- Optional 2FA support

### Authorization
```typescript
enum UserRole {
  ADMIN = 'admin',        // Full organization access
  MANAGER = 'manager',    // Department management
  USER = 'user'          // Self-service only
}
```

### Data Protection
- Passwords: bcrypt with cost 12
- Service accounts: AES-256 encryption
- Sessions: Redis with TTL
- API: Rate limiting per IP

## 🚀 Development Priorities

### Immediate (Must Complete)
1. Fix database schema to use 'organization' not 'tenant'
2. Complete Google Workspace configuration wizard
3. Implement sync functionality
4. Add user self-service features
5. Polish UI/UX consistency

### Short-term (This Week)
1. Add Microsoft 365 module (structure only)
2. Implement audit logging
3. Add data export features
4. Create admin documentation

### Long-term (Future)
1. Additional modules (Slack, Okta, etc.)
2. Advanced reporting
3. Workflow automation
4. Mobile app

## 🐳 Docker Testing — two build paths

The **tag tells you which path produced an image**. Full rationale lives in
`obilabs-platform/CLAUDE.md`; the rules are identical across all four repos.

**Inner loop — build from source.** Costs nothing and does not depend on GitHub
Actions being up (on 2026-08-21 it was not — the account hit its billing limit
and every build in every repo failed for hours).

```bash
V=local-$(git rev-parse --short HEAD)
HELIOS_VERSION=$V docker compose build backend frontend
HELIOS_VERSION=$V docker compose up -d
docker compose logs -f backend
```

The `local-` prefix is deliberate: an untagged local build takes the compose
default and silently shadows the CI image of that name in your daemon, so you
test one artifact and ship another. Never `docker push` a `local-*` tag.

**Testing a CI build.** Helios's tagging currently DIFFERS from the other repos,
and it is the odd one out:

| | helios today | aegis / mtp / control-plane |
|---|---|---|
| per-commit tag | `1b94cc0` (bare, no prefix) | `sha-1840629` |
| `latest` | **moves** — tracks tip of main | frozen at the last `v*` (none exist) |
| `edge` | **does not exist** | tip of main |

So on Helios `HELIOS_VERSION=latest` currently means "tip of main", while the
same string on Aegis means "a frozen image from 2026-08-17". Do not carry an
assumption from one repo to the other. PR #59 aligns Helios with the rest
(`sha-` prefix, `edge` on main, `latest` reserved for `v*` releases).

**Ordering note:** the compose default moves from `latest` to `edge` in PR #60,
but `edge` is not published until **#59 merges and a build runs**. Merging #60
first makes `docker compose pull` fail with `manifest unknown`. That is a loud
failure rather than a silent stale pull, but the order still matters: #59 →
build → #60.

## 🛠️ Development Commands

```bash
# Start development environment
cd helios
docker-compose up -d

# Run backend
cd backend
npm install
npm run dev

# Run frontend
cd frontend
npm install
npm run dev

# Access applications
Frontend: http://localhost:3000
Backend: http://localhost:3001
Database: postgresql://postgres:postgres@localhost:5432/helios
```

## ⚠️ Common Pitfalls to Avoid

### DON'T Add These Features
- ❌ Tenant switching
- ❌ Multi-organization support
- ❌ Platform owner roles
- ❌ MSP features
- ❌ Client management
- ❌ Billing aggregation

### DO Focus On These
- ✅ Single organization excellence
- ✅ Module integration quality
- ✅ User self-service
- ✅ Security and compliance
- ✅ Performance optimization
- ✅ Clear documentation

## ⚠️ Dependency Pinning Rules (Learned the Hard Way)

Helios is the basis for Aegis. When creating derived projects, follow these rules to avoid regressions:

### Pin Versions Properly
- **Docker builds without lockfiles** resolve `^` ranges to latest — which may include breaking majors
- `better-auth`: Now `~1.7.x` (moved from `~1.6.x` on 2026-11-25; upstream fixes now ship only on the 1.7 line). Three things 1.7 enforces that 1.6 did not, each handled in migration 103 and `backend/src/lib/auth.ts`: (1) it validates its tables at start-up and refuses to run on a mismatch; (2) a password account must have `account_id` equal to the user's id, not the email, or sign-in returns "user not found"; (3) it needs Node 22. Keep `@better-auth/passkey` version-matched to `better-auth`. Helios still uses only `twoFactor` and passkey, never better-auth's `apiKey`. Before any future bump, run the setup-and-login browser tests against a database from the previous release, not only a fresh one.
- `@obilabs/email`: `^0.3.0`. It requires nodemailer 10 itself (no override) and greets the SMTP server with the sender's domain; with a dotless container hostname nodemailer otherwise greets as `[127.0.0.1]`, which Google's SMTP relay refuses.
- `zod`: Use `^4.1.0` (Zod 4). better-auth 1.4.x requires Zod 4 features (`z.ipv4()`, `z.record()` with 2 args)
- When starting a new project from Helios patterns, copy the **exact** dependency versions, not older baselines

### Helios Baseline Versions (Current)
```json
{
  "better-auth": "~1.7.28",
  "zod": "^4.1.13"
}
```

### API Key Patterns to Port
Helios has typed API key infrastructure that derived projects should replicate:
- `backend/src/utils/apiKey.ts`: timing-safe `verifyApiKey()`, `validateApiKeyFormat()`, and `hasPermission()`. Scope names are Helios's permission names from `@obilabs/core` (`<thing>:<verb>`, e.g. `people:read`), the same list roles use; never define a permission name in Helios (a new one is added to core). Route guards use the one `requirePermission(name)` in `middleware/require-permission.ts`
- These patterns are more secure than a basic hash-and-compare approach
- Aegis is currently missing these — they need to be ported

## 📋 Testing Checklist

### Setup Flow
- [ ] Organization creation works
- [ ] Admin account creation succeeds
- [ ] Login/logout cycle functions
- [ ] Password reset works

### Google Workspace Module
- [ ] Enable button shows for admins
- [ ] Configuration wizard appears
- [ ] Service account validates
- [ ] Test connection succeeds
- [ ] Initial sync pulls users
- [ ] Auto-sync runs on schedule
- [ ] Manual sync button works

### Security
- [ ] JWT expiry honored
- [ ] Refresh tokens work
- [ ] Rate limiting enforced
- [ ] Invalid tokens rejected

## 🎯 Success Metrics

### Technical
- Page load < 2 seconds
- API response < 200ms (p95)
- 99.9% uptime capability
- Zero security vulnerabilities

### User Experience
- Setup completion < 5 minutes
- Intuitive navigation (no training needed)
- Mobile responsive
- Accessible (WCAG 2.1 AA)

### Business
- Production ready
- Scalable to 10,000 users per organization
- Module system extensible
- Clear upgrade path

## 📝 API Conventions

### Endpoints
```
POST   /api/setup/organization       - Initial setup
POST   /api/auth/login              - User login
POST   /api/auth/refresh            - Refresh token
GET    /api/organization/dashboard  - Dashboard data
GET    /api/modules                 - List modules
POST   /api/modules/google/enable   - Enable Google Workspace
POST   /api/modules/google/sync     - Manual sync
GET    /api/users                   - Organization users
```

### Response Format
```json
{
  "success": true,
  "data": { ... },
  "message": "Optional message",
  "error": null
}
```

## 🚫 CRITICAL RULES

### RULE 1: Single Organization Only
This portal manages ONE organization. Never add multi-tenant features.

### RULE 2: User-Friendly Language
Use "Organization" not "Tenant"
Use "Workspace" not "Directory"
Use "Team Members" not "Users" (in UI)

### RULE 3: Module Boundaries
Each module is independent. Don't create dependencies between modules.

### RULE 4: Security First
Never store plaintext passwords
Always encrypt service account keys
Each organization MUST use their own service account (see SECURITY-SERVICE-ACCOUNTS.md)
Validate all inputs
Sanitize all outputs

### RULE 5: Professional UI
This is for business users, not developers
Keep it clean and simple
Avoid technical jargon in UI

## 🔒 Security Documentation

### Required Reading for Google Workspace Integration
- **SECURITY-SERVICE-ACCOUNTS.md** - Critical security requirements for service accounts
- **GOOGLE-WORKSPACE-SETUP-GUIDE.md** - Step-by-step setup guide for clients
- **PROVIDER-SETUP-GUIDE.md** - Guide for MSPs/consultants helping clients

### Key Security Principle
**Each organization MUST use their own Google Cloud service account.** Never share service accounts between organizations. This ensures:
- Complete data isolation
- Compliance with regulations
- Client control over access
- Reduced breach impact

## 📒 R&D Documentation (Grant-Critical)

**Required.** After any significant development session, write a summary to `.rd_log/YYYY-MM-DD.md` (gitignored). This is the source of truth for R&D grant claims (e.g., SR&ED) — missing entries are missing claimable hours and unprovable work.

### When to write an entry
- Resolved technical uncertainty (novel integration, debugging, perf, security)
- Tried multiple approaches before something worked
- Made an architecture / library / protocol decision worth recording
- Spent >~1 hour investigating a problem
- Anything you'd want to defend in a grant audit

### Format
```markdown
# YYYY-MM-DD

## [Feature / area worked on]
- **Technical uncertainty:** what was unclear at the start
- **Approaches tried:** enumerate (including dead ends — they count)
- **What worked / didn't:** outcome
- **Time spent:** rough hours
- **Architecture decisions:** if any, with rationale
```

Append to today's file if one already exists — do not overwrite. Entries should reference commit SHAs / PR numbers when relevant so a reviewer can cross-check.

### Workflow integration
- Bake into the build/test cycle: after a feature passes its regression suite, write the R&D entry **before** moving to the next task. Treat it as part of "done."
- The supervisor agent audits `.rd_log/` on session close. Days with significant commits but no log entry get flagged and must be backfilled from `git log` + commit messages.
- Backfilling stale days is acceptable but lossy — write the entry while the uncertainty is still fresh.

---

**Remember:** This is the CLIENT portal for single organizations.
For multi-tenant MSP features, see helios-mtp.
For platform management, see helios-owner.
