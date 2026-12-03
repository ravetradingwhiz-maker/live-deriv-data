import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Loader2, X } from 'lucide-react';
import Stars from './Stars';

const MAX = 500;

/**
 * Leaving feedback.
 *
 * It does not describe what happens to a submission after it is sent. How
 * entries are reviewed, by whom, and what reaches the dashboard is internal
 * workflow, and spelling it out on a public form tells anyone probing the app
 * exactly which queue to aim at.
 *
 * Portaled to <body>: the dashboard header is `backdrop-blur`, which creates
 * a stacking context, and a `fixed` child inside one is positioned against
 * that ancestor rather than the viewport.
 */
const FeedbackModal = ({
    open,
    onClose,
    onSubmit,
}: {
    open: boolean;
    onClose: () => void;
    onSubmit: (rating: number, body: string) => Promise<void>;
}) => {
    const [rating, setRating] = useState(0);
    const [body, setBody] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [sent, setSent] = useState(false);

    useEffect(() => {
        if (!open) return;
        setRating(0);
        setBody('');
        setError('');
        setSent(false);
    }, [open]);

    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
        document.addEventListener('keydown', onKey);
        document.body.style.overflow = 'hidden';
        return () => {
            document.removeEventListener('keydown', onKey);
            document.body.style.overflow = '';
        };
    }, [open, onClose]);

    if (!open) return null;

    const send = async () => {
        if (rating === 0) return setError('Choose a rating.');
        if (body.trim().length < 3) return setError('Tell us a little more.');

        setBusy(true);
        setError('');
        try {
            await onSubmit(rating, body.trim());
            setSent(true);
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Could not send your feedback.');
        } finally {
            setBusy(false);
        }
    };

    return createPortal(
        <div
            className='fixed inset-0 z-[70] flex items-end justify-center bg-black/75 sm:items-center sm:p-6'
            onClick={e => e.target === e.currentTarget && onClose()}
            role='dialog'
            aria-modal='true'
            aria-labelledby='feedback-title'
        >
            <div className='w-full max-w-lg rounded-t-2xl border border-line bg-ink-800 p-5 sm:rounded-2xl sm:p-6'>
                <div className='flex items-start justify-between gap-4'>
                    <h2 id='feedback-title' className='text-lg font-bold text-white'>
                        Leave feedback
                    </h2>
                    <button
                        type='button'
                        onClick={onClose}
                        aria-label='Close'
                        className='-mr-1 -mt-1 flex h-9 w-9 items-center justify-center rounded-lg text-slate-400 transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400'
                    >
                        <X size={18} />
                    </button>
                </div>

                {sent ? (
                    <div className='flex items-start gap-3 py-6'>
                        <Check size={20} className='mt-0.5 shrink-0 text-emerald-400' />
                        <p className='text-sm leading-relaxed text-slate-300'>Thanks for your feedback.</p>
                    </div>
                ) : (
                    <>
                        <div className='mt-5'>
                            <p className='mb-2 text-sm font-semibold text-slate-300'>Rating</p>
                            <Stars rating={rating} size={26} onRate={setRating} />
                        </div>

                        <textarea
                            value={body}
                            onChange={e => setBody(e.target.value.slice(0, MAX))}
                            rows={4}
                            placeholder='What has worked, and what has not?'
                            className='mt-4 w-full resize-none rounded-xl border border-line bg-ink-900 px-3.5 py-3 text-sm leading-relaxed text-white outline-none transition-colors placeholder:text-slate-600 focus:border-cyan-500'
                        />

                        <div className='mt-1.5 flex justify-end'>
                            <span className='text-xs tabular-nums text-slate-600'>
                                {body.length}/{MAX}
                            </span>
                        </div>

                        {error && <p className='mt-3 text-sm text-rose-400'>{error}</p>}

                        <button
                            type='button'
                            onClick={send}
                            disabled={busy}
                            className='btn-primary mt-5 w-full'
                        >
                            {busy ? <Loader2 size={17} className='animate-spin' /> : null}
                            {busy ? 'Sending' : 'Send feedback'}
                        </button>
                    </>
                )}
            </div>
        </div>,
        document.body
    );
};

export default FeedbackModal;
