// src/promotion/promotion-eligibility.helpers.ts
//
// Drop-in helpers used by PromotionEngineService.apply().
// Pulled into its own file so the existing engine doesn't get cluttered.
//
// HOW TO WIRE INTO promotion-engine.service.ts:
//   1. Import: `import * as Eligibility from './promotion-eligibility.helpers';`
//   2. Update apply() signature to accept ApplyContext (adds device,
//      ipAddress, deviceFingerprint).
//   3. Inside apply(), AFTER loading `promotion` row and BEFORE computing
//      bonusAmount, call:
//          await Eligibility.assertEligible(qr, userId, promotion, context);
//   4. When inserting into user_promotion_claims, also write
//      ip_address and device_fingerprint columns.

import {
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { QueryRunner } from 'typeorm';

export interface ApplyContext {
  kind: string;                       // 'DEPOSIT' | 'PROMOCODE' | 'REGISTRATION' | 'MANUAL'
  depositAmount?: number;
  device?: 'DESKTOP' | 'MOBILE_WEB' | 'APP';
  ipAddress?: string;
  deviceFingerprint?: string;
  bankAccount?: string;
}

/**
 * Master check. Throws on first failure with a descriptive message.
 * Each individual check is also exported so admins can preview
 * eligibility (e.g. "why didn't this player see this promo?").
 */
export async function assertEligible(
  qr: QueryRunner,
  userId: number,
  promotion: any,
  ctx: ApplyContext,
): Promise<void> {
  assertDevice(promotion, ctx);
  assertApplyAmountMin(promotion, ctx);
  await assertVerification(qr, userId, promotion);
  await assertFrequencyAndCooldown(qr, userId, promotion);
  await assertAntiFraud(qr, userId, promotion, ctx);
}

// ─── Device targeting ───────────────────────────────────────────
export function assertDevice(promotion: any, ctx: ApplyContext): void {
  const allowed: string[] = Array.isArray(promotion.device_types)
    ? promotion.device_types
    : JSON.parse(promotion.device_types ?? '[]');

  if (!allowed.length) return;          // unrestricted
  if (!ctx.device) return;              // can't enforce if caller didn't say
  if (!allowed.includes(ctx.device)) {
    throw new ForbiddenException(
      `This promotion is not available on ${ctx.device}`,
    );
  }
}

// ─── Apply amount minimum (separate from deposit min) ───────────
export function assertApplyAmountMin(promotion: any, ctx: ApplyContext): void {
  if (promotion.apply_amount_min === null || promotion.apply_amount_min === undefined) return;
  const required = parseFloat(promotion.apply_amount_min);
  if (!required) return;

  const supplied = ctx.depositAmount ?? 0;
  if (supplied < required) {
    throw new BadRequestException(
      `Minimum apply amount is ${required} ${promotion.currency}`,
    );
  }
}

// ─── Verification gates ─────────────────────────────────────────
//
// The enabled toggles are CANDIDATES, not requirements, and `verify_count`
// says how many of them a player needs. With mobile, email and profile all
// switched on and a count of 1, verifying any one of them qualifies.
//
// verify_count NULL means "all of them", which is how this behaved before
// the column existed — so every promotion written before it keeps its rule.
//
// Returns the detail rather than only throwing, because an admin asking
// "why did this player not get the bonus?" needs to see which checks passed,
// not just that the gate failed.
export interface VerificationState {
  required: number;
  satisfied: number;
  checks: Array<{ name: string; enabled: boolean; passed: boolean }>;
}

export async function evaluateVerification(
  qr: QueryRunner,
  userId: number,
  promotion: any,
): Promise<VerificationState> {
  const enabled = [
    { name: 'email', on: !!promotion.require_email_verified },
    { name: 'phone', on: !!promotion.require_phone_verified },
    { name: 'profile', on: !!promotion.require_profile_verified },
  ];
  const active = enabled.filter((e) => e.on);

  if (!active.length) {
    return { required: 0, satisfied: 0, checks: [] };
  }

  const rows = await qr.query(
    `SELECT u.is_email_verified,
            (SELECT BOOL_OR(is_verified) FROM user_phone_numbers WHERE user_id = u.id) AS phone_verified,
            COALESCE((SELECT status FROM user_verifications WHERE user_id = u.id LIMIT 1), 'NONE') AS profile_status
     FROM users u
     WHERE u.id = $1
     LIMIT 1`,
    [userId],
  );
  if (!rows.length) throw new ForbiddenException('User not found');
  const u = rows[0];

  const passedBy: Record<string, boolean> = {
    email: !!u.is_email_verified,
    phone: !!u.phone_verified,
    profile: u.profile_status === 'APPROVED',
  };

  const checks = enabled.map((e) => ({
    name: e.name,
    enabled: e.on,
    passed: e.on && passedBy[e.name],
  }));

  // Clamped to what is actually switched on: a count of 3 against two
  // enabled toggles is an admin mistake that would make the promotion
  // impossible to win, which is worse than treating it as "all of them".
  const required =
    promotion.verify_count === null || promotion.verify_count === undefined
      ? active.length
      : Math.min(Math.max(Number(promotion.verify_count), 0), active.length);

  return {
    required,
    satisfied: checks.filter((c) => c.passed).length,
    checks,
  };
}

export async function assertVerification(
  qr: QueryRunner,
  userId: number,
  promotion: any,
): Promise<void> {
  const state = await evaluateVerification(qr, userId, promotion);
  if (state.satisfied >= state.required) return;

  const missing = state.checks
    .filter((c) => c.enabled && !c.passed)
    .map((c) => ({ email: 'email', phone: 'mobile number', profile: 'profile' })[c.name])
    .join(', ');

  throw new ForbiddenException(
    state.required === 1
      ? `Verify your ${missing} to claim this promotion`
      : `This promotion needs ${state.required} verifications; you have ` +
          `${state.satisfied}. Still to verify: ${missing}`,
  );
}

/**
 * "7 hours", "45 minutes", "2 days". Rounded UP, so the promotion really is
 * available when the message says it will be. Hours run to two days, so "just
 * over a day" never reads as two.
 */
export function humaniseWait(ms: number): string {
  const unit = (n: number, name: string) => `${n} ${name}${n === 1 ? '' : 's'}`;
  const mins = Math.max(1, Math.ceil(ms / 60_000));
  if (mins < 60) return unit(mins, 'minute');
  const hours = Math.ceil(ms / 3_600_000);
  if (hours < 48) return unit(hours, 'hour');
  return unit(Math.ceil(ms / 86_400_000), 'day');
}

/**
 * A rule that says "not yet", not "something went wrong". `code` lets the
 * player site show it as a notice instead of an error; `message` stays a plain
 * string so every caller that reads it keeps working.
 */
function notYet(code: string, message: string, retryAt?: Date): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    message,
    code,
    retryAt: retryAt?.toISOString(),
  });
}

/** The per-player limit is used up. Shared with the engine's own earlier check. */
export function alreadyClaimed(maxPerUser: number): ForbiddenException {
  return notYet(
    'PROMO_MAX_USES',
    maxPerUser === 1
      ? 'You have already claimed this promotion.'
      : `You have already claimed this promotion ${maxPerUser} times.`,
  );
}

// ─── Frequency / cooldown ───────────────────────────────────────
export async function assertFrequencyAndCooldown(
  qr: QueryRunner,
  userId: number,
  promotion: any,
): Promise<void> {
  // 1. max_uses_per_user — already enforced by engine, but doubled here for safety
  const usageRows = await qr.query(
    `SELECT COUNT(*)::int AS n,
            MAX(claimed_at) AS last_claimed_at
     FROM user_promotion_claims
     WHERE user_id = $1 AND promotion_id = $2
       AND status IN ('PENDING','APPLIED','APPROVED','ACTIVE','COMPLETED')`,
    [userId, promotion.id],
  );
  const usage = usageRows[0] ?? { n: 0, last_claimed_at: null };

  const maxPerUser = Number(promotion.max_uses_per_user ?? 1);
  if (promotion.frequency !== 'UNLIMITED' && usage.n >= maxPerUser) {
    // Runs BEFORE the frequency window: a RECURRING_DAILY promotion left at the
    // default max_uses_per_user = 1 is really one-time.
    throw alreadyClaimed(maxPerUser);
  }

  // 2. frequency window
  if (usage.last_claimed_at) {
    const last = new Date(usage.last_claimed_at);
    const now = new Date();
    const diffMs = now.getTime() - last.getTime();

    const windowMs = (() => {
      switch (promotion.frequency) {
        case 'RECURRING_DAILY':   return 24  * 60 * 60 * 1000;
        case 'RECURRING_WEEKLY':  return 7   * 24 * 60 * 60 * 1000;
        case 'RECURRING_MONTHLY': return 30  * 24 * 60 * 60 * 1000;
        default:                  return 0;
      }
    })();

    if (windowMs && diffMs < windowMs) {
      throw notYet(
        'PROMO_FREQUENCY',
        'You have already claimed this promotion. You can claim it again in ' +
          `${humaniseWait(windowMs - diffMs)}.`,
        new Date(last.getTime() + windowMs),
      );
    }
  }

  // 3. cooldown (additional explicit cooldown override)
  if (promotion.cooldown_seconds && usage.last_claimed_at) {
    const cooldownMs = Number(promotion.cooldown_seconds) * 1000;
    const last = new Date(usage.last_claimed_at).getTime();
    const diff = Date.now() - last;
    if (diff < cooldownMs) {
      throw notYet(
        'PROMO_COOLDOWN',
        `Please wait ${humaniseWait(cooldownMs - diff)} before claiming this promotion again.`,
        new Date(last + cooldownMs),
      );
    }
  }
}

// ─── Anti-fraud uniqueness ──────────────────────────────────────
//
// Each enabled flag asks: has any OTHER user already claimed this promotion
// while sharing this identifier with the player in front of us?
//
// Every enabled check is now evaluated rather than throwing on the first
// hit, and `violate_count` says how many may fail before the player is
// refused. 0 — the default, and the behaviour before the column existed —
// means none.
//
// The threshold exists because these signals are not equally damning. Two
// players on one mobile network share an IP; a brother and sister share a
// tablet. An operator who wants to tolerate one coincidence had no option
// but to switch the check off for everybody, which is strictly worse.
export interface UniquenessState {
  allowed: number;
  violated: Array<{ name: string; reason: string }>;
  evaluated: string[];
}

export async function evaluateUniqueness(
  qr: QueryRunner,
  userId: number,
  promotion: any,
  ctx: ApplyContext,
): Promise<UniquenessState> {
  const violated: Array<{ name: string; reason: string }> = [];
  const evaluated: string[] = [];

  /** Run one check. A query that cannot run is not a violation. */
  const check = async (
    name: string,
    enabled: boolean,
    reason: string,
    sql: string,
    params: any[],
  ) => {
    if (!enabled) return;
    evaluated.push(name);
    const rows = await qr.query(sql, params).catch(() => []);
    if (rows.length) violated.push({ name, reason });
  };

  await check(
    'email',
    !!promotion.unique_check_email,
    'an account with the same email has already claimed it',
    `SELECT 1
       FROM user_promotion_claims upc
       JOIN users me   ON me.id  = $1
       JOIN users them ON them.id = upc.user_id
      WHERE upc.promotion_id = $2
        AND upc.user_id != $1
        AND them.email IS NOT NULL
        AND me.email IS NOT NULL
        AND LOWER(them.email) = LOWER(me.email)
      LIMIT 1`,
    [userId, promotion.id],
  );

  await check(
    'phone',
    !!promotion.unique_check_phone,
    'an account with the same phone number has already claimed it',
    `SELECT 1
       FROM user_promotion_claims upc
      WHERE upc.promotion_id = $1
        AND upc.user_id != $2
        AND upc.user_id IN (
          SELECT user_id FROM user_phone_numbers
           WHERE phone_number IN (
             SELECT phone_number FROM user_phone_numbers WHERE user_id = $2
           )
        )
      LIMIT 1`,
    [promotion.id, userId],
  );

  // Names are compared case- and whitespace-insensitively, and a blank name
  // never matches: otherwise every player who left it empty would collide
  // with every other, and the first one to claim would lock out the rest.
  await check(
    'name',
    !!promotion.unique_check_name,
    'an account with the same name has already claimed it',
    `SELECT 1
       FROM user_promotion_claims upc
       JOIN users me   ON me.id  = $1
       JOIN users them ON them.id = upc.user_id
      WHERE upc.promotion_id = $2
        AND upc.user_id != $1
        AND NULLIF(BTRIM(COALESCE(me.full_name, '')), '') IS NOT NULL
        AND LOWER(BTRIM(them.full_name)) = LOWER(BTRIM(me.full_name))
      LIMIT 1`,
    [userId, promotion.id],
  );

  await check(
    'ip',
    !!promotion.unique_check_ip_address && !!ctx.ipAddress,
    'this promotion has already been claimed from this IP address',
    `SELECT 1 FROM user_promotion_claims
      WHERE promotion_id = $1 AND user_id != $2 AND ip_address = $3
      LIMIT 1`,
    [promotion.id, userId, ctx.ipAddress],
  );

  await check(
    'device',
    !!promotion.unique_check_device_fp && !!ctx.deviceFingerprint,
    'this promotion has already been claimed from this device',
    `SELECT 1 FROM user_promotion_claims
      WHERE promotion_id = $1 AND user_id != $2 AND device_fingerprint = $3
      LIMIT 1`,
    [promotion.id, userId, ctx.deviceFingerprint],
  );

  await check(
    'bank',
    !!promotion.unique_check_bank_account && !!ctx.bankAccount,
    'this promotion has already been claimed with this bank account',
    `SELECT 1
       FROM user_promotion_claims upc
       JOIN deposits d ON d.id = upc.deposit_id
      WHERE upc.promotion_id = $1
        AND upc.user_id != $2
        AND d.account_number = $3
      LIMIT 1`,
    [promotion.id, userId, ctx.bankAccount],
  );

  return {
    allowed: Math.max(Number(promotion.violate_count ?? 0), 0),
    violated,
    evaluated,
  };
}

export async function assertAntiFraud(
  qr: QueryRunner,
  userId: number,
  promotion: any,
  ctx: ApplyContext,
): Promise<void> {
  const state = await evaluateUniqueness(qr, userId, promotion, ctx);
  if (state.violated.length <= state.allowed) return;

  // The player is told one reason, not the full list. Spelling out exactly
  // which signals matched is a guide to evading them.
  throw new ForbiddenException(
    `This promotion is not available on this account: ${state.violated[0].reason}`,
  );
}
