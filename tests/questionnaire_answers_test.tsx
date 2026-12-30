/**
 * Answers given after the emailed link: stored, in full, once each.
 *
 * The first half needs nothing and runs in CI. The second half drives the real
 * route handlers against a real database and is opt-in, like
 * tests/schema_check_test.ts: it resets schema public, so it refuses any
 * database not named like a throwaway. The gate is stubbed.
 *
 *   createdb a4t_questionnaire_test_1
 *   QUESTIONNAIRE_TEST_DATABASE=a4t_questionnaire_test_1 DATABASE_URL=postgres://... \
 *     deno test --allow-net --allow-env --allow-read tests/questionnaire_answers_test.tsx
 */

import { assert, assertEquals, assertStringIncludes } from '$std/assert/mod.ts';
import { render } from 'preact-render-to-string';
import type { PageProps } from '$fresh/server.ts';
import { closePool, withConnection } from '../lib/db.ts';
import { createQuestionnaireJWT } from '../lib/jwt.ts';
import { createQuestionnaireSession, getSessionRecord } from '../lib/questionnaire-session.ts';
import { generateQuestionOrderString, presentationOrder, submittedPosition } from '../lib/questionnaire.ts';
import { readMigrationFiles } from '../lib/schema-expectations.ts';
import { handler as verify } from '../routes/auth/verify.tsx';
import QuestionnairePage, { handler, NOTICES, type QuestionnaireData } from '../routes/questionnaire.tsx';

function html(data: QuestionnaireData): string {
  return render(<QuestionnairePage {...({ data } as unknown as PageProps<QuestionnaireData>)} />);
}

const SAMPLE: QuestionnaireData = {
  authenticated: true,
  sessionId: 's',
  questionOrder: [7, 9],
  currentIndex: 0,
  questionId: 7,
  currentQuestion: 'q',
  questionNumber: 3,
  totalQuestions: 35,
};

Deno.test('question order - after the gate, all 33 remaining questions are presented', () => {
  const { order, answeredAtGate, total } = presentationOrder(generateQuestionOrderString(true));
  assertEquals([...order].sort((a, b) => a - b), Array.from({ length: 33 }, (_, i) => i + 2));
  assertEquals([answeredAtGate, total], [2, 35]);
});

Deno.test('question order - without the gate, all 35 are presented', () => {
  const { order, answeredAtGate, total } = presentationOrder(generateQuestionOrderString(false));
  assertEquals(new Set(order).size, 35);
  assertEquals([answeredAtGate, total], [0, 35]);
});

Deno.test('submitted question - only a question in this order has a position', () => {
  assertEquals(submittedPosition([7, 0, 9], '9'), 2);
  assertEquals(submittedPosition([7, 0, 9], '0'), 1);
  for (const value of [null, '', ' ', '8', '-1', '9.0', '1e1', 'x']) {
    assertEquals(submittedPosition([7, 0, 9], value), -1, JSON.stringify(value));
  }
});

Deno.test('questionnaire page - the form names its question and the box starts empty', () => {
  const page = html(SAMPLE);
  assert(/<input[^>]*name="question"[^>]*value="7"/.test(page));
  assert(/<textarea[^>]*><\/textarea>/.test(page));
  assertEquals(page.includes('role="alert"'), false);
});

Deno.test('questionnaire page - a submission that was not stored comes back with its text, escaped', () => {
  const page = html({ ...SAMPLE, notice: 'unsaved', draft: 'a </textarea><b>bold</b> one' });
  assertStringIncludes(page, NOTICES.unsaved.text);
  assertStringIncludes(page, NOTICES.unsaved.kept);
  assertStringIncludes(page, 'a &lt;/textarea');
  assertEquals(page.includes('<b>bold'), false);
});

Deno.test('questionnaire page - with no text to keep, the notice does not claim any', () => {
  const page = html({ ...SAMPLE, notice: 'unsaved', draft: '' });
  assertStringIncludes(page, NOTICES.unsaved.text);
  assertEquals(page.includes(NOTICES.unsaved.kept), false);
});

// ── Against a real database ────────────────────────────────────────────────

const database = Deno.env.get('QUESTIONNAIRE_TEST_DATABASE');
if (database) {
  if (!/^a4t_questionnaire_test_[0-9]+$/.test(database)) throw Error('isolated test database required');
  const url = new URL(Deno.env.get('DATABASE_URL')!);
  url.pathname = '/' + database;
  Deno.env.set('DATABASE_URL', url.toString());
}

interface Stored {
  text: string;
  skipped: boolean;
  question: string;
  recipients: string[];
}

Deno.test({
  name: 'questionnaire answers against a real database',
  ignore: !database,
  async fn(t) {
    Deno.env.set('JWT_SECRET', 'test-only-jwt-secret-0123456789abcdef');
    Deno.env.set('RESUME_TOKEN_SECRET', 'test-only-resume-secret-0123456789abcdef');
    Deno.env.set('BREAKGLASS_AGE_RECIPIENT', 'age1breakglass');

    // The gate keeps one row per session and question; so does this.
    const gate = new Map<string, Stored>();
    let gateUp = true;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.endsWith('/api/store')) throw new Error('unexpected request');
      const b = JSON.parse(String(init?.body));
      if (!gateUp) return Promise.resolve(new Response(b.answer, { status: 500 }));
      gate.set(`${b.session_id}/${b.question_index}`, {
        text: b.answer,
        skipped: b.skipped,
        question: b.question_text,
        recipients: b.recipients,
      });
      return Promise.resolve(new Response('{"ok":true}'));
    };

    // Everything logged during the run, to look for answers in afterwards.
    const logged: string[] = [];
    const originalConsole = { log: console.log, warn: console.warn, error: console.error };
    for (const level of ['log', 'warn', 'error'] as const) {
      console[level] = (...args: unknown[]) => logged.push(args.map(String).join(' '));
    }

    const sql = <T,>(query: string, args: unknown[] = []) =>
      withConnection(async (c) => (await c.queryObject<T>(query, args)).rows);

    /** A visitor who answered the gate and opened the emailed link. */
    const visitor = async (name: string) => {
      const emailHash = name.padEnd(64, '0');
      const gateToken = crypto.randomUUID();
      await sql(`INSERT INTO fresh_gate_responses (gate_token, session_pubkey) VALUES ($1, 'age1session')`, [
        gateToken,
      ]);
      const { opaqueToken, sessionId, questionOrder } = await createQuestionnaireSession(emailHash, gateToken);
      const jwt = await createQuestionnaireJWT(emailHash, sessionId, 'link');
      const order = questionOrder.split(',').map(Number);
      // deno-lint-ignore no-explicit-any
      const ctx = { render: (data: any, init?: ResponseInit) => new Response(html(data), init) } as any;
      const call = async (body?: Record<string, string>) => {
        const res = await handler[body ? 'POST' : 'GET']!(
          new Request('http://localhost/questionnaire', {
            method: body ? 'POST' : 'GET',
            headers: { Cookie: `jwt=${jwt}` },
            body: body && new URLSearchParams(body),
          }),
          ctx,
        );
        return { status: res.status, location: res.headers.get('Location'), page: await res.text() };
      };
      const shown = async () => Number(/name="question" value="(\d+)"/.exec((await call()).page)?.[1] ?? NaN);
      const link = () =>
        verify.GET!(new Request(`http://localhost/auth/verify?token=${jwt}&resume=${opaqueToken}`), {
          render: (data: unknown) => Response.json(data),
          // deno-lint-ignore no-explicit-any
        } as any);
      return {
        sessionId,
        order,
        call,
        shown,
        link,
        answer: (q: number, text: string) => call({ question: String(q), answer: text, action: 'continue' }),
        skip: (q: number, text = '') => call({ question: String(q), answer: text, action: 'skip' }),
        back: (q: number) => call({ question: String(q), answer: '', action: 'back' }),
        stored: (q: number) => gate.get(`${sessionId}/${q}`),
        row: async () => (await getSessionRecord(sessionId))!,
      };
    };

    try {
      await sql('DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT USAGE ON SCHEMA public TO PUBLIC');
      await sql(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'a4m_app') THEN CREATE ROLE a4m_app NOLOGIN; END IF;
        END $$`);
      const files = (await readMigrationFiles()).sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const file of files) await sql(file.sql);

      await t.step('an answer after the link is stored, and the next question shows', async () => {
        const v = await visitor('a');
        assertEquals((await v.link()).headers.get('Location'), '/questionnaire');
        const first = await v.call();
        assertStringIncludes(first.page, `name="question" value="${v.order[0]}"`);
        const res = await v.answer(v.order[0], 'canary one');
        assertEquals([res.status, res.location], [302, '/questionnaire']);
        const kept = v.stored(v.order[0])!;
        assertEquals([kept.text, kept.skipped], ['canary one', false]);
        assertEquals(kept.recipients, ['age1session', 'age1breakglass']);
        assertStringIncludes(first.page, kept.question);
        assertEquals(await v.shown(), v.order[1]);
        assertEquals((await v.row()).answeredQuestions, [v.order[0]]);
      });

      await t.step('when the gate fails, the page stays put and the visitor keeps their text', async () => {
        const v = await visitor('b');
        gateUp = false;
        const res = await v.answer(v.order[0], 'canary <two>');
        gateUp = true;
        assertEquals(res.status, 503);
        assertStringIncludes(res.page, NOTICES.unsaved.text);
        assertStringIncludes(res.page, 'canary &lt;two');
        assertStringIncludes(res.page, `name="question" value="${v.order[0]}"`);
        assertEquals(v.stored(v.order[0]), undefined);
        const row = await v.row();
        assertEquals([row.currentIndex, row.answeredQuestions], [0, []]);
        await v.answer(v.order[0], 'canary <two>');
        assertEquals(v.stored(v.order[0])!.text, 'canary <two>');
      });

      await t.step('skipping moves on and stores no text, whatever was in the box', async () => {
        const v = await visitor('c');
        await v.skip(v.order[0], 'canary left in the box');
        await v.answer(v.order[1], '   ');
        assertEquals([v.stored(v.order[0])!.text, v.stored(v.order[0])!.skipped], ['', true]);
        assertEquals(v.stored(v.order[1])!.skipped, true);
        const row = await v.row();
        assertEquals([row.currentIndex, row.answeredQuestions], [2, []]);
      });

      await t.step('going back and answering again replaces the answer', async () => {
        const v = await visitor('d');
        const [first, second] = v.order;
        await v.answer(first, 'canary old');
        await v.back(second);
        assertEquals(await v.shown(), first);
        await v.answer(first, 'canary new');
        assertEquals(v.stored(first)!.text, 'canary new');
        assertEquals(await v.shown(), second);
        assertEquals((await v.row()).answeredQuestions, [first]);
      });

      await t.step('going back and skipping forward keeps the stored answer', async () => {
        const v = await visitor('e');
        const [first, second] = v.order;
        await v.answer(first, 'canary kept');
        await v.back(second);
        await v.skip(first);
        assertEquals(v.stored(first)!.text, 'canary kept');
        assertEquals(await v.shown(), second);
      });

      await t.step('a double press, or an earlier page, never files text under another question', async () => {
        const v = await visitor('f');
        const [first, second, third] = v.order;
        await v.answer(first, 'canary first');
        await v.answer(first, 'canary first');
        assertEquals(await v.shown(), second);
        await v.answer(second, 'canary second');
        await v.answer(first, 'canary first, edited');
        assertEquals(v.stored(first)!.text, 'canary first, edited');
        assertEquals(v.stored(second)!.text, 'canary second');
        assertEquals([v.stored(third), await v.shown()], [undefined, third]);
      });

      await t.step('a page open since before the deploy is asked again, with its text', async () => {
        const v = await visitor('g');
        const res = await v.call({ answer: 'canary early', action: 'continue' });
        assertEquals(res.status, 409);
        assertStringIncludes(res.page, NOTICES.outdated.text);
        assertStringIncludes(res.page, 'canary early');
        assertEquals([v.stored(v.order[0]), (await v.row()).currentIndex], [undefined, 0]);
      });

      await t.step("a session already past the old page's end is given its last two questions", async () => {
        const v = await visitor('h');
        await sql('UPDATE fresh_questionnaire_sessions SET current_index = 31 WHERE session_id = $1', [v.sessionId]);
        assertEquals(await v.shown(), v.order[31]);
        await v.answer(v.order[31], 'canary 32');
        assertEquals((await v.answer(v.order[32], 'canary 33')).location, '/completion');
      });

      await t.step('all 33 questions are served once each, and the finish is recorded once', async () => {
        const v = await visitor('i');
        const served: number[] = [];
        for (let i = 0; i < 33; i++) {
          const q = await v.shown();
          served.push(q);
          assertEquals((await v.row()).completedAt, undefined);
          const res = await v.answer(q, `canary ${q}`);
          assertEquals(res.location, i < 32 ? '/questionnaire' : '/completion');
        }
        assertEquals([...served].sort((a, b) => a - b), Array.from({ length: 33 }, (_, i) => i + 2));
        for (const q of served) assertEquals(v.stored(q)!.text, `canary ${q}`);

        const finished = (await v.row()).completedAt!;
        assert(finished instanceof Date);

        // Nothing afterwards moves the finish, reopens the session or loses text.
        const last = v.order[32];
        assertEquals((await v.call()).location, '/completion');
        assertEquals((await v.back(last)).location, '/completion');
        assertEquals((await v.answer(last, 'canary afterthought')).location, '/completion');
        assertEquals(v.stored(last)!.text, 'canary afterthought');
        const row = await v.row();
        assertEquals([row.completedAt!.getTime(), row.currentIndex], [finished.getTime(), 33]);

        // The emailed link still leads back to the completion page.
        assertEquals((await v.link()).headers.get('Location'), '/questionnaire');
      });

      await t.step('a session replaced by a newer one stays closed', async () => {
        const older = await visitor('j');
        await older.answer(older.order[0], 'canary older');
        await visitor('j');
        assertEquals((await older.link()).headers.get('Location'), null);
        assertEquals((await older.call()).location, '/login?error=session');
      });

      await t.step('nothing a visitor wrote was logged', () => {
        assertEquals(logged.filter((line) => line.includes('canary')), []);
      });
    } finally {
      globalThis.fetch = originalFetch;
      Object.assign(console, originalConsole);
      await closePool();
    }
  },
});
