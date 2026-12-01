import type {MigrationInterface,QueryRunner} from 'typeorm';

export class InventoryHold1796104266013 implements MigrationInterface {
    async up(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query(`
            CREATE TABLE "scheduled_task_record" (
                "createdAt" timestamp NOT NULL DEFAULT now(),
                "updatedAt" timestamp NOT NULL DEFAULT now(),
                "taskId" varchar NOT NULL,
                "enabled" boolean NOT NULL DEFAULT true,
                "lockedAt" timestamp(3),
                "lastExecutedAt" timestamp(3),
                "manuallyTriggeredAt" timestamp(3),
                "lastResult" json,
                "id" serial NOT NULL,
                CONSTRAINT "UQ_661876d97056cad9fd37eaa8774" UNIQUE ("taskId"),
                CONSTRAINT "PK_efd4b61a3b227f3eba94de32e4c" PRIMARY KEY ("id")
            )
        `);
        await queryRunner.query(`
            CREATE TABLE "inventory_hold" (
                "quoteVersion" varchar(64) NOT NULL,
                "orderId" integer NOT NULL,
                "sessionId" integer NOT NULL,
                "allocationId" integer NOT NULL,
                "heldAt" timestamptz NOT NULL,
                "expiresAt" timestamptz NOT NULL,
                "releasedAt" timestamptz,
                "releaseReason" varchar(12),
                "releaseId" integer,
                CONSTRAINT "PK_inventory_hold" PRIMARY KEY ("quoteVersion"),
                CONSTRAINT "FK_inventory_hold_snapshot" FOREIGN KEY ("quoteVersion") REFERENCES "order_price_snapshot" ("quoteVersion")
            )
        `);
        await queryRunner.query('CREATE UNIQUE INDEX "IDX_inventory_hold_order" ON "inventory_hold" ("orderId") WHERE "releasedAt" IS NULL');
        await queryRunner.query('CREATE INDEX "IDX_inventory_hold_due" ON "inventory_hold" ("expiresAt") WHERE "releasedAt" IS NULL');
    }

    async down(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query('DROP TABLE "inventory_hold"');
        await queryRunner.query('DROP TABLE "scheduled_task_record"');
    }
}
