import type {MigrationInterface,QueryRunner} from 'typeorm';

export class LocalRefundRequest1796104266018 implements MigrationInterface {
    async up(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query(`
            CREATE TABLE "local_refund_request" (
                "id" uuid NOT NULL,
                "clientRequestId" varchar(64) NOT NULL,
                "operationKey" varchar(80) NOT NULL,
                "attemptId" uuid NOT NULL,
                "orderId" integer NOT NULL,
                "paymentId" integer NOT NULL,
                "refundId" integer NOT NULL,
                "channel" varchar(32) NOT NULL,
                "environment" varchar(12) NOT NULL,
                "account" varchar(40) NOT NULL,
                "currency" varchar(3) NOT NULL,
                "intentId" varchar(64) NOT NULL,
                "amountMinor" integer NOT NULL,
                "shippingMinor" integer NOT NULL,
                "reason" varchar(200) NOT NULL,
                "lines" jsonb NOT NULL,
                "requestDigest" varchar(64) NOT NULL,
                "state" varchar(20) NOT NULL,
                "providerRefundId" varchar(128),
                "providerStatus" varchar(32),
                "failureReason" varchar(200),
                "requestedByUserId" integer NOT NULL,
                "createdAt" timestamptz NOT NULL,
                "updatedAt" timestamptz NOT NULL,
                "reconcileAfter" timestamptz,
                "closedAt" timestamptz,
                CONSTRAINT "PK_local_refund_request" PRIMARY KEY ("id"),
                CONSTRAINT "FK_local_refund_attempt" FOREIGN KEY ("attemptId") REFERENCES "local_payment_attempt" ("id"),
                CONSTRAINT "FK_local_refund_payment" FOREIGN KEY ("paymentId") REFERENCES "payment" ("id"),
                CONSTRAINT "FK_local_refund_native" FOREIGN KEY ("refundId") REFERENCES "refund" ("id")
            )
        `);
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_local_refund_client" ON "local_refund_request" ("paymentId", "clientRequestId")');
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_local_refund_operation" ON "local_refund_request" ("operationKey")');
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_local_refund_native" ON "local_refund_request" ("refundId")');
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_local_refund_provider" ON "local_refund_request" ("environment", "account", "providerRefundId") WHERE "providerRefundId" IS NOT NULL');
        await queryRunner.query('CREATE INDEX "IDX_local_refund_reconcile" ON "local_refund_request" ("reconcileAfter") WHERE "closedAt" IS NULL AND "reconcileAfter" IS NOT NULL');
    }

    async down(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query('DROP INDEX "IDX_local_refund_reconcile"');
        await queryRunner.query('DROP INDEX "IDX_local_refund_provider"');
        await queryRunner.query('DROP INDEX "IDX_local_refund_native"');
        await queryRunner.query('DROP INDEX "IDX_local_refund_operation"');
        await queryRunner.query('DROP INDEX "IDX_local_refund_client"');
        await queryRunner.query('DROP TABLE "local_refund_request"');
    }
}
