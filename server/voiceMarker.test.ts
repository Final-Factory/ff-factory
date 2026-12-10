import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promptText } from './sessions.ts';
import { VOICE_LINE, replyText, splitVoice, voiceText, type Quoted } from '../shared/replies.ts';
import { personMessageView } from '../shared/personMessage.ts';
import { inPersonWords } from '../shared/conditional.ts';

/** w8923: a message dictated with the page's mic starts with the voice line; the orchestrator reads it, the chat shows a mic tag. */

const BEN = { userId: 'ben', displayName: 'Ben' };

test('w8923: a dictated message starts with the voice line, once; a typed or empty one is left as it is', () => {
  assert.equal(VOICE_LINE, '[voice: transcribed from speech; expect misheard words and names]\n');
  assert.equal(voiceText('close w8 and tell lost hand'), `${VOICE_LINE}close w8 and tell lost hand`);
  assert.equal(voiceText(voiceText('twice')), `${VOICE_LINE}twice`, 'never marked twice');
  assert.equal(voiceText(''), '');
  assert.equal(voiceText('  '), '  ');
  assert.deepEqual(splitVoice(`${VOICE_LINE}hello`), { voice: true, text: 'hello' });
  assert.deepEqual(splitVoice('hello'), { voice: false, text: 'hello' });
  // Only at the start: a typed message that quotes the line is not a voice message.
  assert.deepEqual(splitVoice(`he said ${VOICE_LINE}`), { voice: false, text: `he said ${VOICE_LINE}` });
});

test('w8923: the orchestrator reads the sender line, then the voice line, then the words', () => {
  assert.equal(promptText('orchestrator', voiceText('deploy the portal'), 'human', BEN), `[from Ben]\n${VOICE_LINE}deploy the portal`);
  assert.equal(promptText('orchestrator', 'deploy the portal', 'human', BEN), '[from Ben]\ndeploy the portal');
});

test('w8923: the chat shows the words with a voice tag, never the line; a typed message has no tag', () => {
  assert.deepEqual(personMessageView(`${VOICE_LINE}merge it`), { words: 'merge it', quote: undefined, via: undefined, sentTo: undefined, voice: true });
  assert.equal(personMessageView('merge it').voice, undefined);
  // A dictated reply: the voice line, the words, then FF Factory's quote of the message it answers.
  const q: Quoted = { seq: 4, from: 'the orchestrator', at: '2026-12-09T10:00:00.000Z', excerpt: 'Shall I merge #12?' };
  const v = personMessageView(voiceText(replyText('yes merge it', q)));
  assert.equal(v.words, 'yes merge it');
  assert.equal(v.voice, true);
  assert.equal(v.quote?.seq, 4);
});

test("w8923: the person's words still count as theirs for the gates with the voice line before them", () => {
  assert.equal(inPersonWords('approve w5 now', [voiceText('yes, approve w5 now please')]), true);
});
