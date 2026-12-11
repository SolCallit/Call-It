import 'server-only';
/**
 * Token launch on Meteora's Dynamic Bonding Curve, built server-side and signed by the admin's own wallet.
 * The server prepares each transaction (and signs only with one-time keys such as the new mint's address);
 * the wallet in the browser signs as payer. Same settings as scripts/meteora-dryrun/rehearsal.mjs.
 *
 * Only the TEST token can launch from here. The real $CALL needs its own settings and an explicit switch.
 */
import {
  ComputeBudgetProgram, Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, TransactionInstruction, TransactionMessage,
  VersionedTransaction, type Transaction,
} from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync, getMint } from '@solana/spl-token';
import BN from 'bn.js';
import * as anchor from '@coral-xyz/anchor';
import {
  DynamicBondingCurveClient, buildCurveWithMarketCap, BaseFeeMode, CollectFeeMode, MigrationOption, MigrationFeeOption,
  TokenType, TokenDecimal, TokenAuthorityOption, ActivationType, SwapMode, deriveBaseKeyForLocker, deriveLockerEscrowAddress,
  deriveDbcPoolAddress, LOCKER_PROGRAM_ID,
} from '@meteora-ag/dynamic-bonding-curve-sdk';
import { CpAmm } from '@meteora-ag/cp-amm-sdk';
import { rpcUrl } from '@/lib/solana/rpc';

export const TEST = {
  name: 'Callit Launch Test', symbol: 'CTEST',
  uri: 'https://raw.githubusercontent.com/SolCallit/call-it/meteora-devnet-dryrun/scripts/meteora-dryrun/ctest-metadata.json',
  supply: 1_000_000_000, airdrop: 400_000_000, startMc: 0.5, gradMc: 2.5, feeMin: 3, unlockSec: 60,
  startFeeBps: 5000, endFeeBps: 100,
};

export type LState = { config?: string; mint?: string; pool?: string; launchedAt?: number; graduatedAt?: number };
export type Prepared = { label: string; tx: string };

const conn = () => new Connection(rpcUrl(), 'confirmed');
const dbc = () => new DynamicBondingCurveClient(conn(), 'confirmed');
const key = (v: unknown, what: string) => { try { return new PublicKey(String(v)); } catch { throw new Error(`Bad ${what}`); } };
const lamports = (sol: number) => Math.round(sol * LAMPORTS_PER_SOL);

export function curve(p = TEST) {
  return buildCurveWithMarketCap({
    token: { tokenType: TokenType.SPLToken, tokenBaseDecimal: TokenDecimal.SIX, tokenQuoteDecimal: 9,
      tokenAuthorityOption: TokenAuthorityOption.Immutable, totalTokenSupply: p.supply, leftover: 0 },
    fee: {
      baseFeeParams: { baseFeeMode: BaseFeeMode.FeeSchedulerExponential,
        feeSchedulerParam: { startingFeeBps: p.startFeeBps, endingFeeBps: p.endFeeBps, numberOfPeriod: 60, totalDuration: p.feeMin * 60 } },
      dynamicFeeEnabled: true, collectFeeMode: CollectFeeMode.QuoteToken, creatorTradingFeePercentage: 0,
      poolCreationFee: 0, enableFirstSwapWithMinFee: false,
    },
    migration: { migrationOption: MigrationOption.MET_DAMM_V2, migrationFeeOption: MigrationFeeOption.FixedBps100,
      migrationFee: { feePercentage: 0, creatorFeePercentage: 0 } },
    liquidityDistribution: { partnerPermanentLockedLiquidityPercentage: 50, partnerLiquidityPercentage: 0,
      creatorPermanentLockedLiquidityPercentage: 50, creatorLiquidityPercentage: 0 },
    lockedVesting: { totalLockedVestingAmount: p.airdrop, numberOfVestingPeriod: 1, cliffUnlockAmount: p.airdrop - 1,
      totalVestingDuration: p.unlockSec + 1, cliffDurationFromMigrationTime: p.unlockSec },
    activationType: ActivationType.Timestamp,
    initialMarketCap: p.startMc, migrationMarketCap: p.gradMc,
  } as Parameters<typeof buildCurveWithMarketCap>[0]);
}

/** One wallet-signable v0 transaction. Adds a priority fee unless the SDK already set one. */
async function pack(ixs: TransactionInstruction[], payer: PublicKey, extra: Keypair[] = [], label = ''): Promise<Prepared> {
  const cb = ComputeBudgetProgram.programId;
  const has = ixs.some((i) => i.programId.equals(cb));
  const all = has ? ixs : [ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_000 }), ...ixs];
  const { blockhash } = await conn().getLatestBlockhash('confirmed');
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: all }).compileToV0Message();
  const vtx = new VersionedTransaction(msg);
  if (extra.length) vtx.sign(extra);
  return { label, tx: Buffer.from(vtx.serialize()).toString('base64') };
}
const ixsOf = (t: Transaction) => t.instructions;

async function holding(mint: PublicKey, owner: PublicKey) {
  const r = await conn().getParsedTokenAccountsByOwner(owner, { mint });
  return r.value.reduce((a, x) => a + Number((x.account.data as { parsed: { info: { tokenAmount: { uiAmount: number } } } }).parsed.info.tokenAmount.uiAmount || 0), 0);
}

export function plan() {
  const c = curve();
  return {
    name: TEST.name, symbol: TEST.symbol, supply: TEST.supply, airdrop: TEST.airdrop,
    startMc: TEST.startMc, gradMc: TEST.gradMc, toGraduateSol: Number(c.migrationQuoteThreshold) / LAMPORTS_PER_SOL,
    feeMin: TEST.feeMin, startFeePct: TEST.startFeeBps / 100, endFeePct: TEST.endFeeBps / 100, unlockSec: TEST.unlockSec,
  };
}

/** Launch: save the curve settings on-chain, then create the token and its curve. Two signatures. */
export async function launch(owner: PublicKey, treasury: PublicKey) {
  const config = Keypair.generate(), mint = Keypair.generate(), c = dbc();
  const t1 = await c.partner.createConfig2({ ...curve(), config: config.publicKey, feeClaimer: owner, leftoverReceiver: treasury,
    quoteMint: NATIVE_MINT, payer: owner } as Parameters<typeof c.partner.createConfig2>[0]);
  const t2 = await c.creator.createPool({ name: TEST.name, symbol: TEST.symbol, uri: TEST.uri, payer: owner, poolCreator: owner,
    config: config.publicKey, baseMint: mint.publicKey });
  const pool = deriveDbcPoolAddress(NATIVE_MINT, mint.publicKey, config.publicKey);
  return {
    txs: [await pack(ixsOf(t1), owner, [config], 'Save launch settings'), await pack(ixsOf(t2), owner, [mint], 'Create CTEST and its curve')],
    state: { config: config.publicKey.toBase58(), mint: mint.publicKey.toBase58(), pool: pool.toBase58() } as LState,
  };
}

export async function buy(owner: PublicKey, s: LState, sol: number) {
  if (!(sol > 0 && sol <= 2)) throw new Error('Buy between 0 and 2 SOL');
  const t = await dbc().pool.swap2({ owner, pool: key(s.pool, 'pool'), swapBaseForQuote: false, referralTokenAccount: null,
    swapMode: SwapMode.PartialFill, amountIn: new BN(lamports(sol)), minimumAmountOut: new BN(0) } as Parameters<ReturnType<typeof dbc>['pool']['swap2']>[0]);
  return { txs: [await pack(ixsOf(t), owner, [], `Buy with ${sol} SOL`)] };
}

export async function status(s: LState, owner?: PublicKey) {
  const c = dbc(), pool = key(s.pool, 'pool'), mint = key(s.mint, 'mint');
  const [st, cfg] = await Promise.all([c.state.getPool(pool), c.state.getPoolConfig(key(s.config, 'config'))]);
  // The SDK's types wrap the pool as { poolState }, but at runtime it can be the pool itself: read both.
  const v = ((st as unknown as { poolState?: Record<string, unknown> })?.poolState ?? st) as unknown as { quoteReserve?: BN; isMigrated?: number };
  const quote = Number(v?.quoteReserve?.toString() || 0), need = Number(cfg?.migrationQuoteThreshold?.toString() || 0);
  const escrow = deriveLockerEscrowAddress(deriveBaseKeyForLocker(pool));
  const [inLock, mine, bal] = await Promise.all([holding(mint, escrow), owner ? holding(mint, owner) : 0, owner ? conn().getBalance(owner) : 0]);
  return {
    curveSol: quote / LAMPORTS_PER_SOL, needSol: need / LAMPORTS_PER_SOL, leftSol: Math.max(0, need - quote) / LAMPORTS_PER_SOL,
    graduated: !!Number(v?.isMigrated || 0), escrow: escrow.toBase58(), inLock, walletTokens: mine, walletSol: bal / LAMPORTS_PER_SOL,
  };
}

/** Buy the rest of the curve so it graduates. On mainnet Meteora's keeper only migrates curves of 10+ SOL, so we migrate ourselves next. */
export async function fill(owner: PublicKey, s: LState) {
  const st = await status(s, owner);
  if (st.graduated || st.leftSol <= 0) return { txs: [], note: 'Curve already full.' };
  const sol = Math.min(2, Math.ceil((st.leftSol * 1.1 + 0.01) * 1000) / 1000);
  return buy(owner, s, sol);
}

export async function graduate(owner: PublicKey, s: LState) {
  const c = dbc(), pool = key(s.pool, 'pool');
  const out: Prepared[] = [];
  const escrow = deriveLockerEscrowAddress(deriveBaseKeyForLocker(pool));
  if (!(await conn().getAccountInfo(escrow))) out.push(await pack(ixsOf(await c.migration.createLocker({ payer: owner, pool })), owner, [], 'Create the airdrop lock'));
  const m = await c.migration.migrateToDammV2({ payer: owner, pool, dammConfig: undefined as never } as Parameters<typeof c.migration.migrateToDammV2>[0]);
  out.push(await pack(ixsOf(m.transaction), owner, [m.firstPositionNftKeypair, m.secondPositionNftKeypair], 'Graduate to a Meteora pool'));
  return { txs: out };
}

/** Pull the 40% airdrop supply out of the lock (Jupiter Lock) into the launch wallet. */
export async function claim(owner: PublicKey, s: LState) {
  const pool = key(s.pool, 'pool'), mint = key(s.mint, 'mint');
  const escrow = deriveLockerEscrowAddress(deriveBaseKeyForLocker(pool));
  const escrowToken = getAssociatedTokenAddressSync(mint, escrow, true), myToken = getAssociatedTokenAddressSync(mint, owner);
  const wallet = { publicKey: owner, signTransaction: async <T>(t: T) => t, signAllTransactions: async <T>(t: T[]) => t } as unknown as anchor.Wallet;
  const provider = new anchor.AnchorProvider(conn(), wallet, { commitment: 'confirmed' });
  const idl = await anchor.Program.fetchIdl(LOCKER_PROGRAM_ID, provider).catch(() => null);
  if (!idl) throw new Error('Couldn’t read the lock program on-chain. Claim at lock.jup.ag with this wallet instead.');
  const program = new anchor.Program(idl, provider);
  const names = idl.instructions.map((i) => i.name);
  const ix = names.includes('claim') ? 'claim' : names.find((n) => /^claim/.test(n));
  if (!ix) throw new Error('Lock program has no claim instruction. Claim at lock.jup.ag instead.');
  const max = new BN('18446744073709551615');
  const args = ix === 'claim' ? [max] : [max, null];
  const accounts = { escrow, escrowToken, recipient: owner, recipientToken: myToken, tokenProgram: TOKEN_PROGRAM_ID, mint, tokenMint: mint };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ins = await (program.methods as any)[ix](...args).accountsPartial(accounts).instruction();
  return { txs: [await pack([createAssociatedTokenAccountIdempotentInstruction(owner, myToken, owner, mint), ins], owner, [], 'Claim the airdrop supply')] };
}

export async function fees(owner: PublicKey, s: LState, treasury: PublicKey) {
  const t = await dbc().partner.claimPartnerTradingFeeToReceiver({ feeClaimer: owner, payer: owner, pool: key(s.pool, 'pool'),
    maxBaseAmount: new BN('18446744073709551615'), maxQuoteAmount: new BN('18446744073709551615'), receiver: treasury } as Parameters<ReturnType<typeof dbc>['partner']['claimPartnerTradingFeeToReceiver']>[0]);
  return { txs: [await pack(ixsOf(t), owner, [], 'Send trading fees to the treasury')] };
}

/** What RugCheck-type tools look at. */
export async function check(s: LState) {
  const mintKey = key(s.mint, 'mint'), c = conn();
  const m = await getMint(c, mintKey);
  const owner = (await c.getAccountInfo(mintKey))?.owner;
  const MP = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
  const md = await c.getAccountInfo(PublicKey.findProgramAddressSync([Buffer.from('metadata'), MP.toBuffer(), mintKey.toBuffer()], MP)[0]);
  const upd = md ? new PublicKey(md.data.subarray(1, 33)).toBase58() : null;
  const st = await status(s);
  let lockedPct: number | null = null;
  if (st.graduated) {
    const pools = await new CpAmm(c).fetchPoolStatesByTokenAMint(mintKey).catch(() => []);
    const a = pools[0]?.account as unknown as { liquidity: BN; permanentLockLiquidity?: BN } | undefined;
    if (a && !new BN(a.liquidity).isZero()) lockedPct = new BN(a.permanentLockLiquidity || 0).muln(10000).div(new BN(a.liquidity)).toNumber() / 100;
  }
  return {
    mintRevoked: !m.mintAuthority, freezeNone: !m.freezeAuthority, supply: Number(m.supply) / 1e6,
    plainSpl: !!owner?.equals(TOKEN_PROGRAM_ID), metadataLocked: upd === '11111111111111111111111111111111', graduated: st.graduated,
    liquidityLockedPct: lockedPct, inLock: st.inLock,
  };
}

/** Send a wallet-signed transaction and wait for it. */
export async function send(b64: string) {
  const c = conn(), raw = Buffer.from(b64, 'base64');
  const sig = await c.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
  const vtx = VersionedTransaction.deserialize(raw);
  const { blockhash } = { blockhash: vtx.message.recentBlockhash };
  const { lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  const r = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  if (r.value.err) throw new Error('Transaction failed on-chain: ' + JSON.stringify(r.value.err));
  return sig;
}
