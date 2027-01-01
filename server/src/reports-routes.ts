import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import { closeManualPeriod, createManualEntry, manualAccountCodes, manualAccountsQuery, manualAccountsReport, manualEntriesReport, manualEntryInput, manualPeriodCloseInput, manualPeriodReopenInput, manualPeriodReport, manualReversalInput, reopenManualPeriod, reverseManualEntry } from './manual-accounting.js';
import { importLedgerOpening, ledgerOpeningInput, ledgerPostingsInput, ledgerTrialBalanceCsv, ledgerTrialBalancePdf, ledgerTrialBalanceQuery, ledgerTrialBalanceReport, runLedgerPostings } from './ledger.js';
import { historicalVendorBillsQuery, historicalVendorBillsReport, balanceSheetCsv, bankAccountInput, bankAccountVoidInput, bankAccountsReport, bankReconciliationInput, bankReconciliationVoidInput, bankReconciliationsReport, balanceSheetOpeningQuery, balanceSheetOpeningReport, balanceSheetOpeningWriteInput, balanceSheetOwnerMovementInput, balanceSheetOwnerMovementVoidInput, balanceSheetOwnerMovementsReport, balanceSheetPdf, balanceSheetReport, createBalanceSheetOwnerMovement, createBankAccount, createBankReconciliation, createFixedAsset, createSalesTaxRemittance, createVendorBill, createVendorBillPayment, fixedAssetInput, fixedAssetDisposalInput, fixedAssetVoidInput, fixedAssetsReport, disposeFixedAsset, bankStatementLineInput, bankStatementLineMatchInput, bankStatementAutoMatchInput, bankStatementImportInput, bankStatementLinesReport, createBankStatementLine, importBankStatementLines, voidBankStatementLine, matchBankStatementLine, autoMatchBankStatementLines, undoBankStatementAutoMatchRun, voidBankStatementLineMatch, currencySettingInput, currencySettingsReport, saveCurrencySetting, exchangeRateInput, exchangeRatesReport, createExchangeRate, exchangeRateFeedReport, importExchangeRateFeed, taxFormLayoutInput, taxFormLayoutsReport, saveTaxFormLayout, taxFilingSubmissionInput, taxFilingSubmissionEventInput, taxFilingSubmissionsReport, createTaxFilingSubmission, exportTaxFilingSubmission, addTaxFilingSubmissionEvent, salesTaxRemittanceInput, salesTaxRemittanceVoidInput, salesTaxRemittancesReport, saveBalanceSheetOpening, vendorBillInput, vendorBillPaymentInput, vendorBillPaymentVoidInput, vendorBillPaymentsReport, vendorBillVoidInput, vendorBillsReport, voidBalanceSheetOwnerMovement, voidBankAccount, voidBankReconciliation, voidFixedAsset, voidSalesTaxRemittance, voidVendorBill, voidVendorBillPayment } from './balance-sheet.js';
import {
  accrualPnlCsv, accrualPnlPdf, accrualPnlReport, cashFlowCsv, cashFlowPdf, cashFlowReport, ecommerceRevenueCsv, ecommerceRevenuePdf, ecommerceRevenueReport, filingQuery,
  customerDepositsCsv, customerDepositsPdf, customerDepositsQuery, customerDepositsReport,
  expenseHistoryCsv, expenseHistoryPdf, expenseHistoryQuery, expenseHistoryReport,
  inventoryValuation, inventoryValuationPdf, invoiceAgeCsv, invoiceAgePdf, invoiceAgeReport, invoiceReceivablesCsv, invoiceReceivablesPdf, invoiceReceivablesReport,
  liabilityBalancesCsv, liabilityBalancesPdf, liabilityBalancesReport,
  pnlCsv, pnlPdf, pnlReport, periodQuery,
  storeCreditCsv, storeCreditPdf, storeCreditQuery, storeCreditReport,
  taxActivityCsv, taxActivityPdf, taxActivityReport, taxFilingForms, taxFilingPacket, taxFilingsPdf, taxLiabilityCsv, taxLiabilityPdf, taxLiabilityReport, valuationQuery,
} from './reports.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const numericString = { type: 'string', description: 'Decimal value returned as a string' };
const dateString = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Date as YYYY-MM-DD' };
const timestamp = { type: 'string', format: 'date-time' };
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 502: error, 503: error };
const result = (schema: object, status = 200): Record<number, object> => ({ ...errors, [status]: schema });
const arrayOf = (items: object) => ({ type: 'array', items });
const periodQuerySchema = obj({ location_id: id, from: dateString, to: dateString }, ['location_id']);
const filingQuerySchema = obj({ location_id: id, from: dateString, to: dateString }, ['location_id', 'from', 'to']);
const valuationQuerySchema = obj({ location_id: id, as_of: dateString }, ['location_id']);
const expenseHistoryQuerySchema = obj({ location_id: id, from: dateString, to: dateString, as_of: dateString }, ['location_id']);
const params = obj({ id }, ['id']);
const parsedId = (request: FastifyRequest) => z.object({ id: uuid }).parse(request.params).id;

const pnlResponse = obj({
  location_id: id, from: { type: ['string', 'null'] }, to: { type: ['string', 'null'] },
  revenue: numericString, cogs: numericString, expenses: numericString, net: numericString,
  detail: obj({}, [], true), expenses_by_category: { type: 'array', items: obj({ category: str, amount: numericString, count: { type: 'integer' } }, ['category', 'amount', 'count'], true) },
  notes: { type: 'array', items: str },
}, ['location_id', 'from', 'to', 'revenue', 'cogs', 'expenses', 'net', 'detail', 'expenses_by_category', 'notes'], true);
const taxResponse = obj({
  location_id: id, from: { type: ['string', 'null'] }, to: { type: ['string', 'null'] },
  rows: { type: 'array', items: obj({ jurisdiction_level: str, jurisdiction_name: str, rate: numericString, taxable_base: numericString, tax_collected: numericString, invoice_count: { type: 'integer' } }, [], true) },
  total_tax_collected: numericString, note: str,
}, ['location_id', 'from', 'to', 'rows', 'total_tax_collected', 'note'], true);
const taxActivityRow = obj({
  jurisdiction_level: str, jurisdiction_name: str, rate: numericString, invoice_tax: numericString, pos_tax: numericString,
  voided_invoice_tax: numericString, pos_refund_tax: numericString, net_tax: numericString,
}, ['jurisdiction_level', 'jurisdiction_name', 'rate', 'invoice_tax', 'pos_tax', 'voided_invoice_tax', 'pos_refund_tax', 'net_tax']);
const taxActivityResponse = obj({
  location_id: id, from: { type: ['string', 'null'] }, to: { type: ['string', 'null'] },
  rows: arrayOf(taxActivityRow), total_net_tax: numericString, notes: arrayOf(str),
}, ['location_id', 'from', 'to', 'rows', 'total_net_tax', 'notes']);
const filingFormResponse = obj({
  jurisdiction_level: str, jurisdiction_name: str, rate: numericString, taxable_base: numericString, tax_collected: numericString,
  invoice_count: { type: 'integer' }, invoice_taxable_base: numericString, invoice_tax_collected: numericString,
  pos_taxable_base: numericString, pos_tax_collected: numericString, pos_sale_count: { type: 'integer' },
}, ['jurisdiction_level', 'jurisdiction_name', 'rate', 'taxable_base', 'tax_collected', 'invoice_count',
  'invoice_taxable_base', 'invoice_tax_collected', 'pos_taxable_base', 'pos_tax_collected', 'pos_sale_count'], true);
const filingFormsResponse = obj({
  location_id: id, location_name: str, from: str, to: str, generated_at: timestamp, form_count: { type: 'integer' },
  forms: arrayOf(filingFormResponse), total_tax_collected: numericString, note: str,
}, ['location_id', 'location_name', 'from', 'to', 'generated_at', 'form_count', 'forms', 'total_tax_collected', 'note'], true);
const cashFlowRow = obj({ category: str, method: str, amount: numericString, count: { type: 'integer' } }, ['category', 'method', 'amount', 'count']);
const cashFlowResponse = obj({
  location_id: id, from: { type: ['string', 'null'] }, to: { type: ['string', 'null'] },
  inflows: arrayOf(cashFlowRow), outflows: arrayOf(cashFlowRow),
  inflow_total: numericString, outflow_total: numericString, net_cash_flow: numericString,
  notes: arrayOf(str),
}, ['location_id', 'from', 'to', 'inflows', 'outflows', 'inflow_total', 'outflow_total', 'net_cash_flow', 'notes'], true);
const storeCreditResponse = obj({
  location_id: id, from: { type: ['string', 'null'] }, to: { type: ['string', 'null'] },
  opening_balance: numericString, issued: numericString, redeemed: numericString, closing_balance: numericString,
  issued_count: { type: 'integer' }, redeemed_count: { type: 'integer' }, notes: arrayOf(str),
}, ['location_id', 'from', 'to', 'opening_balance', 'issued', 'redeemed', 'closing_balance', 'issued_count', 'redeemed_count', 'notes']);
const customerDepositsResponse = obj({
  location_id: id, from: { type: ['string', 'null'] }, to: { type: ['string', 'null'] },
  opening_balance: numericString, received: numericString, applied: numericString, unapplied: numericString,
  refunded: numericString, closing_balance: numericString,
  received_count: { type: 'integer' }, applied_count: { type: 'integer' }, unapplied_count: { type: 'integer' },
  refunded_count: { type: 'integer' }, notes: arrayOf(str),
}, ['location_id', 'from', 'to', 'opening_balance', 'received', 'applied', 'unapplied', 'refunded',
  'closing_balance', 'received_count', 'applied_count', 'unapplied_count', 'refunded_count', 'notes']);
const expenseHistoryRow = obj({
  expense_id: id, expense_date: dateString, category: str, description: str, amount: numericString,
  tax_amount: numericString, event_type: { type: 'string', enum: ['baseline', 'created', 'updated'] },
  recorded_at: timestamp, order_uncertain: { type: 'boolean' },
}, ['expense_id', 'expense_date', 'category', 'description', 'amount', 'tax_amount', 'event_type', 'recorded_at', 'order_uncertain']);
const expenseHistoryResponse = obj({
  location_id: id, from: { type: ['string', 'null'] }, to: { type: ['string', 'null'] }, as_of: dateString,
  rows: arrayOf(expenseHistoryRow), total_amount: numericString, expense_count: { type: 'integer' },
  missing_baseline_count: { type: 'integer', description: 'Location-wide count of starting snapshots after the selected date' },
  order_uncertain_count: { type: 'integer', description: 'Location-wide count of selected states with uncertain record order' }, notes: arrayOf(str),
}, ['location_id', 'from', 'to', 'as_of', 'rows', 'total_amount', 'expense_count', 'missing_baseline_count', 'order_uncertain_count', 'notes']);
const invoiceReceivablesRow = obj({
  invoice_id: id, number: str, customer_name: { type: ['string', 'null'] }, issued_date: dateString,
  total: numericString, payments: numericString, applied: numericString, unapplied: numericString, balance_due: numericString,
}, ['invoice_id', 'number', 'customer_name', 'issued_date', 'total', 'payments', 'applied', 'unapplied', 'balance_due']);
const invoiceReceivablesResponse = obj({
  location_id: id, as_of: dateString, rows: arrayOf(invoiceReceivablesRow), outstanding_balance: numericString,
  invoice_count: { type: 'integer' }, notes: arrayOf(str),
}, ['location_id', 'as_of', 'rows', 'outstanding_balance', 'invoice_count', 'notes']);
const ageBucket = { type: 'string', enum: ['0-30', '31-60', '61-90', '91+', 'negative'] };
const liabilityBalancesResponse = obj({
  location_id: id, as_of: dateString,
  store_credit_balance: numericString, deposit_balance: numericString,
  total_balance: numericString, notes: arrayOf(str),
}, ['location_id', 'as_of', 'store_credit_balance', 'deposit_balance', 'total_balance', 'notes']);
const balanceSheetOpeningResponse = obj({
  location_id: id,
  opening: { anyOf: [obj({
    location_id: id, as_of: dateString, cash_amount: numericString, owner_equity_amount: numericString,
    entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
  }, ['location_id', 'as_of', 'cash_amount', 'owner_equity_amount', 'entered_by', 'entered_at']), { type: 'null' }] },
  notes: arrayOf(str),
}, ['location_id', 'opening', 'notes']);
const balanceSheetResponse = obj({
  location_id: id, as_of: dateString, opening_as_of: { type: ['string', 'null'] },
  opening_cash: numericString, pos_cash_sales: numericString, pos_cash_refunds: numericString, cash: numericString,
  invoice_receivables: numericString, inventory: numericString, fixed_assets: numericString,
  accumulated_depreciation: numericString, fixed_assets_net: numericString, bank_balances: numericString, total_assets: numericString,
  store_credit: numericString, customer_deposits: numericString,
  sales_tax_collected: numericString, sales_tax_remitted: numericString, sales_tax_owed: numericString,
  vendor_bills_total: numericString, vendor_bill_payments: numericString, accounts_payable: numericString, total_liabilities: numericString,
  owner_contributions: numericString, owner_draws: numericString,
  opening_owner_equity: numericString, owner_equity: numericString, check: numericString, notes: arrayOf(str),
}, ['location_id', 'as_of', 'opening_as_of', 'opening_cash', 'pos_cash_sales', 'pos_cash_refunds',
  'owner_contributions', 'owner_draws', 'cash',
  'invoice_receivables', 'inventory', 'fixed_assets', 'accumulated_depreciation', 'fixed_assets_net', 'bank_balances', 'total_assets', 'store_credit', 'customer_deposits',
  'sales_tax_collected', 'sales_tax_remitted', 'sales_tax_owed',
  'vendor_bills_total', 'vendor_bill_payments', 'accounts_payable', 'total_liabilities',
  'opening_owner_equity', 'owner_equity', 'check', 'notes']);
const ownerMovementRow = obj({
  id, location_id: id, movement_date: dateString, kind: { type: 'string', enum: ['contribution', 'draw'] }, amount: numericString,
  note: { type: ['string', 'null'] }, entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
  voided: { type: 'boolean' }, void_reason: { type: ['string', 'null'] },
}, ['id', 'location_id', 'movement_date', 'kind', 'amount', 'note', 'entered_by', 'entered_at', 'voided', 'void_reason']);
const ownerMovementsResponse = obj({
  location_id: id, movements: arrayOf(ownerMovementRow), notes: arrayOf(str),
}, ['location_id', 'movements', 'notes']);
const ownerMovementBody = obj({
  movement_date: dateString, kind: { type: 'string', enum: ['contribution', 'draw'] },
  amount: { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', exclusiveMinimum: 0 }], description: 'Money amount, up to two decimal places, more than zero' },
  note: { type: 'string', maxLength: 400 },
}, ['movement_date', 'kind', 'amount']);
const ownerMovementVoidBody = obj({ reason: { type: 'string', minLength: 1, maxLength: 400 } }, ['reason']);
const taxRemittanceRow = obj({
  id, location_id: id, remittance_date: dateString,
  jurisdiction_level: { type: 'string', enum: ['state', 'county', 'city'] }, jurisdiction_name: str, amount: numericString,
  note: { type: ['string', 'null'] }, entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
  voided: { type: 'boolean' }, void_reason: { type: ['string', 'null'] },
}, ['id', 'location_id', 'remittance_date', 'jurisdiction_level', 'jurisdiction_name', 'amount', 'note', 'entered_by', 'entered_at', 'voided', 'void_reason']);
const taxRemittancesResponse = obj({
  location_id: id, remittances: arrayOf(taxRemittanceRow), notes: arrayOf(str),
}, ['location_id', 'remittances', 'notes']);
const taxRemittanceBody = obj({
  remittance_date: dateString, jurisdiction_level: { type: 'string', enum: ['state', 'county', 'city'] },
  jurisdiction_name: { type: 'string', minLength: 1, maxLength: 200 },
  amount: { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', exclusiveMinimum: 0 }], description: 'Money amount, up to two decimal places, more than zero' },
  note: { type: 'string', maxLength: 400 },
}, ['remittance_date', 'jurisdiction_level', 'jurisdiction_name', 'amount']);
const taxRemittanceVoidBody = obj({ reason: { type: 'string', minLength: 1, maxLength: 400 } }, ['reason']);
const vendorBillRow = obj({
  id, location_id: id, vendor_id: id, vendor_name: str, bill_date: dateString, due_date: { type: ['string', 'null'] }, bill_number: { type: ['string', 'null'] },
  amount: numericString, paid_amount: numericString, balance: numericString,
  note: { type: ['string', 'null'] }, entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
  voided: { type: 'boolean' }, void_reason: { type: ['string', 'null'] },
}, ['id', 'location_id', 'vendor_id', 'vendor_name', 'bill_date', 'due_date', 'bill_number', 'amount', 'paid_amount', 'balance',
  'note', 'entered_by', 'entered_at', 'voided', 'void_reason']);
const vendorBillsResponse = obj({
  location_id: id, bills: arrayOf(vendorBillRow), notes: arrayOf(str),
}, ['location_id', 'bills', 'notes']);
const historicalVendorBillRow = obj({
  id, vendor_id: id, vendor_name: str, bill_date: dateString, due_date: { type: ['string', 'null'] },
  bill_number: { type: ['string', 'null'] }, amount: numericString, paid: numericString, balance: numericString,
}, ['id', 'vendor_id', 'vendor_name', 'bill_date', 'due_date', 'bill_number', 'amount', 'paid', 'balance']);
const historicalVendorBillsResponse = obj({
  location_id: id, as_of: dateString, bills: arrayOf(historicalVendorBillRow), total_owed: numericString, notes: arrayOf(str),
}, ['location_id', 'as_of', 'bills', 'total_owed', 'notes']);
const vendorBillBody = obj({
  bill_date: dateString, due_date: dateString, vendor_id: id,
  bill_number: { type: 'string', maxLength: 100 },
  amount: { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', exclusiveMinimum: 0 }], description: 'Money amount, up to two decimal places, more than zero' },
  note: { type: 'string', maxLength: 400 },
}, ['bill_date', 'vendor_id', 'amount']);
const vendorBillVoidBody = obj({ reason: { type: 'string', minLength: 1, maxLength: 400 } }, ['reason']);
const vendorBillPaymentRow = obj({
  id, location_id: id, bill_id: id, bill_date: dateString, vendor_name: str, payment_date: dateString, amount: numericString,
  note: { type: ['string', 'null'] }, entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
  voided: { type: 'boolean' }, void_reason: { type: ['string', 'null'] },
}, ['id', 'location_id', 'bill_id', 'bill_date', 'vendor_name', 'payment_date', 'amount', 'note', 'entered_by', 'entered_at', 'voided', 'void_reason']);
const vendorBillPaymentsResponse = obj({
  location_id: id, payments: arrayOf(vendorBillPaymentRow), notes: arrayOf(str),
}, ['location_id', 'payments', 'notes']);
const vendorBillPaymentBody = obj({
  bill_id: id, payment_date: dateString,
  amount: { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', exclusiveMinimum: 0 }], description: 'Money amount, up to two decimal places, more than zero' },
  note: { type: 'string', maxLength: 400 },
}, ['bill_id', 'payment_date', 'amount']);
const vendorBillPaymentVoidBody = obj({ reason: { type: 'string', minLength: 1, maxLength: 400 } }, ['reason']);
const fixedAssetRow = obj({
  id, location_id: id, name: str, asset_tag: { type: ['string', 'null'] }, acquired_date: dateString, cost: numericString,
  useful_life_months: { type: ['integer', 'null'] }, salvage_value: numericString,
  disposal_date: { type: ['string', 'null'] }, disposal_proceeds: { type: ['string', 'null'] }, disposal_reason: { type: ['string', 'null'] },
  note: { type: ['string', 'null'] }, entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
  voided: { type: 'boolean' }, void_reason: { type: ['string', 'null'] },
}, ['id', 'location_id', 'name', 'asset_tag', 'acquired_date', 'cost', 'useful_life_months', 'salvage_value',
  'disposal_date', 'disposal_proceeds', 'disposal_reason', 'note', 'entered_by', 'entered_at', 'voided', 'void_reason']);
const fixedAssetsResponse = obj({
  location_id: id, assets: arrayOf(fixedAssetRow), notes: arrayOf(str),
}, ['location_id', 'assets', 'notes']);
const fixedAssetBody = obj({
  name: { type: 'string', minLength: 1, maxLength: 200 }, asset_tag: { type: 'string', maxLength: 100 }, acquired_date: dateString,
  cost: { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', exclusiveMinimum: 0 }], description: 'Money amount, up to two decimal places, more than zero' },
  salvage_value: { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', minimum: 0 }], description: 'Salvage value less than cost' },
  useful_life_months: { type: 'integer', minimum: 1, maximum: 600 },
  note: { type: 'string', maxLength: 400 },
}, ['name', 'acquired_date', 'cost']);
const fixedAssetVoidBody = obj({ reason: { type: 'string', minLength: 1, maxLength: 400 } }, ['reason']);
const fixedAssetDisposalBody = obj({
  disposal_date: dateString,
  proceeds: { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', minimum: 0 }], description: 'Money amount, up to two decimal places' },
  reason: { type: 'string', minLength: 1, maxLength: 400 },
}, ['disposal_date', 'reason']);
const bankStatementLineMatchRow = obj({
  id, location_id: id, line_id: id, journal_entry_id: id, amount: numericString,
  matched_by: { type: ['string', 'null'], format: 'uuid' }, matched_at: timestamp, entry_date: dateString,
  entry_note: { type: ['string', 'null'] }, voided: { type: 'boolean' }, void_reason: { type: ['string', 'null'] },
}, ['id', 'location_id', 'line_id', 'journal_entry_id', 'amount', 'matched_by', 'matched_at', 'entry_date',
  'entry_note', 'voided', 'void_reason']);
const bankStatementLineRow = obj({
  id, location_id: id, account_id: id, account_name: str, line_date: dateString, description: str, amount: numericString,
  reference: { type: ['string', 'null'] }, note: { type: ['string', 'null'] },
  entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
  voided: { type: 'boolean' }, void_reason: { type: ['string', 'null'] },
  matched: { type: 'boolean' }, partially_matched: { type: 'boolean' },
  matched_amount: numericString, remaining_amount: numericString, match_id: { type: ['string', 'null'], format: 'uuid' },
  journal_entry_id: { type: ['string', 'null'], format: 'uuid' }, entry_date: { type: ['string', 'null'] },
  entry_note: { type: ['string', 'null'] }, matched_by: { type: ['string', 'null'], format: 'uuid' },
  matched_at: { type: ['string', 'null'], format: 'date-time' }, matches: arrayOf(bankStatementLineMatchRow),
}, ['id', 'location_id', 'account_id', 'account_name', 'line_date', 'description', 'amount', 'reference', 'note',
  'entered_by', 'entered_at', 'voided', 'void_reason', 'matched', 'partially_matched', 'matched_amount', 'remaining_amount',
  'match_id', 'journal_entry_id', 'entry_date', 'entry_note', 'matched_by', 'matched_at', 'matches'], true);
const bankStatementLinesResponse = obj({
  location_id: id, lines: arrayOf(bankStatementLineRow),
  open_entries: arrayOf(obj({ journal_entry_id: id, entry_date: dateString, note: { type: ['string', 'null'] },
    bank_amount: numericString, matched_amount: numericString, remaining_amount: numericString },
    ['journal_entry_id', 'entry_date', 'note', 'bank_amount', 'matched_amount', 'remaining_amount'])),
  notes: arrayOf(str),
}, ['location_id', 'lines', 'open_entries', 'notes']);
const bankStatementLineBody = obj({
  account_id: id, line_date: dateString, description: { type: 'string', minLength: 1, maxLength: 400 },
  amount: { anyOf: [{ type: 'string', pattern: '^-?\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number' }], description: 'Signed statement amount, not zero' },
  reference: { type: 'string', maxLength: 100 }, note: { type: 'string', maxLength: 400 },
}, ['account_id', 'line_date', 'description', 'amount']);
const bankStatementLineVoidBody = obj({ reason: { type: 'string', minLength: 1, maxLength: 400 } }, ['reason']);
const bankStatementLineMatchBody = obj({
  journal_entry_id: id,
  amount: { anyOf: [{ type: 'string', pattern: '^-?\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number' }], description: 'Signed match amount, not zero; defaults to the remaining statement amount' },
}, ['journal_entry_id']);
const bankStatementAutoMatchBody = obj({
  location_id: id,
  date_window_days: { type: 'integer', minimum: 0, maximum: 30 },
}, ['location_id']);
const bankStatementImportBody = obj({
  account_id: id, content: { type: 'string', minLength: 1, maxLength: 1000000 },
}, ['account_id', 'content']);
const bankStatementImportResponse = obj({
  location_id: id, account_id: id, imported_count: { type: 'integer' }, skipped_count: { type: 'integer' },
  imported: arrayOf(bankStatementLineRow),
  skipped: arrayOf(obj({ row_number: { type: 'integer' }, reason: str }, ['row_number', 'reason'])),
  notes: arrayOf(str),
}, ['location_id', 'account_id', 'imported_count', 'skipped_count', 'imported', 'skipped', 'notes']);
const bankStatementAutoMatchResponse = obj({
  location_id: id, run_id: id, date_window_days: { type: ['integer', 'null'] }, matched_count: { type: 'integer' },
  matches: arrayOf(bankStatementLineMatchRow), notes: arrayOf(str),
}, ['location_id', 'run_id', 'date_window_days', 'matched_count', 'matches', 'notes']);
const bankStatementAutoMatchUndoResponse = obj({
  location_id: id, run_id: id, unmatched_count: { type: 'integer' }, matches: arrayOf(bankStatementLineMatchRow), notes: arrayOf(str),
}, ['location_id', 'run_id', 'unmatched_count', 'matches', 'notes']);
const currencySettingsResponse = obj({
  location_id: id, base_currency: str, updated_by: { type: ['string', 'null'], format: 'uuid' },
  updated_at: { type: ['string', 'null'], format: 'date-time' }, notes: arrayOf(str),
}, ['location_id', 'base_currency', 'updated_by', 'updated_at', 'notes']);
const currencySettingsBody = obj({ base_currency: { type: 'string', pattern: '^[A-Z]{3}$' } }, ['base_currency']);
const exchangeRateRow = obj({
  id, location_id: id, currency_code: str, rate_to_base: numericString, effective_date: dateString,
  entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
  source: { type: 'string', enum: ['manual', 'feed'] }, source_name: { type: ['string', 'null'] },
}, ['id', 'location_id', 'currency_code', 'rate_to_base', 'effective_date', 'entered_by', 'entered_at', 'source', 'source_name']);
const exchangeRatesResponse = obj({
  location_id: id, base_currency: str, rates: arrayOf(exchangeRateRow), notes: arrayOf(str),
}, ['location_id', 'base_currency', 'rates', 'notes']);
const exchangeRateBody = obj({
  currency_code: { type: 'string', pattern: '^[A-Z]{3}$' }, rate_to_base: numericString,
  effective_date: dateString,
}, ['currency_code', 'rate_to_base', 'effective_date']);
const exchangeRateFeedResponse = obj({
  location_id: id, base_currency: str, configured: { type: 'boolean' }, notes: arrayOf(str),
}, ['location_id', 'base_currency', 'configured', 'notes']);
const exchangeRateImportResponse = obj({
  location_id: id, base_currency: str, source_name: str, effective_date: dateString,
  imported_count: { type: 'integer' }, skipped_count: { type: 'integer' },
  imported: arrayOf(exchangeRateRow),
  skipped: arrayOf(obj({ currency_code: str, reason: str }, ['currency_code', 'reason'])),
  notes: arrayOf(str),
}, ['location_id', 'base_currency', 'source_name', 'effective_date', 'imported_count', 'skipped_count', 'imported', 'skipped', 'notes']);
const taxFormLayoutRow = obj({
  id, location_id: id, jurisdiction_level: { type: 'string', enum: ['state', 'county', 'city'] }, jurisdiction_name: str,
  form_title: str, form_number: { type: ['string', 'null'] }, account_reference: { type: ['string', 'null'] },
  fields: { type: 'array', items: obj({ label: str, source: str }, ['label', 'source']) },
  footer_text: { type: ['string', 'null'] }, updated_by: { type: ['string', 'null'], format: 'uuid' }, updated_at: timestamp,
}, ['id', 'location_id', 'jurisdiction_level', 'jurisdiction_name', 'form_title', 'form_number', 'account_reference',
  'fields', 'footer_text', 'updated_by', 'updated_at'], true);
const taxFormLayoutsResponse = obj({
  location_id: id, layouts: arrayOf(taxFormLayoutRow), field_sources: arrayOf(str), notes: arrayOf(str),
}, ['location_id', 'layouts', 'field_sources', 'notes']);
const taxFormLayoutBody = obj({
  jurisdiction_level: { type: 'string', enum: ['state', 'county', 'city'] },
  jurisdiction_name: { type: 'string', minLength: 1, maxLength: 200 },
  form_title: { type: 'string', minLength: 1, maxLength: 200 }, form_number: { type: 'string', maxLength: 100 },
  account_reference: { type: 'string', maxLength: 100 },
  fields: { type: 'array', minItems: 1, items: obj({ label: { type: 'string', minLength: 1, maxLength: 100 }, source: str }, ['label', 'source']) },
  footer_text: { type: 'string', maxLength: 400 },
}, ['jurisdiction_level', 'jurisdiction_name', 'form_title', 'fields']);
const taxFilingEventRow = obj({
  id, submission_id: id, status: { type: 'string', enum: ['draft', 'submitted', 'accepted', 'rejected'] },
  reference: { type: ['string', 'null'] }, note: { type: ['string', 'null'] },
  entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
}, ['id', 'submission_id', 'status', 'reference', 'note', 'entered_by', 'entered_at']);
const taxFilingSubmissionRow = obj({
  id, location_id: id, jurisdiction_level: { type: 'string', enum: ['state', 'county', 'city'] }, jurisdiction_name: str,
  rate: numericString, filing_from: dateString, filing_to: dateString,
  status: { type: 'string', enum: ['draft', 'submitted', 'accepted', 'rejected'] }, reference: { type: ['string', 'null'] },
  entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp, events: arrayOf(taxFilingEventRow),
}, ['id', 'location_id', 'jurisdiction_level', 'jurisdiction_name', 'rate', 'filing_from', 'filing_to', 'status',
  'reference', 'entered_by', 'entered_at', 'events']);
const taxFilingSubmissionsResponse = obj({
  location_id: id, submissions: arrayOf(taxFilingSubmissionRow), notes: arrayOf(str),
}, ['location_id', 'submissions', 'notes']);
const taxFilingSubmissionBody = obj({
  from: dateString, to: dateString, jurisdiction_level: { type: 'string', enum: ['state', 'county', 'city'] },
  jurisdiction_name: { type: 'string', minLength: 1, maxLength: 200 }, rate: numericString,
}, ['from', 'to', 'jurisdiction_level', 'jurisdiction_name', 'rate']);
const taxFilingSubmissionEventBody = obj({
  status: { type: 'string', enum: ['submitted', 'accepted', 'rejected'] },
  reference: { type: 'string', maxLength: 200 }, note: { type: 'string', maxLength: 400 },
}, ['status']);
const bankAccountRow = obj({
  id, location_id: id, name: str, account_reference: { type: ['string', 'null'] }, note: { type: ['string', 'null'] },
  entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
  voided: { type: 'boolean' }, void_reason: { type: ['string', 'null'] },
  latest_balance: { type: ['string', 'null'], description: 'Statement balance from the latest non-voided reconciliation, or null' },
  latest_date: { type: ['string', 'null'], description: 'Date of the latest non-voided reconciliation, or null' },
}, ['id', 'location_id', 'name', 'account_reference', 'note', 'entered_by', 'entered_at', 'voided', 'void_reason', 'latest_balance', 'latest_date']);
const bankAccountsResponse = obj({
  location_id: id, accounts: arrayOf(bankAccountRow), notes: arrayOf(str),
}, ['location_id', 'accounts', 'notes']);
const bankAccountBody = obj({
  name: { type: 'string', minLength: 1, maxLength: 200 }, account_reference: { type: 'string', maxLength: 40 }, note: { type: 'string', maxLength: 400 },
}, ['name']);
const bankAccountVoidBody = obj({ reason: { type: 'string', minLength: 1, maxLength: 400 } }, ['reason']);
const bankReconciliationRow = obj({
  id, location_id: id, account_id: id, account_name: str, reconciliation_date: dateString, statement_balance: numericString,
  note: { type: ['string', 'null'] }, entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
  voided: { type: 'boolean' }, void_reason: { type: ['string', 'null'] },
}, ['id', 'location_id', 'account_id', 'account_name', 'reconciliation_date', 'statement_balance', 'note', 'entered_by', 'entered_at', 'voided', 'void_reason']);
const bankReconciliationsResponse = obj({
  location_id: id, reconciliations: arrayOf(bankReconciliationRow), notes: arrayOf(str),
}, ['location_id', 'reconciliations', 'notes']);
const bankReconciliationBody = obj({
  account_id: id, reconciliation_date: dateString,
  statement_balance: { anyOf: [{ type: 'string', pattern: '^-?\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number' }], description: 'Statement balance, up to two decimal places; can be negative' },
  note: { type: 'string', maxLength: 400 },
}, ['account_id', 'reconciliation_date', 'statement_balance']);
const bankReconciliationVoidBody = obj({ reason: { type: 'string', minLength: 1, maxLength: 400 } }, ['reason']);
const manualLine = obj({ account_code: str, debit: numericString, credit: numericString }, ['account_code', 'debit', 'credit']);
const manualEntryRow = obj({
  id, location_id: id, entry_date: dateString, note: { type: ['string', 'null'] },
  entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
  reversal_of: { type: ['string', 'null'], format: 'uuid' }, reversal_reason: { type: ['string', 'null'] }, lines: arrayOf(manualLine),
}, ['id', 'location_id', 'entry_date', 'note', 'entered_by', 'entered_at', 'reversal_of', 'reversal_reason', 'lines']);
const manualEntriesResponse = obj({ location_id: id, entries: arrayOf(manualEntryRow), notes: arrayOf(str) }, ['location_id', 'entries', 'notes']);
const manualAccountRow = obj({ code: str, name: str, type: { type: 'string', enum: ['asset', 'liability', 'equity', 'income', 'expense'] },
  debits: numericString, credits: numericString, balance: numericString }, ['code', 'name', 'type', 'debits', 'credits', 'balance']);
const manualAccountsResponse = obj({ location_id: id, as_of: dateString, accounts: arrayOf(manualAccountRow), notes: arrayOf(str) },
  ['location_id', 'as_of', 'accounts', 'notes']);
const manualAmount = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', minimum: 0 }] };
const manualEntryBody = obj({ location_id: id, entry_date: dateString, note: { type: 'string', maxLength: 400 },
  lines: { type: 'array', minItems: 2, items: obj({ account_code: { type: 'string', enum: manualAccountCodes }, debit: manualAmount, credit: manualAmount }, ['account_code']) },
}, ['location_id', 'entry_date', 'lines']);
const manualReversalBody = obj({ reversal_date: dateString, reason: { type: 'string', minLength: 1, maxLength: 400 } }, ['reversal_date', 'reason']);
const manualPeriodEventRow = obj({
  id, location_id: id, event_type: { type: 'string', enum: ['close', 'reopen'] }, closed_through: { type: ['string', 'null'] },
  note: { type: ['string', 'null'] }, reason: { type: ['string', 'null'] },
  entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp,
}, ['id', 'location_id', 'event_type', 'closed_through', 'note', 'reason', 'entered_by', 'entered_at']);
const manualPeriodResponse = obj({
  location_id: id, closed_through: { type: ['string', 'null'] }, events: arrayOf(manualPeriodEventRow), notes: arrayOf(str),
}, ['location_id', 'closed_through', 'events', 'notes']);
const manualPeriodCloseBody = obj({ location_id: id, closed_through: dateString, note: { type: 'string', maxLength: 400 } }, ['location_id', 'closed_through']);
const manualPeriodReopenBody = obj({ location_id: id, reason: { type: 'string', minLength: 1, maxLength: 400 } }, ['location_id', 'reason']);
const ledgerAccountRow = obj({ code: str, name: str, type: { type: 'string', enum: ['asset', 'liability', 'equity', 'income', 'expense'] },
  debits: numericString, credits: numericString, debit_balance: numericString, credit_balance: numericString, balance: numericString },
  ['code', 'name', 'type', 'debits', 'credits', 'debit_balance', 'credit_balance', 'balance']);
const ledgerTrialBalanceResponse = obj({ location_id: id, as_of: dateString, accounts: arrayOf(ledgerAccountRow),
  total_debits: numericString, total_credits: numericString, balanced: { type: 'boolean' },
  entry_count: { type: 'integer' }, automatic_entry_count: { type: 'integer' }, manual_entry_count: { type: 'integer' }, notes: arrayOf(str) },
  ['location_id', 'as_of', 'accounts', 'total_debits', 'total_credits', 'balanced', 'entry_count', 'automatic_entry_count', 'manual_entry_count', 'notes']);
const ledgerEntryRef = obj({ id, entry_date: dateString, source_type: str, source_id: str }, ['id', 'entry_date', 'source_type', 'source_id']);
const ledgerPostingsResponse = obj({ location_id: id, through_date: dateString, posted_count: { type: 'integer' },
  skipped_locked: { type: 'integer' }, skipped_existing: { type: 'integer' }, entries: arrayOf(ledgerEntryRef), notes: arrayOf(str) },
  ['location_id', 'through_date', 'posted_count', 'skipped_locked', 'skipped_existing', 'entries', 'notes']);
const ledgerPostingsBody = obj({ location_id: id, through_date: dateString }, ['location_id']);
const ledgerOpeningResponse = obj({ id, location_id: id, entry_date: dateString, note: { type: ['string', 'null'] },
  entered_by: { type: ['string', 'null'], format: 'uuid' }, entered_at: timestamp, source_type: str, source_id: str,
  automatic: { type: 'boolean' }, lines: arrayOf(manualLine),
  opening: obj({ id, as_of: dateString, cash_amount: numericString, owner_equity_amount: numericString }, ['id', 'as_of', 'cash_amount', 'owner_equity_amount']),
  difference: numericString, notes: arrayOf(str) },
  ['id', 'location_id', 'entry_date', 'note', 'entered_by', 'entered_at', 'source_type', 'source_id', 'automatic', 'lines', 'opening', 'difference', 'notes']);
const ledgerOpeningBody = obj({ location_id: id }, ['location_id']);
const openingWriteBody = obj({
  as_of: dateString,
  cash_amount: { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', minimum: 0 }], description: 'Money amount, up to two decimal places' },
  owner_equity_amount: { anyOf: [{ type: 'string', pattern: '^-?\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number' }], description: 'Money amount, up to two decimal places; may be negative' },
}, ['as_of', 'cash_amount', 'owner_equity_amount']);
const invoiceAgeRow = obj({
  invoice_id: id, number: str, customer_name: { type: ['string', 'null'] }, issued_date: dateString,
  age_days: { type: 'integer', minimum: 0 }, bucket: ageBucket, balance_due: numericString,
}, ['invoice_id', 'number', 'customer_name', 'issued_date', 'age_days', 'bucket', 'balance_due']);
const invoiceAgeBucket = obj({ bucket: ageBucket, amount: numericString, count: { type: 'integer', minimum: 0 } }, ['bucket', 'amount', 'count']);
const invoiceAgeResponse = obj({
  location_id: id, as_of: dateString, rows: arrayOf(invoiceAgeRow), buckets: arrayOf(invoiceAgeBucket),
  positive_total: numericString, negative_total: numericString, net_total: numericString, notes: arrayOf(str),
}, ['location_id', 'as_of', 'rows', 'buckets', 'positive_total', 'negative_total', 'net_total', 'notes']);
const ecommerceRow = obj({
  source: str, currency_code: str, order_count: { type: 'integer' }, gross_revenue: numericString,
  returned_count: { type: 'integer' }, returned_revenue: numericString, net_revenue: numericString,
}, ['source', 'currency_code', 'order_count', 'gross_revenue', 'returned_count', 'returned_revenue', 'net_revenue']);
const ecommerceCurrencyRow = obj({
  currency_code: str, order_count: { type: 'integer' }, gross_revenue: numericString,
  returned_count: { type: 'integer' }, returned_revenue: numericString, net_revenue: numericString,
}, ['currency_code', 'order_count', 'gross_revenue', 'returned_count', 'returned_revenue', 'net_revenue']);
const ecommerceConvertedRow = obj({
  currency_code: str, converted_order_count: { type: 'integer' }, gross_revenue_base: numericString,
  converted_returned_count: { type: 'integer' }, returned_revenue_base: numericString, net_revenue_base: numericString,
  missing_rate_count: { type: 'integer' },
}, ['currency_code', 'converted_order_count', 'gross_revenue_base', 'converted_returned_count', 'returned_revenue_base', 'net_revenue_base', 'missing_rate_count']);
const ecommerceResponse = obj({
  location_id: id, from: { type: ['string', 'null'] }, to: { type: ['string', 'null'] },
  rows: arrayOf(ecommerceRow), by_currency: arrayOf(ecommerceCurrencyRow),
  base_currency: str, converted_by_currency: arrayOf(ecommerceConvertedRow),
  converted_net_revenue_base: numericString, missing_rate_count: { type: 'integer' }, warnings: arrayOf(str), notes: arrayOf(str),
}, ['location_id', 'from', 'to', 'rows', 'by_currency', 'base_currency', 'converted_by_currency',
  'converted_net_revenue_base', 'missing_rate_count', 'warnings', 'notes'], true);
const valuationResponse = obj({
  location_id: id, as_of: dateString,
  rows: { type: 'array', items: obj({ product_id: id, sku: str, name: str, bulk_quantity: numericString, average_cost: numericString, cost_uncertain: { type: 'boolean', description: 'An excluded bulk movement precedes the latest included bulk movement in sequence, so its cost may be affected.' }, serialized_units: { type: 'integer' }, value: numericString }, ['product_id', 'sku', 'name', 'bulk_quantity', 'average_cost', 'cost_uncertain', 'serialized_units', 'value'], true) },
  total_value: numericString, method: str,
}, ['location_id', 'as_of', 'rows', 'total_value', 'method'], true);

export async function registerReportRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest) => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };

  app.get('/api/v1/reports/pnl', { schema: { summary: 'Profit and loss summary for a location and date range', querystring: periodQuerySchema, response: result(pnlResponse) } }, async request =>
    pnlReport(db, actorOf(request), periodQuery.parse(request.query)));
  app.get('/api/v1/reports/accrual-pnl', { schema: { summary: 'Accrual profit and loss summary for a location and date range', querystring: periodQuerySchema, response: result(pnlResponse) } }, async request =>
    accrualPnlReport(db, actorOf(request), periodQuery.parse(request.query)));
  app.get('/api/v1/reports/tax-liability', { schema: { summary: 'Invoice sales tax collected by jurisdiction and rate', querystring: periodQuerySchema, response: result(taxResponse) } }, async request =>
    taxLiabilityReport(db, actorOf(request), periodQuery.parse(request.query)));
  app.get('/api/v1/reports/tax-activity', { schema: { summary: 'Tax activity by jurisdiction and rate for a date range', querystring: periodQuerySchema, response: result(taxActivityResponse) } }, async request =>
    taxActivityReport(db, actorOf(request), storeCreditQuery.parse(request.query)));
  app.get('/api/v1/reports/tax-activity.csv', {
    schema: { summary: 'Download tax activity as CSV', querystring: periodQuerySchema, response: { 200: { type: 'string', description: 'Tax activity CSV with metadata, jurisdiction rows, summary, and notes' }, ...errors } },
  }, async (request, reply) => {
    const csv = await taxActivityCsv(db, actorOf(request), storeCreditQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="tax-activity.csv"').send(csv);
  });
  app.get('/api/v1/reports/expense-history', { schema: { summary: 'Recorded expense states as of a date', querystring: expenseHistoryQuerySchema, response: result(expenseHistoryResponse) } }, async request =>
    expenseHistoryReport(db, actorOf(request), expenseHistoryQuery.parse(request.query)));
  app.get('/api/v1/reports/expense-history.csv', {
    schema: { summary: 'Download recorded expense states as CSV', querystring: expenseHistoryQuerySchema, response: { 200: { type: 'string', description: 'Expense history CSV with location-wide warnings, rows, and notes' }, ...errors } },
  }, async (request, reply) => {
    const csv = await expenseHistoryCsv(db, actorOf(request), expenseHistoryQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="expense-history.csv"').send(csv);
  });
  app.get('/api/v1/reports/inventory-valuation', { schema: { summary: 'Inventory value at weighted average cost as of a date', querystring: valuationQuerySchema, response: result(valuationResponse) } }, async request =>
    inventoryValuation(db, actorOf(request), valuationQuery.parse(request.query)));
  app.get('/api/v1/reports/invoice-age', { schema: { summary: 'Invoice balances by age since issue as of a date', querystring: valuationQuerySchema, response: result(invoiceAgeResponse) } }, async request =>
    invoiceAgeReport(db, actorOf(request), valuationQuery.parse(request.query)));
  app.get('/api/v1/reports/invoice-age.csv', {
    schema: { summary: 'Download invoice balances by age as CSV', querystring: valuationQuerySchema, response: { 200: { type: 'string', description: 'Invoice age CSV with metadata, buckets, totals, invoice rows, and notes' }, ...errors } },
  }, async (request, reply) => {
    const csv = await invoiceAgeCsv(db, actorOf(request), valuationQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="invoice-age.csv"').send(csv);
  });
  app.get('/api/v1/reports/invoice-receivables', { schema: { summary: 'Invoice receivables as of a date', querystring: valuationQuerySchema, response: result(invoiceReceivablesResponse) } }, async request =>
    invoiceReceivablesReport(db, actorOf(request), valuationQuery.parse(request.query)));
  app.get('/api/v1/reports/invoice-receivables.csv', {
    schema: { summary: 'Download invoice receivables as CSV', querystring: valuationQuerySchema, response: { 200: { type: 'string', description: 'Invoice receivables CSV with metadata, summary, invoice rows, and notes' }, ...errors } },
  }, async (request, reply) => {
    const csv = await invoiceReceivablesCsv(db, actorOf(request), valuationQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="invoice-receivables.csv"').send(csv);
  });
  app.get('/api/v1/reports/tax-filings', {
    schema: { summary: 'Sales tax filing forms by jurisdiction for a filing period', querystring: filingQuerySchema, response: result(filingFormsResponse) },
  }, async request => taxFilingForms(db, actorOf(request), filingQuery.parse(request.query)));
  app.get('/api/v1/reports/tax-filings/print', {
    schema: { summary: 'View a print-ready sales tax filing packet', querystring: filingQuerySchema, response: { 200: { type: 'string', description: 'Printable HTML tax filing forms' }, ...errors } },
  }, async (request, reply) => {
    const { html, filename, csp } = await taxFilingPacket(db, actorOf(request), filingQuery.parse(request.query));
    return reply
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Content-Disposition', `inline; filename="${filename}"`)
      .header('Content-Security-Policy', csp)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(html);
  });
  app.get('/api/v1/reports/cash-flow', { schema: { summary: 'Cash inflows and outflows by source and method for a location and date range', querystring: periodQuerySchema, response: result(cashFlowResponse) } }, async request =>
    cashFlowReport(db, actorOf(request), periodQuery.parse(request.query)));
  app.get('/api/v1/reports/cash-flow.csv', {
    schema: { summary: 'Download the cash flow report as CSV', querystring: periodQuerySchema, response: { 200: { type: 'string', description: 'Cash flow CSV export with columns section, category, method, amount, count' }, ...errors } },
  }, async (request, reply) => {
    const csv = await cashFlowCsv(db, actorOf(request), periodQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="cash-flow.csv"').send(csv);
  });
  app.get('/api/v1/reports/store-credit', { schema: { summary: 'Store credit activity for a location and date range', querystring: periodQuerySchema, response: result(storeCreditResponse) } }, async request =>
    storeCreditReport(db, actorOf(request), storeCreditQuery.parse(request.query)));
  app.get('/api/v1/reports/store-credit.csv', {
    schema: { summary: 'Download store credit activity as CSV', querystring: periodQuerySchema, response: { 200: { type: 'string', description: 'Store credit CSV export with columns section, key, value, count' }, ...errors } },
  }, async (request, reply) => {
    const csv = await storeCreditCsv(db, actorOf(request), storeCreditQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="store-credit.csv"').send(csv);
  });
  app.get('/api/v1/reports/customer-deposits', { schema: { summary: 'Customer deposit activity for a location and date range', querystring: periodQuerySchema, response: result(customerDepositsResponse) } }, async request =>
    customerDepositsReport(db, actorOf(request), customerDepositsQuery.parse(request.query)));
  app.get('/api/v1/reports/customer-deposits.csv', {
    schema: { summary: 'Download customer deposit activity as CSV', querystring: periodQuerySchema, response: { 200: { type: 'string', description: 'Customer deposit CSV export with columns section, key, value, count' }, ...errors } },
  }, async (request, reply) => {
    const csv = await customerDepositsCsv(db, actorOf(request), customerDepositsQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="customer-deposits.csv"').send(csv);
  });
  app.get('/api/v1/reports/ecommerce-revenue', { schema: { summary: 'Online order revenue by source and currency for a location and date range', querystring: periodQuerySchema, response: result(ecommerceResponse) } }, async request =>
    ecommerceRevenueReport(db, actorOf(request), periodQuery.parse(request.query)));
  app.get('/api/v1/reports/ecommerce-revenue.csv', {
    schema: { summary: 'Download the e-commerce revenue report as CSV', querystring: periodQuerySchema, response: { 200: { type: 'string', description: 'E-commerce revenue CSV by source and currency' }, ...errors } },
  }, async (request, reply) => {
    const csv = await ecommerceRevenueCsv(db, actorOf(request), periodQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="ecommerce-revenue.csv"').send(csv);
  });
  app.get('/api/v1/reports/accrual-pnl.csv', {
    schema: { summary: 'Download the accrual profit and loss summary as CSV', querystring: periodQuerySchema, response: { 200: { type: 'string', description: 'Accrual P&L CSV export with columns section, key, value, count' }, ...errors } },
  }, async (request, reply) => {
    const csv = await accrualPnlCsv(db, actorOf(request), periodQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="accrual-pnl.csv"').send(csv);
  });
  app.get('/api/v1/reports/pnl.csv', {
    schema: { summary: 'Download the profit and loss summary as CSV', querystring: periodQuerySchema, response: { 200: { type: 'string', description: 'P&L CSV export with columns section, key, value, count' }, ...errors } },
  }, async (request, reply) => {
    const csv = await pnlCsv(db, actorOf(request), periodQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="pnl.csv"').send(csv);
  });
  app.get('/api/v1/reports/tax-liability.csv', {
    schema: { summary: 'Download the tax liability report as CSV', querystring: periodQuerySchema, response: { 200: { type: 'string', description: 'Tax liability CSV by jurisdiction' }, ...errors } },
  }, async (request, reply) => {
    const csv = await taxLiabilityCsv(db, actorOf(request), periodQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="tax-liability.csv"').send(csv);
  });

  const pdfErrors = errors as Record<number, object>;
  const pdfResponse = { 200: { type: 'string', format: 'binary', description: 'White-label PDF report document' }, ...pdfErrors };
  const sendPdf = (reply: FastifyReply, pdf: Buffer, filename: string) => reply
    .header('Content-Type', 'application/pdf')
    .header('Content-Disposition', `attachment; filename="${filename}"`)
    .header('Content-Length', String(pdf.length))
    .header('X-Content-Type-Options', 'nosniff')
    .header('Cache-Control', 'private, no-store')
    .send(pdf);
  app.get('/api/v1/reports/pnl.pdf', {
    schema: { summary: 'Download the profit and loss summary as a white-label PDF', querystring: periodQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await pnlPdf(db, actorOf(request), periodQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/accrual-pnl.pdf', {
    schema: { summary: 'Download the accrual profit and loss summary as a white-label PDF', querystring: periodQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await accrualPnlPdf(db, actorOf(request), periodQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/cash-flow.pdf', {
    schema: { summary: 'Download the cash flow report as a white-label PDF', querystring: periodQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await cashFlowPdf(db, actorOf(request), periodQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/store-credit.pdf', {
    schema: { summary: 'Download store credit activity as a white-label PDF', querystring: periodQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await storeCreditPdf(db, actorOf(request), storeCreditQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/customer-deposits.pdf', {
    schema: { summary: 'Download customer deposit activity as a white-label PDF', querystring: periodQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await customerDepositsPdf(db, actorOf(request), customerDepositsQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/ecommerce-revenue.pdf', {
    schema: { summary: 'Download the e-commerce revenue report as a white-label PDF', querystring: periodQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await ecommerceRevenuePdf(db, actorOf(request), periodQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/tax-activity.pdf', {
    schema: { summary: 'Download tax activity as a white-label PDF', querystring: periodQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await taxActivityPdf(db, actorOf(request), storeCreditQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/tax-liability.pdf', {
    schema: { summary: 'Download the tax liability report as a white-label PDF', querystring: periodQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await taxLiabilityPdf(db, actorOf(request), periodQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/expense-history.pdf', {
    schema: { summary: 'Download recorded expense states as a white-label PDF', querystring: expenseHistoryQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await expenseHistoryPdf(db, actorOf(request), expenseHistoryQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/invoice-age.pdf', {
    schema: { summary: 'Download invoice balances by age as a white-label PDF', querystring: valuationQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await invoiceAgePdf(db, actorOf(request), valuationQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/liability-balances', { schema: { summary: 'Store credit and customer deposit balances as of a date', querystring: valuationQuerySchema, response: result(liabilityBalancesResponse) } }, async request =>
    liabilityBalancesReport(db, actorOf(request), valuationQuery.parse(request.query)));
  app.get('/api/v1/reports/balance-sheet-openings', { schema: { summary: 'Manual opening cash and owner equity for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(balanceSheetOpeningResponse) } }, async request =>
    balanceSheetOpeningReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query)));
  app.put('/api/v1/reports/balance-sheet-openings', {
    schema: { summary: 'Save or change the opening cash and owner equity for a location (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: openingWriteBody, response: result(balanceSheetOpeningResponse) },
  }, async request => saveBalanceSheetOpening(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, balanceSheetOpeningWriteInput.parse(request.body)));
  app.get('/api/v1/reports/balance-sheet-owner-movements', { schema: { summary: 'Owner contributions and draws for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(ownerMovementsResponse) } }, async request =>
    balanceSheetOwnerMovementsReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query)));
  app.post('/api/v1/reports/balance-sheet-owner-movements', {
    schema: { summary: 'Record an owner contribution or draw for a location (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: ownerMovementBody, response: result(ownerMovementRow, 201) },
  }, async (request, reply) => reply.code(201).send(await createBalanceSheetOwnerMovement(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, balanceSheetOwnerMovementInput.parse(request.body))));
  app.post('/api/v1/reports/balance-sheet-owner-movements/:id/void', {
    schema: { summary: 'Void an owner contribution or draw (manager only)', params, body: ownerMovementVoidBody, response: result(ownerMovementRow, 201) },
  }, async (request, reply) => reply.code(201).send(await voidBalanceSheetOwnerMovement(db, actorOf(request), parsedId(request), balanceSheetOwnerMovementVoidInput.parse(request.body).reason)));
  app.get('/api/v1/reports/sales-tax-remittances', { schema: { summary: 'Sales tax remittances paid to tax authorities for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(taxRemittancesResponse) } }, async request =>
    salesTaxRemittancesReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query)));
  app.post('/api/v1/reports/sales-tax-remittances', {
    schema: { summary: 'Record a sales tax remittance for a location (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: taxRemittanceBody, response: result(taxRemittanceRow, 201) },
  }, async (request, reply) => reply.code(201).send(await createSalesTaxRemittance(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, salesTaxRemittanceInput.parse(request.body))));
  app.post('/api/v1/reports/sales-tax-remittances/:id/void', {
    schema: { summary: 'Void a sales tax remittance (manager only)', params, body: taxRemittanceVoidBody, response: result(taxRemittanceRow, 201) },
  }, async (request, reply) => reply.code(201).send(await voidSalesTaxRemittance(db, actorOf(request), parsedId(request), salesTaxRemittanceVoidInput.parse(request.body).reason)));
  app.get('/api/v1/reports/historical-vendor-bills', { schema: { summary: 'Historical vendor bill balances as of a date', querystring: valuationQuerySchema, response: result(historicalVendorBillsResponse) } }, async request =>
    historicalVendorBillsReport(db, actorOf(request), historicalVendorBillsQuery.parse(request.query)));
  app.get('/api/v1/reports/vendor-bills', { schema: { summary: 'Vendor bills owed for a location with paid and open balances', querystring: obj({ location_id: id }, ['location_id']), response: result(vendorBillsResponse) } }, async request =>
    vendorBillsReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query)));
  app.post('/api/v1/reports/vendor-bills', {
    schema: { summary: 'Record a vendor bill for a location (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: vendorBillBody, response: result(vendorBillRow, 201) },
  }, async (request, reply) => reply.code(201).send(await createVendorBill(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, vendorBillInput.parse(request.body))));
  app.post('/api/v1/reports/vendor-bills/:id/void', {
    schema: { summary: 'Void a vendor bill (manager only)', params, body: vendorBillVoidBody, response: result(vendorBillRow, 201) },
  }, async (request, reply) => reply.code(201).send(await voidVendorBill(db, actorOf(request), parsedId(request), vendorBillVoidInput.parse(request.body).reason)));
  app.get('/api/v1/reports/vendor-bill-payments', { schema: { summary: 'Vendor bill payments for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(vendorBillPaymentsResponse) } }, async request =>
    vendorBillPaymentsReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query)));
  app.post('/api/v1/reports/vendor-bill-payments', {
    schema: { summary: 'Record a vendor bill payment for a location (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: vendorBillPaymentBody, response: result(vendorBillPaymentRow, 201) },
  }, async (request, reply) => reply.code(201).send(await createVendorBillPayment(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, vendorBillPaymentInput.parse(request.body))));
  app.post('/api/v1/reports/vendor-bill-payments/:id/void', {
    schema: { summary: 'Void a vendor bill payment (manager only)', params, body: vendorBillPaymentVoidBody, response: result(vendorBillPaymentRow, 201) },
  }, async (request, reply) => reply.code(201).send(await voidVendorBillPayment(db, actorOf(request), parsedId(request), vendorBillPaymentVoidInput.parse(request.body).reason)));
  app.get('/api/v1/reports/fixed-assets', { schema: { summary: 'Fixed assets at cost for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(fixedAssetsResponse) } }, async request =>
    fixedAssetsReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query)));
  app.post('/api/v1/reports/fixed-assets', {
    schema: { summary: 'Record a fixed asset for a location (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: fixedAssetBody, response: result(fixedAssetRow, 201) },
  }, async (request, reply) => reply.code(201).send(await createFixedAsset(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, fixedAssetInput.parse(request.body))));
  app.post('/api/v1/reports/fixed-assets/:id/void', {
    schema: { summary: 'Void a fixed asset (manager only)', params, body: fixedAssetVoidBody, response: result(fixedAssetRow, 201) },
  }, async (request, reply) => reply.code(201).send(await voidFixedAsset(db, actorOf(request), parsedId(request), fixedAssetVoidInput.parse(request.body).reason)));
  app.get('/api/v1/reports/bank-accounts', { schema: { summary: 'Bank accounts for a location with the latest statement balance', querystring: obj({ location_id: id }, ['location_id']), response: result(bankAccountsResponse) } }, async request =>
    bankAccountsReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query)));
  app.post('/api/v1/reports/bank-accounts', {
    schema: { summary: 'Record a bank account for a location (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: bankAccountBody, response: result(bankAccountRow, 201) },
  }, async (request, reply) => reply.code(201).send(await createBankAccount(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, bankAccountInput.parse(request.body))));
  app.post('/api/v1/reports/bank-accounts/:id/void', {
    schema: { summary: 'Void a bank account (manager only)', params, body: bankAccountVoidBody, response: result(bankAccountRow, 201) },
  }, async (request, reply) => reply.code(201).send(await voidBankAccount(db, actorOf(request), parsedId(request), bankAccountVoidInput.parse(request.body).reason)));
  app.get('/api/v1/reports/bank-reconciliations', { schema: { summary: 'Bank statement balances entered for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(bankReconciliationsResponse) } }, async request =>
    bankReconciliationsReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query)));
  app.post('/api/v1/reports/bank-reconciliations', {
    schema: { summary: 'Record a bank statement balance for a location (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: bankReconciliationBody, response: result(bankReconciliationRow, 201) },
  }, async (request, reply) => reply.code(201).send(await createBankReconciliation(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, bankReconciliationInput.parse(request.body))));
  app.post('/api/v1/reports/bank-reconciliations/:id/void', {
    schema: { summary: 'Void a bank reconciliation (manager only)', params, body: bankReconciliationVoidBody, response: result(bankReconciliationRow, 201) },
  }, async (request, reply) => reply.code(201).send(await voidBankReconciliation(db, actorOf(request), parsedId(request), bankReconciliationVoidInput.parse(request.body).reason)));
  app.get('/api/v1/reports/manual-period-closes', { schema: { summary: 'Manual accounting period close state and records for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(manualPeriodResponse) } }, async request =>
    manualPeriodReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id));
  app.post('/api/v1/reports/manual-period-closes', { schema: { summary: 'Close manual accounting through a date (manager only)', body: manualPeriodCloseBody, response: result(manualPeriodEventRow, 201) } }, async (request, reply) =>
    reply.code(201).send(await closeManualPeriod(db, actorOf(request), manualPeriodCloseInput.parse(request.body))));
  app.post('/api/v1/reports/manual-period-closes/reopen', { schema: { summary: 'Reopen a closed manual accounting period with a reason (manager only)', body: manualPeriodReopenBody, response: result(manualPeriodEventRow, 201) } }, async (request, reply) =>
    reply.code(201).send(await reopenManualPeriod(db, actorOf(request), manualPeriodReopenInput.parse(request.body))));
  app.get('/api/v1/reports/manual-accounts', { schema: { summary: 'Manual account balances as of a date', querystring: valuationQuerySchema, response: result(manualAccountsResponse) } }, async request =>
    manualAccountsReport(db, actorOf(request), manualAccountsQuery.parse(request.query)));
  app.get('/api/v1/reports/manual-entries', { schema: { summary: 'Manual accounting entries for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(manualEntriesResponse) } }, async request =>
    manualEntriesReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id));
  app.post('/api/v1/reports/manual-entries', { schema: { summary: 'Create a balanced manual accounting entry (manager only)', body: manualEntryBody, response: result(manualEntryRow, 201) } }, async (request, reply) =>
    reply.code(201).send(await createManualEntry(db, actorOf(request), manualEntryInput.parse(request.body))));
  app.post('/api/v1/reports/manual-entries/:id/reverse', { schema: { summary: 'Reverse a manual accounting entry (manager only)', params, body: manualReversalBody, response: result(manualEntryRow, 201) } }, async (request, reply) =>
    reply.code(201).send(await reverseManualEntry(db, actorOf(request), parsedId(request), manualReversalInput.parse(request.body))));
  app.get('/api/v1/reports/ledger-trial-balance', {
    schema: { summary: 'Trial balance including manual entries and automatic ledger postings as of a date', querystring: valuationQuerySchema, response: result(ledgerTrialBalanceResponse) },
  }, async request => ledgerTrialBalanceReport(db, actorOf(request), ledgerTrialBalanceQuery.parse(request.query)));
  app.get('/api/v1/reports/ledger-trial-balance.csv', {
    schema: { summary: 'Download the trial balance as CSV', querystring: valuationQuerySchema, response: { 200: { type: 'string', description: 'Trial balance CSV with accounts, totals, and notes' }, ...errors } },
  }, async (request, reply) => {
    const csv = await ledgerTrialBalanceCsv(db, actorOf(request), ledgerTrialBalanceQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="trial-balance.csv"').send(csv);
  });
  app.get('/api/v1/reports/ledger-trial-balance.pdf', {
    schema: { summary: 'Download the trial balance as a white-label PDF', querystring: valuationQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await ledgerTrialBalancePdf(db, actorOf(request), ledgerTrialBalanceQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.post('/api/v1/reports/ledger/postings', {
    schema: { summary: 'Post recorded system transactions to the ledger through a date (manager only)', body: ledgerPostingsBody, response: result(ledgerPostingsResponse) },
  }, async request => runLedgerPostings(db, actorOf(request), ledgerPostingsInput.parse(request.body)));
  app.post('/api/v1/reports/ledger/opening', {
    schema: { summary: 'Import the saved balance sheet opening into the ledger (manager only)', body: ledgerOpeningBody, response: result(ledgerOpeningResponse, 201) },
  }, async (request, reply) => reply.code(201).send(await importLedgerOpening(db, actorOf(request), ledgerOpeningInput.parse(request.body))));
  app.get('/api/v1/reports/balance-sheet', { schema: { summary: 'Balance sheet as of a date: assets, liabilities, owner equity, and check line', querystring: valuationQuerySchema, response: result(balanceSheetResponse) } }, async request =>
    balanceSheetReport(db, actorOf(request), valuationQuery.parse(request.query)));
  app.get('/api/v1/reports/balance-sheet.csv', {
    schema: { summary: 'Download the balance sheet as CSV', querystring: valuationQuerySchema, response: { 200: { type: 'string', description: 'Balance sheet CSV with columns section, key, value' }, ...errors } },
  }, async (request, reply) => {
    const csv = await balanceSheetCsv(db, actorOf(request), valuationQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="balance-sheet.csv"').send(csv);
  });
  app.get('/api/v1/reports/balance-sheet.pdf', {
    schema: { summary: 'Download the balance sheet as a white-label PDF', querystring: valuationQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await balanceSheetPdf(db, actorOf(request), valuationQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/liability-balances.csv', {
    schema: { summary: 'Download liability balances as CSV', querystring: valuationQuerySchema, response: { 200: { type: 'string', description: 'Liability balances CSV with columns section, key, value' }, ...errors } },
  }, async (request, reply) => {
    const csv = await liabilityBalancesCsv(db, actorOf(request), valuationQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="liability-balances.csv"').send(csv);
  });
  app.get('/api/v1/reports/liability-balances.pdf', {
    schema: { summary: 'Download liability balances as a white-label PDF', querystring: valuationQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await liabilityBalancesPdf(db, actorOf(request), valuationQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/invoice-receivables.pdf', {
    schema: { summary: 'Download invoice receivables as a white-label PDF', querystring: valuationQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await invoiceReceivablesPdf(db, actorOf(request), valuationQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/inventory-valuation.pdf', {
    schema: { summary: 'Download the inventory valuation report as a white-label PDF', querystring: valuationQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await inventoryValuationPdf(db, actorOf(request), valuationQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.get('/api/v1/reports/tax-filings.pdf', {
    schema: { summary: 'Download the sales tax filing forms as a white-label PDF', querystring: filingQuerySchema, response: pdfResponse },
  }, async (request, reply) => {
    const { pdf, filename } = await taxFilingsPdf(db, actorOf(request), filingQuery.parse(request.query));
    return sendPdf(reply, pdf, filename);
  });
  app.post('/api/v1/reports/fixed-assets/:id/dispose', {
    schema: { summary: 'Record the disposal of a fixed asset (manager only)', params, body: fixedAssetDisposalBody, response: result(fixedAssetRow, 201) },
  }, async (request, reply) => reply.code(201).send(await disposeFixedAsset(db, actorOf(request), parsedId(request), fixedAssetDisposalInput.parse(request.body))));
  app.get('/api/v1/reports/bank-statement-lines', {
    schema: { summary: 'Bank statement lines and open bank journal entries for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(bankStatementLinesResponse) },
  }, async request => bankStatementLinesReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query)));
  app.post('/api/v1/reports/bank-statement-lines', {
    schema: { summary: 'Record a bank statement line (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: bankStatementLineBody, response: result(bankStatementLineRow, 201) },
  }, async (request, reply) => reply.code(201).send(await createBankStatementLine(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, bankStatementLineInput.parse(request.body))));
  app.post('/api/v1/reports/bank-statement-lines/import', {
    schema: { summary: 'Import bank statement lines from CSV text (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: bankStatementImportBody, response: result(bankStatementImportResponse, 201) },
  }, async (request, reply) => reply.code(201).send(await importBankStatementLines(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, bankStatementImportInput.parse(request.body))));
  app.post('/api/v1/reports/bank-statement-lines/:id/void', {
    schema: { summary: 'Void a bank statement line with a reason (manager only)', params, body: bankStatementLineVoidBody, response: result(bankStatementLineRow, 201) },
  }, async (request, reply) => reply.code(201).send(await voidBankStatementLine(db, actorOf(request), parsedId(request), fixedAssetVoidInput.parse(request.body).reason)));
  app.post('/api/v1/reports/bank-statement-lines/:id/match', {
    schema: { summary: 'Match part or all of a bank statement line to a bank journal entry (manager only)', params, body: bankStatementLineMatchBody, response: result(bankStatementLineMatchRow, 201) },
  }, async (request, reply) => reply.code(201).send(await matchBankStatementLine(db, actorOf(request), parsedId(request), bankStatementLineMatchInput.parse(request.body))));
  app.post('/api/v1/reports/bank-statement-lines/auto-match', {
    schema: { summary: 'Match exact remaining bank statement line and bank entry amounts automatically (manager only)', body: bankStatementAutoMatchBody, response: result(bankStatementAutoMatchResponse) },
  }, async request => {
    const input = bankStatementAutoMatchInput.parse(request.body);
    return autoMatchBankStatementLines(db, actorOf(request), input.location_id, input.date_window_days ?? null);
  });
  app.post('/api/v1/reports/bank-statement-line-match-runs/:id/undo', {
    schema: { summary: 'Undo all active matches from one automatic bank statement run with a reason (manager only)', params, body: bankStatementLineVoidBody, response: result(bankStatementAutoMatchUndoResponse) },
  }, async request => undoBankStatementAutoMatchRun(db, actorOf(request), parsedId(request), fixedAssetVoidInput.parse(request.body).reason));
  app.post('/api/v1/reports/bank-statement-line-matches/:id/void', {
    schema: { summary: 'Unmatch a bank statement line match with a reason (manager only)', params, body: bankStatementLineVoidBody, response: result(bankStatementLineMatchRow, 201) },
  }, async (request, reply) => reply.code(201).send(await voidBankStatementLineMatch(db, actorOf(request), parsedId(request), fixedAssetVoidInput.parse(request.body).reason)));
  app.get('/api/v1/reports/currency-settings', {
    schema: { summary: 'Base currency setting for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(currencySettingsResponse) },
  }, async request => currencySettingsReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id));
  app.put('/api/v1/reports/currency-settings', {
    schema: { summary: 'Save the base currency for a location (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: currencySettingsBody, response: result(currencySettingsResponse) },
  }, async request => saveCurrencySetting(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, currencySettingInput.parse(request.body)));
  app.get('/api/v1/reports/exchange-rates', {
    schema: { summary: 'Manual exchange rates to the base currency for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(exchangeRatesResponse) },
  }, async request => exchangeRatesReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id));
  app.post('/api/v1/reports/exchange-rates', {
    schema: { summary: 'Record a manual exchange rate (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: exchangeRateBody, response: result(exchangeRateRow, 201) },
  }, async (request, reply) => reply.code(201).send(await createExchangeRate(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, exchangeRateInput.parse(request.body))));
  app.get('/api/v1/reports/exchange-rate-feed', {
    schema: { summary: 'Optional exchange-rate feed status for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(exchangeRateFeedResponse) },
  }, async request => exchangeRateFeedReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id));
  app.post('/api/v1/reports/exchange-rate-feed/import', {
    schema: { summary: 'Import exchange rates from the optional configured feed (manager only)', querystring: obj({ location_id: id }, ['location_id']), response: result(exchangeRateImportResponse, 201) },
  }, async (request, reply) => reply.code(201).send(await importExchangeRateFeed(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id)));
  app.get('/api/v1/reports/tax-form-layouts', {
    schema: { summary: 'Filing form layouts for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(taxFormLayoutsResponse) },
  }, async request => taxFormLayoutsReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id));
  app.put('/api/v1/reports/tax-form-layouts', {
    schema: { summary: 'Save a filing form layout for one jurisdiction (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: taxFormLayoutBody, response: result(taxFormLayoutRow) },
  }, async request => saveTaxFormLayout(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, taxFormLayoutInput.parse(request.body)));
  app.get('/api/v1/reports/tax-filings/submissions', {
    schema: { summary: 'E-filing submission records for a location', querystring: obj({ location_id: id }, ['location_id']), response: result(taxFilingSubmissionsResponse) },
  }, async request => taxFilingSubmissionsReport(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id));
  app.post('/api/v1/reports/tax-filings/submissions', {
    schema: { summary: 'Create an e-filing submission record from a filing form (manager only)', querystring: obj({ location_id: id }, ['location_id']), body: taxFilingSubmissionBody, response: result(taxFilingSubmissionRow, 201) },
  }, async (request, reply) => reply.code(201).send(await createTaxFilingSubmission(db, actorOf(request), balanceSheetOpeningQuery.parse(request.query).location_id, taxFilingSubmissionInput.parse(request.body))));
  app.post('/api/v1/reports/tax-filings/submissions/:id/events', {
    schema: { summary: 'Add a status event to an e-filing submission (manager only)', params, body: taxFilingSubmissionEventBody, response: result(taxFilingSubmissionRow, 201) },
  }, async (request, reply) => reply.code(201).send(await addTaxFilingSubmissionEvent(db, actorOf(request), parsedId(request), taxFilingSubmissionEventInput.parse(request.body))));
  app.get('/api/v1/reports/tax-filings/submissions/:id/export', {
    schema: { summary: 'Download a plain JSON export of an e-filing submission', params, response: { 200: { type: 'string', description: 'Plain JSON export, not an official government e-filing format' }, ...errors } },
  }, async (request, reply) => {
    const result = await exportTaxFilingSubmission(db, actorOf(request), parsedId(request));
    return reply.header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${result.filename}"`)
      .send(result.body);
  });
}
