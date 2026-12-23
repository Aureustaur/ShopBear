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
const databaseName = `inventory_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

// PostgreSQL does not accept parameters for database names. The name is generated above.
describe('inventory integration', () => {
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
    await createFirstAdmin(db, 'Inventory Admin', 'inventory-admin@example.test', 'inventory-test-password');
    app = await buildApp(db);
  });
  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) {
        try {
          // A failed setup can leave fewer migrations applied; each down is safe when none remain.
          for (let i = 0; i < 11; i++) await migrate(db, 'down');
        } finally { await db.destroy(); }
      }
    } finally {
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try { await admin.connect(); await admin.query(`DROP DATABASE "${databaseName}"`); }
        finally { await admin.end(); }
      }
    }
  });

  it('keeps inventory, reservations, costs and movements consistent across locations', async () => {
    if (!app || !db) throw new Error('Inventory test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method:'POST', url:'/api/v1/auth/login', headers:{origin:'http://localhost:80'}, payload:{email:'inventory-admin@example.test',password:'inventory-test-password'} });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers:{ ...options.headers, cookie, origin:'http://localhost:80' } });
    const location: string = login.json().active_location_id;
    const second = await inject({method:'POST',url:'/api/v1/locations',payload:{name:'Other inventory location',code:'INV-OTHER',timezone:'UTC'}});
    expect(second.statusCode).toBe(201);
    const otherLocation: string = second.json().id;
    const product = await inject({method:'POST',url:'/api/v1/inventory/products',payload:{sku:'BULK-1',name:'Bulk part',product_type:'part_bulk',default_sale_price:'10.00',default_cost:'2.0000'}});
    expect(product.statusCode).toBe(201);
    const productId: string = product.json().id;
    const another = await inject({method:'POST',url:'/api/v1/inventory/products',payload:{sku:'BULK-2',name:'Second bulk part',product_type:'part_bulk'}});
    expect(another.statusCode).toBe(201);
    const lastUnitProductId: string = another.json().id;
    expect((await inject({method:'POST',url:'/api/v1/inventory/products',payload:{sku:'bulk-1',name:'Duplicate',product_type:'service'}})).statusCode).toBe(409);
    expect((await inject({method:'GET',url:`/api/v1/inventory/products?location_id=${location}&search=Bulk`})).json()).toEqual(expect.arrayContaining([expect.objectContaining({id:productId})]));
    expect((await inject({method:'PUT',url:`/api/v1/inventory/products/${productId}`,payload:{name:'Updated bulk part'}})).statusCode).toBe(200);
    const barcode = await inject({method:'POST',url:`/api/v1/inventory/products/${productId}/barcodes`,payload:{barcode:'SCAN-001'}});
    expect(barcode.statusCode).toBe(201);
    const barcodeId: string = barcode.json().id;
    expect((await inject({method:'POST',url:`/api/v1/inventory/products/${lastUnitProductId}/barcodes`,payload:{barcode:'SCAN-001'}})).statusCode).toBe(409);
    expect((await inject({method:'GET',url:`/api/v1/inventory/barcodes/resolve?location_id=${location}&barcode=SCAN-001`})).json()).toMatchObject({id:productId});
    expect((await inject({method:'GET',url:`/api/v1/inventory/products/${productId}?location_id=${location}`})).json()).toMatchObject({name:'Updated bulk part',barcodes:expect.arrayContaining([expect.objectContaining({id:barcodeId})])});
    const bin = await inject({method:'POST',url:'/api/v1/inventory/bins',payload:{location_id:location,code:'A1',name:'Shelf A1'}});
    expect(bin.statusCode).toBe(201);
    const binId: string = bin.json().id;
    expect((await inject({method:'PUT',url:`/api/v1/inventory/bins/${binId}`,payload:{name:'Updated shelf'}})).statusCode).toBe(200);
    expect((await inject({method:'GET',url:`/api/v1/inventory/bins?location_id=${location}`})).json()).toEqual(expect.arrayContaining([expect.objectContaining({id:binId,name:'Updated shelf'})]));
    const stockUrl = (id: string, loc = location) => `/api/v1/inventory/stock?location_id=${loc}&product_id=${id}`;
    const movementUrl = (id: string) => `/api/v1/inventory/movements?location_id=${location}&product_id=${id}`;
    const record = (path: 'receipts'|'adjustments', id: string, quantity: string, unitCost?: string) => inject({method:'POST',url:`/api/v1/inventory/${path}`,payload:{location_id:location,product_id:id,bin_id:binId,quantity,...(unitCost === undefined ? {} : {unit_cost:unitCost}),reason:'Inventory test'}});
    expect((await record('adjustments', productId, '-1')).statusCode).toBe(409);
    const receiptOne = await record('receipts', productId, '2', '2.0000');
    const receiptTwo = await record('receipts', productId, '2', '4.0000');
    expect(receiptOne.statusCode).toBe(201);
    expect(receiptTwo.statusCode).toBe(201);
    expect(Number(receiptOne.json().movement.source_unit_cost)).toBe(2);
    expect(Number(receiptOne.json().movement.unit_cost)).toBe(2);
    expect(Number(receiptTwo.json().movement.source_unit_cost)).toBe(4);
    expect(Number(receiptTwo.json().movement.unit_cost)).toBe(3);
    const costs = await sql<{average_cost:string}>`SELECT average_cost::text FROM inventory_costs WHERE product_id=${productId} AND location_id=${location}`.execute(database);
    expect(Number(costs.rows[0]?.average_cost)).toBe(3);
    const reserve = (quantity: string, reference: string) => inject({method:'POST',url:'/api/v1/inventory/reservations',payload:{location_id:location,product_id:productId,bin_id:binId,quantity,reference_type:'test',reference_id:reference}});
    const firstReservation = await reserve('3', 'first');
    expect(firstReservation.statusCode).toBe(201);
    const firstReservationId: string = firstReservation.json().id;
    const stockWithReservation = (await inject({method:'GET',url:stockUrl(productId)})).json()[0];
    expect(Number(stockWithReservation.quantity_on_hand)).toBe(4);
    expect(Number(stockWithReservation.reserved)).toBe(3);
    expect(Number(stockWithReservation.available)).toBe(1);
    expect((await record('adjustments', productId, '-2')).statusCode).toBe(409);
    expect((await reserve('2', 'too-many')).statusCode).toBe(409);
    expect((await inject({method:'POST',url:`/api/v1/inventory/reservations/${firstReservationId}/release`})).statusCode).toBe(200);
    const secondReservation = await reserve('2', 'consume');
    expect(secondReservation.statusCode).toBe(201);
    const secondReservationId: string = secondReservation.json().id;
    expect((await inject({method:'POST',url:`/api/v1/inventory/reservations/${secondReservationId}/consume`})).statusCode).toBe(200);
    expect((await inject({method:'POST',url:`/api/v1/inventory/reservations/${secondReservationId}/consume`})).statusCode).toBe(409);
    const afterConsume = (await inject({method:'GET',url:stockUrl(productId)})).json()[0];
    expect(Number(afterConsume.quantity_on_hand)).toBe(2);
    expect(Number(afterConsume.reserved)).toBe(0);
    expect(Number(afterConsume.available)).toBe(2);
    const ledger = await inject({method:'GET',url:movementUrl(productId)});
    expect(ledger.statusCode).toBe(200);
    expect((ledger.json() as {quantity_delta:string}[]).reduce((sum, movement) => sum + Number(movement.quantity_delta), 0)).toBe(Number(afterConsume.quantity_on_hand));
    await expect(sql`UPDATE inventory_movements SET reason='changed' WHERE product_id=${productId}`.execute(database)).rejects.toThrow();
    expect((await record('receipts', lastUnitProductId, '1', '2')).statusCode).toBe(201);
    const deductions = await Promise.all([record('adjustments', lastUnitProductId, '-1'), record('adjustments', lastUnitProductId, '-1')]);
    expect(deductions.map(response => response.statusCode).sort()).toEqual([201,409]);
    expect(Number((await inject({method:'GET',url:stockUrl(lastUnitProductId)})).json()[0].quantity_on_hand)).toBe(0);
    const serialProduct = await inject({method:'POST',url:'/api/v1/inventory/products',payload:{sku:'SERIAL-1',name:'Serialized part',product_type:'part_serialized'}});
    expect(serialProduct.statusCode).toBe(201);
    const serialProductId: string = serialProduct.json().id;
    const serialInput = {location_id:location,product_id:serialProductId,bin_id:binId,serial_number:'SERIAL-001',unit_cost:'5.00'};
    const unit = await inject({method:'POST',url:'/api/v1/inventory/units',payload:serialInput});
    expect(unit.statusCode).toBe(201);
    expect((await inject({method:'POST',url:'/api/v1/inventory/units',payload:serialInput})).statusCode).toBe(409);
    const serialReservation = await inject({method:'POST',url:'/api/v1/inventory/reservations',payload:{...serialInput,unit_cost:undefined,serial_number:undefined,inventory_unit_id:unit.json().id,quantity:'1',reference_type:'test',reference_id:'serialized'}});
    expect(serialReservation.statusCode).toBe(201);
    expect(Number((await inject({method:'GET',url:stockUrl(serialProductId)})).json()[0].available)).toBe(0);
    expect((await inject({method:'POST',url:`/api/v1/inventory/reservations/${serialReservation.json().id}/release`})).statusCode).toBe(200);
    expect(Number((await inject({method:'GET',url:stockUrl(serialProductId)})).json()[0].available)).toBe(1);
    expect((await inject({method:'PUT',url:`/api/v1/inventory/units/${unit.json().id}/status`,payload:{status:'sold'}})).statusCode).toBe(200);
    const serialMovements = (await inject({method:'GET',url:movementUrl(serialProductId)})).json() as {quantity_delta:string}[];
    expect(serialMovements.reduce((sum, movement) => sum + Number(movement.quantity_delta), 0)).toBe(0);
    // A returned serial comes back at the weighted cost used when it left, not its receipt cost.
    const returnProduct = await inject({method:'POST',url:'/api/v1/inventory/products',payload:{sku:'RETURN-1',name:'Return cost test',product_type:'part_serialized'}});
    expect(returnProduct.statusCode).toBe(201);
    const returnProductId: string = returnProduct.json().id;
    const returnUnit = (serialNumber: string, unitCost: string) => inject({method:'POST',url:'/api/v1/inventory/units',payload:{location_id:location,product_id:returnProductId,bin_id:binId,serial_number:serialNumber,unit_cost:unitCost}});
    const firstUnit = await returnUnit('RETURN-001', '2');
    const secondUnit = await returnUnit('RETURN-002', '4');
    expect(firstUnit.statusCode).toBe(201);
    expect(secondUnit.statusCode).toBe(201);
    const returnedId: string = firstUnit.json().id;
    const statusUrl = `/api/v1/inventory/units/${returnedId}/status`;
    expect((await inject({method:'PUT',url:statusUrl,payload:{status:'sold'}})).statusCode).toBe(200);
    expect((await returnUnit('RETURN-003', '9')).statusCode).toBe(201);
    const beforeReturn = (await sql<{average_cost:string}>`SELECT average_cost::text FROM inventory_costs WHERE location_id=${location} AND product_id=${returnProductId}`.execute(database)).rows[0];
    expect(Number(beforeReturn?.average_cost)).toBe(6);
    expect((await inject({method:'PUT',url:statusUrl,payload:{status:'in_stock'}})).statusCode).toBe(200);
    const afterReturn = (await sql<{average_cost:string}>`SELECT average_cost::text FROM inventory_costs WHERE location_id=${location} AND product_id=${returnProductId}`.execute(database)).rows[0];
    expect(Number(afterReturn?.average_cost)).toBe(5);
    const returnLedger = (await inject({method:'GET',url:movementUrl(returnProductId)})).json() as {inventory_unit_id:string;quantity_delta:string;unit_cost:string;source_unit_cost:string|null}[];
    const issued = returnLedger.find(m => m.inventory_unit_id === returnedId && Number(m.quantity_delta) === -1);
    const returned = returnLedger.find(m => m.inventory_unit_id === returnedId && Number(m.quantity_delta) === 1 && Number(m.source_unit_cost) === 3);
    expect(Number(issued?.unit_cost)).toBe(3);
    expect(returned).toBeDefined();
    expect(Number(returned?.unit_cost)).toBe(5);
    expect(Number(returned?.source_unit_cost)).toBe(3);
    expect(Number(returnLedger.find(m => m.inventory_unit_id === returnedId && Number(m.source_unit_cost) === 2)?.unit_cost)).toBe(2);

    // Sold serials still need their product and bin for a later return.
    const archiveProduct = await inject({method:'POST',url:'/api/v1/inventory/products',payload:{sku:'RETURN-ARCHIVE',name:'Sold serial',product_type:'part_serialized'}});
    const archiveBin = await inject({method:'POST',url:'/api/v1/inventory/bins',payload:{location_id:location,code:'RETURN-BIN',name:'Return bin'}});
    expect(archiveProduct.statusCode).toBe(201);
    expect(archiveBin.statusCode).toBe(201);
    const archiveProductId: string = archiveProduct.json().id;
    const archiveBinId: string = archiveBin.json().id;
    const soldUnit = await inject({method:'POST',url:'/api/v1/inventory/units',payload:{location_id:location,product_id:archiveProductId,bin_id:archiveBinId,serial_number:'SOLD-001',unit_cost:'1'}});
    expect(soldUnit.statusCode).toBe(201);
    const soldUnitUrl = `/api/v1/inventory/units/${soldUnit.json().id}/status`;
    expect((await inject({method:'PUT',url:soldUnitUrl,payload:{status:'sold'}})).statusCode).toBe(200);
    expect((await inject({method:'DELETE',url:`/api/v1/inventory/products/${archiveProductId}`})).statusCode).toBe(409);
    expect((await inject({method:'DELETE',url:`/api/v1/inventory/bins/${archiveBinId}`})).statusCode).toBe(409);
    expect((await inject({method:'PUT',url:soldUnitUrl,payload:{status:'in_stock'}})).statusCode).toBe(200);

    const manager = await inject({method:'POST',url:'/api/v1/users',payload:{display_name:'Inventory Manager',email:'inventory-manager@example.test',password:'inventory-test-password',role:'Manager',location_id:location}});
    expect(manager.statusCode).toBe(201);
    const managerLogin = await server.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:80'},payload:{email:'inventory-manager@example.test',password:'inventory-test-password'}});
    expect(managerLogin.statusCode).toBe(200);
    const managerCookie = String(managerLogin.headers['set-cookie']).split(';')[0];
    const managerInject = (options: InjectOptions) => server.inject({...options,headers:{...options.headers,cookie:managerCookie,origin:'http://localhost:80'}});
    expect((await managerInject({method:'POST',url:'/api/v1/inventory/products',payload:{sku:'MANAGER-NEW',name:'Manager product',product_type:'service'}})).statusCode).toBe(403);
    expect((await managerInject({method:'PUT',url:`/api/v1/inventory/products/${productId}`,payload:{name:'Denied name'}})).statusCode).toBe(403);
    expect((await managerInject({method:'DELETE',url:`/api/v1/inventory/products/${lastUnitProductId}`})).statusCode).toBe(403);
    expect((await managerInject({method:'POST',url:`/api/v1/inventory/products/${productId}/barcodes`,payload:{barcode:'MANAGER-NEW'}})).statusCode).toBe(403);
    expect((await managerInject({method:'PUT',url:`/api/v1/inventory/barcodes/${barcodeId}`,payload:{barcode:'DENIED'}})).statusCode).toBe(403);
    expect((await managerInject({method:'DELETE',url:`/api/v1/inventory/barcodes/${barcodeId}`})).statusCode).toBe(403);
    expect((await inject({method:'GET',url:`/api/v1/inventory/products/${productId}?location_id=${location}`})).json()).toMatchObject({name:'Updated bulk part',barcodes:expect.arrayContaining([expect.objectContaining({id:barcodeId,barcode:'SCAN-001'})])});
    const managerBin = await managerInject({method:'POST',url:'/api/v1/inventory/bins',payload:{location_id:location,code:'MANAGER-BIN',name:'Manager bin'}});
    expect(managerBin.statusCode).toBe(201);
    expect((await managerInject({method:'PUT',url:`/api/v1/inventory/bins/${managerBin.json().id}`,payload:{name:'Updated manager bin'}})).statusCode).toBe(200);
    expect((await managerInject({method:'POST',url:'/api/v1/inventory/receipts',payload:{location_id:location,product_id:productId,bin_id:managerBin.json().id,quantity:'1',unit_cost:'3'}})).statusCode).toBe(201);
    expect((await managerInject({method:'POST',url:'/api/v1/inventory/adjustments',payload:{location_id:location,product_id:productId,bin_id:managerBin.json().id,quantity:'-1'}})).statusCode).toBe(201);
    expect((await managerInject({method:'POST',url:'/api/v1/inventory/bins',payload:{location_id:otherLocation,code:'DENIED',name:'Other bin'}})).statusCode).toBe(403);
    // The global administrator can still change catalog records.
    expect((await inject({method:'PUT',url:`/api/v1/inventory/products/${productId}`,payload:{name:'Admin edit'}})).statusCode).toBe(200);
    expect((await inject({method:'PUT',url:`/api/v1/inventory/barcodes/${barcodeId}`,payload:{barcode:'SCAN-UPDATED'}})).statusCode).toBe(200);
    expect((await inject({method:'PUT',url:`/api/v1/inventory/barcodes/${barcodeId}`,payload:{barcode:'SCAN-001'}})).statusCode).toBe(200);

    const tech = await inject({method:'POST',url:'/api/v1/users',payload:{display_name:'Inventory Tech',email:'inventory-tech@example.test',password:'inventory-test-password',role:'Tech',location_id:location}});
    expect(tech.statusCode).toBe(201);
    const techLogin = await server.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:80'},payload:{email:'inventory-tech@example.test',password:'inventory-test-password'}});
    expect(techLogin.statusCode).toBe(200);
    const techCookie = String(techLogin.headers['set-cookie']).split(';')[0];
    const techInject = (options: InjectOptions) => server.inject({...options,headers:{...options.headers,cookie:techCookie,origin:'http://localhost:80'}});
    expect((await techInject({method:'GET',url:stockUrl(productId, otherLocation)})).statusCode).toBe(403);
    expect((await techInject({method:'GET',url:stockUrl(productId)})).statusCode).toBe(200);
    expect((await techInject({method:'POST',url:'/api/v1/inventory/adjustments',payload:{location_id:location,product_id:productId,bin_id:binId,quantity:'-1'}})).statusCode).toBe(403);
    expect((await inject({method:'POST',url:'/api/v1/inventory/receipts',payload:{location_id:otherLocation,product_id:productId,bin_id:binId,quantity:'1'}})).statusCode).toBe(404);
    const key = await inject({method:'POST',url:'/api/v1/api-keys',payload:{name:'Inventory read',location_id:location,scopes:['inventory.read'],expires_at:new Date(Date.now()+3600000).toISOString()}});
    expect(key.statusCode).toBe(201);
    const keyToken: string = key.json().token;
    const keyInject = (options: InjectOptions) => server.inject({...options,headers:{...options.headers,authorization:`Bearer ${keyToken}`}});
    expect((await keyInject({method:'GET',url:stockUrl(productId)})).statusCode).toBe(200);
    expect((await keyInject({method:'GET',url:stockUrl(productId, otherLocation)})).statusCode).toBe(403);
    expect((await keyInject({method:'POST',url:'/api/v1/inventory/adjustments',payload:{location_id:location,product_id:productId,quantity:'-1'}})).statusCode).toBe(403);
    expect((await inject({method:'DELETE',url:`/api/v1/inventory/bins/${binId}`})).statusCode).toBe(409);
    expect((await inject({method:'DELETE',url:`/api/v1/inventory/products/${productId}`})).statusCode).toBe(409);
    expect((await inject({method:'DELETE',url:`/api/v1/inventory/barcodes/${barcodeId}`})).statusCode).toBe(200);
    expect((await inject({method:'GET',url:`/api/v1/inventory/barcodes/resolve?location_id=${location}&barcode=SCAN-001`})).statusCode).toBe(404);
    const openapi = await server.inject({method:'GET',url:'/api/v1/openapi.json'});
    expect(openapi.statusCode).toBe(200);
    for (const path of ['/api/v1/inventory/products','/api/v1/inventory/products/{id}','/api/v1/inventory/products/{id}/barcodes','/api/v1/inventory/barcodes/{id}','/api/v1/inventory/barcodes/resolve','/api/v1/inventory/bins','/api/v1/inventory/bins/{id}','/api/v1/inventory/stock','/api/v1/inventory/movements','/api/v1/inventory/receipts','/api/v1/inventory/adjustments','/api/v1/inventory/units','/api/v1/inventory/units/{id}/status','/api/v1/inventory/reservations','/api/v1/inventory/reservations/{id}/release','/api/v1/inventory/reservations/{id}/consume']) expect(openapi.json().paths).toHaveProperty(path);
  }, 30000);
});
