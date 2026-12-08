"use server";

import { z } from "zod";
import { getDb } from "../../lib/db";
import { getCurrentUser } from "../../auth/session";
import { ROLES } from "../../lib/constants";
import bcrypt from "bcryptjs";
import { revalidatePath } from "next/cache";

// ── Zod schema ──────────────────────────────────────────────
const updateUserCredentialsSchema = z
  .object({
    name: z.string().min(1, "Full name is required").max(100),
    email: z.string().email("Invalid email address").max(150),
    phone: z.string().max(15).optional().or(z.literal("")),
    role: z.enum(ROLES),
    isActive: z.boolean(),
    newPassword: z
      .string()
      .min(8, "Password must be at least 8 characters")
      .optional()
      .or(z.literal("")),
    confirmPassword: z.string().optional().or(z.literal("")),
  })
  .refine(
    (data) => {
      // If newPassword is provided (non-empty), confirmPassword must match
      if (data.newPassword && data.newPassword.length > 0) {
        return data.confirmPassword === data.newPassword;
      }
      return true;
    },
    { message: "Passwords do not match", path: ["confirmPassword"] }
  );

export type UpdateUserCredentialsInput = z.infer<typeof updateUserCredentialsSchema>;

// ── Server action ───────────────────────────────────────────
export async function updateUserCredentials(
  userId: string,
  rawData: UpdateUserCredentialsInput
) {
  try {
    // 1. Auth check
    const sessionUser = await getCurrentUser();
    if (!sessionUser) {
      return { success: false, error: "Unauthorized. Please log in." };
    }

    // 2. Permission: Only SUPERADMIN can edit other users. Everyone else can only self-edit.
    const isSuperAdmin = sessionUser.role === "SUPERADMIN";
    const isEditingSelf = sessionUser.id === userId;

    if (!isSuperAdmin && !isEditingSelf) {
      return { success: false, error: "Access Denied. You can only edit your own profile." };
    }

    // 3. Validate with Zod
    const parsed = updateUserCredentialsSchema.safeParse(rawData);
    if (!parsed.success) {
      const firstError = parsed.error.errors[0];
      return { success: false, error: firstError?.message || "Validation failed." };
    }

    const data = parsed.data;

    // 4. Fetch current user record
    const db = await getDb();
    const oldUser = await db.user.findUnique({ where: { id: userId } });
    if (!oldUser) {
      return { success: false, error: "User account not found." };
    }

    // 5. Self-edit guardrails (server-side enforcement)
    if (isEditingSelf) {
      if (data.role !== oldUser.role) {
        return { success: false, error: "Security Guardrail: You cannot modify your own role." };
      }
      if (!data.isActive && oldUser.isActive) {
        return { success: false, error: "Security Guardrail: You cannot deactivate your own account." };
      }
    }

    // 6. Only SUPERADMIN can change roles of others
    if (!isSuperAdmin && data.role !== oldUser.role) {
      return { success: false, error: "Access Denied. Only Super Admins can change user roles." };
    }

    // 7. Only SUPERADMIN can change active status of others
    if (!isSuperAdmin && !isEditingSelf && data.isActive !== oldUser.isActive) {
      return { success: false, error: "Access Denied. Only Super Admins can change account status." };
    }

    // 7. Email uniqueness check (exclude current user)
    const emailLower = data.email.trim().toLowerCase();
    const emailConflict = await db.user.findFirst({
      where: {
        email: emailLower,
        id: { not: userId },
      },
    });
    if (emailConflict) {
      return { success: false, error: "A user with this email address already exists." };
    }

    const updatePayload: Record<string, unknown> = {
      name: data.name.trim(),
      email: emailLower,
      phone: (data.phone && data.phone.trim()) || null,
      role: data.role,
      isActive: data.isActive,
    };

    // 9. Hash password only if provided
    const passwordChanged = !!(data.newPassword && data.newPassword.length >= 8);
    if (passwordChanged) {
      updatePayload.passwordHash = await bcrypt.hash(data.newPassword!, 12);
    }

    // 10. Update user record
    const updatedUser = await db.user.update({
      where: { id: userId },
      data: updatePayload,
    });

    // 11. Log in AuditLog
    const changes: Record<string, unknown> = {};
    if (oldUser.name !== updatedUser.name) changes.name = { from: oldUser.name, to: updatedUser.name };
    if (oldUser.email !== updatedUser.email) changes.email = { from: oldUser.email, to: updatedUser.email };
    if (oldUser.role !== updatedUser.role) changes.role = { from: oldUser.role, to: updatedUser.role };
    if (oldUser.isActive !== updatedUser.isActive) changes.isActive = { from: oldUser.isActive, to: updatedUser.isActive };
    if (passwordChanged) changes.passwordHash = "••• changed •••";

    await db.auditLog.create({
      data: {
        userId: sessionUser.id,
        action: "UPDATE",
        module: "USER",
        recordId: userId,
        oldValues: {
          name: oldUser.name,
          email: oldUser.email,
          role: oldUser.role,
          isActive: oldUser.isActive,
        },
        newValues: {
          name: updatedUser.name,
          email: updatedUser.email,
          role: updatedUser.role,
          isActive: updatedUser.isActive,
          ...(passwordChanged ? { password: "changed" } : {}),
        },
        ipAddress: "Server-Action",
      },
    });

    // 12. Revalidate
    revalidatePath("/users");

    return { success: true };
  } catch (error: any) {
    console.error("Error in updateUserCredentials:", error);
    return { success: false, error: error.message || "Failed to update user credentials." };
  }
}

// ═══════════════════════════════════════════════════════════════
// PASSWORD RESET ACTIONS
// ═══════════════════════════════════════════════════════════════
//
// These four actions are intentionally public (the user is logged out).
// Anti-enumeration design: requestPasswordReset, verifyOTP and resendOTP return
// the same response shape and messages whether or not an (active) account exists
// for the email, and responses are padded to a minimum duration. The `ref` passed
// between pages is the base64url-encoded email the user typed, so it can be
// produced for any input and reveals nothing the requester did not already supply.

import { sendOTPEmail } from "../../lib/email";
import crypto from "node:crypto";

const OTP_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const OTP_MAX_ATTEMPTS = 5; // wrong guesses per OTP before it is invalidated
const OTP_RESEND_COOLDOWN_MS = 60_000; // at most one new OTP per minute
const OTP_MAX_PER_WINDOW = 4; // at most 4 OTPs per 30 minutes
const OTP_WINDOW_MS = 30 * 60 * 1000;
const MIN_RESPONSE_MS = 1500; // pad request/resend responses (timing side channel)
const MIN_VERIFY_RESPONSE_MS = 750;
const GENERIC_OTP_ERROR = "Invalid or expired OTP. Please check the code or request a new one.";

/** Cryptographically secure 6-digit OTP (100000–999999). */
function generateOTP(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

/** Mask email for display: r***@domain.com */
function maskEmail(email: string): string {
  const [user, domain] = email.split("@");
  if (!user || !domain) return "***@***";
  return user[0] + "***@" + domain;
}

function normalizeEmail(email: string): string {
  return String(email ?? "").trim().toLowerCase();
}

function encodeRef(email: string): string {
  return Buffer.from(email, "utf-8").toString("base64url");
}

function decodeRef(ref: string): string | null {
  try {
    const email = normalizeEmail(Buffer.from(String(ref ?? ""), "base64url").toString("utf-8"));
    return email.includes("@") ? email : null;
  } catch {
    return null;
  }
}

async function padResponse(startedAt: number, minMs: number): Promise<void> {
  const remaining = minMs - (Date.now() - startedAt);
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
}

async function findActiveUserByEmail(db: any, email: string) {
  return db.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" }, isActive: true },
  });
}

/** True when a new OTP may be issued for this user (cooldown + per-window cap). */
async function canIssueOTP(db: any, userId: string): Promise<boolean> {
  const latestToken = await db.passwordResetToken.findFirst({
    where: { userId },
    orderBy: { createdAt: "desc" },
  });
  if (latestToken && Date.now() - latestToken.createdAt.getTime() < OTP_RESEND_COOLDOWN_MS) {
    return false;
  }
  const recentCount = await db.passwordResetToken.count({
    where: { userId, createdAt: { gte: new Date(Date.now() - OTP_WINDOW_MS) } },
  });
  return recentCount < OTP_MAX_PER_WINDOW;
}

/** Invalidate old OTPs, store a bcrypt hash of a new one, and email it. */
async function issueOTP(db: any, user: { id: string; email: string; name: string }): Promise<boolean> {
  const otp = generateOTP();
  const otpHash = await bcrypt.hash(otp, 12);

  await db.passwordResetToken.updateMany({
    where: { userId: user.id, used: false },
    data: { used: true },
  });
  await db.passwordResetToken.create({
    data: { userId: user.id, otpHash, expiresAt: new Date(Date.now() + OTP_EXPIRY_MS) },
  });

  const emailResult = await sendOTPEmail(user.email, otp, user.name);
  if (!emailResult.success) {
    // Logged server-side only; the client always gets the generic response.
    console.error("Password reset OTP email failed:", emailResult.error);
    return false;
  }
  return true;
}

// ── requestPasswordReset ────────────────────────────────────
export async function requestPasswordReset(
  email: string
): Promise<{ success: boolean; ref?: string; maskedEmail?: string; error?: string }> {
  const startedAt = Date.now();
  const trimmedEmail = normalizeEmail(email);
  // Same response for existing, missing and inactive accounts.
  const genericResponse = {
    success: true,
    ref: trimmedEmail ? encodeRef(trimmedEmail) : undefined,
    maskedEmail: trimmedEmail ? maskEmail(trimmedEmail) : undefined,
  };

  try {
    if (!trimmedEmail) return genericResponse;

    const db = await getDb();
    const user = await findActiveUserByEmail(db, trimmedEmail);

    // Throttled requests silently reuse the OTP that was already sent.
    if (user && (await canIssueOTP(db, user.id))) {
      const sent = await issueOTP(db, user);
      if (sent) {
        await db.auditLog.create({
          data: {
            userId: user.id,
            action: "PASSWORD_RESET_OTP_SENT",
            module: "AUTH",
            recordId: user.id,
            newValues: { email: user.email, otpSent: true },
            ipAddress: "Server-Action",
          },
        });
      }
    }
  } catch (error) {
    console.error("Error in requestPasswordReset:", error);
  }

  await padResponse(startedAt, MIN_RESPONSE_MS);
  return genericResponse;
}

// ── verifyOTP ───────────────────────────────────────────────
export async function verifyOTP(
  ref: string,
  otp: string
): Promise<{ success: boolean; resetToken?: string; error?: string }> {
  const startedAt = Date.now();
  const fail = async () => {
    await padResponse(startedAt, MIN_VERIFY_RESPONSE_MS);
    return { success: false, error: GENERIC_OTP_ERROR };
  };

  const email = decodeRef(ref);
  if (!email || !/^\d{6}$/.test(String(otp ?? ""))) return fail();

  const db = await getDb();
  const user = await findActiveUserByEmail(db, email);
  if (!user) return fail();

  // Find valid (unused, unexpired) token
  const tokenRecord = await db.passwordResetToken.findFirst({
    where: { userId: user.id, used: false, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
  });
  if (!tokenRecord) return fail();

  // Count this attempt atomically BEFORE comparing, so parallel guesses cannot
  // exceed the limit (UPDATE ... RETURNING gives each request its own count).
  const counted = await db.passwordResetToken.update({
    where: { id: tokenRecord.id },
    data: { attempts: { increment: 1 } },
  });
  if (counted.attempts > OTP_MAX_ATTEMPTS) {
    await db.passwordResetToken.update({ where: { id: tokenRecord.id }, data: { used: true } });
    return fail();
  }

  const isMatch = await bcrypt.compare(String(otp), tokenRecord.otpHash);
  if (!isMatch) {
    if (counted.attempts >= OTP_MAX_ATTEMPTS) {
      await db.passwordResetToken.update({ where: { id: tokenRecord.id }, data: { used: true } });
    }
    return fail();
  }

  // OTP matches — generate a secure reset token (CSPRNG UUID)
  const resetToken = crypto.randomUUID();
  await db.passwordResetToken.update({
    where: { id: tokenRecord.id },
    data: { token: resetToken },
  });

  return { success: true, resetToken };
}

// ── resetPasswordWithToken ──────────────────────────────────
export async function resetPasswordWithToken(
  resetToken: string,
  newPassword: string
): Promise<{ success: boolean; error?: string }> {
  // 1. Validate password strength server-side
  if (newPassword.length < 8) {
    return { success: false, error: "Password must be at least 8 characters." };
  }
  if (!/\d/.test(newPassword)) {
    return { success: false, error: "Password must contain at least one number." };
  }
  if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(newPassword)) {
    return { success: false, error: "Password must contain at least one special character." };
  }

  const db = await getDb();

  // 2. Find token record
  const tokenRecord = await db.passwordResetToken.findFirst({
    where: {
      token: resetToken,
      used: false,
      expiresAt: { gt: new Date() },
    },
  });

  if (!tokenRecord) {
    return { success: false, error: "Invalid or expired reset link. Please start over." };
  }

  // 3. Hash new password
  const passwordHash = await bcrypt.hash(newPassword, 12);

  // 4. Update user's password
  await db.user.update({
    where: { id: tokenRecord.userId },
    data: { passwordHash },
  });

  // 5. Mark token as used
  await db.passwordResetToken.update({
    where: { id: tokenRecord.id },
    data: { used: true },
  });

  // 6. Invalidate ALL existing unused tokens for this user
  await db.passwordResetToken.updateMany({
    where: { userId: tokenRecord.userId, used: false },
    data: { used: true },
  });

  // 7. Log to AuditLog
  await db.auditLog.create({
    data: {
      userId: tokenRecord.userId,
      action: "PASSWORD_RESET_COMPLETED",
      module: "AUTH",
      recordId: tokenRecord.userId,
      newValues: { passwordReset: true },
      ipAddress: "Server-Action",
    },
  });

  return { success: true };
}

// ── resendOTP ───────────────────────────────────────────────
export async function resendOTP(
  ref: string
): Promise<{ success: boolean; error?: string }> {
  const startedAt = Date.now();

  try {
    const email = decodeRef(ref);
    if (email) {
      const db = await getDb();
      const user = await findActiveUserByEmail(db, email);
      // Unknown/inactive accounts and throttled requests get the same generic
      // success response; the verify page already enforces a 60s countdown.
      if (user && (await canIssueOTP(db, user.id))) {
        const sent = await issueOTP(db, user);
        if (sent) {
          await db.auditLog.create({
            data: {
              userId: user.id,
              action: "PASSWORD_RESET_OTP_RESENT",
              module: "AUTH",
              recordId: user.id,
              newValues: { resend: true },
              ipAddress: "Server-Action",
            },
          });
        }
      }
    }
  } catch (error) {
    console.error("Error in resendOTP:", error);
  }

  await padResponse(startedAt, MIN_RESPONSE_MS);
  return { success: true };
}

export async function resetAllData(): Promise<{ success: boolean; error?: string }> {
  try {
    // 1. Auth check
    const sessionUser = await getCurrentUser();
    if (!sessionUser) {
      return { success: false, error: "Unauthorized. Please log in." };
    }
    if (sessionUser.role !== "SUPERADMIN") {
      return { success: false, error: "Access Denied. Only Superadmins can reset database records." };
    }

    const db = await getDb();

    // Execute identical sequential wipe as scripts/reset-db.ts
    await db.auditLog.deleteMany();
    await db.expense.deleteMany();
    await db.purchaseReturnItem.deleteMany();
    await db.purchaseReturn.deleteMany();
    await db.salesReturnItem.deleteMany();
    await db.salesReturn.deleteMany();
    await db.depreciationEntry.deleteMany();
    await db.cashBookEntry.deleteMany();
    await db.ledgerEntry.deleteMany();
    await db.payment.deleteMany();
    await db.projectBilling.deleteMany();
    await db.salesInvoiceItem.deleteMany();
    await db.salesInvoice.deleteMany();
    await db.purchaseOrderItem.deleteMany();
    await db.purchaseOrder.deleteMany();
    await db.stockTransaction.deleteMany();
    await db.inventoryStock.deleteMany();
    await db.project.deleteMany();
    await db.fixedAsset.deleteMany();
    await db.fiscalYear.deleteMany();
    await db.productVariant.deleteMany();
    await db.product.deleteMany();
    await db.customer.deleteMany();
    await db.supplier.deleteMany();
    await db.warehouse.deleteMany();
    await db.brand.deleteMany();
    await db.category.deleteMany();
    await db.passwordResetToken.deleteMany();
    await db.businessSettings.deleteMany();
    await db.user.deleteMany();

    // 1. Create Superadmin User
    const adminHash = await bcrypt.hash("Nischal@123", 12);
    await db.user.create({
      data: {
        name: "Nischal Timsina",
        email: "nischaltimsina20@gmail.com",
        phone: "9843146474",
        passwordHash: adminHash,
        role: "SUPERADMIN",
        isActive: true,
      },
    });

    // 2. Create production Fiscal Year
    await db.fiscalYear.create({
      data: {
        name: "2081-82",
        startDate: new Date("2024-07-17"), // Shrawan 1, 2081
        endDate: new Date("2025-07-16"),   // Ashadh 32, 2082
        isCurrent: true,
        isClosed: false,
      },
    });

    // 3. Create production Warehouse (1 single main warehouse)
    await db.warehouse.create({
      data: {
        name: "Main Warehouse",
        location: "Gauradaha Nagarpalika-02, Jhapa, Nepal",
        description: "Central operations warehouse depot",
        isActive: true,
      },
    });

    // 4. Create production Business Settings
    const settingsData = [
      { key: "business_name", value: "NextGen Interior And WaterProofing", category: "business", label: "Business Name" },
      { key: "business_pan", value: "122782202", category: "business", label: "PAN / VAT Code" },
      { key: "business_address", value: "Gauradaha Nagarpalika-02, Jhapa, Nepal", category: "business", label: "Address" },
      { key: "business_phone", value: "9843146474", category: "business", label: "Phone Number" },
      { key: "business_email", value: "nextgen.interior2025@gmail.com, nischaltimsina20@gmail.com", category: "business", label: "Contact Emails" },
      { key: "business_owner", value: "Nischal Timsina", category: "business", label: "Owner Name" },
      { key: "invoice_terms", value: "Thank you for your business!", category: "invoice", label: "Invoice Terms & Notes" },
      { key: "invoice_color_retail", value: "#2563eb", category: "invoice", label: "Retail Branding Color" },
      { key: "invoice_color_wholesale", value: "#16a34a", category: "invoice", label: "Wholesale Branding Color" },
      { key: "invoice_color_project", value: "#9333ea", category: "invoice", label: "Project Branding Color" },
    ];

    await Promise.all(
      settingsData.map((s) =>
        db.businessSettings.create({
          data: {
            key: s.key,
            value: s.value,
            category: s.category,
            label: s.label,
            inputType: "text",
          },
        })
      )
    );

    return { success: true };
  } catch (err: any) {
    console.error("Failed to reset database:", err);
    return { success: false, error: err.message || "Failed to reset database." };
  }
}

