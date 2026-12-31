import { BadRequestException } from '@nestjs/common';

/**
 * How the player wants to receive a mobile-wallet withdrawal.
 *
 *   CASHOUT    - to an agent / cash-out number (bKash "Cash Out")
 *   SEND_MONEY - to a personal number (bKash "Send Money")
 *
 * The player only chooses wallet + type. WHICH gateway pays it (FirePay,
 * manual, a future one) is the admin's choice at approval time.
 */
export const PAYOUT_TYPES = ['CASHOUT', 'SEND_MONEY'] as const;
export type PayoutType = (typeof PAYOUT_TYPES)[number];

export const PAYOUT_TYPE_LABEL: Record<PayoutType, string> = {
  CASHOUT: 'Cash Out',
  SEND_MONEY: 'Send Money',
};

/** Mobile wallets that have Cash Out / Send Money. */
export const PAYOUT_WALLETS = ['bkash', 'nagad', 'rocket', 'upay'] as const;
export type PayoutWallet = (typeof PAYOUT_WALLETS)[number];

/**
 * Default when the admin has never touched a switch: Cash Out ON (how every
 * withdrawal worked before), Send Money OFF until an admin turns it on.
 */
const DEFAULT_ON: Record<PayoutType, boolean> = { CASHOUT: true, SEND_MONEY: false };

export type PayoutTypeSettings = Record<PayoutWallet, Record<PayoutType, boolean>>;

/** Which mobile wallet a withdrawal gateway is (by its name), or null. */
export function walletOfGateway(name: unknown): PayoutWallet | null {
  const n = String(name ?? '').toLowerCase();
  return PAYOUT_WALLETS.find((w) => n.includes(w)) ?? null;
}

/**
 * Read a payout type from a request. Missing = CASHOUT (old player pages
 * send nothing, and Cash Out is what they always meant). Anything else that
 * is not a known type is refused.
 */
export function parsePayoutType(raw: unknown): PayoutType {
  if (raw === undefined || raw === null || raw === '') return 'CASHOUT';
  const v = String(raw).trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (v === 'CASH_OUT') return 'CASHOUT';
  if ((PAYOUT_TYPES as readonly string[]).includes(v)) return v as PayoutType;
  throw new BadRequestException(`payoutType must be one of: ${PAYOUT_TYPES.join(', ')}`);
}

/** Idempotent. Run by migration 2500000000000 and again at boot. */
export const PAYOUT_TYPE_SCHEMA_SQL: string[] = [
  // What the player chose. NULL on withdrawals made before this existed.
  `ALTER TABLE public.withdrawals ADD COLUMN IF NOT EXISTS payout_type VARCHAR(20)`,
  `CREATE TABLE IF NOT EXISTS public.withdrawal_payout_types (
     wallet       VARCHAR(20) NOT NULL,
     payout_type  VARCHAR(20) NOT NULL,
     enabled      BOOLEAN     NOT NULL,
     updated_by   INTEGER,
     updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     PRIMARY KEY (wallet, payout_type)
   )`,
];

type Db = { query: (sql: string, params?: any[]) => Promise<any> };

let schemaReady: Promise<void> | undefined;

/** Creates the column/table once per process. Retries after a failure. */
export function ensurePayoutTypeSchema(db: Db): Promise<void> {
  schemaReady ??= (async () => {
    for (const sql of PAYOUT_TYPE_SCHEMA_SQL) await db.query(sql);
  })().catch((err) => {
    schemaReady = undefined;
    throw err;
  });
  return schemaReady;
}

/** For tests only. */
export function resetPayoutTypeSchemaCache() {
  schemaReady = undefined;
}

export async function readPayoutTypes(db: Db): Promise<PayoutTypeSettings> {
  await ensurePayoutTypeSchema(db);
  const rows: Array<{ wallet: string; payout_type: string; enabled: boolean }> =
    await db.query(
      `SELECT wallet, payout_type, enabled FROM public.withdrawal_payout_types`,
    );
  const out = {} as PayoutTypeSettings;
  for (const w of PAYOUT_WALLETS) out[w] = { ...DEFAULT_ON };
  for (const r of rows ?? []) {
    const w = r.wallet as PayoutWallet;
    const t = r.payout_type as PayoutType;
    if (out[w] && (PAYOUT_TYPES as readonly string[]).includes(t)) {
      out[w][t] = r.enabled === true;
    }
  }
  return out;
}

export async function setPayoutType(
  db: Db,
  walletRaw: string,
  typeRaw: string,
  enabled: boolean,
  adminId: number | null,
): Promise<PayoutTypeSettings> {
  const wallet = String(walletRaw || '').toLowerCase() as PayoutWallet;
  if (!PAYOUT_WALLETS.includes(wallet)) {
    throw new BadRequestException(`wallet must be one of: ${PAYOUT_WALLETS.join(', ')}`);
  }
  const type = parsePayoutType(typeRaw);
  await ensurePayoutTypeSchema(db);
  await db.query(
    `INSERT INTO public.withdrawal_payout_types (wallet, payout_type, enabled, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (wallet, payout_type) DO UPDATE
       SET enabled = EXCLUDED.enabled,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()`,
    [wallet, type, enabled, adminId],
  );
  return readPayoutTypes(db);
}
