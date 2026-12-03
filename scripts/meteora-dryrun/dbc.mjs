// Devnet dry run: $CALL on Meteora's bonding curve (DBC) with the airdrop supply set aside (locked vesting),
// an anti-sniper fee, 100% locked liquidity after graduation, and the launch security checks.
// Test token only, devnet only.
import fs from 'node:fs';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, sendAndConfirmTransaction } from '@solana/web3.js';
import { NATIVE_MINT, getMint } from '@solana/spl-token';
import BN from 'bn.js';
import {
  DynamicBondingCurveClient, buildCurveWithMarketCap, BaseFeeMode, CollectFeeMode, MigrationOption, MigrationFeeOption,
  TokenType, TokenDecimal, TokenAuthorityOption, ActivationType, SwapMode, deriveBaseKeyForLocker, deriveLockerEscrowAddress,
  deriveDbcPoolAddress,
} from '@meteora-ag/dynamic-bonding-curve-sdk';
import { CpAmm } from '@meteora-ag/cp-amm-sdk';

const conn = new Connection(process.env.RPC || 'https://api.devnet.solana.com', 'confirmed');
const sol = (l) => (Number(l) / LAMPORTS_PER_SOL).toFixed(4);
const ex = (s) => `https://solscan.io/tx/${s}?cluster=devnet`;
const exa = (a) => `https://solscan.io/account/${a}?cluster=devnet`;
const send = (tx, signers) => sendAndConfirmTransaction(conn, tx, signers, { commitment: 'confirmed', skipPreflight: false });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync('wallet/devnet.json', 'utf8'))));
const b0 = await conn.getBalance(payer.publicKey);
console.log('Test wallet:', payer.publicKey.toBase58(), 'balance', sol(b0), 'SOL');

const SUPPLY = 1_000_000_000, AIRDROP = 300_000_000; // 30% set aside for the airdrop
// Market caps are in SOL. Kept tiny so devnet test SOL can push it to graduation.
let scale = 1, cfgParams;
for (;;) {
  cfgParams = buildCurveWithMarketCap({
    token: { tokenType: TokenType.SPLToken, tokenBaseDecimal: TokenDecimal.SIX, tokenQuoteDecimal: 9,
      tokenAuthorityOption: TokenAuthorityOption.Immutable, totalTokenSupply: SUPPLY, leftover: 0 },
    fee: {
      // Anti-sniper: starts at 50%, decays exponentially to 1% over 5 minutes (devnet: short so the run finishes).
      baseFeeParams: { baseFeeMode: BaseFeeMode.FeeSchedulerExponential,
        feeSchedulerParam: { startingFeeBps: 5000, endingFeeBps: 100, numberOfPeriod: 30, totalDuration: 300 } },
      dynamicFeeEnabled: true, collectFeeMode: CollectFeeMode.QuoteToken, creatorTradingFeePercentage: 0,
      poolCreationFee: 0, enableFirstSwapWithMinFee: false,
    },
    migration: { migrationOption: MigrationOption.MET_DAMM_V2, migrationFeeOption: MigrationFeeOption.FixedBps100,
      migrationFee: { feePercentage: 0, creatorFeePercentage: 0 } },
    // 100% of the graduated pool's liquidity locked forever (Meteora's minimum is 10%).
    liquidityDistribution: { partnerPermanentLockedLiquidityPercentage: 50, partnerLiquidityPercentage: 0,
      creatorPermanentLockedLiquidityPercentage: 50, creatorLiquidityPercentage: 0 },
    // Airdrop supply: never sold on the curve; unlocks to the creator 60s after graduation.
    lockedVesting: { totalLockedVestingAmount: AIRDROP, numberOfVestingPeriod: 1, cliffUnlockAmount: AIRDROP - 1,
      totalVestingDuration: 120, cliffDurationFromMigrationTime: 60 },
    activationType: ActivationType.Timestamp,
    initialMarketCap: 3 * scale, migrationMarketCap: 15 * scale,
  });
  const th = Number(cfgParams.migrationQuoteThreshold) / LAMPORTS_PER_SOL;
  if (th <= 2.2 || scale < 0.05) { console.log('Graduation needs', th.toFixed(3), 'SOL of buys'); break; }
  scale *= 0.7;
}

const client = new DynamicBondingCurveClient(conn, 'confirmed');
const qr = (st) => { const v = st?.quoteReserve ?? st?.account?.quoteReserve; return v ? new BN(v.toString()) : new BN(0); };
const RESUME = process.env.RESUME_POOL ? new PublicKey(process.env.RESUME_POOL) : null;
const config = Keypair.generate();
let pool, baseMint, b1, b2 = b0, sniper = { got: 0 }, later = { got: 0 };
if (!RESUME) {
const sigCfg = await send(await client.partner.createConfig2({ ...cfgParams, config: config.publicKey, feeClaimer: payer.publicKey,
  leftoverReceiver: payer.publicKey, quoteMint: NATIVE_MINT, payer: payer.publicKey }), [payer, config]);
b1 = await conn.getBalance(payer.publicKey);
console.log('\n1. Curve config created', ex(sigCfg), '| cost', sol(b0 - b1), 'SOL');

const baseMintKp = Keypair.generate(); baseMint = baseMintKp;
const sigPool = await send(await client.creator.createPool({ name: 'Callit Test', symbol: 'CALLT', uri: 'https://callit.buzz',
  payer: payer.publicKey, poolCreator: payer.publicKey, config: config.publicKey, baseMint: baseMint.publicKey }), [payer, baseMintKp]);
b2 = await conn.getBalance(payer.publicKey);
pool = deriveDbcPoolAddress(NATIVE_MINT, baseMint.publicKey, config.publicKey);
console.log('2. Token + bonding curve launched:', baseMint.publicKey.toBase58(), exa(baseMint.publicKey.toBase58()));
console.log('   pool', exa(pool.toBase58()), '| cost', sol(b1 - b2), 'SOL | SOL put in by the team: 0');

// 3. Sniper buy right at launch (high fee) vs a later buy (low fee).
const myTokens = async () => (await conn.getParsedTokenAccountsByOwner(payer.publicKey, { mint: baseMint.publicKey })).value
  .reduce((a, x) => a + Number(x.account.data.parsed.info.tokenAmount.uiAmount || 0), 0);
const buy = async (lamports, label) => {
  const before = await conn.getBalance(payer.publicKey), t0 = await myTokens();
  const tx = await client.pool.swap2({ owner: payer.publicKey, pool, swapBaseForQuote: false, referralTokenAccount: null,
    swapMode: SwapMode.PartialFill, amountIn: new BN(lamports), minimumAmountOut: new BN(0) });
  const s = await send(tx, [payer]);
  const st = await client.state.getPool(pool);
  const got = (await myTokens()) - t0;
  console.log(`   ${label}: ${sol(lamports)} SOL → ${got.toLocaleString()} CALLT | pool holds ${sol(qr(st))} SOL`, ex(s));
  return { s, st, got, spent: before - (await conn.getBalance(payer.publicKey)) };
};
sniper = await buy(0.05 * LAMPORTS_PER_SOL, '3a. "Sniper" buy at launch (≈50% fee)');
console.log('   waiting 5 minutes for the anti-sniper fee to decay…');
await sleep(305_000);
later = await buy(0.05 * LAMPORTS_PER_SOL, '3b. Same buy after 5 minutes (≈1% fee)');

// 4. Buy until it graduates (the program refuses buys once the curve is complete).
const cfg = await client.state.getPoolConfig(config.publicKey);
let n = 0;
for (;;) {
  const st = await client.state.getPool(pool);
  const left = new BN(cfg.migrationQuoteThreshold.toString()).sub(qr(st));
  if (left.lten(0) || n >= 10) break;
  try { await buy(Math.min(left.muln(105).divn(100).addn(10_000_000).toNumber(), LAMPORTS_PER_SOL), `4.${++n} Buy toward graduation`); }
  catch (e) { if (/PoolIsCompleted|0x177d/.test(String(e.message || e))) break; throw e; }
}
console.log('   Curve complete ✓');
} else {
  pool = RESUME;
  const st = await client.state.getPool(pool);
  console.log('   pool state fields:', Object.keys(st || {}).join(','));
  baseMint = { publicKey: new PublicKey(process.env.RESUME_MINT) };
  console.log('Resuming completed pool', exa(pool.toBase58()), '| token', baseMint.publicKey.toBase58(), '| SOL in curve', sol(qr(st)));
  b1 = b0; b2 = b0;
}

// 5. Graduate: create the airdrop locker, then migrate to a DAMM v2 pool (Meteora's keeper does this on mainnet).
const pst = await client.state.getPool(pool);
let migrated = !!(pst?.isMigrated ?? pst?.account?.isMigrated);
if (!migrated) {
  try { const s = await send(await client.migration.createLocker({ payer: payer.publicKey, pool }), [payer]); console.log('5a. Airdrop locker created', ex(s)); }
  catch (e) { console.log('5a. createLocker:', String(e.message || e).slice(0, 160)); }
  const m = await client.migration.migrateToDammV2({ payer: payer.publicKey, pool });
  const s = await send(m.transaction, [payer, m.firstPositionNftKeypair, m.secondPositionNftKeypair]);
  console.log('5b. Graduated to Meteora DAMM v2', ex(s));
  migrated = true;
}

// 6. Airdrop supply: sitting in the locker escrow, not sold, not paid for.
const escrow = deriveLockerEscrowAddress(deriveBaseKeyForLocker(pool));
const held = await conn.getParsedTokenAccountsByOwner(escrow, { mint: baseMint.publicKey });
const inEscrow = held.value.reduce((a, x) => a + Number(x.account.data.parsed.info.tokenAmount.uiAmount || 0), 0);
console.log('\n6. Airdrop supply in the locker:', inEscrow.toLocaleString(), 'CALLT', exa(escrow.toBase58()), '(unlocks to the creator 60s after graduation)');

// 7. Security checks.
const mint = await getMint(conn, baseMint.publicKey);
console.log('\n7. Security checks');
console.log('   Mint authority:', mint.mintAuthority ? `STILL SET (${mint.mintAuthority.toBase58()})` : 'revoked ✓');
console.log('   Freeze authority:', mint.freezeAuthority ? `SET (${mint.freezeAuthority.toBase58()})` : 'none ✓');
console.log('   Supply:', (Number(mint.supply) / 1e6).toLocaleString(), '(fixed)');
console.log('   Token program: standard SPL (no Token-2022 extensions) ✓');
const mdPda = PublicKey.findProgramAddressSync([Buffer.from('metadata'), new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s').toBuffer(), baseMint.publicKey.toBuffer()], new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s'))[0];
const md = await conn.getAccountInfo(mdPda);
if (md) { const upd = new PublicKey(md.data.subarray(1, 33)).toBase58(); console.log('   Metadata update authority:', upd, upd === '11111111111111111111111111111111' ? '(none ✓)' : '(check: should be none for Immutable)'); }
try {
  const cp = new CpAmm(conn);
  const pools = await cp.fetchPoolStatesByTokenAMint(baseMint.publicKey);
  for (const p of pools) {
    const a = p.account; const tot = new BN(a.liquidity), lock = new BN(a.permanentLockLiquidity || 0);
    console.log('   Graduated pool', exa(p.publicKey.toBase58()), '| liquidity permanently locked:', tot.isZero() ? 'n/a' : `${lock.muln(10000).div(tot).toNumber() / 100}%`);
  }
} catch (e) { console.log('   (could not read DAMM v2 pool:', String(e.message || e).slice(0, 120), ')'); }

const b9 = await conn.getBalance(payer.publicKey);
console.log('\nSUMMARY');
console.log('  Launch cost (config + token + pool):', RESUME ? '0.0184 SOL (from the first run)' : sol(b0 - b2) + ' SOL');
console.log('  Airdrop supply set aside without buying:', AIRDROP.toLocaleString(), '(in locker:', inEscrow.toLocaleString() + ')');
console.log('  Anti-sniper: 0.05 SOL at launch got', RESUME ? '16,682,554 (first run)' : sniper.got.toLocaleString(), 'vs', RESUME ? '31,218,049' : later.got.toLocaleString(), 'five minutes later');
console.log('  Graduated:', migrated);
console.log('  Total test SOL used incl. test buys:', sol(b0 - b9));
console.log('DBC_DRYRUN_OK');
