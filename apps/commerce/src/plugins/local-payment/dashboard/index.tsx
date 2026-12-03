import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, defineDashboardExtension } from '@vendure/dashboard';
import { useEffect, useRef, useState } from 'react';

type RefundCorrectionRecord = {
    id: string;
    providerRefundId: string;
    previousStatus: string;
    observedStatus: string;
    reason: string;
    detectedAt: string;
};

type RefundRequestRecord = {
    id: string;
    clientRequestId: string;
    operationKey: string;
    refundId: string;
    nativeState: string;
    state: 'PENDING' | 'SUBMITTED' | 'SETTLED' | 'FAILED' | 'REVIEW_REQUIRED';
    amountMinor: number;
    shippingMinor: number;
    reason: string;
    lines: Array<{ orderLineId: string; quantity: number }>;
    providerRefundId: string | null;
    providerStatus: string | null;
    failureReason: string | null;
    createdAt: string;
    corrections: RefundCorrectionRecord[];
};

type PaymentSummary = {
    paymentId: string;
    intentId: string;
    currency: string;
    capturedMinor: number;
    settledMinor: number;
    pendingMinor: number;
    refundableMinor: number;
    requests: RefundRequestRecord[];
};

type OrderLineSummary = {
    orderLineId: string;
    sku: string;
    name: string;
    unitPriceWithTaxMinor: number;
    placedQuantity: number;
    refundedQuantity: number;
    remainingQuantity: number;
};

type LocalOrderRefundSummary = {
    enabled: boolean;
    orderId: string;
    orderCode: string;
    orderState: string;
    currency: string;
    shippingWithTaxMinor: number;
    lines: OrderLineSummary[];
    payments: PaymentSummary[];
};

type RequestRefundMutationResult = {
    requestLocalRefund: {
        status: string;
        message: string | null;
        request: RefundRequestRecord | null;
        payment: PaymentSummary | null;
    };
};

const LOCAL_ORDER_REFUNDS_QUERY = `
    query LocalOrderRefunds($orderId: ID!) {
        localOrderRefunds(orderId: $orderId) {
            enabled
            orderId
            orderCode
            orderState
            currency
            shippingWithTaxMinor
            lines {
                orderLineId
                sku
                name
                unitPriceWithTaxMinor
                placedQuantity
                refundedQuantity
                remainingQuantity
            }
            payments {
                paymentId
                intentId
                currency
                capturedMinor
                settledMinor
                pendingMinor
                refundableMinor
                requests {
                    id
                    clientRequestId
                    operationKey
                    refundId
                    nativeState
                    state
                    amountMinor
                    shippingMinor
                    reason
                    lines {
                        orderLineId
                        quantity
                    }
                    providerRefundId
                    providerStatus
                    failureReason
                    createdAt
                    corrections {
                        id
                        providerRefundId
                        previousStatus
                        observedStatus
                        reason
                        detectedAt
                    }
                }
            }
        }
    }
`;

const REQUEST_LOCAL_REFUND_MUTATION = `
    mutation RequestLocalRefund($input: RequestLocalRefundInput!) {
        requestLocalRefund(input: $input) {
            status
            message
            request {
                id
                clientRequestId
                operationKey
                refundId
                nativeState
                state
                amountMinor
                shippingMinor
                reason
                createdAt
            }
            payment {
                paymentId
                capturedMinor
                settledMinor
                pendingMinor
                refundableMinor
            }
        }
    }
`;

function nextRequestId(): string {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function formatUsd(minor: number): string {
    const sign = minor < 0 ? '-' : '';
    const abs = Math.abs(minor);
    const whole = Math.floor(abs / 100);
    const cents = String(abs % 100).padStart(2, '0');
    return `${sign}$${whole}.${cents} USD`;
}

function parseUsdMinorInput(value: string): number | null {
    const trimmed = value.trim();
    const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(trimmed);
    if (!match) return null;
    const whole = Number(match[1]);
    const cents = Number((match[2] ?? '').padEnd(2, '0'));
    const total = whole * 100 + cents;
    if (!Number.isSafeInteger(total) || total < 0 || total > 2147483647) return null;
    return total;
}

function ControlledRefundPanel({ orderId }: Readonly<{ orderId?: string }>) {
    const queryClient = useQueryClient();
    const [selectedPaymentId, setSelectedPaymentId] = useState<string>('');
    const [amountUsd, setAmountUsd] = useState<string>('');
    const [shippingUsd, setShippingUsd] = useState<string>('0.00');
    const [reason, setReason] = useState<string>('Customer partial refund');
    const [lineQuantities, setLineQuantities] = useState<Record<string, number>>({});
    const [clientRequestId, setClientRequestId] = useState<string>(() => nextRequestId());
    const [feedback, setFeedback] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
    const lastSnapshotRef = useRef<string>('');

    const { data, isLoading, error } = useQuery({
        queryKey: ['localOrderRefunds', orderId],
        enabled: Boolean(orderId),
        queryFn: () =>
            api.query<{ localOrderRefunds: LocalOrderRefundSummary | null }, { orderId: string }>(
                LOCAL_ORDER_REFUNDS_QUERY,
                { orderId: String(orderId) },
            ),
        refetchInterval: query => {
            const payments = query.state.data?.localOrderRefunds?.payments ?? [];
            const hasActive = payments.some(payment =>
                payment.requests.some(req => req.state === 'PENDING' || req.state === 'SUBMITTED'),
            );
            return hasActive ? 1500 : false;
        },
    });

    const summary = data?.localOrderRefunds ?? null;

    useEffect(() => {
        if (!summary) return;
        const snapshot = summary.payments
            .flatMap(payment => payment.requests.map(req => `${req.id}:${req.state}:${req.nativeState}:${req.providerRefundId ?? ''}`))
            .join('|');
        if (lastSnapshotRef.current && lastSnapshotRef.current !== snapshot) {
            void queryClient.invalidateQueries({
                predicate: q => q.queryKey[0] !== 'localOrderRefunds',
            });
        }
        lastSnapshotRef.current = snapshot;
    }, [summary, queryClient]);

    useEffect(() => {
        if (summary?.payments.length && !summary.payments.some(p => p.paymentId === selectedPaymentId)) {
            setSelectedPaymentId(summary.payments[0].paymentId);
        }
    }, [summary, selectedPaymentId]);

    const mutation = useMutation({
        mutationFn: (variables: {
            input: {
                paymentId: string;
                clientRequestId: string;
                amountMinor: number;
                reason: string;
                shippingMinor: number;
                lines: Array<{ orderLineId: string; quantity: number }>;
            };
        }) =>
            api.mutate<RequestRefundMutationResult, typeof variables>(
                REQUEST_LOCAL_REFUND_MUTATION,
                variables,
            ),
        onSuccess: async result => {
            const payload = result.requestLocalRefund;
            if (payload.status === 'CREATED' || payload.status === 'EXISTING') {
                await queryClient.invalidateQueries();
                setFeedback({
                    tone: 'success',
                    text:
                        payload.status === 'CREATED'
                            ? `Refund request created (${payload.request?.operationKey ?? ''}) with native Pending refund #${payload.request?.refundId ?? ''}.`
                            : `Returned existing refund request (${payload.request?.operationKey ?? ''}).`,
                });
                setAmountUsd('');
                setLineQuantities({});
                setClientRequestId(nextRequestId());
            } else {
                setFeedback({
                    tone: 'error',
                    text: payload.message ?? `Refund request rejected (${payload.status}).`,
                });
            }
        },
        onError: err => {
            setFeedback({
                tone: 'error',
                text: err instanceof Error ? err.message : 'Refund request failed.',
            });
        },
    });

    if (!orderId) return null;
    if (isLoading) {
        return <div className="text-sm text-muted-foreground">Loading controlled refund status...</div>;
    }
    if (error) {
        return (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
                Unable to load controlled refund summary.
            </div>
        );
    }
    if (!summary) {
        return <div className="text-sm text-muted-foreground">Order refund details are unavailable in this channel.</div>;
    }
    if (!summary.enabled) {
        return (
            <div className="rounded-md border bg-muted/30 p-3 text-sm text-muted-foreground">
                Controlled local refunds are disabled while PAYMENT_MODE=off.
            </div>
        );
    }
    if (!summary.payments.length) {
        return (
            <div className="rounded-md border bg-muted/30 p-3 text-sm text-muted-foreground">
                No settled controlled local payment is eligible for refund on this order yet.
            </div>
        );
    }

    const activePayment = summary.payments.find(p => p.paymentId === selectedPaymentId) ?? summary.payments[0];

    const handleSubmit = () => {
        setFeedback(null);
        const amountMinor = parseUsdMinorInput(amountUsd);
        const shippingMinor = shippingUsd.trim() === '' ? 0 : parseUsdMinorInput(shippingUsd);
        const trimmedReason = reason.trim();
        if (amountMinor == null || amountMinor <= 0) {
            setFeedback({ tone: 'error', text: 'Enter a valid positive USD amount (for example 5.00).' });
            return;
        }
        if (shippingMinor == null) {
            setFeedback({ tone: 'error', text: 'Enter a valid non-negative USD shipping amount.' });
            return;
        }
        if (!trimmedReason) {
            setFeedback({ tone: 'error', text: 'Enter a refund reason.' });
            return;
        }
        const selectedLines = Object.entries(lineQuantities)
            .filter(([, qty]) => qty > 0)
            .map(([orderLineId, quantity]) => ({ orderLineId, quantity }));

        mutation.mutate({
            input: {
                paymentId: activePayment.paymentId,
                clientRequestId,
                amountMinor,
                reason: trimmedReason,
                shippingMinor,
                lines: selectedLines,
            },
        });
    };

    return (
        <div className="space-y-4" data-testid="controlled-refund-panel">
            <div className="grid gap-2 rounded-md border bg-muted/20 p-3 text-sm sm:grid-cols-4">
                <div>
                    <div className="text-xs text-muted-foreground">Captured</div>
                    <div className="font-medium" data-testid="refund-captured-amount">
                        {formatUsd(activePayment.capturedMinor)}
                    </div>
                </div>
                <div>
                    <div className="text-xs text-muted-foreground">Settled refunds</div>
                    <div className="font-medium" data-testid="refund-settled-amount">
                        {formatUsd(activePayment.settledMinor)}
                    </div>
                </div>
                <div>
                    <div className="text-xs text-muted-foreground">Pending reserved</div>
                    <div className="font-medium" data-testid="refund-pending-amount">
                        {formatUsd(activePayment.pendingMinor)}
                    </div>
                </div>
                <div>
                    <div className="text-xs text-muted-foreground">Remaining refundable</div>
                    <div className="font-semibold" data-testid="refund-remaining-amount">
                        {formatUsd(activePayment.refundableMinor)}
                    </div>
                </div>
            </div>

            {feedback && (
                <div
                    role={feedback.tone === 'error' ? 'alert' : 'status'}
                    className={
                        feedback.tone === 'error'
                            ? 'rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive'
                            : 'rounded-md border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm'
                    }
                >
                    {feedback.text}
                </div>
            )}

            {activePayment.refundableMinor > 0 ? (
                <div className="space-y-3 rounded-md border p-3">
                    {summary.payments.length > 1 && (
                        <div className="space-y-1">
                            <label htmlFor="refund-payment-select" className="block text-xs font-medium">
                                Settled payment
                            </label>
                            <select
                                id="refund-payment-select"
                                value={activePayment.paymentId}
                                onChange={e => {
                                    setSelectedPaymentId(e.target.value);
                                    setClientRequestId(nextRequestId());
                                }}
                                className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                            >
                                {summary.payments.map(payment => (
                                    <option key={payment.paymentId} value={payment.paymentId}>
                                        Payment #{payment.paymentId} ({formatUsd(payment.refundableMinor)} remaining)
                                    </option>
                                ))}
                            </select>
                        </div>
                    )}

                    <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1">
                            <label htmlFor="refund-amount-usd" className="block text-xs font-medium">
                                Refund amount (USD)
                            </label>
                            <input
                                id="refund-amount-usd"
                                type="text"
                                inputMode="decimal"
                                placeholder="5.00"
                                value={amountUsd}
                                onChange={e => {
                                    setAmountUsd(e.target.value);
                                    setClientRequestId(nextRequestId());
                                }}
                                className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                            />
                        </div>
                        <div className="space-y-1">
                            <label htmlFor="refund-shipping-usd" className="block text-xs font-medium">
                                Shipping amount (USD)
                            </label>
                            <input
                                id="refund-shipping-usd"
                                type="text"
                                inputMode="decimal"
                                placeholder="0.00"
                                value={shippingUsd}
                                onChange={e => {
                                    setShippingUsd(e.target.value);
                                    setClientRequestId(nextRequestId());
                                }}
                                className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                            />
                        </div>
                    </div>

                    {summary.lines.some(line => line.remainingQuantity > 0) && (
                        <div className="space-y-1.5">
                            <div className="text-xs font-medium">Optional item quantities</div>
                            <div className="space-y-1">
                                {summary.lines.map(line => (
                                    <div key={line.orderLineId} className="flex items-center justify-between gap-2 text-xs">
                                        <span>
                                            {line.name} ({line.sku}) — remaining {line.remainingQuantity} of {line.placedQuantity}
                                        </span>
                                        <input
                                            aria-label={`Refund quantity for ${line.sku || line.name}`}
                                            type="number"
                                            min={0}
                                            max={line.remainingQuantity}
                                            value={lineQuantities[line.orderLineId] ?? 0}
                                            onChange={e => {
                                                const parsed = Number.parseInt(e.target.value || '0', 10);
                                                const clamped = Number.isNaN(parsed)
                                                    ? 0
                                                    : Math.max(0, Math.min(line.remainingQuantity, parsed));
                                                setLineQuantities(prev => ({ ...prev, [line.orderLineId]: clamped }));
                                                setClientRequestId(nextRequestId());
                                            }}
                                            className="w-20 rounded-md border bg-background px-2 py-1 text-right text-xs"
                                        />
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    <div className="space-y-1">
                        <label htmlFor="refund-reason" className="block text-xs font-medium">
                            Reason
                        </label>
                        <input
                            id="refund-reason"
                            type="text"
                            maxLength={200}
                            value={reason}
                            onChange={e => {
                                setReason(e.target.value);
                                setClientRequestId(nextRequestId());
                            }}
                            className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                        />
                    </div>

                    <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">
                            Pending requests are reserved immediately and executed by the refund worker.
                        </span>
                        <button
                            type="button"
                            onClick={handleSubmit}
                            disabled={mutation.isPending}
                            className="inline-flex items-center rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
                        >
                            {mutation.isPending ? 'Submitting...' : 'Submit refund request'}
                        </button>
                    </div>
                </div>
            ) : (
                <div className="rounded-md border bg-muted/30 p-3 text-sm text-muted-foreground">
                    Remaining refundable balance is $0.00 USD.
                </div>
            )}

            <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        Refund requests ({activePayment.requests.length})
                    </div>
                    <button
                        type="button"
                        onClick={() => void queryClient.invalidateQueries()}
                        className="rounded border px-2 py-0.5 text-xs hover:bg-muted/50"
                    >
                        Refresh status
                    </button>
                </div>
                {activePayment.requests.length ? (
                    <div className="space-y-2" data-testid="refund-request-list">
                        {activePayment.requests.map(req => (
                            <div key={req.id} className="rounded-md border bg-muted/10 p-2.5 text-xs">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="font-semibold">
                                        {formatUsd(req.amountMinor)} · {req.state} (Native #{req.refundId}: {req.nativeState})
                                    </span>
                                    <span className="font-mono text-muted-foreground">{req.operationKey}</span>
                                </div>
                                <div className="mt-1 text-muted-foreground">
                                    Request ID: <span className="font-mono">{req.id}</span> · Reason: {req.reason}
                                </div>
                                <div className="mt-1 text-muted-foreground">
                                    Provider Refund ID:{' '}
                                    <span className="font-mono">{req.providerRefundId ?? 'pending-dispatch'}</span>
                                    {req.providerStatus ? ` (${req.providerStatus})` : ''}
                                </div>
                                {req.failureReason && (
                                    <div className="mt-1 text-destructive">
                                        Failure: {req.failureReason}
                                    </div>
                                )}
                                {req.corrections.length > 0 && (
                                    <div className="mt-1 rounded border border-destructive/40 bg-destructive/10 p-1.5 text-destructive">
                                        {req.corrections.map(item => (
                                            <div key={item.id}>
                                                Correction ({item.previousStatus} → {item.observedStatus}): {item.reason}
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ))}
                    </div>
                ) : (
                    <div className="text-xs text-muted-foreground">No refund requests submitted yet.</div>
                )}
            </div>
        </div>
    );
}

defineDashboardExtension({
    pageBlocks: [
        {
            id: 'local-controlled-refunds',
            title: 'Controlled local refunds',
            description: 'Create and track channel-scoped USD refund requests bound to native Vendure Pending refunds.',
            location: {
                pageId: 'order-detail',
                column: 'main',
                position: { blockId: 'payment-details', order: 'after' },
            },
            requiresPermission: ['RequestLocalRefund'],
            component: ({ context }) => {
                const entity = context.entity as { id?: string } | undefined;
                return <ControlledRefundPanel orderId={entity?.id} />;
            },
        },
    ],
});
