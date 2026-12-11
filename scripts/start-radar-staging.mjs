import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { radarDestination } from './radar-release.mjs';

if (radarDestination().name !== 'homologacao') throw new Error('RADAR_STAGE_ONLY');
const boot = spawn(process.execPath, ['src/server.js'], { stdio:'inherit' });
const webExit = new Promise(resolve => boot.once('exit', resolve));
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => boot.kill(signal));
let qa;
try {
  const port = Number(process.env.PORT || 3000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60000;
  let ready = false;
  while (!ready && Date.now() < deadline && boot.exitCode === null && boot.signalCode === null) {
    try {
      const r = await fetch(baseUrl + '/api/saude', { signal:AbortSignal.timeout(2000) });
      ready = r.ok && (await r.json()).ok === true;
    } catch { /* Aguardar o processo web carregar. */ }
    if (!ready) await sleep(1000);
  }
  if (!ready) throw new Error('RADAR_STAGE_WEB_NOT_READY');
  qa = spawn(process.execPath, ['--test','--test-force-exit','tests/radar.integration.test.mjs'], {
    env: { ...process.env, RADAR_RAILWAY_SMOKE_URL:baseUrl },
    stdio:'inherit', timeout:90000
  });
  const code = await new Promise((resolve,reject) => { qa.once('exit',resolve); qa.once('error',reject); });
  if (code !== 0) throw new Error('RADAR_STAGE_SMOKE_FAILED');
  console.log(JSON.stringify({ result:'PASS', phase:'radar-staging-http', fixtures:'removed' }));
  process.exitCode = (await webExit) ?? 1;
} catch (error) {
  console.error(JSON.stringify({ result:'FAIL', phase:'radar-staging-http', reason:error.message }));
  if (qa?.exitCode === null) qa.kill();
  boot.kill();
  process.exitCode = 1;
}
