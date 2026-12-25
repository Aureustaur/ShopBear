import { sql, type Kysely } from 'kysely';

// Manager-only permission to save the balance sheet opening cash and owner equity.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    INSERT INTO permissions(code) VALUES ('reports.manage');
    INSERT INTO role_permissions(role_code,permission_code) VALUES ('SuperAdmin','reports.manage'),('Manager','reports.manage');
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM role_permissions WHERE permission_code='reports.manage';
    DELETE FROM permissions WHERE code='reports.manage';
  `.execute(db);
}
