import type { PGlite } from '@electric-sql/pglite';
import { sha256 } from './crypto';
import initial from '../migrations/001_initial.sql';
import evidence from '../migrations/002_evidence_constraints.sql';
import recommendations from '../migrations/003_ml_recommendations.sql';
import publicDemo from '../migrations/004_public_demo.sql';
import groups from '../migrations/005_allocation_groups.sql';

export const migrations:Record<string,string>={
  '001_initial.sql':initial,'002_evidence_constraints.sql':evidence,'003_ml_recommendations.sql':recommendations,
  '004_public_demo.sql':publicDemo,'005_allocation_groups.sql':groups,
};
/** The same steps as scripts/migrate.ts, so a returning visitor's database is brought up to date. */
export async function migrate(db:PGlite) {
  await db.transaction(async tx=>{
    await tx.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz DEFAULT now())');
    for(const [name,sql] of Object.entries(migrations)) {
      const checksum=sha256(sql),{rows}=await tx.query<{checksum:string}>('SELECT checksum FROM schema_migrations WHERE name=$1',[name]);
      if(rows[0]) {if(rows[0].checksum!==checksum) throw new Error(`Migration ${name} was modified after application.`);continue;}
      await tx.exec(sql);await tx.query('INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)',[name,checksum]);
    }
  });
}
