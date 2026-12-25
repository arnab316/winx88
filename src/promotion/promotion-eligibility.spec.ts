import {
  assertAntiFraud,
  assertVerification,
  evaluateUniqueness,
  evaluateVerification,
} from './promotion-eligibility.helpers';

/**
 * These decide who gets paid a bonus, so the cases that matter are the edges:
 * the admin who typed a number the toggles cannot satisfy, the promotion
 * written before the thresholds existed, and the player who is one shared IP
 * away from being refused.
 */

/** A query runner that answers the two queries these helpers actually run. */
function runner(opts: {
  user?: { email?: boolean; phone?: boolean; profile?: string };
  /** Which uniqueness probes should come back with a row (i.e. a clash). */
  clashes?: string[];
}) {
  const u = opts.user ?? {};
  const clashes = opts.clashes ?? [];

  return {
    query: async (sql: string) => {
      const s = sql.replace(/\s+/g, ' ');

      if (s.includes('is_email_verified')) {
        return [
          {
            is_email_verified: !!u.email,
            phone_verified: !!u.phone,
            profile_status: u.profile ?? 'NONE',
          },
        ];
      }

      // Uniqueness probes all select 1 from user_promotion_claims. Which one
      // is which is identified by the column it joins on.
      if (s.includes('user_promotion_claims')) {
        if (s.includes('me.email')) return clashes.includes('email') ? [{ n: 1 }] : [];
        if (s.includes('user_phone_numbers')) {
          return clashes.includes('phone') ? [{ n: 1 }] : [];
        }
        if (s.includes('full_name')) return clashes.includes('name') ? [{ n: 1 }] : [];
        if (s.includes('ip_address')) return clashes.includes('ip') ? [{ n: 1 }] : [];
        if (s.includes('device_fingerprint')) {
          return clashes.includes('device') ? [{ n: 1 }] : [];
        }
        if (s.includes('deposits')) return clashes.includes('bank') ? [{ n: 1 }] : [];
      }
      return [];
    },
  } as any;
}

const promo = (over: Record<string, unknown> = {}) => ({
  id: 1,
  currency: 'BDT',
  ...over,
});

describe('verification threshold', () => {
  const allThree = {
    require_email_verified: true,
    require_phone_verified: true,
    require_profile_verified: true,
  };

  it('pays on one verification when the count is 1', async () => {
    // The case from the admin panel: mobile, email and profile all switched
    // on, Verify Count 1. Verifying the mobile alone qualifies.
    const qr = runner({ user: { phone: true } });
    await expect(
      assertVerification(qr, 7, promo({ ...allThree, verify_count: 1 })),
    ).resolves.toBeUndefined();
  });

  it('refuses when nothing is verified', async () => {
    const qr = runner({ user: {} });
    await expect(
      assertVerification(qr, 7, promo({ ...allThree, verify_count: 1 })),
    ).rejects.toThrow(/Verify your/);
  });

  it('treats a missing count as "all of them"', async () => {
    // Every promotion written before the column existed has NULL here, and
    // must keep behaving exactly as it did: all enabled toggles required.
    const qr = runner({ user: { phone: true } });
    await expect(
      assertVerification(qr, 7, promo({ ...allThree, verify_count: null })),
    ).rejects.toThrow();

    const full = runner({ user: { phone: true, email: true, profile: 'APPROVED' } });
    await expect(
      assertVerification(full, 7, promo({ ...allThree, verify_count: null })),
    ).resolves.toBeUndefined();
  });

  it('clamps a count higher than the number of toggles enabled', async () => {
    // Count 3 against one enabled toggle is an admin slip that would make
    // the promotion unwinnable. Treated as "all enabled" instead.
    const qr = runner({ user: { phone: true } });
    const state = await evaluateVerification(
      qr,
      7,
      promo({ require_phone_verified: true, verify_count: 3 }),
    );
    expect(state.required).toBe(1);
    expect(state.satisfied).toBe(1);
  });

  it('passes straight through when no verification is required', async () => {
    const qr = runner({ user: {} });
    await expect(
      assertVerification(qr, 7, promo({ verify_count: 2 })),
    ).resolves.toBeUndefined();
  });

  it('counts an unapproved profile as unverified', async () => {
    const qr = runner({ user: { profile: 'UNDER_REVIEW' } });
    const state = await evaluateVerification(
      qr,
      7,
      promo({ require_profile_verified: true }),
    );
    expect(state.satisfied).toBe(0);
  });

  it('names what is still missing, so support can answer the player', async () => {
    const qr = runner({ user: {} });
    await expect(
      assertVerification(
        qr,
        7,
        promo({ require_phone_verified: true, verify_count: 1 }),
      ),
    ).rejects.toThrow(/mobile number/);
  });
});

describe('uniqueness tolerance', () => {
  const ctx = { kind: 'REGISTRATION', ipAddress: '1.2.3.4' } as any;

  const checks = {
    unique_check_email: true,
    unique_check_phone: true,
    unique_check_ip_address: true,
  };

  it('refuses on the first clash when no violations are allowed', async () => {
    // violate_count 0 is the default and matches the behaviour before the
    // column existed.
    const qr = runner({ clashes: ['email'] });
    await expect(
      assertAntiFraud(qr, 7, promo({ ...checks, violate_count: 0 }), ctx),
    ).rejects.toThrow(/not available on this account/);
  });

  it('tolerates one clash when one is allowed', async () => {
    // Two players behind one mobile network share an IP. Before this, an
    // operator who wanted to allow that had to switch the check off for
    // everybody.
    const qr = runner({ clashes: ['ip'] });
    await expect(
      assertAntiFraud(qr, 7, promo({ ...checks, violate_count: 1 }), ctx),
    ).resolves.toBeUndefined();
  });

  it('still refuses once the tolerance is exceeded', async () => {
    const qr = runner({ clashes: ['ip', 'email'] });
    await expect(
      assertAntiFraud(qr, 7, promo({ ...checks, violate_count: 1 }), ctx),
    ).rejects.toThrow();
  });

  it('evaluates every enabled check, not just up to the first failure', async () => {
    // The count is only meaningful if all of them ran.
    const qr = runner({ clashes: ['email', 'phone', 'ip'] });
    const state = await evaluateUniqueness(qr, 7, promo({ ...checks }), ctx);
    expect(state.violated.map((v) => v.name).sort()).toEqual(['email', 'ip', 'phone']);
  });

  it('skips a check whose context is absent rather than failing it', async () => {
    // No fingerprint was supplied, so there is nothing to compare. That is
    // not a violation — it would refuse every player on a client that does
    // not send one.
    const qr = runner({ clashes: ['device'] });
    const state = await evaluateUniqueness(
      qr,
      7,
      promo({ unique_check_device_fp: true }),
      { kind: 'REGISTRATION' } as any,
    );
    expect(state.evaluated).toEqual([]);
    expect(state.violated).toEqual([]);
  });

  it('gives one reason, not the full list of what matched', async () => {
    // Enumerating every signal that matched is a map for evading them. The
    // player sees a single reason; the rest is in evaluateUniqueness for an
    // admin asking why.
    const qr = runner({ clashes: ['email', 'phone', 'ip'] });

    let message = '';
    await assertAntiFraud(qr, 7, promo({ ...checks, violate_count: 0 }), ctx).catch(
      (e) => {
        message = e.message;
      },
    );

    expect(message).toMatch(/not available on this account/);
    const mentioned = ['email', 'phone number', 'IP address'].filter((m) =>
      message.includes(m),
    );
    expect(mentioned).toHaveLength(1);
  });
});
