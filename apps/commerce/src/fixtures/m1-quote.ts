// Synthetic acceptance values only. These are not US tax or carrier rules.
export const quoteFixture = {
    version:'m1-us-ca-v1',
    country:'US',
    province:'CA',
    taxPostcodes:['90001','90002'],
    taxZone:'M1 synthetic tax zone',
    taxName:'M1 synthetic goods tax',
    taxBasisPoints:800,
    shippingMinor:600,
    routeCode:'m1-synthetic-standard',
    termsVersion:'m1-synthetic-no-import-fees-v1',
} as const;

type Destination = {countryCode?:string;province?:string;postalCode?:string};
type Address = Destination & {fullName?:string;streetLine1?:string;city?:string};

export function completeAddress(address:Address) {
    return !!address.fullName?.trim() && !!address.streetLine1?.trim() && !!address.city?.trim() &&
        !!address.province?.trim() && !!address.countryCode?.trim() &&
        /^\d{5}(?:-\d{4})?$/.test(address.postalCode?.trim()??'');
}

export function routeCovers(address:Destination) {
    return address.countryCode===quoteFixture.country &&
        address.province?.trim().toUpperCase()===quoteFixture.province &&
        /^900\d{2}(?:-\d{4})?$/.test(address.postalCode?.trim()??'');
}

export function knownTax(address:Destination) {
    return routeCovers(address) && quoteFixture.taxPostcodes.some(code=>code===address.postalCode?.trim().slice(0,5));
}
