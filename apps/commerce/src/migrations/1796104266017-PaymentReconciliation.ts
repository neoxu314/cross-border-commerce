import type {MigrationInterface,QueryRunner} from 'typeorm';

export class PaymentReconciliation1796104266017 implements MigrationInterface {
    async up(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query(`ALTER TABLE "local_payment_attempt"
            ADD COLUMN "paymentId" integer, ADD COLUMN "reconcileAfter" timestamptz DEFAULT now(),
            ADD CONSTRAINT "FK_local_payment_native" FOREIGN KEY ("paymentId") REFERENCES "payment"("id")`);
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_local_payment_native" ON "local_payment_attempt" ("paymentId")');
        await queryRunner.query(`CREATE INDEX "IDX_local_payment_reconcile" ON "local_payment_attempt" ("reconcileAfter")
            WHERE "closedAt" IS NULL AND "reconcileAfter" IS NOT NULL`);
    }

    async down(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query('DROP INDEX "IDX_local_payment_reconcile"');
        await queryRunner.query('DROP INDEX "IDX_local_payment_native"');
        await queryRunner.query(`ALTER TABLE "local_payment_attempt"
            DROP CONSTRAINT "FK_local_payment_native", DROP COLUMN "paymentId", DROP COLUMN "reconcileAfter"`);
    }
}
