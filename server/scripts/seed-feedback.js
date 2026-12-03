/**
 * Seeds six approved feedback entries so the carousel can be looked at.
 *
 *   node server/scripts/seed-feedback.js          # insert
 *   node server/scripts/seed-feedback.js --undo   # remove exactly these
 *
 * These are placeholders for checking the layout — wrapping, the name/stars/
 * words stack, the rotation — and not real feedback. Every one is written
 * with a SEED_ loginid so `--undo` can take them all back out without
 * touching anything a real trader has left.
 *
 * It writes straight to Mongo rather than through POST /api/feedback, which
 * would hit the five-an-hour limiter on the sixth and leave them pending.
 */
/* The env file sits beside the server, not at the repo root, so this is
   resolved relative to the script rather than the working directory — the
   script then runs the same from anywhere. */
require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const Feedback = require('../Models/Feedback');

const PREFIX = 'SEED_';

const ENTRIES = [
    {
        nickname: 'Brian K.',
        rating: 5,
        body: 'Set the stake and the stop-loss, started it, and left it running. Checked back and every trade was in the panel where I expected it.',
    },
    {
        nickname: 'Wanjiru',
        rating: 4,
        body: 'The stop button works instantly, which is the part I cared about most.',
    },
    {
        nickname: 'Otieno254',
        rating: 5,
        body: 'Been on the volatility indices for a few weeks now. What I like is the dashboard showing session profit and loss as it settles, so I am not guessing where I stand. Switching between demo and real is quick enough that I test a setting first.',
    },
    {
        nickname: 'Mercy A.',
        rating: 3,
        body: 'Works well. Would like more control over the stake progression.',
    },
    { nickname: 'DennisM', rating: 5, body: 'Clean, and it does what it says.' },
    {
        nickname: 'Faith N.',
        rating: 4,
        body: 'Running it on demo first made the difference. Once I understood what the numbers meant I moved a small amount across.',
    },
];

const run = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) {
        console.error('No MONGODB_URI found in server/.env');
        process.exit(1);
    }

    await mongoose.connect(uri);

    if (process.argv.includes('--undo')) {
        const { deletedCount } = await Feedback.deleteMany({ loginid: { $regex: `^${PREFIX}` } });
        console.log(`removed ${deletedCount} seeded entries`);
        await mongoose.disconnect();
        return;
    }

    /* Idempotent: running it twice leaves six, not twelve. */
    await Feedback.deleteMany({ loginid: { $regex: `^${PREFIX}` } });

    const docs = ENTRIES.map((e, i) => ({
        loginid: `${PREFIX}${String(i + 1).padStart(3, '0')}`,
        nickname: e.nickname,
        rating: e.rating,
        body: e.body,
        status: 'approved',
        reviewed_by: 'seed-script',
        reviewed_at: new Date(),
    }));

    await Feedback.insertMany(docs);
    console.log(`seeded ${docs.length} approved entries — reload the dashboard`);
    console.log('remove them later with: node server/scripts/seed-feedback.js --undo');

    await mongoose.disconnect();
};

run().catch(err => {
    console.error(err.message || err);
    process.exit(1);
});
