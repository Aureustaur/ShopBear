import type { Kysely } from 'kysely';
import { Migrator, type MigrationProvider } from 'kysely/migration';
import * as extensions from '../../db/migrations/0001_extensions.js';
import * as platformBranding from '../../db/migrations/0002_platform_branding.js';
import * as authRbac from '../../db/migrations/0003_auth_rbac.js';
import * as pinFailureWindow from '../../db/migrations/0004_pin_failure_window.js';
import * as crm from '../../db/migrations/0005_crm.js';
import * as inventory from '../../db/migrations/0006_inventory.js';
import * as workOrders from '../../db/migrations/0007_work_orders.js';
import * as procurement from '../../db/migrations/0008_procurement.js';
import * as otcPos from '../../db/migrations/0009_otc_pos.js';
import * as taxInvoices from '../../db/migrations/0010_tax_invoices.js';
import * as timeclock from '../../db/migrations/0011_timeclock.js';
import * as expensesReports from '../../db/migrations/0012_expenses_reports.js';
import * as onlineOrders from '../../db/migrations/0013_online_orders.js';
import * as backups from '../../db/migrations/0014_backups.js';
import * as posSalesTax from '../../db/migrations/0015_pos_sales_tax.js';
import * as posStoreCreditDrawer from '../../db/migrations/0016_pos_store_credit_drawer.js';
import * as posPrinter from '../../db/migrations/0017_pos_printer.js';
import * as invoiceDelivery from '../../db/migrations/0018_invoice_delivery.js';
import * as expenseReceipts from '../../db/migrations/0019_expense_receipts.js';
import * as invoiceDeposits from '../../db/migrations/0020_invoice_deposits.js';
import * as invoiceDepositRefunds from '../../db/migrations/0021_invoice_deposit_refunds.js';
import * as invoiceDepositUnapplications from '../../db/migrations/0022_invoice_deposit_unapplications.js';
import * as recurringExpenses from '../../db/migrations/0023_recurring_expenses.js';
import * as expenseEdits from '../../db/migrations/0024_expense_edits.js';
import * as posPrinterConnections from '../../db/migrations/0025_pos_printer_connections.js';
import * as overtimeRules from '../../db/migrations/0026_overtime_rules.js';
import * as onlineOrderReturns from '../../db/migrations/0027_online_order_returns.js';
import * as shiftSchedules from '../../db/migrations/0028_shift_schedules.js';
import * as laborRates from '../../db/migrations/0029_labor_rates.js';
import * as overtimeMultiplier from '../../db/migrations/0030_overtime_multiplier.js';
import * as payrollRuns from '../../db/migrations/0031_payroll_runs.js';
import * as expenseHistory from '../../db/migrations/0032_expense_history.js';
import * as balanceSheetOpenings from '../../db/migrations/0033_balance_sheet_openings.js';
import * as balanceSheetOpeningWrite from '../../db/migrations/0034_balance_sheet_opening_write.js';
import * as balanceSheetOwnerMovements from '../../db/migrations/0035_balance_sheet_owner_movements.js';
import * as salesTaxRemittances from '../../db/migrations/0036_sales_tax_remittances.js';
import * as vendorBills from '../../db/migrations/0037_vendor_bills.js';
import * as fixedAssets from '../../db/migrations/0038_fixed_assets.js';
import * as bankAccounts from '../../db/migrations/0039_bank_accounts.js';
import * as manualAccounting from '../../db/migrations/0040_manual_accounting.js';
import * as journalTransactionGuard from '../../db/migrations/0041_journal_transaction_guard.js';
import * as manualPeriodClose from '../../db/migrations/0042_manual_period_close.js';
import * as fixedAssetDepreciation from '../../db/migrations/0043_fixed_asset_depreciation.js';
import * as bankStatementMatching from '../../db/migrations/0044_bank_statement_matching.js';
import * as multiCurrency from '../../db/migrations/0045_multi_currency.js';
import * as taxFilingEfiling from '../../db/migrations/0046_tax_filing_efiling.js';
import * as ledgerPostings from '../../db/migrations/0047_ledger_postings.js';
import * as commerceSync from '../../db/migrations/0048_commerce_sync.js';
import * as shippingTracking from '../../db/migrations/0049_shipping_tracking.js';
import * as backupCompletion from '../../db/migrations/0050_backup_completion.js';
import * as stockTransfers from '../../db/migrations/0051_stock_transfers.js';
import * as supplierAdapters from '../../db/migrations/0052_supplier_adapters.js';
import * as exchangeRateFeed from '../../db/migrations/0053_exchange_rate_feed.js';
import * as alertDelivery from '../../db/migrations/0054_alert_delivery.js';
import * as storePlatformConnectors from '../../db/migrations/0055_store_platform_connectors.js';
import * as bankStatementPartialMatching from '../../db/migrations/0056_bank_statement_partial_matching.js';
import * as bankStatementAutoMatchRuns from '../../db/migrations/0057_bank_statement_auto_match_runs.js';

const provider: MigrationProvider = {
  async getMigrations() {
    return { '0001_extensions': extensions, '0002_platform_branding': platformBranding, '0003_auth_rbac': authRbac, '0004_pin_failure_window': pinFailureWindow, '0005_crm': crm, '0006_inventory': inventory, '0007_work_orders': workOrders, '0008_procurement': procurement, '0009_otc_pos': otcPos, '0010_tax_invoices': taxInvoices, '0011_timeclock': timeclock, '0012_expenses_reports': expensesReports, '0013_online_orders': onlineOrders, '0014_backups': backups, '0015_pos_sales_tax': posSalesTax, '0016_pos_store_credit_drawer': posStoreCreditDrawer, '0017_pos_printer': posPrinter, '0018_invoice_delivery': invoiceDelivery, '0019_expense_receipts': expenseReceipts, '0020_invoice_deposits': invoiceDeposits, '0021_invoice_deposit_refunds': invoiceDepositRefunds, '0022_invoice_deposit_unapplications': invoiceDepositUnapplications, '0023_recurring_expenses': recurringExpenses, '0024_expense_edits': expenseEdits, '0025_pos_printer_connections': posPrinterConnections, '0026_overtime_rules': overtimeRules, '0027_online_order_returns': onlineOrderReturns, '0028_shift_schedules': shiftSchedules, '0029_labor_rates': laborRates, '0030_overtime_multiplier': overtimeMultiplier, '0031_payroll_runs': payrollRuns, '0032_expense_history': expenseHistory, '0033_balance_sheet_openings': balanceSheetOpenings, '0034_balance_sheet_opening_write': balanceSheetOpeningWrite, '0035_balance_sheet_owner_movements': balanceSheetOwnerMovements, '0036_sales_tax_remittances': salesTaxRemittances, '0037_vendor_bills': vendorBills, '0038_fixed_assets': fixedAssets, '0039_bank_accounts': bankAccounts, '0040_manual_accounting': manualAccounting, '0041_journal_transaction_guard': journalTransactionGuard, '0042_manual_period_close': manualPeriodClose,
      '0043_fixed_asset_depreciation': fixedAssetDepreciation, '0044_bank_statement_matching': bankStatementMatching,
      '0045_multi_currency': multiCurrency, '0046_tax_filing_efiling': taxFilingEfiling, '0047_ledger_postings': ledgerPostings,
      '0048_commerce_sync': commerceSync, '0049_shipping_tracking': shippingTracking, '0050_backup_completion': backupCompletion,
      '0051_stock_transfers': stockTransfers, '0052_supplier_adapters': supplierAdapters,
      '0053_exchange_rate_feed': exchangeRateFeed, '0054_alert_delivery': alertDelivery,
      '0055_store_platform_connectors': storePlatformConnectors,
      '0056_bank_statement_partial_matching': bankStatementPartialMatching,
      '0057_bank_statement_auto_match_runs': bankStatementAutoMatchRuns };
  },
};

export function createMigrator(db: Kysely<unknown>): Migrator {
  return new Migrator({ db, provider });
}

export async function migrate(db: Kysely<unknown>, direction: 'up' | 'down'): Promise<void> {
  const migrator = createMigrator(db);
  const result = direction === 'up' ? await migrator.migrateToLatest() : await migrator.migrateDown();
  for (const migration of result.results ?? []) {
    console.log(`${migration.migrationName}: ${migration.status}`);
  }
  if (result.error) throw result.error;
}
