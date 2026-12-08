import { describe, it, expect } from "vitest";
import { hasPermission } from "../src/auth/permissions";
import type { Action, Module } from "../src/auth/permissions";

const MODULES: Module[] = [
  "dashboard",
  "inventory",
  "purchase",
  "sales",
  "projects",
  "ledger",
  "cashbook",
  "reports",
  "users",
  "expenses",
  "incomes",
];
const ACTIONS: Action[] = ["view", "create", "edit", "delete", "export", "approve"];

describe("hasPermission (role matrix)", () => {
  it("SUPERADMIN can do everything", () => {
    for (const m of MODULES) {
      for (const a of ACTIONS) {
        expect(hasPermission("SUPERADMIN", m, a), `${m}:${a}`).toBe(true);
      }
    }
  });

  it("MANAGER has no access to users", () => {
    for (const a of ACTIONS) {
      expect(hasPermission("MANAGER", "users", a), `users:${a}`).toBe(false);
    }
  });

  it("OWNER has view-only access to users", () => {
    expect(hasPermission("OWNER", "users", "view")).toBe(true);
    for (const a of ACTIONS.filter((x) => x !== "view")) {
      expect(hasPermission("OWNER", "users", a), `users:${a}`).toBe(false);
    }
  });

  it("SALES_STAFF has no ledger, reports, purchase or users access", () => {
    for (const m of ["ledger", "reports", "purchase", "users"] as Module[]) {
      for (const a of ACTIONS) {
        expect(hasPermission("SALES_STAFF", m, a), `${m}:${a}`).toBe(false);
      }
    }
  });

  it("SALES_STAFF cannot delete or approve cashbook or inventory entries", () => {
    expect(hasPermission("SALES_STAFF", "cashbook", "view")).toBe(true);
    expect(hasPermission("SALES_STAFF", "cashbook", "delete")).toBe(false);
    expect(hasPermission("SALES_STAFF", "cashbook", "approve")).toBe(false);
    expect(hasPermission("SALES_STAFF", "inventory", "delete")).toBe(false);
    expect(hasPermission("SALES_STAFF", "expenses", "create")).toBe(false);
  });

  it("VIEWER is read-only", () => {
    for (const m of MODULES.filter((x) => x !== "users")) {
      expect(hasPermission("VIEWER", m, "view"), `${m}:view`).toBe(true);
      for (const a of ACTIONS.filter((x) => x !== "view")) {
        expect(hasPermission("VIEWER", m, a), `${m}:${a}`).toBe(false);
      }
    }
  });

  it("unknown roles are denied", () => {
    expect(hasPermission("HACKER" as never, "dashboard", "view")).toBe(false);
  });
});
