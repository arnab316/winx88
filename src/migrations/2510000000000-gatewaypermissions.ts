import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * RBAC catalog entries for the admin Gateways page and FirePay payouts:
 *   gateways.view     — see the page and the FirePay / withdrawal-type switches
 *   gateways.edit     — flip those switches
 *   withdraw.approved — pay, send, resolve or re-check a withdrawal payout
 *   deposit.approved  — re-check stuck FirePay deposits
 *
 * The last two are the keys the admin panel's role editor already grants for
 * its Approve buttons, so the API and the buttons agree on who may pay.
 *
 * Granted to SUPER_ADMIN and ADMIN; other roles get them in the role editor.
 * Idempotent.
 */
export class GatewayPermissions2510000000000 implements MigrationInterface {
  name = 'GatewayPermissions2510000000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      INSERT INTO public.admin_permissions (resource, action, description) VALUES
        ('gateways','view','View payment gateways and FirePay settings'),
        ('gateways','edit','Change FirePay and withdrawal type settings'),
        ('withdraw','approved','Approve withdrawal and view approved withdrawals'),
        ('deposit','approved','Approve deposit and view approved deposits')
      ON CONFLICT (resource, action) DO NOTHING;
    `);
    await q.query(`
      INSERT INTO public.admin_role_permissions (role_id, permission_id)
      SELECT r.id, p.id FROM public.admin_roles r, public.admin_permissions p
      WHERE r.code IN ('SUPER_ADMIN', 'ADMIN')
        AND (p.resource = 'gateways'
             OR (p.resource IN ('withdraw', 'deposit') AND p.action = 'approved'))
      ON CONFLICT DO NOTHING;
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    // withdraw.approved / deposit.approved may predate this migration (the role
    // editor creates them on first grant), so only the new section is removed.
    await q.query(`DELETE FROM public.admin_permissions WHERE resource = 'gateways';`);
  }
}
