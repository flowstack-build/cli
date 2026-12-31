// Only for your computer: `npm run dev` and `npm run test-alert` start with it, and the live app never does.
// The bot then takes these values from the file .env in this folder, and never those that another program has set on the computer.
import { existsSync } from 'node:fs';

for (const name of ['DISCORD_WEBHOOK_URL', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']) delete process.env[name];
if (existsSync('.env')) process.loadEnvFile('.env');
