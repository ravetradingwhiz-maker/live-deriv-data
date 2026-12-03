import { useEffect, useState } from 'react';
import { getFeedback, type Feedback } from '@/services/feedback-api';
import Stars from './Stars';

const ROTATE_MS = 7000;

/**
 * Approved feedback from other traders, under the welcome card.
 *
 * One at a time in a low strip rather than a row of cards: this sits directly
 * beneath the hero on a dashboard whose job is balance and profit, and three
 * cards abreast would read as a section competing with the numbers rather
 * than a quiet line under them.
 *
 * It crossfades rather than slides. A slide implies the entries are ordered
 * and that you are moving along them; they are just recent, so a fade says
 * "another one" without implying a position.
 *
 * The rotation stops on hover and on keyboard focus — text that moves while
 * you are reading it is worse than no rotation — and does not run at all
 * under `prefers-reduced-motion`.
 *
 * It renders nothing at all until something is approved. An empty strip
 * saying "no feedback yet" would be chrome advertising its own emptiness on
 * the most-used screen in the app.
 */
const FeedbackCarousel = () => {
    const [items, setItems] = useState<Feedback[]>([]);
    const [index, setIndex] = useState(0);
    const [paused, setPaused] = useState(false);

    useEffect(() => {
        let alive = true;
        getFeedback().then(res => {
            if (alive) setItems(res.items ?? []);
        });
        return () => {
            alive = false;
        };
    }, []);

    useEffect(() => {
        if (paused || items.length < 2) return;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

        const id = setInterval(() => setIndex(i => (i + 1) % items.length), ROTATE_MS);
        return () => clearInterval(id);
    }, [paused, items.length]);

    const current = items[index];

    return (
        <>
            {current && (
                <section
                    aria-label='Feedback from other traders'
                    className='rounded-2xl border border-line bg-ink-800 px-4 py-4 sm:px-5'
                    onMouseEnter={() => setPaused(true)}
                    onMouseLeave={() => setPaused(false)}
                    onFocusCapture={() => setPaused(true)}
                    onBlurCapture={() => setPaused(false)}
                >
                    {/* Keyed on the id so React swaps the node and the fade
                        restarts; without the key the text would change inside
                        an element that never re-enters. */}
                    <div key={current.id} className='feedback-fade'>
                        <p className='text-sm font-bold text-white'>{current.nickname}</p>
                        <span className='mt-1 block'>
                            <Stars rating={current.rating} size={14} />
                        </span>
                        <p className='mt-2.5 max-w-[65ch] text-sm leading-relaxed text-slate-300'>{current.body}</p>
                    </div>

                    {items.length > 1 && (
                        <span className='mt-3 flex items-center gap-1.5'>
                            {items.map((item, i) => (
                                <button
                                    key={item.id}
                                    type='button'
                                    onClick={() => setIndex(i)}
                                    aria-label={`Feedback ${i + 1} of ${items.length}`}
                                    aria-current={i === index}
                                    className={`h-1.5 rounded-full transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${
                                        i === index ? 'w-4 bg-cyan-400' : 'w-1.5 bg-ink-500 hover:bg-slate-600'
                                    }`}
                                />
                            ))}
                        </span>
                    )}
                </section>
            )}

        </>
    );
};

export default FeedbackCarousel;
