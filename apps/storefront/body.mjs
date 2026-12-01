export async function readBody(req) {
    let bytes=0;
    const chunks=[];
    for await(const chunk of req) {
        bytes+=chunk.length;
        if(bytes>8192) return;
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
}
