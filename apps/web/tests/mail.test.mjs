import test from 'node:test';
import assert from 'node:assert/strict';
import { getRuntime, hasMail } from '../src/lib/runtime.ts';
import { addresses, expiryReminder, mailError, providerFor, reply, replyAll } from '../src/modules/mail/model.ts';

test('only a compiled desktop with native commands exposes mail navigation', async () => {
  Object.assign(globalThis, { __BOOKS__: false, __VIDEOS__: false, __CLIPBOARD__: false,
    __DOWNLOADS__: false, __LIBRARY__: false, __MAIL__: true });
  const registry = await import('../src/platform/registry.ts');
  const visible = () => registry.primaryNav().some(i => i.to === '/mail');
  assert.equal(visible(), false);
  getRuntime().desktop = true;
  assert.equal(hasMail(), false);
  getRuntime().mailEnabled = true;
  assert.equal(visible(), true);
  assert.equal(registry.findNavItem('/mail').id, 'mail');
  globalThis.__MAIL__ = false;
  assert.equal(visible(), false);
  globalThis.__MAIL__ = true;
  getRuntime().desktop = false;
  assert.equal(visible(), false);
});

test('provider matching uses only complete, exact, known domains', () => {
  const profiles = [{ id: 'qq', domains: ['qq.com', 'foxmail.com'] }, { id: 'enterprise', domains: [] }];
  for (const address of ['a@QQ.COM', ' name@foxmail.com ']) {
    assert.equal(providerFor(address, profiles)?.id, 'qq');
  }
  for (const address of ['a@company.com', 'test@qq.com.test', 'test@x@qq.com', '', '@qq.com', 'test@']) {
    assert.equal(providerFor(address, profiles), undefined);
  }
});

test('reply honors Reply-To, forward starts with no recipients, quoted HTML stays text', () => {
  const letter = {
    replyTo: 'reply@example.org', from: 'other@example.org', messageId: 'abc@example.org',
    date: null, subject: '中文标题', text: '第一行\n<img src="invalid">',
  };
  const draft = reply(letter);
  assert.equal(draft.to, letter.replyTo);
  assert.equal(draft.inReplyTo, letter.messageId);
  assert.ok(draft.text.includes('> 第一行\n> <img'));
  const forward = reply(letter, true);
  assert.equal(forward.to, '');
  assert.equal(forward.inReplyTo, null);
  assert.deepEqual(addresses('a@b.com，c@d.com;  e@example.org'), ['a@b.com', 'c@d.com', 'e@example.org']);
});

test('reply all excludes own address and original Reply-To from CC without including BCC', () => {
  const result=replyAll({to:'self@a.cn, a@b.cn', cc:['A@b.cn','sender@a.cn','friend@c.cn'],
    replyTo:'sender@a.cn',from:'sender@a.cn',bcc:'private@x.cn',text:'ok',subject:'会议',date:null},'SELF@a.cn');
  assert.equal(result.to,'sender@a.cn');
  assert.equal(result.cc,'a@b.cn, friend@c.cn');
  assert.equal(result.bcc,undefined);
});

test('only explicit expiry dates trigger reminders and native errors are bounded', () => {
  const now = new Date(2027, 0, 2, 12).getTime();
  assert.equal(expiryReminder(null, now), '');
  assert.equal(expiryReminder('2027-01-30', now), '');
  assert.match(expiryReminder('2027-01-01', now), /已到期/);
  assert.match(expiryReminder('2027-01-06', now), /5 天/);
  assert.equal(mailError('请检查授权码'), '请检查授权码');
  assert.doesNotMatch(mailError('535 private-data'), /private/);
});
