import { loadConfig } from './config.js';
import { createDatabase } from './database.js';
import { migrate } from './migrations.js';

async function main(): Promise<void> {
  const direction = process.argv[2];
  if (direction !== 'up' && direction !== 'down') {
    throw new Error('Usage: migrate.ts up|down');
  }
  const db = createDatabase(loadConfig().DATABASE_URL);
  try {
    await migrate(db, direction);
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
