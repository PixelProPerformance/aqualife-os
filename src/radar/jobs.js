const jobName = 'radar:manutencao';
const interval = 15 * 60 * 1000;

export async function maintainRadar(query, withTransaction) {
  try {
    return await withTransaction(async client => {
      const { rows: [lock] } = await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) acquired',[jobName]);
      if (!lock.acquired) return false;
      await client.query(`DELETE FROM radar_observation o USING (
        SELECT organization_id,id FROM radar_observation WHERE expires_at <= now()
        ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
      ) expired WHERE (o.organization_id,o.id)=(expired.organization_id,expired.id)`);
      await client.query(`WITH local_clock AS (
        SELECT now() AT TIME ZONE 'America/Sao_Paulo' local_time
      ), start_at AS (
        SELECT date_trunc('week',local_time - interval '8 hours')::date - 7 AS start_on FROM local_clock
      )
      INSERT INTO radar_week (organization_id,week_start,week_end)
      SELECT organization_id,start_on,start_on+6 FROM start_at CROSS JOIN (
        SELECT DISTINCT organization_id FROM radar_company
      ) enabled ON CONFLICT DO NOTHING`);
      await client.query(`INSERT INTO radar_job_state VALUES ($1,now(),now(),0) ON CONFLICT (name)
        DO UPDATE SET last_attempt=now(),last_success=now(),failures=0`,[jobName]);
      return true;
    });
  } catch (error) {
    if (error.code !== '42P01') {
      await query(`INSERT INTO radar_job_state VALUES ($1,now(),NULL,1) ON CONFLICT (name)
        DO UPDATE SET last_attempt=now(),failures=radar_job_state.failures+1`,[jobName]).catch(() => {});
    }
    throw error;
  }
}

export function startRadarJobs(query, withTransaction) {
  const run = () => maintainRadar(query,withTransaction).catch(error => console.warn('[radar:rotina]',error.code || error.name));
  setTimeout(run,15_000).unref();
  setInterval(run,interval).unref();
}
