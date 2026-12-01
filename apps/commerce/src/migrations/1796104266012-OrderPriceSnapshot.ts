import type {MigrationInterface,QueryRunner} from 'typeorm';

export class OrderPriceSnapshot1796104266012 implements MigrationInterface {
    async up(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query(`
            CREATE TABLE "order_price_snapshot" (
                "quoteVersion" varchar(64) NOT NULL,
                "orderId" integer NOT NULL,
                "revision" varchar(32) NOT NULL,
                "fingerprint" varchar(64) NOT NULL,
                "addressDigest" varchar(64) NOT NULL,
                "basis" jsonb NOT NULL,
                "confirmedAt" timestamptz NOT NULL,
                "expiresAt" timestamptz NOT NULL,
                CONSTRAINT "PK_order_price_snapshot" PRIMARY KEY ("quoteVersion"),
                CONSTRAINT "FK_price_snapshot_order" FOREIGN KEY ("orderId") REFERENCES "order" ("id")
            )
        `);
        await queryRunner.query('CREATE INDEX "IDX_price_snapshot_cart" ON "order_price_snapshot" ("orderId", "fingerprint", "expiresAt")');
        await queryRunner.query(`
            CREATE FUNCTION reject_order_price_snapshot_update() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN RAISE EXCEPTION 'Order price snapshots are immutable'; END; $$
        `);
        await queryRunner.query(`
            CREATE TRIGGER "TR_price_snapshot_immutable" BEFORE UPDATE ON "order_price_snapshot"
            FOR EACH ROW EXECUTE FUNCTION reject_order_price_snapshot_update()
        `);
    }

    async down(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query('DROP TABLE "order_price_snapshot"');
        await queryRunner.query('DROP FUNCTION reject_order_price_snapshot_update()');
    }
}
