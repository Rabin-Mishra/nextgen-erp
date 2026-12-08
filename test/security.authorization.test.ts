/**
 * Static regression guards for authorization.
 *
 * src/proxy.ts excludes /api from its matcher, and Next.js server actions can be
 * invoked directly via POST, so every exported server action and API route handler
 * must enforce authorization itself. These tests parse the source with the
 * TypeScript compiler API and fail if a new export forgets to.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "src");

// Exports that are intentionally reachable without a session.
const PUBLIC_ACTIONS = new Set([
  "requestPasswordReset",
  "verifyOTP",
  "resetPasswordWithToken",
  "resendOTP",
]);
const PUBLIC_ROUTE_FILES = new Set([
  "src/app/api/auth/[...nextauth]/route.ts", // NextAuth handler (login/logout/session)
  "src/app/api/health/route.ts", // liveness probe: returns only {status, timestamp}
]);
const AUTH_CALLS = new Set(["checkServerPermission", "getCurrentUser"]);

function rel(file: string) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function walk(dir: string, filter: (f: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "generated" || entry.name === "node_modules") continue;
      walk(full, filter, out);
    } else if (filter(full)) {
      out.push(full);
    }
  }
  return out;
}

function parse(file: string) {
  return ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
}

function isExported(node: ts.Node) {
  return (ts.getCombinedModifierFlags(node as ts.Declaration) & ts.ModifierFlags.Export) !== 0;
}

/** Real call expressions only (comments and strings do not count). */
function calledNames(node: ts.Node): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (ts.isIdentifier(callee)) names.add(callee.text);
      else if (ts.isPropertyAccessExpression(callee)) names.add(callee.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return names;
}

interface ExportedFn {
  file: string;
  name: string;
  params: string[];
  body: ts.Node | undefined;
  isFunction: boolean;
}

function exportedFunctions(file: string): ExportedFn[] {
  const sf = parse(file);
  const out: ExportedFn[] = [];
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && isExported(st)) {
      out.push({
        file: rel(file),
        name: st.name.text,
        params: st.parameters.map((p) => p.name.getText()),
        body: st.body,
        isFunction: true,
      });
    } else if (ts.isVariableStatement(st) && isExported(st)) {
      for (const d of st.declarationList.declarations) {
        const init = d.initializer;
        const isFn = !!init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
        out.push({
          file: rel(file),
          name: d.name.getText(),
          params: isFn ? (init as ts.ArrowFunction).parameters.map((p) => p.name.getText()) : [],
          body: isFn ? (init as ts.ArrowFunction).body : init,
          isFunction: isFn,
        });
      }
    }
  }
  return out;
}

const actionFiles = fs
  .readdirSync(path.join(SRC, "modules"))
  .map((m) => path.join(SRC, "modules", m, "actions.ts"))
  .filter((f) => fs.existsSync(f));
const routeFiles = walk(path.join(SRC, "app", "api"), (f) => path.basename(f) === "route.ts");

describe("a) every server action and API route enforces authorization", () => {
  it("finds the files it is supposed to guard", () => {
    expect(actionFiles.length).toBeGreaterThanOrEqual(10);
    expect(routeFiles.length).toBeGreaterThanOrEqual(5);
  });

  const actions = actionFiles.flatMap(exportedFunctions);
  it.each(actions.map((a) => [`${a.file} :: ${a.name}`, a] as const))(
    "%s calls checkServerPermission or getCurrentUser",
    (_label, fn) => {
      if (PUBLIC_ACTIONS.has(fn.name)) return;
      expect(fn.body, `${fn.name} has no body`).toBeDefined();
      const calls = calledNames(fn.body!);
      const ok = [...AUTH_CALLS].some((c) => calls.has(c));
      expect(ok, `${fn.file} :: ${fn.name} has no authorization check`).toBe(true);
    }
  );

  const routes = routeFiles.flatMap(exportedFunctions).filter((r) => r.name !== "runtime");
  it.each(routes.map((r) => [`${r.file} :: ${r.name}`, r] as const))(
    "%s calls checkServerPermission or getCurrentUser",
    (_label, fn) => {
      if (PUBLIC_ROUTE_FILES.has(fn.file)) return;
      expect(fn.isFunction, `${fn.file} :: ${fn.name} is not a function handler`).toBe(true);
      const calls = calledNames(fn.body!);
      const ok = [...AUTH_CALLS].some((c) => calls.has(c));
      expect(ok, `${fn.file} :: ${fn.name} has no authorization check`).toBe(true);
    }
  );

  it("the allow-list only names things that still exist", () => {
    const names = new Set(actions.map((a) => a.name));
    for (const n of PUBLIC_ACTIONS) expect(names.has(n), n).toBe(true);
    for (const f of PUBLIC_ROUTE_FILES) expect(fs.existsSync(path.join(ROOT, f)), f).toBe(true);
  });

  it("the public health route exposes only status and timestamp", () => {
    // Collect the keys of every object literal passed as the body of NextResponse.json(...)
    const sf = parse(path.join(SRC, "app/api/health/route.ts"));
    const bodies: string[][] = [];
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        n.expression.getText() === "NextResponse.json" &&
        n.arguments[0] &&
        ts.isObjectLiteralExpression(n.arguments[0])
      ) {
        bodies.push(n.arguments[0].properties.map((p) => p.name!.getText()).sort());
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(bodies.length).toBeGreaterThan(0);
    for (const keys of bodies) expect(keys).toEqual(["status", "timestamp"]);
  });
});

describe("b) diagnostic endpoint is gone", () => {
  it("src/app/api/diag does not exist", () => {
    expect(fs.existsSync(path.join(SRC, "app", "api", "diag"))).toBe(false);
  });
});

describe("c) no Math.random() for OTPs or tokens", () => {
  const SENSITIVE = /otp|token|secret|password|passwd|nonce|salt|reset/i;
  const files = walk(SRC, (f) => /\.(ts|tsx)$/.test(f));

  it("no Math.random() call sits in an OTP/token/secret context", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const sf = parse(file);
      const visit = (n: ts.Node) => {
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.getText() === "Math.random"
        ) {
          // Look at the enclosing statement and the enclosing function's name.
          let stmt: ts.Node = n;
          while (stmt.parent && !ts.isStatement(stmt)) stmt = stmt.parent;
          let fn: ts.Node | undefined = n.parent;
          while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
          const fnName =
            fn && (fn as ts.FunctionDeclaration).name ? (fn as ts.FunctionDeclaration).name!.getText() : "";
          if (SENSITIVE.test(stmt.getText()) || SENSITIVE.test(fnName)) {
            const { line } = sf.getLineAndCharacterOfPosition(n.getStart());
            offenders.push(`${rel(file)}:${line + 1}`);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(offenders).toEqual([]);
  });

  it("the auth module uses node:crypto randomInt and no Math.random at all", () => {
    const src = fs.readFileSync(path.join(SRC, "modules/auth/actions.ts"), "utf8");
    expect(src).not.toMatch(/Math\.random/);
    expect(src).toMatch(/from "node:crypto"/);
    expect(src).toMatch(/randomInt\(100000, 1000000\)/);
  });
});

describe("d) acting user comes from the session, not the client", () => {
  // Actions explicitly named in the hardening task.
  const TASK3: Record<string, string[]> = {
    expenses: ["createExpense", "deleteExpense", "updateExpense"],
    incomes: ["createIncome", "deleteIncome", "updateIncome"],
    inventory: ["createInventoryItem", "deleteInventoryProduct"],
    projects: ["createProject", "updateProject"],
    sales: ["quickSale"],
  };
  const ACTOR_PARAM = /^(userId|passedUserId|createdBy|approvedBy|performedBy|actorId)$/;
  // In these modules a `userId` parameter names the *target* account being managed
  // (e.g. updateUserAction(userId, ...)), not the acting user.
  const TARGET_USER_MODULES = new Set(["users", "auth"]);

  it.each(Object.entries(TASK3))("%s: listed actions exist and take no acting-user parameter", (mod, names) => {
    const fns = exportedFunctions(path.join(SRC, "modules", mod, "actions.ts"));
    for (const name of names) {
      const fn = fns.find((f) => f.name === name);
      expect(fn, `${mod}.${name} not found`).toBeDefined();
      expect(fn!.params.filter((p) => ACTOR_PARAM.test(p)), `${mod}.${name}`).toEqual([]);
    }
  });

  it("no other server action takes an acting-user parameter either", () => {
    const offenders: string[] = [];
    for (const file of actionFiles) {
      const mod = path.basename(path.dirname(file));
      if (TARGET_USER_MODULES.has(mod)) continue;
      for (const fn of exportedFunctions(file)) {
        const bad = fn.params.filter((p) => ACTOR_PARAM.test(p));
        if (bad.length) offenders.push(`${fn.file} :: ${fn.name}(${bad.join(", ")})`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("no action prefers a supplied id over the session (`userId || ...` pattern)", () => {
    const offenders = actionFiles.filter((f) =>
      /\b(userId|passedUserId|createdBy)\s*\|\|/.test(fs.readFileSync(f, "utf8"))
    );
    expect(offenders.map(rel)).toEqual([]);
  });
});
