import {quoteFixture} from '../../fixtures/m1-quote';

const postgresMoneyMax=2147483647n;

export function calculateFixtureAmounts(unitMinor:number,quantity:number) {
    if(!Number.isSafeInteger(unitMinor) || unitMinor<=0 || !Number.isSafeInteger(quantity) || quantity<=0) {
        return undefined;
    }
    const items=BigInt(unitMinor)*BigInt(quantity);
    const tax=(items*BigInt(quoteFixture.taxBasisPoints)+5000n)/10000n;
    const delivery=BigInt(quoteFixture.shippingMinor);
    const total=items+tax+delivery;
    if(total>postgresMoneyMax) return undefined;
    return {items:Number(items),tax:Number(tax),delivery:Number(delivery),total:Number(total)};
}
