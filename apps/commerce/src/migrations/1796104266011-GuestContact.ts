import type {MigrationInterface,QueryRunner} from 'typeorm';

export class GuestContact1796104266011 implements MigrationInterface {
    async up(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query('ALTER TABLE "order" ADD COLUMN "customFieldsGuestcontact" text');
        await queryRunner.query('ALTER TABLE "order" ADD COLUMN "customFieldsGuestcontactdigest" text');
    }

    async down(queryRunner:QueryRunner):Promise<void> {
        await queryRunner.query('ALTER TABLE "order" DROP COLUMN "customFieldsGuestcontactdigest"');
        await queryRunner.query('ALTER TABLE "order" DROP COLUMN "customFieldsGuestcontact"');
    }
}
