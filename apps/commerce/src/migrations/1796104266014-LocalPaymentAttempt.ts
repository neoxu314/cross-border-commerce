import type {MigrationInterface,QueryRunner} from 'typeorm';

export class LocalPaymentAttempt1796104266014 implements MigrationInterface {
    async up(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query(`
            CREATE TABLE "local_payment_attempt" (
                "id" uuid NOT NULL, "quoteVersion" varchar(64) NOT NULL,
                "orderId" integer NOT NULL, "sessionId" integer NOT NULL,
                "channel" varchar(32) NOT NULL, "environment" varchar(12) NOT NULL, "account" varchar(40) NOT NULL,
                "currency" varchar(3) NOT NULL, "amountMinor" integer NOT NULL,
                "state" varchar(20) NOT NULL, "intentId" varchar(64),
                "createdAt" timestamptz NOT NULL, "expiresAt" timestamptz NOT NULL, "closedAt" timestamptz,
                CONSTRAINT "PK_local_payment_attempt" PRIMARY KEY ("id"),
                CONSTRAINT "FK_local_payment_hold" FOREIGN KEY ("quoteVersion") REFERENCES "inventory_hold" ("quoteVersion")
            )
        `);
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_local_payment_active" ON "local_payment_attempt" ("orderId") WHERE "closedAt" IS NULL');
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_local_payment_quote" ON "local_payment_attempt" ("quoteVersion")');
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_local_payment_intent" ON "local_payment_attempt" ("environment", "account", "intentId")');
        await queryRunner.query(`
            CREATE TABLE "local_payment_operation" (
                "key" varchar(64) NOT NULL, "attemptId" uuid NOT NULL, "kind" varchar(8) NOT NULL,
                "round" integer NOT NULL, "credentialDigest" varchar(64),
                "createdAt" timestamptz NOT NULL, "completedAt" timestamptz,
                CONSTRAINT "PK_local_payment_operation" PRIMARY KEY ("key"),
                CONSTRAINT "FK_local_payment_operation_attempt" FOREIGN KEY ("attemptId") REFERENCES "local_payment_attempt" ("id")
            )
        `);
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_local_payment_round" ON "local_payment_operation" ("attemptId", "kind", "round")');
        await queryRunner.query(`
            CREATE TABLE "local_mock_intent_event" (
                "key" varchar(64) NOT NULL, "attemptId" uuid NOT NULL, "sequence" integer NOT NULL, "result" jsonb NOT NULL,
                CONSTRAINT "PK_local_mock_intent_event" PRIMARY KEY ("key")
            )
        `);
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_local_mock_intent_sequence" ON "local_mock_intent_event" ("attemptId", "sequence")');
    }

    async down(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query('DROP TABLE "local_mock_intent_event"');
        await queryRunner.query('DROP TABLE "local_payment_operation"');
        await queryRunner.query('DROP TABLE "local_payment_attempt"');
    }
}
