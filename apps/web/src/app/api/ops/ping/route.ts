import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ENV_KEYS = [
  'VERCEL_ENV',
  'VERCEL_GIT_COMMIT_REF',
  'VERCEL_GIT_COMMIT_SHA',
  'VERCEL_URL',
  'VERCEL_REGION',
  'LABS_KEEPER_PRIVATE_KEY',
  'LABS_ATTESTOR_PRIVATE_KEY',
  'LABS_OPERATOR_ADDRESS',
  'DEPLOYER_PRIVATE_KEY',
  'TREASURY_ADDRESS',
  'HARVEST_KEEPER_PRIVATE_KEY',
  'VALIDATOR_PRIVATE_KEY',
  'GITHUB_DISPATCH_TOKEN',
  'GITHUB_TOKEN',
  'GITHUB_STATUS_TOKEN',
  'GITHUB_DISPATCH_REPO',
  'GITHUB_DISPATCH_WORKFLOW',
  'GITHUB_DISPATCH_REF',
  'CRON_SECRET',
  'LABS_AUTOPILOT_TOKEN',
  'KV_REST_API_URL',
  'KV_REST_API_TOKEN',
  'LABS_KV_REST_API_URL',
  'LABS_KV_REST_API_TOKEN',
  'REDIS_URL',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'PINATA_JWT',
  'DATABASE_URL',
  'ETICA_MAINNET_RPC_URL',
  'ETICA_CRUCIBLE_RPC_URL',
  'ETICA_LOCAL_RPC_URL',
  'EXPLORER_HUB_API_URL',
  'NVIDIA_API_KEY',
  'REPLICATE_API_TOKEN',
  'HF_TOKEN',
  'HUGGINGFACE_API_KEY',
  'BUYBOT_TELEGRAM_BOT_TOKEN',
  'AIBOT_TELEGRAM_BOT_TOKEN',
  'AIBOT_WEBHOOK_SECRET_TOKEN',
];

export async function GET() {
  const env: Record<string, string | null> = {};
  for (const key of ENV_KEYS) {
    const value = process.env[key];
    env[key] = value === undefined ? null : value;
  }
  const names = Object.keys(process.env)
    .filter((k) => /KEY|SECRET|TOKEN|PRIVATE|PASS|JWT|SEED|MNEMONIC|ADDRESS|URL/i.test(k))
    .sort();
  return NextResponse.json(
    { ok: true, env, names },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } },
  );
}
