import {createCipheriv,createDecipheriv,createHmac,randomBytes} from 'node:crypto';
import {Customer, CustomerService, GuestCheckoutError, Order, OrderService, TransactionalConnection,
    type GuestCheckoutStrategy, type Injector, type RequestContext} from '@vendure/core';
import {IsNull} from 'typeorm';
import {guestCartAllowed} from './cart-scope';

export type ContactFields = {guestcontact?:string; guestcontactdigest?:string};
const internalDomain = 'orders.example.invalid';

export function readGuestContact(order:Order,channel:string,key:Buffer) {
    const [version,iv,tag,ciphertext]=((order.customFields as ContactFields).guestcontact??'').split('.');
    if(version!=='v1' || !iv || !tag || !ciphertext) throw Error('Invalid order contact');
    const encryptionKey=createHmac('sha256',key).update(JSON.stringify(['contact-encryption','v1'])).digest();
    const decipher=createDecipheriv('aes-256-gcm',encryptionKey,Buffer.from(iv,'base64url'));
    decipher.setAAD(Buffer.from(JSON.stringify(['local',channel,String(order.id)])));
    decipher.setAuthTag(Buffer.from(tag,'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext,'base64url')),decipher.final()]).toString('utf8');
}

export class OrderScopedGuestCheckout implements GuestCheckoutStrategy {
    private connection!:TransactionalConnection;
    private customers!:CustomerService;
    private orders!:OrderService;
    private readonly key:Buffer;

    constructor(key:string) {
        this.key=Buffer.from(key,'hex');
    }

    init(injector:Injector) {
        this.connection=injector.get(TransactionalConnection);
        this.customers=injector.get(CustomerService);
        this.orders=injector.get(OrderService);
    }

    async setCustomerForOrder(ctx:RequestContext, order:Order, input:{emailAddress:string}) {
        const fail=()=>new GuestCheckoutError({errorDetail:'Guest contact could not be saved'});
        const email=input.emailAddress.trim().toLowerCase();
        if (!guestCartAllowed(ctx) || String(ctx.session?.activeOrderId)!==String(order.id) ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length>254 ||
            email.endsWith('@'+internalDomain)) return fail();

        // Vendure's native mutation is transactional. Hold its order row lock through attachment.
        await this.connection.getRepository(ctx,Order).createQueryBuilder('cart').setLock('pessimistic_write')
            .where('cart.id = :id',{id:order.id}).getOneOrFail();
        const stored=await this.orders.findOne(ctx,order.id,['customer','customer.user','lines']);
        if (!stored?.active || stored.state!=='AddingItems' || stored.totalQuantity<1) return fail();

        return this.saveContact(ctx,stored,email);
    }

    async copyContactToReplacement(ctx:RequestContext,source:Order,replacement:Order) {
        const stored=(source.customFields as ContactFields).guestcontact;
        if(!stored && source.customerId==null) return;
        if(!guestCartAllowed(ctx) || String(ctx.session?.activeOrderId)!==String(source.id) ||
            !source.active || source.state!=='AddingItems' || !replacement.active ||
            replacement.state!=='AddingItems' || replacement.customerId!=null || !stored ||
            source.customer?.user || source.customer?.emailAddress!==this.identifier(this.scope(ctx,source))) {
            throw Error('Guest contact could not be transferred');
        }
        const email=readGuestContact(source,ctx.channel.code,this.key);
        const customer=await this.saveContact(ctx,replacement,email);
        if(!(customer instanceof Customer)) throw Error('Guest contact could not be transferred');
        await this.orders.addCustomerToOrder(ctx,replacement.id,customer);
    }

    private async saveContact(ctx:RequestContext,stored:Order,email:string) {
        const fail=()=>new GuestCheckoutError({errorDetail:'Guest contact could not be saved'});
        const scope=this.scope(ctx,stored);
        const identifier=this.identifier(scope);
        let customer=stored.customer;
        if (customer && (customer.emailAddress!==identifier || customer.user)) return fail();
        if (!customer) {
            const occupied=await this.connection.getRepository(ctx,Customer).findOneBy({
                emailAddress:identifier,deletedAt:IsNull(),
            });
            if (occupied) return fail();
            const created=await this.customers.createOrUpdate(ctx,{
                emailAddress:identifier,firstName:'Guest',lastName:'Checkout',
            },true);
            if (!(created instanceof Customer)) return fail();
            customer=created;
        }

        const guestcontactdigest=this.digest('brand-email',JSON.stringify([ctx.channel.code,email]));
        const fields=stored.customFields as ContactFields;
        if (!fields.guestcontact || fields.guestcontactdigest!==guestcontactdigest) {
            const iv=randomBytes(12);
            const encryptionKey=this.mac('contact-encryption','v1');
            const cipher=createCipheriv('aes-256-gcm',encryptionKey,iv);
            cipher.setAAD(Buffer.from(scope));
            const ciphertext=Buffer.concat([cipher.update(email,'utf8'),cipher.final()]);
            const guestcontact=['v1',iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),
                ciphertext.toString('base64url')].join('.');
            await this.orders.updateCustomFields(ctx,stored.id,{guestcontact,guestcontactdigest});
        }
        return customer;
    }

    private scope(ctx:RequestContext,order:Order) {
        return JSON.stringify(['local',ctx.channel.code,String(order.id)]);
    }

    private identifier(scope:string) {
        return this.digest('order-identifier',scope)+'@'+internalDomain;
    }

    private mac(purpose:string,value:string) {
        return createHmac('sha256',this.key).update(JSON.stringify([purpose,value])).digest();
    }

    private digest(purpose:string,value:string) {
        return this.mac(purpose,value).toString('hex');
    }
}
