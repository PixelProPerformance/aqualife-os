import { readFile } from 'node:fs/promises';
import pg from 'pg';

const destinations = {
  'f0a54aac-7782-432e-9339-77a261e2c4c8': {
    name: 'homologacao', environment: '551a32bd-06c0-4899-bdb0-f3c8b255c092',
    service: '94b72948-b162-49d9-9e0f-e9477a59bf05', database: 'aqualife_marketplace_staging'
  },
  '5b0e93d9-9212-46ad-be57-90e4106a5452': {
    name: 'producao', environment: '72882150-da0a-4061-a6e3-aff87f0928b9',
    service: '6d424780-951a-45a6-86de-b9e2f1eecbed', database: 'railway'
  }
};

export function radarDestination(env = process.env) {
  const target = destinations[env.RAILWAY_PROJECT_ID];
  if (!target || env.RAILWAY_ENVIRONMENT_ID !== target.environment ||
      env.RAILWAY_SERVICE_ID !== target.service || !env.DATABASE_URL) {
    throw new Error('RADAR_RELEASE_TARGET');
  }
  return target;
}

export function radarDb() {
  return new pg.Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
    options: '-c lock_timeout=5000 -c statement_timeout=30000'
  });
}

export async function checkRadarDatabase(db, target) {
  const { rows: [row] } = await db.query(`SELECT current_database() AS name,
    to_regclass('public.organization') IS NOT NULL AND to_regclass('public.app_user') IS NOT NULL AS base_ready`);
  if (row.name !== target.database || !row.base_ready) throw new Error('RADAR_RELEASE_DATABASE');
}

async function migrate() {
  const target = radarDestination();
  const db = radarDb();
  try {
    await db.connect();
    await checkRadarDatabase(db, target);
    const files = ['0001_radar.sql', '0002_operations.sql'];
    const migrations = await Promise.all(files.map(async name => {
      const file = await readFile(new URL('../migrations/radar/' + name, import.meta.url), 'utf8');
      if (!/^BEGIN;[\s\S]*COMMIT;\s*$/.test(file)) throw new Error('RADAR_RELEASE_MIGRATION_FORMAT');
      return file.replace(/^BEGIN;|COMMIT;\s*$/g, '');
    }));
    await db.query('BEGIN');
    await db.query("SELECT pg_advisory_xact_lock(hashtext('aqualife-radar-release'))");
    await db.query('SET LOCAL search_path TO public');
    for (const sql of migrations) await db.query(sql);
    const { rows: [result] } = await db.query(`SELECT count(*)::int AS n FROM information_schema.tables
      WHERE table_schema='public' AND table_name=ANY($1::text[])`, [[
      'radar_access','radar_company','radar_channel','radar_piece','radar_identity','radar_observation',
      'radar_capture','radar_action','radar_action_evidence','radar_source_setting','radar_audit',
      'radar_alert','radar_week','radar_job_state'
    ]]);
    if (result.n !== 14) throw new Error('RADAR_RELEASE_SCHEMA');
    await db.query('COMMIT');
    console.log(JSON.stringify({ result:'PASS', phase:'radar-migration', target:target.name, migrations:files }));
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

if (process.argv[2] === '--apply') {
  try { await migrate(); }
  catch (error) {
    console.error(JSON.stringify({ result:'FAIL', phase:'radar-migration', reason:error.code ?? (error.message?.startsWith('RADAR_RELEASE_') ? error.message : 'RADAR_RELEASE_UNEXPECTED') }));
    process.exitCode = 1;
  }
}
