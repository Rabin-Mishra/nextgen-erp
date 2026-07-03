import "dotenv/config";
import { getTrialBalanceData } from "../src/modules/accounting/reports";

async function main() {
  console.log("=========================================");
  console.log("Trial Balance Integrity Check");
  console.log("=========================================");
  
  const targetDate = new Date();
  console.log(`Calculating Trial Balance as of: ${targetDate.toISOString()}`);
  
  const data = await getTrialBalanceData(targetDate);
  
  let totalDebit = 0;
  let totalCredit = 0;
  
  console.log("\nAccount Rows:");
  for (const row of data.rows) {
    const debit = parseFloat(row.debit);
    const credit = parseFloat(row.credit);
    totalDebit += debit;
    totalCredit += credit;
    if (debit > 0 || credit > 0) {
      console.log(`  ${row.name.padEnd(40)} | Dr: ${debit.toFixed(2).padStart(12)} | Cr: ${credit.toFixed(2).padStart(12)}`);
    }
  }
  
  console.log("-".repeat(80));
  console.log(`  ${"Total Comprehensive Balances".padEnd(40)} | Dr: ${totalDebit.toFixed(2).padStart(12)} | Cr: ${totalCredit.toFixed(2).padStart(12)}`);
  
  const diff = Math.abs(totalDebit - totalCredit);
  console.log(`  Difference: ${diff.toFixed(2)}`);
  
  if (diff < 0.01) {
    console.log("\n✅ SUCCESS: Trial Balance balances perfectly with 0.00 discrepancy!");
    process.exit(0);
  } else {
    console.error("\n❌ ERROR: Trial Balance discrepancy detected!");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Test failed to execute:", err);
  process.exit(1);
});
