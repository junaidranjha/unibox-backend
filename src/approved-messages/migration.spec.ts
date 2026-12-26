import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** A release may go back to the version before it, which has to run on this schema with our rows in it. */
describe('the migration for approved messages', () => {
  const sql = readFileSync(join(__dirname, '../../prisma/migrations/20261227090000_approved_messages/migration.sql'), 'utf8');
  const statements = sql
    .replace(/^--.*$/gm, '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);

  it('only adds types and tables of its own', () => {
    const own =
      /^(CREATE TYPE "Approved\w+" AS ENUM|CREATE TABLE "Approved\w+"|CREATE (UNIQUE )?INDEX "\w+" ON "Approved\w+"|ALTER TABLE "Approved\w+" ADD CONSTRAINT|(RE)?SET lock_timeout)/;
    expect(statements.filter((s) => !own.test(s))).toEqual([]);
  });

  it('lets workspaces and people be deleted by a version that does not know these tables', () => {
    const links = statements.filter((s) => s.includes('FOREIGN KEY'));
    expect(links).toHaveLength(4);
    for (const link of links) expect(link).toMatch(/ON DELETE (CASCADE|SET NULL)/);
  });
});
