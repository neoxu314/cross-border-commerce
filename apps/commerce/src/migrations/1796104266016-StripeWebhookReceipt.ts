import type {MigrationInterface,QueryRunner} from 'typeorm';

export class StripeWebhookReceipt1796104266016 implements MigrationInterface {
    async up(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query(`
            CREATE TABLE "stripe_webhook_receipt" (
                "environment" varchar(12) NOT NULL, "account" varchar(40) NOT NULL, "eventId" varchar(128) NOT NULL,
                "eventType" varchar(80) NOT NULL, "state" varchar(16) NOT NULL, "reason" varchar(32),
                "intentId" varchar(128), "refundId" varchar(128), "receivedAt" timestamptz NOT NULL DEFAULT now(),
                CONSTRAINT "PK_stripe_webhook_receipt" PRIMARY KEY ("environment", "account", "eventId")
            )
        `);
        await queryRunner.query('CREATE INDEX "IDX_stripe_webhook_pending" ON "stripe_webhook_receipt" ("state", "receivedAt")');
    }

    async down(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query('DROP TABLE "stripe_webhook_receipt"');
    }
}
