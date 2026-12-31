import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

process.env.DB_PATH = path.join(os.tmpdir(), `nut-sender-${process.pid}.db`);
const { senderOf } = await import('../server/email.js');
const required = createRequire(new URL('../server/package.json', import.meta.url))('nodemailer');
const mailer = (required.default || required).createTransport({ streamTransport: true, buffer: true, newline: 'unix' });

const sent = async (from) => {
  const m = await mailer.sendMail({ from: senderOf(from), to: 'z@example.com', subject: 's', text: 't' });
  return [m.envelope.from, m.message.toString().match(/^From: (.*)$/m)[1]];
};

test('every From setting that worked before still sends', async () => {
  const a = 'a@example.com';
  for (const [from, header] of [
    [a, a],
    [` ${a} `, a],
    [`<${a}>`, a],
    [`"${a}"`, a],
    [`NutriTrace <${a}>`, `NutriTrace <${a}>`],
    [`"NutriTrace" <${a}>`, `NutriTrace <${a}>`],
    [`NutriTrace <${a}>;`, `NutriTrace <${a}>`],
    [`NutriTrace <a@ example.com>`, `NutriTrace <${a}>`],
    [`My Food, Home <${a}>`, `"My Food, Home" <${a}>`],
    [`Food @ Home <${a}>`, `"Food @ Home" <${a}>`],
    [`Sam's Notes <${a}>`, `"Sam's Notes" <${a}>`],
  ]) assert.deepEqual(await sent(from), [a, header], from);
  assert.deepEqual(await sent('root@localhost'), ['root@localhost', 'root@localhost']);
});

test('a From setting cannot add a header', async () => {
  const m = await mailer.sendMail({ from: senderOf('x\r\nBcc: b@example.com <a@example.com>'), to: 'z@example.com', subject: 's', text: 't' });
  assert.doesNotMatch(m.message.toString(), /^Bcc:/m);
});
