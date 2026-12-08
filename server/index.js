import { migrate, pool } from './db.js';
import { createServer } from './app.js';

const apiKey = process.env.SARVAM_API_KEY;
if (!apiKey) throw new Error('SARVAM_API_KEY is required');

await migrate();
const server = createServer({ apiKey });
const port = Number(process.env.PORT) || 3001;
server.listen(port, () => console.log(`Server on http://localhost:${port}`));

// Hosting platforms stop containers with SIGTERM: finish open requests, then close the pool.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => pool.end().then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
