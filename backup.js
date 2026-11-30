require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const backupDir = path.join(__dirname, 'backup');
const url = process.env.DATABASE_URL;

if (!url) {
    console.error('DATABASE_URL topilmadi. .env ni tekshiring.');
    process.exit(1);
}

fs.mkdirSync(backupDir, { recursive: true });
const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
const file = path.join(backupDir, `telegram_bot_${ts}.dump`);

try {
    execFileSync('pg_dump', [
        '--format=custom',
        '--no-owner',
        '--no-privileges',
        '--dbname', url,
        '--file', file
    ], { stdio: 'inherit' });
    console.log('OK backup:', file);

    const files = fs.readdirSync(backupDir)
        .filter(f => /^telegram_bot_.*\.dump$/.test(f))
        .sort();
    while (files.length > 7) {
        const old = files.shift();
        fs.unlinkSync(path.join(backupDir, old));
        console.log('Eski backup ochirildi:', old);
    }
} catch (e) {
    console.error('Backup xato:', e.message);
    process.exit(1);
}
