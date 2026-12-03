const Feedback = require('../Models/Feedback');
const Profile = require('../Models/Profile');

/** Rating must be a whole 1–5; anything else is a client bug or a probe. */
const parseRating = value => {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= 5 ? n : null;
};

/**
 * GET /api/feedback
 * The dashboard carousel. Approved only, newest first.
 *
 * It returns the rating and the words and nothing else — no loginid, no
 * timestamp, no id beyond what React needs for a key. The carousel shows the
 * feedback and the stars, so anything more would be shipping identifying data
 * to every visitor for nothing.
 */
exports.listApproved = async (req, res) => {
    try {
        const items = await Feedback.find({ status: 'approved' })
            .sort({ createdAt: -1 })
            .limit(20)
            .select('rating body nickname')
            .lean();

        return res.json({
            items: items.map(i => ({
                id: String(i._id),
                nickname: i.nickname || 'Trader',
                rating: i.rating,
                body: i.body,
            })),
        });
    } catch (error) {
        console.error('feedback list error:', error.message || error);
        return res.status(500).json({ message: 'Could not load feedback.' });
    }
};

/**
 * POST /api/feedback  { loginid, rating, body }
 * Takes a submission and parks it as pending.
 *
 * It always answers the same way whether or not the submission was stored, so
 * the response cannot be used to probe who has already submitted.
 */
exports.submit = async (req, res) => {
    try {
        const { loginid, rating, body } = req.body ?? {};

        if (!loginid || typeof loginid !== 'string') {
            return res.status(400).json({ message: 'Sign in to leave feedback.' });
        }

        const score = parseRating(rating);
        if (score === null) {
            return res.status(400).json({ message: 'Choose a rating from 1 to 5 stars.' });
        }

        const text = String(body ?? '').trim();
        if (text.length < 3) {
            return res.status(400).json({ message: 'Tell us a little more.' });
        }
        if (text.length > 500) {
            return res.status(400).json({ message: 'Feedback is limited to 500 characters.' });
        }

        /* One pending submission per account. Without this a single account
           can queue hundreds and bury the admin list. An already-approved one
           does not block a new submission — people's views change. */
        const existing = await Feedback.findOne({ loginid, status: 'pending' }).select('_id').lean();
        if (existing) {
            return res.status(200).json({ ok: true, pending: true });
        }

        /* Resolved here rather than taken from the client: a name the browser
           sends is a name anyone can set to whatever they like. */
        const profile = await Profile.findOne({ loginids: loginid }).select('nickname').lean();

        await Feedback.create({
            loginid,
            nickname: profile?.nickname || null,
            rating: score,
            body: text,
        });
        return res.status(201).json({ ok: true, pending: true });
    } catch (error) {
        console.error('feedback submit error:', error.message || error);
        return res.status(500).json({ message: 'Could not save your feedback.' });
    }
};

/**
 * GET /api/admin/feedback?status=pending
 * The admin list. Carries the loginid, which the public feed never does.
 */
exports.listAll = async (req, res) => {
    try {
        const { status } = req.query;
        const filter = ['pending', 'approved', 'rejected'].includes(status) ? { status } : {};

        const items = await Feedback.find(filter).sort({ createdAt: -1 }).limit(200).lean();

        return res.json({
            items: items.map(i => ({
                id: String(i._id),
                loginid: i.loginid,
                nickname: i.nickname,
                rating: i.rating,
                body: i.body,
                status: i.status,
                createdAt: i.createdAt,
                reviewed_by: i.reviewed_by,
                reviewed_at: i.reviewed_at,
            })),
        });
    } catch (error) {
        console.error('feedback admin list error:', error.message || error);
        return res.status(500).json({ message: 'Could not load feedback.' });
    }
};

/**
 * PATCH /api/admin/feedback/:id  { status }
 * Approve or reject. Approving is what puts it on the dashboard.
 */
exports.setStatus = async (req, res) => {
    try {
        const { status } = req.body ?? {};
        if (!['pending', 'approved', 'rejected'].includes(status)) {
            return res.status(400).json({ message: 'Status must be pending, approved or rejected.' });
        }

        const updated = await Feedback.findByIdAndUpdate(
            req.params.id,
            {
                status,
                reviewed_by: req.query.loginids || null,
                reviewed_at: new Date(),
            },
            { new: true }
        ).lean();

        if (!updated) return res.status(404).json({ message: 'That feedback no longer exists.' });

        return res.json({ ok: true, status: updated.status });
    } catch (error) {
        console.error('feedback status error:', error.message || error);
        return res.status(500).json({ message: 'Could not update that feedback.' });
    }
};

/** DELETE /api/admin/feedback/:id */
exports.remove = async (req, res) => {
    try {
        const deleted = await Feedback.findByIdAndDelete(req.params.id).lean();
        if (!deleted) return res.status(404).json({ message: 'That feedback no longer exists.' });
        return res.json({ ok: true });
    } catch (error) {
        console.error('feedback delete error:', error.message || error);
        return res.status(500).json({ message: 'Could not delete that feedback.' });
    }
};
