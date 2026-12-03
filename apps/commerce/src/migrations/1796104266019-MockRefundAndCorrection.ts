import type {MigrationInterface,QueryRunner} from 'typeorm';

export class MockRefundAndCorrection1796104266019 implements MigrationInterface {
    async up(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query(`
            CREATE TABLE "local_mock_refund_event" (
                "key" varchar(80) NOT NULL,
                "requestId" uuid NOT NULL,
                "sequence" integer NOT NULL,
                "result" jsonb NOT NULL,
                CONSTRAINT "PK_local_mock_refund_event" PRIMARY KEY ("key")
            )
        `);
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_local_mock_refund_sequence" ON "local_mock_refund_event" ("requestId", "sequence")');

        await queryRunner.query(`
            CREATE TABLE "local_refund_correction" (
                "id" uuid NOT NULL,
                "requestId" uuid NOT NULL,
                "refundId" integer NOT NULL,
                "paymentId" integer NOT NULL,
                "orderId" integer NOT NULL,
                "providerRefundId" varchar(128) NOT NULL,
                "previousStatus" varchar(32) NOT NULL,
                "observedStatus" varchar(32) NOT NULL,
                "reason" varchar(200) NOT NULL,
                "detectedAt" timestamptz NOT NULL,
                CONSTRAINT "PK_local_refund_correction" PRIMARY KEY ("id"),
                CONSTRAINT "FK_local_refund_correction_request" FOREIGN KEY ("requestId") REFERENCES "local_refund_request" ("id"),
                CONSTRAINT "FK_local_refund_correction_native" FOREIGN KEY ("refundId") REFERENCES "refund" ("id")
            )
        `);
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_local_refund_correction_event" ON "local_refund_correction" ("requestId", "providerRefundId", "observedStatus")');
    }

    async down(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query('DROP INDEX "IDX_local_refund_correction_event"');
        await queryRunner.query('DROP TABLE "local_refund_correction"');
        await queryRunner.query('DROP INDEX "IDX_local_mock_refund_sequence"');
        await queryRunner.query('DROP TABLE "local_mock_refund_event"');
    }
}
