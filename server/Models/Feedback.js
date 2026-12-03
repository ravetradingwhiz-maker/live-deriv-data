const mongoose = require('mongoose');

/**
 * Feedback left by a trader, shown on the dashboard once an admin approves it.
 *
 * Nothing reaches the dashboard unreviewed. `status` starts at 'pending' and
 * only an admin moves it, so a submission is never visible to anyone but the
 * admin list until it is approved — which is the whole point of having the
 * field rather than a boolean `is_approved` that a missing default could
 * leave true.
 *
 * `loginid` is kept so a submission can be traced and so one account cannot
 * flood the carousel, but it is never sent to the dashboard. The public feed
 * carries the nickname, the rating and the words — a nickname is a name
 * somebody chose to be known by, where a loginid is an account number.
 */
const FeedbackSchema = new mongoose.Schema(
    {
        loginid: { type: String, required: true, index: true },
        /* The display name as it was when the feedback was left.
           Denormalised on purpose: a later nickname change should not silently
           rewrite words somebody already approved under the old name. */
        nickname: { type: String, trim: true, maxlength: 20, default: null },
        rating: { type: Number, required: true, min: 1, max: 5 },
        body: { type: String, required: true, trim: true, maxlength: 500 },
        status: {
            type: String,
            enum: ['pending', 'approved', 'rejected'],
            default: 'pending',
            index: true,
        },
        /** Which admin actioned it, and when — so a decision can be traced. */
        reviewed_by: { type: String, default: null },
        reviewed_at: { type: Date, default: null },
    },
    { timestamps: true }
);

/* The dashboard asks for approved feedback newest-first on every load, which
   is the only hot query here. */
FeedbackSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('Feedback', FeedbackSchema);
