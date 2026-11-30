#!/usr/bin/env node
// Stateless (per-run) poller for the 8 FOMO watchlist wallets.
// Finds new signatures via Helius RPC, parses them with the Enhanced Transactions API
// (fallback: getTransaction jsonParsed, maxSupportedTransactionVersion: 1 + local reshape),
// POSTs them to the existing Vercel /api/helius pipeline, and pings /api/heartbeat.
// Read-only: never signs or sends transactions. Secrets come from env only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const KEY = process.env.HELIUS_API_KEY, SECRET = process.env.WEBHOOK_SECRET;
const ENDPOINT = process.env.ALERT_ENDPOINT || 'https://fomo-wallet-alerts.vercel.app/api/helius';
const STATE_PATH = process.env.STATE_PATH || path.join(DIR, '.state.json');
const LOOKBACK_S = Number(process.env.LOOKBACK_S || 1800); // 30 min: covers GitHub cron lag
const WATCH = JSON.parse(fs.readFileSync(path.join(DIR, 'wallets.json'), 'utf8'));
const WSOL = 'So11111111111111111111111111111111111111112';
if (!KEY || !SECRET) { console.error('need HELIUS_API_KEY and WEBHOOK_SECRET in env'); process.exit(1); }

const RPC = `https://mainnet.helius-rpc.com/?api-key=${KEY}`;
const PARSE = `https://api.helius.xyz/v0/transactions?api-key=${KEY}`;
const NAME = Object.fromEntries(WATCH.map(w => [w.wallet, w.name]));
const WALLETS = WATCH.map(w => w.wallet);
const redact = s => String(s).split(KEY).join('***').split(SECRET).join('***');
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); }
  catch { return { cursors: {}, seen: {}, stats: {} }; }
}
function saveState(state) {
  const cutoff = Date.now() - 6 * 3600e3;
  for (const [k, t] of Object.entries(state.seen || {})) if (t < cutoff) delete state.seen[k];
  state.at = new Date().toISOString();
  fs.writeFileSync(STATE_PATH, JSON.stringify(state));
}

async function rpc(method, params) {
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const j = await r.json();
      if (j.result !== undefined) return j.result;
      if (r.status !== 429 && j.error?.code !== -32005) { log('RPC_ERR', method, redact(JSON.stringify(j.error || r.status))); return null; }
    } catch (e) { if (i === 3) { log('RPC_EX', method, redact(e)); return null; } }
    await sleep(800 * (i + 1));
  }
  return null;
}

// Same reshape the box relay used, if enhanced parse is missing a tx.
function toEnhanced(sig, tx) {
  if (!tx || tx.meta?.err) return null;
  const keys = tx.transaction.message.accountKeys.map(k => (typeof k === 'string' ? { pubkey: k } : k));
  const signers = keys.filter(k => k.signer).map(k => k.pubkey);
  const wallets = signers.filter(s => WALLETS.includes(s));
  if (!wallets.length) return null;
  const tokenTransfers = [], accountData = [];
  for (const w of wallets) {
    const idx = keys.findIndex(k => k.pubkey === w);
    const pre = {}, post = {};
    for (const b of tx.meta.preTokenBalances || []) if (b.owner === w) pre[b.mint] = Number(b.uiTokenAmount.uiAmountString || 0);
    for (const b of tx.meta.postTokenBalances || []) if (b.owner === w) post[b.mint] = Number(b.uiTokenAmount.uiAmountString || 0);
    const tbc = [];
    for (const mint of new Set([...Object.keys(pre), ...Object.keys(post)])) {
      const preA = pre[mint] || 0, postA = post[mint] || 0;
      tbc.push({ mint, userAccount: w, preAmount: preA, postAmount: postA, tokenAmount: postA - preA });
      const v = postA - preA;
      if (Math.abs(v) < 1e-12) continue;
      tokenTransfers.push(v > 0 ? { fromUserAccount: 'relay-counterparty', toUserAccount: w, mint, tokenAmount: v }
                                : { fromUserAccount: w, toUserAccount: 'relay-counterparty', mint, tokenAmount: -v });
    }
    accountData.push({ account: w, nativeBalanceChange: tx.meta.postBalances[idx] - tx.meta.preBalances[idx], tokenBalanceChanges: tbc });
  }
  return { signature: sig, timestamp: tx.blockTime, slot: tx.slot, feePayer: keys[0].pubkey, type: 'SWAP', source: 'GHA_POLLER',
    transactionError: null, nativeTransfers: [], tokenTransfers, accountData };
}

async function parseEnhanced(sigs) {
  const out = new Map();
  for (let i = 0; i < sigs.length; i += 100) {
    const batch = sigs.slice(i, i + 100);
    try {
      const r = await fetch(PARSE, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ transactions: batch, commitment: 'confirmed' }) });
      const j = await r.json();
      const arr = Array.isArray(j) ? j : (Array.isArray(j?.result) ? j.result : []);
      for (const tx of arr) if (tx?.signature) out.set(tx.signature, tx);
      if (!arr.length) log('PARSE_EMPTY', r.status, redact(typeof j === 'object' ? JSON.stringify(j).slice(0, 200) : String(j)));
    } catch (e) { log('PARSE_ERR', redact(e)); }
  }
  return out;
}

async function getTx(sig) {
  for (let i = 0; i < 5; i++) {
    const tx = await rpc('getTransaction', [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);
    if (tx) return tx;
    await sleep(700);
  }
  return null;
}

async function main() {
  const state = loadState();
  state.seen = state.seen || {};
  state.cursors = state.cursors || {};
  const stats = { scanned: 0, newSigs: 0, forwarded: 0, buys: 0, sells: 0, skipped: 0, errors: 0 };
  const floor = Math.floor(Date.now() / 1000) - LOOKBACK_S;
  const newSigs = []; // {sig, t, wallet}
  const nextCursors = { ...state.cursors };

  for (const w of WALLETS) {
    const cur = state.cursors[w];
    const sigs = await rpc('getSignaturesForAddress', [w, { limit: 25 }]) || [];
    stats.scanned += sigs.length;
    const found = [];
    for (const s of sigs) {
      if (s.err) continue;
      const t = s.blockTime || 0;
      if (t && t < floor) break; // newer-first
      if (cur?.sig && s.signature === cur.sig) break;
      if (cur?.t && t && t <= cur.t) break;
      if (state.seen[s.signature]) continue;
      found.push({ sig: s.signature, t, wallet: w });
    }
    // Cursor is applied only after a successful pass so a failed POST is retried next run.
    const newestOk = (sigs.find(s => !s.err) || sigs[0]);
    if (newestOk?.signature) nextCursors[w] = { sig: newestOk.signature, t: newestOk.blockTime || Math.floor(Date.now() / 1000) };
    newSigs.push(...found);
  }

  // Unique signatures, oldest first so co-buys land in order.
  const uniq = [];
  const seenThis = new Set();
  for (const s of newSigs.sort((a, b) => a.t - b.t)) {
    if (seenThis.has(s.sig)) continue;
    seenThis.add(s.sig);
    uniq.push(s);
  }
  stats.newSigs = uniq.length;

  const parsed = uniq.length ? await parseEnhanced(uniq.map(s => s.sig)) : new Map();
  const payload = [];
  for (const s of uniq) {
    let enh = parsed.get(s.sig);
    if (!enh || enh.transactionError) {
      const raw = await getTx(s.sig);
      enh = toEnhanced(s.sig, raw);
    }
    if (!enh || enh.transactionError) { stats.skipped++; continue; }
    const signed = (enh.accountData || []).some(a => WALLETS.includes(a.account)) || WALLETS.includes(enh.feePayer);
    // Enhanced parse may not mark signers the same way; keep txs that transfer to/from a watched wallet.
    const tts = enh.tokenTransfers || [];
    const touches = signed || tts.some(t => WALLETS.includes(t.toUserAccount) || WALLETS.includes(t.fromUserAccount));
    if (!touches) { stats.skipped++; continue; }
    const nonSol = tts.filter(t => t.mint && t.mint !== WSOL);
    if (!nonSol.length) { stats.skipped++; continue; }
    if (!enh.source) enh.source = 'GHA_POLLER';
    payload.push(enh);
  }

  let advanced = false;
  function advance() {
    if (advanced) return;
    for (const s of uniq) state.seen[s.sig] = Date.now();
    state.cursors = nextCursors;
    advanced = true;
  }
  if (payload.length) {
    try {
      const r = await fetch(ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/json', authorization: SECRET }, body: JSON.stringify(payload) });
      const j = await r.json().catch(() => ({}));
      stats.forwarded = payload.length;
      stats.buys = j.buys || 0;
      stats.sells = j.sells || 0;
      log('FWD', 'status', r.status, 'txs', payload.length, 'buys', j.buys, 'sells', j.sells, 'wallets', [...new Set(payload.map(tx => NAME[tx.feePayer] || (tx.accountData || []).map(a => NAME[a.account]).find(Boolean)))].filter(Boolean).join(','));
      if (r.ok) advance();
      else { stats.errors++; log('FWD_BODY', redact(JSON.stringify(j)).slice(0, 300)); }
    } catch (e) { stats.errors++; log('FWD_ERR', redact(e)); }
  } else {
    log('IDLE', 'no new token txs in lookback');
    advance();
  }

  const HB = ENDPOINT.replace(/\/api\/helius$/, '/api/heartbeat');
  try {
    const r = await fetch(HB, { method: 'POST', headers: { 'content-type': 'application/json', authorization: SECRET }, body: JSON.stringify({ stats, host: 'github-actions' }) });
    log('HB', r.status);
    if (!r.ok) stats.errors++;
  } catch (e) { stats.errors++; log('HB_ERR', redact(e)); }

  state.stats = stats;
  saveState(state);
  log('DONE', JSON.stringify(stats));
  if (stats.errors) process.exitCode = 1;
}

main().catch(e => { console.error(redact(e)); process.exit(1); });
