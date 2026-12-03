import { Star } from 'lucide-react';

/**
 * A star rating.
 *
 * Read-only by default. Pass `onRate` and it becomes a picker — the same five
 * stars either way, so the thing you choose looks like the thing you later
 * see, rather than a row of radio buttons that turns into stars afterwards.
 *
 * Amber, not the cyan accent: gold is simply what a star rating is, and
 * spending the interface's one accent colour on decoration would leave
 * nothing to mark what can be clicked.
 */
const Stars = ({
    rating,
    size = 16,
    onRate,
}: {
    rating: number;
    size?: number;
    onRate?: (value: number) => void;
}) => {
    const interactive = typeof onRate === 'function';

    return (
        <span
            className='inline-flex items-center gap-0.5'
            role={interactive ? 'radiogroup' : 'img'}
            aria-label={interactive ? 'Rating' : `${rating} out of 5 stars`}
        >
            {[1, 2, 3, 4, 5].map(n => {
                const filled = n <= rating;
                const star = (
                    <Star
                        size={size}
                        className={filled ? 'text-amber-400' : 'text-slate-600'}
                        fill={filled ? 'currentColor' : 'none'}
                        strokeWidth={filled ? 0 : 1.5}
                    />
                );

                if (!interactive) return <span key={n}>{star}</span>;

                return (
                    <button
                        key={n}
                        type='button'
                        role='radio'
                        aria-checked={rating === n}
                        aria-label={`${n} ${n === 1 ? 'star' : 'stars'}`}
                        onClick={() => onRate(n)}
                        className='rounded transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400'
                    >
                        {star}
                    </button>
                );
            })}
        </span>
    );
};

export default Stars;
