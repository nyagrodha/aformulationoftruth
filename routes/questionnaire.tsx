/**
 * Questionnaire Page - JWT Authentication
 *
 * GET /questionnaire
 *
 * Serves the Proust-style questionnaire with shuffled questions.
 * Questions 0-1 are gate questions (already served at /gate).
 * Questions 2-34 are shuffled per session and shown here.
 *
 * Authentication: JWT token in cookie, session state in DB
 */

import { Handlers, PageProps } from '$fresh/server.ts';
import { verifyQuestionnaireJWT } from '../lib/jwt.ts';
import {
  completeSession,
  getOpenOrFinishedSession,
  type QuestionnaireSession,
  updateSessionIndex,
  updateSessionProgress,
} from '../lib/questionnaire-session.ts';
import { presentationOrder, submittedPosition } from '../lib/questionnaire.ts';
import { recordAnswer } from '../lib/answers.ts';
import { increment } from '../lib/metrics.ts';
import TipJar from '../components/TipJar.tsx';
import { WordmarkGlyphs } from '../components/Wordmark.tsx';

// The 35 Proust questionnaire questions
const QUESTIONS = [
  // Gate questions (0-1) - already answered
  'What is your idea of perfect happiness?',
  'What is your greatest fear?',
  // Shuffled questions (2-34)
  'What is the trait you most deplore in yourself?',
  'What is the trait you most deplore in others?',
  'Which living person do you most admire?',
  'What is your greatest extravagance?',
  'What is your current state of mind?',
  'What do you consider the most overrated virtue?',
  'On what occasion do you lie?',
  'What do you most dislike about your appearance?',
  'Which living person do you most despise?',
  'What is the quality you most like in a man?',
  'What is the quality you most like in a woman?',
  'Which words or phrases do you most overuse?',
  'What or who is the greatest love of your life?',
  'When and where were you happiest?',
  'Which talent would you most like to have?',
  'If you could change one thing about yourself, what would it be?',
  'What do you consider your greatest achievement?',
  'If you were to die and come back as a person or a thing, what would it be?',
  'Where would you most like to live?',
  'What is your most treasured possession?',
  'What do you regard as the lowest depth of misery?',
  'What is your favorite occupation?',
  'What is your most marked characteristic?',
  'What do you most value in your friends?',
  'Who are your favorite writers?',
  'Who is your hero of fiction?',
  'Which historical figure do you most identify with?',
  'Who are your heroes in real life?',
  'What are your favorite names?',
  'What is it that you most dislike?',
  'What is your greatest regret?',
  'How would you like to die?',
  'What is your motto?',
];

export interface QuestionnaireData {
  authenticated: boolean;
  sessionId: string;
  questionOrder: number[];
  currentIndex: number;
  /** Canonical index (0-34) of the question shown; the form sends it back. */
  questionId: number;
  currentQuestion: string;
  questionNumber: number;
  totalQuestions: number;
  /** Why this page came back instead of the next question. */
  notice?: keyof typeof NOTICES;
  /** What the visitor had written, put back in the box alongside a notice. */
  draft?: string;
}

/** Shown when a submission was not stored. `kept` is added when there is text to keep. */
export const NOTICES = {
  unsaved: {
    text: 'That could not be saved, and your place has not moved. Please try again.',
    kept: 'What you wrote is still in the box below.',
  },
  outdated: {
    text: 'That page was out of date, so nothing was saved. This is the question you are on now.',
    kept: 'What you wrote is still in the box below. Check that it belongs to this question.',
  },
};

/** The page's data for the question at `position` in this session's order. */
function questionAt(session: QuestionnaireSession, position: number): QuestionnaireData {
  const { order, answeredAtGate, total } = presentationOrder(session.questionOrder);
  const questionId = order[position];
  return {
    authenticated: true,
    sessionId: session.sessionId,
    questionOrder: order,
    currentIndex: position,
    questionId,
    currentQuestion: QUESTIONS[questionId],
    questionNumber: answeredAtGate + position + 1,
    totalQuestions: total,
  };
}

/** Record the finish, once, and go to the completion page. */
async function finish(session: QuestionnaireSession): Promise<Response> {
  if (await completeSession(session.sessionId)) increment('questionnaire.completed');
  return new Response(null, { status: 302, headers: { Location: '/completion' } });
}

function getCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

export const handler: Handlers<QuestionnaireData> = {
  async GET(req, ctx) {
    increment('requests.api');

    const cookies = req.headers.get('Cookie');
    const jwtToken = getCookie(cookies, 'jwt');

    // Verify JWT authentication
    if (!jwtToken) {
      console.log('[questionnaire] No JWT cookie, redirecting to login');
      return new Response(null, {
        status: 302,
        headers: { Location: '/login?error=session' },
      });
    }

    const jwtPayload = await verifyQuestionnaireJWT(jwtToken);
    if (!jwtPayload) {
      console.log('[questionnaire] Invalid JWT, redirecting to login');
      return new Response(null, {
        status: 302,
        headers: { Location: '/login?error=session' },
      });
    }

    // Get session from database using session_id from JWT
    const session = await getOpenOrFinishedSession(jwtPayload.session_id);
    if (!session) {
      console.log('[questionnaire] Session not found, redirecting to login');
      return new Response(null, {
        status: 302,
        headers: { Location: '/login?error=session' },
      });
    }

    // Passed the last question
    if (session.currentIndex >= presentationOrder(session.questionOrder).order.length) {
      return await finish(session);
    }

    increment('questionnaire.viewed');

    return ctx.render(questionAt(session, session.currentIndex));
  },

  async POST(req, ctx) {
    increment('requests.api');

    const cookies = req.headers.get('Cookie');
    const jwtToken = getCookie(cookies, 'jwt');

    /*
     * Each refusal below is logged by category. They used to be silent, which
     * is why an answer POST bouncing to the landing page (2026-09-18 and -22:
     * mail link scanners submitting the form without the cookie) could only
     * be reconstructed from Caddy's access log.
     */
    if (!jwtToken) {
      console.log('[questionnaire] POST without JWT cookie, redirecting to login');
      return new Response(null, {
        status: 302,
        headers: { Location: '/login?error=session' },
      });
    }

    const jwtPayload = await verifyQuestionnaireJWT(jwtToken);
    if (!jwtPayload) {
      console.log('[questionnaire] POST with invalid JWT, redirecting to login');
      return new Response(null, {
        status: 302,
        headers: { Location: '/login?error=session' },
      });
    }

    // Get session from database
    const session = await getOpenOrFinishedSession(jwtPayload.session_id);
    if (!session) {
      console.log('[questionnaire] POST for unknown session, redirecting to login');
      return new Response(null, {
        status: 302,
        headers: { Location: '/login?error=session' },
      });
    }

    // Parse form data
    const formData = await req.formData();
    const answer = formData.get('answer')?.toString() || '';
    const action = formData.get('action')?.toString() || 'continue';

    const { order } = presentationOrder(session.questionOrder);

    // The form names the question it was showing. The saved position alone is
    // not enough: after a double press, or the browser's own Back button, it is
    // already past the question this text answers, and the text would be filed
    // under the next one.
    const position = submittedPosition(order, formData.get('question'));

    // Back navigation: step to the previous question without storing anything.
    // Answers are age-encrypted at rest, so the field is not pre-filled —
    // returning to a question means re-answering it. Guarded at index 0.
    // Not for a finished session: moving its position would reopen it.
    if (action === 'back' && !session.completedAt) {
      const from = position === -1 ? session.currentIndex : position;
      await updateSessionIndex(session.sessionId, Math.max(0, from - 1));
      return new Response(null, {
        status: 302,
        headers: { Location: '/questionnaire' },
      });
    }

    if (action === 'back' || (position === -1 && session.currentIndex >= order.length)) {
      return await finish(session);
    }

    const notStored = (status: number, at: number, notice: keyof typeof NOTICES) =>
      ctx.render(
        { ...questionAt(session, at), notice, draft: action === 'skip' ? '' : answer },
        { status, headers: { 'Cache-Control': 'no-store' } },
      );

    // A page opened before this field existed, or altered since: which question
    // the text answers is unknown, so ask rather than guess.
    if (position === -1) {
      return notStored(409, session.currentIndex, 'outdated');
    }

    const questionId = order[position];
    const skipped = action === 'skip' || answer.trim() === '';
    const nextIndex = Math.max(session.currentIndex, position + 1);

    // Store, then advance, and only if it was stored.
    try {
      // Going back and then skipping forward again must not wipe the answer
      // already kept for a question: the box is empty because answers cannot be
      // read back here, not because the visitor cleared it.
      const keepStored = skipped && session.answeredQuestions.includes(questionId);
      if (!keepStored) {
        await recordAnswer({
          sessionId: session.sessionId,
          questionIndex: questionId,
          questionText: QUESTIONS[questionId],
          answer,
          skipped,
        });
      }

      if (skipped) {
        await updateSessionIndex(session.sessionId, nextIndex);
      } else {
        await updateSessionProgress(session.sessionId, questionId, nextIndex);
        increment('questionnaire.answered');
      }

      if (nextIndex >= order.length) return await finish(session);
    } catch {
      // Category only: the thrown error must never be logged; it can carry the
      // answer. Trying again is safe, since storing replaces.
      increment('errors.5xx');
      console.error('[questionnaire] Submission not stored; session not advanced');
      return notStored(503, position, 'unsaved');
    }

    // Redirect back to questionnaire (will show next question)
    return new Response(null, {
      status: 302,
      headers: { Location: '/questionnaire' },
    });
  },
};

export default function QuestionnairePage({ data }: PageProps<QuestionnaireData>) {
  const { currentIndex, questionId, currentQuestion, questionNumber, totalQuestions, draft } = data;
  const notice = data.notice && NOTICES[data.notice];

  // Each question is labeled by its numeral in Tamil script — except question 5,
  // which is rendered in Kannada. Positional conversion through a per-script digit
  // table (Tamil ௦-௯ / Kannada ೦-೯); device system fonts supply the glyphs.
  const TA = ['௦', '௧', '௨', '௩', '௪', '௫', '௬', '௭', '௮', '௯'];
  const KN = ['೦', '೧', '೨', '೩', '೪', '೫', '೬', '೭', '೮', '೯'];
  const toGlyphs = (n: number, digits: string[]) => String(n).split('').map((d) => digits[Number(d)]).join('');
  const isFive = questionNumber === 5;
  const bigNumeral = toGlyphs(questionNumber, isFive ? KN : TA);
  const pad2 = (n: number) => String(n).padStart(2, '0');

  return (
    <html lang='en'>
      <head>
        <meta charset='UTF-8' />
        <meta name='viewport' content='width=device-width, initial-scale=1.0' />
        <title>a formulation of truth</title>
        <meta name='description' content='An apparatus for attention. Self-inquiry through the Proust Questionnaire.' />
        <link rel='stylesheet' href='/css/main.css' />
        <style>
          {`
          body {
            background: #000;
            color: #ccc;
            font-family: 'Georgia', serif;
            margin: 0;
            min-height: 100vh;
          }
          nav {
            padding: 1.5rem 2rem;
            display: flex;
            justify-content: space-between;
            align-items: center;
          }
          .logo {
            font-family: 'Courier New', monospace;
            font-size: 0.8rem;
            letter-spacing: 0.2em;
            color: #666;
            text-decoration: none;
          }
          .logo:hover { color: #fff; }
          .nav-links { display: flex; gap: 2rem; }
          .nav-links a {
            font-size: 0.75rem;
            letter-spacing: 0.1em;
            text-transform: uppercase;
            color: #666;
            text-decoration: none;
          }
          .nav-links a:hover { color: #fff; }
          main {
            display: flex;
            justify-content: center;
            align-items: center;
            min-height: calc(100vh - 120px);
            padding: 2rem;
          }
          .questionnaire-container {
            max-width: 600px;
            width: 100%;
            text-align: center;
          }
          .progress-bar {
            background: #1a1a1a;
            height: 4px;
            border-radius: 2px;
            margin-bottom: 2rem;
            overflow: hidden;
          }
          .progress-fill {
            height: 100%;
            background: linear-gradient(90deg, #ff69b4, #ff8c42, #00ff88);
            transition: width 0.3s ease;
          }
          .q-numeral {
            margin-bottom: 2.5rem;
            text-align: center;
          }
          .q-glyph {
            font-size: 2.6rem;
            line-height: 1;
            color: #7fd4e8;
          }
          .q-roman {
            position: fixed;
            bottom: 1.4rem;
            right: 1.6rem;
            font-size: 0.62rem;
            letter-spacing: 0.3em;
            text-transform: uppercase;
            color: #4f7c88;
            display: inline-flex;
            align-items: center;
            gap: 0.55rem;
            pointer-events: none;
          }
          .q-roman::before {
            content: '';
            width: 1.6rem;
            height: 1px;
            background: linear-gradient(90deg, transparent, #3a5a62);
          }
          .q-roman-sep { opacity: 0.6; }
          .question-text {
            font-size: 1.6rem;
            line-height: 1.65;
            color: #fff;
            margin-bottom: 2.5rem;
          }
          .hint {
            font-size: 0.85rem;
            color: #555;
            margin-bottom: 2rem;
          }
          .notice {
            font-size: 0.95rem;
            line-height: 1.6;
            color: #ffb27a;
            margin-bottom: 1.5rem;
          }
          .answer-form {
            display: flex;
            flex-direction: column;
            gap: 1.5rem;
          }
          textarea {
            width: 100%;
            min-height: 150px;
            padding: 1rem;
            background: #0a0a0a;
            border: 1px solid #222;
            border-radius: 4px;
            color: #ccc;
            font-family: 'Georgia', serif;
            font-size: 1rem;
            line-height: 1.6;
            resize: vertical;
          }
          textarea:focus {
            outline: none;
            border-color: #7fd4e8;
            box-shadow: 0 0 0 1px rgba(127, 212, 232, 0.35);
          }
          textarea::placeholder {
            color: #444;
          }
          .button-group {
            display: flex;
            gap: 1rem;
            justify-content: center;
          }
          button {
            padding: 0.875rem 2rem;
            font-size: 0.85rem;
            letter-spacing: 0.1em;
            text-transform: uppercase;
            border: none;
            border-radius: 4px;
            cursor: pointer;
            transition: all 0.2s ease;
          }
          .btn-primary {
            background: #7fd4e8;
            color: #001014;
            font-weight: bold;
          }
          .btn-primary:hover {
            transform: translateY(-2px);
            box-shadow: 0 4px 20px rgba(127, 212, 232, 0.28);
          }
          .btn-secondary {
            background: transparent;
            border: 1px solid #333;
            color: #666;
          }
          .btn-secondary:hover {
            border-color: #555;
            color: #999;
          }
          .btn-back {
            background: transparent;
            border: 1px solid #2a4a52;
            color: #7fd4e8;
          }
          .btn-back:hover {
            border-color: #7fd4e8;
            color: #aeeaf6;
          }
          .voice-hint {
            font-size: 0.75rem;
            color: #444;
            margin-top: 1rem;
          }
          .voice-hint a {
            color: #7fd4e8;
            text-decoration: none;
          }
          .voice-hint a:hover {
            text-decoration: underline;
          }
          footer {
            padding: 2rem;
            text-align: center;
          }
          .resume-hint {
            margin-top: 1.25rem;
            font-size: 0.72rem;
            line-height: 1.6;
            color: #555;
            max-width: 46ch;
          }
          .resume-hint a {
            color: #777;
            text-decoration: underline;
            text-underline-offset: 2px;
          }
          .resume-hint a:hover { color: #aaa; }
          .footer-links {
            display: flex;
            justify-content: center;
            gap: 2rem;
            margin-bottom: 1rem;
          }
          .footer-links a {
            font-size: 0.75rem;
            color: #444;
            text-decoration: none;
          }
          .footer-links a:hover { color: #888; }
          .footer-copy {
            font-size: 0.7rem;
            color: #333;
          }
        `}
        </style>
      </head>
      <body>
        <nav>
          <a href='/' class='logo' aria-label='a formulation of truth, home'>
            <WordmarkGlyphs />
          </a>
        </nav>

        <main>
          <div class='questionnaire-container'>
            <div class='progress-bar'>
              <div
                class='progress-fill'
                style={`width: ${(questionNumber / totalQuestions) * 100}%`}
              >
              </div>
            </div>

            <div class='q-numeral' aria-label={`question ${questionNumber} of ${totalQuestions}`}>
              <span class='q-glyph' lang={isFive ? 'kn' : 'ta'}>{bigNumeral}</span>
            </div>

            <h1 class='question-text'>{currentQuestion}</h1>

            <p class='hint'>
              Take your time. There are no right answers, only honest ones.
            </p>

            {notice && (
              <p class='notice' role='alert'>
                {draft ? `${notice.text} ${notice.kept}` : notice.text}
              </p>
            )}

            <form method='POST' action='/questionnaire' class='answer-form'>
              <input type='hidden' name='question' value={questionId} />
              <textarea
                name='answer'
                maxLength={20000}
                placeholder='Take your time...'
                aria-label='Your answer'
              >
                {draft}
              </textarea>

              <div class='button-group'>
                {currentIndex >= 1 && (
                  <button type='submit' name='action' value='back' class='btn-back' formNoValidate>
                    ← Previous
                  </button>
                )}
                <button type='submit' name='action' value='continue' class='btn-primary'>
                  Continue
                </button>
                <button type='submit' name='action' value='skip' class='btn-secondary'>
                  Skip
                </button>
              </div>
            </form>

            <p class='voice-hint'>
              For voice input, use <a href='https://github.com/cjpais/Handy' target='_blank' rel='noopener'>Handy</a>
              {' '}
              — free offline speech-to-text
            </p>

            {
              /*
              Persistent rather than shown on exit: this page works without
              JavaScript, so there is no way to detect someone leaving. Quiet
              enough to ignore while answering, present when it matters.

              The thirty days is real and measured from the LAST visit, not the
              first — it is the same clock the key box uses to expire session
              identities (romania/keystore.ts) and the one
              cleanupExpiredSessions now uses. Every return resets it.

              After that the key is gone and the questionnaire cannot be
              resumed, but the answers themselves are not lost: they are also
              encrypted to the offline break-glass key, so recovery is a
              deliberate ceremony rather than an impossibility. The copy says
              "write to the webmaster" for that reason and does not claim the
              work is destroyed.
            */
            }
            <p class='resume-hint'>
              You can stop here and come back. Your place is kept for thirty days from your last visit, and returning
              resets the clock. After that the thread is let go and you would need to write to the{' '}
              <a href='mailto:formitselfisemptiness@aformulationoftruth.com'>webmaster</a>.
            </p>
          </div>
        </main>

        <span class='q-roman' aria-hidden='true'>
          {pad2(questionNumber)} <span class='q-roman-sep'>of</span> {totalQuestions}
        </span>

        <footer>
          <div class='footer-links'>
            <a href='/about'>About</a>
            <a href='/contact.html'>Contact</a>
            <a href='/privacy'>Privacy</a>
          </div>
          <p class='footer-copy'>
            Encrypted &amp; hosted in Iceland
          </p>
          <TipJar />
        </footer>
      </body>
    </html>
  );
}
