import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import {
  checkExistingStudentPreflight, checkModeratorPreflight,
  promoteExistingStudent, provisionModerator
} from './moderator-provisioning-core.mjs';

const PROJECT_ID = 'v2libra-65072';
const args = process.argv.slice(2);
const applying = args.includes('--apply');
const creatingNew = args.includes('--create');

function hiddenPrompt(label) {
  return new Promise((resolve, reject) => {
    stdout.write(label);
    let value = '';
    const wasRaw = stdin.isRaw;
    if (stdin.isTTY && stdin.setRawMode) stdin.setRawMode(true);
    stdin.resume();
    const onData = chunk => {
      const key = chunk.toString();
      if (key === '\u0003') { cleanup(); reject(new Error('Cancelled.')); return; }
      if (key === '\r' || key === '\n') { cleanup(); stdout.write('\n'); resolve(value); return; }
      if (key === '\u007f' || key === '\b') value = value.slice(0, -1);
      else if (!key.startsWith('\u001b')) value += key;
    };
    function cleanup() {
      stdin.off('data', onData);
      if (stdin.isTTY && stdin.setRawMode) stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    }
    stdin.on('data', onData);
  });
}

async function main() {
  if (args.some(arg => !['--apply', '--create'].includes(arg))) {
    throw new Error('Supported options are --apply and --create. Existing-account promotion is the default mode.');
  }
  if (process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error('Refusing to run the owner provisioning CLI with emulator environment variables set.');
  }
  if (getApps().length === 0) initializeApp({ projectId: PROJECT_ID });
  const auth = getAuth();
  const db = getFirestore();
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const username = (await rl.question('Moderator username (3–20 lowercase letters/numbers/-/_): ')).trim();
    rl.close();
    if (!creatingNew) {
      const existing = await checkExistingStudentPreflight({ auth, db, username });
      stdout.write(`\nProject: ${PROJECT_ID}\nExisting account: ${existing.email}\nUID: ${existing.uid}\nVerified: Authentication account, student profile, member record, and username index match.\nPlanned change: profiles/${existing.uid}.role from student to moderator. No other field or record will be changed.\n`);
      if (!applying) {
        stdout.write('DRY RUN: no records were changed. Re-run with --apply to continue.\n');
        return;
      }
      const confirm = readline.createInterface({ input: stdin, output: stdout });
      const answer = await confirm.question(`Type PROMOTE ${existing.username} TO MODERATOR to authorize this role change: `);
      confirm.close();
      if (answer !== `PROMOTE ${existing.username} TO MODERATOR`) throw new Error('Confirmation did not match. No changes were made.');
      const result = await promoteExistingStudent({ auth, db, username: existing.username, apply: true });
      stdout.write(`Existing account promoted. UID: ${result.uid}. Username, password, profile fields, and member data were preserved.\n`);
      return;
    }

    const namePrompt = readline.createInterface({ input: stdin, output: stdout });
    const name = (await namePrompt.question('New moderator display name: ')).trim();
    namePrompt.close();
    const password = await hiddenPrompt('Initial password (input hidden): ');
    const input = await checkModeratorPreflight({ auth, db, username, name, password });
    stdout.write(`\nProject: ${PROJECT_ID}\nAccount email: ${input.email}\nFirestore records: profiles/{new UID}, members/{new UID}, usernames/${username}\n`);
    if (!applying) {
      stdout.write('DRY RUN: no Authentication user or Firestore document was created. Re-run with --create --apply to continue.\n');
      return;
    }
    const confirm = readline.createInterface({ input: stdin, output: stdout });
    const answer = await confirm.question(`Type CREATE MODERATOR ${username} to authorize creation: `);
    confirm.close();
    if (answer !== `CREATE MODERATOR ${username}`) throw new Error('Confirmation did not match. No changes were made.');
    const result = await provisionModerator({ auth, db, username, name, password, apply: true });
    stdout.write(`Moderator provisioned. UID: ${result.uid}. Set up secure password delivery to the account owner.\n`);
  } finally { if (!rl.closed) rl.close(); }
}

main().catch(error => { console.error(`Moderator provisioning stopped: ${error.message}`); process.exitCode = 1; });
