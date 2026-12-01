export const templates = Object.freeze(['apparel','desk']);
const fieldTee = {image:'/field-tee.png', alt:'Illustration of the sage Field Tee'};
const deskRest = {image:'/desk-rest.png', alt:'Illustration of the terracotta Desk Rest'};

export const sites = [
    {id:'a', host:'atelier.localhost', brand:'Alder Studio', channel:'fixture-a', template:'apparel', cartEnabled:true,
     language:'en', currency:'USD', title:'Everyday apparel', collection:'The field collection', ...fieldTee, productImages:{'field-tee':fieldTee}, navigation:'Collection'},
    {id:'b', host:'desk.localhost', brand:'Form Desk', channel:'fixture-b', template:'desk', cartEnabled:false,
     language:'en', currency:'USD', title:'Desk accessories', collection:'The desktop collection', ...deskRest, productImages:{'field-tee':fieldTee,'desk-rest':deskRest}, navigation:'Collection'},
];
export function validateSites(entries, registered = templates) {
    const hosts = new Set(), channels = new Set(), ids = new Set();
    for (const s of entries) {
        if (!s.id || ids.has(s.id) || !/^[a-z]+\.localhost$/.test(s.host) || hosts.has(s.host) ||
            !s.channel || channels.has(s.channel) || !registered.includes(s.template) ||
            ![s.brand,s.title,s.collection,s.navigation,s.alt,s.image,s.language,s.currency].every(Boolean)) {
            throw Error('Invalid site registry');
        }
        hosts.add(s.host); channels.add(s.channel); ids.add(s.id);
    }
}

