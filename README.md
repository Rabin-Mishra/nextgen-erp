# NextGen ERP – Secure ERP for a Construction-Materials Distributor

A production-grade Enterprise Resource Planning (ERP) system for a construction-materials distributor, built with **Next.js 16**, **TypeScript**, **Prisma ORM** and **PostgreSQL**. It covers inventory, purchasing, sales, project job costing, double-entry accounting and reporting, with role-based access control across every module.

---

## 📑 Contents

- [System Architecture](#️-system-architecture)
- [Request Lifecycle](#-request-lifecycle)
- [Security](#-security)
- [CI/CD and Deployment](#-cicd-and-deployment)
- [Branch Strategy](#-branch-strategy)
- [Modules](#-modules)
- [Tech Stack](#️-tech-stack)
- [Getting Started](#-getting-started-local-development)
- [Environment Variables](#-environment-variables)
- [Database Management](#️-database-management)

---

## 🏗️ System Architecture

The application is a single Next.js codebase that serves both the user interface (React Server and Client Components) and the backend (Route Handlers and Server Actions). It runs serverless on Vercel and talks to a managed PostgreSQL database on Supabase through the PgBouncer connection pooler.

```mermaid
flowchart LR
    U["👤 User<br/>(browser)"] -->|HTTPS| EDGE

    subgraph VERCEL["Vercel (serverless)"]
        EDGE["Proxy (src/proxy.ts)<br/>login + page RBAC"] --> APP
        subgraph APP["Next.js 16 App Router"]
            RSC["React Server<br/>Components"]
            SA["Server Actions /<br/>Route Handlers<br/>(own auth checks)"]
        end
        SA --> VAL["Zod<br/>input validation"]
        VAL --> SVC["Module services<br/>(sales, inventory, ledger…)"]
        SVC --> ORM["Prisma ORM"]
        RSC --> ORM
    end

    ORM -->|pooled connections| POOL["PgBouncer<br/>(Supabase pooler)"]
    POOL --> DB[("PostgreSQL<br/>(Supabase)")]
    SVC -->|transactional email| MAIL["Resend"]
    APP -->|PDF invoices / Excel exports| U
```

**Why connection pooling?** Serverless functions open many short-lived database connections. Routing them through PgBouncer keeps the connection count bounded, so the database stays stable under bursts of traffic.

---

## 🔄 Request Lifecycle

Page requests are checked by the proxy (login + `view` permission for the module). The proxy does not cover `/api` routes, and server actions can be invoked directly by POST, so every server action and API route also performs its own authorisation check before touching data. The only unauthenticated entry points are the login/NextAuth handler, the password-reset actions and `/api/health`.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Proxy as Proxy (src/proxy.ts)
    participant Auth as Auth.js (JWT session)
    participant Action as Server Action
    participant Zod as Zod schema
    participant DB as Prisma → PostgreSQL

    User->>Proxy: Request /sales/invoices
    Proxy->>Auth: Read and verify session JWT
    alt No valid session (or expired after 5 min idle)
        Proxy-->>User: Redirect to /login
    else Session valid
        Proxy->>Proxy: hasPermission(role, "sales", "view")
        alt Role not allowed
            Proxy-->>User: Redirect to /dashboard?error=unauthorized
        else Role allowed
            Proxy->>Action: Forward request with role header
            Action->>Action: checkServerPermission(module, action) and acting user from session
            Action->>Zod: Validate input
            alt Invalid input
                Zod-->>User: Reject with validation error
            else Valid input
                Action->>DB: Typed query / transaction
                DB-->>Action: Result
                Action-->>User: Rendered page or JSON response
            end
        end
    end
```

---

## 🔐 Security

The controls below are implemented in the code as of this version.

| Control | Implementation |
| --- | --- |
| **Credential login** | Auth.js (NextAuth v5) Credentials provider (`src/auth.ts`). Only active users can sign in; passwords are checked with `bcrypt.compare` against bcrypt hashes. Plaintext passwords are never stored |
| **Session lifetime** | JWT session strategy with `maxAge` of **5 minutes** (`src/auth.ts`). The dashboard layout also signs the user out after 5 minutes without keyboard/mouse activity (`InactivityTimeout`) |
| **Page-level RBAC** | `src/proxy.ts` redirects anonymous users to `/login` and requires `view` permission on the module in the URL (`/dashboard`, `/inventory`, `/sales`, …) |
| **Per-action authorisation** | Every exported server action in `src/modules/*/actions.ts` and every API route under `src/app/api/` checks the caller itself, using `checkServerPermission(module, action)` from `src/auth/permissions.server.ts` (or `getCurrentUser()` plus an explicit role check for user, settings and backup actions). API routes answer `401` without a session; the inventory export and lookups routes answer `403` without permission, and the create/adjust routes return `400` when the underlying action denies it |
| **Server-side acting user** | Records (`createdBy`) and audit-log entries use the logged-in user's id from the session (`getActingUserId()` in `src/auth/session.ts`); server actions do not accept a user id from the browser |
| **Audit logging** | Logins and logouts are written to the `AuditLog` table with browser/device details (`src/auth.ts`); password-reset OTP issue and completion are logged too |
| **Password reset** | 6-digit OTPs from `crypto.randomInt` (CSPRNG), stored only as bcrypt hashes, valid 10 minutes, invalidated after 5 wrong attempts (counted atomically), at most one per minute and 4 per 30 minutes. The flow returns the same response whether or not an account exists or is active (no account enumeration) |
| **Public endpoints** | Besides the login and password-reset pages, the only server-side entry points reachable without a session are `/api/auth/*` (NextAuth), the four password-reset actions and `/api/health` (returns only `status` and `timestamp`) |
| **Guard tests** | `test/security.authorization.test.ts` (run by `npm run test` and in CI) fails if an exported server action or API route lacks an auth check, if `/api/diag` reappears, if `Math.random()` is used for OTPs/tokens, or if an action takes a client-supplied acting-user id. `test/permissions.test.ts` covers the role matrix |
| **Database access** | Prisma's query builder; the only raw queries are parameterised tagged-template `$queryRaw` calls |
| **Secrets** | Read from environment variables; `.env*` files (except `.env.example`) are git-ignored |
| **Financial accuracy** | Currency, tax and stock calculations use **decimal.js** to avoid floating-point rounding errors |

Known gaps are tracked in `docs/dependency-audit-2026-12-08.md` (outdated `next` / `next-auth` with published advisories).

### Roles and access

```mermaid
flowchart TB
    SA["Super Admin"] --> O["Business Owner"]
    O --> M["Manager"]
    M --> SS["Sales Staff"]
    M --> PS["Purchase Staff"]
    M --> V["Viewer (read-only)"]
```

| Role | Typical access |
| --- | --- |
| Super Admin | Full access to every module, including user management |
| Business Owner | Full business access and approvals |
| Manager | Day-to-day operations across modules |
| Sales Staff | Sales, invoicing and customer-facing modules |
| Purchase Staff | Purchasing, vendors and inventory intake |
| Viewer | Read-only access to permitted modules |

The exact module and action rights for each role are defined in `src/auth/permissions.ts`.

---

## 🚀 CI/CD and Deployment

The CI workflow installs, generates the Prisma client, runs the Vitest suite, type-checks and builds every push and pull request. The deploy workflows type-check and build before deploying, but they do not run the test suite or wait for CI, so require the CI check to pass on pull requests before merging to `main`. Staging and production are separate environments.

```mermaid
flowchart LR
    DEV["Developer push /<br/>pull request"] --> CI

    subgraph CI["CI — Test and Build (GitHub Actions)"]
        direction TB
        C1["npm ci"] --> C2["Prisma generate"] --> C2b["Prisma db push"] --> C3["Vitest unit tests"] --> C4["TypeScript check"] --> C5["Production build"]
    end

    CI -->|branch: staging| STG["Deploy — Staging<br/>Vercel preview + schema sync"]
    STG --> UAT["User acceptance<br/>testing"]
    UAT -->|merge to main| PROD["Deploy — Production<br/>Vercel + schema sync"]
```

| Workflow | Trigger | Steps |
| --- | --- | --- |
| **CI — Test and Build** | Push to `main`, `develop`, `staging`; pull requests to `main`, `develop` | Install → Prisma generate → schema push (CI database) → unit tests → TypeScript check → build |
| **Deploy — Staging** | Push to `staging` | Type check → build → deploy to Vercel preview → sync schema |
| **Deploy — Production** | Push to `main` | Type check → build → deploy to Vercel → sync schema |

All deployment credentials (`VERCEL_TOKEN`, `DATABASE_URL`, `NEXTAUTH_SECRET` and others) are stored as encrypted GitHub Actions secrets.

---

## 🌿 Branch Strategy

```mermaid
gitGraph
    commit id: "init"
    branch develop
    checkout develop
    commit id: "dev work"
    branch feature/invoicing
    checkout feature/invoicing
    commit id: "feature"
    checkout develop
    merge feature/invoicing
    branch staging
    checkout staging
    commit id: "UAT"
    checkout main
    merge staging id: "release"
```

| Branch | Purpose |
| --- | --- |
| `main` | Production; auto-deploys |
| `staging` | User acceptance testing; auto-deploys to preview |
| `develop` | Active development |
| `feature/*` | New features |
| `fix/*` | Bug fixes |

---

## 📦 Modules

| Module | Purpose |
| --- | --- |
| **Dashboard** | Real-time KPIs and business overview |
| **Inventory** | Multi-vendor pricing and stock management |
| **Purchase** | Purchase-order lifecycle and vendor management |
| **Sales** | Retail, wholesale and project invoicing |
| **Projects** | Job costing and material tracking |
| **Ledger** | Double-entry accounting |
| **Cash Book** | Daily cash tracking |
| **Incomes / Expenses** | Operating income and expense tracking |
| **Reports** | Profit and loss, balance sheet, trading account |
| **Users** | User and role management |

Invoices and credit notes are generated as PDFs, reports export to Excel, and dates can be shown in the Nepali Bikram Sambat calendar for local invoicing.

---

## 🛠️ Tech Stack

| Layer | Technologies |
| --- | --- |
| **Language** | TypeScript, SQL (via Prisma schema) |
| **Framework** | Next.js 16 (App Router, Turbopack), React 19 |
| **Database** | PostgreSQL (Supabase), Prisma ORM 7, PgBouncer pooling |
| **Auth & security** | Auth.js v5 (JWT sessions, RBAC), bcryptjs, Zod |
| **UI** | Tailwind CSS 4, Radix UI, shadcn/ui, Lucide icons, Recharts, Sonner |
| **Documents** | @react-pdf/renderer (PDF), xlsx (Excel), nepali-date-converter |
| **Precision** | decimal.js |
| **Quality** | Vitest, ESLint, TypeScript strict checks |
| **DevOps** | GitHub Actions, Vercel, Docker (local PostgreSQL) |

---

## 💻 Getting Started (Local Development)

### Prerequisites
- Node.js 20+
- PostgreSQL 16+ (or Docker)
- Git

### Setup

```bash
# Clone the repository
git clone https://github.com/Rabin-Mishra/nextgen-erp.git
cd nextgen-erp

# Copy the environment file and fill in your values
cp .env.example .env

# Install dependencies, generate the Prisma client, push the schema and seed the database
npm run setup

# Start the development server
npm run dev
```

Open http://localhost:3000. Create your administrator account through the seed script, using credentials you set in your local `.env`. Never use default passwords in any shared or deployed environment.

### Run PostgreSQL with Docker

```bash
npm run docker:start   # start the local database container
npm run docker:stop    # stop it
```

---

## 🔑 Environment Variables

Copy `.env.example` to `.env` and fill in:

| Variable | Description | Required |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL connection string | Yes |
| `NEXTAUTH_SECRET` | Random 32-byte secret for signing sessions | Yes |
| `NEXTAUTH_URL` | Application URL (e.g. `https://yourdomain.com`) | Yes |
| `RESEND_API_KEY` | Resend API key for transactional email | Yes |
| `NEXT_PUBLIC_APP_NAME` | Business name shown in the UI | Yes |

Generate a strong `NEXTAUTH_SECRET`:

```bash
openssl rand -base64 32
```

For deployment, add the same values plus `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, `NEXT_PUBLIC_PAN`, `NEXT_PUBLIC_PHONE` and `NEXT_PUBLIC_ADDRESS` as **GitHub Actions secrets** (Settings → Secrets and variables → Actions).

---

## 🗄️ Database Management

```bash
npm run db:studio   # browse the database
npm run db:push     # apply schema changes
npm run db:seed     # load sample data
npm run db:reset    # reset data (keeps admin and warehouses)
npm run backup      # back up the database
```

---

## 👤 Author

**Rabin Mishra** — design, development, security and DevOps
[rabinmishra.com.np](https://rabinmishra.com.np) · [GitHub](https://github.com/Rabin-Mishra) · [LinkedIn](https://www.linkedin.com/in/er-rabin-mishra-3782ba214/)

> **Deployment note:** this repository is the portfolio copy of the project. The client's production instance is deployed from the client's own repository and Vercel account, so the deploy workflows here are disabled; CI (tests, type checks, build) still runs on every pull request and push to `main`.
