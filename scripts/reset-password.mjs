// Set a new password when you can reach the data directory. Stop the server
// first: a running server keeps directory.json in memory and will overwrite this.
//
//   DATA_DIR=./data node scripts/reset-password.mjs ada@example.com 'a new password'
//
// The hash is scrypt$<salt>$<hash>, the same shape server/directory.ts writes.
import { randomBytes, scrypt } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const [emailArg, password] = process.argv.slice(2);
const email = emailArg?.trim().toLowerCase();
if (!email || !password || password.length < 8 || password.length > 200) {
  console.error("usage: node scripts/reset-password.mjs <email> <new-password>\nStop the server first. The password must be 8 to 200 characters.");
  process.exit(1);
}

const file = path.join(path.resolve(process.env.DATA_DIR ?? "data"), "directory.json");
let data;
try {
  data = JSON.parse(await fs.readFile(file, "utf8"));
} catch (err) {
  console.error(err.code === "ENOENT" ? `no account file at ${file}` : err.message);
  process.exit(1);
}

const account = data.accounts?.find((a) => a.email === email);
if (!account) {
  console.error(`no account ${email}`);
  process.exit(1);
}

const salt = randomBytes(16).toString("base64url");
const key = await new Promise((resolve, reject) => {
  scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 }, (err, derived) => (err ? reject(err) : resolve(derived)));
});
account.passwordHash = `scrypt$${salt}$${key.toString("base64url")}`;
data.sessions = (data.sessions ?? []).filter((s) => s.accountId !== account.id);

const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
await fs.writeFile(tmp, JSON.stringify(data, null, 2));
await fs.rename(tmp, file);
console.log(`Password updated for ${email}. That account's sessions were signed out.`);
