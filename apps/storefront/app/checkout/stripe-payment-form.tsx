'use client';

import {useEffect,useRef,useState} from 'react';
import {loadSandboxPaymentElement,type StripeConfirmation,type StripeConfirmationResult} from './stripe-element';

export function StripePaymentForm({publicKey,amount,onConfirm,onResult}:{
    publicKey:string;amount:number;onConfirm:(input:StripeConfirmation)=>Promise<StripeConfirmationResult>;
    onResult:(status:string)=>void;
}) {
    const target=useRef<HTMLDivElement>(null);
    const widget=useRef<Awaited<ReturnType<typeof loadSandboxPaymentElement>>|null>(null);
    const busy=useRef(false);
    const [ready,setReady]=useState(false);
    const [pending,setPending]=useState(false);
    const [message,setMessage]=useState('');

    useEffect(()=>{
        if(!target.current) return;
        let canceled=false;
        void loadSandboxPaymentElement(publicKey,target.current,amount,()=>{
            if(!canceled) setReady(true);
        }).then(value=>{
            if(canceled) value.destroy();
            else widget.current=value;
        }).catch(()=>{
            if(!canceled) setMessage('Payment details could not be loaded.');
        });
        return ()=>{
            canceled=true;
            widget.current?.destroy();
            widget.current=null;
        };
    },[publicKey,amount]);

    return <form onSubmit={async event=>{
        event.preventDefault();
        if(!widget.current || busy.current) return;
        busy.current=true;
        setPending(true);
        setMessage('');
        try { onResult((await widget.current.submit(onConfirm)).status); }
        catch(error) { setMessage(error instanceof Error?error.message:'Check your payment status.'); }
        finally { busy.current=false;setPending(false); }
    }}>
        <div ref={target}/>
        <button type="submit" disabled={!ready||pending}>{pending?'Checking payment…':'Submit payment'}</button>
        {message && <p role="alert">{message}</p>}
    </form>;
}
