// Local administration only. No network listener and no ledger contents in stdout.
import { backupLedger, exportLedger, migrateLedger, readLedgerFile } from './ledger-sqlite-store.js';
import { createHash } from 'node:crypto';
import { createTokenLedger } from './token-ledger.js';
import { basename, resolve } from 'node:path';
import { readFileSync } from 'node:fs';

const [action, suppliedFile, destination] = process.argv.slice(2);
if (!suppliedFile || !['status', 'migrate', 'export', 'backup', 'verify'].includes(action)) throw new Error('Usage: ledger-storage-admin.js status|migrate|verify|export|backup FILE [NEW_TARGET]');
const file = resolve(suppliedFile);
if (action === 'migrate') {
 // Validate every legacy ledger invariant before changing storage.
 const before = readLedgerFile(file);
 await createTokenLedger({ file }).getAccount('1');
 const result = migrateLedger(file);
 const after = readLedgerFile(file);
 if (JSON.stringify(before.state) !== JSON.stringify(after.state)) throw new Error('Migration state mismatch');
 console.log(JSON.stringify(result));
} else if (action === 'export') {
 if (!destination) throw new Error('A new export path is required');
 console.log(JSON.stringify(exportLedger(file, destination)));
} else if (action === 'backup') {
 if (!destination) throw new Error('A new backup path is required');
 console.log(JSON.stringify(await backupLedger(file, destination)));
} else {
 const data = readLedgerFile(file);
 if (action === 'verify') await createTokenLedger({ file }).getAccount('1');
 const bytes = JSON.stringify(data.state);
 console.log(JSON.stringify({ storage: data.storage, revision: data.revision,
  accounts: Object.keys(data.state.accounts || {}).length,
  codes: Object.keys(data.state.rmbCodes || {}).length,
  serializedBytes: Buffer.byteLength(bytes), stateSha256: createHash('sha256').update(bytes).digest('hex'),
  validated: action === 'verify' }));
}
