import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InjectOptions } from 'light-my-request';
import pg from 'pg';
import { sql, type Kysely } from 'kysely';
import { buildApp } from '../src/app.js';
import { createDatabase } from '../src/database.js';
import { migrate } from '../src/migrations.js';
import { seed } from '../src/seed.js';
import { createFirstAdmin } from '../src/first-admin.js';

// A new database on the dedicated test server keeps this file independent of other workers.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `transfers_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'transfers-test-password';

describe('inter-location stock transfers', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: testUrl });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
    } finally { await admin.end(); }
    process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
    db = createDatabase(isolatedUrl.toString());
    await migrate(db, 'up');
    await seed(db);
    await createFirstAdmin(db, 'Transfer Admin', 'transfer-admin@example.test', password);
    app = await buildApp(db);
  });
  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) await db.destroy();
    } finally {
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try { await admin.connect(); await admin.query(`DROP DATABASE "${databaseName}"`); }
        finally { await admin.end(); }
      }
    }
  });

  it('moves bulk and serialized stock between locations with send, receive, cancel, and access checks', async () => {
    if (!app || !db) throw new Error('Transfers test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'transfer-admin@example.test', password } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
      return (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
    };
    const location: string = login.json().active_location_id;
    const createLocation = async (name: string, code: string) => {
      const response = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name, code, timezone: 'UTC' } });
      expect(response.statusCode).toBe(201);
      return String(response.json().id);
    };
    const otherLocation = await createLocation('Transfer Destination', 'TR-DEST');
    const thirdLocation = await createLocation('Unrelated Location', 'TR-OTHER');
    for (const [name, email, role, loc] of [
      ['Source Manager', 'tr-source-manager@example.test', 'Manager', location],
      ['Dest Manager', 'tr-dest-manager@example.test', 'Manager', otherLocation],
      ['Other Manager', 'tr-other-manager@example.test', 'Manager', thirdLocation],
      ['Source Tech', 'tr-tech@example.test', 'Tech', location],
      ['Source Counter', 'tr-counter@example.test', 'Counter', location],
    ] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: loc } })).statusCode).toBe(201);
    }
    const sourceManager = await loginAs('tr-source-manager@example.test');
    const destManager = await loginAs('tr-dest-manager@example.test');
    const otherManager = await loginAs('tr-other-manager@example.test');
    const techInject = await loginAs('tr-tech@example.test');
    const counterInject = await loginAs('tr-counter@example.test');

    const createProduct = async (sku: string, name: string, product_type: string, default_cost: string) => {
      const response = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku, name, product_type, default_cost } });
      expect(response.statusCode).toBe(201);
      return String(response.json().id);
    };
    const bulkA = await createProduct('TR-BULK-A', 'Transfer bulk A', 'part_bulk', '2.0000');
    const bulkB = await createProduct('TR-BULK-B', 'Transfer bulk B', 'part_bulk', '1.5000');
    const serialized = await createProduct('TR-SERIAL', 'Transfer serialized', 'part_serialized', '10.0000');
    const service = await createProduct('TR-SERVICE', 'Transfer service', 'service', '0.0000');
    const createBin = async (loc: string, code: string, name: string) => {
      const response = await inject({ method: 'POST', url: '/api/v1/inventory/bins', payload: { location_id: loc, code, name } });
      expect(response.statusCode).toBe(201);
      return String(response.json().id);
    };
    const sourceBinA = await createBin(location, 'A1', 'Source shelf A');
    const sourceBinB = await createBin(location, 'A2', 'Source shelf B');
    const destBin = await createBin(otherLocation, 'D1', 'Destination shelf');
    await createBin(thirdLocation, 'O1', 'Other shelf');
    const receiveStock = async (loc: string, productId: string, binId: string, quantity: string, unitCost: string) => {
      const response = await inject({ method: 'POST', url: '/api/v1/inventory/receipts', payload: { location_id: loc, product_id: productId, bin_id: binId, quantity, unit_cost: unitCost, reason: 'Transfer test setup' } });
      expect(response.statusCode).toBe(201);
    };
    await receiveStock(location, bulkA, sourceBinA, '5', '2.0000');
    await receiveStock(location, bulkA, sourceBinB, '5', '4.0000'); // Weighted average is 3.0000.
    await receiveStock(location, bulkB, sourceBinA, '3', '1.5000');
    const reserve = await inject({ method: 'POST', url: '/api/v1/inventory/reservations', payload: { location_id: location, product_id: bulkA, bin_id: sourceBinA, quantity: '2', reference_type: 'test', reference_id: 'transfer-reserve' } });
    expect(reserve.statusCode).toBe(201);

    const listUrl = (loc: string, status?: string) => `/api/v1/transfers?location_id=${loc}${status ? `&status=${status}` : ''}`;
    const createTransfer = (payload: Record<string, unknown>) => inject({ method: 'POST', url: '/api/v1/transfers', payload });

    // Access and validation before any transfer exists.
    expect((await server.inject({ method: 'GET', url: listUrl(location) })).statusCode).toBe(401);
    expect((await counterInject({ method: 'GET', url: listUrl(location) })).statusCode).toBe(200);
    expect((await techInject({ method: 'GET', url: listUrl(location) })).statusCode).toBe(200);
    expect((await otherManager({ method: 'GET', url: listUrl(location) })).statusCode).toBe(403);
    const permissionPayload = { from_location_id: location, to_location_id: otherLocation, lines: [{ product_id: bulkA, quantity: '1' }] };
    expect((await counterInject({ method: 'POST', url: '/api/v1/transfers', payload: permissionPayload })).statusCode).toBe(403);
    expect((await techInject({ method: 'POST', url: '/api/v1/transfers', payload: permissionPayload })).statusCode).toBe(403);
    expect((await createTransfer({ from_location_id: location, to_location_id: location, lines: [{ product_id: bulkA, quantity: '1' }] })).statusCode).toBe(400);
    expect((await createTransfer({ from_location_id: location, to_location_id: otherLocation, lines: [{ product_id: bulkA, quantity: '1' }, { product_id: bulkA, quantity: '1' }] })).statusCode).toBe(400);
    expect((await createTransfer({ from_location_id: location, to_location_id: otherLocation, lines: [{ product_id: service, quantity: '1' }] })).statusCode).toBe(400);
    const serializedAttempt = await createTransfer({ from_location_id: location, to_location_id: otherLocation, lines: [{ product_id: serialized, quantity: '1.5' }] });
    expect(serializedAttempt.statusCode).toBe(400);
    expect(serializedAttempt.json().error).toContain('whole quantity');
    expect((await createTransfer({ from_location_id: location, to_location_id: otherLocation, lines: [{ product_id: bulkA, quantity: '0' }] })).statusCode).toBe(400);
    expect((await createTransfer({ from_location_id: location, to_location_id: otherLocation, lines: [{ product_id: bulkA, quantity: '1.2345' }] })).statusCode).toBe(400);
    expect((await createTransfer({ from_location_id: location, to_location_id: otherLocation, lines: [{ product_id: '00000000-0000-4000-8000-000000000000', quantity: '1' }] })).statusCode).toBe(404);
    expect((await createTransfer({ from_location_id: '00000000-0000-4000-8000-000000000000', to_location_id: otherLocation, lines: [{ product_id: bulkA, quantity: '1' }] })).statusCode).toBe(404);
    // A manager needs inventory.write at both locations to request a transfer.
    expect((await sourceManager({ method: 'POST', url: '/api/v1/transfers', payload: { from_location_id: location, to_location_id: otherLocation, lines: [{ product_id: bulkA, quantity: '1' }] } })).statusCode).toBe(403);

    // Request a transfer for 7 of bulk A and 2 of bulk B. Requesting does not move stock.
    const created = await createTransfer({
      from_location_id: location, to_location_id: otherLocation, note: 'Restock destination',
      lines: [{ product_id: bulkA, quantity: '7' }, { product_id: bulkB, quantity: '2' }],
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      from_location_id: location, to_location_id: otherLocation, status: 'requested', note: 'Restock destination', line_count: 2,
    });
    expect(created.json().lines).toHaveLength(2);
    expect(created.json().lines.find((line: { product_id: string }) => line.product_id === bulkA)).toMatchObject({ product_id: bulkA, quantity: '7.000', dispatched_unit_cost: null });
    expect(created.json().events.map((event: { event_type: string }) => event.event_type)).toEqual(['requested']);
    expect(created.json().notes.length).toBeGreaterThan(0);
    const transferId: string = created.json().id;
    const sourceStockAfterRequest = await inject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${bulkA}` });
    expect(sourceStockAfterRequest.json().reduce((sum: number, row: { quantity_on_hand: string }) => sum + Number(row.quantity_on_hand), 0)).toBe(10);
    expect((await sql<{ n: string }>`SELECT count(*)::text AS n FROM inventory_movements WHERE movement_type IN ('transfer_out','transfer_in')`.execute(database)).rows).toEqual([{ n: '0' }]);

    // Both involved locations see the transfer; an unrelated location does not.
    expect((await sourceManager({ method: 'GET', url: listUrl(location, 'requested') })).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: transferId, status: 'requested', line_count: 2 })]));
    expect((await destManager({ method: 'GET', url: listUrl(otherLocation) })).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: transferId })]));
    expect((await otherManager({ method: 'GET', url: listUrl(thirdLocation) })).json()).toEqual([]);
    expect((await otherManager({ method: 'GET', url: `/api/v1/transfers/${transferId}` })).statusCode).toBe(403);
    expect((await destManager({ method: 'GET', url: `/api/v1/transfers/${transferId}` })).statusCode).toBe(200);
    expect((await counterInject({ method: 'POST', url: `/api/v1/transfers/${transferId}/send` })).statusCode).toBe(403);
    expect((await destManager({ method: 'POST', url: `/api/v1/transfers/${transferId}/send` })).statusCode).toBe(403);

    // A send with too much quantity fails and changes nothing.
    const tooLarge = await createTransfer({ from_location_id: location, to_location_id: otherLocation, lines: [{ product_id: bulkA, quantity: '9' }] });
    expect(tooLarge.statusCode).toBe(201);
    const tooLargeId: string = tooLarge.json().id;
    expect((await inject({ method: 'POST', url: `/api/v1/transfers/${tooLargeId}/send` })).statusCode).toBe(409);
    expect((await inject({ method: 'GET', url: `/api/v1/transfers/${tooLargeId}` })).json()).toMatchObject({ status: 'requested', sent_at: null });
    expect((await sql<{ n: string }>`SELECT count(*)::text AS n FROM inventory_movements WHERE movement_type = 'transfer_out'`.execute(database)).rows).toEqual([{ n: '0' }]);

    // Sending a requested transfer is allowed for the source manager and deducts available stock.
    // Reserved stock (2) stays at the source, so 3 comes from bin A1 and 4 from bin A2.
    const sent = await sourceManager({ method: 'POST', url: `/api/v1/transfers/${transferId}/send` });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toMatchObject({ id: transferId, status: 'in_transit' });
    expect(sent.json().sent_at).toBeTruthy();
    expect(sent.json().events.map((event: { event_type: string }) => event.event_type)).toEqual(['requested', 'sent']);
    expect(sent.json().lines.find((line: { product_id: string }) => line.product_id === bulkA)).toMatchObject({ quantity: '7.000', dispatched_unit_cost: '3.000000' });
    expect(sent.json().lines.find((line: { product_id: string }) => line.product_id === bulkB)).toMatchObject({ quantity: '2.000', dispatched_unit_cost: '1.500000' });
    const sourceStockA = (await inject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${bulkA}` })).json() as { bin_id: string | null; quantity_on_hand: string; reserved: string; available: string }[];
    expect(sourceStockA.find(row => row.bin_id === sourceBinA)).toMatchObject({ quantity_on_hand: '2.000', reserved: '2.000', available: '0.000' });
    const sourceBinBStock = sourceStockA.find(row => row.bin_id === sourceBinB);
    expect(sourceBinBStock).toMatchObject({ quantity_on_hand: '1.000', available: '1.000' });
    expect(Number(sourceBinBStock?.reserved)).toBe(0);
    const sourceMovements = (await inject({ method: 'GET', url: `/api/v1/inventory/movements?location_id=${location}&product_id=${bulkA}` })).json() as { movement_type: string; quantity_delta: string; reference_type: string | null; reference_id: string | null }[];
    const outMoves = sourceMovements.filter(move => move.movement_type === 'transfer_out');
    expect(outMoves.map(move => move.quantity_delta).sort()).toEqual(['-3.000', '-4.000']);
    expect(outMoves.every(move => move.reference_type === 'stock_transfer' && move.reference_id === transferId)).toBe(true);
    expect((await sql<{ n: string }>`SELECT count(*)::text AS n FROM stock_transfer_dispatches WHERE transfer_id=${transferId}`.execute(database)).rows).toEqual([{ n: '2' }]);

    // The destination manager can receive; other roles and locations cannot.
    expect((await counterInject({ method: 'POST', url: `/api/v1/transfers/${transferId}/receive`, payload: {} })).statusCode).toBe(403);
    expect((await sourceManager({ method: 'POST', url: `/api/v1/transfers/${transferId}/receive`, payload: {} })).statusCode).toBe(403);
    expect((await inject({ method: 'POST', url: `/api/v1/transfers/${transferId}/cancel` })).statusCode).toBe(409);
    expect((await inject({ method: 'POST', url: `/api/v1/transfers/${transferId}/send` })).statusCode).toBe(409);
    expect((await destManager({ method: 'POST', url: `/api/v1/transfers/${transferId}/receive`, payload: { bin_id: sourceBinA } })).statusCode).toBe(404);
    const received = await destManager({ method: 'POST', url: `/api/v1/transfers/${transferId}/receive`, payload: { bin_id: destBin } });
    expect(received.statusCode).toBe(200);
    expect(received.json()).toMatchObject({ id: transferId, status: 'received' });
    expect(received.json().received_at).toBeTruthy();
    expect(received.json().events.map((event: { event_type: string }) => event.event_type)).toEqual(['requested', 'sent', 'received']);
    const destStockA = (await inject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${otherLocation}&product_id=${bulkA}` })).json();
    expect(destStockA).toEqual([expect.objectContaining({ bin_id: destBin, quantity_on_hand: '7.000' })]);
    const destStockB = (await inject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${otherLocation}&product_id=${bulkB}` })).json();
    expect(destStockB).toEqual([expect.objectContaining({ bin_id: destBin, quantity_on_hand: '2.000' })]);
    const destCostA = (await sql<{ average_cost: string }>`SELECT average_cost::text AS average_cost FROM inventory_costs WHERE location_id=${otherLocation} AND product_id=${bulkA}`.execute(database)).rows[0];
    expect(Number(destCostA?.average_cost)).toBe(3);
    const destCostB = (await sql<{ average_cost: string }>`SELECT average_cost::text AS average_cost FROM inventory_costs WHERE location_id=${otherLocation} AND product_id=${bulkB}`.execute(database)).rows[0];
    expect(Number(destCostB?.average_cost)).toBe(1.5);
    const inMoves = (await sql<{ movement_type: string; quantity_delta: string; unit_cost: string; source_unit_cost: string | null; reference_type: string; reference_id: string }>`SELECT movement_type, quantity_delta::text AS quantity_delta, unit_cost::text AS unit_cost, source_unit_cost::text AS source_unit_cost, reference_type, reference_id FROM inventory_movements WHERE location_id=${otherLocation} AND movement_type='transfer_in' ORDER BY sequence`.execute(database)).rows;
    expect(inMoves).toHaveLength(2);
    expect(inMoves.every(move => move.reference_type === 'stock_transfer' && move.reference_id === transferId)).toBe(true);
    expect(inMoves.find(move => move.quantity_delta === '7.000')).toMatchObject({ unit_cost: '3.000000', source_unit_cost: '3.000000' });
    expect(inMoves.find(move => move.quantity_delta === '2.000')).toMatchObject({ unit_cost: '1.500000', source_unit_cost: '1.500000' });
    expect((await destManager({ method: 'POST', url: `/api/v1/transfers/${transferId}/receive`, payload: {} })).statusCode).toBe(409);
    expect((await inject({ method: 'POST', url: `/api/v1/transfers/${transferId}/send` })).statusCode).toBe(409);

    // Cancel a requested transfer; it does not change stock and cannot be sent or cancelled again.
    expect((await destManager({ method: 'POST', url: `/api/v1/transfers/${tooLargeId}/cancel` })).statusCode).toBe(403);
    const cancelled = await sourceManager({ method: 'POST', url: `/api/v1/transfers/${tooLargeId}/cancel` });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ id: tooLargeId, status: 'cancelled' });
    expect(cancelled.json().events.map((event: { event_type: string }) => event.event_type)).toEqual(['requested', 'cancelled']);
    expect((await inject({ method: 'POST', url: `/api/v1/transfers/${tooLargeId}/cancel` })).statusCode).toBe(409);
    expect((await inject({ method: 'POST', url: `/api/v1/transfers/${tooLargeId}/send` })).statusCode).toBe(409);
    expect((await inject({ method: 'POST', url: `/api/v1/transfers/${tooLargeId}/receive`, payload: {} })).statusCode).toBe(409);

    // A requested transfer cannot be received before it is sent.
    const notSent = await createTransfer({ from_location_id: location, to_location_id: otherLocation, lines: [{ product_id: bulkB, quantity: '1' }] });
    expect(notSent.statusCode).toBe(201);
    expect((await inject({ method: 'POST', url: `/api/v1/transfers/${notSent.json().id}/receive`, payload: {} })).statusCode).toBe(409);

    // Status filters and audit history.
    expect((await inject({ method: 'GET', url: listUrl(location, 'received') })).json().map((row: { id: string }) => row.id)).toEqual([transferId]);
    expect((await inject({ method: 'GET', url: listUrl(location, 'cancelled') })).json().map((row: { id: string }) => row.id)).toEqual([tooLargeId]);
    const auditRows = (await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='stock_transfer' ORDER BY created_at, action`.execute(database)).rows.map(row => row.action);
    expect(auditRows.sort()).toEqual([
      'inventory.transfer.request', 'inventory.transfer.request', 'inventory.transfer.send',
      'inventory.transfer.receive', 'inventory.transfer.cancel', 'inventory.transfer.request',
    ].sort());

    // Database guards keep lines, dispatches, history, and deleted rows immutable.
    await expect(sql`UPDATE stock_transfer_lines SET quantity=1 WHERE transfer_id=${transferId}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`UPDATE stock_transfer_dispatches SET unit_cost=0 WHERE transfer_id=${transferId}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`UPDATE stock_transfer_events SET note='changed' WHERE transfer_id=${transferId}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM stock_transfers WHERE id=${transferId}`.execute(database)).rejects.toThrow(/cannot be deleted/);
    await expect(sql`UPDATE stock_transfers SET status='requested' WHERE id=${transferId}`.execute(database)).rejects.toThrow(/Invalid stock transfer status change/);

    // Serialized products transfer whole in-stock units oldest first and keep each unit's cost.
    const receiveUnit = async (binId: string, serialNumber: string, cost: string) => {
      const response = await inject({ method: 'POST', url: '/api/v1/inventory/units', payload: {
        location_id: location, product_id: serialized, bin_id: binId, serial_number: serialNumber, unit_cost: cost, reason: 'Serialized transfer setup',
      } });
      expect(response.statusCode).toBe(201);
      return String(response.json().id);
    };
    const serialOne = await receiveUnit(sourceBinA, 'TR-SN-1', '10.0000');
    const serialTwo = await receiveUnit(sourceBinB, 'TR-SN-2', '14.0000');
    const serialThree = await receiveUnit(sourceBinA, 'TR-SN-3', '18.0000');
    const reserveSerial = await inject({ method: 'POST', url: '/api/v1/inventory/reservations', payload: {
      location_id: location, product_id: serialized, bin_id: sourceBinA, inventory_unit_id: serialThree, quantity: '1',
      reference_type: 'test', reference_id: 'serialized-transfer-reserve',
    } });
    expect(reserveSerial.statusCode).toBe(201);

    // A reserved unit is not available, so a send for three units fails and changes nothing.
    const tooManySerial = await createTransfer({ from_location_id: location, to_location_id: otherLocation, lines: [{ product_id: serialized, quantity: '3' }] });
    expect(tooManySerial.statusCode).toBe(201);
    expect(tooManySerial.json().lines[0]).toMatchObject({ product_type: 'part_serialized', quantity: '3.000', serial_numbers: [] });
    const tooManySerialId: string = tooManySerial.json().id;
    expect((await sourceManager({ method: 'POST', url: `/api/v1/transfers/${tooManySerialId}/send` })).statusCode).toBe(409);
    expect((await inject({ method: 'GET', url: `/api/v1/transfers/${tooManySerialId}` })).json()).toMatchObject({ status: 'requested', sent_at: null });
    const serialUnitsBeforeSend = (await inject({ method: 'GET', url: `/api/v1/inventory/units?location_id=${location}&product_id=${serialized}` })).json() as { status: string }[];
    expect(serialUnitsBeforeSend.every(unit => unit.status !== 'in_transit')).toBe(true);
    expect((await sql<{ n: string }>`SELECT count(*)::text AS n FROM inventory_movements WHERE product_id=${serialized} AND movement_type='transfer_out'`.execute(database)).rows).toEqual([{ n: '0' }]);
    expect((await sourceManager({ method: 'POST', url: `/api/v1/transfers/${tooManySerialId}/cancel` })).statusCode).toBe(200);

    const serialTransfer = await createTransfer({ from_location_id: location, to_location_id: otherLocation, lines: [{ product_id: serialized, quantity: '2' }] });
    expect(serialTransfer.statusCode).toBe(201);
    const serialTransferId: string = serialTransfer.json().id;
    const sentSerial = await sourceManager({ method: 'POST', url: `/api/v1/transfers/${serialTransferId}/send` });
    expect(sentSerial.statusCode).toBe(200);
    expect(sentSerial.json()).toMatchObject({ status: 'in_transit' });
    expect(sentSerial.json().lines[0]).toMatchObject({
      product_type: 'part_serialized', quantity: '2.000', dispatched_unit_cost: '12.000000', serial_numbers: ['TR-SN-1', 'TR-SN-2'],
    });
    const afterSendUnits = (await inject({ method: 'GET', url: `/api/v1/inventory/units?location_id=${location}&product_id=${serialized}` })).json() as { id: string; status: string }[];
    expect(afterSendUnits.filter(unit => unit.id === serialOne || unit.id === serialTwo).map(unit => unit.status)).toEqual(['in_transit', 'in_transit']);
    expect(afterSendUnits.find(unit => unit.id === serialThree)?.status).toBe('reserved');
    const sourceSerialStock = (await inject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${serialized}` })).json() as { quantity_on_hand: string; reserved: string; available: string }[];
    expect(sourceSerialStock.reduce((sum, row) => sum + Number(row.quantity_on_hand), 0)).toBe(1);
    expect(sourceSerialStock.reduce((sum, row) => sum + Number(row.reserved), 0)).toBe(1);
    expect(sourceSerialStock.reduce((sum, row) => sum + Number(row.available), 0)).toBe(0);
    const sourceSerialMoves = (await sql<{ inventory_unit_id: string; quantity_delta: string }>`SELECT inventory_unit_id, quantity_delta::text AS quantity_delta
      FROM inventory_movements WHERE product_id=${serialized} AND movement_type='transfer_out' ORDER BY sequence`.execute(database)).rows;
    expect(sourceSerialMoves.map(move => move.inventory_unit_id)).toEqual([serialOne, serialTwo]);
    expect(sourceSerialMoves.every(move => move.quantity_delta === '-1.000')).toBe(true);

    const receivedSerial = await destManager({ method: 'POST', url: `/api/v1/transfers/${serialTransferId}/receive`, payload: { bin_id: destBin } });
    expect(receivedSerial.statusCode).toBe(200);
    expect(receivedSerial.json()).toMatchObject({ status: 'received' });
    expect(receivedSerial.json().lines[0].serial_numbers).toEqual(['TR-SN-1', 'TR-SN-2']);
    const destUnits = (await inject({ method: 'GET', url: `/api/v1/inventory/units?location_id=${otherLocation}&product_id=${serialized}` })).json() as { id: string; status: string; bin_id: string | null; unit_cost: string; location_id: string }[];
    expect(destUnits).toHaveLength(2);
    expect(destUnits.every(unit => unit.status === 'in_stock' && unit.bin_id === destBin && unit.location_id === otherLocation)).toBe(true);
    expect(Number(destUnits.find(unit => unit.id === serialOne)?.unit_cost)).toBe(10);
    expect(Number(destUnits.find(unit => unit.id === serialTwo)?.unit_cost)).toBe(14);
    const destSerialStock = (await inject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${otherLocation}&product_id=${serialized}` })).json() as { bin_id: string | null; quantity_on_hand: string; available: string }[];
    expect(destSerialStock).toHaveLength(1);
    expect(destSerialStock[0]).toMatchObject({ bin_id: destBin });
    expect(Number(destSerialStock[0]?.quantity_on_hand)).toBe(2);
    expect(Number(destSerialStock[0]?.available)).toBe(2);
    const destSerialCost = (await sql<{ average_cost: string }>`SELECT average_cost::text AS average_cost FROM inventory_costs
      WHERE location_id=${otherLocation} AND product_id=${serialized}`.execute(database)).rows[0];
    expect(Number(destSerialCost?.average_cost)).toBe(12);
    const destSerialMoves = (await sql<{ inventory_unit_id: string; quantity_delta: string; unit_cost: string; source_unit_cost: string | null; reference_type: string; reference_id: string; location_id: string }>`
      SELECT inventory_unit_id, quantity_delta::text AS quantity_delta, unit_cost::text AS unit_cost, source_unit_cost::text AS source_unit_cost,
        reference_type, reference_id, location_id FROM inventory_movements
      WHERE product_id=${serialized} AND movement_type='transfer_in' ORDER BY sequence`.execute(database)).rows;
    expect(destSerialMoves).toHaveLength(2);
    expect(destSerialMoves.map(move => move.inventory_unit_id)).toEqual([serialOne, serialTwo]);
    expect(destSerialMoves.every(move => move.quantity_delta === '1.000' && move.reference_type === 'stock_transfer'
      && move.reference_id === serialTransferId && move.location_id === otherLocation)).toBe(true);
    expect(Number(destSerialMoves[0]?.source_unit_cost)).toBe(10);
    expect(Number(destSerialMoves[1]?.source_unit_cost)).toBe(14);
  });
});
