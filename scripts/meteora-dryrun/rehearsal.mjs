// $CALL launch rehearsal on DEVNET, one step at a time, with the real launch settings:
//   1B supply · 40% airdrop set aside (locked, never sold) · 0% team · 60% on the curve
//   anti-sniper fee (50% → 1%) · trading fees in SOL to the treasury · 100% of graduated liquidity locked forever
//   fixed supply, no freeze, name/logo can't be changed, plain SPL token.
//
// Run from scripts/meteora-dryrun:
//   node rehearsal.mjs wallet       make / show the launch wallet
//   node rehearsal.mjs plan         show the curve numbers (no transaction)
//   node rehearsal.mjs launch       create the curve + the token  ← this is "launch time"
//   node rehearsal.mjs buy 0.05     buy with 0.05 SOL (shows the fee you paid)
//   node rehearsal.mjs sell         sell half of what the wallet holds
//   node rehearsal.mjs graduate     fill the curve and graduate it (Meteora does this by itself on mainnet)
//   node rehearsal.mjs claim        pull the 40% airdrop supply out of the lock
//   node rehearsal.mjs fees         send the collected trading fees to the treasury
//   node rehearsal.mjs check        security checks (what RugCheck-type tools look at)
//
// Devnet only. This file refuses to touch mainnet.
import fs from 'node:fs';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, sendAndConfirmTransaction, Transaction } from '@solana/web3.js';
import { NATIVE_MINT, getMint, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import BN from 'bn.js';
import anchor from '@coral-xyz/anchor';
import {
  DynamicBondingCurveClient, buildCurveWithMarketCap, BaseFeeMode, CollectFeeMode, MigrationOption, MigrationFeeOption,
  TokenType, TokenDecimal, TokenAuthorityOption, ActivationType, SwapMode, deriveBaseKeyForLocker, deriveLockerEscrowAddress,
  deriveDbcPoolAddress, LOCKER_PROGRAM_ID,
} from '@meteora-ag/dynamic-bonding-curve-sdk';
import { CpAmm } from '@meteora-ag/cp-amm-sdk';

// MAINNET_TEST=1 runs the same steps on mainnet with a throwaway test token (never the real $CALL).
const MAIN = process.env.MAINNET_TEST === '1';
const RPC = process.env.RPC || (MAIN ? '' : 'https://api.devnet.solana.com');
if (MAIN && !/^https:\/\//.test(RPC)) { console.error('Mainnet test needs your Helius mainnet RPC: set RPC=https://mainnet.helius-rpc.com/?api-key=... first.'); process.exit(1); }
if (MAIN && /devnet/i.test(RPC)) { console.error('MAINNET_TEST=1 but RPC points at devnet.'); process.exit(1); }
if (!MAIN && (/mainnet/i.test(RPC) || process.env.NETWORK === 'mainnet')) { console.error('This is the devnet rehearsal. Use MAINNET_TEST=1 for the mainnet test token.'); process.exit(1); }

// ---- launch settings (the real ones; only the market caps are shrunk for devnet) ----
// The mainnet test token is labelled as a test so nobody mistakes it for $CALL. The real launch gets its own script.
const NAME = MAIN ? 'Callit Launch Test' : 'Callit', SYMBOL = MAIN ? 'CTEST' : 'CALL';
const URI = MAIN ? 'https://raw.githubusercontent.com/SolCallit/call-it/meteora-devnet-dryrun/scripts/meteora-dryrun/ctest-metadata.json'
  : (process.env.URI || 'https://raw.githubusercontent.com/SolCallit/call-it/meteora-devnet-dryrun/scripts/meteora-dryrun/call-metadata.json');
const SUPPLY = 1_000_000_000;
const AIRDROP = 400_000_000;                                  // 40% → community airdrop, locked inside the curve
const START_MC = Number(process.env.START_MC || (MAIN ? 0.5 : 2));         // market cap at launch, in SOL
const GRAD_MC = Number(process.env.GRAD_MC || (MAIN ? 2.5 : 10));          // market cap at graduation, in SOL
const FEE_MIN = Number(process.env.FEE_MIN || (MAIN ? 3 : 10));           // anti-sniper window in minutes (mainnet plan: 60)
const START_FEE_BPS = 5000, END_FEE_BPS = 100;               // 50% at the first second → 1% after the window
const UNLOCK_AFTER_GRAD_SEC = Number(process.env.UNLOCK_SEC || 60); // airdrop supply unlocks this long after graduation

const conn = new Connection(RPC, 'confirmed');
const client = new DynamicBondingCurveClient(conn, 'confirmed');
const sol = (l) => (Number(l) / LAMPORTS_PER_SOL).toFixed(4);
const CL = MAIN ? '' : '?cluster=devnet';
const tx = (s) => `https://solscan.io/tx/${s}${CL}`;
const acc = (a) => `https://solscan.io/account/${a}${CL}`;
const send = (t, signers) => sendAndConfirmTransaction(conn, t, signers, { commitment: 'confirmed' });
const STATE = MAIN ? 'wallet/mainnet-test-state.json' : 'wallet/rehearsal-state.json';
const loadState = () => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {});
const saveState = (s) => fs.writeFileSync(STATE, JSON.stringify(s, null, 2));
const need = (s, k) => { if (!s[k]) { console.error(`Run "node rehearsal.mjs launch" first.`); process.exit(1); } return new PublicKey(s[k]); };

function wallet() {
  fs.mkdirSync('wallet', { recursive: true });
  const f = MAIN ? 'wallet/mainnet-test.json' : 'wallet/launch.json';
  if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify(Array.from(Keypair.generate().secretKey)));
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, 'utf8'))));
}
const me = wallet();
const TREASURY = process.env.TREASURY ? new PublicKey(process.env.TREASURY) : me.publicKey;

function curve() {
  return buildCurveWithMarketCap({
    token: { tokenType: TokenType.SPLToken, tokenBaseDecimal: TokenDecimal.SIX, tokenQuoteDecimal: 9,
      tokenAuthorityOption: TokenAuthorityOption.Immutable, totalTokenSupply: SUPPLY, leftover: 0 },
    fee: {
      baseFeeParams: { baseFeeMode: BaseFeeMode.FeeSchedulerExponential,
        feeSchedulerParam: { startingFeeBps: START_FEE_BPS, endingFeeBps: END_FEE_BPS, numberOfPeriod: 60, totalDuration: FEE_MIN * 60 } },
      dynamicFeeEnabled: true, collectFeeMode: CollectFeeMode.QuoteToken, creatorTradingFeePercentage: 0,
      poolCreationFee: 0, enableFirstSwapWithMinFee: false,
    },
    migration: { migrationOption: MigrationOption.MET_DAMM_V2, migrationFeeOption: MigrationFeeOption.FixedBps100,
      migrationFee: { feePercentage: 0, creatorFeePercentage: 0 } },
    liquidityDistribution: { partnerPermanentLockedLiquidityPercentage: 50, partnerLiquidityPercentage: 0,
      creatorPermanentLockedLiquidityPercentage: 50, creatorLiquidityPercentage: 0 },
    lockedVesting: { totalLockedVestingAmount: AIRDROP, numberOfVestingPeriod: 1, cliffUnlockAmount: AIRDROP - 1,
      totalVestingDuration: UNLOCK_AFTER_GRAD_SEC + 1, cliffDurationFromMigrationTime: UNLOCK_AFTER_GRAD_SEC },
    activationType: ActivationType.Timestamp,
    initialMarketCap: START_MC, migrationMarketCap: GRAD_MC,
  });
}
const qr = (st) => new BN((st?.quoteReserve ?? 0).toString());
const holding = async (mint, owner = me.publicKey) => (await conn.getParsedTokenAccountsByOwner(owner, { mint })).value
  .reduce((a, x) => a + Number(x.account.data.parsed.info.tokenAmount.uiAmount || 0), 0);

async function buy(lamports, label = 'Buy') {
  const s = loadState(); const pool = need(s, 'pool'), mint = need(s, 'mint');
  const t0 = await holding(mint), b0 = await conn.getBalance(me.publicKey);
  const quoteNoFee = Number(lamports) / LAMPORTS_PER_SOL;
  const sig = await send(await client.pool.swap2({ owner: me.publicKey, pool, swapBaseForQuote: false, referralTokenAccount: null,
    swapMode: SwapMode.PartialFill, amountIn: new BN(lamports), minimumAmountOut: new BN(0) }), [me]);
  const got = (await holding(mint)) - t0, st = await client.state.getPool(pool);
  const mins = ((Date.now() / 1000 - s.launchedAt) / 60).toFixed(1);
  console.log(`${label}: ${quoteNoFee} SOL → ${Math.round(got).toLocaleString()} ${SYMBOL}  (${mins} min after launch)`);
  console.log(`  curve now holds ${sol(qr(st))} SOL · wallet spent ${sol(b0 - (await conn.getBalance(me.publicKey)))} SOL incl. network fee`);
  console.log(' ', tx(sig));
  return got;
}

const step = process.argv[2] || 'help';
const bal = await conn.getBalance(me.publicKey).catch(() => 0);

if (step === 'wallet') {
  console.log('Launch wallet:', me.publicKey.toBase58());
  console.log('Network:', MAIN ? 'MAINNET (test token CTEST)' : 'devnet');
  console.log('Balance:', sol(bal), MAIN ? 'SOL' : 'devnet SOL');
  if (MAIN && bal < 0.75 * LAMPORTS_PER_SOL) console.log('\nFund it: send 0.75 SOL from your own wallet to the address above. Most of it comes back when you sell CTEST after graduation.');
  if (!MAIN && bal < 0.5 * LAMPORTS_PER_SOL) console.log('\nFund it: open https://faucet.solana.com , pick Devnet, paste the address above, request 5 SOL (twice if you can).');
  console.log('Treasury (gets trading fees):', TREASURY.toBase58(), TREASURY.equals(me.publicKey) ? '(same as launch wallet; set TREASURY=... to change)' : '');
}

else if (step === 'plan') {
  const c = curve();
  const th = Number(c.migrationQuoteThreshold) / LAMPORTS_PER_SOL;
  console.log(MAIN ? `MAINNET TEST: ${NAME} ($${SYMBOL}), not $CALL` : 'Devnet rehearsal');
  console.log(`Supply ${SUPPLY.toLocaleString()} ${SYMBOL}`);
  console.log(`  Airdrop, locked, never sold: ${AIRDROP.toLocaleString()} (40%)`);
  console.log(`  Team: 0`);
  console.log(`  On the curve + graduated pool: ${(SUPPLY - AIRDROP).toLocaleString()} (60%)`);
  console.log(`Market cap at launch: ${START_MC} SOL · at graduation: ${GRAD_MC} SOL`);
  console.log(`Buyers must put in ~${th.toFixed(2)} SOL in total for it to graduate`);
  console.log(`Anti-sniper fee: ${START_FEE_BPS / 100}% at launch → ${END_FEE_BPS / 100}% after ${FEE_MIN} min`);
  console.log(`Airdrop supply unlocks ${UNLOCK_AFTER_GRAD_SEC}s after graduation`);
}

else if (step === 'launch') {
  const s = loadState();
  if (s.pool) { console.log('Already launched:', s.mint, '— delete wallet/rehearsal-state.json to launch a fresh one.'); process.exit(0); }
  const config = Keypair.generate(), mint = Keypair.generate();
  const sig1 = await send(await client.partner.createConfig2({ ...curve(), config: config.publicKey, feeClaimer: me.publicKey,
    leftoverReceiver: TREASURY, quoteMint: NATIVE_MINT, payer: me.publicKey }), [me, config]);
  console.log('1/2 Launch settings saved on-chain', tx(sig1));
  const sig2 = await send(await client.creator.createPool({ name: NAME, symbol: SYMBOL, uri: URI, payer: me.publicKey,
    poolCreator: me.publicKey, config: config.publicKey, baseMint: mint.publicKey }), [me, mint]);
  const pool = deriveDbcPoolAddress(NATIVE_MINT, mint.publicKey, config.publicKey);
  saveState({ config: config.publicKey.toBase58(), mint: mint.publicKey.toBase58(), pool: pool.toBase58(), launchedAt: Math.floor(Date.now() / 1000) });
  console.log('2/2 $CALL is live and trading', tx(sig2));
  console.log('\nToken (contract address):', mint.publicKey.toBase58(), acc(mint.publicKey.toBase58()));
  console.log('Bonding curve:', pool.toBase58());
  if (MAIN) console.log('Chart: https://jup.ag/tokens/' + mint.publicKey.toBase58());
  console.log('Launch cost:', sol(bal - (await conn.getBalance(me.publicKey))), 'SOL · SOL the team put in: 0');
}

else if (step === 'buy') await buy(Math.round(Number(process.argv[3] || 0.05) * LAMPORTS_PER_SOL));

else if (step === 'sell') {
  const s = loadState(); const pool = need(s, 'pool'), mint = need(s, 'mint');
  const have = await holding(mint); if (!have) { console.log('Nothing to sell.'); process.exit(0); }
  const amount = new BN(Math.floor(have / 2 * 1e6));
  const b0 = await conn.getBalance(me.publicKey);
  const sig = await send(await client.pool.swap2({ owner: me.publicKey, pool, swapBaseForQuote: true, referralTokenAccount: null,
    swapMode: SwapMode.ExactIn, amountIn: amount, minimumAmountOut: new BN(0) }), [me]);
  console.log(`Sold ${Math.round(have / 2).toLocaleString()} ${SYMBOL} → got back ${sol((await conn.getBalance(me.publicKey)) - b0)} SOL`, tx(sig));
}

else if (step === 'graduate') {
  const s = loadState(); const pool = need(s, 'pool'), cfgKey = need(s, 'config');
  const cfg = await client.state.getPoolConfig(cfgKey);
  for (let n = 1; n <= 12; n++) {
    const st = await client.state.getPool(pool);
    if (st.isMigrated) break;
    const left = new BN(cfg.migrationQuoteThreshold.toString()).sub(qr(st));
    if (left.lten(0)) break;
    console.log(`Curve needs ${sol(left)} more SOL`);
    try { await buy(Math.min(left.muln(110).divn(100).addn(10_000_000).toNumber(), 2 * LAMPORTS_PER_SOL), `Fill ${n}`); }
    catch (e) { if (/PoolIsCompleted|0x177d/.test(String(e.message || e))) break; throw e; }
  }
  console.log('Curve full ✓');
  const st = await client.state.getPool(pool);
  if (!st.isMigrated) {
    try { console.log('Airdrop lock created', tx(await send(await client.migration.createLocker({ payer: me.publicKey, pool }), [me]))); }
    catch (e) { console.log('Airdrop lock:', String(e.message || e).slice(0, 140)); }
    const m = await client.migration.migrateToDammV2({ payer: me.publicKey, pool });
    console.log('Graduated to a Meteora pool ✓', tx(await send(m.transaction, [me, m.firstPositionNftKeypair, m.secondPositionNftKeypair])));
  } else console.log('Already graduated.');
  s.graduatedAt = Math.floor(Date.now() / 1000); saveState(s);
  console.log(`Airdrop supply unlocks in ~${UNLOCK_AFTER_GRAD_SEC}s. Then run: node rehearsal.mjs claim`);
}

else if (step === 'claim') {
  const s = loadState(); const pool = need(s, 'pool'), mint = need(s, 'mint');
  const escrow = deriveLockerEscrowAddress(deriveBaseKeyForLocker(pool));
  const escrowToken = getAssociatedTokenAddressSync(mint, escrow, true);
  const myToken = getAssociatedTokenAddressSync(mint, me.publicKey);
  const inLock = await holding(mint, escrow);
  console.log('Airdrop lock:', escrow.toBase58(), acc(escrow.toBase58()));
  console.log('Holding:', inLock.toLocaleString(), SYMBOL);
  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(me), { commitment: 'confirmed' });
  const idl = await anchor.Program.fetchIdl(LOCKER_PROGRAM_ID, provider).catch(() => null);
  if (!idl) { console.log('Could not read the lock program interface on-chain. On mainnet, claim at https://lock.jup.ag with the launch wallet.'); process.exit(0); }
  const program = new anchor.Program(idl, provider);
  const names = idl.instructions.map((i) => i.name);
  const ixName = names.includes('claim') ? 'claim' : names.find((n) => /^claim/.test(n));
  const accounts = { escrow, escrowToken, recipient: me.publicKey, recipientToken: myToken, tokenProgram: TOKEN_PROGRAM_ID, mint, tokenMint: mint };
  const before = await holding(mint);
  const t = new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(me.publicKey, myToken, me.publicKey, mint));
  const args = ixName === 'claim' ? [new BN('18446744073709551615')] : [new BN('18446744073709551615'), null];
  try {
    t.add(await program.methods[ixName](...args).accountsPartial(accounts).instruction());
    const sig = await send(t, [me]);
    console.log(`Claimed ${((await holding(mint)) - before).toLocaleString()} ${SYMBOL} into the launch wallet ✓`, tx(sig));
    console.log('Left in the lock:', (await holding(mint, escrow)).toLocaleString());
  } catch (e) {
    console.log('Claim failed:', String(e.message || e).slice(0, 300));
    console.log('Lock program instructions:', names.join(', '));
    console.log(`"${ixName}" expects accounts:`, (idl.instructions.find((i) => i.name === ixName)?.accounts || []).map((a) => a.name).join(', '));
  }
}

else if (step === 'fees') {
  const s = loadState(); const pool = need(s, 'pool');
  const st = await client.state.getPool(pool);
  const b0 = await conn.getBalance(TREASURY);
  try {
    const t = await client.partner.claimPartnerTradingFeeToReceiver({ feeClaimer: me.publicKey, payer: me.publicKey, pool,
      maxBaseAmount: new BN('18446744073709551615'), maxQuoteAmount: new BN('18446744073709551615'), receiver: TREASURY });
    const sig = await send(t, [me]);
    console.log(`Trading fees from the curve → treasury: +${sol((await conn.getBalance(TREASURY)) - b0)} SOL`, tx(sig));
  } catch (e) { console.log('Curve fee claim:', String(e.message || e).slice(0, 200)); }
  if (st.isMigrated) console.log('After graduation, fees from the locked Meteora pool are claimed on app.meteora.ag with the launch wallet.');
}

else if (step === 'check') {
  const s = loadState(); const mintKey = need(s, 'mint');
  const mint = await getMint(conn, mintKey);
  const ok = (b) => (b ? '✓' : '✗ FIX BEFORE MAINNET');
  console.log('Mint authority:', mint.mintAuthority ? `still set ${ok(false)}` : `revoked ${ok(true)}`);
  console.log('Freeze authority:', mint.freezeAuthority ? `set ${ok(false)}` : `none ${ok(true)}`);
  console.log('Supply:', (Number(mint.supply) / 1e6).toLocaleString(), Number(mint.supply) / 1e6 === SUPPLY ? ok(true) : ok(false));
  const owner = (await conn.getAccountInfo(mintKey)).owner;
  console.log('Token program:', owner.equals(TOKEN_PROGRAM_ID) ? `plain SPL ${ok(true)}` : `Token-2022 ${ok(false)}`);
  const MP = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
  const md = await conn.getAccountInfo(PublicKey.findProgramAddressSync([Buffer.from('metadata'), MP.toBuffer(), mintKey.toBuffer()], MP)[0]);
  if (md) {
    const nameLen = md.data.readUInt32LE(65), name = md.data.subarray(69, 69 + nameLen).toString().replace(/\0/g, '');
    const symLen = md.data.readUInt32LE(69 + nameLen), sym = md.data.subarray(73 + nameLen, 73 + nameLen + symLen).toString().replace(/\0/g, '');
    const upd = new PublicKey(md.data.subarray(1, 33)).toBase58();
    console.log(`Name/ticker on-chain: ${name} / ${sym}`);
    console.log('Name/logo control:', upd === '11111111111111111111111111111111' ? `nobody ${ok(true)}` : `held by ${upd} — check`);
  }
  const pool = s.pool && await client.state.getPool(new PublicKey(s.pool));
  console.log('Graduated:', pool?.isMigrated ? 'yes' : 'not yet');
  if (pool?.isMigrated) {
    const pools = await new CpAmm(conn).fetchPoolStatesByTokenAMint(mintKey).catch(() => []);
    for (const p of pools) {
      const a = p.account, tot = new BN(a.liquidity), lock = new BN(a.permanentLockLiquidity || 0);
      console.log('Meteora pool', p.publicKey.toBase58(), '| liquidity locked forever:', tot.isZero() ? 'n/a' : `${lock.muln(10000).div(tot).toNumber() / 100}%`);
    }
  }
  const escrow = deriveLockerEscrowAddress(deriveBaseKeyForLocker(new PublicKey(s.pool)));
  console.log('Airdrop lock holds:', (await holding(mintKey, escrow)).toLocaleString(), SYMBOL);
  console.log('Launch wallet holds:', (await holding(mintKey)).toLocaleString(), SYMBOL);
}

else console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 18).join('\n'));
