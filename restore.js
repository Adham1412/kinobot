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

const files = fs.readdirSync(backupDir)
    .filter(f => /^telegram_bot_.*\.dump$/.test(f))
    .sort();

if (files.length === 0) {
    console.error('Dump topilmadi. Avval `node backup.js` ishga tushiring.');
    process.exit(1);
}

const file = path.join(backupDir, files[files.length - 1]);

try {
    execFileSync('pg_restore', [
        '--clean',
        '--if-exists',
        '--no-owner',
        '--no-privileges',
        '--dbname', url,
        file
    ], { stdio: 'inherit' });
    console.log('Baza tiklandi:', file);
} catch (e) {
    console.error('Restore xato:', e.message);
    process.exit(1);
}
