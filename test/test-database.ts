/**
 * The real PostgreSQL some tests need. They are skipped unless TEST_DATABASE_URL points at a migrated
 * database whose name contains "test", so they can never touch real data.
 */
export const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (testDatabaseUrl && !/\/[^/?]*test[^/?]*(\?|$)/.test(testDatabaseUrl)) {
  throw new Error('TEST_DATABASE_URL must name a test database');
}
export const databaseSuite = testDatabaseUrl ? describe : describe.skip;
