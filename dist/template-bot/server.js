// The one server of the app: the address that the scheduled job calls, and the numbers for the page.
import express from 'express';
import { isLive, readState, run } from './bot.js';

const app = express();
const PORT = process.env.PORT ?? 3000;

async function answerWithRun(res) {
  try {
    await run();
    res.json({ ok: true });
  } catch (error) {
    // The reason is in the app's log, and not in the answer.
    console.error(error.message);
    res.status(502).json({ error: 'The run failed.' });
  }
}

// vercel.json names this address, and Flowstack calls it every minute in the live app. Nobody else can: only Flowstack has CRON_SECRET.
app.get('/api/run', (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.get('authorization') !== `Bearer ${secret}`) return res.status(401).send('Unauthorized');
  return answerWithRun(res);
});

// For the button in a preview and on your computer, where no job runs. Everyone may press it, because a second run at once does no harm.
if (!isLive) app.post('/api/run-once', (_req, res) => answerWithRun(res));

app.get('/api/state', (_req, res) => { res.set('cache-control', 'no-store').json(readState()); });

// On Flowstack, visitors get the files in public/ without this server.
app.use(express.static('public'));
app.listen(PORT, () => { if (!isLive) console.log(`The bot is at http://localhost:${PORT}`); });
