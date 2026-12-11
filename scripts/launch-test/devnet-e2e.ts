/* End-to-end check of lib/launch/dbc.ts on devnet: a keypair stands in for the phone wallet.
   Run: SOLANA_RPC_URL=https://api.devnet.solana.com npx tsx --conditions=react-server scripts/launch-test/devnet-e2e.ts */
import { Connection, Keypair, LAMPORTS_PER_SOL, VersionedTransaction } from '@solana/web3.js';
import * as L from '../../lib/launch/dbc';

const conn = new Connection(process.env.SOLANA_RPC_URL!, 'confirmed');
const me = Keypair.generate();
const signSend = async (r: { txs: { label: string; tx: string }[] }) => {
  for (const p of r.txs) {
    const v = VersionedTransaction.deserialize(Buffer.from(p.tx, 'base64'));
    v.sign([me]);
    const sig = await L.send(Buffer.from(v.serialize()).toString('base64'));
    console.log('  ✓', p.label, sig.slice(0, 16) + '…');
  }
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log('wallet', me.publicKey.toBase58());
  for (let i = 0; i < 6; i++) {
    try { const s = await conn.requestAirdrop(me.publicKey, 2 * LAMPORTS_PER_SOL); await conn.confirmTransaction(s, 'confirmed'); break; }
    catch (e) { console.log('airdrop retry', String(e).slice(0, 80)); await wait(4000); }
  }
  console.log('balance', (await conn.getBalance(me.publicKey)) / LAMPORTS_PER_SOL);
  console.log('plan', JSON.stringify(L.plan()));
  const l = await L.launch(me.publicKey, me.publicKey); await signSend(l);
  const s: L.LState = { ...l.state, launchedAt: Date.now() };
  console.log('state', JSON.stringify(s));
  const t0 = (await L.status(s, me.publicKey)).walletTokens;
  await signSend(await L.buy(me.publicKey, s, 0.01));
  const t1 = (await L.status(s, me.publicKey)).walletTokens;
  console.log('sniper buy got', Math.round(t1 - t0));
  for (let i = 0; i < 6; i++) {
    const st = await L.status(s, me.publicKey);
    console.log('curve', st.curveSol.toFixed(4), '/', st.needSol.toFixed(4));
    if (st.leftSol <= 0) break;
    await signSend(await L.fill(me.publicKey, s));
  }
  await signSend(await L.graduate(me.publicKey, s));
  console.log('graduated', (await L.status(s)).graduated);
  console.log('waiting 80s for the airdrop unlock…'); await wait(80_000);
  const b = await L.status(s, me.publicKey);
  console.log('in lock before claim', b.inLock);
  await signSend(await L.claim(me.publicKey, s));
  const a = await L.status(s, me.publicKey);
  console.log('claimed', Math.round(a.walletTokens - b.walletTokens), 'left in lock', a.inLock);
  try { await signSend(await L.fees(me.publicKey, s, me.publicKey)); } catch (e) { console.log('fees:', String(e).slice(0, 160)); }
  console.log('check', JSON.stringify(await L.check(s)));
  console.log('E2E DONE');
})().catch((e) => { console.error('E2E FAILED', e?.message || e, e?.logs || ''); process.exit(1); });
