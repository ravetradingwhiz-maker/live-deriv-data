/** Trader feedback: the dashboard carousel, and leaving a new one. */

// Empty by default → same-origin (/api/...), proxied to the backend by Vite.
const API_URL = (process.env.API_URL || '').replace(/\/$/, '');

const json = async (res: Response) => {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.message || `Request failed (${res.status})`);
    return data;
};

/**
 * One approved piece of feedback, as the dashboard sees it.
 *
 * The nickname is a display name somebody chose; the loginid behind it never
 * leaves the server.
 */
export interface Feedback {
    id: string;
    /** The name they chose to be known by. Never the loginid. */
    nickname: string;
    rating: number;
    body: string;
}

/** Approved feedback, newest first. */
export const getFeedback = (): Promise<{ items: Feedback[] }> =>
    fetch(`${API_URL}/api/feedback`)
        .then(json)
        .catch(() => ({ items: [] as Feedback[] }));

/** Leave feedback. It waits for an admin before anyone sees it. */
export const submitFeedback = (loginid: string, rating: number, body: string): Promise<{ ok: boolean }> =>
    fetch(`${API_URL}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ loginid, rating, body }),
    }).then(json);

// ── Admin ────────────────────────────────────────────────────────────────────

export type FeedbackStatus = 'pending' | 'approved' | 'rejected';

export interface AdminFeedbackItem extends Feedback {
    loginid: string;
    status: FeedbackStatus;
    createdAt: string;
    reviewed_by: string | null;
    reviewed_at: string | null;
}

export const listFeedback = (loginids: string[], status?: FeedbackStatus): Promise<{ items: AdminFeedbackItem[] }> => {
    const params = new URLSearchParams({ loginids: loginids.filter(Boolean).join(',') });
    if (status) params.set('status', status);
    return fetch(`${API_URL}/api/admin/feedback?${params}`).then(json);
};

export const setFeedbackStatus = (loginids: string[], id: string, status: FeedbackStatus): Promise<{ ok: boolean }> =>
    fetch(`${API_URL}/api/admin/feedback/${id}?loginids=${encodeURIComponent(loginids.filter(Boolean).join(','))}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
    }).then(json);

export const deleteFeedback = (loginids: string[], id: string): Promise<{ ok: boolean }> =>
    fetch(`${API_URL}/api/admin/feedback/${id}?loginids=${encodeURIComponent(loginids.filter(Boolean).join(','))}`, {
        method: 'DELETE',
    }).then(json);
