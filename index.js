/**
 * Apexium Relayer
 */
require('dotenv').config();
const { ethers } = require('ethers');
const fs = require('fs');

const {
  RPC_URL,
  RELAYER_PRIVATE_KEY,
  ESCROW_ADDRESS,
  API_BASE_URL,
  RELAYER_EMAIL,
  RELAYER_PASSWORD,
  API_TOKEN,            
  POLL_INTERVAL_MS = '10000',
  RETRY_STATE_FILE = './retry-state.json',
  TOKEN_REFRESH_MS = String(6 * 24 * 60 * 60 * 1000),
} = process.env;

if (!RPC_URL || !RELAYER_PRIVATE_KEY || !ESCROW_ADDRESS || !API_BASE_URL) {
  console.error('Missing required env vars — check relayer/.env');
  process.exit(1);
}

if (!RELAYER_EMAIL && !RELAYER_PASSWORD && !API_TOKEN) {
  console.error('Provide RELAYER_EMAIL + RELAYER_PASSWORD (recommended) or API_TOKEN in .env');
  process.exit(1);
}

let currentToken = API_TOKEN || null;
let lastTokenRefresh = 0;

async function refreshToken() {
  if (!RELAYER_EMAIL || !RELAYER_PASSWORD) return; 
  try {
    const res  = await fetch(`${API_BASE_URL}/auth/login`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ email: RELAYER_EMAIL, password: RELAYER_PASSWORD }),
    });
    if (!res.ok) throw new Error(`Login failed: ${res.status}`);
    const data   = await res.json();
    currentToken = data.token;
    lastTokenRefresh = Date.now();
    console.log(`[relayer] Token refreshed (expires in 7 days)`);
  } catch (err) {
    console.error(`[relayer] Token refresh failed: ${err.message}`);
  }
}

async function ensureToken() {
  if (RELAYER_EMAIL && RELAYER_PASSWORD) {
    if (!currentToken || Date.now() - lastTokenRefresh > Number(TOKEN_REFRESH_MS)) {
      await refreshToken();
    }
  }
}

const RETRY_DELAYS = [0, 30_000, 120_000, 600_000, 1_800_000];
const MAX_ATTEMPTS = RETRY_DELAYS.length;
let retryState = {};

function loadRetryState() {
  try {
    if (fs.existsSync(RETRY_STATE_FILE)) {
      retryState = JSON.parse(fs.readFileSync(RETRY_STATE_FILE, 'utf8'));
      console.log(`[relayer] Loaded retry state for ${Object.keys(retryState).length} job(s)`);
    }
  } catch { retryState = {}; }
}

function saveRetryState() {
  try { fs.writeFileSync(RETRY_STATE_FILE, JSON.stringify(retryState, null, 2)); } catch {}
}

function getRetry(id)       { return retryState[id] || { attempts: 0, nextRetryAt: 0, lastError: null }; }
function clearRetry(id)     { delete retryState[id]; saveRetryState(); }
function isReadyToRetry(id) {
  const r = getRetry(id);
  if (r.nextRetryAt === Infinity) return false;
  return Date.now() >= r.nextRetryAt;
}
function markRetry(id, error) {
  const r = getRetry(id);
  r.attempts++;
  r.lastError = error;
  r.nextRetryAt = r.attempts < MAX_ATTEMPTS ? Date.now() + RETRY_DELAYS[r.attempts] : Infinity;
  retryState[id] = r;
  saveRetryState();
  return r;
}

const ESCROW_ABI = [
  'function acceptJob(bytes32 jobId, address jobberAddress) external',
  'function release(bytes32 jobId) external',
  'function releasePod(bytes32 jobId, address[] recipients, uint256[] shares) external',
  'function refund(bytes32 jobId) external',
  'function jobStatus(bytes32 jobId) external view returns (uint8)',
];

const provider = new ethers.JsonRpcProvider(RPC_URL);
const wallet = new ethers.Wallet(`0x${RELAYER_PRIVATE_KEY}`, provider);
const escrow = new ethers.Contract(ESCROW_ADDRESS, ESCROW_ABI, wallet);
const toJobId = (uuid) => ethers.keccak256(ethers.toUtf8Bytes(uuid));

async function apiFetch(path, options = {}) {
  await ensureToken();
  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization:  `Bearer ${currentToken}`,
      ...options.headers,
    },
  });
  if (!res.ok) {
    const text = await res.text();
    if (res.status === 401) { currentToken = null; lastTokenRefresh = 0; }
    throw new Error(`API ${path} → ${res.status}: ${text}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

const apiGet   = (p) => apiFetch(p);
const apiPatch = (p, body) => apiFetch(p, { method: 'PATCH', body: JSON.stringify(body) });

async function resolveJobberWallet(job) {
  if (job.jobber_wallet && /^0x[a-fA-F0-9]{40}$/.test(job.jobber_wallet)) {
    return job.jobber_wallet;
  }
  if (!job.selected_applicant_email) return null;

  try {
    const users = await apiGet(`/users?email=${encodeURIComponent(job.selected_applicant_email)}`);
    const user = Array.isArray(users) ? users[0] : null;
    const wallet = user?.wallet_address || null;
    if (wallet && /^0x[a-fA-F0-9]{40}$/.test(wallet)) {
      await apiPatch(`/jobs/${job.id}`, { jobber_wallet: wallet }).catch(() => {});
      return wallet;
    }
  } catch (_) {
    // ignore lookup errors and fall through to return null
  }
  return null;
}

async function processRelease(job) {
  const jobId = job.id;
  const r = getRetry(jobId);

  if (r.nextRetryAt === Infinity) {
    console.log(`  [${jobId.slice(0,8)}] permanently failed — skipping`);
    return;
  }
  if (!isReadyToRetry(jobId)) {
    const wait = Math.round((r.nextRetryAt - Date.now()) / 1000);
    if (r.attempts > 0) console.log(`  [${jobId.slice(0,8)}] retry in ${wait}s`);
    return;
  }

  const jobIdBytes32 = toJobId(jobId);

  let onChainStatus;
  try {
    onChainStatus = Number(await escrow.jobStatus(jobIdBytes32));
  } catch (err) {
    console.error(`  [${jobId.slice(0,8)}] RPC error: ${err.message}`);
    markRetry(jobId, err.message);
    return;
  }

  if (onChainStatus !== 1) {
    console.log(` [${jobId.slice(0,8)}] already released on-chain — syncing DB`);
    await apiPatch(`/jobs/${jobId}`, { escrow_release_pending: false, escrow_released: true }).catch(() => {});
    clearRetry(jobId);
    return;
  }

  const isPod = (() => {
    try { return (Array.isArray(job.pod_members) ? job.pod_members : JSON.parse(job.pod_members || '[]')).length > 1; }
    catch { return false; }
  })();

  try {
    let tx;
    if (isPod) {
      const members = Array.isArray(job.pod_members) ? job.pod_members : JSON.parse(job.pod_members);
      const recipients = members.map(m => m.wallet);
      const shares = members.map(m => Number(m.share));
      const missing = members.find(m => !m.wallet?.match(/^0x[a-fA-F0-9]{40}$/));
      if (missing) {
        console.log(`  [${jobId.slice(0,8)}] release: waiting for pod member wallet for @${missing.username}`);
        return;
      }
      if (shares.reduce((a,b) => a+b, 0) !== 100) throw new Error('Pod shares must sum to 100');
      console.log(`  [${jobId.slice(0,8)}] releasePod() → ${members.length} members`);
      tx = await escrow.releasePod(jobIdBytes32, recipients, shares);
      console.log(`  [${jobId.slice(0,8)}] release() → ${job.jobber_wallet}`);
      tx = await escrow.release(jobIdBytes32);
    } else {
      job.jobber_wallet = await resolveJobberWallet(job);
      if (!job.jobber_wallet) {
        console.log(`  [${jobId.slice(0,8)}] release: waiting for jobber_wallet`);
        return;
      }
      console.log(`  [${jobId.slice(0,8)}] release() → ${job.jobber_wallet}`);
      tx = await escrow.release(jobIdBytes32);
    }

    const receipt = await tx.wait();
    console.log(`  [${jobId.slice(0,8)}] released: ${receipt.hash}`);
    await apiPatch(`/jobs/${jobId}`, { escrow_release_pending: false, escrow_released: true });
    clearRetry(jobId);
  } catch (err) {
    const retry = markRetry(jobId, err.message);
    console.error(`  [${jobId.slice(0,8)}] release failed: ${err.message}`);
    if (retry.nextRetryAt === Infinity)
      await apiPatch(`/jobs/${jobId}`, { escrow_error: `release max retries: ${err.message}` }).catch(() => {});
  }
}

async function processAccepts() {
  const jobs = await apiGet('/jobs?status=in_progress&escrow_taken=0&escrow_funded=1').catch(() => []);
  if (!jobs?.length) return;

  for (const job of jobs) {
    job.jobber_wallet = await resolveJobberWallet(job);
    if (!job.jobber_wallet) {
      console.log(`  [${job.id.slice(0,8)}] acceptJob: waiting for jobber_wallet`);
      continue;
    }
    const key = `accept_${job.id}`;
    if (!isReadyToRetry(key)) continue;

    const jobIdBytes32 = toJobId(job.id);
    let onChainStatus;
    try { onChainStatus = Number(await escrow.jobStatus(jobIdBytes32)); }
    catch (err) { markRetry(key, err.message); continue; }

    if (onChainStatus !== 1) {
      await apiPatch(`/jobs/${job.id}`, { escrow_taken: true }).catch(() => {});
      clearRetry(key);
      continue;
    }

    try {
      console.log(`  [${job.id.slice(0,8)}] acceptJob() → ${job.jobber_wallet}`);
      const tx      = await escrow.acceptJob(jobIdBytes32, job.jobber_wallet);
      const receipt = await tx.wait();
      console.log(`  [${job.id.slice(0,8)}] accepted: ${receipt.hash}`);
      await apiPatch(`/jobs/${job.id}`, { escrow_taken: true });
      clearRetry(key);
    } catch (err) {
      const retry = markRetry(key, err.message);
      console.error(`  [${job.id.slice(0,8)}] acceptJob failed: ${err.message}`);
      if (retry.nextRetryAt === Infinity)
        await apiPatch(`/jobs/${job.id}`, { escrow_error: `acceptJob max retries: ${err.message}` }).catch(() => {});
    }
  }
}

async function poll() {
  try {
    await processAccepts();
    const pending = await apiGet('/jobs/pending-release').catch(() => []);
    if (pending?.length) {
      console.log(`\n[relayer] ${pending.length} job(s) pending release`);
      for (const job of pending) await processRelease(job);
    }
  } catch (err) {
    console.error(`[relayer] poll error: ${err.message}`);
  }
}

async function start() {
  loadRetryState();
  await ensureToken();

  const network = await provider.getNetwork();
  console.log(`\n Apexium Relayer v2`);
  console.log(`Wallet: ${wallet.address}`);
  console.log(`Network: ${network.name} (chainId ${network.chainId})`);
  console.log(`Escrow: ${ESCROW_ADDRESS}`);
  console.log(`API: ${API_BASE_URL}`);
  console.log(`Auth: ${RELAYER_EMAIL ? `auto-login as ${RELAYER_EMAIL}` : 'static token'}\n`);

  await poll();
  setInterval(poll, Number(POLL_INTERVAL_MS));
}

start().catch(err => { console.error('Fatal:', err); process.exit(1); });