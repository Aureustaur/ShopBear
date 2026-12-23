import { sql, type Kysely } from 'kysely';
import { createDatabase } from './database.js';
import { loadConfig } from './config.js';
import { hashPassword, secret } from './auth.js';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

export async function createFirstAdmin(db: Kysely<unknown>, name: string, email: string, password: string): Promise<void> {
  z.string().trim().min(1).max(200).parse(name);
  z.email().max(254).parse(email);
  z.string().min(12).max(1024).parse(password);
  secret();
  const passwordHash=await hashPassword(password);
  await db.transaction().execute(async trx=>{
    await sql`SELECT pg_advisory_xact_lock(73421722)`.execute(trx);
    const org=(await sql<{id:string}>`SELECT id FROM organizations LIMIT 1`.execute(trx)).rows[0];
    if(!org) throw new Error('Run the organization seed first');
    if((await sql`SELECT 1 FROM users LIMIT 1`.execute(trx)).rows.length) throw new Error('Users already exist; first admin cannot be created');
    const location=(await sql<{id:string}>`SELECT id FROM locations WHERE organization_id=${org.id} AND is_active AND archived_at IS NULL ORDER BY created_at LIMIT 1`.execute(trx)).rows[0];
    const user=(await sql<{id:string}>`INSERT INTO users(organization_id,display_name,email,password_hash,default_location_id) VALUES (${org.id},${name.trim()},${email},${passwordHash},${location?.id ?? null}) RETURNING id`.execute(trx)).rows[0];
    if(!user) throw new Error('Could not create first admin');
    await sql`INSERT INTO user_roles(user_id,role_code,location_id) VALUES (${user.id},'SuperAdmin',NULL)`.execute(trx);
    await sql`INSERT INTO audit_logs(organization_id,actor_type,action,entity_type,entity_id,after) VALUES (${org.id},'system','user.bootstrap','user',${user.id},${JSON.stringify({display_name:name.trim(),email,role:'SuperAdmin'})}::jsonb)`.execute(trx);
  });
}
async function main(): Promise<void> {
  const [name,email]=process.argv.slice(2);
  if(!name || !email) throw new Error('Usage: npm run first-admin --workspace server -- <name> <email>; provide password on standard input');
  let password='';
  for await (const chunk of process.stdin) password += String(chunk);
  password=password.replace(/\r?\n$/, '');
  const db=createDatabase(loadConfig().DATABASE_URL);
  try { await createFirstAdmin(db,name,email,password); console.log('First administrator created'); } finally { await db.destroy(); }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) main().catch((error:unknown)=>{console.error(error);process.exitCode=1;});
