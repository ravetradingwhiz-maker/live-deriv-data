import { useCallback, useEffect, useState } from 'react';
import { Check, Loader2, MessageSquare, Trash2, Undo2 } from 'lucide-react';
import Stars from '@/components/dashboard/Stars';
import { useAdmin } from '@/context/AdminContext';
import {
    deleteFeedback,
    listFeedback,
    setFeedbackStatus,
    type AdminFeedbackItem,
    type FeedbackStatus,
} from '@/services/feedback-api';

const TABS: { key: FeedbackStatus; label: string }[] = [
    { key: 'pending', label: 'Waiting' },
    { key: 'approved', label: 'On the dashboard' },
    { key: 'rejected', label: 'Rejected' },
];

/**
 * Feedback moderation.
 *
 * Nothing a trader writes reaches the dashboard until it is approved here, so
 * the page opens on what is waiting rather than on everything — the queue is
 * the job, and the other two tabs are for checking or undoing.
 *
 * Approving and rejecting are both reversible: an entry moves between tabs
 * and can be moved back. Only delete removes it, and it says so.
 */
const AdminFeedback = () => {
    const { adminLoginid } = useAdmin();
    const [tab, setTab] = useState<FeedbackStatus>('pending');
    const [items, setItems] = useState<AdminFeedbackItem[]>([]);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState<Record<string, boolean>>({});
    const [error, setError] = useState('');

    const loginids = adminLoginid ? [adminLoginid] : [];

    const load = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const res = await listFeedback(loginids, tab);
            setItems(res.items ?? []);
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Could not load feedback.');
        } finally {
            setLoading(false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [adminLoginid, tab]);

    useEffect(() => {
        load();
    }, [load]);

    const act = async (id: string, fn: () => Promise<unknown>) => {
        setBusy(b => ({ ...b, [id]: true }));
        setError('');
        try {
            await fn();
            /* Drop it from view straight away: it has left this tab, and
               waiting for a refetch to remove it reads as the click failing. */
            setItems(list => list.filter(i => i.id !== id));
        } catch (e) {
            setError(e instanceof Error ? e.message : 'That did not go through.');
        } finally {
            setBusy(b => ({ ...b, [id]: false }));
        }
    };

    return (
        <div className='flex flex-col gap-4'>
            <div>
                <h1 className='flex items-center gap-2 app-title font-extrabold text-white'>
                    <MessageSquare size={20} className='text-cyan-400' /> Feedback
                </h1>
                <p className='mt-0.5 text-xs text-slate-500'>
                    Approved feedback appears on every trader&apos;s dashboard.
                </p>
            </div>

            <div className='flex flex-wrap gap-1'>
                {TABS.map(t => (
                    <button
                        key={t.key}
                        type='button'
                        onClick={() => setTab(t.key)}
                        className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors sm:text-sm ${
                            tab === t.key ? 'bg-ink-700 text-white' : 'text-slate-400 hover:text-slate-200'
                        }`}
                    >
                        {t.label}
                    </button>
                ))}
            </div>

            {error && (
                <p className='rounded-xl border border-rose-900/60 bg-rose-950/30 px-4 py-3 text-xs text-rose-300 sm:text-sm'>
                    {error}
                </p>
            )}

            {loading ? (
                <div className='flex min-h-[30vh] items-center justify-center'>
                    <Loader2 className='animate-spin text-cyan-400' />
                </div>
            ) : items.length === 0 ? (
                <p className='rounded-xl border border-line bg-ink-800 px-4 py-8 text-center text-xs text-slate-500 sm:text-sm'>
                    {tab === 'pending' ? 'Nothing waiting for review.' : 'Nothing here.'}
                </p>
            ) : (
                <ul className='flex flex-col gap-2.5'>
                    {items.map(item => (
                        <li key={item.id} className='rounded-xl border border-line bg-ink-800 p-3.5 sm:p-4'>
                            <div className='flex flex-wrap items-center gap-x-3 gap-y-1'>
                                <span className='text-xs font-bold text-white'>{item.nickname || 'Trader'}</span>
                                <Stars rating={item.rating} size={14} />
                                <span className='text-[11px] tabular-nums text-slate-500'>{item.loginid}</span>
                                <span className='text-[11px] text-slate-600'>
                                    {new Date(item.createdAt).toLocaleDateString()}
                                </span>
                            </div>

                            <p className='mt-2 text-xs leading-relaxed text-slate-300 sm:text-sm'>{item.body}</p>

                            <div className='mt-3 flex flex-wrap gap-2'>
                                {tab !== 'approved' && (
                                    <button
                                        type='button'
                                        disabled={busy[item.id]}
                                        onClick={() => act(item.id, () => setFeedbackStatus(loginids, item.id, 'approved'))}
                                        className='inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white transition-opacity hover:opacity-90 disabled:opacity-50'
                                    >
                                        <Check size={13} /> Approve
                                    </button>
                                )}

                                {tab !== 'rejected' && (
                                    <button
                                        type='button'
                                        disabled={busy[item.id]}
                                        onClick={() => act(item.id, () => setFeedbackStatus(loginids, item.id, 'rejected'))}
                                        className='inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs font-semibold text-slate-300 transition-colors hover:text-white disabled:opacity-50'
                                    >
                                        {tab === 'approved' ? 'Take down' : 'Reject'}
                                    </button>
                                )}

                                {tab !== 'pending' && (
                                    <button
                                        type='button'
                                        disabled={busy[item.id]}
                                        onClick={() => act(item.id, () => setFeedbackStatus(loginids, item.id, 'pending'))}
                                        className='inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs font-semibold text-slate-300 transition-colors hover:text-white disabled:opacity-50'
                                    >
                                        <Undo2 size={13} /> Back to waiting
                                    </button>
                                )}

                                <button
                                    type='button'
                                    disabled={busy[item.id]}
                                    onClick={() => act(item.id, () => deleteFeedback(loginids, item.id))}
                                    className='ml-auto inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-rose-400 transition-colors hover:text-rose-300 disabled:opacity-50'
                                >
                                    <Trash2 size={13} /> Delete
                                </button>
                            </div>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
};

export default AdminFeedback;
