import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Notification templates for promotion claims (en + bn):
 *
 *   PROMOTION_CLAIMED    credited, wagering started
 *   PROMOTION_PENDING    accepted but NOT paid, waiting on an admin
 *   PROMOTION_APPROVED   credited through an admin's approval
 *
 * They open the Turnover page, where the wagering target is shown.
 * Idempotent; an edited template is never overwritten.
 */
export class PromotionNotifications2520000000000 implements MigrationInterface {
  name = 'PromotionNotifications2520000000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      INSERT INTO public.notification_templates
        (event_key, category, channels, title_en, body_en, title_bn, body_bn, deep_link, icon)
      VALUES
        ('PROMOTION_CLAIMED', 'TRANSACTIONAL', '{IN_APP,SOCKET}',
         'Bonus added', '{{title}} added successfully.',
         'বোনাস যোগ হয়েছে', '{{title}} সফলভাবে যোগ করা হয়েছে।',
         '/profile/turnover', 'gift'),
        ('PROMOTION_PENDING', 'TRANSACTIONAL', '{IN_APP,SOCKET}',
         'Bonus request received',
         '{{title}}: your request for {{amount}} is waiting for approval. Nothing has been added yet.',
         'বোনাসের অনুরোধ পাওয়া গেছে',
         '{{title}}: {{amount}} এর জন্য আপনার অনুরোধ অনুমোদনের অপেক্ষায়। এখনও কিছু যোগ করা হয়নি।',
         '/profile/turnover', 'clock'),
        ('PROMOTION_APPROVED', 'TRANSACTIONAL', '{IN_APP,SOCKET}',
         'Bonus approved', '{{title}} added successfully.',
         'বোনাস অনুমোদিত', '{{title}} সফলভাবে যোগ করা হয়েছে।',
         '/profile/turnover', 'gift')
      ON CONFLICT (event_key) DO NOTHING;
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const table of ['notification_outbox', 'notification_templates']) {
      await q.query(`
        DELETE FROM public.${table}
         WHERE event_key IN ('PROMOTION_CLAIMED','PROMOTION_PENDING','PROMOTION_APPROVED');
      `);
    }
  }
}
