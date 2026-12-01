import {headers} from 'next/headers';
import {notFound} from 'next/navigation';
import {sites} from '../sites.mjs';

export async function currentSite() {
    const id=(await headers()).get('x-store-id');
    return sites.find(s=>s.id===id) ?? notFound();
}

