import { getDb } from "@/lib/db";
import Decimal from "decimal.js";
import { PartyType, EntryType, InvoiceType, StockTransactionType, PaymentMode } from "@/generated/prisma/client";
import { cache } from "react";
import { parseAdditionalExpensesFromNotes } from "@/lib/utils";

// Helper function to calculate stock valuation at cost price as of a target date
async function getStockValuation(asOfDate: Date) {
  const db = await getDb();
  const trans = await db.stockTransaction.findMany({
    where: { createdAt: { lte: asOfDate } },
    select: { productId: true, quantity: true, unitCost: true }
  });

  const qtyMap = new Map<string, Decimal>();
  for (const t of trans) {
    const current = qtyMap.get(t.productId) || new Decimal(0);
    qtyMap.set(t.productId, current.plus(t.quantity));
  }

  let totalValuation = new Decimal(0);
  for (const [productId, qty] of qtyMap.entries()) {
    if (qty.greaterThan(0)) {
      const variant = await db.productVariant.findFirst({
        where: { productId, isActive: true },
        orderBy: { effectiveDate: "desc" },
        select: { purchasePrice: true }
      });
      const price = variant ? new Decimal(variant.purchasePrice) : new Decimal(0);
      totalValuation = totalValuation.plus(qty.times(price));
    }
  }
  return totalValuation;
}

// ============================================================================
// 1. PROFIT & LOSS STATEMENT (Gregorian month/year)
// ============================================================================
export const getProfitLossData = cache(async (month: number, year: number) => {
  const db = await getDb();
  
  // Date boundaries
  const startDate = new Date(year, month - 1, 1, 0, 0, 0, 0);
  const endDate = new Date(year, month, 0, 23, 59, 59, 999);

  // A. Sales Revenue grouped by Channel
  const invoices = await db.salesInvoice.findMany({
    where: {
      invoiceDate: { gte: startDate, lte: endDate },
      status: { not: "CANCELLED" }
    },
    select: { invoiceType: true, subtotal: true, discountAmount: true, totalAmount: true }
  });

  let retailRevenue = new Decimal(0);
  let wholesaleRevenue = new Decimal(0);
  let projectRevenue = new Decimal(0);

  for (const inv of invoices) {
    const netRevenue = new Decimal(inv.subtotal).minus(inv.discountAmount); // Taxable subtotal (standard revenue)
    if (inv.invoiceType === "RETAIL") retailRevenue = retailRevenue.plus(netRevenue);
    else if (inv.invoiceType === "WHOLESALE") wholesaleRevenue = wholesaleRevenue.plus(netRevenue);
    else if (inv.invoiceType === "PROJECT") projectRevenue = projectRevenue.plus(netRevenue);
  }

  const totalRevenue = retailRevenue.plus(wholesaleRevenue).plus(projectRevenue);

  // B. Cost of Goods Sold (COGS)
  const soldTransactions = await db.stockTransaction.findMany({
    where: {
      createdAt: { gte: startDate, lte: endDate },
      type: { in: ["SALE_OUT", "PROJECT_ISSUE"] }
    },
    select: { productId: true, quantity: true, unitCost: true }
  });

  let cogs = new Decimal(0);
  for (const st of soldTransactions) {
    const qty = new Decimal(st.quantity).abs();
    // Use variant purchase price as cost price (fallback to st.unitCost if variant not found)
    const variant = await db.productVariant.findFirst({
      where: { productId: st.productId, isActive: true },
      orderBy: { effectiveDate: "desc" },
      select: { purchasePrice: true }
    });
    const cost = variant ? new Decimal(variant.purchasePrice) : new Decimal(st.unitCost);
    cogs = cogs.plus(qty.times(cost));
  }

  const grossProfit = totalRevenue.minus(cogs);

  // C. Operating Expenses
  // PAID entries in CashBook with no supplier link (rent, utilities, salaries, etc.)
  const expEntries = await db.cashBookEntry.findMany({
    where: {
      entryDate: { gte: startDate, lte: endDate },
      type: "PAID",
      partyId: null
    },
    select: { amount: true }
  });

  let operatingExpenses = new Decimal(0);
  for (const exp of expEntries) {
    operatingExpenses = operatingExpenses.plus(exp.amount);
  }

  // D. Asset Depreciation
  const depEntries = await db.depreciationEntry.aggregate({
    where: {
      createdAt: { gte: startDate, lte: endDate }
    },
    _sum: {
      amount: true
    }
  });
  const depreciation = new Decimal(depEntries._sum.amount || 0);

  const netProfit = grossProfit.minus(operatingExpenses).minus(depreciation);

  return {
    period: `${startDate.toLocaleString("default", { month: "long" })} ${year}`,
    revenue: {
      retail: retailRevenue.toString(),
      wholesale: wholesaleRevenue.toString(),
      project: projectRevenue.toString(),
      total: totalRevenue.toString(),
    },
    cogs: cogs.toString(),
    grossProfit: grossProfit.toString(),
    operatingExpenses: operatingExpenses.toString(),
    depreciation: depreciation.toString(),
    netProfit: netProfit.toString(),
  };
});

// ============================================================================
// 2. TRADING ACCOUNT (Opening Stock, Purchases, Closing Stock, COGS)
// ============================================================================
export const getTradingAccountData = cache(async (month: number, year: number) => {
  const db = await getDb();
  
  const startDate = new Date(year, month - 1, 1, 0, 0, 0, 0);
  const endDate = new Date(year, month, 0, 23, 59, 59, 999);

  // A. Total sales taxable amount (Revenue)
  const salesAgg = await db.salesInvoice.findMany({
    where: {
      invoiceDate: { gte: startDate, lte: endDate },
      status: { not: "CANCELLED" }
    },
    select: { subtotal: true, discountAmount: true }
  });

  let sales = new Decimal(0);
  for (const s of salesAgg) {
    sales = sales.plus(new Decimal(s.subtotal).minus(s.discountAmount));
  }

  // B. Opening stock valuation (using getStockValuation helper as of startDate - 1ms)
  const openingStock = await getStockValuation(new Date(startDate.getTime() - 1));

  // C. Purchases during the period (including net adjustments to match periodic accounting)
  const purchTrans = await db.stockTransaction.findMany({
    where: {
      createdAt: { gte: startDate, lte: endDate },
      type: { in: ["PURCHASE_IN", "ADJUSTMENT_IN", "ADJUSTMENT_OUT", "RETURN_OUT", "RETURN_IN"] }
    },
    select: { productId: true, quantity: true, unitCost: true }
  });

  let purchases = new Decimal(0);
  for (const pt of purchTrans) {
    const qty = new Decimal(pt.quantity);
    const variant = await db.productVariant.findFirst({
      where: { productId: pt.productId, isActive: true },
      orderBy: { effectiveDate: "desc" },
      select: { purchasePrice: true }
    });
    const cost = variant ? new Decimal(variant.purchasePrice) : new Decimal(pt.unitCost);
    purchases = purchases.plus(qty.times(cost));
  }

  // D. Closing Stock Valuation
  const closingStock = await getStockValuation(endDate);

  // E. Cost of Goods Sold calculations
  const cogs = openingStock.plus(purchases).minus(closingStock);
  const grossProfit = sales.minus(cogs);

  return {
    period: `${startDate.toLocaleString("default", { month: "long" })} ${year}`,
    sales: sales.toString(),
    openingStock: openingStock.toString(),
    purchases: purchases.toString(),
    closingStock: closingStock.toString(),
    cogs: cogs.toString(),
    grossProfit: grossProfit.toString()
  };
});

// ============================================================================
// 3. BALANCE SHEET (Monthly + Yearly Snapshot)
// ============================================================================
export const getBalanceSheetData = cache(async (asOf: Date | string) => {
  const db = await getDb();
  const targetDate = new Date(asOf);

  // 1. Assets
  // Cash/Bank/Wallet
  const cashEntries = await db.cashBookEntry.findMany({
    where: { paymentMethod: "CASH", entryDate: { lte: targetDate } }
  });
  let cash = new Decimal(0);
  for (const entry of cashEntries) {
    if (entry.type === "RECEIVED") cash = cash.plus(entry.amount);
    else cash = cash.minus(entry.amount);
  }

  const bankEntries = await db.cashBookEntry.findMany({
    where: { paymentMethod: "BANK", entryDate: { lte: targetDate } }
  });
  let bank = new Decimal(0);
  for (const entry of bankEntries) {
    if (entry.type === "RECEIVED") bank = bank.plus(entry.amount);
    else bank = bank.minus(entry.amount);
  }

  const walletEntries = await db.cashBookEntry.findMany({
    where: { paymentMethod: { in: ["ESEWA", "KHALTI"] }, entryDate: { lte: targetDate } }
  });
  let digital = new Decimal(0);
  for (const entry of walletEntries) {
    if (entry.type === "RECEIVED") digital = digital.plus(entry.amount);
    else digital = digital.minus(entry.amount);
  }

  // Receivables
  const customers = await db.customer.findMany({});
  let customerOpening = new Decimal(0);
  for (const c of customers) {
    customerOpening = customerOpening.plus(c.openingBalance || 0);
  }
  const invoices = await db.salesInvoice.findMany({
    where: { status: { not: "CANCELLED" }, invoiceDate: { lte: targetDate } }
  });
  let totalInvoiced = new Decimal(0);
  for (const inv of invoices) {
    totalInvoiced = totalInvoiced.plus(inv.totalAmount);
  }
  const returns = await db.salesReturn.findMany({
    where: { returnDate: { lte: targetDate } },
    include: { invoice: true }
  });
  let totalReturned = new Decimal(0);
  for (const ret of returns) {
    totalReturned = totalReturned.plus(ret.totalAmount || 0);
  }
  const payments = await db.payment.findMany({
    where: { partyType: "CUSTOMER", paymentDate: { lte: targetDate } }
  });
  let totalPaid = new Decimal(0);
  for (const pm of payments) {
    totalPaid = totalPaid.plus(pm.amount);
  }
  const receivables = customerOpening.plus(totalInvoiced).minus(totalPaid).minus(totalReturned);

  // Inventory & COGS
  const suppliers = await db.supplier.findMany({});
  let supplierOpening = new Decimal(0);
  for (const s of suppliers) {
    supplierOpening = supplierOpening.plus(s.openingBalance || 0);
  }
  const supLedgers = await db.ledgerEntry.findMany({
    where: { partyType: "SUPPLIER", entryDate: { lte: targetDate } }
  });
  let goodsReceiptSubtotal = new Decimal(0);
  let totalInputVat = new Decimal(0);
  for (const entry of supLedgers) {
    if (entry.entryType === "CREDIT") {
      const amt = new Decimal(entry.amount);
      const isVatApplied = entry.description ? entry.description.toLowerCase().includes("vat") : false;
      const sub = isVatApplied ? amt.dividedBy(1.13) : amt;
      goodsReceiptSubtotal = goodsReceiptSubtotal.plus(sub);
      if (isVatApplied) {
        totalInputVat = totalInputVat.plus(amt.minus(sub));
      }
    }
  }

  const cogsTrans = await db.stockTransaction.findMany({
    where: {
      createdAt: { lte: targetDate },
      type: { in: ["SALE_OUT", "PROJECT_ISSUE"] }
    }
  });
  let cogsBalance = new Decimal(0);
  for (const st of cogsTrans) {
    const qty = new Decimal(st.quantity).abs();
    const cost = new Decimal(st.unitCost || 0);
    cogsBalance = cogsBalance.plus(qty.times(cost));
  }
  const retTrans = await db.stockTransaction.findMany({
    where: { createdAt: { lte: targetDate }, type: "RETURN_IN" }
  });
  for (const st of retTrans) {
    const qty = new Decimal(st.quantity).abs();
    const cost = new Decimal(st.unitCost || 0);
    cogsBalance = cogsBalance.minus(qty.times(cost));
  }
  const inventory = goodsReceiptSubtotal.minus(cogsBalance);

  // Fixed Assets and Accum Depreciation
  const fixedCost = new Decimal(0);
  const accumDep = new Decimal(0);
  const netFixed = fixedCost.minus(accumDep);

  const totalAssets = cash.plus(bank).plus(digital).plus(receivables).plus(inventory).plus(netFixed);

  // 2. Liabilities
  let supCredits = new Decimal(0);
  let supDebits = new Decimal(0);
  for (const entry of supLedgers) {
    if (entry.entryType === "CREDIT") supCredits = supCredits.plus(entry.amount);
    else supDebits = supDebits.plus(entry.amount);
  }
  const payables = supplierOpening.plus(supCredits).minus(supDebits);

  let totalOutputVat = new Decimal(0);
  for (const inv of invoices) {
    totalOutputVat = totalOutputVat.plus(inv.vatAmount);
  }
  let totalReturnVat = new Decimal(0);
  for (const ret of returns) {
    const hasVat = ret.invoice?.vatAmount ? new Decimal(ret.invoice.vatAmount).greaterThan(0) : false;
    if (hasVat) {
      const amt = new Decimal(ret.totalAmount);
      const subtotal = amt.dividedBy(1.13);
      totalReturnVat = totalReturnVat.plus(amt.minus(subtotal));
    }
  }
  const vatPayable = totalOutputVat.minus(totalReturnVat).minus(totalInputVat);
  const totalLiabilities = payables.plus(vatPayable);

  // 3. Equity
  const cbCapital = await db.cashBookEntry.findMany({
    where: {
      entryDate: { lte: targetDate },
      OR: [
        { referenceType: null },
        { referenceType: { notIn: ["INVOICE", "PURCHASE", "EXPENSE", "INCOME", "SALES_RETURN", "PROJECT"] } }
      ]
    }
  });
  let capital = new Decimal(0);
  let drawings = new Decimal(0);
  for (const cb of cbCapital) {
    if (cb.type === "RECEIVED") {
      capital = capital.plus(cb.amount);
    }
  }
  const netCapital = capital.minus(drawings);

  // Profit/Loss (Retained Earnings) = Total Revenue - Total Expense
  // Revenue = Sales Revenue + Income
  let retailSales = new Decimal(0);
  let wholesaleSales = new Decimal(0);
  let projectSales = new Decimal(0);
  for (const inv of invoices) {
    const taxableSales = new Decimal(inv.totalAmount).minus(inv.vatAmount);
    if (inv.invoiceType === "RETAIL") retailSales = retailSales.plus(taxableSales);
    else if (inv.invoiceType === "WHOLESALE") wholesaleSales = wholesaleSales.plus(taxableSales);
    else if (inv.invoiceType === "PROJECT") projectSales = projectSales.plus(taxableSales);
  }
  const salesRevenue = retailSales.plus(wholesaleSales).plus(projectSales);

  const allIncomes = await db.income.findMany({
    where: { incomeDate: { lte: targetDate } }
  });
  let otherIncome = new Decimal(0);
  for (const inc of allIncomes) {
    otherIncome = otherIncome.plus(inc.amount);
  }
  const totalRevenue = salesRevenue.plus(otherIncome);

  const allExpenses = await db.expense.findMany({
    where: { expenseDate: { lte: targetDate } }
  });
  let totalDbExpense = new Decimal(0);
  for (const exp of allExpenses) {
    totalDbExpense = totalDbExpense.plus(exp.amount);
  }
  const totalExpense = cogsBalance.plus(totalDbExpense);

  const retainedEarnings = totalRevenue.minus(totalExpense);
  const totalEquity = netCapital.plus(retainedEarnings);

  return {
    asOf: targetDate.toLocaleDateString(),
    assets: {
      cash: cash.toString(),
      bank: bank.toString(),
      digital: digital.toString(),
      receivables: receivables.toString(),
      inventory: inventory.toString(),
      fixedCost: fixedCost.toString(),
      accumDepreciation: accumDep.toString(),
      netFixed: netFixed.toString(),
      total: totalAssets.toString()
    },
    liabilities: {
      payables: payables.toString(),
      vatPayable: vatPayable.toString(),
      total: totalLiabilities.toString()
    },
    equity: {
      capital: netCapital.toString(),
      retainedEarnings: retainedEarnings.toString(),
      total: totalEquity.toString()
    }
  };
});

export const getTrialBalanceData = cache(async (asOf: Date | string) => {
  const db = await getDb();
  const targetDate = new Date(asOf);

  // 1. Cash in Hand
  const cashEntries = await db.cashBookEntry.findMany({
    where: { paymentMethod: "CASH", entryDate: { lte: targetDate } }
  });
  let cashBalance = new Decimal(0);
  for (const entry of cashEntries) {
    if (entry.type === "RECEIVED") cashBalance = cashBalance.plus(entry.amount);
    else cashBalance = cashBalance.minus(entry.amount);
  }

  // 2. Cash in Bank
  const bankEntries = await db.cashBookEntry.findMany({
    where: { paymentMethod: "BANK", entryDate: { lte: targetDate } }
  });
  let bankBalance = new Decimal(0);
  for (const entry of bankEntries) {
    if (entry.type === "RECEIVED") bankBalance = bankBalance.plus(entry.amount);
    else bankBalance = bankBalance.minus(entry.amount);
  }

  // 3. Digital QR Wallets
  const walletEntries = await db.cashBookEntry.findMany({
    where: { paymentMethod: { in: ["ESEWA", "KHALTI"] }, entryDate: { lte: targetDate } }
  });
  let walletBalance = new Decimal(0);
  for (const entry of walletEntries) {
    if (entry.type === "RECEIVED") walletBalance = walletBalance.plus(entry.amount);
    else walletBalance = walletBalance.minus(entry.amount);
  }

  // 4. Accounts Receivable
  const customers = await db.customer.findMany({});
  let customerOpening = new Decimal(0);
  for (const c of customers) {
    customerOpening = customerOpening.plus(c.openingBalance || 0);
  }
  const invoices = await db.salesInvoice.findMany({
    where: { status: { not: "CANCELLED" }, invoiceDate: { lte: targetDate } }
  });
  let totalInvoiced = new Decimal(0);
  for (const inv of invoices) {
    totalInvoiced = totalInvoiced.plus(inv.totalAmount);
  }
  const returns = await db.salesReturn.findMany({
    where: { returnDate: { lte: targetDate } },
    include: { invoice: true }
  });
  let totalReturned = new Decimal(0);
  for (const ret of returns) {
    totalReturned = totalReturned.plus(ret.totalAmount || 0);
  }
  const payments = await db.payment.findMany({
    where: { partyType: "CUSTOMER", paymentDate: { lte: targetDate } }
  });
  let totalPaid = new Decimal(0);
  for (const pm of payments) {
    totalPaid = totalPaid.plus(pm.amount);
  }
  const arBalance = customerOpening.plus(totalInvoiced).minus(totalPaid).minus(totalReturned);

  // 5. Inventory and COGS
  const suppliers = await db.supplier.findMany({});
  let supplierOpening = new Decimal(0);
  for (const s of suppliers) {
    supplierOpening = supplierOpening.plus(s.openingBalance || 0);
  }
  const supLedgers = await db.ledgerEntry.findMany({
    where: { partyType: "SUPPLIER", entryDate: { lte: targetDate } }
  });
  let goodsReceiptSubtotal = new Decimal(0);
  let totalInputVat = new Decimal(0);
  for (const entry of supLedgers) {
    if (entry.entryType === "CREDIT") {
      const amt = new Decimal(entry.amount);
      const isVatApplied = entry.description ? entry.description.toLowerCase().includes("vat") : false;
      const sub = isVatApplied ? amt.dividedBy(1.13) : amt;
      goodsReceiptSubtotal = goodsReceiptSubtotal.plus(sub);
      if (isVatApplied) {
        totalInputVat = totalInputVat.plus(amt.minus(sub));
      }
    }
  }

  const cogsTrans = await db.stockTransaction.findMany({
    where: {
      createdAt: { lte: targetDate },
      type: { in: ["SALE_OUT", "PROJECT_ISSUE"] }
    }
  });
  let cogsBalance = new Decimal(0);
  for (const st of cogsTrans) {
    const qty = new Decimal(st.quantity).abs();
    const cost = new Decimal(st.unitCost || 0);
    cogsBalance = cogsBalance.plus(qty.times(cost));
  }
  const retTrans = await db.stockTransaction.findMany({
    where: { createdAt: { lte: targetDate }, type: "RETURN_IN" }
  });
  for (const st of retTrans) {
    const qty = new Decimal(st.quantity).abs();
    const cost = new Decimal(st.unitCost || 0);
    cogsBalance = cogsBalance.minus(qty.times(cost));
  }

  const inventoryBalance = goodsReceiptSubtotal.minus(cogsBalance);

  // 5b. Fixed Assets and Depreciation Valuation
  const fixedAssets = await db.fixedAsset.findMany({
    where: { purchaseDate: { lte: targetDate } }
  });
  let fixedAssetsCost = new Decimal(0);
  for (const fa of fixedAssets) {
    fixedAssetsCost = fixedAssetsCost.plus(fa.purchasePrice);
  }

  const depreciationEntries = await db.depreciationEntry.findMany({
    where: {
      createdAt: { lte: targetDate }
    }
  });
  let accumDepreciation = new Decimal(0);
  for (const de of depreciationEntries) {
    accumDepreciation = accumDepreciation.plus(de.amount);
  }

  const fixedAssetsNetValue = fixedAssetsCost.minus(accumDepreciation);

  // 6. Direct Project Costs
  const transportExpenses = await db.expense.findMany({
    where: {
      category: { in: ["Transport", "Transport Cost", "Transport Inward"] },
      expenseDate: { lte: targetDate }
    }
  });
  let transportBalance = new Decimal(0);
  for (const exp of transportExpenses) {
    transportBalance = transportBalance.plus(exp.amount);
  }

  const laborExpenses = await db.expense.findMany({
    where: {
      category: "Project Labor",
      expenseDate: { lte: targetDate }
    }
  });
  let laborBalance = new Decimal(0);
  for (const exp of laborExpenses) {
    laborBalance = laborBalance.plus(exp.amount);
  }

  const directExpenses = await db.expense.findMany({
    where: {
      category: "Direct Expenses",
      expenseDate: { lte: targetDate }
    }
  });
  let directExpenseBalance = new Decimal(0);
  for (const exp of directExpenses) {
    directExpenseBalance = directExpenseBalance.plus(exp.amount);
  }

  // 7. Operating Expenses
  const allExpenses = await db.expense.findMany({
    where: { expenseDate: { lte: targetDate } }
  });
  const expenseMap = new Map<string, Decimal>();
  for (const exp of allExpenses) {
    const cat = exp.category;
    expenseMap.set(cat, (expenseMap.get(cat) || new Decimal(0)).plus(exp.amount));
  }

  const getExpenseBalance = (categories: string[]): Decimal => {
    let sum = new Decimal(0);
    for (const cat of categories) {
      sum = sum.plus(expenseMap.get(cat) || 0);
    }
    return sum;
  };

  // 8. Capital & Drawings
  const cbCapital = await db.cashBookEntry.findMany({
    where: {
      entryDate: { lte: targetDate },
      OR: [
        { referenceType: null },
        { referenceType: { notIn: ["INVOICE", "PURCHASE", "EXPENSE", "INCOME", "SALES_RETURN", "PROJECT"] } }
      ]
    }
  });
  let capitalBalance = new Decimal(0);
  let drawingsBalance = new Decimal(0);
  for (const cb of cbCapital) {
    if (cb.type === "RECEIVED") {
      capitalBalance = capitalBalance.plus(cb.amount);
    }
  }

  // 9. Accounts Payable & VAT
  let supCredits = new Decimal(0);
  let supDebits = new Decimal(0);
  for (const entry of supLedgers) {
    if (entry.entryType === "CREDIT") supCredits = supCredits.plus(entry.amount);
    else supDebits = supDebits.plus(entry.amount);
  }
  const apNet = supplierOpening.plus(supCredits).minus(supDebits);

  let totalOutputVat = new Decimal(0);
  for (const inv of invoices) {
    totalOutputVat = totalOutputVat.plus(inv.vatAmount);
  }
  let totalReturnVat = new Decimal(0);
  for (const ret of returns) {
    const hasVat = ret.invoice?.vatAmount ? new Decimal(ret.invoice.vatAmount).greaterThan(0) : false;
    if (hasVat) {
      const amt = new Decimal(ret.totalAmount);
      const subtotal = amt.dividedBy(1.13);
      totalReturnVat = totalReturnVat.plus(amt.minus(subtotal));
    }
  }
  const vatNet = totalOutputVat.minus(totalReturnVat).minus(totalInputVat);
  const apBalance = apNet.plus(vatNet);

  // 10. Revenue
  let retailSales = new Decimal(0);
  let wholesaleSales = new Decimal(0);
  let projectSales = new Decimal(0);
  for (const inv of invoices) {
    const taxableSales = new Decimal(inv.totalAmount).minus(inv.vatAmount);
    if (inv.invoiceType === "RETAIL") retailSales = retailSales.plus(taxableSales);
    else if (inv.invoiceType === "WHOLESALE") wholesaleSales = wholesaleSales.plus(taxableSales);
    else if (inv.invoiceType === "PROJECT") projectSales = projectSales.plus(taxableSales);
  }

  // 11. Incomes
  const allIncomes = await db.income.findMany({
    where: { incomeDate: { lte: targetDate } }
  });
  const incomeMap = new Map<string, Decimal>();
  for (const inc of allIncomes) {
    const cat = inc.category;
    incomeMap.set(cat, (incomeMap.get(cat) || new Decimal(0)).plus(inc.amount));
  }
  const getIncomeBalance = (categories: string[]): Decimal => {
    let sum = new Decimal(0);
    for (const cat of categories) {
      sum = sum.plus(incomeMap.get(cat) || 0);
    }
    return sum;
  };

  const layout = [
    { name: "Cash in Hand", balance: cashBalance, naturalDebit: true },
    { name: "Cash in Bank", balance: bankBalance, naturalDebit: true },
    { name: "Digital QR Wallets", balance: walletBalance, naturalDebit: true },
    { name: "Accounts Receivable", balance: arBalance, naturalDebit: true },
    { name: "Inventory", balance: inventoryBalance, naturalDebit: true },
    { name: "Fixed Assets", balance: fixedAssetsNetValue, naturalDebit: true },
    { name: "COGS", balance: cogsBalance, naturalDebit: true },
    { name: "Project Labor Cost", balance: laborBalance, naturalDebit: true },
    { name: "Project Transportation", balance: transportBalance, naturalDebit: true },
    { name: "Project Miscellaneous Cost", balance: directExpenseBalance, naturalDebit: true },

    // Operating Expenses
    { name: "Depreciation Expense", balance: accumDepreciation, naturalDebit: true },
    { name: "Salary Expense", balance: getExpenseBalance(["Salary", "Staff Salary"]), naturalDebit: true },
    { name: "Office Rent Expense", balance: getExpenseBalance(["Office Rent", "Shop Rent"]), naturalDebit: true },
    { name: "Travelling Expenses", balance: getExpenseBalance(["Travelling Expenses", "Travelling"]), naturalDebit: true },
    { name: "Miscellaneous Expenses", balance: getExpenseBalance(["Miscellaneous Expenses", "Miscellaneous"]), naturalDebit: true },
    { name: "Water and Electricity Expense", balance: getExpenseBalance(["Water and Electricity"]), naturalDebit: true },
    { name: "Registration and Renewal Expense", balance: getExpenseBalance(["Registration and Renewal"]), naturalDebit: true },
    { name: "Audit Fee Expense", balance: getExpenseBalance(["Audit Fee"]), naturalDebit: true },
    { name: "Repair and Maintainance Expense", balance: getExpenseBalance(["Repair and Maintainance"]), naturalDebit: true },
    { name: "Printing and Stationery Expense", balance: getExpenseBalance(["Printing and Stationery"]), naturalDebit: true },
    { name: "Bank Charges", balance: getExpenseBalance(["Bank Charges"]), naturalDebit: true },
    { name: "Interest Paid Expense", balance: getExpenseBalance(["Interest Paid"]), naturalDebit: true },

    { name: "Accounts Payable", balance: apBalance, naturalDebit: false },
    { name: "Capital", balance: capitalBalance, naturalDebit: false },
    { name: "Retail Sales", balance: retailSales, naturalDebit: false },
    { name: "Wholesale Sales", balance: wholesaleSales, naturalDebit: false },
    { name: "Project Revenue", balance: projectSales, naturalDebit: false },

    // Incomes
    { name: "Commission Income", balance: getIncomeBalance(["Commission"]), naturalDebit: false },
    { name: "Interest Income", balance: getIncomeBalance(["Interest Received"]), naturalDebit: false },
    { name: "Rent Income", balance: getIncomeBalance(["Rent Received"]), naturalDebit: false },
    { name: "Miscellaneous Income", balance: getIncomeBalance(["Miscellaneous Incomes"]), naturalDebit: false },
  ];

  const trialRows: { name: string; debit: string; credit: string }[] = [];
  let totalDebit = new Decimal(0);
  let totalCredit = new Decimal(0);

  for (const item of layout) {
    if (item.balance.isZero()) continue;

    if (item.naturalDebit) {
      if (item.balance.greaterThan(0)) {
        totalDebit = totalDebit.plus(item.balance);
        trialRows.push({
          name: item.name,
          debit: item.balance.toString(),
          credit: "0"
        });
      } else {
        totalCredit = totalCredit.plus(item.balance.abs());
        trialRows.push({
          name: item.name,
          debit: "0",
          credit: item.balance.abs().toString()
        });
      }
    } else {
      if (item.balance.greaterThan(0)) {
        totalCredit = totalCredit.plus(item.balance);
        trialRows.push({
          name: item.name,
          debit: "0",
          credit: item.balance.toString()
        });
      } else {
        totalDebit = totalDebit.plus(item.balance.abs());
        trialRows.push({
          name: item.name,
          debit: item.balance.abs().toString(),
          credit: "0"
        });
      }
    }
  }

  return {
    rows: trialRows,
    totals: {
      debit: totalDebit.toString(),
      credit: totalCredit.toString()
    }
  };
});


// ============================================================================
// 5. SALES SUMMARY (Chronological Daily Sales Charting)
// ============================================================================
export const getSalesSummary = cache(async (dateFrom: Date | string, dateTo: Date | string, channel?: InvoiceType) => {
  const db = await getDb();
  
  const filterFrom = new Date(dateFrom);
  const filterTo = new Date(dateTo);

  const invoices = await db.salesInvoice.findMany({
    where: {
      invoiceDate: { gte: filterFrom, lte: filterTo },
      status: { not: "CANCELLED" },
      ...(channel ? { invoiceType: channel } : {})
    },
    orderBy: { invoiceDate: "asc" },
    select: {
      id: true,
      invoiceNumber: true,
      invoiceDate: true,
      invoiceType: true,
      totalAmount: true,
      subtotal: true,
      discountAmount: true,
      customer: {
        select: {
          name: true
        }
      }
    }
  });

  return invoices.map(inv => ({
    id: inv.id,
    invoiceNumber: inv.invoiceNumber,
    date: inv.invoiceDate.toISOString().split("T")[0],
    channel: inv.invoiceType,
    customerName: inv.customer.name,
    amount: new Decimal(inv.subtotal).minus(inv.discountAmount).toNumber(),
  }));
});

// ============================================================================
// 6. ITEM-WISE SALES (Top Selling Products)
// ============================================================================
export const getItemWiseSales = cache(async (dateFrom: Date | string, dateTo: Date | string) => {
  const db = await getDb();
  
  const filterFrom = new Date(dateFrom);
  const filterTo = new Date(dateTo);

  const invoiceItems = await db.salesInvoiceItem.findMany({
    where: {
      invoice: {
        invoiceDate: { gte: filterFrom, lte: filterTo },
        status: { not: "CANCELLED" }
      }
    },
    select: {
      qty: true,
      unitPrice: true,
      baseQtyEquivalent: true,
      product: {
        select: {
          name: true,
          code: true,
          variants: {
            where: { isActive: true },
            select: { purchasePrice: true }
          }
        }
      }
    }
  });

  const itemMap = new Map<string, { name: string; code: string; qty: Decimal; revenue: Decimal; cost: Decimal }>();

  for (const ii of invoiceItems) {
    const key = ii.product.code;
    const qty = new Decimal(ii.qty);
    const baseQty = ii.baseQtyEquivalent ? new Decimal(ii.baseQtyEquivalent) : qty;
    const rev = new Decimal(ii.unitPrice).times(qty);
    const purchasePrice = ii.product.variants[0]?.purchasePrice || new Decimal(0);
    const cost = new Decimal(purchasePrice).times(baseQty);

    const existing = itemMap.get(key) || { name: ii.product.name, code: ii.product.code, qty: new Decimal(0), revenue: new Decimal(0), cost: new Decimal(0) };
    itemMap.set(key, {
      ...existing,
      qty: existing.qty.plus(baseQty),
      revenue: existing.revenue.plus(rev),
      cost: existing.cost.plus(cost)
    });
  }

  return Array.from(itemMap.values())
    .map(val => ({
      name: val.name,
      code: val.code,
      quantity: val.qty.toNumber(),
      revenue: val.revenue.toNumber(),
      cost: val.cost.toNumber(),
      profit: val.revenue.minus(val.cost).toNumber()
    }))
    .sort((a, b) => b.revenue - a.revenue);
});

// ============================================================================
// 7. OUTSTANDING DUES & AGING REPORT
// ============================================================================
export const getAgingReport = cache(async () => {
  const db = await getDb();
  const today = new Date();

  // A. Fetch active customers with opening balance
  const customers = await db.customer.findMany({
    select: { id: true, name: true, code: true, panNumber: true, openingBalance: true }
  });

  const agingReport = [];

  for (const c of customers) {
    // 1. Calculate net ledger balance (current total due)
    const ledgerEntries = await db.ledgerEntry.findMany({
      where: { partyType: "CUSTOMER", partyId: c.id },
      select: { amount: true, entryType: true }
    });

    let debits = new Decimal(c.openingBalance);
    let credits = new Decimal(0);
    for (const e of ledgerEntries) {
      if (e.entryType === "DEBIT") debits = debits.plus(e.amount);
      else credits = credits.plus(e.amount);
    }
    const currentDue = debits.minus(credits);

    // If customer has no outstanding balances, skip
    if (currentDue.lte(0)) continue;

    // 2. Fetch outstanding invoices (status PARTIAL or SENT/UNPAID)
    const unpaidInvoices = await db.salesInvoice.findMany({
      where: {
        customerId: c.id,
        status: { in: ["SENT", "PARTIAL"] }
      },
      orderBy: { invoiceDate: "desc" },
      select: { id: true, totalAmount: true, balanceAmount: true, invoiceDate: true }
    });

    let bucket30 = new Decimal(0);
    let bucket60 = new Decimal(0);
    let bucket90 = new Decimal(0);
    let bucketOver = new Decimal(0);
    let remainingDue = currentDue;

    // 3. Apportion customer due amount across chronological invoices (aging buckets)
    for (const inv of unpaidInvoices) {
      if (remainingDue.lte(0)) break;

      const unpaidVal = Decimal.min(remainingDue, new Decimal(inv.balanceAmount));
      remainingDue = remainingDue.minus(unpaidVal);

      // Calc age in days
      const diffTime = Math.abs(today.getTime() - inv.invoiceDate.getTime());
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

      if (diffDays <= 30) bucket30 = bucket30.plus(unpaidVal);
      else if (diffDays <= 60) bucket60 = bucket60.plus(unpaidVal);
      else if (diffDays <= 90) bucket90 = bucket90.plus(unpaidVal);
      else bucketOver = bucketOver.plus(unpaidVal);
    }

    // Allocate leftover running balance (e.g. opening balances or unallocated debits) to over 90 days
    if (remainingDue.greaterThan(0)) {
      bucketOver = bucketOver.plus(remainingDue);
    }

    agingReport.push({
      customerId: c.id,
      code: c.code,
      name: c.name,
      pan: c.panNumber || "N/A",
      "0-30": bucket30.toNumber(),
      "31-60": bucket60.toNumber(),
      "61-90": bucket90.toNumber(),
      "90+": bucketOver.toNumber(),
      total: currentDue.toNumber()
    });
  }

  return agingReport.sort((a, b) => b.total - a.total);
});

// ============================================================================
// 8. STOCK VALUATION REPORT (Chronological FIFO Algorithm)
// ============================================================================


// ============================================================================
// 10. PROJECT PROFITABILITY REPORT (Contracts Margin Costing)
// ============================================================================
export const getProjectProfitability = cache(async () => {
  const db = await getDb();

  const projects = await db.project.findMany({
    select: {
      id: true,
      name: true,
      projectCode: true,
      contractAmount: true,
      status: true,
      client: { select: { name: true } }
    }
  });

  const report = [];

  for (const prj of projects) {
    // 1. Total milestones billed (Sales invoices linked to project)
    const billingInvoices = await db.salesInvoice.findMany({
      where: { projectId: prj.id, status: { not: "CANCELLED" } },
      select: { subtotal: true, discountAmount: true }
    });

    let totalBilled = new Decimal(0);
    for (const inv of billingInvoices) {
      totalBilled = totalBilled.plus(new Decimal(inv.subtotal).minus(inv.discountAmount));
    }

    // 2. Material issues consumption cost (PROJECT_ISSUE stock transactions)
    const issues = await db.stockTransaction.findMany({
      where: { referenceType: "PROJECT", referenceId: prj.id, type: "PROJECT_ISSUE" },
      select: { quantity: true, unitCost: true }
    });

    let materialCost = new Decimal(0);
    for (const is of issues) {
      // Quantity is negative for issue dispatches, so we take absolute
      const qty = new Decimal(is.quantity).abs();
      materialCost = materialCost.plus(qty.times(is.unitCost));
    }

    // 3. Labor Cost (Placeholder, could be manual field in Project model if present)
    const laborCost = new Decimal(0);

    const profit = totalBilled.minus(materialCost).minus(laborCost);
    const margin = totalBilled.greaterThan(0) ? profit.div(totalBilled).times(100).toNumber() : 0;

    report.push({
      projectId: prj.id,
      code: prj.projectCode,
      name: prj.name,
      clientName: prj.client?.name || "N/A",
      contractAmount: new Decimal(prj.contractAmount).toNumber(),
      totalBilled: totalBilled.toNumber(),
      materialCost: materialCost.toNumber(),
      laborCost: laborCost.toNumber(),
      profit: profit.toNumber(),
      margin: Math.round(margin * 100) / 100
    });
  }

  return report.sort((a, b) => b.profit - a.profit);
});

// ============================================================================
// 11. CASH FLOW STATEMENT
// ============================================================================
export const getCashFlowData = cache(async (month: number, year: number) => {
  const db = await getDb();
  
  const startDate = new Date(year, month - 1, 1, 0, 0, 0, 0);
  const endDate = new Date(year, month, 0, 23, 59, 59, 999);

  // A. Operating Activities
  // 1. Cash Receipts from Customers (RECEIVED entries for CUSTOMER)
  const receipts = await db.cashBookEntry.findMany({
    where: {
      entryDate: { gte: startDate, lte: endDate },
      type: "RECEIVED",
      partyType: "CUSTOMER"
    },
    select: { amount: true }
  });
  let custReceipts = new Decimal(0);
  for (const r of receipts) custReceipts = custReceipts.plus(r.amount);

  // 2. Cash Paid to Suppliers (PAID entries for SUPPLIER)
  const supplierPmts = await db.cashBookEntry.findMany({
    where: {
      entryDate: { gte: startDate, lte: endDate },
      type: "PAID",
      partyType: "SUPPLIER"
    },
    select: { amount: true }
  });
  let vendorPayments = new Decimal(0);
  for (const p of supplierPmts) vendorPayments = vendorPayments.plus(p.amount);

  // 3. Operating Expenses Paid (PAID entries with no party link)
  const opExps = await db.cashBookEntry.findMany({
    where: {
      entryDate: { gte: startDate, lte: endDate },
      type: "PAID",
      partyId: null
    },
    select: { amount: true }
  });
  let expPaid = new Decimal(0);
  for (const e of opExps) expPaid = expPaid.plus(e.amount);

  const netOperating = custReceipts.minus(vendorPayments).minus(expPaid);

  // B. Investing Activities
  // Cash paid for Fixed Asset purchases during this period
  const assetsPurchased = await db.fixedAsset.findMany({
    where: {
      purchaseDate: { gte: startDate, lte: endDate }
    },
    select: { purchasePrice: true }
  });
  let assetOutflow = new Decimal(0);
  for (const a of assetsPurchased) assetOutflow = assetOutflow.plus(a.purchasePrice);

  const netInvesting = assetOutflow.negated();

  // C. Financing Activities
  // Capital additions (RECEIVED entries with description containing capital / equity / partner)
  const financingEntries = await db.cashBookEntry.findMany({
    where: {
      entryDate: { gte: startDate, lte: endDate },
      type: "RECEIVED",
      OR: [
        { description: { contains: "capital", mode: "insensitive" } },
        { description: { contains: "equity", mode: "insensitive" } },
        { description: { contains: "contribution", mode: "insensitive" } },
        { referenceType: "FINANCING" }
      ]
    },
    select: { amount: true }
  });
  let capitalInflow = new Decimal(0);
  for (const f of financingEntries) capitalInflow = capitalInflow.plus(f.amount);

  const netFinancing = capitalInflow;

  // D. Summarization & Vault Reconciliation
  const netChange = netOperating.plus(netInvesting).plus(netFinancing);

  // Opening Cash Balance (sum of all CashBookEntry prior to startDate)
  const priorIn = await db.cashBookEntry.aggregate({
    where: { entryDate: { lt: startDate }, type: "RECEIVED" },
    _sum: { amount: true }
  });
  const priorOut = await db.cashBookEntry.aggregate({
    where: { entryDate: { lt: startDate }, type: "PAID" },
    _sum: { amount: true }
  });
  const openingCash = new Decimal(priorIn._sum.amount || 0).minus(priorOut._sum.amount || 0);
  const closingCash = openingCash.plus(netChange);

  return {
    period: `${startDate.toLocaleString("default", { month: "long" })} ${year}`,
    operating: {
      receiptsFromCustomers: custReceipts.toString(),
      paymentsToSuppliers: vendorPayments.toString(),
      operatingExpenses: expPaid.toString(),
      netOperating: netOperating.toString()
    },
    investing: {
      fixedAssetPurchases: assetOutflow.toString(),
      netInvesting: netInvesting.toString()
    },
    financing: {
      capitalContributions: capitalInflow.toString(),
      netFinancing: netFinancing.toString()
    },
    netChange: netChange.toString(),
    openingCash: openingCash.toString(),
    closingCash: closingCash.toString()
  };
});

// ============================================================================
// 12. PURCHASE SUMMARY
// ============================================================================
export const getPurchaseSummary = cache(async (dateFrom: Date | string, dateTo: Date | string) => {
  const db = await getDb();
  
  const filterFrom = new Date(dateFrom);
  const filterTo = new Date(dateTo);

  const orders = await db.purchaseOrder.findMany({
    where: {
      orderDate: { gte: filterFrom, lte: filterTo },
      status: { not: "CANCELLED" }
    },
    orderBy: { orderDate: "asc" },
    select: {
      id: true,
      poNumber: true,
      orderDate: true,
      totalAmount: true,
      supplier: {
        select: {
          name: true
        }
      }
    }
  });

  return orders.map(o => ({
    id: o.id,
    poNumber: o.poNumber,
    date: o.orderDate.toISOString().split("T")[0],
    vendorName: o.supplier.name,
    amount: Number(o.totalAmount),
  }));
});

// ============================================================================
// 13. VENDOR OUTSTANDING PAYABLES
// ============================================================================
export const getVendorOutstanding = cache(async () => {
  const db = await getDb();

  const suppliers = await db.supplier.findMany({
    select: { id: true, name: true, code: true, panNumber: true, openingBalance: true }
  });

  const payables = [];

  for (const s of suppliers) {
    const entries = await db.ledgerEntry.findMany({
      where: { partyType: "SUPPLIER", partyId: s.id },
      select: { amount: true, entryType: true }
    });

    let debits = new Decimal(0);
    let credits = new Decimal(s.openingBalance);
    for (const e of entries) {
      if (e.entryType === "CREDIT") credits = credits.plus(e.amount);
      else debits = debits.plus(e.amount);
    }

    const balance = credits.minus(debits);
    if (balance.greaterThan(0)) {
      payables.push({
        code: s.code,
        name: s.name,
        pan: s.panNumber || "N/A",
        balance: balance.toNumber()
      });
    }
  }

  return payables.sort((a, b) => b.balance - a.balance);
});

// ============================================================================
// FISCAL YEAR DATE RANGE SPECIFIC REPORT HELPERS
// ============================================================================

export const getTradingAccountDataForDates = cache(async (startDate: Date, endDate: Date) => {
  const db = await getDb();
  
  // A. Total sales taxable amount (Revenue)
  const salesAgg = await db.salesInvoice.findMany({
    where: {
      invoiceDate: { gte: startDate, lte: endDate },
      status: { not: "CANCELLED" }
    },
    select: { subtotal: true, discountAmount: true }
  });

  let sales = new Decimal(0);
  for (const s of salesAgg) {
    sales = sales.plus(new Decimal(s.subtotal).minus(s.discountAmount));
  }

  // B. Opening stock valuation (using getStockValuation helper as of startDate - 1ms)
  const openingStock = await getStockValuation(new Date(startDate.getTime() - 1));

  // C. Purchases during the period (including net adjustments to match periodic accounting)
  const purchTrans = await db.stockTransaction.findMany({
    where: {
      createdAt: { gte: startDate, lte: endDate },
      type: { in: ["PURCHASE_IN", "ADJUSTMENT_IN", "ADJUSTMENT_OUT", "RETURN_OUT", "RETURN_IN"] }
    },
    select: { productId: true, quantity: true, unitCost: true }
  });

  let purchases = new Decimal(0);
  for (const pt of purchTrans) {
    const qty = new Decimal(pt.quantity);
    const variant = await db.productVariant.findFirst({
      where: { productId: pt.productId, isActive: true },
      orderBy: { effectiveDate: "desc" },
      select: { purchasePrice: true }
    });
    const cost = variant ? new Decimal(variant.purchasePrice) : new Decimal(pt.unitCost);
    purchases = purchases.plus(qty.times(cost));
  }

  // D. Closing Stock Valuation (using getStockValuation helper as of endDate)
  const closingStock = await getStockValuation(endDate);

  // E. Cost of Goods Sold calculations
  const cogs = openingStock.plus(purchases).minus(closingStock);
  const grossProfit = sales.minus(cogs);

  return {
    sales: sales.toString(),
    openingStock: openingStock.toString(),
    purchases: purchases.toString(),
    closingStock: closingStock.toString(),
    cogs: cogs.toString(),
    grossProfit: grossProfit.toString()
  };
});

export const getProfitLossDataForDates = cache(async (startDate: Date, endDate: Date) => {
  const db = await getDb();

  // A. Sales Revenue grouped by Channel
  const invoices = await db.salesInvoice.findMany({
    where: {
      invoiceDate: { gte: startDate, lte: endDate },
      status: { not: "CANCELLED" }
    },
    select: { invoiceType: true, subtotal: true, discountAmount: true, totalAmount: true }
  });

  let retailRevenue = new Decimal(0);
  let wholesaleRevenue = new Decimal(0);
  let projectRevenue = new Decimal(0);

  for (const inv of invoices) {
    const netRevenue = new Decimal(inv.subtotal).minus(inv.discountAmount); // Taxable subtotal (standard revenue)
    if (inv.invoiceType === "RETAIL") retailRevenue = retailRevenue.plus(netRevenue);
    else if (inv.invoiceType === "WHOLESALE") wholesaleRevenue = wholesaleRevenue.plus(netRevenue);
    else if (inv.invoiceType === "PROJECT") projectRevenue = projectRevenue.plus(netRevenue);
  }

  const totalRevenue = retailRevenue.plus(wholesaleRevenue).plus(projectRevenue);

  // B. Cost of Goods Sold (COGS)
  const soldTransactions = await db.stockTransaction.findMany({
    where: {
      createdAt: { gte: startDate, lte: endDate },
      type: { in: ["SALE_OUT", "PROJECT_ISSUE"] }
    },
    select: { productId: true, quantity: true, unitCost: true }
  });

  let cogs = new Decimal(0);
  for (const st of soldTransactions) {
    const qty = new Decimal(st.quantity).abs();
    // Use variant purchase price as cost price (fallback to st.unitCost if variant not found)
    const variant = await db.productVariant.findFirst({
      where: { productId: st.productId, isActive: true },
      orderBy: { effectiveDate: "desc" },
      select: { purchasePrice: true }
    });
    const cost = variant ? new Decimal(variant.purchasePrice) : new Decimal(st.unitCost);
    cogs = cogs.plus(qty.times(cost));
  }

  const grossProfit = totalRevenue.minus(cogs);

  // C. Operating Expenses
  const expEntries = await db.cashBookEntry.findMany({
    where: {
      entryDate: { gte: startDate, lte: endDate },
      type: "PAID",
      partyId: null
    },
    select: { amount: true }
  });

  let operatingExpenses = new Decimal(0);
  for (const exp of expEntries) {
    operatingExpenses = operatingExpenses.plus(exp.amount);
  }

  // D. Asset Depreciation
  const depEntries = await db.depreciationEntry.aggregate({
    where: {
      createdAt: { gte: startDate, lte: endDate }
    },
    _sum: {
      amount: true
    }
  });
  const depreciation = new Decimal(depEntries._sum.amount || 0);

  const netProfit = grossProfit.minus(operatingExpenses).minus(depreciation);

  return {
    revenue: {
      retail: retailRevenue.toString(),
      wholesale: wholesaleRevenue.toString(),
      project: projectRevenue.toString(),
      total: totalRevenue.toString(),
    },
    cogs: cogs.toString(),
    grossProfit: grossProfit.toString(),
    operatingExpenses: operatingExpenses.toString(),
    depreciation: depreciation.toString(),
    netProfit: netProfit.toString(),
  };
});

export const getCashFlowDataForDates = cache(async (startDate: Date, endDate: Date) => {
  const db = await getDb();

  // A. Operating Activities
  // 1. Cash Receipts from Customers
  const receipts = await db.cashBookEntry.findMany({
    where: {
      entryDate: { gte: startDate, lte: endDate },
      type: "RECEIVED",
      partyType: "CUSTOMER"
    },
    select: { amount: true }
  });
  let custReceipts = new Decimal(0);
  for (const r of receipts) custReceipts = custReceipts.plus(r.amount);

  // 2. Cash Paid to Suppliers
  const supplierPmts = await db.cashBookEntry.findMany({
    where: {
      entryDate: { gte: startDate, lte: endDate },
      type: "PAID",
      partyType: "SUPPLIER"
    },
    select: { amount: true }
  });
  let vendorPayments = new Decimal(0);
  for (const p of supplierPmts) vendorPayments = vendorPayments.plus(p.amount);

  // 3. Operating Expenses Paid
  const opExps = await db.cashBookEntry.findMany({
    where: {
      entryDate: { gte: startDate, lte: endDate },
      type: "PAID",
      partyId: null
    },
    select: { amount: true }
  });
  let expPaid = new Decimal(0);
  for (const e of opExps) expPaid = expPaid.plus(e.amount);

  const netOperating = custReceipts.minus(vendorPayments).minus(expPaid);

  // B. Investing Activities
  const assetsPurchased = await db.fixedAsset.findMany({
    where: {
      purchaseDate: { gte: startDate, lte: endDate }
    },
    select: { purchasePrice: true }
  });
  let assetOutflow = new Decimal(0);
  for (const a of assetsPurchased) assetOutflow = assetOutflow.plus(a.purchasePrice);

  const netInvesting = assetOutflow.negated();

  // C. Financing Activities
  const financingEntries = await db.cashBookEntry.findMany({
    where: {
      entryDate: { gte: startDate, lte: endDate },
      type: "RECEIVED",
      OR: [
        { description: { contains: "capital", mode: "insensitive" } },
        { description: { contains: "equity", mode: "insensitive" } },
        { description: { contains: "contribution", mode: "insensitive" } },
        { referenceType: "FINANCING" }
      ]
    },
    select: { amount: true }
  });
  let capitalInflow = new Decimal(0);
  for (const f of financingEntries) capitalInflow = capitalInflow.plus(f.amount);

  const netFinancing = capitalInflow;

  // D. Summarization & Vault Reconciliation
  const netChange = netOperating.plus(netInvesting).plus(netFinancing);

  // Opening Cash Balance
  const priorIn = await db.cashBookEntry.aggregate({
    where: { entryDate: { lt: startDate }, type: "RECEIVED" },
    _sum: { amount: true }
  });
  const priorOut = await db.cashBookEntry.aggregate({
    where: { entryDate: { lt: startDate }, type: "PAID" },
    _sum: { amount: true }
  });
  const openingCash = new Decimal(priorIn._sum.amount || 0).minus(priorOut._sum.amount || 0);
  const closingCash = openingCash.plus(netChange);

  return {
    operating: {
      receiptsFromCustomers: custReceipts.toString(),
      paymentsToSuppliers: vendorPayments.toString(),
      operatingExpenses: expPaid.toString(),
      netOperating: netOperating.toString()
    },
    investing: {
      fixedAssetPurchases: assetOutflow.toString(),
      netInvesting: netInvesting.toString()
    },
    financing: {
      capitalContributions: capitalInflow.toString(),
      netFinancing: netFinancing.toString()
    },
    netChange: netChange.toString(),
    openingCash: openingCash.toString(),
    closingCash: closingCash.toString()
  };
});

export const getProjectProfitabilityForDates = cache(async (startDate: Date, endDate: Date) => {
  const db = await getDb();

  const projects = await db.project.findMany({
    select: {
      id: true,
      name: true,
      projectCode: true,
      contractAmount: true,
      status: true,
      client: { select: { name: true } }
    }
  });

  const report = [];

  for (const prj of projects) {
    // 1. Milestones billed during the period
    const billingInvoices = await db.salesInvoice.findMany({
      where: { projectId: prj.id, status: { not: "CANCELLED" }, invoiceDate: { gte: startDate, lte: endDate } },
      select: { subtotal: true, discountAmount: true }
    });

    let totalBilled = new Decimal(0);
    for (const inv of billingInvoices) {
      totalBilled = totalBilled.plus(new Decimal(inv.subtotal).minus(inv.discountAmount));
    }

    // 2. Material issues consumption cost during the period
    const issues = await db.stockTransaction.findMany({
      where: {
        referenceType: "PROJECT",
        referenceId: prj.id,
        type: "PROJECT_ISSUE",
        createdAt: { gte: startDate, lte: endDate }
      },
      select: { quantity: true, unitCost: true }
    });

    let materialCost = new Decimal(0);
    for (const is of issues) {
      const qty = new Decimal(is.quantity).abs();
      materialCost = materialCost.plus(qty.times(is.unitCost));
    }

    // 3. Labor Cost
    const laborCost = new Decimal(0);

    // Skip projects that had absolutely no billing AND no material issues in this period
    if (totalBilled.eq(0) && materialCost.eq(0)) {
      continue;
    }

    const profit = totalBilled.minus(materialCost).minus(laborCost);
    const margin = totalBilled.greaterThan(0) ? profit.div(totalBilled).times(100).toNumber() : 0;

    report.push({
      projectId: prj.id,
      code: prj.projectCode,
      name: prj.name,
      clientName: prj.client?.name || "N/A",
      contractAmount: new Decimal(prj.contractAmount).toNumber(),
      totalBilled: totalBilled.toNumber(),
      materialCost: materialCost.toNumber(),
      laborCost: laborCost.toNumber(),
      profit: profit.toNumber(),
      margin: Math.round(margin * 100) / 100
    });
  }

  return report.sort((a, b) => b.profit - a.profit);
});

export const getVendorOutstandingAsOf = cache(async (endDate: Date) => {
  const db = await getDb();

  const suppliers = await db.supplier.findMany({
    select: { id: true, name: true, code: true, panNumber: true, openingBalance: true }
  });

  const payables = [];

  for (const s of suppliers) {
    const entries = await db.ledgerEntry.findMany({
      where: { partyType: "SUPPLIER", partyId: s.id, entryDate: { lte: endDate } },
      select: { amount: true, entryType: true }
    });

    let debits = new Decimal(0);
    let credits = new Decimal(s.openingBalance);
    for (const e of entries) {
      if (e.entryType === "CREDIT") credits = credits.plus(e.amount);
      else debits = debits.plus(e.amount);
    }

    const balance = credits.minus(debits);
    if (balance.greaterThan(0)) {
      payables.push({
        code: s.code,
        name: s.name,
        pan: s.panNumber || "N/A",
        balance: balance.toNumber()
      });
    }
  }

  return payables.sort((a, b) => b.balance - a.balance);
});



