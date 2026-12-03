import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it } from 'vitest';
import type { InstagramSnapshot } from '../src/instagram.ts';

const source = readFileSync(new URL('../../connectors/brave-instagram/selectors.js', import.meta.url), 'utf8');
const parse = new Function(source + '\nreturn instagramSnapshot;')() as
  (document: unknown, location: URL) => Omit<InstagramSnapshot, 'observedAt'>;
const { window } = new JSDOM();
afterEach(() => { window.document.body.replaceChildren(); });

it('parses the inbox, ignoring the notes carousel and retaining keys only when exposed', () => {
  window.document.body.innerHTML = `
    <ul><li><div role="button" tabindex="0"><img alt=""><span dir="auto">Demo note</span></div></li></ul>
    <div role="button" tabindex="0">
      <div><img aria-hidden="true" alt=""></div>
      <div>
        <div><div><span dir="auto"><span><span title="Demo group">Demo group</span></span></span></div>
          <div><svg role="img" aria-label="Unread"></svg></div></div>
        <div data-visualcompletion="ignore-dynamic">
          <span dir="auto"><span>Next rehearsal?</span></span>
          <span dir="auto"><span><abbr aria-label="2 hours ago"><span>2h</span></abbr></span></span>
        </div>
      </div>
    </div>
    <a href="/direct/t/fixture-thread/">
      <div role="button" tabindex="0">
        <div><div><span dir="auto"><span title="Demo duet">Demo duet</span></span></div></div>
        <div data-visualcompletion="ignore-dynamic"><span dir="auto">You: Ready.</span>
          <time datetime="2020-01-01T10:00:00Z">3h</time></div>
      </div>
    </a>`;
  const inboxUrl = new URL('https://www.instagram.com/direct/inbox/');
  const initial = parse(window.document, inboxUrl);
  expect(initial).toEqual({
    inbox: [
      { rowId: expect.any(String), key: null, title: 'Demo group', preview: 'Next rehearsal?', time: '2h', unread: true, direction: 'in' },
      { rowId: expect.any(String), key: 'fixture-thread', title: 'Demo duet', preview: 'Ready.', time: '3h',
        unread: false, direction: 'out' },
    ],
    thread: null,
  });
  window.document.querySelector('[role="button"]:not(li *, a *)')!.setAttribute('aria-current', 'true');
  const open = parse(window.document, new URL('https://www.instagram.com/direct/t/fixture-selected/'));
  expect(open.inbox[0].key).toBe('fixture-selected');
  expect(open.inbox[0].rowId).toBe(initial.inbox[0].rowId);
  expect(open.inbox[0].rowId).not.toBe(open.inbox[1].rowId);
});

it('parses loaded rows, preserving direction and the incoming group sender', () => {
  window.document.body.innerHTML = `
    <header><h2>Demo group</h2></header>
    <div role="grid">
      <div role="row"><time datetime="2020-01-01">Earlier</time></div>
      <div role="row" data-direction="in">
        <span data-sender="Fixture A"></span><div dir="auto">Bring a pencil.</div>
        <div aria-label="Reactions">Fixture reaction</div>
      </div>
      <div role="row" data-direction="in"><img alt="Fixture attachment"></div>
      <div role="row" data-direction="out"><div dir="auto">I will.</div></div>
      <div role="row" data-direction="in"><div aria-label="Reaction"></div></div>
    </div>
    <div role="textbox" contenteditable>Unsent fixture</div>`;
  expect(parse(window.document, new URL('https://www.instagram.com/direct/t/fixture-thread/')).thread).toEqual({
    key: 'fixture-thread', title: 'Demo group',
    messages: [
      { direction: 'in', sender: 'Fixture A', text: 'Bring a pencil.', time: '' },
      { direction: 'in', sender: 'Fixture A', text: '[media]', time: '' },
      { direction: 'out', sender: null, text: 'I will.', time: '' },
      { direction: 'in', sender: null, text: '[reaction]', time: '' },
    ],
  });
});
