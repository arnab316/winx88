import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Make the admin panel's "Verify Count" and "Violate Count" real.
 *
 * Both fields have been on the Promotion Settings form for a while, and
 * neither was ever sent to the API or stored. An admin typing into them was
 * changing nothing, which is worse than the fields not existing: the panel
 * was describing a rule the engine did not enforce.
 *
 * ── verify_count ────────────────────────────────────────────────────────
 *
 * Turns the Verify toggles from a list of REQUIREMENTS into a list of
 * CANDIDATES plus a threshold. With mobile, email and profile all switched
 * on and verify_count = 1, verifying any one of them qualifies.
 *
 * NULL means "all of them", which is exactly how the engine behaves today.
 * Every existing promotion therefore keeps its current rule untouched —
 * this column only changes behaviour where an admin deliberately sets it.
 *
 * ── violate_count ───────────────────────────────────────────────────────
 *
 * How many of the enabled KYC uniqueness checks a player may fail and still
 * qualify. 0 — the default, and today's behaviour — means none: one shared
 * email with an existing claimant is enough to refuse.
 *
 * It exists because these signals are not equally damning. Two players
 * behind one mobile network NAT share an IP; two family members share a
 * device. A threshold lets an operator say "one coincidence is tolerable,
 * two is a duplicate account" rather than having to switch the check off
 * entirely for everyone.
 *
 * ── unique_check_name ───────────────────────────────────────────────────
 *
 * The one toggle on that panel with no column behind it that can actually
 * be implemented. "Unique Password" cannot: passwords are bcrypt hashes
 * with a per-user salt, so two players with the identical password have
 * completely different hashes and no query can match them. That toggle is
 * deliberately left without a column rather than given one that would
 * silently never fire.
 */
export class PromotionVerifyCounts2480000000000 implements MigrationInterface {
  name = 'PromotionVerifyCounts2480000000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE public.promotions
        ADD COLUMN IF NOT EXISTS verify_count      INTEGER,
        ADD COLUMN IF NOT EXISTS violate_count     INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS unique_check_name BOOLEAN NOT NULL DEFAULT FALSE;
    `);

    await q.query(`
      ALTER TABLE public.promotions
        ADD CONSTRAINT chk_promotions_verify_count
        CHECK (verify_count IS NULL OR verify_count >= 0);
    `);
    await q.query(`
      ALTER TABLE public.promotions
        ADD CONSTRAINT chk_promotions_violate_count
        CHECK (violate_count >= 0);
    `);

    /**
     * Which verification event last caused us to look at a player.
     *
     * A free reward gated on "verify your mobile" cannot be awarded at
     * registration — the player has not verified anything yet, and the
     * signup award runs inside the registration transaction. Eligibility has
     * to be re-examined when they verify, which means something must record
     * that we looked, so a player who verifies a phone, then an email, then
     * a profile is not paid three times for the same promotion.
     *
     * The unique index is the real guard. Nothing relies on reading this
     * table to decide: it exists so the database refuses a second award.
     */
    await q.query(`
      CREATE TABLE IF NOT EXISTS public.promotion_auto_awards (
        id           BIGSERIAL    PRIMARY KEY,
        user_id      BIGINT       NOT NULL,
        promotion_id BIGINT       NOT NULL,
        trigger      VARCHAR(32)  NOT NULL,
        claim_id     BIGINT,
        awarded_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        CONSTRAINT promotion_auto_awards_user_fk FOREIGN KEY (user_id)
          REFERENCES public.users(id) ON DELETE CASCADE
      );
    `);

    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_promotion_auto_awards_once
        ON public.promotion_auto_awards (user_id, promotion_id);
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS public.promotion_auto_awards;`);
    await q.query(`
      ALTER TABLE public.promotions
        DROP CONSTRAINT IF EXISTS chk_promotions_violate_count,
        DROP CONSTRAINT IF EXISTS chk_promotions_verify_count;
    `);
    await q.query(`
      ALTER TABLE public.promotions
        DROP COLUMN IF EXISTS unique_check_name,
        DROP COLUMN IF EXISTS violate_count,
        DROP COLUMN IF EXISTS verify_count;
    `);
  }
}
