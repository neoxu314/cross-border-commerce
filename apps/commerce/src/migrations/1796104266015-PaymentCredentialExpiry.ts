import type {MigrationInterface,QueryRunner} from 'typeorm';

export class PaymentCredentialExpiry1796104266015 implements MigrationInterface {
    async up(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query('ALTER TABLE "local_payment_operation" ADD COLUMN "credentialExpiresAt" timestamptz');
    }

    async down(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query('ALTER TABLE "local_payment_operation" DROP COLUMN "credentialExpiresAt"');
    }
}
