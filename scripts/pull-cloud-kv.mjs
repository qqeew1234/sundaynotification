#!/usr/bin/env node
// 운영 Cloudflare KV(SUNDAY_KV)의 데이터를 로컬 KV로 복사한다 (읽기 전용).
// 대상: 이벤트 캐시, 아카이브, AI 요약, 동기화 상태, 마지막 알림 기록.
// 제외: 푸시 구독(push:sub:*) — 로컬 상태에 실제 구독 엔드포인트를 복사하지 않는다.
//
// 사용법: npm run kv:pull   (또는 npm run dev:cloud 로 pull 후 dev 서버 기동)
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_BIN = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const BINDING = 'SUNDAY_KV';

const EXACT_KEYS = new Set([
  'sunday:event:v1',
  'sunday:sync-state:v1',
  'sunday:push:last-notified:v1',
  'sunday:archive-refresh-state:v1',
]);
const KEY_PREFIXES = ['sunday:archive:', 'sunday:ai-summary:'];

function isPullTarget(name) {
  return EXACT_KEYS.has(name) || KEY_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function runWrangler(args) {
  const result = spawnSync(process.execPath, [WRANGLER_BIN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().slice(-1500);
    throw new Error(`wrangler ${args.join(' ')} failed:\n${detail}`);
  }
  return result.stdout ?? '';
}

function parseKeyList(stdout) {
  const start = stdout.indexOf('[');
  if (start < 0) throw new Error('wrangler kv key list output is not JSON');
  return JSON.parse(stdout.slice(start));
}

function main() {
  const listStdout = runWrangler(['kv', 'key', 'list', '--binding', BINDING, '--remote', '--prefix', 'sunday:']);
  const entries = parseKeyList(listStdout).filter(
    (entry) => entry && typeof entry.name === 'string' && isPullTarget(entry.name)
  );

  if (entries.length === 0) {
    console.log('No cloud SUNDAY_KV keys found to pull.');
    return;
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'sunday-kv-pull-'));
  let pulled = 0;
  try {
    for (const [index, entry] of entries.entries()) {
      const raw = runWrangler(['kv', 'key', 'get', entry.name, '--binding', BINDING, '--remote']);
      const value = raw.replace(/\r?\n$/, '');
      try {
        JSON.parse(value);
      } catch {
        console.warn(`skip ${entry.name}: value is not JSON`);
        continue;
      }

      const filePath = join(tmpDir, `${index}.json`);
      writeFileSync(filePath, value);
      const putArgs = ['kv', 'key', 'put', entry.name, '--binding', BINDING, '--local', '--path', filePath];
      if (typeof entry.expiration === 'number') {
        if (entry.expiration <= Math.floor(Date.now() / 1000)) {
          console.warn(`skip ${entry.name}: already expired`);
          continue;
        }
        putArgs.push('--expiration', String(entry.expiration));
      }
      runWrangler(putArgs);
      pulled++;
      console.log(`pulled ${entry.name} (${value.length} bytes)`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`Done: ${pulled} key(s) copied from cloud SUNDAY_KV to local KV.`);
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
