import { useCallback, useEffect, useRef, useState } from 'react';
import { getFeedback, type Feedback } from '@/services/feedback-api';
import Stars from './Stars';

const ROTATE_MS = 7000;

/**
 * Approved feedback from other traders, under the welcome card.
 *
 * A real horizontal scroller, not a swapped-out panel: every entry is in the
 * DOM side by side, the track scrolls, and scroll-snap holds whichever one you
 * land on. A thumb drag, a trackpad swipe, shift-wheel and the arrow keys then
 * all work without any of them being written — the browser does all four on an
 * overflow container, and a JS version would reimplement each one worse.
 *
 * Auto-advance scrolls that same track, so the hand and the timer move one
 * thing instead of fighting over two pieces of state. It stands down while a
 * pointer is over the strip, while focus is inside it, and for a while after
 * any manual scroll — text that moves while you are reading it is worse than
 * text that never moves. It does not run under `prefers-reduced-motion`.
 *
 * It renders nothing until something is approved. An empty strip announcing
 * its own emptiness is chrome, on the most-used screen in the app.
 */
const FeedbackCarousel = () => {
    const [items, setItems] = useState<Feedback[]>([]);
    const [index, setIndex] = useState(0);
    const [paused, setPaused] = useState(false);
    const trackRef = useRef<HTMLDivElement>(null);
    /* True while the timer is scrolling, so its own scroll events are not
       mistaken for the reader taking over. */
    const autoScrolling = useRef(false);
    const resumeAt = useRef(0);
    /* The track holds every entry side by side, so left alone it stands as
       tall as the LONGEST one and short entries sit in a mostly empty card.
       Its height follows whichever entry is in view instead. */
    const [trackHeight, setTrackHeight] = useState<number | undefined>(undefined);

    useEffect(() => {
        let alive = true;
        getFeedback().then(res => {
            if (alive) setItems(res.items ?? []);
        });
        return () => {
            alive = false;
        };
    }, []);

    const scrollTo = useCallback((i: number) => {
        const track = trackRef.current;
        if (!track) return;
        autoScrolling.current = true;
        track.scrollTo({ left: i * track.clientWidth, behavior: 'smooth' });
        window.setTimeout(() => {
            autoScrolling.current = false;
        }, 600);
    }, []);

    useEffect(() => {
        if (paused || items.length < 2) return;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

        const id = window.setInterval(() => {
            if (Date.now() < resumeAt.current) return;
            setIndex(i => {
                const next = (i + 1) % items.length;
                scrollTo(next);
                return next;
            });
        }, ROTATE_MS);
        return () => window.clearInterval(id);
    }, [paused, items.length, scrollTo]);

    /* Measured after paint, and again on resize — the same words wrap to a
       different number of lines at a different width. */
    useEffect(() => {
        const track = trackRef.current;
        if (!track) return;

        const measure = () => {
            const active = track.children[index] as HTMLElement | undefined;
            if (active) setTrackHeight(active.offsetHeight);
        };

        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(track);
        return () => observer.disconnect();
    }, [index, items]);

    /* Which entry is in view, read off the track itself — so a hand scroll and
       a timed scroll report position the same way. */
    const onScroll = () => {
        const track = trackRef.current;
        if (!track) return;
        setIndex(Math.round(track.scrollLeft / track.clientWidth));
        /* A scroll the timer did not cause is the reader driving. Leave them
           to it for a couple of turns. */
        if (!autoScrolling.current) resumeAt.current = Date.now() + ROTATE_MS * 2;
    };

    if (items.length === 0) return null;

    return (
        <section
            aria-label='Feedback from other traders'
            className='rounded-2xl border border-line bg-ink-800 px-4 py-4 sm:px-5'
            onMouseEnter={() => setPaused(true)}
            onMouseLeave={() => setPaused(false)}
            onFocusCapture={() => setPaused(true)}
            onBlurCapture={() => setPaused(false)}
        >
            <div className='flex items-center gap-2'>
                <span aria-hidden='true' className='h-1.5 w-1.5 rounded-full bg-emerald-400' />
                <h2 className='text-xs font-bold tracking-wide text-slate-400'>LIVE Feedbacks</h2>
            </div>

            {/* `tabIndex` so the arrow keys reach it: an overflow container is
                not focusable by default, and without focus the browser's own
                keyboard scrolling never applies. */}
            <div
                ref={trackRef}
                onScroll={onScroll}
                tabIndex={0}
                style={{ height: trackHeight }}
                className='no-scrollbar mt-3 flex snap-x snap-mandatory items-start overflow-x-auto overflow-y-hidden scroll-smooth transition-[height] duration-300 focus-visible:outline-none'
            >
                {items.map(item => (
                    <article key={item.id} className='w-full shrink-0 snap-center pr-4'>
                        <p className='text-sm font-bold text-white'>{item.nickname}</p>
                        <span className='mt-1 block'>
                            <Stars rating={item.rating} size={14} />
                        </span>
                        <p className='mt-2.5 max-w-[65ch] text-sm leading-relaxed text-slate-300'>{item.body}</p>
                    </article>
                ))}
            </div>

            {items.length > 1 && (
                <span className='mt-3 flex items-center gap-1.5'>
                    {items.map((item, i) => (
                        <button
                            key={item.id}
                            type='button'
                            onClick={() => scrollTo(i)}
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
    );
};

export default FeedbackCarousel;
