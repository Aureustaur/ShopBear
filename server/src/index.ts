import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDatabase } from './database.js';
import { startBackupScheduler } from './backups.js';
import { startInvoiceEmailScheduler } from './invoice-delivery.js';
import { startRecurringExpenseScheduler } from './expenses.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createDatabase(config.DATABASE_URL);
  try {
    const app = await buildApp(db);
    const stopScheduler = startBackupScheduler(db);
    const stopEmailScheduler = startInvoiceEmailScheduler(db);
    const stopRecurringScheduler = startRecurringExpenseScheduler(db);
    app.addHook('onClose', async () => { stopScheduler(); stopEmailScheduler(); stopRecurringScheduler(); await db.destroy(); });
    await app.listen({ host: config.HOST, port: config.PORT });

    const shutdown = async () => {
      try {
        await app.close();
      } catch (error) {
        app.log.error(error, 'Shutdown failed');
        process.exitCode = 1;
      }
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    await db.destroy();
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
