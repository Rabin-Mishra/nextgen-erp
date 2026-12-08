"use server";

import { getDb } from "../../lib/db";
import { getCurrentUser } from "@/auth/session";
import { getSystemSettings, saveSystemSettings, BusinessInfo, InvoiceSettings } from "../../lib/settings-store";
import { revalidatePath } from "next/cache";
import { getSettings, updateSettings } from '@/lib/settings';

// Helper to sanitize objects (remove/convert Date types) for JSON fields in Prisma
function serializeJson<T>(obj: T): any {
  if (!obj) return null;
  return JSON.parse(JSON.stringify(obj));
}

// Business Info Settings
export async function saveBusinessInfoAction(data: BusinessInfo) {
  const user = await getCurrentUser();
  if (!user || (user.role !== "SUPERADMIN" && user.role !== "OWNER")) {
    throw new Error("Access Denied. Insufficient permissions to modify business info.");
  }

  const current = getSystemSettings();
  const updated = {
    ...current,
    businessInfo: data,
  };

  const success = saveSystemSettings(updated);
  if (!success) {
    throw new Error("Failed to save business settings to store file.");
  }

  // Log in Audit Log
  const db = await getDb();
  await db.auditLog.create({
    data: {
      userId: user.id,
      action: "UPDATE",
      module: "SETTINGS",
      recordId: "businessInfo",
      oldValues: current.businessInfo as any,
      newValues: data as any,
      ipAddress: "Server-Action",
    },
  });

  revalidatePath("/settings");
  return { success: true };
}

// Invoice Settings
export async function saveInvoiceSettingsAction(data: InvoiceSettings) {
  const user = await getCurrentUser();
  if (!user || (user.role !== "SUPERADMIN" && user.role !== "OWNER")) {
    throw new Error("Access Denied. Insufficient permissions to modify invoice settings.");
  }

  const current = getSystemSettings();
  const updated = {
    ...current,
    invoiceSettings: data,
  };

  const success = saveSystemSettings(updated);
  if (!success) {
    throw new Error("Failed to save invoice settings to store file.");
  }

  // Log in Audit Log
  const db = await getDb();
  await db.auditLog.create({
    data: {
      userId: user.id,
      action: "UPDATE",
      module: "SETTINGS",
      recordId: "invoiceSettings",
      oldValues: current.invoiceSettings as any,
      newValues: data as any,
      ipAddress: "Server-Action",
    },
  });

  revalidatePath("/settings");
  return { success: true };
}

// Warehouse Management Actions
export async function createWarehouseAction(data: {
  name: string;
  location?: string;
  description?: string;
}) {
  try {
    const user = await getCurrentUser();
    if (!user || (user.role !== "SUPERADMIN" && user.role !== "OWNER" && user.role !== "MANAGER")) {
      return { success: false, error: "Access Denied. Only authorized personnel can manage warehouses." };
    }

    if (!data.name.trim()) {
      return { success: false, error: "Warehouse name is required." };
    }

    const db = await getDb();
    const existing = await db.warehouse.findUnique({
      where: { name: data.name.trim() },
    });

    if (existing) {
      return { success: false, error: "A warehouse with this name already exists." };
    }

    const wh = await db.warehouse.create({
      data: {
        name: data.name.trim(),
        location: data.location?.trim() || "",
        description: data.description?.trim() || "",
        isActive: true,
      },
    });

    // Log Audit Log
    await db.auditLog.create({
      data: {
        userId: user.id,
        action: "CREATE",
        module: "WAREHOUSE",
        recordId: wh.id,
        newValues: serializeJson(wh),
        ipAddress: "Server-Action",
      },
    });

    revalidatePath("/settings");
    return { success: true };
  } catch (error: any) {
    console.error("Error in createWarehouseAction:", error);
    return { success: false, error: error.message || "Failed to create warehouse." };
  }
}

export async function updateWarehouseAction(
  id: string,
  data: {
    name: string;
    location?: string;
    description?: string;
    isActive: boolean;
  }
) {
  try {
    const user = await getCurrentUser();
    if (!user || (user.role !== "SUPERADMIN" && user.role !== "OWNER" && user.role !== "MANAGER")) {
      return { success: false, error: "Access Denied. Only authorized personnel can manage warehouses." };
    }

    if (!data.name.trim()) {
      return { success: false, error: "Warehouse name is required." };
    }

    const db = await getDb();
    
    // Verify name uniqueness among other warehouses
    const existing = await db.warehouse.findFirst({
      where: {
        name: data.name.trim(),
        id: { not: id },
      },
    });

    if (existing) {
      return { success: false, error: "Another warehouse with this name already exists." };
    }

    const oldWh = await db.warehouse.findUnique({ where: { id } });
    
    const updatedWh = await db.warehouse.update({
      where: { id },
      data: {
        name: data.name.trim(),
        location: data.location?.trim() || "",
        description: data.description?.trim() || "",
        isActive: data.isActive,
      },
    });

    // Log Audit Log
    await db.auditLog.create({
      data: {
        userId: user.id,
        action: "UPDATE",
        module: "WAREHOUSE",
        recordId: id,
        oldValues: serializeJson(oldWh),
        newValues: serializeJson(updatedWh),
        ipAddress: "Server-Action",
      },
    });

    revalidatePath("/settings");
    return { success: true };
  } catch (error: any) {
    console.error("Error in updateWarehouseAction:", error);
    return { success: false, error: error.message || "Failed to update warehouse." };
  }
}

export async function deleteWarehouseAction(id: string) {
  try {
    const user = await getCurrentUser();
    if (!user || (user.role !== "SUPERADMIN" && user.role !== "OWNER")) {
      return { success: false, error: "Access Denied. Only Super Admins and Business Owners can delete warehouses." };
    }

    const db = await getDb();
    
    // Fetch warehouse with related entities to check references
    const wh = await db.warehouse.findUnique({
      where: { id },
      include: {
        stockEntries: { take: 1 },
        stockTransactions: { take: 1 },
        salesItems: { take: 1 },
        salesReturnItems: { take: 1 },
      }
    });

    if (!wh) {
      return { success: false, error: "Warehouse not found." };
    }

    const hasRelations = 
      wh.stockEntries.length > 0 ||
      wh.stockTransactions.length > 0 ||
      wh.salesItems.length > 0 ||
      wh.salesReturnItems.length > 0;

    if (hasRelations) {
      return { success: false, error: "This warehouse is linked to existing stock records, invoices, or transactions. It cannot be hard-deleted. Please deactivate it instead." };
    }

    await db.warehouse.delete({
      where: { id }
    });

    // Log Audit Log
    await db.auditLog.create({
      data: {
        userId: user.id,
        action: "DELETE",
        module: "WAREHOUSE",
        recordId: id,
        oldValues: serializeJson(wh),
        ipAddress: "Server-Action",
      },
    });

    revalidatePath("/settings");
    return { success: true };
  } catch (error: any) {
    console.error("Error in deleteWarehouseAction:", error);
    return { success: false, error: error.message || "Failed to delete warehouse." };
  }
}

// Fiscal Year Actions
export async function createFiscalYearAction(data: {
  name: string;
  startDate: string;
  endDate: string;
}) {
  try {
    const user = await getCurrentUser();
    if (!user || (user.role !== "SUPERADMIN" && user.role !== "OWNER")) {
      return { success: false, error: "Access Denied. Only Super Admins and Owners can manage fiscal periods." };
    }

    if (!data.name.trim() || !data.startDate || !data.endDate) {
      return { success: false, error: "All fiscal fields are required." };
    }

    const db = await getDb();
    
    const existing = await db.fiscalYear.findUnique({
      where: { name: data.name.trim() },
    });

    if (existing) {
      return { success: false, error: "A fiscal year with this name already exists." };
    }

    const fy = await db.fiscalYear.create({
      data: {
        name: data.name.trim(),
        startDate: new Date(data.startDate),
        endDate: new Date(data.endDate),
        isCurrent: false,
        isClosed: false,
      },
    });

    // Log Audit Log
    await db.auditLog.create({
      data: {
        userId: user.id,
        action: "CREATE",
        module: "FISCAL_YEAR",
        recordId: fy.id,
        newValues: serializeJson(fy),
        ipAddress: "Server-Action",
      },
    });

    revalidatePath("/settings");
    return { success: true };
  } catch (error: any) {
    console.error("Error in createFiscalYearAction:", error);
    return { success: false, error: error.message || "Failed to create fiscal period." };
  }
}

export async function toggleFiscalYearStatusAction(id: string, action: "close" | "setCurrent" | "reopen") {
  try {
    const user = await getCurrentUser();
    if (!user || (user.role !== "SUPERADMIN" && user.role !== "OWNER")) {
      return { success: false, error: "Access Denied. Only Super Admins and Owners can modify fiscal periods." };
    }

    const db = await getDb();
    const oldFy = await db.fiscalYear.findUnique({ where: { id } });
    if (!oldFy) {
      return { success: false, error: "Fiscal year record not found." };
    }

    if (action === "close") {
      const updatedFy = await db.fiscalYear.update({
        where: { id },
        data: { isClosed: true },
      });

      // Log Audit Log
      await db.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          module: "FISCAL_YEAR",
          recordId: id,
          oldValues: serializeJson(oldFy),
          newValues: serializeJson(updatedFy),
          ipAddress: "Server-Action",
        },
      });
    } else if (action === "reopen") {
      const updatedFy = await db.fiscalYear.update({
        where: { id },
        data: { isClosed: false },
      });

      // Log Audit Log
      await db.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          module: "FISCAL_YEAR",
          recordId: id,
          oldValues: serializeJson(oldFy),
          newValues: serializeJson(updatedFy),
          ipAddress: "Server-Action",
        },
      });
    } else if (action === "setCurrent") {
      // Transaction to safely set one current and unset others
      await db.$transaction([
        db.fiscalYear.updateMany({
          where: { isCurrent: true },
          data: { isCurrent: false },
        }),
        db.fiscalYear.update({
          where: { id },
          data: { isCurrent: true },
        }),
      ]);

      // Log Audit Log
      await db.auditLog.create({
        data: {
          userId: user.id,
          action: "UPDATE",
          module: "FISCAL_YEAR",
          recordId: id,
          newValues: serializeJson({ message: `Set fiscal year ${oldFy.name} as current.` }),
          ipAddress: "Server-Action",
        },
      });
    }

    revalidatePath("/settings");
    return { success: true };
  } catch (error: any) {
    console.error("Error in toggleFiscalYearStatusAction:", error);
    return { success: false, error: error.message || "Failed to alter fiscal period context." };
  }
}

// SUPERADMIN JSON Database Backup Export
export async function exportAllDataAction() {
  const user = await getCurrentUser();
  if (!user || user.role !== "SUPERADMIN") {
    throw new Error("Unauthorized. Only Super Admins can compile and export full system data backups.");
  }

  const db = await getDb();

  // Query all operational tables in parallel
  const [
    users,
    warehouses,
    categories,
    brands,
    products,
    variants,
    customers,
    suppliers,
    stock,
    transactions,
    purchaseOrders,
    poItems,
    salesInvoices,
    invoiceItems,
    projects,
    payments,
    ledgerEntries,
    cashBookEntries,
    fixedAssets,
    depreciation,
    fiscalYears,
    auditLogs,
    expenses,
    projectBillings,
    purchaseReturns,
    purchaseReturnItems,
    salesReturns,
    salesReturnItems,
    businessSettings
  ] = await Promise.all([
    db.user.findMany(),
    db.warehouse.findMany(),
    db.category.findMany(),
    db.brand.findMany(),
    db.product.findMany(),
    db.productVariant.findMany(),
    db.customer.findMany(),
    db.supplier.findMany(),
    db.inventoryStock.findMany(),
    db.stockTransaction.findMany(),
    db.purchaseOrder.findMany(),
    db.purchaseOrderItem.findMany(),
    db.salesInvoice.findMany(),
    db.salesInvoiceItem.findMany(),
    db.project.findMany(),
    db.payment.findMany(),
    db.ledgerEntry.findMany(),
    db.cashBookEntry.findMany(),
    db.fixedAsset.findMany(),
    db.depreciationEntry.findMany(),
    db.fiscalYear.findMany(),
    db.auditLog.findMany({ take: 200, orderBy: { createdAt: "desc" } }), // Cap logs in dump
    db.expense.findMany(),
    db.projectBilling.findMany(),
    db.purchaseReturn.findMany(),
    db.purchaseReturnItem.findMany(),
    db.salesReturn.findMany(),
    db.salesReturnItem.findMany(),
    db.businessSettings.findMany(),
  ]);

  const backupObject = {
    exportedAt: new Date().toISOString(),
    exporter: user.name,
    data: {
      users,
      warehouses,
      categories,
      brands,
      products,
      variants,
      customers,
      suppliers,
      stock,
      transactions,
      purchaseOrders,
      poItems,
      salesInvoices,
      invoiceItems,
      projects,
      payments,
      ledgerEntries,
      cashBookEntries,
      fixedAssets,
      depreciation,
      fiscalYears,
      auditLogs,
      expenses,
      projectBillings,
      purchaseReturns,
      purchaseReturnItems,
      salesReturns,
      salesReturnItems,
      businessSettings,
    },
  };

  // Add audit trace for backup export
  await db.auditLog.create({
    data: {
      userId: user.id,
      action: "BACKUP_EXPORT",
      module: "SETTINGS",
      recordId: "SYSTEM_BACKUP",
      newValues: { message: "SuperAdmin triggered full system data JSON backup compilation." },
      ipAddress: "Server-Action",
    },
  });

  return JSON.stringify(backupObject, null, 2);
}

export async function getBusinessSettingsAction(): Promise<Record<string, string>> {
  // Any logged-in role may read business settings: they are printed on receipts,
  // invoice and PO PDFs that every role can generate. Writes stay SUPERADMIN/OWNER.
  const user = await getCurrentUser();
  if (!user) {
    throw new Error("Unauthorized: Please log in first.");
  }
  return await getSettings()
}

export async function saveBusinessSettingsAction(
  data: Record<string, string>
): Promise<{ success: boolean; error?: string }> {
  try {
    const user = await getCurrentUser()
    if (!user) {
      return { success: false, error: 'Unauthorized' }
    }
    if (user.role !== 'SUPERADMIN' && user.role !== 'OWNER') {
      return { success: false, error: 'Insufficient permissions' }
    }
    await updateSettings(data)
    revalidatePath('/', 'layout')
    return { success: true }
  } catch (error: any) {
    console.error("Error inside saveBusinessSettingsAction:", error)
    return { success: false, error: error.message || 'Failed to save settings' }
  }
}
