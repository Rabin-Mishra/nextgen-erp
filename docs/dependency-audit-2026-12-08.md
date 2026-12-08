# Dependency audit — 2026-12-08

Command: `npm audit --omit=dev` (Node 22, lockfile at commit time).
Result: **40 vulnerabilities — 5 critical, 20 high, 14 moderate, 1 low.**

No dependency versions were changed. `npm audit fix --dry-run` (without `--force`)
crashed inside npm itself (`TypeError: Cannot read properties of null (reading 'edgesOut')`
in `@npmcli/arborist` `#loadPeerSet`), so it was not possible to verify that a fix would
touch only `package-lock.json` without a major upgrade. Per policy, nothing was applied.

## Critical / high findings that reach the production runtime

| Package (installed) | Severity | Advisories (examples) | Fixed in | Why not applied |
|---|---|---|---|---|
| `next` 16.2.6 (direct, pinned) | critical | GHSA-6gpp-xcg3-4w24 (middleware/proxy bypass), GHSA-2xp9-vwfh-vxw4 & GHSA-2464-fhr4-w9xw (RCE in Image Optimization), GHSA-673q-mjm6-r5xr (RCE in `use cache`), GHSA-955p-x3mx-jcvp (server function endpoint disclosure), GHSA-m99w-x7hq-7vfj / GHSA-p3m5-59mp-jv5r (Server Actions DoS), GHSA-89xv-2m56-2m9x (SSRF in Server Actions), several cache-poisoning advisories | `next@16.5.1` | Outside the pinned version in `package.json`; needs a deliberate framework upgrade + regression test |
| `next-auth` 5.0.0-beta.31 / `@auth/core` 0.41.2 | critical | GHSA-8fpg-xm3f-6cx3 (config errors can break existence-based auth checks), GHSA-7rqj-j65f-68wh (email normalisation), GHSA-xmf8-cvqr-rfgj (`getToken()` crash on malformed Bearer), GHSA-x445-f3h2-j279 (OAuth cookie binding; app uses Credentials only) | newer `next-auth` 5 beta / `@auth/core` > 0.41.2 | `npm audit fix` crashed; auth-library upgrade should be tested on its own |
| `xlsx` 0.18.5 (direct) | high | GHSA-4r6h-8v6p-xvw6 (prototype pollution), GHSA-5pgg-2g8v-p4x9 (ReDoS) | no fix on npm | Used only to *write* Excel exports in `src/lib/export/*` (no untrusted parsing found); replacement is a product decision |
| `zod` 3.25.76 (direct) | high | GHSA-mrhx-c7xc-m3w5 (memory exhaustion on oversized constrained collections) | `zod@4.6.7` | Major upgrade (v3 → v4) |
| `sharp` (via `next`) | high | GHSA-f88m-g3jw-g9cj, GHSA-rgj7-g3m4-5g8c, GHSA-wq5f-xc86-pv6w (libvips/libheif/librsvg) | via `next@16.5.1` | Tied to the `next` upgrade |
| `postcss` (via `next`) | high | GHSA-qx2v-qp2m-jg93, GHSA-6g55-p6wh-862q, GHSA-fxqj-rqcc-2cmp, GHSA-r28c-9q8g-f849 | via `next@16.5.1` | Tied to the `next` upgrade (build-time CSS processing) |

## Critical / high findings in tooling listed under `dependencies`

These come from CLI tooling that is declared in `dependencies` (`prisma`, `shadcn`) or
from build tooling, and are not imported by application code at runtime:
`proxy-addr` (critical), `cross-spawn` (critical; Windows-only advisories),
`@modelcontextprotocol/sdk`, `hono`, `body-parser`, `mysql2`, `effect`, `deepmerge-ts`,
`@prisma/config`, `prisma`, `shadcn`, `fast-uri`, `ip-address`, `js-yaml`, `nanoid`,
`brace-expansion`, `browserslist`, `source-map-js` (high). npm reports all of them as
fixable by `npm audit fix` (non-force), which could not be run (see above).

## Recommended follow-up

1. Upgrade `next` to `16.5.1` or later on a separate branch and run the full test suite.
2. Upgrade `next-auth` to the latest v5 release (`@auth/core` > 0.41.2).
3. Re-run `npm audit fix` with a newer npm (the arborist crash is an npm bug), or
   regenerate the lockfile, then re-audit.
4. Consider moving `prisma` and `shadcn` CLIs to `devDependencies`, and evaluate a
   maintained replacement for `xlsx`.
